import assert from 'node:assert/strict';
import test from 'node:test';
import { studioApi } from '../public/js/api.js';
import { StudioQueueEngine } from '../public/js/queue-engine.js';
import { store } from '../public/js/state.js';

const workspaceId = 'storyboard_frame_fixture';
const mediaRoot = `/media/${workspaceId}/`;
const frame = name => ({ id: name, url: `${mediaRoot}${name}.png`, width: 640, height: 480, mediaType: 'image' });

function initQueue(t) {
    const { auth, config, gallery } = store;
    const location = globalThis.location;
    t.after(() => {
        Object.assign(store, { auth, config, gallery });
        if (location) globalThis.location = location;
        else delete globalThis.location;
    });
    store.auth = { ...auth, user: { userId: workspaceId } };
    store.config = { ...config, cloud: { ...config.cloud, allowParallel: true }, telaRenderPresets: {} };
    store.gallery = [];
    globalThis.location = new URL('http://localhost:3888');
    return new StudioQueueEngine();
}

function mockTela(t) {
    const reads = [];
    const uploads = [];
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
        if (url.startsWith(mediaRoot)) {
            const name = url.slice(mediaRoot.length);
            reads.push(name);
            return new Response(new Blob([name], { type: 'image/png' }));
        }
        assert.equal(options.headers['X-Studio-Workspace'], workspaceId);
        if (url.endsWith('/state')) return Response.json({ connected: true, jobs: [], privacy: { enabled: false } });
        if (url.includes('/assets?')) {
            const id = `${String(uploads.length + 1).padStart(8, '0')}-0000-0000-0000-000000000001.png`;
            uploads.push({ id, name: await options.body.text() });
            return Response.json({ id });
        }
        assert.ok(url.endsWith('/jobs'));
        const payload = JSON.parse(options.body);
        const id = `video-${requests.push(payload)}`;
        return Response.json({ job: { id, status: 'completed', result: { id, mediaType: 'video' } } }, { status: 202 });
    });
    return { reads, uploads, requests };
}

function enqueueClip(queue, params) {
    return queue.enqueueVideo({ engine: 'tela', telaMode: 'fl2va', telaSizeMode: 'fixed', prompt: '镜头运动', ...params });
}

function waitForTask(queue, task) {
    const finished = () => ['done', 'error', 'cancelled'].includes(task.status);
    if (finished()) return Promise.resolve();
    return new Promise(resolve => {
        const unsubscribe = queue.subscribe(() => {
            if (!finished()) return;
            unsubscribe();
            resolve();
        });
    });
}

test('首尾帧未就绪的视频让出队列，图像乱序完成且清理历史后仍复用同一中间帧', { timeout: 3000 }, async t => {
    const queue = initQueue(t);
    const { reads, requests, uploads } = mockTela(t);
    const finish = new Map();
    queue._executeCloudImageTask = task => new Promise(resolve => finish.set(task.prompt, () => resolve(frame(task.prompt))));
    const addFrame = prompt => queue.enqueueImage({ engine: 'cloud_api', prompt })[0];
    const a = addFrame('frame-a');
    const b = addFrame('frame-b');
    const first = enqueueClip(queue, { sourceFrameTask: a, lastFrameTask: b, lastFrameCardKey: 'm:0:1' });
    const c = addFrame('frame-c');
    const second = enqueueClip(queue, { sourceFrameTask: b, lastFrameTask: c, lastFrameCardKey: 'm:0:2' });
    assert.equal(first.status, 'queued');
    assert.equal(second.status, 'queued');
    assert.equal(c.status, 'running');
    finish.get('frame-c')();
    finish.get('frame-a')();
    await Promise.all([waitForTask(queue, a), waitForTask(queue, c)]);
    queue.clearFinished();
    assert.ok(!queue.getSnapshot().tasks.includes(a));
    assert.deepEqual(requests, []);
    finish.get('frame-b')();
    await Promise.all([waitForTask(queue, first), waitForTask(queue, second)]);
    assert.equal(first.status, 'done', first.error);
    assert.equal(second.status, 'done', second.error);
    const names = new Map(uploads.map(upload => [upload.id, upload.name]));
    assert.deepEqual(requests.map(payload => [names.get(payload.firstFrame), names.get(payload.lastFrame)]), [
        ['frame-a.png', 'frame-b.png'], ['frame-b.png', 'frame-c.png'],
    ]);
    assert.deepEqual(reads, ['frame-a.png', 'frame-b.png', 'frame-b.png', 'frame-c.png']);
    assert.equal(first.resultItem.lastFrameItemId, 'frame-b');
    assert.equal(first.resultItem.lastFrameCardKey, 'm:0:1');
    assert.equal(second.sourceItemId, 'frame-b');
    assert.equal(second.sourceWidth, 640);
});

test('尾帧取消不会提交空尾帧的视频，补生成同卡后重试绑定新版本', { timeout: 3000 }, async t => {
    const queue = initQueue(t);
    const { reads, requests } = mockTela(t);
    queue._executeCloudImageTask = async task => frame(task.prompt);
    queue.setPaused(true);
    const missing = queue.enqueueImage({ engine: 'cloud_api', cardId: 'tail-card', prompt: 'missing' })[0];
    const first = frame('first');
    const clip = enqueueClip(queue, { sourceItemId: first.id, sourceImageUrl: first.url, lastFrameTask: missing, lastFrameCardKey: 'm:0:2' });
    queue.cancelTask(missing.id);
    queue.setPaused(false);
    await waitForTask(queue, clip);
    assert.equal(clip.status, 'error');
    assert.match(clip.error, /尾帧未生成成功/);
    assert.deepEqual(reads, []);
    assert.deepEqual(requests, []);
    const restored = queue.enqueueImage({ engine: 'cloud_api', cardId: 'tail-card', prompt: 'restored-tail' })[0];
    const retried = queue.retryTask(clip.id);
    await waitForTask(queue, retried);
    assert.equal(restored.status, 'done');
    assert.equal(retried.status, 'done', retried.error);
    assert.equal(retried.lastFrameItemId, 'restored-tail');
    assert.equal(retried.lastFrameCardKey, 'm:0:2');
    assert.deepEqual(reads, ['first.png', 'restored-tail.png']);
    assert.equal(requests.length, 1);
});

test('支持 data_url 的云端档案读取工作室尾帧并编码，拒绝跨工作室尾帧 URL', { timeout: 3000 }, async t => {
    const queue = initQueue(t);
    const reader = globalThis.FileReader;
    t.after(() => reader ? globalThis.FileReader = reader : delete globalThis.FileReader);
    globalThis.FileReader = class {
        async readAsDataURL(blob) {
            this.result = 'data:' + blob.type + ';base64,' + Buffer.from(await blob.arrayBuffer()).toString('base64');
            this.onload();
        }
    };
    const profile = { id: 'test-profile', baseUrl: 'https://unused.test', protocol: 'custom-protocol',
        protocolConfig: { references: { firstFrame: 'data_url', lastFrame: 'data_url' } } };
    store.config.cloud.videoProfiles = [profile];
    t.mock.method(store, 'hasUnsavedCloudProfile', () => false);
    const used = [];
    t.mock.method(studioApi, 'runCloudMediaTask', async (kind, body) => {
        used.push(body);
        assert.equal(kind, 'video');
        return { id: 'provider-video', mediaType: 'video' };
    });
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(url, frame('tail').url);
        assert.equal(options.credentials, 'same-origin');
        return new Response(new Blob(['tail'], { type: 'image/png' }));
    });
    const add = lastFrameUrl => queue.enqueueVideo({
        engine: 'cloud_api', cloudVideoProfileId: profile.id, prompt: '云端视频',
        lastFrameItemId: 'tail', lastFrameUrl,
    });
    const video = add(frame('tail').url);
    await waitForTask(queue, video);
    assert.equal(video.status, 'done', video.error);
    assert.equal(used[0].lastFrameUrl, undefined);
    assert.equal(used[0].lastFrameDataUrl, 'data:image/png;base64,dGFpbA==');
    const invalid = add('/media/another_account/tail.png');
    await waitForTask(queue, invalid);
    assert.match(invalid.error, /无法使用分镜尾帧/);
    assert.equal(used.length, 1);
});
