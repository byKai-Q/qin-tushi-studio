import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStudioServer } from '../server.mjs';
import { createStorageManager } from '../server/storage.mjs';
import { buildExecutableVideoPrompt } from '../public/js/core/workflow-analyzer.js';

test('分镜按候选追加图库成品、绑定原首帧，乱序修改和旧快照不覆盖新版本', async t => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-shot-history-'));
    const studio = createStudioServer({ dataDir });
    await new Promise(resolve => studio.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        studio.closeAllConnections();
        await new Promise(resolve => studio.close(resolve));
        await fs.rm(dataDir, { recursive: true, force: true });
    });
    const storage = createStorageManager(dataDir);
    const base = `http://127.0.0.1:${studio.address().port}/api/studio/rp/characters/ch/chats`;
    const userId = 'local_owner';
    const oldChat = await storage.saveChat(userId, 'ch', { id: 'testchat', messages: [
        { id: 'm', role: 'assistant', swipes: ['v1', 'v2'], content: 'v2', activeSwipe: 1 },
    ] });
    const save = (ext, meta) => storage.saveMedia(userId, { buffer: Buffer.from('bytes'), ext, meta });
    const [a, b] = await Promise.all([save('png', { mediaType: 'image', durationMs: 8250, width: 640, height: 384 }), save('png', { mediaType: 'image' })]);
    const videoResponse = await fetch(`http://127.0.0.1:${studio.address().port}/api/studio/media`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ base64: Buffer.from('video bytes').toString('base64'), format: 'mp4', mediaType: 'video',
            sourceItemId: a.id, durationMs: 15320, durationSource: 'comfy-history', comfyPromptId: 'verified-prompt-id', frameCount: 73, fps: 24 }),
    });
    assert.equal(videoResponse.status, 200);
    const { item: video } = await videoResponse.json();
    assert.equal(video.durationSource, 'comfy-history');
    assert.equal(video.comfyPromptId, 'verified-prompt-id');
    const secondVideo = await save('mp4', { mediaType: 'video', sourceItemId: b.id, durationMs: 10200 });
    const videoWithoutFrame = await save('mp4', { mediaType: 'video' });
    async function patch(cardKey, action, expected = 200) {
        const response = await fetch(base + '/testchat/media-history', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ messageId: 'm', cardKey, ...action }),
        });
        const body = await response.json();
        assert.equal(response.status, expected, body.error);
        return body.history;
    }
    await patch('m:1:0', { kind: 'image', itemId: a.id, url: 'invalid' });
    await patch('m:0:0', { kind: 'image', itemId: b.id });
    const [withB] = await Promise.all([
        patch('m:1:0', { kind: 'image', itemId: b.id }),
        patch('m:1:0', { kind: 'prompts', editedAt: 20, prompts: { imagePrompt: '新提示词' } }),
    ]);
    assert.deepEqual(withB.images.map(x => x.id), [a.id, b.id]);
    const selected = await patch('m:1:0', { kind: 'select-image', itemId: a.id });
    const retry = await patch('m:1:0', { kind: 'image', itemId: b.id });
    assert.equal(retry.activeImgIdx, 0);
    assert.equal(retry.revision, selected.revision);
    await patch('m:3:0', { kind: 'image', itemId: a.id }, 404);
    await patch('m:0:0', { kind: 'video', itemId: video.id, sourceItemId: a.id }, 404);
    await patch('m:1:0', { kind: 'video', itemId: video.id, sourceItemId: b.id }, 404);
    await patch('m:1:0', { kind: 'video', itemId: video.id, sourceItemId: '' }, 404);
    const withVideo = await patch('m:1:0', { kind: 'video', itemId: video.id, sourceItemId: a.id });
    assert.equal(withVideo.videos[0].sourceImageUrl, a.url);
    assert.equal(withVideo.videos[0].sourceItemId, a.id);
    assert.equal(withVideo.videos[0].durationMs, 15320);
    assert.equal(withVideo.videos[0].durationSource, 'comfy-history');
    assert.equal(withVideo.videos[0].comfyPromptId, 'verified-prompt-id');
    assert.equal(withVideo.videos[0].createdAt, video.createdAt);
    assert.equal(withVideo.videos[0].frameCount, 73);
    assert.equal(withVideo.images[0].durationMs, 8250);
    const twoVideos = await patch('m:1:0', { kind: 'video', itemId: secondVideo.id, sourceItemId: b.id });
    assert.equal(twoVideos.activeVidIdx, 1);
    assert.equal(twoVideos.activeImgIdx, 0);
    const selectedVideo = await patch('m:1:0', { kind: 'select-video', itemId: video.id });
    assert.equal(selectedVideo.activeVidIdx, 0);
    assert.equal(selectedVideo.activeImgIdx, 0);
    assert.deepEqual(selectedVideo.videos.map(x => x.id), [video.id, secondVideo.id]);
    assert.equal(selectedVideo.videos[1].sourceItemId, b.id);
    assert.equal((await patch('m:1:0', { kind: 'video', itemId: secondVideo.id, sourceItemId: b.id })).activeVidIdx, 0);
    await patch('m:0:0', { kind: 'select-video', itemId: video.id }, 404);
    const withoutFrame = await patch('m:0:0', { kind: 'video', itemId: videoWithoutFrame.id, sourceItemId: '' });
    assert.equal(withoutFrame.videos[0].id, videoWithoutFrame.id);
    assert.equal(withoutFrame.videos[0].sourceImageUrl, undefined);
    const edited = await patch('m:1:0', { kind: 'prompts', editedAt: 10, prompts: { imagePrompt: '过期', videoPrompt: '视频文本' } });
    assert.equal(edited.imagePrompt, '新提示词');
    assert.equal(edited.videoPrompt, '视频文本');
    await patch('m:1:0', { kind: 'prompts', editedAt: 30, prompts: { badField: '' } }, 400);
    await patch('m:0', { kind: 'select-image', itemId: a.id }, 400);
    const snapshot = await storage.saveChat(userId, 'ch', oldChat);
    assert.deepEqual(snapshot.messages[0].mediaHistory['m:1:0'], edited);
    assert.deepEqual(snapshot.messages[0].mediaHistory['m:0:0'].images.map(img => img.id), [b.id]);
    // 即使旧客户端误将内存视频塞入聊天快照，也不得持久化临时地址或元数据。
    const history = snapshot.messages[0].mediaHistory['m:1:0'];
    history.videos.push({ id: 'private-test', url: '/api/studio/tela/private-media/test.mp4', ephemeral: true, durationMs: 55 });
    history.activeVidIdx = history.videos.length - 1;
    const cleaned = await storage.saveChat(userId, 'ch', snapshot);
    assert.deepEqual(cleaned.messages[0].mediaHistory['m:1:0'].videos.map(item => item.id), [video.id, secondVideo.id]);
    assert.ok(!JSON.stringify(await storage.getChat(userId, 'ch', 'testchat')).includes('private-test'));
    const legacySnapshot = await storage.saveChat(userId, 'ch', { id: 'legacy-time', messages: [{
        id: 'm', role: 'assistant', content: 'v1', mediaHistory: { 'm:0:0': { images: [{ id: a.id, url: a.url }], videos: [{ id: video.id, url: video.url, durationMs: 0 }] } },
    }] });
    assert.equal(legacySnapshot.messages[0].mediaHistory['m:0:0'].images[0].durationMs, 8250);
    assert.equal(legacySnapshot.messages[0].mediaHistory['m:0:0'].videos[0].durationMs, 15320);
    assert.equal(legacySnapshot.messages[0].mediaHistory['m:0:0'].videos[0].durationSource, 'comfy-history');
});

test('分镜视频参考图独立接入工作流，0 张保留单独绑定的首帧', () => {
    const workflow = {
        '1': { class_type: 'LoadImage', inputs: { image: 'original_frame.png' } },
        '2': { class_type: 'LoadImage', inputs: { image: 'original_ref.png' } },
        '3': { class_type: 'TextEncodeMOSSImageEdit', inputs: { 'images.image_0': ['1', 0], 'images.image_1': ['2', 0] } },
        '4': { class_type: 'VideoEncode', inputs: { first_frame: ['1', 0] } },
    };
    const build = referenceImages => buildExecutableVideoPrompt(workflow, {
        inputImageNodeId: '1', inputImagePath: 'storyboard.png', referenceImages,
    });
    const withReferences = build(['reference1.png', 'reference2.png']);
    assert.deepEqual(withReferences.appliedReferenceImages, ['reference1.png', 'reference2.png']);
    assert.equal(withReferences.prompt['1'].inputs.image, 'storyboard.png');
    assert.deepEqual(withReferences.prompt['3'].inputs['images.image_0'], ['1', 0]);
    assert.equal(withReferences.prompt['2'].inputs.image, 'reference1.png');
    const [thirdId] = withReferences.prompt['3'].inputs['images.image_2'];
    assert.equal(withReferences.prompt[thirdId].inputs.image, 'reference2.png');
    const noReferences = build([]);
    assert.deepEqual(noReferences.prompt['3'].inputs, { 'images.image_0': ['1', 0] });
    assert.equal(noReferences.prompt['2'], undefined);
    assert.deepEqual(noReferences.prompt['4'].inputs.first_frame, ['1', 0]);
});

test('已受理的图像任务跨会话快照保留，只有匹配的完成事件清除待取状态', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-pending-media-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const storage = createStorageManager(root);
    const user = 'local_owner';
    const character = 'character';
    const chat = 'chat';
    const card = { messageId: 'scene', cardKey: 'scene:0:0' };
    const snapshot = await storage.saveChat(user, character, {
        id: chat, messages: [{ id: 'scene', role: 'assistant', content: '<image>画面</image>' }],
    });
    const set = (finishedAt, failure, completedRemoteTaskId, completedRemoteTaskKind) => storage.setChatMediaError(user, character, chat, {
        ...card, failure, finishedAt, completedRemoteTaskId, completedRemoteTaskKind,
    });
    const remote = {
        id: 'local-a', engine: 'cloud_api', kind: 'image', remoteTaskId: 'paid-a', cloudImageProfileId: 'profile',
        remoteTaskPhase: 'accepted',
    };
    await set(10, remote);
    await set(20, { ...remote, remoteTaskPhase: 'result_ready', error: '下载失败' });
    await set(25, { id: 'video', engine: 'cloud_api', kind: 'video', error: '视频失败' });
    const restored = await storage.saveChat(user, character, snapshot);
    const restoredMedia = restored.messages[0].mediaHistory[card.cardKey];
    assert.equal(restoredMedia.pendingImageTask.remoteTaskId, 'paid-a');
    assert.equal(restoredMedia.pendingImageTask.remoteTaskPhase, 'result_ready');
    assert.equal(restoredMedia.lastError.kind, 'video');
    assert.equal((await set(29, null, 'older-task')).history.pendingImageTask.remoteTaskId, 'paid-a');
    assert.equal((await set(30, null, 'paid-a')).history.pendingImageTask, null);
    assert.equal((await set(31, remote)).history.pendingImageTask, null);
    await set(32, { ...remote, remoteTaskId: 'paid-b' });
    assert.equal((await set(33, null, 'paid-a')).history.pendingImageTask.remoteTaskId, 'paid-b');
    const video = { id: 'video-local', engine: 'cloud_api', kind: 'video', remoteTaskId: 'paid-b', cloudVideoProfileId: 'video-profile', sourceItemId: 'first-frame' };
    const { history: both } = await set(34, video);
    assert.equal(both.pendingVideoTask.sourceItemId, 'first-frame');
    assert.equal(both.pendingVideoTask.cloudVideoProfileId, 'video-profile');
    const { history: videoOnly } = await set(35, null, 'paid-b');
    assert.equal(videoOnly.pendingImageTask, null);
    assert.equal(videoOnly.pendingVideoTask.remoteTaskId, 'paid-b');
    assert.equal((await set(36, remote)).history.pendingImageTask, null);
    assert.equal((await set(37, null, 'paid-b', 'video')).history.pendingVideoTask, null);
});
