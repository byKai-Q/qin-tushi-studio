import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStudioServer } from '../server.mjs';
import { store } from '../public/js/state.js';
import { studioApi } from '../public/js/api.js';

test('对话分支复制指定楼层及素材快照，后续修改、任务回调与账号独立', async t => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-chat-branch-'));
    const server = createStudioServer({ dataDir, requireMultiAccount: true, bootstrapAdminPassword: 'test-admin-pass' });
    await server.studioReady;
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        server.closeAllConnections?.();
        await new Promise(resolve => server.close(resolve));
        await fs.rm(dataDir, { recursive: true, force: true });
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, route, body, cookie = admin) => {
        const response = await fetch(base + route, {
            method,
            headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
    };
    const login = await call('POST', '/api/auth/login', { username: 'owner', password: 'test-admin-pass' }, '');
    assert.equal(login.status, 200);
    const admin = login.cookie;
    const registered = await call('POST', '/api/auth/register', { username: 'branch-user', password: 'test-user-pass', asAdminCreate: true });
    assert.equal(registered.status, 200);
    const other = (await call('POST', '/api/auth/login', { username: 'branch-user', password: 'test-user-pass' }, '')).cookie;
    const { body: { character } } = await call('POST', '/api/studio/rp/characters', { name: '测试角色' });
    const chats = `/api/studio/rp/characters/${character.id}/chats`;
    const media = async ext => {
        const response = await call('POST', '/api/studio/media', { base64: Buffer.from('fixture').toString('base64'), format: ext,
            mediaType: ext === 'mp4' ? 'video' : 'image', width: 640, height: 384 });
        assert.equal(response.status, 200, response.body.error);
        return response.body.item;
    };
    const image = await media('png');
    const laterImage = await media('png');
    const video = await media('mp4');
    const cardKey = 'm3:1:0';
    const history = {
        images: [{ id: image.id, url: image.url }], activeImgIdx: 0,
        videos: [{ id: video.id, url: video.url, sourceItemId: image.id }], activeVidIdx: 0,
        imagePrompt: 'edited image prompt', videoPrompt: 'edited video prompt', promptTimes: { imagePrompt: 10 }, revision: 3,
        pendingImageTask: { remoteTaskId: 'pending-image', kind: 'image' }, pendingImageTaskAt: 10, closedImageTaskIds: ['old-image'],
        pendingVideoTask: { remoteTaskId: 'pending-video', kind: 'video' }, pendingVideoTaskAt: 11, closedVideoTaskIds: ['old-video'],
    };
    const historyWindow = { start: { id: 'm2', floor: 2 }, mediaThrough: { id: 'm4', floor: 4 } };
    const usage = { inputTokens: 1536, cacheReadTokens: 1024, cacheWriteTokens: 0 };
    const sourceResult = await call('POST', chats, { title: '原剧情', historyWindow, messages: [
        { id: 'm1', role: 'assistant', content: '开场', createdAt: 1 },
        { id: 'm2', role: 'user', content: '向前走', createdAt: 2 },
        { id: 'm3', role: 'assistant', content: '候选二', swipes: ['候选一', '候选二'], activeSwipe: 1,
            swipeTimes: [3, 4], swipeUsages: [null, usage], createdAt: 3, mediaHistory: { [cardKey]: history } },
        { id: 'm4', role: 'user', content: '只保留在原剧情中的后续轮次', createdAt: 5 },
    ] });
    assert.equal(sourceResult.status, 200);
    const source = sourceResult.body.chat;
    const sourcePath = `${chats}/${source.id}`;
    const snapshot = (await call('GET', sourcePath)).body.chat;
    assert.deepEqual(snapshot.historyWindow, historyWindow);
    assert.equal((await call('POST', `${sourcePath}/branch`, {})).status, 400);
    assert.equal((await call('POST', `${sourcePath}/branch`, { messageId: '不存在' })).status, 404);
    assert.equal((await call('POST', `${sourcePath}/branch`, { messageId: 'm3' }, other)).status, 404);
    assert.equal((await call('POST', `${sourcePath}/branch`, { messageId: 'm3' }, '')).status, 401);

    const [first, second] = await Promise.all([
        call('POST', `${sourcePath}/branch`, { messageId: 'm3', title: '新的剧情走向' }),
        call('POST', `${sourcePath}/branch`, { messageId: 'm2' }),
    ]);
    assert.equal(first.status, 200, first.body.error);
    assert.equal(second.status, 200, second.body.error);
    const branch = first.body.chat;
    const alternate = second.body.chat;
    assert.notEqual(branch.id, source.id);
    assert.notEqual(branch.id, alternate.id);
    assert.deepEqual(branch.branchFrom, { chatId: source.id, messageId: 'm3', messageCount: 3 });
    assert.deepEqual(branch.messages.map(msg => msg.id), ['m1', 'm2', 'm3']);
    assert.deepEqual(alternate.messages.map(msg => msg.id), ['m1', 'm2']);
    assert.deepEqual(branch.messages[2].swipes, snapshot.messages[2].swipes);
    assert.deepEqual(branch.messages[2].swipeUsages[1], usage);
    assert.equal(branch.historyWindow, undefined);
    assert.equal(alternate.historyWindow, undefined);
    assert.equal(branch.messages[2].activeSwipe, 1);
    const branchHistory = branch.messages[2].mediaHistory[cardKey];
    assert.deepEqual(branchHistory.images, snapshot.messages[2].mediaHistory[cardKey].images);
    assert.deepEqual(branchHistory.videos, snapshot.messages[2].mediaHistory[cardKey].videos);
    assert.equal(branchHistory.imagePrompt, history.imagePrompt);
    assert.equal(branchHistory.videoPrompt, history.videoPrompt);
    assert.equal(branchHistory.pendingImageTask, undefined);
    assert.equal(branchHistory.pendingVideoTask, undefined);
    assert.equal(branchHistory.closedImageTaskIds, undefined);
    assert.equal(branchHistory.closedVideoTaskIds, undefined);
    assert.deepEqual((await call('GET', sourcePath)).body.chat, snapshot);

    // 原对话晚到的出图回调不会写进新分支，分支继续聊天也不会覆盖原对话。
    const attached = await call('POST', `${sourcePath}/media-history`, { messageId: 'm3', cardKey, kind: 'image', itemId: laterImage.id });
    assert.equal(attached.status, 200, attached.body.error);
    const completion = await call('POST', `${sourcePath}/media-error`, { messageId: 'm3', cardKey, failure: null, finishedAt: 100,
        completedRemoteTaskId: 'pending-image', completedRemoteTaskKind: 'image' });
    assert.equal(completion.status, 200, completion.body.error);
    branch.title = '重命名后的分支';
    branch.messages.push({ id: 'm5', role: 'user', content: '分支中的新剧情' });
    const changed = await call('POST', chats, branch);
    assert.equal(changed.status, 200);
    assert.deepEqual(changed.body.chat.branchFrom, branch.branchFrom);
    const originalAfter = (await call('GET', sourcePath)).body.chat;
    assert.deepEqual(originalAfter.messages.map(msg => msg.id), ['m1', 'm2', 'm3', 'm4']);
    assert.deepEqual(originalAfter.messages[2].mediaHistory[cardKey].images.map(item => item.id), [image.id, laterImage.id]);
    delete originalAfter.historyWindow;
    delete originalAfter.messages[2].swipeUsages;
    const oldClient = await call('POST', chats, originalAfter);
    assert.equal(oldClient.status, 200);
    assert.deepEqual(oldClient.body.chat.historyWindow, historyWindow);
    assert.deepEqual(oldClient.body.chat.messages[2].swipeUsages[1], usage);
    for (const start of [{ id: 'm1', floor: 1 }, historyWindow.start]) {
        const staleClient = await call('POST', chats, {
            ...originalAfter, historyWindow: { start, mediaThrough: { id: 'm3', floor: 3 } },
        });
        assert.equal(staleClient.status, 200);
        assert.deepEqual(staleClient.body.chat.historyWindow, historyWindow);
    }
    const branchPath = `${chats}/${branch.id}`;
    const branchedAfter = (await call('GET', branchPath)).body.chat;
    assert.deepEqual(branchedAfter.messages.map(msg => msg.id), ['m1', 'm2', 'm3', 'm5']);
    assert.deepEqual(branchedAfter.messages[2].mediaHistory[cardKey], branchHistory);
    const list = (await call('GET', chats)).body.chats;
    assert.deepEqual(list.find(chat => chat.id === branch.id).branchFrom, branch.branchFrom);
    assert.equal(list.find(chat => chat.id === source.id).branchFrom, undefined);
    assert.equal((await call('DELETE', `${chats}/${alternate.id}`)).status, 200);
    assert.equal((await call('GET', sourcePath)).status, 200);
    assert.equal((await call('DELETE', sourcePath)).status, 200);
    assert.equal((await call('GET', branchPath)).status, 200);
});

test('分支返回时保留用户较新的会话选择，乱序请求不会覆盖当前分支', async t => {
    const local = new store.constructor();
    local.auth.user = { userId: 'test-workspace' };
    local.config.rp.activeCharId = 'character';
    local.scheduleSave = () => {};
    const source = { id: 'source', characterId: 'character', messages: [{ id: 'm' }] };
    const branch = { id: 'branch', characterId: 'character', messages: [{ id: 'm' }], branchFrom: { chatId: 'source', messageId: 'm', messageCount: 1 } };
    local.activeRpChat = source;
    local.config.rp.activeChatId = source.id;
    let releaseOld, releaseNew;
    t.mock.method(studioApi, 'getRpChat', (_char, chatId) => new Promise(resolve => {
        if (chatId === 'old') releaseOld = resolve;
        else releaseNew = resolve;
    }));
    const startingSelection = local.rpChatSelectionVersion;
    const old = local.selectRpChat('character', 'old');
    const newer = local.selectRpChat('character', 'newer');
    assert.equal(local.registerRpChatBranch(source, branch, 'test-workspace', startingSelection), false);
    assert.equal(local.activeRpChat, source);
    assert.ok(local.rpChatList.some(chat => chat.id === branch.id));
    releaseNew({ chat: { id: 'newer', characterId: 'character', messages: [] } });
    await newer;
    releaseOld({ chat: { id: 'old', characterId: 'character', messages: [] } });
    await old;
    assert.equal(local.activeRpChat.id, 'newer');
    assert.equal(local.config.rp.activeChatId, 'newer');
    local.activeRpChat = source;
    const nextSelection = local.rpChatSelectionVersion;
    assert.equal(local.registerRpChatBranch(source, branch, 'test-workspace', nextSelection), true);
    assert.equal(local.config.rp.activeChatId, branch.id);
    assert.equal(local.activeRpChat, branch);
    assert.equal(local.registerRpChatBranch(branch, source, 'different-workspace', nextSelection), false);
});
