import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAuthManager } from '../server/auth.mjs';
import { atomicWriteJson } from '../server/private-files.mjs';
import { createStorageManager } from '../server/storage.mjs';
import { createWorkspaceStore } from '../server/workspace-store.mjs';

async function tempDir(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-private-files-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    return dir;
}

async function assertMode(filePath, mode) {
    if (process.platform !== 'win32') assert.equal((await fs.stat(filePath)).mode & 0o777, mode, filePath);
}

test('新建账号数据、配置、媒体和会话附件采用私有权限', async t => {
    const root = await tempDir(t);
    const data = path.join(root, 'data');
    const auth = createAuthManager(data);
    const storage = createStorageManager(data);
    const workspace = createWorkspaceStore(storage);
    await Promise.all([auth.init(), storage.init()]);

    const { userId } = await auth.register({ username: 'artist' });
    const paths = storage.userPaths(userId);
    await storage.saveConfig(userId, { llm: { apiKey: 'test-only' } });
    const buffer = Buffer.from('fixture');
    const source = path.join(root, 'video.mp4');
    await fs.writeFile(source, buffer, { mode: 0o644 });
    const video = await storage.saveMedia(userId, { sourcePath: source, ext: 'mp4', meta: { mediaType: 'video' } });
    const image = await storage.saveMedia(userId, { buffer, ext: 'png', meta: { mediaType: 'image' } });
    const poster = await storage.saveMediaPoster(userId, video.id, buffer);
    const session = await workspace.createSession(userId);
    await workspace.addMemory(userId, { text: '测试记忆' });
    const attachment = await workspace.saveAttachment(userId, session.id, { buffer });
    const attachmentPath = workspace.resolveAttachmentPath(userId, session.id, attachment.file);

    for (const dir of [data, path.dirname(paths.root), paths.root, paths.mediaDir, path.dirname(attachmentPath)]) {
        await assertMode(dir, 0o700);
    }
    for (const file of [path.join(data, 'system.json'), path.join(data, 'accounts.json'), paths.configFile,
        paths.galleryFile, path.join(paths.root, 'agent', 'memory.json'), path.join(path.dirname(path.dirname(attachmentPath)), `${session.id}.json`),
        attachmentPath, ...[video.filename, image.filename, poster.posterFilename].map(name => path.join(paths.mediaDir, name))]) {
        await assertMode(file, 0o600);
    }
    assert.deepEqual(await fs.readFile(attachmentPath), buffer);
    assert.deepEqual(await fs.readFile(path.join(paths.mediaDir, video.filename)), buffer);
});

test('启动时收紧旧部署权限并保留已有系统配置和账号数据', async t => {
    const data = path.join(await tempDir(t), 'data');
    const auth = createAuthManager(data);
    const storage = createStorageManager(data);
    await Promise.all([auth.init(), storage.init()]);
    const { userId } = await auth.register({ username: 'legacy_user' });
    const paths = storage.userPaths(userId);
    const config = { llm: { apiKey: 'legacy-test-key' } };
    await storage.saveConfig(userId, config);
    const dirs = [data, path.dirname(paths.root), paths.root];
    const files = [path.join(data, 'system.json'), path.join(data, 'accounts.json'), paths.configFile];
    const original = await Promise.all(files.map(file => fs.readFile(file, 'utf8')));
    if (process.platform !== 'win32') {
        for (const dir of dirs) await fs.chmod(dir, 0o755);
        for (const file of files) await fs.chmod(file, 0o644);
    }

    await Promise.all([createAuthManager(data).init(), createStorageManager(data).init()]);

    for (const dir of dirs) await assertMode(dir, 0o700);
    for (const file of files) await assertMode(file, 0o600);
    assert.deepEqual(await Promise.all(files.map(file => fs.readFile(file, 'utf8'))), original);
});

test('原子替换失败清理临时文件，并保留原目标', async t => {
    const dir = await tempDir(t);
    const target = path.join(dir, 'occupied.json');
    await fs.mkdir(target);
    const original = path.join(target, 'original.txt');
    await fs.writeFile(original, 'original');

    await assert.rejects(atomicWriteJson(target, { replacement: true }));

    assert.deepEqual(await fs.readdir(dir), ['occupied.json']);
    assert.equal(await fs.readFile(original, 'utf8'), 'original');
});

test('原子替换会重试 Windows 上的临时占用', { skip: process.platform !== 'win32' }, async t => {
    const target = path.join(await tempDir(t), 'data.json');
    const rename = fs.rename;
    let attempts = 0;
    t.mock.method(fs, 'rename', async (...args) => {
        attempts++;
        if (attempts <= 2) throw Object.assign(new Error('临时占用'), { code: attempts === 1 ? 'EBUSY' : 'EPERM' });
        return rename(...args);
    });
    await atomicWriteJson(target, { saved: true });
    assert.equal(attempts, 3);
    assert.deepEqual(JSON.parse(await fs.readFile(target, 'utf8')), { saved: true });
});
