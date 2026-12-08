import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStudioServer } from '../server.mjs';
import { createStorageManager } from '../server/storage.mjs';
import { isBlankVideoFrame } from '../public/js/canvas-utils.js';

const jpeg = Buffer.concat([Buffer.from('ffd8ffe000104a464946', 'hex'), Buffer.alloc(200, 7), Buffer.from('ffd9', 'hex')]);
const dataUrl = buffer => `data:image/jpeg;base64,${buffer.toString('base64')}`;

async function startStudio(t) {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-video-poster-'));
    const studio = createStudioServer({ dataDir });
    await new Promise(resolve => studio.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        studio.closeAllConnections();
        await new Promise(resolve => studio.close(resolve));
        await fs.rm(dataDir, { recursive: true, force: true });
    });
    const storage = createStorageManager(dataDir);
    const origin = `http://127.0.0.1:${studio.address().port}`;
    const putPoster = (id, body) => fetch(`${origin}/api/studio/media/${encodeURIComponent(id)}/poster`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { storage, origin, putPoster, userId: 'local_owner' };
}

test('视频封面：只收 JPEG，存进图库条目，可经 /media 读取', async t => {
    const { storage, origin, putPoster, userId } = await startStudio(t);
    const video = await storage.saveMedia(userId, { buffer: Buffer.from('video bytes'), ext: 'mp4', meta: { mediaType: 'video' } });
    const image = await storage.saveMedia(userId, { buffer: Buffer.from('png bytes'), ext: 'png', meta: { mediaType: 'image' } });

    assert.equal((await putPoster(video.id, { dataUrl: 'data:image/png;base64,iVBORw0KGgo=' })).status, 415);
    assert.equal((await putPoster(video.id, { dataUrl: dataUrl(Buffer.alloc(300, 1)) })).status, 415, '内容不是 JPEG 也要拒绝');
    assert.equal((await putPoster(video.id, '{bad json')).status, 400);
    assert.equal((await putPoster(video.id, { dataUrl: dataUrl(Buffer.concat([jpeg, Buffer.alloc(3 * 1024 * 1024, 1)])) })).status, 413);
    assert.equal((await putPoster(image.id, { dataUrl: dataUrl(jpeg) })).status, 409, '图片作品不该挂封面');
    assert.equal((await putPoster('qin_missing', { dataUrl: dataUrl(jpeg) })).status, 404);

    const response = await putPoster(video.id, { dataUrl: dataUrl(jpeg) });
    assert.equal(response.status, 200);
    const { item } = await response.json();
    assert.equal(item.posterFilename, `poster_${video.id}.jpg`);
    assert.equal(item.posterUrl, `/media/${userId}/poster_${video.id}.jpg`);

    const gallery = await storage.getGallery(userId);
    assert.equal(gallery.find(entry => entry.id === video.id).posterUrl, item.posterUrl);
    const served = await fetch(origin + item.posterUrl);
    assert.equal(served.status, 200);
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), jpeg);
    assert.equal(served.headers.get('cache-control'), 'private, no-store');

    const mediaDir = storage.userPaths(userId).mediaDir;
    const leftovers = (await fs.readdir(mediaDir)).filter(name => name.endsWith('.tmp'));
    assert.deepEqual(leftovers, [], '临时文件要换名或清掉');
});

test('视频封面：清理孤儿文件时保留，删除作品（单删和批删）时一起删', async t => {
    const { storage, putPoster, userId } = await startStudio(t);
    const mediaDir = storage.userPaths(userId).mediaDir;
    const first = await storage.saveMedia(userId, { buffer: Buffer.from('v1'), ext: 'mp4', meta: { mediaType: 'video' } });
    const second = await storage.saveMedia(userId, { buffer: Buffer.from('v2'), ext: 'mp4', meta: { mediaType: 'video' } });
    for (const video of [first, second]) assert.equal((await putPoster(video.id, { dataUrl: dataUrl(jpeg) })).status, 200);

    await storage.cleanupOrphans(userId);
    let files = await fs.readdir(mediaDir);
    assert.ok(files.includes(`poster_${first.id}.jpg`) && files.includes(`poster_${second.id}.jpg`), '有主的封面不是孤儿');

    await storage.deleteMedia(userId, first.id);
    files = await fs.readdir(mediaDir);
    assert.ok(!files.includes(first.filename) && !files.includes(`poster_${first.id}.jpg`));

    await storage.batchDeleteMedia(userId, { ids: [second.id], mode: 'ids' });
    files = await fs.readdir(mediaDir);
    assert.ok(!files.includes(second.filename) && !files.includes(`poster_${second.id}.jpg`));
});

test('视频封面：隐私（ephemeral）条目不落盘', async t => {
    const { storage, putPoster, userId } = await startStudio(t);
    const video = await storage.saveMedia(userId, { buffer: Buffer.from('v'), ext: 'mp4', meta: { mediaType: 'video', ephemeral: true } });
    assert.equal((await putPoster(video.id, { dataUrl: dataUrl(jpeg) })).status, 409);
    const files = await fs.readdir(storage.userPaths(userId).mediaDir);
    assert.ok(!files.some(name => name.startsWith('poster_')));
});

test('取帧废帧判断：透明或近乎全黑算废帧，正常画面和暗但有内容的画面保留', () => {
    const frame = (count, pixel) => Uint8ClampedArray.from({ length: count * 4 }, (_, i) => pixel(Math.floor(i / 4))[i % 4]);
    assert.equal(isBlankVideoFrame(new Uint8ClampedArray(0)), true);
    assert.equal(isBlankVideoFrame(frame(576, () => [0, 0, 0, 0])), true, '全透明（安卓没解码出来）');
    assert.equal(isBlankVideoFrame(frame(576, () => [2, 3, 4, 255])), true, '纯黑');
    assert.equal(isBlankVideoFrame(frame(576, i => (i < 40 ? [0, 0, 0, 0] : [120, 90, 60, 255]))), true, '部分透明也不能用');
    assert.equal(isBlankVideoFrame(frame(576, () => [120, 90, 60, 255])), false);
    assert.equal(isBlankVideoFrame(frame(576, i => (i % 10 === 0 ? [200, 180, 160, 255] : [5, 5, 5, 255]))), false, '夜景：大片暗部加少量亮点');
});
