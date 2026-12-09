import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { createTelaWorkspace } from '../server/tela-workspace.mjs';
import { createStorageManager } from '../server/storage.mjs';
import { createTelaRunner } from '../server/tela-execution.mjs';
import { createPrivateMediaCache, sendPrivateMedia } from '../server/tela-private-media.mjs';

const prefix = '/api/studio/tela';

async function startServer(t, handler) {
    const server = http.createServer(handler);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}`;
}

test('隐私成片仅使用远端 tmpfs 渲染，本地永久保存且不受内存保留数量影响', async t => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-tela-privacy-test-'));
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
    const config = { mode: 'ssh', executable: 'tela', sshHost: 'example.com', shareGpu: false };
    const ownerRoot = path.join(dataDir, 'users', 'owner', 'tela');
    await fs.mkdir(ownerRoot, { recursive: true });
    await fs.writeFile(path.join(ownerRoot, 'connection.json'), JSON.stringify(config));
    const videoBytes = Buffer.from('synthetic test video');
    const assetBytes = Buffer.from('synthetic test image');
    const storage = createStorageManager(dataDir);
    let released = 0;
    let rendered = 0;
    const healthUrl = await startServer(t, (req, res) => {
        if (req.url === '/free') released++;
        res.end(JSON.stringify({ status: 'ok', ok: true, ready: true, version: '0.5.1', abi_version: 4 }));
    });
    const workspace = createTelaWorkspace({
        dataDir, storage,
        readJsonBody: async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); return JSON.parse(Buffer.concat(chunks).toString()); },
        sendJson: (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); },
        serveStaticFile: async () => assert.fail('隐私媒体不能读取持久文件'), authority: () => {},
        runnerFactory: async () => ({
            join: path.posix.join, url: healthUrl, version: async () => 'sfumato tela 0.5.1 (abi v4)',
            info: async () => ({ modelsDir: '/models', models: { checkpoints: ['h3-fl2va.safetensors'], loras: [] } }),
            stage: async () => assert.fail('隐私任务不能进入远端普通暂存目录'),
            async privateRender({ dir, files, args, outputKind, reserve }) {
                assert.match(dir, /^\/dev\/shm\/qdc_tela_[a-f0-9]{32}$/);
                assert.equal(outputKind, 'video');
                assert.ok(args.includes(`${dir}/output.mp4`));
                assert.ok(files.every(file => Buffer.isBuffer(file.buffer)));
                assert.deepEqual(files.find(file => file.name.endsWith('.png')).buffer, assetBytes);
                assert.equal(files.find(file => file.name === 'prompt.txt').buffer.toString(), 'synthetic private prompt');
                reserve.add(videoBytes.length);
                rendered++;
                return { buffer: videoBytes, durationMs: 2345 };
            },
            close() {},
        }),
    });
    t.after(() => workspace.close());
    const app = await startServer(t, async (req, res) => {
        try { await workspace.routes(req, res, new URL(req.url, 'http://localhost').pathname, req.method, req.headers['x-test-user'] || 'owner'); }
        catch (err) { res.writeHead(err.statusCode || 500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: err.message })); }
    });
    const request = (route, options = {}) => fetch(app + (route.startsWith(prefix) ? route : prefix + route), options);
    async function json(route, method, body) {
        const result = await request(route, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
        const data = await result.json();
        assert.ok(result.ok, `${route}: ${JSON.stringify(data)}`);
        return data;
    }
    const privacy = await json('/privacy', 'PUT', { enabled: true, limit: 1 });
    assert.equal(privacy.privacy.enabled, true);
    assert.equal(privacy.privacy.outputStorage, 'library');
    await json('/connect', 'POST', config);
    const upload = await request('/assets?name=synthetic.png', { method: 'POST', body: assetBytes });
    assert.equal(upload.status, 201);
    const asset = await upload.json();
    assert.equal(asset.ephemeral, true);
    assert.equal((await request(asset.url, { headers: { 'x-test-user': 'other' } })).status, 404);
    const read = await request(asset.url, { headers: { Range: 'bytes=0-3' } });
    assert.equal(read.status, 206);
    assert.match(read.headers.get('Cache-Control'), /no-store/);
    assert.deepEqual(Buffer.from(await read.arrayBuffer()), assetBytes.subarray(0, 4));
    const render = async (assetId = asset.id, options = {}) => {
        const { job } = await json('/jobs', 'POST', { prompt: 'synthetic private prompt', firstFrame: assetId, mode: 'fl2va', ...options });
        // 按时间等而不是按次数，快机器上次数会先数完（见 tela-serve-api 的 finish）
        for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
            const status = (await json(`/jobs/${job.id}`, 'GET')).job;
            if (status.status === 'completed') return status;
            if (status.status === 'failed') assert.fail(status.error);
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.fail('任务未完成');
    };
    const first = await render();
    assert.equal(first.privateExecution, true);
    assert.equal(first.ephemeral, undefined);
    assert.equal(first.result.ephemeral, undefined);
    assert.equal(first.result.durationMs, 2345);
    assert.match(first.result.url, /^\/media\/owner\/vid_/);
    assert.equal(first.result.prompt, undefined);
    const second = await render();
    assert.equal(rendered, 2);
    assert.equal(released, 2);
    const state = await json('/state', 'GET');
    assert.equal(state.privacy.retainedVideos, 0);
    assert.equal(state.privacy.retainedAssets, 1);
    assert.deepEqual(state.jobs.map(job => job.id), [second.id, first.id]);
    assert.deepEqual((await fs.readdir(ownerRoot)).sort(), ['connection.json', 'privacy.json']);
    const cleared = await json('/privacy/clear', 'POST');
    assert.equal(cleared.privacy.bytes, 0);
    assert.equal(cleared.assets.length, 0);
    assert.equal((await request(asset.url)).status, 404);
    assert.deepEqual(cleared.jobs.map(job => job.id), [second.id, first.id]);
    const freshStorage = createStorageManager(dataDir);
    assert.deepEqual((await freshStorage.getGallery('owner')).map(item => item.id), [second.result.id, first.result.id]);
    assert.deepEqual(await fs.readFile(freshStorage.resolveMediaFile('owner', first.result.filename)), videoBytes);
    assert.deepEqual(await fs.readFile(freshStorage.resolveMediaFile('owner', second.result.filename)), videoBytes);
    assert.equal((await freshStorage.getGallery('other')).length, 0);

    await json('/privacy', 'PUT', { enabled: false, limit: 1 });
    const queuedUpload = await request('/assets?name=queued.png&ephemeral=1', { method: 'POST', body: assetBytes });
    const queuedAsset = await queuedUpload.json();
    assert.equal(queuedAsset.ephemeral, true);
    const queued = await render(queuedAsset.id, { ephemeral: true });
    assert.equal(queued.privateExecution, true);
    assert.equal(queued.result.ephemeral, undefined);
    const normalUpload = await request('/assets?name=normal.png', { method: 'POST', body: assetBytes });
    assert.equal(normalUpload.status, 201);
    const normalAsset = await normalUpload.json();
    assert.equal(normalAsset.ephemeral, undefined);
    assert.deepEqual(await fs.readFile(path.join(ownerRoot, 'assets', normalAsset.id)), assetBytes);
    const localPrivacy = await request('/privacy', { method: 'PUT', headers: { 'x-test-user': 'other', 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true, limit: 1 }) });
    assert.equal(localPrivacy.status, 400);
});

test('已有内存成片仍支持范围读取、FIFO 淘汰与清理', async t => {
    const evicted = [];
    const cache = createPrivateMediaCache(id => evicted.push(id), () => 0);
    const buffer = Buffer.from('synthetic private clip');
    const save = () => {
        const reserve = cache.reservation(true);
        reserve.add(buffer.length);
        return cache.saveVideo({ mediaType: 'video' }, buffer, reserve, 1);
    };
    const first = save();
    const second = save();
    assert.equal(second.ephemeral, true);
    assert.deepEqual(evicted, [first.id]);
    const app = await startServer(t, (req, res) => {
        const entry = cache.videos.get(second.id);
        if (entry) return sendPrivateMedia(req, res, entry.buffer, 'video/mp4');
        res.writeHead(404);
        res.end();
    });
    const tail = await fetch(app, { headers: { Range: 'bytes=-3' } });
    assert.equal(tail.status, 206);
    assert.match(tail.headers.get('Cache-Control'), /no-store/);
    assert.deepEqual(Buffer.from(await tail.arrayBuffer()), buffer.subarray(-3));
    cache.clear();
    assert.equal(cache.bytes, 0);
    assert.equal((await fetch(app)).status, 404);
    assert.deepEqual(evicted, [first.id, second.id]);
});

test('隐私 SSH 执行只读取任务内 PNG，并在传输异常后重试精确清理', async t => {
    const commands = [];
    let disconnect = false;
    let retry = false;
    const messages = [];
    const buffer = Buffer.from('synthetic png bytes');
    const config = { mode: 'ssh', executable: 'tela', servePort: 8765 };
    const runner = await createTelaRunner(config, message => messages.push(message), 'test-instance', {
        openSsh: async () => ({
            forward: async () => ({ url: 'http://127.0.0.1:1', close() {} }),
            async exec(command, { input, output } = {}) {
                commands.push(command);
                if (output) {
                    const chunks = [];
                    for await (const chunk of input) chunks.push(chunk);
                    assert.equal(Buffer.concat(chunks).toString(), 'private prompt');
                    if (disconnect) throw new Error('模拟 SSH 传输中断');
                    await new Promise((resolve, reject) => output.write(buffer, err => err ? reject(err) : resolve()));
                    return { stdout: '', stderr: 'QDC_TELA_RENDER_MS=270' };
                }
                if (disconnect && !retry) {
                    retry = true;
                    throw new Error('第一次尝试清理失败');
                }
                return { stdout: '', stderr: '' };
            },
            close() {},
        }),
    });
    t.after(() => runner.close());
    const taskName = 'qdc_tela_0123456789abcdef0123456789abcdef';
    const dir = '/dev/shm/' + taskName;
    const prompt = Buffer.from('private prompt');
    let reserved = 0;
    const params = {
        dir, files: [{ name: 'prompt.txt', size: prompt.length, buffer: prompt }],
        args: ['render', '--prompt', '@' + dir + '/prompt.txt', '-o', dir + '/output.png'],
        outputKind: 'image', maxBytes: 1024, reserve: { add: bytes => { reserved += bytes; } },
    };
    const result = await runner.privateRender(params);
    assert.deepEqual(result, { buffer, durationMs: 270 });
    assert.equal(reserved, buffer.length);
    assert.match(commands[0], /stat -f -c %T \/dev\/shm/);
    assert.match(commands[0], /cleanup\(\).*trap cleanup EXIT/);
    assert.ok(commands[0].includes(dir + '/output.png'));
    assert.ok(!commands[0].includes('output.mp4'));
    assert.match(commands[0], /cat --/);
    const cleanup = commands[1];
    assert.match(cleanup, /\.qin-tela-owner/);
    assert.ok(cleanup.includes(dir));
    disconnect = true;
    await assert.rejects(runner.privateRender(params), /SSH 传输中断/);
    assert.equal(commands[3], cleanup);
    assert.equal(commands[4], cleanup);
    assert.deepEqual(messages, []);
});

test('隐私素材保留数量有上限，活动任务的素材不会被淘汰', () => {
    const cache = createPrivateMediaCache(() => {}, () => 0);
    for (let index = 0; index < 8; index++) {
        const buffer = Buffer.from([index]);
        const reservation = cache.reservation();
        reservation.add(buffer.length);
        cache.saveAsset({ id: `asset${index}` }, buffer, reservation, 1);
        if (index === 0) cache.pin(['asset0']);
    }
    assert.equal(cache.assets.size, 7);
    assert.ok(cache.assets.has('asset0'));
    assert.ok(!cache.assets.has('asset1'));
    assert.equal(cache.bytes, 7);
});
