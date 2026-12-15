import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { assertOriginAllowed, fetchUpstream } from './outbound-policy.mjs';
import { assetTypes, assetIdPattern, parseTelaConfig, parseTelaRender, parseRefModBuild, buildRefModArgs, buildTelaRender, comfyTarget, telaError, telaVersionAtLeast } from './tela-protocol.mjs';
import {
    createTelaRunner, deleteTelaVideo, downloadTelaVideo, fetchTelaRefMods, renderTelaImage, submitTelaVideo, telaHealth, telaRequest, waitForTela, waitForTelaVideo,
} from './tela-execution.mjs';
import { createPrivateMediaCache, privateLimits, privateMediaMaxBytes, privateResultMaxBytes, sendPrivateMedia } from './tela-private-media.mjs';

const api = '/api/studio/tela';
const handoffs = new AsyncLocalStorage();
const emptyModels = { checkpoints: [], loras: [], refmods: [] };
const maxAsset = 256 * 1024 * 1024;
const pngHeader = Buffer.from('89504e470d0a1a0a', 'hex');
const inProgress = job => job.status === 'queued' || job.status === 'running';
const readJson = file => fs.readFile(file, 'utf8').then(JSON.parse).catch(err => {
    if (err.code === 'ENOENT') return null;
    throw err;
});

async function writeJson(file, data) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temporary = file + '.' + randomUUID() + '.tmp';
    try {
        await fs.writeFile(temporary, JSON.stringify(data), { mode: 0o600 });
        await fs.rename(temporary, file);
    } finally { await fs.unlink(temporary).catch(() => {}); }
}

export function withTelaHandoff(handler, run) {
    return handoffs.run(handler, run);
}

export async function submitComfyWithTela(base, submit) {
    const handoff = handoffs.getStore();
    return handoff ? handoff(base, submit) : submit();
}

function normalizeComfy(input) {
    const base = comfyTarget(input);
    if (!base) return '';
    const url = new URL(base);
    if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
    return url.href.replace(/\/+$/, '').replace(/\/api$/, '');
}

export function comfyPromptBase(url) {
    if (!/\/prompt\/?$/.test(url.pathname)) return '';
    return comfyTarget(url.origin + url.pathname.replace(/\/prompt\/?$/, ''));
}

export function createTelaWorkspace({ dataDir, storage, readJsonBody, sendJson, serveStaticFile, authority,
    frontendEnabled, frontendDefaultPort, runnerFactory = createTelaRunner }) {
    const sessions = new Map();
    const gates = new Map();
    const frontendFile = path.join(dataDir, 'tela-frontend.json');
    async function loadInstanceId() {
        const file = path.join(dataDir, 'tela-instance.json');
        const stored = await readJson(file);
        if (/^[a-f0-9]{32}$/.test(stored?.id || '')) return stored.id;
        const id = randomUUID().replaceAll('-', '');
        await writeJson(file, { id });
        return id;
    }
    let instanceIdReady;
    let frontend;
    let frontendPort = frontendEnabled ? frontendDefaultPort : null;
    let mainServer;
    let frontendPending = false;
    let closing = false;
    const frontendServers = new Set();
    const userRoot = uid => path.join(dataDir, 'users', uid, 'tela');
    const assetRoot = uid => path.join(userRoot(uid), 'assets');
    const configPath = uid => path.join(userRoot(uid), 'connection.json');
    const privacyPath = uid => path.join(userRoot(uid), 'privacy.json');
    const privateBytes = () => [...sessions.values()].reduce((sum, session) => sum + session.privateMedia.bytes, 0);

    function getSession(uid) {
        if (!sessions.has(uid)) {
            const session = { models: emptyModels, jobs: [], console: [], resident: false, uploads: 0 };
            session.privateMedia = createPrivateMediaCache(id => {
                session.jobs = session.jobs.filter(job => job.result?.id !== id);
            }, privateBytes);
            sessions.set(uid, session);
        }
        return sessions.get(uid);
    }

    async function privacySettings(uid, session) {
        if (!session.privacy) {
            const saved = await readJson(privacyPath(uid));
            session.privacy ??= {
                enabled: saved?.enabled === true,
                limit: Number.isInteger(saved?.limit) && saved.limit >= privateLimits.min && saved.limit <= privateLimits.max
                    ? saved.limit : privateLimits.default,
            };
        }
        return session.privacy;
    }

    function trimJobs(session) {
        let ordinary = 0;
        session.jobs = session.jobs.filter(job => inProgress(job) ||
            (job.ephemeral && session.privateMedia.videos.has(job.result?.id)) || ordinary++ < 25);
    }

    function append(session, text) {
        const lines = String(text).split(/[\r\n]+/).map(line => line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').trim()).filter(Boolean);
        if (!lines.length) return;
        const job = session.jobs.find(item => item.status === 'running');
        const output = job?.logs || session.console;
        output.push(...lines.map(line => line.slice(0, 2000)));
        if (output.length > 400) output.splice(0, output.length - 400);
    }

    function assetData(asset) {
        return { id: asset.id, kind: asset.kind, name: asset.name, url: `${api}/assets/${asset.id}`,
            ...(asset.ephemeral ? { ephemeral: true } : {}) };
    }

    async function getAssets(uid) {
        const directory = assetRoot(uid);
        const files = await fs.readdir(directory).catch(err => {
            if (err.code === 'ENOENT') return [];
            throw err;
        });
        const assets = await Promise.all(files.filter(file => file.endsWith('.json') && assetIdPattern.test(file.slice(0, -5)))
            .map(file => readJson(path.join(directory, file))));
        const privateAssets = [...getSession(uid).privateMedia.assets.values()].map(entry => entry.info);
        return [...assets.filter(Boolean), ...privateAssets].sort((a, b) => b.createdAt - a.createdAt).map(assetData);
    }

    async function state(uid) {
        const session = getSession(uid);
        const config = await connectionConfig(uid, session);
        const privacy = await privacySettings(uid, session);
        return {
            config,
            connected: Boolean(session.runner),
            version: session.version || '',
            models: session.models,
            frontendEnabled,
            frontendPort,
            studioPort: mainServer?.address()?.port || null,
            warning: session.warning || '',
            health: session.health || null,
            assets: await getAssets(uid),
            jobs: session.jobs,
            privacy: { ...privacy, supported: config.mode === 'ssh', outputStorage: 'library', retainedVideos: session.privateMedia.videos.size,
                retainedAssets: session.privateMedia.assets.size, bytes: session.privateMedia.bytes, maxBytes: privateMediaMaxBytes },
        };
    }

    async function setPrivacy(uid, body) {
        const session = getSession(uid);
        if (session.connecting || session.savingPrivacy || session.uploads || session.jobs.some(inProgress)) {
            throw telaError('请等连接、上传和生成任务结束后修改隐私设置', 409);
        }
        if (typeof body?.enabled !== 'boolean' || !Number.isInteger(body?.limit) ||
            body.limit < privateLimits.min || body.limit > privateLimits.max) throw telaError('隐私保留条数须为 1–25 的整数');
        session.savingPrivacy = true;
        try {
            if (body.enabled && (await connectionConfig(uid, session)).mode !== 'ssh') throw telaError('隐私运行仅支持 SSH 云算力及远端 tmpfs');
            const privacy = { enabled: body.enabled, limit: body.limit };
            await writeJson(privacyPath(uid), privacy);
            session.privacy = privacy;
            session.privateMedia.trim(privacy.limit);
            return await state(uid);
        } finally { session.savingPrivacy = false; }
    }

    async function clearPrivacy(uid) {
        const session = getSession(uid);
        if (session.connecting || session.savingPrivacy || session.uploads || session.jobs.some(inProgress)) {
            throw telaError('请等连接、上传和生成任务结束后清理内存素材', 409);
        }
        session.privateMedia.clear();
        session.jobs = session.jobs.filter(job => !job.ephemeral);
        return state(uid);
    }

    async function connectionConfig(uid, session) {
        const saved = session.config || await readJson(configPath(uid));
        if (saved?.mode) return saved;
        const cfg = await storage.getConfig(uid);
        return parseTelaConfig(saved || {}, cfg?.video?.comfyUrl || cfg?.comfyUrl || 'http://127.0.0.1:8188');
    }

    async function setGpuSharing(uid, shareGpu) {
        if (typeof shareGpu !== 'boolean') throw telaError('算力机设置必须选择同一台或不同算力机');
        const session = getSession(uid);
        if (session.connecting || session.savingGpuSharing || session.jobs.some(inProgress)) {
            throw telaError('请等当前连接或生成任务结束后再切换算力机设置', 409);
        }
        session.savingGpuSharing = true;
        try {
            const saved = session.config || await readJson(configPath(uid));
            const updated = { ...saved, shareGpu };
            await writeJson(configPath(uid), updated);
            if (session.config) session.config = updated;
            session.passiveRenders = undefined;
            return { shareGpu };
        } finally {
            session.savingGpuSharing = false;
        }
    }

    function runnerSettings(config) {
        const { shareGpu, comfyUrl, ...runner } = config;
        return JSON.stringify(runner);
    }

    async function exclusive(target, holdGpu, fn) {
        if (!target) return fn();
        let gate = gates.get(target);
        if (!gate) gates.set(target, gate = { count: 0, activeTela: false, tail: Promise.resolve() });
        if (gate.activeTela && !holdGpu) throw telaError('Tela 正在使用这台算力机，请等出片后再提交 ComfyUI', 409);
        gate.count++;
        const previous = gate.tail;
        let release;
        gate.tail = new Promise(resolve => { release = resolve; });
        await previous;
        gate.activeTela = holdGpu;
        try { return await fn(); }
        finally {
            gate.activeTela = false;
            release();
            if (--gate.count === 0) gates.delete(target);
        }
    }

    function sharedTarget(config) {
        return config?.shareGpu ? normalizeComfy(config.comfyUrl) : '';
    }

    const computeKey = config => config.mode === 'local' ? 'tela:local' : `tela:ssh:${config.sshHost.toLowerCase()}`;

    async function comfyJson(base, endpoint) {
        const result = await fetchUpstream(base + endpoint, {}, { timeoutMs: 5_000 });
        if (!result.ok) throw telaError(`ComfyUI ${endpoint} 返回 HTTP ${result.status}`, 502);
        return result.json();
    }

    const freeBytes = stats => stats?.devices?.map(device => Number(device.vram_free)).find(Number.isFinite);

    async function freeComfy(config, log) {
        const base = config.shareGpu && config.comfyUrl;
        if (!base) return;
        const queue = await comfyJson(base, '/queue').catch(err => {
            const wrapped = telaError(`无法确认同机 ComfyUI 队列状态：${err.message}`, err.statusCode || 502);
            // 配好的 ComfyUI 可能已经关闭，此时它没有显存可释放。
            if (err.cause?.cause?.code === 'ECONNREFUSED') return null;
            throw wrapped;
        });
        if (!queue) { log('同机 ComfyUI 当前未监听，直接启动 Tela。'); return; }
        if (!Array.isArray(queue.queue_running) || !Array.isArray(queue.queue_pending)) throw telaError('ComfyUI 未返回可验证的队列状态', 502);
        if (queue.queue_running.length || queue.queue_pending.length) throw telaError('同机 ComfyUI 仍有运行中或排队任务，请在完成后生成 Tela 视频', 409);
        const baseline = freeBytes(await comfyJson(base, '/system_stats').catch(() => null));
        const result = await fetchUpstream(base + '/free', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ unload_models: true, free_memory: true }),
        }, { timeoutMs: 8_000 });
        if (!result.ok) throw telaError(`ComfyUI 释放显存失败（HTTP ${result.status}）`, 502);
        await result.body?.cancel();
        // ComfyUI 的 /free 将释放请求交给执行线程处理。
        await sleep(1100);
        const latest = await comfyJson(base, '/queue');
        if (latest.queue_running?.length || latest.queue_pending?.length) throw telaError('ComfyUI 交接期间收到其他任务，请稍后重新生成', 409);
        const after = freeBytes(await comfyJson(base, '/system_stats').catch(() => null));
        const delta = Number.isFinite(after) && Number.isFinite(baseline) ? Math.max(0, Math.round((after - baseline) / (1024 * 1024))) : 0;
        log(`已请求 ComfyUI 卸载模型并清理显存${delta ? `，空闲显存增加 ${delta} MiB` : ''}。`);
    }

    async function releaseTela(session) {
        const health = await telaHealth(session.runner);
        if (!health) throw telaError('无法确认 Tela 的显存状态，请检查 Tela 连接后重试', 502);
        const result = await telaRequest(session.runner, '/free');
        session.resident = false;
        session.health = { ...health, ...result };
        return result;
    }

    async function handoff(base, operation, uid) {
        assertOriginAllowed(base);
        const target = normalizeComfy(base);
        return exclusive(target, false, async () => {
            for (const session of sessions.values()) {
                if (!session.runner || sharedTarget(session.config) !== target) continue;
                if (session.resident) {
                    await releaseTela(session);
                    continue;
                }
                const health = await telaHealth(session.runner);
                if (health && (!session.health || health.renders !== session.health.renders)) await releaseTela(session);
            }
            if (uid && !sessions.get(uid)?.runner) {
                const saved = await readJson(configPath(uid));
                if (saved?.mode === 'local' && sharedTarget(saved) === target && Number.isInteger(saved.servePort)) {
                    const runner = { url: `http://127.0.0.1:${saved.servePort}` };
                    const health = await telaHealth(runner);
                    const session = getSession(uid);
                    if (health && (session.passivePort !== saved.servePort || session.passiveRenders !== health.renders)) {
                        await telaRequest(runner, '/free');
                        session.passivePort = saved.servePort;
                        session.passiveRenders = health.renders;
                    }
                }
            }
            return operation();
        });
    }

    function makePaths(config, runner, dir, assetDir = dir) {
        const join = runner.join;
        return { models: runner.modelsDir ?? config.modelsDir, join, asset: id => join(assetDir, id),
            out: join(dir, 'output.mp4'), prompt: join(dir, 'prompt.txt'), negativePrompt: join(dir, 'prompt-neg.txt') };
    }

    async function ensureServe(session, render, force = false) {
        const { runner, config } = session;
        let health = await telaHealth(runner);
        if (health && force) {
            if (!await runner.isManaged()) throw telaError('现有 Tela 服务由外部启动，请停止该服务后再由工作室重启，或直接连接现有服务', 409);
            await runner.stop();
            health = null;
        }
        if (health) return health;
        const allowLocalPaths = telaVersionAtLeast(session.version, 0, 5, 21) ? ['--allow-local-paths'] : [];
        const startup = ['serve', ...(runner.modelsDir ? ['--models', runner.modelsDir] : []),
            ...allowLocalPaths, ...render.startupArgs, '--listen', `127.0.0.1:${config.servePort}`];
        append(session, '启动 Tela 常驻服务，等待权重与解码器加载…');
        return waitForTela(runner, startup);
    }

    async function connect(uid, body) {
        const session = getSession(uid);
        if (session.connecting || session.savingGpuSharing || session.savingPrivacy || session.jobs.some(inProgress)) {
            throw telaError('当前连接、设置或生成任务仍在处理', 409);
        }
        session.connecting = true;
        let runner;
        try {
            const current = await connectionConfig(uid, session);
            const config = parseTelaConfig({ ...body, shareGpu: body.shareGpu ?? current.shareGpu }, current.comfyUrl);
            const privacy = await privacySettings(uid, session);
            if (privacy.enabled && config.mode !== 'ssh') throw telaError('请关闭隐私运行后再切换本机算力');
            if (sharedTarget(config)) assertOriginAllowed(config.comfyUrl);
            const password = typeof body.password === 'string' ? body.password : '';
            const keepRunner = session.runner && !password && runnerSettings(config) === runnerSettings(session.config);
            runner = keepRunner ? session.runner : await runnerFactory({ ...config, password },
                line => append(session, line), await (instanceIdReady ||= loadInstanceId()));
            const [version, info] = await Promise.all([runner.version(), runner.info()]);
            if (!/\btela\b|\bv?\d+\.\d+\.\d+\b/i.test(version)) throw telaError('可执行文件未返回 Tela 版本');
            runner.modelsDir = info.modelsDir;
            if (!keepRunner) {
                if (sharedTarget(config) && session.runner && session.resident && sharedTarget(session.config)) {
                    await exclusive(sharedTarget(session.config), true, () => releaseTela(session));
                }
                if (session.config?.mode === 'local' && session.runner) await session.runner.stop();
                session.runner?.close();
                session.resident = false;
            }
            session.runner = runner;
            session.config = config;
            session.version = version.split(/\r?\n/)[0];
            session.models = info.models;
            session.warning = '';
            await writeJson(configPath(uid), config);
            const render = buildTelaRender(parseTelaRender({ prompt: 'Tela', mode: 'fl2va' }), config,
                makePaths(config, runner, runner.modelsDir || '.'), info.models);
            const existing = await telaHealth(runner);
            if (privacy.enabled) {
                session.health = existing;
                session.resident = Boolean(existing);
            } else if (existing && !body.restart) {
                session.health = existing;
                session.resident = true;
            } else if (!info.models.checkpoints.length && !existing) {
                session.health = null;
                session.warning = '已连接 Tela。模型扫描为空，请核对模型目录后重连。';
            } else {
                try {
                    await exclusive(computeKey(config), true, () => exclusive(sharedTarget(config), true, async () => {
                        await freeComfy(config, line => append(session, line));
                        session.health = await ensureServe(session, render, Boolean(body.restart));
                        session.resident = true;
                    }));
                } catch (err) {
                    const tail = session.console.slice(-3).join(' · ');
                    session.warning = [err.message, tail].filter(Boolean).join(' · ');
                    if (body.restart) throw err;
                }
            }
            if (session.health) {
                const serveRefMods = await fetchTelaRefMods(runner);
                if (serveRefMods?.length) {
                    session.models = {
                        ...session.models,
                        refmods: [...new Set([...(session.models.refmods || []), ...serveRefMods])].sort(),
                    };
                }
            }
            return state(uid);
        } catch (err) {
            if (runner && runner !== session.runner) runner.close();
            throw err;
        } finally {
            runner?.endMonitor?.();
            session.connecting = false;
        }
    }

    async function verifyAssets(uid, session, form) {
        const ids = [...new Set([form.firstFrame, form.lastFrame, form.canvas, form.mask, ...form.refs].filter(Boolean))];
        const assets = [];
        for (const id of ids) {
            const privateAsset = session.privateMedia.assets.get(id);
            if (privateAsset) {
                assets.push({ name: id, size: privateAsset.buffer.length, buffer: privateAsset.buffer, entry: privateAsset });
                continue;
            }
            const file = path.join(assetRoot(uid), id);
            const stat = await fs.stat(file).catch(() => null);
            if (!stat?.isFile() || !(await readJson(file + '.json'))) {
                throw telaError('素材不存在，请重新上传', 404);
            }
            assets.push({ name: id, size: stat.size, sourcePath: file });
        }
        return assets;
    }

    function mediaMeta(form, render, job) {
        const image = render.output === 'image';
        return { mediaType: image ? 'image' : 'video', engine: 'tela', workflowLabel: render.checkpoint,
            width: job.stats.width ?? (form.width || undefined), height: job.stats.height ?? (form.height || undefined),
            ...(image ? {} : { frameCount: job.stats.frames || form.frames || undefined, fps: 24 }),
            seed: job.stats.seed ?? form.seed, tags: ['Tela', ...(form.mode === 'remake' ? ['Remake'] : form.mode === 'inpaint' ? ['局部重绘'] : form.mode === 'image' ? ['H3 图像'] : [])],
            durationMs: job.durationMs, durationSource: job.durationSource };
    }

    // 两种参数入口都只通过临时文件把负面提示词交给 CLI，避免正文出现在命令和日志中。
    function negativePromptFor(form) {
        return [...form.extraParams, ...form.customParams].find(param => param.key === 'prompt-neg')?.value;
    }

    async function executePrivateJob(uid, session, job, form, assets, limit) {
        const { runner, config } = session;
        const ids = assets.map(asset => asset.name);
        const reserve = session.privateMedia.reservation(true);
        job.status = 'running';
        job.startedAt = Date.now();
        job.transport = 'cli';
        try {
            const dir = `/dev/shm/qdc_tela_${job.id.replaceAll('-', '')}`;
            const render = buildTelaRender(form, config, makePaths(config, runner, dir), session.models);
            job.command = render.command;
            const prompt = Buffer.from(form.prompt, 'utf8');
            const negativePrompt = negativePromptFor(form);
            const files = [...assets, { name: 'prompt.txt', size: prompt.length, buffer: prompt }];
            if (negativePrompt) {
                const buffer = Buffer.from(negativePrompt, 'utf8');
                files.push({ name: 'prompt-neg.txt', size: buffer.length, buffer });
            }
            const result = await exclusive(computeKey(config), true, () => exclusive(sharedTarget(config), true, async () => {
                await freeComfy(config, message => append(session, message));
                if (session.resident || await telaHealth(runner)) await releaseTela(session);
                append(session, '正在以隐私模式执行 Tela，算力端在内存中处理素材和成品…');
                return runner.privateRender({ dir, files, args: render.args, outputKind: render.output, maxBytes: privateResultMaxBytes, reserve });
            }));
            const image = render.output === 'image';
            const { buffer, durationMs } = result;
            let { width, height } = form;
            if (image) {
                if (buffer.length < 24 || !buffer.subarray(0, pngHeader.length).equals(pngHeader) ||
                    buffer.toString('ascii', 12, 16) !== 'IHDR') throw telaError('Tela 未返回有效的 PNG 图片');
                width = buffer.readUInt32BE(16);
                height = buffer.readUInt32BE(20);
                if (!width || !height) throw telaError('Tela 输出图片的实际宽高无效');
            }
            job.durationMs = durationMs;
            job.durationSource = 'tela-cli';
            job.stats = { ok: true, frames: form.frames, width, height, wall_ms: durationMs };
            job.result = await storage.saveMedia(uid, { buffer, ext: image ? 'png' : 'mp4', meta: mediaMeta(form, render, job) });
            append(session, image ? '图片已保存到工作室素材库。' : '视频已保存到工作室素材库。');
        } catch (err) {
            const message = String(err.message || err).slice(-2000);
            append(session, message);
            job.error = message;
        } finally {
            reserve.release();
            session.privateMedia.unpin(ids);
            session.privateMedia.trim(limit);
            job.status = job.result ? 'completed' : 'failed';
            job.finishedAt = Date.now();
            job.totalDurationMs = job.finishedAt - job.createdAt;
            trimJobs(session);
        }
    }

    async function executeJob(uid, session, job, form, ids) {
        const { runner, config } = session;
        let localDir, computeDir, downloaded = false, submitted = false;
        // videoId：走 /v1/videos 时服务端保存的任务编号。videoFinished 表示渲染已结束，暂存素材可以安全清理。
        let videoId = '', videoFinished = false, imageDone = false;
        job.status = 'running';
        job.startedAt = Date.now();
        try {
            const work = path.join(userRoot(uid), 'jobs', job.id);
            await fs.mkdir(work, { recursive: true });
            localDir = work;
            await fs.writeFile(path.join(work, 'prompt.txt'), form.prompt, { mode: 0o600 });
            const negativePrompt = negativePromptFor(form);
            if (negativePrompt) await fs.writeFile(path.join(work, 'prompt-neg.txt'), negativePrompt, { mode: 0o600 });
            append(session, config.mode === 'ssh' ? '正在通过 SSH 上传素材到算力机…' : '正在准备本地任务素材…');
            computeDir = await runner.stage(work, assetRoot(uid), ids, Boolean(negativePrompt));
            const render = buildTelaRender(form, config, makePaths(config, runner, computeDir,
                config.mode === 'ssh' ? computeDir : assetRoot(uid)), session.models);
            const localFile = path.join(work, render.output === 'image' ? 'output.png' : 'output.mp4');
            job.command = render.command;
            await exclusive(computeKey(config), true, () => exclusive(sharedTarget(config), true, async () => {
                await freeComfy(config, message => append(session, message));
                let result;
                let renderStart;
                try {
                    session.health = await ensureServe(session, render);
                } catch (err) {
                    if (!runner.startupError()) throw err;
                    await runner.stop();
                    runner.endMonitor?.();
                    append(session, `Tela 常驻启动失败，改用命令行执行：${err.message}`);
                    job.transport = 'cli';
                    submitted = true;
                    renderStart = Date.now();
                    await runner.cli(render.args);
                    result = { ok: true };
                }
                if (!result) {
                    if (await runner.isManaged()) runner.monitor?.();
                    session.resident = true;
                    job.transport = 'serve';
                    submitted = true;
                    renderStart = Date.now();
                    // Tela v0.5 起 /render 已废弃，改用异步的 /v1/videos；旧版服务没有该路由时回退到 /render。
                    const video = render.output === 'image' ? null : await submitTelaVideo(runner, render.data);
                    if (render.output === 'image') {
                        append(session, `已提交 Tela ${render.endpoint}，等待出图。`);
                        result = await renderTelaImage(runner, render.endpoint, render.data, localFile);
                        imageDone = true;
                    } else if (video) {
                        videoId = video.id;
                        append(session, '已提交 Tela /v1/videos，等待出片。');
                        let logged = 0;
                        const finished = await waitForTelaVideo(runner, video.id, {
                            onProgress: ({ progress }) => {
                                job.progress = progress;
                                if (progress >= 100 || progress - logged >= 10) {
                                    logged = progress;
                                    append(session, `Tela 生成进度 ${progress}%`);
                                }
                            },
                        });
                        videoFinished = true;
                        result = { ok: true, ...finished.tela, frames: finished.frames, width: finished.width, height: finished.height };
                    } else {
                        append(session, '已提交 Tela /render（服务版本较旧），等待出片。');
                        result = await telaRequest(runner, '/render', render.data);
                    }
                }
                append(session, render.output === 'image' ? '出图完成。' : `生成完成，${result.frames ?? form.frames} 帧${result.cache_hit ? '，命中编码缓存' : ''}。`);
                job.stats = result;
                const reported = Number(result.wall_ms);
                job.durationMs = Number.isFinite(reported) && reported > 0 ? reported : Date.now() - renderStart;
                job.durationSource = Number.isFinite(reported) && reported > 0 ? 'tela-wall' : 'end-to-end';
            }));
            if (imageDone) {
                // 图片已在提交调用里解码落盘，无需下载。
            } else if (videoId) {
                // 成片由 serve 保存在自己的目录，统一通过 HTTP 取回（SSH 模式经端口转发）。
                if (config.mode === 'ssh') append(session, '正在把视频下载到工作室…');
                try { await downloadTelaVideo(runner, videoId, localFile); }
                catch {
                    append(session, '首次下载失败，正在重试…');
                    await downloadTelaVideo(runner, videoId, localFile);
                }
                await deleteTelaVideo(runner, videoId);
            } else if (config.mode === 'ssh') {
                append(session, render.output === 'image' ? '正在把图片下载到工作室…' : '正在把视频下载到工作室…');
                try { await runner.download(render.out, localFile); }
                catch {
                    append(session, '首次下载失败，正在重试…');
                    await runner.download(render.out, localFile);
                }
            }
            downloaded = true;
            if (!(await fs.stat(localFile)).size) throw new Error('Tela 输出文件为空');
            job.result = await storage.saveMedia(uid, { sourcePath: localFile, ext: render.output === 'image' ? 'png' : 'mp4',
                meta: { ...mediaMeta(form, render, job), prompt: form.prompt } });
            append(session, render.output === 'image' ? '图片已保存到素材库。' : '视频已保存到素材库。');
        } catch (err) {
            append(session, err.message || String(err));
            job.error = err.message || String(err);
        } finally {
            runner.endMonitor?.();
            if (config.mode === 'ssh' && computeDir) {
                // 走 /v1/videos 时成片不在任务目录里，渲染结束后暂存素材即可清理；下载失败的成片仍保留在 serve 内等待取回。
                if (!submitted || downloaded || videoFinished || imageDone) await runner.cleanup(computeDir);
                else job.logs.push(`远端任务目录保留以便取回：${computeDir}`);
            }
            if (videoId && videoFinished && !downloaded) job.logs.push(`成片仍保留在 Tela 服务内，任务编号：${videoId}`);
            if (localDir) await fs.rm(localDir, { recursive: true, force: true }).catch(() => {});
            job.status = job.result ? 'completed' : 'failed';
            job.finishedAt = Date.now();
            job.totalDurationMs = job.finishedAt - job.createdAt;
            trimJobs(session);
        }
    }

    // 预编码 RefMod：把参考图/视频/音频一次编码成可复用的 .safetensors，之后出片时用 refmod=名称 调用，免去重复编码。
    async function executeRefModBuild(uid, session, job, form, ids) {
        const { runner, config } = session;
        let localDir, computeDir;
        job.status = 'running';
        job.startedAt = Date.now();
        try {
            const work = path.join(userRoot(uid), 'jobs', job.id);
            await fs.mkdir(work, { recursive: true });
            localDir = work;
            // stage 总会传 prompt.txt，这里放一个占位文件，refmod 命令本身用不到它。
            await fs.writeFile(path.join(work, 'prompt.txt'), 'refmod', { mode: 0o600 });
            append(session, config.mode === 'ssh' ? '正在通过 SSH 上传素材到算力机…' : '正在准备本地素材…');
            computeDir = await runner.stage(work, assetRoot(uid), ids, false);
            const assetDir = config.mode === 'ssh' ? computeDir : assetRoot(uid);
            const args = buildRefModArgs(form, runner.modelsDir ?? config.modelsDir, id => runner.join(assetDir, id));
            job.command = [config.executable, ...args].join(' ');
            await exclusive(computeKey(config), true, () => exclusive(sharedTarget(config), true, async () => {
                await freeComfy(config, message => append(session, message));
                if (session.resident || await telaHealth(runner)) await releaseTela(session);
                append(session, '正在编码 RefMod，参考素材越多耗时越长…');
                await runner.cli(args);
            }));
            session.models = (await runner.info()).models;
            job.result = { kind: 'refmod', name: form.name };
            append(session, `RefMod「${form.name}」已生成，可在进阶参数的 RefMod 里使用。`);
        } catch (err) {
            append(session, err.message || String(err));
            job.error = err.message || String(err);
        } finally {
            if (config.mode === 'ssh' && computeDir) await runner.cleanup(computeDir);
            if (localDir) await fs.rm(localDir, { recursive: true, force: true }).catch(() => {});
            job.status = job.result ? 'completed' : 'failed';
            job.finishedAt = Date.now();
            job.totalDurationMs = job.finishedAt - job.createdAt;
            trimJobs(session);
        }
    }

    async function uploadPrivateAsset(session, req, info, limit) {
        const chunks = [];
        let size = 0;
        const reserve = session.privateMedia.reservation();
        try {
            for await (const chunk of req) {
                size += chunk.length;
                if (size > maxAsset) throw telaError('单个素材不能超过 256 MiB', 413);
                reserve.add(chunk.length);
                chunks.push(chunk);
            }
            if (!size) throw telaError('素材文件为空');
            return assetData(session.privateMedia.saveAsset({ ...info, ephemeral: true }, Buffer.concat(chunks, size), reserve, limit));
        } finally { reserve.release(); }
    }

    async function uploadAsset(uid, req, name, forcePrivate = false) {
        name = path.posix.basename(String(name || '').replaceAll('\\', '/')).slice(0, 240);
        const ext = path.extname(name).toLowerCase();
        const kind = assetTypes[ext]?.[0];
        if (!kind) throw telaError('该文件扩展名不受 Tela 参考素材支持');
        if (Number(req.headers['content-length']) > maxAsset) throw telaError('单个素材不能超过 256 MiB', 413);
        const id = randomUUID() + ext;
        const info = { id, name, kind, createdAt: Date.now() };
        const session = getSession(uid);
        if (session.savingPrivacy) throw telaError('隐私设置正在保存，请稍后重新上传', 409);
        session.uploads++;
        try {
            const privacy = await privacySettings(uid, session);
            if (privacy.enabled || forcePrivate) {
                if ((await connectionConfig(uid, session)).mode !== 'ssh') throw telaError('隐私素材仅支持 SSH 云算力');
                return await uploadPrivateAsset(session, req, info, privacy.limit);
            }
            return await uploadDiskAsset(uid, req, info);
        } finally { session.uploads--; }
    }

    async function uploadDiskAsset(uid, req, info) {
        const directory = assetRoot(uid);
        const file = path.join(directory, info.id);
        await fs.mkdir(directory, { recursive: true });
        let size = 0;
        const limit = new Transform({
            transform(chunk, encoding, callback) {
                size += chunk.length;
                callback(size > maxAsset ? telaError('单个素材不能超过 256 MiB', 413) : null, chunk);
            },
        });
        try {
            await pipeline(req, limit, createWriteStream(file, { flags: 'wx', mode: 0o600 }));
            if (!size) throw telaError('素材文件为空');
            await writeJson(file + '.json', info);
            return assetData(info);
        } catch (err) {
            await fs.unlink(file).catch(() => {});
            throw err;
        }
    }

    function configureFrontendServer(port) {
        if (closing) throw telaError('工作室正在关闭', 503);
        const handler = mainServer.listeners('request')[0];
        const candidate = http.createServer((req, res) => {
            res.once('finish', () => {
                if (!candidate.listening) candidate.closeIdleConnections?.();
            });
            if (req.url === '/') {
                res.writeHead(302, { Location: '/tela' });
                res.end();
            } else {
                req.telaFrontend = true;
                handler(req, res);
            }
        });
        candidate.once('close', () => frontendServers.delete(candidate));
        return new Promise((resolve, reject) => {
            candidate.once('error', reject);
            candidate.listen(port, '127.0.0.1', () => {
                if (closing) {
                    candidate.close();
                    return reject(telaError('工作室正在关闭', 503));
                }
                frontendServers.add(candidate);
                resolve(candidate);
            });
        });
    }

    async function startFrontend(server) {
        mainServer = server;
        if (!frontendEnabled) return;
        const stored = await readJson(frontendFile);
        frontendPort = stored?.port || frontendDefaultPort;
        frontend = await configureFrontendServer(frontendPort);
        return frontendPort;
    }

    async function setFrontend(port) {
        if (!frontendEnabled || !mainServer) throw telaError('此工作室实例未开启独立 Tela 入口', 409);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw telaError('前端端口须在 1 到 65535 之间');
        if (port === frontendPort && frontend) return;
        if (frontendPending) throw telaError('独立入口正在切换端口，请稍后重试', 409);
        frontendPending = true;
        let candidate;
        try {
            candidate = await configureFrontendServer(port);
            await writeJson(frontendFile, { port });
            const old = frontend;
            frontendPort = port;
            frontend = candidate;
            if (old) setTimeout(() => old.close(), 250).unref();
        } catch (err) {
            candidate?.close();
            if (err.code === 'EADDRINUSE') throw telaError(`端口 ${port} 正在使用，请换一个端口`, 409);
            throw err;
        } finally { frontendPending = false; }
    }

    async function routes(req, res, pathname, method, uid) {
        const route = pathname.slice(api.length);
        if (route === '/state' && method === 'GET') return sendJson(res, 200, await state(uid));
        if (route === '/gpu-sharing' && method === 'PUT') {
            const body = await readJsonBody(req);
            return sendJson(res, 200, await setGpuSharing(uid, body?.shareGpu));
        }
        if (route === '/privacy' && method === 'PUT') {
            return sendJson(res, 200, await setPrivacy(uid, await readJsonBody(req)));
        }
        if (route === '/privacy/clear' && method === 'POST') {
            return sendJson(res, 200, await clearPrivacy(uid));
        }
        if (route === '/connect' && method === 'POST') {
            authority(req);
            return sendJson(res, 200, await connect(uid, await readJsonBody(req)));
        }
        if (route === '/frontend' && method === 'POST') {
            authority(req);
            await setFrontend(Number((await readJsonBody(req)).port));
            return sendJson(res, 200, { frontendPort });
        }
        if (route === '/assets' && method === 'POST') {
            const params = new URL(req.url, 'http://localhost').searchParams;
            return sendJson(res, 201, await uploadAsset(uid, req, params.get('name'), params.get('ephemeral') === '1'));
        }
        const session = getSession(uid);
        const assetId = route.startsWith('/assets/') && route.slice('/assets/'.length);
        if (assetId && assetIdPattern.test(assetId) && ['GET', 'HEAD'].includes(method)) {
            res.setHeader('Cache-Control', 'private, no-store');
            const privateAsset = session.privateMedia.assets.get(assetId);
            if (privateAsset) return sendPrivateMedia(req, res, privateAsset.buffer, assetTypes[path.extname(assetId)]?.[1]);
            const file = path.join(assetRoot(uid), assetId);
            if (!await readJson(file + '.json')) throw telaError('素材不存在', 404);
            res.setHeader('X-Content-Type-Options', 'nosniff');
            if (await serveStaticFile(req, res, file, 'private, no-store', assetTypes[path.extname(file)]?.[1])) return;
            throw telaError('素材不存在', 404);
        }
        const privateVideoId = /^\/private-media\/([a-f0-9-]{36})\.mp4$/.exec(route)?.[1];
        if (privateVideoId && ['GET', 'HEAD', 'DELETE'].includes(method)) {
            res.setHeader('Cache-Control', 'private, no-store');
            const entry = session.privateMedia.videos.get(privateVideoId);
            if (!entry) throw telaError('隐私成片已清理或不存在', 404);
            if (method === 'DELETE') {
                session.privateMedia.removeVideo(privateVideoId);
                return sendJson(res, 200, { ok: true });
            }
            return sendPrivateMedia(req, res, entry.buffer, 'video/mp4');
        }
        if (route.startsWith('/jobs/') && method === 'GET') {
            const job = session.jobs.find(item => item.id === route.slice('/jobs/'.length));
            if (!job) throw telaError('任务不存在', 404);
            return sendJson(res, 200, { job });
        }
        if ((route === '/preview' || route === '/jobs') && method === 'POST') {
            const body = await readJsonBody(req);
            const form = parseTelaRender(body);
            const config = await connectionConfig(uid, session);
            const initialPrivacy = await privacySettings(uid, session);
            const assets = await verifyAssets(uid, session, form);
            const privacy = session.privacy || initialPrivacy;
            const privateExecution = initialPrivacy.enabled || privacy.enabled || body.privateExecution === true ||
                body.ephemeral === true || assets.some(asset => asset.entry);
            if (privateExecution && config.mode !== 'ssh') throw telaError('隐私运行仅支持 SSH 云算力及远端 tmpfs');
            const ids = assets.map(asset => asset.name);
            const join = session.runner?.join || (config.mode === 'ssh' ? path.posix.join : path.join);
            const runner = session.runner || { join };
            const id = randomUUID();
            const previewDir = privateExecution ? '/dev/shm/qdc_tela_任务目录' : config.mode === 'ssh' ? '/tmp/qin_tela_任务目录' : path.join(userRoot(uid), 'jobs', id);
            const render = buildTelaRender(form, config, makePaths(config, runner, previewDir,
                config.mode === 'ssh' ? previewDir : assetRoot(uid)), session.models);
            if (route === '/preview') return sendJson(res, 200, { command: render.command, transport: privateExecution ? 'cli' : 'serve' });
            if (!session.runner) throw telaError('请先连接 Tela', 409);
            if (session.connecting || session.savingGpuSharing || session.savingPrivacy || session.jobs.some(inProgress)) {
                throw telaError('当前连接、设置或生成任务仍在处理', 409);
            }
            if (assets.some(asset => asset.entry && session.privateMedia.assets.get(asset.name) !== asset.entry)) {
                throw telaError('隐私素材已清理，请重新上传', 404);
            }
            const job = { id, status: 'queued', command: render.command, logs: [], result: null, error: '', createdAt: Date.now(),
                ...(privateExecution ? { privateExecution: true } : {}) };
            session.jobs.unshift(job);
            trimJobs(session);
            if (privateExecution) {
                session.privateMedia.pin(ids);
                void executePrivateJob(uid, session, job, form, assets, privacy.limit);
            } else void executeJob(uid, session, job, form, ids);
            return sendJson(res, 202, { job });
        }
        if (route === '/refmods' && method === 'POST') {
            const form = parseRefModBuild(await readJsonBody(req));
            if (!session.runner) throw telaError('请先连接 Tela', 409);
            if (session.connecting || session.savingGpuSharing || session.savingPrivacy || session.jobs.some(inProgress)) {
                throw telaError('当前连接、设置或生成任务仍在处理', 409);
            }
            if ((await privacySettings(uid, session)).enabled) throw telaError('隐私运行下不能构建 RefMod，请先关闭隐私运行', 409);
            if (!form.overwrite && session.models.refmods?.includes(form.name)) {
                throw telaError(`RefMod「${form.name}」已存在，确认覆盖后再提交`, 409);
            }
            const assets = await verifyAssets(uid, session, { refs: [...form.refs, ...(form.mask ? [form.mask] : [])] });
            if (assets.some(asset => asset.entry)) throw telaError('隐私素材不能用于构建 RefMod', 409);
            const job = { id: randomUUID(), kind: 'refmod', status: 'queued', command: '', logs: [], result: null, error: '', createdAt: Date.now() };
            session.jobs.unshift(job);
            trimJobs(session);
            void executeRefModBuild(uid, session, job, form, assets.map(asset => asset.name));
            return sendJson(res, 202, { job });
        }
        if (route === '/free' && method === 'POST') {
            if (!session.runner) throw telaError('请先连接 Tela', 409);
            if (session.connecting || session.jobs.some(inProgress)) throw telaError('请等当前任务结束后释放显存', 409);
            const result = await exclusive(sharedTarget(session.config), true, () => releaseTela(session));
            return sendJson(res, 200, result);
        }
        throw telaError('Tela 接口不存在', 404);
    }

    return {
        handoff, routes, startFrontend,
        close() {
            closing = true;
            const listenersClosed = Array.from(frontendServers, server => new Promise(resolve => {
                server.close(resolve);
                server.closeIdleConnections?.();
            }));
            for (const session of sessions.values()) {
                session.runner?.close();
                session.privateMedia.close();
            }
            return Promise.all(listenersClosed);
        },
    };
}
