import { spawn } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';

const sshProgram = process.platform === 'win32' ? 'ssh.exe' : 'ssh';
const connectTimeoutMs = 15_000;
const maxCapturedText = 8 * 1024 * 1024;

function validPort(value, label) {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${label}必须在 1–65535 之间`);
    return port;
}

function sshSettings(config) {
    const host = String(config.sshHost || '').trim().replace(/^\[([^\]]+)\]$/, '$1');
    const user = String(config.sshUser || '').trim();
    if (!host || host.startsWith('-') || !/^[\w.:%-]+$/.test(host)) throw new Error('SSH 主机地址无效');
    if (user && !/^[\w.@+\\-]+$/.test(user)) throw new Error('SSH 用户名无效');
    const port = config.sshPort ? validPort(config.sshPort, 'SSH 端口') : null;
    const args = [];
    if (user) args.push('-l', user);
    if (port) args.push('-p', String(port));
    if (config.identityFile) args.push('-i', String(config.identityFile));
    return { host, user, port, args };
}

function startProcess(args) {
    const child = spawn(sshProgram, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const done = new Promise((resolve, reject) => {
        child.once('error', error => reject(error.code === 'ENOENT' ? new Error('本机未找到 OpenSSH 客户端') : error));
        child.once('close', (code, signal) => resolve({ code, signal }));
    });
    child.stdin.on('error', () => {});
    return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, done, stop: () => child.kill() };
}

async function readText(stream, onLog, source) {
    const decoder = new StringDecoder('utf8');
    let text = '';
    let pending = '';
    let truncated = false;
    for await (const chunk of stream) {
        const decoded = decoder.write(chunk);
        if (!truncated) {
            const remaining = maxCapturedText - text.length;
            text += decoded.slice(0, remaining);
            truncated = decoded.length > remaining;
        }
        if (!onLog) continue;
        pending += decoded;
        const lines = pending.split(/\r\n|\n|\r/);
        pending = lines.pop();
        for (const line of lines) if (line) onLog(line, source);
        if (pending.length > 64 * 1024) {
            onLog(pending, source);
            pending = '';
        }
    }
    const ending = decoder.end();
    if (onLog && (pending || ending)) onLog(pending + ending, source);
    return truncated ? `${text}\n[SSH 输出超过捕获上限]` : text + ending;
}

async function collectCommand(transport, { input, output, onLog }) {
    const { stdin, stdout, stderr, done, stop } = transport;
    const readStdout = output ? pipeline(stdout, output).then(() => '') : readText(stdout, onLog, 'stdout');
    const readStderr = readText(stderr, onLog, 'stderr');
    let write = Promise.resolve();
    if (input == null) {
        stdin.end();
    } else {
        const bytes = ArrayBuffer.isView(input) ? Buffer.from(input.buffer, input.byteOffset, input.byteLength) : input;
        const source = typeof bytes === 'string' || Buffer.isBuffer(bytes) ? Readable.from([bytes]) : bytes;
        write = pipeline(source, stdin).catch(error => {
            if (!['EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error.code)) throw error;
            return error;
        });
    }
    try {
        const [{ code, signal }, result, errors, writeError] = await Promise.all([done, readStdout, readStderr, write]);
        if (code !== 0 || signal) {
            const detail = errors.trim();
            throw Object.assign(new Error(`SSH 命令退出（${signal || code || '状态未知'}）${detail ? `\n${detail}` : ''}`), {
                exitCode: code, signal, stdout: result, stderr: errors,
            });
        }
        if (writeError) throw writeError;
        return { stdout: result, stderr: errors };
    } catch (error) {
        stop();
        throw error;
    }
}

async function runCommand(open, options = {}) {
    const { timeoutMs = 120_000 } = options;
    let transport;
    let timer;
    let timedOut = false;
    const operation = (async () => {
        transport = await open();
        if (timedOut) {
            transport.done.catch(() => {});
            transport.stop();
            return;
        }
        return collectCommand(transport, options);
    })();
    if (!timeoutMs) return operation;
    try {
        return await Promise.race([operation, new Promise((_, reject) => {
            timer = setTimeout(() => {
                timedOut = true;
                transport?.stop();
                reject(new Error(`SSH 命令超时（${Math.ceil(timeoutMs / 1000)} 秒）`));
            }, timeoutMs);
            timer.unref();
        })]);
    } finally {
        clearTimeout(timer);
    }
}

function configValues(text) {
    const values = new Map();
    for (const line of text.split(/\r?\n/)) {
        const space = line.indexOf(' ');
        if (space > 0) values.set(line.slice(0, space), line.slice(space + 1));
    }
    return values;
}

function knownHostsPaths(values) {
    const globalSsh = process.platform === 'win32' ? path.join(process.env.ProgramData || 'C:\\ProgramData', 'ssh') : '/etc/ssh';
    const userSsh = path.join(homedir(), '.ssh');
    const paths = new Set();
    for (const [key, dir] of [['userknownhostsfile', userSsh], ['globalknownhostsfile', globalSsh]]) {
        const value = values.get(key);
        if (!value) {
            const name = key.startsWith('user') ? 'known_hosts' : 'ssh_known_hosts';
            paths.add(path.join(dir, name)).add(path.join(dir, `${name}2`));
            continue;
        }
        if (value === 'none') continue;
        const expanded = value.replaceAll('__PROGRAMDATA__', process.env.ProgramData || 'C:\\ProgramData')
            .replace(/(^|\s)~(?=[/\\])/g, `$1${homedir()}`);
        // OpenSSH 的默认路径在用户目录含空格时也可能不加引号。
        const safeHome = '\u0001';
        const safeGlobal = '\u0002';
        const escaped = expanded.replaceAll(homedir(), safeHome).replaceAll(globalSsh, safeGlobal);
        for (const entry of escaped.match(/"[^"]+"|\S+/g) || []) {
            paths.add(entry.replace(/^"|"$/g, '').replaceAll(safeHome, homedir()).replaceAll(safeGlobal, globalSsh));
        }
    }
    return paths;
}

function hostMatches(pattern, hostname) {
    if (pattern.startsWith('|1|')) {
        const [, , salt, digest] = pattern.split('|');
        return Boolean(salt && digest && createHmac('sha1', Buffer.from(salt, 'base64')).update(hostname).digest('base64') === digest);
    }
    const glob = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.');
    return new RegExp(`^${glob}$`, 'i').test(hostname);
}

async function trustedKeys(hostname, values) {
    const files = await Promise.all([...knownHostsPaths(values)].map(file => readFile(file, 'utf8').catch(() => '')));
    const keys = [];
    for (const line of files.join('\n').split(/\r?\n/)) {
        const fields = line.trim().split(/\s+/);
        if (!fields[0] || fields[0].startsWith('#')) continue;
        const marker = fields[0].startsWith('@') ? fields.shift() : '';
        if (marker && marker !== '@revoked') continue;
        const [hosts, type, key] = fields;
        if (!type || !key) continue;
        const patterns = hosts.split(',');
        if (!patterns.some(pattern => !pattern.startsWith('!') && hostMatches(pattern, hostname))) continue;
        if (patterns.some(pattern => pattern.startsWith('!') && hostMatches(pattern.slice(1), hostname))) continue;
        keys.push({ key: Buffer.from(key, 'base64'), type, revoked: Boolean(marker) });
    }
    return keys;
}

async function passwordClient(settings, config) {
    const { default: ssh2 } = await import('ssh2').catch(error => {
        if (error.code === 'ERR_MODULE_NOT_FOUND') throw new Error('请在工作室目录运行 npm ci，安装 SSH 密码登录所需组件');
        throw error;
    });
    const values = await runCommand(() => startProcess(['-G', ...settings.args, '--', settings.host]), { timeoutMs: connectTimeoutMs })
        .then(result => configValues(result.stdout)).catch(() => new Map());
    if (['proxycommand', 'proxyjump'].some(key => values.has(key) && values.get(key) !== 'none')) {
        throw new Error('密码连接需要可直达的 SSH 主机。带跳板的 SSH 配置可用系统 OpenSSH 密钥连接');
    }
    const host = values.get('hostname') || settings.host;
    const port = settings.port || Number(values.get('port')) || 22;
    const username = settings.user || values.get('user') || process.env.USERNAME || process.env.USER;
    if (!username) throw new Error('请填写 SSH 用户名');
    const lookupHost = values.get('hostkeyalias') || (port === 22 ? host : `[${host}]:${port}`);
    const expected = String(config.hostFingerprint || '').trim().replace(/=+$/, '');
    if (expected && !/^SHA256:[A-Za-z0-9+/]{43}$/.test(expected)) throw new Error('SSH 主机指纹须填写 OpenSSH 的 SHA256 格式');
    const keys = await trustedKeys(lookupHost, values);
    const allowed = keys.filter(key => !key.revoked);
    if (!expected && !allowed.length) throw new Error('SSH 主机未出现在已知主机记录中。请填写服务器的 SHA256 指纹');
    const algorithms = [...new Set(allowed.flatMap(({ type }) => type === 'ssh-rsa' ? ['rsa-sha2-512', 'rsa-sha2-256'] : [type]))]
        .filter(type => /^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|rsa-sha2-(256|512))$/.test(type));
    const client = new ssh2.Client();
    let rejected = '';
    client.on('error', () => {});
    try {
        const ready = once(client, 'ready');
        client.connect({
            host, port, username, password: config.password, readyTimeout: connectTimeoutMs,
            keepaliveInterval: 15_000, keepaliveCountMax: 3, tryKeyboard: true,
            algorithms: algorithms.length ? { serverHostKey: { prepend: algorithms } } : undefined,
            hostVerifier(key) {
                const actual = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
                if (keys.some(entry => entry.revoked && entry.key.equals(key))) {
                    rejected = 'SSH 服务器的主机密钥已撤销';
                    return false;
                }
                if (expected ? actual === expected : allowed.some(entry => entry.key.equals(key))) return true;
                rejected = `SSH 主机指纹校验失败（服务器返回 ${actual}）`;
                return false;
            },
        });
        client.on('keyboard-interactive', (_name, _instructions, _language, prompts, finish) => {
            finish(prompts.length === 1 && /^\s*(?:password|[\w.@-]+(?:'s)? password)\s*[:：]?\s*$/i.test(prompts[0].prompt)
                && !prompts[0].echo ? [config.password] : []);
        });
        await ready;
    } catch (error) {
        client.destroy();
        throw rejected ? new Error(rejected) : error;
    }
    return client;
}

function ssh2Exec(client, command) {
    return new Promise((resolve, reject) => client.exec(command, (error, channel) => {
        if (error) return reject(error);
        const done = new Promise((resolveDone, rejectDone) => {
            channel.once('error', rejectDone);
            channel.once('close', (code, signal) => resolveDone({ code, signal }));
        });
        resolve({ stdin: channel, stdout: channel, stderr: channel.stderr, done, stop: () => channel.destroy() });
    }));
}

function relay(socket, remote, report) {
    const stop = () => remote.stop();
    if (socket.destroyed) return stop();
    socket.on('error', stop).once('close', stop);
    remote.stdout.on('error', () => socket.destroy()).pipe(socket);
    remote.stdin.on('error', () => socket.destroy());
    socket.pipe(remote.stdin);
    if (remote.stderr) readText(remote.stderr, report, 'stderr').catch(() => {});
    remote.done.then(({ code, signal }) => {
        if (code || signal) socket.destroy();
    }, () => socket.destroy());
}

export async function openTelaSsh(config, { log } = {}) {
    const settings = sshSettings(config);
    const openssh = ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=12',
        '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'ClearAllForwardings=yes', ...settings.args];
    const client = config.password ? await passwordClient(settings, config) : null;
    const active = new Set();
    const forwards = new Set();
    let closed = false;

    function track(transport) {
        active.add(transport);
        transport.done.then(() => active.delete(transport), () => active.delete(transport));
        if (closed) transport.stop();
        return transport;
    }

    function close() {
        closed = true;
        for (const release of forwards) release();
        for (const transport of active) transport.stop();
        client?.destroy();
    }

    async function exec(command, options = {}) {
        if (closed) throw new Error('Tela SSH 连接已关闭');
        if (typeof command !== 'string' || !command.trim()) throw new Error('SSH 命令为空');
        return runCommand(async () => track(client ? await ssh2Exec(client, command)
            : startProcess([...openssh, '--', settings.host, command])), options);
    }

    // localPort 为 0 时由系统分配；ComfyUI 隐私实例需要固定本地端口，已保存的地址才能跨次启动复用。
    async function forward(portValue, { localPort = 0 } = {}) {
        if (closed) throw new Error('Tela SSH 连接已关闭');
        const port = validPort(portValue, 'Tela 端口');
        if (localPort !== 0) validPort(localPort, '本机转发端口');
        const sockets = new Set();
        const server = net.createServer({ allowHalfOpen: true }, socket => {
            sockets.add(socket);
            socket.on('error', () => {}).once('close', () => sockets.delete(socket));
            if (!client) {
                relay(socket, track(startProcess([...openssh, '-W', `127.0.0.1:${port}`, '--', settings.host])), log);
                return;
            }
            try {
                client.forwardOut('127.0.0.1', socket.remotePort, '127.0.0.1', port, (error, channel) => {
                    if (error) {
                        log?.(error.message, 'stderr');
                        return socket.destroy();
                    }
                    const done = once(channel, 'close').then(() => ({}));
                    relay(socket, track({ stdin: channel, stdout: channel, done, stop: () => channel.destroy() }), log);
                });
            } catch (error) {
                log?.(error.message, 'stderr');
                socket.destroy();
            }
        });
        const release = () => {
            forwards.delete(release);
            for (const socket of sockets) socket.destroy();
            server.close();
        };
        try {
            const ready = once(server, 'listening');
            server.listen(localPort, '127.0.0.1');
            await ready;
            if (closed) throw new Error('Tela SSH 连接已关闭');
            forwards.add(release);
            return { url: `http://127.0.0.1:${server.address().port}`, close: release };
        } catch (error) {
            release();
            throw error;
        }
    }

    if (client) client.once('close', close);
    return { exec, forward, close };
}
