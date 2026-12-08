import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStudioServer } from '../server.mjs';
import { computeCustomMediaSizing, runCustomCloudMedia } from '../server/custom-cloud-media.mjs';

const imageConfig = {
    format: 'qin-cloud-media-protocol', version: 1, kind: 'image', name: '比例生图',
    baseUrl: 'https://example.com/api/v1', auth: { type: 'header', header: 'X-API-Key' },
    submit: { path: '/images', body: { prompt: '{{prompt}}', ratio: '{{aspect_ratio}}', resolution: '{{resolution}}', images: '{{reference_urls}}' } },
    result: { urlPath: 'payload.artifact' },
    sizing: { mode: 'ratio', ratios: ['16:9', '9:16', '1:1'], ratioMap: { '9:16': 'portrait' }, resolutions: ['1K', '2K'] },
    references: { images: 'url', maxImages: 2 },
};
const profileFor = config => ({ id: 'mock-profile', protocol: 'custom-protocol', baseUrl: config.baseUrl, apiKey: 'mock-local-key', protocolConfig: config });
const jsonPost = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('导入协议提交时套用比例映射和清晰度档，不向供应商传无效像素', async () => {
    const result = await runCustomCloudMedia({ profile: profileFor(imageConfig), prompt: '海边', width: 608, height: 1088,
        resolution: '1536p', referenceUrls: ['https://cdn.example.com/input?id=one%2Btwo'] }, {
        kind: 'image', fetcher: async (url, request) => {
            assert.equal(url.href, 'https://example.com/api/v1/images');
            assert.equal(request.headers['X-API-Key'], 'mock-local-key');
            assert.deepEqual(JSON.parse(request.body), { prompt: '海边', ratio: 'portrait', resolution: '1K', images: ['https://cdn.example.com/input?id=one%2Btwo'] });
            return Response.json({ payload: { artifact: 'https://cdn.example.net/signed-result?id=one' } });
        }, download: async (media, opts) => {
            assert.equal(media.url, 'https://cdn.example.net/signed-result?id=one');
            assert.equal(opts.publicOnly, true);
            return { buffer: Buffer.from('mock') };
        },
    });
    assert.deepEqual(result.appliedSizing, { aspectRatio: '9:16', resolution: '1K' });
    assert.equal(result.requestedSize, undefined);
    assert.equal(computeCustomMediaSizing({ width: 512, height: 1024, aspectRatio: '16:9' }, imageConfig).values.aspect_ratio, '16:9');
    assert.equal(computeCustomMediaSizing({ width: 1224, height: 1020 }, { kind: 'image', sizing: { mode: 'ratio' } }).values.aspect_ratio, '6:5');
});

test('异步视频支持 POST 查询和二进制取件，续取不重发生成', async () => {
    const config = {
        format: 'qin-cloud-media-protocol', version: 1, kind: 'video', name: '首尾帧视频', baseUrl: 'https://example.com',
        submit: { path: '/generate', body: { prompt: '{{prompt}}', start: '{{first_frame_url}}', end: '{{last_frame_url}}', seconds: '{{duration}}' } },
        poll: { method: 'POST', path: '/lookup', body: { id: '{{task_id}}' }, taskIdPath: 'job', statusPath: 'phase', successStatuses: [2], failedStatuses: [3] },
        result: { downloadPath: '/files/{{file_id}}', fileIdPath: 'file' }, references: { firstFrame: 'url', lastFrame: 'url' },
    };
    const request = { profile: profileFor(config), prompt: '慢慢摇镜', duration: 6,
        firstFrameUrl: 'https://example.net/first.png', lastFrameUrl: 'https://example.net/last.png' };
    const calls = [];
    const receipts = [];
    const options = { kind: 'video', sleep: async () => {}, onTaskReceipt: (id, phase) => receipts.push([id, phase]), fetcher: async (url, opts) => {
        calls.push([opts.method || 'GET', url.pathname]);
        if (url.pathname === '/generate') {
            assert.deepEqual(JSON.parse(opts.body), { prompt: '慢慢摇镜', start: request.firstFrameUrl, end: request.lastFrameUrl, seconds: 6 });
            return Response.json({ job: 'paid-1' });
        }
        if (url.pathname === '/lookup') {
            assert.deepEqual(JSON.parse(opts.body), { id: 'paid-1' });
            return Response.json({ phase: 2, file: 'file 1' });
        }
        assert.equal(url.pathname, '/files/file%201');
        return new Response('mock-binary');
    } };
    assert.equal((await runCustomCloudMedia(request, options)).remoteTaskId, 'paid-1');
    assert.deepEqual(receipts, [['paid-1', 'accepted'], ['paid-1', 'result_ready']]);
    const recovered = await runCustomCloudMedia({ profile: request.profile, remoteTaskId: 'paid-1' }, options);
    assert.equal(recovered.buffer.toString(), 'mock-binary');
    assert.deepEqual(calls, [['POST', '/generate'], ['POST', '/lookup'], ['GET', '/files/file%201'], ['POST', '/lookup'], ['GET', '/files/file%201']]);
});

test('工作室渠道接口可校验、保存和分享，分享链接无凭据且只有已保存档案可执行', async t => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-channel-test-'));
    const server = createStudioServer({ dataDir });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        await fs.rm(dataDir, { recursive: true, force: true });
    });
    const origin = `http://127.0.0.1:${server.address().port}/api/studio`;
    const post = (route, body) => fetch(origin + route, jsonPost(body));
    const imported = await post('/cloud/protocol/import', { source: JSON.stringify(imageConfig) });
    assert.equal(imported.status, 200);
    const { profile, kind } = await imported.json();
    assert.equal(kind, 'image');
    assert.equal(profile.apiKey, '');
    const premature = await post('/cloud/image', { profile, prompt: '海边' });
    assert.equal(premature.status, 400);
    const edited = { ...profile, name: '工作室渠道', apiKey: 'mock-export-hidden' };
    const saved = await fetch(`${origin}/config`, { ...jsonPost({ cloud: { imageProfiles: [edited] } }), method: 'PUT' });
    assert.equal(saved.status, 200);
    const models = await (await post('/llm/models', { cloudProfile: { id: profile.id, kind } })).json();
    assert.deepEqual(models, { ok: true, models: [], configuredOnly: true });
    const exported = await post('/cloud/protocol/export', { kind, profile: edited });
    assert.equal(exported.status, 200);
    const { config, url } = await exported.json();
    assert.equal(config.profile.apiKey, undefined);
    assert.ok(!JSON.stringify(config).includes('mock-export-hidden'));
    const roundtrip = await (await post('/cloud/protocol/import', { source: url })).json();
    assert.equal(roundtrip.profile.name, '工作室渠道');
    assert.equal(roundtrip.profile.apiKey, '');
    assert.notEqual(profile.id, roundtrip.profile.id);
    const template = await (await fetch(`${origin}/cloud/protocol/template`)).json();
    assert.match(template.prompt, /aspect_ratio/);
    const incompatible = await post('/cloud/image', { profile: { id: profile.id }, remoteTaskId: 'paid-previous' });
    assert.equal(incompatible.status, 400);
});
