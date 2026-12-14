import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { openTelaSsh } from './tela-ssh.mjs';
import { shellQuote, telaError, telaPathExpression } from './tela-protocol.mjs';

const MAX_START_MS = 120_000;
const TRANSFER_MS = 300_000;

function collectProcess(child, { timeoutMs = 20_000, onLog } = {}) {
    return new Promise((resolve, reject) => {
        let stdout = '', stderr = '';
        const keep = (current, data) => (current + data).slice(-4 * 1024 * 1024);
        child.stdout?.setEncoding('utf8').on('data', data => { stdout = keep(stdout, data); onLog?.(data); });
        child.stderr?.setEncoding('utf8').on('data', data => { stderr = keep(stderr, data); onLog?.(data); });
        const timer = timeoutMs ? setTimeout(() => child.kill(), timeoutMs) : null;
        child.once('error', err => { clearTimeout(timer); reject(err); });
        child.once('close', (code, signal) => {
            clearTimeout(timer);
            if (code === 0) resolve({ stdout, stderr });
            else reject(new Error(stderr.trim().slice(-1200) || `进程退出：${code ?? signal}`));
        });
    });
}

function expandHome(value, homeDir) {
    if (value === '~') return homeDir;
    return /^~[/\\]/.test(value) ? value.replace(/^~/, homeDir) : value;
}

async function localEnvironment(script) {
    if (!script) return process.env;
    script = path.resolve(expandHome(script, os.homedir()));
    if (!(await fs.stat(script)).isFile()) throw telaError('环境激活脚本必须是文件');
    if (process.platform === 'win32') {
        if (!/\.(cmd|bat)$/i.test(script) || /[%!"]/.test(script)) throw telaError('Windows 激活脚本须为 .bat 或 .cmd，路径不能含 %, ! 或双引号');
        const { stdout } = await collectProcess(spawn('cmd.exe', ['/d', '/s', '/c', `""${script}" >nul && set"`],
            { windowsHide: true, windowsVerbatimArguments: true }));
        return Object.fromEntries(stdout.split(/\r?\n/).flatMap(line => {
            const equals = line.indexOf('=');
            return equals > 0 ? [[line.slice(0, equals), line.slice(equals + 1)]] : [];
        }));
    }
    const child = spawn('bash', ['-c', 'set -a; . "$1" >&2 && env -0', 'tela', script], { windowsHide: true });
    const { stdout } = await collectProcess(child);
    return Object.fromEntries(stdout.split('\0').filter(line => line.includes('=')).map(line => {
        const equals = line.indexOf('=');
        return [line.slice(0, equals), line.slice(equals + 1)];
    }));
}

// tela refmod 默认把模块存为 $TELA_MODELS/refmods/<名称>.safetensors，界面只需要名称。
const refmodNames = files => files.map(file => path.posix.basename(file).replace(/.safetensors$/i, '')).sort();

async function localModels(root) {
    async function scan(folder, depth = 0) {
        if (depth > 12) return [];
        const files = [];
        const entries = await fs.readdir(path.join(root, folder), { withFileTypes: true }).catch(err => {
            if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return [];
            throw err;
        });
        for (const entry of entries) {
            const relative = path.posix.join(folder, entry.name);
            if (entry.isDirectory()) files.push(...await scan(relative, depth + 1));
            else if (/\.safetensors$/i.test(entry.name) && (entry.isFile() ||
                (entry.isSymbolicLink() && (await fs.stat(path.join(root, relative)).catch(() => null))?.isFile()))) files.push(relative);
        }
        return files;
    }
    const [diffusion, unet, checkpoints, loras, refmods] = await Promise.all(['diffusion_models', 'unet', 'checkpoints', 'loras', 'refmods'].map(folder => scan(folder)));
    return { checkpoints: [...diffusion, ...unet, ...checkpoints].sort(), loras: loras.sort(), refmods: refmodNames(refmods) };
}

function createLocalRunner(config, env, log) {
    const requested = expandHome(config.executable, os.homedir());
    const executable = /[/\\]/.test(requested) ? path.resolve(requested) : requested;
    const cwd = path.isAbsolute(executable) ? path.dirname(executable) : undefined;
    const makeProcess = args => spawn(executable, args.map(String), { env, cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let child;
    let exitError;
    return {
        join: path.join,
        url: `http://127.0.0.1:${config.servePort}`,
        async version() {
            const result = await collectProcess(makeProcess(['--version']));
            return (result.stdout || result.stderr).trim();
        },
        async info() {
            const fallback = path.join(os.homedir(), '.tela', 'models');
            const modelsDir = path.resolve(expandHome(config.modelsDir || env.TELA_MODELS ||
                ((await fs.stat(fallback).catch(() => null))?.isDirectory() ? fallback : path.join(os.homedir(), 'ComfyUI', 'models')), os.homedir()));
            return { modelsDir, models: await localModels(modelsDir) };
        },
        async start(args) {
            exitError = null;
            child = makeProcess(args);
            child.stdout.setEncoding('utf8').on('data', log);
            child.stderr.setEncoding('utf8').on('data', log);
            child.once('error', err => { exitError = err; });
            child.once('exit', (code, signal) => { exitError ||= new Error(`Tela serve 已退出：${code ?? signal}`); });
        },
        startupError: () => exitError,
        async stop() {
            if (child?.pid && child.exitCode === null && child.signalCode === null) {
                const stopped = new Promise(resolve => child.once('exit', resolve));
                child.kill();
                await Promise.race([stopped, sleep(2_000)]);
            }
            child = null;
        },
        isManaged: () => Boolean(child?.pid && child.exitCode === null && child.signalCode === null),
        async cli(args) { return collectProcess(makeProcess(args), { timeoutMs: 0, onLog: log }); },
        async stage(dir) { return dir; },
        async download() {},
        async cleanup() {},
        close() { child?.kill(); },
    };
}

const REMOTE_TOKEN = 'QIN_TELA_STUDIO_OWNER';

async function createRemoteRunner(config, log, instanceId, openSsh) {
    const ssh = await openSsh(config, { log });
    let forward;
    try { forward = await ssh.forward(config.servePort); }
    catch (err) { ssh.close(); throw err; }
    const execute = (command, options) => ssh.exec(command, options);
    const prepareEnv = config.environment ? `. ${telaPathExpression(config.environment)} >&2 && ` : '';
    const executable = telaPathExpression(config.executable);
    const native = args => `${prepareEnv}exec ${executable} ${args.map(shellQuote).join(' ')}`;
    const stateDir = `"$HOME"/.qin-tela-studio-${instanceId}/serve-${config.servePort}`;
    const declareDir = `d=${stateDir};`;
    const readPid = 'read -r pid < "$d/pid" && case "$pid" in (""|*[!0-9]*) false;; (*) true;; esac';
    const owned = `${readPid} && grep -zFxq ${shellQuote(`${REMOTE_TOKEN}=${instanceId}`)} "/proc/$pid/environ" 2>/dev/null`;
    let monitorState;
    let exitError;
    const runner = {
        join: path.posix.join,
        url: forward.url,
        async version() {
            const { stdout, stderr } = await execute(native(['--version']), { timeoutMs: 20_000 });
            return (stdout || stderr).trim();
        },
        async info() {
            const root = config.modelsDir
                ? `root=${telaPathExpression(config.modelsDir)};`
                : 'root=${TELA_MODELS:-"$HOME/.tela/models"}; if [ -z "${TELA_MODELS:-}" ] && [ ! -d "$root" ]; then root="$HOME/ComfyUI/models"; fi;';
            const scan = `if [ -d "$root" ]; then cd "$root" || exit 1; root=$(pwd -P); fi; printf '%s\\0' "$root";
                if [ -d "$root" ]; then for dir in diffusion_models unet checkpoints loras refmods; do
                    if [ -d "$dir" ]; then find -L "$dir" -type f -iname '*.safetensors' -print0; fi
                done; fi`;
            const { stdout } = await execute(`${prepareEnv}sh -c ${shellQuote(`${root} ${scan}`)}`, { timeoutMs: 30_000 });
            const [modelsDir, ...files] = stdout.split('\0');
            const models = { checkpoints: [], loras: [], refmods: [] };
            for (const file of files.filter(Boolean).sort()) {
                if (file.startsWith('refmods/')) models.refmods.push(file);
                else models[file.startsWith('loras/') ? 'loras' : 'checkpoints'].push(file);
            }
            models.refmods = refmodNames(models.refmods);
            return { modelsDir, models };
        },
        async start(args) {
            exitError = null;
            const launch = native(args);
            await execute(`${declareDir} umask 077; mkdir -p "$d" || exit 1;
                if ${owned}; then exit 0; fi;
                ${REMOTE_TOKEN}=${shellQuote(instanceId)} nohup bash -c ${shellQuote(launch)} >"$d/log" 2>&1 </dev/null & echo $! > "$d/pid"`, { timeoutMs: 20_000 });
            runner.monitor(true);
        },
        startupError: () => exitError,
        async stop() {
            await execute(`${declareDir} if ${owned}; then kill "$pid"; i=0;
                while kill -0 "$pid" 2>/dev/null && ${owned} && [ "$i" -lt 30 ]; do sleep .2; i=$((i+1)); done;
                if ${owned}; then exit 1; fi; rm -f "$d/pid"; fi`, { timeoutMs: 10_000 });
        },
        async isManaged() {
            const { stdout } = await execute(`${declareDir} if ${owned}; then printf yes; fi`, { timeoutMs: 8_000 });
            return stdout === 'yes';
        },
        monitor(starting = false) {
            if (monitorState) return;
            const ticket = { running: true };
            monitorState = ticket;
            void (async () => {
                let offset = 0;
                while (ticket.running) {
                    try {
                        const { stdout } = await execute(`${declareDir} if [ -f "$d/log" ]; then wc -c < "$d/log";
                            tail -c +${offset + 1} "$d/log" | head -c 65536; else printf '0\\n'; fi`, { timeoutMs: 8_000 });
                        const divider = stdout.indexOf('\n');
                        const size = Number(stdout.slice(0, divider));
                        const delta = stdout.slice(divider + 1);
                        if (divider >= 0 && size < offset) offset = 0;
                        else if (divider >= 0 && delta) { offset += Buffer.byteLength(delta); log(delta); }
                        if (starting && !(await runner.isManaged())) {
                            // ssh 可能先返回，再轮到服务进程 exec 并设置进程环境。
                            if (ticket.checked) exitError = new Error('远端 Tela serve 已退出，请查看服务日志');
                            ticket.checked = true;
                        }
                    } catch {
                        // 进度日志的临时丢失不影响正在执行的渲染。
                    }
                    if (ticket.running) await sleep(1_000, undefined, { ref: false });
                }
            })();
        },
        endMonitor() { if (monitorState) monitorState.running = false; monitorState = null; },
        async cli(args) { return execute(native(args), { timeoutMs: 0, onLog: log }); },
        async stage(localDir, assetDir, ids, hasNegativePrompt = false) {
            const { stdout } = await execute('umask 077; mktemp -d "${TMPDIR:-/tmp}/qin_tela_XXXXXXXX"', { timeoutMs: 10_000 });
            const dir = stdout.trim();
            if (!dir.startsWith('/') || !/\/qin_tela_[a-zA-Z0-9]+$/.test(dir)) throw new Error('SSH 没有返回可用的远程任务目录');
            try {
                const promptFiles = hasNegativePrompt ? ['prompt.txt', 'prompt-neg.txt'] : ['prompt.txt'];
                for (const id of [...ids, ...promptFiles]) {
                    const input = createReadStream(path.join(promptFiles.includes(id) ? localDir : assetDir, id));
                    await execute(`umask 077; cat > ${shellQuote(path.posix.join(dir, id))}`, { input, timeoutMs: TRANSFER_MS });
                }
            } catch (err) {
                await runner.cleanup(dir);
                throw err;
            }
            return dir;
        },
        async download(source, destination) {
            await execute(`test -s ${shellQuote(source)} && cat -- ${shellQuote(source)}`,
                { output: createWriteStream(destination), timeoutMs: TRANSFER_MS });
        },
        async privateRender({ dir, files, args, outputKind, maxBytes, reserve }) {
            if (!/^\/dev\/shm\/qdc_tela_[a-f0-9]{32}$/.test(dir)) throw telaError('隐私任务目录无效');
            if (outputKind !== 'image' && outputKind !== 'video') throw telaError('隐私任务输出类型无效');
            const marker = path.posix.basename(dir);
            const target = path.posix.join(dir, outputKind === 'image' ? 'output.png' : 'output.mp4');
            const tooLarge = '生成的成品超过隐私传输单文件上限';
            const quotedDir = shellQuote(dir);
            const ownerFile = shellQuote(path.posix.join(dir, '.qin-tela-owner'));
            let inputBytes = 0;
            const copyCommands = files.map(({ name, size }) => {
                if (!/^(?:prompt(?:-neg)?\.txt|[a-f0-9-]{36}\.[a-z0-9]+)$/.test(name) || !Number.isSafeInteger(size) || size <= 0) {
                    throw telaError('隐私任务素材无效');
                }
                inputBytes += size;
                const dest = shellQuote(path.posix.join(dir, name));
                return `head -c ${size} > ${dest}; test "$(wc -c < ${dest})" -eq ${size}`;
            });
            const script = [
                'set -eu; umask 077',
                'test "$(stat -f -c %T /dev/shm)" = tmpfs || { echo "隐私运行需要可用的 /dev/shm tmpfs" >&2; exit 1; }',
                `test "$(df -PB1 /dev/shm | awk 'END{print $4}')" -ge ${inputBytes} || { echo '远端 tmpfs 空间不足，请缩小隐私素材' >&2; exit 1; }`,
                `mkdir -- ${quotedDir}`,
                `cleanup() { rm -rf -- ${quotedDir}; }; trap cleanup EXIT; trap 'exit 1' HUP INT TERM`,
                `printf '%s' ${shellQuote(marker)} > ${ownerFile}; test "$(stat -f -c %T ${quotedDir})" = tmpfs`,
                ...copyCommands,
                ...(config.environment ? [`. ${telaPathExpression(config.environment)} >&2`] : []),
                `binary=$(command -v ${executable}); binary=$(readlink -f -- "$binary"); test -x "$binary"`,
                `export TMPDIR=${quotedDir} TMP=${quotedDir} TEMP=${quotedDir}`,
                `cd -- ${quotedDir}`,
                'render_start=$(date +%s%3N)',
                `"$binary" ${args.map(shellQuote).join(' ')} </dev/null >&2`,
                'render_end=$(date +%s%3N); printf "\\nQDC_TELA_RENDER_MS=%s\\n" "$((render_end-render_start))" >&2',
                `test -f ${shellQuote(target)}; test ! -L ${shellQuote(target)}; test -s ${shellQuote(target)}; test "$(stat -c %s ${shellQuote(target)})" -le ${maxBytes} || { echo ${shellQuote(tooLarge)} >&2; exit 1; }; cat -- ${shellQuote(target)}`,
            ].join('\n');
            const chunks = [];
            let size = 0;
            const output = new Writable({
                write(chunk, _encoding, callback) {
                    try {
                        if (size + chunk.length > maxBytes) throw telaError(tooLarge, 413);
                        reserve.add(chunk.length);
                        size += chunk.length;
                        chunks.push(chunk);
                        callback();
                    } catch (error) { callback(error); }
                },
            });
            const input = Readable.from((async function* () {
                for (const file of files) {
                    if (Buffer.isBuffer(file.buffer)) yield file.buffer;
                    else yield* createReadStream(file.sourcePath);
                }
            })());
            const start = Date.now();
            try {
                const { stderr } = await execute(`bash -c ${shellQuote(script)}`, { input, output, timeoutMs: 0, onLog: log });
                if (!size) throw telaError('Tela 输出文件为空');
                const reported = Number(stderr.match(/QDC_TELA_RENDER_MS=(\d+)/)?.[1]);
                return { buffer: Buffer.concat(chunks, size), durationMs: reported > 0 ? reported : Date.now() - start };
            } finally {
                // 正常情况下远端 shell 的 EXIT trap 立即清理。传输异常时再通过唯一任务标记尝试精确清理。
                const cleanup = `if [ -d ${quotedDir} ] && [ ! -L ${quotedDir} ] && [ "$(cat ${ownerFile} 2>/dev/null)" = ${shellQuote(marker)} ]; then rm -rf -- ${quotedDir}; fi; test ! -e ${quotedDir}`;
                try { await execute(cleanup, { timeoutMs: 10_000 }); }
                catch {
                    try { await execute(cleanup, { timeoutMs: 10_000 }); }
                    catch { log?.('隐私任务的远端 tmpfs 清理暂时无法确认，请检查 SSH 连接。'); }
                }
            }
        },
        async cleanup(dir) {
            if (dir?.startsWith('/') && /\/qin_tela_[a-zA-Z0-9]+$/.test(dir)) {
                await execute(`rm -rf -- ${shellQuote(dir)}`, { timeoutMs: 10_000 }).catch(() => {});
            }
        },
        close() { runner.endMonitor(); forward.close(); ssh.close(); },
    };
    return runner;
}

export async function createTelaRunner(config, log, instanceId, { openSsh = openTelaSsh } = {}) {
    return config.mode === 'ssh'
        ? createRemoteRunner(config, log, instanceId, openSsh)
        : createLocalRunner(config, await localEnvironment(config.environment), log);
}

export async function telaRequest(runner, endpoint, data) {
    const body = data === undefined ? undefined : JSON.stringify(data);
    const response = await fetch(runner.url + endpoint, {
        method: endpoint === '/health' ? 'GET' : 'POST',
        headers: body === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
        body,
        redirect: 'error',
        signal: endpoint === '/render' ? undefined : AbortSignal.timeout(endpoint === '/free' ? 120_000 : 1_500),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw telaError(result.error || `Tela 返回 HTTP ${response.status}`, 502);
    return result;
}

// Tela v0.5 起的 OpenAI 兼容视频接口。响应形如 { id, status, progress }，失败时形如 { error: { message } }。
async function telaApi(runner, method, endpoint, data, timeoutMs = 15_000) {
    const body = data === undefined ? undefined : JSON.stringify(data);
    const response = await fetch(runner.url + endpoint, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let result = {};
    try { result = text ? JSON.parse(text) : {}; } catch { /* 非 JSON 的错误页按状态码处理 */ }
    return { status: response.status, ok: response.ok, result };
}

const apiErrorMessage = (result, status) => String(result?.error?.message ?? result?.error ?? `Tela 返回 HTTP ${status}`);

/**
 * 提交视频任务到 /v1/videos。旧版 Tela（v0.4.x）没有该路由，返回 null 让调用方回退到 /render。
 * /v1/videos 由服务端决定输出位置，因此请求体不带 out。
 */
export async function submitTelaVideo(runner, data) {
    const { out, ...request } = data;
    const { status, ok, result } = await telaApi(runner, 'POST', '/v1/videos', request, 30_000);
    if (status === 404 || status === 405) return null;
    if (!ok || !result.id) throw telaError(apiErrorMessage(result, status), status === 503 ? 503 : 502);
    return result;
}

/** 轮询任务直到完成或失败；进度变化通过 onProgress 回调。服务进程退出或连续无响应时抛出错误。 */
export async function waitForTelaVideo(runner, id, { onProgress, intervalMs = 1_000, maxFailures = 8 } = {}) {
    let failures = 0;
    let lastProgress = -1;
    for (;;) {
        const exited = runner.startupError?.();
        if (exited) throw exited;
        let reply;
        try {
            reply = await telaApi(runner, 'GET', `/v1/videos/${encodeURIComponent(id)}`);
            failures = 0;
        } catch (err) {
            if (++failures >= maxFailures) throw telaError(`无法读取 Tela 任务状态：${err.message}`, 502);
            await sleep(intervalMs);
            continue;
        }
        const { status, ok, result } = reply;
        if (!ok) throw telaError(apiErrorMessage(result, status), 502);
        if (Number.isFinite(result.progress) && result.progress !== lastProgress) {
            lastProgress = result.progress;
            onProgress?.(result);
        }
        if (result.status === 'completed') return result;
        if (result.status === 'failed') throw telaError(apiErrorMessage(result, status), 502);
        await sleep(intervalMs);
    }
}

const IMAGE_RENDER_TIMEOUT_MS = 30 * 60_000;

/**
 * 调用 Tela v0.5 的同步图片接口（/v1/images/generations 或 /v1/images/edits），把返回的 b64_json 解码写入 destination。
 * 图片接口没有任务轮询，请求会一直挂到出图完成，因此使用较长的超时。
 */
export async function renderTelaImage(runner, endpoint, data, destination) {
    const { out, ...request } = data;
    const { status, ok, result } = await telaApi(runner, 'POST', endpoint, request, IMAGE_RENDER_TIMEOUT_MS);
    if (status === 404 || status === 405) throw telaError('当前 Tela 服务没有图片接口，图片输出需要 Tela v0.5 及以上版本', 409);
    if (!ok) throw telaError(apiErrorMessage(result, status), 502);
    const encoded = result?.data?.[0]?.b64_json;
    if (typeof encoded !== 'string' || !encoded) throw telaError('Tela 没有返回图片数据', 502);
    await fs.writeFile(destination, Buffer.from(encoded, 'base64'), { mode: 0o600 });
    return { ok: true, ...result.tela };
}

/** 通过 HTTP 把成片流式写入本地文件（SSH 模式下经由端口转发）。 */
export async function downloadTelaVideo(runner, id, destination) {
    const response = await fetch(`${runner.url}/v1/videos/${encodeURIComponent(id)}/content`, {
        redirect: 'error', signal: AbortSignal.timeout(TRANSFER_MS),
    });
    if (!response.ok || !response.body) {
        const text = await response.text().catch(() => '');
        let message = `Tela 返回 HTTP ${response.status}`;
        try { message = apiErrorMessage(JSON.parse(text), response.status); } catch { /* 保留状态码提示 */ }
        throw telaError(message, 502);
    }
    await pipeline(Readable.fromWeb(response.body), createWriteStream(destination, { mode: 0o600 }));
}

/** 释放服务端保留的任务与临时 MP4。失败不影响已完成的成片，尽力而为即可。 */
export async function deleteTelaVideo(runner, id) {
    try { await telaApi(runner, 'DELETE', `/v1/videos/${encodeURIComponent(id)}`, undefined, 10_000); }
    catch { /* 服务端会在任务数超限时自行淘汰最早的记录 */ }
}

export async function fetchTelaRefMods(runner) {
    try {
        const { ok, result } = await telaApi(runner, 'GET', '/v1/refmods', undefined, 5_000);
        if (!ok || !Array.isArray(result?.data)) return null;
        return result.data.map(item => String(item?.id || '').trim()).filter(Boolean).sort();
    } catch { return null; }
}

export async function telaHealth(runner) {
    try {
        const data = await telaRequest(runner, '/health');
        return data.ready && Number.isInteger(data.abi_version) ? data : null;
    } catch { return null; }
}

export async function waitForTela(runner, args) {
    await runner.start(args);
    const deadline = Date.now() + MAX_START_MS;
    do {
        if (runner.startupError()) throw runner.startupError();
        const health = await telaHealth(runner);
        if (health) return health;
        await sleep(650);
    } while (Date.now() < deadline);
    throw new Error('Tela serve 启动超时，请检查 GPU、模型文件、FFmpeg 和端口');
}
