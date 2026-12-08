import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { createTelaWorkspace } from '../server/tela-workspace.mjs';
import { createPrivateMediaCache } from '../server/tela-private-media.mjs';

const prefix = '/api/studio/tela';

async function startServer(t, handler) {
    const server = http.createServer(handler);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}`;
}

test('隐私成片仅在账号内存中保留，支持范围读取、FIFO 淘汰及主动清理', async t => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-tela-privacy-test-'));
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
    const config = { mode: 'ssh', executable: 'tela', sshHost: 'example.com', shareGpu: false };
    const ownerRoot = path.join(dataDir, 'users', 'owner', 'tela');
    await fs.mkdir(ownerRoot, { recursive: true });
    await fs.writeFile(path.join(ownerRoot, 'connection.json'), JSON.stringify(config));
    const videoBytes = Buffer.from('synthetic test video');
    const assetBytes = Buffer.from('synthetic test image');
    let released = 0;
    let rendered = 0;
    const healthUrl = await startServer(t, (req, res) => {
        if (req.url === '/free') released++;
        res.end(JSON.stringify({ status: 'ok', ok: true, ready: true, version: '0.5.1', abi_version: 4 }));
    });
    const workspace = createTelaWorkspace({
        dataDir, storage: { getConfig: async () => ({}), saveMedia: async () => assert.fail('隐私任务不能保存媒体') },
        readJsonBody: async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); return JSON.parse(Buffer.concat(chunks).toString()); },
        sendJson: (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); },
        serveStaticFile: async () => assert.fail('隐私媒体不能读取持久文件'), authority: () => {},
        runnerFactory: async () => ({
            join: path.posix.join, url: healthUrl, version: async () => 'sfumato tela 0.5.1 (abi v4)',
            info: async () => ({ modelsDir: '/models', models: { checkpoints: ['h3-fl2va.safetensors'], loras: [] } }),
            async privateRender({ dir, files, args, reserve }) {
                assert.match(dir, /^\/dev\/shm\/qdc_tela_[a-f0-9]{32}$/);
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
    assert.equal(first.result.ephemeral, true);
    assert.equal(first.result.durationMs, 2345);
    const partial = await request(first.result.url, { method: 'HEAD', headers: { Range: 'bytes=-3' } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('Content-Length'), '3');
    assert.equal((await request(first.result.url, { headers: { 'x-test-user': 'other' } })).status, 404);
    const second = await render();
    assert.equal(rendered, 2);
    assert.equal(released, 2);
    assert.equal((await request(first.result.url, { method: 'HEAD' })).status, 404);
    assert.equal((await request(`/jobs/${first.id}`)).status, 404);
    assert.deepEqual(Buffer.from(await (await request(second.result.url)).arrayBuffer()), videoBytes);
    const state = await json('/state', 'GET');
    assert.equal(state.privacy.retainedVideos, 1);
    assert.equal(state.privacy.retainedAssets, 1);
    assert.deepEqual(state.jobs.map(job => job.id), [second.id]);
    assert.deepEqual((await fs.readdir(ownerRoot)).sort(), ['connection.json', 'privacy.json']);
    const cleared = await json('/privacy/clear', 'POST');
    assert.equal(cleared.privacy.bytes, 0);
    assert.equal(cleared.assets.length, 0);
    assert.equal((await request(second.result.url)).status, 404);
    assert.equal((await request(asset.url)).status, 404);

    await json('/privacy', 'PUT', { enabled: false, limit: 1 });
    const queuedUpload = await request('/assets?name=queued.png&ephemeral=1', { method: 'POST', body: assetBytes });
    const queuedAsset = await queuedUpload.json();
    assert.equal(queuedAsset.ephemeral, true);
    const queued = await render(queuedAsset.id, { ephemeral: true });
    assert.equal(queued.result.ephemeral, true);
    await json(queued.result.url, 'DELETE');
    assert.equal((await request(queued.result.url)).status, 404);
    const normalUpload = await request('/assets?name=normal.png', { method: 'POST', body: assetBytes });
    assert.equal(normalUpload.status, 201);
    const normalAsset = await normalUpload.json();
    assert.equal(normalAsset.ephemeral, undefined);
    assert.deepEqual(await fs.readFile(path.join(ownerRoot, 'assets', normalAsset.id)), assetBytes);
    const localPrivacy = await request('/privacy', { method: 'PUT', headers: { 'x-test-user': 'other', 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true, limit: 1 }) });
    assert.equal(localPrivacy.status, 400);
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
