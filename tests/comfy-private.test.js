import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    API_PREFIX, OWNER_ENV, OWNER_FILE, buildScripts, createComfyPrivate, parseComfyPrivateConfig, parseExtraArgs, pythonMissingHint,
} from '../server/comfy-private.mjs';

const BODY = { sshHost: 'gpu.example.com', sshUser: 'root', comfyDir: '/root/ComfyUI', password: 'pw-secret-123' };
const RUN_ID = 'a'.repeat(32);

function bashUsable() {
    const probe = spawnSync('bash', ['-c', 'echo "$BASH_VERSION"; stat -f -c %T / >/dev/null 2>&1 && echo stat-ok'], { encoding: 'utf8' });
    return probe.status === 0 && /stat-ok/.test(probe.stdout) && /^\d/.test(probe.stdout);
}
const hasBash = bashUsable();

async function tempDir(t, prefix) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    return dir;
}

async function fakeComfyUi(t) {
    const server = http.createServer((req, res) => res.end(req.url === '/system_stats' ? '{"system":{}}' : '{}'));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}`;
}

const okResponder = cmd => {
    if (cmd.includes('QIN_PORT_BUSY')) return { stdout: 'QIN_TMPFS=1\nQIN_FREE=1073741824\nQIN_PORT_BUSY=0\nQIN_MAIN=1\n' };
    if (cmd.includes('QIN_CLEANED')) return { stdout: 'QIN_CLEANED=1\n' };
    if (cmd.includes('QIN_ALIVE')) return { stdout: 'QIN_ALIVE=1\n' };
    if (cmd.includes('tail -c 3000')) return { stdout: 'ComfyUI 启动日志\n' };
    return { stdout: '' };
};

async function setup(t, { responder = okResponder, dataDir, comfyUrl, readyTimeoutMs = 3000 } = {}) {
    dataDir ??= await tempDir(t, 'qin-comfy-private-');
    comfyUrl ??= await fakeComfyUi(t);
    const origins = { added: [], released: 0 };
    const sshes = [];
    const openSsh = async cfg => {
        const ssh = {
            cfg, commands: [], closed: false, forwardClosed: false,
            exec: async cmd => { ssh.commands.push(cmd); return responder(cmd, ssh); },
            forward: async (port, options) => { ssh.forwarded = { port, ...options }; return { url: comfyUrl, close() { ssh.forwardClosed = true; } }; },
            close() { ssh.closed = true; },
        };
        sshes.push(ssh);
        return ssh;
    };
    const sent = [];
    const priv = createComfyPrivate({
        dataDir, authority: () => {}, readJsonBody: async () => BODY,
        sendJson: (_res, status, body) => sent.push({ status, body }),
        allowOrigin: origin => { origins.added.push(origin); return () => { origins.released++; }; },
        openSsh, readyTimeoutMs, pollMs: 5,
    });
    return { priv, dataDir, origins, sshes, sent, comfyUrl };
}

const savedState = dataDir => fs.readFile(path.join(dataDir, 'comfy-private.json'), 'utf8').then(JSON.parse);

test('配置解析：默认值避开原有 ComfyUI 端口，路径与参数严格校验', () => {
    const config = parseComfyPrivateConfig(BODY);
    assert.equal(config.remotePort, 8199, '默认远端端口须避开常见的 8188');
    assert.equal(config.localPort, 8290);
    assert.equal(config.python, 'python3');
    assert.equal(config.sshHost, 'gpu.example.com');
    assert.ok(!('password' in config), '解析结果不得携带密码');
    assert.throws(() => parseComfyPrivateConfig({ ...BODY, comfyDir: 'relative/ComfyUI' }), /绝对路径/);
    assert.throws(() => parseComfyPrivateConfig({ ...BODY, comfyDir: '' }), /绝对路径/);
    assert.throws(() => parseComfyPrivateConfig({ ...BODY, python: 'python3; rm -rf /' }), /Python 命令/);
    assert.throws(() => parseComfyPrivateConfig({ ...BODY, localPort: 80 }), /本机转发端口/);
    assert.throws(() => parseComfyPrivateConfig({ ...BODY, sshHost: '' }), /SSH/);
    assert.deepEqual(parseComfyPrivateConfig({ ...BODY, comfyDir: '~/ComfyUI' }).comfyDir, '~/ComfyUI');
});

test('额外启动参数：允许性能类开关，禁止覆盖隐私目录与监听设置，禁止 shell 特殊字符', () => {
    assert.deepEqual(parseExtraArgs('--fp16-vae --lowvram --reserve-vram 2'), ['--fp16-vae', '--lowvram', '--reserve-vram', '2']);
    assert.deepEqual(parseExtraArgs(['--cache-lru=10']), ['--cache-lru=10']);
    for (const bad of ['--output-directory /root/out', '--input-directory=/x', '--temp-directory', '--user-directory', '--base-directory=/', '--listen', '--port', '--cwd']) {
        assert.throws(() => parseExtraArgs(bad), /自动管理/, bad);
    }
    for (const bad of ['--x;reboot', '$(id)', '`id`', '--a|b', '--a&&b', "--a'b", '--a"b', '--a>b']) {
        assert.throws(() => parseExtraArgs(bad), /不允许的字符/, bad);
    }
    assert.throws(() => parseExtraArgs(Array(41).fill('--x')), /过多/);
});

test('远端脚本：全部目录指向内存盘，带归属标记与元数据开关，且通过 bash 语法检查', { skip: !hasBash && '本机没有可用的 bash' }, () => {
    const config = parseComfyPrivateConfig({ ...BODY, environment: '~/venv/activate', extraArgs: '--fp16-vae' });
    const scripts = buildScripts(config, RUN_ID);
    const dir = `/dev/shm/qdc_comfy_${RUN_ID}`;
    assert.equal(scripts.dir, dir);
    // 启动命令是再嵌套一层引用的字符串，这里解开外层引用后逐项核对「参数 → 内存目录子路径」。
    const launchLine = scripts.start.split('\n').find(line => line.includes('nohup bash -c'));
    const launch = launchLine.slice(launchLine.indexOf("bash -c '") + 9, launchLine.indexOf(" >'" )).replaceAll("'\\''", "'");
    for (const [flag, sub] of [['--input-directory', 'input'], ['--output-directory', 'output'], ['--temp-directory', 'temp'], ['--user-directory', 'user']]) {
        assert.ok(launch.includes(`${flag} '${dir}'/${sub}`), `${flag} 必须指向 ${dir}/${sub}`);
    }
    assert.ok(scripts.start.includes('--disable-metadata'));
    assert.ok(scripts.start.includes(OWNER_ENV), '进程必须带归属环境变量');
    assert.ok(scripts.start.includes(OWNER_FILE), '目录必须带归属标记文件');
    assert.ok(scripts.start.includes('--fp16-vae'));
    assert.ok(scripts.start.includes('tmpfs'), '启动前必须校验 tmpfs');
    assert.ok(!/rm -rf/.test(scripts.start), '启动脚本不应包含删除命令');
    const removals = scripts.stop.match(/rm -rf[^\n]*/g);
    assert.deepEqual(removals, ['rm -rf -- "$d"'], '清理只允许删除经归属校验的那个目录');
    for (const name of ['preflight', 'start', 'alive', 'stop', 'tail']) {
        const check = spawnSync('bash', ['-n', '-c', scripts[name]], { encoding: 'utf8' });
        assert.equal(check.status, 0, `${name} 脚本语法错误：${check.stderr}`);
    }
    assert.throws(() => buildScripts(config, 'not-a-run-id'), /标识无效/);
    assert.throws(() => buildScripts(config, RUN_ID, { shmRoot: '/dev/shm/../etc' }), /内存盘根目录无效/);
});

test('注入防护：含 shell 元字符的路径只被当作普通字符串，不会执行', { skip: !hasBash && '本机没有可用的 bash' }, async t => {
    const sandbox = await tempDir(t, 'qin-comfy-inject-');
    const marker = path.join(sandbox, 'pwned').replaceAll('\\', '/');
    const posixMarker = /^[A-Za-z]:/.test(marker) ? `/${marker[0].toLowerCase()}${marker.slice(2)}` : marker;
    const evil = `/opt/Comfy UI/$(touch ${posixMarker})/\`touch ${posixMarker}\`/'; touch ${posixMarker}; '`;
    const config = parseComfyPrivateConfig({ ...BODY, comfyDir: evil });
    const scripts = buildScripts(config, RUN_ID);
    const run = spawnSync('bash', ['-c', scripts.preflight], { encoding: 'utf8' });
    assert.match(run.stdout, /QIN_MAIN=0/);
    const created = await fs.stat(path.join(sandbox, 'pwned')).then(() => true, () => false);
    assert.equal(created, false, '恶意路径中的命令被执行了');
});

test('启动：校验通过后启动、转发、登记出站来源；配置落盘但不含密码', async t => {
    const { priv, dataDir, origins, sshes, comfyUrl } = await setup(t);
    const view = await priv.start(BODY);
    assert.equal(view.status, 'running');
    assert.equal(view.url, comfyUrl);
    assert.match(view.dir, /^\/dev\/shm\/qdc_comfy_[a-f0-9]{32}$/);
    assert.equal(view.orphan, false);
    assert.deepEqual(origins.added, [new URL(comfyUrl).origin]);
    assert.equal(sshes[0].cfg.password, BODY.password, '连接时使用密码');
    assert.deepEqual(sshes[0].forwarded, { port: 8199, localPort: 8290 });
    const persisted = JSON.stringify(await savedState(dataDir));
    assert.ok(!persisted.includes(BODY.password), '密码不得落盘');
    assert.ok(!sshes[0].commands.some(cmd => cmd.includes(BODY.password)), '密码不得出现在远端命令里');
    const state = await savedState(dataDir);
    assert.equal(state.run.dir, view.dir);
    assert.equal(state.config.sshHost, 'gpu.example.com');
    await assert.rejects(priv.start(BODY), /已在运行/);
});

test('启动前检查：非 tmpfs、空间不足、端口被占用、找不到 main.py 都会拒绝且不启动、不留记录', async t => {
    const cases = [
        ['远端不是内存盘', 'QIN_TMPFS=0\nQIN_FREE=999999999999\nQIN_PORT_BUSY=0\nQIN_MAIN=1\n', /不是内存盘/],
        ['空间不足', 'QIN_TMPFS=1\nQIN_FREE=67108864\nQIN_PORT_BUSY=0\nQIN_MAIN=1\n', /低于设定的 512 MiB/],
        ['端口被占用', 'QIN_TMPFS=1\nQIN_FREE=999999999999\nQIN_PORT_BUSY=1\nQIN_MAIN=1\n', /不会替你停止/],
        ['没有 main.py', 'QIN_TMPFS=1\nQIN_FREE=999999999999\nQIN_PORT_BUSY=0\nQIN_MAIN=0\n', /main\.py/],
    ];
    for (const [name, stdout, pattern] of cases) {
        const { priv, dataDir, sshes, origins } = await setup(t, { responder: cmd => cmd.includes('QIN_PORT_BUSY') ? { stdout } : okResponder(cmd) });
        await assert.rejects(priv.start(BODY), pattern, name);
        assert.ok(!sshes[0].commands.some(cmd => cmd.includes('nohup')), `${name}：不应执行启动脚本`);
        assert.equal((await savedState(dataDir)).run, null, `${name}：不应留下运行记录`);
        assert.equal(sshes[0].closed, true, `${name}：应关闭 SSH`);
        assert.equal(origins.added.length, 0);
        assert.equal((await priv.state()).status, 'error');
    }
});

test('停止：核对归属后终止进程并删除内存目录，撤销出站来源，关闭转发与 SSH', async t => {
    const { priv, dataDir, origins, sshes } = await setup(t);
    const started = await priv.start(BODY);
    const view = await priv.stop();
    assert.equal(view.status, 'stopped');
    assert.equal(view.url, '');
    assert.equal(view.dir, '');
    assert.equal(origins.released, 1);
    assert.equal(sshes[0].forwardClosed, true);
    assert.equal(sshes[0].closed, true);
    assert.equal((await savedState(dataDir)).run, null);
    const runId = started.dir.split('qdc_comfy_')[1];
    const stopCommand = sshes[0].commands.find(cmd => cmd.includes('QIN_CLEANED'));
    assert.match(runId, /^[a-f0-9]{32}$/);
    assert.ok(stopCommand.includes(OWNER_FILE), '清理必须读取归属标记文件');
    assert.ok(stopCommand.includes(runId), '清理必须用本次运行标识核对归属，而不是只按目录名删除');
    assert.ok(stopCommand.includes(`${OWNER_ENV}=${runId}`), '终止进程前必须核对进程环境里的归属标记');
    const again = await priv.stop();
    assert.equal(again.status, 'stopped', '重复停止是安全的');
});

test('就绪超时：回滚清理并把远端日志带回错误信息', async t => {
    const dead = http.createServer((_req, res) => { res.statusCode = 503; res.end(); });
    await new Promise(resolve => dead.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => dead.close(resolve)));
    const { priv, dataDir, sshes, origins } = await setup(t, { comfyUrl: `http://127.0.0.1:${dead.address().port}`, readyTimeoutMs: 120 });
    await assert.rejects(priv.start(BODY), error => {
        assert.match(error.message, /等待远端 ComfyUI 就绪超时/);
        assert.match(error.message, /ComfyUI 启动日志/);
        return true;
    });
    assert.ok(sshes[0].commands.some(cmd => cmd.includes('QIN_CLEANED')), '失败后必须尝试清理');
    assert.equal((await savedState(dataDir)).run, null);
    assert.equal(origins.added.length, 0, '未就绪不应开放出站来源');
    assert.equal(sshes[0].closed, true);
});

test('清理未能确认时保留记录，禁止重复启动，之后可重试清理', async t => {
    let cleanOk = false;
    const { priv, dataDir } = await setup(t, {
        responder: cmd => cmd.includes('QIN_CLEANED') ? { stdout: `QIN_CLEANED=${cleanOk ? 1 : 0}\n` } : okResponder(cmd),
    });
    await priv.start(BODY);
    await assert.rejects(priv.stop(), /未能确认清除/);
    assert.ok((await savedState(dataDir)).run, '未确认清理时必须保留记录');
    assert.equal((await priv.state()).orphan, true);
    await assert.rejects(priv.start(BODY), /没有清理干净/);
    cleanOk = true;
    const view = await priv.stop({ password: BODY.password });
    assert.equal(view.status, 'stopped');
    assert.equal((await savedState(dataDir)).run, null);
});

test('工作室重启后：远端实例成为孤儿，可重新连接并清除', async t => {
    const dataDir = await tempDir(t, 'qin-comfy-orphan-');
    const first = await setup(t, { dataDir });
    await first.priv.start(BODY);
    first.priv.close(); // 模拟工作室退出：只断开本机连接，不动远端
    assert.equal(first.sshes[0].closed, true);
    assert.equal(first.sshes[0].commands.filter(cmd => cmd.includes('QIN_CLEANED')).length, 0, '关闭工作室不应擅自清理远端');

    const second = await setup(t, { dataDir });
    const view = await second.priv.state();
    assert.equal(view.orphan, true);
    assert.equal(view.status, 'stopped');
    assert.equal(view.config.sshHost, 'gpu.example.com');
    const cleaned = await second.priv.stop({ password: 'again-pw' });
    assert.equal(second.sshes[0].cfg.password, 'again-pw', '孤儿清理需要重新提供密码');
    assert.equal(cleaned.orphan, false);
    assert.equal((await savedState(dataDir)).run, null);
});

test('路由：管理员限制由 authority 把关，未知路径返回 404', async t => {
    const { priv, sent } = await setup(t);
    let calls = 0;
    const guarded = createComfyPrivate({
        dataDir: await tempDir(t, 'qin-comfy-route-'), readJsonBody: async () => ({}), sendJson: () => {},
        authority: () => { calls++; throw Object.assign(new Error('请在工作室主机上使用管理员账号'), { statusCode: 403 }); },
    });
    await assert.rejects(guarded.routes({ url: `${API_PREFIX}/state` }, {}, `${API_PREFIX}/state`, 'GET'), error => error.statusCode === 403);
    await assert.rejects(guarded.routes({ url: `${API_PREFIX}/start` }, {}, `${API_PREFIX}/start`, 'POST'), error => error.statusCode === 403);
    assert.equal(calls, 2);

    await priv.routes({ url: `${API_PREFIX}/state` }, {}, `${API_PREFIX}/state`, 'GET');
    assert.equal(sent[0].status, 200);
    assert.equal(sent[0].body.status, 'stopped');
    await assert.rejects(priv.routes({ url: `${API_PREFIX}/nope` }, {}, `${API_PREFIX}/nope`, 'GET'), error => error.statusCode === 404);
});

// ---- 以下用真实 bash 跑完整生命周期：假的 python 垫片代替 ComfyUI，目录用普通临时目录代替 /dev/shm ----

const toPosix = file => /^[A-Za-z]:/.test(file) ? `/${file[0].toLowerCase()}${file.slice(2).replaceAll('\\', '/')}` : file;

function runLocalBash(command) {
    return new Promise((resolve, reject) => {
        const child = spawn('bash', ['-c', command], { stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', data => { stdout += data; });
        child.stderr.on('data', data => { stderr += data; });
        child.once('error', reject);
        child.once('close', code => code === 0 ? resolve({ stdout, stderr }) : reject(new Error(`bash 退出 ${code}：${stderr}`)));
    });
}

test('真实 bash 端到端：启动假 ComfyUI → 内存目录生效 → 停止后进程与目录全部消失', { skip: !hasBash && '本机没有可用的 bash', timeout: 60_000 }, async t => {
    const sandbox = await tempDir(t, 'qin-comfy-e2e-');
    const shmRoot = toPosix(sandbox);
    if (!/^\/[\w./-]+$/.test(shmRoot)) return t.skip(`临时目录路径含特殊字符，跳过：${shmRoot}`);
    const comfyDir = path.join(sandbox, 'ComfyUI');
    await fs.mkdir(comfyDir);
    await fs.writeFile(path.join(comfyDir, 'main.py'), '# fake');
    const shim = path.join(sandbox, 'fakepython');
    await fs.writeFile(shim, `#!/usr/bin/env bash
out=""; port=""
args=("$@")
for ((i=0; i<\${#args[@]}; i++)); do
  [ "\${args[i]}" = "--output-directory" ] && out="\${args[i+1]}"
  [ "\${args[i]}" = "--port" ] && port="\${args[i+1]}"
done
printf '%s\\n' "$@" > "$out/args.txt"
exec node -e "require('http').createServer((q,r)=>r.end('{}')).listen(Number(process.argv[1]),'127.0.0.1')" "$port"
`, { mode: 0o755 });

    const probePort = await new Promise(resolve => {
        const probe = http.createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
    });
    const sshLike = {
        exec: command => runLocalBash(command),
        forward: async port => ({ url: `http://127.0.0.1:${port}`, close() {} }),
        close() {},
    };
    const dataDir = await tempDir(t, 'qin-comfy-e2e-data-');
    const priv = createComfyPrivate({
        dataDir, authority: () => {}, readJsonBody: async () => ({}), sendJson: () => {},
        openSsh: async () => sshLike, shm: { shmRoot, requireTmpfs: false }, readyTimeoutMs: 20_000, pollMs: 200,
    });
    t.after(() => priv.stop().catch(() => {}));

    const view = await priv.start({
        ...BODY, comfyDir: toPosix(comfyDir), python: toPosix(shim), remotePort: probePort, localPort: 8290, minFreeMiB: 64,
    });
    assert.equal(view.status, 'running');
    assert.ok(view.dir.startsWith(`${shmRoot}/qdc_comfy_`));
    const hostDir = path.join(sandbox, path.basename(view.dir));

    const args = (await fs.readFile(path.join(hostDir, 'output', 'args.txt'), 'utf8')).split('\n');
    const valueOf = flag => args[args.indexOf(flag) + 1];
    assert.equal(valueOf('--input-directory'), `${view.dir}/input`);
    assert.equal(valueOf('--output-directory'), `${view.dir}/output`);
    assert.equal(valueOf('--temp-directory'), `${view.dir}/temp`);
    assert.equal(valueOf('--user-directory'), `${view.dir}/user`);
    assert.equal(valueOf('--listen'), '127.0.0.1');
    assert.ok(args.includes('--disable-metadata'));
    assert.ok((await fs.readFile(path.join(hostDir, OWNER_FILE), 'utf8')).length === 32);
    const probe = await priv.state({ probe: true });
    assert.equal(probe.remoteAlive, true, '进程归属校验应识别出自己启动的进程');

    const stopped = await priv.stop();
    assert.equal(stopped.status, 'stopped');
    assert.equal(await fs.stat(hostDir).then(() => true, () => false), false, '内存目录必须被删除');
    await assert.rejects(fetch(`http://127.0.0.1:${probePort}/system_stats`, { signal: AbortSignal.timeout(2000) }), '假 ComfyUI 进程必须已终止');
});

test('真实 bash：清理不会误删归属标记不匹配的目录', { skip: !hasBash && '本机没有可用的 bash' }, async t => {
    const sandbox = await tempDir(t, 'qin-comfy-foreign-');
    const shmRoot = toPosix(sandbox);
    if (!/^\/[\w./-]+$/.test(shmRoot)) return t.skip('临时目录路径含特殊字符');
    const config = parseComfyPrivateConfig(BODY);
    const scripts = buildScripts(config, RUN_ID, { shmRoot, requireTmpfs: false });
    const foreign = path.join(sandbox, `qdc_comfy_${RUN_ID}`);
    await fs.mkdir(foreign);
    await fs.writeFile(path.join(foreign, OWNER_FILE), 'someone-else');
    await fs.writeFile(path.join(foreign, 'keep.txt'), 'important');
    const { stdout } = await runLocalBash(scripts.stop);
    assert.match(stdout, /QIN_CLEANED=0/);
    assert.equal(await fs.readFile(path.join(foreign, 'keep.txt'), 'utf8'), 'important', '不属于自己的目录必须原样保留');
});

test('找不到 Python 命令时给出填写完整路径的提示，其它错误不误报', () => {
    const config = parseComfyPrivateConfig(BODY);
    assert.match(pythonMissingHint(config, 'bash: line 1: exec: python3: not found'), /完整路径.*miniconda3\/bin\/python/);
    assert.match(pythonMissingHint(config, 'bash: python3: command not found'), /找不到 Python 命令「python3」/);
    assert.match(pythonMissingHint({ ...config, python: '/opt/py/bin/python' }, 'bash: /opt/py/bin/python: No such file or directory'), /\/opt\/py\/bin\/python/);
    assert.equal(pythonMissingHint(config, ''), '');
    assert.equal(pythonMissingHint(config, 'ModuleNotFoundError: No module named torch'), '', '与 Python 命令无关的报错不提示');
    assert.equal(pythonMissingHint(config, 'bash: git: command not found'), '', '日志里没提到所配置的 Python 命令时不提示');
});

test('真实 bash：Python 命令不存在时启动失败，提示填完整路径，且内存目录被清理', { skip: !hasBash && '本机没有可用的 bash', timeout: 60_000 }, async t => {
    const sandbox = await tempDir(t, 'qin-comfy-nopy-');
    const shmRoot = toPosix(sandbox);
    if (!/^\/[\w./-]+$/.test(shmRoot)) return t.skip(`临时目录路径含特殊字符，跳过：${shmRoot}`);
    const comfyDir = path.join(sandbox, 'ComfyUI');
    await fs.mkdir(comfyDir);
    await fs.writeFile(path.join(comfyDir, 'main.py'), '# fake');
    const sshLike = { exec: command => runLocalBash(command), forward: async port => ({ url: `http://127.0.0.1:${port}`, close() {} }), close() {} };
    const dataDir = await tempDir(t, 'qin-comfy-nopy-data-');
    const priv = createComfyPrivate({
        dataDir, authority: () => {}, readJsonBody: async () => ({}), sendJson: () => {},
        openSsh: async () => sshLike, shm: { shmRoot, requireTmpfs: false }, readyTimeoutMs: 20_000, pollMs: 200,
    });
    await assert.rejects(
        priv.start({ ...BODY, comfyDir: toPosix(comfyDir), python: 'qin-no-such-python-xyz', remotePort: 18999, localPort: 8290, minFreeMiB: 64 }),
        error => /找不到 Python 命令「qin-no-such-python-xyz」/.test(error.message) && /完整路径/.test(error.message),
    );
    const left = (await fs.readdir(sandbox)).filter(name => name.startsWith('qdc_comfy_'));
    assert.deepEqual(left, [], '启动失败后内存目录必须已被清理');
    assert.equal((await priv.state()).status, 'error');
});
