/**
 * NovelAI 图像生成协议构建与通信客户端（纯 JS 零外部依赖）
 * 支持：
 * 1. 最新 NovelAI Diffusion V5 系列（params_version: 4）、V4.5 / V4 / V3（params_version: 3）及自定义模型 ID
 * 2. 优先走 SillyTavern 伴侣免跨域服务端代理（/api/plugins/st-comfy-auto/novelai/*），免配 Nginx
 * 3. 无服务端代理时自动回退浏览器直连（适配支持 CORS 的自建 Nginx/中转反代），内置纯 JS ZIP 单图解压
 * 4. Opus 免费出图保护（Anlas Guard）、Variety+（skip_cfg_above_sigma）、V3 SMEA 自动隔离
 */

import { checkStudioTrust } from './trust-notice.js';
const SERVER_PLUGIN_BASE = '/api/plugins/st-comfy-auto';

export const DEFAULT_NOVELAI_IMAGE_URL = 'https://image.novelai.net';
export const DEFAULT_NOVELAI_SUBSCRIPTION_URL = 'https://api.novelai.net/user/subscription';

export const NOVELAI_MODELS = Object.freeze([
    {
        id: 'nai-diffusion-5-full',
        label: 'NAI Diffusion V5 Full（最新旗舰 · 推荐 28~32 步）',
        labelEn: 'NAI Diffusion V5 Full (latest flagship · 28–32 steps recommended)',
        version: 'v5',
        defaultSteps: 28,
    },
    {
        id: 'nai-diffusion-5-full-medium',
        label: 'NAI Diffusion V5 Full Medium（极速 · 约 14 步）',
        labelEn: 'NAI Diffusion V5 Full Medium (fast · about 14 steps)',
        version: 'v5',
        defaultSteps: 14,
    },
    {
        id: 'nai-diffusion-5-curated',
        label: 'NAI Diffusion V5 Curated（V5 精选）',
        labelEn: 'NAI Diffusion V5 Curated',
        version: 'v5',
        defaultSteps: 28,
    },
    {
        id: 'nai-diffusion-4-5-full',
        label: 'NAI Diffusion V4.5 Full',
        version: 'v4.5',
        defaultSteps: 28,
    },
    {
        id: 'nai-diffusion-4-5-curated',
        label: 'NAI Diffusion V4.5 Curated',
        version: 'v4.5',
        defaultSteps: 28,
    },
    {
        id: 'nai-diffusion-4-full',
        label: 'NAI Diffusion V4 Full',
        version: 'v4',
        defaultSteps: 28,
    },
    {
        id: 'nai-diffusion-4-curated-preview',
        label: 'NAI Diffusion V4 Curated',
        version: 'v4',
        defaultSteps: 28,
    },
    {
        id: 'nai-diffusion-3',
        label: 'NAI Diffusion V3 Anime',
        version: 'v3',
        defaultSteps: 28,
    },
    {
        id: 'nai-diffusion-furry-3',
        label: 'NAI Diffusion V3 Furry',
        version: 'v3',
        defaultSteps: 28,
    },
]);

export const NOVELAI_SAMPLERS = Object.freeze([
    { id: 'k_euler_ancestral', label: 'Euler Ancestral (k_euler_ancestral · 推荐)', labelEn: 'Euler Ancestral (k_euler_ancestral · recommended)' },
    { id: 'k_euler', label: 'Euler (k_euler)' },
    { id: 'k_dpmpp_2m', label: 'DPM++ 2M (k_dpmpp_2m)' },
    { id: 'k_dpmpp_sde', label: 'DPM++ SDE (k_dpmpp_sde)' },
    { id: 'k_dpmpp_2s_ancestral', label: 'DPM++ 2S Ancestral (k_dpmpp_2s_ancestral)' },
    { id: 'k_dpm_fast', label: 'DPM Fast (k_dpm_fast)' },
    { id: 'ddim', label: 'DDIM (ddim)' },
]);

export const NOVELAI_NOISE_SCHEDULES = Object.freeze([
    { id: 'karras', label: 'Karras（推荐）', labelEn: 'Karras (recommended)' },
    { id: 'native', label: 'Native' },
    { id: 'exponential', label: 'Exponential' },
    { id: 'polyexponential', label: 'Polyexponential' },
]);

export const NOVELAI_UC_PRESETS = Object.freeze([
    { id: 0, label: '0 - Heavy（重度负面保护）', labelEn: '0 - Heavy (strong negative protection)' },
    { id: 1, label: '1 - Light（轻度负面保护）', labelEn: '1 - Light (light negative protection)' },
    { id: 2, label: '2 - Human Focus（人像强化）', labelEn: '2 - Human Focus (portrait enhancement)' },
    { id: 3, label: '3 - None（仅使用下方自定义负面词）', labelEn: '3 - None (custom negative prompt only)' },
]);

export const DEFAULT_NOVELAI_NEGATIVE =
    'lowres, artistic error, film grain, scan artifacts, worst quality, bad quality, jpeg artifacts, very displeasing, chromatic aberration, dithering, halftone, screentone, multiple views, logo, too many watermarks, negative space, blank page';

const REFERENCE_PIXEL_COUNT = 1011712; // 832 * 1216
const SIGMA_MAGIC_V3_V4 = 19;
const SIGMA_MAGIC_V4_5_V5 = 58;
const ANLAS_GUARD_MAX_PIXELS = 1024 * 1024;
const ANLAS_GUARD_MAX_STEPS = 28;

export class NovelAiApiError extends Error {
    /**
     * @param {string} summary
     * @param {string} [details='']
     */
    constructor(summary, details = '') {
        super(summary);
        this.name = 'NovelAiApiError';
        this.details = details;
    }
}

export class NovelAiCancelledError extends Error {
    constructor(message = '已手动停止 NovelAI 生成') {
        super(message);
        this.name = 'NovelAiCancelledError';
        this.isCancelled = true;
    }
}

export function isNovelAiV5Model(model = '') {
    return /nai-diffusion-5/i.test(String(model || ''));
}

export function isNovelAiV3Model(model = '') {
    return /nai-diffusion-(furry-)?3/i.test(String(model || ''));
}

/**
 * 规范化 NovelAI 出图接口 URL：
 * - 留空 -> https://image.novelai.net/ai/generate-image
 * - 仅填根域名或反代前缀（如 https://example.com/nai/）-> 自动拼接 /ai/generate-image
 * - 已包含 /ai/generate-image 或 /ai/generate-image-stream -> 原样保留
 * @param {string} [rawUrl='']
 * @returns {string}
 */
export function normalizeNovelAiGenerateUrl(rawUrl = '') {
    const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
    if (!trimmed) {
        return `${DEFAULT_NOVELAI_IMAGE_URL}/ai/generate-image`;
    }
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    if (/\/ai\/generate-image(-stream)?$/i.test(withProto)) {
        return withProto;
    }
    return `${withProto}/ai/generate-image`;
}

/**
 * 规范化 NovelAI 账号订阅查询 URL（用于测试 Key 与查询 Anlas 点数）
 * @param {string} [rawUrl='']
 * @returns {string}
 */
export function normalizeNovelAiSubscriptionUrl(rawUrl = '') {
    const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
    if (!trimmed) {
        return DEFAULT_NOVELAI_SUBSCRIPTION_URL;
    }
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    if (/\/user\/subscription$/i.test(withProto)) {
        return withProto;
    }
    return `${withProto}/user/subscription`;
}

/**
 * 将尺寸对齐到 64 倍数（NovelAI 硬性要求）
 * @param {number} val
 * @param {number} [fallback=832]
 * @returns {number}
 */
export function snapNovelAiDimension(val, fallback = 832) {
    const num = Number(val);
    if (!Number.isFinite(num) || num <= 0) return fallback;
    return Math.max(64, Math.min(2048, Math.round(num / 64) * 64));
}

/**
 * Opus 免费出图保护：将像素总数限制在 1024×1024 以内（保持比例并向下对齐 64 倍数），步数限制在 28 以内
 * @param {{ width: number, height: number, steps: number, align64?: boolean }} params
 * @returns {{ width: number, height: number, steps: number, guarded: boolean }}
 */
export function applyNovelAiAnlasGuard({ width, height, steps, align64 = true }) {
    let w = align64 ? snapNovelAiDimension(width, 832) : Math.max(64, Math.round(Number(width) || 832));
    let h = align64 ? snapNovelAiDimension(height, 1216) : Math.max(64, Math.round(Number(height) || 1216));
    let s = Math.max(1, Math.min(50, Math.round(Number(steps) || 28)));
    let guarded = false;

    if (w * h > ANLAS_GUARD_MAX_PIXELS) {
        const ratio = Math.sqrt(ANLAS_GUARD_MAX_PIXELS / (w * h));
        w = Math.max(64, Math.floor((w * ratio) / 64) * 64);
        h = Math.max(64, Math.floor((h * ratio) / 64) * 64);
        while (w * h > ANLAS_GUARD_MAX_PIXELS && (w > 64 || h > 64)) {
            if (w >= h && w > 64) w -= 64;
            else if (h > 64) h -= 64;
            else break;
        }
        guarded = true;
    }

    if (s > ANLAS_GUARD_MAX_STEPS) {
        s = ANLAS_GUARD_MAX_STEPS;
        guarded = true;
    }

    return { width: w, height: h, steps: s, guarded };
}

/**
 * 计算 NovelAI Variety+ 对应的 skip_cfg_above_sigma 值
 * @param {number} width
 * @param {number} height
 * @param {string} model
 * @returns {number}
 */
export function calculateNovelAiSkipCfgAboveSigma(width, height, model = 'nai-diffusion-5-full') {
    const magic = /nai-diffusion-(4-5|5)/i.test(String(model || ''))
        ? SIGMA_MAGIC_V4_5_V5
        : SIGMA_MAGIC_V3_V4;
    const pixelCount = Math.max(64 * 64, Number(width || 832) * Number(height || 1216));
    const ratio = pixelCount / REFERENCE_PIXEL_COUNT;
    return Number((Math.pow(ratio, 0.5) * magic).toFixed(4));
}

/**
 * 构建兼容 NovelAI V5 (params_version: 4) / V4.5 / V4 / V3 (params_version: 3) 的标准请求载荷
 * @param {object} options
 * @returns {{
 *   payload: Record<string, any>,
 *   appliedModel: string,
 *   appliedSeed: number,
 *   appliedSize: { width: number, height: number },
 *   appliedSteps: number,
 *   guarded: boolean,
 * }}
 */
export function buildNovelAiGeneratePayload(options = {}) {
    const rawCustomModel = String(options.customModel || '').trim();
    const rawModel = String(options.model || 'nai-diffusion-5-full').trim();
    const appliedModel =
        rawModel === 'custom' && rawCustomModel
            ? rawCustomModel
            : rawCustomModel && !rawModel
              ? rawCustomModel
              : rawModel || 'nai-diffusion-5-full';

    const align64 = options.align64 !== false;
    let width = align64 ? snapNovelAiDimension(options.width, 832) : Math.max(64, Math.round(Number(options.width) || 832));
    let height = align64 ? snapNovelAiDimension(options.height, 1216) : Math.max(64, Math.round(Number(options.height) || 1216));
    let steps = Math.max(1, Math.min(50, Math.round(Number(options.steps) || 28)));
    let guarded = false;

    if (options.anlasGuard !== false) {
        const g = applyNovelAiAnlasGuard({ width, height, steps, align64 });
        width = g.width;
        height = g.height;
        steps = g.steps;
        guarded = g.guarded;
    }

    const scaleNum = Number(options.scale);
    const scale = Number.isFinite(scaleNum) ? Math.max(0, Math.min(20, scaleNum)) : 5.5;

    const rescaleNum = Number(options.cfgRescale);
    const cfgRescale = Number.isFinite(rescaleNum) ? Math.max(0, Math.min(1, rescaleNum)) : 0;

    const sampler = String(options.sampler || 'k_euler_ancestral').trim() || 'k_euler_ancestral';
    const noiseSchedule = String(options.noiseSchedule || 'karras').trim() || 'karras';

    const fixedSeed = Number(options.seed);
    const appliedSeed =
        options.randomizeSeed === false && Number.isFinite(fixedSeed) && fixedSeed >= 0
            ? Math.floor(fixedSeed)
            : Math.floor(Math.random() * 4294967295);

    const ucPresetNum = Number(options.ucPreset);
    const ucPreset = Number.isInteger(ucPresetNum) && ucPresetNum >= 0 && ucPresetNum <= 3 ? ucPresetNum : 0;

    const prompt = String(options.positivePrompt || '').trim();
    const negativePrompt = String(options.negativePrompt ?? '').trim();

    const isV5 = isNovelAiV5Model(appliedModel);
    const isV3 = isNovelAiV3Model(appliedModel);
    // V4 / V4.5 / V5 及 ddim 均禁用 SMEA，避免官方接口报错
    const allowSmea = isV3 && sampler !== 'ddim';
    const sm = allowSmea ? Boolean(options.sm) : false;
    const smDyn = allowSmea && sm ? Boolean(options.smDyn) : false;

    const skipCfgAboveSigma = options.varietyBoost
        ? calculateNovelAiSkipCfgAboveSigma(width, height, appliedModel)
        : null;

    const paramsVersion = isV5 ? 4 : 3;

    const payload = {
        input: prompt,
        model: appliedModel,
        action: 'generate',
        parameters: {
            params_version: paramsVersion,
            width,
            height,
            scale,
            sampler,
            steps,
            seed: appliedSeed,
            n_samples: 1,
            ucPreset,
            qualityToggle: options.qualityToggle !== false,
            autoSmea: false,
            sm,
            sm_dyn: smDyn,
            dynamic_thresholding: Boolean(options.decrisper),
            controlnet_strength: 1,
            legacy: false,
            add_original_image: true,
            cfg_rescale: cfgRescale,
            noise_schedule: noiseSchedule,
            legacy_v3_extend: false,
            skip_cfg_above_sigma: skipCfgAboveSigma,
            use_coords: false,
            legacy_uc: false,
            normalize_reference_strength_multiple: true,
            deliberate_euler_ancestral_bug: false,
            prefer_brownian: true,
            characterPrompts: [],
            negative_prompt: negativePrompt,
            v4_prompt: {
                caption: {
                    base_caption: prompt,
                    char_captions: [],
                },
                use_coords: false,
                use_order: true,
            },
            v4_negative_prompt: {
                caption: {
                    base_caption: negativePrompt,
                    char_captions: [],
                },
                legacy_uc: false,
            },
        },
    };

    return {
        payload,
        appliedModel,
        appliedSeed,
        appliedSize: { width, height },
        appliedSteps: steps,
        guarded,
    };
}

function inferImageMime(filename = '', bytes = null) {
    if (bytes && bytes.length >= 4) {
        if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
        if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
        if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) return 'image/webp';
    }
    const lower = String(filename || '').toLowerCase();
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
    if (lower.endsWith('.webp')) return 'image/webp';
    return 'image/png';
}

function isZipSignature(bytes) {
    return bytes && bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05);
}

/**
 * 浏览器原生 DecompressionStream('deflate-raw') 解压函数（零第三方依赖）
 * @param {Uint8Array} compressed
 * @returns {Promise<Uint8Array>}
 */
async function inflateRawInBrowser(compressed) {
    if (typeof DecompressionStream === 'undefined') {
        throw new Error('当前浏览器不支持 DecompressionStream，请启用伴侣服务端代理插件以在服务端解压 NovelAI ZIP。');
    }
    const ds = new DecompressionStream('deflate-raw');
    const stream = new Blob([compressed]).stream().pipeThrough(ds);
    const ab = await new Response(stream).arrayBuffer();
    return new Uint8Array(ab);
}

/**
 * 零依赖 ZIP 解析器：从 NovelAI 返回的 ZIP 压缩包中提取首张图片字节
 * 支持 Store (0) 与 Deflate (8)，优先走 Central Directory（兼容 Data Descriptor 标志位）
 * @param {Uint8Array|ArrayBuffer} rawInput
 * @param {(data: Uint8Array) => Promise<Uint8Array>|Uint8Array} [inflateRawFn=inflateRawInBrowser]
 * @returns {Promise<{ filename: string, mimeType: string, bytes: Uint8Array }>}
 */
export async function extractImageFromZipBytes(rawInput, inflateRawFn = inflateRawInBrowser) {
    const bytes = rawInput instanceof Uint8Array ? rawInput : new Uint8Array(rawInput);
    if (bytes.length < 22) {
        throw new Error('NovelAI 返回的 ZIP 数据长度异常');
    }
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const decoder = new TextDecoder('utf-8');

    // 1. 逆向查找 End of Central Directory (0x06054b50)
    const minSearchPos = Math.max(0, bytes.length - 65557);
    let eocdPos = -1;
    for (let i = bytes.length - 22; i >= minSearchPos; i--) {
        if (dv.getUint32(i, true) === 0x06054b50) {
            eocdPos = i;
            break;
        }
    }

    const entries = [];
    if (eocdPos >= 0) {
        const totalEntries = dv.getUint16(eocdPos + 10, true);
        const cdOffset = dv.getUint32(eocdPos + 16, true);
        let pos = cdOffset;
        for (let idx = 0; idx < totalEntries && pos + 46 <= bytes.length; idx++) {
            if (dv.getUint32(pos, true) !== 0x02014b50) break;
            const compressionMethod = dv.getUint16(pos + 10, true);
            const compressedSize = dv.getUint32(pos + 20, true);
            const nameLen = dv.getUint16(pos + 28, true);
            const extraLen = dv.getUint16(pos + 30, true);
            const commentLen = dv.getUint16(pos + 32, true);
            const localHeaderOffset = dv.getUint32(pos + 42, true);
            const filename = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
            entries.push({ filename, compressionMethod, compressedSize, localHeaderOffset });
            pos += 46 + nameLen + extraLen + commentLen;
        }
    } else if (dv.getUint32(0, true) === 0x04034b50) {
        // 降级：直接读取首个 Local File Header
        const compressionMethod = dv.getUint16(8, true);
        const compressedSize = dv.getUint32(18, true);
        const nameLen = dv.getUint16(26, true);
        const filename = decoder.decode(bytes.subarray(30, 30 + nameLen));
        entries.push({ filename, compressionMethod, compressedSize, localHeaderOffset: 0 });
    }

    const imageEntry =
        entries.find(e => /\.(png|webp|jpe?g)$/i.test(e.filename)) ||
        entries.find(e => e.filename && !e.filename.endsWith('/'));

    if (!imageEntry) {
        throw new Error('NovelAI 返回的 ZIP 压缩包中未找到图片文件');
    }

    const lh = imageEntry.localHeaderOffset;
    if (lh + 30 > bytes.length || dv.getUint32(lh, true) !== 0x04034b50) {
        throw new Error('NovelAI ZIP 本地文件头损坏');
    }
    const lhNameLen = dv.getUint16(lh + 26, true);
    const lhExtraLen = dv.getUint16(lh + 28, true);
    const dataStart = lh + 30 + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + imageEntry.compressedSize;
    if (dataEnd > bytes.length) {
        throw new Error('NovelAI ZIP 数据区间越界');
    }

    const compressedSlice = bytes.subarray(dataStart, dataEnd);
    let outBytes;
    if (imageEntry.compressionMethod === 0) {
        outBytes = compressedSlice.slice();
    } else if (imageEntry.compressionMethod === 8) {
        outBytes = await inflateRawFn(compressedSlice);
    } else {
        throw new Error(`不支持的 ZIP 压缩算法代码：${imageEntry.compressionMethod}`);
    }

    return {
        filename: imageEntry.filename || `novelai_${Date.now()}.png`,
        mimeType: inferImageMime(imageEntry.filename, outBytes),
        bytes: outBytes,
    };
}

function bytesToDataUrl(bytes, mimeType = 'image/png') {
    const blob = new Blob([bytes], { type: mimeType });
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('编码 NovelAI 图片 DataURL 失败'));
        reader.readAsDataURL(blob);
    });
}

function formatNovelAiHttpError(status, rawText = '', isProxy = false) {
    const prefix = isProxy ? `NovelAI 代理请求失败 (${status})` : `NovelAI 请求失败 (${status})`;
    const text = String(rawText || '').trim();
    let msg = '';
    if (text.startsWith('{')) {
        try {
            const parsed = JSON.parse(text);
            msg = parsed?.message || parsed?.error || parsed?.detail || '';
        } catch {
            // ignore
        }
    }
    if (status === 401) {
        return new NovelAiApiError('NovelAI 鉴权失败 (401)：API Key 无效或已过期，请检查 pst-... 密钥。', text);
    }
    if (status === 402) {
        return new NovelAiApiError('NovelAI 点数不足 (402)：当前分辨率/步数超出免费额度或 Anlas 余额不足，请开启“Opus 免费保护”或充值。', text);
    }
    if (status === 429) {
        return new NovelAiApiError('NovelAI 请求过于频繁或并发受限 (429)，请稍等几秒再试。', text);
    }
    if (status === 400) {
        return new NovelAiApiError(`NovelAI 参数校验失败 (400)${msg ? `：${msg}` : ''}`, text);
    }
    return new NovelAiApiError(`${prefix}${msg ? `：${msg}` : text ? `：${text.slice(0, 120)}` : ''}`, text);
}

function mapTierLabel(tier) {
    switch (Number(tier)) {
        case 3:
            return 'Opus';
        case 2:
            return 'Scroll';
        case 1:
            return 'Tablet';
        case 0:
            return 'Paper (免费)';
        default:
            return `Tier ${tier ?? '?'}`;
    }
}

export class NovelAiClient {
    /**
     * @param {object} [options]
     * @param {() => Record<string, string>} [options.getStHeaders]
     */
    constructor(options = {}) {
        this.getStHeaders = options.getStHeaders || (() => ({}));
        this.proxyState = null; // null | { available: boolean, novelaiProxy: boolean }
    }

    async detectProxy(force = false) {
        if (!force && this.proxyState !== null) {
            return this.proxyState;
        }
        try {
            const resp = await fetch(`${SERVER_PLUGIN_BASE}/ping`, {
                method: 'GET',
                headers: this.getStHeaders(),
            });
            if (resp.ok) {
                const data = await resp.json().catch(() => ({}));
                this.proxyState = {
                    available: true,
                    novelaiProxy: Boolean(data?.novelaiProxy),
                };
            } else {
                this.proxyState = { available: false, novelaiProxy: false };
            }
        } catch {
            this.proxyState = { available: false, novelaiProxy: false };
        }
        return this.proxyState;
    }

    /**
     * 测试 NovelAI API Key 连通性并读取订阅等级与剩余 Anlas 点数
     * @param {{ apiKey: string, subscriptionUrl?: string }} opts
     */
    async testConnection({ apiKey, subscriptionUrl = '' }) {
        const cleanKey = String(apiKey || '').trim();
        if (!cleanKey) {
            throw new NovelAiApiError('请先填写 NovelAI API Key（Persistent API Token）');
        }
        const targetSubUrl = normalizeNovelAiSubscriptionUrl(subscriptionUrl);
        const proxy = await this.detectProxy(true);

        let data;
        let mode = 'direct';
        if (proxy.novelaiProxy) {
            mode = 'proxy';
            const resp = await fetch(`${SERVER_PLUGIN_BASE}/novelai/status`, {
                method: 'POST',
                headers: {
                    ...this.getStHeaders(),
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    apiKey: cleanKey,
                    subscriptionUrl: targetSubUrl,
                }),
            });
            if (!resp.ok) {
                const errText = await resp.text().catch(() => '');
                throw checkStudioTrust(resp, formatNovelAiHttpError(resp.status, errText, true));
            }
            data = await resp.json();
        } else {
            try {
                const resp = await fetch(targetSubUrl, {
                    method: 'GET',
                    headers: {
                        Authorization: `Bearer ${cleanKey}`,
                    },
                });
                if (!resp.ok) {
                    const errText = await resp.text().catch(() => '');
                    throw formatNovelAiHttpError(resp.status, errText, false);
                }
                data = await resp.json();
            } catch (err) {
                if (err instanceof NovelAiApiError) throw err;
                const hint = proxy.available
                    ? '伴侣服务端插件尚未重载新路由，请重启一次 SillyTavern 服务端即可免跨域直连 NovelAI。'
                    : '浏览器直连官方域名触发了 CORS 跨域拦截；请安装并启用本扩展附带的伴侣服务端插件，或在地址栏改填支持 CORS 的自建反代地址。';
                throw new NovelAiApiError(`无法连接 NovelAI：${hint}`, String(err?.message || err));
            }
        }

        const tier = Number(data?.tier ?? 0);
        const fixedAnlas = Number(data?.trainingStepsLeft?.fixedTrainingStepsLeft ?? 0);
        const purchasedAnlas = Number(data?.trainingStepsLeft?.purchasedTrainingSteps ?? 0);
        return {
            ok: true,
            mode,
            tier,
            tierLabel: mapTierLabel(tier),
            fixedAnlas,
            purchasedAnlas,
            anlas: fixedAnlas + purchasedAnlas,
            active: Boolean(data?.active),
        };
    }

    /**
     * 调用 NovelAI 生成图片，自动兼容伴侣免跨域代理与支持 CORS 的反代直连
     * @param {Record<string, any>} payload
     * @param {{ apiUrl?: string, apiKey: string, signal?: AbortSignal, timeoutMs?: number, onProgress?: (p: { stage: string, percent: number, detail: string }) => void }} options
     */
    async generateImage(payload, options = {}) {
        const cleanKey = String(options.apiKey || '').trim();
        if (!cleanKey) {
            throw new NovelAiApiError('尚未填写 NovelAI API Key，请前往「NovelAI」分页填入后重试。');
        }
        const userSignal = options.signal || null;
        if (userSignal?.aborted) {
            throw new NovelAiCancelledError('已手动停止 NovelAI 生成');
        }
        const rawTimeout = options.timeoutMs;
        const timeoutMs =
            rawTimeout === 0
                ? 0
                : typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
                  ? rawTimeout
                  : 0;
        const targetUrl = normalizeNovelAiGenerateUrl(options.apiUrl);
        const onProgress = options.onProgress || (() => {});

        const proxy = await this.detectProxy();
        if (userSignal?.aborted) {
            throw new NovelAiCancelledError('已手动停止 NovelAI 生成');
        }
        const startedAt = Date.now();

        // 组合手动取消信号与可选超时计时器，区分“手动停止”与“等待超时”
        let timedOut = false;
        let fetchSignal = userSignal || undefined;
        let timeoutTimer = null;
        let combinedAc = null;
        let onUserAbort = null;
        if (timeoutMs > 0) {
            combinedAc = new AbortController();
            fetchSignal = combinedAc.signal;
            if (userSignal) {
                onUserAbort = () => combinedAc.abort();
                if (userSignal.aborted) combinedAc.abort();
                else userSignal.addEventListener('abort', onUserAbort, { once: true });
            }
            timeoutTimer = setTimeout(() => {
                timedOut = true;
                combinedAc.abort();
            }, timeoutMs);
        }
        const cleanupTimer = () => {
            if (timeoutTimer) {
                clearTimeout(timeoutTimer);
                timeoutTimer = null;
            }
            if (userSignal && onUserAbort) {
                try {
                    userSignal.removeEventListener('abort', onUserAbort);
                } catch {
                    // ignore
                }
            }
        };

        onProgress({ stage: 'sampling', percent: 25, detail: `正在请求 NovelAI (${payload.model})，等待接口返回...` });

        try {
            if (proxy.novelaiProxy) {
                let resp;
                try {
                    resp = await fetch(`${SERVER_PLUGIN_BASE}/novelai/generate`, {
                        method: 'POST',
                        headers: {
                            ...this.getStHeaders(),
                            'Content-Type': 'application/json',
                        },
                        body: JSON.stringify({
                            apiUrl: targetUrl,
                            apiKey: cleanKey,
                            payload,
                        }),
                        signal: fetchSignal,
                    });
                } catch (err) {
                    if (timedOut) {
                        throw new NovelAiApiError(
                            `NovelAI 生图请求超时（已超过 ${Math.round(timeoutMs / 1000)} 秒），可在设置中调大图片超时时间或设为 0（不限时）。`,
                        );
                    }
                    if (userSignal?.aborted || err?.name === 'AbortError') {
                        throw new NovelAiCancelledError('已手动停止 NovelAI 生成');
                    }
                    throw err;
                }
                if (!resp.ok) {
                    const errText = await resp.text().catch(() => '');
                    throw checkStudioTrust(resp, formatNovelAiHttpError(resp.status, errText, true));
                }
                onProgress({ stage: 'downloading', percent: 90, detail: '渲染完成，正在接收图片...' });
                const data = await resp.json();
                if (userSignal?.aborted) {
                    throw new NovelAiCancelledError('已手动停止 NovelAI 生成');
                }
                if (!data?.base64) {
                    throw new NovelAiApiError('NovelAI 代理未返回有效的图片数据', JSON.stringify(data || {}));
                }
                const mimeType = data.mimeType || 'image/png';
                const filename = data.filename || `novelai_${Date.now()}.png`;
                const format = mimeType.includes('jpeg') ? 'jpg' : mimeType.includes('webp') ? 'webp' : 'png';
                const totalMs = Math.max(1, Date.now() - startedAt);
                const execMs = Number.isFinite(data.durationMs) && data.durationMs > 0 ? data.durationMs : totalMs;
                onProgress({ stage: 'done', percent: 100, detail: 'NovelAI 生图完成' });
                return {
                    images: [
                        {
                            filename,
                            format,
                            dataUrl: `data:${mimeType};base64,${data.base64}`,
                        },
                    ],
                    durationMs: execMs,
                    durationSource: 'end-to-end',
                    executionDurationMs: execMs,
                    downloadDurationMs: Math.max(0, totalMs - execMs),
                };
            }

            // 直连模式（面向已配置 CORS 的自建 Nginx / 第三方中转站）
            let resp;
            try {
                resp = await fetch(targetUrl, {
                    method: 'POST',
                    headers: {
                        Authorization: `Bearer ${cleanKey}`,
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify(payload),
                    signal: fetchSignal,
                });
            } catch (err) {
                if (timedOut) {
                    throw new NovelAiApiError(
                        `NovelAI 生图请求超时（已超过 ${Math.round(timeoutMs / 1000)} 秒），可在设置中调大图片超时时间或设为 0（不限时）。`,
                    );
                }
                if (userSignal?.aborted || err?.name === 'AbortError') {
                    throw new NovelAiCancelledError('已手动停止 NovelAI 生成');
                }
                const hint = proxy.available
                    ? '伴侣服务端插件已更新但尚未生效，请重启一次 SillyTavern 服务端后即可免跨域直连 NovelAI 官方接口！'
                    : '浏览器直连 NovelAI 官方域名被 CORS 跨域拦截；请启用本扩展伴侣服务端插件，或填写支持 CORS 的反代地址。';
                throw new NovelAiApiError(`连接 NovelAI 失败：${hint}`, String(err?.message || err));
            }

            if (!resp.ok) {
                const errText = await resp.text().catch(() => '');
                throw formatNovelAiHttpError(resp.status, errText, false);
            }

            onProgress({ stage: 'downloading', percent: 90, detail: '正在解压 NovelAI 返回的图像包...' });
            const contentType = String(resp.headers.get('content-type') || '').toLowerCase();
            const arrayBuf = await resp.arrayBuffer();
            if (userSignal?.aborted) {
                throw new NovelAiCancelledError('已手动停止 NovelAI 生成');
            }
            const bytes = new Uint8Array(arrayBuf);

            let filename = `novelai_${Date.now()}.png`;
            let mimeType = 'image/png';
            let imageBytes = bytes;

            if (isZipSignature(bytes) || contentType.includes('zip') || contentType.includes('octet-stream')) {
                if (isZipSignature(bytes)) {
                    const extracted = await extractImageFromZipBytes(bytes);
                    filename = extracted.filename;
                    mimeType = extracted.mimeType;
                    imageBytes = extracted.bytes;
                } else {
                    mimeType = inferImageMime(filename, bytes);
                }
            } else if (contentType.includes('application/json')) {
                const jsonText = new TextDecoder('utf-8').decode(bytes);
                const parsed = JSON.parse(jsonText);
                const rawB64 = parsed?.image || parsed?.base64 || parsed?.data?.[0]?.b64_json || '';
                if (!rawB64) {
                    throw new NovelAiApiError('自定义反代返回了 JSON，但未包含图片 base64 字段', jsonText);
                }
                const dataUrl = String(rawB64).startsWith('data:') ? String(rawB64) : `data:image/png;base64,${rawB64}`;
                const totalMs = Math.max(1, Date.now() - startedAt);
                onProgress({ stage: 'done', percent: 100, detail: 'NovelAI 生图完成' });
                return {
                    images: [{ filename, format: 'png', dataUrl }],
                    durationMs: totalMs,
                    durationSource: 'end-to-end',
                    executionDurationMs: totalMs,
                    downloadDurationMs: 0,
                };
            } else {
                mimeType = inferImageMime(filename, bytes);
            }

            const dataUrl = await bytesToDataUrl(imageBytes, mimeType);
            const format = mimeType.includes('jpeg') ? 'jpg' : mimeType.includes('webp') ? 'webp' : 'png';
            const totalMs = Math.max(1, Date.now() - startedAt);
            onProgress({ stage: 'done', percent: 100, detail: 'NovelAI 生图完成' });
            return {
                images: [{ filename, format, dataUrl }],
                durationMs: totalMs,
                durationSource: 'end-to-end',
                executionDurationMs: totalMs,
                downloadDurationMs: 0,
            };
        } finally {
            cleanupTimer();
        }
    }
}
