import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStudioServer } from '../server.mjs';
import { createOutboundPolicy, fetchUpstream } from '../server/outbound-policy.mjs';
import { generateCloudImage } from '../server/cloud-media-proxy.mjs';
import { StudioQueueEngine } from '../public/js/queue-engine.js';
import { store } from '../public/js/state.js';
import { studioApi } from '../public/js/api.js';
import { createDefaultCloudConfig } from '../public/js/core/cloud-presets.js';
import { isVideoOnlyWorkflow } from '../public/js/core/workflow-analyzer.js';
import { applyWorkflowToStore } from '../public/js/workflow-helpers.js';
import { createStorageManager } from '../server/storage.mjs';
import { ComfyClient } from '../public/js/core/comfy-client.js';
import { migrateMessageCardHistory } from '../server/storyboard-media.mjs';

test('旧分镜按候选、来源和成品时间拆分，提示词重复及证据矛盾时保留原记录', () => {
    const swipes = ['<media><image>mountain</image>[video]pan left[/video]</media>', '<media><image>river</image>[video]pan right[/video]</media>'];
    const gallery = new Map([
        ['i1', { prompt: 'mountain', createdAt: 10 }],
        ['i2', { prompt: 'river', createdAt: 32 }],
        ['video1', { sourceItemId: 'i1', prompt: 'pan left', createdAt: 35 }],
        ['conflict', { sourceItemId: 'i1', prompt: 'pan right', createdAt: 40 }],
        ['edited', { createdAt: 50 }],
    ]);
    const msg = { id: 'a', swipes, swipeTimes: [1, 20], activeSwipe: 1, mediaHistory: {
        'a:0': { images: [{ id: 'i1' }, { id: 'i2' }, { id: 'edited', refinedFromItemId: 'i1' }, { id: 'unknown' }], activeImgIdx: 2,
            videos: [{ id: 'video1' }, { id: 'conflict' }], activeVidIdx: 1, lastErrorAt: 30, lastError: { error: 'test' } },
    } };
    migrateMessageCardHistory(msg, gallery);
    assert.deepEqual(msg.mediaHistory['a:0:0'].images.map(i => i.id), ['i1', 'edited']);
    assert.equal(msg.mediaHistory['a:0:0'].activeImgIdx, 1);
    assert.deepEqual(msg.mediaHistory['a:0:0'].videos.map(i => i.id), ['video1']);
    assert.deepEqual(msg.mediaHistory['a:1:0'].images.map(i => i.id), ['i2']);
    assert.deepEqual(msg.mediaHistory['a:0'].images.map(i => i.id), ['unknown']);
    assert.deepEqual(msg.mediaHistory['a:0'].videos.map(i => i.id), ['conflict']);
    assert.equal(msg.mediaHistory['a:0'].lastError.error, 'test');
    const snapshot = structuredClone(msg);
    migrateMessageCardHistory(msg, gallery);
    assert.deepEqual(msg, snapshot);
    const duplicate = { id: 'b', swipes: [swipes[0], swipes[0]], swipeTimes: [5, 50], mediaHistory: {
        'b:0': { images: [{ id: 'i1' }, { id: 'late' }] },
    } };
    gallery.set('late', { prompt: 'mountain', createdAt: 60 });
    migrateMessageCardHistory(duplicate, gallery);
    assert.equal(duplicate.mediaHistory['b:0:0'].images[0].id, 'i1');
    assert.equal(duplicate.mediaHistory['b:0'].images[0].id, 'late');
});

test('分镜 502 保留失败请求与响应，过期快照不会覆盖或复活错误记录', async t => {
    const client = new ComfyClient({ baseUrl: 'http://127.0.0.1:8188' });
    client.detectProxy = async () => true;
    t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ error: 'connection refused' }), { status: 502 }));
    let diagnostic;
    await assert.rejects(client.request('/prompt', { method: 'POST' }), err => {
        assert.match(err.message, /502.*connection refused/);
        assert.match(err.details, /POST \/prompt · HTTP 502/);
        assert.match(err.details, /"error": "connection refused"/);
        diagnostic = { id: 'job', kind: 'video', engine: 'comfyui-video', error: err.message, errorDetails: err.details };
        return true;
    });

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-shot-error-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const storage = createStorageManager(dir);
    const original = await storage.saveChat('owner', 'character', { id: 'chat', messages: [{ id: 'message', content: 'A' }] });
    const update = (failure, finishedAt) => storage.setChatMediaError('owner', 'character', 'chat', { messageId: 'message', cardKey: 'message:0', failure, finishedAt });
    await update(diagnostic, 10);
    const old = await storage.saveChat('owner', 'character', original);
    assert.equal(old.messages[0].mediaHistory['message:0:0'].lastError.errorDetails, diagnostic.errorDetails);
    await update(null, 20);
    await update(diagnostic, 10);
    const cleared = await storage.saveChat('owner', 'character', old);
    assert.equal(cleared.messages[0].mediaHistory['message:0:0'].lastError, null);
});

test('对外监听必须预先开启多账号模式', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-lan-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const server = createStudioServer({ dataDir: dir, requireMultiAccount: true, publicOrigin: '' });
    await assert.rejects(server.studioReady, /必须先在本机启用多账号认证/);
    assert.equal(server.listening, false);
});

test('精修回传保留原图、去重，并能抵抗另一个页面保存旧对话快照', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-shot-refinement-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const storage = createStorageManager(dir);
    const userId = 'local_owner';
    const charId = 'test_character';
    const cardKey = 'message:0';
    const saveImage = () => storage.saveMedia(userId, { buffer: Buffer.from('fixture'), ext: 'png', meta: { mediaType: 'image' } });
    const original = await saveImage();
    const edited = await saveImage();
    const chat = await storage.saveChat(userId, charId, {
        id: 'test_chat',
        messages: [{ id: 'message', content: 'test', mediaHistory: { [cardKey]: { images: [original], activeImgIdx: 0 } } }],
    });
    const history = saved => saved.messages[0].mediaHistory['message:0:0'];
    const args = { messageId: 'message', cardKey, sourceItemId: original.id, itemId: edited.id };
    assert.equal(await storage.attachChatRefinement(userId, charId, chat.id, { ...args, sourceItemId: 'other' }), null);
    assert.equal((await storage.attachChatRefinement(userId, charId, chat.id, args)).added, true);
    assert.equal((await storage.attachChatRefinement(userId, charId, chat.id, args)).added, false);
    const replay = await storage.saveChat(userId, charId, chat);
    assert.deepEqual(history(replay).images.map(image => image.id), [original.id, edited.id]);
    assert.equal(history(replay).activeImgIdx, 1);
    history(replay).activeImgIdx = 0;
    const selected = await storage.saveChat(userId, charId, replay);
    assert.equal(history(selected).activeImgIdx, 0);
    assert.equal(history(selected).images[1].refinedFromItemId, original.id);
});

test('出站策略限制目标、下载跳转及响应体，测试不发送网络请求', async t => {
    const api = 'https://api.example.test';
    const cdn = 'https://cdn.example.test';
    const run = createOutboundPolicy([api, cdn]);
    const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(options.redirect, 'manual');
        if (url.pathname === '/redirect') {
            return new Response(null, { status: 302, headers: { Location: `${cdn}/asset` } });
        }
        if (url.pathname === '/slow') {
            const { signal } = options;
            await new Promise((_, reject) => {
                const timer = setTimeout(() => reject(new Error('模拟响应未按时中止')), 500);
                signal.addEventListener('abort', () => {
                    clearTimeout(timer);
                    reject(signal.reason);
                }, { once: true });
            });
        }
        return new Response('content');
    });
    await assert.rejects(run(() => fetchUpstream('https://unregistered.example.test')), { statusCode: 403 });
    assert.equal(mock.mock.callCount(), 0);
    await assert.rejects(run(() => fetchUpstream(`${api}/redirect`, { headers: { Authorization: 'Bearer example' } })), /重定向/);
    assert.equal(mock.mock.callCount(), 1);
    const asset = await run(() => fetchUpstream(`${api}/redirect`, {}, { followDownloadRedirects: true }));
    assert.equal(await asset.text(), 'content');
    assert.equal(mock.mock.callCount(), 3);
    const limited = await run(() => fetchUpstream(`${api}/asset`, {}, { maxBytes: 3 }));
    await assert.rejects(limited.text(), /超过大小限制/);
    await assert.rejects(run(() => fetchUpstream(`${api}/slow`, {}, { timeoutMs: 15 })), { name: 'TimeoutError' });
});

test('标准云端生图使用工作室的超时设置，关闭超时仍可取消', async t => {
    const origin = 'https://relay.example.test';
    const run = createOutboundPolicy([origin]);
    const request = {
        profile: { baseUrl: origin, model: 'gpt-image-2.6' },
        prompt: 'a blue cup',
    };
    const timeout = t.mock.method(AbortSignal, 'timeout', () =>
        AbortSignal.abort(new DOMException('Timed out', 'TimeoutError')));
    const upstream = t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
        signal.throwIfAborted();
        return Response.json({ data: [{ b64_json: Buffer.alloc(40).toString('base64') }] });
    });
    await assert.rejects(run(() => generateCloudImage({ ...request, timeoutMs: 600_000 })), /等待云端生图响应超过 600 秒/);
    assert.deepEqual(timeout.mock.calls[0].arguments, [600_000]);

    const controller = new AbortController();
    const result = await run(() => generateCloudImage({ ...request, timeoutMs: 0 }, { signal: controller.signal }));
    assert.equal(result.buffer.length, 40);
    assert.equal(upstream.mock.calls[1].arguments[1].signal, controller.signal);
    controller.abort();
    await assert.rejects(run(() => generateCloudImage({ ...request, timeoutMs: 0 }, { signal: controller.signal })), { name: 'AbortError' });
    assert.equal(timeout.mock.callCount(), 1);
});

test('导演台重试保留管线、底图、参考图、蒙版和种子，不可在另一账号重试', t => {
    const originalAuth = store.auth;
    t.after(() => { store.auth = originalAuth; });
    store.auth = { ...originalAuth, user: { userId: 'workspace_a' } };
    const queue = new StudioQueueEngine();
    queue.setPaused(true);
    const task = queue.enqueueDirectorEdit({
        compiledPrompt: 'edit', mossRefinePrompt: 'refine', negativePrompt: 'negative',
        pipelineMode: 'h3_to_moss', loraPreset: 'realism_skin', lockOutsideMask: true,
        mossDenoise: 0.52, mossSpeedMode: 'quality_50steps',
        baseDataUrl: 'base', baseWidth: 1024, baseHeight: 768, refDataUrls: ['ref'], maskDataUrl: 'mask', seed: 41,
    });
    const retry = queue.retryTask(task.id);
    assert.notEqual(retry.id, task.id);
    assert.equal(retry.kind, 'director');
    for (const key of ['prompt', 'mossRefinePrompt', 'negativePrompt', 'pipelineMode', 'loraPreset', 'lockOutsideMask',
        'mossDenoise', 'mossSpeedMode', 'baseDataUrl', 'baseWidth', 'baseHeight', 'refDataUrls', 'maskDataUrl', 'seed']) {
        assert.deepEqual(retry[key], task[key], key);
    }
    store.auth = { ...originalAuth, user: { userId: 'workspace_b' } };
    assert.equal(queue.retryTask(task.id), null);
    task.abortController = new AbortController();
    assert.throws(() => queue._saveTaskMedia(task, {}), /工作空间已切换/);
});

test('纯视频工作流不会覆盖图片配置，保留混合输出与未知工作流', async t => {
    const originalConfig = store.config;
    t.after(() => { store.config = originalConfig; });
    store.config = structuredClone(originalConfig);
    t.mock.method(store, 'scheduleSave', () => {});

    const video = { '1': { class_type: 'SaveVideo', inputs: {} } };
    const image = { '2': { class_type: 'SaveImage', inputs: {} } };
    const unknown = { '3': { class_type: 'CustomOutput', inputs: {} } };
    const objectInfo = { SaveVideo: { output_node: true }, CustomOutput: { output_node: true } };
    assert.equal(isVideoOnlyWorkflow(video), true);
    assert.equal(isVideoOnlyWorkflow({ '1': { class_type: 'VHS_VideoCombine', inputs: {} } }), true);
    assert.equal(isVideoOnlyWorkflow({ ...video, ...image }), false);
    assert.equal(isVideoOnlyWorkflow(unknown), false);
    assert.equal(isVideoOnlyWorkflow({ ...video, ...unknown }, objectInfo), false);

    await applyWorkflowToStore('image', image, { objectInfo });
    const loadedImage = store.config.workflowApiPrompt;
    await assert.rejects(applyWorkflowToStore('image', video, { objectInfo }), /请到「视频」页/);
    assert.equal(store.config.workflowApiPrompt, loadedImage);
    await applyWorkflowToStore('video', video, { objectInfo });
    assert.equal(store.config.video.workflowApiPrompt['1'].class_type, 'SaveVideo');
    assert.equal(store.config.workflowApiPrompt, loadedImage);
});

test('云端开关立即并行提交生图和视频，并保留暂停、单独取消与串行调度', async t => {
    const originalAuth = store.auth;
    const originalConfig = store.config;
    const originalSaveChain = store._saveChain;
    t.after(() => {
        store.auth = originalAuth;
        store.config = originalConfig;
        store._saveChain = originalSaveChain;
    });
    store.auth = { ...originalAuth, user: { userId: 'workspace_a' } };
    const cloud = createDefaultCloudConfig();
    cloud.imageProfiles[0].baseUrl = 'https://relay.example.test';
    cloud.videoProfiles[0].baseUrl = 'https://relay.example.test';
    store.config = { ...originalConfig, cloud };
    const saveConfig = t.mock.method(studioApi, 'saveConfig', async () => ({}));
    t.mock.method(store, 'prependGalleryItem', () => {});

    const finish = new Map();
    const relay = t.mock.method(studioApi, 'runCloudMediaTask', (kind, { rawPrompt }, { signal }) =>
        new Promise((resolve, reject) => {
            finish.set(rawPrompt, () => resolve({ mediaType: kind }));
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }));
    const queue = new StudioQueueEngine();
    const local = t.mock.method(queue, '_executeComfyImageTask', task =>
        new Promise(resolve => finish.set(task.prompt, () => resolve({ mediaType: 'image' }))));

    const [first] = queue.enqueueImage({ engine: 'cloud_api', prompt: 'first' });
    const [second] = queue.enqueueImage({ engine: 'cloud_api', prompt: 'second' });
    const video = queue.enqueueVideo({ engine: 'cloud_api', prompt: 'video' });
    assert.equal(relay.mock.callCount(), 1);
    assert.deepEqual([first.status, second.status, video.status], ['running', 'queued', 'queued']);

    queue.setPaused(true);
    queue.setCloudParallel(true);
    assert.equal(relay.mock.callCount(), 1);
    queue.setPaused(false);
    assert.equal(relay.mock.callCount(), 3);
    assert.equal(queue.getSnapshot().runningTasks.length, 3);
    assert.equal(queue.getSnapshot().activeCount, 3);

    queue.cancelTask(first.id);
    await new Promise(setImmediate);
    assert.equal(first.status, 'cancelled');
    assert.equal(second.status, 'running');
    assert.equal(video.status, 'running');

    const [localFirst] = queue.enqueueImage({ engine: 'comfyui', prompt: 'local-first' });
    const [localSecond] = queue.enqueueImage({ engine: 'comfyui', prompt: 'local-second' });
    assert.equal(local.mock.callCount(), 1);
    assert.equal(localSecond.status, 'queued');
    queue.setCloudParallel(false);
    finish.get('local-first')();
    await new Promise(setImmediate);
    assert.equal(localFirst.status, 'done');
    assert.equal(localSecond.status, 'queued');

    finish.get('video')();
    finish.get('second')();
    await new Promise(setImmediate);
    assert.equal(second.status, 'done');
    assert.equal(video.status, 'done');
    assert.equal(localSecond.status, 'running');
    finish.get('local-second')();
    await new Promise(setImmediate);
    assert.equal(queue.getSnapshot().activeCount, 0);
    await store.flushConfigSave();
    assert.deepEqual(saveConfig.mock.calls.map(({ arguments: [config] }) => config.cloud.allowParallel), [true, false]);
});

test('延迟保存使用调度时的账号和配置，不读取新工作区配置', async t => {
    const originalAuth = store.auth;
    const originalConfig = store.config;
    const originalSaveChain = store._saveChain;
    t.after(() => {
        store.auth = originalAuth;
        store.config = originalConfig;
        store._saveChain = originalSaveChain;
    });
    const save = t.mock.method(studioApi, 'saveConfig', async () => ({}));
    store.auth = { ...originalAuth, user: { userId: 'workspace_a' } };
    store.config = { marker: 'workspace_a' };
    store.scheduleSave();
    store.auth = { ...originalAuth, user: { userId: 'workspace_b' } };
    store.config = { marker: 'workspace_b' };
    await store.flushConfigSave();
    assert.equal(save.mock.callCount(), 1);
    assert.deepEqual(save.mock.calls[0].arguments, [{ marker: 'workspace_a' }, 'workspace_a']);
});
