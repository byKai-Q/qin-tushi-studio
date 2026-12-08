/**
 * 媒体处理、Canvas 重采样、剪贴板兼容、PNG/JSON 透视与全局单活视频播放器工具
 */

import { extractComfyMetadataFromPng, detectWorkflowFormat } from './core/workflow-converter.js';

/**
 * 读取图片 Blob / URL 的自然分辨率，并按目标尺寸通过浏览器 Canvas 重采样（用于 I2V 首帧缩放）
 * @param {Blob|string} source
 * @param {{ targetWidth?: number, targetHeight?: number, shouldResize?: boolean }} [options]
 */
export async function inspectAndResizeImage(source, options = {}) {
    let blob;
    if (source instanceof Blob) {
        blob = source;
    } else if (typeof source === 'string' && source) {
        const resp = await fetch(source);
        if (!resp.ok) throw new Error(`读取首帧图片失败 (${resp.status})`);
        blob = await resp.blob();
    } else {
        throw new Error('无效的图片来源');
    }

    const imgUrl = URL.createObjectURL(blob);
    try {
        const img = await new Promise((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error('无法解码图片像素'));
            el.src = imgUrl;
        });

        const naturalWidth = img.naturalWidth || img.width || 0;
        const naturalHeight = img.naturalHeight || img.height || 0;
        const targetW = Math.round(Number(options.targetWidth) || 0);
        const targetH = Math.round(Number(options.targetHeight) || 0);
        const needResize =
            Boolean(options.shouldResize) &&
            targetW >= 64 &&
            targetH >= 64 &&
            (targetW !== naturalWidth || targetH !== naturalHeight);

        if (!needResize) {
            return {
                blob,
                naturalWidth,
                naturalHeight,
                outputWidth: naturalWidth,
                outputHeight: naturalHeight,
                resized: false,
            };
        }

        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, targetW, targetH);

        const resizedBlob = await new Promise((resolve, reject) => {
            canvas.toBlob(b => (b ? resolve(b) : reject(new Error('Canvas 重采样编码失败'))), 'image/png');
        });

        return {
            blob: resizedBlob,
            naturalWidth,
            naturalHeight,
            outputWidth: targetW,
            outputHeight: targetH,
            resized: true,
        };
    } finally {
        URL.revokeObjectURL(imgUrl);
    }
}

export function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('读取文件失败'));
        reader.readAsDataURL(file);
    });
}

export function readFileAsArrayBuffer(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('读取文件二进制失败'));
        reader.readAsArrayBuffer(file);
    });
}

/**
 * 兼容 HTTPS 与局域网 HTTP 环境的可靠剪贴板复制
 */
export async function copyTextToClipboard(text) {
    const str = String(text ?? '');
    if (!str) return false;
    try {
        if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(str);
            return true;
        }
    } catch {
        // fallback below
    }
    const ta = document.createElement('textarea');
    ta.value = str;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.left = '-9999px';
    const host = document.querySelector('dialog[open]') || document.body;
    host.appendChild(ta);
    ta.focus();
    ta.select();
    let ok = false;
    try {
        ok = document.execCommand('copy');
    } catch {
        ok = false;
    }
    ta.remove();
    return ok;
}

/**
 * 触发浏览器下载任意文本/JSON 文件
 */
export function downloadTextFile(filename, content, mime = 'application/json;charset=utf-8') {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * 解析拖入的 PNG 图片或 JSON 文件中的 ComfyUI / STLP / NovelAI 元数据
 * @param {File} file
 */
export async function inspectDroppedFile(file) {
    const name = String(file?.name || '');
    const lower = name.toLowerCase();

    if (lower.endsWith('.json') || file.type === 'application/json') {
        const txt = await file.text();
        const parsed = JSON.parse(txt);
        if (parsed?.format === 'st-comfy-auto-preset') {
            return {
                kind: 'stlp_preset',
                filename: name,
                raw: parsed,
                summary: `STLP 预设包：${parsed?.preset?.name || '未命名预设'}`,
            };
        }
        const fmt = detectWorkflowFormat(parsed);
        return {
            kind: 'comfy_workflow',
            format: fmt,
            filename: name,
            workflow: parsed,
            summary: fmt === 'api' ? 'ComfyUI API 格式工作流' : fmt === 'ui' ? 'ComfyUI 画布 UI 工作流' : 'JSON 配置文件',
        };
    }

    if (lower.endsWith('.png') || file.type === 'image/png') {
        const buf = await readFileAsArrayBuffer(file);
        const meta = extractComfyMetadataFromPng(buf);
        const textChunks = extractAllPngTextChunks(buf);
        const naiComment = tryParseNovelAiComment(textChunks);
        const workflow = meta?.prompt || meta?.workflow || null;
        return {
            kind: workflow ? 'png_comfy' : naiComment ? 'png_novelai' : 'png_plain',
            filename: name,
            workflow,
            hasPromptApi: Boolean(meta?.prompt),
            hasUiWorkflow: Boolean(meta?.workflow),
            novelai: naiComment,
            textChunks,
            previewUrl: await readFileAsDataUrl(file),
            summary: workflow
                ? `PNG 含 ComfyUI 工作流元数据（${meta?.prompt ? 'API' : 'UI'}）`
                : naiComment
                  ? 'PNG 含 NovelAI 生成元数据'
                  : '普通 PNG 图片（未检测到内置工作流）',
        };
    }

    throw new Error('仅支持解析 .json 工作流/预设包或 .png 原图');
}

function extractAllPngTextChunks(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    const out = {};
    if (bytes.length < 24) return out;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 8;
    const dec = new TextDecoder('utf-8');
    while (offset + 12 <= bytes.length) {
        const len = view.getUint32(offset, false);
        const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
        const dataStart = offset + 8;
        const dataEnd = dataStart + len;
        if (dataEnd > bytes.length) break;
        if (type === 'tEXt') {
            const chunk = bytes.subarray(dataStart, dataEnd);
            const nul = chunk.indexOf(0);
            if (nul > 0) {
                const key = dec.decode(chunk.subarray(0, nul));
                const val = dec.decode(chunk.subarray(nul + 1));
                out[key] = val;
            }
        }
        offset = dataEnd + 4;
        if (type === 'IEND') break;
    }
    return out;
}

function tryParseNovelAiComment(chunks) {
    if (!chunks?.Comment) return null;
    try {
        const c = JSON.parse(chunks.Comment);
        if (c && (c.prompt || c.uc || c.steps || c.sampler)) {
            return {
                prompt: c.prompt || chunks.Description || '',
                negative: c.uc || '',
                seed: c.seed ?? null,
                steps: c.steps ?? null,
                scale: c.scale ?? null,
                sampler: c.sampler || '',
                software: chunks.Software || 'NovelAI',
            };
        }
    } catch {
        // ignore
    }
    return null;
}

export function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
    return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function formatDurationMs(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '—';
    if (n < 1000) return `${n}ms`;
    const sec = n / 1000;
    if (sec < 60) return `${sec.toFixed(1)}s`;
    const rounded = Math.round(sec);
    const mins = Math.floor(rounded / 60);
    const rem = rounded % 60;
    return `${mins}分${rem}秒`;
}

export function formatGenerationDuration(ms) {
    const duration = formatDurationMs(ms);
    return `生成耗时 ${duration === '—' ? '未记录' : duration}`;
}

export function formatTimeAgo(ts) {
    const n = Number(ts) || 0;
    if (!n) return '';
    const diff = Date.now() - n;
    if (diff < 60000) return '刚刚';
    if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
    const d = new Date(n);
    const pad = x => String(x).padStart(2, '0');
    return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// 从同源成片取帧。整个页面只使用一个临时解码器，缩略图仅保存在浏览器内存。
const videoThumbnailCache = new Map();
const videoThumbnailQueue = [];
let videoThumbnailObserver = null;
let decodingThumbnail = false;

function studioMediaUrl(value) {
    if (typeof value !== 'string' || !value) return '';
    try {
        const url = new URL(value, location.href);
        if (url.origin === location.origin && /^https?:$/.test(url.protocol)
            && (/^\/media\//.test(url.pathname) || /^\/api\/studio\/tela\/private-media\//.test(url.pathname))) return url.href;
    } catch {
        // 无效地址不参与缩略图读取。
    }
    return '';
}

export function renderVideoThumbnail(item, fallbackHtml) {
    const url = studioMediaUrl(item?.url);
    const fallback = studioMediaUrl(item?.thumbnailUrl || item?.posterUrl || item?.sourceImageUrl);
    const ephemeral = item?.ephemeral || /\/api\/studio\/tela\/private-media\//.test(url);
    return `<span class="qin-video-thumbnail" data-video-thumbnail="${escapeHtml(url)}" ${ephemeral ? 'data-private-thumbnail' : ''}>
        <img data-video-thumbnail-image ${fallback ? `src="${escapeHtml(fallback)}"` : 'hidden'} alt="视频预览" decoding="async" loading="lazy" />
        <span class="qin-vid-thumb-fallback" ${fallback ? 'hidden' : ''}>${fallbackHtml}</span>
    </span>`;
}

function setVideoThumbnail(target, src) {
    if (!target.isConnected) return;
    const image = target.querySelector('[data-video-thumbnail-image]');
    const placeholder = target.querySelector('.qin-vid-thumb-fallback');
    image.onerror = () => {
        image.hidden = true;
        placeholder.hidden = false;
    };
    image.src = src;
    image.hidden = false;
    placeholder.hidden = true;
}

function captureVideoThumbnail(url) {
    return new Promise(resolve => {
        const video = document.createElement('video');
        video.preload = 'metadata';
        video.muted = true;
        video.playsInline = true;
        let settled = false;
        const finish = result => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            video.onloadeddata = video.onloadedmetadata = video.onseeked = video.onerror = null;
            video.removeAttribute('src');
            video.load();
            resolve(result);
        };
        const capture = () => {
            if (settled || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
            try {
                const scale = Math.min(1, 768 / Math.max(video.videoWidth, video.videoHeight));
                const canvas = document.createElement('canvas');
                canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
                canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
                canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
                const frame = canvas.toDataURL('image/jpeg', 0.82);
                finish(frame);
            } catch {
                finish('');
            }
        };
        const timeout = setTimeout(() => finish(''), 8000);
        video.onloadedmetadata = () => {
            try { video.currentTime = Math.min(0.1, Number.isFinite(video.duration) ? video.duration / 2 : 0.1); }
            catch { capture(); }
        };
        video.onloadeddata = () => { if (!video.seeking) capture(); };
        video.onseeked = capture;
        video.onerror = () => finish('');
        video.src = url;
        video.load();
    });
}

async function processVideoThumbnails() {
    if (decodingThumbnail || activeInlineVideoCleanup) return;
    decodingThumbnail = true;
    try {
        while (videoThumbnailQueue.length && !activeInlineVideoCleanup) {
            const target = videoThumbnailQueue.shift();
            if (!target.isConnected) continue;
            const url = target.dataset.videoThumbnail;
            const ephemeral = target.hasAttribute('data-private-thumbnail');
            const cached = ephemeral ? null : videoThumbnailCache.get(url);
            const frame = cached || await captureVideoThumbnail(url);
            if (!frame) continue;
            if (!ephemeral) {
                videoThumbnailCache.delete(url);
                videoThumbnailCache.set(url, frame);
                if (videoThumbnailCache.size > 40) videoThumbnailCache.delete(videoThumbnailCache.keys().next().value);
            }
            setVideoThumbnail(target, frame);
        }
    } finally {
        decodingThumbnail = false;
    }
}

export function mountVideoThumbnails(root) {
    videoThumbnailObserver?.disconnect();
    const enqueue = target => {
        if (target.dataset.thumbnailQueued) return;
        target.dataset.thumbnailQueued = '1';
        videoThumbnailQueue.push(target);
        void processVideoThumbnails();
    };
    const targets = root.querySelectorAll('[data-video-thumbnail]');
    videoThumbnailObserver = typeof IntersectionObserver === 'function'
        ? new IntersectionObserver((entries, observer) => {
            for (const entry of entries) {
                if (!entry.isIntersecting) continue;
                observer.unobserve(entry.target);
                enqueue(entry.target);
            }
        }, { rootMargin: '100px' }) : null;
    for (const target of targets) {
        const image = target.querySelector('[data-video-thumbnail-image]');
        image.onerror = () => {
            image.hidden = true;
            target.querySelector('.qin-vid-thumb-fallback').hidden = false;
        };
        if (image.hasAttribute('src') && image.complete && !image.naturalWidth) image.onerror();
        if (!target.dataset.videoThumbnail) continue;
        const cached = target.hasAttribute('data-private-thumbnail') ? null : videoThumbnailCache.get(target.dataset.videoThumbnail);
        if (cached) setVideoThumbnail(target, cached);
        else if (videoThumbnailObserver) videoThumbnailObserver.observe(target);
        else enqueue(target);
    }
}

/**
 * 全局单活视频控制器（防移动端 MediaCodec 硬件解码器池耗尽）
 */
let activeInlineVideoCleanup = null;

export function releaseActiveInlineVideo() {
    if (typeof activeInlineVideoCleanup === 'function') {
        const fn = activeInlineVideoCleanup;
        activeInlineVideoCleanup = null;
        try {
            fn();
        } catch {
            // ignore
        }
    }
    queueMicrotask(() => void processVideoThumbnails());
}

export function mountSingleActiveVideo(container, videoUrl, posterUrl = '', onClose = null) {
    releaseActiveInlineVideo();

    const video = document.createElement('video');
    video.controls = true;
    video.autoplay = true;
    video.loop = true;
    video.playsInline = true;
    video.preload = 'auto';
    if (posterUrl) video.poster = posterUrl;
    video.src = videoUrl;
    video.className = 'qin-inline-video';

    const cleanup = () => {
        video.onerror = null;
        try {
            video.pause();
            video.removeAttribute('src');
            video.load();
        } catch {
            // ignore
        }
        if (typeof onClose === 'function') onClose();
    };

    activeInlineVideoCleanup = cleanup;
    container.innerHTML = '';
    container.appendChild(video);
    video.play().catch(() => {});
    return cleanup;
}
