import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createStudioServer } from '../server.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function withTempData(fn) {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-deploy-'));
    try { return await fn(dataDir); }
    finally { await fs.rm(dataDir, { recursive: true, force: true }); }
}

const readSystem = dataDir => fs.readFile(path.join(dataDir, 'system.json'), 'utf8').then(JSON.parse);

test('全新对外部署：引导密码为空时拒绝启动并提示环境变量', async () => {
    await withTempData(async dataDir => {
        const server = createStudioServer({ dataDir, requireMultiAccount: true, bootstrapAdminPassword: '' });
        await assert.rejects(server.studioReady, /STUDIO_ADMIN_PASSWORD/);
    });
});

test('全新对外部署：管理员密码少于 8 位时拒绝启动', async () => {
    await withTempData(async dataDir => {
        const server = createStudioServer({ dataDir, requireMultiAccount: true, bootstrapAdminPassword: '1234567' });
        await assert.rejects(server.studioReady, /至少需要 8 位/);
    });
});

test('全新对外部署：用引导密码首次启动即启用多账号，之后重启无需再提供', async () => {
    await withTempData(async dataDir => {
        const first = createStudioServer({ dataDir, requireMultiAccount: true, bootstrapAdminPassword: 'correct-horse' });
        await first.studioReady;
        assert.equal((await readSystem(dataDir)).authMode, 'multi_account');
        const accounts = JSON.parse(await fs.readFile(path.join(dataDir, 'accounts.json'), 'utf8'));
        const admin = accounts.find(a => a.role === 'admin');
        assert.ok(admin?.passwordHash, '管理员应已设置密码哈希');
        assert.ok(!JSON.stringify(accounts).includes('correct-horse'), '明文密码不得落盘');

        const second = createStudioServer({ dataDir, requireMultiAccount: true, bootstrapAdminPassword: '' });
        await second.studioReady;
    });
});

test('版本号以 package.json 为准且为合法 semver，许可证文件存在', async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.equal(pkg.license, 'MIT');
    const license = await fs.readFile(path.join(root, 'LICENSE'), 'utf8');
    assert.match(license, /^MIT License/);
});

test('.gitignore 必须排除运行数据、密钥和本机配置', async () => {
    const lines = (await fs.readFile(path.join(root, '.gitignore'), 'utf8')).split(/\r?\n/).map(s => s.trim());
    for (const required of ['data/', 'node_modules/', '.env', '.claude/', '.backup-ui-*/']) {
        assert.ok(lines.includes(required), `.gitignore 缺少 ${required}`);
    }
});
