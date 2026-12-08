/**
 * ComfyUI SSH 隐私实例
 *
 * 通过 SSH 在云算力机的 /dev/shm（tmpfs 内存盘）里启动一个专用 ComfyUI，
 * 它的 input / output / temp / user 目录全部指向内存，并关闭 PNG 元数据写入。
 * 停止或机器重启后这些数据自然消失，不会留在远端硬盘上。
 *
 * 安全边界：
 * - 仅工作室主机上的管理员可操作（等同于授予远端命令执行权限）。
 * - 只管理自己启动的实例：进程用环境变量标记归属，目录用归属文件标记，清理前都要核对，
 *   不会动远端原有的 ComfyUI，也不会删除不属于自己的目录。
 * - SSH 密码只用于建立连接，不写入磁盘。
 * - 模型文件仍在远端硬盘上（只读资源，不属于隐私数据）。
 * - 工作室本机的素材库仍会保存成品（这是你自己的电脑）。
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { openTelaSsh } from './tela-ssh.mjs';
import { parseTelaConfig, shellQuote, telaError, telaPathExpression, textField } from './tela-protocol.mjs';

export const API_PREFIX = '/api/studio/comfy-private';
export const OWNER_ENV = 'QIN_COMFY_PRIVATE_OWNER';
export const OWNER_FILE = '.qin-comfy-owner';
const MiB = 1024 * 1024;
const MANAGED_FLAGS = /^--(listen|port|input-directory|output-directory|temp-directory|user-directory|base-directory|cwd)$/;
const EXTRA_TOKEN = /^[A-Za-z0-9_./:,+=@-]+$/;

function whole(value, fallback, min, max, label) {
    const actual = value === '' || value == null ? fallback : Number(value);
    if (!Number.isInteger(actual) || actual < min || actual > max) throw telaError(`${label}须是 ${min} 到 ${max} 之间的整数`);
    return actual;
}

export function parseExtraArgs(input) {
    const tokens = Array.isArray(input) ? input.map(String) : String(input ?? '').split(/\s+/).filter(Boolean);
    if (tokens.length > 40) throw telaError('额外启动参数过多');
    for (const token of tokens) {
        if (token.length > 200 || !EXTRA_TOKEN.test(token)) throw telaError(`额外启动参数含不允许的字符：${token.slice(0, 40)}`);
        if (MANAGED_FLAGS.test(token.split('=')[0])) {
            throw telaError(`${token.split('=')[0]} 由隐私模式自动管理，不能手动指定`);
        }
    }
    return tokens;
}

/** 解析并校验配置。SSH 字段复用 Tela 的校验规则，密码不在此返回。 */
export function parseComfyPrivateConfig(body = {}) {
    const ssh = parseTelaConfig({ mode: 'ssh', ...body });
    const comfyDir = textField(body.comfyDir, 4096, 'ComfyUI 目录');
    if (!/^(\/|~(\/|$))/.test(comfyDir)) throw telaError('ComfyUI 目录须是远端绝对路径或以 ~/ 开头（该目录内应有 main.py）');
    const python = textField(body.python, 256, 'Python 命令') || 'python3';
    if (!/^[\w./+-]+$/.test(python)) throw telaError('Python 命令只能是命令名或不含空格的路径；需要虚拟环境请使用环境激活脚本');
    const localPort = whole(body.localPort, 8290, 1024, 65535, '本机转发端口');
    return {
        sshHost: ssh.sshHost, sshUser: ssh.sshUser, sshPort: ssh.sshPort,
        identityFile: ssh.identityFile, hostFingerprint: ssh.hostFingerprint,
        comfyDir,
        python,
        environment: textField(body.environment, 4096, '环境激活脚本'),
        // 默认 8199，避免与远端原有的 ComfyUI（通常是 8188）冲突，两者可同时存在。
        remotePort: whole(body.remotePort, 8199, 1, 65535, '远端 ComfyUI 端口'),
        localPort,
        minFreeMiB: whole(body.minFreeMiB, 512, 64, 1048576, '内存盘最小剩余空间（MiB）'),
        extraArgs: parseExtraArgs(body.extraArgs),
    };
}

/**
 * 远端日志显示「找不到 Python 命令」时给出可操作的提示。
 * 云算力机的非交互 SSH 不会激活 conda，PATH 里常常没有 python3，只有 conda 目录下的 python。
 */
export function pythonMissingHint(config, log) {
    const text = String(log || '');
    if (!text || !text.includes(config.python)) return '';
    if (!/not found|No such file or directory/i.test(text)) return '';
    return `找不到 Python 命令「${config.python}」。云算力机的 SSH 通常不会激活 conda，所以 PATH 里没有它。`
        + '请在「Python 命令」里填完整路径（例如 /root/miniconda3/bin/python，可在云机上用 which python 查看）。';
}

const pathExpression = value => telaPathExpression(value);
const parseLines = text => Object.fromEntries(String(text).split(/\r?\n/).map(line => line.match(/^(QIN_[A-Z_]+)=(.*)$/)).filter(Boolean).map(m => [m[1], m[2].trim()]));

/**
 * 生成各阶段的远端脚本。导出以便单元测试逐条审查。
 * shmRoot / requireTmpfs 仅供内部与测试使用（HTTP 请求体无法指定），生产默认 /dev/shm 且必须是 tmpfs。
 */
export function buildScripts(config, runId, { shmRoot = '/dev/shm', requireTmpfs = true } = {}) {
    if (!/^[a-f0-9]{32}$/.test(runId)) throw telaError('隐私实例标识无效');
    if (!/^\/[\w./-]+$/.test(shmRoot) || shmRoot.endsWith('/') || shmRoot.includes('..')) throw telaError('内存盘根目录无效');
    const dir = `${shmRoot}/qdc_comfy_${runId}`;
    const rootQ = shellQuote(shmRoot);
    const dirQ = shellQuote(dir);
    const tmpfsOf = target => `test "$(stat -f -c %T ${target})" = tmpfs`;
    const comfyExpr = pathExpression(config.comfyDir);
    const readPid = `read -r pid < ${dirQ}/pid && case "$pid" in (""|*[!0-9]*) false;; (*) true;; esac`;
    const owned = `${readPid} && grep -zFxq ${shellQuote(`${OWNER_ENV}=${runId}`)} "/proc/$pid/environ" 2>/dev/null`;

    const preflight = [
        'set -u',
        requireTmpfs
            ? `if [ "$(stat -f -c %T ${rootQ} 2>/dev/null)" = tmpfs ]; then echo QIN_TMPFS=1; else echo QIN_TMPFS=0; fi`
            : 'echo QIN_TMPFS=1',
        `echo QIN_FREE=$(df -PB1 ${rootQ} 2>/dev/null | awk 'END{print $4}')`,
        `if (exec 3<>/dev/tcp/127.0.0.1/${config.remotePort}) 2>/dev/null; then echo QIN_PORT_BUSY=1; else echo QIN_PORT_BUSY=0; fi`,
        `d=${comfyExpr}; if [ -f "$d/main.py" ]; then echo QIN_MAIN=1; else echo QIN_MAIN=0; fi`,
    ].join('\n');

    const launch = [
        `cd -- ${comfyExpr}`,
        ...(config.environment ? [`. ${pathExpression(config.environment)} >&2`] : []),
        `export TMPDIR=${dirQ}/temp TMP=${dirQ}/temp TEMP=${dirQ}/temp`,
        `exec ${shellQuote(config.python)} main.py --listen 127.0.0.1 --port ${config.remotePort}`
        + ` --input-directory ${dirQ}/input --output-directory ${dirQ}/output --temp-directory ${dirQ}/temp`
        + ` --user-directory ${dirQ}/user --disable-metadata --disable-auto-launch`
        + config.extraArgs.map(arg => ` ${shellQuote(arg)}`).join(''),
    ].join(' && ');

    const start = [
        'set -eu; umask 077',
        ...(requireTmpfs ? [tmpfsOf(rootQ)] : []),
        `mkdir -- ${dirQ}`,
        `printf '%s' ${shellQuote(runId)} > ${dirQ}/${OWNER_FILE}`,
        ...(requireTmpfs ? [tmpfsOf(dirQ)] : []),
        `mkdir ${dirQ}/input ${dirQ}/output ${dirQ}/temp ${dirQ}/user`,
        `${OWNER_ENV}=${shellQuote(runId)} nohup bash -c ${shellQuote(launch)} >${dirQ}/log 2>&1 </dev/null &`,
        `echo $! > ${dirQ}/pid`,
    ].join('\n');

    const alive = `if ${owned}; then echo QIN_ALIVE=1; else echo QIN_ALIVE=0; fi`;

    // 清理：先核对目录归属，再按进程归属终止，最后删除目录并确认目录已消失。
    const stop = [
        'set -u',
        `d=${dirQ}`,
        `if [ -d "$d" ] && [ ! -L "$d" ] && [ "$(cat "$d/${OWNER_FILE}" 2>/dev/null)" = ${shellQuote(runId)} ]; then`,
        `  if ${owned}; then`,
        '    pkill -TERM -P "$pid" 2>/dev/null || true; kill "$pid" 2>/dev/null || true; i=0',
        `    while ${owned} && [ "$i" -lt 50 ]; do sleep .2; i=$((i+1)); done`,
        `    if ${owned}; then pkill -KILL -P "$pid" 2>/dev/null || true; kill -9 "$pid" 2>/dev/null || true; sleep .5; fi`,
        '  fi',
        '  rm -rf -- "$d"',
        'fi',
        'if [ ! -e "$d" ]; then echo QIN_CLEANED=1; else echo QIN_CLEANED=0; fi',
    ].join('\n');

    const tail = `if [ -f ${dirQ}/log ]; then tail -c 3000 ${dirQ}/log; fi`;
    return { dir, preflight, start, alive, stop, tail };
}

async function writeJson(file, data) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
        await fs.writeFile(temporary, JSON.stringify(data), { mode: 0o600 });
        await fs.rename(temporary, file);
    } finally { await fs.unlink(temporary).catch(() => {}); }
}

const readJson = file => fs.readFile(file, 'utf8').then(JSON.parse).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
});

const bash = script => `bash -c ${shellQuote(script)}`;

export function createComfyPrivate({
    dataDir, authority, readJsonBody, sendJson, allowOrigin = () => () => {},
    openSsh = openTelaSsh, readyTimeoutMs = 150_000, pollMs = 2_000, shm = {},
}) {
    const file = path.join(dataDir, 'comfy-private.json');
    let saved; // { config, run }，不含密码
    let session = null; // 当前内存中的连接
    let status = 'stopped';
    let lastError = '';
    let queue = Promise.resolve();

    const exclusive = task => {
        const next = queue.then(task, task);
        queue = next.catch(() => {});
        return next;
    };
    async function load() {
        saved ??= (await readJson(file)) || { config: null, run: null };
        return saved;
    }
    const persist = () => writeJson(file, saved);
    const publicConfig = () => saved?.config || null;

    async function state({ probe = false } = {}) {
        await load();
        const view = {
            status, config: publicConfig(), lastError,
            url: session?.url || '', dir: session?.dir || saved.run?.dir || '',
            startedAt: session?.startedAt || saved.run?.startedAt || null,
            freeBytes: session?.freeBytes ?? null,
            orphan: Boolean(saved.run && !session && status !== 'starting'),
        };
        if (probe && session && status === 'running') {
            try {
                const { stdout } = await session.ssh.exec(bash(session.scripts.alive), { timeoutMs: 10_000 });
                view.remoteAlive = parseLines(stdout).QIN_ALIVE === '1';
            } catch { view.remoteAlive = false; view.connectionLost = true; }
        }
        return view;
    }

    async function remoteTail(ssh, scripts) {
        try { return (await ssh.exec(bash(scripts.tail), { timeoutMs: 8_000 })).stdout.trim(); }
        catch { return ''; }
    }

    async function waitReady(current) {
        const deadline = Date.now() + readyTimeoutMs;
        for (let round = 1; Date.now() < deadline; round++) {
            try {
                const response = await fetch(`${current.url}/system_stats`, { signal: AbortSignal.timeout(4_000) });
                if (response.ok) return;
            } catch { /* 远端尚未监听，继续等待。 */ }
            if (round % 3 === 0) {
                const { stdout } = await current.ssh.exec(bash(current.scripts.alive), { timeoutMs: 10_000 });
                if (parseLines(stdout).QIN_ALIVE !== '1') throw telaError('远端 ComfyUI 启动后立即退出', 502);
            }
            await sleep(pollMs);
        }
        throw telaError(`等待远端 ComfyUI 就绪超时（${Math.round(readyTimeoutMs / 1000)} 秒）`, 504);
    }

    /** 终止远端进程、删除内存目录并确认已消失。返回是否已确认清理。 */
    async function cleanRemote(ssh, scripts) {
        const { stdout } = await ssh.exec(bash(scripts.stop), { timeoutMs: 30_000 });
        return parseLines(stdout).QIN_CLEANED === '1';
    }

    function releaseLocal(current) {
        current.releaseOrigin?.();
        current.forward?.close();
        current.ssh?.close();
    }

    async function start(body) {
        await load();
        if (session || saved.run) {
            throw telaError(saved.run && !session ? '上次的隐私实例没有清理干净，请先点「停止并清除」' : '隐私实例已在运行', 409);
        }
        const config = parseComfyPrivateConfig(body);
        const password = typeof body.password === 'string' ? body.password : '';
        saved.config = config;
        await persist();
        status = 'starting';
        lastError = '';
        const runId = randomUUID().replaceAll('-', '');
        const scripts = buildScripts(config, runId, shm);
        const current = { runId, scripts, dir: scripts.dir, startedAt: Date.now(), config };
        let launched = false;
        try {
            current.ssh = await openSsh({ ...config, password: password || undefined });

            const check = parseLines((await current.ssh.exec(bash(scripts.preflight), { timeoutMs: 20_000 })).stdout);
            if (check.QIN_TMPFS !== '1') throw telaError('远端 /dev/shm 不是内存盘（tmpfs），无法保证不落盘，已取消启动', 412);
            const free = Number(check.QIN_FREE);
            if (!Number.isFinite(free) || free < config.minFreeMiB * MiB) {
                throw telaError(`远端内存盘剩余 ${Number.isFinite(free) ? Math.floor(free / MiB) : '未知'} MiB，低于设定的 ${config.minFreeMiB} MiB。云容器的 /dev/shm 常被限制得很小，请调大容器共享内存后重试`, 412);
            }
            current.freeBytes = free;
            if (check.QIN_MAIN !== '1') throw telaError('在 ComfyUI 目录里没有找到 main.py，请检查路径', 400);
            if (check.QIN_PORT_BUSY === '1') {
                throw telaError(`远端端口 ${config.remotePort} 已被占用（可能是原有的 ComfyUI）。工作室不会替你停止它，请换一个远端端口`, 409);
            }

            await current.ssh.exec(bash(scripts.start), { timeoutMs: 30_000 });
            launched = true;
            saved.run = { runId, dir: scripts.dir, startedAt: current.startedAt, remotePort: config.remotePort, localPort: config.localPort };
            await persist();

            try { current.forward = await current.ssh.forward(config.remotePort, { localPort: config.localPort }); }
            catch (error) {
                if (/EADDRINUSE/.test(error.message)) throw telaError(`本机端口 ${config.localPort} 已被占用，请换一个本机转发端口`, 409);
                throw error;
            }
            current.url = current.forward.url;
            await waitReady(current);
            current.releaseOrigin = allowOrigin(new URL(current.url).origin);
            session = current;
            status = 'running';
            return state();
        } catch (error) {
            const detail = launched && current.ssh ? await remoteTail(current.ssh, scripts) : '';
            let cleaned = !launched;
            if (launched && current.ssh) {
                try { cleaned = await cleanRemote(current.ssh, scripts); } catch { cleaned = false; }
            }
            releaseLocal(current);
            if (cleaned) { saved.run = null; await persist(); }
            const hint = pythonMissingHint(config, detail);
            status = 'error';
            lastError = error.message + (hint ? `\n${hint}` : '');
            const suffix = cleaned ? '' : '\n远端清理未能确认，请稍后点「停止并清除」重试。';
            throw Object.assign(new Error(error.message + (hint ? `\n${hint}` : '') + (detail ? `\n--- 远端日志 ---\n${detail}` : '') + suffix),
                { statusCode: error.statusCode || 502 });
        }
    }

    async function stop(body = {}) {
        await load();
        if (!saved.run) {
            status = 'stopped';
            return state();
        }
        const { runId } = saved.run;
        const scripts = buildScripts(saved.config, runId, shm);
        const password = typeof body.password === 'string' ? body.password : '';
        const reused = Boolean(session);
        const ssh = session?.ssh || await openSsh({ ...saved.config, password: password || undefined });
        status = 'stopping';
        let cleaned = false;
        try { cleaned = await cleanRemote(ssh, scripts); }
        catch (error) {
            status = 'error';
            lastError = `清理命令未能完成：${error.message}`;
            if (reused) { releaseLocal(session); session = null; } else ssh.close();
            throw telaError(`${lastError}。远端数据仍在内存盘中，请检查连接后重试「停止并清除」`, 502);
        }
        if (reused) { releaseLocal(session); session = null; } else ssh.close();
        if (!cleaned) {
            status = 'error';
            lastError = '远端目录未能确认清除';
            throw telaError(`${lastError}，已保留记录，请重试「停止并清除」`, 502);
        }
        saved.run = null;
        await persist();
        status = 'stopped';
        lastError = '';
        return state();
    }

    async function log() {
        if (!session) throw telaError('隐私实例未运行', 409);
        return { log: await remoteTail(session.ssh, session.scripts) };
    }

    async function routes(req, res, pathname, method) {
        authority(req);
        const route = pathname.slice(API_PREFIX.length) || '/';
        const query = new URL(req.url, 'http://localhost').searchParams;
        if (route === '/state' && method === 'GET') return sendJson(res, 200, await state({ probe: query.get('probe') === '1' }));
        if (route === '/log' && method === 'GET') return sendJson(res, 200, await log());
        if (route === '/start' && method === 'POST') return sendJson(res, 200, await exclusive(async () => start(await readJsonBody(req))));
        if (route === '/stop' && method === 'POST') return sendJson(res, 200, await exclusive(async () => stop(await readJsonBody(req).catch(() => ({})))));
        throw telaError('隐私实例接口不存在', 404);
    }

    return {
        routes, state, start: body => exclusive(() => start(body)), stop: body => exclusive(() => stop(body)), log,
        /** 关闭本机侧连接。远端实例不会被终止，记录保留，下次可在界面里「停止并清除」。 */
        close() { if (session) { releaseLocal(session); session = null; } },
    };
}
