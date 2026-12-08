import { MUPIXART_SD55_PROTOCOL, parseMupixartReferenceUrls } from './cloud-presets.js';

export const CUSTOM_MEDIA_PROTOCOL = 'custom-protocol';

export function cloudReferenceSettings(profile) {
    if (profile?.protocol === MUPIXART_SD55_PROTOCOL) return { images: 'url', firstFrame: 'none', lastFrame: 'none', maxImages: 10 };
    if (profile?.protocol !== CUSTOM_MEDIA_PROTOCOL) return null;
    const references = profile.protocolConfig?.references || {};
    const mode = value => ['url', 'data_url'].includes(value) ? value : 'none';
    return {
        images: mode(references.images),
        firstFrame: mode(references.firstFrame),
        lastFrame: mode(references.lastFrame),
        maxImages: Number.isSafeInteger(references.maxImages) && references.maxImages >= 0 ? references.maxImages : references.images === 'none' ? 0 : 1,
    };
}

export function parseCloudMediaUrls(text, limit) {
    const entries = String(text || '').trim().split(/\s+/).filter(Boolean);
    if (entries.length > limit) throw new Error(`当前档案最多接受 ${limit} 个链接。`);
    // 链接保持原样，避免改变上游签名串的编码。
    entries.forEach((entry, index) => {
        try {
            parseMupixartReferenceUrls([entry]);
        } catch {
            throw new Error(`第 ${index + 1} 个链接须为公网 HTTP(S) 地址，长度最多 2048 字符。`);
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
