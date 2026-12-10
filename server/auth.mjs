/**
 * Qin图视工作室 —— 多账号鉴权与会话安全模块（零外部依赖，Node.js 原生 crypto）
 * 支持双模式无缝切换：
 * 1. local_single（本地单账号默认模式）：免登录直进 local_owner 沙盒，兼顾本机零门槛体验
 * 2. multi_account（局域网/公网多账号模式）：严格校验 HMAC-SHA256 HttpOnly Session Cookie，支持登录/注册/管理员建号
 */

import crypto from 'node:crypto';
import { isIP } from 'node:net';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { atomicWriteJson, mkdirPrivate, restrictExistingPermissions } from './private-files.mjs';

export const DEFAULT_LOCAL_USER_ID = 'local_owner';
const COOKIE_NAME = 'qin_studio_sid';
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000; // 30 天有效期
const scrypt = promisify(crypto.scrypt);

export function isLoopbackAddress(address) {
    const ip = String(address || '').toLowerCase().replace(/^::ffff:/, '');
    return ip === '::1' || (isIP(ip) === 4 && ip.startsWith('127.'));
}

async function readJsonSafe(filePath, fallback) {
    try {
        return JSON.parse(await fs.readFile(filePath, 'utf8'));
    } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
        return fallback;
    }
}

export async function hashPassword(password, saltHex = null) {
    const salt = saltHex || crypto.randomBytes(16).toString('hex');
    const derived = await scrypt(String(password), salt, 64);
    return `${salt}:${derived.toString('hex')}`;
}

export async function verifyPassword(password, storedHash) {
    if (!storedHash || !String(storedHash).includes(':')) return false;
    const [salt, expected] = String(storedHash).split(':');
    const actual = await scrypt(String(password), salt, 64);
    const expectedBytes = Buffer.from(expected, 'hex');
    return actual.length === expectedBytes.length && crypto.timingSafeEqual(actual, expectedBytes);
}

export function sanitizeUsername(raw) {
    return String(raw || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '');
}

function parseCookies(req) {
    const header = String(req.headers.cookie || '');
    const map = {};
    if (!header) return map;
    for (const part of header.split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        try {
            map[k] = decodeURIComponent(v);
        } catch {
            // 仅忽略无法解析的 Cookie，不影响其他 Cookie 或请求。
        }
    }
    return map;
}

export function createAuthManager(dataDir) {
    const systemFile = path.join(dataDir, 'system.json');
    const accountsFile = path.join(dataDir, 'accounts.json');
    let systemCache = null;
    let accountsCache = null;
    let initialization;
    let lock = Promise.resolve();

    const withLock = fn => {
        const next = lock.then(fn, fn);
        lock = next.catch(() => { });
        return next;
    };

    const initialize = async () => {
        if (!systemCache) {
            await mkdirPrivate(dataDir);
            await restrictExistingPermissions(dataDir);
            await restrictExistingPermissions(systemFile);
            const loaded = await readJsonSafe(systemFile, null);
            if (loaded !== null) {
                if (!['local_single', 'multi_account'].includes(loaded.authMode) ||
                    typeof loaded.sessionSecret !== 'string' || !loaded.sessionSecret) {
                    throw new Error('系统认证配置无效，已停止启动');
                }
                systemCache = {
                    authMode: loaded.authMode === 'multi_account' ? 'multi_account' : 'local_single',
                    allowRegistration: loaded.allowRegistration !== false,
                    sessionSecret: loaded.sessionSecret,
                    createdAt: loaded.createdAt || Date.now(),
                };
            } else {
                const initialSystem = {
                    authMode: 'local_single',
                    allowRegistration: true,
                    sessionSecret: crypto.randomBytes(32).toString('hex'),
                    createdAt: Date.now(),
                };
                await atomicWriteJson(systemFile, initialSystem);
                systemCache = initialSystem;
            }
        }
        if (!accountsCache) {
            await restrictExistingPermissions(accountsFile);
            const list = await readJsonSafe(accountsFile, null);
            if (Array.isArray(list) && list.length > 0) {
                accountsCache = list;
            } else {
                const initialAccounts = [
                    {
                        userId: DEFAULT_LOCAL_USER_ID,
                        username: 'owner',
                        displayName: '本地主账号',
                        role: 'admin',
                        passwordHash: '', // 单账号免密，开启多账号时需设置密码
                        createdAt: Date.now(),
                    },
                ];
                await atomicWriteJson(accountsFile, initialAccounts);
                accountsCache = initialAccounts;
            }
        }
    };

    const ensureReady = () => {
        initialization ??= initialize().catch(error => {
            initialization = undefined;
            throw error;
        });
        return initialization;
    };

    const saveSystem = async () => atomicWriteJson(systemFile, systemCache);
    const saveAccounts = async () => atomicWriteJson(accountsFile, accountsCache);

    const signToken = userId => {
        const payloadObj = { uid: userId, exp: Date.now() + SESSION_TTL_MS };
        const payloadB64 = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
        const sig = crypto.createHmac('sha256', systemCache.sessionSecret).update(payloadB64).digest('base64url');
        return `${payloadB64}.${sig}`;
    };

    const verifyToken = token => {
        if (!token || !token.includes('.')) return null;
        const [payloadB64, sig] = token.split('.', 2);
        const expected = crypto.createHmac('sha256', systemCache.sessionSecret).update(payloadB64).digest('base64url');
        const a = Buffer.from(sig);
        const b = Buffer.from(expected);
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
        try {
            const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
            if (!parsed?.uid || Date.now() > Number(parsed.exp || 0)) return null;
            return String(parsed.uid);
        } catch {
            return null;
        }
    };

    const setSessionCookie = (res, userId, secure = false) => {
        const token = signToken(userId);
        const maxAge = Math.floor(SESSION_TTL_MS / 1000);
        res.setHeader('Set-Cookie', `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`);
    };

    const clearSessionCookie = (res, secure = false) => {
        res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`);
    };

    const publicAccountView = acc => ({
        userId: acc.userId,
        username: acc.username,
        displayName: acc.displayName || acc.username,
        role: acc.role || 'user',
        hasPassword: Boolean(acc.passwordHash),
        createdAt: acc.createdAt || 0,
    });

    return {
        async init() {
            await ensureReady();
        },

        async getSystemState() {
            await ensureReady();
            return {
                authMode: systemCache.authMode,
                allowRegistration: systemCache.allowRegistration,
                accountCount: accountsCache.length,
            };
        },

        /**
         * 解析当前请求绑定的已认证账号
         * - local_single 模式：优先 Cookie 指定的本地账号（支持本机多工作空间快速切换），否则默认 local_owner
         * - multi_account 模式：必须携带有效签名 Cookie，否则返回 null（强制登录隔离）
         */
        async resolveRequestUser(req) {
            await ensureReady();
            const cookies = parseCookies(req);
            const cookieUid = verifyToken(cookies[COOKIE_NAME]);
            if (cookieUid) {
                const hit = accountsCache.find(a => a.userId === cookieUid);
                if (hit) return publicAccountView(hit);
            }
            if (systemCache.authMode === 'local_single' && isLoopbackAddress(req.socket.remoteAddress)) {
                const owner = accountsCache.find(a => a.userId === DEFAULT_LOCAL_USER_ID) || accountsCache[0];
                return owner ? publicAccountView(owner) : null;
            }
            return null;
        },

        async listAccounts() {
            await ensureReady();
            return accountsCache.map(publicAccountView);
        },

        async register({ username, password, displayName = '', role = 'user', byAdmin = false }) {
            return withLock(async () => {
                await ensureReady();
                if (!byAdmin && systemCache.authMode === 'multi_account' && !systemCache.allowRegistration) {
                    const err = new Error('管理员已关闭公开注册，请联系管理员创建账号');
                    err.statusCode = 403;
                    throw err;
                }
                const cleanName = sanitizeUsername(username);
                if (cleanName.length < 2 || cleanName.length > 32) {
                    const err = new Error('用户名需为 2~32 位字母、数字、下划线或连字符');
                    err.statusCode = 400;
                    throw err;
                }
                if (accountsCache.some(a => a.username === cleanName)) {
                    const err = new Error(`用户名「${cleanName}」已被占用`);
                    err.statusCode = 409;
                    throw err;
                }
                const pwd = String(password || '');
                if (systemCache.authMode === 'multi_account' && pwd.length < 4) {
                    const err = new Error('多账号模式下密码至少需要 4 位字符');
                    err.statusCode = 400;
                    throw err;
                }
                const userId = `u_${cleanName}_${crypto.randomBytes(4).toString('hex')}`;
                const account = {
                    userId,
                    username: cleanName,
                    displayName: String(displayName || cleanName).trim().slice(0, 40),
                    role: byAdmin && role === 'admin' ? 'admin' : 'user',
                    passwordHash: pwd ? await hashPassword(pwd) : '',
                    createdAt: Date.now(),
                };
                accountsCache.push(account);
                await saveAccounts();
                return publicAccountView(account);
            });
        },

        async login({ username, password }) {
            await ensureReady();
            const cleanName = sanitizeUsername(username);
            const acc = accountsCache.find(a => a.username === cleanName);
            if (!acc) {
                const err = new Error('用户名或密码错误');
                err.statusCode = 401;
                throw err;
            }
            const { authMode, sessionSecret } = systemCache;
            const storedHash = acc.passwordHash;
            if (authMode === 'multi_account' || (storedHash && password)) {
                const verified = storedHash && await verifyPassword(password, storedHash);
                // 异步验密期间，改密或认证模式切换会使这次验证过期。
                if (!verified || acc.passwordHash !== storedHash || systemCache.sessionSecret !== sessionSecret) {
                    const err = new Error(authMode === 'multi_account' ? '用户名或密码错误' : '密码校验失败');
                    err.statusCode = 401;
                    throw err;
                }
            }
            return publicAccountView(acc);
        },

        async switchLocalAccount(userId) {
            await ensureReady();
            if (systemCache.authMode !== 'local_single') {
                const err = new Error('多账号保护模式已开启，请使用账号密码登录切换');
                err.statusCode = 403;
                throw err;
            }
            const acc = accountsCache.find(a => a.userId === userId);
            if (!acc) {
                const err = new Error('目标账号不存在');
                err.statusCode = 404;
                throw err;
            }
            return publicAccountView(acc);
        },

        async updatePassword(userId, newPassword) {
            return withLock(async () => {
                await ensureReady();
                const acc = accountsCache.find(a => a.userId === userId);
                if (!acc) {
                    const err = new Error('账号不存在');
                    err.statusCode = 404;
                    throw err;
                }
                if (String(newPassword || '').length < 4) {
                    const err = new Error('密码长度至少 4 位');
                    err.statusCode = 400;
                    throw err;
                }
                acc.passwordHash = await hashPassword(newPassword);
                await saveAccounts();
                return publicAccountView(acc);
            });
        },

        async updateSystemMode({ authMode, allowRegistration, adminPassword = '' }, actorUser) {
            return withLock(async () => {
                await ensureReady();
                if (actorUser?.role !== 'admin') {
                    const err = new Error('仅管理员账号可调整全局运行模式');
                    err.statusCode = 403;
                    throw err;
                }
                const previousMode = systemCache.authMode;
                if (authMode === 'multi_account') {
                    const adminAcc = accountsCache.find(a => a.userId === actorUser.userId);
                    if (adminAcc && !adminAcc.passwordHash) {
                        if (String(adminPassword || '').length < 4) {
                            const err = new Error('首次开启局域网/公网多账号模式，请先为管理员设置至少 4 位密码');
                            err.statusCode = 400;
                            throw err;
                        }
                        adminAcc.passwordHash = await hashPassword(adminPassword);
                        await saveAccounts();
                    }
                    systemCache.authMode = 'multi_account';
                } else if (authMode === 'local_single') {
                    systemCache.authMode = 'local_single';
                }
                if (systemCache.authMode !== previousMode) {
                    // 免密模式签发的会话不能跨到需要密码的模式。
                    systemCache.sessionSecret = crypto.randomBytes(32).toString('hex');
                }
                if (typeof allowRegistration === 'boolean') {
                    systemCache.allowRegistration = allowRegistration;
                }
                await saveSystem();
                return {
                    authMode: systemCache.authMode,
                    allowRegistration: systemCache.allowRegistration,
                    accountCount: accountsCache.length,
                };
            });
        },

        setSessionCookie,
        clearSessionCookie,
    };
}
