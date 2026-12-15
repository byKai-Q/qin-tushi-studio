/**
 * Qin图视工作室（Qin Vision Studio）全栈服务主入口
 * 零外部依赖（Node.js 20+ 原生 ESM）：
 * - 多账号鉴权与严格租户物理目录隔离（本地单账号免密 / 局域网与公网多账号登录双模切换）
 * - 分层持久化：users/<uid>/{config.json, gallery.json, media/*, presets/<id>.json, characters/<id>/chats/<id>.json}
 * - 大语言模型（OpenAI 兼容 + Gemini 原生）免 CORS 代理与 SSE 实时流式输出
 * - 兼容 st-comfy-auto 免 CORS 代理协议（ComfyUI + NovelAI + 零依赖 ZIP 解压）
 * - Qin视觉导演台多模态视觉编排代理 + HTTP Range 206 视频流式播放
 */

import http from 'node:http';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { inflateRawSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { createAuthManager, isLoopbackAddress, DEFAULT_LOCAL_USER_ID } from './server/auth.mjs';
import { createHostAccess, isLoopbackHost } from './server/host-access.mjs';
import { createStorageManager } from './server/storage.mjs';
import { fetchLlmModels, streamLlmChat } from './server/llm-proxy.mjs';
import { createLlmSessionKey, decodeAnthropicMessage, fetchAnthropicMessages, fetchGeminiContent, fetchOpenAiChat, normalizeLlmUsage, readOpenAiChat } from './server/llm-protocol.mjs';
import { redactDiagnostic } from './public/js/core/error-diagnostics.js';
import { normalizeDurationSource, normalizeGenerationDurationMs } from './public/js/core/generation-timing.js';
import { generateCloudImage, generateCloudVideo } from './server/cloud-media-proxy.mjs';
import { createOutboundPolicy, fetchUpstream as fetch, withCloudProfile } from './server/outbound-policy.mjs';
import { createWorkspaceStore } from './server/workspace-store.mjs';
import { createAgentActionStore, createAgentGlobals, handleAgentRoutes, handleMcp } from './server/agent-routes.mjs';
import { comfyPromptBase, createTelaWorkspace, submitComfyWithTela, withTelaHandoff } from './server/tela-workspace.mjs';
import { createMupixartReceiptStore } from './server/mupixart-receipts.mjs';
import { API_PREFIX as COMFY_PRIVATE_API, createComfyPrivate } from './server/comfy-private.mjs';
import {
    CLOUD_MEDIA_PROFILE_FORMAT, CUSTOM_CLOUD_MEDIA_PROTOCOL, createCloudMediaProtocolConversionPrompt, exportCloudMediaProfile,
    exportCloudMediaProtocolUrl, importCloudMediaProtocol,
} from './server/cloud-media-protocol.mjs';
import { getCustomChannelConfig, getCustomChannelModels } from './server/custom-cloud-media.mjs';
import { MUPIXART_SD55_PROTOCOL } from './public/js/core/cloud-presets.js';
import { normalizeImportedWorldBookJson, worldBookToQin, worldBookToSillyTavern } from './public/js/core/world-info.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// 版本号唯一来源是 package.json，避免横幅、文档与包信息不一致。
const APP_VERSION = (() => {
    try { return String(JSON.parse(fsSync.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || '0.0.0'); }
    catch { return '0.0.0'; }
})();

const MIME_MAP = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.avif': 'image/avif',
    '.heic': 'image/heic',
    '.bmp': 'image/bmp',
    '.ogv': 'video/ogg',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.ico': 'image/x-icon',
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
    '.mkv': 'video/x-matroska',
    '.avi': 'video/x-msvideo',
    '.woff2': 'font/woff2',
    '.txt': 'text/plain; charset=utf-8',
};

const MAX_BODY_BYTES = 256 * 1024 * 1024;
const MEDIA_UPSTREAM_LIMIT = 128 * 1024 * 1024;
const MEDIA_UPSTREAM = { timeoutMs: 300_000, maxBytes: MEDIA_UPSTREAM_LIMIT };
const isRemoteTaskId = value => typeof value === 'string' && value.length <= 512 &&
    Boolean(value.trim()) && !/[\x00-\x1f\x7f]/.test(value);

function inferImageMimeFromBuffer(filename, buf) {
    if (buf && buf.length >= 4) {
        if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
        if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
        if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46) return 'image/webp';
        if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif';
    }
    const lower = String(filename || '').toLowerCase();
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
    if (lower.endsWith('.webp')) return 'image/webp';
    if (lower.endsWith('.gif')) return 'image/gif';
    if (lower.endsWith('.mp4') || lower.endsWith('.m4v')) return 'video/mp4';
    if (lower.endsWith('.webm')) return 'video/webm';
    if (lower.endsWith('.mov')) return 'video/quicktime';
    return 'image/png';
}

function extFromMimeOrFormat(format = '', mimeType = '') {
    const f = String(format || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'mp4', 'webm', 'mov', 'mkv', 'avi'].includes(f)) {
        return f === 'jpeg' ? 'jpg' : f;
    }
    const m = String(mimeType || '').toLowerCase();
    if (m.includes('mp4')) return 'mp4';
    if (m.includes('webm')) return 'webm';
    if (m.includes('quicktime')) return 'mov';
    if (m.includes('gif')) return 'gif';
    if (m.includes('webp')) return 'webp';
    if (m.includes('jpeg') || m.includes('jpg')) return 'jpg';
    return 'png';
}

export function extractFirstImageFromZipBuffer(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('NovelAI 返回的 ZIP 数据长度异常');
    const minSearchPos = Math.max(0, buf.length - 65557);
    let eocdPos = -1;
    for (let i = buf.length - 22; i >= minSearchPos; i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) {
            eocdPos = i;
            break;
        }
    }
    const entries = [];
    if (eocdPos >= 0) {
        const totalEntries = buf.readUInt16LE(eocdPos + 10);
        const cdOffset = buf.readUInt32LE(eocdPos + 16);
        let pos = cdOffset;
        for (let idx = 0; idx < totalEntries && pos + 46 <= buf.length; idx++) {
            if (buf.readUInt32LE(pos) !== 0x02014b50) break;
            const compressionMethod = buf.readUInt16LE(pos + 10);
            const compressedSize = buf.readUInt32LE(pos + 20);
            const nameLen = buf.readUInt16LE(pos + 28);
            const extraLen = buf.readUInt16LE(pos + 30);
            const commentLen = buf.readUInt16LE(pos + 32);
            const localHeaderOffset = buf.readUInt32LE(pos + 42);
            const filename = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
            entries.push({ filename, compressionMethod, compressedSize, localHeaderOffset });
            pos += 46 + nameLen + extraLen + commentLen;
        }
    } else if (buf.readUInt32LE(0) === 0x04034b50) {
        const compressionMethod = buf.readUInt16LE(8);
        const compressedSize = buf.readUInt32LE(18);
        const nameLen = buf.readUInt16LE(26);
        const filename = buf.subarray(30, 30 + nameLen).toString('utf8');
        entries.push({ filename, compressionMethod, compressedSize, localHeaderOffset: 0 });
    }
    const imageEntry =
        entries.find(e => /\.(png|webp|jpe?g)$/i.test(e.filename)) ||
        entries.find(e => e.filename && !e.filename.endsWith('/'));
    if (!imageEntry) throw new Error('NovelAI ZIP 包内未检测到图片文件');
    const lh = imageEntry.localHeaderOffset;
    if (lh + 30 > buf.length || buf.readUInt32LE(lh) !== 0x04034b50) throw new Error('NovelAI ZIP 文件头损坏');
    const dataStart = lh + 30 + buf.readUInt16LE(lh + 26) + buf.readUInt16LE(lh + 28);
    const dataEnd = dataStart + imageEntry.compressedSize;
    if (dataEnd > buf.length) throw new Error('NovelAI ZIP 数据越界');
    const compressed = buf.subarray(dataStart, dataEnd);
    let imageBuf;
    if (imageEntry.compressionMethod === 0) imageBuf = Buffer.from(compressed);
    else if (imageEntry.compressionMethod === 8) imageBuf = inflateRawSync(compressed, { maxOutputLength: MEDIA_UPSTREAM_LIMIT });
    else throw new Error(`不支持的 ZIP 压缩方式：${imageEntry.compressionMethod}`);
    return {
        filename: imageEntry.filename || `novelai_${Date.now()}.png`,
        mimeType: inferImageMimeFromBuffer(imageEntry.filename, imageBuf),
        buffer: imageBuf,
    };
}

function getLanAddresses(port) {
    const nets = os.networkInterfaces();
    const urls = [];
    for (const iface of Object.values(nets)) {
        if (!Array.isArray(iface)) continue;
        for (const addr of iface) {
            if (addr.family === 'IPv4' && !addr.internal) urls.push(`http://${addr.address}:${port}`);
        }
    }
    return urls;
}

function readRequestBody(req, maxBytes = MAX_BODY_BYTES) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        req.on('data', chunk => {
            total += chunk.length;
            if (total > maxBytes) {
                reject(new Error(`请求体超出上限 (${Math.round(maxBytes / 1024 / 1024)}MB)`));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

async function readJsonBody(req) {
    const buf = await readRequestBody(req);
    if (!buf || buf.length === 0) return {};
    try {
        return JSON.parse(buf.toString('utf8'));
    } catch {
        const e = new Error('JSON 请求体格式无效');
        e.statusCode = 400;
        throw e;
    }
}

function sendJson(res, statusCode, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
}

async function serveStaticFile(req, res, filePath, cacheControl = 'no-cache', mimeType) {
    let stat;
    try {
        stat = await fs.stat(filePath);
        if (!stat.isFile()) return false;
    } catch {
        return false;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = mimeType || MIME_MAP[ext] || 'application/octet-stream';
    const rangeHeader = req.headers.range;

    if (rangeHeader && stat.size > 0) {
        const match = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim());
        if (match) {
            let start = match[1] ? parseInt(match[1], 10) : 0;
            let end = match[2] ? parseInt(match[2], 10) : stat.size - 1;
            if (Number.isNaN(start)) start = 0;
            if (Number.isNaN(end) || end >= stat.size) end = stat.size - 1;
            if (start > end || start >= stat.size) {
                res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
                res.end();
                return true;
            }
            res.writeHead(206, {
                'Content-Range': `bytes ${start}-${end}/${stat.size}`,
                'Accept-Ranges': 'bytes',
                'Content-Length': end - start + 1,
                'Content-Type': contentType,
                'Cache-Control': cacheControl,
            });
            if (req.method === 'HEAD') {
                res.end();
                return true;
            }
            fsSync.createReadStream(filePath, { start, end }).pipe(res);
            return true;
        }
    }

    res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': stat.size,
        'Accept-Ranges': 'bytes',
        'Cache-Control': cacheControl,
    });
    if (req.method === 'HEAD') {
        res.end();
        return true;
    }
    fsSync.createReadStream(filePath).pipe(res);
    return true;
}

export function createStudioServer(options = {}) {
    const publicDir = path.resolve(options.publicDir || path.join(__dirname, 'public'));
    const dataDir = path.resolve(options.dataDir || path.join(__dirname, 'data'));
    const originValue = options.publicOrigin ?? process.env.STUDIO_PUBLIC_ORIGIN;
    const publicOrigin = originValue ? new URL(originValue).origin : '';
    if (originValue && !/^https?:\/\//.test(publicOrigin)) throw new Error('STUDIO_PUBLIC_ORIGIN 必须是 HTTP(S) 来源');
    const requireMultiAccount = Boolean(options.requireMultiAccount || publicOrigin);
    const hostAccess = createHostAccess({ publicOrigin, hostAdminCidrs: options.hostAdminCidrs ?? process.env.STUDIO_HOST_ADMIN_CIDRS });

    const auth = createAuthManager(dataDir);
    const storage = createStorageManager(dataDir);
    const mupixartReceipts = createMupixartReceiptStore(dataDir);
    const channelReceipts = { image: createMupixartReceiptStore(dataDir, 'image'), video: createMupixartReceiptStore(dataDir, 'video') };
    async function getSavedCloudProfile(uid, kind, id) {
        if (!['image', 'video'].includes(kind) || typeof id !== 'string' || !id || id.length > 128) return null;
        const cfg = await storage.getConfig(uid);
        const profiles = cfg?.cloud?.[kind === 'image' ? 'imageProfiles' : 'videoProfiles'];
        return Array.isArray(profiles) ? profiles.find(profile => profile?.id === id) || null : null;
    }
    const withOutboundPolicy = createOutboundPolicy(options.upstreamOrigins);
    const workspace = createWorkspaceStore(storage);
    const agentGlobals = createAgentGlobals(dataDir, withOutboundPolicy);
    const agentActions = createAgentActionStore(storage);
    const requireHostAdmin = action => req => {
        if (req.user?.role !== 'admin' || !req.studioHostAdmin) {
            throw Object.assign(new Error(`请通过工作室主机直连并使用管理员账号${action}`), { statusCode: 403 });
        }
    };
    const tela = createTelaWorkspace({
        dataDir, storage, readJsonBody, sendJson, serveStaticFile,
        frontendEnabled: Boolean(options.telaFrontendPort),
        frontendDefaultPort: options.telaFrontendPort,
        authority: requireHostAdmin('配置 Tela 执行环境'),
    });
    const comfyPrivate = createComfyPrivate({
        dataDir, readJsonBody, sendJson, authority: requireHostAdmin('管理 ComfyUI 隐私实例'), openSsh: options.openSsh,
        // 隐私实例的本机转发地址只在运行期间加入出站白名单，停止后立即撤销。
        allowOrigin(origin) {
            if (withOutboundPolicy.allowed.has(origin)) return () => {};
            withOutboundPolicy.allowed.add(origin);
            return () => withOutboundPolicy.allowed.delete(origin);
        },
    });
    const bootReady = Promise.all([auth.init(), storage.init(), agentGlobals.init()]).then(async () => {
        if (requireMultiAccount && (await auth.getSystemState()).authMode !== 'multi_account') {
            // 容器/云服务器全新部署时无法先在本机开启多账号：允许用环境变量在首次启动时设置管理员密码。
            const bootstrapPassword = String(options.bootstrapAdminPassword ?? process.env.STUDIO_ADMIN_PASSWORD ?? '');
            if (!bootstrapPassword) {
                throw new Error('对外监听前必须先在本机启用多账号认证；全新部署可设置环境变量 STUDIO_ADMIN_PASSWORD（至少 8 位）自动初始化');
            }
            if (bootstrapPassword.length < 8) throw new Error('STUDIO_ADMIN_PASSWORD 至少需要 8 位');
            await auth.updateSystemMode({ authMode: 'multi_account', adminPassword: bootstrapPassword, allowRegistration: false },
                { role: 'admin', userId: DEFAULT_LOCAL_USER_ID });
        }
    });
    bootReady.catch(() => { }); // CLI 启动及请求处理处分别等待并报告初始化错误。

    const server = http.createServer((req, res) => withOutboundPolicy(() => withTelaHandoff(
        (base, operation) => tela.handoff(base, operation, req.user?.userId), async () => {
        if (!req.telaFrontend) res.once('finish', () => {
            // 排空期间，请求刚结束时连接才会从活跃变为空闲。
            if (!server.listening) server.closeIdleConnections?.();
        });
        try {
            await bootReady;
            const protocol = req.socket.encrypted ? 'https:' : 'http:';
            let requestOrigin;
            let pathname;
            try {
                const host = String(req.headers.host || '');
                if (!host || /[\s\\/@?#]/.test(host)) throw new Error('无效的 Host');
                requestOrigin = new URL(`${protocol}//${host}`);
                if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) {
                    throw new Error('无效的请求路径');
                }
                pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
                if (pathname.includes('\0')) throw new Error('无效的请求路径');
            } catch {
                return sendJson(res, 400, { error: '无效的请求 URL' });
            }
            const method = (req.method || 'GET').toUpperCase();
            const lanEnabled = requireMultiAccount || !isLoopbackAddress(server.address()?.address);
            const sysMode = (await auth.getSystemState()).authMode;
            const access = hostAccess(req, requestOrigin.hostname);
            if (sysMode === 'local_single' && (!access.local || lanEnabled)) {
                return sendJson(res, 403, { error: '免密模式仅允许本机直连' });
            }
            req.studioHostAdmin = access.local || (sysMode === 'multi_account' && access.trustedPeer);
            const browserOrigin = (req.telaFrontend ? '' : publicOrigin) || requestOrigin.origin;
            const secureCookies = browserOrigin.startsWith('https:');
            if (pathname.startsWith('/api/') || pathname.startsWith('/media/')) {
                if ((req.headers.origin && req.headers.origin !== browserOrigin) || req.headers['sec-fetch-site'] === 'cross-site') {
                    return sendJson(res, 403, { error: '不允许跨站访问工作室接口' });
                }
            }
            if (method === 'OPTIONS') {
                res.writeHead(204);
                res.end();
                return;
            }
            // =========================================================================
            // 0. 多账号鉴权与系统模式路由 (/api/auth/*)
            // =========================================================================
            if (pathname === '/api/auth/me' && method === 'GET') {
                const [sys, user, accounts] = await Promise.all([
                    auth.getSystemState(),
                    auth.resolveRequestUser(req),
                    auth.listAccounts(),
                ]);
                return sendJson(res, 200, {
                    ok: true,
                    authenticated: Boolean(user),
                    user,
                    system: sys,
                    // 本地单账号模式或管理员可查看账号列表
                    accounts: sys.authMode === 'local_single' || user?.role === 'admin' ? accounts : [],
                });
            }

            if (pathname === '/api/auth/login' && method === 'POST') {
                const body = await readJsonBody(req);
                const user = await auth.login(body);
                await storage.ensureUser(user.userId);
                auth.setSessionCookie(res, user.userId, secureCookies);
                return sendJson(res, 200, { ok: true, user });
            }

            if (pathname === '/api/auth/register' && method === 'POST') {
                const body = await readJsonBody(req);
                const actor = await auth.resolveRequestUser(req);
                const user = await auth.register({
                    ...body,
                    byAdmin: actor?.role === 'admin' && Boolean(body?.asAdminCreate),
                });
                await storage.ensureUser(user.userId);
                if (!body?.asAdminCreate) {
                    auth.setSessionCookie(res, user.userId, secureCookies);
                }
                return sendJson(res, 200, { ok: true, user });
            }

            if (pathname === '/api/auth/logout' && method === 'POST') {
                auth.clearSessionCookie(res, secureCookies);
                return sendJson(res, 200, { ok: true });
            }

            if (pathname === '/api/auth/switch-local' && method === 'POST') {
                const { userId } = await readJsonBody(req);
                const user = await auth.switchLocalAccount(userId);
                await storage.ensureUser(user.userId);
                auth.setSessionCookie(res, user.userId, secureCookies);
                return sendJson(res, 200, { ok: true, user });
            }

            if (pathname === '/api/auth/password' && method === 'POST') {
                const actor = await auth.resolveRequestUser(req);
                if (!actor) return sendJson(res, 401, { error: '请先登录' });
                const { newPassword, targetUserId } = await readJsonBody(req);
                const uid = targetUserId && actor.role === 'admin' ? targetUserId : actor.userId;
                const user = await auth.updatePassword(uid, newPassword);
                return sendJson(res, 200, { ok: true, user });
            }

            if (pathname === '/api/auth/system-mode' && method === 'PUT') {
                const actor = await auth.resolveRequestUser(req);
                if (!actor) return sendJson(res, 401, { error: '请先登录' });
                const body = await readJsonBody(req);
                if (body.authMode === 'local_single' && (lanEnabled || !access.local)) {
                    return sendJson(res, 403, { error: '对外监听期间不能切回免密模式' });
                }
                const sys = await auth.updateSystemMode(body, actor);
                // 切换为多账号模式时自动为当前管理员签发有效 Session Cookie 防止自己被踢出
                auth.setSessionCookie(res, actor.userId, secureCookies);
                return sendJson(res, 200, { ok: true, system: sys });
            }

            // =========================================================================
            // 1. 兼容伴侣服务端插件路由 (/api/plugins/st-comfy-auto/*)
            // =========================================================================
            if (pathname === '/api/plugins/st-comfy-auto/ping' && method === 'GET') {
                return sendJson(res, 200, {
                    ok: true,
                    plugin: 'qin-tushi-studio',
                    novelaiProxy: true,
                    studioMode: true,
                });
            }

            // MCP 服务端点：外部 AI（Claude Code / Desktop / Cursor）凭令牌调用同一套 ComfyUI 工具
            if (pathname === '/api/mcp') {
                req.setTimeout(0);
                res.setTimeout(0);
                await handleMcp({ req, res, method, storage, ws: workspace, globals: agentGlobals, actions: agentActions, appVersion: APP_VERSION, readJsonBody, sendJson });
                return;
            }

            if (pathname.startsWith('/api/plugins/st-comfy-auto/') || pathname.startsWith('/api/studio/')) {
                const user = await auth.resolveRequestUser(req);
                if (!user) {
                    return sendJson(res, 401, { error: '当前处于多账号保护模式，请先登录账号', needAuth: true });
                }
                const workspace = req.headers['x-studio-workspace'];
                if (workspace !== undefined && workspace !== user.userId) {
                    return sendJson(res, 409, { error: '浏览器账号已切换，已阻止旧工作区访问；请重新加载页面' });
                }
                req.user = user;
            }

            if (pathname === '/api/plugins/st-comfy-auto/proxy') {
                req.setTimeout(0);
                res.setTimeout(0);
                const targetHeader = req.headers['x-comfy-target'];
                const targetUrlStr = Array.isArray(targetHeader) ? targetHeader[0] : targetHeader;
                if (!targetUrlStr) return sendJson(res, 400, { error: '缺少 x-comfy-target 请求头' });
                let parsedUrl;
                try {
                    parsedUrl = new URL(targetUrlStr);
                } catch {
                    return sendJson(res, 400, { error: '无效的目标 ComfyUI URL' });
                }
                if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
                    return sendJson(res, 400, { error: '仅支持 http 或 https 协议' });
                }
                const forwardHeaders = {};
                if (req.headers['content-type']) forwardHeaders['content-type'] = req.headers['content-type'];
                let body;
                if (method !== 'GET' && method !== 'HEAD') {
                    const rawBody = await readRequestBody(req);
                    if (rawBody.length > 0) {
                        body = rawBody;
                        if (!forwardHeaders['content-type']) forwardHeaders['content-type'] = 'application/json';
                    }
                }
                try {
                    const limit = /\/view\/?$/.test(parsedUrl.pathname) ? MEDIA_UPSTREAM : undefined;
                    const forward = () => fetch(parsedUrl, { method, headers: forwardHeaders, body }, limit);
                    const promptBase = method === 'POST' && comfyPromptBase(parsedUrl);
                    const upstream = promptBase ? await submitComfyWithTela(promptBase, forward) : await forward();
                    const respBuf = Buffer.from(await upstream.arrayBuffer());
                    const headers = { 'Content-Length': respBuf.length, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' };
                    const ct = upstream.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
                    headers['Content-Type'] = /^(application\/(json|octet-stream)|text\/plain|image\/(png|jpeg|gif|webp)|video\/(mp4|webm|quicktime))$/.test(ct || '') ? ct : 'application/octet-stream';
                    res.writeHead(upstream.status, headers);
                    res.end(respBuf);
                } catch (err) {
                    sendJson(res, err?.statusCode || 502, { error: `ComfyUI (${parsedUrl.origin}): ${err?.message || err}` });
                }
                return;
            }

            if (pathname === '/api/plugins/st-comfy-auto/upload-image' && method === 'POST') {
                const { targetUrl, filename, subfolder = '', overwrite = true, base64, mimeType = 'image/png' } =
                    await readJsonBody(req);
                if (!targetUrl || !base64 || !filename) {
                    return sendJson(res, 400, { error: '缺少 targetUrl、filename 或 base64 参数' });
                }
                let parsedUrl;
                try {
                    parsedUrl = new URL(`${String(targetUrl).replace(/\/+$/, '')}/upload/image`);
                } catch {
                    return sendJson(res, 400, { error: '无效的目标 ComfyUI URL' });
                }
                try {
                    const rawBase64 = String(base64).includes(',') ? String(base64).split(',')[1] : String(base64);
                    const buffer = Buffer.from(rawBase64, 'base64');
                    const form = new FormData();
                    form.append('image', new Blob([buffer], { type: mimeType || 'image/png' }), String(filename));
                    form.append('type', 'input');
                    if (subfolder) form.append('subfolder', String(subfolder));
                    form.append('overwrite', overwrite ? 'true' : 'false');
                    const upstream = await fetch(parsedUrl.toString(), { method: 'POST', body: form });
                    const text = await upstream.text();
                    res.writeHead(upstream.status, {
                        'Content-Type': 'text/plain; charset=utf-8',
                        'X-Content-Type-Options': 'nosniff',
                    });
                    res.end(text);
                } catch (err) {
                    sendJson(res, err?.statusCode || 502, {
                        error: `上传参考图失败 (${parsedUrl.origin}): ${redactDiagnostic(err?.message || err)}`,
                    });
                }
                return;
            }

            if (pathname === '/api/plugins/st-comfy-auto/novelai/status' && method === 'POST') {
                const { apiKey, subscriptionUrl = 'https://api.novelai.net/user/subscription' } =
                    await readJsonBody(req);
                const cleanKey = String(apiKey || '').trim();
                if (!cleanKey) return sendJson(res, 400, { error: '缺少 NovelAI API Key' });
                try {
                    const upstream = await fetch(String(subscriptionUrl || 'https://api.novelai.net/user/subscription'), {
                        method: 'GET',
                        headers: { Authorization: `Bearer ${cleanKey}` },
                    });
                    const text = await upstream.text();
                    res.writeHead(upstream.status, {
                        'Content-Type': 'text/plain; charset=utf-8',
                        'X-Content-Type-Options': 'nosniff',
                        'Cache-Control': 'no-store',
                    });
                    res.end(text);
                } catch (err) {
                    sendJson(res, err?.statusCode || 502, { error: `连接 NovelAI 失败: ${err?.message || err}` });
                }
                return;
            }

            if (pathname === '/api/plugins/st-comfy-auto/novelai/generate' && method === 'POST') {
                req.setTimeout(0);
                res.setTimeout(0);
                const { apiUrl = 'https://image.novelai.net/ai/generate-image', apiKey, payload } =
                    await readJsonBody(req);
                const cleanKey = String(apiKey || '').trim();
                if (!cleanKey) return sendJson(res, 400, { error: '缺少 NovelAI API Key' });
                if (!payload || typeof payload !== 'object') return sendJson(res, 400, { error: '缺少 payload' });
                const startedAt = Date.now();
                try {
                    const upstream = await fetch(String(apiUrl || 'https://image.novelai.net/ai/generate-image'), {
                        method: 'POST',
                        headers: { Authorization: `Bearer ${cleanKey}`, 'Content-Type': 'application/json' },
                        body: JSON.stringify(payload),
                    }, MEDIA_UPSTREAM);
                    if (!upstream.ok) {
                        const errText = await upstream.text().catch(() => '');
                        res.writeHead(upstream.status, {
                            'Content-Type': 'text/plain; charset=utf-8',
                            'X-Content-Type-Options': 'nosniff',
                            'Cache-Control': 'no-store',
                        });
                        return res.end(errText || upstream.statusText);
                    }
                    const durationMs = Math.max(1, Date.now() - startedAt);
                    const contentType = String(upstream.headers.get('content-type') || '').toLowerCase();
                    const rawBuf = Buffer.from(await upstream.arrayBuffer());
                    if (rawBuf.length >= 4 && rawBuf[0] === 0x50 && rawBuf[1] === 0x4b && (rawBuf[2] === 0x03 || rawBuf[2] === 0x05)) {
                        const extracted = extractFirstImageFromZipBuffer(rawBuf);
                        return sendJson(res, 200, {
                            ok: true,
                            filename: extracted.filename,
                            mimeType: extracted.mimeType,
                            base64: extracted.buffer.toString('base64'),
                            durationMs,
                        });
                    }
                    if (contentType.includes('application/json')) {
                        const parsed = JSON.parse(rawBuf.toString('utf8'));
                        const rawB64 = parsed?.image || parsed?.base64 || parsed?.data?.[0]?.b64_json || '';
                        if (!rawB64) return sendJson(res, 502, { error: '反代未返回图片 base64' });
                        const cleanB64 = String(rawB64).includes(',') ? String(rawB64).split(',')[1] : String(rawB64);
                        return sendJson(res, 200, {
                            ok: true,
                            filename: `novelai_${Date.now()}.png`,
                            mimeType: 'image/png',
                            base64: cleanB64,
                            durationMs,
                        });
                    }
                    const mimeType = inferImageMimeFromBuffer('', rawBuf);
                    const ext = mimeType.includes('jpeg') ? 'jpg' : mimeType.includes('webp') ? 'webp' : 'png';
                    return sendJson(res, 200, {
                        ok: true,
                        filename: `novelai_${Date.now()}.${ext}`,
                        mimeType,
                        base64: rawBuf.toString('base64'),
                        durationMs,
                    });
                } catch (err) {
                    sendJson(res, err?.statusCode || 502, { error: `调用 NovelAI 失败: ${err?.message || err}` });
                }
                return;
            }

            // =========================================================================
            // 2. Qin图视工作室多租户隔离 API (/api/studio/*)
            // =========================================================================
            const uid = req.user?.userId;

            // AI 伙伴 / 节点工坊 / 技能包 / 本地工作流库 / 运行记录
            if (pathname === '/api/studio/tela' || pathname.startsWith('/api/studio/tela/')) {
                return await tela.routes(req, res, pathname, method, uid);
            }
            if (pathname === COMFY_PRIVATE_API || pathname.startsWith(`${COMFY_PRIVATE_API}/`)) {
                return await comfyPrivate.routes(req, res, pathname, method);
            }

            if (pathname.startsWith('/api/studio/agent') || pathname.startsWith('/api/studio/comfy/')) {
                const handled = await handleAgentRoutes({
                    req, res, pathname, method, uid, user: req.user, storage, ws: workspace, globals: agentGlobals, actions: agentActions,
                    readJsonBody, sendJson, canAdmin: req.user?.role === 'admin' || sysMode === 'local_single',
                });
                if (handled) return;
            }

            if (pathname === '/api/studio/health' && method === 'GET') {
                const port = server.address()?.port || Number(process.env.PORT) || 3888;
                const [gallery, disk] = await Promise.all([storage.getGallery(uid), storage.getDiskUsage(uid)]);
                return sendJson(res, 200, {
                    ok: true,
                    app: 'Qin图视工作室',
                    version: APP_VERSION,
                    port,
                    user: req.user,
                    lanUrls: lanEnabled ? getLanAddresses(port) : [],
                    stats: {
                        totalItems: gallery.length,
                        imageCount: gallery.filter(x => x.mediaType !== 'video').length,
                        videoCount: gallery.filter(x => x.mediaType === 'video').length,
                        fileCount: disk.fileCount,
                        totalBytes: disk.totalBytes,
                    },
                });
            }

            if (pathname === '/api/studio/config' && method === 'GET') {
                const cfg = await storage.getConfig(uid);
                return sendJson(res, 200, { ok: true, config: cfg });
            }

            if (pathname === '/api/studio/config' && method === 'PUT') {
                const body = await readJsonBody(req);
                const cfg = body?.config && typeof body.config === 'object' ? body.config : body;
                for (const kind of ['image', 'video']) {
                    const profiles = cfg?.cloud?.[`${kind}Profiles`];
                    if (!Array.isArray(profiles)) continue;
                    for (const profile of profiles) {
                        if (profile?.protocol === CUSTOM_CLOUD_MEDIA_PROTOCOL) profile.protocolConfig = getCustomChannelConfig(profile, kind);
                    }
                }
                const savedAt = await storage.saveConfig(uid, cfg);
                return sendJson(res, 200, { ok: true, savedAt });
            }

            if (pathname === '/api/studio/gallery' && method === 'GET') {
                const [items, disk] = await Promise.all([storage.getGallery(uid), storage.getDiskUsage(uid)]);
                return sendJson(res, 200, { ok: true, items, disk });
            }

            if (pathname === '/api/studio/media' && method === 'POST') {
                const body = await readJsonBody(req);
                let rawB64 = String(body?.base64 || '');
                let detectedMime = String(body?.mimeType || '');
                if (!rawB64 && typeof body?.dataUrl === 'string' && body.dataUrl.includes(',')) {
                    const [header, payload] = body.dataUrl.split(',', 2);
                    rawB64 = payload || '';
                    const m = /^data:([^;]+);/i.exec(header);
                    if (m && !detectedMime) detectedMime = m[1];
                }
                if (!rawB64) return sendJson(res, 400, { error: '缺少媒体内容 base64 或 dataUrl' });
                const buf = Buffer.from(rawB64, 'base64');
                let ext = extFromMimeOrFormat(body.format, detectedMime || inferImageMimeFromBuffer('', buf));
                if (body.isStoryboardReference === true) {
                    if (buf.length > 20 * 1024 * 1024) return sendJson(res, 413, { error: '单张分镜参考图不能超过 20 MB' });
                    if (buf.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) ext = 'png';
                    else if (buf.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) ext = 'jpg';
                    else if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') ext = 'webp';
                    else return sendJson(res, 415, { error: '分镜参考图支持 PNG、JPEG 和 WebP' });
                }
                const item = await storage.saveMedia(uid, {
                    buffer: buf,
                    ext,
                    meta: {
                        isAvatar: Boolean(body.isAvatar),
                        ...(body.isStoryboardReference === true ? { isStoryboardReference: true } : {}),
                        mediaType: body.isStoryboardReference !== true && body.mediaType === 'video' ? 'video' : 'image',
                        format: ext,
                        prompt: String(body.prompt || ''),
                        fullPositivePrompt: String(body.fullPositivePrompt || ''),
                        fullNegativePrompt: String(body.fullNegativePrompt || ''),
                        engine: String(body.engine || 'comfyui'),
                        modelLabel: String(body.modelLabel || ''),
                        workflowLabel: String(body.workflowLabel || ''),
                        seed: body.seed ?? null,
                        width: Number(body.width) || 0,
                        height: Number(body.height) || 0,
                        durationMs: normalizeGenerationDurationMs(body.durationMs),
                        ...(normalizeDurationSource(body.durationSource) ? { durationSource: normalizeDurationSource(body.durationSource) } : {}),
                        ...(typeof body.comfyPromptId === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(body.comfyPromptId) ? { comfyPromptId: body.comfyPromptId } : {}),
                        frameCount: body.frameCount ?? null,
                        fps: body.fps ?? null,
                        sourceImageUrl: String(body.sourceImageUrl || ''),
                        sourceItemId: String(body.sourceItemId || ''),
                        tags: Array.isArray(body.tags) ? body.tags.map(String).filter(Boolean) : [],
                        note: String(body.note || ''),
                        favorite: Boolean(body.favorite),
                    },
                });
                return sendJson(res, 200, { ok: true, item });
            }

            if (pathname === '/api/studio/media/batch-delete' && method === 'POST') {
                const body = await readJsonBody(req);
                const deletedCount = await storage.batchDeleteMedia(uid, body);
                return sendJson(res, 200, { ok: true, deletedCount });
            }

            if (pathname === '/api/studio/media/cleanup-orphans' && method === 'POST') {
                const result = await storage.cleanupOrphans(uid);
                return sendJson(res, 200, { ok: true, ...result });
            }

            const posterRoute = /^\/api\/studio\/media\/([^/]+)\/poster$/.exec(pathname);
            if (posterRoute && method === 'PUT') {
                const body = await readJsonBody(req);
                const match = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(body?.dataUrl || ''));
                const buf = match ? Buffer.from(match[1], 'base64') : null;
                if (!buf || buf.length < 100 || !buf.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) {
                    return sendJson(res, 415, { error: '封面只接受 JPEG 图片' });
                }
                // 封面最多 768px 的 JPEG，几十到一两百 KB；卡 2MB，免得被当成任意大文件的上传口
                if (buf.length > 2 * 1024 * 1024) return sendJson(res, 413, { error: '封面图太大' });
                let posterId = '';
                try { posterId = decodeURIComponent(posterRoute[1]); } catch { /* 非法编码当作找不到 */ }
                const updated = posterId ? await storage.saveMediaPoster(uid, posterId, buf) : null;
                if (!updated) return sendJson(res, 404, { error: '未找到指定作品' });
                return sendJson(res, 200, { ok: true, item: updated });
            }

            if (pathname.startsWith('/api/studio/media/') && method === 'PATCH') {
                const id = pathname.slice('/api/studio/media/'.length);
                const updated = await storage.patchMedia(uid, id, await readJsonBody(req));
                if (!updated) return sendJson(res, 404, { error: '未找到指定作品' });
                return sendJson(res, 200, { ok: true, item: updated });
            }

            if (pathname.startsWith('/api/studio/media/') && method === 'DELETE') {
                const id = pathname.slice('/api/studio/media/'.length);
                const removed = await storage.deleteMedia(uid, id);
                if (!removed) return sendJson(res, 404, { error: '未找到指定作品' });
                return sendJson(res, 200, { ok: true, removedId: id });
            }

            // =========================================================================
            // 3. RP 剧本分镜预设 / 角色卡 / 独立聊天记录 & LLM 流式路由 (/api/studio/rp/* & /llm/*)
            // =========================================================================
            if (pathname === '/api/studio/rp/presets' && method === 'GET') {
                const presets = await storage.listPresets(uid);
                return sendJson(res, 200, { ok: true, presets });
            }
            if (pathname === '/api/studio/themes' && method === 'GET') {
                const themes = await storage.listThemes(uid);
                return sendJson(res, 200, { ok: true, themes });
            }
            if (pathname === '/api/studio/themes' && method === 'POST') {
                const saved = await storage.saveTheme(uid, await readJsonBody(req));
                return sendJson(res, 200, { ok: true, theme: saved });
            }
            if (pathname.startsWith('/api/studio/themes/') && method === 'DELETE') {
                const tid = pathname.slice('/api/studio/themes/'.length);
                await storage.deleteTheme(uid, tid);
                return sendJson(res, 200, { ok: true, deletedId: tid });
            }
            if (pathname === '/api/studio/rp/presets' && method === 'POST') {
                const saved = await storage.savePreset(uid, await readJsonBody(req));
                return sendJson(res, 200, { ok: true, preset: saved });
            }
            if (pathname.startsWith('/api/studio/rp/presets/') && method === 'DELETE') {
                const pid = pathname.slice('/api/studio/rp/presets/'.length);
                await storage.deletePreset(uid, pid);
                return sendJson(res, 200, { ok: true, deletedId: pid });
            }

            // 世界书（Lorebook）：按账号隔离的 CRUD + 导入 + 导出（SillyTavern / Qin 两种格式）
            const worldBookRoute = /^\/api\/studio\/rp\/worldbooks(?:\/([^/]+?))?(\/export)?$/.exec(pathname);
            if (worldBookRoute) {
                const [, bookId, exportSuffix] = worldBookRoute;
                if (!bookId && method === 'GET') {
                    return sendJson(res, 200, { ok: true, books: await storage.listWorldBooks(uid) });
                }
                if (!bookId && method === 'POST') {
                    return sendJson(res, 200, { ok: true, book: await storage.saveWorldBook(uid, await readJsonBody(req)) });
                }
                if (bookId === 'import' && !exportSuffix && method === 'POST') {
                    const body = await readJsonBody(req);
                    let imported;
                    try { imported = normalizeImportedWorldBookJson(body?.data, String(body?.name || '导入的世界书')); }
                    catch (error) { throw Object.assign(error, { statusCode: 400 }); }
                    // 导入永远生成新 id，不会覆盖已有世界书。
                    return sendJson(res, 200, { ok: true, book: await storage.saveWorldBook(uid, { ...imported, id: '' }) });
                }
                if (bookId && !exportSuffix && method === 'GET') {
                    const book = await storage.getWorldBook(uid, bookId);
                    if (!book) return sendJson(res, 404, { error: '世界书不存在' });
                    return sendJson(res, 200, { ok: true, book });
                }
                if (bookId && exportSuffix && method === 'GET') {
                    const book = await storage.getWorldBook(uid, bookId);
                    if (!book) return sendJson(res, 404, { error: '世界书不存在' });
                    const format = new URL(req.url, 'http://localhost').searchParams.get('format') === 'qin' ? 'qin' : 'st';
                    const body = JSON.stringify(format === 'qin' ? worldBookToQin(book) : worldBookToSillyTavern(book), null, 2);
                    res.writeHead(200, {
                        'Content-Type': 'application/json; charset=utf-8',
                        'Content-Disposition': `attachment; filename="worldbook-${bookId}.${format === 'qin' ? 'qin-worldbook' : 'st'}.json"`,
                        'Cache-Control': 'no-store',
                        'Content-Length': Buffer.byteLength(body),
                    });
                    return res.end(body);
                }
                if (bookId && !exportSuffix && method === 'DELETE') {
                    await storage.deleteWorldBook(uid, bookId);
                    return sendJson(res, 200, { ok: true, deletedId: bookId });
                }
            }

            if (pathname === '/api/studio/rp/characters' && method === 'GET') {
                const characters = await storage.listCharacters(uid);
                return sendJson(res, 200, { ok: true, characters });
            }
            if (pathname === '/api/studio/rp/characters' && method === 'POST') {
                const saved = await storage.saveCharacter(uid, await readJsonBody(req));
                return sendJson(res, 200, { ok: true, character: saved });
            }

            const mediaHistoryMatch = /^\/api\/studio\/rp\/characters\/([^/]+)\/chats\/([^/]+)\/media-history$/.exec(pathname);
            if (mediaHistoryMatch && method === 'POST') {
                const patch = await readJsonBody(req) || {};
                const { messageId, cardKey, kind, itemId, sourceItemId, lastFrameItemId, lastFrameCardKey, prompts, editedAt } = patch;
                const suffix = typeof messageId === 'string' && typeof cardKey === 'string' && cardKey.startsWith(`${messageId}:`)
                    ? cardKey.slice(messageId.length + 1) : '';
                if (!messageId || !/^(0|[1-9]\d*):(0|[1-9]\d*)$/.test(suffix) || !['image', 'video', 'prompts', 'select-image', 'select-video'].includes(kind)) {
                    return sendJson(res, 400, { error: '无效的候选分镜或修改类型' });
                }
                if (kind === 'prompts') {
                    const fields = prompts && typeof prompts === 'object' ? Object.entries(prompts) : [];
                    if (!Number.isSafeInteger(editedAt) || editedAt <= 0 || !fields.length || fields.some(([k, v]) => !['imagePrompt', 'videoPrompt'].includes(k) || typeof v !== 'string')) {
                        return sendJson(res, 400, { error: '分镜提示词字段或修改时间无效' });
                    }
                } else if (typeof itemId !== 'string' || !itemId || (kind === 'video' && typeof sourceItemId !== 'string')) {
                    return sendJson(res, 400, { error: '缺少分镜素材标识或首帧字段' });
                }
                if (lastFrameItemId != null || lastFrameCardKey != null) {
                    const framePrefix = `${messageId}:${suffix.split(':')[0]}:`;
                    if (kind !== 'video' || typeof lastFrameItemId !== 'string' || !lastFrameItemId ||
                        typeof lastFrameCardKey !== 'string' || !lastFrameCardKey.startsWith(framePrefix) ||
                        !/^(0|[1-9]\d*)$/.test(lastFrameCardKey.slice(framePrefix.length)) || lastFrameCardKey === cardKey) {
                        return sendJson(res, 400, { error: '尾帧必须来自同一分镜候选中的另一张图卡' });
                    }
                }
                const result = await storage.patchChatMediaHistory(uid, mediaHistoryMatch[1], mediaHistoryMatch[2], patch);
                if (!result) return sendJson(res, 404, { error: '找不到原分镜候选、图库作品或对应首尾帧' });
                return sendJson(res, 200, { ok: true, ...result });
            }

            const mediaErrorMatch = /^\/api\/studio\/rp\/characters\/([^/]+)\/chats\/([^/]+)\/media-error$/.exec(pathname);
            if (mediaErrorMatch && method === 'POST') {
                const { messageId, cardKey, failure, finishedAt, completedRemoteTaskId, completedRemoteTaskKind = 'image' } = (await readJsonBody(req)) || {};
                if (typeof messageId !== 'string' || typeof cardKey !== 'string' || !cardKey.startsWith(`${messageId}:`)
                    || !Number.isSafeInteger(finishedAt) || (failure !== null && (!failure || !['image', 'video'].includes(failure.kind)))
                    || (failure?.remoteTaskId != null && !isRemoteTaskId(failure.remoteTaskId))
                    || (completedRemoteTaskId != null && (!isRemoteTaskId(completedRemoteTaskId) || !['image', 'video'].includes(completedRemoteTaskKind)))) {
                    return sendJson(res, 400, { error: '分镜错误记录格式无效' });
                }
                const result = await storage.setChatMediaError(uid, mediaErrorMatch[1], mediaErrorMatch[2],
                    { messageId, cardKey, failure, finishedAt, completedRemoteTaskId, completedRemoteTaskKind });
                if (!result) return sendJson(res, 404, { error: '原分镜已不存在' });
                return sendJson(res, 200, { ok: true, ...result });
            }

            const refinementMatch = /^\/api\/studio\/rp\/characters\/([^/]+)\/chats\/([^/]+)\/refinements$/.exec(pathname);
            if (refinementMatch && method === 'POST') {
                const { messageId, cardKey, sourceItemId, itemId } = (await readJsonBody(req)) || {};
                if (![messageId, cardKey, sourceItemId, itemId].every(value => typeof value === 'string' && value.length > 0)
                    || sourceItemId === itemId || !cardKey.startsWith(`${messageId}:`)) {
                    return sendJson(res, 400, { error: '分镜图片版本信息无效' });
                }
                const result = await storage.attachChatRefinement(uid, refinementMatch[1], refinementMatch[2], { messageId, cardKey, sourceItemId, itemId });
                if (!result) return sendJson(res, 404, { error: '原分镜、底图或精修成品已不存在' });
                return sendJson(res, 200, { ok: true, ...result });
            }

            const chatBranchMatch = /^\/api\/studio\/rp\/characters\/([^/]+)\/chats\/([^/]+)\/branch$/.exec(pathname);
            if (chatBranchMatch && method === 'POST') {
                const { messageId, title } = (await readJsonBody(req)) || {};
                if (typeof messageId !== 'string' || !messageId || (title != null && typeof title !== 'string')) {
                    return sendJson(res, 400, { error: '分支消息或标题无效' });
                }
                const chat = await storage.branchChat(uid, chatBranchMatch[1], chatBranchMatch[2], { messageId, title });
                if (!chat) return sendJson(res, 404, { error: '原对话或分支消息不存在' });
                return sendJson(res, 200, { ok: true, chat });
            }

            const charChatsMatch = /^\/api\/studio\/rp\/characters\/([^/]+)\/chats(?:\/([^/]+))?$/.exec(pathname);
            if (charChatsMatch) {
                const charId = charChatsMatch[1];
                const chatId = charChatsMatch[2];
                if (!chatId && method === 'GET') {
                    const chats = await storage.listChats(uid, charId);
                    return sendJson(res, 200, { ok: true, chats });
                }
                if (!chatId && method === 'POST') {
                    const saved = await storage.saveChat(uid, charId, await readJsonBody(req));
                    return sendJson(res, 200, { ok: true, chat: saved });
                }
                if (chatId && method === 'GET') {
                    const chat = await storage.getChat(uid, charId, chatId);
                    if (!chat) return sendJson(res, 404, { error: '聊天记录不存在' });
                    return sendJson(res, 200, { ok: true, chat });
                }
                if (chatId && method === 'DELETE') {
                    await storage.deleteChat(uid, charId, chatId);
                    return sendJson(res, 200, { ok: true, deletedId: chatId });
                }
            }

            if (pathname.startsWith('/api/studio/rp/characters/') && method === 'DELETE') {
                const charId = pathname.slice('/api/studio/rp/characters/'.length);
                await storage.deleteCharacter(uid, charId);
                return sendJson(res, 200, { ok: true, deletedId: charId });
            }

            if (pathname === '/api/studio/llm/models' && method === 'POST') {
                const body = await readJsonBody(req);
                const selected = body.cloudProfile;
                let models;
                if (selected) {
                    const profile = await getSavedCloudProfile(uid, selected.kind, selected.id);
                    if (!profile?.baseUrl) return sendJson(res, 400, { error: '请先保存此云端图视档案的 API 地址。' });
                    try {
                        const custom = profile.protocol === CUSTOM_CLOUD_MEDIA_PROTOCOL;
                        const catalog = await withCloudProfile(profile, () => custom ? getCustomChannelModels(profile, selected.kind) : fetchLlmModels({
                            provider: profile.protocol === 'gemini_native_image' ? 'gemini' : 'openai_compat',
                            baseUrl: profile.baseUrl,
                            apiKey: profile.apiKey,
                        }), { publicOnly: custom });
                        if (custom) return sendJson(res, 200, { ok: true, ...catalog });
                        models = catalog;
                    } catch (error) {
                        return sendJson(res, error.statusCode || 502, { error: redactDiagnostic(error.message, [profile.apiKey]) });
                    }
                } else {
                    models = await fetchLlmModels(body);
                }
                return sendJson(res, 200, { ok: true, models });
            }

            if (pathname === '/api/studio/llm/chat' && method === 'POST') {
                const body = await readJsonBody(req);
                try {
                    await streamLlmChat(req, res, body, { accountId: uid });
                } catch (err) {
                    if (res.destroyed) return;
                    const timedOut = err?.name === 'TimeoutError';
                    const error = timedOut ? '对话 API 请求超时' : redactDiagnostic(err.message || '模型输出中断', [body?.apiKey]);
                    if (!res.headersSent) return sendJson(res, err.statusCode || (timedOut ? 504 : 502), { error });
                    res.end(`data: ${JSON.stringify({ error })}\n\n`);
                }
                return;
            }

            // =========================================================================
            // 3.5 云端图视中转站 / 第三方平台代理（GPT-Image / Seedream / 即梦 / 海螺 H3 / Sora / Veo）
            // 通过 SSE 实时推送进度，完成后服务端直接免 CORS 落盘进当前账号隔离资产库
            // =========================================================================
            if (pathname === '/api/studio/cloud/protocol/template' && method === 'GET') {
                return sendJson(res, 200, { prompt: createCloudMediaProtocolConversionPrompt() });
            }

            if (pathname === '/api/studio/cloud/protocol/import' && method === 'POST') {
                const { source } = await readJsonBody(req) || {};
                const config = importCloudMediaProtocol(source);
                const { kind } = config;
                const profile = config.format === CLOUD_MEDIA_PROFILE_FORMAT ? config.profile : {
                    name: config.name, baseUrl: config.baseUrl, model: config.model || '', protocol: CUSTOM_CLOUD_MEDIA_PROTOCOL, protocolConfig: config,
                };
                return sendJson(res, 200, { kind, profile: { ...profile, id: `cloud_${kind}_${randomUUID()}`, apiKey: '' } });
            }

            if (pathname === '/api/studio/cloud/protocol/export' && method === 'POST') {
                const { kind, profile } = await readJsonBody(req) || {};
                const config = exportCloudMediaProfile(kind, profile?.protocol === CUSTOM_CLOUD_MEDIA_PROTOCOL
                    ? { ...profile, protocolConfig: getCustomChannelConfig(profile, kind) } : profile);
                return sendJson(res, 200, { config, url: exportCloudMediaProtocolUrl(config) });
            }

            if (['/api/studio/cloud/mupixart/tasks', '/api/studio/cloud/tasks'].includes(pathname) && method === 'GET') {
                const { searchParams } = new URL(req.url, 'http://localhost');
                const profileId = searchParams.get('profileId') || undefined;
                const kind = searchParams.get('kind');
                const receiptStore = pathname.includes('/mupixart/') ? mupixartReceipts : ['image', 'video'].includes(kind) ? channelReceipts[kind] : null;
                if (!receiptStore) return sendJson(res, 400, { error: '请选择图片或视频任务类型。' });
                const [receipts, gallery] = await Promise.all([receiptStore.list(uid, profileId), storage.getGallery(uid)]);
                const saved = new Set(gallery.map(item => item.id));
                const tasks = receipts.map(receipt => receipt.phase === 'saved' && !saved.has(receipt.itemId)
                    ? { ...receipt, phase: 'result_ready', itemId: undefined } : receipt);
                return sendJson(res, 200, { tasks });
            }

            if ((pathname === '/api/studio/cloud/image' || pathname === '/api/studio/cloud/video') && method === 'POST') {
                req.setTimeout(0);
                res.setTimeout(0);
                const isVideo = pathname.endsWith('/video');
                const body = await readJsonBody(req);
                const kind = isVideo ? 'video' : 'image';
                const savedProfile = await getSavedCloudProfile(uid, kind, body.profile?.id);
                if (savedProfile) body.profile = savedProfile;
                const custom = body.profile?.protocol === CUSTOM_CLOUD_MEDIA_PROTOCOL;
                if (custom && !savedProfile) return sendJson(res, 400, { error: '请先保存导入的云端渠道档案，再提交任务。' });
                const runCloud = callback => savedProfile ? withCloudProfile(savedProfile, callback, { publicOnly: custom }) : callback();
                const mupixart = !isVideo && body.profile?.protocol === MUPIXART_SD55_PROTOCOL;
                const receiptStore = mupixart ? mupixartReceipts : custom && body.profile?.protocolConfig?.poll ? channelReceipts[kind] : null;
                const remoteProvider = mupixart ? MUPIXART_SD55_PROTOCOL : CUSTOM_CLOUD_MEDIA_PROTOCOL;
                const profileId = typeof body.profile?.id === 'string' && body.profile.id.length <= 128 ? body.profile.id : undefined;
                if (body.remoteTaskId != null && (!receiptStore || !isRemoteTaskId(body.remoteTaskId))) {
                    return sendJson(res, 400, { error: '请使用原渠道档案和原始任务 ID 续取。' });
                }
                const ac = new AbortController();
                res.once('close', () => {
                    if (!res.writableEnded) ac.abort();
                });

                res.studioEventStream = true;
                res.writeHead(200, {
                    'Content-Type': 'text/event-stream; charset=utf-8',
                    'Cache-Control': 'no-cache, no-transform',
                    Connection: 'keep-alive',
                });
                res.flushHeaders();
                const heartbeat = setInterval(() => {
                    if (!res.writableEnded && !res.destroyed) res.write(': waiting\n\n');
                }, 15_000);
                heartbeat.unref();
                const sendEvt = obj => {
                    if (!res.writableEnded && !res.destroyed) {
                        res.write(`data: ${JSON.stringify(obj)}\n\n`);
                    }
                };

                try {
                    const onProgress = (percent, detail, { remoteTaskId, remoteTaskPhase } = {}) => {
                        sendEvt({ type: 'progress', percent, detail, remoteTaskId, remoteTaskPhase });
                    };
                    if (body.remoteTaskId) {
                        const gallery = await storage.getGallery(uid);
                        const existing = gallery.find(item => item.remoteProvider === remoteProvider && item.mediaType === kind &&
                            item.remoteTaskId === body.remoteTaskId && (item.remoteTaskProfileId || '') === (profileId || ''));
                        if (existing && (await fs.stat(storage.resolveMediaFile(uid, existing.filename)).catch(() => null))?.isFile()) {
                            sendEvt({ type: 'done', item: existing });
                            return;
                        }
                    }
                    const generationStartedAt = Date.now();
                    const onTaskReceipt = receiptStore ? (taskId, phase) => receiptStore.remember(uid, {
                        taskId, phase, profileId,
                        // 续取从既有回执读取首次提交时刻，不能拿本次查询当作生成起点。
                        startedAt: body.remoteTaskId == null ? generationStartedAt : undefined,
                        readyAt: phase === 'result_ready' ? Date.now() : undefined,
                    }) : undefined;
                    const generate = isVideo ? generateCloudVideo : generateCloudImage;
                    const result = await runCloud(() => generate(body, { onProgress, onTaskReceipt, signal: ac.signal }));
                    ac.signal.throwIfAborted();
                    let durationMs = body.remoteTaskId == null
                        ? (Number.isFinite(result.durationMs) && result.durationMs > 0
                            ? result.durationMs : Math.max(1, Date.now() - generationStartedAt))
                        : undefined;
                    if (receiptStore && result.remoteTaskId) {
                        const receipt = await onTaskReceipt(result.remoteTaskId, 'result_ready');
                        durationMs = receipt.startedAt > 0 && receipt.readyAt >= receipt.startedAt
                            ? Math.max(1, receipt.readyAt - receipt.startedAt) : undefined;
                    }
                    onProgress(97, '正在保存到工作室素材库…', { remoteTaskId: result.remoteTaskId, remoteTaskPhase: result.remoteTaskId ? 'result_ready' : undefined });
                    const label = isVideo ? '云端视频' : '云端中转';
                    const item = await storage.saveMedia(uid, {
                        buffer: result.buffer,
                        ext: result.ext,
                        meta: {
                            mediaType: kind,
                            format: result.ext,
                            prompt: String(body.rawPrompt || body.prompt || ''),
                            fullPositivePrompt: String(body.prompt || ''),
                            fullNegativePrompt: '',
                            engine: isVideo ? 'cloud_video' : 'cloud_api',
                            modelLabel: result.modelLabel,
                            workflowLabel: `${label} (${body.profile?.protocol || (isVideo ? 'openai_videos' : 'openai_images')})`,
                            seed: null,
                            width: result.width || (isVideo && !custom ? Number(body.sourceWidth) || 0 : 0),
                            height: result.height || (isVideo && !custom ? Number(body.sourceHeight) || 0 : 0),
                            requestedSize: result.requestedSize,
                            appliedSizing: result.appliedSizing,
                            durationMs,
                            ...(durationMs ? { durationSource: 'end-to-end' } : {}),
                            // 导演画布的云端改图沿用本通道，仅多打两个标签，便于在素材库里与本地精修一并筛选。
                            tags: [label, String(body.profile?.model || 'API'), ...(!isVideo && body.directorEdit === true ? ['导演精修', '云端改图'] : [])],
                            ...(isVideo ? {
                                sourceImageUrl: String(body.sourceImageUrl || ''),
                                sourceItemId: String(body.sourceItemId || ''),
                            } : {}),
                            ...(receiptStore && result.remoteTaskId ? {
                                remoteTaskId: result.remoteTaskId, remoteTaskProfileId: profileId, remoteProvider,
                            } : {}),
                        },
                    });
                    if (receiptStore && result.remoteTaskId) {
                        await receiptStore.remember(uid, { taskId: result.remoteTaskId, phase: 'saved', profileId, itemId: item.id }).catch(() => {});
                    }
                    sendEvt({ type: 'done', item });
                } catch (err) {
                    if (err?.name !== 'AbortError') {
                        sendEvt({
                            type: 'error',
                            error: redactDiagnostic(err?.message || String(err), [body.profile?.apiKey]),
                            remoteTaskTerminal: err?.remoteTaskTerminal === true || undefined,
                            remoteTaskId: err?.remoteTaskId,
                            remoteTaskPhase: err?.remoteTaskPhase,
                        });
                    }
                } finally {
                    clearInterval(heartbeat);
                    if (!res.writableEnded) res.end();
                }
                return;
            }

            // =========================================================================
            // 4. 视觉导演编译 & ComfyUI 硬件探针
            // =========================================================================
            if (pathname === '/api/studio/director/vision-compile' && method === 'POST') {
                const body = await readJsonBody(req);
                const {
                    provider = 'openai_compat',
                    baseUrl = '',
                    apiKey = '',
                    model = '',
                    overlayDataUrl = '',
                    baseDataUrl = '',
                    refDataUrls = [],
                    userText = '',
                    spatialAnchors = [],
                    historyLines = [],
                    canvasSize = '',
                    sessionId = '',
                    promptCacheKey,
                    openAiApiMode,
                    streamUsage,
                    anthropicCacheTtl,
                    anthropicSessionHeader,
                } = body || {};

                const cleanKey = String(apiKey || '').trim();
                if (!cleanKey && (provider !== 'openai_compat' || !String(baseUrl || '').trim())) {
                    return sendJson(res, 400, { error: '未配置视觉导演 API Key，请前往「连接与引擎」填写，或关闭 AI 视觉审片使用本地直编译' });
                }
                const redactVisionError = value => redactDiagnostic(value, [cleanKey, encodeURIComponent(cleanKey)]);
                const sysPrompt = [
                    'You are Qin, an expert AI visual director for MiniMax-H3-Image and MOSS-Image.',
                    'Use the label before each image. <Picture 1> is the clean base and <Picture 2..N> are references. The annotated overlay is a spatial guide only and has no <Picture N> identifier.',
                    'Always reply strictly with JSON:',
                    '{"directorReply": string, "shouldRunEdit": boolean, "compiledPrompt": string, "mossRefinePrompt": string}',
                ].join('\n');
                const promptText = [
                    `用户指令：${userText || '按画布圈选精修'}`,
                    canvasSize ? `底图分辨率：${canvasSize}` : '',
                    spatialAnchors.length > 0 ? `圈选几何锚点：\n${JSON.stringify(spatialAnchors)}` : '无圈选坐标',
                    historyLines.length > 0 ? `近期对话：\n${historyLines.slice(-6).join('\n')}` : '',
                ]
                    .filter(Boolean)
                    .join('\n\n');
                const extractJson = text => {
                    const cleaned = String(text || '').replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
                    const m = /\{[\s\S]*\}/.exec(cleaned);
                    if (!m) return { directorReply: cleaned || '收到。', shouldRunEdit: false };
                    const p = JSON.parse(m[0]);
                    return {
                        directorReply: String(p.directorReply || '已理解你的意图，开始调度改图！'),
                        shouldRunEdit: Boolean(p.shouldRunEdit),
                        compiledPrompt: p.compiledPrompt ? String(p.compiledPrompt) : '',
                        mossRefinePrompt: p.mossRefinePrompt ? String(p.mossRefinePrompt) : '',
                    };
                };

                const stableBlocks = [];
                if (baseDataUrl) stableBlocks.push({ text: '<Picture 1> — Clean base image' }, { image: baseDataUrl });
                for (const [index, source] of (Array.isArray(refDataUrls) ? refDataUrls : []).entries()) {
                    if (source) stableBlocks.push({ text: `<Picture ${index + 2}> — Reference image` }, { image: source });
                }
                const blocks = [...stableBlocks];
                if (overlayDataUrl) blocks.push({ text: 'Annotated overlay — Map the current numbered regions' }, { image: overlayDataUrl });
                blocks.push({ text: promptText });
                const readInlineImage = source => {
                    const inline = /^data:(image\/[\w.+-]+);base64,([\s\S]+)$/i.exec(String(source));
                    if (inline) return { mimeType: inline[1].toLowerCase().replace(/^image\/jpg$/, 'image/jpeg'), data: inline[2] };
                    if (/^[\w+/=\r\n]+$/.test(String(source))) return { mimeType: 'image/jpeg', data: String(source) };
                    throw Object.assign(new Error('视觉导演需要 Base64 图片数据'), { statusCode: 400 });
                };
                const profile = { baseUrl, apiKey: cleanKey, model, promptCacheKey, openAiApiMode, streamUsage, anthropicCacheTtl, anthropicSessionHeader };
                const sessionKey = createLlmSessionKey('director-vision', uid, sessionId);
                let upstream;
                let protocolLabel = '视觉模型 API';
                try {
                    if (provider === 'gemini') {
                        protocolLabel = 'Gemini 视觉调用';
                        const parts = blocks.map(block => block.image ? { inlineData: readInlineImage(block.image) } : block);
                        upstream = await fetchGeminiContent({ ...profile, model: model || 'gemini-2.5-flash' }, {
                            systemInstruction: { parts: [{ text: sysPrompt }] },
                            contents: [{ role: 'user', parts }],
                            generationConfig: { responseMimeType: 'application/json' },
                        });
                    } else if (provider === 'anthropic') {
                        protocolLabel = 'Anthropic 视觉调用';
                        if (!String(model || '').trim()) return sendJson(res, 400, { error: '请先填写支持图片输入的 Anthropic 模型 ID' });
                        const content = blocks.map(block => {
                            if (!block.image) return { type: 'text', text: block.text };
                            const { mimeType, data } = readInlineImage(block.image);
                            return { type: 'image', source: { type: 'base64', media_type: mimeType, data } };
                        });
                        upstream = await fetchAnthropicMessages(profile, {
                            model: String(model).trim(),
                            system: [{ type: 'text', text: sysPrompt }],
                            messages: [{ role: 'user', content }],
                            max_tokens: 4096,
                        }, { sessionKey, stableHistoryBlockCount: stableBlocks.length });
                    } else {
                        const content = blocks.map(block => block.image
                            ? { type: 'image_url', image_url: { url: block.image } }
                            : { type: 'text', text: block.text });
                        const messages = [{ role: 'system', content: sysPrompt }];
                        if (stableBlocks.length) messages.push({ role: 'user', content: content.slice(0, stableBlocks.length) });
                        messages.push({ role: 'user', content: content.slice(stableBlocks.length) });
                        upstream = await fetchOpenAiChat(profile, {
                            model: String(model || '').trim() || 'gpt-4o',
                            messages,
                            stream: true,
                        }, { sessionKey, stableUserMessageIndex: stableBlocks.length ? 1 : undefined, allowNonStreamingFallback: true });
                    }
                    if (!upstream.ok) {
                        const detail = redactVisionError(await upstream.text());
                        return sendJson(res, upstream.status, { error: `${protocolLabel}失败 (${upstream.status}): ${detail}` });
                    }
                    const data = provider === 'gemini' || provider === 'anthropic' ? await upstream.json() : await readOpenAiChat(upstream);
                    let reply;
                    if (provider === 'gemini') {
                        reply = data?.candidates?.[0]?.content?.parts?.filter(part => !part.thought).map(part => part.text || '').join('');
                    } else if (provider === 'anthropic') {
                        reply = decodeAnthropicMessage(data).content;
                    } else {
                        reply = data?.choices?.[0]?.message?.content;
                        if (Array.isArray(reply)) reply = reply.map(part => part.text || '').join('');
                    }
                    const usage = normalizeLlmUsage(provider, provider === 'gemini' ? data.usageMetadata : data.usage);
                    return sendJson(res, 200, { ok: true, result: extractJson(reply || ''), usage });
                } catch (err) {
                    return sendJson(res, err?.statusCode || 502, { error: `视觉导演异常：${redactVisionError(err?.message || err)}` });
                }
            }

            if (pathname === '/api/studio/comfy-stats' && method === 'POST') {
                const { baseUrl } = await readJsonBody(req);
                const cleanUrl = String(baseUrl || 'http://127.0.0.1:8188').trim().replace(/\/+$/, '');
                let parsed;
                try {
                    parsed = new URL(/^https?:\/\//i.test(cleanUrl) ? cleanUrl : `http://${cleanUrl}`);
                } catch {
                    return sendJson(res, 400, { ok: false, error: '无效的 ComfyUI URL' });
                }
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), 5000);
                try {
                    const [statsResp, queueResp] = await Promise.all([
                        fetch(`${parsed.origin}/system_stats`, { signal: controller.signal }),
                        fetch(`${parsed.origin}/queue`, { signal: controller.signal }).catch(() => null),
                    ]);
                    if (!statsResp.ok) return sendJson(res, 200, { ok: false, error: `HTTP ${statsResp.status}` });
                    const stats = await statsResp.json();
                    const queue = queueResp && queueResp.ok ? await queueResp.json().catch(() => null) : null;
                    const primaryDevice = Array.isArray(stats?.devices) ? stats.devices[0] : null;
                    return sendJson(res, 200, {
                        ok: true,
                        origin: parsed.origin,
                        comfyuiVersion: stats?.system?.comfyui_version || '',
                        pytorchVersion: stats?.system?.pytorch_version || '',
                        os: stats?.system?.os || '',
                        device: primaryDevice
                            ? {
                                name: primaryDevice.name || 'GPU',
                                type: primaryDevice.type || '',
                                vramTotal: Number(primaryDevice.vram_total || 0),
                                vramFree: Number(primaryDevice.vram_free || 0),
                            }
                            : null,
                        queueRunning: Array.isArray(queue?.queue_running) ? queue.queue_running.length : 0,
                        queuePending: Array.isArray(queue?.queue_pending) ? queue.queue_pending.length : 0,
                    });
                } catch (err) {
                    return sendJson(res, 200, { ok: false, error: err?.name === 'AbortError' ? '连接超时 (5s)' : String(err?.message || err) });
                } finally {
                    clearTimeout(timer);
                    controller.abort();
                }
            }

            // =========================================================================
            // 5. 严格按租户隔离的媒体文件访问 (/media/<userId>/<filename>)
            // =========================================================================
            if (pathname.startsWith('/media/') && (method === 'GET' || method === 'HEAD')) {
                const user = await auth.resolveRequestUser(req);
                if (!user) return sendJson(res, 401, { error: '请先登录查看媒体文件' });
                const rest = pathname.slice('/media/'.length).split('/').filter(Boolean);
                let targetUid = user.userId;
                let fileName = '';
                if (rest.length >= 2) {
                    targetUid = rest[0];
                    fileName = rest[1];
                } else if (rest.length === 1) {
                    fileName = rest[0];
                }
                // 严禁跨账号访问媒体文件！
                if (targetUid !== user.userId) {
                    return sendJson(res, 403, { error: '禁止跨账号访问其他用户的私有媒体文件' });
                }
                const fullPath = storage.resolveMediaFile(targetUid, fileName);
                const served = await serveStaticFile(req, res, fullPath, 'private, no-store');
                if (!served) return sendJson(res, 404, { error: '媒体文件不存在' });
                return;
            }

            // =========================================================================
            // 6. 前端静态资源托管 (/public/*)
            // =========================================================================
            if (method === 'GET' || method === 'HEAD') {
                const reqPath = pathname === '/' ? '/index.html' : pathname;
                const normalized = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
                const fullPath = path.resolve(publicDir, `.${normalized.startsWith(path.sep) ? normalized : path.sep + normalized}`);
                if (!fullPath.startsWith(publicDir)) return sendJson(res, 403, { error: 'Forbidden' });
                const served = await serveStaticFile(req, res, fullPath, 'no-cache');
                if (served) return;
                if (!path.extname(reqPath)) {
                    const fallbackServed = await serveStaticFile(req, res, path.join(publicDir, 'index.html'), 'no-cache');
                    if (fallbackServed) return;
                }
            }

            sendJson(res, 404, { error: `Not Found: ${pathname}` });
        } catch (err) {
            const status = Number(err?.statusCode) || 500;
            if (!res.headersSent) {
                sendJson(res, status, { error: String(err?.message || err || 'Internal Server Error') });
            } else {
                res.end();
            }
        }
    }), origin => {
        if (res.destroyed || res.writableEnded) return;
        if (!res.headersSent) res.setHeader('X-Studio-Blocked-Origin', origin);
        else if (res.studioEventStream) res.write(`data: ${JSON.stringify({ type: 'studio_origin_blocked', origin })}\n\n`);
    }));

    server.studioReady = bootReady;
    server.startTelaFrontend = () => tela.startFrontend(server);
    let resourcesClosing;
    function closeResources() {
        if (!resourcesClosing) {
            resourcesClosing = tela.close();
            comfyPrivate.close();
        }
        return resourcesClosing;
    }
    server.once('close', closeResources);
    server.shutdown = callback => {
        const closing = closeResources();
        server.close(error => { void closing.then(() => callback(error)); });
        server.closeIdleConnections?.();
    };
    return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
    const PORT = Number(process.env.PORT) || 3888;
    const HOST = process.env.HOST || '127.0.0.1';
    try {
        const requireMultiAccount = !isLoopbackHost(HOST);
        const telaPortValue = process.env.STUDIO_TELA_PORT?.trim().toLowerCase();
        const telaFrontendPort = telaPortValue === '0' || telaPortValue === 'off' ? 0 : Number(telaPortValue) || 8289;
        const server = createStudioServer({ requireMultiAccount, telaFrontendPort });
        await server.studioReady;
        let shutdownTimer;
        function shutdown() {
            if (shutdownTimer) return;
            // 正常请求可以收尾；长时间保持的流式连接由超时兜底。
            shutdownTimer = setTimeout(() => process.exit(0), 3000).unref();
            server.shutdown(() => {
                clearTimeout(shutdownTimer);
                process.exit(0);
            });
        }
        process.on('SIGTERM', shutdown);
        process.on('SIGINT', shutdown);
        server.once('error', err => {
            console.error(`工作室启动失败：${err.message}`);
            process.exitCode = 1;
        });
        server.listen(PORT, HOST, async () => {
            const lanUrls = requireMultiAccount ? getLanAddresses(PORT) : [];
            console.log('');
            console.log('╔══════════════════════════════════════════════════════════╗');
            console.log(`║        Qin图视工作室 (Qin Vision Studio v${APP_VERSION})${' '.repeat(Math.max(1, 15 - APP_VERSION.length))}║`);
            console.log('╠══════════════════════════════════════════════════════════╣');
            console.log(`║  本机访问：http://127.0.0.1:${String(PORT).padEnd(28)} ║`);
            for (const u of lanUrls.slice(0, 3)) {
                console.log(`║  局域网访问：${u.padEnd(43)} ║`);
            }
            console.log('║  多账号物理隔离 · RP 剧场 · LLM 流式代理 · 导演画布就绪  ║');
            console.log('╚══════════════════════════════════════════════════════════╝');
            console.log('');
            try {
                const port = await server.startTelaFrontend();
                if (port) console.log(`Tela 画布：http://127.0.0.1:${port}/tela`);
            } catch (err) {
                if (!shutdownTimer) console.error(`Tela 独立入口启动失败：${err.message}。仍可从工作室导航打开 Tela。`);
            }
        });
    } catch (err) {
        console.error(`工作室启动失败：${err.message}`);
        process.exitCode = 1;
    }
}
