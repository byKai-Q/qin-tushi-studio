/**
 * Qin图视工作室 —— AI 伙伴 Agent 运行时
 * - LLM 原生函数调用（OpenAI 兼容 tools / Gemini functionDeclarations，含 thoughtSignature 原样回传）
 * - 一组 ComfyUI 操作工具（同一份定义同时供应用内 AI 伙伴与 /api/mcp MCP 服务使用）
 * - 会话持久化：每一步消息、工具调用、工作流变更都实时落盘，可随时查询历史与继续调试
 */

import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { fetchUpstream as fetch } from './outbound-policy.mjs';
import {
    getObjectInfo,
    getSystemStatus,
    searchNodes,
    describeNode,
    listModels,
    uploadImageBuffer,
    getComfyHistory,
    executeGraph,
    guessPromptFromGraph,
    ComfyRunError,
} from './comfy-bridge.mjs';
import { applyGraphOps, summarizeGraphForLlm, getNodeSpec, isLinkValue } from '../public/js/core/graph-ops.js';
import { validateGraph } from '../public/js/core/workflow-validate.js';
import { probeImageDimensions } from './cloud-media-proxy.mjs';

const DEFAULT_SKILLS = {
    edit: ['builtin_comfy_core', 'builtin_h3_edit', 'builtin_moss_refine'],
    workshop: ['builtin_comfy_core', 'builtin_video_debug'],
    mcp: ['builtin_comfy_core'],
};
const MAX_TOOL_RESULT_CHARS = 14000;
const MIME_BY_EXT = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };

// ============================================================================
// 工具定义（JSON Schema，OpenAI / Gemini / MCP 共用）
// ============================================================================
export const TOOL_DEFS = [
    { name: 'comfy_status', description: '查看当前 ComfyUI 的连接状态、版本、显卡显存与队列长度。', parameters: { type: 'object', properties: {} } },
    {
        name: 'comfy_search_nodes',
        description: '按关键词搜索 ComfyUI 已安装的节点类型（返回 class_type、连线输入、控件、输出槽位）。加节点前必须先搜索确认真实名称。',
        parameters: { type: 'object', properties: { query: { type: 'string', description: '关键词，如 "ksampler"、"load image"、"upscale"、"wan video"' }, limit: { type: 'integer', description: '最多返回条数，默认 20' } }, required: ['query'] },
    },
    {
        name: 'comfy_node_info',
        description: '查询某个节点类型的完整接口：每个输入的类型/默认值/取值范围/下拉选项，以及输出槽位序号。连线和填参数前用它核对。',
        parameters: { type: 'object', properties: { class_type: { type: 'string' } }, required: ['class_type'] },
    },
    {
        name: 'comfy_list_models',
        description: '列出 ComfyUI 模型目录或某目录下的模型文件名（checkpoints / loras / vae / diffusion_models / text_encoders / controlnet / upscale_models 等）。填写模型名前必须用它确认。',
        parameters: { type: 'object', properties: { folder: { type: 'string', description: '目录名；留空返回所有目录' } } },
    },
    {
        name: 'comfy_upload_image',
        description: '把本地图片上传到 ComfyUI input 目录，返回可填入 LoadImage.image 的文件名。source 取值：attachment:<附件ID>（会话附件，如底图/蒙版/参考图）或 gallery:<作品ID>（本地素材库作品，如上一轮生成结果）。',
        parameters: { type: 'object', properties: { source: { type: 'string' } }, required: ['source'] },
    },
    { name: 'comfy_history', description: '查看 ComfyUI 服务器上最近的执行历史（只读）。', parameters: { type: 'object', properties: { max_items: { type: 'integer' } } } },
    { name: 'workflow_get', description: '获取当前会话正在编辑的 ComfyUI API 工作流（节点、输入、连线）。', parameters: { type: 'object', properties: {} } },
    {
        name: 'workflow_edit',
        description:
            '对当前工作流做增量修改，一次可提交多个操作，按顺序执行。op 取值：add_node(class_type,可选 id/title；未填的必填控件自动用默认值) / remove_node(id) / set_input(id,name,value) / connect(from_id,from_slot,to_id,to_input) / disconnect(id,name) / set_title(id,title)。新节点可以自己指定 id，便于同一批次内继续连线。',
        parameters: {
            type: 'object',
            properties: {
                ops: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            op: { type: 'string', enum: ['add_node', 'remove_node', 'set_input', 'connect', 'disconnect', 'set_title'] },
                            id: { type: 'string', description: '节点 ID' },
                            class_type: { type: 'string' },
                            title: { type: 'string' },
                            name: { type: 'string', description: '输入名' },
                            value: { type: 'string', description: '输入值，按节点定义自动转换为数字/布尔/文本' },
                            from_id: { type: 'string' },
                            from_slot: { type: 'integer' },
                            to_id: { type: 'string' },
                            to_input: { type: 'string' },
                        },
                        required: ['op'],
                    },
                },
                note: { type: 'string', description: '这次修改的简短说明' },
            },
            required: ['ops'],
        },
    },
    {
        name: 'workflow_set_json',
        description: '用完整的 ComfyUI API 格式 JSON 整体替换当前工作流（大幅重构时使用；小改请用 workflow_edit）。',
        parameters: { type: 'object', properties: { graph_json: { type: 'string', description: '{"节点ID":{"class_type":...,"inputs":{...}}} 格式的 JSON 字符串' } }, required: ['graph_json'] },
    },
    {
        name: 'workflow_load_template',
        description: '从技能包加载工作流模板替换当前工作流，并填入模板变量。',
        parameters: {
            type: 'object',
            properties: { skill_id: { type: 'string' }, template_id: { type: 'string' }, vars_json: { type: 'string', description: '变量 JSON 对象字符串，如 {"base_image":"xx.png","prompt":"...","seed":123}' } },
            required: ['skill_id', 'template_id'],
        },
    },
    { name: 'workflow_validate', description: '按 ComfyUI 节点定义静态校验当前工作流：未安装节点、缺必填、悬空连线、类型不匹配、下拉值不存在、数值越界、缺输出节点。', parameters: { type: 'object', properties: {} } },
    {
        name: 'workflow_run',
        description: '把当前工作流提交到 ComfyUI 执行并等待完成；成品自动下载保存到本地素材库，返回作品 ID。失败时返回结构化报错（出错节点、原因、traceback 末尾），据此修复后可再次运行。',
        parameters: { type: 'object', properties: { force: { type: 'boolean', description: '静态校验有错误时仍强制提交' }, note: { type: 'string', description: '本次运行的说明' } } },
    },
    {
        name: 'workflow_save',
        description: '把当前工作流保存到本地工作流库（自动保留历史版本）。',
        parameters: { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string' }, kind: { type: 'string', enum: ['image', 'video', 'edit'] } }, required: ['name'] },
    },
    {
        name: 'workflow_library',
        description: '浏览或打开本地工作流库。action=list 列出；action=open 用库中工作流替换当前工作流。',
        parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'open'] }, id: { type: 'string' } }, required: ['action'] },
    },
    {
        name: 'view_image',
        description: '查看一张图片（会在下一步把图片发给你审阅），用于检查生成结果是否符合要求。source：gallery:<作品ID> 或 attachment:<附件ID>。',
        parameters: { type: 'object', properties: { source: { type: 'string' } }, required: ['source'] },
    },
    { name: 'skill_list', description: '列出所有可用技能包及其模板。', parameters: { type: 'object', properties: {} } },
    { name: 'skill_get', description: '读取某个技能包的完整知识与模板说明。', parameters: { type: 'object', properties: { skill_id: { type: 'string' } }, required: ['skill_id'] } },
    {
        name: 'memory_add',
        description: '记住一条长期有用的信息（用户偏好、某台 ComfyUI 的模型文件名、踩过的坑和解决方法），以后所有会话都能看到。',
        parameters: { type: 'object', properties: { text: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } }, required: ['text'] },
    },
    { name: 'runs_list', description: '查看本地保存的最近运行记录（成功/失败、耗时、报错、产出作品 ID）。', parameters: { type: 'object', properties: { limit: { type: 'integer' } } } },
];

function randomSeed() {
    return Math.floor(Math.random() * 2 ** 32);
}

function clip(text, max = MAX_TOOL_RESULT_CHARS) {
    const s = typeof text === 'string' ? text : JSON.stringify(text);
    return s.length > max ? `${s.slice(0, max)}\n…(已截断，共 ${s.length} 字)` : s;
}

function parseJsonLoose(str, fallback = null) {
    if (str && typeof str === 'object') return str;
    try {
        return JSON.parse(String(str || ''));
    } catch {
        const m = /```(?:json)?\s*([\s\S]*?)```/.exec(String(str || ''));
        if (m) {
            try {
                return JSON.parse(m[1]);
            } catch {
                // fallthrough
            }
        }
        return fallback;
    }
}

/** 按节点接口定义把 LLM 传来的字符串值转换为正确类型 */
export function coerceInputValue(objectInfo, graph, nodeId, name, raw) {
    if (typeof raw !== 'string') return raw;
    const cls = graph?.[nodeId]?.class_type;
    const inp = cls ? getNodeSpec(objectInfo, cls)?.inputs.find(i => i.name === name) : null;
    const t = raw.trim();
    if (inp) {
        if (inp.type === 'INT') return Number.isFinite(Number(t)) ? Math.round(Number(t)) : raw;
        if (inp.type === 'FLOAT') return Number.isFinite(Number(t)) ? Number(t) : raw;
        if (inp.type === 'BOOLEAN') return /^(true|1|yes|on)$/i.test(t);
        if (inp.type === 'STRING' || inp.type === 'COMBO') return raw;
    }
    if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
    if (/^(true|false)$/i.test(t)) return t.toLowerCase() === 'true';
    if (/^\[[\s\S]*\]$/.test(t) || /^\{[\s\S]*\}$/.test(t)) {
        const parsed = parseJsonLoose(t);
        if (parsed !== null) return parsed;
    }
    return raw;
}

/** 填充模板变量：整串 "{{x}}" 按原类型替换，内嵌则字符串替换 */
export function fillTemplate(graph, vars = {}) {
    const missing = new Set();
    const walk = v => {
        if (typeof v === 'string') {
            const whole = /^\{\{\s*([a-zA-Z0-9_]+)\s*\}\}$/.exec(v);
            if (whole) {
                const key = whole[1];
                if (vars[key] === undefined || vars[key] === '') {
                    missing.add(key);
                    return v;
                }
                return vars[key];
            }
            return v.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (m, key) => {
                if (vars[key] === undefined) {
                    missing.add(key);
                    return m;
                }
                return String(vars[key]);
            });
        }
        if (Array.isArray(v)) return v.map(walk);
        if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
        return v;
    };
    return { graph: walk(graph), missing: [...missing] };
}

// ============================================================================
// 工具执行
// ============================================================================

/**
 * @param {object} ctx { uid, storage, ws, session, comfyBase, emit, signal, pendingImages[], objectInfoCache }
 */
async function getInfo(ctx) {
    if (ctx.objectInfo) return ctx.objectInfo;
    try {
        ctx.objectInfo = await getObjectInfo(ctx.comfyBase);
    } catch (err) {
        ctx.objectInfoError = String(err?.message || err);
        ctx.objectInfo = {};
    }
    return ctx.objectInfo;
}

async function readSourceImage(ctx, source) {
    const s = String(source || '').trim();
    if (s.startsWith('attachment:')) {
        const id = s.slice('attachment:'.length);
        const att = (ctx.session.attachments || []).find(a => a.id === id);
        if (!att) throw new Error(`会话中没有附件 ${id}`);
        const buffer = await fs.readFile(ctx.ws.resolveAttachmentPath(ctx.uid, ctx.session.id, att.file));
        const visionBuffer = att.visionFile ? await fs.readFile(ctx.ws.resolveAttachmentPath(ctx.uid, ctx.session.id, att.visionFile)).catch(() => null) : null;
        const ext = att.file.split('.').pop().toLowerCase();
        return { buffer, visionBuffer, ext, label: att.label || att.kind, key: s };
    }
    if (s.startsWith('gallery:')) {
        const id = s.slice('gallery:'.length);
        const item = (await ctx.storage.getGallery(ctx.uid)).find(x => x.id === id);
        if (!item) throw new Error(`素材库中没有作品 ${id}`);
        if (item.mediaType === 'video') throw new Error('该作品是视频，不能作为图片上传');
        const buffer = await fs.readFile(ctx.storage.resolveMediaFile(ctx.uid, item.filename));
        return { buffer, visionBuffer: null, ext: String(item.format || item.filename.split('.').pop() || 'png').toLowerCase(), label: item.filename, key: s };
    }
    throw new Error('source 必须是 attachment:<ID> 或 gallery:<ID>');
}

function setGraph(ctx, graph, reason = '') {
    ctx.session.graph = graph;
    ctx.emit({ type: 'graph', graph, reason });
}

async function quickIssues(ctx) {
    const info = await getInfo(ctx);
    const issues = validateGraph(ctx.session.graph, info);
    return { error_count: issues.filter(i => i.level === 'error').length, issues: issues.slice(0, 12) };
}

const TOOL_IMPL = {
    async comfy_status(ctx) {
        return { comfy_url: ctx.comfyBase, ...(await getSystemStatus(ctx.comfyBase)) };
    },
    async comfy_search_nodes(ctx, { query, limit }) {
        const info = await getInfo(ctx);
        if (!Object.keys(info).length) throw new Error(`无法读取 ComfyUI 节点定义：${ctx.objectInfoError || '未连接'}`);
        return { results: searchNodes(info, query, Math.min(40, Number(limit) || 20)) };
    },
    async comfy_node_info(ctx, { class_type }) {
        const info = await getInfo(ctx);
        const d = describeNode(info, String(class_type || ''));
        if (!d) {
            const near = searchNodes(info, class_type, 6).map(r => r.class_type);
            throw new Error(`未找到节点类型 ${class_type}。相近的有：${near.join(', ') || '无'}`);
        }
        return d;
    },
    async comfy_list_models(ctx, { folder }) {
        const r = await listModels(ctx.comfyBase, String(folder || '').trim());
        if (r.models && r.models.length > 300) return { ...r, models: r.models.slice(0, 300), total: r.models.length, note: '仅显示前 300 个' };
        return r;
    },
    async comfy_upload_image(ctx, { source }) {
        const cacheKey = `${ctx.comfyBase}|${source}`;
        ctx.session.uploadCache = ctx.session.uploadCache || {};
        if (ctx.session.uploadCache[cacheKey]) return { filename: ctx.session.uploadCache[cacheKey], cached: true };
        const img = await readSourceImage(ctx, source);
        const name = `qin_${ctx.session.id.slice(-8)}_${crypto.createHash('sha1').update(img.buffer).digest('hex').slice(0, 10)}.${img.ext === 'jpeg' ? 'jpg' : img.ext}`;
        const filename = await uploadImageBuffer(ctx.comfyBase, img.buffer, name, { mimeType: MIME_BY_EXT[img.ext] || 'image/png', subfolder: 'qin_agent' });
        ctx.session.uploadCache[cacheKey] = filename;
        const dims = probeImageDimensions(img.buffer);
        return { filename, width: dims.width, height: dims.height, hint: '把 filename 填入 LoadImage 节点的 image 输入' };
    },
    async comfy_history(ctx, { max_items }) {
        return { items: await getComfyHistory(ctx.comfyBase, Number(max_items) || 8) };
    },
    async workflow_get(ctx) {
        const g = ctx.session.graph || {};
        return { node_count: Object.keys(g).length, graph: summarizeGraphForLlm(g) };
    },
    async workflow_edit(ctx, { ops, note }) {
        const info = await getInfo(ctx);
        const list = (Array.isArray(ops) ? ops : []).map(op => ({ ...op }));
        // 顺序执行以便后续 set_input 能拿到刚新增节点的类型做类型转换
        let graph = ctx.session.graph || {};
        const applied = [];
        const errors = [];
        const created = [];
        for (const op of list) {
            if (op.op === 'set_input') op.value = coerceInputValue(info, graph, String(op.id), op.name, op.value);
            if (op.op === 'connect') {
                op.from = [String(op.from_id), Number(op.from_slot) || 0];
                op.to = [String(op.to_id), op.to_input];
            }
            const r = applyGraphOps(graph, [op], info);
            graph = r.graph;
            applied.push(...r.applied);
            errors.push(...r.errors);
            created.push(...r.createdIds);
        }
        if (applied.length) setGraph(ctx, graph, note || 'AI 修改工作流');
        const result = { applied, errors, created_ids: created, node_count: Object.keys(graph).length, validation: await quickIssues(ctx) };
        // 全部操作失败 → 标记失败（UI 红点、AI 明确知道没改成）；部分失败 → partial 提示 AI 逐条处理 errors
        if (errors.length && !applied.length) return { ok: false, ...result };
        if (errors.length) result.partial = true;
        return result;
    },
    async workflow_set_json(ctx, { graph_json }) {
        let g = parseJsonLoose(graph_json);
        if (g && typeof g === 'object' && g.prompt && typeof g.prompt === 'object' && !g.class_type) g = g.prompt;
        if (!g || typeof g !== 'object' || Array.isArray(g)) throw new Error('graph_json 不是合法的 API 工作流 JSON 对象');
        if (Array.isArray(g.nodes)) throw new Error('这是 UI 画布格式（含 nodes 数组），请提供 API 格式 {"id":{"class_type",...}}');
        setGraph(ctx, g, 'AI 整体替换工作流');
        return { node_count: Object.keys(g).length, validation: await quickIssues(ctx) };
    },
    async workflow_load_template(ctx, { skill_id, template_id, vars_json }) {
        const skill = await ctx.ws.getSkill(ctx.uid, skill_id);
        if (!skill) throw new Error(`技能 ${skill_id} 不存在`);
        const tpl = (skill.templates || []).find(t => t.id === template_id);
        if (!tpl) throw new Error(`技能 ${skill.name} 中没有模板 ${template_id}，可用：${(skill.templates || []).map(t => t.id).join(', ')}`);
        const given = parseJsonLoose(vars_json, {}) || {};
        const vars = { ...(tpl.vars || {}) };
        for (const [k, v] of Object.entries(given)) vars[k] = v;
        for (const [k, def] of Object.entries(tpl.vars || {})) {
            if (typeof def === 'number' && typeof vars[k] === 'string' && Number.isFinite(Number(vars[k]))) vars[k] = Number(vars[k]);
            if (/seed/i.test(k) && (vars[k] === '' || vars[k] === undefined || vars[k] === 1) && given[k] === undefined) vars[k] = randomSeed();
        }
        const { graph, missing } = fillTemplate(tpl.graph, vars);
        setGraph(ctx, graph, `加载模板 ${tpl.name}`);
        return { loaded: `${skill.name} / ${tpl.name}`, node_count: Object.keys(graph).length, unfilled_vars: missing, validation: await quickIssues(ctx) };
    },
    async workflow_validate(ctx) {
        const info = await getInfo(ctx);
        const issues = validateGraph(ctx.session.graph || {}, info);
        ctx.emit({ type: 'issues', issues });
        return {
            ok: !issues.some(i => i.level === 'error'),
            object_info_available: Object.keys(info).length > 0,
            object_info_error: ctx.objectInfoError || undefined,
            issues,
        };
    },
    async workflow_run(ctx, { force, note }) {
        const graph = ctx.session.graph || {};
        if (!Object.keys(graph).length) throw new Error('当前工作流为空');
        const info = await getInfo(ctx);
        const issues = validateGraph(graph, info).filter(i => i.level === 'error');
        if (issues.length && !force) {
            ctx.emit({ type: 'issues', issues });
            return { ok: false, stage: 'static_validation', message: '静态校验未通过，未提交到 ComfyUI', issues };
        }
        return runGraphAndSave(ctx, graph, { note, source: ctx.session.kind === 'edit' ? '局部精修 AI' : 'AI 伙伴' });
    },
    async workflow_save(ctx, { name, description, kind }) {
        const wf = await ctx.ws.saveWorkflow(ctx.uid, {
            id: ctx.session.workflowId || '',
            name,
            description,
            kind: kind || (ctx.session.kind === 'edit' ? 'edit' : 'image'),
            graph: ctx.session.graph || {},
            layout: ctx.session.layout || {},
            note: 'AI 保存',
        });
        ctx.session.workflowId = wf.id;
        ctx.emit({ type: 'workflow_saved', workflow: { id: wf.id, name: wf.name } });
        return { saved: true, id: wf.id, name: wf.name, revisions: wf.revisions.length };
    },
    async workflow_library(ctx, { action, id }) {
        if (action === 'open') {
            const wf = await ctx.ws.getWorkflow(ctx.uid, id);
            if (!wf) throw new Error(`本地工作流 ${id} 不存在`);
            ctx.session.workflowId = wf.id;
            ctx.session.layout = wf.layout || {};
            setGraph(ctx, wf.graph, `打开本地工作流 ${wf.name}`);
            return { opened: wf.name, node_count: Object.keys(wf.graph || {}).length };
        }
        return { workflows: (await ctx.ws.listWorkflows(ctx.uid)).slice(0, 60) };
    },
    async view_image(ctx, { source }) {
        const img = await readSourceImage(ctx, source);
        const buf = img.visionBuffer || img.buffer;
        if (buf.length > 12 * 1024 * 1024) throw new Error('图片过大（>12MB），无法发送给视觉模型');
        ctx.pendingImages.push({ label: `${source}（${img.label}）`, mime: img.visionBuffer ? 'image/jpeg' : MIME_BY_EXT[img.ext] || 'image/png', base64: buf.toString('base64') });
        return { ok: true, note: '图片会在下一条消息中附给你审阅' };
    },
    async skill_list(ctx) {
        const skills = await ctx.ws.listSkills(ctx.uid);
        return skills.map(s => ({ id: s.id, name: s.name, description: s.description, scope: s.scope, templates: (s.templates || []).map(t => ({ id: t.id, name: t.name, description: t.description })) }));
    },
    async skill_get(ctx, { skill_id }) {
        const s = await ctx.ws.getSkill(ctx.uid, skill_id);
        if (!s) throw new Error(`技能 ${skill_id} 不存在`);
        return { id: s.id, name: s.name, instructions: s.instructions, templates: (s.templates || []).map(t => ({ id: t.id, name: t.name, description: t.description, vars: t.vars })) };
    },
    async memory_add(ctx, { text, tags }) {
        const m = await ctx.ws.addMemory(ctx.uid, { text, tags });
        ctx.emit({ type: 'memory', item: m });
        return { saved: true, id: m.id };
    },
    async runs_list(ctx, { limit }) {
        return { runs: await ctx.ws.listRuns(ctx.uid, { limit: Number(limit) || 10 }) };
    },
};

/** 执行工作流并把产出落盘到本地素材库 + 记录运行快照（AI 工具与节点工坊手动运行共用） */
export async function runGraphAndSave(ctx, graph, { note = '', source = 'AI 伙伴' } = {}) {
    const runId = `run_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const startedAt = Date.now();
    ctx.emit({ type: 'run', phase: 'start', runId });
    const base = {
        id: runId,
        sessionId: ctx.session?.id || '',
        workflowId: ctx.session?.workflowId || '',
        comfyUrl: ctx.comfyBase,
        note: String(note || ''),
        source,
        nodeCount: Object.keys(graph).length,
        graph,
        createdAt: startedAt,
    };
    try {
        const result = await executeGraph(ctx.comfyBase, graph, {
            signal: ctx.signal,
            // 子事件类型（node / progress / cached / status / queued）放到 kind，避免覆盖外层 type: 'run'
            onEvent: ({ type: kind, ...rest }) => ctx.emit({ type: 'run', phase: 'progress', runId, kind, ...rest }),
        });
        const prompt = guessPromptFromGraph(graph);
        const items = [];
        for (const f of result.files) {
            const dims = f.mediaType === 'image' ? probeImageDimensions(f.buffer) : { width: 0, height: 0 };
            const item = await ctx.storage.saveMedia(ctx.uid, {
                buffer: f.buffer,
                ext: f.ext,
                meta: {
                    mediaType: f.mediaType === 'video' ? 'video' : 'image',
                    format: f.ext,
                    prompt,
                    fullPositivePrompt: prompt,
                    fullNegativePrompt: '',
                    engine: 'agent',
                    modelLabel: source,
                    workflowLabel: note || `${source} · ${Object.keys(graph).length} 节点`,
                    seed: null,
                    width: dims.width,
                    height: dims.height,
                    durationMs: result.durationMs,
                    durationSource: result.durationSource,
                    comfyPromptId: result.promptId,
                    tags: [source, 'ComfyUI'],
                    runId,
                    sessionId: ctx.session?.id || '',
                    sourceNodeId: f.nodeId,
                },
            });
            items.push(item);
            ctx.emit({ type: 'media', item, runId });
        }
        await ctx.ws.addRun(ctx.uid, { ...base, ok: true, durationMs: Date.now() - startedAt, promptId: result.promptId, outputIds: items.map(i => i.id) });
        ctx.emit({ type: 'run', phase: 'done', runId, outputIds: items.map(i => i.id) });
        return {
            ok: true,
            run_id: runId,
            duration_ms: Date.now() - startedAt,
            outputs: items.map(i => ({ gallery_id: i.id, media_type: i.mediaType, width: i.width, height: i.height })),
            note: items.length ? '成品已保存到本地素材库；可用 view_image 查看结果' : '执行完成但没有可下载的输出（PreviewImage 输出也会被下载；请检查是否有输出节点）',
        };
    } catch (err) {
        if (ctx.signal?.aborted) throw err;
        const issues = err instanceof ComfyRunError ? err.issues : [];
        await ctx.ws.addRun(ctx.uid, { ...base, ok: false, durationMs: Date.now() - startedAt, error: String(err?.message || err), issues, promptId: err?.promptId || '' });
        ctx.emit({ type: 'run', phase: 'error', runId, error: String(err?.message || err), issues });
        if (issues.length) ctx.emit({ type: 'issues', issues });
        return { ok: false, run_id: runId, error: String(err?.message || err), issues, traceback_tail: err?.traceback ? err.traceback.slice(-1800) : undefined };
    }
}

export async function executeTool(ctx, name, args) {
    const impl = TOOL_IMPL[name];
    if (!impl) return { ok: false, text: JSON.stringify({ error: `未知工具 ${name}` }) };
    try {
        const result = await impl(ctx, args && typeof args === 'object' ? args : {});
        const ok = !(result && result.ok === false);
        return { ok, text: clip(JSON.stringify(result ?? { ok: true })) };
    } catch (err) {
        if (ctx.signal?.aborted) throw err;
        return { ok: false, text: JSON.stringify({ error: String(err?.message || err) }) };
    }
}

// ============================================================================
// LLM 调用（非流式，便于可靠解析工具调用）
// ============================================================================
function toGeminiSchema(schema) {
    if (!schema || typeof schema !== 'object') return schema;
    const out = {};
    for (const [k, v] of Object.entries(schema)) {
        if (k === 'additionalProperties') continue;
        if (k === 'properties') out.properties = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, toGeminiSchema(pv)]));
        else if (k === 'items') out.items = toGeminiSchema(v);
        else out[k] = v;
    }
    return out;
}

async function callOpenAiCompat(profile, { system, history, signal, showReasoning }) {
    const root = String(profile.baseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
    const endpoint = root.endsWith('/chat/completions') ? root : `${root}/chat/completions`;
    const messages = [{ role: 'system', content: system }];
    for (const m of history) {
        if (m.role === 'user') {
            if (m.images?.length) {
                messages.push({ role: 'user', content: [{ type: 'text', text: m.content || '（见图）' }, ...m.images.map(img => ({ type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.base64}` } }))] });
            } else messages.push({ role: 'user', content: m.content || '' });
        } else if (m.role === 'assistant') {
            const msg = { role: 'assistant', content: m.content || '' };
            if (m.toolCalls?.length) msg.tool_calls = m.toolCalls.map(tc => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.args || {}) } }));
            messages.push(msg);
        } else if (m.role === 'tool') {
            messages.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content || '' });
        }
    }
    const headers = { 'Content-Type': 'application/json' };
    if (profile.apiKey) headers.Authorization = `Bearer ${String(profile.apiKey).trim()}`;
    const resp = await fetch(
        endpoint,
        {
            method: 'POST',
            headers,
            signal,
            body: JSON.stringify({
                model: profile.model,
                messages,
                tools: TOOL_DEFS.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })),
                tool_choice: 'auto',
                temperature: 0.4,
                max_tokens: 8192,
                stream: false,
            }),
        },
        { timeoutMs: 300_000, maxBytes: 32 * 1024 * 1024 },
    );
    const text = await resp.text();
    if (!resp.ok) throw new Error(`LLM 接口错误 (${resp.status})：${text.slice(0, 600)}`);
    const data = parseJsonLoose(text, null);
    const msg = data?.choices?.[0]?.message;
    if (!msg) throw new Error(`LLM 返回格式异常：${text.slice(0, 300)}`);
    const content = Array.isArray(msg.content) ? msg.content.map(p => p.text || '').join('') : String(msg.content || '');
    const toolCalls = (msg.tool_calls || []).map((tc, i) => ({
        id: tc.id || `call_${Date.now().toString(36)}_${i}`,
        name: tc.function?.name || tc.name,
        args: typeof tc.function?.arguments === 'string' ? parseJsonLoose(tc.function.arguments, {}) || {} : tc.function?.arguments || {},
    }));
    const reasoning = showReasoning && typeof msg.reasoning_content === 'string' ? msg.reasoning_content : '';
    return { content: content.replace(/<think>[\s\S]*?<\/think>/g, '').trim(), toolCalls, raw: null, reasoning, usage: data.usage || null };
}

// 当前工具循环原样回传所有 Part；会话 JSON 仅留正文、工具调用和不透明签名。
const liveGeminiParts = new WeakMap();

async function callGemini(profile, { system, history, signal, showReasoning }) {
    const key = String(profile.apiKey || '').trim();
    if (!key) throw new Error('Gemini 档案缺少 API Key');
    const root = String(profile.baseUrl || 'https://generativelanguage.googleapis.com').trim().replace(/\/+$/, '');
    const contents = [];
    const push = (role, parts) => {
        const last = contents[contents.length - 1];
        if (last && last.role === role) last.parts.push(...parts);
        else contents.push({ role, parts: [...parts] });
    };
    for (const m of history) {
        if (m.role === 'user') {
            push('user', [{ text: m.content || '（见图）' }, ...(m.images || []).map(img => ({ inlineData: { mimeType: img.mime, data: img.base64 } }))]);
        } else if (m.role === 'assistant') {
            const parts = liveGeminiParts.get(m.raw) || m.raw?.geminiParts;
            if (parts?.length) push('model', parts);
            else push('model', [...(m.content ? [{ text: m.content }] : []), ...(m.toolCalls || []).map(tc => ({ functionCall: { name: tc.name, args: tc.args || {} } }))]);
        } else if (m.role === 'tool') {
            push('user', [{ functionResponse: { name: m.name, response: { result: parseJsonLoose(m.content, { text: m.content }) } } }]);
        }
    }
    const decls = TOOL_DEFS.map(t => {
        const d = { name: t.name, description: t.description };
        if (t.parameters && Object.keys(t.parameters.properties || {}).length) d.parameters = toGeminiSchema(t.parameters);
        return d;
    });
    const generationConfig = { temperature: 0.4, maxOutputTokens: 8192 };
    const thinkingModel = /^gemini-(?:2\.5|[34](?:\.\d+)?)-(?:flash|pro|carbon|argon|hydrogen)(?:-|$)/i.test(profile.model) && !/(?:image|tts|live|audio|transcribe|computer-use)/i.test(profile.model);
    if (showReasoning && thinkingModel) generationConfig.thinkingConfig = { includeThoughts: true };
    const resp = await fetch(
        `${root}/v1beta/models/${encodeURIComponent(profile.model)}:generateContent?key=${encodeURIComponent(key)}`,
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal,
            body: JSON.stringify({
                systemInstruction: { parts: [{ text: system }] },
                contents,
                tools: [{ functionDeclarations: decls }],
                generationConfig,
            }),
        },
        { timeoutMs: 300_000, maxBytes: 32 * 1024 * 1024 },
    );
    const text = await resp.text();
    if (!resp.ok) throw new Error(`Gemini 接口错误 (${resp.status})：${text.slice(0, 600)}`);
    const data = parseJsonLoose(text, null);
    const parts = data?.candidates?.[0]?.content?.parts || [];
    if (!parts.length) {
        const reason = data?.candidates?.[0]?.finishReason || data?.promptFeedback?.blockReason || '空响应';
        throw new Error(`Gemini 未返回内容（${reason}）`);
    }
    const toolCalls = parts.filter(p => p.functionCall).map((p, i) => ({ id: `gcall_${Date.now().toString(36)}_${i}`, name: p.functionCall.name, args: p.functionCall.args || {} }));
    const content = parts.filter(p => p.text && !p.thought).map(p => p.text).join('').trim();
    const reasoning = showReasoning ? parts.filter(p => p.thought && typeof p.text === 'string').map(p => p.text).join('\n') : '';
    const raw = { geminiParts: parts.flatMap(p => {
        if (!p.thought || !p.text) return [p];
        if (p.functionCall || p.thoughtSignature) return [{ ...p, text: '' }];
        return [];
    }) };
    liveGeminiParts.set(raw, parts);
    return { content, toolCalls, raw, reasoning, usage: data.usageMetadata || null };
}

export function callLlm(profile, payload) {
    if (!profile?.model) throw new Error('AI 伙伴未选择模型：请在「连接 → AI 大语言模型 API」中配置模型');
    return profile.provider === 'gemini' ? callGemini(profile, payload) : callOpenAiCompat(profile, payload);
}

// ============================================================================
// 会话上下文组装
// ============================================================================
async function loadImagesForMessage(ctx, msg) {
    const out = [];
    for (const attId of msg.attachmentIds || []) {
        const att = (ctx.session.attachments || []).find(a => a.id === attId);
        if (!att || !att.forVision) continue;
        const file = att.visionFile || att.file;
        const buf = await fs.readFile(ctx.ws.resolveAttachmentPath(ctx.uid, ctx.session.id, file)).catch(() => null);
        if (!buf) continue;
        const ext = file.split('.').pop().toLowerCase();
        out.push({ mime: MIME_BY_EXT[ext] || 'image/png', base64: buf.toString('base64') });
    }
    return out;
}

/** 截取最近的消息，保证不以孤立的 tool 消息开头；仅最近 2 条带图消息真正附图 */
async function buildHistory(ctx, sendImages) {
    let msgs = (ctx.session.messages || []).filter(m => !m.uiOnly);
    if (msgs.length > 70) msgs = msgs.slice(-70);
    while (msgs.length && msgs[0].role !== 'user') msgs.shift();
    const withImgIdx = [];
    msgs.forEach((m, i) => {
        if (m.role === 'user' && ((m.attachmentIds || []).length || m.inlineImages?.length)) withImgIdx.push(i);
    });
    const keep = new Set(withImgIdx.slice(-2));
    const out = [];
    for (let i = 0; i < msgs.length; i++) {
        const m = msgs[i];
        if (m.role === 'user') {
            let images = [];
            if (sendImages && keep.has(i)) {
                images = m.inlineImages?.length ? m.inlineImages : await loadImagesForMessage(ctx, m);
            }
            const note = !keep.has(i) && (m.attachmentIds || []).length ? '\n（此消息的图片附件已在更早轮次提供）' : '';
            out.push({ role: 'user', content: `${m.llmContent || m.content || ''}${note}`, images });
        } else if (m.role === 'assistant') out.push({ role: 'assistant', content: m.content || '', toolCalls: m.toolCalls || [], raw: m.raw || null });
        else if (m.role === 'tool') out.push({ role: 'tool', toolCallId: m.toolCallId, name: m.name, content: m.content || '' });
    }
    return out;
}

async function buildSystemPrompt(ctx, userName = '导演') {
    const skillIds = ctx.session.skillIds?.length ? ctx.session.skillIds : DEFAULT_SKILLS[ctx.session.kind] || DEFAULT_SKILLS.workshop;
    const skills = [];
    for (const id of skillIds) {
        const s = await ctx.ws.getSkill(ctx.uid, id);
        if (s) skills.push(s);
    }
    const memory = (await ctx.ws.listMemory(ctx.uid)).slice(0, 40);
    const g = ctx.session.graph || {};
    const graphText = JSON.stringify(summarizeGraphForLlm(g, 160));
    const modeText =
        ctx.session.kind === 'edit'
            ? [
                  '【当前模式：局部精修】用户在画布上载入了底图并可能圈选了区域、写了批注。每条用户消息会附带「画布上下文」：附件 ID（base=底图 <Picture 1>；ref=参考图 <Picture 2..N>；mask=白色为需要修改的区域；overlay=带彩色编号标注的预览图，仅供你理解意图，不要上传给 ComfyUI）以及九宫格位置与批注。',
                  '工作方式：理解意图 → 选合适的技能模板 → comfy_upload_image 上传底图/参考图/蒙版 → 加载模板并填变量 → 按需 workflow_edit 补参考图连线 → workflow_run → 用 view_image 检查成品，不满意就调整再跑。',
                  '如果用户只是讨论或提问，不需要出图，直接回答即可。',
              ].join('\n')
            : [
                  '【当前模式：节点工坊】用户正在可视化画布上搭建/调试 ComfyUI 工作流，你看到的「当前工作流」就是画布上的内容，你的每次 workflow_edit 都会实时显示在用户画布上。',
                  '用户报错求助时：先 workflow_validate 并结合报错信息定位 → 用 comfy_node_info / comfy_list_models 核实 → 最小改动修复 → 再次校验 → 用户同意或要求时再 workflow_run。',
                  '新建工作流时：先搜索节点、确认模型文件名，再一次性用 workflow_edit 批量搭建。',
              ].join('\n');
    return [
        `你是「Qin」，Qin图视工作室内置的 ComfyUI 工作流 AI 伙伴，直接调用工具操作用户的 ComfyUI（${ctx.comfyBase}）。用户称呼：${userName}。`,
        '始终用简体中文回复，语气轻松专业、简洁直接；涉及修改时说明改了什么、为什么。工具调用失败时阅读错误并自行修正，不要编造节点名、模型名或端口名。',
        '所有生成结果都会自动保存在用户本地素材库，工作流快照保存在本地运行记录中。',
        modeText,
        skills.length
            ? `\n【已启用技能】\n${skills
                  .map(s => `### ${s.name}（skill_id=${s.id}）\n${s.instructions}\n${(s.templates || []).length ? `可用模板：${s.templates.map(t => `${t.id}（${t.name}：${t.description}）`).join('；')}` : ''}`)
                  .join('\n\n')}`
            : '',
        memory.length ? `\n【长期记忆】\n${memory.map(m => `- ${m.text}`).join('\n')}` : '',
        `\n【当前工作流】${Object.keys(g).length} 个节点${graphText.length < 9000 ? `：\n${graphText}` : '（较大，需要时调用 workflow_get）'}`,
    ]
        .filter(Boolean)
        .join('\n');
}

/**
 * 运行一轮对话（用户消息 → 多步工具调用 → 最终回复），所有事件通过 emit 推送，消息实时落盘
 */
export async function runAgentTurn(ctx, {
    profile, userMessage, maxSteps = 16, sendImages = true, showReasoning = false, userName,
    persistSession = () => ctx.ws.saveSession(ctx.uid, ctx.session),
}) {
    const now = () => Date.now();
    const pushMsg = async (msg, reasoning) => {
        ctx.signal?.throwIfAborted();
        const m = { id: `m_${now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`, at: now(), ...msg };
        ctx.session.messages.push(m);
        ctx.emit({ type: 'message', message: publicMessage(m), ...(reasoning ? { reasoning } : {}) });
        await persistSession();
        return m;
    };

    await pushMsg({ role: 'user', ...userMessage });
    if (ctx.session.messages.filter(m => m.role === 'user').length === 1 && (!ctx.session.title || ctx.session.title === '新会话')) {
        ctx.session.title = String(userMessage.content || '新会话').replace(/\s+/g, ' ').slice(0, 40) || '新会话';
    }

    for (let step = 0; step < maxSteps; step++) {
        ctx.signal?.throwIfAborted();
        ctx.emit({ type: 'thinking', step: step + 1 });
        const system = await buildSystemPrompt(ctx, userName);
        const history = await buildHistory(ctx, sendImages);
        if (ctx.pendingImages.length) {
            history.push({ role: 'user', content: `[工具附加图片] ${ctx.pendingImages.map(p => p.label).join('、')}`, images: ctx.pendingImages.map(p => ({ mime: p.mime, base64: p.base64 })) });
        }
        const reply = await callLlm(profile, { system, history, signal: ctx.signal, showReasoning });
        if (ctx.pendingImages.length) {
            // 将查看过的图片作为一条会话消息保存（下次构建历史时自然带上）
            const imgs = ctx.pendingImages.splice(0);
            ctx.session.messages.splice(ctx.session.messages.length, 0, {
                id: `m_${now().toString(36)}_img`,
                at: now(),
                role: 'user',
                content: `[工具附加图片] ${imgs.map(p => p.label).join('、')}`,
                inlineImages: imgs.map(p => ({ mime: p.mime, base64: p.base64 })),
                synthetic: true,
            });
        }
        await pushMsg({ role: 'assistant', content: reply.content, toolCalls: reply.toolCalls, raw: reply.raw }, reply.reasoning);
        if (!reply.toolCalls.length) return { finished: true, steps: step + 1 };

        for (const tc of reply.toolCalls) {
            ctx.signal?.throwIfAborted();
            ctx.emit({ type: 'tool_start', toolCallId: tc.id, name: tc.name, args: tc.args });
            const r = await executeTool(ctx, tc.name, tc.args);
            await pushMsg({ role: 'tool', toolCallId: tc.id, name: tc.name, content: r.text, ok: r.ok });
        }
    }
    await pushMsg({ role: 'assistant', content: `（已达到单轮最多 ${maxSteps} 步工具调用上限，先暂停。回复「继续」我会接着做。）`, toolCalls: [] });
    return { finished: false, steps: maxSteps };
}

/** 去掉大体积字段后返回给前端展示 */
export function publicMessage(m) {
    const { raw, inlineImages, llmContent, ...rest } = m;
    return { ...rest, hasInlineImages: Boolean(inlineImages?.length) };
}

export function publicSession(s) {
    return { ...s, messages: (s.messages || []).map(publicMessage), uploadCache: undefined };
}

export function resolveAgentComfyUrl(config, override = '') {
    if (override) return override;
    const a = config?.agent || {};
    if (a.comfyTarget === 'custom' && a.customComfyUrl) return a.customComfyUrl;
    if (a.comfyTarget === 'video') return config?.video?.comfyUrl || config?.comfyUrl || 'http://127.0.0.1:8188';
    if (a.comfyTarget === 'director') return config?.director?.comfyUrl || config?.comfyUrl || 'http://127.0.0.1:8188';
    return config?.comfyUrl || 'http://127.0.0.1:8188';
}

export function resolveAgentLlmProfile(config, profileId = '', model = '', kind = '') {
    const profiles = config?.llm?.profiles || [];
    const scope = kind === 'edit' ? 'director' : kind;
    const selection = config?.llm?.modelSelections?.[scope];
    const savedProfile = profiles.find(p => p.id === selection?.profileId);
    const id = profileId || savedProfile?.id || config?.agent?.llmProfileId || config?.llm?.activeProfileId;
    const configuredProfile = profiles.find(p => p.id === id);
    const requestedModel = typeof model === 'string' ? model.trim() : '';
    if (profileId && !configuredProfile && requestedModel) return null;
    const profile = configuredProfile || profiles[0];
    if (!profile) return null;
    const selectedModel = !profileId && savedProfile ? selection.model : '';
    return { ...profile, model: requestedModel || selectedModel || profile.model };
}

export function isLinkArg(v) {
    return isLinkValue(v);
}
