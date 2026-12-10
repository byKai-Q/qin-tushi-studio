import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import { createConnection } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createStudioServer } from '../server.mjs';
import { createAuthManager, hashPassword, verifyPassword } from '../server/auth.mjs';
import { createHostAccess } from '../server/host-access.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function withTempData(fn) {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-deploy-'));
    try { return await fn(dataDir); }
    finally { await fs.rm(dataDir, { recursive: true, force: true }); }
}

const readSystem = dataDir => fs.readFile(path.join(dataDir, 'system.json'), 'utf8').then(JSON.parse);
const shutdown = server => new Promise((resolve, reject) => server.shutdown(err => err ? reject(err) : resolve()));
const post = (payload, headers) => ({
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload),
});

async function listen(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return `http://127.0.0.1:${server.address().port}`;
}

async function freePort() {
    const temporary = http.createServer();
    await listen(temporary);
    const { port } = temporary.address();
    await new Promise(resolve => temporary.close(resolve));
    return port;
}

async function assertPortClosed(port) {
    const socket = createConnection({ host: '127.0.0.1', port });
    try { await assert.rejects(once(socket, 'connect'), { code: 'ECONNREFUSED' }); }
    finally { socket.destroy(); }
}

test('密码派生不调用同步 scrypt，沿用旧账号的盐值和哈希格式', async t => {
    const salt = '00112233445566778899aabbccddeeff';
    const oldDigest = 'bd9b734f3d858cc223e87f6ca02147b2956aa5b7d839490ac24ef02e8422bebf0086b0e99fd084e2682cc7b7f92f168a57a71574feab1749ab709f91f2d4ee97';
    const oldHash = `${salt}:${oldDigest}`;
    t.mock.method(crypto, 'scryptSync', () => assert.fail('不得在主线程同步派生密码'));

    assert.equal(await hashPassword('old-password', salt), oldHash);
    assert.equal(await verifyPassword('old-password', oldHash), true);
    assert.equal(await verifyPassword('wrong-password', oldHash), false);
    assert.equal(await verifyPassword('old-password', `${salt}:abcd`), false);
});

test('异步哈希期间同名注册和同账号改密仍按写入顺序处理', async () => {
    await withTempData(async dataDir => {
        const auth = createAuthManager(dataDir);
        await auth.init();
        const [owner] = await auth.listAccounts();
        await auth.updateSystemMode({ authMode: 'multi_account', adminPassword: 'test-admin' }, owner);

        const [created, duplicate] = await Promise.allSettled([
            auth.register({ username: 'artist', password: 'first-password' }),
            auth.register({ username: 'ARTIST', password: 'other-password' }),
        ]);
        assert.equal(created.status, 'fulfilled');
        assert.equal(duplicate.status, 'rejected');
        assert.equal(duplicate.reason.statusCode, 409);
        assert.deepEqual(await auth.login({ username: 'artist', password: 'first-password' }), created.value);

        await Promise.all([
            auth.updatePassword(created.value.userId, 'second-password'),
            auth.updatePassword(created.value.userId, 'latest-password'),
        ]);
        const reloaded = createAuthManager(dataDir);
        await assert.rejects(reloaded.login({ username: 'artist', password: 'second-password' }), { statusCode: 401 });
        assert.deepEqual(await reloaded.login({ username: 'artist', password: 'latest-password' }), created.value);
    });
});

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
        const initialSystem = await readSystem(dataDir);
        assert.equal(initialSystem.authMode, 'multi_account');
        assert.equal(initialSystem.allowRegistration, false);
        const accounts = JSON.parse(await fs.readFile(path.join(dataDir, 'accounts.json'), 'utf8'));
        const admin = accounts.find(a => a.role === 'admin');
        assert.ok(admin?.passwordHash, '管理员应已设置密码哈希');
        assert.ok(!JSON.stringify(accounts).includes('correct-horse'), '明文密码不得落盘');

        const url = await listen(first);
        try {
            const response = await fetch(`${url}/api/auth/register`, post({ username: 'new-user', password: 'some-password' }));
            assert.equal(response.status, 403);
            await response.text();
        } finally { await shutdown(first); }

        const second = createStudioServer({ dataDir, requireMultiAccount: true, bootstrapAdminPassword: '' });
        await second.studioReady;
        assert.deepEqual(await readSystem(dataDir), initialSystem);
    });
});

test('容器桥接仅授权显式配置的直连 TCP 对端', () => {
    const defaultAccess = createHostAccess({});
    const configuredAccess = createHostAccess({ hostAdminCidrs: '172.18.0.1, 2001:db8::/64' });
    const req = remoteAddress => ({ socket: { remoteAddress }, headers: {} });

    assert.deepEqual(defaultAccess(req('172.18.0.1'), '127.0.0.1'), { local: false, trustedPeer: false });
    assert.deepEqual(configuredAccess(req('::ffff:172.18.0.1'), 'localhost'), { local: false, trustedPeer: true });
    assert.equal(configuredAccess(req('172.18.0.2'), 'localhost').trustedPeer, false);
    assert.equal(configuredAccess(req('2001:db8::201'), '[::1]').trustedPeer, true);
    assert.equal(configuredAccess(req('172.18.0.1'), 'studio.example.test').trustedPeer, false);
    assert.throws(() => createHostAccess({ hostAdminCidrs: '172.18.0.1/64' }), /STUDIO_HOST_ADMIN_CIDRS/);
});

test('免密模式仅接受 Host 和对端均为本机的无代理请求', async () => {
    await withTempData(async dataDir => {
        const server = createStudioServer({ dataDir, publicOrigin: '' });
        const url = await listen(server);
        try {
            const direct = await fetch(`${url}/api/auth/me`);
            assert.equal((await direct.json()).authenticated, true);
            for (const name of ['Forwarded', 'X-Forwarded-Host', 'X-Forwarded-For', 'CF-Connecting-IP']) {
                const proxied = await fetch(`${url}/api/auth/me`, { headers: { [name]: '' } });
                assert.equal(proxied.status, 403, name);
                assert.match((await proxied.json()).error, /免密模式仅允许本机直连/);
            }
        } finally { await shutdown(server); }
    });
});

test('本机管理员可直连专用管理接口，配置公开来源或经代理时一律拒绝', async () => {
    await withTempData(async dataDir => {
        for (const publicOrigin of ['', 'https://studio.example.test']) {
            const server = createStudioServer({
                dataDir, requireMultiAccount: true, publicOrigin,
                bootstrapAdminPassword: 'correct-horse', hostAdminCidrs: '127.0.0.1',
            });
            const url = await listen(server);
            try {
                const headers = publicOrigin ? { origin: publicOrigin } : {};
                const login = await fetch(`${url}/api/auth/login`, post({ username: 'owner', password: 'correct-horse' }, headers));
                assert.equal(login.status, 200);
                if (publicOrigin) assert.match(login.headers.get('set-cookie'), /; Secure/);
                const cookie = login.headers.get('set-cookie').split(';')[0];
                await login.json();
                for (const [path, body, localStatus] of [
                    ['/api/studio/comfy-private/state', undefined, 200],
                    ['/api/studio/tela/frontend', { port: 8289 }, 409],
                ]) {
                    for (const proxied of [false, true]) {
                        const requestHeaders = { ...headers, cookie, ...(proxied ? { 'x-forwarded-proto': 'https' } : {}) };
                        const response = await fetch(url + path, body ? post(body, requestHeaders) : { headers: requestHeaders });
                        assert.equal(response.status, proxied || publicOrigin ? 403 : localStatus, path);
                        await response.json();
                    }
                }
            } finally { await shutdown(server); }
        }
    });
});

test('Tela 独立入口禁用后仍可用工作室画布，且忽略已保存的端口', async () => {
    await withTempData(async dataDir => {
        const port = await freePort();
        await fs.writeFile(path.join(dataDir, 'tela-frontend.json'), JSON.stringify({ port }));
        const server = createStudioServer({ dataDir, telaFrontendPort: 0 });
        const url = await listen(server);
        try {
            assert.equal(await server.startTelaFrontend(), undefined);
            const response = await fetch(`${url}/api/studio/tela/state`);
            assert.equal(response.status, 200);
            const state = await response.json();
            assert.equal(state.frontendEnabled, false);
            assert.equal(state.frontendPort, null);
            await assertPortClosed(port);
        } finally { await shutdown(server); }
    });
});

test('关闭工作室时停止主服务及 Tela 独立监听', { timeout: 2500 }, async () => {
    await withTempData(async dataDir => {
        const port = await freePort();
        const server = createStudioServer({ dataDir, telaFrontendPort: port });
        const url = await listen(server);
        const telaUrl = `http://127.0.0.1:${port}/tela`;
        try {
            assert.equal(await server.startTelaFrontend(), port);
            const response = await fetch(telaUrl);
            assert.equal(response.status, 200);
            await response.text();
        } finally { await shutdown(server); }
        await assertPortClosed(Number(new URL(url).port));
        await assertPortClosed(port);
    });
});

test('命令行服务收到 SIGTERM 时正常退出', { skip: process.platform === 'win32', timeout: 10_000 }, async () => {
    await withTempData(async appDir => {
        for (const name of ['package.json', 'server.mjs', 'server', 'public']) {
            await fs.cp(path.join(root, name), path.join(appDir, name), { recursive: true });
        }
        const port = await freePort();
        const child = spawn(process.execPath, ['server.mjs'], {
            cwd: appDir, env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), STUDIO_PUBLIC_ORIGIN: '', STUDIO_TELA_PORT: '0' },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        const exit = once(child, 'close');
        let output = '';
        let errors = '';
        child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
        child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
        try {
            const signal = AbortSignal.timeout(5000);
            while (!output.includes(`http://127.0.0.1:${port}`)) {
                await Promise.race([
                    once(child.stdout, 'data', { signal }),
                    exit.then(() => { throw new Error(errors || '工作室启动前已退出'); }),
                ]);
            }
            child.kill('SIGTERM');
            assert.deepEqual(await exit, [0, null]);
            assert.doesNotMatch(output, /Tela 画布：/);
        } finally {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
            await exit;
        }
    });
});

test('版本号以 package.json 为准且为合法 semver，许可证文件存在', async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    const lock = JSON.parse(await fs.readFile(path.join(root, 'package-lock.json'), 'utf8'));
    assert.equal(lock.version, pkg.version);
    assert.equal(lock.packages[''].version, pkg.version);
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
