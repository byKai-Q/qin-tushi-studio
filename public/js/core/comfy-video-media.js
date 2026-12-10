import { isLinkValue } from './graph-ops.js';

const imageLoaders = /load[ _-]*image/i;
const videoLoaders = /load[ _-]*video/i;
const passthrough = /^(?:reroute|image(?:scale|resize|crop|pad|flip|rotate))/i;
const mediaFormats = {
    images: { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', avif: 'image/avif', tiff: 'image/tiff' },
    videos: { mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska', avi: 'video/x-msvideo', m4v: 'video/x-m4v', mpg: 'video/mpeg', ogv: 'video/ogg' },
};

export function comfyVideoMediaFormat(blob, filename, kind) {
    const formats = mediaFormats[kind];
    if (!(blob instanceof Blob) || !blob.size || !formats) return null;
    const extension = String(filename || '').split('.').at(-1)?.toLowerCase();
    const normalized = { jpeg: 'jpg', tif: 'tiff', mpeg: 'mpg' }[extension] || extension;
    const mime = blob.type.toLowerCase();
    const entry = mime && mime !== 'application/octet-stream'
        ? Object.entries(formats).find(([, value]) => value === mime)
        : Object.hasOwn(formats, normalized) ? [normalized, formats[normalized]] : null;
    return entry ? { extension: entry[0], mime: entry[1] } : null;
}
const controlRoles = [
    ['lastFrame', /(?:^|[^a-z])(?:last|end|tail|ending|final)(?:[ _-]*(?:frame|image|picture))?(?:[^a-z]|$)|尾帧|结束帧|结尾帧|末帧|终止帧/i],
    ['firstFrame', /(?:^|[^a-z])(?:first|start|init|initial|opening)(?:[ _-]*(?:frame|image|picture))?(?:[^a-z]|$)|首帧|起始帧|开始帧|起点帧/i],
    ['referenceImages', /(?:^|[^a-z])(?:ref|reference)(?:[ _-]*(?:img|image|picture))?(?:[^a-z]|$)|参考图|参考图片/i],
];

export function comfyMediaFieldKind(classType, inputKey, schema) {
    if (/load[ _-]*image[ _-]*(?:mask|batch|list)/i.test(classType)) return '';
    const rules = schema?.input?.required?.[inputKey]?.[1] || schema?.input?.optional?.[inputKey]?.[1] || {};
    if (rules.video_upload || rules.upload === 'video') return 'videos';
    if (rules.image_upload || rules.upload === 'image') return 'images';
    if (videoLoaders.test(classType) && /^(?:video|file|file_path|path|video_path)$/i.test(inputKey)) return 'videos';
    if (imageLoaders.test(classType) && /^(?:image|file|file_path|path|image_path)$/i.test(inputKey)) return 'images';
    return '';
}

function linkedTerms(graph) {
    const links = new Map();
    for (const [id, node] of Object.entries(graph)) {
        for (const [inputKey, source] of Object.entries(node?.inputs || {})) {
            if (!isLinkValue(source)) continue;
            const from = String(source[0]);
            if (!links.has(from)) links.set(from, []);
            links.get(from).push({ id, inputKey, slot: source[1], pass: passthrough.test(String(node.class_type || '')) });
        }
    }
    return links;
}

function inferImageRole(links, target) {
    const roleOf = label => controlRoles.find(([, match]) => match.test(label))?.[0];
    const template = /^\s*\{\{\s*(.+?)\s*\}\}\s*$/.exec(target.defaultValue)?.[1] || '';
    const local = roleOf(target.title) || roleOf(template);
    if (local) return local;

    const visited = new Set([target.nodeId]);
    const branches = [target.nodeId];
    const roles = new Set();
    for (const id of branches) {
        for (const next of links.get(id) || []) {
            if (next.slot !== 0) continue;
            const role = roleOf(next.inputKey);
            if (role) roles.add(role);
            if (next.pass && !visited.has(next.id)) {
                branches.push(next.id);
                visited.add(next.id);
            }
        }
    }
    return roles.size === 1 ? [...roles][0] : '';
}

/** 识别工作流可写入文件名的控件，自动角色保留明确语义，旧首帧节点可继续使用。 */
export function resolveComfyVideoMediaBindings(video = {}) {
    const graph = video.workflowApiPrompt || {};
    const links = linkedTerms(graph);
    const candidates = { images: [], videos: [] };
    for (const [nodeId, node] of Object.entries(graph)) {
        const classType = String(node?.class_type || '');
        const schema = video.workflowNodeSchemas?.[classType];
        const title = node?._meta?.title || schema?.display_name || classType;
        const keys = new Set([...Object.keys(node?.inputs || {}), ...Object.keys(schema?.input?.required || {}), ...Object.keys(schema?.input?.optional || {})]);
        if (classType === 'LoadImage') keys.add('image');
        if (classType === 'LoadVideo') keys.add('file');
        for (const inputKey of keys) {
            const value = node?.inputs?.[inputKey];
            if (value != null && typeof value !== 'string') continue;
            const kind = comfyMediaFieldKind(classType, inputKey, schema);
            if (!kind) continue;
            const target = { slotId: `${nodeId}.${inputKey}`, nodeId, inputKey, title, defaultValue: value || '' };
            if (kind === 'images') target.role = inferImageRole(links, target);
            candidates[kind].push(target);
        }
    }
    const overrides = video.mediaBindings || {};
    const used = new Set();
    const result = { candidates, firstFrame: null, lastFrame: null, referenceImages: [], referenceVideos: [] };
    const roles = ['firstFrame', 'lastFrame', 'referenceImages', 'referenceVideos'];
    const take = (list, id) => {
        const target = list.find(item => item.slotId === id && !used.has(id));
        if (target) used.add(id);
        return target;
    };

    for (const role of roles) {
        if (!Object.hasOwn(overrides, role)) continue;
        const list = role === 'referenceVideos' ? candidates.videos : candidates.images;
        const value = overrides[role];
        result[role] = Array.isArray(result[role]) ? (Array.isArray(value) ? value.map(id => take(list, id)).filter(Boolean) : []) : take(list, value) || null;
    }
    const available = candidates.images.filter(item => !used.has(item.slotId));
    if (!Object.hasOwn(overrides, 'firstFrame')) {
        const first = available.find(item => item.role === 'firstFrame') || available.find(item => item.nodeId === String(video.inputImageNodeId || '') && !item.role) || available.find(item => !item.role);
        result.firstFrame = take(candidates.images, first?.slotId) || null;
    }
    if (!Object.hasOwn(overrides, 'lastFrame')) {
        const last = available.find(item => item.role === 'lastFrame');
        result.lastFrame = take(candidates.images, last?.slotId) || null;
    }
    if (!Object.hasOwn(overrides, 'referenceImages')) {
        result.referenceImages = available.filter(item => item.role === 'referenceImages').map(item => take(candidates.images, item.slotId)).filter(Boolean);
    }
    if (!Object.hasOwn(overrides, 'referenceVideos')) {
        result.referenceVideos = candidates.videos.map(item => take(candidates.videos, item.slotId)).filter(Boolean);
    }
    return result;
}

export async function uploadComfyMediaInput(client, { blob, name }, kind, { signal, label, prefix = 'qin_video', subfolder = '' } = {}) {
    const format = comfyVideoMediaFormat(blob, name, kind);
    if (!format) throw new Error(`${label || '素材'}的文件类型不支持。`);
    const filename = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${format.extension}`;
    const payload = blob.type === format.mime ? blob : new Blob([blob], { type: format.mime });
    const form = new FormData();
    // ComfyUI 用同一个表单字段接收图片与视频。LoadVideo 与 VHS 通常从 input 根目录列出视频。
    form.append('image', payload, filename);
    form.append('type', 'input');
    if (subfolder) form.append('subfolder', subfolder);
    form.append('overwrite', 'false');
    const uploaded = await client.requestJson('/upload/image', { method: 'POST', body: form, signal });
    const savedFolder = uploaded.subfolder ?? subfolder;
    const savedName = uploaded.name || filename;
    return savedFolder ? `${savedFolder}/${savedName}` : savedName;
}
