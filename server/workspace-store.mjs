/**
 * Qin图视工作室 —— AI 工作区存储（技能包 / 本地工作流库 / Agent 会话 / 长期记忆 / 运行记录）
 * 全部严格落在 data/users/<uid>/ 下，与 ComfyUI 服务器完全分离：
 *   skills/<skillId>.json            用户导入或自建的技能包（内置技能只读，可复制为自定义）
 *   workflows/<wfId>.json            本地工作流库（含最近 30 个历史版本快照）
 *   agent/sessions/<sid>.json        AI 会话（消息、工具调用、当前工作流、附件清单）
 *   agent/sessions/<sid>/<file>      会话附件（底图 / 蒙版 / 标注图 / 参考图）
 *   agent/memory.json                跨会话长期记忆
 *   runs/index.json + runs/<id>.json 每一次 ComfyUI 运行记录与当时的工作流快照
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { createBuiltinSkills } from './builtin-skills.mjs';

const MAX_REVISIONS = 30;
const MAX_RUNS = 400;
const MAX_MEMORY = 300;
const MAX_SESSION_MESSAGES = 600;

export function agentSessionKey(uid, id) {
    const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';
    const idText = String(id);
    return `${uid}:${caseInsensitive ? idText.toLowerCase() : idText}`;
}

function safeId(raw, prefix = 'id') {
    const clean = String(raw || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (clean && clean.length <= 80) return clean;
    return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function newId(prefix) {
    return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function assertInside(rootDir, targetPath) {
    const root = path.resolve(rootDir);
    const target = path.resolve(targetPath);
    if (target !== root && !target.startsWith(root + path.sep)) {
        throw Object.assign(new Error('非法路径访问'), { statusCode: 403 });
    }
    return target;
}

async function atomicWriteJson(filePath, data) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
    await fs.rename(tmp, filePath);
}

async function readJson(filePath, fallback) {
    try {
        return JSON.parse(await fs.readFile(filePath, 'utf8'));
    } catch {
        return fallback;
    }
}

async function listJsonDir(dir) {
    const files = await fs.readdir(dir).catch(() => []);
    const out = [];
    for (const f of files) {
        if (!f.endsWith('.json')) continue;
        const data = await readJson(path.join(dir, f), null);
        if (data && data.id) out.push(data);
    }
    return out;
}

/** 规范化导入的技能包（兼容直接粘贴的半结构化 JSON） */
export function normalizeSkill(raw = {}, { keepId = true } = {}) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const templates = (Array.isArray(src.templates) ? src.templates : [])
        .filter(t => t && typeof t === 'object' && t.graph && typeof t.graph === 'object')
        .map((t, i) => ({
            id: safeId(t.id || `tpl_${i + 1}`, 'tpl'),
            name: String(t.name || t.id || `模板 ${i + 1}`).slice(0, 120),
            description: String(t.description || '').slice(0, 2000),
            vars: t.vars && typeof t.vars === 'object' ? t.vars : {},
            graph: t.graph,
        }));
    return {
        format: 'qin-agent-skill',
        version: 1,
        id: keepId && src.id ? safeId(src.id, 'skill') : newId('skill'),
        name: String(src.name || '未命名技能').trim().slice(0, 120),
        description: String(src.description || '').slice(0, 2000),
        tags: Array.isArray(src.tags) ? src.tags.map(String).slice(0, 20) : [],
        scope: ['edit', 'workshop', 'any'].includes(src.scope) ? src.scope : 'any',
        instructions: String(src.instructions || src.prompt || src.system || '').slice(0, 60000),
        templates,
        builtin: false,
        createdAt: Number(src.createdAt) || Date.now(),
        updatedAt: Date.now(),
    };
}

export function createWorkspaceStore(storage) {
    const locks = new Map();
    const withLock = (key, fn) => {
        const prev = locks.get(key) || Promise.resolve();
        const next = prev.then(fn, fn);
        const tail = next.catch(() => {});
        locks.set(key, tail);
        void tail.then(() => {
            if (locks.get(key) === tail) locks.delete(key);
        });
        return next;
    };

    const dirs = uid => {
        const root = storage.userPaths(uid).root;
        return {
            root,
            skills: path.join(root, 'skills'),
            workflows: path.join(root, 'workflows'),
            sessions: path.join(root, 'agent', 'sessions'),
            memory: path.join(root, 'agent', 'memory.json'),
            runs: path.join(root, 'runs'),
            runIndex: path.join(root, 'runs', 'index.json'),
        };
    };

    const builtinSkills = createBuiltinSkills();

    return {
        // ---------------- 技能包 ----------------
        async listSkills(uid) {
            const custom = await listJsonDir(dirs(uid).skills);
            custom.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
            return [...builtinSkills, ...custom];
        },
        async getSkill(uid, id) {
            const hit = builtinSkills.find(s => s.id === id);
            if (hit) return hit;
            const d = dirs(uid);
            return readJson(assertInside(d.skills, path.join(d.skills, `${safeId(id)}.json`)), null);
        },
        async saveSkill(uid, raw) {
            return withLock(`${uid}:skills`, async () => {
                const d = dirs(uid);
                if (builtinSkills.some(s => s.id === raw?.id)) {
                    raw = { ...raw, id: '', name: `${raw.name || '技能'}（副本）` };
                }
                const skill = normalizeSkill(raw, { keepId: Boolean(raw?.id) });
                const prev = await readJson(path.join(d.skills, `${skill.id}.json`), null);
                if (prev?.createdAt) skill.createdAt = prev.createdAt;
                await atomicWriteJson(assertInside(d.skills, path.join(d.skills, `${skill.id}.json`)), skill);
                return skill;
            });
        },
        async deleteSkill(uid, id) {
            if (builtinSkills.some(s => s.id === id)) throw Object.assign(new Error('内置技能不可删除，可复制后修改'), { statusCode: 400 });
            const d = dirs(uid);
            await fs.unlink(assertInside(d.skills, path.join(d.skills, `${safeId(id)}.json`))).catch(() => {});
            return id;
        },

        // ---------------- 本地工作流库 ----------------
        async listWorkflows(uid) {
            const list = await listJsonDir(dirs(uid).workflows);
            return list
                .map(w => ({
                    id: w.id,
                    name: w.name,
                    kind: w.kind,
                    description: w.description || '',
                    nodeCount: Object.keys(w.graph || {}).length,
                    revisionCount: (w.revisions || []).length,
                    updatedAt: w.updatedAt,
                    createdAt: w.createdAt,
                }))
                .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        },
        async getWorkflow(uid, id) {
            const d = dirs(uid);
            return readJson(assertInside(d.workflows, path.join(d.workflows, `${safeId(id)}.json`)), null);
        },
        async saveWorkflow(uid, { id, name, kind, description, graph, layout, note }) {
            if (!graph || typeof graph !== 'object') throw Object.assign(new Error('缺少工作流 graph'), { statusCode: 400 });
            return withLock(`${uid}:wf`, async () => {
                const d = dirs(uid);
                const wid = id ? safeId(id, 'wf') : newId('wf');
                const file = assertInside(d.workflows, path.join(d.workflows, `${wid}.json`));
                const prev = await readJson(file, null);
                const now = Date.now();
                const revisions = Array.isArray(prev?.revisions) ? prev.revisions : [];
                if (prev?.graph && JSON.stringify(prev.graph) !== JSON.stringify(graph)) {
                    revisions.unshift({ savedAt: prev.updatedAt || now, note: prev.lastNote || '', graph: prev.graph });
                }
                const wf = {
                    id: wid,
                    format: 'qin-workflow',
                    name: String(name || prev?.name || '未命名工作流').slice(0, 160),
                    kind: kind === 'video' ? 'video' : kind === 'edit' ? 'edit' : 'image',
                    description: String(description ?? prev?.description ?? '').slice(0, 4000),
                    graph,
                    layout: layout && typeof layout === 'object' ? layout : prev?.layout || {},
                    lastNote: String(note || ''),
                    revisions: revisions.slice(0, MAX_REVISIONS),
                    createdAt: prev?.createdAt || now,
                    updatedAt: now,
                };
                await atomicWriteJson(file, wf);
                return wf;
            });
        },
        async deleteWorkflow(uid, id) {
            const d = dirs(uid);
            await fs.unlink(assertInside(d.workflows, path.join(d.workflows, `${safeId(id)}.json`))).catch(() => {});
            return id;
        },

        // ---------------- Agent 会话 ----------------
        withSessionLock(uid, id, fn) {
            return withLock(`session-operation:${agentSessionKey(uid, id)}`, fn);
        },
        async listSessions(uid, kind = '') {
            const list = await listJsonDir(dirs(uid).sessions);
            return list
                .filter(s => !kind || s.kind === kind)
                .map(s => ({
                    id: s.id,
                    kind: s.kind,
                    title: s.title,
                    skillIds: s.skillIds || [],
                    messageCount: (s.messages || []).length,
                    updatedAt: s.updatedAt,
                    createdAt: s.createdAt,
                }))
                .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        },
        async getSession(uid, id) {
            const d = dirs(uid);
            return readJson(assertInside(d.sessions, path.join(d.sessions, `${safeId(id)}.json`)), null);
        },
        async createSession(uid, { kind = 'workshop', title = '', skillIds = [] } = {}) {
            const now = Date.now();
            const s = {
                id: newId('sess'),
                kind: ['edit', 'workshop', 'mcp'].includes(kind) ? kind : 'workshop',
                title: String(title || '新会话').slice(0, 120),
                skillIds: Array.isArray(skillIds) ? skillIds.map(String) : [],
                messages: [],
                graph: {},
                attachments: [],
                uploadCache: {},
                createdAt: now,
                updatedAt: now,
            };
            return this.saveSession(uid, s);
        },
        async saveSession(uid, session) {
            return withLock(`session-write:${agentSessionKey(uid, session.id)}`, async () => {
                const d = dirs(uid);
                const sid = safeId(session.id, 'sess');
                const out = { ...session, id: sid, updatedAt: Date.now() };
                if (Array.isArray(out.messages) && out.messages.length > MAX_SESSION_MESSAGES) {
                    out.messages = out.messages.slice(-MAX_SESSION_MESSAGES);
                }
                await atomicWriteJson(assertInside(d.sessions, path.join(d.sessions, `${sid}.json`)), out);
                return out;
            });
        },
        async patchSession(uid, id, patch = {}) {
            const s = await this.getSession(uid, id);
            if (!s) return null;
            if (typeof patch.title === 'string') s.title = patch.title.slice(0, 120);
            if (Array.isArray(patch.skillIds)) s.skillIds = patch.skillIds.map(String);
            if (patch.graph && typeof patch.graph === 'object') s.graph = patch.graph;
            return this.saveSession(uid, s);
        },
        async deleteSession(uid, id) {
            const d = dirs(uid);
            const sid = safeId(id);
            await fs.unlink(assertInside(d.sessions, path.join(d.sessions, `${sid}.json`))).catch(err => {
                if (err.code !== 'ENOENT') throw err;
            });
            await fs.rm(assertInside(d.sessions, path.join(d.sessions, sid)), { recursive: true, force: true });
            return sid;
        },
        async saveAttachment(uid, sessionId, { buffer, ext = 'png', kind = 'ref', label = '', forVision = false, width = 0, height = 0 }) {
            const d = dirs(uid);
            const sid = safeId(sessionId);
            const attId = newId('att');
            const safeExt = ['png', 'jpg', 'jpeg', 'webp'].includes(ext) ? ext : 'png';
            const file = `${attId}.${safeExt}`;
            const full = assertInside(d.sessions, path.join(d.sessions, sid, file));
            await fs.mkdir(path.dirname(full), { recursive: true });
            await fs.writeFile(full, buffer);
            return {
                id: attId,
                file,
                kind: String(kind).slice(0, 40),
                label: String(label).slice(0, 200),
                forVision: Boolean(forVision),
                width: Number(width) || 0,
                height: Number(height) || 0,
                sizeBytes: buffer.length,
                url: `/api/studio/agent/sessions/${sid}/attachments/${attId}`,
                createdAt: Date.now(),
            };
        },
        resolveAttachmentPath(uid, sessionId, file) {
            const d = dirs(uid);
            return assertInside(d.sessions, path.join(d.sessions, safeId(sessionId), path.basename(String(file))));
        },

        // ---------------- 长期记忆 ----------------
        async listMemory(uid) {
            const list = await readJson(dirs(uid).memory, []);
            return Array.isArray(list) ? list : [];
        },
        async addMemory(uid, { text, tags = [] }) {
            const clean = String(text || '').trim();
            if (!clean) throw Object.assign(new Error('记忆内容不能为空'), { statusCode: 400 });
            return withLock(`${uid}:mem`, async () => {
                const d = dirs(uid);
                const list = await this.listMemory(uid);
                const item = { id: newId('mem'), text: clean.slice(0, 2000), tags: (Array.isArray(tags) ? tags : []).map(String).slice(0, 10), createdAt: Date.now() };
                list.unshift(item);
                await atomicWriteJson(d.memory, list.slice(0, MAX_MEMORY));
                return item;
            });
        },
        async deleteMemory(uid, id) {
            return withLock(`${uid}:mem`, async () => {
                const d = dirs(uid);
                const list = (await this.listMemory(uid)).filter(m => m.id !== id);
                await atomicWriteJson(d.memory, list);
                return id;
            });
        },

        // ---------------- 运行记录 ----------------
        async addRun(uid, run) {
            return withLock(`${uid}:runs`, async () => {
                const d = dirs(uid);
                const id = run.id || newId('run');
                const { graph, ...brief } = run;
                const record = { ...brief, id, createdAt: run.createdAt || Date.now() };
                if (graph) await atomicWriteJson(assertInside(d.runs, path.join(d.runs, `${id}.json`)), { id, graph });
                const index = await readJson(d.runIndex, []);
                const list = Array.isArray(index) ? index : [];
                list.unshift(record);
                const kept = list.slice(0, MAX_RUNS);
                for (const old of list.slice(MAX_RUNS)) {
                    await fs.unlink(path.join(d.runs, `${safeId(old.id)}.json`)).catch(() => {});
                }
                await atomicWriteJson(d.runIndex, kept);
                return record;
            });
        },
        async listRuns(uid, { limit = 50, sessionId = '', workflowId = '' } = {}) {
            const list = await readJson(dirs(uid).runIndex, []);
            return (Array.isArray(list) ? list : [])
                .filter(r => (!sessionId || r.sessionId === sessionId) && (!workflowId || r.workflowId === workflowId))
                .slice(0, Math.max(1, Math.min(400, Number(limit) || 50)));
        },
        async getRunGraph(uid, id) {
            const d = dirs(uid);
            const data = await readJson(assertInside(d.runs, path.join(d.runs, `${safeId(id)}.json`)), null);
            return data?.graph || null;
        },
    };
}
