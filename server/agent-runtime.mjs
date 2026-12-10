/**
 * Qin图视工作室 —— AI 伙伴 Agent 运行时
 * - OpenAI、Anthropic 和 Gemini 原生工具调用
 * - 一组 ComfyUI 操作工具（同一份定义同时供应用内 AI 伙伴与 /api/mcp MCP 服务使用）
 * - 会话持久化：每一步消息、工具调用、工作流变更都实时落盘，可随时查询历史与继续调试
 */

import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
    createLlmSessionKey, decodeAnthropicMessage, fetchAnthropicMessages, fetchGeminiContent, fetchOpenAiChat, getOpenAiRequestInfo,
    normalizeLlmUsage, readAnthropicMessage, readGeminiContent, readLlmRequestInfo, readOpenAiChat,
} from './llm-protocol.mjs';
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
import { redactDiagnostic } from '../public/js/core/error-diagnostics.js';
import { withLlmProtocol } from '../public/js/core/llm-profile.js';
import { validateGraph } from '../public/js/core/workflow-validate.js';
import { probeImageDimensions } from './cloud-media-proxy.mjs';
import { createWebResearch, WEB_RESEARCH_TOOLS } from './agent-web-research.mjs';
import { isRetryablePollError, parseRetryAfter } from './poll-retry.mjs';
import { summarizeActionArgs } from './agent-actions.mjs';
import { COMFY_WORKSHOP_EFFECTS, COMFY_WORKSHOP_TOOLS, executeComfyWorkshopTool } from './comfy-workshop-admin.mjs';

const DEFAULT_SKILLS = {
    edit: ['builtin_comfy_core', 'builtin_h3_edit', 'builtin_moss_refine'],
    workshop: ['builtin_comfy_core', 'builtin_video_debug'],
    mcp: ['builtin_comfy_core'],
};
const MAX_TOOL_RESULT_CHARS = 14000;
const HISTORY_HIGH_WATER = 80;
const HISTORY_TRIM_BATCH = 20;
const HISTORY_HARD_WATER = 160;
const HISTORY_HARD_BYTES = 24 * 1024 * 1024;
const IMAGE_MESSAGE_HIGH_WATER = 6;
const IMAGE_MESSAGE_LOW_WATER = 4;
const IMAGE_BYTES_HIGH_WATER = 12 * 1024 * 1024;
const IMAGE_BYTES_LOW_WATER = 8 * 1024 * 1024;
const MIME_BY_EXT = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
const LLM_LIMITS = { timeoutMs: 300_000, maxBytes: 32 * 1024 * 1024 };
const LLM_RETRIES = 2;

// ============================================================================
// 工具定义（JSON Schema，OpenAI / Gemini / MCP 共用）
// ============================================================================
export const TOOL_DEFS = [
    { name: 'comfy_status', description: '查看当前 ComfyUI 的连接状态、版本、显卡显存与队列长度。', parameters: { type: 'object', properties: {} } },
    {
        name: 'comfy_search_nodes',
        description: '搜索已安装节点以确认 class_type。首选项含接口，其他候选的端口可用 comfy_node_info 查。已知多个独立关键词、节点或模型目录时，在同一次回复中发出各个查询工具调用。',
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
        name: 'workflow_test',
        description: '在副本上试跑，常见原生图像节点只输出临时预览，保留耗时记录。调参比较时优先使用；遇到其他输出或有副作用的节点，将说明实际影响。',
        parameters: { type: 'object', properties: { note: { type: 'string', description: '试跑原因和要验证的结果' } } },
    },
    {
        name: 'workflow_run',
        description: '把当前工作流提交到 ComfyUI，成品自动下载到本地素材库。返回后台任务 ID 时可在等待期间查询任务状态。工作室 AI 伙伴会在原会话验收后台任务，失败会记录出错节点和原因。',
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
        description: '查看一张图片以审阅结果。source：gallery:<作品ID>、attachment:<附件ID> 或 preview:<本轮试跑预览 ID>。',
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
    {
        name: 'background_task_status',
        description: '查询当前对话的后台任务或单条任务。用户询问进度时先查此工具；已提交的任务会自动回报，无需再提交。',
        parameters: { type: 'object', properties: { action_id: { type: 'string' } } },
    },
    ...COMFY_WORKSHOP_TOOLS,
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

async function readVisionImage(ctx, source) {
    const preview = source.startsWith('preview:') && ctx.actions?.getPreview(ctx.uid, source.slice(8));
    if (source.startsWith('preview:') && (!preview || preview.mediaType !== 'image' || preview.sessionId !== ctx.session.id)) {
        throw new Error('这张试跑预览已失效或不属于当前会话。');
    }
    const image = preview || await readSourceImage(ctx, source);
    const buffer = image.visionBuffer || image.buffer;
    if (buffer.length > IMAGE_BYTES_HIGH_WATER) throw new Error('图片过大（>12MB），无法发送给视觉模型');
    return { buffer, label: image.label, mime: image.visionBuffer ? 'image/jpeg' : MIME_BY_EXT[image.ext] || 'image/png' };
}

export async function collectBackgroundReviewMedia(ctx, action, sendImages) {
    let outputs;
    try {
        outputs = JSON.parse(action.result?.text || '{}')?.outputs;
    } catch {
        // 工具摘要超过文本上限时，正式成品仍可从任务产出清单定位。
    }
    if (!Array.isArray(outputs)) outputs = (action.media || []).map(item => ({ gallery_id: item.id, media_type: item.mediaType }));
    const imageOutputs = outputs.filter(item => item?.media_type === 'image');
    const videoCount = outputs.filter(item => item?.media_type === 'video').length;
    const images = [];
    if (sendImages && action.status === 'completed' && ['workflow_run', 'workflow_test'].includes(action.name)) {
        let bytes = 0;
        for (const item of imageOutputs.slice(0, 4)) {
            const source = item.preview_id ? `preview:${item.preview_id}` : item.gallery_id ? `gallery:${item.gallery_id}` : '';
            if (!source) continue;
            ctx.signal?.throwIfAborted();
            const image = await readVisionImage(ctx, source).catch(() => null);
            if (!image || bytes + image.buffer.length > IMAGE_BYTES_HIGH_WATER) continue;
            bytes += image.buffer.length;
            images.push({ source, mime: image.mime, base64: image.buffer.toString('base64') });
        }
    }
    return { images, imageCount: imageOutputs.length, videoCount };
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
        const results = searchNodes(info, query, Math.min(40, Math.max(1, Number(limit) || 20)));
        // MCP 调用方沿用完整接口。伙伴会话只在新检索时生成摘要，旧工具消息逐字回放。
        if (ctx.session?.kind === 'mcp') return { results };
        const exact = String(query || '').trim().toLowerCase();
        return { results: results.map((node, index) => {
            if (index === 0 || node.class_type.toLowerCase() === exact || String(node.display_name).toLowerCase() === exact) return node;
            return {
                class_type: node.class_type,
                ...(node.display_name !== node.class_type ? { display_name: node.display_name } : {}),
                ...(node.category ? { category: node.category } : {}),
                ...(node.output_node ? { output_node: true } : {}),
            };
        }) };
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
        const originalGraph = ctx.session.graph;
        const info = await getInfo(ctx);
        if (ctx.session.graph !== originalGraph) throw new Error('画布已变化，请按当前工作流重新提出改动。');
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
        const originalGraph = ctx.session.graph;
        const skill = await ctx.ws.getSkill(ctx.uid, skill_id);
        if (ctx.session.graph !== originalGraph) throw new Error('画布已变化，请在当前工作流上重新加载模板。');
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
    async workflow_test(ctx, { note }) {
        const graph = previewGraph(ctx.session.graph || {});
        const info = await getInfo(ctx);
        const issues = validateGraph(graph, info).filter(i => i.level === 'error');
        if (issues.length) {
            ctx.emit({ type: 'issues', issues });
            return { ok: false, stage: 'static_validation', issues };
        }
        return runGraphAndSave(ctx, graph, { note, source: '工坊试跑', preview: true });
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
            const originalGraph = ctx.session.graph;
            const wf = await ctx.ws.getWorkflow(ctx.uid, id);
            if (ctx.session.graph !== originalGraph) throw new Error('画布已变化，请在当前工作流上重新打开模板。');
            if (!wf) throw new Error(`本地工作流 ${id} 不存在`);
            ctx.session.workflowId = wf.id;
            ctx.session.layout = wf.layout || {};
            setGraph(ctx, wf.graph, `打开本地工作流 ${wf.name}`);
            return { opened: wf.name, node_count: Object.keys(wf.graph || {}).length };
        }
        return { workflows: (await ctx.ws.listWorkflows(ctx.uid)).slice(0, 60) };
    },
    async view_image(ctx, { source }) {
        if (ctx.sendImages === false) return { ok: false, error: '此会话已关闭向模型发送图片' };
        const image = await readVisionImage(ctx, source);
        ctx.pendingImages.push({ label: image.label ? `${source}（${image.label}）` : source, mime: image.mime, base64: image.buffer.toString('base64') });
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
    async background_task_status(ctx, { action_id }) {
        const tasks = ctx.actions?.forSession(ctx.uid, ctx.session.id) || [];
        if (!action_id) return { tasks: tasks.slice(0, 10).map(({ action_id, label, status, target, progress, review_status }) => ({ action_id, label, status, target, progress, review_status })) };
        const task = tasks.find(item => item.action_id === action_id);
        if (!task) return { ok: false, error: '当前会话没有这项后台任务。' };
        const { media, changes, ...status } = task;
        return status;
    },
};

const READ_ONLY_TOOLS = new Set([
    ...WEB_RESEARCH_TOOLS.map(tool => tool.name),
    ...Object.keys(COMFY_WORKSHOP_EFFECTS).filter(name => COMFY_WORKSHOP_EFFECTS[name] === 'read'),
    'comfy_status', 'comfy_search_nodes', 'comfy_node_info', 'comfy_list_models', 'comfy_history',
    'workflow_get', 'workflow_validate', 'skill_list', 'skill_get', 'runs_list', 'background_task_status',
]);

const REVIEW_TOOLS = new Set(['background_task_status', 'view_image', 'comfy_status', 'comfy_search_nodes', 'comfy_node_info', 'comfy_list_models', 'comfy_resolve_dependencies', 'runs_list', 'workflow_benchmark_compare']);

const ADMIN_EFFECTS = {
    download_model: '从所列来源把模型写入目标算力的模型目录。',
    install_node: '在目标算力的 ComfyUI 环境安装节点包和它声明的依赖。',
    restart: '重启当前算力端的 ComfyUI，连接会短暂中断。',
    startup_change: '改变目标 ComfyUI 下次启动时使用的配置。',
};

const ACTION_VALIDATION = {
    download_model: '核对模型来源和目标端安装状态，本机文件下载还会校验 SHA-256。',
    install_node: '检查注册包版本和目标端是否已经加载对应节点类。',
    restart: '等待服务恢复，并重新读取节点定义。',
    startup_change: '回读性能配置，核对版本、实际值和是否待重启。',
    run_with_writes: '查看节点运行结果、耗时与素材库条目。',
    isolated_test: '查看临时预览、节点执行和分阶段耗时。',
};

const ACTION_LABELS = {
    comfy_status: '检查算力状态', comfy_search_nodes: '搜索已安装节点', comfy_node_info: '查看节点接口', comfy_list_models: '列出模型',
    comfy_upload_image: '上传素材到算力端', workflow_get: '查看工作流', workflow_edit: '修改工作流草稿', workflow_set_json: '替换工作流草稿',
    workflow_validate: '校验工作流', workflow_test: '试跑工作流', workflow_run: '正式运行并入库', workflow_save: '保存工作流',
    comfy_model_download: '下载模型', comfy_install_catalog_model: '从算力目录下载模型', comfy_install_node: '安装节点包', comfy_restart: '重启算力服务',
    comfy_set_startup_options: '修改启动配置', view_image: '读取审阅图片', memory_add: '写入长期记忆',
};

const PREVIEW_NODES = new Set([
    'CheckpointLoaderSimple', 'CLIPLoader', 'DualCLIPLoader', 'CLIPTextEncode', 'CLIPTextEncodeSDXL', 'CLIPSetLastLayer',
    'UNETLoader', 'VAELoader', 'LoraLoader', 'LoraLoaderModelOnly', 'KSampler', 'KSamplerAdvanced', 'KSamplerSelect',
    'VAEEncode', 'VAEEncodeForInpaint', 'VAEDecode', 'VAEDecodeTiled', 'EmptyLatentImage', 'LoadImage', 'LoadImageMask',
    'ImageToMask', 'InvertMask', 'GrowMask', 'FeatherMask', 'SetLatentNoiseMask', 'ImageCompositeMasked', 'ImageScale',
    'ImageScaleBy', 'ImageCrop', 'ImageBatch', 'ControlNetLoader', 'ControlNetApplyAdvanced', 'PreviewImage', 'SaveImage',
]);

function previewGraph(graph) {
    return Object.fromEntries(Object.entries(graph).map(([id, node]) => [id, node.class_type === 'SaveImage'
        ? { class_type: 'PreviewImage', inputs: { images: node.inputs?.images } }
        : node]));
}

function actionDetails(ctx, name, args, definition) {
    const graph = ctx.session?.graph || {};
    const matchedRules = [];
    let effect = 'workspace_write';
    let impact = '写入当前工作区或所选算力端。';
    if (READ_ONLY_TOOLS.has(name) || name === 'view_image' || name === 'workflow_library' && args.action === 'list') {
        effect = 'read';
        impact = '读取信息并返回结果。';
    } else if (['workflow_edit', 'workflow_set_json', 'workflow_load_template', 'workflow_library'].includes(name)) {
        effect = 'graph_edit';
        impact = '修改当前会话的工作流草稿。';
    } else if (name === 'workflow_run' || name === 'workflow_test') {
        const nodes = Object.values(graph);
        const unverified = nodes.filter(node => !PREVIEW_NODES.has(node?.class_type));
        const unsafe = nodes.filter(node => /(?:Delete|RemoveFile|WriteConfig|ExecuteCommand|PythonExec|Shell|Terminal)/i.test(node?.class_type || ''));
        if (unsafe.length) matchedRules.push(`工作流包含高危节点：${unsafe.map(node => node.class_type).slice(0, 10).join('、')}`);
        const preview = name === 'workflow_test' && !unverified.length;
        effect = preview ? 'isolated_test' : 'run_with_writes';
        impact = preview ? '使用提交时的工作流快照试跑。保存节点改为算力端临时预览，工作室保留试跑记录。'
            : '使用提交时的工作流快照。工作流可能写入算力端文件' + (name === 'workflow_run' ? '，成品将保存至工作室素材库。' : `，需要核对这些节点的副作用：${unverified.map(node => node.class_type).slice(0, 12).join('、')}。`);
    } else if (name === 'comfy_upload_image' && ctx.session?.uploadCache?.[`${ctx.comfyBase}|${args.source}`]) {
        effect = 'read';
        impact = '复用当前算力端已上传的素材。';
    } else if (Object.hasOwn(COMFY_WORKSHOP_EFFECTS, name)) {
        effect = COMFY_WORKSHOP_EFFECTS[name];
        impact = ADMIN_EFFECTS[effect] || impact;
        if (effect === 'install_node') matchedRules.push('安装的自定义节点会在算力端加载第三方代码');
        if (effect === 'restart') matchedRules.push('重启算力服务会中断当前连接');
        if (effect === 'startup_change') matchedRules.push('修改算力服务启动配置');
    }
    const changes = summarizeActionArgs(args);
    if (name === 'workflow_edit') {
        changes.ops = changes.ops?.map(op => op?.op === 'set_input' ? { ...op, previous: summarizeActionArgs(graph[op.id]?.inputs?.[op.name]) } : op);
    }
    return {
        name, label: ACTION_LABELS[name] || name, effect, changes, impact, matched_rules: matchedRules,
        requireSemiApproval: !['read', 'graph_edit', 'isolated_test'].includes(effect),
        reason: String(args.note || args.reason || definition.description || name).slice(0, 420),
        verification: ACTION_VALIDATION[effect] || '核对工具返回结果。',
        background: ['workflow_run', 'workflow_test'].includes(name) || Object.hasOwn(ADMIN_EFFECTS, effect),
    };
}

function missingRequiredArgument(args, schema, prefix = '') {
    for (const key of schema.required || []) {
        const path = prefix + key;
        const value = Object.hasOwn(args, key) ? args[key] : null;
        if (value == null || (typeof value === 'string' && !value.trim())) return path;
        const property = schema.properties?.[key];
        if (property?.type === 'array') {
            if (!Array.isArray(value)) return path;
            if (property.items?.required?.length) {
                for (const [index, item] of value.entries()) {
                    const missing = missingRequiredArgument(item ?? {}, property.items, `${path}[${index}].`);
                    if (missing) return missing;
                }
            }
        }
    }
    return '';
}

/** 执行工作流并把产出落盘到本地素材库 + 记录运行快照（AI 工具与节点工坊手动运行共用） */
export async function runGraphAndSave(ctx, graph, { note = '', source = 'AI 伙伴', preview = false } = {}) {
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
            benchmarkTelemetry: preview,
            // 子事件类型（node / progress / cached / status / queued）放到 kind，避免覆盖外层 type: 'run'
            onEvent: ({ type: kind, ...rest }) => ctx.emit({ type: 'run', phase: 'progress', runId, kind, ...rest }),
        });
        const prompt = guessPromptFromGraph(graph);
        const items = [];
        for (const f of result.files) {
            const dims = f.mediaType === 'image' ? probeImageDimensions(f.buffer) : { width: 0, height: 0 };
            if (preview) {
                const id = ctx.actions?.savePreview(ctx.uid, { ...f, sessionId: ctx.session?.id });
                if (id) items.push({ id, mediaType: f.mediaType, ...dims, url: `/api/studio/agent/previews/${id}` });
                continue;
            }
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
        await ctx.ws.addRun(ctx.uid, { ...base, preview, ok: true, durationMs: Date.now() - startedAt, generationDurationMs: result.durationMs, generationDurationSource: result.durationSource, benchmarkTelemetry: result.benchmarkTelemetry, promptId: result.promptId, outputIds: preview ? [] : items.map(i => i.id) });
        ctx.emit({ type: 'run', phase: 'done', runId, outputIds: items.map(i => i.id) });
        return {
            ok: true,
            run_id: runId,
            duration_ms: Date.now() - startedAt,
            generation_duration_ms: result.durationMs,
            generation_duration_source: result.durationSource,
            benchmark_telemetry: result.benchmarkTelemetry,
            outputs: items.map(i => ({ ...(preview ? { preview_id: i.id, url: i.url } : { gallery_id: i.id }), media_type: i.mediaType, width: i.width, height: i.height })),
            note: preview ? '试跑完成，图片预览可用 view_image 查看。' : items.length ? '成品已保存到本地素材库；可用 view_image 查看结果' : '执行完成但没有可下载的输出（PreviewImage 输出也会被下载；请检查是否有输出节点）',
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
    if ((ctx.backgroundReviewId || ctx.statusOnly) && !REVIEW_TOOLS.has(name)) {
        return { ok: false, text: JSON.stringify({ error: '这一轮只读取任务结果和诊断。请报告当前任务，不要重新提交或改动工作流。' }) };
    }
    const researchTool = WEB_RESEARCH_TOOLS.find(tool => tool.name === name);
    if (researchTool && !ctx.webResearch) return { ok: false, text: JSON.stringify({ error: '当前会话未启用联网。' }) };
    const definition = researchTool || TOOL_DEFS.find(tool => tool.name === name);
    if (!definition) return { ok: false, invalidArguments: true, text: JSON.stringify({ error: `未知工具 ${name}` }) };
    const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    const missing = missingRequiredArgument(input, definition.parameters);
    if (missing || (name === 'comfy_search_nodes' && (typeof input.query !== 'string' || !/[^\s,，]/.test(input.query)))) {
        return {
            ok: false,
            invalidArguments: true,
            text: JSON.stringify({ error: `${name} 的必填参数 ${missing || 'query'} 缺失或无效，请补全后再调用。` }),
        };
    }
    const run = async ({ signal = ctx.signal, context = ctx, report } = {}) => {
        const toolCtx = report ? Object.assign(Object.create(context), { signal, emit: event => {
            context.emit(event);
            if (['run', 'job_progress', 'comfy_admin_progress', 'media'].includes(event.type)) report(event);
        } }) : context;
        try {
            const result = researchTool ? await context.webResearch[name](input)
                : Object.hasOwn(COMFY_WORKSHOP_EFFECTS, name) ? await executeComfyWorkshopTool(toolCtx, name, input)
                : await TOOL_IMPL[name](toolCtx, input);
            const ok = !(result && result.ok === false);
            return { ok, text: clip(JSON.stringify(result ?? { ok: true })),
                ...(result?.status === 'cancelled' ? { status: 'cancelled', message: result.message } : {}) };
        } catch (err) {
            if (signal?.aborted) throw err;
            return { ok: false, text: JSON.stringify({ error: String(err?.message || err) }) };
        }
    };
    if (!ctx.actions) return run();
    if (name === 'workflow_edit' && input.ops.length > 1 && (await ctx.actions.settings(ctx.uid)).mode === 1) {
        return { ok: false, invalidArguments: true, text: JSON.stringify({ error: '全手动档位下，每次 workflow_edit 只提交一项改动，才能逐条放行。' }) };
    }
    const action = await ctx.actions.run(ctx, actionDetails(ctx, name, input, definition), run);
    if (action.result) return { ...action.result, action };
    const waiting = ['approval_required', 'running', 'queued'].includes(action.status);
    return { ok: waiting, status: action.status, action, text: clip(JSON.stringify(action)) };
}

// ============================================================================
// LLM 调用（收到完整工具参数后才进入下一步）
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

// DeepSeek 思考模型配合工具使用时要求回传 reasoning_content。只在进程内短期保留。
const deepSeekThinking = new Map();
const DEEPSEEK_THINKING_TTL = 30 * 60_000;
const DEEPSEEK_THINKING_LIMIT = 16;
const DEEPSEEK_THINKING_CHARS = 256_000;

function deepSeekThoughtsFor(profile, sessionKey) {
    if (!profile || profile.provider === 'anthropic' || profile.provider === 'gemini') return null;
    const baseUrl = String(profile.baseUrl || '').trim();
    const official = URL.canParse(baseUrl) && new URL(baseUrl).hostname === 'api.deepseek.com';
    if (!official && !/\bdeepseek(?:[-_.]|$)/i.test(profile.model)) return null;
    const fresh = () => ({ history: new Map(), chars: 0, touchedAt: Date.now() });
    if (!sessionKey) return fresh();
    const key = crypto.createHash('sha256').update(JSON.stringify([sessionKey, baseUrl, profile.id, profile.model])).digest('hex');
    const now = Date.now();
    for (const [id, entry] of deepSeekThinking) {
        if (now - entry.touchedAt > DEEPSEEK_THINKING_TTL) deepSeekThinking.delete(id);
    }
    const entry = deepSeekThinking.get(key) || fresh();
    entry.touchedAt = now;
    deepSeekThinking.delete(key);
    deepSeekThinking.set(key, entry);
    if (deepSeekThinking.size > DEEPSEEK_THINKING_LIMIT) deepSeekThinking.delete(deepSeekThinking.keys().next().value);
    return entry;
}

function rememberDeepSeekThought(entry, messageId, text) {
    if (!entry || !text || text.length > DEEPSEEK_THINKING_CHARS) return;
    while (entry.chars + text.length > DEEPSEEK_THINKING_CHARS) {
        const [oldId, oldText] = entry.history.entries().next().value;
        entry.chars -= oldText.length;
        entry.history.delete(oldId);
    }
    entry.history.set(messageId, text);
    entry.chars += text.length;
}

function parseLlmToolArgs(value) {
    let args;
    try {
        args = typeof value === 'string' ? JSON.parse(value.trim() || '{}') : value ?? {};
    } catch {
        throw new Error('LLM 工具参数不是完整的 JSON 对象');
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('LLM 工具参数不是完整的 JSON 对象');
    return args;
}

function llmHttpError(label, response, text, apiKey) {
    return Object.assign(new Error(`${label} 接口错误 (${response.status})：${redactDiagnostic(text, [apiKey]).slice(0, 600)}`), {
        httpStatus: response.status,
        retryAfterMs: parseRetryAfter(response.headers.get('retry-after')),
    });
}

async function readLlmReply(readReply, response, { onDelta, signal, apiKey }) {
    try {
        return await readReply(response, { onDelta });
    } catch (error) {
        if (signal?.aborted) throw signal.reason;
        if (error instanceof SyntaxError) throw new Error('LLM 返回的 JSON 或工具参数不完整');
        throw new Error(redactDiagnostic(error.message || 'LLM 输出中断', [apiKey]), { cause: error });
    }
}

function visibleOpenAiDelta(onDelta) {
    if (!onDelta) return undefined;
    let pending = '';
    let inThought = false;
    return content => {
        pending += content;
        for (;;) {
            const tag = inThought ? '</think>' : '<think>';
            const at = pending.toLowerCase().indexOf(tag);
            if (at !== -1) {
                if (!inThought && at) onDelta(pending.slice(0, at));
                pending = pending.slice(at + tag.length);
                inThought = !inThought;
                continue;
            }
            // 保留被拆到下一帧的标签开头，避免把思考正文当作回复发出。
            let tail = Math.min(pending.length, tag.length - 1);
            while (tail && !tag.startsWith(pending.slice(-tail).toLowerCase())) tail--;
            const ready = pending.slice(0, pending.length - tail);
            if (!inThought && ready) onDelta(ready);
            pending = tail ? pending.slice(-tail) : '';
            return;
        }
    };
}

async function callOpenAiCompat(profile, { system, history, signal, showReasoning, sessionKey, deepSeekThoughts, onDelta, tools = TOOL_DEFS }) {
    // 加密回放绑定原会话、端点、凭据及模型，以便服务重启后还能回传给同一上游。
    const replayScope = crypto.createHmac('sha256', String(profile.apiKey || ''))
        .update(JSON.stringify([sessionKey, profile.id, profile.baseUrl, profile.model])).digest('hex');
    const messages = [{ role: 'system', content: system }];
    for (const m of history) {
        if (m.role === 'user') {
            if (m.images?.length) {
                messages.push({ role: 'user', content: [{ type: 'text', text: m.content || '（见图）' }, ...m.images.map(img => ({ type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.base64}` } }))] });
            } else messages.push({ role: 'user', content: m.content || '' });
        } else if (m.role === 'assistant') {
            const msg = { role: 'assistant', content: Object.hasOwn(m.raw || {}, 'chatContent') ? m.raw.chatContent : m.content || '' };
            if (m.raw?.responsesReplayScope === replayScope && Array.isArray(m.raw.responsesReplay)) {
                msg.responsesReplay = m.raw.responsesReplay;
            }
            if (deepSeekThoughts) msg.reasoning_content = deepSeekThoughts.history.get(m.id) || '';
            if (m.toolCalls?.length) msg.tool_calls = m.toolCalls.map((tc, index) => ({
                id: tc.id, type: 'function',
                function: { name: tc.name, arguments: m.raw?.chatToolArguments?.[index] ?? JSON.stringify(tc.args || {}) },
            }));
            messages.push(msg);
        } else if (m.role === 'tool') {
            messages.push({ role: 'tool', tool_call_id: m.toolCallId, content: [m.content, m.context].filter(Boolean).join('\n\n') });
        }
    }
    const resp = await fetchOpenAiChat(profile, {
        model: profile.model,
        messages,
        ...(tools.length ? { tools: tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })), tool_choice: 'auto' } : {}),
        temperature: 0.4,
        max_tokens: 8192,
        stream: true,
    }, { sessionKey, signal, limits: LLM_LIMITS, allowNonStreamingFallback: true });
    const redact = value => redactDiagnostic(value, [profile.apiKey]);
    if (!resp.ok) throw llmHttpError(`LLM${getOpenAiRequestInfo(resp)?.api ? ` ${getOpenAiRequestInfo(resp).api}` : ''}`, resp, await resp.text(), profile.apiKey);
    const data = await readLlmReply(readOpenAiChat, resp, { onDelta: visibleOpenAiDelta(onDelta), signal, apiKey: profile.apiKey });
    const choice = data?.choices?.[0];
    const msg = choice?.message;
    if (!msg) throw new Error(redact(data?.error?.message || 'LLM 返回格式异常，缺少模型消息'));
    if (['length', 'content_filter'].includes(choice.finish_reason)) throw new Error(`模型提前结束了回复（${choice.finish_reason}）`);
    const text = Array.isArray(msg.content) ? msg.content.map(p => p.text || '').join('') : String(msg.content || '');
    const safeText = text.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '');
    const content = safeText.trim();
    const toolCalls = (msg.tool_calls || []).map((tc, i) => {
        const name = tc.function?.name || tc.name;
        if (typeof name !== 'string' || !name.trim()) throw new Error('LLM 工具调用缺少名称');
        return {
            id: tc.id || `call_${Date.now().toString(36)}_${i}`,
            name,
            args: parseLlmToolArgs(tc.function?.arguments),
        };
    });
    if (!toolCalls.length && (!content || choice.finish_reason === 'tool_calls')) throw new Error('LLM 未返回完整的正文或工具调用');
    const providerReasoning = typeof msg.reasoning_content === 'string' ? msg.reasoning_content : '';
    const reasoning = showReasoning ? providerReasoning : '';
    const raw = {};
    if (Array.isArray(msg.responsesReplay) && msg.responsesReplay.length) {
        raw.responsesReplayScope = replayScope;
        raw.responsesReplay = msg.responsesReplay;
    } else {
        // 工具执行读解析后的对象；下一步回放上游原始参数，保留空白、转义和数值字面量。
        const originalArgs = toolCalls.map((tc, index) => {
            const value = msg.tool_calls[index].function?.arguments;
            return typeof value === 'string' && value.trim() && value !== JSON.stringify(tc.args) ? value : null;
        });
        if (originalArgs.some(value => value !== null)) raw.chatToolArguments = originalArgs;
        if (safeText !== content || msg.content === null) raw.chatContent = msg.content === null ? null : safeText;
    }
    return {
        content, toolCalls, raw: Object.keys(raw).length ? raw : null,
        reasoning, deepSeekReasoning: deepSeekThoughts ? providerReasoning : '',
        usage: normalizeLlmUsage('openai_compat', data.usage), requestInfo: getOpenAiRequestInfo(resp),
    };
}

async function callAnthropic(profile, { system, history, signal, showReasoning, sessionKey, onDelta, tools = TOOL_DEFS }) {
    const messages = [];
    const append = (role, content) => {
        const last = messages.at(-1);
        if (last?.role === role) last.content.push(...content);
        else messages.push({ role, content: [...content] });
    };
    for (const m of history) {
        if (m.role === 'user') {
            append('user', [{ type: 'text', text: m.content || '（见图）' }, ...(m.images || []).map(img => ({
                type: 'image', source: { type: 'base64', media_type: img.mime, data: img.base64 },
            }))]);
        } else if (m.role === 'assistant') {
            const blocks = m.raw?.anthropicBlocks?.length ? m.raw.anthropicBlocks : [
                ...(m.content ? [{ type: 'text', text: m.content }] : []),
                ...(m.toolCalls || []).map(tc => ({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args || {} })),
            ];
            if (blocks.length) append('assistant', blocks);
        } else if (m.role === 'tool') {
            append('user', [{
                type: 'tool_result',
                tool_use_id: m.toolCallId,
                content: [m.content, m.context].filter(Boolean).join('\n\n'),
                ...(m.ok === false ? { is_error: true } : {}),
            }]);
        }
    }
    // 伙伴发送时已保存完整用户消息和工具结果，下一步原样回放，可在本次写入最新前缀。
    const resp = await fetchAnthropicMessages(profile, {
        model: profile.model,
        system,
        messages,
        ...(tools.length ? { tools: tools.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters })), tool_choice: { type: 'auto' } } : {}),
        max_tokens: 8192,
        stream: true,
    }, { sessionKey, signal, limits: LLM_LIMITS, stableHistoryLength: messages.length, historyAnchorRole: 'user' });
    if (!resp.ok) throw llmHttpError('Anthropic', resp, await resp.text(), profile.apiKey);
    const data = await readLlmReply(readAnthropicMessage, resp, { onDelta, signal, apiKey: profile.apiKey });
    const reply = decodeAnthropicMessage(data, { showReasoning });
    if (['max_tokens', 'refusal'].includes(reply.finishReason)) throw new Error(`模型提前结束了回复（${reply.finishReason}）`);
    if (!reply.toolCalls.length && (!reply.content.trim() || reply.finishReason === 'tool_use')) throw new Error('Anthropic 未返回完整的正文或工具调用');
    for (const tool of reply.toolCalls) {
        if (!tool.id || !tool.name) throw new Error('Anthropic 工具调用缺少名称或 ID');
        tool.args = parseLlmToolArgs(tool.args);
    }
    return { ...reply, requestInfo: readLlmRequestInfo(resp, 'messages') };
}

// 当前工具循环原样回传所有 Part；会话 JSON 仅留正文、工具调用和不透明签名。
const liveGeminiParts = new WeakMap();

async function callGemini(profile, { system, history, signal, showReasoning, onDelta, tools = TOOL_DEFS }) {
    const contents = [];
    const nativeToolIds = new Set();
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
            if (parts?.length) {
                for (const part of parts) if (part.functionCall?.id) nativeToolIds.add(part.functionCall.id);
                push('model', parts);
            } else push('model', [...(m.content ? [{ text: m.content }] : []), ...(m.toolCalls || []).map(tc => ({ functionCall: { name: tc.name, args: tc.args || {} } }))]);
        } else if (m.role === 'tool') {
            push('user', [{ functionResponse: { name: m.name, ...(nativeToolIds.has(m.toolCallId) ? { id: m.toolCallId } : {}), response: {
                result: parseJsonLoose(m.content, { text: m.content }),
                ...(m.context ? { context: m.context } : {}),
            } } }]);
        }
    }
    const decls = tools.map(t => {
        const d = { name: t.name, description: t.description };
        if (t.parameters && Object.keys(t.parameters.properties || {}).length) d.parameters = toGeminiSchema(t.parameters);
        return d;
    });
    const generationConfig = { temperature: 0.4, maxOutputTokens: 8192 };
    const thinkingModel = /^gemini-(?:2\.5|[34](?:\.\d+)?)-(?:flash|pro|carbon|argon|hydrogen)(?:-|$)/i.test(profile.model) && !/(?:image|tts|live|audio|transcribe|computer-use)/i.test(profile.model);
    if (showReasoning && thinkingModel) generationConfig.thinkingConfig = { includeThoughts: true };
    const resp = await fetchGeminiContent(profile, {
        systemInstruction: { parts: [{ text: system }] },
        contents,
        ...(decls.length ? { tools: [{ functionDeclarations: decls }] } : {}),
        generationConfig,
    }, { stream: true, signal, limits: LLM_LIMITS });
    if (!resp.ok) throw llmHttpError('Gemini', resp, await resp.text(), profile.apiKey);
    const data = await readLlmReply(readGeminiContent, resp, { onDelta, signal, apiKey: profile.apiKey });
    const candidate = data?.candidates?.[0];
    const parts = candidate?.content?.parts || [];
    if (!parts.length) {
        const reason = candidate?.finishReason || data?.promptFeedback?.blockReason || '空响应';
        throw new Error(`Gemini 未返回内容（${reason}）`);
    }
    if (candidate.finishReason && candidate.finishReason !== 'STOP') throw new Error(`模型提前结束了回复（${candidate.finishReason}）`);
    const toolCalls = parts.filter(p => p.functionCall).map(({ functionCall: call }, i) => {
        if (!call.name || call.willContinue || call.partialArgs?.length) throw new Error('Gemini 返回不完整的工具调用');
        return { id: call.id || `gcall_${Date.now().toString(36)}_${i}`, name: call.name, args: parseLlmToolArgs(call.args) };
    });
    const content = parts.filter(p => p.text && !p.thought).map(p => p.text).join('').trim();
    if (!toolCalls.length && !content) throw new Error('Gemini 未返回完整的正文或工具调用');
    const reasoning = showReasoning ? parts.filter(p => p.thought && typeof p.text === 'string').map(p => p.text).join('\n') : '';
    const raw = { geminiParts: parts.flatMap(p => {
        if (!p.thought || !p.text) return [p];
        if (p.functionCall || p.thoughtSignature) return [{ ...p, text: '' }];
        return [];
    }) };
    liveGeminiParts.set(raw, parts);
    return {
        content, toolCalls, raw, reasoning, usage: normalizeLlmUsage('gemini', data.usageMetadata),
        requestInfo: readLlmRequestInfo(resp, 'streamGenerateContent'),
    };
}

export function callLlm(profile, payload) {
    if (!profile?.model) throw new Error('AI 伙伴未选择模型：请在「连接 → AI 大语言模型 API」中配置模型');
    if (profile.provider === 'gemini') return callGemini(profile, payload);
    if (profile.provider === 'anthropic') return callAnthropic(profile, payload);
    return callOpenAiCompat(profile, payload);
}

function retryableLlmError(error) {
    if (error.httpStatus) return isRetryablePollError(error);
    // 仅在转发层尚未取得 HTTP 响应时重连。收到的半截流、配置和证书问题直接交给用户处理。
    if (error.code !== 'UPSTREAM_CONNECT_FAILED' || !error.cause || error.cause.statusCode) return false;
    const cause = error.cause;
    if (cause instanceof TypeError && /fetch failed/i.test(cause.message) && cause.cause) {
        const failure = cause.cause.errors?.[0] || cause.cause;
        return isRetryablePollError(failure);
    }
    return isRetryablePollError(cause);
}

async function callAgentLlm(profile, { signal, ...payload }, onRetry) {
    const timeout = AbortSignal.timeout(LLM_LIMITS.timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    for (let retries = 0; ; retries++) {
        requestSignal.throwIfAborted();
        try {
            return await callLlm(profile, { ...payload, signal: requestSignal });
        } catch (error) {
            if (signal?.aborted) throw signal.reason;
            if (timeout.aborted) throw new Error('等待模型回复超过 5 分钟。可以继续发送消息。', { cause: error });
            if (!retryableLlmError(error)) throw error;
            if (retries === LLM_RETRIES) {
                throw new Error(`模型请求在重试 ${retries} 次后仍未完成。已保存完成的步骤，可继续发送消息。\n${redactDiagnostic(error.message, [profile.apiKey])}`, { cause: error });
            }
            // 只重试尚未接收完整结果的模型步骤，已执行的工具和会话前缀继续复用。
            const delayMs = Math.max(500 * 2 ** retries, Math.min(error.retryAfterMs ?? 0, 8_000));
            onRetry({ attempt: retries + 1, maxRetries: LLM_RETRIES, delayMs });
            await sleep(delayMs, undefined, { signal: requestSignal });
        }
    }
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

function visibleToModel(session) {
    return (session.messages || []).filter(m => !m.uiOnly);
}

function isTurnStart(message) {
    return message.role === 'user' && !message.synthetic;
}

/** 用消息 ID 在落盘截尾及重启后找回同一窗口。只在完整用户轮次边界推进。 */
function advanceHistoryAnchor(session, state) {
    const messages = visibleToModel(session);
    const previous = state.historyAnchorId;
    let offset = previous ? messages.findIndex(m => m.id === previous) : -1;
    if (offset < 0) offset = messages.findIndex(isTurnStart);
    if (offset < 0) return false;
    if (messages.length - offset > HISTORY_HIGH_WATER) {
        const target = Math.max(offset + HISTORY_TRIM_BATCH, messages.length - HISTORY_HIGH_WATER + HISTORY_TRIM_BATCH);
        const next = messages.findIndex((m, index) => index >= target && isTurnStart(m));
        const latest = next < 0 ? messages.findLastIndex(isTurnStart) : next;
        if (latest > offset) offset = latest;
    }
    state.historyAnchorId = messages[offset].id;
    return previous !== state.historyAnchorId;
}

async function historyImages(ctx, messages, state) {
    if (!ctx.sendImages) return new Map();
    const offset = Math.max(0, messages.findIndex(m => m.id === state.mediaAnchorId));
    const groups = [];
    let bytes = 0;
    for (const m of messages.slice(offset)) {
        if (m.role !== 'user') continue;
        const images = m.id === ctx.backgroundReviewMessageId ? ctx.backgroundReviewImages
            : m.inlineImages?.length ? m.inlineImages : await loadImagesForMessage(ctx, m);
        if (!images.length) continue;
        const size = images.reduce((sum, img) => sum + Buffer.byteLength(img.base64, 'base64'), 0);
        bytes += size;
        groups.push({ id: m.id, images, size });
    }
    if (groups.length > IMAGE_MESSAGE_HIGH_WATER || bytes > IMAGE_BYTES_HIGH_WATER) {
        while (groups.length > 1 && (groups.length > IMAGE_MESSAGE_LOW_WATER || bytes > IMAGE_BYTES_LOW_WATER)) {
            bytes -= groups.shift().size;
        }
        // 验收的临时图片可以挤出这次请求的旧图，但不改变前台会话的附件窗口。
        if (!ctx.backgroundReviewMessageId) state.mediaAnchorId = groups[0].id;
    }
    return new Map(groups.map(({ id, images }) => [id, images]));
}

async function buildHistory(ctx, state, memory) {
    const all = visibleToModel(ctx.session);
    const offset = Math.max(0, all.findIndex(m => m.id === state.historyAnchorId));
    const msgs = all.slice(offset);
    const attachments = await historyImages(ctx, msgs, state);
    const out = [];
    const pendingTools = new Map();
    const closeInterruptedTools = () => {
        for (const tc of pendingTools.values()) {
            out.push({ role: 'tool', toolCallId: tc.id, name: tc.name, ok: false, content: '{"error":"该工具步骤已中断，未得到执行结果"}' });
        }
        pendingTools.clear();
    };
    for (const m of msgs) {
        if (m.role !== 'tool') closeInterruptedTools();
        const context = renderPromptContext(m.promptContext, memory);
        if (m.role === 'user') {
            const images = attachments.get(m.id) || [];
            out.push({ role: 'user', content: [m.llmContent || m.content, context].filter(Boolean).join('\n\n'), images });
        } else if (m.role === 'assistant') {
            const toolCalls = m.toolCalls || [];
            out.push({ id: m.id, role: 'assistant', content: m.content || '', toolCalls, raw: m.raw || null });
            for (const tc of toolCalls) pendingTools.set(tc.id, tc);
        } else if (m.role === 'tool' && pendingTools.delete(m.toolCallId)) {
            out.push({ role: 'tool', toolCallId: m.toolCallId, name: m.name, content: m.content || '', ok: m.ok, context });
        }
    }
    closeInterruptedTools();
    return out;
}

async function readEnabledSkills(ctx) {
    const { skillIds, skillSelectionExplicit, kind } = ctx.session;
    const ids = skillSelectionExplicit || skillIds?.length ? skillIds || [] : DEFAULT_SKILLS[kind] || DEFAULT_SKILLS.workshop;
    const skills = (await Promise.all(ids.map(id => ctx.ws.getSkill(ctx.uid, id)))).filter(Boolean);
    return skills.map(s => `### ${s.name}（skill_id=${s.id}）\n${s.instructions}${(s.templates || []).length ? `\n可用模板：${s.templates.map(t => `${t.id}（${t.name}：${t.description}）`).join('；')}` : ''}`).join('\n\n');
}

function buildSystemPrompt(kind, skills) {
    const modeText =
        kind === 'edit'
            ? [
                  '【当前模式：局部精修】用户在画布上载入了底图并可能圈选了区域、写了批注。每条用户消息会附带「画布上下文」：附件 ID（base=底图 <Picture 1>；ref=参考图 <Picture 2..N>；mask=白色为需要修改的区域；overlay=带彩色编号标注的预览图，仅供你理解意图，不要上传给 ComfyUI）以及九宫格位置与批注。',
                  '工作方式：理解意图 → 选合适的技能模板 → comfy_upload_image 上传底图/参考图/蒙版 → 加载模板并填变量 → 按需 workflow_edit 补参考图连线 → workflow_run → 用 view_image 检查成品，不满意就调整再跑。',
                  '如果用户只是讨论或提问，不需要出图，直接回答即可。',
              ].join('\n')
            : [
                  '【当前模式：节点工坊】用户正在可视化画布上搭建/调试 ComfyUI 工作流，你看到的「当前工作流」就是画布上的内容，你的每次 workflow_edit 都会实时显示在用户画布上。',
                  '排错先校验并核对节点和模型，修复后用 workflow_test 验证。正式出图入库用 workflow_run。缺依赖先调用 comfy_resolve_dependencies 和 comfy_target_capabilities；按当前工具结果选择来源、版本与目标。调速用 workflow_benchmark_plan 生成对照方案和 workflow_benchmark_compare 比较。',
                  '新建工作流时：先搜索节点、确认模型文件名，再一次性用 workflow_edit 批量搭建。',
              ].join('\n');
    return [
        '你是「Qin」，Qin图视工作室内置的 ComfyUI 工作流 AI 伙伴，直接调用工具操作用户的 ComfyUI。',
        '始终用简体中文回复，语气轻松专业、简洁直接；涉及修改时说明改了什么、为什么。工具调用失败时阅读错误并自行修正，不要编造节点名、模型名或端口名。',
        '正式结果保存在用户本地素材库，试跑只提供临时预览。按工作室当前权限执行，放行、拒绝和风控暂停由工作室反馈，请准确告知用户当前状态。',
        modeText,
        '已启用技能以应用提供的最新「技能更新」为准，初始列表见下。工作流以最近的快照及后续增量为准；长期记忆用于参考，已移出的记录停止应用。',
        skills ? `\n【已启用技能】\n${skills}` : '',
    ]
        .filter(Boolean)
        .join('\n');
}

function promptFingerprint(value) {
    const json = JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
        : item);
    return crypto.createHash('sha256').update(json).digest('hex');
}

function collectPromptContext(ctx, state, { userName, skills, memory }, full) {
    const context = {};
    const skillSignature = promptFingerprint(skills);
    if ((full && skillSignature !== state.initialSkillSignature) || (state.skillSignature && skillSignature !== state.skillSignature)) {
        context.skills = skills;
    }
    state.skillSignature = skillSignature;
    if (full || state.comfyBase !== ctx.comfyBase || state.userName !== userName) {
        context.connection = `用户称呼：${userName}。当前 ComfyUI：${ctx.comfyBase}。`;
        state.comfyBase = ctx.comfyBase;
        state.userName = userName;
    }

    const graph = ctx.session.graph || {};
    const hashes = Object.fromEntries(Object.entries(graph).map(([id, node]) => [id, promptFingerprint(node)]));
    const prior = state.graphNodeHashes || {};
    const nodeIds = Object.keys(hashes);
    const changedIds = nodeIds.filter(id => full || hashes[id] !== prior[id]);
    const removedIds = full ? [] : Object.keys(prior).filter(id => !Object.hasOwn(hashes, id));
    if (full || changedIds.length || removedIds.length) {
        const updated = summarizeGraphForLlm(Object.fromEntries(changedIds.map(id => [id, graph[id]])), 160);
        const json = JSON.stringify(full ? updated : { updated, removed: removedIds });
        const detail = json.length < 9000 ? `：\n${json}` : '（变动内容较大，需要时调用 workflow_get）';
        context.graph = `【${full ? '当前工作流' : '工作流增量'}】${nodeIds.length} 个节点${detail}`;
        state.graphNodeHashes = hashes;
    }

    const memoryIds = [...memory.keys()].slice(0, 40);
    const priorMemoryIds = state.memoryIds || [];
    const added = full ? memoryIds : memoryIds.filter(id => !priorMemoryIds.includes(id));
    const removed = full ? [] : priorMemoryIds.filter(id => !memoryIds.includes(id));
    if (added.length || removed.length) context.memory = { added, removed, full };
    state.memoryIds = memoryIds;
    return Object.keys(context).length ? context : undefined;
}

function renderPromptContext(context, memory) {
    if (!context) return '';
    const sections = [];
    if (context.connection) sections.push(`【会话设置】${context.connection}`);
    if (context.skills !== undefined) sections.push(`【技能更新】\n${context.skills || '当前没有启用技能。'}`);
    if (context.graph) sections.push(context.graph);
    if (context.memory) {
        const items = context.memory.added.map(id => memory.get(id)).filter(Boolean);
        const lines = items.map(m => `- [${m.id}] ${m.text}`);
        if (context.memory.removed.length) lines.push(`移出当前记忆范围：${context.memory.removed.join('、')}`);
        if (lines.length) sections.push(`【${context.memory.full ? '长期记忆' : '长期记忆更新'}】\n${lines.join('\n')}`);
    }
    return sections.join('\n\n');
}

function summarizeTurnUsage(steps) {
    if (!steps.some(Boolean)) return null;
    const totals = {};
    for (const field of ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
        const values = steps.map(usage => usage?.[field]).filter(Number.isFinite);
        totals[field] = values.length ? values.reduce((sum, value) => sum + value, 0) : null;
    }
    const paired = steps.filter(usage => Number.isFinite(usage?.inputTokens) && Number.isFinite(usage?.cacheReadTokens));
    if (paired.length !== steps.length && steps.length > 1) {
        totals.partial = true;
        totals.inputSteps = steps.filter(usage => Number.isFinite(usage?.inputTokens)).length;
        totals.readSteps = steps.filter(usage => Number.isFinite(usage?.cacheReadTokens)).length;
        totals.totalSteps = steps.length;
        totals.cacheRateReadTokens = paired.reduce((sum, usage) => sum + usage.cacheReadTokens, 0);
        if (!paired.length) totals.cacheRateReadTokens = null;
    }
    return totals;
}

/**
 * 运行一轮对话（用户消息 → 多步工具调用 → 最终回复），所有事件通过 emit 推送，消息实时落盘
 */
function imageInputUnsupported(error) {
    if (![400, 415, 422].includes(error.httpStatus)) return false;
    const message = String(error.message || '');
    return /text[- ]only|仅支持文本|只接受文本/i.test(message) || (
        /\b(?:images?|image_url|vision|multimodal)\b|图片|图像|多模态/i.test(message) &&
        /(?:does not|doesn't) support|not supported|unsupported|not allowed|不支持|不接受/i.test(message)
    );
}

export async function runAgentTurn(ctx, {
    profile, userMessage, maxSteps = 16, sendImages = true, showReasoning = false, userName = '导演',
    backgroundReviewTextOnly,
    persistSession = () => ctx.ws.saveSession(ctx.uid, ctx.session),
}) {
    const now = () => Date.now();
    const newMessageId = () => `m_${now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const skills = await readEnabledSkills(ctx);
    const state = ctx.session.promptCacheState ||= {
        system: buildSystemPrompt(ctx.session.kind, skills),
        initialSkillSignature: promptFingerprint(skills),
    };
    const sessionKey = createLlmSessionKey(`agent-${ctx.session.kind}`, ctx.uid, ctx.session.id);
    const deepSeekThoughts = deepSeekThoughtsFor(profile, sessionKey);
    const readOnly = ctx.backgroundReviewId || ctx.statusOnly;
    ctx.webResearch = !readOnly && ctx.session.webResearchEnabled === true && ctx.session.kind !== 'mcp' ? createWebResearch(ctx.signal) : null;
    const tools = readOnly ? TOOL_DEFS.filter(tool => REVIEW_TOOLS.has(tool.name)) : ctx.webResearch ? [...TOOL_DEFS, ...WEB_RESEARCH_TOOLS] : TOOL_DEFS;
    const stepUsage = [];
    const priorToolResults = new Map();
    let stalledSteps = 0;
    let memory = new Map();
    ctx.sendImages = sendImages;
    const readPromptContext = async full => {
        memory = new Map((await ctx.ws.listMemory(ctx.uid)).map(item => [item.id, item]));
        return collectPromptContext(ctx, state, { userName, skills, memory }, full);
    };
    const pushMsg = async (msg, { id = newMessageId(), reasoning, includeContext = false } = {}) => {
        ctx.signal?.throwIfAborted();
        const m = { id, at: now(), ...msg, ...(ctx.backgroundReviewId ? { backgroundReviewId: ctx.backgroundReviewId } : {}) };
        ctx.session.messages.push(m);
        if (includeContext) {
            const newWindow = isTurnStart(m) && advanceHistoryAnchor(ctx.session, state);
            m.promptContext = await readPromptContext(newWindow);
        }
        ctx.emit({ type: 'message', message: publicMessage(m), ...(reasoning ? { reasoning } : {}) });
        await persistSession();
        return m;
    };
    const pauseTurn = async content => {
        const usage = summarizeTurnUsage(stepUsage);
        await pushMsg({ role: 'assistant', content, toolCalls: [], uiOnly: true, usage });
        return { finished: false, steps: stepUsage.length, usage };
    };

    const initialMessage = await pushMsg({ role: 'user', ...userMessage }, { includeContext: true });
    if (ctx.backgroundReviewImages?.length) ctx.backgroundReviewMessageId = initialMessage.id;
    if (!userMessage.synthetic && ctx.session.messages.filter(isTurnStart).length === 1 && (!ctx.session.title || ctx.session.title === '新会话')) {
        ctx.session.title = String(userMessage.content || '新会话').replace(/\s+/g, ' ').slice(0, 40) || '新会话';
    }

    for (let step = 0; step < maxSteps; step++) {
        ctx.signal?.throwIfAborted();
        ctx.emit({ type: 'thinking', step: step + 1 });
        if (ctx.pendingImages.length) {
            const imgs = ctx.pendingImages.splice(0);
            await pushMsg({
                role: 'user',
                content: `[工具附加图片] ${imgs.map(p => p.label).join('、')}`,
                inlineImages: imgs.map(p => ({ mime: p.mime, base64: p.base64 })),
                synthetic: true,
            }, { includeContext: true });
        } else {
            // 画布或账号记忆也可能在工具执行、保存会话期间由其它客户端更新。
            const promptContext = await readPromptContext(false);
            if (promptContext) {
                priorToolResults.clear();
                stalledSteps = 0;
                await pushMsg({ role: 'user', content: '', promptContext, synthetic: true });
            }
        }
        const mediaAnchor = state.mediaAnchorId;
        const history = await buildHistory(ctx, state, memory);
        if (state.mediaAnchorId !== mediaAnchor) await persistSession();
        // 正常超出历史软上限先完成本轮，极端请求在送往上游之前暂停。
        let contextBytes = Buffer.byteLength(state.system);
        if (history.length > HISTORY_HARD_WATER || history.some(({ images, ...message }) => {
            contextBytes += Buffer.byteLength(JSON.stringify(message));
            for (const image of images || []) contextBytes += image.base64.length + image.mime.length + 48;
            return contextBytes > HISTORY_HARD_BYTES;
        })) {
            return pauseTurn('本轮工作流上下文已达到发送上限。请分步提问、减少传给模型的图片，或开启新会话后继续。');
        }
        const messageId = newMessageId();
        let streamed = false;
        const onDelta = delta => {
            ctx.signal?.throwIfAborted();
            streamed = true;
            ctx.emit({ type: 'message_delta', messageId, delta });
        };
        let reply;
        const requestReply = requestHistory => callAgentLlm(profile, {
            system: state.system, history: requestHistory, signal: ctx.signal, showReasoning, sessionKey, deepSeekThoughts, tools, onDelta,
        }, retry => ctx.emit({ type: 'retry', step: step + 1, ...retry }));
        try {
            try {
                reply = await requestReply(history);
            } catch (error) {
                if (!ctx.backgroundReviewId || !ctx.sendImages || streamed || !history.some(message => message.images?.length) || !imageInputUnsupported(error)) throw error;
                ctx.sendImages = false;
                ctx.backgroundReviewImageFallback = '当前模型不接受图片，本次仅核对执行结果和产物信息。';
                if (backgroundReviewTextOnly) initialMessage.content = backgroundReviewTextOnly();
                initialMessage.llmContent = `${initialMessage.content}\n${ctx.backgroundReviewImageFallback} 请按纯文本验收，不要描述画面。`;
                await persistSession();
                reply = await requestReply(await buildHistory(ctx, state, memory));
            }
        } catch (error) {
            if (streamed) ctx.emit({ type: 'message_delta_clear', messageId });
            throw error;
        }
        stepUsage.push(reply.usage);
        const finished = !reply.toolCalls.length;
        const usage = finished ? summarizeTurnUsage(stepUsage) : null;
        const content = finished && ctx.backgroundReviewImageFallback && reply.content?.trim()
            ? `${ctx.backgroundReviewImageFallback}\n\n${reply.content}` : reply.content;
        const assistant = await pushMsg({
            role: 'assistant', content, toolCalls: reply.toolCalls, raw: reply.raw,
            requestUsage: reply.usage ?? null, ...(reply.requestInfo ? { requestInfo: reply.requestInfo } : {}),
            ...(finished ? { usage } : {}),
        }, { id: messageId, reasoning: reply.reasoning });
        rememberDeepSeekThought(deepSeekThoughts, assistant.id, reply.deepSeekReasoning);
        if (finished) return { finished, steps: step + 1, usage };

        let allRepeated = true;
        let backgroundAction;
        for (const tc of reply.toolCalls) {
            ctx.signal?.throwIfAborted();
            if (backgroundAction) {
                await pushMsg({ role: 'tool', toolCallId: tc.id, name: tc.name, ok: false,
                    content: JSON.stringify({ status: 'deferred', note: '当前轮已交回对话控制权。本条工具未执行。', action_id: backgroundAction.action_id }) });
                continue;
            }
            ctx.emit({ type: 'tool_start', toolCallId: tc.id, name: tc.name, args: tc.args });
            const r = await executeTool(ctx, tc.name, tc.args);
            if (r.action?.background && ['queued', 'running'].includes(r.status)) backgroundAction = r.action;
            const comparable = r.invalidArguments || READ_ONLY_TOOLS.has(tc.name);
            const key = comparable ? promptFingerprint([tc.name, tc.args]) : '';
            const repeated = comparable && priorToolResults.get(key) === r.text;
            if (comparable) priorToolResults.set(key, r.text);
            else priorToolResults.clear();
            const content = repeated && r.ok
                ? JSON.stringify({ note: '本轮已用相同参数查询，结果与之前完全相同。请使用已有结果继续，或调整查询参数。' })
                : r.text;
            const toolMessage = await pushMsg({ role: 'tool', toolCallId: tc.id, name: tc.name, content, ok: r.ok }, { includeContext: true });
            if (toolMessage.promptContext) priorToolResults.clear();
            allRepeated &&= repeated && !toolMessage.promptContext;
        }
        if (backgroundAction) {
            const usage = summarizeTurnUsage(stepUsage);
            await pushMsg({ role: 'assistant', content: `「${backgroundAction.label}」已转到后台。你可以继续发消息，任务结束后我会回来验收。`,
                toolCalls: [], uiOnly: true, usage });
            return { finished: true, pausedForBackground: true, actionId: backgroundAction.action_id, steps: step + 1, usage };
        }
        stalledSteps = allRepeated ? stalledSteps + 1 : 0;
        if (stalledSteps >= 2) {
            return pauseTurn('模型连续重复相同的工具请求，结果没有变化，已暂停这一轮。可以补充节点名或模型目录后继续。');
        }
    }
    const usage = summarizeTurnUsage(stepUsage);
    await pushMsg({ role: 'assistant', content: `（已达到单轮最多 ${maxSteps} 步工具调用上限，先暂停。回复「继续」我会接着做。）`, toolCalls: [], usage });
    return { finished: false, steps: maxSteps, usage };
}

/** 去掉大体积字段后返回给前端展示 */
export function publicMessage(m) {
    const { raw, inlineImages, llmContent, promptContext, ...rest } = m;
    return { ...rest, hasInlineImages: Boolean(inlineImages?.length) };
}

export function publicSession(s) {
    const { promptCacheState, uploadCache, ...rest } = s;
    return { ...rest, messages: (s.messages || []).map(publicMessage) };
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
    const selected = savedProfile?.id === profile.id ? selection : null;
    return withLlmProtocol({ ...profile, model: requestedModel || selected?.model || profile.model }, selected?.provider);
}

export function isLinkArg(v) {
    return isLinkValue(v);
}
