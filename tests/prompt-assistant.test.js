import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
    buildPromptAssistantEdit,
    buildPromptAssistantMessages,
    normalizePromptAssistantTarget,
    parsePromptAssistantReply,
    promptAssistantPatch,
} from '../public/js/core/prompt-assistant.js';
import { groupGeminiMessages } from '../public/js/core/llm-messages.js';
import { streamLlmChat } from '../server/llm-proxy.mjs';
import { createOutboundPolicy } from '../server/outbound-policy.mjs';

test('选择修视频或一起修后，输入、快捷标签及切换附图不应重置范围', () => {
    for (const target of ['video', 'both']) {
        let scope = normalizePromptAssistantTarget(target, { hasVideo: true });
        for (const event of [undefined, {}, { hasVideo: undefined }, { hasVideo: true }]) {
            scope = normalizePromptAssistantTarget(scope, event);
            assert.equal(scope, target);
        }
        assert.equal(normalizePromptAssistantTarget(scope, { hasVideo: false }), 'image');
    }
});

test('只读尾帧用于视频衔接，纯文本诊断不混入相邻镜头旧词', () => {
    const data = {
        issue: '结尾瞬移', imagePrompt: '<Picture 1> 人物在门外', videoPrompt: '向前走',
        lastFramePrompt: '人物到达窗前',
        storyExcerpt: '雨夜。[image]旧画面[/image][video]旧动作[/video]<media>旧镜头</media>房内亮起灯。',
    };
    const [system, user] = buildPromptAssistantMessages({ ...data, target: 'video' });
    assert.match(system.content, /只收到文字/);
    assert.doesNotMatch(system.content, /<image_prompt>/);
    assert.match(user.content, /雨夜。房内亮起灯/);
    assert.doesNotMatch(user.content, /旧画面|旧动作|旧镜头/);
    assert.match(user.content, /<Picture 1> 人物在门外/);
    assert.match(user.content, /只读[\s\S]*人物到达窗前/);
    assert.doesNotMatch(buildPromptAssistantMessages(data).at(-1).content, /人物到达窗前/);
});

test('半截、空白、串段和未得到完整双词的回复均不可应用', () => {
    for (const [target, text] of [
        ['video', '<video_prompt>转到右边'],
        ['image', '<image_prompt>  </image_prompt>'],
        ['image', '<image_prompt>构图<video_prompt>动作</video_prompt></image_prompt>'],
        ['both', '<image_prompt>构图</image_prompt>'],
        ['both', '<image_prompt>构图</image_prompt><video_prompt>向前走'],
    ]) {
        const reply = parsePromptAssistantReply(text, { target });
        assert.equal(reply.complete, false);
        assert.equal(buildPromptAssistantEdit(reply, {}), null);
    }
});

test('修视频只写回视频，撤销不会丢掉另一个输入框里的新草稿', () => {
    const original = { imagePrompt: '原图', videoPrompt: '  原动作  ' };
    const reply = parsePromptAssistantReply('<image_prompt>越界改图</image_prompt><video_prompt>新动作</video_prompt>', { target: 'video' });
    const edit = buildPromptAssistantEdit(reply, original);
    assert.deepEqual(promptAssistantPatch(edit, original), { videoPrompt: '新动作' });
    assert.deepEqual(promptAssistantPatch(edit, { imagePrompt: '手动画面', videoPrompt: '新动作' }, true), { videoPrompt: '  原动作  ' });
    assert.equal(buildPromptAssistantEdit(reply, { ...original, videoPrompt: '新动作' }), null);
});

test('一起修阻止过期建议覆盖手改，撤销只回退仍等于建议值的字段', () => {
    const original = { imagePrompt: '原图', videoPrompt: '' };
    const reply = parsePromptAssistantReply('<image_prompt>新构图</image_prompt><video_prompt>新动作</video_prompt>', { target: 'both' });
    const edit = buildPromptAssistantEdit(reply, original);
    assert.equal(promptAssistantPatch(edit, { ...original, imagePrompt: '分析期间手改' }), null);
    const applied = promptAssistantPatch(edit, original);
    assert.deepEqual(applied, { imagePrompt: '新构图', videoPrompt: '新动作' });
    assert.deepEqual(promptAssistantPatch(edit, applied, true), original);
    assert.deepEqual(promptAssistantPatch(edit, { ...applied, imagePrompt: '应用后手改' }, true), { videoPrompt: '' });
    assert.deepEqual(promptAssistantPatch(edit, { imagePrompt: '手改', videoPrompt: '也手改了' }, true), {});
});

test('提示词修改小助手：构造图文诊断与多轮消息，剔除剧情中的原始分镜标签', () => {
    assert.equal(normalizePromptAssistantTarget('video', { hasVideo: false }), 'image');
    assert.equal(normalizePromptAssistantTarget('both', { hasVideo: true }), 'both');

    const imgUrl = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
    const messages = buildPromptAssistantMessages({
        target: 'both',
        issue: '杯子浮在半空，手多了一根手指，视频转身方向反了',
        imagePrompt: '{STYLE MODULE: anime}, 1girl holding coffee cup, wide shot, close-up',
        videoPrompt: 'character turns quickly while drinking',
        storyExcerpt: '雨夜咖啡馆内，<image>old prompt</image> 她轻声道：“坐吧。”',
        imageEngine: 'comfyui',
        videoEngine: 'tela',
        imageDataUrl: imgUrl,
        history: [{ role: 'user', content: '上一轮问题' }, { role: 'assistant', content: '<diagnosis>旧诊断</diagnosis>' }],
    });

    assert.equal(messages[0].role, 'system');
    assert.match(messages[0].content, /同时诊断并修改「画面提示词」和「视频动态提示词」/);
    assert.match(messages[0].content, /附带了当前成图/);
    assert.equal(messages[1].role, 'user');
    assert.equal(messages[2].role, 'assistant');
    const last = messages.at(-1);
    assert.equal(last.role, 'user');
    assert.ok(Array.isArray(last.content));
    assert.equal(last.content[0].type, 'text');
    assert.match(last.content[0].text, /杯子浮在半空/);
    assert.ok(!last.content[0].text.includes('old prompt'));
    assert.equal(last.content[1].type, 'image_url');
    assert.equal(last.content[1].image_url.url, imgUrl);
});

test('提示词修改小助手：正确解析完整标签、代码块包裹、流式半截标签及无标签兜底', () => {
    const full = [
        '<diagnosis>原词同时写了 wide shot 和 close-up 导致景别冲突，且缺少手指与杯柄接触锚点。</diagnosis>',
        '<changes>',
        '- 删除冲突的 wide shot，统一为 medium close-up',
        '- 补充 five fingers naturally gripping the ceramic mug handle, cup resting on wooden table',
        '</changes>',
        '<image_prompt>',
        '```text',
        '{STYLE MODULE: anime}, 1girl, medium close-up, five fingers gripping mug handle on wooden table',
        '```',
        '</image_prompt>',
        '<video_prompt>From medium close-up, she slowly turns right toward the window while lifting the mug steadily.</video_prompt>',
    ].join('\n');

    const parsed = parsePromptAssistantReply(full, {
        target: 'both',
        originalImagePrompt: '{STYLE MODULE: anime}, 1girl holding cup, wide shot, close-up',
        originalVideoPrompt: 'turns quickly',
    });
    assert.equal(parsed.complete, true);
    assert.equal(parsed.hasImageUpdate, true);
    assert.equal(parsed.hasVideoUpdate, true);
    assert.equal(parsed.imageChanged, true);
    assert.equal(parsed.videoChanged, true);
    assert.match(parsed.diagnosis, /wide shot/);
    assert.match(parsed.changes, /medium close-up/);
    assert.equal(parsed.imagePrompt, '{STYLE MODULE: anime}, 1girl, medium close-up, five fingers gripping mug handle on wooden table');
    assert.match(parsed.videoPrompt, /turns right/);

    // 流式半截输出不会串段
    const partial = '<diagnosis>景别打架</diagnosis><image_prompt>1girl, medium shot';
    const mid = parsePromptAssistantReply(partial, { target: 'image' });
    assert.equal(mid.diagnosis, '景别打架');
    assert.equal(mid.imagePrompt, '1girl, medium shot');
    assert.equal(mid.complete, false);

    // 弱模型未输出标签时将正文回落到 diagnosis，避免静默空白
    const plain = parsePromptAssistantReply('原提示词缺少光照方向说明。', { target: 'image' });
    assert.equal(plain.diagnosis, '原提示词缺少光照方向说明。');
    assert.equal(plain.hasImageUpdate, false);
});

test('Gemini 代理支持在对话消息中透传 data URI 视觉图片（inlineData）', async t => {
    const imgUrl = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
    const grouped = groupGeminiMessages([
        { role: 'system', content: '你是提示词专家' },
        { role: 'user', content: [{ type: 'text', text: '诊断这张图' }, { type: 'image_url', image_url: { url: imgUrl } }] },
    ]);
    assert.equal(grouped.system.length, 1);
    assert.equal(grouped.conversation.length, 1);

    let capturedBody = null;
    const upstream = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        capturedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            candidates: [{ content: { parts: [{ text: '<diagnosis>已看图诊断</diagnosis><image_prompt>fixed prompt</image_prompt>' }] }, finishReason: 'STOP' }],
        }));
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { upstream.closeAllConnections?.(); upstream.close(resolve); }));
    const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;

    const allowUpstream = createOutboundPolicy([upstreamUrl]);
    const app = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        await allowUpstream(() => streamLlmChat(req, res, JSON.parse(Buffer.concat(chunks).toString('utf8')), { accountId: 'owner' }));
    });
    await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { app.closeAllConnections?.(); app.close(resolve); }));
    const appUrl = `http://127.0.0.1:${app.address().port}`;

    const resp = await fetch(appUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            provider: 'gemini',
            baseUrl: upstreamUrl,
            apiKey: 'test-key',
            model: 'gemini-2.5-flash',
            stream: false,
            messages: [
                { role: 'system', content: '你是提示词专家' },
                { role: 'user', content: [{ type: 'text', text: '诊断这张图' }, { type: 'image_url', image_url: { url: imgUrl } }] },
            ],
        }),
    });
    assert.equal(resp.status, 200);
    const sseText = await resp.text();
    assert.match(sseText, /fixed prompt/);
    assert.deepEqual(capturedBody.contents[0].parts, [
        { text: '诊断这张图' },
        { inlineData: { mimeType: 'image/jpeg', data: '/9j/4AAQSkZJRg==' } },
    ]);
});
