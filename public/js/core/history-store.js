/**
 * 提示词图片历史存储与清理工具（纯逻辑层）
 * 负责：
 * 1. 基于规范化提示词计算稳定一致的 promptKey，确保刷新后完全相同的提示词能精确找回历史图片
 * 2. 在 message.extra.st_comfy_history 中记录、读取、切换当前展示图、清理旧历史或清空全部
 * 3. 统计与批量清理单条消息或整段聊天数组中的插件生成图片
 */

import { cleanPromptText, composePositivePrompt, parsePromptTags, parseMediaAndPromptTags } from './tag-parser.js';

/**
 * 计算稳定、跨会话一致的提示词哈希键
 * @param {string} rawPrompt
 * @returns {string}
 */
export function computePromptKey(rawPrompt) {
    const normalized = cleanPromptText(rawPrompt || '');
    let hash = 0x811c9dc5;
    for (let i = 0; i < normalized.length; i++) {
        hash ^= normalized.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return `p_${(hash >>> 0).toString(16)}_${normalized.length}`;
}

/**
 * 确保消息对象具备 extra.st_comfy_history 结构
 * @param {object} message
 * @returns {Record<string, { prompt: string, items: Array<object> }>}
 */
export function ensureMessageHistoryMap(message) {
    if (!message || typeof message !== 'object') return {};
    if (!message.extra || typeof message.extra !== 'object') {
        message.extra = {};
    }
    if (!message.extra.st_comfy_history || typeof message.extra.st_comfy_history !== 'object') {
        message.extra.st_comfy_history = {};
    }
    return message.extra.st_comfy_history;
}

/**
 * 将新生成的图片追加到对应提示词的历史记录末尾（末尾即为当前最新展示图）
 * @param {object} message
 * @param {string} corePrompt
 * @param {Array<{ url: string, seed?: number|null, size?: string, durationMs?: number|null }>} entries
 */
export function appendPromptHistoryEntries(message, corePrompt, entries) {
    const key = computePromptKey(corePrompt);
    const map = ensureMessageHistoryMap(message);
    if (!map[key] || !Array.isArray(map[key].items)) {
        map[key] = {
            prompt: cleanPromptText(corePrompt),
            items: [],
        };
    }

    const now = Date.now();
    for (const entry of entries) {
        if (!entry?.url) continue;
        const durNum = Number(entry.durationMs);
        map[key].items.push({
            url: entry.url,
            createdAt: entry.createdAt || now,
            seed: entry.seed ?? null,
            size: entry.size || '',
            durationMs: entry.durationMs !== null && entry.durationMs !== undefined && Number.isFinite(durNum) && durNum >= 0
                ? Math.round(durNum)
                : null,
        });
    }
    return { key, bucket: map[key] };
}

/**
 * 获取某条提示词的历史图片列表（优先读当前消息；若无则可回退扫描整段聊天里同一份提示词的最新历史）
 * @param {object|null} message
 * @param {string} corePrompt
 * @param {Array<object>} [chatList=[]]
 * @returns {{ key: string, items: Array<object>, fromCurrentMessage: boolean }}
 */
export function getPromptHistory(message, corePrompt, chatList = []) {
    const key = computePromptKey(corePrompt);
    const localItems = message?.extra?.st_comfy_history?.[key]?.items;
    if (Array.isArray(localItems) && localItems.length > 0) {
        return { key, items: localItems, fromCurrentMessage: true };
    }

    if (Array.isArray(chatList)) {
        for (let i = chatList.length - 1; i >= 0; i--) {
            const m = chatList[i];
            const items = m?.extra?.st_comfy_history?.[key]?.items;
            if (Array.isArray(items) && items.length > 0) {
                return { key, items, fromCurrentMessage: false };
            }
        }
    }

    return { key, items: [], fromCurrentMessage: true };
}

/**
 * 将指定索引的历史图片设为“当前展示图”（移动到数组末尾）
 * @param {object} message
 * @param {string} promptKey
 * @param {number} index
 * @returns {boolean}
 */
export function setActiveHistoryImage(message, promptKey, index) {
    const items = message?.extra?.st_comfy_history?.[promptKey]?.items;
    if (!Array.isArray(items) || index < 0 || index >= items.length) return false;
    if (index === items.length - 1) return true;
    const [picked] = items.splice(index, 1);
    items.push(picked);
    return true;
}

/**
 * 删除单张历史图片，并返回被移除的图片 URL 列表（便于联动清理磁盘文件）
 * @param {object} message
 * @param {string} promptKey
 * @param {number} index
 * @returns {string[]}
 */
export function removeHistoryImageAt(message, promptKey, index) {
    const map = message?.extra?.st_comfy_history;
    const items = map?.[promptKey]?.items;
    if (!Array.isArray(items) || index < 0 || index >= items.length) return [];
    const [removed] = items.splice(index, 1);
    if (items.length === 0) {
        delete map[promptKey];
    }
    return removed?.url ? [removed.url] : [];
}

/**
 * 自动将旧版写入在 message.extra.media 中的底部图片，按提示词精确迁移回 st_comfy_history 对应标签卡片
 * @param {object} message
 * @param {Array<{ prompt: string }>} matches
 * @param {string} [positivePrefix='']
 * @param {string} [positiveSuffix='']
 * @returns {boolean} 是否发生迁移修改
 */
export function migrateLegacyMediaToHistory(message, matches, positivePrefix = '', positiveSuffix = '') {
    if (!message?.extra || !Array.isArray(message.extra.media) || message.extra.media.length === 0) {
        return false;
    }
    if (!Array.isArray(matches) || matches.length === 0) {
        return false;
    }

    // 为当前消息的每个标签建立规范化匹配索引（同时支持纯标签文本与带前后缀的完整文本）
    const candidateMatchers = matches.map(m => {
        const cleanCore = cleanPromptText(m.prompt || '');
        const cleanFull = cleanPromptText(composePositivePrompt(cleanCore, positivePrefix, positiveSuffix));
        return {
            corePrompt: m.prompt,
            cleanCore,
            cleanFull,
        };
    });

    const keptLegacy = [];
    let migratedAny = false;

    for (const mediaItem of message.extra.media) {
        if (!mediaItem || mediaItem.type !== 'image' || !mediaItem.url) {
            keptLegacy.push(mediaItem);
            continue;
        }
        const cleanTitle = cleanPromptText(mediaItem.title || '');
        const matched = candidateMatchers.find(
            c => cleanTitle && (cleanTitle === c.cleanFull || cleanTitle === c.cleanCore || cleanTitle.includes(c.cleanCore)),
        );

        if (matched) {
            const key = computePromptKey(matched.corePrompt);
            const map = ensureMessageHistoryMap(message);
            if (!map[key] || !Array.isArray(map[key].items)) {
                map[key] = { prompt: matched.cleanCore, items: [] };
            }
            const alreadyExists = map[key].items.some(it => it.url === mediaItem.url);
            if (!alreadyExists) {
                map[key].items.push({
                    url: mediaItem.url,
                    createdAt: Date.now(),
                    seed: null,
                    size: '',
                });
            }
            migratedAny = true;
        } else {
            keptLegacy.push(mediaItem);
        }
    }

    if (migratedAny) {
        message.extra.media = keptLegacy;
        if (keptLegacy.length === 0) {
            delete message.extra.media_index;
            delete message.extra.image;
        } else {
            message.extra.media_index = keptLegacy.length - 1;
            message.extra.image = keptLegacy[keptLegacy.length - 1]?.url;
        }
    }

    return migratedAny;
}

/**
 * 从历史图片记录或文件名中推断生成时间戳（毫秒）
 * @param {object} item
 * @param {object} [message]
 * @returns {number}
 */
export function extractImageTimestamp(item, message = null) {
    if (typeof item?.createdAt === 'number' && Number.isFinite(item.createdAt) && item.createdAt > 0) {
        return item.createdAt;
    }
    const url = String(item?.url || '');
    const fnMatch = /\/(\d{13})_/.exec(url) || /(\d{13})_/.exec(url);
    if (fnMatch) {
        const ts = Number(fnMatch[1]);
        if (Number.isFinite(ts) && ts > 0) return ts;
    }
    if (message?.send_date) {
        const parsed = Date.parse(message.send_date);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return 0;
}

/**
 * 计算允许默认直接展开图片的“最近 N 个已生成图片的标签槽位”集合
 * 从最新楼层的最后一个标签倒序统计，超过上限的旧标签将折叠收起（不删除，点击可展开）
 * @param {Array<object>} chatList
 * @param {object} tagConfig
 * @param {number} maxVisibleTags 0 或负数表示不限制
 * @returns {{ limitEnabled: boolean, visibleSlots: Set<string>, totalImageTags: number }}
 */
export function computeVisibleImageTagSlots(chatList = [], tagConfig = {}, maxVisibleTags = 50) {
    const limit = Number(maxVisibleTags);
    const limitEnabled = Number.isFinite(limit) && limit > 0;
    const visibleSlots = new Set();
    let totalImageTags = 0;

    if (!Array.isArray(chatList) || chatList.length === 0) {
        return { limitEnabled, visibleSlots, totalImageTags };
    }

    for (let msgIdx = chatList.length - 1; msgIdx >= 0; msgIdx--) {
        const msg = chatList[msgIdx];
        if (!msg || msg.is_system || !msg.mes) continue;
        const matches = parseMediaAndPromptTags(msg.mes, tagConfig);
        if (matches.length === 0) continue;

        for (let mIdx = matches.length - 1; mIdx >= 0; mIdx--) {
            const prompt = matches[mIdx].prompt;
            if (!prompt) continue;
            const key = computePromptKey(prompt);
            const hasLocal = Array.isArray(msg?.extra?.st_comfy_history?.[key]?.items) && msg.extra.st_comfy_history[key].items.length > 0;
            if (!hasLocal) continue;

            totalImageTags += 1;
            if (!limitEnabled || visibleSlots.size < limit) {
                visibleSlots.add(`${msgIdx}:${mIdx}:${key}`);
            }
        }
    }

    return { limitEnabled, visibleSlots, totalImageTags };
}

/**
 * 计算允许默认直接展开视频的“最近 N 个已生成视频的标签槽位”集合
 * 从最新楼层的最后一个标签倒序统计，超过上限的旧视频卡片将折叠收起（不删除，点击可展开）
 * @param {Array<object>} chatList
 * @param {object} tagConfig
 * @param {number} [maxVisibleVideos=10] 0 或负数表示不限制
 * @returns {{ limitEnabled: boolean, visibleSlots: Set<string>, totalVideoTags: number }}
 */
export function computeVisibleVideoTagSlots(chatList = [], tagConfig = {}, maxVisibleVideos = 10) {
    const limit = Number(maxVisibleVideos);
    const limitEnabled = Number.isFinite(limit) && limit > 0;
    const visibleSlots = new Set();
    let totalVideoTags = 0;

    if (!Array.isArray(chatList) || chatList.length === 0) {
        return { limitEnabled, visibleSlots, totalVideoTags };
    }

    for (let msgIdx = chatList.length - 1; msgIdx >= 0; msgIdx--) {
        const msg = chatList[msgIdx];
        if (!msg || msg.is_system || !msg.mes) continue;
        const matches = parseMediaAndPromptTags(msg.mes, tagConfig);
        if (matches.length === 0) continue;

        for (let mIdx = matches.length - 1; mIdx >= 0; mIdx--) {
            const keyPrompt = matches[mIdx].prompt || matches[mIdx].videoPrompt;
            if (!keyPrompt) continue;
            const key = computePromptKey(keyPrompt);
            const hasVideo =
                Array.isArray(msg?.extra?.st_comfy_video_history?.[key]?.items) &&
                msg.extra.st_comfy_video_history[key].items.length > 0;
            if (!hasVideo) continue;

            totalVideoTags += 1;
            if (!limitEnabled || visibleSlots.size < limit) {
                visibleSlots.add(`${msgIdx}:${mIdx}:${key}`);
            }
        }
    }

    return { limitEnabled, visibleSlots, totalVideoTags };
}

/**
 * 清理指定消息中某个提示词（或整个消息）的历史图片
 * @param {object} message
 * @param {object} options
 * @param {string|null} [options.promptKey=null] 指定则仅清理该标签，null 则清理整楼层
 * @param {'all'|'keep_latest'} [options.mode='keep_latest']
 * @param {boolean} [options.includeLegacyMedia=false] 是否一并清理该消息底部 extra.media
 * @param {number|null} [options.cutoffMs=null] 时间阈值（毫秒时间戳）
 * @param {'all'|'older'|'recent'} [options.timeFilter='all'] 'all'=不限时间, 'older'=清理早于 cutoffMs 的旧图, 'recent'=清理晚于或等于 cutoffMs 的近期图
 * @param {boolean} [options.dryRun=false] 仅统计命中数量而不实际修改 message
 * @returns {{ removedUrls: string[], removedCount: number }}
 */
export function pruneMessageImages(message, options = {}) {
    const {
        promptKey = null,
        mode = 'keep_latest',
        includeLegacyMedia = false,
        cutoffMs = null,
        timeFilter = 'all',
        dryRun = false,
    } = options;
    const removedUrls = [];

    const matchesTimeRule = (item, msg) => {
        if (timeFilter === 'all' || typeof cutoffMs !== 'number' || !Number.isFinite(cutoffMs)) {
            return true;
        }
        const ts = extractImageTimestamp(item, msg);
        if (timeFilter === 'older') {
            // 未知时间戳（ts === 0）默认视为旧图
            return ts === 0 || ts < cutoffMs;
        }
        if (timeFilter === 'recent') {
            return ts >= cutoffMs;
        }
        return true;
    };

    const map = message?.extra?.st_comfy_history;
    if (map && typeof map === 'object') {
        const keys = promptKey ? (map[promptKey] ? [promptKey] : []) : Object.keys(map);
        for (const k of keys) {
            const items = map[k]?.items;
            if (!Array.isArray(items) || items.length === 0) continue;

            if (mode === 'all') {
                const kept = [];
                for (const it of items) {
                    if (matchesTimeRule(it, message)) {
                        if (it?.url) removedUrls.push(it.url);
                    } else {
                        kept.push(it);
                    }
                }
                if (!dryRun) {
                    if (kept.length === 0) {
                        delete map[k];
                    } else {
                        map[k].items = kept;
                    }
                }
            } else if (mode === 'keep_latest' && items.length > 1) {
                const lastIdx = items.length - 1;
                const kept = [];
                for (let i = 0; i < items.length; i++) {
                    const it = items[i];
                    if (i < lastIdx && matchesTimeRule(it, message)) {
                        if (it?.url) removedUrls.push(it.url);
                    } else {
                        kept.push(it);
                    }
                }
                if (!dryRun) {
                    map[k].items = kept;
                }
            }
        }
    }

    if (includeLegacyMedia && !promptKey && message?.extra) {
        if (Array.isArray(message.extra.media) && message.extra.media.length > 0) {
            if (mode === 'all') {
                const keptMedia = [];
                for (const m of message.extra.media) {
                    if (matchesTimeRule(m, message)) {
                        if (m?.url) removedUrls.push(m.url);
                    } else {
                        keptMedia.push(m);
                    }
                }
                if (!dryRun) {
                    message.extra.media = keptMedia;
                    if (keptMedia.length === 0) {
                        delete message.extra.media_index;
                        delete message.extra.image;
                    } else {
                        message.extra.media_index = keptMedia.length - 1;
                        message.extra.image = keptMedia[keptMedia.length - 1]?.url;
                    }
                }
            } else if (mode === 'keep_latest' && message.extra.media.length > 1) {
                const lastIndexByGroup = new Map();
                message.extra.media.forEach((m, idx) => {
                    const groupKey = cleanPromptText(m?.title || `__idx_${idx}`);
                    lastIndexByGroup.set(groupKey, idx);
                });
                const keepIndices = new Set(lastIndexByGroup.values());
                const keptList = [];
                message.extra.media.forEach((m, idx) => {
                    if (keepIndices.has(idx) || !matchesTimeRule(m, message)) {
                        keptList.push(m);
                    } else if (m?.url) {
                        removedUrls.push(m.url);
                    }
                });
                if (!dryRun) {
                    message.extra.media = keptList;
                    if (keptList.length > 0) {
                        message.extra.media_index = keptList.length - 1;
                        message.extra.image = keptList[keptList.length - 1]?.url;
                    } else {
                        delete message.extra.media_index;
                        delete message.extra.image;
                    }
                }
            }
        }
    }

    return {
        removedUrls: Array.from(new Set(removedUrls)),
        removedCount: removedUrls.length,
    };
}

/**
 * 统计整段聊天数组中插件生成的图片数量与可清理旧图数量
 * @param {Array<object>} chatList
 * @param {boolean} [includeLegacyMedia=false]
 */
export function summarizeChatImages(chatList = [], includeLegacyMedia = false) {
    let messageCount = 0;
    let promptGroups = 0;
    let totalImages = 0;
    let oldImages = 0;
    let legacyMediaCount = 0;

    for (const msg of chatList) {
        if (!msg || typeof msg !== 'object') continue;
        let msgHasImages = false;
        const map = msg?.extra?.st_comfy_history;
        if (map && typeof map === 'object') {
            for (const bucket of Object.values(map)) {
                const len = Array.isArray(bucket?.items) ? bucket.items.length : 0;
                if (len > 0) {
                    msgHasImages = true;
                    promptGroups += 1;
                    totalImages += len;
                    if (len > 1) oldImages += len - 1;
                }
            }
        }

        const mediaLen = Array.isArray(msg?.extra?.media) ? msg.extra.media.length : 0;
        if (mediaLen > 0) {
            legacyMediaCount += mediaLen;
            if (includeLegacyMedia) {
                msgHasImages = true;
                totalImages += mediaLen;
                if (mediaLen > 1) oldImages += mediaLen - 1;
            }
        }

        if (msgHasImages) messageCount += 1;
    }

    return {
        messageCount,
        promptGroups,
        totalImages,
        oldImages,
        legacyMediaCount,
    };
}

/**
 * 确保消息对象具备 extra.st_comfy_video_history 结构（与图片历史完全隔离）
 * @param {object} message
 * @returns {Record<string, { prompt: string, items: Array<object> }>}
 */
export function ensureMessageVideoHistoryMap(message) {
    if (!message || typeof message !== 'object') return {};
    if (!message.extra || typeof message.extra !== 'object') {
        message.extra = {};
    }
    if (!message.extra.st_comfy_video_history || typeof message.extra.st_comfy_video_history !== 'object') {
        message.extra.st_comfy_video_history = {};
    }
    return message.extra.st_comfy_video_history;
}

/**
 * 将新生成的视频追加到对应卡片核心提示词的视频历史末尾
 * @param {object} message
 * @param {string} corePrompt 所属卡片的图片核心提示词（若为空则退化为视频提示词）
 * @param {Array<{ url: string, videoPrompt?: string, sourceImageUrl?: string, format?: string, mediaType?: string, seed?: number|null, size?: string, frameCount?: number|null, fps?: number|null, durationMs?: number|null }>} entries
 */
export function appendVideoHistoryEntries(message, corePrompt, entries) {
    const key = computePromptKey(corePrompt);
    const map = ensureMessageVideoHistoryMap(message);
    if (!map[key] || !Array.isArray(map[key].items)) {
        map[key] = {
            prompt: cleanPromptText(corePrompt),
            items: [],
        };
    }

    const now = Date.now();
    for (const entry of entries) {
        if (!entry?.url) continue;
        const durNum = Number(entry.durationMs);
        map[key].items.push({
            url: entry.url,
            createdAt: entry.createdAt || now,
            videoPrompt: entry.videoPrompt || '',
            sourceImageUrl: entry.sourceImageUrl || '',
            format: entry.format || 'mp4',
            mediaType: entry.mediaType || 'video',
            seed: entry.seed ?? null,
            size: entry.size || '',
            frameCount: entry.frameCount ?? null,
            fps: entry.fps ?? null,
            durationMs: entry.durationMs !== null && entry.durationMs !== undefined && Number.isFinite(durNum) && durNum >= 0
                ? Math.round(durNum)
                : null,
        });
    }
    return {
        key,
        bucket: map[key],
        latest: map[key].items[map[key].items.length - 1] || null,
    };
}

/**
 * 读取指定卡片的图生视频历史记录
 * @param {object|null} message
 * @param {string} corePrompt
 * @param {Array<object>} [chatList=[]]
 */
export function getVideoHistory(message, corePrompt, chatList = []) {
    const key = computePromptKey(corePrompt);
    const localItems = message?.extra?.st_comfy_video_history?.[key]?.items;
    if (Array.isArray(localItems) && localItems.length > 0) {
        return {
            key,
            items: localItems,
            latest: localItems[localItems.length - 1] || null,
            fromCurrentMessage: true,
        };
    }

    if (Array.isArray(chatList)) {
        for (let i = chatList.length - 1; i >= 0; i--) {
            const m = chatList[i];
            const items = m?.extra?.st_comfy_video_history?.[key]?.items;
            if (Array.isArray(items) && items.length > 0) {
                return {
                    key,
                    items,
                    latest: items[items.length - 1] || null,
                    fromCurrentMessage: false,
                };
            }
        }
    }

    return { key, items: [], latest: null, fromCurrentMessage: true };
}

/**
 * 将指定索引的视频设为当前展示视频
 */
export function setActiveVideoHistoryItem(message, promptKey, index) {
    const items = message?.extra?.st_comfy_video_history?.[promptKey]?.items;
    if (!Array.isArray(items) || index < 0 || index >= items.length) return false;
    if (index === items.length - 1) return true;
    const [picked] = items.splice(index, 1);
    items.push(picked);
    return true;
}

/**
 * 删除单条历史视频，并返回待从磁盘清理的 URL 列表
 */
export function removeVideoHistoryAt(message, promptKey, index) {
    const map = message?.extra?.st_comfy_video_history;
    const items = map?.[promptKey]?.items;
    if (!Array.isArray(items) || index < 0 || index >= items.length) return [];
    const [removed] = items.splice(index, 1);
    if (items.length === 0) {
        delete map[promptKey];
    }
    return removed?.url ? [removed.url] : [];
}
