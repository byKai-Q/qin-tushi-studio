/**
 * Qin图视工作室 —— 统一第三方云端图视中转站协议适配器（零依赖原生 ESM）
 * 全面兼容：
 * - 生图协议：
 *   1) openai_images       (OpenAI / New-API / One-API / 火山方舟 Seedream / Flux / GPT-Image，支持 /images/generations & /images/edits)
 *   2) openai_chat_image   (中转站 /chat/completions 流式画图：gpt-4o-image / gpt-image-2.6 / nano-banana / 即梦等)
 *   3) gemini_native_image (Google Gemini 原生 generateContent + responseModalities: ["TEXT","IMAGE"])
 *   4) async_image_task    (通用异步提交 + task_id 轮询生图：APIMart / HiAPI / 即梦异步 / 第三方 H3)
 *   5) mupixart_sd55      (Mupixart Seedream 5.5：提交、任务轮询与成品下载)
 * - 视频协议：
 *   1) openai_videos       (New-API /v1/video/generations & OpenAI Sora /v1/videos + /content 二进制取流)
 *   2) minimax_hailuo      (MiniMax 海螺 / H3 原生三段式提交 → query task_id → files/retrieve file_id)
 *   3) volcengine_seedance (火山方舟 / 即梦 Seedance /contents/generations/tasks)
 *   4) openai_chat_video   (中转站 /chat/completions 流式吐出视频链接)
 *   5) custom_async_video  (万能自定义提交/查询路径 + 首帧字段 + JSON 扩展参数)
 */

import {
    computeAspectRatioString, MUPIXART_SD55_PROTOCOL, MUPIXART_SD55_BASE_URL, MUPIXART_SD55_ASPECT_RATIOS,
    MUPIXART_SD55_RESOLUTIONS, parseMupixartReferenceUrls,
} from '../public/js/core/cloud-presets.js';
import { assertOriginAllowed, createOutboundPolicy, fetchUpstream as fetch } from './outbound-policy.mjs';
import { downloadPublicMedia } from './public-image-download.mjs';
import { CUSTOM_CLOUD_MEDIA_PROTOCOL, referenceUrl, runCustomCloudMedia, videoReferenceDataSize } from './custom-cloud-media.mjs';
import { CLOUD_VIDEO_INLINE_LIMIT, cloudVideoReferenceSettings, isCloudVideoAssetId } from '../public/js/core/cloud-media-inputs.js';
import { createPollRetry, describePollRetry, parseRetryAfter } from './poll-retry.mjs';

const defaultUpstreamOrigins = createOutboundPolicy([]).defaultOrigins;

/**
 * 智能拼接 BaseURL 与相对路径，彻底消除 /v1/v1 或 /api/v3/v1 重复拼接坑
 */
export function joinEndpointUrl(baseUrl, subPath = '') {
    const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '');
    const rawSub = String(subPath || '').trim();
    if (!rawSub) return cleanBase;
    if (/^https?:\/\//i.test(rawSub)) return rawSub;

    const cleanSub = rawSub.startsWith('/') ? rawSub : `/${rawSub}`;
    try {
        const u = new URL(cleanBase);
        const bp = u.pathname.replace(/\/+$/, '');
        // 避免 /v1 + /v1/... 或 /v2 + /v2/... 重复
        const mSubVer = /^(\/v\d+(?:beta)?|\/api\/v\d+)(\/.*|$)/i.exec(cleanSub);
        if (mSubVer && bp.toLowerCase().endsWith(mSubVer[1].toLowerCase())) {
            return `${cleanBase}${mSubVer[2] || ''}`;
        }
        // 若 subPath 本身已经带完整版本前缀（如 /v1/video_generation 或 /v2/videos/...），而 base 只是域名或不同版本前缀
        if (mSubVer && bp && !bp.toLowerCase().endsWith(mSubVer[1].toLowerCase())) {
            // 如果 base 以 /v1 结尾但 sub 是 /v2/...，直接拼到 origin
            if (/\/v\d+$/i.test(bp)) {
                return `${u.origin}${cleanSub}`;
            }
        }
        return `${cleanBase}${cleanSub}`;
    } catch {
        return `${cleanBase}${cleanSub}`;
    }
}

export function normalizeOpenAiBase(rawUrl) {
    const clean = String(rawUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
    if (/\/(v\d+(?:beta)?|api\/v\d+)$/i.test(clean)) return clean;
    return `${clean}/v1`;
}

export function parseExtraBody(raw) {
    if (!raw) return {};
    if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
    const text = String(raw).trim();
    if (!text || text === '{}') return {};
    try {
        const parsed = JSON.parse(text);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (err) {
        throw new Error(`额外 JSON 参数格式错误：${err.message}`);
    }
}

function buildAuthHeaders(apiKey, { isGemini = false, baseUrl = '' } = {}) {
    const headers = {};
    const key = String(apiKey || '').trim();
    if (!key) return headers;
    if (isGemini) {
        headers['x-goog-api-key'] = key;
        if (!/googleapis\.com/i.test(baseUrl) && key.startsWith('sk-')) {
            headers.Authorization = `Bearer ${key}`;
        }
    } else {
        headers.Authorization = `Bearer ${key}`;
    }
    return headers;
}

function dataUrlToBuffer(dataUrl) {
    const m = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(String(dataUrl || '').trim());
    if (!m) throw new Error('无效的参考图 DataURL');
    const mimeType = m[1].toLowerCase();
    const buffer = Buffer.from(m[2], 'base64');
    const ext = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'image/webp': 'webp',
        'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/gif': 'gif' }[mimeType] || 'png';
    return { buffer, mimeType, ext };
}

/**
 * 零依赖探测常见图片（PNG / JPEG / WebP）真实像素宽高
 */
export function probeImageDimensions(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 24) return { width: 0, height: 0 };
    // PNG: 89 50 4E 47 ... IHDR width@16, height@20 (big-endian)
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
        return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    }
    const gifHeader = buffer.toString('ascii', 0, 6);
    if (gifHeader === 'GIF87a' || gifHeader === 'GIF89a') {
        return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
    }
    // WebP (RIFF....WEBP)
    if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
        const chunk = buffer.toString('ascii', 12, 16);
        if (chunk === 'VP8X' && buffer.length >= 30) {
            const w = 1 + buffer.readUIntLE(24, 3);
            const h = 1 + buffer.readUIntLE(27, 3);
            return { width: w, height: h };
        }
        if (chunk === 'VP8 ' && buffer.length >= 30) {
            return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
        }
        if (chunk === 'VP8L' && buffer.length >= 25) {
            const bits = buffer.readUInt32LE(21);
            return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
        }
    }
    // JPEG: scan SOF0/SOF2 markers
    if (buffer[0] === 0xff && buffer[1] === 0xd8) {
        let off = 2;
        while (off + 8 < buffer.length) {
            if (buffer[off] !== 0xff) break;
            const marker = buffer[off + 1];
            if (marker === 0xd9 || marker === 0xda) break;
            const len = buffer.readUInt16BE(off + 2);
            if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
                return { height: buffer.readUInt16BE(off + 5), width: buffer.readUInt16BE(off + 7) };
            }
            if (len < 2) break;
            off += 2 + len;
        }
    }
    return { width: 0, height: 0 };
}

/**
 * 从对话流 Markdown / HTML / 纯文本中智能抽取图片或视频链接 / DataURL
 */
export function extractMediaFromText(text, kind = 'image') {
    const src = String(text || '');
    if (!src) return null;

    if (kind === 'image') {
        const dataMatch = /(data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]+)/i.exec(src);
        if (dataMatch) return { dataUrl: dataMatch[1] };
        const mdImg = /!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/i.exec(src);
        if (mdImg) return { url: mdImg[1] };
        const htmlImg = /<img[^>]+src=["'](https?:\/\/[^"']+)["']/i.exec(src);
        if (htmlImg) return { url: htmlImg[1] };
        const bareImg = /(https?:\/\/[^\s"'<>)]+?\.(?:png|jpe?g|webp|gif)(?:\?[^\s"'<>)]*)?)/i.exec(src);
        if (bareImg) return { url: bareImg[1] };
        // 某些中转返回不带后缀的签名图链（如 ![image](...) 已覆盖，或 markdown 链接）
        const mdLink = /\[[^\]]*(?:image|img|下载|查看|图片)[^\]]*\]\((https?:\/\/[^\s)]+)\)/i.exec(src);
        if (mdLink) return { url: mdLink[1] };
    } else {
        const htmlVid = /<(?:video|source)[^>]+src=["'](https?:\/\/[^"']+)["']/i.exec(src);
        if (htmlVid) return { url: htmlVid[1] };
        const bareVid = /(https?:\/\/[^\s"'<>)]+?\.(?:mp4|webm|mov)(?:\?[^\s"'<>)]*)?)/i.exec(src);
        if (bareVid) return { url: bareVid[1] };
        const mdVid = /\[[^\]]*(?:video|mp4|下载|视频|播放|点击)[^\]]*\]\((https?:\/\/[^\s)]+)\)/i.exec(src);
        if (mdVid) return { url: mdVid[1] };
        const onlyUrl = /^(https?:\/\/[^\s"'<>)]+)$/i.exec(src.trim());
        if (onlyUrl) return { url: onlyUrl[1] };
    }
    return null;
}

/**
 * 深度扫描任意中转 JSON 响应，定位图片或视频的 base64 / url
 */
export function deepFindMediaResult(obj, kind = 'image', depth = 0) {
    if (!obj || depth > 8) return null;
    if (typeof obj === 'string') {
        if (obj.startsWith('data:image/') && kind === 'image') return { dataUrl: obj };
        if (obj.startsWith('data:video/') && kind === 'video') return { dataUrl: obj };
        if (/^https?:\/\//i.test(obj)) {
            if (kind === 'video' && /\.(mp4|webm|mov)(\?|$)/i.test(obj)) return { url: obj };
            if (kind === 'image' && /\.(png|jpe?g|webp|gif)(\?|$)/i.test(obj)) return { url: obj };
        }
        return null;
    }
    if (Array.isArray(obj)) {
        for (const item of obj) {
            const found = deepFindMediaResult(item, kind, depth + 1);
            if (found) return found;
        }
        return null;
    }
    if (typeof obj !== 'object') return null;

    if (kind === 'image') {
        if (typeof obj.b64_json === 'string' && obj.b64_json.length > 32) {
            return { b64: obj.b64_json, mimeType: obj.mime_type || 'image/png' };
        }
        if (typeof obj.base64 === 'string' && obj.base64.length > 32) {
            return { b64: obj.base64, mimeType: obj.mime_type || 'image/png' };
        }
        for (const k of ['image_url', 'img_url', 'url', 'download_url', 'output_url']) {
            const v = obj[k];
            if (typeof v === 'string' && /^https?:\/\//i.test(v)) return { url: v };
            if (v && typeof v === 'object' && typeof v.url === 'string' && /^(https?:\/\/|data:)/i.test(v.url)) {
                return v.url.startsWith('data:') ? { dataUrl: v.url } : { url: v.url };
            }
        }
    } else {
        for (const k of ['video_url', 'download_url', 'play_url', 'mp4_url', 'file_url', 'output_url']) {
            const v = obj[k];
            if (typeof v === 'string' && /^https?:\/\//i.test(v)) return { url: v };
        }
        if (typeof obj.url === 'string' && /^https?:\/\//i.test(obj.url)) {
            // 排除显然是原图缩略图/封面图的字段（同级有 video_url 时已在上方优先命中）
            if (!/\.(png|jpe?g|webp|gif)(\?|$)/i.test(obj.url)) {
                return { url: obj.url };
            }
        }
    }

    // 优先深入最常见的容器字段
    const priorityKeys = ['data', 'output', 'outputs', 'result', 'results', 'content', 'file', 'video', 'videos', 'image', 'images', 'task_result', 'choices', 'message'];
    for (const k of priorityKeys) {
        if (obj[k] !== undefined) {
            const found = deepFindMediaResult(obj[k], kind, depth + 1);
            if (found) return found;
        }
    }
    for (const [k, v] of Object.entries(obj)) {
        if (priorityKeys.includes(k)) continue;
        if (v && typeof v === 'object') {
            const found = deepFindMediaResult(v, kind, depth + 1);
            if (found) return found;
        }
    }
    return null;
}

export function deepFindTaskId(obj) {
    if (!obj || typeof obj !== 'object') return '';
    for (const k of ['task_id', 'taskId', 'id', 'request_id', 'job_id']) {
        if (typeof obj[k] === 'string' && obj[k].trim()) return obj[k].trim();
        if (typeof obj[k] === 'number') return String(obj[k]);
    }
    if (obj.data && typeof obj.data === 'object') {
        const inner = deepFindTaskId(obj.data);
        if (inner) return inner;
    }
    if (obj.result && typeof obj.result === 'object') {
        const inner = deepFindTaskId(obj.result);
        if (inner) return inner;
    }
    return '';
}

export function classifyAsyncTaskState(obj) {
    const rawStatus = String(
        obj?.status ??
        obj?.state ??
        obj?.task_status ??
        obj?.data?.status ??
        obj?.data?.state ??
        obj?.data?.task_status ??
        '',
    )
        .trim()
        .toLowerCase();

    let progress = null;
    const rawProg = obj?.progress ?? obj?.data?.progress ?? obj?.percentage;
    if (typeof rawProg === 'number' && Number.isFinite(rawProg)) {
        progress = rawProg <= 1 && rawProg > 0 ? Math.round(rawProg * 100) : Math.round(rawProg);
    } else if (typeof rawProg === 'string') {
        const m = /(\d+(?:\.\d+)?)/.exec(rawProg);
        if (m) progress = Math.round(Number(m[1]));
    }

    const errMsg =
        obj?.error?.message ||
        (typeof obj?.error === 'string' ? obj.error : '') ||
        obj?.fail_reason ||
        obj?.data?.fail_reason ||
        obj?.data?.error?.message ||
        (obj?.base_resp?.status_code && obj.base_resp.status_code !== 0 ? obj.base_resp.status_msg : '') ||
        '';

    if (['succeeded', 'success', 'completed', 'done', 'finished', 'succeed', '3'].includes(rawStatus)) {
        return { state: 'done', rawStatus, progress: 100, error: '' };
    }
    if (['failed', 'fail', 'error', 'cancelled', 'canceled', 'rejected', 'timeout', '4'].includes(rawStatus)) {
        return { state: 'failed', rawStatus, progress: progress ?? 0, error: errMsg || `远端任务失败 (${rawStatus})` };
    }
    return { state: 'running', rawStatus: rawStatus || 'processing', progress, error: '' };
}

async function fetchJsonChecked(url, options = {}, timeoutMs) {
    let resp;
    let text;
    try {
        resp = await fetch(url, options, { timeoutMs });
        text = await resp.text();
    } catch (err) {
        if (timeoutMs > 0 && err?.name === 'TimeoutError') {
            throw new Error(`等待云端生图响应超过 ${Math.round(timeoutMs / 1000)} 秒`, { cause: err });
        }
        throw err;
    }
    let json = null;
    try {
        json = text ? JSON.parse(text) : null;
    } catch {
        json = null;
    }
    if (!resp.ok) {
        const msg = json?.error?.message || json?.message || json?.base_resp?.status_msg || text.slice(0, 320) || `HTTP ${resp.status}`;
        // 状态码与 Retry-After 随错误带出，供轮询判断"暂时性故障"还是"明确失败"。
        throw Object.assign(new Error(`中转接口返回 ${resp.status}：${msg}`), {
            httpStatus: resp.status, retryAfterMs: parseRetryAfter(resp.headers.get('retry-after')),
        });
    }
    if (json?.base_resp?.status_code && Number(json.base_resp.status_code) !== 0) {
        throw new Error(`平台业务错误 (${json.base_resp.status_code})：${json.base_resp.status_msg || '未知错误'}`);
    }
    return { json, text, status: resp.status, headers: resp.headers };
}

async function downloadMediaBuffer(mediaFound, { authHeaders = {}, baseUrl, kind = 'image', signal, publicOnly = false } = {}) {
    if (!mediaFound) throw new Error('接口已响应，但未解析出任何图片或视频输出');
    if (mediaFound.dataUrl) {
        const parsed = dataUrlToBuffer(mediaFound.dataUrl);
        return parsed;
    }
    if (mediaFound.b64) {
        const buffer = Buffer.from(mediaFound.b64, 'base64');
        const mimeType = mediaFound.mimeType || (kind === 'video' ? 'video/mp4' : 'image/png');
        const ext = kind === 'video' ? 'mp4' : mimeType.includes('jpeg') ? 'jpg' : mimeType.includes('webp') ? 'webp' : 'png';
        return { buffer, mimeType, ext };
    }
    if (mediaFound.url) {
        const authOrigin = baseUrl ? new URL(baseUrl).origin : undefined;
        const isTrustedOrigin = origin => {
            if (publicOnly) return false;
            // 内置的其他服务地址不自动继承为该档案的可访问 CDN。
            if (origin !== authOrigin && defaultUpstreamOrigins.has(origin)) return false;
            try { assertOriginAllowed(origin); return true; } catch { return false; }
        };
        const { buffer, contentType, url } = await downloadPublicMedia(mediaFound.url, { kind, signal, isTrustedOrigin, authOrigin, authHeaders, publicOnly });
        const ct = String(contentType || '').toLowerCase();
        const pathname = url.pathname.toLowerCase();
        let ext = kind === 'video' ? 'mp4' : 'png';
        let mimeType = ct || (kind === 'video' ? 'video/mp4' : 'image/png');
        if (ct.includes('webm') || pathname.endsWith('.webm')) {
            ext = 'webm';
            mimeType = 'video/webm';
        } else if (ct.includes('mp4') || pathname.endsWith('.mp4')) {
            ext = 'mp4';
            mimeType = 'video/mp4';
        } else if (ct.includes('quicktime') || pathname.endsWith('.mov')) {
            ext = 'mov';
            mimeType = 'video/quicktime';
        } else if (ct.includes('jpeg') || /\.jpe?g$/.test(pathname)) {
            ext = 'jpg';
            mimeType = 'image/jpeg';
        } else if (ct.includes('webp') || pathname.endsWith('.webp')) {
            ext = 'webp';
            mimeType = 'image/webp';
        } else if (ct.includes('png') || pathname.endsWith('.png')) {
            ext = 'png';
            mimeType = 'image/png';
        } else if (ct.includes('gif') || pathname.endsWith('.gif')) {
            ext = 'gif';
            mimeType = 'image/gif';
        }
        return { buffer, mimeType, ext };
    }
    throw new Error('媒体结果格式无效');
}

function sleepAbortable(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(Object.assign(new Error('已手动中止'), { name: 'AbortError' }));
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(Object.assign(new Error('已手动中止'), { name: 'AbortError' }));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

async function runChatCompletionsMedia({ baseUrl, apiKey, model, submitPath, prompt, referenceDataUrls = [], extraBody = {}, kind = 'image', onProgress, signal }) {
    const base = normalizeOpenAiBase(baseUrl);
    const url = joinEndpointUrl(base, submitPath || '/chat/completions');
    const authHeaders = buildAuthHeaders(apiKey);

    const userContent = [];
    if (referenceDataUrls.length > 0) {
        for (const refUrl of referenceDataUrls) {
            userContent.push({ type: 'image_url', image_url: { url: refUrl } });
        }
    }
    userContent.push({ type: 'text', text: prompt });

    const body = {
        model,
        stream: true,
        messages: [{ role: 'user', content: referenceDataUrls.length > 0 ? userContent : prompt }],
        ...extraBody,
    };

    onProgress?.(16, `正在连接对话流中转 (${model})...`);
    const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify(body),
        signal,
    });
    if (!resp.ok) {
        const txt = await resp.text().catch(() => '');
        throw new Error(`对话流中转报错 (${resp.status})：${txt.slice(0, 320)}`);
    }

    const ct = String(resp.headers.get('content-type') || '').toLowerCase();
    let accText = '';
    let directMedia = null;

    if (ct.includes('text/event-stream') && resp.body) {
        const reader = resp.body.getReader();
        const dec = new TextDecoder('utf-8');
        let buf = '';
        let tick = 20;
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            const lines = buf.split(/\r?\n/);
            buf = lines.pop() || '';
            for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line.startsWith('data:')) continue;
                const dataStr = line.slice(5).trim();
                if (!dataStr || dataStr === '[DONE]') continue;
                try {
                    const obj = JSON.parse(dataStr);
                    const delta = obj?.choices?.[0]?.delta || obj?.choices?.[0]?.message || {};
                    if (typeof delta.content === 'string') accText += delta.content;
                    if (Array.isArray(delta.images) && delta.images.length > 0) {
                        const found = deepFindMediaResult(delta.images, kind);
                        if (found) directMedia = found;
                    }
                    const progMatch = /(\d{1,3})\s*%/.exec(accText.slice(-80));
                    if (progMatch) {
                        tick = Math.max(tick, Math.min(90, Number(progMatch[1])));
                    } else {
                        tick = Math.min(86, tick + 1);
                    }
                    onProgress?.(tick, `中转流式生成中 (${model})...`);
                } catch {
                    // ignore non-json chunks
                }
            }
        }
    } else {
        const text = await resp.text();
        try {
            const json = JSON.parse(text);
            directMedia = deepFindMediaResult(json?.choices?.[0]?.message?.images || json?.data, kind);
            const msgContent = json?.choices?.[0]?.message?.content;
            accText = typeof msgContent === 'string' ? msgContent : JSON.stringify(msgContent || '');
        } catch {
            accText = text;
        }
    }

    const media = directMedia || extractMediaFromText(accText, kind);
    if (!media) {
        const summary = accText.replace(/https?:\/\/[^\s"'<>]+/gi, '[远端链接]').slice(0, 260);
        throw new Error(`模型返回文本中未检测到${kind === 'video' ? '视频' : '图片'}输出：${summary}`);
    }
    onProgress?.(92, `正在由服务端免跨域下载${kind === 'video' ? '视频' : '成品图'}...`);
    return downloadMediaBuffer(media, { authHeaders, baseUrl: base, kind, signal });
}

function sd55ReferenceUrls(params) {
    if (Array.isArray(params.referenceDataUrls) && params.referenceDataUrls.some(Boolean)) {
        throw new Error('Mupixart SD55 只接受公网 HTTP(S) 参考图链接。请移除上传的本地参考图，并输入可公开访问的链接。');
    }
    if (params.referenceUrls !== undefined && !Array.isArray(params.referenceUrls)) {
        throw new Error('Mupixart SD55 参考图链接须为数组。');
    }
    return parseMupixartReferenceUrls(params.referenceUrls ?? params.profile?.referenceUrlsText);
}

function sd55AspectRatio(value, width, height) {
    const explicit = String(value || '').trim();
    if (MUPIXART_SD55_ASPECT_RATIOS.includes(explicit)) return explicit;
    const match = /^(\d+):(\d+)$/.exec(explicit);
    if (match && Number(match[1]) && Number(match[2])) return computeAspectRatioString(Number(match[1]), Number(match[2]), MUPIXART_SD55_ASPECT_RATIOS);
    return computeAspectRatioString(width, height, MUPIXART_SD55_ASPECT_RATIOS);
}

function isSd55TaskId(value) {
    return typeof value === 'string' && value.trim() && value !== '.' && value !== '..';
}

function readSd55ImageFormat(buffer) {
    const { width, height } = probeImageDimensions(buffer);
    if (!width || !height) return null;
    if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) &&
        buffer.toString('ascii', 12, 16) === 'IHDR') return { ext: 'png', mimeType: 'image/png' };
    if (buffer[0] === 0xff && buffer[1] === 0xd8) return { ext: 'jpg', mimeType: 'image/jpeg' };
    if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
        return { ext: 'webp', mimeType: 'image/webp' };
    }
    if (['GIF87a', 'GIF89a'].includes(buffer.toString('ascii', 0, 6))) return { ext: 'gif', mimeType: 'image/gif' };
    return null;
}

function customMediaFormat(buffer, kind) {
    const brand = buffer.toString('ascii', 8, 12);
    const isoMedia = buffer.toString('ascii', 4, 8) === 'ftyp';
    const imageBrands = ['avif', 'avis', 'heic', 'heix', 'mif1', 'msf1'];
    if (kind === 'image') {
        const common = readSd55ImageFormat(buffer);
        if (common) return common;
        if (isoMedia && imageBrands.includes(brand)) {
            const ext = brand === 'avif' || brand === 'avis' ? 'avif' : 'heic';
            return { ext, mimeType: `image/${ext}` };
        }
        if (buffer.length >= 54 && buffer.toString('ascii', 0, 2) === 'BM') return { ext: 'bmp', mimeType: 'image/bmp' };
    } else {
        if (isoMedia && !imageBrands.includes(brand)) return brand === 'qt  ' ? { ext: 'mov', mimeType: 'video/quicktime' } : { ext: 'mp4', mimeType: 'video/mp4' };
        if (buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return { ext: 'webm', mimeType: 'video/webm' };
        if (buffer.toString('ascii', 0, 4) === 'OggS') return { ext: 'ogv', mimeType: 'video/ogg' };
    }
    throw new Error(`渠道成品内容无法识别为支持的${kind === 'image' ? '图片' : '视频'}文件。`);
}

async function generateCustomChannel(params, { kind, onProgress, onTaskReceipt, signal }) {
    const startedAt = Date.now();
    const result = await runCustomCloudMedia(params, { kind, onProgress, onTaskReceipt, signal, download: downloadMediaBuffer, sleep: sleepAbortable });
    let format;
    try { format = customMediaFormat(result.buffer, kind); } catch (error) {
        if (result.remoteTaskId) Object.assign(error, { remoteTaskId: result.remoteTaskId, remoteTaskPhase: 'result_ready' });
        throw error;
    }
    return {
        ...result, ...format,
        ...(kind === 'image' ? probeImageDimensions(result.buffer) : {}),
        ...(params.remoteTaskId == null ? { durationMs: Math.max(1, Date.now() - startedAt), durationSource: 'end-to-end' } : {}),
        modelLabel: [params.profile.name || '自定义云端渠道', result.model].filter(Boolean).join(' · '),
    };
}

async function submitSd55Image(params, { baseUrl, authHeaders, prompt, width, height, onProgress, signal }) {
    if (typeof params.prompt !== 'string' || !prompt || prompt.length > 40_000 || [...prompt].length > 20_000) {
        throw new Error('Mupixart SD55 提示词须为 1–20000 字符。');
    }
    const profile = params.profile || {};
    const resolution = String(profile.resolution || '2k').trim().toLowerCase();
    if (!MUPIXART_SD55_RESOLUTIONS.some(({ value }) => value === resolution)) throw new Error('Mupixart SD55 仅支持 1K 或 2K 输出。');
    const aspectRatio = sd55AspectRatio(params.aspectRatio ?? profile.aspectRatio, width, height);
    const urls = sd55ReferenceUrls(params);
    const payload = { prompt, aspect_ratio: aspectRatio, resolution };
    if (urls.length) payload.image_urls = urls;

    onProgress?.(14, `正在提交 Mupixart SD55 ${resolution.toUpperCase()} 生图任务…`);
    const { json, status } = await fetchJsonChecked(joinEndpointUrl(baseUrl, '/relay/generateSD55'), {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders }, body: JSON.stringify(payload), signal,
    }, 30_000);
    const taskId = json?.data?.task_id;
    if (status !== 201 || (json?.code != null && json.code !== 201) || !isSd55TaskId(taskId)) {
        throw new Error('Mupixart SD55 提交未返回有效的任务 ID。请核对账号任务记录后再重试。');
    }
    return taskId;
}

async function generateSd55Image(params, { startedAt, baseUrl, apiKey, prompt, width, height, onProgress, onTaskReceipt, signal }) {
    if (!apiKey) throw new Error('请在 Mupixart SD55 档案中填写 API Key。');
    let apiUrl;
    try { apiUrl = new URL(baseUrl); } catch { throw new Error('Mupixart SD55 Base URL 格式无效。'); }
    if (apiUrl.search || apiUrl.hash) throw new Error('Mupixart SD55 Base URL 不能包含查询参数或片段。');
    const authHeaders = { 'X-API-Key': apiKey };
    const resume = params.remoteTaskId != null;
    let taskId = params.remoteTaskId;
    if (resume && !isSd55TaskId(taskId)) throw new Error('Mupixart SD55 续查任务 ID 无效，未重新提交。');
    if (!resume) taskId = await submitSd55Image(params, { baseUrl, authHeaders, prompt, width, height, onProgress, signal });
    const requestedTimeout = Number(params.timeoutMs);
    const timeoutMs = Number.isFinite(requestedTimeout) ? Math.max(900_000, requestedTimeout) : 900_000;
    let remoteTaskPhase = 'accepted';
    try {
        try {
            await onTaskReceipt?.(taskId, remoteTaskPhase);
        } finally {
            onProgress?.(18, `Mupixart SD55 ${resume ? '续查' : '已受理'}，任务 ID ${taskId}`, { remoteTaskId: taskId, remoteTaskPhase });
        }
        const { media } = await pollAsyncTaskForMedia({
            baseUrl, pollTemplate: '/relay/task/{task_id}', taskId, authHeaders, kind: 'image', timeoutMs, startedAt, onProgress, signal,
            pollIntervalMs: 5_000,
            readState(json) {
                const task = json?.data;
                if ((json?.code != null && json.code !== 200) || typeof task?.status !== 'string' ||
                    (task.task_id != null && task.task_id !== taskId)) {
                    throw new Error(`Mupixart SD55 任务查询未返回有效状态（任务 ID ${taskId}）。`);
                }
                const state = classifyAsyncTaskState({ status: task.status, error: task.error_msg });
                if (state.state === 'failed') state.remoteTaskTerminal = true;
                return state;
            },
            readMedia(json) {
                remoteTaskPhase = 'result_ready';
                const result = json?.data?.result_url;
                if (typeof result !== 'string' || !/^https?:\/\//i.test(result)) {
                    throw new Error(`Mupixart SD55 任务已成功，但没有返回有效的成品链接（任务 ID ${taskId}）。`);
                }
                return { url: result };
            },
        });
        await onTaskReceipt?.(taskId, remoteTaskPhase);
        onProgress?.(92, 'Mupixart 已出图，正在取回成品…', { remoteTaskId: taskId, remoteTaskPhase });
        const { buffer } = await downloadMediaBuffer(media, { authHeaders, baseUrl, kind: 'image', signal });
        const format = readSd55ImageFormat(buffer);
        if (!format) throw new Error(`Mupixart SD55 成品链接未返回有效的 PNG、JPEG、WebP 或 GIF（任务 ID ${taskId}）。`);
        return { buffer, ...format, remoteTaskId: taskId };
    } catch (error) {
        const receiptPhase = error.remoteTaskTerminal ? 'failed' : remoteTaskPhase;
        try { await onTaskReceipt?.(taskId, receiptPhase); } catch { /* 保留原始错误和远端任务 ID。 */ }
        throw Object.assign(error, { remoteTaskId: taskId, remoteTaskPhase });
    }
}

/**
 * 统一云端生图入口
 */
export async function generateCloudImage(params, { onProgress, onTaskReceipt, signal } = {}) {
    const startedAt = Date.now();
    const profile = params.profile || {};
    const protocol = profile.protocol || 'openai_images';
    if (protocol === CUSTOM_CLOUD_MEDIA_PROTOCOL) {
        return generateCustomChannel(params, { kind: 'image', onProgress, onTaskReceipt, signal });
    }
    const isSd55 = protocol === MUPIXART_SD55_PROTOCOL;
    const baseUrl = String(profile.baseUrl || '').trim() || (isSd55 ? MUPIXART_SD55_BASE_URL : '');
    const apiKey = String(profile.apiKey || '').trim();
    const model = String(profile.model || '').trim() || (isSd55 ? 'Seedream 5.5' : '');
    const prompt = String(params.prompt || '').trim();
    const width = Number(params.width) || 1024;
    const height = Number(params.height) || 1024;
    const aspectRatio = computeAspectRatioString(width, height);
    const referenceDataUrls = Array.isArray(params.referenceDataUrls) ? params.referenceDataUrls.filter(Boolean) : [];
    const extraBody = isSd55 ? {} : parseExtraBody(profile.extraBodyText);
    const timeoutMs = Number(params.timeoutMs) === 0 ? 0 : Math.max(30000, Number(params.timeoutMs) || 600000);

    if (!baseUrl) throw new Error('云端生图档案缺少 Base URL，请在「连接与引擎 → 云端图视中转」中填写。');
    if (!model) throw new Error('云端生图档案缺少模型 ID（例如 gpt-image-1 / doubao-seedream-5-0-lite）。');
    if (!isSd55 && !prompt) throw new Error('请输入正向画面提示词。');

    let mediaResult = null;
    let requestedSize;

    if (isSd55) {
        mediaResult = await generateSd55Image(params, { startedAt, baseUrl, apiKey, prompt, width, height, onProgress, onTaskReceipt, signal });
    } else if (protocol === 'openai_chat_image') {
        const ratioHint = profile.sizeMode === 'ratio' ? `\n[Aspect Ratio: ${aspectRatio}]` : '';
        mediaResult = await runChatCompletionsMedia({
            baseUrl,
            apiKey,
            model,
            submitPath: profile.submitPath || '/chat/completions',
            prompt: `${prompt}${ratioHint}`,
            referenceDataUrls,
            extraBody,
            kind: 'image',
            onProgress,
            signal,
        });
    } else if (protocol === 'gemini_native_image') {
        const cleanBase = baseUrl.replace(/\/+$/, '');
        const endpoint = `${cleanBase}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
        const authHeaders = buildAuthHeaders(apiKey, { isGemini: true, baseUrl: cleanBase });
        const parts = [];
        for (const ref of referenceDataUrls) {
            const parsed = dataUrlToBuffer(ref);
            parts.push({ inlineData: { mimeType: parsed.mimeType, data: parsed.buffer.toString('base64') } });
        }
        parts.push({ text: prompt });

        const genCfg = {
            responseModalities: ['TEXT', 'IMAGE'],
            imageConfig: { aspectRatio },
            ...extraBody,
        };
        onProgress?.(25, `正在调用 Gemini 原生画图 (${model} · ${aspectRatio})...`);
        const { json } = await fetchJsonChecked(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders },
            body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: genCfg }),
            signal,
        });

        const candParts = json?.candidates?.[0]?.content?.parts || [];
        const imgPart = candParts.find(p => p?.inlineData?.data || p?.inline_data?.data);
        const inline = imgPart?.inlineData || imgPart?.inline_data;
        if (!inline?.data) {
            const txtPart = candParts.map(p => p?.text || '').join(' ').trim();
            throw new Error(`Gemini 未返回图像数据${txtPart ? `（模型回复：${txtPart.slice(0, 180)}）` : ''}`);
        }
        const mimeType = inline.mimeType || inline.mime_type || 'image/png';
        mediaResult = await downloadMediaBuffer({ b64: inline.data, mimeType }, { kind: 'image', signal });
    } else if (protocol === 'async_image_task') {
        const base = normalizeOpenAiBase(baseUrl);
        const authHeaders = buildAuthHeaders(apiKey);
        const submitUrl = joinEndpointUrl(base, profile.submitPath || '/images/tasks');
        const payload = {
            model,
            prompt,
            size: profile.sizeMode === 'ratio' ? aspectRatio : `${width}x${height}`,
            ...extraBody,
        };
        if (referenceDataUrls.length > 0) {
            const field = profile.refField || 'image_urls';
            if (params.strictReferences && referenceDataUrls.length > 1 && !field.endsWith('s')) {
                throw new Error('当前云端生图档案只配置了单图字段，请减少参考图或更换档案。');
            }
            payload[field] = field.endsWith('s') ? referenceDataUrls : referenceDataUrls[0];
        }
        onProgress?.(14, `正在提交异步生图任务 (${model})...`);
        const { json: subJson } = await fetchJsonChecked(submitUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders },
            body: JSON.stringify(payload),
            signal,
        });
        let found = deepFindMediaResult(subJson, 'image');
        if (!found) {
            const taskId = deepFindTaskId(subJson);
            if (!taskId) throw new Error(`未从提交响应中拿到 task_id 或图片：${JSON.stringify(subJson).slice(0, 240)}`);
            const polled = await pollAsyncTaskForMedia({
                baseUrl: base,
                pollTemplate: profile.pollPath || '/tasks/{task_id}',
                taskId,
                authHeaders,
                kind: 'image',
                timeoutMs,
                startedAt,
                onProgress,
                signal,
            });
            found = polled.media;
        }
        onProgress?.(92, '正在下载高清成图...');
        mediaResult = await downloadMediaBuffer(found, { authHeaders, baseUrl, kind: 'image', signal });
    } else {
        // 默认 openai_images（支持文生图 /images/generations & 带参考图 edits 或 json_image）
        const base = normalizeOpenAiBase(baseUrl);
        const authHeaders = buildAuthHeaders(apiKey);
        let respJson = null;

        if (referenceDataUrls.length > 0 && profile.editMode === 'multipart_edits') {
            const editUrl = joinEndpointUrl(base, profile.editPath || '/images/edits');
            const fd = new FormData();
            fd.append('model', model);
            fd.append('prompt', prompt);
            fd.append('size', profile.sizeMode === 'ratio' ? aspectRatio : `${width}x${height}`);
            if (profile.quality) fd.append('quality', profile.quality);
            for (const [k, v] of Object.entries(extraBody)) {
                fd.append(k, typeof v === 'string' ? v : JSON.stringify(v));
            }
            referenceDataUrls.forEach((ref, idx) => {
                const p = dataUrlToBuffer(ref);
                const fieldName = referenceDataUrls.length > 1 ? 'image[]' : 'image';
                fd.append(fieldName, new Blob([p.buffer], { type: p.mimeType }), `ref_${idx + 1}.${p.ext}`);
            });
            onProgress?.(22, `正在上传 ${referenceDataUrls.length} 张参考图并调用改图接口 (${model})...`);
            const res = await fetchJsonChecked(editUrl, { method: 'POST', headers: authHeaders, body: fd, signal }, timeoutMs);
            respJson = res.json;
        } else {
            const genUrl = joinEndpointUrl(base, profile.submitPath || '/images/generations');
            const body = {
                model,
                prompt,
                n: 1,
                ...extraBody,
            };
            if (profile.sizeMode === 'ratio') {
                body.aspect_ratio = aspectRatio;
            } else if (profile.sizeMode !== 'none') {
                body.size = `${width}x${height}`;
                requestedSize = body.size;
            }
            if (profile.quality) body.quality = profile.quality;
            if (referenceDataUrls.length > 0) {
                const rf = profile.refField || 'image';
                body[rf] = rf.endsWith('s') || referenceDataUrls.length > 1 ? referenceDataUrls : referenceDataUrls[0];
            }
            onProgress?.(22, `正在调用云端生图接口 (${model} · ${body.size || body.aspect_ratio || '默认尺寸'})...`);
            const res = await fetchJsonChecked(genUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...authHeaders },
                body: JSON.stringify(body),
                signal,
            }, timeoutMs);
            respJson = res.json;
        }

        let found = deepFindMediaResult(respJson, 'image');
        // 兼容部分中转在 /images/generations 下也返回异步 task_id
        if (!found) {
            const taskId = deepFindTaskId(respJson);
            if (taskId && profile.pollPath) {
                const polled = await pollAsyncTaskForMedia({
                    baseUrl: base,
                    pollTemplate: profile.pollPath,
                    taskId,
                    authHeaders,
                    kind: 'image',
                    timeoutMs,
                    startedAt,
                    onProgress,
                    signal,
                });
                found = polled.media;
            }
        }
        onProgress?.(92, '正在拉取成品图并写入资产库...');
        mediaResult = await downloadMediaBuffer(found, { authHeaders, baseUrl, kind: 'image', signal });
    }

    const dims = probeImageDimensions(mediaResult.buffer);
    return {
        buffer: mediaResult.buffer,
        ext: mediaResult.ext || 'png',
        mimeType: mediaResult.mimeType || 'image/png',
        width: dims.width || width,
        height: dims.height || height,
        requestedSize: dims.width && dims.height ? requestedSize : undefined,
        ...(params.remoteTaskId == null ? { durationMs: Math.max(1, Date.now() - startedAt), durationSource: 'end-to-end' } : {}),
        modelLabel: `${profile.name || '云端中转'} · ${model}`,
        remoteTaskId: mediaResult.remoteTaskId,
    };
}

/**
 * 通用异步轮询器
 */
async function pollAsyncTaskForMedia({ baseUrl, pollTemplate, taskId, authHeaders, kind, timeoutMs, startedAt, onProgress, signal,
    pollIntervalMs, readState = classifyAsyncTaskState, readMedia = json => deepFindMediaResult(json, kind) }) {
    const pollUrl = joinEndpointUrl(baseUrl, String(pollTemplate).replace(/\{task_id\}/gi, encodeURIComponent(taskId)));
    let attempt = 0;
    // 暂时性故障（网络、429、5xx）退避重试，连续失败 5 次才报错；400/401 等明确失败立即抛出。
    const queryWithRetry = createPollRetry({
        signal, sleep: sleepAbortable,
        onRetry: info => onProgress?.(
            Math.min(88, 18 + attempt * 4), `${describePollRetry(info)} (${String(taskId).slice(0, 14)})`,
        ),
    });
    while (true) {
        if (timeoutMs > 0 && Date.now() - startedAt > timeoutMs) {
            throw new Error(`云端任务轮询超时（>${Math.round(timeoutMs / 1000)}s），task_id=${taskId}`);
        }
        await sleepAbortable(pollIntervalMs ?? (attempt === 0 ? 2200 : 4000), signal);
        attempt += 1;

        const { json } = await queryWithRetry(() => fetchJsonChecked(pollUrl, { method: 'GET', headers: authHeaders, signal }));

        const st = readState(json);
        const pct = st.progress != null ? Math.max(18, Math.min(90, st.progress)) : Math.min(88, 18 + attempt * 4);
        onProgress?.(pct, `云端任务 [${st.rawStatus}] · 第 ${attempt} 次轮询 (${taskId.slice(0, 14)})`);

        if (st.state === 'failed') {
            const error = new Error(st.error);
            if (st.remoteTaskTerminal) error.remoteTaskTerminal = true;
            throw error;
        }
        if (st.state === 'done') {
            const media = readMedia(json);
            return { media, rawJson: json };
        }
    }
}

/**
 * 模型原生约束与用户在中转档案中明确声明的媒体字段共用同一份能力配置。
 */
function readVideoMedia(params, profile) {
    const caps = cloudVideoReferenceSettings(profile);
    const first = String(params.firstFrameDataUrl || '').trim();
    const last = String(params.lastFrameDataUrl || '').trim();
    const list = value => {
        if (value == null) return [];
        if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Error('视频参考素材须为数组。');
        return value.filter(Boolean);
    };
    const images = list(params.referenceDataUrls);
    const videoFiles = list(params.referenceVideoDataUrls);
    const videoUrls = list(params.referenceVideoUrls);
    if (params.firstFrameUrl || params.lastFrameUrl || list(params.referenceUrls).length) {
        throw new Error('当前档案的图片素材需要上传图片，请使用文件或素材库选择。');
    }
    if (last && caps.lastFrame === 'none') throw new Error('当前云端视频档案不支持尾帧，请选择支持首尾帧的模型或配置中转站的尾帧字段。');
    if (last && !first && caps.lastFrameNeedsFirst) throw new Error('当前模型需要同时提供首帧和尾帧。');
    if (images.length && !caps.maxImages) throw new Error('当前云端视频档案不支持参考图。');
    if (images.length > caps.maxImages) throw new Error(`当前云端视频档案最多接受 ${caps.maxImages} 张参考图。`);
    if (videoFiles.length && caps.videos !== 'data_url') throw new Error('当前云端视频档案不支持上传参考视频文件。');
    if (videoUrls.length && caps.videos !== 'url' && !caps.videoUrlAlso) throw new Error('当前云端视频档案不支持参考视频链接。');
    const videos = [...videoFiles, ...videoUrls.map(url => caps.videoAssetIds && isCloudVideoAssetId(url) ? url : referenceUrl(url))];
    if (videos.length > caps.maxVideos) throw new Error(`当前云端视频档案最多接受 ${caps.maxVideos} 个参考视频。`);
    const maxBytes = caps.maxVideoBytes || CLOUD_VIDEO_INLINE_LIMIT;
    if (videoFiles.reduce((size, value) => size + videoReferenceDataSize(value), 0) > maxBytes) {
        throw new Error(`本地参考视频合计超过 ${maxBytes / (1024 * 1024)} MiB。`);
    }
    if ((first || last) && (images.length || videos.length) && caps.exclusiveFrameReferences) {
        throw new Error('当前模型的首尾帧与参考素材为独立模式，请任选一种。');
    }
    return { first, last, images, videos };
}

function roleBasedVideoContent(text, { first, last, images, videos }, explicitFirst = false) {
    const content = [{ type: 'text', text }];
    if (first) content.push({ type: 'image_url', image_url: { url: first }, ...(last || explicitFirst ? { role: 'first_frame' } : {}) });
    if (last) content.push({ type: 'image_url', image_url: { url: last }, role: 'last_frame' });
    for (const url of images) content.push({ type: 'image_url', image_url: { url }, role: 'reference_image' });
    for (const url of videos) content.push({ type: 'video_url', video_url: { url }, role: 'reference_video' });
    return content;
}

function relayVideoFields(profile, { first, last, images, videos }, multipart) {
    const fields = Object.create(null);
    function assign(key, value) {
        if (!(typeof key === 'string' && /^[a-z][\w.-]{0,89}(?:\[\])?$/i.test(key)) ||
            ['constructor', 'prototype', 'model', 'prompt', 'seconds', 'duration', 'resolution', 'aspect_ratio'].includes(key)) {
            throw new Error('云端视频档案的素材字段名无效，请核对中转站文档。');
        }
        if (Object.hasOwn(fields, key)) throw new Error('云端视频档案的素材字段名重复，请分别填写首帧、尾帧与参考素材字段。');
        fields[key] = value;
    }
    const firstField = profile.firstFrameField || (multipart ? 'input_reference' : 'image');
    const sharedImages = !multipart && firstField === 'images' && (!profile.referenceImageField || profile.referenceImageField === firstField);
    if (sharedImages && (first || images.length)) assign(firstField, first ? [first, ...images] : images);
    if (first && !sharedImages) assign(firstField, !multipart && firstField === 'images' ? [first] : first);
    if (last) assign(profile.lastFrameField, last);
    if (images.length && !sharedImages) assign(profile.referenceImageField, images);
    if (videos.length) assign(profile.referenceVideoField, videos);
    return fields;
}

function appendRelayVideoFields(form, fields) {
    for (const [field, values] of Object.entries(fields)) {
        for (const [index, value] of (Array.isArray(values) ? values : [values]).entries()) {
            if (!value.startsWith('data:')) {
                form.append(field, value);
                continue;
            }
            const { buffer, mimeType, ext } = dataUrlToBuffer(value);
            const fileExt = mimeType === 'video/quicktime' ? 'mov' :
                mimeType.startsWith('video/') ? mimeType.slice(6).replace(/^x-/, '') : ext;
            form.append(field, new Blob([buffer], { type: mimeType }), `material-${index + 1}.${fileExt}`);
        }
    }
}

export async function generateCloudVideo(params, { onProgress, onTaskReceipt, signal } = {}) {
    const startedAt = Date.now();
    const profile = params.profile || {};
    const protocol = profile.protocol || 'openai_videos';
    if (protocol === CUSTOM_CLOUD_MEDIA_PROTOCOL) {
        return generateCustomChannel(params, { kind: 'video', onProgress, onTaskReceipt, signal });
    }
    const baseUrl = String(profile.baseUrl || '').trim();
    const apiKey = String(profile.apiKey || '').trim();
    const model = String(profile.model || '').trim();
    const prompt = String(params.prompt || '').trim();
    const media = readVideoMedia(params, profile);
    const { first: firstFrameDataUrl, last: lastFrameDataUrl, images: referenceDataUrls, videos: referenceVideos } = media;
    const duration = Number(params.duration ?? profile.duration) || 5;
    const resolution = String(params.resolution || profile.resolution || (protocol === 'minimax_h3_v2' ? '768P' : '720p'));
    const aspectRatio =
        params.aspectRatio && params.aspectRatio !== 'auto'
            ? params.aspectRatio
            : params.sourceWidth && params.sourceHeight
                ? computeAspectRatioString(params.sourceWidth, params.sourceHeight)
                : '16:9';
    const extraBody = parseExtraBody(profile.extraBodyText);
    const timeoutMs = Number(params.timeoutMs) === 0 ? 0 : Math.max(60000, Number(params.timeoutMs) || 1800000);

    if (!baseUrl) throw new Error('云端视频档案缺少 Base URL，请在「连接与引擎 → 云端图视中转」中填写。');
    if (!model) throw new Error('云端视频档案缺少模型 ID（例如 MiniMax-Hailuo-2.3 / doubao-seedance / veo3 / sora-2）。');
    if (!prompt && !firstFrameDataUrl && !lastFrameDataUrl && !referenceDataUrls.length && !referenceVideos.length) {
        throw new Error('请至少提供视频动作提示词或一项参考素材。');
    }

    let mediaResult = null;

    if (protocol === 'openai_chat_video') {
        mediaResult = await runChatCompletionsMedia({
            baseUrl,
            apiKey,
            model,
            submitPath: profile.submitPath || '/chat/completions',
            prompt: prompt || 'Bring this image to life with smooth cinematic camera motion.',
            referenceDataUrls: firstFrameDataUrl ? [firstFrameDataUrl, ...referenceDataUrls] : referenceDataUrls,
            extraBody,
            kind: 'video',
            onProgress,
            signal,
        });
    } else if (protocol === 'minimax_h3_v2') {
        const caps = cloudVideoReferenceSettings(profile);
        if (!Number.isInteger(duration) || duration < caps.minDuration || duration > caps.maxDuration) {
            throw new Error(`当前 H3 模型时长须为 ${caps.minDuration}–${caps.maxDuration} 秒的整数。`);
        }
        const quality = resolution.toUpperCase();
        if (!caps.resolutions.includes(quality)) throw new Error(`当前 H3 模型可用清晰度：${caps.resolutions.join('、')}。`);
        if (referenceVideos.some(value => value.startsWith('data:') && !/^data:video\/mp4;base64,/i.test(value))) {
            throw new Error('H3 本地参考视频需为 MP4。MOV 可使用公网链接。');
        }
        const auto = !params.aspectRatio || params.aspectRatio === 'auto';
        const hasReferences = referenceDataUrls.length || referenceVideos.length;
        const ratio = firstFrameDataUrl || lastFrameDataUrl ||
            (auto && hasReferences && !/minimax-h3-(lite|nc)$/i.test(model)) ? 'adaptive' : aspectRatio;
        if (ratio !== 'adaptive' && !caps.ratios.includes(ratio)) throw new Error('当前 H3 模型不支持所选画幅比例。');
        const payload = JSON.stringify({
            ...extraBody, model, duration, resolution: quality, ratio,
            content: roleBasedVideoContent(prompt || '镜头平滑推进，动作自然。', media, true),
        });
        if (Buffer.byteLength(payload) > 64_000_000) throw new Error('H3 提交体超过 64 MB。请减小素材或为大视频使用公网链接。');
        const authHeaders = buildAuthHeaders(apiKey);
        const submitUrl = joinEndpointUrl(baseUrl, profile.submitPath || '/v2/video_generation');
        const readOutput = data => {
            const url = (data?.data || data)?.content?.url;
            return typeof url === 'string' && /^https?:\/\//i.test(url) ? { url } : null;
        };
        onProgress?.(12, `正在提交海螺 H3 V2 视频任务 (${model})...`);
        const { json: submitted } = await fetchJsonChecked(submitUrl, {
            method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders }, body: payload, signal,
        });
        let direct = readOutput(submitted);
        if (!direct) {
            const taskId = deepFindTaskId(submitted);
            if (!taskId) throw new Error('海螺 H3 V2 未返回任务 ID。');
            const polled = await pollAsyncTaskForMedia({
                baseUrl, pollTemplate: profile.pollPath || '/v2/query/video_generation/{task_id}', taskId,
                authHeaders, kind: 'video', timeoutMs, startedAt, onProgress, signal, readMedia: readOutput,
            });
            direct = polled.media;
        }
        onProgress?.(94, '正在下载海螺 H3 V2 成片…');
        mediaResult = await downloadMediaBuffer(direct, { authHeaders, baseUrl, kind: 'video', signal });
    } else if (protocol === 'minimax_hailuo') {
        const cleanBase = baseUrl.replace(/\/+$/, '');
        const authHeaders = buildAuthHeaders(apiKey);
        const submitUrl = joinEndpointUrl(cleanBase, profile.submitPath || '/v1/video_generation');
        const payload = {
            model,
            prompt: prompt || 'Smooth natural cinematic movement',
            duration,
            resolution: resolution.toUpperCase(),
            ...extraBody,
        };
        if (firstFrameDataUrl) {
            payload[profile.firstFrameField || 'first_frame_image'] = firstFrameDataUrl;
        }
        if (lastFrameDataUrl) payload.last_frame_image = lastFrameDataUrl;
        onProgress?.(12, `正在提交海螺 / H3 视频任务 (${model})...`);
        const { json: subJson } = await fetchJsonChecked(submitUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders },
            body: JSON.stringify(payload),
            signal,
        });
        let direct = deepFindMediaResult(subJson, 'video');
        if (!direct) {
            const taskId = deepFindTaskId(subJson);
            if (!taskId) throw new Error(`提交海螺/H3 未返回 task_id：${JSON.stringify(subJson).slice(0, 240)}`);
            const polled = await pollAsyncTaskForMedia({
                baseUrl: cleanBase,
                pollTemplate: profile.pollPath || '/v1/query/video_generation?task_id={task_id}',
                taskId,
                authHeaders,
                kind: 'video',
                timeoutMs,
                startedAt,
                onProgress,
                signal,
            });
            direct = polled.media;
            // MiniMax 原生三段式：轮询成功后拿到 file_id，需再调 /v1/files/retrieve 取 download_url
            if (!direct) {
                const fileId = polled.rawJson?.file_id || polled.rawJson?.data?.file_id;
                if (!fileId) throw new Error(`海螺任务已完成但未返回 file_id 或 video_url：${JSON.stringify(polled.rawJson).slice(0, 260)}`);
                onProgress?.(90, `已拿到 file_id (${fileId})，正在取件下载链接...`);
                const retrieveUrl = joinEndpointUrl(
                    cleanBase,
                    String(profile.retrievePath || '/v1/files/retrieve?file_id={file_id}').replace(/\{file_id\}/gi, encodeURIComponent(fileId)),
                );
                const { json: retJson } = await fetchJsonChecked(retrieveUrl, { method: 'GET', headers: authHeaders, signal });
                direct = deepFindMediaResult(retJson, 'video');
            }
        }
        onProgress?.(94, '正在由服务端下载海螺/H3 成片 MP4...');
        mediaResult = await downloadMediaBuffer(direct, { authHeaders, baseUrl, kind: 'video', signal });
    } else if (protocol === 'volcengine_seedance') {
        const cleanBase = baseUrl.replace(/\/+$/, '');
        const authHeaders = buildAuthHeaders(apiKey);
        const submitUrl = joinEndpointUrl(cleanBase, profile.submitPath || '/contents/generations/tasks');
        const caps = cloudVideoReferenceSettings(profile);
        const newAPI = caps.maxVideos > 0;
        const text = prompt || '镜头平滑推进，画面自然生动';
        const textWithFlags = newAPI ? text : `${text}${/--duration/i.test(prompt) ? '' : ` --duration ${duration}`}${/--resolution/i.test(prompt) ? '' : ` --resolution ${resolution.toLowerCase()}`}${!firstFrameDataUrl && !/--ratio/i.test(prompt) ? ` --ratio ${aspectRatio}` : ''}`;
        const content = roleBasedVideoContent(textWithFlags, media);
        if (newAPI && !/--duration/i.test(prompt) && !Object.hasOwn(extraBody, 'duration') &&
            duration !== -1 && (!Number.isInteger(duration) || duration < caps.minDuration || duration > caps.maxDuration)) {
            throw new Error(`当前 Seedance 模型时长须为 ${caps.minDuration}–${caps.maxDuration} 秒的整数。`);
        }
        if (newAPI && !/--resolution/i.test(prompt) && !Object.hasOwn(extraBody, 'resolution') && !caps.resolutions.includes(resolution.toLowerCase())) {
            throw new Error(`当前 Seedance 模型可用清晰度：${caps.resolutions.join('、')}。`);
        }
        const ratio = firstFrameDataUrl && caps.keyframeRatioAdaptive ? 'adaptive' : aspectRatio;
        const generation = newAPI ? {
            ...(!/--duration/i.test(prompt) ? { duration } : {}),
            ...(!/--resolution/i.test(prompt) ? { resolution: resolution.toLowerCase() } : {}),
            ...(!/--ratio/i.test(prompt) && (!firstFrameDataUrl || params.aspectRatio && params.aspectRatio !== 'auto') ? { ratio } : {}),
        } : {};
        const payload = JSON.stringify({ model, ...generation, ...extraBody, content });
        if (newAPI && Buffer.byteLength(payload) > 64_000_000) {
            throw new Error('Seedance 提交体超过 64 MB。请减少或压缩本地图片。');
        }
        onProgress?.(12, `正在提交火山方舟 / 即梦 Seedance 视频任务 (${model})...`);
        const { json: subJson } = await fetchJsonChecked(submitUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders },
            body: payload,
            signal,
        });
        let direct = deepFindMediaResult(subJson, 'video');
        if (!direct) {
            const taskId = deepFindTaskId(subJson);
            if (!taskId) throw new Error(`即梦 Seedance 提交未返回任务 ID：${JSON.stringify(subJson).slice(0, 240)}`);
            const polled = await pollAsyncTaskForMedia({
                baseUrl: cleanBase,
                pollTemplate: profile.pollPath || '/contents/generations/tasks/{task_id}',
                taskId,
                authHeaders,
                kind: 'video',
                timeoutMs,
                startedAt,
                onProgress,
                signal,
            });
            direct = polled.media;
        }
        onProgress?.(94, '正在下载即梦 Seedance 成片 MP4...');
        mediaResult = await downloadMediaBuffer(direct, { authHeaders, baseUrl, kind: 'video', signal });
    } else {
        // openai_videos 或 custom_async_video
        const base = protocol === 'custom_async_video' ? baseUrl.replace(/\/+$/, '') : normalizeOpenAiBase(baseUrl);
        const authHeaders = buildAuthHeaders(apiKey);
        const submitUrl = joinEndpointUrl(base, profile.submitPath || '/video/generations');
        let subJson = null;

        if (profile.submitMode === 'multipart') {
            const fd = new FormData();
            fd.append('model', model);
            fd.append('prompt', prompt || 'Smooth cinematic motion');
            fd.append('seconds', String(duration));
            for (const [k, v] of Object.entries(extraBody)) {
                fd.append(k, typeof v === 'string' ? v : JSON.stringify(v));
            }
            appendRelayVideoFields(fd, relayVideoFields(profile, media, true));
            onProgress?.(12, `正在提交云端视频素材 (${model})...`);
            const res = await fetchJsonChecked(submitUrl, { method: 'POST', headers: authHeaders, body: fd, signal });
            subJson = res.json;
        } else {
            const payload = {
                model,
                prompt: prompt || 'Smooth cinematic motion',
                duration,
                resolution,
                aspect_ratio: aspectRatio,
                ...extraBody,
                ...relayVideoFields(profile, media, false),
            };
            onProgress?.(12, `正在提交云端视频任务 (${model})...`);
            const res = await fetchJsonChecked(submitUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...authHeaders },
                body: JSON.stringify(payload),
                signal,
            });
            subJson = res.json;
        }

        let direct = deepFindMediaResult(subJson, 'video');
        if (!direct) {
            const taskId = deepFindTaskId(subJson);
            if (!taskId) throw new Error(`提交视频接口未返回 task_id：${JSON.stringify(subJson).slice(0, 240)}`);
            const pollTpl = profile.pollPath || (String(profile.submitPath || '').includes('/videos') ? '/videos/{task_id}' : '/video/generations/{task_id}');
            const polled = await pollAsyncTaskForMedia({
                baseUrl: base,
                pollTemplate: pollTpl,
                taskId,
                authHeaders,
                kind: 'video',
                timeoutMs,
                startedAt,
                onProgress,
                signal,
            });
            direct = polled.media;
            // OpenAI Sora /v1/videos 标准协议：completed 后需拉 GET /videos/{id}/content 二进制流
            if (!direct && pollTpl.includes('/videos/')) {
                const contentUrl = `${joinEndpointUrl(base, pollTpl.replace(/\{task_id\}/gi, encodeURIComponent(taskId)))}/content`;
                onProgress?.(93, '正在拉取 OpenAI /content 视频二进制流...');
                direct = { url: contentUrl };
            }
        }
        onProgress?.(94, '正在由服务端下载视频并永久落盘...');
        mediaResult = await downloadMediaBuffer(direct, { authHeaders, baseUrl, kind: 'video', signal });
    }

    return {
        buffer: mediaResult.buffer,
        ext: mediaResult.ext || 'mp4',
        mimeType: mediaResult.mimeType || 'video/mp4',
        ...(params.remoteTaskId == null ? { durationMs: Math.max(1, Date.now() - startedAt), durationSource: 'end-to-end' } : {}),
        modelLabel: `${profile.name || '云端视频'} · ${model}`,
    };
}
