import { CLOUD_VIDEO_PROTOCOLS, MUPIXART_SD55_PROTOCOL, parseMupixartReferenceUrls } from './cloud-presets.js';

export const CUSTOM_MEDIA_PROTOCOL = 'custom-protocol';
export const CLOUD_VIDEO_INLINE_LIMIT = 64 * 1024 * 1024;

export function cloudReferenceSettings(profile) {
    if (profile?.protocol === MUPIXART_SD55_PROTOCOL) return { images: 'url', firstFrame: 'none', lastFrame: 'none', maxImages: 10 };
    if (profile?.protocol !== CUSTOM_MEDIA_PROTOCOL) {
        return CLOUD_VIDEO_PROTOCOLS.some(item => item.id === profile?.protocol) ? cloudVideoReferenceSettings(profile) : null;
    }
    const references = profile.protocolConfig?.references || {};
    const mode = value => ['url', 'data_url'].includes(value) ? value : 'none';
    return {
        images: mode(references.images),
        firstFrame: mode(references.firstFrame),
        lastFrame: mode(references.lastFrame),
        maxImages: Number.isSafeInteger(references.maxImages) && references.maxImages >= 0 ? references.maxImages : references.images === 'none' ? 0 : 1,
    };
}

const noneVideoInputs = { firstFrame: 'none', lastFrame: 'none', images: 'none', maxImages: 0, videos: 'none', maxVideos: 0 };
const imageLimit = value => Number.isSafeInteger(value) && value > 0 ? Math.min(value, 50) : 3;
const videoLimit = value => Number.isSafeInteger(value) && value > 0 ? Math.min(value, 16) : 1;
const assetMode = value => ['url', 'data_url'].includes(value) ? value : 'none';
const seedanceLimits = { '2.5': [30, 10], '2.5-flash': [10, 5], '2.0': [9, 3], '2.0-fast': [9, 3], '2.0-mini': [9, 3] };
const commonVideoRatios = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'];

export function cloudVideoReferenceSettings(profile) {
    if (!profile) return { ...noneVideoInputs };
    if (profile.protocol === CUSTOM_MEDIA_PROTOCOL) {
        const config = profile.protocolConfig?.references || {};
        const videos = assetMode(config.videos);
        return { ...cloudReferenceSettings(profile), videos, maxVideos: videos === 'none' ? 0 : videoLimit(config.maxVideos),
            lastFrameNeedsFirst: config.lastFrameNeedsFirst === true, exclusiveFrameReferences: config.exclusiveFrameReferences === true };
    }
    if (profile.protocol === 'volcengine_seedance') {
        // 方舟自定义推理端点可能只给 ep-*，可由档案声明对应的实际模型家族。
        const match = /(?:^|[/_-])seedance[-_]2[-_.]([05])(?:[-_](flash|fast|mini))?(?:[-_]|$)/i.exec(String(profile.model || ''));
        const family = profile.seedanceMediaModel || (match ? `2.${match[1]}${match[2] ? `-${match[2].toLowerCase()}` : ''}` : '');
        const [maxImages, maxVideos] = Object.hasOwn(seedanceLimits, family) ? seedanceLimits[family] : [0, 0];
        return {
            firstFrame: 'data_url', lastFrame: maxImages || family === 'first_last' ? 'data_url' : 'none',
            images: maxImages ? 'data_url' : 'none', maxImages, videos: maxVideos ? 'url' : 'none', maxVideos,
            videoAssetIds: maxVideos > 0, lastFrameNeedsFirst: true, exclusiveFrameReferences: true,
            ...(maxVideos ? { minDuration: 4, maxDuration: family.startsWith('2.5') ? 30 : 15,
                ratios: commonVideoRatios, resolutions: ['480p', '720p', ...(['2.5', '2.0'].includes(family) ? ['1080p', '4k'] : [])],
                keyframeRatioAdaptive: family.startsWith('2.5') } : {}),
        };
    }
    if (profile.protocol === 'minimax_h3_v2') {
        const model = String(profile.model || '').trim().toLowerCase();
        const flagship = model === 'minimax-h3';
        const mg = model === 'minimax-h3-mg';
        return {
            firstFrame: 'data_url', lastFrame: 'data_url', images: 'data_url', maxImages: 9,
            videos: 'data_url', maxVideos: 3, videoUrlAlso: true, maxVideoBytes: 45 * 1024 * 1024,
            videoAccept: '.mp4,video/mp4', exclusiveFrameReferences: true, ratios: commonVideoRatios,
            resolutions: [...(mg ? [] : ['480P']), '768P', ...(flagship || mg ? ['2K'] : [])],
            minDuration: model === 'minimax-h3-max' || model === 'minimax-h3-max-turbo' ? 5 : 4, maxDuration: 15,
        };
    }
    if (profile.protocol === 'minimax_hailuo') {
        const fl2v = /(?:^|\/)minimax-hailuo-02$/i.test(String(profile.model || '').trim());
        return { ...noneVideoInputs, firstFrame: 'data_url', lastFrame: fl2v ? 'data_url' : 'none', lastFrameNeedsFirst: true };
    }
    if (profile.protocol === 'openai_chat_video') {
        return { ...noneVideoInputs, firstFrame: 'data_url', images: 'data_url', maxImages: imageLimit(profile.maxReferenceImages) };
    }
    // 模型别名是中转站自己的字符串，没有通用的首尾帧/参考素材字段。
    const sameImageArray = profile.submitMode !== 'multipart' && profile.firstFrameField === 'images';
    const hasImages = Boolean(profile.referenceImageField) || sameImageArray;
    const hasVideos = Boolean(profile.referenceVideoField);
    return {
        firstFrame: 'data_url', lastFrame: profile.lastFrameField ? 'data_url' : 'none',
        images: hasImages ? 'data_url' : 'none', maxImages: hasImages ? imageLimit(profile.maxReferenceImages) : 0,
        videos: hasVideos ? (profile.referenceVideoMode === 'data_url' ? 'data_url' : 'url') : 'none',
        maxVideos: hasVideos ? videoLimit(profile.maxReferenceVideos) : 0,
    };
}

export function isCloudVideoAssetId(input) {
    return /^asset:\/\/[A-Za-z0-9_-]{1,200}$/.test(input);
}

export function parseCloudMediaUrls(text, limit, { allowAssetIds = false } = {}) {
    const entries = String(text || '').trim().split(/\s+/).filter(Boolean);
    if (entries.length > limit) throw new Error(`当前档案最多接受 ${limit} 个链接。`);
    // 链接保持原样，避免改变上游签名串的编码。
    entries.forEach((entry, index) => {
        try {
            if (allowAssetIds && isCloudVideoAssetId(entry)) return;
            parseMupixartReferenceUrls([entry]);
        } catch {
            throw new Error(`第 ${index + 1} 个链接须为公网 HTTP(S) 地址${allowAssetIds ? '或合法的 asset:// 素材 ID' : ''}。`);
        }
    });
    return entries;
}

export function mediaRatioDimensions(ratio) {
    const match = /^(\d{1,5}):(\d{1,5})$/.exec(ratio || '');
    if (!match) return null;
    const [width, height] = match.slice(1).map(Number);
    if (!width || !height) return null;
    const factor = 1024 / Math.max(width, height);
    return { width: Math.max(1, Math.round(width * factor)), height: Math.max(1, Math.round(height * factor)) };
}

export function mediaFileExtension(item) {
    const extension = /\.([a-z\d]{2,5})$/i.exec(item?.filename || '')?.[1] || item?.format;
    return /^[a-z\d]{2,5}$/i.test(extension || '') ? extension : item?.mediaType === 'video' ? 'mp4' : 'png';
}

export function mediaDimensionsLabel(item) {
    if (Number(item?.width) > 0 && Number(item?.height) > 0) return `${Number(item.width)}×${Number(item.height)}`;
    const ratio = item?.appliedSizing?.aspectRatio || item?.aspectRatio;
    return /^\d{1,5}:\d{1,5}$/.test(ratio || '') ? ratio : '';
}
