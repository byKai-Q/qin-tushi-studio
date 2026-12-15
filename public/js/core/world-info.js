/**
 * 世界书（Lorebook / World Info）：数据归一化、SillyTavern 互通、关键词触发引擎。
 * 纯函数、无 DOM / Node 依赖，浏览器与服务端共用。
 *
 * 内部格式（format: 'qin-world-book'）：
 *   book  { id, name, description, global, scanDepth, budgetChars, caseSensitive, matchWholeWords, entries[], extra{} }
 *   entry { id, uid, name, keys[], secondaryKeys[], content, enabled, constant, selective, selectiveLogic,
 *           order, position, depth, role, probability, useProbability, scanDepth, caseSensitive, matchWholeWords, extra{} }
 * 未识别的 SillyTavern 字段原样放进 entry.extra / book.extra，导出时写回，不会丢。
 *
 * 触发规则与已知限制见 activateWorldInfo 注释。
 */

export const WORLD_BOOK_FORMAT = 'qin-world-book';
export const WORLD_INFO_DEFAULT_SCAN_DEPTH = 4;
export const WORLD_INFO_DEFAULT_BUDGET_CHARS = 6000;
export const WORLD_INFO_LIMITS = Object.freeze({
    entries: 1000, keysPerEntry: 50, keyLength: 200, nameLength: 200, contentLength: 50_000,
    bookNameLength: 120, descriptionLength: 2000, scanDepth: 100, depth: 100,
});

/** 与 SillyTavern 的 position 数值一一对应：0..6。 */
export const WORLD_INFO_POSITIONS = Object.freeze(['before_char', 'after_char', 'an_top', 'an_bottom', 'depth', 'em_top', 'em_bottom']);
export const WORLD_INFO_ROLES = Object.freeze(['system', 'user', 'assistant']);
/** SillyTavern selectiveLogic：0 AND_ANY，1 NOT_ALL，2 NOT_ANY，3 AND_ALL。 */
export const SELECTIVE_LOGIC = Object.freeze({ AND_ANY: 0, NOT_ALL: 1, NOT_ANY: 2, AND_ALL: 3 });
/** 作者注（an_*）在本工作室没有单独通道，按 depth 4 的 system 消息注入。 */
const AUTHOR_NOTE_DEPTH = 4;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const clampInt = (value, min, max, fallback) => {
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(min, Math.min(max, Math.trunc(number))) : fallback;
};
const text = (value, max) => String(value ?? '').slice(0, max);
const optionalBool = value => (value === true || value === false ? value : null);

function splitKeys(value) {
    const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
    const seen = new Set();
    const keys = [];
    for (const item of list) {
        const key = text(item, WORLD_INFO_LIMITS.keyLength).trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        keys.push(key);
        if (keys.length >= WORLD_INFO_LIMITS.keysPerEntry) break;
    }
    return keys;
}

// ---------------------------------------------------------------------------
// 条目归一化
// ---------------------------------------------------------------------------

/** 把任意“条目形态”的对象收敛成内部条目（所有导入路径最终都经过这里）。 */
function finalizeEntry(input, index) {
    const position = WORLD_INFO_POSITIONS.includes(input.position) ? input.position : 'before_char';
    const uid = Number.isFinite(Number(input.uid)) ? Math.trunc(Number(input.uid)) : index;
    return {
        id: text(input.id, 80).replace(/[^a-zA-Z0-9_-]/g, '') || `e${uid}`,
        uid,
        name: text(input.name, WORLD_INFO_LIMITS.nameLength),
        keys: splitKeys(input.keys),
        secondaryKeys: splitKeys(input.secondaryKeys),
        content: text(input.content, WORLD_INFO_LIMITS.contentLength),
        enabled: input.enabled !== false,
        constant: input.constant === true,
        selective: input.selective !== false,
        selectiveLogic: clampInt(input.selectiveLogic, 0, 3, 0),
        order: clampInt(input.order, -1_000_000, 1_000_000, 100),
        position,
        depth: clampInt(input.depth, 0, WORLD_INFO_LIMITS.depth, AUTHOR_NOTE_DEPTH),
        role: WORLD_INFO_ROLES.includes(input.role) ? input.role : 'system',
        probability: clampInt(input.probability, 0, 100, 100),
        useProbability: input.useProbability !== false,
        scanDepth: input.scanDepth == null ? null : clampInt(input.scanDepth, 0, WORLD_INFO_LIMITS.scanDepth, null),
        caseSensitive: optionalBool(input.caseSensitive),
        matchWholeWords: optionalBool(input.matchWholeWords),
        extra: isObject(input.extra) ? structuredCloneSafe(input.extra) : {},
    };
}

function structuredCloneSafe(value) {
    try { return JSON.parse(JSON.stringify(value)); } catch { return {}; }
}

const ST_ENTRY_MAPPED = new Set([
    'uid', 'key', 'keysecondary', 'comment', 'content', 'constant', 'selective', 'selectiveLogic', 'order', 'position',
    'disable', 'probability', 'useProbability', 'depth', 'role', 'scanDepth', 'caseSensitive', 'matchWholeWords',
]);

function fromStEntry(raw, index) {
    const extra = {};
    for (const [key, value] of Object.entries(raw)) if (!ST_ENTRY_MAPPED.has(key)) extra[key] = value;
    const position = Number.isInteger(Number(raw.position)) ? WORLD_INFO_POSITIONS[Number(raw.position)] : undefined;
    const roleIndex = raw.role == null ? 0 : Number(raw.role);
    return finalizeEntry({
        uid: raw.uid ?? index, keys: raw.key, secondaryKeys: raw.keysecondary, name: raw.comment, content: raw.content,
        constant: raw.constant, selective: raw.selective, selectiveLogic: raw.selectiveLogic, order: raw.order, position,
        enabled: raw.disable !== true, probability: raw.probability, useProbability: raw.useProbability, depth: raw.depth,
        role: WORLD_INFO_ROLES[roleIndex], scanDepth: raw.scanDepth, caseSensitive: raw.caseSensitive,
        matchWholeWords: raw.matchWholeWords, extra,
    }, index);
}

/** 角色卡 V2 的 character_book 条目。 */
function fromV2Entry(raw, index) {
    const ext = isObject(raw.extensions) ? raw.extensions : {};
    const positionIndex = Number.isInteger(Number(ext.position)) ? Number(ext.position) : null;
    const position = positionIndex != null ? WORLD_INFO_POSITIONS[positionIndex]
        : raw.position === 'after_char' ? 'after_char' : 'before_char';
    const extra = {};
    for (const [key, value] of Object.entries(raw)) {
        if (!['keys', 'secondary_keys', 'content', 'enabled', 'constant', 'selective', 'insertion_order', 'name', 'comment',
            'position', 'case_sensitive', 'id', 'extensions'].includes(key)) extra[`v2_${key}`] = value;
    }
    return finalizeEntry({
        uid: raw.id ?? index, keys: raw.keys, secondaryKeys: raw.secondary_keys, name: raw.name || raw.comment,
        content: raw.content, enabled: raw.enabled !== false, constant: raw.constant, selective: raw.selective ?? ext.selective,
        selectiveLogic: ext.selectiveLogic, order: raw.insertion_order ?? ext.order, position, depth: ext.depth,
        role: WORLD_INFO_ROLES[Number(ext.role) || 0], probability: ext.probability, useProbability: ext.useProbability,
        scanDepth: ext.scan_depth ?? ext.scanDepth, caseSensitive: raw.case_sensitive ?? ext.case_sensitive,
        matchWholeWords: ext.match_whole_words ?? ext.matchWholeWords, extra,
    }, index);
}

// ---------------------------------------------------------------------------
// 世界书归一化与导入
// ---------------------------------------------------------------------------

function uniqueEntryIds(entries) {
    const used = new Set();
    return entries.map((entry, index) => {
        let id = entry.id;
        for (let n = 1; used.has(id); n++) id = `${entry.id}_${n}`;
        used.add(id);
        return { ...entry, id, uid: Number.isFinite(entry.uid) ? entry.uid : index };
    });
}

function bookShell(source, entries, fallbackName) {
    const budget = Number(source.budgetChars);
    return {
        id: typeof source.id === 'string' ? source.id : '',
        format: WORLD_BOOK_FORMAT,
        version: 1,
        name: text(source.name || fallbackName, WORLD_INFO_LIMITS.bookNameLength).trim() || fallbackName,
        description: text(source.description, WORLD_INFO_LIMITS.descriptionLength),
        global: source.global === true,
        scanDepth: clampInt(source.scanDepth, 0, WORLD_INFO_LIMITS.scanDepth, WORLD_INFO_DEFAULT_SCAN_DEPTH),
        budgetChars: Number.isFinite(budget) ? clampInt(budget, 0, 1_000_000, WORLD_INFO_DEFAULT_BUDGET_CHARS) : WORLD_INFO_DEFAULT_BUDGET_CHARS,
        caseSensitive: source.caseSensitive === true,
        matchWholeWords: source.matchWholeWords === true,
        entries: uniqueEntryIds(entries.slice(0, WORLD_INFO_LIMITS.entries)),
        extra: isObject(source.extra) ? structuredCloneSafe(source.extra) : {},
        createdAt: Number(source.createdAt) || 0,
        updatedAt: Number(source.updatedAt) || 0,
    };
}

/** 已是内部格式的世界书（来自界面或服务端）：只做收敛与限幅。 */
export function normalizeWorldBook(raw, fallbackName = '未命名世界书') {
    if (!isObject(raw)) throw new Error('无效的世界书数据');
    const entries = (Array.isArray(raw.entries) ? raw.entries : []).filter(isObject).map((entry, index) => finalizeEntry(entry, index));
    return bookShell(raw, entries, fallbackName);
}

/**
 * 导入世界书 JSON，自动识别三种格式：
 *   1. Qin 原生（format: 'qin-world-book'）
 *   2. SillyTavern World Info（entries 为对象或数组，条目含 key / keysecondary / comment）
 *   3. 角色卡 V2 的 character_book（也接受整张角色卡，取 data.character_book 或 character_book）
 * 返回不带 id 的内部世界书（由服务端分配新 id，导入永远不会覆盖已有世界书）。
 */
export function normalizeImportedWorldBookJson(raw, fallbackName = '导入的世界书') {
    if (!isObject(raw)) throw new Error('无效的世界书 JSON 格式');
    if (raw.format === WORLD_BOOK_FORMAT) {
        const book = normalizeWorldBook(raw, fallbackName);
        return { ...book, id: '', createdAt: 0, updatedAt: 0 };
    }
    const embedded = raw.data?.character_book ?? raw.character_book;
    if (isObject(embedded) && !raw.entries) return normalizeImportedWorldBookJson(embedded, raw.name || raw.data?.name || fallbackName);

    const list = Array.isArray(raw.entries) ? raw.entries : isObject(raw.entries) ? Object.values(raw.entries) : null;
    if (!list) throw new Error('这不是世界书 JSON：缺少 entries');
    const items = list.filter(isObject);
    const isV2 = items.some(item => 'insertion_order' in item || 'secondary_keys' in item || isObject(item.extensions))
        && !items.some(item => 'key' in item || 'keysecondary' in item);
    const entries = items.map((item, index) => (isV2 ? fromV2Entry(item, index) : fromStEntry(item, index)));
    const extra = {};
    for (const [key, value] of Object.entries(raw)) {
        if (!['entries', 'name', 'description', 'scan_depth', 'token_budget', 'recursive_scanning', 'extensions'].includes(key)) extra[key] = value;
    }
    if (isV2) {
        if (raw.recursive_scanning != null) extra.v2_recursive_scanning = raw.recursive_scanning;
        if (raw.token_budget != null) extra.v2_token_budget = raw.token_budget;
        if (isObject(raw.extensions)) extra.v2_extensions = raw.extensions;
    }
    const book = bookShell({ name: raw.name, description: raw.description, scanDepth: raw.scan_depth, extra }, entries, fallbackName);
    return { ...book, id: '' };
}

// ---------------------------------------------------------------------------
// SillyTavern 导出
// ---------------------------------------------------------------------------

/** 导出为 SillyTavern 可直接导入的 World Info JSON（顶层 entries 为以序号为键的对象）。 */
export function worldBookToSillyTavern(book) {
    const entries = {};
    book.entries.forEach((entry, index) => {
        const uid = Number.isFinite(entry.uid) ? entry.uid : index;
        const roleIndex = Math.max(0, WORLD_INFO_ROLES.indexOf(entry.role));
        entries[String(uid)] = {
            // 常见默认值放在前面，extra 里保存的原始字段会覆盖它们，再由下面的映射字段为准。
            addMemo: true, excludeRecursion: false, preventRecursion: false, delayUntilRecursion: false,
            group: '', groupOverride: false, groupWeight: 100, vectorized: false, displayIndex: index,
            ...structuredCloneSafe(entry.extra || {}),
            uid,
            key: [...entry.keys],
            keysecondary: [...entry.secondaryKeys],
            comment: entry.name,
            content: entry.content,
            constant: entry.constant,
            selective: entry.selective,
            selectiveLogic: entry.selectiveLogic,
            order: entry.order,
            position: Math.max(0, WORLD_INFO_POSITIONS.indexOf(entry.position)),
            disable: !entry.enabled,
            probability: entry.probability,
            useProbability: entry.useProbability,
            depth: entry.depth,
            role: entry.position === 'depth' ? roleIndex : null,
            scanDepth: entry.scanDepth,
            caseSensitive: entry.caseSensitive,
            matchWholeWords: entry.matchWholeWords,
        };
    });
    return { ...structuredCloneSafe(book.extra || {}), name: book.name, description: book.description, entries };
}

/** 导出为 Qin 原生 JSON（可跨账号再导入）。 */
export function worldBookToQin(book) {
    return { ...structuredCloneSafe(book), id: undefined, createdAt: undefined, updatedAt: undefined };
}

// ---------------------------------------------------------------------------
// 触发引擎
// ---------------------------------------------------------------------------

const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 单个关键词是否出现在文本里。
 * - `/pattern/flags` 视为正则（无效或过长则视为不匹配）。
 * - 整词匹配只对不含空白的单词生效，边界按 ASCII 非单词字符判断（与酒馆一致，中日韩文本相邻不阻止匹配）。
 */
export function matchesKey(key, haystack, { caseSensitive = false, matchWholeWords = false } = {}) {
    const needle = String(key ?? '').trim();
    if (!needle || !haystack) return false;
    const regexForm = /^\/(.+)\/([a-z]*)$/s.exec(needle);
    if (regexForm && regexForm[1].length <= WORLD_INFO_LIMITS.keyLength) {
        try {
            const flags = regexForm[2].replace(/[gy]/g, '');
            return new RegExp(regexForm[1], flags).test(haystack);
        } catch { return false; }
    }
    if (matchWholeWords && !/\s/.test(needle)) {
        return new RegExp(`(?:^|\\W)${escapeRegex(needle)}(?:$|\\W)`, caseSensitive ? '' : 'i').test(haystack);
    }
    return caseSensitive ? haystack.includes(needle) : haystack.toLowerCase().includes(needle.toLowerCase());
}

/** 主关键词命中后，按 selectiveLogic 检查次关键词。 */
function secondaryPasses(entry, haystack, options) {
    if (!entry.selective || !entry.secondaryKeys.length) return true;
    const hits = entry.secondaryKeys.map(key => matchesKey(key, haystack, options));
    switch (entry.selectiveLogic) {
        case SELECTIVE_LOGIC.NOT_ALL: return !hits.every(Boolean);
        case SELECTIVE_LOGIC.NOT_ANY: return !hits.some(Boolean);
        case SELECTIVE_LOGIC.AND_ALL: return hits.every(Boolean);
        default: return hits.some(Boolean); // AND_ANY
    }
}

function messageText(message) {
    return typeof message === 'string' ? message : String(message?.content ?? '');
}

function stableProbability(sessionKey, bookId, entryId, text) {
    const input = JSON.stringify([sessionKey, bookId, entryId, text]);
    let hash = 2166136261;
    for (let index = 0; index < input.length; index++) hash = Math.imul(hash ^ input.charCodeAt(index), 16777619);
    return (hash >>> 0) / 4294967296;
}

/**
 * 根据最近的聊天消息，计算本次请求应注入哪些世界书条目。
 *
 * 规则：
 * - 条目被禁用、内容为空则跳过；constant 条目总是候选；其余需主关键词命中（任意一个），且次关键词满足 selectiveLogic。
 * - 扫描范围：条目 scanDepth，其次世界书 scanDepth，其次参数 scanDepth，最后 4 条最近消息。
 * - 大小写与整词：条目设置优先，其次世界书设置。
 * - 概率：probability < 100 且 useProbability 不为 false 时抽样（constant 条目同样受概率控制）。
 *   启用稳定抽样时按会话、条目及扫描内容确定结果，缓存优先模式也会优先给常驻条目分配预算。
 * - 预算：按 order 从高到低占用字符预算，遇到第一个放不下的条目就停止（与酒馆一致，低优先级被舍弃）；budgetChars 为 0 表示不限。
 *   未显式传入全局 budgetChars 时，按每本世界书各自的 book.budgetChars 计算（缺省为 WORLD_INFO_DEFAULT_BUDGET_CHARS）。
 * - 输出顺序：同一位置内按 order 升序，order 越大越靠近对话。
 * - 位置：before_char / after_char 注入角色设定前 / 后；depth 按 depth 与 role 插入聊天记录；an_top / an_bottom
 *   （作者注）和 em_*（示例消息）没有对应通道，分别按 depth 4 的 system 消息 / 角色设定前后处理。
 *
 * 已知限制（有意不做）：不支持递归扫描（条目内容再触发其他条目）、条目分组、sticky / cooldown / delay、向量匹配。
 *
 * @param {{ books: object[], messages: Array<string|{content:string}>, scanDepth?: number, budgetChars?: number, random?: () => number, cacheFriendly?: boolean, stableSampling?: boolean, sessionKey?: string }} options
 */
export function activateWorldInfo({
    books = [], messages = [], scanDepth, budgetChars, random = Math.random, cacheFriendly = false, stableSampling = cacheFriendly, sessionKey = '',
} = {}) {
    const recent = messages.map(messageText);
    const candidates = [];
    const stats = { overflow: 0, rolledOut: 0 };
    let sequence = 0;
    for (const book of books) {
        if (!book || !Array.isArray(book.entries)) continue;
        for (const entry of book.entries) {
            const order = sequence++;
            if (entry.enabled === false || !String(entry.content || '').trim()) continue;
            let reason = '';
            let haystack = '';
            if (entry.constant) {
                reason = 'constant';
            } else if (entry.keys?.length) {
                const depth = entry.scanDepth ?? book.scanDepth ?? scanDepth ?? WORLD_INFO_DEFAULT_SCAN_DEPTH;
                haystack = depth > 0 ? recent.slice(-depth).join('\n') : '';
                const options = {
                    caseSensitive: entry.caseSensitive ?? book.caseSensitive ?? false,
                    matchWholeWords: entry.matchWholeWords ?? book.matchWholeWords ?? false,
                };
                if (entry.keys.some(key => matchesKey(key, haystack, options)) && secondaryPasses(entry, haystack, options)) reason = 'keyword';
            }
            if (!reason) continue;
            if (entry.useProbability !== false && entry.probability < 100) {
                const roll = stableSampling ? stableProbability(sessionKey, book.id, entry.id, haystack) : random();
                if (!(roll * 100 < entry.probability)) {
                    stats.rolledOut++;
                    continue;
                }
            }
            candidates.push({ book, entry, reason, sequence: order });
        }
    }

    const hasExplicitBudget = budgetChars != null;
    const explicitBudget = hasExplicitBudget
        ? (Number.isFinite(Number(budgetChars)) ? Math.max(0, Math.trunc(Number(budgetChars))) : WORLD_INFO_DEFAULT_BUDGET_CHARS)
        : null;
    const bookBudget = book => {
        if (book?.budgetChars == null) return WORLD_INFO_DEFAULT_BUDGET_CHARS;
        const numeric = Number(book.budgetChars);
        return Number.isFinite(numeric) ? Math.max(0, Math.trunc(numeric)) : WORLD_INFO_DEFAULT_BUDGET_CHARS;
    };
    const accepted = [];
    let used = 0;
    const usedByBook = new Map();
    const byPriority = (a, b) => b.entry.order - a.entry.order || a.sequence - b.sequence;
    const pools = cacheFriendly
        ? [candidates.filter(item => item.entry.constant), candidates.filter(item => !item.entry.constant)]
        : [candidates];
    for (const pool of pools) {
        const stoppedBooks = new Set();
        for (const item of pool.sort(byPriority)) {
            const length = item.entry.content.length;
            if (hasExplicitBudget) {
                if (explicitBudget > 0 && used + length > explicitBudget) break;
                used += length;
                accepted.push(item);
            } else {
                const owner = item.book;
                if (stoppedBooks.has(owner)) continue;
                const limit = bookBudget(owner);
                const bookUsed = usedByBook.get(owner) || 0;
                if (limit > 0 && bookUsed + length > limit) {
                    stoppedBooks.add(owner);
                    continue;
                }
                usedByBook.set(owner, bookUsed + length);
                used += length;
                accepted.push(item);
            }
        }
    }
    stats.overflow = candidates.length - accepted.length;

    const row = ({ book, entry, reason }) => {
        const authorNote = entry.position === 'an_top' || entry.position === 'an_bottom';
        const placement = entry.position === 'depth' || authorNote ? 'depth'
            : entry.position === 'after_char' || entry.position === 'em_bottom' ? 'after_char' : 'before_char';
        return {
            bookId: book.id, bookName: book.name, entryId: entry.id, name: entry.name || entry.keys[0] || `条目 ${entry.uid}`,
            content: entry.content, position: entry.position, placement, order: entry.order, reason, chars: entry.content.length,
            ...(placement === 'depth' ? { depth: authorNote ? AUTHOR_NOTE_DEPTH : entry.depth, role: authorNote ? 'system' : entry.role } : {}),
        };
    };
    const rows = accepted.map(row).sort((a, b) => a.order - b.order);
    return {
        before_char: rows.filter(r => r.placement === 'before_char'),
        after_char: rows.filter(r => r.placement === 'after_char'),
        depth: rows.filter(r => r.placement === 'depth'),
        activated: rows,
        usedChars: used,
        overflow: stats.overflow,
        rolledOut: stats.rolledOut,
    };
}

/** 当前角色实际生效的世界书：全局启用的 + 角色卡挂接的（去重，忽略已不存在的 id）。 */
export function resolveActiveWorldBooks(books, character) {
    const list = Array.isArray(books) ? books : [];
    const attached = new Set(Array.isArray(character?.worldBookIds) ? character.worldBookIds : []);
    const result = [];
    const seen = new Set();
    for (const book of list) {
        if (!book?.id || seen.has(book.id)) continue;
        if (book.global === true || attached.has(book.id)) {
            seen.add(book.id);
            result.push(book);
        }
    }
    return result;
}
