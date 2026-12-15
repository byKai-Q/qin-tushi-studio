/**
 * ComfyUI 通信与自动捕获客户端
 * 支持：
 * 1. 自动检测 SillyTavern 伴侣代理插件（免 CORS）或浏览器直连模式
 * 2. 自动捕获 ComfyUI 队列/历史中正在或最近执行的工作流，以及已保存的 workflows 列表
 * 3. 拉取 /object_info 进行接口查询对齐
 * 4. 提交工作流并通过 WebSocket + /history 轮询双通道追踪实时进度与取回图片
 */

import { ensureApiWorkflow, detectWorkflowFormat } from './workflow-converter.js';
import { createComfyExecutionTiming } from './comfy-timing.js';
import { checkStudioTrust } from './trust-notice.js';
export { extractExecutionDurationMs } from './comfy-timing.js';

const SERVER_PLUGIN_BASE = '/api/plugins/st-comfy-auto';

/**
 * 格式化 ComfyUI /history 或 WebSocket 的执行错误，提取精简一行摘要并保留完整折叠日志
 */
export class ComfyExecutionError extends Error {
    /**
     * @param {string} summary 简明单行摘要
     * @param {string} [details=''] 完整原始堆栈/日志（供折叠查看）
     */
    constructor(summary, details = '') {
        super(summary);
        this.name = 'ComfyExecutionError';
        this.details = details;
    }
}

export class ComfyCancelledError extends Error {
    constructor(message = '已手动停止生成') {
        super(message);
        this.name = 'ComfyCancelledError';
        this.isCancelled = true;
    }
}

function formatComfyStatusError(messages) {
    const raw = JSON.stringify(messages, null, 2);
    if (Array.isArray(messages)) {
        const execErr = messages.find(item => Array.isArray(item) && item[0] === 'execution_error');
        if (execErr && execErr[1]) {
            const info = execErr[1];
            const firstLine = String(info.exception_message || '未知执行错误').split('\n')[0].trim();
            const nodeLabel = info.node_type ? `节点 #${info.node_id ?? '?'} (${info.node_type})` : 'ComfyUI 节点';
            return new ComfyExecutionError(`${nodeLabel} 执行失败：${firstLine}`, raw);
        }
    }
    return new ComfyExecutionError('ComfyUI 渲染失败', raw);
}

/**
 * 解析 ComfyUI HTTP 错误响应（尤其是 400 prompt_outputs_failed_validation），
 * 提取精确出错节点与缺失字段摘要，并将完整 JSON 放入 details 供展开排查。
 * @param {number} status
 * @param {string} errText
 * @param {string} statusText
 * @param {boolean} isProxy
 * @returns {ComfyExecutionError}
 */
export function formatComfyHttpError(status, errText, statusText = '', isProxy = false) {
    const prefix = isProxy ? `ComfyUI 代理请求失败 (${status})` : `ComfyUI 请求失败 (${status})`;
    const rawText = String(errText || '').trim();
    if (rawText.startsWith('{')) {
        try {
            const parsed = JSON.parse(rawText);
            const pretty = JSON.stringify(parsed, null, 2);
            const nodeSummaries = [];
            if (parsed?.node_errors && typeof parsed.node_errors === 'object') {
                for (const [nodeId, info] of Object.entries(parsed.node_errors)) {
                    const cls = info?.class_type || 'Node';
                    const firstErr = Array.isArray(info?.errors) ? info.errors[0] : null;
                    const errMsg = firstErr
                        ? `${firstErr.message || firstErr.type || '校验失败'}${firstErr.details ? ` (${firstErr.details})` : ''}`
                        : '参数校验失败';
                    nodeSummaries.push(`#${nodeId} ${cls}: ${errMsg}`);
                    if (nodeSummaries.length >= 2) break;
                }
            }
            if (nodeSummaries.length > 0) {
                return new ComfyExecutionError(`工作流节点校验失败：${nodeSummaries.join('；')}`, pretty);
            }
            const errObj = parsed?.error;
            if (errObj && typeof errObj === 'object') {
                const msg = errObj.details ? `${errObj.message || errObj.type}：${errObj.details}` : errObj.message || errObj.type;
                if (msg) {
                    return new ComfyExecutionError(`${prefix}：${msg}`, pretty);
                }
            }
            const message = typeof errObj === 'string' ? errObj.trim().split(/\r?\n/)[0] : '';
            return new ComfyExecutionError(message ? `${prefix}：${message.slice(0, 200)}` : prefix, pretty);
        } catch {
            // 非合法 JSON，走纯文本兜底
        }
    }
    const summary = rawText.split(/\r?\n/)[0].slice(0, 200) || statusText;
    return new ComfyExecutionError(summary ? `${prefix}：${summary}` : prefix, rawText);
}

async function comfyResponseError(response, isProxy, path, method = 'GET') {
    const text = await response.text().catch(() => '');
    const error = formatComfyHttpError(response.status, text, response.statusText, isProxy);
    error.details = `${method} ${path.split('?')[0]} · HTTP ${response.status}\n${error.details || '响应正文为空。'}`;
    return isProxy ? checkStudioTrust(response, error) : error;
}

/**
 * 规范化 ComfyUI 服务地址（去除末尾斜杠）
 * @param {string} url
 * @returns {string}
 */
export function normalizeComfyUrl(url) {
    const trimmed = (url || 'http://127.0.0.1:8188').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(trimmed)) {
        return `http://${trimmed}`;
    }
    return trimmed;
}

/**
 * 根据文件名扩展名推断标准 MIME 类型（用于部分代理或服务端返回 application/octet-stream 时的视频/动图修正）
 * @param {string} filename
 * @returns {string}
 */
function inferMediaMimeFromFilename(filename = '') {
    const ext = String(filename).split('.').pop().toLowerCase();
    switch (ext) {
        case 'mp4':
        case 'm4v':
            return 'video/mp4';
        case 'webm':
            return 'video/webm';
        case 'mov':
            return 'video/quicktime';
        case 'mkv':
            return 'video/x-matroska';
        case 'avi':
            return 'video/x-msvideo';
        case 'gif':
            return 'image/gif';
        case 'webp':
            return 'image/webp';
        case 'jpg':
        case 'jpeg':
            return 'image/jpeg';
        case 'png':
            return 'image/png';
        default:
            return '';
    }
}

function getFileFormatExt(filename = '', mime = '') {
    const rawExt = String(filename).includes('.') ? String(filename).split('.').pop().toLowerCase() : '';
    if (rawExt && /^[a-z0-9]{2,5}$/.test(rawExt)) {
        return rawExt === 'jpeg' ? 'jpg' : rawExt;
    }
    const cleanMime = String(mime).toLowerCase();
    if (cleanMime.includes('mp4')) return 'mp4';
    if (cleanMime.includes('webm')) return 'webm';
    if (cleanMime.includes('quicktime')) return 'mov';
    if (cleanMime.includes('gif')) return 'gif';
    if (cleanMime.includes('webp')) return 'webp';
    if (cleanMime.includes('jpeg')) return 'jpg';
    return 'png';
}

const VIDEO_OR_ANIMATED_EXTS = new Set(['mp4', 'm4v', 'webm', 'mov', 'mkv', 'avi', 'gif', 'webp']);

/**
 * 将毫秒时长格式化为人类易读的中文时长（如 90 秒 / 10 分钟 / 1 小时 30 分钟）
 * @param {number} ms
 * @returns {string}
 */
export function formatDurationHint(ms) {
    const totalSec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    if (totalSec === 0) return '不限时';
    if (totalSec < 60) return `${totalSec} 秒`;
    const hours = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const parts = [];
    if (hours > 0) parts.push(`${hours} 小时`);
    if (mins > 0) parts.push(`${mins} 分钟`);
    if (secs > 0 && hours === 0) parts.push(`${secs} 秒`);
    return parts.join(' ');
}

/**
 * 将 Blob 转为 DataURL 字符串；若 Blob 缺少正确 MIME 或为 octet-stream，则按文件名自动补全
 * @param {Blob} blob
 * @param {string} [filename='']
 * @returns {Promise<string>}
 */
function blobToDataUrl(blob, filename = '') {
    let targetBlob = blob;
    const rawType = String(blob?.type || '').toLowerCase();
    if (!rawType || rawType === 'application/octet-stream') {
        const inferred = inferMediaMimeFromFilename(filename);
        if (inferred && typeof Blob !== 'undefined') {
            targetBlob = new Blob([blob], { type: inferred });
        }
    }
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('读取媒体二进制流失败'));
        reader.readAsDataURL(targetBlob);
    });
}

export class ComfyClient {
    /**
     * @param {object} [options]
     * @param {string} [options.baseUrl='http://127.0.0.1:8188']
     * @param {() => Record<string, string>} [options.getStHeaders] SillyTavern 请求头获取器（用于带 CSRF 访问服务端代理）
     */
    constructor(options = {}) {
        this.baseUrl = normalizeComfyUrl(options.baseUrl);
        this.getStHeaders = options.getStHeaders || (() => ({}));
        this.proxyAvailable = null; // null: 未探测, true: 可用, false: 不可用
        this.objectInfoCache = null;
        this.objectInfoFetchedAt = 0;
    }

    setBaseUrl(url) {
        const next = normalizeComfyUrl(url);
        if (next !== this.baseUrl) {
            this.baseUrl = next;
            this.objectInfoCache = null;
            this.objectInfoFetchedAt = 0;
        }
    }

    /**
     * 探测 SillyTavern 伴侣免跨域代理插件是否已安装并启用
     * @returns {Promise<boolean>}
     */
    async detectProxy(force = false) {
        if (!force && this.proxyAvailable !== null) {
            return this.proxyAvailable;
        }
        try {
            const resp = await fetch(`${SERVER_PLUGIN_BASE}/ping`, {
                method: 'GET',
                headers: this.getStHeaders(),
            });
            this.proxyAvailable = resp.ok;
        } catch {
            this.proxyAvailable = false;
        }
        return this.proxyAvailable;
    }

    /**
     * 统一发送请求到 ComfyUI（自动选择代理或直连）
     * @param {string} path 以 / 开头的 ComfyUI 路径
     * @param {RequestInit} [init={}]
     * @returns {Promise<Response>}
     */
    async request(path, init = {}) {
        const useProxy = await this.detectProxy();
        const cleanPath = path.startsWith('/') ? path : `/${path}`;

        if (useProxy) {
            const target = `${this.baseUrl}${cleanPath}`;
            const stHeaders = this.getStHeaders() || {};
            const mergedHeaders = {
                ...stHeaders,
                ...(init.headers || {}),
                'x-comfy-target': target,
            };
            const resp = await fetch(`${SERVER_PLUGIN_BASE}/proxy?path=${encodeURIComponent(cleanPath)}`, {
                ...init,
                headers: mergedHeaders,
            });
            if (!resp.ok) {
                throw await comfyResponseError(resp, true, cleanPath, init.method);
            }
            return resp;
        }

        try {
            const resp = await fetch(`${this.baseUrl}${cleanPath}`, init);
            if (!resp.ok) {
                throw await comfyResponseError(resp, false, cleanPath, init.method);
            }
            return resp;
        } catch (err) {
            const msg = String(err?.message || err);
            if (msg.includes('Failed to fetch') || msg.includes('NetworkError') || msg.includes('Load failed')) {
                throw new Error(
                    `无法连接到 ComfyUI (${this.baseUrl})。请确认 ComfyUI 已启动；若为浏览器跨域拦截，请在 ComfyUI 启动参数添加 --enable-cors-header "*"，或安装本扩展附带的免跨域服务端插件。`,
                );
            }
            throw err;
        }
    }

    async requestJson(path, init = {}) {
        const resp = await this.request(path, init);
        return resp.json();
    }

    /**
     * 测试连通性并返回模式与节点数信息
     */
    async testConnection() {
        await this.detectProxy(true);
        const stats = await this.requestJson('/system_stats');
        const objectInfo = await this.getObjectInfo(true);
        return {
            ok: true,
            mode: this.proxyAvailable ? 'proxy' : 'direct',
            comfyVersion: stats?.system?.comfyui_version || '未知版本',
            nodeTypesCount: Object.keys(objectInfo || {}).length,
        };
    }

    /**
     * 获取 ComfyUI 全量 /object_info 节点接口定义（带 5 分钟缓存）
     * @param {boolean} [forceRefresh=false]
     * @returns {Promise<Record<string, any>>}
     */
    async getObjectInfo(forceRefresh = false) {
        const now = Date.now();
        if (!forceRefresh && this.objectInfoCache && now - this.objectInfoFetchedAt < 5 * 60 * 1000) {
            return this.objectInfoCache;
        }
        const data = await this.requestJson('/object_info');
        this.objectInfoCache = data || {};
        this.objectInfoFetchedAt = now;
        return this.objectInfoCache;
    }

    /**
     * 获取 ComfyUI input 目录下所有已上传可用的图片列表（来自 LoadImage 的 /object_info 定义）
     * @param {boolean} [forceRefresh=false]
     * @returns {Promise<string[]>}
     */
    async listInputImages(forceRefresh = false) {
        const objInfo = await this.getObjectInfo(forceRefresh);
        const imgSpec = objInfo?.LoadImage?.input?.required?.image;
        if (!Array.isArray(imgSpec)) return [];
        if (Array.isArray(imgSpec[0])) {
            return imgSpec[0].filter(v => typeof v === 'string');
        }
        if (imgSpec[0] === 'COMBO' && Array.isArray(imgSpec[1]?.options)) {
            return imgSpec[1].options.filter(v => typeof v === 'string');
        }
        return [];
    }

    /**
     * 上传本地参考图片到 ComfyUI 的 input 目录（自动适配伴侣免跨域代理或直连模式）
     * @param {File|Blob|{ base64: string, filename: string, mimeType?: string }} fileOrPayload
     * @param {object} [options]
     * @param {string} [options.subfolder='st_refs']
     * @param {boolean} [options.overwrite=true]
     * @returns {Promise<{ name: string, subfolder: string, type: string, comfyPath: string }>}
     */
    async uploadImage(fileOrPayload, options = {}) {
        const subfolder = String(options.subfolder ?? 'st_refs').replace(/^\/+|\/+$/g, '');
        const overwrite = options.overwrite !== false;
        const useProxy = await this.detectProxy();

        let filename = options.filename || fileOrPayload?.name || `ref_${Date.now()}.png`;
        let mimeType = fileOrPayload?.type || fileOrPayload?.mimeType || 'image/png';
        let resp;

        if (useProxy) {
            let base64 = '';
            if (typeof fileOrPayload?.base64 === 'string') {
                base64 = fileOrPayload.base64;
            } else if (fileOrPayload instanceof Blob) {
                base64 = await blobToDataUrl(fileOrPayload);
            } else {
                throw new Error('无效的上传图片对象');
            }
            const stHeaders = this.getStHeaders() || {};
            resp = await fetch(`${SERVER_PLUGIN_BASE}/upload-image`, {
                method: 'POST',
                signal: options.signal,
                headers: {
                    ...stHeaders,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    targetUrl: this.baseUrl,
                    filename,
                    subfolder,
                    overwrite,
                    base64,
                    mimeType,
                }),
            });
            if (!resp.ok) {
                throw await comfyResponseError(resp, true, '/upload/image', 'POST');
            }
        } else {
            const form = new FormData();
            if (fileOrPayload instanceof Blob) {
                form.append('image', fileOrPayload, filename);
            } else if (typeof fileOrPayload?.base64 === 'string') {
                const rawB64 = fileOrPayload.base64.includes(',') ? fileOrPayload.base64.split(',')[1] : fileOrPayload.base64;
                const bin = atob(rawB64);
                const bytes = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
                form.append('image', new Blob([bytes], { type: mimeType }), filename);
            } else {
                throw new Error('无效的上传图片对象');
            }
            form.append('type', 'input');
            if (subfolder) form.append('subfolder', subfolder);
            form.append('overwrite', overwrite ? 'true' : 'false');

            resp = await fetch(`${this.baseUrl}/upload/image`, {
                method: 'POST',
                signal: options.signal,
                body: form,
            });
            if (!resp.ok) {
                throw await comfyResponseError(resp, false, '/upload/image', 'POST');
            }
        }

        const data = await resp.json();
        const savedName = String(data?.name || filename);
        const savedSub = String(data?.subfolder || '').replace(/^\/+|\/+$/g, '');
        const comfyPath = savedSub ? `${savedSub}/${savedName}` : savedName;
        // 刷新 /object_info 缓存以便立即可在列表中看到新上传的图
        this.objectInfoCache = null;
        this.objectInfoFetchedAt = 0;
        return {
            name: savedName,
            subfolder: savedSub,
            type: data?.type || 'input',
            comfyPath,
        };
    }

    /**
     * 拉取 ComfyUI input 目录中某张参考图的 DataURL 缩略图（走代理免 CORS）
     * @param {string} comfyPath 例如 "st_refs/asuka.png" 或 "eva.jpg"
     * @returns {Promise<string>}
     */
    async fetchInputImageDataUrl(comfyPath) {
        const clean = String(comfyPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
        if (!clean) return '';
        const lastSlash = clean.lastIndexOf('/');
        const subfolder = lastSlash >= 0 ? clean.slice(0, lastSlash) : '';
        const filename = lastSlash >= 0 ? clean.slice(lastSlash + 1) : clean;
        const query = new URLSearchParams({ filename, subfolder, type: 'input' });
        const resp = await this.request(`/view?${query.toString()}`);
        const blob = await resp.blob();
        return blobToDataUrl(blob);
    }

    /**
     * 列出 ComfyUI 中已保存的工作流文件列表
     * @returns {Promise<Array<{ name: string, path: string, modified: number }>>}
     */
    async listSavedWorkflows() {
        const candidateQueries = [
            '/api/userdata?dir=workflows&recurse=true&full_info=true',
            '/api/userdata?dir=workflows/&recurse=true',
            '/userdata?dir=workflows/',
        ];

        for (const q of candidateQueries) {
            try {
                const list = await this.requestJson(q);
                if (!Array.isArray(list)) continue;

                const normalized = list
                    .map(item => {
                        if (typeof item === 'string') {
                            return { name: item, path: item, modified: 0 };
                        }
                        if (item && typeof item === 'object' && typeof item.path === 'string') {
                            return {
                                name: item.path.replace(/^workflows\//, ''),
                                path: item.path.replace(/^workflows\//, ''),
                                modified: Number(item.modified) || 0,
                            };
                        }
                        return null;
                    })
                    .filter(item => item && item.path.toLowerCase().endsWith('.json'));

                normalized.sort((a, b) => b.modified - a.modified);
                return normalized;
            } catch {
                // 尝试下一个兼容路由
            }
        }
        return [];
    }

    /**
     * 读取指定已保存工作流的原始内容
     * @param {string} workflowRelPath 相对于 workflows/ 的路径
     * @returns {Promise<any>}
     */
    async fetchSavedWorkflow(workflowRelPath) {
        const cleanRel = workflowRelPath.replace(/^workflows\//, '');
        const encoded = encodeURIComponent(`workflows/${cleanRel}`);
        const candidates = [
            `/api/userdata/${encoded}`,
            `/userdata/${encoded}`,
            `/api/userdata/workflows/${cleanRel.split('/').map(encodeURIComponent).join('/')}`,
        ];

        let lastErr = null;
        for (const url of candidates) {
            try {
                return await this.requestJson(url);
            } catch (err) {
                lastErr = err;
            }
        }
        throw lastErr || new Error(`无法读取工作流文件: ${workflowRelPath}`);
    }

    /**
     * 从 /queue 或 /history 自动捕获当前或最近一次执行的 API 工作流
     * @returns {Promise<{ sourceType: string, label: string, rawWorkflow: any } | null>}
     */
    async captureFromRuntime() {
        // 1. 先查实时队列（正在运行或等待中的任务）
        try {
            const queue = await this.requestJson('/queue');
            const activeItem = queue?.queue_running?.[0] || queue?.queue_pending?.[0];
            if (Array.isArray(activeItem) && activeItem[2] && typeof activeItem[2] === 'object') {
                return {
                    sourceType: 'queue',
                    label: '当前正在排队/运行的工作流',
                    rawWorkflow: activeItem[2],
                };
            }
        } catch {
            // 忽略队列读取异常，继续查历史
        }

        // 2. 再查历史执行记录，优先最新一次“成功运行”的工作流（避免重复抓到失败测试记录）
        try {
            const history = await this.requestJson('/history');
            if (history && typeof history === 'object') {
                const entries = Object.values(history).filter(
                    item => Array.isArray(item?.prompt) && item.prompt[2] && typeof item.prompt[2] === 'object',
                );
                if (entries.length > 0) {
                    const getLastTs = item => {
                        const msgs = item?.status?.messages;
                        if (Array.isArray(msgs) && msgs.length > 0) {
                            const ts = msgs[msgs.length - 1]?.[1]?.timestamp;
                            if (typeof ts === 'number') return ts;
                        }
                        return Number(item?.prompt?.[0]) || 0;
                    };
                    const successful = entries.filter(item => item?.status?.status_str === 'success');
                    const pool = successful.length > 0 ? successful : entries;
                    pool.sort((a, b) => getLastTs(b) - getLastTs(a));
                    const latest = pool[0];
                    return {
                        sourceType: 'history',
                        label: `最近${latest?.status?.status_str === 'success' ? '成功' : ''}运行的工作流 (#${latest.prompt[0] ?? '最新'})`,
                        rawWorkflow: latest.prompt[2],
                    };
                }
            }
        } catch {
            // 继续尝试已保存工作流
        }

        return null;
    }

    /**
     * 自动捕获当前工作流并结合 /object_info 完成接口查询对齐
     * @param {string} [preferredSource='auto'] 'auto' | 'runtime' | 'saved:<path>'
     * @returns {Promise<{
     *   apiPrompt: Record<string, any>,
     *   objectInfo: Record<string, any>,
     *   warnings: string[],
     *   nodeCount: number,
     *   sourceFormat: 'ui' | 'api',
     *   sourceLabel: string,
     *   sourceKey: string,
     *   savedList: Array<{ name: string, path: string, modified: number }>
     * }>}
     */
    async captureAndAlignWorkflow(preferredSource = 'auto') {
        const objectInfo = await this.getObjectInfo(true);
        const savedList = await this.listSavedWorkflows();

        let captured = null;
        let sourceKey = preferredSource;

        if (preferredSource.startsWith('saved:')) {
            const relPath = preferredSource.slice('saved:'.length);
            const raw = await this.fetchSavedWorkflow(relPath);
            captured = {
                sourceType: 'saved',
                label: `已保存工作流：${relPath}`,
                rawWorkflow: raw,
            };
        } else if (preferredSource === 'runtime') {
            captured = await this.captureFromRuntime();
            if (!captured) {
                throw new Error('ComfyUI 队列与运行历史为空。请先在 ComfyUI 中保存工作流，或点击一次“Queue Prompt”运行一次后再捕获。');
            }
            sourceKey = 'runtime';
        } else {
            // 'auto' 智能优先：先尝试当前运行/最近历史；若为空则自动抓取最新保存的工作流
            captured = await this.captureFromRuntime();
            if (captured) {
                sourceKey = 'runtime';
            } else if (savedList.length > 0) {
                const newest = savedList[0];
                const raw = await this.fetchSavedWorkflow(newest.path);
                captured = {
                    sourceType: 'saved',
                    label: `最新保存的工作流：${newest.name}`,
                    rawWorkflow: raw,
                };
                sourceKey = `saved:${newest.path}`;
            } else {
                throw new Error(
                    '未在 ComfyUI 中发现可捕获的工作流（运行历史和 workflows 目录均为空）。请先在 ComfyUI 保存一个工作流或运行一次生成。',
                );
            }
        }

        // 若是 UI 格式中的嵌套 extra/workflow 或纯 API，统一走接口查询对齐
        const aligned = ensureApiWorkflow(captured.rawWorkflow, objectInfo);

        return {
            ...aligned,
            objectInfo,
            objectInfoSynced: Object.keys(objectInfo || {}).length > 0,
            sourceLabel: captured.label,
            sourceKey,
            savedList,
        };
    }

    /**
     * 手动 JSON 导入（兜底方案）同样走 /object_info 对齐
     * @param {any} rawJson
     */
    async alignManualWorkflow(rawJson) {
        if (this.proxyAvailable === false) {
            await this.detectProxy(true).catch(() => false);
        }
        let objectInfo = {};
        let objectInfoSynced = false;
        let objectInfoError = '';
        try {
            objectInfo = await this.getObjectInfo(true);
            objectInfoSynced = Object.keys(objectInfo || {}).length > 0;
        } catch (err) {
            objectInfoError = String(err?.message || err || '');
            // 若尚未连接 ComfyUI 且提供的是 API JSON，或新版 UI 工作流自带 widgets_values_named，均允许离线解析
            const hasNamedWidgets =
                Array.isArray(rawJson?.nodes) &&
                rawJson.nodes.some(n => n?.widgets_values_named && typeof n.widgets_values_named === 'object');
            if (detectWorkflowFormat(rawJson) !== 'api' && !hasNamedWidgets) {
                throw new Error('导入画布格式工作流时需要先连接 ComfyUI 以查询 /object_info 节点接口定义。');
            }
        }
        const aligned = ensureApiWorkflow(rawJson, objectInfo);
        return {
            ...aligned,
            objectInfo,
            objectInfoSynced,
            objectInfoError,
            sourceLabel: '手动导入的工作流 JSON',
            sourceKey: 'manual',
        };
    }

    /**
     * 取消 ComfyUI 队列中指定 promptId，或中断当前正在执行的 ComfyUI 渲染任务
     * @param {string|null} [promptId=null]
     */
    async cancelPrompt(promptId = null) {
        try {
            if (promptId) {
                const queue = await this.requestJson('/queue').catch(() => null);
                const pendingList = Array.isArray(queue?.queue_pending) ? queue.queue_pending : [];
                const runningList = Array.isArray(queue?.queue_running) ? queue.queue_running : [];
                const isPending = pendingList.some(item => Array.isArray(item) && item[1] === promptId);
                const isRunning = runningList.some(item => Array.isArray(item) && item[1] === promptId);

                if (isPending) {
                    await this.request('/queue', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ delete: [promptId] }),
                    }).catch(() => {});
                    if (!isRunning) return { ok: true, action: 'deleted_from_queue' };
                }
                if (isRunning || !queue) {
                    await this.request('/interrupt', { method: 'POST' }).catch(() => {});
                    return { ok: true, action: 'interrupted' };
                }
                return { ok: true, action: 'already_finished' };
            }
            await this.request('/interrupt', { method: 'POST' }).catch(() => {});
            return { ok: true, action: 'interrupted' };
        } catch {
            return { ok: false, action: 'failed' };
        }
    }

    /**
     * 提交可执行工作流并实时跟踪生成进度，返回所有生成图片
     * @param {Record<string, any>} apiPrompt
     * @param {object} [options]
     * @param {(status: { stage: string, percent: number, detail: string }) => void} [options.onProgress]
     * @param {AbortSignal} [options.signal] 用于手动取消/停止任务并触发 ComfyUI /interrupt
     * @param {number} [options.timeoutMs=600000] 执行阶段空闲超时（毫秒）；传 0 表示不限时
     * @param {number} [options.maxQueueWaitMs] 队列等待上限（毫秒）；传 0 表示不限时
     * @param {number} [options.pollIntervalMs=900] 轮询间隔（毫秒，测试可缩短）
     * @returns {Promise<{ promptId: string, durationMs: number, durationSource: string, executionDurationMs: number, downloadDurationMs: number, images: Array<{ filename: string, subfolder: string, type: string, dataUrl: string }>, videos: Array }>}
     */
    async executePrompt(apiPrompt, options = {}) {
        const onProgress = options.onProgress || (() => {});
        const signal = options.signal || null;
        if (signal?.aborted) {
            throw new ComfyCancelledError('已手动停止生成');
        }
        // timeoutMs === 0 表示不限时；未传或非法值时默认 10 分钟（排队等待期间不计入执行超时）
        const rawTimeout = options.timeoutMs;
        const timeoutMs =
            rawTimeout === 0
                ? 0
                : typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
                  ? rawTimeout
                  : 10 * 60 * 1000;
        const rawQueueWait = options.maxQueueWaitMs;
        const maxQueueWaitMs =
            rawQueueWait === 0 || timeoutMs === 0
                ? 0
                : typeof rawQueueWait === 'number' && Number.isFinite(rawQueueWait) && rawQueueWait > 0
                  ? rawQueueWait
                  : Math.max(60 * 60 * 1000, timeoutMs * 2);
        const pollIntervalMs =
            typeof options.pollIntervalMs === 'number' && Number.isFinite(options.pollIntervalMs) && options.pollIntervalMs >= 10
                ? options.pollIntervalMs
                : 900;
        const clientId = `st_comfy_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const timing = createComfyExecutionTiming();

        onProgress({ stage: 'submitting', percent: 5, detail: '正在提交工作流到 ComfyUI...' });

        // 尝试建立 WebSocket 监听实时进度（失败不影响主流程，有轮询兜底）
        let ws = null;
        let wsDone = false;
        let wsError = null;
        let wsInterrupted = false;
        let hasWsActivity = false;
        let currentPromptId = null;
        let executionStartedAt = null;
        let lastActivityAt = null;
        let wakeSleep = null;
        let cancelRequested = false;

        const onAbort = () => {
            if (cancelRequested) return;
            cancelRequested = true;
            if (wakeSleep) {
                try {
                    wakeSleep();
                } catch {
                    // ignore
                }
            }
            if (ws) {
                try {
                    ws.close();
                } catch {
                    // ignore
                }
            }
            if (currentPromptId) {
                this.cancelPrompt(currentPromptId).catch(() => {});
            }
        };
        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }

        try {
            const wsUrl = this.baseUrl.replace(/^http/i, 'ws') + `/ws?clientId=${encodeURIComponent(clientId)}`;
            ws = new WebSocket(wsUrl);
            ws.onmessage = event => {
                if (typeof event.data !== 'string' || signal?.aborted) return;
                try {
                    const msg = JSON.parse(event.data);
                    const data = msg.data || {};
                    if (currentPromptId && data.prompt_id && data.prompt_id !== currentPromptId) {
                        return;
                    }
                    timing.observe(msg);
                    if (msg.type === 'execution_start') {
                        hasWsActivity = true;
                        if (executionStartedAt === null) executionStartedAt = Date.now();
                        lastActivityAt = Date.now();
                        onProgress({ stage: 'running', percent: 10, detail: 'ComfyUI 开始执行工作流...' });
                    } else if (msg.type === 'executing') {
                        hasWsActivity = true;
                        if (executionStartedAt === null) executionStartedAt = Date.now();
                        lastActivityAt = Date.now();
                        if (data.node === null) {
                            wsDone = true;
                        } else {
                            const nodeTitle = apiPrompt[String(data.node)]?._meta?.title || apiPrompt[String(data.node)]?.class_type || `节点 #${data.node}`;
                            onProgress({ stage: 'running', percent: 25, detail: `正在执行：${nodeTitle}` });
                        }
                    } else if (msg.type === 'progress') {
                        hasWsActivity = true;
                        if (executionStartedAt === null) executionStartedAt = Date.now();
                        lastActivityAt = Date.now();
                        const val = Number(data.value) || 0;
                        const max = Number(data.max) || 1;
                        const pct = Math.min(95, Math.max(15, Math.round((val / max) * 100)));
                        onProgress({ stage: 'sampling', percent: pct, detail: `采样进度 ${val}/${max} (${pct}%)` });
                    } else if (msg.type === 'execution_success') {
                        wsDone = true;
                    } else if (msg.type === 'execution_interrupted') {
                        wsInterrupted = true;
                        if (wakeSleep) wakeSleep();
                    } else if (msg.type === 'execution_error') {
                        const firstLine = String(data.exception_message || 'ComfyUI 节点执行出错').split('\n')[0].trim();
                        const nodeLabel = data.node_type ? `节点 #${data.node_id ?? '?'} (${data.node_type})` : 'ComfyUI';
                        wsError = new ComfyExecutionError(`${nodeLabel} 执行失败：${firstLine}`, JSON.stringify(data, null, 2));
                    }
                } catch {
                    // 忽略非 JSON 二进制预览帧
                }
            };
        } catch {
            ws = null;
        }

        try {
            timing.markSubmitted();
            const submitResp = await this.requestJson('/prompt', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    prompt: apiPrompt,
                    client_id: clientId,
                }),
                signal,
            });

            if (submitResp?.node_errors && Object.keys(submitResp.node_errors).length > 0) {
                throw new Error(`工作流节点参数校验失败：${JSON.stringify(submitResp.node_errors)}`);
            }

            currentPromptId = submitResp?.prompt_id;
            if (!currentPromptId) {
                throw new Error('ComfyUI 未返回有效的 prompt_id');
            }

            if (signal?.aborted) {
                await this.cancelPrompt(currentPromptId);
                throw new ComfyCancelledError('已手动停止生成');
            }

            onProgress({ stage: 'queued', percent: 10, detail: '已提交至 ComfyUI，等待开始执行...' });

            const submittedAt = Date.now();
            let lastQueueCheckAt = 0;
            let lastRunningHeartbeatAt = 0;
            let historyEntry = null;

            while (true) {
                if (signal?.aborted || wsInterrupted) {
                    throw new ComfyCancelledError('已手动停止生成');
                }
                if (wsError) {
                    throw wsError instanceof Error ? wsError : new ComfyExecutionError(String(wsError));
                }

                const now = Date.now();
                if (executionStartedAt !== null) {
                    if (timeoutMs > 0) {
                        const idleRef = Math.max(executionStartedAt, lastActivityAt || executionStartedAt);
                        if (now - idleRef >= timeoutMs) {
                            throw new Error(
                                `ComfyUI 执行阶段长时间无响应超时（当前上限 ${formatDurationHint(timeoutMs)}），可在设置中调大超时时间或设为 0（不限时）。`,
                            );
                        }
                    }
                } else if (maxQueueWaitMs > 0 && now - submittedAt >= maxQueueWaitMs) {
                    throw new Error(
                        `ComfyUI 队列等待超过上限（${formatDurationHint(maxQueueWaitMs)}），请检查 ComfyUI 队列或在设置中调大超时时间。`,
                    );
                }

                const hist = await this.requestJson(`/history/${encodeURIComponent(currentPromptId)}`, { signal }).catch(err => {
                    if (signal?.aborted || err?.name === 'AbortError') throw new ComfyCancelledError('已手动停止生成');
                    return null;
                });
                if (hist && hist[currentPromptId]) {
                    historyEntry = hist[currentPromptId];
                    const statusStr = historyEntry?.status?.status_str;
                    const errMsgs = historyEntry?.status?.messages || [];
                    const hasInterruptMsg = Array.isArray(errMsgs) && errMsgs.some(m => Array.isArray(m) && m[0] === 'execution_interrupted');
                    if (hasInterruptMsg) {
                        throw new ComfyCancelledError('任务已在 ComfyUI 中被中断');
                    }
                    if (statusStr === 'error') {
                        throw formatComfyStatusError(errMsgs);
                    }
                    if (historyEntry?.status?.completed || wsDone || (historyEntry.outputs && Object.keys(historyEntry.outputs).length > 0)) {
                        break;
                    }
                }

                // 定期检测 ComfyUI /queue 状态：如果任务仍在外部队列中排队，不计入执行超时并实时告知排队位置；
                // 若已进入执行阶段但未连上 WS（如手机/代理模式），定期刷新已运行耗时避免假死错觉
                if (executionStartedAt === null && now - lastQueueCheckAt >= 2500) {
                    lastQueueCheckAt = now;
                    const queue = await this.requestJson('/queue', { signal }).catch(err => {
                        if (signal?.aborted || err?.name === 'AbortError') throw new ComfyCancelledError('已手动停止生成');
                        return null;
                    });
                    if (queue && typeof queue === 'object') {
                        const runningList = Array.isArray(queue.queue_running) ? queue.queue_running : [];
                        const pendingList = Array.isArray(queue.queue_pending) ? queue.queue_pending : [];
                        const isRunning = runningList.some(item => Array.isArray(item) && item[1] === currentPromptId);
                        if (isRunning) {
                            executionStartedAt = Date.now();
                            lastActivityAt = executionStartedAt;
                            lastRunningHeartbeatAt = executionStartedAt;
                            onProgress({ stage: 'running', percent: 15, detail: 'ComfyUI 正在执行工作流...' });
                        } else {
                            const pendingIdx = pendingList.findIndex(item => Array.isArray(item) && item[1] === currentPromptId);
                            if (pendingIdx >= 0) {
                                const ahead = runningList.length + pendingIdx;
                                onProgress({
                                    stage: 'queued',
                                    percent: 8,
                                    detail: `ComfyUI 队列排队中（前方还有 ${ahead} 个任务，开始执行后才计时）...`,
                                });
                            }
                        }
                    }
                } else if (executionStartedAt !== null && !hasWsActivity && now - lastRunningHeartbeatAt >= 5000) {
                    lastRunningHeartbeatAt = now;
                    const elapsedText = formatDurationHint(now - executionStartedAt);
                    const limitText = timeoutMs > 0 ? ` / 超时上限 ${formatDurationHint(timeoutMs)}` : ' / 不限时';
                    onProgress({
                        stage: 'running',
                        percent: Math.min(90, 15 + Math.floor((now - executionStartedAt) / 15000)),
                        detail: `ComfyUI 正在执行工作流（已运行 ${elapsedText}${limitText}）...`,
                    });
                }

                await new Promise(resolve => {
                    const timer = setTimeout(() => {
                        wakeSleep = null;
                        resolve();
                    }, pollIntervalMs);
                    wakeSleep = () => {
                        clearTimeout(timer);
                        wakeSleep = null;
                        resolve();
                    };
                });
            }

            if (signal?.aborted) {
                throw new ComfyCancelledError('已手动停止生成');
            }
            if (!historyEntry) {
                throw new Error('等待 ComfyUI 出图超时，请检查 ComfyUI 终端日志。');
            }

            const generationTiming = timing.finish(historyEntry, currentPromptId);
            const executionDurationMs = generationTiming.durationMs;

            const isVideoMode = options.mediaKind === 'video';
            onProgress({
                stage: 'downloading',
                percent: 96,
                detail: isVideoMode ? '渲染完成，正在下载生成的视频...' : '渲染完成，正在下载生成的图片...',
            });

            // 收集所有输出：图片、原生 SaveVideo(videos)、VHS_VideoCombine(gifs) 及动图/视频后缀 images
            const rawImages = [];
            const rawVideos = [];
            for (const nodeOut of Object.values(historyEntry.outputs || {})) {
                if (Array.isArray(nodeOut?.videos)) {
                    for (const vid of nodeOut.videos) {
                        if (vid?.filename) rawVideos.push({ ...vid, mediaType: 'video' });
                    }
                }
                if (Array.isArray(nodeOut?.gifs)) {
                    for (const gif of nodeOut.gifs) {
                        if (gif?.filename) {
                            const fmt = getFileFormatExt(gif.filename, gif.format || '');
                            const isImgAnim = fmt === 'gif' || fmt === 'webp';
                            rawVideos.push({ ...gif, mediaType: isImgAnim ? 'animated_image' : 'video' });
                        }
                    }
                }
                if (Array.isArray(nodeOut?.images)) {
                    nodeOut.images.forEach((img, idx) => {
                        if (!img?.filename) return;
                        const fmt = getFileFormatExt(img.filename, img.format || '');
                        const isAnimated = Boolean(nodeOut.animated?.[idx]) || VIDEO_OR_ANIMATED_EXTS.has(fmt);
                        if (isAnimated) {
                            const isImgAnim = fmt === 'gif' || fmt === 'webp';
                            rawVideos.push({ ...img, mediaType: isImgAnim ? 'animated_image' : 'video' });
                        }
                        if (!isVideoMode || !VIDEO_OR_ANIMATED_EXTS.has(fmt) || fmt === 'webp' || fmt === 'gif') {
                            rawImages.push(img);
                        }
                    });
                }
            }

            const downloadStartedAt = Date.now();
            const downloadItems = async list => {
                const results = [];
                for (const meta of list) {
                    if (signal?.aborted) {
                        throw new ComfyCancelledError('已手动停止生成');
                    }
                    const query = new URLSearchParams({
                        filename: meta.filename,
                        subfolder: meta.subfolder || '',
                        type: meta.type || 'output',
                    });
                    const resp = await this.request(`/view?${query.toString()}`, { signal });
                    const blob = await resp.blob();
                    const dataUrl = await blobToDataUrl(blob, meta.filename);
                    const format = getFileFormatExt(meta.filename, meta.format || blob.type || '');
                    results.push({
                        filename: meta.filename,
                        subfolder: meta.subfolder || '',
                        type: meta.type || 'output',
                        format,
                        mediaType: meta.mediaType || (format === 'gif' || format === 'webp' ? 'animated_image' : 'video'),
                        dataUrl,
                    });
                }
                return results;
            };

            if (isVideoMode) {
                const outputVideos = rawVideos.filter(v => v.type === 'output');
                const selectedVideos = outputVideos.length > 0 ? outputVideos : rawVideos;
                if (selectedVideos.length === 0) {
                    throw new Error('视频工作流执行完成，但未检测到任何视频输出（请确认工作流中包含 VHS_VideoCombine 或 SaveVideo 节点）。');
                }
                const videos = await downloadItems(selectedVideos);
                const downloadDurationMs = Math.max(0, Date.now() - downloadStartedAt);
                onProgress({ stage: 'done', percent: 100, detail: `视频生成完成（共 ${videos.length} 个）` });
                return { promptId: currentPromptId, images: [], videos, ...generationTiming, executionDurationMs, downloadDurationMs };
            }

            const outputImages = rawImages.filter(i => i.type === 'output');
            const selectedImages = outputImages.length > 0 ? outputImages : rawImages;

            if (selectedImages.length === 0) {
                throw new Error('工作流执行完成，但未检测到任何图片输出（请确认工作流中包含 SaveImage 或 PreviewImage 节点）。');
            }

            const images = await downloadItems(selectedImages);
            const downloadDurationMs = Math.max(0, Date.now() - downloadStartedAt);

            onProgress({ stage: 'done', percent: 100, detail: `生成完成（共 ${images.length} 张）` });
            return { promptId: currentPromptId, images, videos: [], ...generationTiming, executionDurationMs, downloadDurationMs };
        } catch (err) {
            if (err?.isCancelled || err?.name === 'AbortError' || signal?.aborted) {
                throw new ComfyCancelledError(err?.isCancelled ? err.message : '已手动停止生成');
            }
            throw err;
        } finally {
            if (signal) {
                try {
                    signal.removeEventListener('abort', onAbort);
                } catch {
                    // ignore
                }
            }
            if (ws) {
                try {
                    ws.close();
                } catch {
                    // ignore
                }
            }
        }
    }
}
