import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createStudioServer } from '../server.mjs';
import { createMupixartReceiptStore } from '../server/mupixart-receipts.mjs';
import { StudioQueueEngine, novelAiClient } from '../public/js/queue-engine.js';
import { NovelAiClient } from '../public/js/core/novelai-client.js';
import { store } from '../public/js/state.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const mp4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');
const json = (res, body, status = 200) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
};
async function listen(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return `http://127.0.0.1:${server.address().port}`;
}
async function setup(t, handler) {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-cloud-timing-'));
    const provider = http.createServer(handler);
    const providerOrigin = await listen(provider);
    const studio = createStudioServer({ dataDir, upstreamOrigins: [providerOrigin] });
    const studioOrigin = await listen(studio);
    t.after(async () => {
        await Promise.all([studio, provider].map(server => new Promise(resolve => server.close(resolve))));
        await fs.rm(dataDir, { recursive: true, force: true });
    });
    const run = async (kind, body) => {
        const response = await fetch(`${studioOrigin}/api/studio/cloud/${kind}`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        });
        assert.equal(response.status, 200);
        return (await response.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6))).at(-1);
    };
    return { dataDir, providerOrigin, studioOrigin, run };
}

test('云端同步生图和异步视频实际等待耗时进入素材库', { timeout: 15_000 }, async t => {
    let origin;
    const env = await setup(t, async (req, res) => {
        if (req.url === '/v1/images/generations') {
            await delay(35);
            return json(res, { data: [{ b64_json: png.toString('base64') }] });
        }
        if (req.url === '/v1/videos') return json(res, { id: 'video-one', status: 'queued' });
        if (req.url === '/v1/videos/video-one') {
            return json(res, { id: 'video-one', status: 'completed', video_url: `${origin}/clip.mp4` });
        }
        if (req.url === '/clip.mp4') {
            res.writeHead(200, { 'content-type': 'video/mp4' });
            return res.end(mp4);
        }
        json(res, { error: 'not found' }, 404);
    });
    origin = env.providerOrigin;
    const [image, video] = await Promise.all([
        env.run('image', { profile: { protocol: 'openai_images', baseUrl: `${origin}/v1`, model: 'test-image', apiKey: 'mock' }, prompt: '测试图片', width: 512, height: 512 }),
        env.run('video', { profile: { protocol: 'openai_videos', baseUrl: `${origin}/v1`, model: 'test-video', apiKey: 'mock', submitPath: '/videos', pollPath: '/videos/{task_id}' }, prompt: '测试视频', duration: 15 }),
    ]);
    assert.equal(image.type, 'done');
    assert.equal(video.type, 'done');
    assert.ok(image.item.durationMs >= 30);
    assert.ok(video.item.durationMs >= 2_200);
    assert.notEqual(video.item.durationMs, 15_000);
    for (const event of [image, video]) assert.equal(event.item.durationSource, 'end-to-end');
    const gallery = await (await fetch(`${env.studioOrigin}/api/studio/gallery`)).json();
    for (const event of [image, video]) assert.equal(gallery.items.find(item => item.id === event.item.id)?.durationMs, event.item.durationMs);
});

test('已出图续取沿用首次观测成品的计时，旧回执起点缺失时保持未知', { timeout: 25_000 }, async t => {
    let origin;
    let submissions = 0;
    let available = false;
    const env = await setup(t, async (req, res) => {
        if (req.url === '/api/v1/relay/generateSD55') {
            submissions++;
            return json(res, { code: 201, data: { task_id: 'measured-task', status: 'QUEUED' } }, 201);
        }
        if (req.url.startsWith('/api/v1/relay/task/')) {
            const taskId = decodeURIComponent(req.url.split('/').at(-1));
            return json(res, { code: 200, data: { task_id: taskId, status: 'success', result_url: `${origin}/result.png` } });
        }
        if (req.url === '/result.png' && available) {
            res.writeHead(200, { 'content-type': 'image/png' });
            return res.end(png);
        }
        json(res, { error: 'try again' }, 503);
    });
    origin = env.providerOrigin;
    const request = { profile: { id: 'timed-sd55', protocol: 'mupixart_sd55', baseUrl: `${origin}/api/v1`, apiKey: 'mock', resolution: '1k' }, prompt: '测试出图', width: 1024, height: 1024 };
    const first = await env.run('image', request);
    assert.equal(first.type, 'error');
    assert.equal(first.remoteTaskPhase, 'result_ready');
    const receipts = createMupixartReceiptStore(env.dataDir);
    const [pending] = await receipts.list('local_owner', 'timed-sd55');
    assert.ok(pending.readyAt - pending.startedAt >= 5_000);
    await receipts.remember('local_owner', { taskId: 'legacy-task', profileId: 'timed-sd55', phase: 'result_ready', createdAt: Date.now() - 60_000 });
    available = true;
    const [recovered, legacy] = await Promise.all([
        env.run('image', { ...request, remoteTaskId: 'measured-task' }),
        env.run('image', { ...request, remoteTaskId: 'legacy-task' }),
    ]);
    assert.equal(recovered.type, 'done');
    assert.equal(recovered.item.durationMs, pending.readyAt - pending.startedAt);
    assert.equal(recovered.item.durationSource, 'end-to-end');
    assert.equal(legacy.type, 'done');
    assert.ok(!legacy.item.durationMs);
    assert.equal(legacy.item.durationSource, undefined);
    assert.equal(submissions, 1);
});

test('NovelAI 代理计时与直连计时都实际传入队列成图保存参数', async t => {
    const oldConfig = store.config;
    const oldProxy = novelAiClient.proxyState;
    t.after(() => { store.config = oldConfig; novelAiClient.proxyState = oldProxy; });
    store.config = { ...oldConfig, novelai: { ...oldConfig.novelai, apiKey: 'mock-key' } };
    novelAiClient.proxyState = { available: true, novelaiProxy: true };
    t.mock.method(globalThis, 'fetch', async url => {
        if (String(url).includes('/novelai/generate')) return Response.json({ base64: png.toString('base64'), mimeType: 'image/png', durationMs: 731 });
        await delay(20);
        return Response.json({ base64: png.toString('base64') });
    });
    const queue = new StudioQueueEngine();
    let saved;
    t.mock.method(queue, '_saveTaskMedia', async (_task, item) => {
        saved = item;
        return { item };
    });
    await queue._executeNovelAiTask({ prompt: '测试 NovelAI', abortController: new AbortController() }, () => {});
    assert.equal(saved.dataUrl, `data:image/png;base64,${png.toString('base64')}`);
    assert.equal(saved.durationMs, 731);
    assert.equal(saved.durationSource, 'end-to-end');

    const directClient = new NovelAiClient();
    directClient.proxyState = { available: false, novelaiProxy: false };
    const direct = await directClient.generateImage({ model: 'test' }, { apiUrl: 'https://example.com/ai/generate-image', apiKey: 'mock-key' });
    assert.ok(direct.durationMs >= 20);
    assert.equal(direct.durationSource, 'end-to-end');
    assert.equal(direct.images[0].dataUrl, `data:image/png;base64,${png.toString('base64')}`);
});
