import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStudioServer } from '../server.mjs';
import { parseMupixartReferenceUrls } from '../public/js/core/cloud-presets.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const localOrigin = async server => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return `http://127.0.0.1:${server.address().port}`;
};
const jsonPost = body => ({
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const eventsFrom = text => text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));

test('Mupixart 参考图校验保留签名和顺序，拦截私网、无效格式和超限', () => {
    const urls = ['https://cdn.example.com/a?sig=one%2Btwo', 'http://images.example.net/b.png'];
    assert.deepEqual(parseMupixartReferenceUrls(urls.join('\r\n')), urls);
    for (const url of ['http:cdn.example.com/a', 'http://127.1/a', 'http://192.168.1.2/a', 'http://[::1]/a', 'https://name:pass@cdn.example.com/a']) {
        assert.throws(() => parseMupixartReferenceUrls([url]), /第 1 条参考图/);
    }
    assert.throws(() => parseMupixartReferenceUrls(Array(11).fill(urls[0])), /最多接受 10 张/);
});

test('Mupixart 受理后可续查同一任务，私有 HTTP 下载仅在管理员配置下开放', { timeout: 20_000 }, async t => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-sd55-test-'));
    const requests = [];
    let assetRequests = 0;
    let assetReceivedCredentials = false;
    const taskId = 'task_a1b2/原样';
    const mediaServer = http.createServer((req, res) => {
        assetRequests++;
        assetReceivedCredentials ||= Boolean(req.headers.authorization || req.headers['x-api-key']);
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(png);
    });
    const cdnOrigin = await localOrigin(mediaServer);
    const provider = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
        requests.push({ method: req.method, path: req.url, key: req.headers['x-api-key'], authorization: req.headers.authorization, body });
        res.setHeader('content-type', 'application/json');
        if (req.method === 'POST' && req.url === '/api/v1/relay/generateSD55') {
            res.statusCode = 201;
            res.end(JSON.stringify({ code: 201, request_id: 'different_request_id', data: { task_id: taskId, status: 'QUEUED' } }));
        } else if (req.method === 'GET' && req.url === `/api/v1/relay/task/${encodeURIComponent(taskId)}`) {
            res.end(JSON.stringify({ code: 200, data: { task_id: taskId, status: 'success', result_url: `${cdnOrigin}/signed?id=png` } }));
        } else {
            res.statusCode = 404;
            res.end(JSON.stringify({ message: '任务不存在' }));
        }
    });
    const providerOrigin = await localOrigin(provider);
    const studio = createStudioServer({ dataDir, upstreamOrigins: [providerOrigin] });
    const studioOrigin = await localOrigin(studio);
    t.after(async () => {
        await Promise.all([studio, provider, mediaServer].map(server => new Promise(resolve => server.close(resolve))));
        await fs.rm(dataDir, { recursive: true, force: true });
    });

    const request = {
        profile: { id: 'mupixart-test', protocol: 'mupixart_sd55', baseUrl: `${providerOrigin}/api/v1`, apiKey: 'mock-sd55-key', resolution: '1k',
            referenceUrlsText: 'https://cdn.example.com/unused.png' },
        prompt: '图1和图2站在公园', width: 800, height: 1000,
        referenceUrls: ['https://cdn.example.com/first.png', 'https://cdn.example.com/second.png'],
    };
    const run = async input => eventsFrom(await (await fetch(`${studioOrigin}/api/studio/cloud/image`, jsonPost(input))).text());
    const first = await run(request);
    assert.equal(first.find(event => event.remoteTaskId)?.remoteTaskId, taskId);
    assert.match(first.at(-1).error, /HTTPS|私有网络/);
    assert.equal(first.at(-1).remoteTaskPhase, 'result_ready');
    assert.equal(first.at(-1).remoteTaskId, taskId);
    assert.equal(assetRequests, 0);
    const receipts = async profile => (await (await fetch(`${studioOrigin}/api/studio/cloud/mupixart/tasks?profileId=${profile}`)).json()).tasks;
    const [pending] = await receipts('mupixart-test');
    assert.equal(pending.taskId, taskId);
    assert.equal(pending.phase, 'result_ready');
    assert.deepEqual(await receipts('other-profile'), []);

    const trust = await fetch(`${studioOrigin}/api/studio/agent/trusted-origins`, jsonPost({ origin: cdnOrigin }));
    assert.equal(trust.status, 200);
    await trust.json();
    const retried = await run({ ...request, remoteTaskId: taskId });
    const item = retried.at(-1).item;
    assert.equal(item.mediaType, 'image');
    assert.equal(item.width, 1);
    assert.equal(item.height, 1);
    assert.equal(item.sizeBytes, png.length);
    assert.deepEqual(Buffer.from(await (await fetch(studioOrigin + item.url)).arrayBuffer()), png);
    assert.equal(assetRequests, 1);
    assert.equal(assetReceivedCredentials, false);
    assert.equal((await receipts('mupixart-test'))[0].itemId, item.id);
    assert.equal((await run({ ...request, remoteTaskId: taskId })).at(-1).item.id, item.id);
    assert.deepEqual(requests.map(({ method, path: url }) => [method, url]), [
        ['POST', '/api/v1/relay/generateSD55'],
        ['GET', `/api/v1/relay/task/${encodeURIComponent(taskId)}`],
        ['GET', `/api/v1/relay/task/${encodeURIComponent(taskId)}`],
    ]);
    assert.ok(requests.every(req => req.key === 'mock-sd55-key' && !req.authorization));
    assert.deepEqual(requests[0].body, {
        prompt: request.prompt, aspect_ratio: '4:5', resolution: '1k', image_urls: request.referenceUrls,
    });
});
