import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStudioServer } from '../server.mjs';
import { buildAnthropicMessagesBody, createLlmSessionKey, fetchAnthropicMessages, fetchOpenAiChat, normalizeLlmUsage } from '../server/llm-protocol.mjs';

function json(res, data, status = 200) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
}

function sse(res, events) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(events.map(event => 'data: ' + (typeof event === 'string' ? event : JSON.stringify(event)) + '\n\n').join(''));
}

async function startMockStudio(t, onRequest) {
    const requests = [];
    const mock = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const request = {
            url: new URL(req.url, 'http://localhost'),
            body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined,
            headers: req.headers,
        };
        requests.push(request);
        onRequest(request, res);
    });
    await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
    const upstream = 'http://127.0.0.1:' + mock.address().port;
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'qin-prompt-cache-'));
    const studio = createStudioServer({ dataDir, upstreamOrigins: [upstream] });
    await new Promise(resolve => studio.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + studio.address().port;
    t.after(async () => {
        for (const server of [studio, mock]) {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
        await rm(dataDir, { recursive: true, force: true });
    });
    const post = (route, payload) => fetch(origin + route, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    const chat = async payload => {
        const response = await post('/api/studio/llm/chat', { baseUrl: upstream, ...payload });
        assert.equal(response.status, 200);
        return (await response.text()).split('\n').filter(line => line.startsWith('data: '))
            .map(line => JSON.parse(line.slice(6)));
    };
    return { requests, upstream, post, chat };
}

test('三家 usage 的输入分母、读写和未上报字段按协议归一化', () => {
    assert.deepEqual(normalizeLlmUsage('openai_compat', { prompt_tokens: 200, prompt_tokens_details: { cached_tokens: 100 } }), {
        inputTokens: 200, cacheReadTokens: 100, cacheWriteTokens: null,
    });
    assert.deepEqual(normalizeLlmUsage('openai_compat', { prompt_tokens: 250, prompt_cache_hit_tokens: 100 }), {
        inputTokens: 250, cacheReadTokens: 100, cacheWriteTokens: null,
    });
    assert.deepEqual(normalizeLlmUsage('openai_compat', {
        prompt_tokens: 250, prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 40 },
    }), { inputTokens: 250, cacheReadTokens: 200, cacheWriteTokens: 40 });
    assert.deepEqual(normalizeLlmUsage('anthropic', { input_tokens: 100, cache_read_input_tokens: 120, cache_creation_input_tokens: 20 }), {
        inputTokens: 240, cacheReadTokens: 120, cacheWriteTokens: 20,
    });
    assert.deepEqual(normalizeLlmUsage('gemini', { promptTokenCount: 300, cachedContentTokenCount: 0 }), {
        inputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: null,
    });
    assert.deepEqual(normalizeLlmUsage('gemini', { promptTokenCount: 300 }), {
        inputTokens: 300, cacheReadTokens: null, cacheWriteTokens: null,
    });
    assert.equal(normalizeLlmUsage('anthropic', { output_tokens: 10 }), null);
    const key = createLlmSessionKey('storyboard', 'account', 'chat');
    assert.equal(key, createLlmSessionKey('storyboard', 'account', 'chat'));
    assert.notEqual(key, createLlmSessionKey('agent', 'account', 'chat'));
    assert.notEqual(key, createLlmSessionKey('storyboard', 'another-account', 'chat'));
    assert.notEqual(key, createLlmSessionKey('storyboard', 'account', 'another-chat'));
    assert.ok(key.length <= 64);
    assert.equal(createLlmSessionKey('storyboard', 'account', ''), undefined);
});

test('同一档案填写具体推理路径时，模型列表和分镜请求仍按所选协议请求同一中转', async t => {
    const { requests, upstream, post, chat } = await startMockStudio(t, (request, response) => {
        if (request.url.pathname.endsWith(':generateContent')) {
            return json(response, { candidates: [{ content: { parts: [{ text: 'Gemini 回复' }] } }] });
        }
        return json(response, request.url.pathname.endsWith('/v1beta/models')
            ? { models: [{ name: 'models/gemini-test' }] }
            : { data: [{ id: 'relay-test' }] });
    });
    const fixtureKey = 'same-fixture-key';
    const calls = [
        ['anthropic', '/relay/v1/chat/completions?region=test', '/relay/v1/models', 'relay-test'],
        ['openai_compat', '/relay/v1/messages?region=test', '/relay/v1/models', 'relay-test'],
        ['gemini', '/relay/v1/responses?region=test', '/relay/v1beta/models', 'gemini-test'],
        ['openai_compat', '/relay/v1beta/models/gemini-old:streamGenerateContent?key=old&alt=sse&region=test', '/relay/v1/models', 'relay-test'],
    ];
    for (const [provider, suffix, path, model] of calls) {
        const response = await post('/api/studio/llm/models', { provider, baseUrl: upstream + suffix, apiKey: fixtureKey });
        assert.equal(response.status, 200);
        assert.deepEqual((await response.json()).models, [model]);
        const request = requests.at(-1);
        assert.equal(request.url.pathname, path);
        assert.equal(request.url.searchParams.get('region'), 'test');
        if (provider === 'anthropic') assert.equal(request.headers['x-api-key'], fixtureKey);
        if (provider === 'openai_compat') assert.equal(request.headers.authorization, `Bearer ${fixtureKey}`);
        assert.equal(request.url.searchParams.get('key'), provider === 'gemini' ? fixtureKey : null);
        assert.equal(request.url.searchParams.has('alt'), false);
    }
    const events = await chat({
        provider: 'gemini', baseUrl: `${upstream}/relay/v1/messages`, apiKey: fixtureKey, model: 'gemini-test', stream: false,
        messages: [{ role: 'user', content: '仅查询' }],
    });
    assert.equal(requests.at(-1).url.pathname, '/relay/v1beta/models/gemini-test:generateContent');
    assert.equal(events.map(event => event.delta || '').join(''), 'Gemini 回复');
});

test('Anthropic 只标记静态段和最近两个稳定历史断点，最多四处', () => {
    const source = {
        tools: [{ name: 'alpha' }, { name: 'beta' }],
        system: [{ type: 'text', text: '固定角色' }, { type: 'text', text: '固定规则' }],
        messages: [
            { role: 'user', content: '第一轮' },
            { role: 'assistant', content: [{ type: 'text', text: '第一条回复' }] },
            { role: 'user', content: [{ type: 'text', text: '旧提问' }, { type: 'text', text: '新动态尾部' }] },
        ],
        cache_control: { type: 'ephemeral' },
    };
    const original = JSON.stringify(source);
    const body = buildAnthropicMessagesBody({ anthropicCacheTtl: '1h' }, source, {
        sessionKey: 'storyboard:test', stableHistoryBlockCount: 3,
    });
    const marked = [...body.tools, ...body.system, ...body.messages.flatMap(m => m.content)].filter(item => item.cache_control);
    assert.deepEqual(marked.map(item => item.name || item.text), ['beta', '固定规则', '第一条回复', '旧提问']);
    assert.deepEqual(marked.map(item => item.cache_control), Array.from({ length: 4 }, () => ({ type: 'ephemeral', ttl: '1h' })));
    assert.equal(body.cache_control, undefined);
    assert.equal(body.metadata.user_id, 'storyboard:test');
    assert.equal(JSON.stringify(source), original);
    const defaultTtlBody = buildAnthropicMessagesBody({}, source);
    assert.deepEqual(defaultTtlBody.system.at(-1).cache_control, { type: 'ephemeral' });
    assert.ok(defaultTtlBody.messages.at(-1).content.every(block => !block.cache_control));
});

test('官方 OpenAI 使用默认会话键，Anthropic 官方仅收 metadata 中的会话键', async t => {
    const requests = [];
    t.mock.method(globalThis, 'fetch', (url, options) => {
        requests.push([url, options.headers, JSON.parse(options.body)]);
        return Response.json({});
    });
    const body = { model: 'fixture', messages: [{ role: 'user', content: '测试' }] };
    await (await fetchOpenAiChat({ baseUrl: 'https://api.openai.com/' }, body, { sessionKey: 'session-key' })).json();
    await (await fetchAnthropicMessages({ anthropicSessionHeader: true, apiKey: 'fixture' }, body, { sessionKey: 'session-key' })).json();
    assert.equal(requests[0][0].pathname, '/v1/chat/completions');
    assert.equal(requests[0][2].prompt_cache_key, 'session-key');
    assert.equal(requests[0][2].stream_options, undefined);
    assert.equal(requests[1][0].pathname, '/v1/messages');
    assert.equal(requests[1][1]['X-Session-ID'], undefined);
    assert.equal(requests[1][2].metadata.user_id, 'session-key');
});

test('OpenAI 兼容渠道逐项退让并记住拒绝，仍保留正常 usage 帧和告警', async t => {
    const { requests, upstream, chat, post } = await startMockStudio(t, ({ body }, res) => {
        if (body.model === 'limited') {
            return json(res, { error: { message: 'unknown prompt_cache_key' } }, 429);
        }
        if (body.model === 'legacy' && body.prompt_cache_key) {
            return json(res, { error: { param: 'prompt_cache_key', code: 'unknown_parameter' } }, 400);
        }
        if (['legacy', 'one-option'].includes(body.model) && body.stream_options) {
            return json(res, { detail: [{ type: 'extra_forbidden', loc: ['body', 'stream_options'], msg: 'Extra inputs are not permitted' }] }, 422);
        }
        sse(res, [
            { choices: [{ index: 0, delta: { content: '测试通过' }, finish_reason: 'stop' }] },
            { choices: [], usage: { prompt_tokens: 2000, prompt_tokens_details: { cached_tokens: 1500 } } },
            '[DONE]',
        ]);
    });
    const messages = [{ role: 'system', content: '固定前缀' }, { role: 'user', content: '旧提问' }];
    const payload = { model: 'legacy', chatId: 'test-chat', messages };
    const first = await chat(payload);
    assert.equal(requests.length, 3);
    assert.match(requests[0].body.prompt_cache_key, /^storyboard:/);
    assert.deepEqual(requests[0].body.stream_options, { include_usage: true });
    assert.equal(requests[1].body.prompt_cache_key, undefined);
    assert.deepEqual(requests[1].body.stream_options, { include_usage: true });
    assert.equal(requests[2].body.prompt_cache_key, undefined);
    assert.equal(requests[2].body.stream_options, undefined);
    assert.ok(requests.every(request => JSON.stringify(request.body.messages) === JSON.stringify(messages)));
    assert.deepEqual(first.at(-1), { done: true, usage: { inputTokens: 2000, cacheReadTokens: 1500, cacheWriteTokens: null } });
    await chat(payload);
    assert.equal(requests.length, 4);
    assert.equal(requests[3].body.stream_options, undefined);
    assert.equal(requests[3].body.prompt_cache_key, undefined);

    await chat({ ...payload, model: 'one-option' });
    assert.equal(requests.length, 6);
    assert.equal(requests[4].body.prompt_cache_key, requests[5].body.prompt_cache_key);
    assert.equal(requests[5].body.stream_options, undefined);
    await chat({ ...payload, model: 'features-disabled', streamUsage: false, promptCacheKey: 'off' });
    assert.equal(requests.length, 7);
    assert.equal(requests[6].body.prompt_cache_key, undefined);
    assert.equal(requests[6].body.stream_options, undefined);

    const limited = await post('/api/studio/llm/chat', { ...payload, model: 'limited', baseUrl: upstream });
    assert.equal(limited.status, 429);
    assert.match((await limited.json()).detail, /unknown prompt_cache_key/);
    assert.equal(requests.length, 8);
});

test('分镜兼容端同一会话默认复用路由键，只在明确拒收流式时降级', async t => {
    const prior = [];
    const { chat, requests } = await startMockStudio(t, ({ body, headers }, res) => {
        if (body.model === 'legacy-stream') {
            if (body.stream) return json(res, { error: { message: 'Streaming is not supported for this model' } }, 400);
            return json(res, { choices: [{ message: { content: 'JSON 正文' }, finish_reason: 'stop' }] });
        }
        assert.match(headers.accept, /text\/event-stream/);
        const hit = prior.some(old => old.prompt_cache_key === body.prompt_cache_key &&
            JSON.stringify(old.messages) === JSON.stringify(body.messages.slice(0, old.messages.length)));
        prior.push(body);
        sse(res, [
            { choices: [{ delta: { content: '续聊' }, finish_reason: 'stop' }] },
            { choices: [], usage: { prompt_tokens: 2500, prompt_tokens_details: { cached_tokens: hit ? 2000 : 0 } } },
            '[DONE]',
        ]);
    });
    const messages = [{ role: 'system', content: '稳定静态上下文' }, { role: 'user', content: '第一轮' }];
    const continuation = [...messages, { role: 'assistant', content: '续聊' }, { role: 'user', content: '第二轮' }];
    const payload = { model: 'route-fixture', chatId: 'chat-a', messages };
    assert.equal((await chat(payload)).at(-1).usage.cacheReadTokens, 0);
    assert.equal((await chat({ ...payload, messages: continuation })).at(-1).usage.cacheReadTokens, 2000);
    assert.equal((await chat({ ...payload, chatId: 'chat-b', messages: continuation })).at(-1).usage.cacheReadTokens, 0);
    assert.equal(requests[0].body.prompt_cache_key, requests[1].body.prompt_cache_key);
    assert.notEqual(requests[0].body.prompt_cache_key, requests[2].body.prompt_cache_key);

    const legacy = { ...payload, model: 'legacy-stream' };
    for (let round = 0; round < 2; round++) {
        assert.deepEqual(await chat(legacy), [{ delta: 'JSON 正文' }, { done: true }]);
    }
    assert.deepEqual(requests.slice(3).map(request => request.body.stream), [true, false, false]);
    assert.ok(requests.slice(4).every(request => request.body.stream_options === undefined));
    assert.ok(requests.slice(3).every(request => request.body.prompt_cache_key === requests[0].body.prompt_cache_key));
});

test('OpenAI 工具参数按流式 tool call index 拼接，独立的工具响应正常结束', async t => {
    const { chat } = await startMockStudio(t, (_request, res) => sse(res, [
        { choices: [{ delta: { tool_calls: [
            { index: 0, id: 'call_0', function: { name: 'lookup', arguments: '{"target":' } },
        ] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"镜头"}' } }] }, finish_reason: 'tool_calls' }] },
        '[DONE]',
    ]));
    const events = await chat({
        model: 'tools', messages: [{ role: 'user', content: '查找镜头' }],
        tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
    });
    assert.deepEqual(events, [
        { toolCalls: [{ id: 'call_0', name: 'lookup', args: { target: '镜头' } }] },
        { done: true },
    ]);
});

test('Anthropic 端点、模型列表和工具流使用会话 ID，累计 usage 只计一次', async t => {
    const toolUse = { type: 'tool_use', id: 'toolu_fixture', name: 'lookup', input: { name: '片段' } };
    const usage = { input_tokens: 40, cache_read_input_tokens: 320, cache_creation_input_tokens: 10 };
    const { requests, upstream, chat, post } = await startMockStudio(t, ({ url, body }, res) => {
        if (url.pathname === '/relay/v1/models') {
            if (!url.searchParams.has('after_id')) return json(res, { data: [{ id: 'claude-1' }], has_more: true, last_id: 'claude-1' });
            return json(res, { data: [{ id: 'claude-2' }], has_more: false });
        }
        if (!body.stream) {
            return json(res, { type: 'message', content: [toolUse], usage, stop_reason: 'tool_use' });
        }
        sse(res, [
            { type: 'message_start', message: { id: 'msg_fixture', usage: { ...usage, output_tokens: 1 } } },
            { type: 'content_block_start', index: 0, content_block: { ...toolUse, input: {} } },
            { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"name":' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"片段"}' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 4 } },
            { type: 'message_stop' },
        ]);
    });
    const payload = {
        provider: 'anthropic', apiKey: 'anthropic-fixture', model: 'claude-1', chatId: 'claude-chat',
        anthropicCacheTtl: '1h',
        messages: [
            { role: 'system', content: '固定系统提示' },
            { role: 'user', content: '历史问题' },
            { role: 'assistant', content: null, tool_calls: [{ id: toolUse.id, function: { name: toolUse.name, arguments: '{}' } }] },
            { role: 'tool', tool_call_id: toolUse.id, content: '历史工具答复' },
            { role: 'system', content: '动态场景', promptPlacement: 'conversation' },
            { role: 'user', content: '现在查询' },
        ],
        tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
    };
    for (const stream of [false, true]) {
        const messages = stream
            ? [...payload.messages.slice(0, -2), payload.messages.at(-1), payload.messages.at(-2)]
            : payload.messages;
        const events = await chat({
            ...payload, messages, stream, anthropicSessionHeader: stream, baseUrl: upstream + (stream ? '/relay/v1/' : '/relay'),
        });
        assert.deepEqual(events, [
            { toolCalls: [{ id: toolUse.id, name: toolUse.name, args: toolUse.input }] },
            { done: true, usage: { inputTokens: 370, cacheReadTokens: 320, cacheWriteTokens: 10 } },
        ]);
    }
    const [first, second] = requests;
    assert.equal(first.url.pathname, '/relay/v1/messages');
    assert.equal(second.url.pathname, first.url.pathname);
    assert.equal(first.headers['x-api-key'], 'anthropic-fixture');
    assert.equal(first.headers['anthropic-version'], '2023-06-01');
    assert.match(first.body.metadata.user_id, /^storyboard:/);
    assert.equal(first.body.metadata.user_id, second.body.metadata.user_id);
    assert.equal(first.headers['x-session-id'], undefined);
    assert.equal(second.headers['x-session-id'], second.body.metadata.user_id);
    assert.deepEqual(first.body.tools[0].input_schema, { type: 'object' });
    assert.deepEqual(first.body.messages.at(-1).content.map(block => block.type), ['tool_result', 'text', 'text']);
    assert.match(first.body.messages.at(-1).content[1].text, /动态场景/);
    assert.ok(!first.body.system.some(block => block.text.includes('动态场景')));
    assert.ok(first.body.messages.at(-1).content.every(block => block.type === 'tool_result' || !block.cache_control));
    assert.ok(second.body.messages.at(-1).content.every(block => block.type === 'tool_result' || !block.cache_control));

    const catalog = await post('/api/studio/llm/models', { ...payload, baseUrl: upstream + '/relay/v1' });
    assert.deepEqual(await catalog.json(), { ok: true, models: ['claude-1', 'claude-2'] });
});

test('Gemini 缓存模式保留独立 parts 和固定 systemInstruction，使用最终 usage 快照', async t => {
    const { requests, upstream, chat } = await startMockStudio(t, (_request, res) => sse(res, [
        { candidates: [{ content: { parts: [{ text: '一部分' }] } }], usageMetadata: { promptTokenCount: 2000 } },
        { candidates: [{ content: { parts: [{ text: '，另一部分' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 2200, cachedContentTokenCount: 1800 } },
    ]));
    const stable = [
        { role: 'system', content: '稳定规则' },
        { role: 'user', content: '稳定问题' },
        { role: 'assistant', content: '稳定回复' },
    ];
    for (const text of ['动态一', '动态二']) {
        const events = await chat({
            provider: 'gemini', model: 'gemini-test', apiKey: 'fixture', baseUrl: upstream + '/v1beta',
            messages: [...stable, { role: 'system', promptPlacement: 'conversation', content: text }, { role: 'user', content: '新提问' }],
            cacheFriendly: true,
        });
        assert.deepEqual(events.at(-1), { done: true, usage: { inputTokens: 2200, cacheReadTokens: 1800, cacheWriteTokens: null } });
    }
    const [first, second] = requests;
    assert.equal(first.url.pathname, '/v1beta/models/gemini-test:streamGenerateContent');
    assert.equal(first.url.searchParams.get('alt'), 'sse');
    assert.equal(JSON.stringify(first.body.systemInstruction), JSON.stringify(second.body.systemInstruction));
    assert.equal(JSON.stringify(first.body.contents.slice(0, -1)), JSON.stringify(second.body.contents.slice(0, -1)));
    assert.deepEqual(first.body.contents.at(-1).parts, [
        { text: '[系统注释]\n动态一\n[/系统注释]' }, { text: '新提问' },
    ]);
});
