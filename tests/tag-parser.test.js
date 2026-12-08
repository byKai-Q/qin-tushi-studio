import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMediaAndPromptTags, streamingProsePrefix } from '../public/js/core/tag-parser.js';
import { buildRpMessages, normalizeImportedPresetJson } from '../public/js/core/rp-engine.js';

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
