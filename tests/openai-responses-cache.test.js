import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchOpenAiChat, getOpenAiRequestInfo, normalizeLlmUsage, readOpenAiChat } from '../server/llm-protocol.mjs';
import { createOutboundPolicy } from '../server/outbound-policy.mjs';

const profile = { baseUrl: 'https://compatible.test/v1', model: 'gpt-6.2-sol', apiKey: 'fixture' };
const body = {
    model: profile.model, stream: true, max_tokens: 600,
    tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
    tool_choice: { type: 'function', function: { name: 'lookup' } },
    messages: [
        { role: 'system', content: '静态规则' },
        { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA', detail: 'low' } }, { type: 'text', text: '本轮要求' }] },
    ],
};
const policy = createOutboundPolicy(['https://compatible.test']);
const send = (fields = {}, request = body, options = {}) => policy(() => fetchOpenAiChat({ ...profile, ...fields }, request, {
    sessionKey: 'test-session', allowNonStreamingFallback: true, ...options,
}));
const result = {
    id: 'resp_1', status: 'completed',
    output: [
        { type: 'reasoning', summary: [{ text: '允许展示的摘要' }], encrypted_content: 'opaque', id: 'rs_1' },
        { type: 'message', content: [{ type: 'output_text', text: '查询' }] },
        { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{ "n": 2 }' },
    ], usage: { input_tokens: 6012, input_tokens_details: { cached_tokens: 5800 } },
};
function capture(t, reply) {
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        const request = { url: url.pathname, headers: init.headers, body: JSON.parse(init.body) };
        requests.push(request);
        return reply(request);
    });
    return requests;
}
function sse(events) {
    const text = events.map(event => 'data: ' + JSON.stringify(event) + '\r\n\r\n').join('');
    const bytes = new TextEncoder().encode(text);
    return new Response(new ReadableStream({ start(controller) {
        for (let offset = 0; offset < bytes.length; offset += 17) controller.enqueue(bytes.slice(offset, offset + 17));
        controller.close();
    } }), { headers: { 'content-type': 'text/event-stream', 'x-oneapi-request-id': 'relay-27' } });
}

test('GPT 自动走 Responses 原生粘性端点，保留多模态前缀、工具参数原文、usage 和同一会话路由', async t => {
    const requests = capture(t, () => sse([
        { type: 'response.output_text.delta', output_index: 1, delta: '查' },
        { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: '允许展示' },
        { type: 'response.completed', response: result },
    ]));
    const first = await send();
    assert.deepEqual(getOpenAiRequestInfo(first), { api: 'responses', requestId: 'relay-27' });
    const data = await readOpenAiChat(first);
    const msg = data.choices[0].message;
    assert.equal(msg.content, '查询');
    assert.equal(msg.reasoning_content, '允许展示的摘要');
    assert.equal(msg.tool_calls[0].id, 'call_1');
    assert.equal(msg.tool_calls[0].function.arguments, '{ "n": 2 }');
    assert.deepEqual(msg.responsesReplay[0], { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque' });
    assert.deepEqual(normalizeLlmUsage('openai_compat', data.usage), { inputTokens: 6012, cacheReadTokens: 5800, cacheWriteTokens: null });
    const next = await send({}, { ...body, messages: [...body.messages, { role: 'assistant', ...msg }, { role: 'tool', tool_call_id: 'call_1', content: '工具返回' }] });
    await readOpenAiChat(next);
    assert.equal(requests[0].url, '/v1/responses');
    assert.equal(requests[0].body.store, false);
    assert.deepEqual(requests[0].body.include, ['reasoning.encrypted_content']);
    assert.equal(requests[0].body.stream_options, undefined);
    assert.equal(requests[0].body.max_output_tokens, 600);
    assert.deepEqual(requests[0].body.tools[0], { type: 'function', name: 'lookup', parameters: { type: 'object' }, strict: false });
    assert.deepEqual(requests[0].body.tool_choice, { type: 'function', name: 'lookup' });
    assert.deepEqual(requests[0].body.input, [
        { role: 'developer', content: '静态规则' },
        { role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA', detail: 'low' }, { type: 'input_text', text: '本轮要求' }] },
    ]);
    assert.equal(requests[1].body.prompt_cache_key, requests[0].body.prompt_cache_key);
    assert.equal(requests[0].headers['X-Session-ID'], undefined);
    assert.equal(JSON.stringify(requests[1].body.input.slice(0, 2)), JSON.stringify(requests[0].body.input));
    assert.deepEqual(requests[1].body.input.slice(2), [...msg.responsesReplay, { type: 'function_call_output', call_id: 'call_1', output: '工具返回' }]);
});

test('确认缺少 Responses 路由才退让，降级只影响本凭据并剥离私有的 Responses 回放', async t => {
    const requests = capture(t, req => {
        if (req.url === '/v1/responses') return Response.json({ error: { message: 'Invalid URL (POST /v1/responses)' } }, { status: 404 });
        return Response.json({ choices: [{ message: { content: '可用', responsesReplay: ['不可注入'] } }] });
    });
    const legacy = { ...body, messages: [{ role: 'assistant', content: '历史', responsesReplay: [{ role: 'assistant', content: '历史' }] }] };
    for (const apiKey of ['a', 'a', 'b']) {
        const response = await send({ apiKey }, legacy);
        assert.equal(getOpenAiRequestInfo(response).api, 'chat/completions');
        const data = await readOpenAiChat(response);
        assert.equal(data.choices[0].message.responsesReplay, undefined);
    }
    assert.deepEqual(requests.map(req => req.url), ['/v1/responses', '/v1/chat/completions', '/v1/chat/completions', '/v1/responses', '/v1/chat/completions']);
    for (const req of requests.filter(req => req.url.endsWith('/completions'))) {
        assert.equal(req.body.messages[0].responsesReplay, undefined);
        assert.equal(req.body.stream_options.include_usage, true);
    }
});

test('协议强制模式、完整 URL、非 GPT 兼容模型尊重所选路径，Responses JSON 与 SSE 终帧解析一致', async t => {
    const requests = capture(t, req => req.url.endsWith('/responses') ? Response.json(result) : Response.json({ choices: [{ message: { content: '普通兼容' } }] }));
    const calls = [
        [{ openAiApiMode: 'chat' }, body, 'chat/completions'],
        [{ baseUrl: profile.baseUrl + '/chat/completions' }, body, 'chat/completions'],
        [{}, { ...body, model: 'deepseek-chat' }, 'chat/completions'],
        [{ baseUrl: profile.baseUrl + '/responses' }, { ...body, model: 'my-deployment', stream: false }, 'responses'],
        [{ openAiApiMode: 'responses', promptCacheKey: 'off' }, { ...body, model: 'my-deployment' }, 'responses'],
    ];
    for (const [fields, request, api] of calls) {
        const response = await send(fields, request);
        assert.equal(getOpenAiRequestInfo(response).api, api);
        const data = await readOpenAiChat(response);
        assert.equal(data.choices[0].message.content, api === 'responses' ? '查询' : '普通兼容');
    }
    assert.equal(requests.at(-1).body.prompt_cache_key, undefined);
    assert.equal(requests.at(-1).headers['X-Session-ID'], undefined);
});

test('Responses 限流、密钥错误、模型缺失、服务器故障或残缺工具流一律只发一遍', async t => {
    let current;
    const requests = capture(t, () => current());
    for (const status of [401, 404, 429, 503]) {
        current = () => Response.json({ error: { code: 'model_not_found', message: 'model missing' } }, { status });
        const response = await send({ apiKey: 'errors' });
        assert.equal(response.status, status);
        await response.text();
    }
    current = () => sse([{ type: 'response.output_item.done', output_index: 0, item: result.output[2] }]);
    await assert.rejects(async () => readOpenAiChat(await send({ apiKey: 'errors' })), /未收到完成事件/);
    assert.equal(requests.length, 5);
});

test('Responses 逐项记住推理模型拒收的采样参数，同时保留工具、输出上限和路由键', async t => {
    const requests = capture(t, req => {
        const param = ['temperature', 'top_p'].find(field => req.body[field] != null);
        if (param) return Response.json({ error: { code: 'unsupported_parameter', param } }, { status: 400 });
        return Response.json(result);
    });
    for (let n = 0; n < 2; n++) await readOpenAiChat(await send({ apiKey: 'sampling' }, { ...body, temperature: 0.4, top_p: 0.92 }));
    assert.equal(requests.length, 4);
    assert.ok(requests.every(req => req.body.prompt_cache_key === 'test-session' && req.body.max_output_tokens === 600));
    assert.ok(!('top_p' in requests.at(-1).body) && !('temperature' in requests.at(-1).body));
});

test('Responses 为裸域名补齐 /v1，保留中转自定义前缀和明确填写的动作地址', async t => {
    const requests = capture(t, () => Response.json(result));
    for (const path of ['', '/v1/', '/gateway/llm', '/responses', '/gateway/responses/']) {
        await readOpenAiChat(await send({ baseUrl: 'https://compatible.test' + path }));
    }
    assert.deepEqual(requests.map(req => req.url), ['/v1/responses', '/v1/responses', '/gateway/llm/responses', '/responses', '/gateway/responses']);
});

test('视觉 Responses 仅写到最后一张稳定图，断点被明确拒绝时整组退让并记忆', async t => {
    let reject = '';
    const requests = capture(t, req => {
        if (reject && req.body.prompt_cache_options) return Response.json({ error: { code: 'unsupported_parameter', param: reject } }, { status: 400 });
        return Response.json(result);
    });
    const [image] = body.messages[1].content;
    const visual = {
        ...body, messages: [body.messages[0], { role: 'user', content: [image, image] }, { role: 'user', content: [image, { type: 'text', text: '动态指令' }] }],
    };
    const original = JSON.stringify(visual);
    const sendVision = async (fields = {}, model = 'gpt-6.2-sol') => readOpenAiChat(await send(fields, { ...visual, model }, { stableUserMessageIndex: 1 }));
    await sendVision({}, 'gpt-5.6');
    assert.deepEqual(requests[0].body.prompt_cache_options, { mode: 'explicit' });
    assert.deepEqual(requests[0].body.input[1].content.at(-1).prompt_cache_breakpoint, { mode: 'explicit' });
    assert.equal(requests[0].body.input[1].content[0].prompt_cache_breakpoint, undefined);
    assert.equal(requests[0].body.input[2].content[0].prompt_cache_breakpoint, undefined);
    await sendVision({}, 'gpt-5.5');
    assert.equal(requests[1].body.prompt_cache_options, undefined);
    assert.doesNotMatch(JSON.stringify(requests[1].body), /prompt_cache_breakpoint/);
    for (const field of ['input[1].content[1].prompt_cache_breakpoint', 'prompt_cache_options.mode']) {
        reject = field;
        const index = requests.length;
        for (let n = 0; n < 2; n++) await sendVision({ apiKey: 'vision-' + field });
        assert.equal(requests.length - index, 3);
        assert.ok(requests[index].body.prompt_cache_options);
        for (const req of requests.slice(index + 1)) {
            assert.equal(req.url, '/v1/responses');
            assert.equal(req.body.prompt_cache_key, 'test-session');
            assert.equal(req.body.input.length, 3);
            assert.doesNotMatch(JSON.stringify(req.body), /prompt_cache_breakpoint|prompt_cache_options/);
        }
    }
    assert.equal(JSON.stringify(visual), original);
});
