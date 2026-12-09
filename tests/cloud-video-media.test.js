import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { cloudVideoReferenceSettings, parseCloudMediaUrls } from '../public/js/core/cloud-media-inputs.js';
import { studioApi } from '../public/js/api.js';
import { StudioQueueEngine } from '../public/js/queue-engine.js';
import { createDefaultConfig, store } from '../public/js/state.js';
import { generateCloudVideo } from '../server/cloud-media-proxy.mjs';
import { normalizeCloudMediaProtocol } from '../server/cloud-media-protocol.mjs';
import { runCustomCloudMedia } from '../server/custom-cloud-media.mjs';
import { createOutboundPolicy } from '../server/outbound-policy.mjs';

const imageA = 'data:image/png;base64,YQ==';
const imageB = 'data:image/png;base64,Yg==';
const referenceVideo = 'data:video/mp4;base64,dmlkZW8=';
const videoUrl = 'https://example.net/camera.mp4';
const video = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');

async function provider(t) {
    const requests = [];
    const server = http.createServer(async (req, res) => {
        if (req.url === '/clip.mp4') {
            res.writeHead(200, { 'content-type': 'video/mp4' });
            res.end(video);
            return;
        }
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        requests.push({ path: req.url, body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined,
            auth: req.headers.authorization });
        const result = `${origin}/clip.mp4`;
        const data = req.url === '/v2/video_generation' ? { data: { id: 'task-a', status: 'queued' } } :
            req.url === '/v2/query/video_generation/task-a' ? { data: { status: 'succeeded', content: { url: result } } } :
                { video_url: result };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(data));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    t.after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    });
    const withOrigin = createOutboundPolicy([origin]);
    return { requests, run: (profile, payload) => withOrigin(() => generateCloudVideo({
        profile: { baseUrl: origin, apiKey: 'synthetic', ...profile }, prompt: '测试镜头', ...payload,
    })) };
}

test('New-API 的模型别名不自动开启素材字段，档案声明后保留各自角色', async t => {
    const { requests, run } = await provider(t);
    const profile = { protocol: 'openai_videos', model: 'veo3-fast', firstFrameField: 'image' };
    assert.equal(cloudVideoReferenceSettings(profile).lastFrame, 'none');
    await assert.rejects(run(profile, { firstFrameDataUrl: imageA, lastFrameDataUrl: imageB }), /不支持尾帧/);
    assert.equal(requests.length, 0);
    assert.equal((await run(profile, { firstFrameDataUrl: imageA })).ext, 'mp4');
    assert.equal(requests[0].body.image, imageA);

    const configured = { ...profile, lastFrameField: 'image_tail', referenceImageField: 'image_list',
        referenceVideoField: 'video_list', referenceVideoMode: 'data_url' };
    await run(configured, { firstFrameDataUrl: imageA, lastFrameDataUrl: imageB,
        referenceDataUrls: [imageB], referenceVideoDataUrls: [referenceVideo] });
    assert.deepEqual(requests[1].body, { model: 'veo3-fast', prompt: '测试镜头', duration: 5, resolution: '720p',
        aspect_ratio: '16:9', image: imageA, image_tail: imageB, image_list: [imageB], video_list: [referenceVideo] });
});

test('Seedance 2.5 分别发送首尾帧和参考素材，视频可使用 Ark 素材 ID', async t => {
    const { requests, run } = await provider(t);
    const profile = { protocol: 'volcengine_seedance', model: 'doubao-seedance-2-5-260628' };
    const caps = cloudVideoReferenceSettings(profile);
    assert.deepEqual([caps.maxImages, caps.maxVideos, caps.videos], [30, 10, 'url']);
    const asset = 'asset://asset-demo_01';
    assert.deepEqual(parseCloudMediaUrls(asset, 1, { allowAssetIds: true }), [asset]);
    assert.throws(() => parseCloudMediaUrls(asset, 1), /公网/);
    await run(profile, { firstFrameDataUrl: imageA, lastFrameDataUrl: imageB });
    await run(profile, { referenceDataUrls: [imageA], referenceVideoUrls: [videoUrl, asset] });
    await assert.rejects(run(profile, { firstFrameDataUrl: imageA, referenceVideoUrls: [videoUrl] }), /独立模式/);
    await assert.rejects(run(profile, { referenceVideoUrls: ['http://127.0.0.1/video.mp4'] }), /公网|公开/);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].path, '/contents/generations/tasks');
    assert.deepEqual(requests[0].body.content.map(item => item.role), [undefined, 'first_frame', 'last_frame']);
    assert.deepEqual(requests[1].body.content.slice(1), [
        { type: 'image_url', role: 'reference_image', image_url: { url: imageA } },
        { type: 'video_url', role: 'reference_video', video_url: { url: videoUrl } },
        { type: 'video_url', role: 'reference_video', video_url: { url: asset } },
    ]);
});

test('海螺旧版只给 02 发送尾帧，H3 V2 参考视频走新接口与任务轮询', async t => {
    const { requests, run } = await provider(t);
    const old = { protocol: 'minimax_hailuo', model: 'MiniMax-Hailuo-2.3' };
    await assert.rejects(run(old, { firstFrameDataUrl: imageA, lastFrameDataUrl: imageB }), /不支持尾帧/);
    await run({ ...old, model: 'MiniMax-Hailuo-02' }, { firstFrameDataUrl: imageA, lastFrameDataUrl: imageB });
    assert.equal(requests[0].body.last_frame_image, imageB);
    const h3 = { protocol: 'minimax_h3_v2', model: 'MiniMax-H3' };
    const output = await run(h3, { referenceDataUrls: [imageB], referenceVideoUrls: [videoUrl], referenceVideoDataUrls: [referenceVideo] });
    assert.equal(output.ext, 'mp4');
    assert.deepEqual(requests[1].body, {
        model: 'MiniMax-H3', duration: 5, resolution: '768P', ratio: 'adaptive', content: [
            { type: 'text', text: '测试镜头' },
            { type: 'image_url', image_url: { url: imageB }, role: 'reference_image' },
            { type: 'video_url', video_url: { url: referenceVideo }, role: 'reference_video' },
            { type: 'video_url', video_url: { url: videoUrl }, role: 'reference_video' },
        ],
    });
    assert.deepEqual(requests.map(item => item.path), ['/v1/video_generation', '/v2/video_generation', '/v2/query/video_generation/task-a']);
    assert.ok(requests.every(item => item.auth === 'Bearer synthetic'));
});

test('导入式自定义协议可包装多条视频链接，也可把本地视频作为 Multipart 文件', async () => {
    const base = { format: 'qin-cloud-media-protocol', version: 1, kind: 'video', baseUrl: 'https://example.net',
        name: '参考视频通道', result: { binary: true } };
    const asUrls = {
        ...base, references: { videos: 'url', maxVideos: 2 }, submit: { path: '/make', body: {
            references: [{ $map: 'reference_video_urls', $item: { source: '{{item}}' } }],
        } },
    };
    assert.deepEqual(normalizeCloudMediaProtocol(asUrls).references, {
        images: 'none', maxImages: 0, firstFrame: 'none', lastFrame: 'none', videos: 'url', maxVideos: 2,
    });
    const submit = (config, payload, check) => runCustomCloudMedia({
        profile: { protocol: 'custom-protocol', protocolConfig: config }, ...payload,
    }, { kind: 'video', fetcher: async (_url, opts) => {
        await check(opts.body);
        return new Response(video, { headers: { 'Content-Type': 'video/mp4' } });
    } });
    await submit(asUrls, { referenceVideoUrls: [videoUrl, 'https://example.net/second.mp4'] }, body => {
        assert.deepEqual(JSON.parse(body), { references: [{ source: videoUrl }, { source: 'https://example.net/second.mp4' }] });
    });
    const asFiles = { ...base, references: { videos: 'data_url' }, submit: {
        path: '/make', encoding: 'multipart', body: { motion: '{{reference_video_data_urls}}' },
    } };
    await submit(asFiles, { referenceVideoDataUrls: [referenceVideo] }, async form => {
        assert.equal(form.get('motion').type, 'video/mp4');
        assert.equal(await form.get('motion').text(), 'video');
    });
});

test('云端队列从本地文件和当前工作区图库读取参考图视频，拒绝其他账号的地址', async t => {
    const previous = { auth: store.auth, config: store.config, reader: globalThis.FileReader, location: globalThis.location };
    t.after(() => {
        store.auth = previous.auth;
        store.config = previous.config;
        if (previous.reader) globalThis.FileReader = previous.reader;
        else delete globalThis.FileReader;
        if (previous.location) globalThis.location = previous.location;
        else delete globalThis.location;
    });
    globalThis.location = new URL('http://localhost:3888');
    globalThis.FileReader = class {
        async readAsDataURL(blob) {
            this.result = `data:${blob.type};base64,${Buffer.from(await blob.arrayBuffer()).toString('base64')}`;
            this.onload();
        }
    };
    store.auth = { ...store.auth, user: { userId: 'workspace-video-test' } };
    store.config = createDefaultConfig();
    const profile = { id: 'h3-test', protocol: 'minimax_h3_v2', model: 'MiniMax-H3', baseUrl: 'https://example.net' };
    store.config.cloud.videoProfiles = [profile];
    t.mock.method(store, 'hasUnsavedCloudProfile', () => false);
    const submitted = [];
    t.mock.method(studioApi, 'runCloudMediaTask', async (kind, params) => { submitted.push([kind, params]); return { id: 'test-video' }; });
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
        assert.equal(url, '/media/workspace-video-test/reference.mp4');
        assert.equal(opts.headers['X-Studio-Workspace'], 'workspace-video-test');
        return new Response(new Blob(['video'], { type: 'video/mp4' }));
    });
    const queue = new StudioQueueEngine();
    const task = {
        workspaceId: 'workspace-video-test', cloudVideoProfileId: profile.id, prompt: '测试参考',
        cloudRefImageInputs: [{ blob: new Blob(['a'], { type: 'image/png' }) }],
        cloudRefVideoInputs: [{ url: '/media/workspace-video-test/reference.mp4' }],
        cloudRefVideoUrls: [videoUrl], abortController: new AbortController(),
    };
    await queue._executeCloudVideoTask(task, () => {});
    assert.equal(submitted[0][0], 'video');
    assert.deepEqual(submitted[0][1].referenceDataUrls, [imageA]);
    assert.deepEqual(submitted[0][1].referenceVideoDataUrls, [referenceVideo]);
    assert.deepEqual(submitted[0][1].referenceVideoUrls, [videoUrl]);
    await assert.rejects(queue._executeCloudVideoTask({
        ...task, cloudRefVideoInputs: [{ url: '/media/another-user/reference.mp4' }],
    }, () => {}), /当前工作区/);
    assert.equal(submitted.length, 1);
});
