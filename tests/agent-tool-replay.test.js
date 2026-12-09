import test from 'node:test';
import assert from 'node:assert/strict';
import { callLlm, executeTool, publicMessage } from '../server/agent-runtime.mjs';

test('伙伴检索保留候选排名和首选接口，详细查询与 MCP 仍提供所有端口', async () => {
    const objectInfo = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`Sample${index}`, {
        category: 'sampling',
        input: { required: {
            image: ['IMAGE'], model: ['MODEL'], guide: ['CONDITIONING'], conditioning: ['CONDITIONING'], seed: ['INT'],
        } },
        output: ['IMAGE', 'MASK', 'CONDITIONING'],
        output_node: index === 1,
    }]));
    const ctx = { session: { kind: 'workshop' }, objectInfo };
    const args = { query: 'sample', limit: 20 };
    const compact = await executeTool(ctx, 'comfy_search_nodes', args);
    const full = await executeTool({ ...ctx, session: { kind: 'mcp' } }, 'comfy_search_nodes', args);
    const { results } = JSON.parse(compact.text);
    const rich = JSON.parse(full.text).results;
    assert.deepEqual(results.map(r => r.class_type), rich.map(r => r.class_type));
    assert.deepEqual(results[0], rich[0]);
    assert.equal(results[1].output_node, true);
    assert.ok(compact.text.length < full.text.length / 2);
    const selected = await executeTool(ctx, 'comfy_node_info', { class_type: results.at(-1).class_type });
    assert.ok(JSON.parse(selected.text).inputs.some(input => input.name === 'conditioning'));
});

const profile = { provider: 'openai_compat', baseUrl: 'https://api.openai.com/v1', id: 'fixture', apiKey: 'fixture', model: 'fixture-model' };
const firstTurn = { system: '固定系统文本', history: [{ role: 'user', content: '测试工具' }], sessionKey: 'fixture-chat' };

test('Anthropic 伙伴请求当步写入用户或工具前缀，保留上一次断点和原始工具块', async t => {
    const calls = [];
    t.mock.method(globalThis, 'fetch', (_url, options) => {
        calls.push(JSON.parse(options.body));
        const content = calls.length < 3
            ? [{ type: 'tool_use', id: 'tool-' + calls.length, name: 'workflow_get', input: {} }]
            : [{ type: 'text', text: '完成' }];
        return Response.json({ content, stop_reason: calls.length < 3 ? 'tool_use' : 'end_turn' });
    });
    const history = [...firstTurn.history];
    for (let step = 0; step < 3; step++) {
        const reply = await callLlm({ ...profile, provider: 'anthropic', baseUrl: 'https://api.anthropic.com' }, { ...firstTurn, history });
        if (!reply.toolCalls.length) break;
        const [tool] = reply.toolCalls;
        history.push({ role: 'assistant', content: reply.content, toolCalls: reply.toolCalls, raw: reply.raw },
            { role: 'tool', name: tool.name, toolCallId: tool.id, ok: true, content: '工具结果-' + step });
    }
    const markedHistory = calls.map(body => body.messages.flatMap(message => message.content.filter(block => block.cache_control)
        .map(block => [message.role, block.type, block.tool_use_id || block.text])));
    assert.deepEqual(markedHistory, [
        [['user', 'text', '测试工具']],
        [['user', 'text', '测试工具'], ['user', 'tool_result', 'tool-1']],
        [['user', 'tool_result', 'tool-1'], ['user', 'tool_result', 'tool-2']],
    ]);
    for (const [step, body] of calls.entries()) {
        const marks = [...body.tools, ...body.system, ...body.messages.flatMap(m => m.content)].filter(block => block.cache_control);
        assert.equal(marks.length, step === 0 ? 3 : 4);
    }
    assert.deepEqual(calls[1].messages[0], calls[0].messages[0]);
    assert.deepEqual(calls[2].messages.slice(1, 3), calls[1].messages.slice(1, 3));
    assert.deepEqual(calls[2].messages[1].content, history[1].raw.anthropicBlocks);
});

function followup(reply) {
    return [...firstTurn.history, { role: 'assistant', content: reply.content, toolCalls: reply.toolCalls, raw: JSON.parse(JSON.stringify(reply.raw)) },
        { role: 'tool', name: 'workflow_get', toolCallId: 'call1', ok: true, content: '{"node_count":0}' }];
}

test('Chat 工具跟进按原字节回放参数和可见正文，不保存明文思考', async t => {
    const wireArgs = '{ "count" : 1.0, "word": "\\u4e2d" }';
    const calls = [];
    t.mock.method(globalThis, 'fetch', (_url, options) => {
        calls.push(JSON.parse(options.body));
        const message = calls.length === 1 ? {
            content: '<think>private-thought</think>\n 正文  ',
            tool_calls: [{ id: 'call1', type: 'function', function: { name: 'workflow_get', arguments: wireArgs } }],
        } : { content: '完成' };
        return Response.json({ choices: [{ message, finish_reason: calls.length === 1 ? 'tool_calls' : 'stop' }] });
    });
    const reply = await callLlm(profile, firstTurn);
    assert.equal(reply.content, '正文');
    assert.deepEqual(reply.toolCalls[0].args, { count: 1, word: '中' });
    const history = followup(reply);
    assert.doesNotMatch(JSON.stringify(history), /private-thought/);
    await callLlm(profile, { ...firstTurn, history });
    assert.deepEqual(calls[1].messages.slice(0, calls[0].messages.length), calls[0].messages);
    assert.equal(calls[1].messages[2].tool_calls[0].function.arguments, wireArgs);
    assert.equal(calls[1].messages[2].content, '\n 正文  ');
});

test('Responses 工具跟进以同档案、凭据、模型与会话为限，回放原生加密项', async t => {
    const calls = [];
    const encrypted = 'opaque-fixture';
    const nativeProfile = { ...profile, openAiApiMode: 'responses' };
    t.mock.method(globalThis, 'fetch', (url, options) => {
        const body = JSON.parse(options.body);
        calls.push({ path: url.pathname, body });
        if (url.pathname.endsWith('/chat/completions')) return Response.json({ choices: [{ message: { content: '完成' } }] });
        const output = calls.length === 1 ? [
            { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: encrypted },
            { type: 'function_call', call_id: 'call1', name: 'workflow_get', arguments: '{}' },
        ] : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '完成' }] }];
        return Response.json({ status: 'completed', output });
    });
    const reply = await callLlm(nativeProfile, firstTurn);
    assert.equal(calls[0].path, '/v1/responses');
    const history = followup(reply);
    assert.doesNotMatch(JSON.stringify(publicMessage(history[1])), /opaque-fixture/);
    await callLlm(nativeProfile, { ...firstTurn, history });
    const input = calls[1].body.input;
    assert.ok(input.some(item => item.encrypted_content === encrypted));
    assert.ok(input.some(item => item.type === 'function_call_output' && item.call_id === 'call1'));
    assert.equal(calls[1].body.store, false);
    for (const [changed, sessionKey] of [
        [{ ...nativeProfile, id: 'other-profile' }, firstTurn.sessionKey],
        [{ ...nativeProfile, apiKey: 'other-key' }, firstTurn.sessionKey],
        [{ ...nativeProfile, model: 'other-model' }, firstTurn.sessionKey],
        [nativeProfile, 'other-chat'],
        [{ ...nativeProfile, openAiApiMode: 'chat' }, firstTurn.sessionKey],
    ]) {
        await callLlm(changed, { ...firstTurn, history, sessionKey });
        assert.doesNotMatch(JSON.stringify(calls.at(-1).body), /opaque-fixture|responsesReplay/);
    }
});
