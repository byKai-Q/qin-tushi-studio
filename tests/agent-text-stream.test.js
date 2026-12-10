import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createStudioServer } from '../server.mjs';
import { pipeSseStream } from '../server/llm-protocol.mjs';

const chatFrame = (delta, finish_reason = null) => ({ choices: [{ delta, finish_reason }] });
const chatTool = (args, initial = {}) => chatFrame({ tool_calls: [{ index: 0, ...initial, function: {
    ...(initial.id ? { name: 'workflow_get' } : {}), arguments: args,
} }] });
const geminiPart = { thoughtSignature: 'gemini-signature', functionCall: { id: 'gemini-call-id', name: 'workflow_get', args: {} } };
const geminiFrame = (parts, finishReason) => ({ candidates: [{ content: { parts }, finishReason }] });
const anthropicBlock = (type, index, fields = {}) => ({ type: `content_block_${type}`, index, ...fields });

const providers = [
    {
        label: 'Chat Completions', provider: 'openai_compat', openAiApiMode: 'chat', route: /^\/v1\/chat\/completions$/,
        start: [chatFrame({ content: '<Th' }), chatFrame({ content: 'ink>隐藏正文</th' }), chatFrame({ content: 'ink>正在' }), chatTool('{', { id: 'call_fixture' })],
        end: [chatTool('}'), chatFrame({ content: '检查' }, 'tool_calls'), '[DONE]'],
        json: { choices: [{ message: { content: '检查完成' } }] },
    },
    {
        label: 'Responses', provider: 'openai_compat', openAiApiMode: 'responses', route: /^\/v1\/responses$/,
        start: [{ type: 'response.output_text.delta', delta: '正在' }],
        end: [{ type: 'response.completed', response: { status: 'completed', output: [
            { type: 'message', content: [{ type: 'output_text', text: '正在检查' }] },
            { type: 'function_call', call_id: 'call_fixture', name: 'workflow_get', arguments: '{}', status: 'completed' },
        ] } }],
        json: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '检查完成' }] }] },
    },
    {
        label: 'Anthropic Messages', provider: 'anthropic', route: /^\/v1\/messages$/,
        start: [
            { type: 'message_start', message: { role: 'assistant', content: [] } },
            anthropicBlock('start', 0, { content_block: { type: 'thinking', thinking: '' } }),
            anthropicBlock('delta', 0, { delta: { type: 'thinking_delta', thinking: '隐藏正文' } }),
            anthropicBlock('delta', 0, { delta: { type: 'signature_delta', signature: 'anthropic-signature' } }),
            anthropicBlock('stop', 0),
            anthropicBlock('start', 1, { content_block: { type: 'text', text: '' } }),
            anthropicBlock('delta', 1, { delta: { type: 'text_delta', text: '正在' } }),
        ],
        end: [
            anthropicBlock('delta', 1, { delta: { type: 'text_delta', text: '检查' } }),
            anthropicBlock('stop', 1),
            anthropicBlock('start', 2, { content_block: { type: 'tool_use', id: 'call_fixture', name: 'workflow_get', input: {} } }),
            anthropicBlock('delta', 2, { delta: { type: 'input_json_delta', partial_json: '{' } }),
            anthropicBlock('delta', 2, { delta: { type: 'input_json_delta', partial_json: '}' } }),
            anthropicBlock('stop', 2),
            { type: 'message_delta', delta: { stop_reason: 'tool_use' } }, { type: 'message_stop' },
        ],
        json: { content: [{ type: 'text', text: '检查完成' }] },
        checkReplay: body => assert.equal(body.messages.find(message => message.role === 'assistant').content[0].signature, 'anthropic-signature'),
    },
    {
        label: 'Gemini', provider: 'gemini', route: /^\/v1beta\/models\/mock-model:streamGenerateContent\?.*alt=sse/,
        start: [geminiFrame([{ text: '隐藏正文', thought: true }, { text: '正在' }])],
        end: [geminiFrame([{ text: '检查' }, geminiPart], 'STOP')],
        json: geminiFrame([{ text: '检查完成' }], 'STOP'),
        checkReplay: body => {
            assert.deepEqual(body.contents.find(content => content.role === 'model').parts.at(-1), geminiPart);
            assert.equal(body.contents.at(-1).parts[0].functionResponse.id, geminiPart.functionCall.id);
        },
    },
];

const wire = frames => frames.map(frame => `data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`).join('');

async function listen(t, server) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
    }));
    return `http://127.0.0.1:${server.address().port}`;
}

async function openTurn(t, fixture, { kind = 'workshop', truncated = false } = {}) {
    const requests = [];
    let release;
    const readyToFinish = new Promise(resolve => { release = resolve; });
    const upstream = await listen(t, http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        requests.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks)) });
        if (requests.length > 1) {
            res.setHeader('Content-Type', 'application/json');
            return res.end(JSON.stringify(fixture.json));
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(wire(fixture.start));
        await readyToFinish;
        res.end(truncated ? '' : wire(fixture.end));
    }));
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'qin-agent-stream-'));
    const studio = createStudioServer({ dataDir, upstreamOrigins: [upstream] });
    await studio.studioReady;
    const origin = await listen(t, studio);
    t.after(() => rm(dataDir, { force: true, recursive: true }));
    const api = (url, method, body) => fetch(origin + url, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(6000),
    });
    const profile = { id: 'mock', provider: fixture.provider, openAiApiMode: fixture.openAiApiMode, baseUrl: `${upstream}/v1`, model: 'mock-model', apiKey: 'mock-key' };
    const config = await api('/api/studio/config', 'PUT', { config: { llm: { activeProfileId: profile.id, profiles: [profile] } } });
    assert.equal(config.status, 200);
    const { session } = await (await api('/api/studio/agent/sessions', 'POST', { kind })).json();
    const response = await api(`/api/studio/agent/sessions/${session.id}/chat`, 'POST', { text: '检查工作流', profileId: profile.id });
    assert.equal(response.status, 200);
    return { response, requests, release };
}

for (const [index, fixture] of providers.entries()) {
    test(`${fixture.label} 在结果未完成时向精修或工坊推送正文，工具在完整终帧后执行`, async t => {
        const { response, requests, release } = await openTurn(t, fixture, { kind: index % 2 ? 'edit' : 'workshop' });
        const events = [];
        try {
            await pipeSseStream(response.body, event => {
                events.push(event);
                if (event.type === 'message_delta') release();
            });
        } finally {
            release();
        }
        const deltas = events.filter(event => event.type === 'message_delta');
        assert.equal(deltas[0].delta, '正在');
        assert.equal(deltas.map(event => event.delta).join(''), '正在检查');
        assert.equal(new Set(deltas.map(event => event.messageId)).size, 1);
        const committedAt = events.findIndex(event => event.message?.id === deltas[0].messageId);
        assert.equal(events[committedAt].message.content, '正在检查');
        assert.ok(events.indexOf(deltas.at(-1)) < committedAt);
        const tools = events.map((event, i) => event.type === 'tool_start' ? i : -1).filter(i => i >= 0);
        assert.equal(tools.length, 1);
        assert.ok(committedAt < tools[0]);
        assert.deepEqual(events[tools[0]].args, {});
        assert.equal(events.at(-1).type, 'done');
        assert.deepEqual(events.at(-1).session.messages.filter(message => message.role === 'assistant').map(message => message.content), ['正在检查', '检查完成']);
        assert.equal(requests.length, 2);
        assert.match(requests[0].url, fixture.route);
        if (fixture.provider !== 'gemini') assert.equal(requests[0].body.stream, true);
        fixture.checkReplay?.(requests[1].body);
    });
}

test('上游在正文和半截工具参数后中断时撤回实时草稿，原步骤与工具均不落盘', async t => {
    const { response, requests, release } = await openTurn(t, providers[0], { truncated: true });
    const events = [];
    try {
        await pipeSseStream(response.body, event => {
            events.push(event);
            if (event.type === 'message_delta') release();
        });
    } finally {
        release();
    }
    const delta = events.find(event => event.type === 'message_delta');
    const clear = events.find(event => event.type === 'message_delta_clear');
    assert.equal(clear.messageId, delta.messageId);
    assert.ok(events.indexOf(delta) < events.indexOf(clear));
    assert.ok(events.every(event => event.type !== 'tool_start' && event.message?.id !== delta.messageId));
    assert.equal(events.at(-1).type, 'error');
    assert.ok(!events.at(-1).session.messages.some(message => message.id === delta.messageId));
    assert.equal(requests.length, 1);
});
