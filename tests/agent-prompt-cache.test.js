import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createStudioServer } from '../server.mjs';

const SESSIONS = '/api/studio/agent/sessions';
const MEMORY = '/api/studio/agent/memory';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

async function listen(t, server) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
    }));
    return `http://127.0.0.1:${server.address().port}`;
}

async function startAgent(t, provider, reply, profile = {}) {
    const seen = [];
    const upstream = await listen(t, http.createServer(async (req, res) => {
        if (req.url === '/object_info') {
            res.setHeader('Content-Type', 'application/json');
            return res.end('{}');
        }
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        seen.push({ url: req.url, headers: req.headers, body });
        const result = reply(seen.length - 1, body, seen);
        res.statusCode = result.status || 200;
        if (result.frames) {
            res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
            res.end(result.frames.map(frame => `data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\r\n\r\n`).join(''));
        } else {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(result.body ?? result));
        }
    }));
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-agent-cache-'));
    const studio = createStudioServer({ dataDir: dir, upstreamOrigins: [upstream] });
    await studio.studioReady;
    const base = await listen(t, studio);
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const api = async (url, method, body) => {
        const response = await fetch(base + url, {
            method,
            headers: { 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await response.text();
        assert.ok(response.ok, text);
        return text ? JSON.parse(text) : null;
    };
    await api('/api/studio/config', 'PUT', { config: {
        comfyUrl: upstream,
        llm: { activeProfileId: 'mock', profiles: [{ id: 'mock', provider, baseUrl: upstream, model: 'mock-model', apiKey: 'mock-key', ...profile }] },
    } });
    await api('/api/studio/agent/permissions', 'POST', { mode: 3, confirmHigh: true });
    const { session } = await api(SESSIONS, 'POST', { kind: 'workshop', skillIds: ['builtin_comfy_core'] });
    const sessionPath = `${SESSIONS}/${session.id}`;
    const file = path.join(dir, 'users', 'local_owner', 'agent', 'sessions', `${session.id}.json`);
    const chatEvents = async payload => {
        const response = await fetch(base + `${sessionPath}/chat`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profileId: 'mock', ...payload }),
        });
        const text = await response.text();
        assert.ok(response.ok, text);
        return text.split('\n\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    };
    const chat = async payload => {
        const events = await chatEvents(payload);
        const done = events.find(event => event.type === 'done');
        assert.ok(done, JSON.stringify(events));
        return done;
    };
    return { seen, session, sessionPath, file, api, chat, chatEvents };
}

function openAiReply(message = { content: '完成' }) {
    return { choices: [{ message }], usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 75 } } };
}

function toolCall(name, args) {
    return { id: `call-${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

test('AI 伙伴只在新增请求尾部追加图、记忆和技能，使用各步用量汇总本轮', async t => {
    const initialGraph = { 1: { class_type: 'OriginalWorkflow', inputs: {} } };
    const toolGraph = { 2: { class_type: 'ToolWorkflow', inputs: {} } };
    const manualGraph = { 2: { class_type: 'ManualWorkflow', inputs: {} } };
    const studio = await startAgent(t, 'openai_compat', index => index === 0 ? openAiReply({
        content: '更新工作流并记住偏好',
        tool_calls: [toolCall('workflow_set_json', { graph_json: JSON.stringify(toolGraph) }), toolCall('memory_add', { text: '偏好低饱和度' })],
    }) : openAiReply());
    const first = await studio.chat({ text: '处理工作流', graph: initialGraph });
    assert.deepEqual(first.usage, { inputTokens: 200, cacheReadTokens: 150, cacheWriteTokens: null });
    assert.equal(first.session.messages.at(-1).usage.cacheReadTokens, 150);
    assert.equal(first.session.promptCacheState, undefined);
    assert.ok(first.session.messages.every(m => m.promptContext === undefined));
    const [initial, afterTools] = studio.seen.map(call => call.body);
    assert.match(initial.messages[1].content, /当前工作流[^]*OriginalWorkflow/);
    assert.doesNotMatch(initial.messages[0].content, /OriginalWorkflow|偏好低饱和度/);
    assert.equal(JSON.stringify(afterTools.messages.slice(0, initial.messages.length)), JSON.stringify(initial.messages));
    assert.match(afterTools.messages[3].content, /工作流增量[^]*ToolWorkflow/);
    assert.match(afterTools.messages[4].content, /长期记忆更新[^]*偏好低饱和度/);

    const { item } = await studio.api(MEMORY, 'POST', { text: '只需要本次记住的外部记忆' });
    await studio.api(studio.sessionPath, 'PATCH', { graph: manualGraph, skillIds: [] });
    await studio.chat({ text: '检查手动修改' });
    const resumed = studio.seen[2].body;
    assert.equal(JSON.stringify(resumed.messages.slice(0, afterTools.messages.length)), JSON.stringify(afterTools.messages));
    assert.equal(JSON.stringify(resumed.tools), JSON.stringify(initial.tools));
    assert.match(resumed.messages.at(-1).content, /技能更新[^]*没有启用技能/);
    assert.match(resumed.messages.at(-1).content, /工作流增量[^]*ManualWorkflow/);
    assert.match(resumed.messages.at(-1).content, /只需要本次记住的外部记忆/);
    await studio.api(`${MEMORY}/${item.id}`, 'DELETE');
    await studio.chat({ text: '继续' });
    const afterDelete = studio.seen[3].body;
    assert.equal(afterDelete.messages[0].content, initial.messages[0].content);
    assert.doesNotMatch(JSON.stringify(afterDelete.messages), /只需要本次记住的外部记忆/);
});

test('AI 伙伴历史只在超过高水位后批量裁剪，普通新增图片保持更早图文原样', async t => {
    const studio = await startAgent(t, 'openai_compat', () => openAiReply());
    const seed = JSON.parse(await fs.readFile(studio.file, 'utf8'));
    seed.messages = Array.from({ length: 76 }, (_, index) => ({
        id: `old-${index}`, role: index % 2 === 0 ? 'user' : 'assistant', content: `历史 ${index}`,
        ...([0, 2, 4].includes(index) ? { inlineImages: [{ mime: 'image/png', base64: PNG }] } : {}),
    }));
    await fs.writeFile(studio.file, JSON.stringify(seed));
    const { attachment } = await studio.api(`${studio.sessionPath}/attachments`, 'POST', { dataUrl: `data:image/png;base64,${PNG}`, forVision: true });
    await studio.chat({ text: '新图一', attachmentIds: [attachment.id] });
    await studio.chat({ text: '新图二', attachmentIds: [attachment.id] });
    await studio.chat({ text: '新图三', attachmentIds: [attachment.id] });
    await studio.chat({ text: '没有图片' });
    const [first, second, trimmed, next] = studio.seen.map(call => call.body.messages);
    assert.equal(first[1].content[0].text, '历史 0');
    assert.equal(first[1].content[1].type, 'image_url');
    assert.equal(JSON.stringify(second.slice(0, first.length)), JSON.stringify(first));
    assert.equal(trimmed[1].content, '历史 22');
    assert.equal(JSON.stringify(next.slice(0, trimmed.length)), JSON.stringify(trimmed));
    const persisted = JSON.parse(await fs.readFile(studio.file, 'utf8'));
    assert.equal(persisted.promptCacheState.historyAnchorId, 'old-22');
    assert.equal(persisted.messages[0].id, 'old-0');
});

test('AI 伙伴 Anthropic 请求连续回放原生工具块、稳定会话 ID 和缓存统计', async t => {
    const usage = { input_tokens: 15, cache_read_input_tokens: 70, cache_creation_input_tokens: 15 };
    const tools = [{ type: 'text', text: '记录偏好' }, { type: 'tool_use', id: 'toolu_memory', name: 'memory_add', input: { text: '镜头稳定' } }];
    const studio = await startAgent(t, 'anthropic', index => ({
        content: index ? [{ type: 'text', text: '已记录' }] : tools,
        stop_reason: index ? 'end_turn' : 'tool_use', usage,
    }));
    const done = await studio.chat({ text: '记住我的偏好' });
    const [first, second] = studio.seen;
    assert.equal(first.url, '/v1/messages');
    assert.ok(first.body.metadata.user_id);
    assert.equal(first.body.metadata.user_id, second.body.metadata.user_id);
    assert.equal(JSON.stringify(first.body.system), JSON.stringify(second.body.system));
    assert.deepEqual(second.body.messages[1].content, tools);
    assert.equal(second.body.messages[2].content[0].type, 'tool_result');
    assert.equal(second.body.messages[2].content[0].tool_use_id, 'toolu_memory');
    assert.match(second.body.messages[2].content[0].content, /长期记忆更新[^]*镜头稳定/);
    assert.deepEqual(done.usage, { inputTokens: 200, cacheReadTokens: 140, cacheWriteTokens: 30 });
});

test('AI 伙伴 Gemini 续传签名工具 Part，读取隐式缓存量', async t => {
    const part = { functionCall: { name: 'memory_add', args: { text: '保留自然光' } }, thoughtSignature: 'opaque-signature' };
    const studio = await startAgent(t, 'gemini', index => ({
        candidates: [{ content: { parts: index ? [{ text: '已记录' }] : [part] } }],
        usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 80 },
    }));
    const done = await studio.chat({ text: '记住镜头设置' });
    await studio.chat({ text: '再看一遍' });
    const [first, second, resumed] = studio.seen;
    assert.match(first.url, /\/v1beta\/models\/mock-model:streamGenerateContent\?.*alt=sse/);
    assert.deepEqual(second.body.systemInstruction, first.body.systemInstruction);
    assert.deepEqual(second.body.contents[1].parts, [part]);
    assert.match(second.body.contents[2].parts[0].functionResponse.response.context, /长期记忆更新[^]*保留自然光/);
    assert.equal(JSON.stringify(resumed.body.contents.slice(0, second.body.contents.length)), JSON.stringify(second.body.contents));
    assert.deepEqual(done.usage, { inputTokens: 200, cacheReadTokens: 160, cacheWriteTokens: null });
});

test('AI 伙伴 Anthropic 续聊给中断工具补模型侧失败结果，不重新执行', async t => {
    const studio = await startAgent(t, 'anthropic', () => ({ content: [{ type: 'text', text: '已继续' }], stop_reason: 'end_turn' }));
    const seed = JSON.parse(await fs.readFile(studio.file, 'utf8'));
    seed.messages = [
        { id: 'first-user', role: 'user', content: '发起两个工具' },
        { id: 'first-assistant', role: 'assistant', content: '', toolCalls: [
            { id: 'toolu_saved', name: 'memory_add', args: { text: '已完成工具' } },
            { id: 'toolu_cancelled', name: 'memory_add', args: { text: '中断后不能再运行' } },
        ] },
        { id: 'one-result', role: 'tool', name: 'memory_add', toolCallId: 'toolu_saved', content: '{"saved":true}', ok: true },
        { id: 'stop-message', role: 'assistant', content: '（已手动停止）', uiOnly: true },
    ];
    await fs.writeFile(studio.file, JSON.stringify(seed));
    await studio.chat({ text: '继续聊' });
    const next = studio.seen[0].body.messages[2].content;
    assert.deepEqual(next.slice(0, 2).map(({ type, tool_use_id }) => [type, tool_use_id]), [
        ['tool_result', 'toolu_saved'], ['tool_result', 'toolu_cancelled'],
    ]);
    assert.equal(next[1].is_error, true);
    assert.match(next[1].content, /已中断/);
    assert.match(next[2].text, /^继续聊/);
    assert.deepEqual((await studio.api(MEMORY, 'GET')).memory, []);
});

const openAiFrame = (delta, finishReason = null) => ({ choices: [{ index: 0, delta, finish_reason: finishReason }] });

test('AI 伙伴 OpenAI 上游默认流式，拼完整工具参数和 usage 后才执行，连续轮次带相同路由键', async t => {
    const studio = await startAgent(t, 'openai_compat', (index, body, requests) => {
        const prior = requests[index - 1]?.body;
        // 模拟中转缓存只给同路由、同前缀的流式请求返回缓存读数。
        const cached = body.stream && body.prompt_cache_key && body.prompt_cache_key === prior?.prompt_cache_key
            && JSON.stringify(body.tools) === JSON.stringify(prior.tools)
            && JSON.stringify(body.messages.slice(0, prior.messages.length)) === JSON.stringify(prior.messages);
        const usage = { choices: [], usage: { prompt_tokens: (index + 1) * 100, prompt_tokens_details: { cached_tokens: cached ? index * 100 : 0 } } };
        const frames = index === 0 ? [
            openAiFrame({ content: '我先' }),
            openAiFrame({ content: '记住。', tool_calls: [
                { index: 1, id: 'call-second', function: { name: 'memory_', arguments: '{"text":"第二' } },
                { index: 0, id: 'call-first', function: { name: 'memory_add', arguments: '{"text":"第一' } },
            ] }),
            openAiFrame({ tool_calls: [
                { index: 0, function: { arguments: '个偏好"}' } },
                { index: 1, function: { name: 'add', arguments: '个偏好"}' } },
            ] }),
            openAiFrame({}, 'tool_calls'),
        ] : [
            openAiFrame({ content: '两项' }),
            openAiFrame({ content: '已保存。' }, 'stop'),
        ];
        return { frames: [...frames, usage, '[DONE]'] };
    });
    const done = await studio.chat({ text: '请记住两个偏好' });
    const resumed = await studio.chat({ text: '随后继续' });
    const [initial, afterTools, nextRound] = studio.seen.map(call => call.body);
    assert.equal(initial.stream, true);
    assert.deepEqual(initial.stream_options, { include_usage: true });
    assert.ok(initial.prompt_cache_key);
    assert.ok(studio.seen.every(call => call.body.prompt_cache_key === initial.prompt_cache_key));
    assert.deepEqual(afterTools.messages.slice(0, initial.messages.length), initial.messages);
    assert.deepEqual(nextRound.messages.slice(0, afterTools.messages.length), afterTools.messages);
    assert.deepEqual(afterTools.tools, initial.tools);
    assert.equal(afterTools.messages[2].content, '我先记住。');
    assert.deepEqual(afterTools.messages[2].tool_calls.map(call => [call.id, call.function.name, JSON.parse(call.function.arguments).text]), [
        ['call-first', 'memory_add', '第一个偏好'], ['call-second', 'memory_add', '第二个偏好'],
    ]);
    assert.deepEqual(afterTools.messages.slice(3).map(message => message.tool_call_id), ['call-first', 'call-second']);
    assert.equal(done.session.messages.at(-1).content, '两项已保存。');
    assert.deepEqual(done.usage, { inputTokens: 300, cacheReadTokens: 100, cacheWriteTokens: null });
    assert.deepEqual(resumed.usage, { inputTokens: 300, cacheReadTokens: 200, cacheWriteTokens: null });
    assert.deepEqual(resumed.session.messages.at(-1).usage, resumed.usage);
});

test('AI 伙伴只在上游明确拒绝 stream 时退回非流式，已开始的残缺工具流不重发也不执行', async t => {
    const legacy = await startAgent(t, 'openai_compat', (_index, body) => body.stream ? {
        status: 400, body: { error: { message: 'stream is not supported', param: 'stream' } },
    } : openAiReply());
    await legacy.chat({ text: '通过旧接口回复' });
    await legacy.chat({ text: '通过旧接口继续' });
    assert.deepEqual(legacy.seen.map(call => call.body.stream), [true, false, false]);
    assert.ok(legacy.seen.slice(1).every(call => !Object.hasOwn(call.body, 'stream_options')));

    const broken = await startAgent(t, 'openai_compat', () => ({ frames: [
        openAiFrame({ tool_calls: [{ index: 0, id: 'call-incomplete', function: { name: 'memory_add', arguments: '{"text":"不能误执行"}' } }] }),
    ] }));
    const events = await broken.chatEvents({ text: '中途断流' });
    assert.equal(events.some(event => event.type === 'done' || event.type === 'tool_start'), false);
    assert.ok(events.some(event => event.type === 'error'));
    assert.equal(broken.seen.length, 1);
    assert.deepEqual((await broken.api(MEMORY, 'GET')).memory, []);
});

test('AI 伙伴临时回传 DeepSeek 思考字段，思考摘要关闭时也能完成工具循环', async t => {
    const studio = await startAgent(t, 'openai_compat', index => ({
        frames: index === 0 ? [
            openAiFrame({ reasoning_content: 'deepseek-private-a' }),
            openAiFrame({ reasoning_content: '-part2', tool_calls: [{ index: 0, ...toolCall('memory_add', { text: '整体动作自然' }) }] }, 'tool_calls'),
            '[DONE]',
        ] : [
            openAiFrame({ reasoning_content: 'deepseek-private-b' }),
            openAiFrame({ content: '已保存' }, 'stop'),
            '[DONE]',
        ],
    }), { model: 'deepseek-reasoner' });
    const events = await studio.chatEvents({ text: '记住我的偏好', showReasoning: false });
    assert.ok(events.some(event => event.type === 'done'));
    assert.doesNotMatch(JSON.stringify(events), /deepseek-private/);
    await studio.chat({ text: '同一个会话继续', showReasoning: false });
    assert.equal(studio.seen[1].body.messages[2].reasoning_content, 'deepseek-private-a-part2');
    assert.deepEqual(studio.seen[2].body.messages.filter(message => message.role === 'assistant').map(message => message.reasoning_content), [
        'deepseek-private-a-part2', 'deepseek-private-b',
    ]);
    assert.doesNotMatch(await fs.readFile(studio.file, 'utf8'), /deepseek-private|reasoning_content/);
});

test('工具步骤缺少缓存字段时保留全轮输入分母，并能核对各笔请求', async t => {
    const studio = await startAgent(t, 'openai_compat', index => ({
        choices: [{ message: index === 0
            ? { tool_calls: [toolCall('memory_add', { text: '测试记忆' })] }
            : { content: '完成' } }],
        usage: index === 0 ? { prompt_tokens: 3000 } : { prompt_tokens: 2000, prompt_tokens_details: { cached_tokens: 1800 } },
    }));
    const done = await studio.chat({ text: '记录' });
    const { usage } = done;
    assert.equal(usage.inputTokens, 5000);
    assert.equal(usage.cacheReadTokens, 1800);
    assert.deepEqual([usage.inputSteps, usage.readSteps, usage.totalSteps], [2, 1, 2]);
    const calls = done.session.messages.filter(m => m.role === 'assistant');
    assert.deepEqual(calls.map(m => m.requestUsage.cacheReadTokens), [null, 1800]);
    assert.ok(calls.every(m => m.requestInfo.api === 'chat/completions'));
});
