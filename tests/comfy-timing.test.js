import assert from 'node:assert/strict';
import test from 'node:test';
import { ComfyClient } from '../public/js/core/comfy-client.js';
import { createComfyExecutionTiming, extractExecutionDurationMs } from '../public/js/core/comfy-timing.js';
import { StudioQueueEngine, imageComfyClient, videoComfyClient, directorComfyClient } from '../public/js/queue-engine.js';
import { store } from '../public/js/state.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const png = 'data:image/png;base64,AA==';

function mockBrowserMedia(t) {
    const originalFileReader = globalThis.FileReader;
    globalThis.FileReader = class {
        async readAsDataURL(blob) {
            this.result = `data:${blob.type};base64,${Buffer.from(await blob.arrayBuffer()).toString('base64')}`;
            this.onloadend();
        }
    };
    // Node 20 没有全局 WebSocket，t.mock.method 对不存在的属性会直接报错；这里直接换掉再还原，两个版本都能跑
    const originalWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = function () { throw new Error('测试使用 history 轮询'); };
    t.after(() => {
        if (originalFileReader === undefined) delete globalThis.FileReader;
        else globalThis.FileReader = originalFileReader;
        if (originalWebSocket === undefined) delete globalThis.WebSocket;
        else globalThis.WebSocket = originalWebSocket;
    });
}

function mockComfy(t, client, { promptId, historyDurationMs, mediaKind }) {
    const video = mediaKind === 'video';
    const messages = historyDurationMs == null ? [] : [
        ['execution_start', { timestamp: 1000 }],
        ['execution_success', { timestamp: 1000 + historyDurationMs }],
    ];
    t.mock.method(client, 'requestJson', async route => {
        if (route === '/prompt') {
            await delay(12);
            return { prompt_id: promptId };
        }
        assert.equal(route, `/history/${promptId}`);
        return { [promptId]: { status: { completed: true, messages }, outputs: { '1': {
            [video ? 'videos' : 'images']: [{ filename: video ? 'test.mp4' : 'test.png', type: 'output' }],
        } } } };
    });
    t.mock.method(client, 'request', async route => {
        assert.match(route, /^\/view\?/);
        await delay(30);
        return new Response(new Blob([new Uint8Array([0, 1])], { type: video ? 'video/mp4' : 'image/png' }));
    });
}

test('ComfyUI 生图及视频真实执行返回统一耗时，并由队列提交到入库载荷', async t => {
    mockBrowserMedia(t);
    const { config: oldConfig, auth: oldAuth } = store;
    const workspaceId = 'timing_fixture';
    t.after(() => { Object.assign(store, { config: oldConfig, auth: oldAuth }); });
    store.auth = { ...oldAuth, user: { userId: workspaceId } };
    store.config = { ...oldConfig, workflowApiPrompt: { '1': { class_type: 'SaveImage', inputs: {} } },
        video: { ...oldConfig.video, workflowApiPrompt: { '1': { class_type: 'SaveVideo', inputs: {} } }, inputImageNodeId: '' } };
    mockComfy(t, imageComfyClient, { promptId: 'img-123', historyDurationMs: 137, mediaKind: 'image' });
    mockComfy(t, ComfyClient.prototype, { promptId: 'vid-123', historyDurationMs: 2700, mediaKind: 'video' });
    const queue = new StudioQueueEngine();
    const saved = [];
    t.mock.method(queue, '_saveTaskMedia', async (_task, payload) => { saved.push(payload); return { item: payload }; });
    const task = { workspaceId, prompt: '测试', abortController: new AbortController(), storyboardWithoutFrame: true };
    await queue._executeComfyImageTask(task, () => {});
    await queue._executeVideoTask(task, () => {});
    await assert.rejects(queue._executeVideoTask({ ...task, workspaceId: 'other_workspace' }, () => {}), /工作空间已切换/);
    assert.equal(saved[0].durationMs, 137);
    assert.equal(saved[0].durationSource, 'comfy-history');
    assert.equal(saved[0].comfyPromptId, 'img-123');
    assert.equal(saved[1].durationMs, 2700);
    assert.equal(saved[1].durationSource, 'comfy-history');
    assert.equal(saved[1].comfyPromptId, 'vid-123');
});

test('缺少 history 时间戳时保留真实提交等待耗时，下载单独计时', async t => {
    mockBrowserMedia(t);
    mockComfy(t, videoComfyClient, { promptId: 'vid-fallback', mediaKind: 'video' });
    const result = await videoComfyClient.executePrompt({}, { mediaKind: 'video', pollIntervalMs: 10 });
    assert.equal(result.durationSource, 'end-to-end');
    assert.ok(result.durationMs >= 10);
    assert.equal(result.executionDurationMs, result.durationMs);
    assert.ok(result.downloadDurationMs >= 25);
});

test('缺少 history 时间戳时仅采用匹配 promptId 的 WebSocket 起止观测', async () => {
    const timing = createComfyExecutionTiming();
    timing.markSubmitted();
    timing.observe({ type: 'execution_start', data: { prompt_id: 'ours' } });
    timing.observe({ type: 'execution_success', data: { prompt_id: 'other' } });
    await delay(10);
    timing.observe({ type: 'execution_success', data: { prompt_id: 'ours' } });
    const result = timing.finish({}, 'ours');
    assert.equal(result.durationSource, 'comfy-observed');
    assert.ok(result.durationMs >= 5);
    assert.equal(extractExecutionDurationMs({ status: { messages: [] } }), 0);
});

test('导演双阶段精修累加各段生成耗时及较宽的计时范围', async t => {
    const queue = new StudioQueueEngine();
    t.mock.method(directorComfyClient, 'uploadImage', async () => ({ name: 'synthetic.png' }));
    const results = [
        { images: [{ dataUrl: png }], durationMs: 800, durationSource: 'comfy-history' },
        { images: [{ dataUrl: png }], durationMs: 1200, durationSource: 'end-to-end' },
    ];
    t.mock.method(directorComfyClient, 'executePrompt', async () => results.shift());
    let payload;
    t.mock.method(queue, '_saveTaskMedia', async (_task, value) => { payload = value; return { item: value }; });
    await queue._executeDirectorTask({ baseDataUrl: png, refDataUrls: [], prompt: '测试', seed: 42,
        pipelineMode: 'h3_to_moss', baseWidth: 640, baseHeight: 480, loraPreset: 'default',
        abortController: new AbortController() }, () => {});
    assert.equal(payload.durationMs, 2000);
    assert.equal(payload.durationSource, 'end-to-end');
});
