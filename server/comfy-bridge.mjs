/**
 * Qin图视工作室 —— 服务端 ComfyUI 桥接层（AI Agent / MCP / 节点工坊运行共用）
 * 由服务端直接访问本地或云端 ComfyUI：节点定义缓存、节点搜索、模型列表、上传、提交执行、
 * WebSocket 实时进度 + /history 轮询兜底、结构化报错解析，以及把成品下载落盘到本地私有资产库。
 */

import { fetchUpstream as fetch, assertOriginAllowed } from './outbound-policy.mjs';
import { issuesFromComfyError } from '../public/js/core/workflow-validate.js';
import { getNodeSpec } from '../public/js/core/graph-ops.js';
import { createComfyExecutionTiming } from '../public/js/core/comfy-timing.js';
import { submitComfyWithTela } from './tela-workspace.mjs';

const OBJECT_INFO_TTL = 10 * 60 * 1000;
const objectInfoCache = new Map(); // origin -> { at, data }
const MiB = 1024 * 1024;

export class ComfyRunError extends Error {
    constructor(message, { issues = [], traceback = '', raw = null, promptId = '' } = {}) {
        super(message);
        this.name = 'ComfyRunError';
        this.issues = issues;
        this.traceback = traceback;
        this.raw = raw;
        this.promptId = promptId;
    }
}

export function normalizeComfyBase(url) {
    const raw = String(url || 'http://127.0.0.1:8188').trim().replace(/\/+$/, '');
    const withProto = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
    const u = new URL(withProto);
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

async function comfyJson(base, pathName, init = {}, limits) {
    const resp = await fetch(`${base}${pathName}`, init, limits);
    const text = await resp.text();
    let data = null;
    try {
        data = text ? JSON.parse(text) : null;
    } catch {
        data = null;
    }
    if (!resp.ok) {
        const err = new Error(`ComfyUI ${pathName} 返回 ${resp.status}：${text.slice(0, 400)}`);
        err.status = resp.status;
        err.payload = data;
        throw err;
    }
    return data;
}

export async function getObjectInfo(baseUrl, { force = false } = {}) {
    const base = normalizeComfyBase(baseUrl);
    const hit = objectInfoCache.get(base);
    if (!force && hit && Date.now() - hit.at < OBJECT_INFO_TTL) return hit.data;
    const data = await comfyJson(base, '/object_info', {}, { timeoutMs: 60_000, maxBytes: 160 * MiB });
    objectInfoCache.set(base, { at: Date.now(), data: data || {} });
    return data || {};
}

export async function getSystemStatus(baseUrl) {
    const base = normalizeComfyBase(baseUrl);
    const [stats, queue] = await Promise.all([
        comfyJson(base, '/system_stats', { signal: AbortSignal.timeout(6000) }),
        comfyJson(base, '/queue', { signal: AbortSignal.timeout(6000) }).catch(() => null),
    ]);
    const dev = Array.isArray(stats?.devices) ? stats.devices[0] : null;
    return {
        baseUrl: base,
        comfyuiVersion: stats?.system?.comfyui_version || '',
        pythonVersion: stats?.system?.python_version || '',
        pytorchVersion: stats?.system?.pytorch_version || '',
        device: dev ? { name: dev.name, vramTotalGB: +(Number(dev.vram_total || 0) / 1024 ** 3).toFixed(1), vramFreeGB: +(Number(dev.vram_free || 0) / 1024 ** 3).toFixed(1) } : null,
        queueRunning: Array.isArray(queue?.queue_running) ? queue.queue_running.length : 0,
        queuePending: Array.isArray(queue?.queue_pending) ? queue.queue_pending.length : 0,
    };
}

/** 按关键词搜索节点类型（名称 / 显示名 / 分类 / 描述加权） */
export function searchNodes(objectInfo, query, limit = 25) {
    const tokens = String(query || '').toLowerCase().split(/[\s,，]+/).filter(Boolean);
    const results = [];
    for (const [cls, info] of Object.entries(objectInfo || {})) {
        const name = cls.toLowerCase();
        const disp = String(info?.display_name || '').toLowerCase();
        const cat = String(info?.category || '').toLowerCase();
        const desc = String(info?.description || '').toLowerCase();
        let score = 0;
        for (const t of tokens) {
            if (name === t) score += 20;
            else if (name.includes(t)) score += 8;
            if (disp.includes(t)) score += 6;
            if (cat.includes(t)) score += 3;
            if (desc.includes(t)) score += 1;
        }
        if (tokens.length === 0) score = 1;
        if (score > 0) results.push({ cls, info, score });
    }
    results.sort((a, b) => b.score - a.score || a.cls.localeCompare(b.cls));
    return results.slice(0, limit).map(({ cls, info }) => {
        const spec = getNodeSpec(objectInfo, cls);
        return {
            class_type: cls,
            display_name: info?.display_name || cls,
            category: info?.category || '',
            inputs: (spec?.inputs || []).filter(i => !i.isWidget).map(i => `${i.name}:${i.type}${i.required ? '' : '?'}`).join(', '),
            widgets: (spec?.inputs || []).filter(i => i.isWidget).map(i => i.name).join(', '),
            outputs: (spec?.outputs || []).map((o, idx) => `[${idx}]${o.name}:${o.type}`).join(', '),
            output_node: Boolean(spec?.outputNode),
        };
    });
}

/** 节点接口详情（给 LLM 阅读，COMBO 选项过长时截断） */
export function describeNode(objectInfo, classType, maxOptions = 60) {
    const spec = getNodeSpec(objectInfo, classType);
    if (!spec) return null;
    return {
        class_type: spec.classType,
        display_name: spec.displayName,
        category: spec.category,
        description: spec.description.slice(0, 600),
        output_node: spec.outputNode,
        inputs: spec.inputs.map(i => ({
            name: i.name,
            type: i.type,
            required: i.required,
            widget: i.isWidget,
            default: i.default,
            min: i.min,
            max: i.max,
            options: i.options ? (i.options.length > maxOptions ? [...i.options.slice(0, maxOptions), `…共 ${i.options.length} 项`] : i.options) : undefined,
        })),
        outputs: spec.outputs.map((o, idx) => ({ slot: idx, name: o.name, type: o.type })),
    };
}

const MODEL_FOLDER_FALLBACK = {
    checkpoints: ['CheckpointLoaderSimple', 'ckpt_name'],
    loras: ['LoraLoader', 'lora_name'],
    vae: ['VAELoader', 'vae_name'],
    diffusion_models: ['UNETLoader', 'unet_name'],
    unet: ['UNETLoader', 'unet_name'],
    text_encoders: ['CLIPLoader', 'clip_name'],
    clip: ['CLIPLoader', 'clip_name'],
    controlnet: ['ControlNetLoader', 'control_net_name'],
    upscale_models: ['UpscaleModelLoader', 'model_name'],
    clip_vision: ['CLIPVisionLoader', 'clip_name'],
};

export async function listModels(baseUrl, folder = '') {
    const base = normalizeComfyBase(baseUrl);
    if (!folder) {
        const folders = await comfyJson(base, '/models', { signal: AbortSignal.timeout(8000) }).catch(() => null);
        return { folders: Array.isArray(folders) ? folders : Object.keys(MODEL_FOLDER_FALLBACK) };
    }
    const direct = await comfyJson(base, `/models/${encodeURIComponent(folder)}`, { signal: AbortSignal.timeout(8000) }).catch(() => null);
    if (Array.isArray(direct)) return { folder, models: direct };
    const fb = MODEL_FOLDER_FALLBACK[folder];
    if (!fb) return { folder, models: [] };
    const info = await getObjectInfo(base);
    const spec = getNodeSpec(info, fb[0]);
    const inp = spec?.inputs.find(i => i.name === fb[1]);
    return { folder, models: inp?.options || [] };
}

export async function uploadImageBuffer(baseUrl, buffer, filename, { mimeType = 'image/png', subfolder = '', overwrite = true, signal } = {}) {
    const base = normalizeComfyBase(baseUrl);
    const form = new FormData();
    form.append('image', new Blob([buffer], { type: mimeType }), filename);
    form.append('type', 'input');
    if (subfolder) form.append('subfolder', subfolder);
    form.append('overwrite', overwrite ? 'true' : 'false');
    const resp = await fetch(`${base}/upload/image`, { method: 'POST', body: form, signal }, { timeoutMs: 120_000 });
    const text = await resp.text();
    if (!resp.ok) throw new Error(`上传图片到 ComfyUI 失败 (${resp.status})：${text.slice(0, 300)}`);
    const data = JSON.parse(text);
    if (typeof data?.name !== 'string' || !data.name.trim()) throw new Error('ComfyUI 未返回上传后的文件名');
    objectInfoCache.delete(base);
    return data.subfolder ? `${data.subfolder}/${data.name}` : data.name;
}

export async function interruptComfy(baseUrl, promptId = '') {
    const base = normalizeComfyBase(baseUrl);
    const post = (endpoint, body) => fetch(`${base}${endpoint}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }, { timeoutMs: 3000, maxBytes: 256 * 1024 }).catch(() => null);
    if (!promptId) {
        const response = await post('/interrupt', {});
        await response?.body?.cancel().catch(() => {});
        return;
    }
    // 老版本 /interrupt 会忽略 prompt_id。共享算力上只使用明确的单任务接口，或按 ID 移除排队项。
    const scoped = await post(`/api/jobs/${encodeURIComponent(promptId)}/cancel`, {});
    if (scoped?.ok) {
        const result = await scoped.json().catch(() => null);
        if (typeof result?.cancelled === 'boolean') return;
    } else {
        await scoped?.body?.cancel().catch(() => {});
        if (scoped && ![404, 405, 501].includes(scoped.status)) return;
    }
    const queued = await post('/queue', { delete: [promptId] });
    await queued?.body?.cancel().catch(() => {});
}

export async function getComfyHistory(baseUrl, maxItems = 10) {
    const base = normalizeComfyBase(baseUrl);
    const data = await comfyJson(base, `/history?max_items=${Math.max(1, Math.min(50, maxItems))}`, {}, { maxBytes: 64 * MiB });
    return Object.entries(data || {})
        .map(([id, h]) => ({
            prompt_id: id,
            status: h?.status?.status_str || '',
            completed: Boolean(h?.status?.completed),
            node_count: Object.keys(h?.prompt?.[2] || {}).length,
            outputs: Object.values(h?.outputs || {}).reduce((n, o) => n + (o.images?.length || 0) + (o.gifs?.length || 0) + (o.videos?.length || 0), 0),
        }))
        .slice(0, maxItems);
}

/** 去除 ComfyUI 不认识的私有字段，得到可提交的 API Prompt */
export function toSubmittablePrompt(graph) {
    const out = {};
    for (const [id, node] of Object.entries(graph || {})) {
        if (!node || typeof node.class_type !== 'string') continue;
        out[id] = { class_type: node.class_type, inputs: node.inputs || {}, ...(node._meta ? { _meta: { title: node._meta.title || node.class_type } } : {}) };
    }
    return out;
}

const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'mkv', 'avi']);
const ANIM_EXTS = new Set(['gif', 'webp']);

function extOf(name = '') {
    const m = /\.([a-z0-9]+)$/i.exec(name);
    return m ? m[1].toLowerCase() : 'png';
}

function observeBenchmark(base) {
    const controller = new AbortController();
    const starts = new Map();
    let stopped = false;
    let timer;
    let readingQueue = false;
    let readingDevice = false;
    let devicePeakVramUsedBytes = null;
    let deviceVramTotalBytes = null;
    let deviceVramSamples = 0;
    let submittedAt;
    let deviceKey;

    async function requestSample(endpoint) {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(1200)]);
        return comfyJson(base, endpoint, { signal }, { maxBytes: 4 * MiB }).catch(() => null);
    }

    async function sampleDevice() {
        if (stopped || readingDevice) return;
        readingDevice = true;
        try {
            const stats = await requestSample('/system_stats');
            const device = stats?.devices?.[0];
            if (stopped || !device || ['cpu', 'mps'].includes(device.type)) return;
            const total = device.vram_total;
            const free = device.vram_free;
            if (!Number.isSafeInteger(total) || !Number.isSafeInteger(free) || total <= 0 || free < 0 || free > total) return;
            const key = JSON.stringify([device.name, device.type, device.index, total]);
            if (deviceKey && deviceKey !== key) return;
            deviceKey = key;
            deviceVramTotalBytes = total;
            devicePeakVramUsedBytes = Math.max(devicePeakVramUsedBytes ?? 0, total - free);
            deviceVramSamples++;
        } finally {
            readingDevice = false;
        }
    }

    function startSampling() {
        if (stopped || timer) return;
        void sampleDevice();
        timer = setInterval(() => void sampleDevice(), 1000);
        timer.unref?.();
    }

    function stop() {
        stopped = true;
        clearInterval(timer);
        controller.abort();
    }

    return {
        markSubmitted() { submittedAt = performance.now(); },
        observeStart(id, currentId) {
            if (!id || starts.has(id)) return;
            if (starts.size >= 32) starts.delete(starts.keys().next().value);
            starts.set(id, performance.now());
            if (id === currentId) startSampling();
        },
        checkCurrent(id) {
            if (stopped || timer || readingQueue) return;
            if (starts.has(id)) {
                startSampling();
                return;
            }
            readingQueue = true;
            void requestSample('/queue').then(queue => {
                const running = queue?.queue_running;
                if (Array.isArray(running) && running.some(item => item?.[1] === id || item?.prompt_id === id)) startSampling();
            }).finally(() => { readingQueue = false; });
        },
        stop,
        finish(history, id, downloadMs) {
            const created = history?.prompt?.[3]?.create_time;
            const messages = history?.status?.messages;
            const started = Array.isArray(messages) ? messages.find(item => item?.[0] === 'execution_start')?.[1]?.timestamp : null;
            const observed = starts.get(id);
            const serverWait = Number.isSafeInteger(created) && created > 0 && Number.isSafeInteger(started) && started >= created;
            const observedWait = Number.isFinite(observed) && Number.isFinite(submittedAt) && observed >= submittedAt;
            return {
                queueWaitMs: serverWait ? started - created : observedWait ? Math.round(observed - submittedAt) : null,
                queueWaitSource: serverWait ? 'comfy-history' : observedWait ? 'comfy-websocket-observed' : null,
                downloadMs, devicePeakVramUsedBytes, deviceVramTotalBytes, deviceVramSamples,
            };
        },
    };
}

/**
 * 提交并等待 ComfyUI 执行完成，返回下载好的输出文件 Buffer
 * @param {string} baseUrl
 * @param {object} graph API Prompt
 * @param {{ onEvent?: Function, signal?: AbortSignal, timeoutMs?: number, benchmarkTelemetry?: boolean }} opts
 */
export async function executeGraph(baseUrl, graph, { onEvent = () => {}, signal, timeoutMs = 30 * 60 * 1000, benchmarkTelemetry = false } = {}) {
    const base = normalizeComfyBase(baseUrl);
    const prompt = toSubmittablePrompt(graph);
    const clientId = `qin_agent_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    let ws = null;
    let wsError = null;
    let wsDone = false;
    let promptId = '';
    const startedAt = Date.now();
    const timing = createComfyExecutionTiming();
    const benchmark = benchmarkTelemetry ? observeBenchmark(base) : null;

    try {
        const wsUrl = `${base.replace(/^http/i, 'ws')}/ws?clientId=${encodeURIComponent(clientId)}`;
        assertOriginAllowed(base);
        if (typeof WebSocket === 'function') {
            ws = new WebSocket(wsUrl);
            ws.onmessage = ev => {
                if (typeof ev.data !== 'string') return;
                let msg;
                try {
                    msg = JSON.parse(ev.data);
                } catch {
                    return;
                }
                const d = msg.data || {};
                if (promptId && d.prompt_id && d.prompt_id !== promptId) return;
                timing.observe(msg);
                if (msg.type === 'execution_start') benchmark?.observeStart(d.prompt_id, promptId);
                if (promptId && d.prompt_id === promptId && (['execution_success', 'execution_error', 'execution_interrupted'].includes(msg.type) ||
                    msg.type === 'executing' && d.node === null)) benchmark?.stop();
                if (msg.type === 'executing') {
                    if (d.node === null || d.node === undefined) {
                        if (promptId && d.prompt_id === promptId) wsDone = true;
                    } else {
                        onEvent({ type: 'node', node: String(d.node), title: graph[String(d.node)]?._meta?.title || graph[String(d.node)]?.class_type || '' });
                    }
                } else if (msg.type === 'progress') {
                    onEvent({ type: 'progress', node: String(d.node ?? ''), value: Number(d.value) || 0, max: Number(d.max) || 1 });
                } else if (msg.type === 'execution_cached') {
                    onEvent({ type: 'cached', nodes: (d.nodes || []).map(String) });
                } else if (msg.type === 'execution_error') {
                    wsError = d;
                } else if (msg.type === 'execution_success') {
                    wsDone = true;
                }
            };
            ws.onerror = () => {};
            await new Promise(resolve => {
                const t = setTimeout(resolve, 1500);
                ws.onopen = () => {
                    clearTimeout(t);
                    resolve();
                };
            });
        }
    } catch {
        ws = null;
    }

    let cancellation;
    const cancelPrompt = () => {
        if (promptId) cancellation ||= interruptComfy(base, promptId).catch(() => {});
        return cancellation;
    };
    const onAbort = () => { void cancelPrompt(); };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
        onEvent({ type: 'status', text: '提交工作流到 ComfyUI...' });
        timing.markSubmitted();
        const resp = await submitComfyWithTela(base, () => {
            benchmark?.markSubmitted();
            return fetch(`${base}/prompt`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ prompt, client_id: clientId }), signal,
            });
        });
        const text = await resp.text();
        let data = null;
        try {
            data = JSON.parse(text);
        } catch {
            data = null;
        }
        if (!resp.ok || (data?.node_errors && Object.keys(data.node_errors).length > 0)) {
            const issues = issuesFromComfyError(data || { error: text });
            throw new ComfyRunError(`ComfyUI 拒绝了工作流（参数校验失败，共 ${issues.length} 处问题）`, { issues, raw: data || text });
        }
        promptId = typeof data?.prompt_id === 'string' ? data.prompt_id : '';
        if (!promptId) throw new ComfyRunError('ComfyUI 未返回 prompt_id', { raw: data });
        onEvent({ type: 'queued', promptId, number: data.number });

        let history = null;
        while (true) {
            signal?.throwIfAborted();
            if (wsError) {
                const issues = issuesFromComfyError({ execution_error: wsError });
                const tb = Array.isArray(wsError.traceback) ? wsError.traceback.join('') : String(wsError.traceback || '');
                throw new ComfyRunError(`节点 #${wsError.node_id} (${wsError.node_type}) 执行失败：${String(wsError.exception_message || '').split('\n')[0]}`, {
                    issues,
                    traceback: tb.slice(-3000),
                    raw: { ...wsError, traceback: undefined, current_inputs: undefined, current_outputs: undefined },
                    promptId,
                });
            }
            if (timeoutMs > 0 && Date.now() - startedAt > timeoutMs) {
                await cancelPrompt();
                throw new ComfyRunError(`执行超时（${Math.round(timeoutMs / 60000)} 分钟）`, { promptId });
            }
            benchmark?.checkCurrent(promptId);
            const hist = await comfyJson(base, `/history/${encodeURIComponent(promptId)}`, { signal }, { maxBytes: 32 * MiB }).catch(err => {
                if (signal?.aborted) throw err;
                return null;
            });
            const entry = hist?.[promptId];
            if (entry) {
                const msgs = entry.status?.messages || [];
                const errMsg = Array.isArray(msgs) ? msgs.find(m => Array.isArray(m) && m[0] === 'execution_error') : null;
                if (entry.status?.status_str === 'error' && errMsg) {
                    wsError = errMsg[1] || { exception_message: '执行失败' };
                    continue;
                }
                if (Array.isArray(msgs) && msgs.some(m => Array.isArray(m) && m[0] === 'execution_interrupted')) {
                    throw new ComfyRunError('任务已在 ComfyUI 中被中断', { promptId });
                }
                if (entry.status?.completed || wsDone || Object.keys(entry.outputs || {}).length > 0) {
                    history = entry;
                    break;
                }
            }
            await new Promise(r => setTimeout(r, wsDone ? 200 : 1200));
        }

        benchmark?.stop();
        const generationTiming = timing.finish(history, promptId);
        onEvent({ type: 'status', text: '执行完成，正在下载输出到本地...' });
        const metas = [];
        for (const [nodeId, out] of Object.entries(history.outputs || {})) {
            for (const key of ['images', 'gifs', 'videos', 'audio']) {
                for (const f of Array.isArray(out?.[key]) ? out[key] : []) {
                    if (!f?.filename) continue;
                    const ext = extOf(f.filename);
                    const mediaType = key === 'audio' ? 'audio' : VIDEO_EXTS.has(ext) ? 'video' : ANIM_EXTS.has(ext) && key !== 'images' ? 'video' : 'image';
                    metas.push({ ...f, nodeId, ext, mediaType });
                }
            }
        }
        const outputs = metas.filter(m => m.type === 'output');
        const selected = (outputs.length ? outputs : metas).filter(m => m.mediaType !== 'audio').slice(0, 24);
        const files = [];
        const downloadStarted = benchmark ? performance.now() : null;
        for (const m of selected) {
            signal?.throwIfAborted();
            const q = new URLSearchParams({ filename: m.filename, subfolder: m.subfolder || '', type: m.type || 'output' });
            const r = await fetch(`${base}/view?${q}`, { signal }, { timeoutMs: 300_000, maxBytes: 512 * MiB });
            if (!r.ok) continue;
            files.push({ buffer: Buffer.from(await r.arrayBuffer()), ext: m.ext, mediaType: m.mediaType, nodeId: m.nodeId, filename: m.filename });
        }
        const downloadMs = benchmark && files.length ? Math.round(performance.now() - downloadStarted) : null;
        return { promptId, files, ...generationTiming, ...(benchmark ? { benchmarkTelemetry: benchmark.finish(history, promptId, downloadMs) } : {}) };
    } finally {
        benchmark?.stop();
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted) await cancelPrompt();
        try {
            ws?.close();
        } catch {
            // ignore
        }
    }
}

/** 从工作流中猜测正向提示词（取最长的文本编码输入） */
export function guessPromptFromGraph(graph) {
    let best = '';
    for (const node of Object.values(graph || {})) {
        if (!/TextEncode|Prompt|Conditioning/i.test(node?.class_type || '')) continue;
        for (const [k, v] of Object.entries(node.inputs || {})) {
            if (typeof v === 'string' && /text|prompt/i.test(k) && v.length > best.length && !/negative|worst quality|lowres/i.test(v.slice(0, 60))) best = v;
        }
    }
    return best.slice(0, 4000);
}
