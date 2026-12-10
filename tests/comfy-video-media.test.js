import assert from 'node:assert/strict';
import test from 'node:test';
import { comfyVideoMediaFormat, resolveComfyVideoMediaBindings, uploadComfyMediaInput } from '../public/js/core/comfy-video-media.js';
import { ComfyClient } from '../public/js/core/comfy-client.js';
import { buildExecutableVideoPrompt } from '../public/js/core/workflow-analyzer.js';
import { StudioQueueEngine } from '../public/js/queue-engine.js';
import { studioApi } from '../public/js/api.js';
import { store } from '../public/js/state.js';

const loader = (title = '') => ({ class_type: 'LoadImage', inputs: { image: 'old.png' }, _meta: { title } });
const testWorkflow = () => ({
    '1': loader(),
    '2': loader(),
    '3': { class_type: 'ImageScaleToTotalPixels', inputs: { image: ['1', 0] } },
    '4': { class_type: 'WanFirstLastFrameToVideo', inputs: { start_image: ['2', 0], end_image: ['3', 0], width: 640, height: 480 } },
    '5': loader('参考图 1'),
    '6': { class_type: 'LoadVideo', inputs: { file: 'old.mp4' } },
    '7': { class_type: 'VHS_LoadVideo', inputs: { video: 'old.mp4' } },
    '8': { class_type: 'LoadImageMask', inputs: { image: 'mask.png' } },
});

test('ComfyUI 按节点的实际首尾帧连线和上传控件识别角色，支持手动覆盖', () => {
    const workflowApiPrompt = testWorkflow();
    workflowApiPrompt['9'] = { class_type: 'CustomMediaPicker', inputs: { clip: 'saved.mp4' } };
    const workflowNodeSchemas = { CustomMediaPicker: { input: { required: { clip: [['saved.mp4'], { video_upload: true }] } } } };
    const resolve = mediaBindings => resolveComfyVideoMediaBindings({ workflowApiPrompt, workflowNodeSchemas, mediaBindings });
    const auto = resolve();
    assert.equal(auto.firstFrame.slotId, '2.image');
    assert.equal(auto.lastFrame.slotId, '1.image');
    assert.deepEqual(auto.referenceImages.map(slot => slot.slotId), ['5.image']);
    assert.deepEqual(auto.referenceVideos.map(slot => slot.slotId), ['6.file', '7.video', '9.clip']);
    assert.ok(!auto.candidates.images.some(slot => slot.nodeId === '8'));
    const manual = resolve({ firstFrame: '5.image', lastFrame: '', referenceImages: ['2.image', '1.image'], referenceVideos: ['9.clip'] });
    assert.equal(manual.firstFrame.slotId, '5.image');
    assert.equal(manual.lastFrame, null);
    assert.deepEqual(manual.referenceImages.map(slot => slot.slotId), ['2.image', '1.image']);
    assert.deepEqual(manual.referenceVideos.map(slot => slot.slotId), ['9.clip']);
    const legacy = resolveComfyVideoMediaBindings({ workflowApiPrompt: { '1': loader(), '2': loader() }, inputImageNodeId: '2' });
    assert.equal(legacy.firstFrame.slotId, '2.image');
    assert.equal(legacy.lastFrame, null);
});

test('视频和图片上传类型互斥，图库视频可按合法容器扩展名修正通用 MIME', () => {
    assert.equal(comfyVideoMediaFormat(new Blob(['png'], { type: 'image/png' }), 'fake.mp4', 'videos'), null);
    assert.equal(comfyVideoMediaFormat(new Blob(['html'], { type: 'text/html' }), 'fake.mp4', 'videos'), null);
    assert.deepEqual(comfyVideoMediaFormat(new Blob(['video'], { type: 'application/octet-stream' }), 'movie.mov', 'videos'), {
        extension: 'mov', mime: 'video/quicktime',
    });
});

test('工坊共用的 ComfyUI 视频上传保留原始内容、使用 input 根目录并返回算力端路径', async () => {
    const content = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01]);
    const client = {
        async requestJson(url, { method, body }) {
            assert.equal(url, '/upload/image');
            assert.equal(method, 'POST');
            assert.equal(body.get('type'), 'input');
            assert.equal(body.get('overwrite'), 'false');
            assert.equal(body.get('subfolder'), null);
            const uploaded = body.get('image');
            assert.equal(uploaded.type, 'video/webm');
            assert.match(uploaded.name, /^qin_workshop_video_.+\.webm$/);
            assert.deepEqual(new Uint8Array(await uploaded.arrayBuffer()), content);
            return { name: 'returned.webm', subfolder: '' };
        },
    };
    const asset = { blob: new Blob([content]), name: 'preview.webm' };
    assert.equal(await uploadComfyMediaInput(client, asset, 'videos', { prefix: 'qin_workshop_video' }), 'returned.webm');
});

test('旧分镜的参考图自动填充不会占用新绑定的首帧和尾帧节点', () => {
    const graph = { '1': loader(), '2': loader(), '3': loader() };
    const built = buildExecutableVideoPrompt(graph, {
        mediaAssignments: [
            { nodeId: '2', inputKey: 'image', path: 'first.png' },
            { nodeId: '1', inputKey: 'image', path: 'last.png' },
        ],
        protectedFrameNodeIds: ['2', '1'], referenceImages: ['reference.png'],
    });
    assert.deepEqual(Object.values(built.prompt).map(node => node.inputs.image), ['last.png', 'first.png', 'reference.png']);
});

function waitForTask(queue, task) {
    const finished = () => ['done', 'error', 'cancelled'].includes(task.status);
    if (finished()) return Promise.resolve();
    return new Promise(resolve => {
        const stop = queue.subscribe(() => {
            if (!finished()) return;
            stop();
            resolve();
        });
    });
}

test('ComfyUI 视频队列原样上传参考视频，并将四种素材写入实际绑定字段', { timeout: 3000 }, async t => {
    const { auth, config, gallery } = store;
    const workspace = 'video_fixture';
    const location = globalThis.location;
    const Image = globalThis.Image;
    t.after(() => {
        Object.assign(store, { auth, config, gallery });
        if (location) globalThis.location = location;
        else delete globalThis.location;
        if (Image) globalThis.Image = Image;
        else delete globalThis.Image;
    });
    globalThis.location = new URL('http://localhost:3888');
    globalThis.Image = class {
        naturalWidth = 640;
        naturalHeight = 480;
        set src(_value) { queueMicrotask(() => this.onload()); }
    };
    store.auth = { ...auth, user: { userId: workspace } };
    store.config = { ...config, video: { ...config.video, sizeMode: 'fixed', width: 640, height: 480, resizeInputFrame: false,
        workflowApiPrompt: testWorkflow(), comfyUrl: 'http://127.0.0.1:8188' } };
    store.gallery = [];
    const uploads = [];
    const submitted = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        if (url.startsWith(`/media/${workspace}/`)) {
            assert.equal(init.credentials, 'same-origin');
            return new Response(new Blob(['gallery image'], { type: 'image/png' }));
        }
        assert.equal(init.headers['x-studio-workspace'], workspace);
        if (url.endsWith('/ping')) return Response.json({ ok: true });
        assert.equal(init.headers['x-comfy-target'], 'http://127.0.0.1:8188/upload/image');
        const file = init.body.get('image');
        const subfolder = init.body.get('subfolder') || '';
        uploads.push({ type: file.type, data: await file.text(), subfolder, name: file.name });
        return Response.json({ name: file.name, subfolder });
    });
    t.mock.method(ComfyClient.prototype, 'executePrompt', async (prompt, opts) => {
        assert.equal(opts.mediaKind, 'video');
        submitted.push(prompt);
        return { videos: [{ dataUrl: 'data:video/mp4;base64,c2hvdA==', format: 'mp4' }] };
    });
    t.mock.method(studioApi, 'saveMedia', async item => ({ item: { id: 'generated', ...item } }));
    const queue = new StudioQueueEngine();
    const blob = (data, type = 'image/png') => new Blob([data], { type });
    const params = {
        engine: 'comfyui-video', prompt: '测试视频', sourceImageUrl: `/media/${workspace}/library.png`,
        lastFrameBlob: blob('tail image'), videoReferenceImages: [{ blob: blob('reference image') }],
        videoReferenceVideos: [{ blob: blob('reference video', 'video/mp4') }],
    };
    const job = queue.enqueueVideo(params);
    await waitForTask(queue, job);
    assert.equal(job.status, 'done', job.error);
    assert.deepEqual(uploads.map(({ type, data }) => [type, data]), [
        ['image/png', 'gallery image'], ['image/png', 'tail image'], ['image/png', 'reference image'], ['video/mp4', 'reference video'],
    ]);
    const path = index => [uploads[index].subfolder, uploads[index].name].filter(Boolean).join('/');
    assert.equal(uploads[3].subfolder, '');
    assert.equal(submitted[0]['2'].inputs.image, path(0));
    assert.equal(submitted[0]['1'].inputs.image, path(1));
    assert.equal(submitted[0]['5'].inputs.image, path(2));
    assert.equal(submitted[0]['6'].inputs.file, path(3));
    assert.equal(submitted[0]['7'].inputs.video, 'old.mp4');
    assert.equal(store.config.video.workflowApiPrompt['2'].inputs.image, 'old.png');

    const retry = queue.retryTask(job.id);
    await waitForTask(queue, retry);
    assert.equal(retry.status, 'done', retry.error);
    assert.equal(uploads.length, 8);
    assert.equal(submitted.length, 2);
    store.config.video.mediaBindings = { referenceVideos: [] };
    const blocked = queue.enqueueVideo(params);
    await waitForTask(queue, blocked);
    assert.match(blocked.error, /绑定了 0 个参考视频输入/);
    assert.equal(uploads.length, 8);

    function finishedFrame(id) {
        return { kind: 'image', workspaceId: workspace, status: 'done', resultItem: { id, url: `/media/${workspace}/${id}.png` } };
    }
    store.config.video.mediaBindings = {};
    const paired = queue.enqueueVideo({
        engine: 'comfyui-video', prompt: '连续分镜', sourceFrameTask: finishedFrame('story-start'),
        lastFrameTask: finishedFrame('story-end'), lastFrameCardKey: 'message:0:2',
    });
    await waitForTask(queue, paired);
    assert.equal(paired.status, 'done', paired.error);
    assert.equal(paired.resultItem.lastFrameItemId, 'story-end');
    assert.equal(paired.resultItem.lastFrameCardKey, 'message:0:2');
    assert.equal(submitted[2]['2'].inputs.image, path(8));
    assert.equal(submitted[2]['1'].inputs.image, path(9));

    store.config.video.workflowApiPrompt = { '9': { class_type: 'LoadVideo', inputs: { file: 'old.mp4' } } };
    const videoOnly = queue.enqueueVideo({ engine: 'comfyui-video', prompt: '仅参考视频', videoReferenceVideos: params.videoReferenceVideos });
    await waitForTask(queue, videoOnly);
    assert.equal(videoOnly.status, 'done', videoOnly.error);
    assert.deepEqual(Object.keys(submitted[3]), ['9']);
    assert.equal(submitted[3]['9'].inputs.file, path(10));
});
