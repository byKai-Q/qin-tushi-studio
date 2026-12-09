/**
 * Qin图视工作室 —— AI 伙伴 / 节点工坊 / 技能包 / MCP 路由
 * 所有数据按账号隔离落在 data/users/<uid>/，生成成品统一进入本地素材库，与 ComfyUI 服务器完全分离。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {
    TOOL_DEFS,
    executeTool,
    runAgentTurn,
    runGraphAndSave,
    publicSession,
    resolveAgentComfyUrl,
    resolveAgentLlmProfile,
} from './agent-runtime.mjs';
import { getObjectInfo, getSystemStatus, listModels, normalizeComfyBase, uploadImageBuffer } from './comfy-bridge.mjs';
import { normalizeOrigin } from './outbound-policy.mjs';
import { agentSessionKey } from './workspace-store.mjs';

const workspaceRuns = new WeakMap();
const MAX_COMFY_UPLOAD_BYTES = 64 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function runningSessionsFor(ws) {
    let runs = workspaceRuns.get(ws);
    if (!runs) {
        runs = new Map();
        workspaceRuns.set(ws, runs);
    }
    return runs;
}

function sseStart(res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    return obj => {
        if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
    };
}

function decodeDataUrl(dataUrl) {
    const s = String(dataUrl || '');
    const m = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(s);
    if (!m) return null;
    const mime = (m[1] || 'image/png').toLowerCase();
    const ext = mime.includes('jpeg') || mime.includes('jpg') ? 'jpg' : mime.includes('webp') ? 'webp' : 'png';
    return { buffer: Buffer.from(m[3], m[2] ? 'base64' : 'utf8'), mime, ext };
}

function comfyUploadFormat(buffer) {
    if (buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return { ext: 'png', mimeType: 'image/png' };
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return { ext: 'jpg', mimeType: 'image/jpeg' };
    if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return { ext: 'webp', mimeType: 'image/webp' };
    if (/^GIF8[79]a$/.test(buffer.toString('ascii', 0, 6))) return { ext: 'gif', mimeType: 'image/gif' };
    return null;
}

/** 全局信任来源（出站白名单扩展）与 MCP 令牌，存于 data/ 根目录 */
export function createAgentGlobals(dataDir, outbound) {
    const trustFile = path.join(dataDir, 'trusted-origins.json');
    const tokenFile = path.join(dataDir, 'mcp-tokens.json');
    const writes = new Map();
    const writeInOrder = (file, update) => {
        const pending = (writes.get(file) ?? Promise.resolve()).then(update, update);
        writes.set(file, pending);
        return pending.finally(() => {
            if (writes.get(file) === pending) writes.delete(file);
        });
    };
    const readJson = async (f, fb) => {
        try {
            return JSON.parse(await fs.readFile(f, 'utf8'));
        } catch (error) {
            if (error.code === 'ENOENT') return fb;
            throw error;
        }
    };
    const writeJson = async (f, data) => {
        await fs.mkdir(path.dirname(f), { recursive: true });
        const tmp = `${f}.${crypto.randomUUID()}.tmp`;
        try {
            await fs.writeFile(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
            await fs.rename(tmp, f);
        } catch (error) {
            await fs.unlink(tmp).catch(() => {});
            throw error;
        }
    };
    const hash = t => crypto.createHash('sha256').update(String(t)).digest('hex');
    let tokenSnapshot;
    const readTokens = () => {
        tokenSnapshot ??= readJson(tokenFile, {})
            .then(map => {
                if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('MCP 令牌文件格式无效');
                return map;
            })
            .catch(error => {
                tokenSnapshot = undefined;
                throw error;
            });
        return tokenSnapshot;
    };

    return {
        async init() {
            const list = await readJson(trustFile, []).catch(() => []);
            for (const o of Array.isArray(list) ? list : []) {
                try {
                    outbound.allowed.add(normalizeOrigin(o));
                } catch {
                    // ignore bad entry
                }
            }
        },
        async listTrusted() {
            const custom = await readJson(trustFile, []).catch(() => []);
            return { builtin: [...outbound.defaultOrigins], custom: Array.isArray(custom) ? custom : [] };
        },
        async addTrusted(input) {
            const origin = normalizeOrigin(input);
            return writeInOrder(trustFile, async () => {
                const list = await readJson(trustFile, []);
                const next = [...new Set([...(Array.isArray(list) ? list : []), origin])];
                await writeJson(trustFile, next);
                outbound.allowed.add(origin);
                return origin;
            });
        },
        async removeTrusted(input) {
            const origin = normalizeOrigin(input);
            return writeInOrder(trustFile, async () => {
                const list = (await readJson(trustFile, [])).filter(o => o !== origin);
                await writeJson(trustFile, list);
                if (!outbound.defaultOrigins.has(origin)) outbound.allowed.delete(origin);
                return origin;
            });
        },
        async issueMcpToken(uid) {
            return writeInOrder(tokenFile, async () => {
                const map = { ...await readTokens() };
                for (const [h, v] of Object.entries(map)) if (v?.uid === uid) delete map[h];
                const token = `qin_mcp_${crypto.randomBytes(24).toString('hex')}`;
                map[hash(token)] = { uid, createdAt: Date.now(), hint: token.slice(-6) };
                await writeJson(tokenFile, map);
                tokenSnapshot = Promise.resolve(map);
                return token;
            });
        },
        async getMcpTokenInfo(uid) {
            const map = await readTokens().catch(() => ({}));
            const hit = Object.values(map).find(v => v?.uid === uid);
            return hit ? { exists: true, hint: hit.hint, createdAt: hit.createdAt } : { exists: false };
        },
        async resolveMcpToken(token) {
            if (!token) return null;
            const map = await readTokens().catch(() => ({}));
            return map[hash(token)]?.uid || null;
        },
    };
}

/**
 * 处理 /api/studio/agent/* 与 /api/studio/comfy/*（需已登录，uid 为当前账号）
 * @returns {Promise<boolean>} 是否已处理
 */
export async function handleAgentRoutes(env) {
    const { req, res, pathname, method, uid, user, storage, ws, globals, readJsonBody, sendJson, canAdmin } = env;
    const A = '/api/studio/agent';
    const C = '/api/studio/comfy';
    if (!pathname.startsWith(A) && !pathname.startsWith(C)) return false;
    const url = new URL(req.url, 'http://localhost');
    const getConfig = async () => (await storage.getConfig(uid)) || {};

    // ---------------- ComfyUI 节点定义与工坊输入素材 ----------------
    if (pathname === `${C}/object-info` && method === 'GET') {
        const base = normalizeComfyBase(url.searchParams.get('url') || (await getConfig()).comfyUrl);
        const data = await getObjectInfo(base, { force: url.searchParams.get('force') === '1' });
        sendJson(res, 200, { ok: true, baseUrl: base, objectInfo: data });
        return true;
    }
    if (pathname === `${C}/status` && method === 'GET') {
        const base = normalizeComfyBase(url.searchParams.get('url') || (await getConfig()).comfyUrl);
        try {
            sendJson(res, 200, { ok: true, ...(await getSystemStatus(base)) });
        } catch (err) {
            sendJson(res, 200, { ok: false, baseUrl: base, error: String(err?.message || err) });
        }
        return true;
    }
    if (pathname === `${C}/models` && method === 'GET') {
        const base = normalizeComfyBase(url.searchParams.get('url') || (await getConfig()).comfyUrl);
        sendJson(res, 200, { ok: true, ...(await listModels(base, url.searchParams.get('folder') || '')) });
        return true;
    }
    if (pathname === `${C}/upload-image` && method === 'POST') {
        const { comfyUrl, galleryId, dataUrl, filename } = await readJsonBody(req);
        const base = normalizeComfyBase(comfyUrl || resolveAgentComfyUrl(await getConfig()));
        let buffer;
        let originalName = filename;
        if (galleryId) {
            const item = (await storage.getGallery(uid)).find(entry => entry.id === galleryId);
            if (!item || item.mediaType === 'video') {
                sendJson(res, 404, { error: '当前工作区的素材库里没有这张图片' });
                return true;
            }
            originalName = item.filename;
            const source = storage.resolveMediaFile(uid, item.filename);
            const stat = await fs.stat(source).catch(() => null);
            if (!stat?.isFile()) {
                sendJson(res, 404, { error: '素材库图片文件已丢失' });
                return true;
            }
            if (stat.size <= MAX_COMFY_UPLOAD_BYTES) buffer = await fs.readFile(source);
        } else {
            const input = typeof dataUrl === 'string' ? /^data:[^;,]*;base64,([A-Za-z0-9+/]+={0,2})$/i.exec(dataUrl) : null;
            if (!input) {
                sendJson(res, 400, { error: '请选择一张本地图片或素材库图片' });
                return true;
            }
            if (input[1].length <= Math.ceil(MAX_COMFY_UPLOAD_BYTES / 3) * 4) buffer = Buffer.from(input[1], 'base64');
        }
        if (!buffer || buffer.length > MAX_COMFY_UPLOAD_BYTES) {
            sendJson(res, 413, { error: '单张图片不能超过 64 MiB' });
            return true;
        }
        const format = comfyUploadFormat(buffer);
        if (!format) {
            sendJson(res, 400, { error: '请选择 PNG、JPEG、WebP 或 GIF 图片' });
            return true;
        }
        const name = path.win32.parse(String(originalName || '')).name.replace(/[^\p{L}\p{N}._-]+/gu, '_').replace(/^\.+/, '').slice(0, 72) || 'image';
        const controller = new AbortController();
        res.once('close', () => { if (!res.writableEnded) controller.abort(); });
        const inputPath = await uploadImageBuffer(base, buffer, `${name}.${format.ext}`, { mimeType: format.mimeType, subfolder: 'qin_workshop', overwrite: false, signal: controller.signal });
        sendJson(res, 200, { ok: true, inputPath });
        return true;
    }

    // ---------------- 信任来源（出站白名单） ----------------
    if (pathname === `${A}/trusted-origins`) {
        if (method === 'GET') {
            sendJson(res, 200, { ok: true, ...(await globals.listTrusted()), canEdit: canAdmin });
            return true;
        }
        if (!canAdmin) {
            sendJson(res, 403, { error: '只有管理员（或本机免密模式）可以修改信任来源' });
            return true;
        }
        const body = await readJsonBody(req);
        if (method === 'POST') {
            sendJson(res, 200, { ok: true, origin: await globals.addTrusted(body.origin) });
            return true;
        }
        if (method === 'DELETE') {
            sendJson(res, 200, { ok: true, origin: await globals.removeTrusted(body.origin) });
            return true;
        }
    }

    // ---------------- MCP 令牌 ----------------
    if (pathname === `${A}/mcp-info` && method === 'GET') {
        sendJson(res, 200, { ok: true, endpoint: '/api/mcp', ...(await globals.getMcpTokenInfo(uid)), tools: TOOL_DEFS.map(t => t.name) });
        return true;
    }
    if (pathname === `${A}/mcp-token` && method === 'POST') {
        sendJson(res, 200, { ok: true, token: await globals.issueMcpToken(uid) });
        return true;
    }

    // ---------------- 技能包 ----------------
    if (pathname === `${A}/skills`) {
        if (method === 'GET') {
            const skills = await ws.listSkills(uid);
            sendJson(res, 200, { ok: true, skills: skills.map(s => ({ ...s, templates: (s.templates || []).map(t => ({ id: t.id, name: t.name, description: t.description, vars: t.vars, nodeCount: Object.keys(t.graph || {}).length })) })) });
            return true;
        }
        if (method === 'POST') {
            const body = await readJsonBody(req);
            const items = Array.isArray(body?.skills) ? body.skills : [body?.skill || body];
            const saved = [];
            for (const s of items) saved.push(await ws.saveSkill(uid, s));
            sendJson(res, 200, { ok: true, skills: saved });
            return true;
        }
    }
    const skillMatch = new RegExp(`^${A}/skills/([^/]+)$`).exec(pathname);
    if (skillMatch) {
        const id = decodeURIComponent(skillMatch[1]);
        if (method === 'GET') {
            const s = await ws.getSkill(uid, id);
            if (!s) sendJson(res, 404, { error: '技能不存在' });
            else sendJson(res, 200, { ok: true, skill: s });
            return true;
        }
        if (method === 'DELETE') {
            await ws.deleteSkill(uid, id);
            sendJson(res, 200, { ok: true, deletedId: id });
            return true;
        }
    }

    // ---------------- 本地工作流库 ----------------
    if (pathname === `${A}/workflows`) {
        if (method === 'GET') {
            sendJson(res, 200, { ok: true, workflows: await ws.listWorkflows(uid) });
            return true;
        }
        if (method === 'POST') {
            const wf = await ws.saveWorkflow(uid, await readJsonBody(req));
            sendJson(res, 200, { ok: true, workflow: { ...wf, revisions: undefined, revisionCount: wf.revisions.length } });
            return true;
        }
    }
    const wfMatch = new RegExp(`^${A}/workflows/([^/]+)$`).exec(pathname);
    if (wfMatch) {
        const id = decodeURIComponent(wfMatch[1]);
        if (method === 'GET') {
            const wf = await ws.getWorkflow(uid, id);
            if (!wf) sendJson(res, 404, { error: '工作流不存在' });
            else sendJson(res, 200, { ok: true, workflow: wf });
            return true;
        }
        if (method === 'DELETE') {
            await ws.deleteWorkflow(uid, id);
            sendJson(res, 200, { ok: true, deletedId: id });
            return true;
        }
    }

    // ---------------- 长期记忆 ----------------
    if (pathname === `${A}/memory`) {
        if (method === 'GET') {
            sendJson(res, 200, { ok: true, memory: await ws.listMemory(uid) });
            return true;
        }
        if (method === 'POST') {
            sendJson(res, 200, { ok: true, item: await ws.addMemory(uid, await readJsonBody(req)) });
            return true;
        }
    }
    const memMatch = new RegExp(`^${A}/memory/([^/]+)$`).exec(pathname);
    if (memMatch && method === 'DELETE') {
        await ws.deleteMemory(uid, decodeURIComponent(memMatch[1]));
        sendJson(res, 200, { ok: true });
        return true;
    }

    // ---------------- 运行记录 ----------------
    if (pathname === `${A}/runs` && method === 'GET') {
        sendJson(res, 200, {
            ok: true,
            runs: await ws.listRuns(uid, { limit: url.searchParams.get('limit'), sessionId: url.searchParams.get('sessionId') || '', workflowId: url.searchParams.get('workflowId') || '' }),
        });
        return true;
    }
    const runGraphMatch = new RegExp(`^${A}/runs/([^/]+)/graph$`).exec(pathname);
    if (runGraphMatch && method === 'GET') {
        const graph = await ws.getRunGraph(uid, decodeURIComponent(runGraphMatch[1]));
        if (!graph) sendJson(res, 404, { error: '运行快照不存在' });
        else sendJson(res, 200, { ok: true, graph });
        return true;
    }

    // 手动运行（节点工坊「运行」按钮）：SSE 推送节点进度，成品落盘本地
    if (pathname === `${A}/run` && method === 'POST') {
        req.setTimeout(0);
        res.setTimeout(0);
        const body = await readJsonBody(req);
        const cfg = await getConfig();
        const ac = new AbortController();
        res.once('close', () => {
            if (!res.writableEnded) ac.abort();
        });
        const send = sseStart(res);
        try {
            let session = body.sessionId ? await ws.getSession(uid, body.sessionId) : null;
            const ctx = {
                uid,
                storage,
                ws,
                session: session || { id: '', kind: 'workshop', graph: body.graph },
                comfyBase: normalizeComfyBase(body.comfyUrl || resolveAgentComfyUrl(cfg)),
                emit: send,
                signal: ac.signal,
                pendingImages: [],
            };
            const result = await runGraphAndSave(ctx, body.graph || {}, { note: body.note || '手动运行', source: body.source || '节点工坊' });
            send({ type: 'result', result });
        } catch (err) {
            if (!ac.signal.aborted) send({ type: 'error', error: String(err?.message || err) });
        } finally {
            if (!res.writableEnded) res.end();
        }
        return true;
    }

    // ---------------- 会话 ----------------
    if (pathname === `${A}/sessions`) {
        if (method === 'GET') {
            sendJson(res, 200, { ok: true, sessions: await ws.listSessions(uid, url.searchParams.get('kind') || '') });
            return true;
        }
        if (method === 'POST') {
            const s = await ws.createSession(uid, await readJsonBody(req));
            sendJson(res, 200, { ok: true, session: publicSession(s) });
            return true;
        }
    }

    const sessMatch = new RegExp(`^${A}/sessions/([^/]+)(?:/(.+))?$`).exec(pathname);
    if (sessMatch) {
        const sid = decodeURIComponent(sessMatch[1]);
        if (!/^[a-zA-Z0-9_-]{1,80}$/.test(sid)) {
            sendJson(res, 404, { error: '会话不存在' });
            return true;
        }
        const sub = sessMatch[2] || '';
        const key = agentSessionKey(uid, sid);
        const runningSessions = runningSessionsFor(ws);
        const withSessionLock = fn => ws.withSessionLock(uid, sid, fn);

        if (!sub && method === 'GET') {
            const live = runningSessions.get(key);
            const s = live?.session || (await ws.getSession(uid, sid));
            if (!s) sendJson(res, 404, { error: '会话不存在' });
            else sendJson(res, 200, { ok: true, session: publicSession(s), running: Boolean(live) });
            return true;
        }
        if (!sub && method === 'PATCH') {
            const patch = await readJsonBody(req);
            return withSessionLock(async () => {
                const live = runningSessions.get(key);
                if (live) {
                    if (typeof patch.webResearchEnabled === 'boolean') {
                        sendJson(res, 409, { error: '本轮正在执行，请先停止或等本轮结束再切换联网。' });
                        return true;
                    }
                    if (patch.graph) live.session.graph = patch.graph;
                    if (patch.layout) live.session.layout = patch.layout;
                    if (Array.isArray(patch.skillIds)) {
                        live.session.skillIds = patch.skillIds.map(String);
                        live.session.skillSelectionExplicit = true;
                    }
                    sendJson(res, 200, { ok: true, running: true });
                    return true;
                }
                const s = await ws.getSession(uid, sid);
                if (!s) {
                    sendJson(res, 404, { error: '会话不存在' });
                    return true;
                }
                if (typeof patch.title === 'string') s.title = patch.title.slice(0, 120);
                if (Array.isArray(patch.skillIds)) {
                    s.skillIds = patch.skillIds.map(String);
                    s.skillSelectionExplicit = true;
                }
                if (patch.graph && typeof patch.graph === 'object') s.graph = patch.graph;
                if (patch.layout && typeof patch.layout === 'object') s.layout = patch.layout;
                if (typeof patch.workflowId === 'string') s.workflowId = patch.workflowId;
                if (typeof patch.comfyUrl === 'string') s.comfyUrl = patch.comfyUrl;
                if (s.kind !== 'mcp' && typeof patch.webResearchEnabled === 'boolean') s.webResearchEnabled = patch.webResearchEnabled;
                const saved = await ws.saveSession(uid, s);
                sendJson(res, 200, { ok: true, session: publicSession(saved) });
                return true;
            });
        }
        if (!sub && method === 'DELETE') {
            return withSessionLock(async () => {
                const live = runningSessions.get(key);
                runningSessions.delete(key);
                live?.abort();
                await ws.deleteSession(uid, sid);
                sendJson(res, 200, { ok: true, deletedId: sid });
                return true;
            });
        }

        if (sub === 'attachments' && method === 'POST') {
            const body = await readJsonBody(req);
            return withSessionLock(async () => {
                const live = runningSessions.get(key);
                const session = live?.session || (await ws.getSession(uid, sid));
                if (!session) {
                    sendJson(res, 404, { error: '会话不存在' });
                    return true;
                }
                let decoded = decodeDataUrl(body.dataUrl);
                if (!decoded && body.galleryId) {
                    const item = (await storage.getGallery(uid)).find(x => x.id === body.galleryId);
                    if (item) {
                        const buf = await fs.readFile(storage.resolveMediaFile(uid, item.filename));
                        decoded = { buffer: buf, ext: String(item.format || 'png').replace('jpeg', 'jpg') };
                    }
                }
                if (!decoded) {
                    sendJson(res, 400, { error: '缺少图片 dataUrl' });
                    return true;
                }
                const att = await ws.saveAttachment(uid, sid, { buffer: decoded.buffer, ext: decoded.ext, kind: body.kind, label: body.label, forVision: body.forVision, width: body.width, height: body.height });
                const vis = decodeDataUrl(body.visionDataUrl);
                if (vis) {
                    const visAtt = await ws.saveAttachment(uid, sid, { buffer: vis.buffer, ext: vis.ext, kind: 'vision', label: '' });
                    att.visionFile = visAtt.file;
                }
                session.attachments = [...(session.attachments || []), att];
                if (!live) await ws.saveSession(uid, session);
                sendJson(res, 200, { ok: true, attachment: att });
                return true;
            });
        }
        const attMatch = /^attachments\/([^/]+)$/.exec(sub);
        if (attMatch && method === 'GET') {
            const s = runningSessions.get(key)?.session || (await ws.getSession(uid, sid));
            const att = (s?.attachments || []).find(a => a.id === attMatch[1]);
            if (!att) {
                sendJson(res, 404, { error: '附件不存在' });
                return true;
            }
            const buf = await fs.readFile(ws.resolveAttachmentPath(uid, sid, att.file)).catch(() => null);
            if (!buf) {
                sendJson(res, 404, { error: '附件文件丢失' });
                return true;
            }
            const ext = att.file.split('.').pop();
            res.writeHead(200, { 'Content-Type': ext === 'jpg' ? 'image/jpeg' : `image/${ext}`, 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
            res.end(buf);
            return true;
        }

        if (sub === 'stop' && method === 'POST') {
            const live = runningSessions.get(key);
            live?.abort();
            sendJson(res, 200, { ok: true, stopped: Boolean(live) });
            return true;
        }

        if (sub === 'chat' && method === 'POST') {
            req.setTimeout(0);
            res.setTimeout(0);
            const body = await readJsonBody(req);
            const turn = await withSessionLock(async () => {
                if (runningSessions.has(key)) {
                    sendJson(res, 409, { error: '该会话正在执行中，请等待或先停止' });
                    return null;
                }
                const session = await ws.getSession(uid, sid);
                if (!session) {
                    sendJson(res, 404, { error: '会话不存在' });
                    return null;
                }
                const cfg = await getConfig();
                const profile = resolveAgentLlmProfile(cfg, body.profileId, body.model, session.kind);
                if (body.graph && typeof body.graph === 'object') session.graph = body.graph;
                if (typeof body.comfyUrl === 'string' && body.comfyUrl) session.comfyUrl = body.comfyUrl;
                const ac = new AbortController();
                const ctx = {
                    uid,
                    storage,
                    ws,
                    session,
                    comfyBase: normalizeComfyBase(session.comfyUrl || resolveAgentComfyUrl(cfg)),
                    emit: sseStart(res),
                    signal: ac.signal,
                    pendingImages: [],
                    abort: () => ac.abort(),
                };
                runningSessions.set(key, ctx);
                return { ctx, cfg, profile };
            });
            if (!turn) return true;

            const { ctx, cfg, profile } = turn;
            const send = ctx.emit;
            const persistSession = () => withSessionLock(() => {
                if (runningSessions.get(key) === ctx) return ws.saveSession(uid, ctx.session);
            });
            const keepAlive = setInterval(() => {
                if (!res.destroyed && !res.writableEnded) res.write(': ping\n\n');
            }, 15000);
            let terminal;
            try {
                const userMessage = {
                    content: String(body.text || '').slice(0, 20000),
                    llmContent: body.contextText ? `${String(body.text || '')}\n\n【画布上下文】\n${String(body.contextText).slice(0, 12000)}` : undefined,
                    attachmentIds: Array.isArray(body.attachmentIds) ? body.attachmentIds.map(String) : [],
                };
                const result = await runAgentTurn(ctx, {
                    profile,
                    userMessage,
                    maxSteps: Math.max(2, Math.min(40, Number(cfg?.agent?.maxSteps) || 16)),
                    sendImages: cfg?.agent?.sendImages !== false,
                    showReasoning: body.showReasoning === true,
                    userName: cfg?.llm?.userName || user?.displayName || '导演',
                    persistSession,
                });
                ctx.signal.throwIfAborted();
                terminal = { type: 'done', ...result };
            } catch (err) {
                const aborted = ctx.signal.aborted;
                const msg = aborted ? '已停止' : String(err?.message || err);
                ctx.session.messages.push({ id: `m_${Date.now().toString(36)}_err`, at: Date.now(), role: 'assistant', content: aborted ? '（已手动停止）' : `出错了：${msg}`, toolCalls: [], uiOnly: true, isError: !aborted });
                terminal = { type: 'error', error: msg, aborted };
            } finally {
                clearInterval(keepAlive);
                await withSessionLock(async () => {
                    if (runningSessions.get(key) !== ctx) return;
                    try {
                        await ws.saveSession(uid, ctx.session);
                    } finally {
                        runningSessions.delete(key);
                    }
                }).catch(() => {
                    if (terminal?.type === 'done') terminal = { type: 'error', error: '会话写入失败，请检查工作室数据目录后继续。' };
                });
                if (terminal) send({ ...terminal, session: publicSession(ctx.session) });
                if (!res.writableEnded) res.end();
            }
            return true;
        }
    }

    sendJson(res, 404, { error: `未知 AI 接口：${pathname}` });
    return true;
}

// ============================================================================
// MCP（Model Context Protocol，Streamable HTTP 无状态 JSON 模式）
// 让 Claude Code / Claude Desktop / Cursor 等外部 AI 也能调用同一套 ComfyUI 工具
// ============================================================================
const MCP_SESSION_ID = 'sess_mcp_default';

export async function handleMcp(env) {
    const { req, res, method, storage, ws, globals, appVersion, readJsonBody, sendJson } = env;
    if (method === 'GET' || method === 'DELETE') {
        res.writeHead(405, { Allow: 'POST' });
        res.end();
        return;
    }
    const auth = String(req.headers.authorization || '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const uid = await globals.resolveMcpToken(token);
    if (!uid) {
        sendJson(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: '缺少或无效的 MCP 令牌：请在 Qin图视工作室「AI 伙伴设置 → MCP」中生成，并以 Authorization: Bearer <令牌> 传入' } });
        return;
    }
    const body = await readJsonBody(req);
    const batch = Array.isArray(body) ? body : [body];
    const out = [];
    for (const msg of batch) {
        const r = await handleMcpMessage(msg, { uid, storage, ws, appVersion });
        if (r) out.push(r);
    }
    if (!out.length) {
        res.writeHead(202);
        res.end();
        return;
    }
    sendJson(res, 200, Array.isArray(body) ? out : out[0]);
}

async function handleMcpMessage(msg, { uid, storage, ws, appVersion }) {
    const id = msg?.id;
    const reply = result => ({ jsonrpc: '2.0', id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'Invalid Request');
    if (id === undefined || id === null) return null; // 通知无需回复

    switch (msg.method) {
        case 'initialize':
            return reply({
                protocolVersion: msg.params?.protocolVersion || '2025-06-18',
                capabilities: { tools: { listChanged: false } },
                serverInfo: { name: 'qin-tushi-studio', title: 'Qin图视工作室 ComfyUI 工具', version: appVersion },
                instructions:
                    '通过这些工具操作用户在 Qin图视工作室中配置的 ComfyUI（本地或云端）。workflow_* 工具编辑一个持久化的 MCP 会话工作流；workflow_run 会把成品保存到用户本地素材库。先用 comfy_search_nodes / comfy_node_info / comfy_list_models 查证，再修改。',
            });
        case 'ping':
            return reply({});
        case 'tools/list':
            return reply({ tools: TOOL_DEFS.map(t => ({ name: t.name, description: t.description, inputSchema: t.parameters })) });
        case 'tools/call':
            return ws.withSessionLock(uid, MCP_SESSION_ID, async () => {
                if (runningSessionsFor(ws).has(agentSessionKey(uid, MCP_SESSION_ID))) {
                    return fail(-32000, '该会话正在工作室中执行，请稍后再试');
                }
                const name = msg.params?.name;
                const args = msg.params?.arguments || {};
                const session = (await ws.getSession(uid, MCP_SESSION_ID)) || {
                    id: MCP_SESSION_ID, kind: 'mcp', title: 'MCP 外部调用会话', skillIds: [],
                    messages: [], graph: {}, attachments: [], uploadCache: {}, createdAt: Date.now(),
                };
                const cfg = (await storage.getConfig(uid)) || {};
                const ctx = { uid, storage, ws, session, comfyBase: normalizeComfyBase(session.comfyUrl || resolveAgentComfyUrl(cfg)), emit: () => {}, signal: undefined, pendingImages: [] };
                const r = await executeTool(ctx, name, args);
                const now = Date.now();
                session.messages = [...(session.messages || []), {
                    id: `m_${now.toString(36)}_${crypto.randomBytes(3).toString('hex')}`, at: now,
                    role: 'tool', name, content: r.text.slice(0, 4000), ok: r.ok, args,
                }].slice(-200);
                await ws.saveSession(uid, session);
                const content = [{ type: 'text', text: r.text }];
                for (const img of ctx.pendingImages) content.push({ type: 'image', data: img.base64, mimeType: img.mime });
                return reply({ content, isError: !r.ok });
            });
        default:
            return fail(-32601, `Method not found: ${msg.method}`);
    }
}
