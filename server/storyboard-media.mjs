import { composePositivePrompt, parseMediaAndPromptTags } from '../public/js/core/tag-parser.js';
import { normalizeGenerationDurationMs } from '../public/js/core/generation-timing.js';

export function legacyCardSlot(messageId, key) {
    const prefix = `${messageId}:`;
    const suffix = key.startsWith(prefix) ? key.slice(prefix.length) : '';
    return /^\d+$/.test(suffix) ? Number(suffix) : null;
}

export function hasLegacyCardHistory(message) {
    return Object.keys(message?.mediaHistory || {}).some(key => legacyCardSlot(message.id, key) !== null);
}

const versionFields = ['id', 'filename', 'url', 'width', 'height', 'format', 'appliedSizing', 'createdAt',
    'durationMs', 'durationSource', 'comfyPromptId', 'frameCount', 'fps', 'engine', 'sourceItemId', 'sourceImageUrl',
    'lastFrameItemId', 'lastFrameCardKey', 'thumbnailUrl', 'posterUrl'];

export function pickStoryboardVersion(asset) {
    return Object.fromEntries(versionFields.filter(field => asset[field] !== undefined).map(field => [field, asset[field]]));
}

export function hydrateStoryboardVersions(message, gallery) {
    for (const history of Object.values(message?.mediaHistory || {})) {
        if (!history || typeof history !== 'object') continue;
        for (const [type, indexKey] of [['images', 'activeImgIdx'], ['videos', 'activeVidIdx']]) {
            if (!Array.isArray(history[type])) continue;
            const selectedId = history[type][history[indexKey] ?? 0]?.id;
            history[type] = history[type].filter(item => item && typeof item === 'object' && item.ephemeral !== true &&
                !String(item.url || '').includes('/api/studio/tela/private-media/'));
            history[indexKey] = Math.max(0, history[type].findIndex(item => item.id === selectedId));
            for (const item of history[type]) {
                const asset = gallery.get(item.id);
                if (!asset || asset.ephemeral === true) continue;
                const durationMs = normalizeGenerationDurationMs(asset.durationMs);
                if (durationMs) {
                    item.durationMs = durationMs;
                    if (asset.durationSource) item.durationSource = asset.durationSource;
                }
                for (const [field, value] of Object.entries(pickStoryboardVersion(asset))) {
                    if (item[field] === undefined) item[field] = value;
                }
            }
        }
    }
}

// 结束时间只能排除尚未生成的候选。用户可以随时翻回旧候选再次出图。
function possibleSwipes(msg, count, finishedAt) {
    return Array.from({ length: count }, (_, i) => i).filter(i => {
        const started = Number(msg.swipeTimes?.[i] || (i === 0 && msg.createdAt));
        return !finishedAt || !started || started <= finishedAt;
    });
}

function addVersions(history, type, versions, selectedId) {
    if (!versions.length) return;
    const list = history[type] ??= [];
    const indexKey = type === 'images' ? 'activeImgIdx' : 'activeVidIdx';
    const selected = list[history[indexKey] ?? 0]?.id || selectedId;
    const ids = new Set(list.map(item => item.id));
    for (const item of versions) {
        if (!ids.has(item.id)) list.push(item);
        ids.add(item.id);
    }
    history[indexKey] = Math.max(0, list.findIndex(item => item.id === selected));
}

export function migrateMessageCardHistory(msg, gallery, config = {}) {
    const swipes = msg.swipes?.length ? msg.swipes : [msg.content || ''];
    const history = msg.mediaHistory;
    const cards = swipes.length > 1 ? swipes.map((text, index) => {
        const capture = msg.swipeTagConfigs?.[index] || {
            mode: config.tagMode, startTag: config.startTag, endTag: config.endTag, ...config.video, videoEnabled: true, legacyCardSlots: true,
        };
        return capture.mode !== 'regex' ? parseMediaAndPromptTags(text, capture) : [];
    }) : [];
    for (const [oldKey, legacy] of Object.entries(history)) {
        const slot = legacyCardSlot(msg.id, oldKey);
        if (slot === null || !legacy || typeof legacy !== 'object') continue;
        const keyFor = i => `${msg.id}:${i}:${slot}`;
        if (swipes.length === 1 && !history[keyFor(0)]) {
            history[keyFor(0)] = legacy;
            delete history[oldKey];
            continue;
        }
        const images = legacy.images || [];
        const videos = legacy.videos || [];
        const owners = new Map();
        // 同一图片若已在多个候选中出现，不能作为唯一的底图来源。
        function rememberImage(item, owner) {
            for (const value of [item.id, item.url].filter(Boolean)) {
                owners.set(value, owners.has(value) && owners.get(value) !== owner ? null : owner);
            }
        }
        swipes.forEach((_, i) => history[keyFor(i)]?.images?.forEach(item => rememberImage(item, i)));
        function findOwner(item, isVideo) {
            if (swipes.length === 1) return 0;
            const asset = gallery.get(item.id) || item;
            let possible = possibleSwipes(msg, swipes.length, asset.createdAt);
            const matched = cards.flatMap((list, i) => {
                const text = list.find(card => card.index === slot)?.[isVideo ? 'videoPrompt' : 'prompt'];
                if (!text) return [];
                const options = isVideo ? config.video || {} : config;
                const composed = composePositivePrompt(text, options.positivePrefix, options.positiveSuffix);
                return text === asset.prompt || text === asset.fullPositivePrompt || composed === asset.fullPositivePrompt ? [i] : [];
            });
            if (matched.length) possible = possible.filter(i => matched.includes(i));
            const source = item.refinedFromItemId || (isVideo && (asset.sourceItemId || item.sourceImageUrl || asset.sourceImageUrl));
            const owner = owners.get(source) ?? owners.get(item.id);
            if (Number.isInteger(owner)) possible = possible.filter(i => i === owner);
            return possible.length === 1 ? possible[0] : null;
        }

        const groups = new Map();
        function group(owner) {
            if (!groups.has(owner)) groups.set(owner, { images: [], videos: [] });
            return groups.get(owner);
        }
        for (const item of images) {
            const owner = findOwner(item, false);
            group(owner).images.push(item);
            if (owner !== null) rememberImage(item, owner);
        }
        for (const item of videos) group(findOwner(item, true)).videos.push(item);

        if (legacy.lastErrorAt || legacy.lastError) {
            const possible = possibleSwipes(msg, swipes.length, legacy.lastErrorAt || legacy.lastError?.finishedAt);
            const status = group(swipes.length === 1 ? 0 : possible.length === 1 ? possible[0] : null);
            status.lastError = legacy.lastError;
            status.lastErrorAt = legacy.lastErrorAt;
        }
        // 无法证明归属的版本继续保存在旧键，界面仅展示三段键下的分镜。
        delete history[oldKey];
        const extras = Object.entries(legacy).filter(([key]) =>
            !['images', 'videos', 'activeImgIdx', 'activeVidIdx', 'lastError', 'lastErrorAt'].includes(key));
        if (extras.length) {
            // 未知来源的历史元数据也保留，不能把旧草稿或选择状态猜给当前候选。
            const key = swipes.length === 1 ? keyFor(0) : oldKey;
            history[key] = { ...Object.fromEntries(extras), images: [], videos: [], ...history[key] };
        }
        for (const [owner, chunk] of groups) {
            const target = history[owner === null ? oldKey : keyFor(owner)] ??= { images: [], videos: [] };
            addVersions(target, 'images', chunk.images, images[legacy.activeImgIdx ?? 0]?.id);
            addVersions(target, 'videos', chunk.videos, videos[legacy.activeVidIdx ?? 0]?.id);
            if (Object.hasOwn(chunk, 'lastError') && (chunk.lastErrorAt || 0) >= (target.lastErrorAt || 0)) {
                target.lastError = chunk.lastError;
                target.lastErrorAt = chunk.lastErrorAt;
            }
        }
    }
}
