import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStudioServer } from '../server.mjs';
import { createStorageManager } from '../server/storage.mjs';
import { buildRpMessages, buildStoryboardContextPreview, moveStoryboardContextEntry } from '../public/js/core/rp-engine.js';
import {
    WORLD_INFO_LIMITS, activateWorldInfo, matchesKey, normalizeImportedWorldBookJson, normalizeWorldBook,
    resolveActiveWorldBooks, worldBookToQin, worldBookToSillyTavern,
} from '../public/js/core/world-info.js';

// ---------------------------------------------------------------- 工具

const entry = (patch = {}) => ({ uid: 0, name: '', keys: [], content: '设定', ...patch });
const book = (entries, patch = {}) => ({ id: 'b1', name: '测试书', ...patch, entries: entries.map((item, index) => ({ uid: index, ...item })) });
const normalized = (entries, patch) => normalizeWorldBook(book(entries, patch));
const names = result => result.activated.map(item => item.name);
const run = (entries, messages, extra = {}, patch) => activateWorldInfo({ books: [normalized(entries, patch)], messages, random: () => 0, ...extra });

async function tempDir(t, prefix = 'qin-wi-') {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    return dir;
}

async function tree(dir) {
    const out = [];
    for (const item of await fs.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, item.name);
        out.push(item.isDirectory() ? `${item.name}/` : item.name);
        if (item.isDirectory()) out.push(...(await tree(full)).map(child => `${item.name}/${child}`));
    }
    return out.sort();
}

// ---------------------------------------------------------------- 关键词匹配

test('关键词：默认忽略大小写，可区分大小写；空关键词不匹配', () => {
    assert.equal(matchesKey('Dragon', 'a DRAGON appears'), true);
    assert.equal(matchesKey('Dragon', 'a DRAGON appears', { caseSensitive: true }), false);
    assert.equal(matchesKey('Dragon', 'a Dragon appears', { caseSensitive: true }), true);
    assert.equal(matchesKey('  ', 'anything'), false);
    assert.equal(matchesKey('龙', '远处有一条龙'), true);
});

test('关键词：整词匹配只作用于英文单词，多词关键词与中日韩文本退回子串匹配', () => {
    assert.equal(matchesKey('cat', 'concatenate', { matchWholeWords: true }), false);
    assert.equal(matchesKey('cat', 'a cat, sleeping', { matchWholeWords: true }), true);
    assert.equal(matchesKey('cat', 'cat', { matchWholeWords: true }), true);
    assert.equal(matchesKey('red dragon', 'the red dragon sleeps', { matchWholeWords: true }), true);
    assert.equal(matchesKey('red dragon', 'unfred dragonic', { matchWholeWords: true }), true, '多词关键词按子串');
    assert.equal(matchesKey('龙', '一条龙在飞', { matchWholeWords: true }), true, '中文相邻字符不阻止匹配');
    assert.equal(matchesKey('a.b', 'a.b', { matchWholeWords: true }), true, '关键词里的正则符号按字面处理');
    assert.equal(matchesKey('a.b', 'axb', { matchWholeWords: true }), false);
});

test('关键词：/正则/标志 可用，非法或过长正则安全地视为不匹配', () => {
    assert.equal(matchesKey('/dra(g|k)on/i', 'DRAKON'), true);
    assert.equal(matchesKey('/^start/', 'start here'), true);
    assert.equal(matchesKey('/^start/', 'not start'), false);
    assert.equal(matchesKey('/(unclosed/', 'text (unclosed'), false);
    assert.equal(matchesKey(`/${'a'.repeat(300)}/`, 'a'.repeat(300)), false);
    assert.equal(matchesKey('/a/g', 'a'), true, '全局标志被忽略，不会因 lastIndex 导致交替失败');
    assert.equal(matchesKey('/a/g', 'a'), true);
});

// ---------------------------------------------------------------- 触发规则

test('触发：常驻条目无需关键词；停用与空内容条目永不触发', () => {
    const result = run([
        entry({ name: '常驻', constant: true }),
        entry({ name: '关键词', keys: ['龙'] }),
        entry({ name: '停用', constant: true, enabled: false }),
        entry({ name: '空内容', constant: true, content: '   ' }),
        entry({ name: '无关键词' }),
    ], ['今天天气不错']);
    assert.deepEqual(names(result), ['常驻']);
    const hit = run([entry({ name: '关键词', keys: ['龙'] })], ['一条龙']);
    assert.equal(hit.activated[0].reason, 'keyword');
    assert.equal(result.activated[0].reason, 'constant');
});

test('触发：主关键词任意一个命中即可；selective 关闭或无次关键词时忽略次关键词', () => {
    const entries = [entry({ name: 'A', keys: ['剑', '盾'] }), entry({ name: 'B', keys: ['剑'], secondaryKeys: ['魔法'], selective: false })];
    assert.deepEqual(names(run(entries, ['他拿起盾'])), ['A']);
    assert.deepEqual(names(run(entries, ['他拿起剑'])).sort(), ['A', 'B']);
    assert.deepEqual(names(run(entries, ['没有武器'])), []);
});

test('触发：四种次关键词逻辑（含任意 / 不含全部 / 不含任何 / 含全部）', () => {
    const logic = value => entry({ name: `L${value}`, keys: ['主'], secondaryKeys: ['甲', '乙'], selective: true, selectiveLogic: value });
    const entries = [logic(0), logic(1), logic(2), logic(3)];
    const hits = text => names(run(entries, [text])).sort();
    assert.deepEqual(hits('主 甲 乙'), ['L0', 'L3'], '甲乙都在：任意、全部通过；不含全部/不含任何失败');
    assert.deepEqual(hits('主 甲'), ['L0', 'L1'], '只有甲：任意、不含全部通过');
    assert.deepEqual(hits('主'), ['L1', 'L2'], '都没有：不含全部、不含任何通过');
    assert.deepEqual(hits('甲 乙'), [], '主关键词没命中，次关键词再多也不触发');
});

test('触发：扫描深度取最近 N 条消息；条目设置 > 世界书设置', () => {
    const messages = ['旧消息提到龙', '无关', '无关2', '最新'];
    const base = [entry({ name: 'e', keys: ['龙'] })];
    assert.deepEqual(names(run(base, messages, {}, { scanDepth: 4 })), ['e']);
    assert.deepEqual(names(run(base, messages, {}, { scanDepth: 3 })), []);
    assert.deepEqual(names(run([entry({ name: 'e', keys: ['龙'], scanDepth: 4 })], messages, {}, { scanDepth: 1 })), ['e'], '条目深度覆盖世界书');
});

test('触发：scanDepth 为 0 时只有常驻条目生效', () => {
    const result = run([entry({ name: '常驻', constant: true }), entry({ name: '词', keys: ['龙'] })], ['龙'], {}, { scanDepth: 0 });
    assert.deepEqual(names(result), ['常驻']);
});

test('触发：条目的大小写 / 整词设置优先于世界书', () => {
    const result = run([
        entry({ name: '继承', keys: ['Cat'] }),
        entry({ name: '覆盖', keys: ['Cat'], caseSensitive: false }),
    ], ['a cat'], {}, { caseSensitive: true });
    assert.deepEqual(names(result), ['覆盖']);
    const whole = run([entry({ name: 'w', keys: ['cat'] })], ['concatenate'], {}, { matchWholeWords: true });
    assert.deepEqual(names(whole), []);
});

test('概率：按 random 掷骰，常驻条目同样受概率控制，useProbability=false 时忽略', () => {
    const entries = [
        entry({ name: '40%', constant: true, probability: 40 }),
        entry({ name: '60%', constant: true, probability: 60 }),
        entry({ name: '忽略概率', constant: true, probability: 10, useProbability: false }),
        entry({ name: '100%', constant: true }),
    ];
    const result = run(entries, [''], { random: () => 0.5 });
    assert.deepEqual(names(result).sort(), ['100%', '60%', '忽略概率']);
    assert.equal(result.rolledOut, 1);
    assert.deepEqual(names(run(entries, [''], { random: () => 0.99 })).sort(), ['100%', '忽略概率']);
    assert.deepEqual(names(run(entries, [''], { random: () => 0 })).sort(), ['100%', '40%', '60%', '忽略概率']);
});

test('缓存优先世界书稳定抽样，关键词变化不挤出常驻条目', () => {
    const entries = [
        entry({ name: '常驻', constant: true, content: '常驻规则', order: 1 }),
        entry({ name: '关键词优先级更高', keys: ['星光'], content: '星光游乐园', order: 10 }),
    ];
    const options = { cacheFriendly: true, sessionKey: 'chat-123', budgetChars: 6 };
    assert.deepEqual(names(run(entries, ['星光'], options)), ['常驻']);
    assert.deepEqual(names(run(entries, ['黄昏'], options)), ['常驻']);

    const books = [normalized([
        entry({ name: '概率常驻', constant: true, probability: 50 }),
        entry({ name: '概率条目', keys: ['星光'], probability: 50 }),
    ])];
    const activeOptions = { books, cacheFriendly: true, sessionKey: options.sessionKey, messages: ['星光'] };
    const first = activateWorldInfo({ ...activeOptions, random: () => 0 });
    const repeated = activateWorldInfo({ ...activeOptions, random: () => 1 });
    assert.deepEqual(repeated, first);
    assert.deepEqual(activateWorldInfo({ ...activeOptions, messages: ['黄昏'] }).activated,
        first.activated.filter(item => item.reason === 'constant'));
});

test('预算：按 order 从高到低占用，遇到放不下的条目即停止；0 表示不限；输出按 order 升序', () => {
    const entries = [
        entry({ name: '低', constant: true, order: 10, content: 'a'.repeat(40) }),
        entry({ name: '高', constant: true, order: 300, content: 'b'.repeat(40) }),
        entry({ name: '中', constant: true, order: 100, content: 'c'.repeat(40) }),
    ];
    const limited = run(entries, [''], { budgetChars: 90 });
    assert.deepEqual(names(limited), ['中', '高'], '高、中进入预算，低被舍弃；输出 order 升序（越大越靠近对话）');
    assert.equal(limited.overflow, 1);
    assert.equal(limited.usedChars, 80);
    assert.deepEqual(names(run(entries, [''], { budgetChars: 0 })), ['低', '中', '高']);
    const stop = run([
        entry({ name: '大', constant: true, order: 200, content: 'x'.repeat(100) }),
        entry({ name: '小', constant: true, order: 100, content: 'y' }),
    ], [''], { budgetChars: 50 });
    assert.deepEqual(names(stop), [], '与酒馆一致：第一个放不下就停止，不会跳过去塞更小的');
});

test('预算：未传全局预算时按每本世界书各自的 budgetChars 生效（0 为不限且互不挤占）', () => {
    const unlimitedBook = normalized([
        entry({ name: '超大条目一', constant: true, order: 300, content: '甲'.repeat(10_000) }),
        entry({ name: '超大条目二', constant: true, order: 200, content: '乙'.repeat(8_000) }),
        entry({ name: '超大条目三', constant: true, order: 100, content: '丙'.repeat(7_000) }),
    ], { id: 'wb_unlim', name: '无上限书', budgetChars: 0 });
    const unlimitedRes = activateWorldInfo({ books: [unlimitedBook], messages: [''], random: () => 0 });
    assert.deepEqual(names(unlimitedRes), ['超大条目三', '超大条目二', '超大条目一']);
    assert.equal(unlimitedRes.overflow, 0);
    assert.equal(unlimitedRes.usedChars, 25_000);

    const limitedBook = normalized([
        entry({ name: '受限高', constant: true, order: 200, content: 'a'.repeat(40) }),
        entry({ name: '受限低', constant: true, order: 100, content: 'b'.repeat(40) }),
    ], { id: 'wb_lim', name: '受限书', budgetChars: 50 });
    const mixed = activateWorldInfo({ books: [limitedBook, unlimitedBook], messages: [''], random: () => 0 });
    assert.deepEqual(names(mixed), ['超大条目三', '受限高', '超大条目二', '超大条目一'],
        '受限书超出自身预算后只截断该书，不阻塞另一本不限预算的世界书');
    assert.equal(mixed.overflow, 1);

    const sent = buildRpMessages({ character: { name: '肃正' }, chatMessages: [], worldBooks: [unlimitedBook], random: () => 0 });
    assert.equal(sent.filter(m => m.content.startsWith('甲') || m.content.startsWith('乙') || m.content.startsWith('丙')).length, 3,
        'RP 组装应真正注入预算为 0 且超过默认 6000 字的常驻条目');
});

test('位置：前/后注入、按深度与角色插入；作者注按深度 4 的 system 处理；示例消息位置并入前后', () => {
    const result = run([
        entry({ name: '前', constant: true, position: 'before_char', order: 1 }),
        entry({ name: '后', constant: true, position: 'after_char', order: 2 }),
        entry({ name: '深', constant: true, position: 'depth', depth: 2, role: 'assistant', order: 3 }),
        entry({ name: '注顶', constant: true, position: 'an_top', depth: 9, role: 'user', order: 4 }),
        entry({ name: '示例下', constant: true, position: 'em_bottom', order: 5 }),
        entry({ name: '示例上', constant: true, position: 'em_top', order: 6 }),
    ], ['']);
    assert.deepEqual(result.before_char.map(item => item.name), ['前', '示例上']);
    assert.deepEqual(result.after_char.map(item => item.name), ['后', '示例下']);
    assert.deepEqual(result.depth.map(item => [item.name, item.depth, item.role]), [['深', 2, 'assistant'], ['注顶', 4, 'system']]);
});

test('多本世界书合并：按书的顺序编号，同 order 时先出现的优先；缺 entries 的坏数据被忽略', () => {
    const first = normalizeWorldBook({ id: 'a', name: 'A', entries: [{ uid: 0, name: 'a1', constant: true, content: 'x', order: 50 }] });
    const second = normalizeWorldBook({ id: 'b', name: 'B', entries: [{ uid: 0, name: 'b1', constant: true, content: 'y', order: 50 }] });
    const result = activateWorldInfo({ books: [null, { id: 'bad' }, first, second], messages: [''], budgetChars: 1 });
    assert.deepEqual(names(result), ['a1'], '预算只够一条时先出现的世界书优先');
    assert.deepEqual(activateWorldInfo({ books: [first, second], messages: [''] }).activated.map(item => item.bookId), ['a', 'b']);
});

test('生效世界书：全局启用 + 角色挂接，去重并忽略已删除的 id', () => {
    const books = [{ id: 'g', global: true }, { id: 'c1' }, { id: 'c2' }, { id: 'both', global: true }, { id: 'none' }];
    const character = { worldBookIds: ['c1', 'both', 'deleted-book'] };
    assert.deepEqual(resolveActiveWorldBooks(books, character).map(item => item.id), ['g', 'c1', 'both']);
    assert.deepEqual(resolveActiveWorldBooks(books, null).map(item => item.id), ['g', 'both']);
    assert.deepEqual(resolveActiveWorldBooks(undefined, character), []);
});

// ---------------------------------------------------------------- 接入 RP 提示词组装

const character = { name: '汐里', description: '角色设定正文' };
const chat = [{ role: 'user', content: '你好' }, { role: 'assistant', content: '嗯？' }, { role: 'user', content: '说说龙的传说' }];
const contents = messages => messages.map(item => item.content);

test('RP 组装：前置、后置、深度三类世界书条目落在正确位置，并展开宏', () => {
    const wb = normalized([
        entry({ name: '前', keys: ['龙'], content: '【前】{{char}} 知道龙', position: 'before_char' }),
        entry({ name: '后', keys: ['龙'], content: '【后】龙的传说', position: 'after_char' }),
        entry({ name: '深', keys: ['龙'], content: '【深】提醒', position: 'depth', depth: 1, role: 'assistant' }),
        entry({ name: '未触发', keys: ['凤凰'], content: '【不该出现】' }),
    ]);
    const messages = buildRpMessages({ character, chatMessages: chat, worldBooks: [wb], random: () => 0 });
    const list = contents(messages);
    const at = marker => list.findIndex(content => content.includes(marker));
    assert.ok(at('【前】汐里 知道龙') >= 0, '宏 {{char}} 应展开');
    assert.ok(at('【前】') < at('角色设定正文'), '前置条目在角色设定之前');
    assert.ok(at('【后】') > at('角色设定正文'), '后置条目在角色设定之后');
    assert.equal(at('【不该出现】'), -1);
    const deep = at('【深】');
    assert.equal(messages[deep].role, 'assistant');
    assert.equal(list[deep + 1], '说说龙的传说', '深度 1：插在最后一条聊天消息之前');
});

test('RP 组装：没有世界书或没触发时不变；预览模式无论是否缓存优先都展示已激活世界书且可跨块移动条例', () => {
    const baseline = buildRpMessages({ character, chatMessages: chat });
    assert.deepEqual(buildRpMessages({ character, chatMessages: chat, worldBooks: [] }), baseline);
    const miss = normalized([entry({ keys: ['凤凰'], content: 'x' })]);
    assert.deepEqual(buildRpMessages({ character, chatMessages: chat, worldBooks: [miss] }), baseline);

    const always = normalized([
        entry({ name: '世界观', constant: true, position: 'before_char', content: '常驻前置设定', order: 20 }),
        entry({ name: '补充', constant: true, position: 'after_char', content: '常驻后置设定', order: 10 }),
        entry({ name: '插叙', keys: ['龙'], position: 'depth', depth: 1, role: 'assistant', content: '深度设定', order: 5 }),
    ], { id: 'wb_preview', name: '主书', budgetChars: 0 });
    const preset = {
        entries: [
            { id: 'top_rule', name: '顶层规则', role: 'system', position: 'top', enabled: true, content: '顶层内容' },
            { id: 'after_rule', name: '角色后规则', role: 'system', position: 'after_char', enabled: true, content: '角色后内容' },
        ],
    };
    const previewOpts = { preset, character, chatMessages: chat, worldBooks: [always], random: () => 0 };
    const preview = buildStoryboardContextPreview(previewOpts);
    const wiRows = preview.sections.filter(row => row.kind === 'worldinfo');
    assert.equal(wiRows.length, 3, '非缓存优先预设的发送上下文预览也应显示已激活的世界书条目');
    assert.deepEqual(wiRows.map(row => row.worldPosition), ['wi_before', 'wi_after', 'depth']);
    assert.equal(new Set(wiRows.map(row => row.worldKey)).size, 3, '每个世界书条目应有独立展开键');
    assert.ok(wiRows[0].label.includes('主书') && wiRows[0].label.includes('世界观'));
    assert.deepEqual(
        preview.sections.filter(row => row.included).map(({ role, content }) => ({ role, content })),
        buildRpMessages(previewOpts),
        '非缓存优先预览顺序与内容应与实际发送完全一致',
    );

    const movedDown = moveStoryboardContextEntry(previewOpts, 0, 1);
    assert.ok(movedDown, '顶层条例应能跨过前置世界书与角色卡整体下移到角色后');
    assert.equal(movedDown.find(e => e.id === 'top_rule').position, 'after_char');
    const movedUp = moveStoryboardContextEntry({ ...previewOpts, preset: { ...preset, entries: movedDown } }, 0, -1);
    assert.ok(movedUp, '角色后条例应能跨过世界书与角色卡整体上移回顶层');
    assert.equal(movedUp.find(e => e.id === 'top_rule').position, 'top');
});

test('缓存优先 RP 把常驻设定保留在前缀，按确定顺序把关键词设定追加到对话尾部', () => {
    const world = normalized([
        entry({ name: '前置常驻', constant: true, position: 'before_char', content: '城市设定', order: 1 }),
        entry({ name: '深度常驻', constant: true, position: 'depth', depth: 2, content: '时代设定', order: 2 }),
        entry({ name: '后置关键词', keys: ['夜市'], position: 'after_char', content: '夜市老板的秘密', order: 3 }),
        entry({ name: '前置关键词', keys: ['夜市'], position: 'before_char', content: '夜市售卖纪念品', order: 4 }),
    ], { scanDepth: 1 });
    const options = {
        preset: { params: { cache_friendly: true } },
        character: { name: '导演' },
        chatMessages: [{ id: 'm1', role: 'user', content: '寻找夜市' }],
        worldBooks: [world],
        sessionKey: 'chat-123',
    };
    const active = buildRpMessages(options);
    const inactive = buildRpMessages({ ...options, chatMessages: [...options.chatMessages, { id: 'm2', role: 'assistant', content: '已经到了车站' }] });
    assert.deepEqual(active.map(row => row.content), [
        '城市设定', '# 角色名称：导演', '时代设定', '寻找夜市', '夜市老板的秘密', '夜市售卖纪念品',
    ]);
    assert.equal(JSON.stringify(inactive.slice(0, 4)), JSON.stringify(active.slice(0, 4)));
    assert.deepEqual(active.slice(-2).map(row => row.promptPlacement), ['conversation', 'conversation']);
    assert.deepEqual(inactive.map(row => row.content).slice(-2), ['寻找夜市', '已经到了车站']);
});

test('RP 组装：只扫描 user / assistant 消息', () => {
    const wb = normalized([entry({ keys: ['机密'], content: '不应触发' })]);
    const messages = buildRpMessages({
        character, worldBooks: [wb], random: () => 0,
        chatMessages: [{ role: 'system', content: '机密' }, { role: 'user', content: '普通' }],
    });
    assert.ok(!contents(messages).includes('不应触发'));
});

// ---------------------------------------------------------------- SillyTavern 导入导出

const ST_SAMPLE = {
    entries: {
        0: {
            uid: 0, key: ['龙', 'dragon'], keysecondary: ['火'], comment: '龙设定', content: '龙是古老的生物', constant: false, selective: true,
            selectiveLogic: 3, order: 150, position: 1, disable: false, probability: 80, useProbability: true, depth: 6, role: null,
            scanDepth: 5, caseSensitive: true, matchWholeWords: false,
            group: '生物', groupWeight: 40, sticky: 3, cooldown: 7, vectorized: false, futureField: { nested: [1, 2] }, displayIndex: 0,
        },
        1: {
            uid: 1, key: ['夜'], keysecondary: [], comment: '常驻条目', content: '永远黑夜', constant: true, selective: false,
            selectiveLogic: 0, order: 20, position: 4, disable: true, probability: 100, useProbability: false, depth: 2, role: 2,
        },
    },
    originalData: { source: 'st' },
};

test('酒馆导入：字段映射正确，未知字段原样保留', () => {
    const imported = normalizeImportedWorldBookJson(ST_SAMPLE, '龙与夜');
    assert.equal(imported.name, '龙与夜');
    assert.equal(imported.id, '', '导入不携带 id，由服务端分配');
    assert.deepEqual(imported.extra, { originalData: { source: 'st' } });
    const [dragon, night] = imported.entries;
    assert.deepEqual([dragon.keys, dragon.secondaryKeys, dragon.name, dragon.selectiveLogic, dragon.position, dragon.enabled],
        [['龙', 'dragon'], ['火'], '龙设定', 3, 'after_char', true]);
    assert.deepEqual([dragon.order, dragon.probability, dragon.depth, dragon.scanDepth, dragon.caseSensitive], [150, 80, 6, 5, true]);
    assert.deepEqual(dragon.extra, { group: '生物', groupWeight: 40, sticky: 3, cooldown: 7, vectorized: false, futureField: { nested: [1, 2] }, displayIndex: 0 });
    assert.deepEqual([night.constant, night.enabled, night.position, night.role, night.useProbability], [true, false, 'depth', 'assistant', false]);
});

test('酒馆导出：能被酒馆读取的结构，导入再导出往返无损', () => {
    const imported = normalizeImportedWorldBookJson(ST_SAMPLE, '龙与夜');
    const exported = worldBookToSillyTavern(imported);
    assert.deepEqual(Object.keys(exported.entries), ['0', '1'], '顶层 entries 是以序号为键的对象');
    const first = exported.entries['0'];
    assert.deepEqual(first.key, ['龙', 'dragon']);
    assert.deepEqual(first.keysecondary, ['火']);
    assert.equal(first.comment, '龙设定');
    assert.equal(first.position, 1);
    assert.equal(first.disable, false);
    assert.equal(exported.entries['1'].disable, true);
    assert.equal(exported.entries['1'].position, 4);
    assert.equal(exported.entries['1'].role, 2);
    assert.equal(first.role, null, '非深度位置的 role 为 null');
    assert.deepEqual(first.futureField, { nested: [1, 2] }, '未知字段写回');
    assert.equal(first.group, '生物');
    assert.deepEqual(exported.originalData, { source: 'st' });
    for (const key of ['addMemo', 'excludeRecursion', 'preventRecursion', 'vectorized', 'groupOverride']) assert.ok(key in first, `缺少酒馆常用字段 ${key}`);

    const again = normalizeImportedWorldBookJson(JSON.parse(JSON.stringify(exported)), '龙与夜');
    const strip = list => list.map(({ extra, ...rest }) => rest);
    assert.deepEqual(strip(again.entries), strip(imported.entries), '往返后所有已映射字段一致');
    for (const [index, item] of imported.entries.entries()) {
        for (const [key, value] of Object.entries(item.extra)) assert.deepEqual(again.entries[index].extra[key], value, `extra.${key} 保留`);
    }
    assert.deepEqual(worldBookToSillyTavern(again), exported, '再导出结果与第一次完全相同（幂等）');
    const third = normalizeImportedWorldBookJson(JSON.parse(JSON.stringify(worldBookToSillyTavern(again))), '龙与夜');
    assert.deepEqual(third.entries, again.entries, '从第二次起条目完全稳定');
});

test('酒馆导入：entries 为数组、key 为逗号字符串、缺字段时使用酒馆默认值', () => {
    const imported = normalizeImportedWorldBookJson({ entries: [{ key: '甲, 乙,丙', content: 'x' }, 'bad', null, { content: 'only content' }] }, '数组');
    assert.equal(imported.entries.length, 2);
    assert.deepEqual(imported.entries[0].keys, ['甲', '乙', '丙']);
    const defaults = imported.entries[1];
    assert.deepEqual([defaults.order, defaults.depth, defaults.probability, defaults.position, defaults.selective, defaults.enabled], [100, 4, 100, 'before_char', true, true]);
});

test('角色卡 V2 的 character_book 可导入（单独的书或整张角色卡）', () => {
    const characterBook = {
        name: '卡内书', scan_depth: 6, token_budget: 500, recursive_scanning: false,
        entries: [
            { id: 3, keys: ['城'], secondary_keys: ['夜'], content: '夜城', enabled: true, insertion_order: 80, position: 'after_char', constant: false, selective: true, name: '城', extensions: { depth: 5, probability: 70, selectiveLogic: 2 } },
            { keys: [], content: '常驻', enabled: false, insertion_order: 5, constant: true },
        ],
    };
    const direct = normalizeImportedWorldBookJson(characterBook, 'x');
    assert.equal(direct.name, '卡内书');
    assert.equal(direct.scanDepth, 6);
    assert.deepEqual([direct.entries[0].keys, direct.entries[0].secondaryKeys, direct.entries[0].order, direct.entries[0].position, direct.entries[0].selectiveLogic, direct.entries[0].probability],
        [['城'], ['夜'], 80, 'after_char', 2, 70]);
    assert.equal(direct.entries[1].enabled, false);
    const viaCard = normalizeImportedWorldBookJson({ spec: 'chara_card_v2', data: { name: '角色', character_book: characterBook } }, 'x');
    assert.deepEqual(viaCard.entries, direct.entries);
});

test('Qin 原生格式往返无损，导入不会带走 id 与时间戳', () => {
    const original = normalizeWorldBook({ id: 'abc', name: '原生', description: '说明', global: true, scanDepth: 7, budgetChars: 123, createdAt: 5, updatedAt: 6,
        entries: [{ uid: 4, name: '条目', keys: ['k'], secondaryKeys: ['s'], content: 'c', order: 7, position: 'depth', depth: 3, role: 'user', probability: 50, extra: { keep: 1 } }] });
    const exported = JSON.parse(JSON.stringify(worldBookToQin(original)));
    assert.equal(exported.id, undefined);
    const imported = normalizeImportedWorldBookJson(exported, 'fallback');
    assert.equal(imported.id, '');
    assert.equal(imported.createdAt, 0);
    assert.deepEqual(imported.entries, original.entries);
    assert.deepEqual([imported.name, imported.description, imported.global, imported.scanDepth, imported.budgetChars], ['原生', '说明', true, 7, 123]);
});

test('导入校验：非对象、缺 entries 报错；超限数据被收敛', () => {
    for (const bad of [null, 5, 'text', [], {}, { entries: 'x' }]) assert.throws(() => normalizeImportedWorldBookJson(bad), /世界书/);
    const huge = normalizeImportedWorldBookJson({
        entries: Array.from({ length: WORLD_INFO_LIMITS.entries + 50 }, (_, i) => ({ uid: i, key: Array.from({ length: 80 }, (_, k) => `k${k}`), content: 'x'.repeat(WORLD_INFO_LIMITS.contentLength + 10) })),
    });
    assert.equal(huge.entries.length, WORLD_INFO_LIMITS.entries);
    assert.equal(huge.entries[0].keys.length, WORLD_INFO_LIMITS.keysPerEntry);
    assert.equal(huge.entries[0].content.length, WORLD_INFO_LIMITS.contentLength);
    const weird = normalizeWorldBook({ entries: [{ uid: 1, id: '../../x', order: 'abc', position: 'nowhere', probability: 500, selectiveLogic: 9 }, { uid: 1, id: '../../x' }] });
    assert.equal(weird.entries[0].id, 'x', '条目 id 只保留安全字符');
    assert.notEqual(weird.entries[0].id, weird.entries[1].id, '条目 id 去重');
    assert.deepEqual([weird.entries[0].order, weird.entries[0].position, weird.entries[0].probability, weird.entries[0].selectiveLogic], [100, 'before_char', 100, 3]);
});

// ---------------------------------------------------------------- 存储：CRUD、隔离、路径穿越

test('存储：增删改查，按账号隔离，更新保留创建时间', async t => {
    const dir = await tempDir(t);
    const storage = createStorageManager(dir);
    assert.deepEqual(await storage.listWorldBooks('alice'), []);
    const created = await storage.saveWorldBook('alice', book([entry({ name: 'e', keys: ['k'] })], { id: '', name: '甲书' }));
    assert.match(created.id, /^wb_[a-z0-9]+_[a-f0-9]{8}$/);
    assert.equal(created.entries.length, 1);
    const updated = await storage.saveWorldBook('alice', { ...created, name: '甲书改名' });
    assert.equal(updated.id, created.id);
    assert.equal(updated.createdAt, created.createdAt);
    assert.ok(updated.updatedAt >= created.updatedAt);
    assert.equal((await storage.getWorldBook('alice', created.id)).name, '甲书改名');
    assert.equal((await storage.listWorldBooks('alice')).length, 1);

    assert.deepEqual(await storage.listWorldBooks('bob'), [], '其他账号看不到');
    assert.equal(await storage.getWorldBook('bob', created.id), null);
    await assert.rejects(storage.deleteWorldBook('bob', created.id), error => error.statusCode === 404);
    const bobCopy = await storage.saveWorldBook('bob', { ...created, name: '乙的同 id 书' });
    assert.equal((await storage.getWorldBook('alice', created.id)).name, '甲书改名', 'bob 写同 id 不会影响 alice');
    assert.equal(bobCopy.name, '乙的同 id 书');

    assert.equal(await storage.deleteWorldBook('alice', created.id), created.id);
    assert.equal(await storage.getWorldBook('alice', created.id), null);
    await assert.rejects(storage.deleteWorldBook('alice', created.id), error => error.statusCode === 404);
    assert.equal((await storage.listWorldBooks('bob')).length, 1);
});

test('存储：路径穿越与非法 id 一律 400，磁盘上不产生任何越界文件', async t => {
    const dir = await tempDir(t);
    const storage = createStorageManager(dir);
    await storage.saveWorldBook('alice', book([], { id: '', name: '正常' }));
    const before = await tree(dir);
    const bad = ['..', '../evil', '..\\evil', 'a/b', '/etc/passwd', 'C:\\Windows', 'evil.json', 'a b', '%2e%2e', 'x'.repeat(81), '.'];
    for (const id of bad) {
        await assert.rejects(storage.saveWorldBook('alice', book([], { id })), error => error.statusCode === 400, `save ${id}`);
        await assert.rejects(storage.getWorldBook('alice', id), error => error.statusCode === 400, `get ${id}`);
        await assert.rejects(storage.deleteWorldBook('alice', id), error => error.statusCode === 400, `delete ${id}`);
    }
    for (const userId of ['../../escape', '..']) {
        await storage.saveWorldBook(userId, book([], { id: '', name: '怪账号' }));
    }
    const after = await tree(dir);
    assert.deepEqual(after.filter(item => !item.startsWith('users/')), before.filter(item => !item.startsWith('users/')), 'data 目录之外没有新增内容');
    assert.ok(!(await fs.stat(path.join(dir, '..', 'escape')).then(() => true, () => false)), '账号 id 里的 .. 不会逃出 users 目录');
    const outside = (await tree(dir)).filter(item => item.endsWith('.json') && !item.includes('worldbooks/') && /(^|\/)evil/.test(item));
    assert.deepEqual(outside, []);
});

test('存储：角色卡可挂接世界书，非法 id 被过滤，重复被去重', async t => {
    const storage = createStorageManager(await tempDir(t));
    const saved = await storage.saveCharacter('alice', { name: '汐里', worldBookIds: ['wb_1', 'wb_1', '../x', 'ok-2', 5, null] });
    assert.deepEqual(saved.worldBookIds, ['wb_1', 'ok-2', '5', 'null'].filter(id => /^[A-Za-z0-9_-]+$/.test(id)));
    const reread = (await storage.listCharacters('alice')).find(item => item.id === saved.id);
    assert.deepEqual(reread.worldBookIds, saved.worldBookIds);
    const plain = await storage.saveCharacter('alice', { name: '没有世界书' });
    assert.deepEqual(plain.worldBookIds, []);
});

// ---------------------------------------------------------------- HTTP：路由、导入导出、跨账号隔离

async function startMultiAccount(t) {
    const dataDir = await tempDir(t, 'qin-wi-http-');
    const server = createStudioServer({ dataDir, requireMultiAccount: true, bootstrapAdminPassword: 'adminpass1' });
    await server.studioReady;
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); }));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (cookie, method, route, body) => {
        const response = await fetch(base + route, {
            method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await response.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* 导出接口返回的是文件文本 */ }
        return { status: response.status, json, text, headers: response.headers };
    };
    const login = async (username, password) => {
        const response = await call('', 'POST', '/api/auth/login', { username, password });
        assert.equal(response.status, 200, `${username} 登录失败：${response.text}`);
        return response.headers.get('set-cookie').split(';')[0];
    };
    const admin = await login('owner', 'adminpass1');
    const created = await call(admin, 'POST', '/api/auth/register', { username: 'bob', password: 'bobpass1', asAdminCreate: true });
    assert.equal(created.status, 200, created.text);
    // fetch 会把 /.. 和 %2e%2e 规范化掉，穿越路径要用原始 http 请求才能真正送达服务端
    const raw = (cookie, method, route) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: route, headers: { Cookie: cookie } }, res => {
            let text = '';
            res.on('data', chunk => { text += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, text }));
        });
        req.on('error', reject);
        req.end();
    });
    return { call, raw, admin, bob: await login('bob', 'bobpass1'), dataDir };
}

test('HTTP：增删改查、导入、两种格式导出', async t => {
    const { call, admin } = await startMultiAccount(t);
    assert.equal((await call('', 'GET', '/api/studio/rp/worldbooks')).status, 401, '未登录不可访问');
    assert.deepEqual((await call(admin, 'GET', '/api/studio/rp/worldbooks')).json.books, []);

    const saved = (await call(admin, 'POST', '/api/studio/rp/worldbooks', book([entry({ name: '龙', keys: ['龙'], content: '龙很强' })], { id: '', name: '我的书' }))).json.book;
    assert.ok(saved.id);
    assert.equal((await call(admin, 'GET', `/api/studio/rp/worldbooks/${saved.id}`)).json.book.entries[0].content, '龙很强');
    const renamed = (await call(admin, 'POST', '/api/studio/rp/worldbooks', { ...saved, name: '改名了' })).json.book;
    assert.equal(renamed.id, saved.id);
    assert.equal((await call(admin, 'GET', '/api/studio/rp/worldbooks')).json.books.length, 1);

    const imported = await call(admin, 'POST', '/api/studio/rp/worldbooks/import', { data: ST_SAMPLE, name: '导入的龙与夜' });
    assert.equal(imported.status, 200, imported.text);
    assert.notEqual(imported.json.book.id, saved.id, '导入永远生成新书');
    assert.equal(imported.json.book.entries.length, 2);
    assert.equal(imported.json.book.name, '导入的龙与夜');
    const again = await call(admin, 'POST', '/api/studio/rp/worldbooks/import', { data: { ...ST_SAMPLE, id: saved.id }, name: 'x' });
    assert.notEqual(again.json.book.id, saved.id, '导入的数据里即使带了 id 也不会覆盖已有世界书');
    assert.equal((await call(admin, 'GET', `/api/studio/rp/worldbooks/${saved.id}`)).json.book.name, '改名了');
    assert.equal((await call(admin, 'POST', '/api/studio/rp/worldbooks/import', { data: { nothing: true } })).status, 400);
    assert.equal((await call(admin, 'POST', '/api/studio/rp/worldbooks/import', { data: 'not an object' })).status, 400);

    const st = await call(admin, 'GET', `/api/studio/rp/worldbooks/${imported.json.book.id}/export`);
    assert.equal(st.status, 200);
    assert.match(st.headers.get('content-disposition'), /attachment; filename="worldbook-[\w-]+\.st\.json"/);
    const stJson = JSON.parse(st.text);
    assert.deepEqual(Object.keys(stJson.entries), ['0', '1']);
    assert.deepEqual(stJson.entries['0'].key, ['龙', 'dragon']);
    assert.equal(stJson.entries['0'].futureField.nested[1], 2, '服务端往返后未知字段仍在');
    const qin = JSON.parse((await call(admin, 'GET', `/api/studio/rp/worldbooks/${imported.json.book.id}/export?format=qin`)).text);
    assert.equal(qin.format, 'qin-world-book');
    assert.equal(qin.id, undefined);

    assert.equal((await call(admin, 'DELETE', `/api/studio/rp/worldbooks/${saved.id}`)).status, 200);
    assert.equal((await call(admin, 'GET', `/api/studio/rp/worldbooks/${saved.id}`)).status, 404);
    assert.equal((await call(admin, 'DELETE', `/api/studio/rp/worldbooks/${saved.id}`)).status, 404);
});

test('HTTP：跨账号完全隔离（列表、读取、导出、删除、覆盖都碰不到别人的书）', async t => {
    const { call, admin, bob } = await startMultiAccount(t);
    const secret = (await call(admin, 'POST', '/api/studio/rp/worldbooks', book([entry({ name: '机密', constant: true, content: '管理员的秘密设定' })], { id: '', name: '管理员的书' }))).json.book;

    assert.deepEqual((await call(bob, 'GET', '/api/studio/rp/worldbooks')).json.books, []);
    for (const [method, route] of [['GET', `/api/studio/rp/worldbooks/${secret.id}`], ['GET', `/api/studio/rp/worldbooks/${secret.id}/export`],
        ['GET', `/api/studio/rp/worldbooks/${secret.id}/export?format=qin`], ['DELETE', `/api/studio/rp/worldbooks/${secret.id}`]]) {
        const response = await call(bob, method, route);
        assert.equal(response.status, 404, `${method} ${route}`);
        assert.ok(!response.text.includes('管理员的秘密设定'));
    }
    const overwrite = await call(bob, 'POST', '/api/studio/rp/worldbooks', { ...secret, name: 'bob 的书', entries: [] });
    assert.equal(overwrite.status, 200);
    const intact = (await call(admin, 'GET', `/api/studio/rp/worldbooks/${secret.id}`)).json.book;
    assert.equal(intact.name, '管理员的书', 'bob 用同一个 id 保存，只会在 bob 自己的目录里新建');
    assert.equal(intact.entries.length, 1);
    assert.equal((await call(bob, 'GET', '/api/studio/rp/worldbooks')).json.books[0].name, 'bob 的书');
});

test('HTTP：非法 id 返回 400/404，不会读写到数据目录之外', async t => {
    const { call, raw, admin, dataDir } = await startMultiAccount(t);
    const before = (await tree(dataDir)).filter(item => !item.startsWith('users/'));
    for (const id of ['..', '%2e%2e', '..%2f..%2fsystem.json', '%2e%2e%5csystem.json', 'a%2Fb', 'x'.repeat(200), 'evil.json']) {
        for (const method of ['GET', 'DELETE']) {
            const response = await raw(admin, method, `/api/studio/rp/worldbooks/${id}`);
            // 纯 .. 会被服务端规范化为 /api/studio/rp/，GET 落到前端页面回退（HTML），不是世界书数据
            assert.ok([200, 400, 404].includes(response.status), `${method} ${id} → ${response.status}`);
            if (response.status === 200) assert.ok(response.text.trimStart().startsWith('<!DOCTYPE html>'), `${id} 返回了非页面内容`);
            assert.ok(!response.text.includes('"book"'));
            assert.ok(!response.text.includes('authMode'), '不能读到 system.json 的内容');
        }
    }
    const save = await call(admin, 'POST', '/api/studio/rp/worldbooks', { id: '../../pwned', name: 'x', entries: [] });
    assert.equal(save.status, 400);
    assert.deepEqual((await tree(dataDir)).filter(item => !item.startsWith('users/')), before);
    assert.ok(await fs.stat(path.join(dataDir, 'system.json')).then(() => true, () => false), '系统文件仍然存在');
});

test('HTTP：角色卡保存世界书挂接并随角色返回', async t => {
    const { call, admin } = await startMultiAccount(t);
    const wb = (await call(admin, 'POST', '/api/studio/rp/worldbooks', book([], { id: '', name: '书' }))).json.book;
    const savedCharacter = (await call(admin, 'POST', '/api/studio/rp/characters', { name: '带书角色', worldBookIds: [wb.id, '../bad'] })).json.character;
    assert.deepEqual(savedCharacter.worldBookIds, [wb.id]);
    const listed = (await call(admin, 'GET', '/api/studio/rp/characters')).json.characters.find(item => item.id === savedCharacter.id);
    assert.deepEqual(listed.worldBookIds, [wb.id]);
});
