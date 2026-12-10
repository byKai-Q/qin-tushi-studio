import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMediaAndPromptTags, streamingProsePrefix } from '../public/js/core/tag-parser.js';
import { buildRpMessages, normalizeImportedPresetJson } from '../public/js/core/rp-engine.js';

import { migrateMessageCardHistory } from '../server/storyboard-media.mjs';

const CFG = {
    tagMode: 'tag_pair',
    startTag: '<image>',
    endTag: '</image>',
    videoEnabled: true,
    mediaStartTag: '<media>',
    mediaEndTag: '</media>',
    videoStartTag: '[video]',
    videoEndTag: '[/video]',
};

test('分镜标签：配置为 <image> 时兼容模型输出的 [image]（媒体包内外都能识别出画面提示词）', () => {
    const inside = parseMediaAndPromptTags('<media>\n[image]\n{1boy, 1girl}\n[/image]\n[video]\n- 递纸巾\n[/video]\n</media>', CFG);
    assert.equal(inside.length, 1);
    assert.equal(inside[0].kind, 'media_bundle');
    assert.match(inside[0].prompt, /1boy, 1girl/);
    assert.match(inside[0].videoPrompt, /递纸巾/);

    const bare = parseMediaAndPromptTags('前文 [image]{rainy alley}[/image] 后文', CFG);
    assert.equal(bare.length, 1);
    assert.match(bare[0].prompt, /rainy alley/);

    // 配置的写法优先：两种都存在时不重复出卡
    const both = parseMediaAndPromptTags('<image>{a}</image> [image]{b}[/image]', CFG);
    assert.deepEqual(both.map(x => x.prompt.replace(/[{}]/g, '')), ['a']);

    // 自定义正则模式不做括号猜测
    assert.equal(parseMediaAndPromptTags('[image]{x}[/image]', { ...CFG, mode: 'regex', regexPattern: '<pic>(.*?)</pic>' }).length, 0);
});

test('回复截断时已写完的画面和视频词草稿收进同一张卡，完整标签后的叙事保留', () => {
    const prefix = '前文。\n<media>[image]第一镜[/image][video]摇镜[/video]</media>\n中段。\n';
    const shot = '<media>\n[image]第二镜[/image]';
    const truncated = prefix + shot + '\n[video]\n未写完的运镜';
    const [first, second] = parseMediaAndPromptTags(truncated, CFG);
    assert.equal(first.kind, 'media_bundle');
    assert.equal(second.index, 1);
    assert.equal(second.kind, 'media_bundle');
    assert.equal(second.prompt, '第二镜');
    assert.equal(second.videoPrompt, '未写完的运镜');
    assert.equal(second.videoIncomplete, true);
    assert.equal(second.startOffset, prefix.length);
    assert.equal(second.endOffset, truncated.length);
    assert.equal(second.rawMatch, truncated.slice(second.startOffset, second.endOffset));

    for (const closing of ['[/video]', '[/video]</media>']) {
        const continued = truncated + closing + '\n后文。';
        const matches = parseMediaAndPromptTags(continued, CFG);
        assert.equal(matches.length, 2);
        assert.equal(continued.slice(matches[1].endOffset), '\n后文。');
        assert.equal(matches[1].videoPrompt, second.videoPrompt);
        assert.ok(!matches[1].videoIncomplete);
    }
    const imageOnly = prefix + shot + '\n后文。';
    const last = parseMediaAndPromptTags(imageOnly, CFG).at(-1);
    assert.equal(last.hasVideo, false);
    assert.equal(imageOnly.slice(last.endOffset), '\n后文。');
    const nextScene = imageOnly + '<media>[image]第三镜[/image][video]远景[/video]</media>';
    const scenes = parseMediaAndPromptTags(nextScene, CFG);
    assert.deepEqual(scenes.map(x => x.prompt), ['第一镜', '第二镜', '第三镜']);
    assert.equal(nextScene.slice(scenes[1].endOffset, scenes[2].startOffset), '\n后文。');
});

test('流式正文只显示未完成标签前的叙事，尊重配置标签和普通正文', () => {
    assert.equal(streamingProsePrefix('前文。\n<media>\n[image]画面', CFG), '前文。\n');
    assert.equal(streamingProsePrefix('前文。 [image]画面', CFG), '前文。 ');
    assert.equal(streamingProsePrefix('后文。', CFG), '后文。');
    assert.equal(streamingProsePrefix('前文。<image>描述</image>后文。', CFG), '前文。<image>描述</image>后文。');
    assert.equal(streamingProsePrefix('前文。[[镜头]]描述', { ...CFG, startTag: '[[镜头]]', endTag: '[[结束]]' }), '前文。');
    assert.equal(streamingProsePrefix('前文。[image]描述', { ...CFG, mode: 'regex' }), '前文。[image]描述');
});

test('分镜读取 Markdown 代码字面内容时忽略假标签，原文区间按 UTF-16 保留', () => {
    const lines = [
        '开头 🌆', '',
        '> ```xml', '> <media><image>围栏示例</image></media>', '> ```', '',
        '    <image>缩进代码</image>', '',
        '| 写法 | 视频 |', '| --- | --- |',
        '| `带\\|的<image>表格示例</image>` | `[video]例子[/video]` |', '',
        '写作 ``<image>行内示例</image>`` 会原样显示。', '',
        '<image>真实画面写着 `</image>` 字样</image>',
    ];
    const reply = lines.join('\r\n');
    const [card, ...rest] = parseMediaAndPromptTags(reply, CFG);
    assert.deepEqual(rest, []);
    assert.equal(card.prompt, '真实画面写着 `</image>` 字样');
    assert.equal(card.startOffset, reply.lastIndexOf('<image>'));
    assert.equal(card.endOffset, reply.length);
    assert.equal(reply.slice(card.startOffset, card.endOffset), lines.at(-1));
    assert.equal(card.rawMatch, lines.at(-1));
    assert.deepEqual(card.promptSpans, [{ kind: 'image', startOffset: card.startOffset, endOffset: card.endOffset }]);
});

test('代码内标签不干扰自定义捕捉或另一种括号写法的真实卡片', () => {
    const regex = { mode: 'regex', regexPattern: '^SHOT: (.+)$', regexFlags: 'gim', videoEnabled: false };
    const sample = '```txt\nSHOT: 示例\n```\nSHOT: 实景';
    const [card, ...rest] = parseMediaAndPromptTags(sample, regex);
    assert.deepEqual(rest, []);
    assert.equal(card.prompt, '实景');
    assert.equal(card.rawMatch, 'SHOT: 实景');
    assert.equal(card.startOffset, sample.lastIndexOf('SHOT:'));

    const fallback = '~~~xml\n<image>示例</image>\n~~~\n[image]真实光影[/image]';
    assert.deepEqual(parseMediaAndPromptTags(fallback, CFG).map(item => item.prompt), ['真实光影']);
});

test('流式代码里的半个标签保持可见，代码后的真实标签仍按原规则收起', () => {
    const opening = '前文\n```xml\n<media>[image]示例[/image]\n[vid';
    assert.equal(streamingProsePrefix(opening, CFG), opening);
    assert.deepEqual(parseMediaAndPromptTags(opening, CFG), []);
    const after = `${opening}\n\`\`\`\n后文\n`;
    assert.equal(streamingProsePrefix(`${after}<im`, CFG), after);
    assert.equal(streamingProsePrefix(`${after}<image>继续`, CFG), after);
    assert.deepEqual(parseMediaAndPromptTags(`${after}<image>继续</image>`, CFG).map(item => item.prompt), ['继续']);
});

test('自定义中文媒体标签保留原文偏移，外层可独立关闭', () => {
    const capture = { mode: 'tag_pair', startTag: '[图片]', endTag: '[/图片]', videoStartTag: '【动态】', videoEndTag: '【动态结束】' };
    const bundled = { ...capture, mediaStartTag: '<分镜>', mediaEndTag: '</分镜>' };
    const image = '[图片]\n逆光人像\n[/图片]';
    const video = '【动态】轻推镜头【动态结束】';
    const text = `上文<分镜>${image}\n保留注记\n${video}</分镜>下文`;
    const [card] = parseMediaAndPromptTags(text, bundled);
    assert.equal(card.prompt, '逆光人像');
    assert.equal(card.videoPrompt, '轻推镜头');
    assert.equal(text.slice(card.startOffset, card.endOffset), card.rawMatch);
    assert.equal(text.slice(card.container.innerStartOffset, card.container.innerEndOffset), `${image}\n保留注记\n${video}`);
    assert.deepEqual(card.promptSpans.map(span => [span.kind, text.slice(span.startOffset, span.endOffset)]), [['image', image], ['video', video]]);

    const bare = { ...capture, mediaStartTag: '', mediaEndTag: '' };
    const bareText = `上文${image}\n${video}\n下文${video}`;
    const [pair, videoOnly] = parseMediaAndPromptTags(bareText, bare);
    assert.equal(pair.container, undefined);
    assert.equal(pair.promptSpans.length, 2);
    assert.equal(videoOnly.prompt, '');
    assert.equal(videoOnly.videoPrompt, '轻推镜头');
    assert.equal(bareText.slice(pair.endOffset, videoOnly.startOffset), '\n下文');
    const draftText = `上文${image}\n【动态】未写完`;
    const [draft] = parseMediaAndPromptTags(draftText, bare);
    assert.equal(draft.videoIncomplete, true);
    assert.equal(draft.videoPrompt, '未写完');
    const [, draftSpan] = draft.promptSpans;
    assert.equal(draftText.slice(draftSpan.startOffset, draftSpan.endOffset), '【动态】未写完');
    assert.equal(streamingProsePrefix('上下文【动', bare), '上下文');
});

test('导入媒体捕捉规则和自定义输出条例时保留空外层与宏', () => {
    const rule = '{{media_start}}{{image_start}}画面{{image_end}}{{video_start}}运镜{{video_end}}{{media_end}}';
    const preset = normalizeImportedPresetJson({
        name: '中文标签',
        mediaCapture: { startTag: '[图片]', endTag: '[/图片]', mediaStartTag: '', mediaEndTag: '', videoStartTag: '[视频]', videoEndTag: '[/视频]' },
        entries: [{ content: rule }],
    });
    const [message] = buildRpMessages({ preset, tagConfig: preset.mediaCapture });
    assert.equal(message.content, '[图片]画面[/图片][视频]运镜[/视频]');
});

test('旧候选卡片索引沿用原来的图片顺序', () => {
    const reply = '[video]片头[/video] 正文 <image>原槽位零</image>[video]后续运镜[/video]';
    const old = parseMediaAndPromptTags(reply, { ...CFG, legacyCardSlots: true });
    const current = parseMediaAndPromptTags(reply, CFG);
    assert.deepEqual(old.map(x => [x.index, x.prompt, x.hasVideo]), [[0, '原槽位零', false]]);
    assert.deepEqual(current.map(x => [x.index, x.prompt, x.hasVideo]), [[0, '', true], [1, '原槽位零', true]]);
});

test('闭合媒体包把尾帧同时接作下一段首帧，旧片段槽位和正文位置保留', () => {
    const sequence = '<media>[image]首帧[/image][video]转身[/video]\n[image]共享帧[/image][video]追拍[/video][image]尾帧[/image]</media>';
    const reply = '开场。' + sequence + '过场。<media>[image]第二个媒体包原来的图片[/image][video]淡出[/video]</media>完。';
    for (const legacyCardSlots of [false, true]) {
        const matches = parseMediaAndPromptTags(reply, { ...CFG, legacyCardSlots });
        assert.deepEqual(matches.map(({ index, prompt, videoPrompt, lastFrameSlot, mediaGroup }) => [index, prompt, videoPrompt, lastFrameSlot, mediaGroup]), [
            [0, '首帧', '转身', 2, 0], [2, '共享帧', '追拍', 3, 0], [3, '尾帧', '', undefined, 0], [1, '第二个媒体包原来的图片', '淡出', undefined, undefined],
        ]);
        assert.equal(matches.slice(0, 3).map(card => card.rawMatch).join(''), sequence);
        assert.equal(reply.slice(matches[2].endOffset, matches[3].startOffset), '过场。');
        assert.equal(reply.slice(matches[3].endOffset), '完。');
        for (const card of matches) {
            assert.equal(reply.slice(card.startOffset, card.endOffset), card.rawMatch);
            assert.ok(card.promptSpans.every(span => card.startOffset <= span.startOffset && span.endOffset <= card.endOffset));
        }
    }
});

test('自由粘贴和流式漏闭合时保持已完成的接力，未写完的视频不配尾帧', () => {
    const text = '[image]A[/image]\n[video]第一段[/video]\n[image]B[/image]\n[video]第二段';
    for (const opening of ['', '<media>']) {
        const [first, second] = parseMediaAndPromptTags(opening + text, CFG);
        assert.deepEqual([first.prompt, first.lastFrameSlot, second.prompt, second.mediaGroup], ['A', 1, 'B', 0]);
        assert.equal(second.videoPrompt, '第二段');
        assert.equal(second.videoIncomplete, true);
        assert.equal(second.lastFrameSlot, undefined);
    }
    const [first, second] = parseMediaAndPromptTags(text + '[/video]\n[image]还没写完', CFG);
    assert.equal(first.lastFrameSlot, 1);
    assert.equal(second.lastFrameSlot, undefined);
});

test('空标签不会生成空帧，也不会越过占位去借错下一张图', () => {
    const sequence = '<media>[image]A[/image][video]第一段[/video][image]  [/image][image]下组首帧[/image][video]第二段[/video][image]下组尾帧[/image]</media>';
    const matches = parseMediaAndPromptTags(sequence, CFG);
    assert.deepEqual(matches.map(({ prompt, lastFrameSlot }) => [prompt, lastFrameSlot]), [
        ['A', undefined], ['下组首帧', 2], ['下组尾帧', undefined],
    ]);
});

test('标签对允许连续录入超过 200 段视频，复用帧仍只出现一次', () => {
    const sequence = '<media>' + Array.from({ length: 201 }, (_, index) =>
        `[image]帧 ${index}[/image][video]视频 ${index}[/video]`).join('') + '[image]终帧[/image]</media>';
    const matches = parseMediaAndPromptTags(sequence, CFG);
    assert.equal(matches.length, 202);
    assert.equal(matches[200].lastFrameSlot, 201);
    assert.equal(matches[201].prompt, '终帧');
    assert.equal(matches[201].mediaGroup, 0);
});

test('展开分镜链后，非零槽位的旧成品仍通过原提示词迁移至正确候选', () => {
    const clip = (frame, motion, tail = '') => `<media><image>${frame}</image>[video]${motion}[/video]${tail ? '<image>' + tail + '</image>' : ''}</media>`;
    const swipes = [
        clip('首镜一', '镜头一', '终点一') + clip('旧卡一', '收尾一'),
        clip('首镜二', '镜头二', '终点二') + clip('旧卡二', '收尾二'),
    ];
    const gallery = new Map([['previous-generation', { prompt: '旧卡二', createdAt: 80 }]]);
    const msg = { id: 'a', swipes, swipeTimes: [10, 20], mediaHistory: {
        'a:1': { images: [{ id: 'previous-generation' }] },
    } };
    migrateMessageCardHistory(msg, gallery);
    assert.deepEqual(msg.mediaHistory['a:1:1'].images.map(item => item.id), ['previous-generation']);
    assert.equal(msg.mediaHistory['a:1'], undefined);
    assert.equal(msg.mediaHistory['a:1:2'], undefined);
});

test('代码伪卡退场后，真实卡与共享尾帧沿用旧槽，旧成品回挂到相同候选', () => {
    const example = '```xml\n<media><image>示例</image></media>\n```\n';
    const scene = i => `<media><image>首帧 ${i}</image>[video]摇镜[/video]<image>尾帧 ${i}</image></media>`;
    const swipes = [example + scene(1), example + scene(2)];
    const [head, tail] = parseMediaAndPromptTags(swipes[1], CFG);
    assert.deepEqual([head.index, head.lastFrameSlot, tail.index, tail.mediaGroup], [1, 2, 2, 1]);
    assert.equal(head.rawMatch + tail.rawMatch, scene(2));
    const gallery = new Map([['picture', { prompt: '首帧 2', createdAt: 80 }]]);
    const msg = { id: 'scene', swipes, swipeTimes: [10, 20], mediaHistory: {
        'scene:1': { images: [{ id: 'picture' }] },
    } };
    migrateMessageCardHistory(msg, gallery);
    assert.deepEqual(msg.mediaHistory['scene:1:1'].images, [{ id: 'picture' }]);
    assert.equal(msg.mediaHistory['scene:1'], undefined);
});
