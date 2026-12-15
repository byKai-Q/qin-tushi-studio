/**
 * Qin图视工作室 —— RP 剧本分镜上下文装配与预设/角色卡 JSON 兼容转换纯逻辑引擎
 * 无 DOM 依赖，可直接在 Node.js 单元测试中校验。
 */

import { normalizeMediaCapture, parseMediaAndPromptTags } from './tag-parser.js';
import { GEMINI_EMPTY_CONVERSATION, groupGeminiMessages, isTopLevelSystemMessage, mapOpenAiConversationMessage } from './llm-messages.js';
import { normalizeSamplingValue } from './llm-sampling.js';
import { activateWorldInfo } from './world-info.js';
import { characterReferenceInstructions, normalizeCharacterReferences } from './storyboard-references.js';

/**
 * 展开预设条例与角色设定中的模板宏变量
 */
export function expandRpMacros(text, vars = {}) {
    let out = String(text ?? '');
    const map = {
        '{{char}}': vars.charName || '角色',
        '{{user}}': vars.userName || '导演',
        '{{persona}}': vars.userPersona || '',
        '{{image_start}}': vars.imageStart ?? '<image>',
        '{{image_end}}': vars.imageEnd ?? '</image>',
        '{{media_start}}': vars.mediaStart ?? '<media>',
        '{{media_end}}': vars.mediaEnd ?? '</media>',
        '{{video_start}}': vars.videoStart ?? '[video]',
        '{{video_end}}': vars.videoEnd ?? '[/video]',
    };
    for (const [token, val] of Object.entries(map)) {
        out = out.split(token).join(val);
    }
    return out;
}

/**
 * 将角色卡核心设定、外貌锚定与可扩展自定义字段栏拼装为结构化系统块
 */
function characterContextSections(character, vars) {
    if (!character) return [];
    const sections = [];
    const add = (label, content) => sections.push({ label, content: expandRpMacros(content, vars) });
    if (character.name) add('角色名称', `# 角色名称：${character.name}`);
    if (character.tagline) add('简介', `简介：${character.tagline}`);
    if (character.description) add('角色设定', `## 角色设定\n${character.description}`);
    if (character.personality) add('性格与语气', `## 性格与语气\n${character.personality}`);
    if (character.scenario) add('场景背景', `## 场景背景\n${character.scenario}`);
    if (character.visualPrompt) {
        add('固定视觉外貌', `## 角色固定视觉外貌特征（生成画面标签时请保持一致）\n${character.visualPrompt}`);
    }
    const referenceRules = characterReferenceInstructions(character.imageReferences);
    if (referenceRules) sections.push({ label: '生图参考图', content: referenceRules });
    if (Array.isArray(character.customFields) && character.customFields.length > 0) {
        const cfLines = character.customFields
            .filter(f => f && (f.key || f.value))
            .map(f => `- ${f.key || '补充设定'}：${f.value || ''}`);
        if (cfLines.length > 0) {
            add('自定义设定', `## 自定义设定栏\n${cfLines.join('\n')}`);
        }
    }
    if (vars.userPersona) {
        add('用户人设', `## 对话对象（${vars.userName || '导演'}）设定\n${vars.userPersona}`);
    }
    return sections;
}

export function buildCharacterContextBlock(character, vars = {}) {
    return characterContextSections(character, vars).map(({ content }) => content).join('\n\n').trim();
}

export function normalizeHistoryPromptLimit(value) {
    if (value == null || (typeof value === 'string' && !value.trim()) || !['string', 'number'].includes(typeof value)) return null;
    const numeric = Number(value);
    return Number.isFinite(numeric) ? Math.max(0, Math.min(9999, Math.trunc(numeric))) : null;
}

export const MAX_RP_ENTRY_DEPTH = 20;

export function getRpCachePolicy(preset, sessionKey = '') {
    const preference = preset?.params?.cache_friendly;
    const cacheFriendly = preference === true;
    // 旧预设沿用原有条例位置，已保存的聊天仍可复用历史窗口。
    const stableHistory = cacheFriendly || (preference !== false && Boolean(sessionKey));
    return { cacheFriendly, stableHistory };
}

function orderRpContextRows(positioned, characterRow, retainedHistory, emptyHistoryRow) {
    const result = [...positioned.top, ...(positioned.wi_before || [])];
    if (characterRow) result.push(characterRow);
    result.push(...(positioned.wi_after || []), ...positioned.after_char);
    if (emptyHistoryRow) result.push(emptyHistoryRow);
    const atDepth = new Map();
    for (const entry of positioned.depth.slice().sort((a, b) => b.depth - a.depth)) {
        // 深度以保留的对话消息为基准，插入的条例不占一层。
        const index = Math.max(0, retainedHistory.length - entry.depth);
        if (!atDepth.has(index)) atDepth.set(index, []);
        atDepth.get(index).push(entry);
    }
    for (const [index, message] of retainedHistory.entries()) {
        result.push(...(atDepth.get(index) || []), message);
    }
    result.push(...(atDepth.get(retainedHistory.length) || []));
    result.push(...(positioned.tail || []));
    return result;
}

function withoutPromptSpans(text, start, end, spans) {
    let position = start;
    let result = '';
    for (const span of spans) {
        if (span.startOffset > position) result += text.slice(position, span.startOffset);
        position = Math.max(position, span.endOffset);
    }
    return result + text.slice(position, end);
}

function retainMediaChain(text, range, dropped) {
    const { startOffset, endOffset, container, spans } = range;
    const { innerStartOffset, innerEndOffset } = container;
    const open = text.slice(startOffset, innerStartOffset);
    const close = text.slice(innerEndOffset, endOffset);
    const excluded = new Set(dropped);
    let result = '';
    let position = innerStartOffset;
    let firstKind = '';
    let previousKind = '';
    for (const span of spans) {
        const skip = excluded.has(span);
        if (firstKind && (skip || firstKind === 'video' || span.kind === previousKind)) {
            result += close;
            firstKind = '';
        }
        result += text.slice(position, span.startOffset);
        position = span.endOffset;
        if (skip) continue;
        if (!firstKind) {
            firstKind = span.kind;
            result += open;
        }
        result += text.slice(span.startOffset, span.endOffset);
        previousKind = span.kind;
    }
    return result + text.slice(position, innerEndOffset) + (firstKind ? close : '');
}

function budgetHistoryMedia(message, config, remaining, totals) {
    const text = message.content;
    const useConfig = message.swipeTagConfigs?.[message.activeSwipe ?? 0] || config;
    const cards = parseMediaAndPromptTags(text, { ...useConfig, legacyCardSlots: false });
    // 一组首尾相接的卡片只占一个原文外壳。分组后统一剪标签，过场文字无须随分镜删掉。
    const ranges = [];
    for (const { startOffset, endOffset, container, promptSpans } of cards) {
        const group = ranges.at(-1);
        if (container && group?.container === container) {
            group.endOffset = endOffset;
            group.spans.push(...promptSpans);
            group.chain = true;
        } else {
            ranges.push({ startOffset, endOffset, container, spans: [...promptSpans] });
        }
    }
    let end = text.length;
    const replacements = [];
    for (const range of ranges.reverse()) {
        const { startOffset, endOffset, container, spans } = range;
        const dropped = [];
        for (const span of spans.slice().reverse()) {
            const kind = span.kind;
            totals.available[kind]++;
            if (remaining[kind] === 0) {
                dropped.unshift(span);
            } else {
                if (remaining[kind] !== null) remaining[kind]--;
                totals.retained[kind]++;
                message[kind === 'image' ? 'imagePrompts' : 'videoPrompts']++;
            }
        }
        if (!dropped.length) continue;
        replacements.unshift(text.slice(endOffset, end));
        if (container && dropped.length === spans.length) {
            const residue = withoutPromptSpans(text, container.innerStartOffset, container.innerEndOffset, dropped);
            if (residue.trim()) replacements.unshift(residue);
        } else if (range.chain) {
            // 独立预算删掉共享帧后，把剩下的连续提示词分组，避免前一段视频误接后面的图。
            replacements.unshift(retainMediaChain(text, range, dropped));
        } else {
            replacements.unshift(withoutPromptSpans(text, startOffset, endOffset, dropped));
        }
        end = startOffset;
    }
    if (replacements.length) message.content = text.slice(0, end) + replacements.join('');
}

function normalizeHistoryBoundary(boundary) {
    if (!Number.isSafeInteger(boundary?.floor) || boundary.floor < 1) return null;
    const id = typeof boundary.id === 'string' ? boundary.id.slice(0, 160) : '';
    return { id, floor: boundary.floor };
}

export function normalizeRpHistoryWindow(value) {
    const start = normalizeHistoryBoundary(value?.start);
    const mediaThrough = normalizeHistoryBoundary(value?.mediaThrough);
    return start && mediaThrough ? { start, mediaThrough } : null;
}

function selectRpHistory(history, maxHistory, historyWindow) {
    if (!history.length) return { selected: history, historyWindow: null };
    const previous = normalizeRpHistoryWindow(historyWindow);
    const startBoundary = previous?.start;
    let start = startBoundary?.id ? history.findIndex(row => row.id === startBoundary.id) : -1;
    if (start < 0 && startBoundary) start = history.findIndex(row => row.floor >= startBoundary.floor);
    if (start < 0) start = 0;

    const excess = history.length - start - maxHistory;
    if (excess > 0) {
        const batch = Math.min(10, maxHistory - 1);
        start += Math.ceil(excess / batch) * batch;
    }
    const selected = history.slice(start);
    const lastCommitted = selected.findLast(row => row.kind === 'chat');
    const cutoff = previous?.mediaThrough;
    const matchingCutoff = cutoff?.id ? selected.find(row => row.id === cutoff.id) : null;
    const mediaThrough = excess > 0 || !cutoff
        ? normalizeHistoryBoundary(lastCommitted || selected[0])
        : normalizeHistoryBoundary(matchingCutoff || cutoff);
    return {
        selected,
        historyWindow: { start: normalizeHistoryBoundary(selected[0]), mediaThrough },
    };
}

function assembleRpContext({
    preset = null,
    character = null,
    chatMessages = [],
    userName = '导演',
    userPersona = '',
    tagConfig = {},
    legacyTagConfig,
    draft = '',
    worldBooks = [],
    random,
    sessionKey = '',
    historyWindow = null,
} = {}, preview = false) {
    const { cacheFriendly, stableHistory } = getRpCachePolicy(preset, sessionKey);
    const capture = { ...tagConfig, ...normalizeMediaCapture(preset?.mediaCapture) };
    const vars = {
        charName: character?.name || 'AI 角色',
        userName: userName || '导演',
        userPersona: userPersona || '',
        imageStart: capture.startTag ?? '<image>',
        imageEnd: capture.endTag ?? '</image>',
        mediaStart: capture.mediaStartTag ?? '<media>',
        mediaEnd: capture.mediaEndTag ?? '</media>',
        videoStart: capture.videoStartTag ?? '[video]',
        videoEnd: capture.videoEndTag ?? '[/video]',
    };

    const entries = Array.isArray(preset?.entries) ? preset.entries : [];
    const positioned = { top: [], after_char: [], depth: [] };
    for (const [entryIndex, entry] of entries.entries()) {
        const kind = entry?.position;
        if (!Object.hasOwn(positioned, kind)) continue;
        const enabled = entry.enabled !== false;
        const included = enabled && Boolean(String(entry.content || '').trim());
        if (!preview && !included) continue;
        positioned[kind].push({
            kind, label: entry.name || '预设条例', role: entry.role || 'system',
            content: expandRpMacros(entry.content, vars),
            entryId: entry.id, entryIndex, enabled, included,
            ...(kind === 'depth' ? {
                depth: Math.max(0, Math.trunc(Number(entry.depth) || 0)),
                ...(cacheFriendly ? { promptPlacement: 'conversation' } : {}),
            } : {}),
        });
    }

    const source = Array.isArray(chatMessages) ? chatMessages : [];
    const nextMessage = preview ? String(draft || '').trim() : '';
    // 发送与预览共用同一套世界书触发规则；预览时默认使用确定性抽样避免列表跳动。
    if (Array.isArray(worldBooks) && worldBooks.length) {
        const messages = source.filter(m => ['user', 'assistant'].includes(m?.role) && (!cacheFriendly || String(m.content || '').trim()));
        if (nextMessage) messages.push({ role: 'user', content: nextMessage });
        const wi = activateWorldInfo({
            books: worldBooks, messages, random, cacheFriendly,
            stableSampling: stableHistory || (preview && !random),
            sessionKey,
        });
        const toRow = (item, worldPosition) => {
            const title = [item.bookName, item.name].filter(Boolean).join(' · ');
            return {
                kind: 'worldinfo',
                label: title ? `世界书 · ${title}` : '世界书',
                role: item.role || 'system',
                content: expandRpMacros(item.content, vars),
                included: true,
                worldKey: JSON.stringify([item.bookId, item.entryId]),
                worldPosition,
                ...(item.placement === 'depth' ? { depth: item.depth } : {}),
            };
        };
        if (cacheFriendly) {
            positioned.wi_before = wi.before_char.filter(item => item.reason === 'constant').map(item => toRow(item, 'wi_before'));
            positioned.wi_after = wi.activated.filter(item => item.reason === 'constant' && item.placement !== 'before_char')
                .map(item => toRow(item, 'wi_after'));
            positioned.tail = wi.activated.filter(item => item.reason !== 'constant').map(item => ({
                ...toRow(item, 'tail'), promptPlacement: 'conversation',
            }));
        } else {
            positioned.wi_before = wi.before_char.map(item => toRow(item, 'wi_before'));
            positioned.wi_after = wi.after_char.map(item => toRow(item, 'wi_after'));
            positioned.depth.push(...wi.depth.map(item => toRow(item, 'depth')));
        }
    }

    const components = characterContextSections(character, vars);
    const charBlock = components.map(({ content }) => content).join('\n\n').trim();
    const characterRow = charBlock || preview ? {
        kind: 'character', label: character?.name || '角色卡', role: 'system', content: charBlock,
        included: Boolean(charBlock), components,
    } : null;

    const maxHistory = Math.max(2, Math.trunc(Number(preset?.params?.max_history_messages) || 30));
    const history = source.flatMap((message, index) => {
        const content = String(message?.content || '');
        if (!['user', 'assistant'].includes(message?.role) || !content.trim()) return [];
        return [{ kind: 'chat', label: message.role === 'user' ? '用户发言' : '角色回复', floor: index + 1,
            id: message.id, role: message.role, content, activeSwipe: message.activeSwipe, swipeTagConfigs: message.swipeTagConfigs,
            imagePrompts: 0, videoPrompts: 0 }];
    });
    if (nextMessage) {
        history.push({ kind: 'draft', label: '待发送草稿', role: 'user', content: nextMessage, floor: source.length + 1 });
    }
    const selection = stableHistory
        ? selectRpHistory(history, maxHistory, historyWindow)
        : { selected: history.slice(-maxHistory), historyWindow: null };
    const { selected } = selection;
    const remaining = {
        image: normalizeHistoryPromptLimit(preset?.params?.max_history_image_prompts),
        video: normalizeHistoryPromptLimit(preset?.params?.max_history_video_prompts),
    };
    const totals = { available: { image: 0, video: 0 }, retained: { image: 0, video: 0 } };
    if (preview || remaining.image !== null || remaining.video !== null) {
        // 窗口之间只追加新楼。正数预算在下一次批量裁剪时重新分配，0 仍会始终剥离对应标签。
        const newMessageBudget = { image: remaining.image === 0 ? 0 : null, video: remaining.video === 0 ? 0 : null };
        const mediaThroughFloor = selection.historyWindow?.mediaThrough.floor ?? Infinity;
        for (const message of selected.slice().reverse()) {
            if (message.role !== 'assistant') continue;
            const budget = message.floor > mediaThroughFloor ? newMessageBudget : remaining;
            budgetHistoryMedia(message, legacyTagConfig ?? capture, budget, totals);
        }
    }

    const retainedHistory = selected.filter(message => message.content.trim());
    const emptyHistoryRow = preview && !retainedHistory.some(message => message.kind === 'chat')
        ? { kind: 'history', label: '聊天记录', role: '', content: '', included: false } : null;
    return {
        rows: orderRpContextRows(positioned, characterRow, retainedHistory, emptyHistoryRow),
        historyWindow: selection.historyWindow,
        history: {
            messages: retainedHistory.filter(row => row.kind === 'chat').length,
            imagePrompts: totals.retained.image,
            videoPrompts: totals.retained.video,
            availableImagePrompts: totals.available.image,
            availableVideoPrompts: totals.available.video,
        },
    };
}

/** 将分镜预设、角色卡与受预算限制的历史组装成标准消息。 */
export function buildRpMessages(options = {}) {
    return buildRpRequest(options).messages;
}

export function buildRpRequest(options = {}) {
    const { rows, historyWindow } = assembleRpContext(options);
    const messages = rows.map(({ role, content, promptPlacement }) => ({
        role, content, ...(promptPlacement ? { promptPlacement } : {}),
    }));
    return { messages, historyWindow };
}

function estimateTextTokens(text) {
    let count = 0;
    const segments = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|\p{Extended_Pictographic}|[A-Za-z]+|[0-9]{1,3}|\s+|[^\s]/gu;
    for (const [segment] of text.matchAll(segments)) {
        if (segment === ' ') continue;
        if (/^[A-Za-z]/.test(segment)) count += Math.max(1, segment.length / 4);
        else if (/^\s/.test(segment)) count += Math.max(1, segment.length / 3);
        else count += /^\p{Extended_Pictographic}/u.test(segment) ? 2 : 1;
    }
    return Math.ceil(count);
}

function orderForProvider(rows, options) {
    return options.provider === 'gemini'
        ? [...rows.filter(row => isTopLevelSystemMessage(row, options)), ...rows.filter(row => !isTopLevelSystemMessage(row, options))]
        : rows;
}

export function buildStoryboardContextPreview(options = {}) {
    const { rows, history } = assembleRpContext(options, true);
    const provider = options.provider || 'openai_compat';
    const parts = [];
    const sectionsByRow = new Map();
    function addGroup(group, requestIndex, section) {
        for (const [index, row] of group.entries()) {
            const part = { ...previewRow(row), requestIndex, section, tokens: estimateTextTokens(row.content) + (index === 0 ? 3 : 1) };
            parts.push(part);
            sectionsByRow.set(row.sourceMessage || row, { ...withRowContent(part, row), included: true });
        }
    }
    const includedRows = rows.filter(row => row.included !== false);
    let orderedRows = rows;
    const providerOptions = { provider, cacheFriendly: options.preset?.params?.cache_friendly === true };
    if (provider === 'gemini') {
        const { system, conversation } = groupGeminiMessages(includedRows, providerOptions);
        orderedRows = orderForProvider(rows, providerOptions);
        if (system.length) addGroup(system, 1, 'system');
        const startAt = system.length ? 2 : 1;
        for (const [index, group] of conversation.entries()) addGroup(group.messages, startAt + index, 'conversation');
        if (!conversation.length) {
            const fallback = { kind: 'fallback', label: '继续对话', role: 'user', content: GEMINI_EMPTY_CONVERSATION };
            addGroup([fallback], startAt, 'conversation');
            orderedRows.push(fallback);
        }
    } else {
        for (const [index, row] of includedRows.entries()) {
            const outgoing = provider === 'openai_compat' ? mapOpenAiConversationMessage(row, providerOptions) : row;
            addGroup([outgoing === row ? row : { ...outgoing, sourceMessage: row }], index + 1);
        }
    }
    const sections = orderedRows.map(row => sectionsByRow.get(row) || withRowContent({
        ...previewRow(row), requestIndex: null, tokens: 0, included: false,
        section: provider === 'gemini' && row.role ? (isTopLevelSystemMessage(row, providerOptions) ? 'system' : 'conversation') : undefined,
    }, row));
    return {
        parts, sections, history, totalTokens: parts.reduce((sum, part) => sum + part.tokens, 0),
        maxOutputTokens: Number(options.preset?.params?.max_tokens) || 2048,
    };
}

function previewRow({ kind, label, role, depth, floor, imagePrompts = 0, videoPrompts = 0, promptPlacement, worldPosition, worldKey }) {
    return {
        kind, label, role, depth, floor, imagePrompts, videoPrompts,
        ...(promptPlacement ? { promptPlacement } : {}),
        ...(worldPosition ? { worldPosition, worldKey } : {}),
    };
}

function withRowContent(part, { entryId, entryIndex, enabled, content, components }) {
    return { ...part, entryId, entryIndex, enabled, content, ...(components ? {
        components: components.map(item => ({ ...item, tokens: estimateTextTokens(item.content) })),
    } : {}) };
}

function isCharacterAnchorBlock(row) {
    return Boolean(row && (row.kind === 'character' || row.worldPosition === 'wi_before' || row.worldPosition === 'wi_after'));
}

function movePlacements(neighbor, direction, history) {
    const top = { kind: 'top' };
    const afterCharacter = { kind: 'after_char' };
    if (isCharacterAnchorBlock(neighbor)) return [direction > 0 ? afterCharacter : top];

    // 优先沿用邻接条例的设置，或用聊天块的真实消息边界算深度。
    const historyIndex = history.indexOf(neighbor);
    const preferredDepth = historyIndex < 0 ? 0 : history.length - historyIndex - (direction > 0 ? 1 : 0);
    const nearHistory = preferredDepth <= MAX_RP_ENTRY_DEPTH ? { kind: 'depth', depth: preferredDepth } : afterCharacter;
    // 空历史或短历史中，多个不同的深度可能落在同一个可见位置。
    const depthSlots = Array.from({ length: MAX_RP_ENTRY_DEPTH + 1 }, (_, depth) => ({ kind: 'depth', depth }));
    return [
        neighbor.entryIndex != null ? { kind: neighbor.kind, depth: neighbor.depth } : nearHistory,
        afterCharacter, ...depthSlots, top,
    ];
}

/** 将自定义条例跨过相邻显示行，返回能在下次实际请求中产生相同顺序的预设条目。 */
export function moveStoryboardContextEntry(options, entryIndex, direction, sections = buildStoryboardContextPreview(options).sections) {
    const entries = options.preset?.entries;
    const from = sections.findIndex(row => row.entryIndex === entryIndex);
    if (from < 0 || !entries?.[entryIndex] || (direction !== -1 && direction !== 1)) return null;
    const current = sections[from];
    let to = from + direction;
    const neighbor = sections[to];
    if (!neighbor || neighbor.kind === 'fallback') return null;
    const providerOptions = { provider: options.provider, cacheFriendly: options.preset?.params?.cache_friendly === true };
    if (options.provider === 'gemini' && isTopLevelSystemMessage(current, providerOptions) !== isTopLevelSystemMessage(neighbor, providerOptions)) return null;
    if (neighbor.kind === 'chat') {
        while (sections[to + direction]?.kind === 'chat') to += direction;
    } else if (isCharacterAnchorBlock(neighbor)) {
        while (isCharacterAnchorBlock(sections[to + direction])) to += direction;
    }

    const desired = sections.slice();
    desired.splice(from, 1);
    desired.splice(to, 0, current);
    const fixedHistory = sections.filter(row => row.kind === 'chat' || row.kind === 'draft');
    const character = sections.find(row => row.kind === 'character');
    const emptyHistory = sections.find(row => row.kind === 'history');
    const fallback = sections.find(row => row.kind === 'fallback');
    const remaining = entries.map((entry, index) => ({ entry, index })).filter(item => item.index !== entryIndex);
    const rowsByIndex = new Map(sections.filter(row => row.entryIndex != null).map(row => [row.entryIndex, row]));
    const samePlacement = (row, placement) => row.entryIndex != null && row.kind === placement.kind && row.depth === placement.depth &&
        (options.provider !== 'gemini' || isTopLevelSystemMessage(row, providerOptions) === isTopLevelSystemMessage(current, providerOptions));
    const worldRows = sections.filter(row => row.worldPosition);

    for (const placement of movePlacements(sections[to], direction, fixedHistory)) {
        if (placement.depth > MAX_RP_ENTRY_DEPTH) continue;
        const next = desired.slice(to + 1).find(row => samePlacement(row, placement));
        const previous = next ? null : desired.slice(0, to).findLast(row => samePlacement(row, placement));
        const at = next ? remaining.findIndex(item => item.index === next.entryIndex)
            : previous ? remaining.findIndex(item => item.index === previous.entryIndex) + 1 : Math.min(entryIndex, remaining.length);
        const reordered = remaining.slice();
        reordered.splice(at, 0, { entry: entries[entryIndex], index: entryIndex });
        const placedRow = {
            ...current, ...placement, depth: placement.depth,
            promptPlacement: providerOptions.cacheFriendly && placement.kind === 'depth' ? 'conversation' : undefined,
        };
        const positioned = { top: [], after_char: [], depth: [], wi_before: [], wi_after: [], tail: [] };
        for (const row of worldRows) {
            if (row.worldPosition !== 'depth') positioned[row.worldPosition].push(row);
        }
        for (const { index } of reordered) {
            const row = index === entryIndex ? placedRow : rowsByIndex.get(index);
            if (row) positioned[row.kind].push(row);
        }
        for (const row of worldRows) {
            if (row.worldPosition === 'depth') positioned.depth.push(row);
        }
        const ordered = orderForProvider(orderRpContextRows(positioned, character, fixedHistory, emptyHistory), providerOptions);
        if (fallback) ordered.push(fallback);
        const matches = ordered.length === desired.length && ordered.every((row, index) => (row === placedRow ? current : row) === desired[index]);
        if (matches) {
            reordered[at].entry = {
                ...entries[entryIndex], position: placement.kind,
                ...(placement.kind === 'depth' ? { depth: placement.depth } : {}),
            };
            return reordered.map(item => item.entry);
        }
    }
    return null;
}

/**
 * 导入分镜预设 JSON：同时兼容 Qin 原生格式与 SillyTavern Chat Completion 预设 JSON
 */
export function normalizeImportedPresetJson(raw, fallbackName = '导入预设') {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('无效的预设 JSON 格式');
    }

    // 1. Qin 原生格式
    if (raw.format === 'qin-rp-preset' || Array.isArray(raw.entries)) {
        return {
            name: String(raw.name || fallbackName).trim(),
            description: String(raw.description || '').trim(),
            mediaCapture: normalizeMediaCapture(raw.mediaCapture),
            params: {
                temperature: normalizeSamplingValue(raw.params?.temperature, 0.85),
                top_p: normalizeSamplingValue(raw.params?.top_p, 0.92),
                max_tokens: Number(raw.params?.max_tokens ?? 2048),
                max_history_messages: Number(raw.params?.max_history_messages ?? 30),
                max_history_image_prompts: normalizeHistoryPromptLimit(raw.params?.max_history_image_prompts),
                max_history_video_prompts: normalizeHistoryPromptLimit(raw.params?.max_history_video_prompts),
                ...(typeof raw.params?.cache_friendly === 'boolean' ? { cache_friendly: raw.params.cache_friendly } : {}),
                stream: raw.params?.stream !== false,
            },
            entries: (raw.entries || []).map((e, i) => ({
                id: String(e.id || `entry_${i + 1}`),
                name: String(e.name || `条例 #${i + 1}`),
                role: ['system', 'user', 'assistant'].includes(e.role) ? e.role : 'system',
                enabled: e.enabled !== false,
                position: ['top', 'after_char', 'depth'].includes(e.position) ? e.position : 'top',
                depth: Number(e.depth) || 0,
                content: String(e.content || ''),
            })),
        };
    }

    // 2. 兼容 SillyTavern OpenAI/ChatCompletion Preset JSON（含 prompts[] 与 prompt_order[]）
    if (Array.isArray(raw.prompts)) {
        const enabledMap = new Map();
        const orderArr = Array.isArray(raw.prompt_order) ? raw.prompt_order : [];
        const activeOrder = orderArr.find(o => Array.isArray(o?.order))?.order || [];
        for (const item of activeOrder) {
            if (item?.identifier) enabledMap.set(item.identifier, item.enabled !== false);
        }

        const entries = raw.prompts
            .filter(p => p && !p.marker && String(p.content || '').trim())
            .map((p, idx) => {
                const isDepth = Number(p.injection_position) === 1;
                const enabled = enabledMap.has(p.identifier)
                    ? enabledMap.get(p.identifier)
                    : p.enabled !== false;
                return {
                    id: String(p.identifier || `st_p_${idx + 1}`),
                    name: String(p.name || p.identifier || `酒馆条例 #${idx + 1}`),
                    role: ['system', 'user', 'assistant'].includes(p.role) ? p.role : 'system',
                    enabled,
                    position: isDepth ? 'depth' : idx === 0 ? 'top' : 'after_char',
                    depth: isDepth ? Number(p.injection_depth) || 0 : 0,
                    content: String(p.content || ''),
                };
            });

        return {
            name: String(raw.name || fallbackName.replace(/\.json$/i, '')).trim(),
            description: '从 SillyTavern 预设 JSON 自动转换导入',
            params: {
                temperature: normalizeSamplingValue(raw.temperature, 0.85),
                top_p: normalizeSamplingValue(raw.top_p, 0.92),
                max_tokens: Number(raw.openai_max_tokens ?? raw.max_tokens ?? 2048),
                max_history_messages: 30,
                stream: raw.stream_openai !== false,
            },
            entries,
        };
    }

    throw new Error('未能识别预设结构：请导入 Qin 分镜预设 JSON 或 SillyTavern Chat Completion 预设 JSON');
}

/**
 * 导入角色卡 JSON：同时兼容 Qin 原生角色卡与 SillyTavern V1/V2 角色卡 JSON
 */
export function normalizeImportedCharacterJson(raw, fallbackName = '导入角色', workspaceId) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('无效的角色卡 JSON 格式');
    }

    const d = raw.data && typeof raw.data === 'object' ? raw.data : raw;
    const customFields = [];
    if (Array.isArray(d.customFields)) {
        for (const f of d.customFields) {
            if (f && (f.key || f.value)) customFields.push({ key: String(f.key || ''), value: String(f.value || '') });
        }
    } else {
        if (d.system_prompt) customFields.push({ key: '系统覆盖提示', value: String(d.system_prompt) });
        if (d.mes_example) customFields.push({ key: '对话示例', value: String(d.mes_example) });
        if (d.creator_notes) customFields.push({ key: '作者备注', value: String(d.creator_notes) });
    }

    return {
        name: String(d.name || raw.name || fallbackName).trim(),
        tagline: String(d.tagline || d.creator || '').trim(),
        avatarUrl: String(d.avatarUrl || '').trim(),
        description: String(d.description || ''),
        personality: String(d.personality || ''),
        scenario: String(d.scenario || ''),
        visualPrompt: String(d.visualPrompt || ''),
        imageReferences: normalizeCharacterReferences(d.imageReferences, workspaceId, { importing: true }),
        firstMessage: String(d.firstMessage || d.first_mes || ''),
        customFields,
    };
}
