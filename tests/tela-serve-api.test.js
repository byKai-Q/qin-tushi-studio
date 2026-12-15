import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { createTelaWorkspace } from '../server/tela-workspace.mjs';
import { createStorageManager } from '../server/storage.mjs';
import { buildTelaRender, parseTelaRender, telaOutputKind, telaVersionAtLeast } from '../server/tela-protocol.mjs';
import {
    deleteTelaVideo, downloadTelaVideo, submitTelaVideo, waitForTelaVideo,
} from '../server/tela-execution.mjs';

const prefix = '/api/studio/tela';
const VIDEO = Buffer.from('synthetic tela v0.5 video bytes');
const IMAGE = Buffer.from('synthetic tela v0.5 png bytes');

async function listen(t, handler) {
    const server = http.createServer(handler);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
    return `http://127.0.0.1:${server.address().port}`;
}

const json = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
};
// 与 Tela v0.5.1 serve.h 的 openai_error 一致的错误结构。
const apiError = (status, message) => ({ error: { message, type: status === 404 ? 'not_found_error' : 'server_error', param: null, code: status } });

async function readBody(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    return Buffer.concat(chunks).toString();
}

/**
 * 按 Tela v0.5.1 的路由和响应格式模拟 serve。
 * statuses 依次给出每次轮询返回的 { status, progress }，最后一项保持不变。
 */
function mockServe({ statuses, failMessage, legacy = false, health = { status: 'ok', ok: true, ready: true, version: '0.5.1', abi_version: 4 } }) {
    const log = { submitted: [], legacyRenders: [], deleted: [], polls: 0, contentReads: 0, images: [] };
    let current = 0;
    const handler = async (req, res) => {
        const { pathname } = new URL(req.url, 'http://localhost');
        if (req.method === 'GET' && pathname === '/health') return json(res, 200, health);
        if (req.method === 'POST' && pathname === '/free') return json(res, 200, { ok: true });
        if (legacy) {
            if (req.method === 'POST' && pathname === '/render') {
                const body = JSON.parse(await readBody(req));
                log.legacyRenders.push(body);
                await fs.mkdir(path.dirname(body.out), { recursive: true });
                await fs.writeFile(body.out, VIDEO);
                return json(res, 200, { ok: true, out: body.out, wall_ms: 1200, frames: 73, width: 736, height: 1024, cache_hit: false });
            }
            return json(res, 404, { ok: false, error: 'not found' });
        }
        if (req.method === 'POST' && /^\/v1\/images\/(generations|edits)$/.test(pathname)) {
            log.images.push({ pathname, body: JSON.parse(await readBody(req)) });
            return json(res, 200, { created: 1, data: [{ b64_json: IMAGE.toString('base64') }], tela: { width: 1024, height: 768, seed: 321, wall_ms: 2468 } });
        }
        if (req.method === 'POST' && pathname === '/v1/videos') {
            log.submitted.push(JSON.parse(await readBody(req)));
            return json(res, 202, { id: 'vid_00000001_abcd', object: 'video', status: 'queued', progress: 0 });
        }
        const match = /^\/v1\/videos\/([^/]+)(\/content)?$/.exec(pathname);
        if (match && req.method === 'GET' && !match[2]) {
            log.polls++;
            const step = statuses[Math.min(current++, statuses.length - 1)];
            if (step.status === 'failed') {
                return json(res, 200, { id: match[1], object: 'video', status: 'failed', progress: step.progress ?? 0, error: { message: failMessage, type: 'server_error', code: 500 } });
            }
            const done = step.status === 'completed';
            return json(res, 200, {
                id: match[1], object: 'video', status: step.status, progress: step.progress, error: null,
                ...(done ? { frames: 73, width: 736, height: 1024, tela: { wall_ms: 4321, dit_ms: 3000, cache_hit: true } } : {}),
            });
        }
        if (match && req.method === 'GET' && match[2]) {
            log.contentReads++;
            res.writeHead(200, { 'Content-Type': 'video/mp4' });
            return res.end(VIDEO);
        }
        if (match && req.method === 'DELETE') {
            log.deleted.push(match[1]);
            return json(res, 200, { id: match[1], object: 'video.deleted', deleted: true });
        }
        return json(res, 404, apiError(404, 'not found'));
    };
    return { handler, log };
}

async function makeWorkspace(t, serveUrl, { cli, refmods = [] } = {}) {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-tela-serve-test-'));
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
    const config = { mode: 'local', executable: 'tela', servePort: 8765, shareGpu: false };
    const ownerRoot = path.join(dataDir, 'users', 'owner', 'tela');
    await fs.mkdir(ownerRoot, { recursive: true });
    await fs.writeFile(path.join(ownerRoot, 'connection.json'), JSON.stringify(config));
    const saved = [];
    const cleaned = [];
    const workspace = createTelaWorkspace({
        dataDir,
        storage: {
            getConfig: async () => ({}),
            saveMedia: async (_uid, { sourcePath, meta, ext }) => {
                saved.push({ bytes: await fs.readFile(sourcePath), meta, ext });
                return { id: 'saved-media', url: `/media/saved-media.${ext}`, ...meta };
            },
        },
        readJsonBody: async req => JSON.parse(await readBody(req)),
        sendJson: (res, status, body) => json(res, status, body),
        serveStaticFile: async () => false, authority: () => {},
        runnerFactory: async () => ({
            join: path.join, url: serveUrl, version: async () => 'sfumato tela 0.5.1 (abi v4)',
            info: async () => ({ modelsDir: '/models', models: { checkpoints: ['diffusion_models/h3-fl2va.safetensors'], loras: [], refmods } }),
            start: async () => {}, stop: async () => {}, startupError: () => null,
            isManaged: () => false, cli: cli || (async () => assert.fail('不应回退到命令行')),
            stage: async dir => { cleaned.push(['stage', dir]); return dir; },
            download: async () => assert.fail('/v1/videos 路径不应再使用 SSH 下载'),
            cleanup: async dir => { cleaned.push(['cleanup', dir]); },
            close() {},
        }),
    });
    t.after(() => workspace.close());
    const app = await listen(t, async (req, res) => {
        try { await workspace.routes(req, res, new URL(req.url, 'http://localhost').pathname, req.method, 'owner'); }
        catch (err) { json(res, err.statusCode || 500, { error: err.message }); }
    });
    const call = async (route, method = 'GET', body) => {
        const result = await fetch(app + prefix + route, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
        const data = await result.json();
        assert.ok(result.ok, `${route}: ${JSON.stringify(data)}`);
        return data;
    };
    // 按时间等，不按次数：服务端每秒轮询一次，四步进度要 3 秒多。按 200 次算的话，
    // Windows 本机回环慢，凑巧够用；Linux 上一次请求只要 1ms，2 秒多就数完了，任务还没结束
    const finish = async (id, ms = 15_000) => {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
            const { job } = await call(`/jobs/${id}`);
            if (job.status === 'completed' || job.status === 'failed') return job;
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        assert.fail('任务未结束');
    };
    const upload = async (name, bytes = Buffer.from('synthetic asset')) => {
        const result = await fetch(app + prefix + '/assets?name=' + name, { method: 'POST', body: bytes });
        assert.equal(result.status, 201);
        return result.json();
    };
    const raw = async (route, method, body) => {
        const result = await fetch(app + prefix + route, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return { status: result.status, data: await result.json() };
    };
    return { call, raw, finish, saved, cleaned, config, upload };
}

test('Tela v0.5 出片走 /v1/videos：提交、进度轮询、HTTP 下载并清理服务端任务', { timeout: 20_000 }, async t => {
    const serve = mockServe({ statuses: [
        { status: 'queued', progress: 0 }, { status: 'in_progress', progress: 16 },
        { status: 'in_progress', progress: 58 }, { status: 'completed', progress: 100 },
    ] });
    const url = await listen(t, serve.handler);
    const { call, finish, saved, cleaned, config } = await makeWorkspace(t, url);
    const state = await call('/connect', 'POST', config);
    assert.match(state.version, /0\.5\.1/);

    const { job } = await call('/jobs', 'POST', {
        prompt: '一个女孩在街上走', mode: 'fl2va', width: 736, height: 1024, frames: 73, seed: 7,
        customParams: [{ key: '--prompt_neg', value: '不要镜头抖动' }, { key: '--preload_codecs', value: 'on' }],
    });
    const done = await finish(job.id);
    assert.equal(done.status, 'completed', done.error);
    assert.equal(done.transport, 'serve');

    // 请求体：走新接口、不带 out、options 不含启动期专属选项。
    assert.equal(serve.log.submitted.length, 1);
    const body = serve.log.submitted[0];
    assert.equal(body.prompt, '一个女孩在街上走');
    assert.equal(body.prompt_neg, '不要镜头抖动');
    assert.ok(body.options.includes('preload-codecs=on'));
    assert.ok(!done.command.includes('不要镜头抖动'));
    assert.equal(body.out, undefined);
    assert.equal(body.seed, 7);
    assert.ok(!body.options.some(option => /^(models|device|reset)=/i.test(option)));
    assert.equal(serve.log.legacyRenders.length, 0);

    // 轮询到完成后下载成片并删除服务端任务。
    assert.ok(serve.log.polls >= 4);
    assert.equal(serve.log.contentReads, 1);
    assert.deepEqual(serve.log.deleted, ['vid_00000001_abcd']);
    assert.deepEqual(saved[0].bytes, VIDEO);
    assert.equal(done.stats.cache_hit, true);
    assert.equal(done.durationMs, 4321);
    assert.equal(done.durationSource, 'tela-wall');
    assert.equal(done.progress, 100);
    assert.ok(done.logs.some(line => /进度 58%/.test(line)) || (await call('/state')).console.some(line => /进度 58%/.test(line)));
    assert.ok(cleaned.length >= 1);
});

test('Tela v0.5 渲染失败时任务标记失败并带出服务端错误信息，不下载也不删除成片', { timeout: 20_000 }, async t => {
    const serve = mockServe({ failMessage: 'CUDA out of memory', statuses: [
        { status: 'in_progress', progress: 20 }, { status: 'failed', progress: 20 },
    ] });
    const url = await listen(t, serve.handler);
    const { call, finish, saved, config } = await makeWorkspace(t, url);
    await call('/connect', 'POST', config);
    const { job } = await call('/jobs', 'POST', { prompt: '测试失败', mode: 'fl2va' });
    const done = await finish(job.id);
    assert.equal(done.status, 'failed');
    assert.match(done.error, /CUDA out of memory/);
    assert.equal(serve.log.contentReads, 0);
    assert.equal(saved.length, 0);
});

test('旧版 Tela（没有 /v1/videos）自动回退到 /render，旧流程保持可用', { timeout: 20_000 }, async t => {
    const serve = mockServe({ legacy: true, statuses: [], health: { ok: true, ready: true, abi_version: 2 } });
    const url = await listen(t, serve.handler);
    const { call, finish, saved, config } = await makeWorkspace(t, url);
    await call('/connect', 'POST', config);
    const { job } = await call('/jobs', 'POST', { prompt: '旧版服务', mode: 'fl2va' });
    const done = await finish(job.id);
    assert.equal(done.status, 'completed', done.error);
    assert.equal(serve.log.legacyRenders.length, 1);
    assert.match(serve.log.legacyRenders[0].out, /output\.mp4$/);
    assert.ok(!serve.log.legacyRenders[0].options.some(option => /^models=/i.test(option)));
    assert.deepEqual(saved[0].bytes, VIDEO);
});

test('视频接口辅助函数：404 判定为旧版、错误信息取自 OpenAI 错误体、轮询容忍短暂失败', { timeout: 20_000 }, async t => {
    let hits = 0;
    const url = await listen(t, (req, res) => {
        const { pathname } = new URL(req.url, 'http://localhost');
        if (pathname === '/v1/videos' && req.method === 'POST') return json(res, 503, apiError(503, 'video job queue is full'));
        if (pathname === '/v1/videos/flaky') {
            // 前两次连接被掐断，之后恢复并报告完成。
            if (++hits <= 2) return req.socket.destroy();
            return json(res, 200, { id: 'flaky', status: 'completed', progress: 100 });
        }
        if (pathname === '/v1/videos/vid_missing/content') return json(res, 404, apiError(404, 'video job not found: vid_missing'));
        json(res, 404, apiError(404, 'not found'));
    });
    const runner = { url };
    await assert.rejects(() => submitTelaVideo(runner, { prompt: 'x', out: '/tmp/x.mp4' }), /video job queue is full/);
    const settled = await waitForTelaVideo(runner, 'flaky', { intervalMs: 5 });
    assert.equal(settled.status, 'completed');
    assert.equal(hits, 3);
    await assert.rejects(() => downloadTelaVideo(runner, 'vid_missing', path.join(os.tmpdir(), 'qin-tela-missing.mp4')), /video job not found/);
    await deleteTelaVideo({ url: 'http://127.0.0.1:1' }, 'vid_x'); // 连接失败只吞掉，不抛出

    const exited = Object.assign(new Error('Tela serve 已退出：1'), { fatal: true });
    await assert.rejects(() => waitForTelaVideo({ url, startupError: () => exited }, 'anything', { intervalMs: 5 }), /已退出/);
});

test('H3 图像模式走同步图片接口：带参考图用 edits，不带 out 与音频参数，成品按图片入库', { timeout: 20_000 }, async t => {
    const serve = mockServe({ statuses: [] });
    const url = await listen(t, serve.handler);
    const { call, finish, saved, config, upload } = await makeWorkspace(t, url);
    await call('/connect', 'POST', config);
    const reference = await upload('hero.png');
    const plain = await finish((await call('/jobs', 'POST', { prompt: '一只猫', mode: 'image', width: 1024, height: 768, seed: 5, steps: 6 })).job.id);
    assert.equal(plain.status, 'completed', plain.error);
    const withRef = await finish((await call('/jobs', 'POST', { prompt: '<Picture 1> 换成夜景', mode: 'image', width: 1024, height: 768, refs: [reference.id] })).job.id);
    assert.equal(withRef.status, 'completed', withRef.error);

    assert.deepEqual(serve.log.images.map(item => item.pathname), ['/v1/images/generations', '/v1/images/edits']);
    const body = serve.log.images[0].body;
    for (const key of ['out', 'audio', 'crf', 'frames', 'window_frames']) assert.equal(body[key], undefined, key);
    assert.equal(body.response_format, 'b64_json');
    assert.equal(body.steps, 6);
    assert.equal(serve.log.images[1].body.refs.length, 1);
    assert.equal(serve.log.submitted.length, 0);
    assert.deepEqual(saved[0].bytes, IMAGE);
    assert.equal(saved[0].ext, 'png');
    assert.equal(saved[0].meta.mediaType, 'image');
    assert.equal(saved[0].meta.frameCount, undefined);
    assert.equal(plain.durationMs, 2468);
    assert.equal(plain.result.url, '/media/saved-media.png');
});

test('局部重绘按画布类型决定输出：图片画布出图，视频画布走 /v1/videos，canvas 与 mask 作为选项下发', { timeout: 20_000 }, async t => {
    const serve = mockServe({ statuses: [{ status: 'completed', progress: 100 }] });
    const url = await listen(t, serve.handler);
    const { call, finish, saved, config, upload } = await makeWorkspace(t, url);
    await call('/connect', 'POST', config);
    const [photo, clip, mask] = [await upload('photo.png'), await upload('clip.mp4'), await upload('mask.png')];
    const base = { prompt: '修好脸', mode: 'inpaint', mask: mask.id, denoise: 0.65, facefix: true, maskGrow: 8, maskFeather: 4 };

    const still = await finish((await call('/jobs', 'POST', { ...base, canvas: photo.id })).job.id);
    assert.equal(still.status, 'completed', still.error);
    assert.equal(serve.log.images[0].pathname, '/v1/images/generations');
    const imageOptions = serve.log.images[0].body.options;
    assert.ok(imageOptions.some(option => /^canvas=.*\.png$/.test(option)));
    assert.ok(imageOptions.some(option => /^mask=.*mask\.png$|^mask=.*\.png:grow=8:feather=4$/.test(option)));
    assert.ok(imageOptions.includes('denoise=0.65'));
    assert.ok(imageOptions.includes('facefix=on'));
    assert.equal(saved[0].meta.mediaType, 'image');

    const moving = await finish((await call('/jobs', 'POST', { ...base, canvas: clip.id })).job.id);
    assert.equal(moving.status, 'completed', moving.error);
    assert.equal(serve.log.submitted.length, 1);
    assert.equal(serve.log.submitted[0].width, undefined);
    assert.equal(serve.log.submitted[0].frames, 0);
    assert.equal(saved[1].meta.mediaType, 'video');
    assert.equal(saved[1].ext, 'mp4');

    const [movingMask, audio] = [await upload('mask.mp4'), await upload('audio.wav')];
    const trial = await finish((await call('/jobs', 'POST', { ...base, canvas: clip.id, mask: movingMask.id, frames: 22, refs: [audio.id], audio: 'forced' })).job.id);
    assert.equal(trial.status, 'completed', trial.error);
    assert.equal(serve.log.submitted[1].frames, 22);
    assert.equal(serve.log.submitted[1].audio, 'forced');
    assert.ok(serve.log.submitted[1].refs[0].endsWith('.wav'));
    assert.ok(serve.log.submitted[1].options.some(option => /^mask=.*\.mp4:grow=8:feather=4$/.test(option)));
});

test('Viggle Remake 经预设下发，引导视频排在角色图之前，成品按视频入库', { timeout: 20_000 }, async t => {
    const serve = mockServe({ statuses: [{ status: 'completed', progress: 100 }] });
    const url = await listen(t, serve.handler);
    const { call, finish, config, upload } = await makeWorkspace(t, url);
    await call('/connect', 'POST', config);
    const [sheet, guide] = [await upload('sheet.png'), await upload('motion.mp4')];
    const done = await finish((await call('/jobs', 'POST', { prompt: '角色替换', mode: 'remake', refs: [sheet.id, guide.id], pins: '0', keyframeUntil: 0.9 })).job.id);
    assert.equal(done.status, 'completed', done.error);
    const body = serve.log.submitted[0];
    assert.equal(body.preset, 'viggle-remake');
    assert.equal(body.pins, '0');
    assert.equal(body.keyframe_until, 0.9);
    assert.equal(body.sampler, undefined);
    assert.equal(body.cfg, undefined);
    assert.match(body.refs[0], /\.mp4$/);
    assert.match(body.refs[1], /\.png$/);
    assert.equal(body.audio, 'forced');
});

test('RefMod 构建：名称、素材与覆盖确认都会校验，成功后以命令行编码并刷新列表', { timeout: 20_000 }, async t => {
    const serve = mockServe({ statuses: [] });
    const url = await listen(t, serve.handler);
    const calls = [];
    const { call, raw, finish, config, upload } = await makeWorkspace(t, url, { refmods: ['hero'], cli: async args => { calls.push(args); } });
    await call('/connect', 'POST', config);
    const refs = [(await upload('a.png')).id, (await upload('b.mp4')).id];

    assert.equal((await raw('/refmods', 'POST', { name: '../evil', refs })).status, 400);
    assert.equal((await raw('/refmods', 'POST', { name: 'none', refs })).status, 400);
    assert.equal((await raw('/refmods', 'POST', { name: 'x', refs: [] })).status, 400);
    assert.equal((await raw('/refmods', 'POST', { name: 'x', refs, description: '--models /etc' })).status, 400);
    assert.equal((await raw('/refmods', 'POST', { name: 'hero', refs })).status, 409, '已存在需要确认覆盖');
    assert.equal(calls.length, 0);

    const { status, data } = await raw('/refmods', 'POST', { name: 'dama', refs, concept: 'character', retention: 'fully_preserved', dtype: 'bf16', description: '测试角色' });
    assert.equal(status, 202);
    const done = await finish(data.job.id);
    assert.equal(done.status, 'completed', done.error);
    assert.equal(done.kind, 'refmod');
    assert.deepEqual(done.result, { kind: 'refmod', name: 'dama' });
    const args = calls[0];
    assert.equal(args[0], 'refmod');
    assert.equal(args[args.indexOf('-o') + 1], 'dama');
    assert.equal(args.filter(arg => arg === '--ref').length, 2);
    assert.equal(args[args.indexOf('--retention') + 1], 'fully_preserved');
    assert.equal(args[args.indexOf('--dtype') + 1], 'bf16');
    assert.equal(args[args.indexOf('--description') + 1], '测试角色');

    const overwritten = await raw('/refmods', 'POST', { name: 'hero', refs, overwrite: true });
    assert.equal(overwritten.status, 202);
    await finish(overwritten.data.job.id);
});

test('H3 图像、局部重绘、Remake 的素材与参数组合校验', () => {
    const id = (n, ext) => `${String(n).padStart(8, '0')}-1111-1111-1111-111111111111.${ext}`;
    const parse = body => parseTelaRender({ prompt: '测试', ...body });
    // Remake：恰好 1 段引导视频，角色图或 RefMod 至少其一，定位帧不超过角色图数。
    assert.throws(() => parse({ mode: 'remake', refs: [id(1, 'png')] }), /1 段动作引导视频/);
    assert.throws(() => parse({ mode: 'remake', refs: [id(1, 'mp4')] }), /角色图/);
    assert.throws(() => parse({ mode: 'remake', refs: [id(1, 'png'), id(2, 'mp4'), id(3, 'wav')] }), /参考音频/);
    assert.throws(() => parse({ mode: 'remake', refs: [id(1, 'png'), id(2, 'mp4')], pins: '0,45' }), /不能超过角色图数量/);
    assert.throws(() => parse({ mode: 'remake', refs: [id(1, 'png'), id(2, 'mp4')], pins: 'a' }), /定位帧/);
    assert.ok(parse({ mode: 'remake', refs: [id(2, 'mp4')], extraParams: [{ key: 'refmod', value: 'dama' }] }));
    assert.throws(() => parse({ refs: [], pins: '0' }), /Remake/);
    // 局部重绘：画布与蒙版必填，参考素材不含视频，仅该模式可用的选项在其他模式被拒绝。
    assert.throws(() => parse({ mode: 'inpaint', canvas: id(1, 'png') }), /画布.*蒙版/);
    assert.throws(() => parse({ mode: 'inpaint', canvas: id(1, 'wav'), mask: id(2, 'png') }), /画布.*蒙版/);
    assert.throws(() => parse({ mode: 'inpaint', canvas: id(1, 'png'), mask: id(2, 'png'), refs: [id(3, 'mp4')] }), /图片和音频/);
    assert.throws(() => parse({ canvas: id(1, 'png'), mask: id(2, 'png') }), /局部重绘/);
    assert.throws(() => parse({ facefix: true }), /局部重绘/);
    assert.throws(() => parse({ denoise: 0.5 }), /局部重绘/);
    assert.throws(() => parse({ mode: 'inpaint', canvas: id(1, 'png'), mask: id(2, 'png'), denoise: 0 }), /去噪强度/);
    // 图像输出：帧数固定为 1，视频专属进阶参数不可用。
    const still = parse({ mode: 'inpaint', canvas: id(1, 'png'), mask: id(2, 'png'), frames: 99 });
    assert.equal(still.frames, 1);
    assert.equal(telaOutputKind(still), 'image');
    assert.equal(telaOutputKind(parse({ mode: 'inpaint', canvas: id(1, 'mp4'), mask: id(2, 'png') })), 'video');
    assert.throws(() => parse({ mode: 'image', extraParams: [{ key: 'window-overlap', value: 8 }] }), /不适用/);
    assert.throws(() => parse({ mode: 'image', extraParams: [{ key: 'pix-fmt', value: 'yuv444p' }] }), /不适用/);
    assert.ok(parse({ mode: 'image', extraParams: [{ key: 'refmod', value: 'dama' }] }));
    assert.throws(() => parse({ mode: 'image', refs: [id(1, 'mp4')] }), /只能是图片/);
    assert.throws(() => parse({ mode: 'image', firstFrame: id(1, 'png') }), /FL2VA/);
});

test('隐私文生图和静帧重绘在远端 tmpfs 运行，并把 PNG 持久保存到本地', { timeout: 20_000 }, async t => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-tela-private-image-'));
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
    const config = { mode: 'ssh', executable: 'tela', sshHost: 'example.com', shareGpu: false };
    const ownerRoot = path.join(dataDir, 'users', 'owner', 'tela');
    await fs.mkdir(ownerRoot, { recursive: true });
    await fs.writeFile(path.join(ownerRoot, 'connection.json'), JSON.stringify(config));
    const storage = createStorageManager(dataDir);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const seen = [];
    const workspace = createTelaWorkspace({
        dataDir, storage,
        readJsonBody: async req => JSON.parse(await readBody(req)),
        sendJson: (res, status, body) => json(res, status, body), serveStaticFile: async () => false, authority: () => {},
        runnerFactory: async () => ({
            join: path.posix.join, url: 'http://127.0.0.1:1', version: async () => 'sfumato tela 0.5.1 (abi v4)',
            info: async () => ({ modelsDir: '/models', models: { checkpoints: [], loras: [], refmods: [] } }), close() {},
            stage: async () => assert.fail('该任务不应创建普通远端目录'),
            async privateRender({ dir, files, outputKind, args, reserve }) {
                assert.match(dir, /^\/dev\/shm\/qdc_tela_[a-f0-9]{32}$/);
                assert.equal(outputKind, 'image');
                assert.ok(args.includes(`${dir}/output.png`));
                assert.ok(args.includes(`@${dir}/prompt.txt`));
                assert.ok(files.every(file => Buffer.isBuffer(file.buffer)));
                if (files.find(file => file.name === 'prompt.txt').buffer.toString() === '文生图') {
                    assert.ok(args.includes(`@${dir}/prompt-neg.txt`));
                    assert.equal(files.find(file => file.name === 'prompt-neg.txt').buffer.toString(), '避免过曝');
                    assert.ok(!args.includes('避免过曝'));
                }
                const valid = files.find(file => file.name === 'prompt.txt').buffer.toString() !== '损坏输出';
                const buffer = valid ? png : Buffer.from('not a PNG');
                seen.push(files.length);
                reserve.add(buffer.length);
                return { buffer, durationMs: 987 };
            },
        }),
    });
    t.after(() => workspace.close());
    const app = await listen(t, async (req, res) => {
        try { await workspace.routes(req, res, new URL(req.url, 'http://localhost').pathname, req.method, 'owner'); }
        catch (err) { json(res, err.statusCode || 500, { error: err.message }); }
    });
    const post = (route, method, body) => fetch(app + prefix + route, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await post('/privacy', 'PUT', { enabled: true, limit: 1 })).status, 200);
    assert.equal((await post('/connect', 'POST', config)).status, 200);
    const image = { prompt: '文生图', mode: 'image', width: 512, height: 512,
        customParams: [{ key: '--prompt-neg', value: '避免过曝' }] };
    const preview = await (await post('/preview', 'POST', image)).json();
    assert.equal(preview.transport, 'cli');
    assert.ok(!preview.command.includes('避免过曝'));
    assert.match(preview.command, /\/dev\/shm\/qdc_tela_[^']+\/output\.png/);
    async function render(body) {
        const response = await post('/jobs', 'POST', body);
        assert.equal(response.status, 202);
        const { job } = await response.json();
        assert.equal(job.privateExecution, true);
        for (const deadline = Date.now() + 10_000; Date.now() < deadline;) {
            const { job: detail } = await (await fetch(app + prefix + '/jobs/' + job.id)).json();
            if (['completed', 'failed'].includes(detail.status)) return detail;
            await new Promise(resolve => setTimeout(resolve, 15));
        }
        assert.fail('图片任务未结束');
    }
    async function upload(name) {
        const response = await fetch(app + prefix + '/assets?name=' + name, { method: 'POST', body: png });
        assert.equal(response.status, 201);
        const asset = await response.json();
        assert.equal(asset.ephemeral, true);
        return asset.id;
    }
    const original = await render(image);
    const canvas = await upload('canvas.png');
    const mask = await upload('mask.png');
    const retouch = await render({ mode: 'inpaint', prompt: '静帧重绘', canvas, mask });
    assert.deepEqual(seen, [2, 3]);
    for (const job of [original, retouch]) {
        assert.equal(job.status, 'completed', job.error);
        assert.equal(job.result.mediaType, 'image');
        assert.equal(job.result.ephemeral, undefined);
        assert.equal(job.result.prompt, undefined);
        assert.deepEqual([job.result.width, job.result.height, job.result.durationMs], [1, 1, 987]);
        assert.match(job.result.url, /^\/media\/owner\/img_.+\.png$/);
    }
    const broken = await render({ ...image, prompt: '损坏输出' });
    assert.equal(broken.status, 'failed');
    assert.match(broken.error, /PNG/);
    assert.equal((await post('/privacy/clear', 'POST')).status, 200);
    const freshStorage = createStorageManager(dataDir);
    assert.deepEqual((await freshStorage.getGallery('owner')).map(item => item.id), [retouch.result.id, original.result.id]);
    assert.deepEqual(await fs.readFile(freshStorage.resolveMediaFile('owner', retouch.result.filename)), png);
});

test('Tela v0.5.21 新采样器、进阶参数与自定义参数同时映射到 CLI 和 HTTP，并阻断危险参数', () => {
    assert.equal(telaVersionAtLeast('tela 0.5.21', 0, 5, 21), true);
    assert.equal(telaVersionAtLeast('tela 0.5.20', 0, 5, 21), false);
    assert.equal(telaVersionAtLeast('tela 0.5.1', 0, 5, 21), false);

    const form = parseTelaRender({
        mode: 'fl2va',
        prompt: 'rainy neon street',
        sampler: 'res_2s',
        cfg: 4.5,
        extraParams: [
            { key: 'guidance', value: 'zero-star,tcfg,norm=1.0' },
            { key: 'slg', value: '7,8,9:scale=3.0:range=0.01..0.15' },
            { key: 'dial', value: 'film:0.8:hold,neon:0.4' },
            { key: 'latent-upscaler', value: 'refine' },
            { key: 'upscaler', value: 'relayvsr:x4' },
            { key: 'spark-reblock-reuse', value: 'off' },
            { key: 'swiglu-quant', value: 'off' },
            { key: 'refiner-residency', value: 'host' },
            { key: 'ram-budget', value: '16gb' },
            { key: 'plato-key', value: 'qwen3vl_4b_to_h3_32b.safetensors' },
            { key: 'metadata', value: 'none' },
            { key: 'preset', value: 'anyflow2-t2va' },
        ],
        customParams: [
            { key: '--spark_tau', value: '0.75' },
            { key: 'future-flag', value: '7..9:mode=fast' },
            { key: 'offline', value: '' },
        ],
    });
    const built = buildTelaRender(form, { mode: 'local', executable: 'tela' }, {
        models: '/models',
        join: path.posix.join,
        asset: id => `/tmp/${id}`,
        out: '/tmp/out.mp4',
        prompt: '/tmp/prompt.txt',
        negativePrompt: '/tmp/neg.txt',
    });

    assert.equal(built.data.sampler, 'res_2s');
    assert.equal(built.data.preset, 'anyflow2-t2va');
    assert.ok(built.data.options.includes('guidance=zero-star,tcfg,norm=1.0'));
    assert.ok(built.data.options.includes('slg=7,8,9:scale=3.0:range=0.01..0.15'));
    assert.ok(built.data.options.includes('dial=film:0.8:hold'));
    assert.ok(built.data.options.includes('dial=neon:0.4'));
    assert.ok(built.data.options.includes('spark-tau=0.75'));
    assert.ok(built.data.options.includes('future-flag=7..9:mode=fast'));
    assert.ok(built.data.options.includes('offline=on'));
    // ram-budget 属于 Tela v0.5.21 serve 启动期选项，必须从 HTTP options 过滤，但保留在 CLI 参数中。
    assert.ok(!built.data.options.some(opt => opt.startsWith('ram-budget=') || opt.startsWith('ram_budget=')));
    assert.ok(built.args.includes('--ram-budget') && built.args.includes('16gb'));
    assert.ok(built.args.includes('--spark-tau') && built.args.includes('0.75'));
    assert.ok(built.args.includes('--offline'));

    for (const bad of [
        { key: 'models', value: '/etc' },
        { key: 'api-key', value: 'secret' },
        { key: 'spill-dir', value: '/tmp/x' },
        { key: 'out', value: 'x.mp4' },
        { key: 'spark-tau', value: '../evil' },
        { key: 'spark-tau', value: '/etc/passwd' },
        { key: 'spark-tau', value: '@secret.txt' },
        { key: 'bad key!', value: '1' },
    ]) {
        assert.throws(() => parseTelaRender({ mode: 'fl2va', prompt: 'ok', customParams: [bad] }));
    }
});

test('Tela v0.5.21 serve 启动自动附加 --allow-local-paths 并合并 /v1/refmods，旧版 v0.5.1 不附加', async t => {
    const runWithVersion = async version => {
        const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-tela-v0521-'));
        t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
        let startedArgs = null;
        let ready = false;
        const serveUrl = await listen(t, (req, res) => {
            if (req.url === '/health') return json(res, ready ? 200 : 503, ready ? { ok: true, ready: true, version, abi_version: 4 } : { ok: false, ready: false });
            if (req.url === '/v1/refmods') {
                if (version === '0.5.21') return json(res, 200, { object: 'list', data: [{ id: 'serve_hero' }] });
                return json(res, 404, apiError(404, 'not found'));
            }
            json(res, 404, apiError(404, 'not found'));
        });
        const workspace = createTelaWorkspace({
            dataDir,
            storage: createStorageManager(dataDir),
            readJsonBody: async req => JSON.parse(await readBody(req) || '{}'),
            sendJson: (res, status, data) => json(res, status, data),
            serveStaticFile: async () => {},
            authority: () => {},
            frontendEnabled: false,
            frontendDefaultPort: 0,
            runnerFactory: async () => ({
                join: path.posix.join,
                url: serveUrl,
                version: async () => `tela ${version}`,
                info: async () => ({ modelsDir: '/models', models: { checkpoints: ['minimax-h3-fl2va-int4.safetensors'], loras: [], refmods: ['disk_char'] } }),
                start: async args => { startedArgs = args; ready = true; },
                startupError: () => null,
                stop: async () => {},
                isManaged: async () => true,
                close() {},
            }),
        });
        t.after(() => workspace.close());
        const app = await listen(t, async (req, res) => {
            try { await workspace.routes(req, res, new URL(req.url, 'http://localhost').pathname, req.method, 'owner'); }
            catch (err) { json(res, err.statusCode || 500, { error: err.message }); }
        });
        const resp = await fetch(app + prefix + '/connect', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: 'local', executable: 'tela', modelsDir: '/models', servePort: 8765, shareGpu: false }),
        });
        assert.equal(resp.status, 200);
        return { startedArgs, state: await resp.json() };
    };

    const v21 = await runWithVersion('0.5.21');
    assert.ok(v21.startedArgs.includes('--allow-local-paths'));
    assert.deepEqual(v21.state.models.refmods, ['disk_char', 'serve_hero']);

    const v01 = await runWithVersion('0.5.1');
    assert.ok(!v01.startedArgs.includes('--allow-local-paths'));
    assert.deepEqual(v01.state.models.refmods, ['disk_char']);
});
