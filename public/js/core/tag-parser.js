/**
 * 标签包裹提示词捕捉器
 * 负责从 AI 角色扮演输出文本中识别用户配置的标签包裹内容，并进行清洗与词缀拼接。
 */

import { t as tr } from '../i18n.js';
import { maskMarkdownCode } from './markdown-code-ranges.js';

/** 内置常用包裹标签预设 */
export const TAG_PRESETS = {
    xml_image: {
        get label() { return tr("<image>...</image>（默认推荐）", "<image>...</image> (recommended)"); },
        mode: 'tag_pair',
        startTag: '<image>',
        endTag: '</image>',
    },
    xml_img_prompt: {
        label: '<img_prompt>...</img_prompt>',
        mode: 'tag_pair',
        startTag: '<img_prompt>',
        endTag: '</img_prompt>',
    },
    xml_pic: {
        label: '<pic>...</pic>',
        mode: 'tag_pair',
        startTag: '<pic>',
        endTag: '</pic>',
    },
    bb_image: {
        label: '[image]...[/image]',
        mode: 'tag_pair',
        startTag: '[image]',
        endTag: '[/image]',
    },
    bb_img: {
        label: '[img]...[/img]',
        mode: 'tag_pair',
        startTag: '[img]',
        endTag: '[/img]',
    },
    mustache_pic: {
        label: '{{pic:...}}',
        mode: 'tag_pair',
        startTag: '{{pic:',
        endTag: '}}',
    },
    codeblock_image: {
        label: '```image ... ```',
        mode: 'tag_pair',
        startTag: '```image',
        endTag: '```',
    },
    custom: {
        get label() { return tr("自定义起止标签 / 正则表达式", "Custom tags / regex"); },
        mode: 'tag_pair',
        startTag: '<image>',
        endTag: '</image>',
    },
};

export function normalizeMediaCapture(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const config = {};
    if (value.mode === 'tag_pair' || value.mode === 'regex') config.mode = value.mode;
    for (const field of ['startTag', 'endTag', 'mediaStartTag', 'mediaEndTag', 'videoStartTag', 'videoEndTag', 'regexPattern', 'regexFlags']) {
        if (typeof value[field] === 'string') config[field] = value[field].trim();
    }
    if (typeof value.caseSensitive === 'boolean') config.caseSensitive = value.caseSensitive;
    return Object.keys(config).length ? config : undefined;
}

/**
 * 转义正则表达式特殊字符
 * @param {string} str
 * @returns {string}
 */
export function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 清洗提取出的提示词文本（去除首尾空白、折叠多余换行为单行逗号分隔）
 * 注意：保留供 history-store.computePromptKey 计算稳定哈希键，确保旧聊天历史 100% 兼容不丢失。
 * @param {string} raw
 * @returns {string}
 */
export function cleanPromptText(raw) {
    if (typeof raw !== 'string') return '';
    return raw
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map(line => line.trim().replace(/,+$/g, '').trim())
        .filter(Boolean)
        .join(', ')
        .replace(/,\s*,+/g, ', ')
        .trim();
}

/**
 * 保留原始换行的提示词清洗函数：
 * 统一 \r\n -> \n，去掉每行首尾多余空格、首尾空行，并把 3 个及以上连续空行折叠为 1 个空行，
 * 完整保留 AI 输出的段落结构、BREAK 分段与多角色分行排版。
 * @param {string} raw
 * @returns {string}
 */
export function preservePromptLines(raw) {
    if (typeof raw !== 'string') return '';
    const normalized = raw
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map(line => line.trim())
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    return normalized;
}

/**
 * 判断片段末尾是否已以自然标点或换行分隔词结束（拼接时避免强行补逗号）
 * @param {string} text
 * @returns {boolean}
 */
function endsWithNaturalSeparator(text) {
    return /[.。!！?？;；:：,\n]\s*$/.test(text) || /\bBREAK\s*$/i.test(text);
}

/**
 * 智能拼接多个提示词片段（用于前后缀+标签内，或多正面/多负面节点合并）：
 * - 全单行时用 ", " 拼接并去除冗余逗号；
 * - 任一片段含换行时保留所有内部换行，片段间用 ",\n"（若前段已以句号/BREAK等结尾则直接 "\n"）衔接。
 * @param {Array<string>} rawParts
 * @param {{ deduplicate?: boolean }} [options={}]
 * @returns {string}
 */
export function mergePromptSegments(rawParts = [], options = {}) {
    const deduplicate = Boolean(options.deduplicate);
    const cleaned = [];
    const seen = new Set();

    for (const raw of rawParts) {
        if (typeof raw !== 'string') continue;
        const multiline = preservePromptLines(raw);
        if (!multiline) continue;
        // 若单行片段首尾带有多余逗号则修整，多行片段保留其行内格式仅去除整体首尾孤立逗号
        const trimmed = multiline.replace(/^,+|,+$/g, '').trim();
        if (!trimmed) continue;
        if (deduplicate) {
            const dedupKey = cleanPromptText(trimmed);
            if (!dedupKey || seen.has(dedupKey)) continue;
            seen.add(dedupKey);
        }
        cleaned.push(trimmed);
    }

    if (cleaned.length === 0) return '';
    if (cleaned.length === 1) return cleaned[0];

    const hasMultiline = cleaned.some(p => p.includes('\n'));
    if (!hasMultiline) {
        return cleaned.join(', ');
    }

    let out = cleaned[0];
    for (let i = 1; i < cleaned.length; i++) {
        const sep = endsWithNaturalSeparator(out) ? '\n' : ',\n';
        out += `${sep}${cleaned[i]}`;
    }
    return out;
}

/**
 * 拼接正向固定前缀、AI 捕捉提示词与固定后缀，自动处理逗号分隔并完整保留换行
 * @param {string} corePrompt AI 输出的核心提示词
 * @param {string} [prefix=''] 固定正向前缀（如画质起手词）
 * @param {string} [suffix=''] 固定正向后缀（如画风/镜头词）
 * @returns {string}
 */
export function composePositivePrompt(corePrompt, prefix = '', suffix = '') {
    return mergePromptSegments([prefix, corePrompt, suffix], { deduplicate: false });
}

/**
 * 规范化“捕捉替换词”规则列表
 * @param {Array<object>} rules
 * @returns {Array<{ id: string, enabled: boolean, find: string, replace: string, isRegex: boolean, matchCase: boolean, wholeWord: boolean }>}
 */
export function normalizeReplacementRules(rules) {
    if (!Array.isArray(rules)) return [];
    return rules
        .filter(r => r && typeof r === 'object')
        .map((r, idx) => ({
            id: String(r.id || `rule_${idx}`),
            enabled: r.enabled !== false,
            find: typeof r.find === 'string' ? r.find : String(r.find ?? ''),
            replace: typeof r.replace === 'string' ? r.replace : String(r.replace ?? ''),
            isRegex: Boolean(r.isRegex),
            matchCase: Boolean(r.matchCase),
            wholeWord: Boolean(r.wholeWord),
        }));
}

/**
 * 清理替换后可能出现的多余逗号与水平多余空格（完整保留原始换行）
 * @param {string} text
 * @returns {string}
 */
function tidyReplacedPromptText(text) {
    const normalized = String(text || '').replace(/\r\n?/g, '\n');
    const cleanedLines = normalized.split('\n').map(line =>
        line
            .replace(/,\s*(?:,\s*)+/g, ', ')
            .replace(/^[ \t]*,[ \t]*/g, '')
            .replace(/[ \t]{2,}/g, ' ')
            .trim(),
    );
    return cleanedLines
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/^\s*,\s*|\s*,\s*$/g, '')
        .trim();
}

/**
 * 对捕获到的标签提示词依次执行用户配置的替换规则（常用于把不想要的动作/画风词替换或过滤）
 * @param {string} promptText 原始捕获提示词
 * @param {Array<object>} [rules=[]] 替换规则数组
 * @returns {{ text: string, appliedCount: number, appliedRules: Array<{ find: string, replace: string, matches: number }> }}
 */
export function applyPromptReplacements(promptText, rules = []) {
    const original = typeof promptText === 'string' ? promptText : String(promptText ?? '');
    const normalizedRules = normalizeReplacementRules(rules);
    if (!original || normalizedRules.length === 0) {
        return { text: original, appliedCount: 0, appliedRules: [] };
    }

    let current = original;
    let appliedCount = 0;
    const appliedRules = [];

    for (const rule of normalizedRules) {
        if (!rule.enabled || !rule.find) continue;

        let re;
        try {
            const flags = rule.matchCase ? 'g' : 'gi';
            if (rule.isRegex) {
                re = new RegExp(rule.find, flags);
            } else {
                const escaped = escapeRegExp(rule.find);
                const startsWord = /^[a-zA-Z0-9_]/.test(rule.find);
                const endsWord = /[a-zA-Z0-9_]$/.test(rule.find);
                if (rule.wholeWord && startsWord && endsWord) {
                    re = new RegExp(`(?<![a-zA-Z0-9_])${escaped}(?![a-zA-Z0-9_])`, flags);
                } else {
                    re = new RegExp(escaped, flags);
                }
            }
        } catch {
            continue;
        }

        let ruleMatches = 0;
        current = current.replace(re, (...args) => {
            ruleMatches += 1;
            if (rule.isRegex) {
                // 支持 $1 / $2 等正则反向引用
                const fullMatch = args[0];
                const offset = args[args.length - 2];
                const srcStr = args[args.length - 1];
                const captures = args.slice(1, args.length - 2);
                return rule.replace.replace(/\$(\$|&|\d+)/g, (_, token) => {
                    if (token === '$') return '$';
                    if (token === '&') return fullMatch;
                    const idx = Number(token) - 1;
                    return idx >= 0 && idx < captures.length ? (captures[idx] ?? '') : '';
                });
            }
            return rule.replace;
        });

        if (ruleMatches > 0) {
            appliedCount += ruleMatches;
            appliedRules.push({ find: rule.find, replace: rule.replace, matches: ruleMatches });
        }
    }

    if (appliedCount > 0) {
        current = tidyReplacedPromptText(current);
    }

    return {
        text: current,
        appliedCount,
        appliedRules,
    };
}

/**
 * 根据用户配置构建用于捕捉标签的正则表达式
 * @param {object} config
 * @param {string} [config.mode='tag_pair'] 'tag_pair' 或 'regex'
 * @param {string} [config.startTag='<image>'] 开始标签
 * @param {string} [config.endTag='</image>'] 结束标签
 * @param {string} [config.regexPattern=''] 自定义正则表达式字符串
 * @param {string} [config.regexFlags='gis'] 正则标志
 * @param {boolean} [config.caseSensitive=false] 是否区分大小写（起止标签模式）
 * @returns {RegExp|null}
 */
export function buildTagRegExp(config = {}) {
    const mode = config.mode || 'tag_pair';

    if (mode === 'regex') {
        const pattern = (config.regexPattern || '').trim();
        if (!pattern) return null;
        let flags = (config.regexFlags || 'gis').replace(/[^gimsuy]/g, '');
        if (!flags.includes('g')) flags += 'g';
        return new RegExp(pattern, flags);
    }

    const startTag = config.startTag ?? '<image>';
    const endTag = config.endTag ?? '</image>';
    if (!startTag || !endTag) return null;

    const flags = config.caseSensitive ? 'gs' : 'gis';
    const pattern = `${escapeRegExp(startTag)}([\\s\\S]*?)${escapeRegExp(endTag)}`;
    return new RegExp(pattern, flags);
}

/**
 * 从消息文本中捕捉所有匹配的文生图标签包裹内容
 * @param {string} text 消息原文
 * @param {object} config 标签捕捉配置
 * @returns {Array<{ index: number, rawMatch: string, rawInner: string, prompt: string, startOffset: number, endOffset: number }>}
 */
export function parsePromptTags(text, config = {}, scan = text) {
    if (typeof text !== 'string' || !text.trim()) return [];

    let regex;
    try {
        regex = buildTagRegExp(config);
    } catch {
        return [];
    }
    if (!regex) return [];

    const matches = [];
    const customRegex = config.mode === 'regex';
    const openingTag = (config.mode || 'tag_pair') === 'tag_pair' ? config.startTag ?? '<image>' : '';
    const nestedOpener = openingTag ? new RegExp(escapeRegExp(openingTag), config.caseSensitive ? '' : 'i') : null;
    let match;
    let guard = 0;

    while ((match = regex.exec(scan)) !== null) {
        if (customRegex && ++guard > 200) break;
        // 避免零宽正则死循环
        if (match[0].length === 0) {
            regex.lastIndex += 1;
            continue;
        }

        const scannedInner = match[1] ?? match[0];
        if (customRegex && scan !== text && (match[0].includes('\0') || scannedInner.includes('\0'))) continue;
        const startOffset = match.index;
        const endOffset = startOffset + match[0].length;
        const rawMatch = text.slice(startOffset, endOffset);
        const nested = nestedOpener?.exec(scannedInner);
        if (nested) {
            regex.lastIndex = match.index + openingTag.length + nested.index;
            continue;
        }
        const rawInner = openingTag && scan !== text
            ? rawMatch.slice(openingTag.length, openingTag.length + scannedInner.length)
            : scannedInner;
        if (!cleanPromptText(rawInner)) continue;
        const prompt = preservePromptLines(rawInner);
        if (!prompt) continue;

        matches.push({
            index: matches.length,
            rawMatch,
            rawInner,
            prompt,
            startOffset,
            endOffset,
        });
    }

    return matches;
}

/**
 * 起止标签模式下，生成「另一种括号」的等价配置：<image></image> ↔ [image][/image]
 * 自定义正则模式或非括号标签返回 null（不做猜测）
 */
function alternateBracketTagConfig(config = {}) {
    if ((config.mode || 'tag_pair') !== 'tag_pair') return null;
    const s = String(config.startTag ?? '<image>');
    const e = String(config.endTag ?? '</image>');
    const swap = t => {
        const angle = /^<(\/?[\p{L}\p{N}_-]+)>$/u.exec(t);
        if (angle) return `[${angle[1]}]`;
        const square = /^\[(\/?[\p{L}\p{N}_-]+)\]$/u.exec(t);
        if (square) return `<${square[1]}>`;
        return null;
    };
    const as = swap(s);
    const ae = swap(e);
    return as && ae ? { ...config, startTag: as, endTag: ae } : null;
}

/**
 * 构建外层媒体大标签的正则表达式（例如 `<media>...</media>`）
 * @param {object} [config={}]
 * @returns {RegExp|null}
 */
export function buildMediaContainerRegExp(config = {}) {
    const startTag = config.mediaStartTag !== undefined ? String(config.mediaStartTag) : '<media>';
    const endTag = config.mediaEndTag !== undefined ? String(config.mediaEndTag) : '</media>';
    if (!startTag || !endTag) return null;
    const flags = config.caseSensitive ? 'gs' : 'gis';
    return new RegExp(`${escapeRegExp(startTag)}([\\s\\S]*?)${escapeRegExp(endTag)}`, flags);
}

/**
 * 构建内层视频标签的正则表达式（例如 `[video]...[/video]`）
 * @param {object} [config={}]
 * @returns {RegExp|null}
 */
export function buildVideoTagRegExp(config = {}) {
    const startTag = config.videoStartTag !== undefined ? String(config.videoStartTag) : '[video]';
    const endTag = config.videoEndTag !== undefined ? String(config.videoEndTag) : '[/video]';
    if (!startTag || !endTag) return null;
    const flags = config.caseSensitive ? 'gs' : 'gis';
    return new RegExp(`${escapeRegExp(startTag)}([\\s\\S]*?)${escapeRegExp(endTag)}`, flags);
}

function readFollowingVideo(text, config, scan = text) {
    const videoStart = config.videoStartTag ?? '[video]';
    const videoEnd = config.videoEndTag ?? '[/video]';
    if (!videoStart || !videoEnd) return null;
    const flags = config.caseSensitive ? '' : 'i';
    const opening = new RegExp(`^(\\s*)${escapeRegExp(videoStart)}`, flags).exec(scan);
    if (!opening) return null;
    const nextImage = (config.mode || 'tag_pair') === 'tag_pair' ? config.startTag ?? '<image>' : '';
    const altImage = alternateBracketTagConfig(config)?.startTag;
    const nextTags = [videoEnd, nextImage, altImage, config.mediaStartTag ?? '<media>', config.mediaEndTag ?? '</media>'].filter(Boolean);
    if (videoStart !== videoEnd) nextTags.push(videoStart);
    const body = text.slice(opening[0].length);
    const scannedBody = scan.slice(opening[0].length);
    const boundary = new RegExp(nextTags.map(escapeRegExp).join('|'), flags).exec(scannedBody);
    const closed = boundary && (config.caseSensitive ? boundary[0] === videoEnd : boundary[0].toLowerCase() === videoEnd.toLowerCase());
    const codeStart = scan === text ? -1 : scannedBody.indexOf('\0');
    const end = Math.min(boundary?.index ?? body.length, !closed && codeStart >= 0 ? codeStart : body.length);
    return {
        prompt: preservePromptLines(body.slice(0, end)),
        startOffset: opening[1].length,
        length: opening[0].length + end + (closed ? videoEnd.length : 0),
        incomplete: !closed,
    };
}

function promptSpan(kind, span, offset = 0) {
    return { kind, startOffset: offset + span.startOffset, endOffset: offset + span.endOffset };
}

function disjointPrompts(images, videos) {
    const ordered = [
        ...images.map(match => ({ kind: 'image', ...match })),
        ...videos.map(match => ({ kind: 'video', ...match })),
    ].sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);
    const matches = [];
    for (const item of ordered) {
        if (item.startOffset >= (matches.at(-1)?.endOffset || 0)) matches.push(item);
    }
    return matches;
}

// 复合包漏闭合或未使用外层时，合并相邻的完整画面和视频提示词。
function recoverAdjacentMedia(text, scan, image, config) {
    const mediaStart = config.mediaStartTag ?? '<media>';
    const mediaEnd = config.mediaEndTag ?? '</media>';
    const flags = config.caseSensitive ? '' : 'i';
    const opener = mediaStart && mediaEnd
        ? new RegExp(`${escapeRegExp(mediaStart)}\\s*$`, flags).exec(scan.slice(0, image.startOffset))
        : null;
    if (!opener && config.legacyCardSlots) return null;
    const video = readFollowingVideo(text.slice(image.endOffset), config, scan.slice(image.endOffset));
    if (!opener && !video) return null;
    const startOffset = opener?.index ?? image.startOffset;
    const endOffset = image.endOffset + (video?.length || 0);
    const videoPrompt = video?.prompt || '';
    return {
        ...image,
        kind: 'media_bundle',
        hasVideo: Boolean(videoPrompt),
        videoPrompt,
        videoIncomplete: video?.incomplete || false,
        promptSpans: [promptSpan('image', image), ...(video ? [{
            kind: 'video', startOffset: image.endOffset + video.startOffset, endOffset,
        }] : [])],
        ...(opener ? { container: { innerStartOffset: startOffset + mediaStart.length, innerEndOffset: endOffset } } : {}),
        rawMatch: text.slice(startOffset, endOffset),
        rawInner: text.slice(opener ? startOffset + mediaStart.length : startOffset, endOffset),
        startOffset,
        endOffset,
    };
}

function splitMediaChain(card, children, text, firstExtraSlot) {
    // 旧卡槽记录的是媒体包里的第一张图和第一段视频。仅将明确以图→视频→图开头的包展开。
    if (children[0]?.kind !== 'image' || children[1]?.kind !== 'video' ||
        children[1].incomplete || children[2]?.kind !== 'image') return null;
    const items = [];
    const offset = card.container.innerStartOffset;
    for (let i = 0; i < children.length; i++) {
        const child = children[i];
        const image = child.kind === 'image' ? child : null;
        const video = !image ? child : children[i + 1]?.kind === 'video' ? children[++i] : null;
        const startOffset = items.length ? offset + child.startOffset : card.startOffset;
        const endOffset = i + 1 < children.length ? offset + children[i + 1].startOffset : card.endOffset;
        items.push({
            index: items.length ? firstExtraSlot + items.length - 1 : card.index,
            kind: 'media_bundle',
            hasVideo: Boolean(video?.prompt),
            prompt: image?.prompt || '',
            videoPrompt: video?.prompt || '',
            videoIncomplete: Boolean(video?.incomplete),
            promptSpans: [image, video].filter(Boolean).map(item => promptSpan(item.kind, item, offset)),
            container: card.container,
            rawMatch: text.slice(startOffset, endOffset),
            rawInner: text.slice(offset + child.startOffset, offset + (video || image).endOffset),
            startOffset,
            endOffset,
        });
    }
    return items;
}

function connectMediaFrames(cards, text, scan, config) {
    const alt = alternateBracketTagConfig(config);
    const openTags = [
        config.startTag ?? '<image>', alt?.startTag,
        config.videoStartTag ?? '[video]', config.mediaStartTag ?? '<media>', config.mediaEndTag ?? '</media>',
    ].filter(Boolean);
    const tagBoundary = new RegExp(openTags.map(escapeRegExp).join('|'), config.caseSensitive ? '' : 'i');
    for (let i = 1; i < cards.length; i++) {
        const source = cards[i - 1];
        const target = cards[i];
        if (!source.prompt || !source.hasVideo || source.videoIncomplete || !target.prompt) continue;
        const sameMedia = source.container && source.container === target.container;
        if (!sameMedia && (target.container || source.endOffset > (source.container?.innerEndOffset ?? source.endOffset))) continue;
        const motion = source.promptSpans.find(span => span.kind === 'video');
        const image = target.promptSpans.find(span => span.kind === 'image');
        if (!motion || !image || motion.endOffset > image.startOffset) continue;
        const gap = text.slice(motion.endOffset, image.startOffset);
        // 外层漏闭合时只接相邻标签。不跳过空的标签占位，防止接错后面的帧。
        if (sameMedia ? tagBoundary.test(scan.slice(motion.endOffset, image.startOffset)) : gap.trim()) continue;
        source.lastFrameSlot = target.index;
        source.mediaGroup ??= source.index;
        target.mediaGroup = source.mediaGroup;
    }
}

/** 流式输出时，未成卡的提示词暂不排进正文。调用方传入最后一张已解析卡片之后的文本。 */
export function streamingProsePrefix(tail, config = {}) {
    const scan = maskMarkdownCode(tail);
    const pairs = [];
    if (config.videoEnabled !== false) {
        pairs.push([config.mediaStartTag ?? '<media>', config.mediaEndTag ?? '</media>']);
        pairs.push([config.videoStartTag ?? '[video]', config.videoEndTag ?? '[/video]']);
    }
    if ((config.mode || 'tag_pair') === 'tag_pair') {
        pairs.push([config.startTag ?? '<image>', config.endTag ?? '</image>']);
        const alt = alternateBracketTagConfig(config);
        if (alt) pairs.push([alt.startTag, alt.endTag]);
    }
    const suffix = config.caseSensitive ? scan : scan.toLowerCase();
    let end = tail.length;
    for (const [open, close] of pairs) {
        if (!open || !close) continue;
        const flags = config.caseSensitive ? 'g' : 'gi';
        const starts = [...scan.matchAll(new RegExp(escapeRegExp(open), flags))];
        const last = starts.at(-1);
        if (last && !new RegExp(escapeRegExp(close), flags).test(scan.slice(last.index + open.length))) {
            end = Math.min(end, last.index);
        }
        const needle = config.caseSensitive ? open : open.toLowerCase();
        for (let length = Math.min(needle.length - 1, suffix.length); length >= 2; length--) {
            if (!suffix.endsWith(needle.slice(0, length))) continue;
            end = Math.min(end, tail.length - length);
            break;
        }
    }
    return tail.slice(0, end);
}

/**
 * 按原文顺序解析独立图片、独立视频和复合分镜。无外层时，图片与紧随其后的视频合并。
 * index 是与旧分镜存档相容的槽位 ID，不一定等于结果数组下标。lastFrameSlot 指向共用的下一张图；
 * mediaGroup 是有首尾帧衔接的一串分镜的首槽位。
 * promptSpans 保存原文中的子标签完整区间。container 保存外层标签之间的区间。
 *
 * @param {string} text
 * @param {object} [config={}]
 * @returns {Array<{ index: number, kind: 'image_only'|'media_bundle', hasVideo: boolean, rawMatch: string, rawInner: string, prompt: string, videoPrompt: string, videoIncomplete?: boolean, lastFrameSlot?: number, mediaGroup?: number, startOffset: number, endOffset: number, promptSpans: Array<{kind: 'image'|'video', startOffset: number, endOffset: number}>, container?: {innerStartOffset: number, innerEndOffset: number} }>}
 */
export function parseMediaAndPromptTags(text, config = {}) {
    if (typeof text !== 'string' || !text.trim()) return [];
    const scan = maskMarkdownCode(text);
    const cards = collectMediaCards(text, scan, config);
    if (scan === text || !cards.length) return cards;

    // 旧版也给代码示例分配了槽位。真实卡沿用原来锚定的编号，已生成的素材可继续按旧键回挂。
    function anchor(card) {
        const span = card.promptSpans.find(part => part.kind === (card.prompt ? 'image' : 'video'));
        return `${span.kind}:${span.startOffset}`;
    }
    const previous = collectMediaCards(text, text, config);
    const oldSlots = new Map(previous.map(card => [anchor(card), card.index]));
    let newSlot = previous.length;
    const slots = new Map(cards.map(card => [card.index, oldSlots.get(anchor(card)) ?? newSlot++]));
    for (const card of cards) {
        card.index = slots.get(card.index);
        if (card.lastFrameSlot != null) card.lastFrameSlot = slots.get(card.lastFrameSlot);
        if (card.mediaGroup != null) card.mediaGroup = slots.get(card.mediaGroup);
    }
    return cards;
}

function collectMediaCards(text, scan, config) {
    if (config.videoEnabled === false) {
        return parsePromptTags(text, config, scan).map((item, idx) => ({
            ...item,
            index: idx,
            kind: 'image_only',
            hasVideo: false,
            videoPrompt: '',
            promptSpans: [promptSpan('image', item)],
        }));
    }

    const combined = [];
    const containerRanges = [];
    const mediaChildren = new Map();

    const mediaRegex = buildMediaContainerRegExp(config);
    const videoConfig = {
        mode: 'tag_pair',
        startTag: config.videoStartTag ?? '[video]',
        endTag: config.videoEndTag ?? '[/video]',
        caseSensitive: config.caseSensitive,
    };
    const videoOpenerPattern = videoConfig.startTag ? new RegExp(escapeRegExp(videoConfig.startTag), config.caseSensitive ? '' : 'i') : null;

    // 1. 先扫描外层媒体大标签，提取内部的图像提示词 + 视频提示词
    if (mediaRegex) {
        const mediaStart = config.mediaStartTag ?? '<media>';
        const nestedOpener = new RegExp(escapeRegExp(mediaStart), config.caseSensitive ? '' : 'i');
        let m;
        let guard = 0;
        while ((m = mediaRegex.exec(scan)) !== null) {
            guard += 1;
            if (guard > 200) break;
            if (m[0].length === 0) {
                mediaRegex.lastIndex += 1;
                continue;
            }
            const startOffset = m.index;
            const endOffset = m.index + m[0].length;
            const scannedInner = m[1] ?? m[0];
            const innerStartOffset = startOffset + mediaStart.length;
            const rawInner = text.slice(innerStartOffset, innerStartOffset + scannedInner.length);
            // 上一包漏写闭合符时，让下一包独立成卡，避免前一包借走它的结束标签。
            const nested = nestedOpener.exec(scannedInner);
            if (nested) {
                mediaRegex.lastIndex = startOffset + mediaStart.length + nested.index;
                continue;
            }

            let innerImages = parsePromptTags(rawInner, config, scannedInner);
            // 模型常把图片标签写成和视频标签同风格的另一种括号（[image] ↔ <image>），配置的标签没命中时兜底
            const altCfg = innerImages.length ? null : alternateBracketTagConfig(config);
            if (altCfg) innerImages = parsePromptTags(rawInner, altCfg, scannedInner);
            const innerVideos = parsePromptTags(rawInner, videoConfig, scannedInner);
            const lastVideoEnd = innerVideos.at(-1)?.endOffset || 0;
            const videoOpener = videoOpenerPattern?.exec(scannedInner.slice(lastVideoEnd));
            const videoStartOffset = lastVideoEnd + (videoOpener?.index || 0);
            const partialVideo = videoOpener ? readFollowingVideo(rawInner.slice(videoStartOffset), config, scannedInner.slice(videoStartOffset)) : null;
            if (partialVideo) innerVideos.push({ ...partialVideo, startOffset: videoStartOffset, endOffset: videoStartOffset + partialVideo.length });
            const children = disjointPrompts(innerImages, innerVideos);
            const imagePrompt = children.find(item => item.kind === 'image')?.prompt || '';
            const video = children.find(item => item.kind === 'video');
            const videoPrompt = video?.prompt || '';

            if (!imagePrompt && !videoPrompt) continue;

            containerRanges.push({ start: startOffset, end: endOffset });
            const card = {
                index: 0,
                kind: 'media_bundle',
                hasVideo: Boolean(videoPrompt),
                rawMatch: text.slice(startOffset, endOffset),
                rawInner,
                prompt: imagePrompt,
                videoPrompt,
                videoIncomplete: Boolean(video?.incomplete),
                promptSpans: children.map(item => promptSpan(item.kind, item, innerStartOffset)),
                container: { innerStartOffset, innerEndOffset: innerStartOffset + rawInner.length },
                startOffset,
                endOffset,
            };
            combined.push(card);
            mediaChildren.set(card, children);
        }
    }

    // 2. 再扫描全文中的独立图片标签，自动剔除落在大标签区间内的内容防止重复生成两张卡
    let allImageMatches = parsePromptTags(text, config, scan);
    const inContainer = img => containerRanges.some(range => img.startOffset < range.end && img.endOffset > range.start);
    const outsideCount = allImageMatches.filter(img => !inContainer(img)).length;
    if (!outsideCount) {
        // 同上：全文没有配置风格的独立图片标签时，兼容另一种括号写法
        const altCfg = alternateBracketTagConfig(config);
        if (altCfg) allImageMatches = [...allImageMatches, ...parsePromptTags(text, altCfg, scan)];
    }
    for (const img of allImageMatches) {
        if (inContainer(img)) continue;
        combined.push(recoverAdjacentMedia(text, scan, img, config) || {
            ...img,
            kind: 'image_only',
            hasVideo: false,
            videoPrompt: '',
            promptSpans: [promptSpan('image', img)],
        });
    }

    // 独立视频卡片支持文生视频，已与画面合并的视频不会再次出卡。
    if (!config.legacyCardSlots) {
        const ranges = [...combined];
        for (const video of parsePromptTags(text, videoConfig, scan)) {
            if (ranges.some(card => video.startOffset < card.endOffset && video.endOffset > card.startOffset)) continue;
            combined.push({ ...video, kind: 'media_bundle', hasVideo: true, prompt: '', videoPrompt: video.prompt, promptSpans: [promptSpan('video', video)] });
        }
    }

    combined.sort((a, b) => a.startOffset - b.startOffset);
    let firstExtraSlot = combined.length;
    const cards = combined.flatMap((item, index) => {
        item.index = index;
        const children = mediaChildren.get(item);
        if (!children) return [item];
        const chain = splitMediaChain(item, children, text, firstExtraSlot);
        if (!chain) return [item];
        firstExtraSlot += chain.length - 1;
        return chain;
    });
    connectMediaFrames(cards, text, scan, config);
    return cards;
}

function resolveSlotLiveValue(slot, customTextValues = {}, workflowApiPrompt = null) {
    if (!slot) return '';
    if (Object.prototype.hasOwnProperty.call(customTextValues || {}, slot.slotId)) {
        return typeof customTextValues[slot.slotId] === 'string' ? customTextValues[slot.slotId] : String(customTextValues[slot.slotId] ?? '');
    }
    const wfVal = workflowApiPrompt?.[String(slot.nodeId)]?.inputs?.[slot.fieldName];
    if (typeof wfVal === 'string') return wfVal;
    return typeof slot.defaultValue === 'string' ? slot.defaultValue : '';
}

function isNegativeSlotMeta(slot) {
    if (!slot) return false;
    if (slot.role === 'negative') return true;
    const hint = `${slot.title || ''} ${slot.fieldName || ''} ${slot.label || ''}`.toLowerCase();
    return /\b(neg|negative|undesired)\b|负向|负面|反向/.test(hint);
}

/**
 * 一键拼装当前卡片/配置对应的“完整正面提示词”与“完整负面提示词”（供一键复制使用）
 * - 正面：固定前缀 + 标签内提示词（应用替换规则） + 固定后缀，若 ComfyUI 工作流存在多个非空正面分节点也会自动按序合并去重；
 * - 负面：NovelAI 取独立负面词；ComfyUI 自动按序收集并合并所有负向分节点（去重），解决多节点前后分写负面的复制痛点。
 *
 * @param {object} options
 * @param {string} [options.corePrompt=''] 标签内原始提示词
 * @param {'comfyui'|'novelai'} [options.engine='comfyui'] 当前生图引擎
 * @param {Array<object>} [options.promptReplacements=[]] 捕捉替换词规则
 * @param {string} [options.positivePrefix=''] 全局正向前缀
 * @param {string} [options.positiveSuffix=''] 全局正向后缀
 * @param {object} [options.novelai] NovelAI 配置对象
 * @param {Array<object>} [options.textSlotsMeta=[]] ComfyUI 文本框元数据
 * @param {string} [options.positiveSlotId=''] ComfyUI 主正向槽位 ID
 * @param {Record<string, string>} [options.customTextValues={}] ComfyUI 其余文本框当前值
 * @param {Record<string, any>|null} [options.workflowApiPrompt=null] ComfyUI 工作流 JSON
 * @param {(text: string) => string} [options.remapPositiveFn] 可选正向后处理（如参考图 Picture N 跳号重映射）
 * @returns {{
 *   positive: string,
 *   positiveSummary: string,
 *   negative: string,
 *   negativeSlotCount: number,
 *   negativeSummary: string,
 * }}
 */
export function assembleFullImagePrompts(options = {}) {
    const engine = options.engine === 'novelai' ? 'novelai' : 'comfyui';
    const rawCore = typeof options.corePrompt === 'string' ? options.corePrompt : '';
    const repl = applyPromptReplacements(rawCore, options.promptReplacements || []);
    const effectiveCore = preservePromptLines(repl.text);

    if (engine === 'novelai') {
        const nai = options.novelai || {};
        const useGlobal = Boolean(nai.useGlobalAffixes);
        const prefix = preservePromptLines(useGlobal ? options.positivePrefix || '' : nai.positivePrefix || '');
        const suffix = preservePromptLines(useGlobal ? options.positiveSuffix || '' : nai.positiveSuffix || '');

        const positive = composePositivePrompt(effectiveCore, prefix, suffix);
        const posLabels = [prefix ? tr("前缀", "Prefix") : null, effectiveCore ? tr("标签内", "Tagged prompt") : null, suffix ? tr("后缀", "Suffix") : null].filter(Boolean);
        const positiveSummary = posLabels.length > 0 ? tr(`NovelAI：${posLabels.join(' + ')}`, tr.format`NovelAI: ${posLabels.join(' + ')}`) : tr("NovelAI 正面", "NovelAI positive prompt");

        const negative = preservePromptLines(nai.negativePrompt || '');
        return {
            positive,
            positiveSummary,
            negative,
            negativeSlotCount: negative ? 1 : 0,
            negativeSummary: negative ? tr("NovelAI 负面提示词", "NovelAI negative prompt") : tr("当前未填写 NovelAI 负面提示词", "No NovelAI negative prompt set"),
        };
    }

    // ComfyUI 模式：主正面 = 前缀 + 标签内（经替换） + 后缀；再合并其他非空副正面分节点
    const prefix = preservePromptLines(options.positivePrefix || '');
    const suffix = preservePromptLines(options.positiveSuffix || '');
    let mainPositive = composePositivePrompt(effectiveCore, prefix, suffix);
    if (mainPositive && typeof options.remapPositiveFn === 'function') {
        try {
            mainPositive = options.remapPositiveFn(mainPositive) || mainPositive;
        } catch {
            // ignore remap failure
        }
    }

    const slots = Array.isArray(options.textSlotsMeta) ? options.textSlotsMeta : [];
    const customVals = options.customTextValues || {};
    const apiPrompt = options.workflowApiPrompt || null;
    const mainPosSlotId = String(options.positiveSlotId || '');

    const extraPosTexts = [];
    const negTexts = [];
    for (const slot of slots) {
        if (!slot?.slotId) continue;
        if (slot.slotId === mainPosSlotId) continue;
        const val = preservePromptLines(resolveSlotLiveValue(slot, customVals, apiPrompt));
        if (!val) continue;
        if (isNegativeSlotMeta(slot)) {
            negTexts.push(val);
        } else if (slot.role === 'positive') {
            extraPosTexts.push(val);
        }
    }

    const positive = mergePromptSegments([mainPositive, ...extraPosTexts], { deduplicate: true });
    const posLabels = [
        prefix ? tr("前缀", "Prefix") : null,
        effectiveCore ? tr("标签内", "Tagged prompt") : null,
        suffix ? tr("后缀", "Suffix") : null,
    ].filter(Boolean);
    const dedupExtraPosCount =
        extraPosTexts.length > 0
            ? extraPosTexts.filter(t => cleanPromptText(t) && cleanPromptText(t) !== cleanPromptText(mainPositive)).length
            : 0;
    if (dedupExtraPosCount > 0) {
        posLabels.push(tr(`${dedupExtraPosCount} 个副正面节点`, tr.format`${dedupExtraPosCount} extra positive nodes`));
    }
    const positiveSummary = posLabels.length > 0 ? posLabels.join(' + ') : tr("正面提示词", "Positive prompt");

    const uniqueNegList = [];
    const seenNeg = new Set();
    for (const t of negTexts) {
        const key = cleanPromptText(t);
        if (!key || seenNeg.has(key)) continue;
        seenNeg.add(key);
        uniqueNegList.push(t);
    }
    const negative = mergePromptSegments(uniqueNegList, { deduplicate: false });
    const negativeSlotCount = uniqueNegList.length;
    const negativeSummary =
        negativeSlotCount > 1
            ? tr(`已合并 ${negativeSlotCount} 个负向分节点`, tr.format`Merged ${negativeSlotCount} negative nodes`)
            : negativeSlotCount === 1
              ? tr("ComfyUI 负向提示词", "ComfyUI negative prompt")
              : tr("当前工作流未配置负向提示词", "No negative prompt configured in the current workflow");

    return {
        positive,
        positiveSummary,
        negative,
        negativeSlotCount,
        negativeSummary,
    };
}
