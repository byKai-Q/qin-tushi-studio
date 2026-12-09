import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStudioServer } from '../server.mjs';
import { createStorageManager } from '../server/storage.mjs';
import { buildRpMessages, buildRpRequest, buildStoryboardContextPreview, getRpCachePolicy, moveStoryboardContextEntry, normalizeImportedPresetJson } from '../public/js/core/rp-engine.js';
import { parseMediaAndPromptTags } from '../public/js/core/tag-parser.js';

const entry = (name, position, content, extra = {}) => ({ name, position, content, role: 'system', ...extra });
const message = (role, content) => ({ role, content });
const image = content => `<image>${content}</image>`;
const video = content => `[video]${content}[/video]`;
const bundle = (picture, motion) => `<media>${image(picture)}\n${video(motion)}</media>`;

test('缓存优先历史窗口仅在超限时批量推进，普通追加保留已发送前缀', () => {
    const preset = { params: { max_history_messages: 30, cache_friendly: true }, entries: [entry('开场', 'top', '固定开场')] };
    const chatMessages = Array.from({ length: 41 }, (_, index) => ({
        id: `m${index + 1}`, role: index % 2 ? 'assistant' : 'user', content: `第 ${index + 1} 楼`,
    }));
    const compose = (count, historyWindow) => buildRpRequest({ preset, chatMessages: chatMessages.slice(0, count), historyWindow });
    const before = compose(29);
    const atLimit = compose(30, before.historyWindow);
    assert.equal(JSON.stringify(atLimit.messages.slice(0, -1)), JSON.stringify(before.messages));

    const trimmed = compose(31, atLimit.historyWindow);
    assert.deepEqual(trimmed.historyWindow.start, { id: 'm11', floor: 11 });
    assert.equal(trimmed.messages.length, 22);
    assert.equal(trimmed.messages[0].content, before.messages[0].content);
    const sameWindow = compose(40, JSON.parse(JSON.stringify(trimmed.historyWindow)));
    assert.equal(JSON.stringify(sameWindow.messages.slice(0, trimmed.messages.length)), JSON.stringify(trimmed.messages));
    assert.deepEqual(sameWindow.historyWindow, trimmed.historyWindow);
    assert.deepEqual(compose(41, sameWindow.historyWindow).historyWindow.start, { id: 'm21', floor: 21 });

    const deleted = buildRpRequest({ preset, chatMessages: chatMessages.slice(1, 31), historyWindow: trimmed.historyWindow });
    assert.deepEqual(deleted.messages, trimmed.messages);
    assert.deepEqual(deleted.historyWindow.start, { id: 'm11', floor: 10 });
});

test('缓存优先媒体仅随批量裁剪重新分配正数预算，零预算逐条生效', () => {
    const preset = { params: {
        max_history_messages: 14, max_history_image_prompts: 1, max_history_video_prompts: 0, cache_friendly: true,
    } };
    const chatMessages = Array.from({ length: 15 }, (_, index) => {
        const floor = index + 1;
        return { id: `m${floor}`, role: 'assistant', content: `正文 ${floor}\n${bundle(`画面 ${floor}`, `动作 ${floor}`)}` };
    });
    const original = structuredClone(chatMessages);
    const compose = (count, historyWindow) => buildRpRequest({ preset, chatMessages: chatMessages.slice(0, count), historyWindow });
    const initial = compose(13);
    assert.equal(initial.messages.filter(row => row.content.includes('<image>')).length, 1);
    const appended = compose(14, initial.historyWindow);
    assert.equal(JSON.stringify(appended.messages.slice(0, -1)), JSON.stringify(initial.messages));
    assert.equal(appended.messages.filter(row => row.content.includes('<image>')).length, 2);
    assert.doesNotMatch(appended.messages.at(-1).content, /\[video\]/);

    const trimmed = compose(15, appended.historyWindow);
    assert.deepEqual(trimmed.historyWindow.start, { id: 'm11', floor: 11 });
    assert.equal(trimmed.messages.filter(row => row.content.includes('<image>')).length, 1);
    assert.match(trimmed.messages.at(-1).content, /画面 15/);
    assert.doesNotMatch(trimmed.messages.at(-2).content, /画面 14/);
    assert.deepEqual(chatMessages, original);
});

test('旧自定义预设在已有聊天中默认稳定历史并保留世界书位置，显式关闭仍使用兼容窗口', () => {
    const preset = { params: { max_history_messages: 12, max_history_image_prompts: 1 } };
    const sessionKey = 'existing-chat';
    const chatMessages = Array.from({ length: 14 }, (_, index) => {
        const floor = index + 1;
        return {
            id: `m${floor}`, role: index % 2 ? 'assistant' : 'user',
            content: index % 2 ? `正文 ${floor} ${image(`画面 ${floor}`)}` : `天空 ${floor}`,
        };
    });
    const worldBooks = [{ id: 'weather', entries: [{ id: 'sky', keys: ['天空'], content: '天空设定', position: 'before_char', order: 1 }] }];
    const options = { preset, sessionKey, worldBooks, character: { name: '小猫' } };
    const compose = (count, historyWindow) => buildRpRequest({ ...options, chatMessages: chatMessages.slice(0, count), historyWindow });
    const atLimit = compose(12);
    const trimmed = compose(13, atLimit.historyWindow);
    const appended = compose(14, trimmed.historyWindow);
    assert.deepEqual(getRpCachePolicy(preset, sessionKey), { cacheFriendly: false, stableHistory: true });
    assert.deepEqual(trimmed.historyWindow.start, { id: 'm11', floor: 11 });
    assert.deepEqual(appended.historyWindow, trimmed.historyWindow);
    assert.equal(JSON.stringify(appended.messages.slice(0, -1)), JSON.stringify(trimmed.messages));
    assert.equal(appended.messages[0].content, '天空设定');
    assert.doesNotMatch(appended.messages.at(-1).content, /\[系统注释\]/);

    const explicitlyDisabled = { ...preset, params: { ...preset.params, cache_friendly: false } };
    const off = buildRpRequest({ ...options, preset: explicitlyDisabled, chatMessages, historyWindow: appended.historyWindow });
    assert.deepEqual(getRpCachePolicy(explicitlyDisabled, sessionKey), { cacheFriendly: false, stableHistory: false });
    assert.equal(off.historyWindow, null);
    assert.match(off.messages[2].content, /天空 3/);
    assert.doesNotMatch(off.messages.at(-3).content, /<image>/);
});

test('旧账号的内置分镜预设启用缓存优先，显式关闭和用户自定义预设保留原设置', async t => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-rp-preset-cache-'));
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
    const storage = createStorageManager(dataDir);
    const userId = 'local_owner';
    const original = await storage.listPresets(userId);
    const presetDir = path.join(dataDir, 'users', userId, 'presets');
    for (const { id, ...preset } of original) {
        delete preset.params.cache_friendly;
        await fs.writeFile(path.join(presetDir, `${id}.json`), JSON.stringify({ id, ...preset }));
    }
    const migrated = await storage.listPresets(userId);
    assert.ok(migrated.length >= 2 && migrated.every(preset => preset.params.cache_friendly === true));
    const edited = await storage.savePreset(userId, { ...migrated[0], params: { ...migrated[0].params, cache_friendly: false } });
    assert.equal(edited.params.cache_friendly, false);
    const custom = await storage.savePreset(userId, { name: '用户预设' });
    const reloaded = new Map((await storage.listPresets(userId)).map(preset => [preset.id, preset]));
    assert.equal(reloaded.get(edited.id).params.cache_friendly, false);
    assert.equal(reloaded.get(custom.id).params.cache_friendly, undefined);
});

test('分镜预览的条例、角色卡、历史楼层、深度和草稿与发送顺序一致', () => {
    const preset = {
        params: { max_history_messages: 4, max_tokens: 8064 },
        entries: [
            entry('片尾', 'depth', '片尾条例', { depth: 0 }),
            entry('片头', 'top', '片头条例：{{user}}指导{{char}}'),
            entry('跳过', 'top', '停用的条例', { enabled: false }),
            entry('导演指示', 'depth', '深度条例', { depth: 1 }),
            entry('格式', 'after_char', '使用 {{image_start}}画面{{image_end}}'),
        ],
    };
    const character = { name: '阿灯', description: '听从{{user}}', visualPrompt: '红色围巾', customFields: [{ key: '道具', value: '剧本' }] };
    const chatMessages = [message('user', '第一楼'), message('assistant', '第二楼'), message('user', '第三楼')];
    const draft = '请补写下一镜';
    const options = {
        preset, character, chatMessages, userName: '小岑', userPersona: '故事导演', provider: 'openai_compat', draft,
        tagConfig: { startTag: '<frame>', endTag: '</frame>' },
    };
    const preview = buildStoryboardContextPreview(options);
    const assembled = buildRpMessages({ ...options, draft: '', chatMessages: [...chatMessages, message('user', draft)] });

    assert.deepEqual(assembled.map(part => part.role), ['system', 'system', 'system', 'user', 'assistant', 'user', 'system', 'user', 'system']);
    assert.equal(assembled[0].content, '片头条例：小岑指导阿灯');
    assert.match(assembled[1].content, /听从小岑[\s\S]*红色围巾[\s\S]*道具：剧本[\s\S]*故事导演/);
    assert.equal(assembled[2].content, '使用 <frame>画面</frame>');
    assert.deepEqual(assembled.slice(3).map(part => part.content), ['第一楼', '第二楼', '第三楼', '深度条例', draft, '片尾条例']);
    assert.deepEqual(preview.parts.map(({ kind }) => kind), ['top', 'character', 'after_char', 'chat', 'chat', 'chat', 'depth', 'draft', 'depth']);
    assert.deepEqual(preview.parts.map(({ role }) => role), assembled.map(({ role }) => role));
    assert.deepEqual(preview.parts.map(({ requestIndex }) => requestIndex), assembled.map((_, index) => index + 1));
    assert.deepEqual(preview.parts.filter(({ kind }) => kind === 'chat').map(({ floor }) => floor), [1, 2, 3]);
    assert.equal(preview.parts.find(({ kind }) => kind === 'draft').floor, 4);
    assert.deepEqual(preview.parts.filter(({ kind }) => kind === 'depth').map(({ depth }) => depth), [1, 0]);
    assert.ok(preview.parts.every(({ label, tokens }) => label && Number.isInteger(tokens) && tokens > 0));
    assert.equal(preview.totalTokens, preview.parts.reduce((sum, part) => sum + part.tokens, 0));
    assert.equal(preview.maxOutputTokens, 8064);
    assert.equal(preview.history.messages, 3);

    const shortened = buildStoryboardContextPreview({ ...options, draft: '', preset: { ...preset, params: { max_history_messages: 2 } } });
    assert.deepEqual(shortened.parts.filter(({ kind }) => kind === 'chat').map(({ floor }) => floor), [2, 3]);
    assert.equal(shortened.history.messages, 2);
});

test('预设主列表在实际发送位置展示固定内容和条例，保留重名、空白与停用条例', () => {
    const entries = [
        entry('同名条例', 'depth', '两条对白之间', { id: 'depth-rule', depth: 1 }),
        entry('同名条例', 'top', '顶层交代', { id: 'top-rule' }),
        entry('同名条例', 'top', '  \n', { id: 'empty-rule' }),
        entry('同名条例', 'after_char', '已停用的内容', { id: 'disabled-rule', enabled: false }),
        entry('同名条例', 'after_char', '角色卡之后', { id: 'after-rule' }),
    ];
    const character = {
        name: '阿灯', tagline: '灯光师', description: '听从{{user}}', personality: '语速平稳',
        scenario: '夜晚片场', visualPrompt: '红色围巾', customFields: [{ key: '道具', value: '剧本' }],
        firstMessage: '开场白属于聊天历史',
    };
    const options = {
        preset: { entries }, character, userName: '小岑', userPersona: '故事导演', provider: 'openai_compat',
        chatMessages: [message('assistant', character.firstMessage), message('user', '请开始拍摄')],
    };
    const { sections, parts, totalTokens } = buildStoryboardContextPreview(options);
    assert.deepEqual(sections.map(({ kind }) => kind), ['top', 'top', 'character', 'after_char', 'after_char', 'chat', 'depth', 'chat']);
    assert.deepEqual(sections.filter(({ included }) => included).map(({ role, content }) => ({ role, content })), buildRpMessages(options));
    assert.deepEqual(sections.map(({ requestIndex }) => requestIndex), [1, null, 2, null, 3, 4, 5, 6]);
    assert.deepEqual(sections.filter(({ entryIndex }) => entryIndex != null).map(({ entryId, entryIndex }) => [entryId, entryIndex]), [
        ['top-rule', 1], ['empty-rule', 2], ['disabled-rule', 3], ['after-rule', 4], ['depth-rule', 0],
    ]);
    assert.deepEqual(sections.filter(({ included }) => !included).map(({ enabled, tokens, requestIndex }) => [enabled, tokens, requestIndex]), [
        [true, 0, null], [false, 0, null],
    ]);
    assert.equal(sections.find(({ entryId }) => entryId === 'disabled-rule').content, '已停用的内容');
    const card = sections.find(({ kind }) => kind === 'character');
    assert.deepEqual(card.components.map(({ label }) => label), [
        '角色名称', '简介', '角色设定', '性格与语气', '场景背景', '固定视觉外貌', '自定义设定', '用户人设',
    ]);
    assert.equal(card.components.map(({ content }) => content).join('\n\n'), card.content);
    assert.ok(card.components.every(({ tokens }) => Number.isInteger(tokens) && tokens > 0));
    assert.match(card.content, /听从小岑/);
    assert.doesNotMatch(card.content, /开场白属于聊天历史/);
    assert.deepEqual(sections.filter(({ kind }) => kind === 'chat').map(({ floor, content }) => [floor, content]), [
        [1, character.firstMessage], [2, '请开始拍摄'],
    ]);
    assert.equal(totalTokens, parts.reduce((sum, { tokens }) => sum + tokens, 0));
    assert.equal(totalTokens, sections.reduce((sum, { tokens }) => sum + tokens, 0));
});

test('角色卡或聊天历史为空时主列表保留固定行，不消耗请求段号和 Token', () => {
    const options = {
        preset: { entries: [entry('片头', 'top', '设定开头'), entry('片尾', 'depth', '尾部条例', { depth: 0 })] },
        provider: 'openai_compat',
    };
    const { sections } = buildStoryboardContextPreview(options);
    assert.deepEqual(sections.map(({ kind, included, requestIndex }) => [kind, included, requestIndex]), [
        ['top', true, 1], ['character', false, null], ['history', false, null], ['depth', true, 2],
    ]);
    assert.deepEqual(sections.filter(({ included }) => !included).map(({ tokens, content }) => [tokens, content]), [[0, ''], [0, '']]);
    assert.deepEqual(sections.filter(({ included }) => included).map(({ role, content }) => ({ role, content })), buildRpMessages(options));

    const draft = '揭示下一镜';
    const withDraft = buildStoryboardContextPreview({ ...options, draft });
    assert.deepEqual(withDraft.sections.map(({ kind, requestIndex }) => [kind, requestIndex]), [
        ['top', 1], ['character', null], ['history', null], ['draft', 2], ['depth', 3],
    ]);
    assert.deepEqual(withDraft.sections.filter(({ included }) => included).map(({ role, content }) => ({ role, content })),
        buildRpMessages({ ...options, chatMessages: [message('user', draft)] }));
});

function moveEntry(options, id, direction) {
    const index = options.preset.entries.findIndex(item => item.id === id);
    const entries = moveStoryboardContextEntry(options, index, direction);
    assert.ok(entries, `条例 ${id} 应能${direction > 0 ? '下移' : '上移'}`);
    return { ...options, preset: { ...options.preset, entries } };
}

const sentContents = options => buildRpMessages(options).map(({ content }) => content);

test('最后一条顶层条例可跨角色卡下移再上移，保留设置及实际发送顺序', () => {
    const moving = entry('片头条例', 'top', '跟着第一条顶层规则', { id: 'moving', depth: 12, enabled: true, role: 'assistant' });
    const entries = [
        entry('先发规则', 'top', '第一条顶层规则', { id: 'opening' }),
        moving,
        entry('角色后条例', 'after_char', '固定补充规则', { id: 'following' }),
    ];
    const original = { preset: { entries }, character: { name: '小陆' } };
    const originalMessages = sentContents(original);
    const down = moveEntry(original, 'moving', 1);
    const moved = down.preset.entries.find(item => item.id === 'moving');
    assert.deepEqual(moved, { ...moving, position: 'after_char' });
    assert.equal(original.preset.entries[1].position, 'top');
    assert.deepEqual(sentContents(down), [originalMessages[0], originalMessages[2], originalMessages[1], originalMessages[3]]);
    assert.deepEqual(down.preset.entries.filter(({ id }) => id !== 'moving'), [entries[0], entries[2]]);
    const back = moveEntry(down, 'moving', -1);
    assert.deepEqual(back.preset.entries, entries);
    assert.deepEqual(sentContents(back), originalMessages);
});

test('移动条例一次跨过相邻聊天块，双向调整与实际发送结果一致', () => {
    const moving = entry('移动规则', 'after_char', '检查这一镜', { id: 'moving' });
    const chatMessages = [message('user', '问候'), message('assistant', '回复'), message('user', '补充')];
    const options = { preset: { entries: [moving] }, character: { name: '阿灯' }, chatMessages };
    const characterMessage = '# 角色名称：阿灯';
    assert.deepEqual(sentContents(options), [characterMessage, moving.content, '问候', '回复', '补充']);
    const below = moveEntry(options, 'moving', 1);
    assert.deepEqual(below.preset.entries[0], { ...moving, position: 'depth', depth: 0 });
    assert.deepEqual(sentContents(below), [characterMessage, '问候', '回复', '补充', moving.content]);
    const above = moveEntry(below, 'moving', -1);
    assert.deepEqual(sentContents(above), sentContents(options));
    assert.deepEqual(above.preset.entries[0], { ...moving, position: 'depth', depth: 3 });
});

test('深度不同的条例可先跨过聊天楼层再与相邻条例换位，其他条例保持原设置', () => {
    const moving = entry('较早规则', 'depth', '规则甲', { id: 'moving', depth: 3, role: 'user', enabled: true });
    const neighbor = entry('后置规则', 'depth', '规则乙', { id: 'neighbor', depth: 1, role: 'assistant' });
    const options = {
        preset: { entries: [moving, neighbor] },
        chatMessages: [message('user', '第一楼'), message('assistant', '第二楼'), message('user', '第三楼')],
    };
    assert.deepEqual(sentContents(options), ['规则甲', '第一楼', '第二楼', '规则乙', '第三楼']);
    const nextToNeighbor = moveEntry(options, 'moving', 1);
    assert.deepEqual(sentContents(nextToNeighbor), ['第一楼', '第二楼', '规则甲', '规则乙', '第三楼']);
    const swapped = moveEntry(nextToNeighbor, 'moving', 1);
    assert.deepEqual(buildRpMessages(swapped), [message('user', '第一楼'), message('assistant', '第二楼'),
        message('assistant', '规则乙'), message('user', '规则甲'), message('user', '第三楼')]);
    assert.deepEqual(swapped.preset.entries, [neighbor, { ...moving, depth: 1 }]);
    assert.deepEqual(options.preset.entries, [moving, neighbor]);
});

test('历史为空或很短时可跨占位并保持现有高深度条例的设置', () => {
    const moving = entry('移动规则', 'after_char', '规则甲', { id: 'moving', depth: 8, enabled: true });
    const deep = entry('深度规则', 'depth', '规则乙', { id: 'deep', depth: 20 });
    const empty = { preset: { entries: [moving, deep] } };
    const belowPlaceholder = moveEntry(empty, 'moving', 1);
    assert.deepEqual(buildStoryboardContextPreview(belowPlaceholder).sections.map(({ kind, entryId }) => entryId || kind),
        ['character', 'history', 'moving', 'deep']);
    assert.deepEqual(sentContents(belowPlaceholder), ['规则甲', '规则乙']);
    assert.deepEqual(belowPlaceholder.preset.entries.find(({ id }) => id === 'deep'), deep);
    assert.deepEqual(belowPlaceholder.preset.entries.find(({ id }) => id === 'moving'), { ...moving, position: 'depth', depth: 20 });
    const short = { ...belowPlaceholder, chatMessages: [message('user', '唯一的话')] };
    const swapped = moveEntry(short, 'moving', 1);
    assert.deepEqual(sentContents(swapped), ['规则乙', '规则甲', '唯一的话']);
    assert.deepEqual(swapped.preset.entries.find(({ id }) => id === 'deep'), deep);
    const back = moveEntry(belowPlaceholder, 'moving', -1);
    assert.deepEqual(buildStoryboardContextPreview(back).sections.map(({ kind, entryId }) => entryId || kind),
        ['character', 'moving', 'history', 'deep']);
    assert.equal(back.preset.entries.find(({ id }) => id === 'moving').position, 'after_char');
});

test('Gemini 系统条例可跨同段角色卡，系统和对话边界不移动或改角色', () => {
    const system = entry('系统条例', 'top', '系统词', { id: 'system' });
    const user = entry('用户条例', 'top', '用户词', { id: 'user', role: 'user' });
    const options = {
        provider: 'gemini', preset: { entries: [user, system] }, character: { name: '阿岸' },
        chatMessages: [message('assistant', '上一句对话')],
    };
    const belowCard = moveEntry(options, 'system', 1);
    const { sections } = buildStoryboardContextPreview(belowCard);
    assert.deepEqual(sections.map(({ kind, entryId, section }) => [entryId || kind, section]), [
        ['character', 'system'], ['system', 'system'], ['user', 'conversation'], ['chat', 'conversation'],
    ]);
    const systemsIndex = belowCard.preset.entries.findIndex(({ id }) => id === 'system');
    const userIndex = belowCard.preset.entries.findIndex(({ id }) => id === 'user');
    assert.equal(moveStoryboardContextEntry(belowCard, systemsIndex, 1), null);
    assert.equal(moveStoryboardContextEntry(belowCard, userIndex, -1), null);
    const movedUser = moveEntry(belowCard, 'user', 1);
    assert.deepEqual(movedUser.preset.entries.find(({ id }) => id === 'user'), { ...user, position: 'depth', depth: 0 });
    assert.deepEqual(buildStoryboardContextPreview(movedUser).sections.map(({ kind, entryId }) => entryId || kind),
        ['character', 'system', 'chat', 'user']);
    const restored = moveEntry(belowCard, 'system', -1);
    assert.deepEqual(buildRpMessages(restored), buildRpMessages(options));
});

test('图片和视频历史预算各自按最近的提示词回填，保留聊天楼层和正文', () => {
    const chatMessages = [
        message('assistant', `旧分镜之前\n<media>${image('旧画面九山')}\n卡片里的备注\n${video('旧动作九山')}</media>\n旧分镜之后`),
        message('user', `导演原样引用 ${image('人工引用画面')} 作为聊天正文`),
        message('assistant', `中间正文\n${bundle('中间画面松石', '中间动作松石')}\n这句也保留`),
        message('assistant', `最新正文\n${image('稍早画面铅笔')}\n${image('最新画面玻璃')}\n镜头之间的过场\n${video('最新动作玻璃')}\n最后一句`),
    ];
    const original = structuredClone(chatMessages);
    const run = (max_history_image_prompts, max_history_video_prompts) => ({
        chatMessages,
        preset: { params: { max_history_image_prompts, max_history_video_prompts } },
    });
    const scoped = run(1, 2);
    const scopedPreview = buildStoryboardContextPreview(scoped);
    const sent = buildRpMessages(scoped);

    assert.deepEqual(scopedPreview.history, { messages: 4, imagePrompts: 1, videoPrompts: 2, availableImagePrompts: 4, availableVideoPrompts: 3 });
    assert.deepEqual(scopedPreview.parts.map(({ floor, imagePrompts, videoPrompts }) => [floor, imagePrompts, videoPrompts]), [
        [1, 0, 0], [2, 0, 0], [3, 0, 1], [4, 1, 1],
    ]);
    assert.equal(sent.length, 4);
    assert.match(sent[0].content, /旧分镜之前[\s\S]*卡片里的备注[\s\S]*旧分镜之后/);
    assert.doesNotMatch(sent[0].content, /旧画面九山|旧动作九山/);
    assert.equal(sent[1].content, original[1].content);
    assert.match(sent[2].content, /中间正文[\s\S]*\[video\]中间动作松石\[\/video\][\s\S]*这句也保留/);
    assert.doesNotMatch(sent[2].content, /中间画面松石/);
    assert.match(sent[3].content, /最新正文[\s\S]*<image>最新画面玻璃<\/image>[\s\S]*镜头之间的过场[\s\S]*\[video\]最新动作玻璃\[\/video\][\s\S]*最后一句/);
    assert.doesNotMatch(sent[3].content, /稍早画面铅笔/);

    const imagesOnly = buildRpMessages(run(null, 0));
    assert.match(imagesOnly[2].content, /<image>中间画面松石<\/image>/);
    assert.doesNotMatch(imagesOnly[2].content, /中间动作松石/);
    const videosOnly = buildRpMessages(run(0, null));
    assert.match(videosOnly[2].content, /\[video\]中间动作松石\[\/video\]/);
    assert.doesNotMatch(videosOnly[2].content, /中间画面松石/);
    assert.deepEqual(buildRpMessages(run(null, null)), original);

    const absent = run(0, 0);
    const noMedia = buildRpMessages(absent);
    assert.equal(noMedia.length, 4);
    assert.match(noMedia[3].content, /最新正文[\s\S]*镜头之间的过场[\s\S]*最后一句/);
    assert.doesNotMatch(noMedia[3].content, /最新画面玻璃|最新动作玻璃/);
    assert.equal(noMedia[1].content, original[1].content);
    const noMediaPreview = buildStoryboardContextPreview(absent);
    assert.equal(noMediaPreview.history.imagePrompts, 0);
    assert.equal(noMediaPreview.history.videoPrompts, 0);
    assert.ok(noMediaPreview.totalTokens < scopedPreview.totalTokens);
    assert.deepEqual(chatMessages, original);
});

test('分镜链预算只计一次共享帧，裁掉首帧时视频不会借错图', () => {
    const chain = `前文<media>${image('首帧')}${video('第一段')}动作备注${image('共享帧')}${video('第二段')}${image('尾帧')}</media>后文`;
    const chatMessages = [message('assistant', chain)];
    const run = (images, videos) => ({
        chatMessages, preset: { params: { max_history_image_prompts: images, max_history_video_prompts: videos } },
    });
    assert.equal(buildRpMessages(run(null, null))[0].content, chain);
    assert.deepEqual(buildStoryboardContextPreview(run(null, null)).history, {
        messages: 1, imagePrompts: 3, videoPrompts: 2, availableImagePrompts: 3, availableVideoPrompts: 2,
    });
    const retained = buildRpMessages(run(2, 2))[0].content;
    const pairs = parseMediaAndPromptTags(retained).map(card => [card.prompt, card.videoPrompt, card.lastFrameSlot]);
    assert.deepEqual(pairs, [['', '第一段', undefined], ['共享帧', '第二段', 2], ['尾帧', '', undefined]]);
    assert.match(retained, /前文[\s\S]*动作备注[\s\S]*后文/);
    const detached = parseMediaAndPromptTags(buildRpMessages(run(1, 2))[0].content);
    assert.deepEqual(detached.map(card => [card.prompt, card.videoPrompt, card.lastFrameSlot]), [
        ['', '第一段', undefined], ['', '第二段', undefined], ['尾帧', '', undefined],
    ]);
    assert.equal(buildRpMessages(run(0, 0))[0].content, '前文动作备注后文');
    assert.equal(chatMessages[0].content, chain);
});

test('切换候选时按各自旧标签快照裁剪，旧消息回退至旧捕捉配置', () => {
    const previous = { startTag: '<still>', endTag: '</still>', videoStartTag: '<motion>', videoEndTag: '</motion>' };
    const alternate = { startTag: '〈画〉', endTag: '〈/画〉', videoStartTag: '〈动〉', videoEndTag: '〈/动〉' };
    const tagConfig = { startTag: '<new-image>', endTag: '</new-image>', videoStartTag: '<new-video>', videoEndTag: '</new-video>' };
    const legacyTagConfig = { startTag: '<older-picture>', endTag: '</older-picture>' };
    const swipes = [
        '候选一对话<still>铁塔画面</still><motion>铁塔动作</motion>候选一收尾',
        '候选二对话〈画〉木桥画面〈/画〉〈动〉木桥动作〈/动〉候选二收尾',
    ];
    for (const activeSwipe of [0, 1]) {
        const options = {
            preset: { params: { max_history_image_prompts: 0, max_history_video_prompts: 1 } },
            tagConfig, legacyTagConfig,
            chatMessages: [
                message('assistant', '没有快照的对白<older-picture>古董画面</older-picture>尾声'),
                { role: 'assistant', content: swipes[activeSwipe], swipes, activeSwipe, swipeTagConfigs: [previous, alternate] },
            ],
        };
        const [legacy, selected] = buildRpMessages(options);
        assert.match(legacy.content, /没有快照的对白[\s\S]*尾声/);
        assert.doesNotMatch(legacy.content, /古董画面/);
        assert.match(selected.content, activeSwipe ? /候选二对话〈动〉木桥动作〈\/动〉候选二收尾/ : /候选一对话<motion>铁塔动作<\/motion>候选一收尾/);
        assert.doesNotMatch(selected.content, /铁塔画面|木桥画面/);
        const { history } = buildStoryboardContextPreview(options);
        assert.equal(history.availableImagePrompts, 2);
        assert.equal(history.availableVideoPrompts, 1);
    }
});

async function listen(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return `http://127.0.0.1:${server.address().port}`;
}

test('原生预设导入与保存保留 0、无限预算和自定义捕捉，Gemini 实际请求将系统条例置顶', async t => {
    const raw = {
        format: 'qin-rp-preset', name: '镜头发送预设',
        mediaCapture: { mode: 'tag_pair', startTag: '<画面>', endTag: '</画面>', mediaStartTag: '<分镜>', mediaEndTag: '</分镜>', videoStartTag: '<镜头>', videoEndTag: '</镜头>', caseSensitive: true },
        params: { temperature: 0, top_p: '0', max_history_image_prompts: 0, max_history_video_prompts: null, max_tokens: 4096 },
        entries: [
            entry('开场系统', 'top', '开场系统'),
            entry('第二楼前的系统条例', 'depth', '深度系统', { depth: 1 }),
        ],
    };
    const imported = normalizeImportedPresetJson(raw);
    assert.deepEqual(imported.mediaCapture, raw.mediaCapture);
    assert.equal(imported.params.max_history_image_prompts, 0);
    assert.equal(imported.params.max_history_video_prompts, null);

    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-storyboard-context-'));
    const servers = [];
    t.after(async () => {
        for (const server of servers.reverse()) {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
        assert.match(path.relative(os.tmpdir(), dataDir), /^qin-storyboard-context-[^\\/]+$/);
        await fs.rm(dataDir, { recursive: true, force: true });
    });

    const requests = [];
    const gemini = http.createServer(async (req, res) => {
        let rawBody = '';
        for await (const chunk of req) rawBody += chunk;
        requests.push(JSON.parse(rawBody));
        res.writeHead(200, { 'content-type': 'application/json' });
        const result = req.url.endsWith('/chat/completions')
            ? { choices: [{ message: { content: '模拟分镜' }, finish_reason: 'stop' }] }
            : { candidates: [{ content: { parts: [{ text: '模拟分镜' }] }, finishReason: 'STOP' }] };
        res.end(JSON.stringify(result));
    });
    servers.push(gemini);
    const baseUrl = await listen(gemini);
    const studio = createStudioServer({ dataDir, upstreamOrigins: [baseUrl] });
    servers.push(studio);
    const origin = await listen(studio);
    const post = (route, payload) => fetch(origin + route, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    });

    const created = await post('/api/studio/rp/presets', imported);
    assert.equal(created.status, 200);
    const { preset } = await created.json();
    const { presets } = await (await fetch(origin + '/api/studio/rp/presets')).json();
    assert.deepEqual(presets.find(({ id }) => id === preset.id), preset);
    assert.deepEqual(preset.mediaCapture, raw.mediaCapture);
    assert.equal(preset.params.max_history_image_prompts, 0);
    assert.equal(preset.params.max_history_video_prompts, null);
    assert.equal(preset.params.temperature, 0);
    assert.equal(preset.params.top_p, 0);

    const options = {
        preset, character: { name: '阿岸' }, tagConfig: preset.mediaCapture,
        chatMessages: [message('user', '第一楼对白'), message('user', '第二楼对白')],
        provider: 'gemini',
    };
    const preview = buildStoryboardContextPreview(options);
    const messages = buildRpMessages(options);
    assert.deepEqual(messages.map(({ role }) => role), ['system', 'system', 'user', 'system', 'user']);
    assert.deepEqual(preview.parts.map(({ kind }) => kind), ['top', 'character', 'depth', 'chat', 'chat']);
    assert.deepEqual(preview.parts.map(({ section, requestIndex }) => [section, requestIndex]), [
        ['system', 1], ['system', 1], ['system', 1], ['conversation', 2], ['conversation', 2],
    ]);
    assert.deepEqual(preview.sections.filter(({ included }) => included).map(({ kind, section, requestIndex }) => [kind, section, requestIndex]), [
        ['top', 'system', 1], ['character', 'system', 1], ['depth', 'system', 1], ['chat', 'conversation', 2], ['chat', 'conversation', 2],
    ]);
    const fallback = buildStoryboardContextPreview({ ...options, chatMessages: [] });
    assert.deepEqual(fallback.parts.map(({ kind, requestIndex }) => [kind, requestIndex]), [
        ['top', 1], ['character', 1], ['depth', 1], ['fallback', 2],
    ]);
    const result = await post('/api/studio/llm/chat', {
        provider: 'gemini', baseUrl, apiKey: 'local-test-key', model: 'test', stream: false,
        temperature: preset.params.temperature, top_p: preset.params.top_p,
        max_tokens: preview.maxOutputTokens, messages,
    });
    assert.equal(result.status, 200);
    assert.match(await result.text(), /模拟分镜/);
    assert.deepEqual(requests, [{
        systemInstruction: { parts: [{ text: `开场系统\n\n${messages[1].content}\n\n深度系统` }] },
        contents: [{ role: 'user', parts: [{ text: '第一楼对白\n\n第二楼对白' }] }],
        generationConfig: { temperature: 0, topP: 0, maxOutputTokens: 4096 },
    }]);
    assert.equal(preview.sections.filter(({ section }) => section === 'system').map(({ content }) => content).join('\n\n'),
        requests[0].systemInstruction.parts[0].text);
    const fallbackResponse = await post('/api/studio/llm/chat', {
        provider: 'gemini', baseUrl, apiKey: 'local-test-key', model: 'test', stream: false,
        temperature: null, top_p: '',
        messages: buildRpMessages({ ...options, chatMessages: [] }),
    });
    assert.equal(fallbackResponse.status, 200);
    await fallbackResponse.text();
    assert.deepEqual(requests[1].contents, [{ role: 'user', parts: [{ text: '请继续。' }] }]);
    assert.deepEqual(requests[1].generationConfig, { temperature: 0.85, topP: 0.92, maxOutputTokens: 2048 });

    const cacheFriendlyPreset = normalizeImportedPresetJson({
        ...raw, params: { ...raw.params, cache_friendly: true },
    });
    const savedCachePreset = (await (await post('/api/studio/rp/presets', cacheFriendlyPreset)).json()).preset;
    assert.equal(savedCachePreset.params.cache_friendly, true);
    const cachedOptions = {
        ...options, preset: savedCachePreset,
        sessionKey: 'chat-test',
        worldBooks: [{ id: 'test', entries: [{ id: 'second', keys: ['第二楼'], content: '世界书尾注', order: 0, position: 'before_char' }] }],
    };
    const cachedMessages = buildRpMessages(cachedOptions);
    const cachedResponse = await post('/api/studio/llm/chat', {
        provider: 'gemini', baseUrl, apiKey: 'local-test-key', model: 'test', stream: false,
        cacheFriendly: true, messages: cachedMessages,
    });
    assert.equal(cachedResponse.status, 200);
    await cachedResponse.text();
    const { systemInstruction, contents } = requests[2];
    assert.equal(systemInstruction.parts[0].text, `开场系统\n\n${messages[1].content}`);
    assert.deepEqual(contents, [{ role: 'user', parts: [
        { text: '第一楼对白' },
        { text: '[系统注释]\n深度系统\n[/系统注释]' },
        { text: '第二楼对白' },
        { text: '[系统注释]\n世界书尾注\n[/系统注释]' },
    ] }]);
    assert.deepEqual(buildStoryboardContextPreview(cachedOptions).sections
        .filter(row => row.included && row.section === 'conversation').map(row => row.content),
    contents[0].parts.map(part => part.text));

    for (const chatMessages of [options.chatMessages.slice(0, 1), options.chatMessages]) {
        const legacyPayload = { ...options, chatMessages, sessionKey: 'legacy-chat' };
        const response = await post('/api/studio/llm/chat', {
            provider: 'gemini', baseUrl, apiKey: 'local-test-key', model: 'test', stream: false,
            ...getRpCachePolicy(legacyPayload.preset, legacyPayload.sessionKey),
            messages: buildRpMessages(legacyPayload),
        });
        assert.equal(response.status, 200);
        await response.text();
    }
    assert.deepEqual(requests[4].systemInstruction, requests[3].systemInstruction);
    assert.deepEqual(requests[4].systemInstruction, requests[0].systemInstruction);
    assert.equal(JSON.stringify(requests[4].contents[0].parts.slice(0, 1)), JSON.stringify(requests[3].contents[0].parts));
    assert.deepEqual(requests[4].contents[0].parts, [{ text: '第一楼对白' }, { text: '第二楼对白' }]);

    const relayOptions = { ...cachedOptions, provider: 'openai_compat' };
    const relayMessages = buildRpMessages(relayOptions);
    const relayRequest = {
        provider: relayOptions.provider, baseUrl, apiKey: 'local-test-key',
        model: 'gemini-via-relay', stream: false, messages: relayMessages,
    };
    for (const cacheFriendly of [true, false]) {
        const response = await post('/api/studio/llm/chat', { ...relayRequest, cacheFriendly });
        assert.equal(response.status, 200);
        await response.text();
    }
    assert.deepEqual(requests[5].messages.slice(0, 2), messages.slice(0, 2));
    assert.deepEqual(requests[5].messages.slice(2), [
        message('user', '第一楼对白'),
        message('user', '[系统注释]\n深度系统\n[/系统注释]'),
        message('user', '第二楼对白'),
        message('user', '[系统注释]\n世界书尾注\n[/系统注释]'),
    ]);
    assert.deepEqual(buildStoryboardContextPreview(relayOptions).sections
        .filter(row => row.included).map(({ role, content }) => ({ role, content })), requests[5].messages);
    assert.deepEqual(requests[6].messages, relayMessages.map(({ role, content }) => ({ role, content })));
});
