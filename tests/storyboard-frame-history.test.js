import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStudioServer } from '../server.mjs';
import { createStorageManager } from '../server/storage.mjs';

test('分镜成片固定首尾帧版本，云端待取回信息重载后仍保留尾帧，拒绝串卡或跨候选绑定', async t => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-frame-history-'));
    const studio = createStudioServer({ dataDir });
    await studio.studioReady;
    await new Promise(resolve => studio.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        studio.closeAllConnections();
        await new Promise(resolve => studio.close(resolve));
        await fs.rm(dataDir, { recursive: true, force: true });
    });
    const storage = createStorageManager(dataDir);
    const userId = 'local_owner';
    const charId = 'character';
    const chatId = 'shot-chat';
    const cardKey = 'message:0:0';
    const lastFrameCardKey = 'message:0:1';
    const tagConfig = {
        startTag: '[image]', endTag: '[/image]', videoStartTag: '[video]', videoEndTag: '[/video]',
        mediaStartTag: '<media>', mediaEndTag: '</media>',
    };
    const text = '<media>[image]首帧[/image][video]第一段[/video][image]中间帧[/image][video]第二段[/video][image]最后一帧[/image]</media>';
    await storage.saveChat(userId, charId, {
        id: chatId, messages: [{ id: 'message', role: 'assistant', content: text, swipes: [text, text], swipeTagConfigs: [tagConfig, tagConfig] }],
    });
    const save = (ext, mediaType) => storage.saveMedia(userId, { buffer: Buffer.from('fixture'), ext, meta: { mediaType } });
    const [first, middle, redraw, last, video] = await Promise.all([
        save('png', 'image'), save('png', 'image'), save('png', 'image'), save('png', 'image'), save('mp4', 'video'),
    ]);
    const base = `http://127.0.0.1:${studio.address().port}/api/studio/rp/characters/${charId}/chats/${chatId}`;
    async function post(route, payload, status = 200) {
        const response = await fetch(base + route, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messageId: 'message', cardKey, ...payload }),
        });
        const data = await response.json();
        assert.equal(response.status, status, data.error);
        return data.history;
    }
    await post('/media-history', { kind: 'image', itemId: first.id });
    await post('/media-history', { kind: 'image', cardKey: lastFrameCardKey, itemId: middle.id });
    await post('/media-history', { kind: 'image', cardKey: 'message:0:2', itemId: last.id });
    await post('/media-history', { kind: 'image', cardKey: 'message:1:1', itemId: middle.id });
    const storyboardVersion = { kind: 'video', itemId: video.id, sourceItemId: first.id, lastFrameItemId: middle.id, lastFrameCardKey };
    await post('/media-history', { ...storyboardVersion, lastFrameCardKey: 'message:1:1' }, 400);
    await post('/media-history', { ...storyboardVersion, lastFrameCardKey: 'message:0:2', lastFrameItemId: last.id }, 404);
    await post('/media-history', { ...storyboardVersion, lastFrameItemId: redraw.id }, 404);
    const remote = { id: 'local-clip', kind: 'video', engine: 'cloud_api', remoteTaskId: 'upstream-clip',
        cloudVideoProfileId: 'video-profile', sourceItemId: first.id };
    await post('/media-error', { failure: { ...remote, lastFrameItemId: middle.id, lastFrameCardKey }, finishedAt: 10 });
    await post('/media-error', { failure: { ...remote, remoteTaskPhase: 'result_ready' }, finishedAt: 20 });
    const loaded = await storage.getChat(userId, charId, chatId);
    const pending = loaded.messages[0].mediaHistory[cardKey].pendingVideoTask;
    assert.equal(pending.lastFrameItemId, middle.id);
    assert.equal(pending.lastFrameCardKey, lastFrameCardKey);
    assert.equal(pending.remoteTaskPhase, 'result_ready');
    await post('/media-history', { kind: 'image', cardKey: lastFrameCardKey, itemId: redraw.id });
    const history = await post('/media-history', storyboardVersion);
    assert.equal(history.videos[0].lastFrameItemId, middle.id);
    assert.equal(history.videos[0].lastFrameCardKey, lastFrameCardKey);
    await post('/media-history', { ...storyboardVersion, lastFrameItemId: redraw.id }, 404);
    const reopened = await storage.getChat(userId, charId, chatId);
    assert.equal(reopened.messages[0].mediaHistory[cardKey].videos[0].lastFrameItemId, middle.id);
});
