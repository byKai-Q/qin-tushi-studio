import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStudioServer } from '../server.mjs';

const model = 'gpt-6.2-sol';

async function listen(server) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${server.address().port}`;
}

function frames(res, events) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Oneapi-Request-Id': 'fixture-request' });
    res.end(events.map(event => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join(''));
}

function responseFrames(item, inputTokens, cachedTokens) {
    const isCall = item.type === 'function_call';
    const delta = isCall ? item.arguments : item.content[0].text;
    const added = isCall ? { ...item, arguments: '' } : { ...item, content: [] };
    const eventName = isCall ? 'response.function_call_arguments.delta' : 'response.output_text.delta';
    const response = {
        id: 'resp_fixture', object: 'response', model, status: 'completed', output: [item],
        usage: { input_tokens: inputTokens, input_tokens_details: { cached_tokens: cachedTokens }, output_tokens: 8 },
    };
    return [
        { type: 'response.created', response: { id: response.id, status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { ...added, status: 'in_progress' } },
        ...[delta.slice(0, 2), delta.slice(2)].filter(Boolean).map(part => ({
            type: eventName, output_index: 0, item_id: item.id, content_index: 0, delta: part,
        })),
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response },
    ];
}

const textItem = text => ({
    type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
});

async function studioWithUpstream(t, reply) {
    const seen = [];
    const upstream = http.createServer(async (req, res) => {
        if (req.url === '/object_info') return res.end('{}');
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const entry = { path: req.url, body: JSON.parse(Buffer.concat(chunks)) };
        seen.push(entry);
        frames(res, reply(entry, seen.length - 1));
    });
    const upstreamOrigin = await listen(upstream);
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'qin-responses-entry-'));
    const studio = createStudioServer({ dataDir, upstreamOrigins: [upstreamOrigin] });
    t.after(async () => {
        for (const server of [studio, upstream]) {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
        await rm(dataDir, { recursive: true, force: true });
    });
    await studio.studioReady;
    const origin = await listen(studio);
    async function request(route, body, method = 'POST') {
        const response = await fetch(origin + route, {
            method, headers: { 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await response.text();
        assert.ok(response.ok, text);
        if (response.headers.get('Content-Type')?.includes('text/event-stream')) {
            return text.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)));
        }
        return JSON.parse(text);
    }
    return { seen, request, profile: { id: 'mock', baseUrl: upstreamOrigin + '/v1', provider: 'openai_compat', model } };
}

test('节点工坊通过 Responses 执行流式工具，下一步和跨轮续聊都沿用原请求前缀', async t => {
    const call = {
        type: 'function_call', id: 'fc_fixture', call_id: 'call_fixture', name: 'memory_add',
        arguments: JSON.stringify({ text: '使用柔光' }), status: 'completed',
    };
    const { seen, request, profile } = await studioWithUpstream(t, (_request, i) => i === 0
        ? responseFrames(call, 2000, 0) : responseFrames(textItem('已记录。'), 2400, 2048));
    await request('/api/studio/config', { config: { llm: { activeProfileId: profile.id, profiles: [profile] } } }, 'PUT');
    await request('/api/studio/agent/permissions', { mode: 3, confirmHigh: true });
    const { session } = await request('/api/studio/agent/sessions', { kind: 'workshop', skillIds: [] });
    const chat = text => request(`/api/studio/agent/sessions/${session.id}/chat`, { profileId: profile.id, text });
    const firstTurn = await chat('记住使用柔光');
    const done = firstTurn.find(e => e.type === 'done');
    assert.ok(done, JSON.stringify(firstTurn));
    assert.equal(done.usage.inputTokens, 4400);
    assert.equal(done.usage.cacheReadTokens, 2048);
    assert.equal(firstTurn.filter(e => e.type === 'tool_start').length, 1);
    assert.equal((await request('/api/studio/agent/memory', undefined, 'GET')).memory[0].text, '使用柔光');
    assert.ok((await chat('继续')).some(e => e.type === 'done'));
    assert.deepEqual(seen.map(x => x.path), Array(3).fill('/v1/responses'));
    const [first, followup, next] = seen.map(x => x.body);
    assert.ok(first.prompt_cache_key);
    for (const body of [followup, next]) {
        assert.equal(body.stream, true);
        assert.equal(body.store, false);
        assert.equal(body.prompt_cache_key, first.prompt_cache_key);
        assert.equal(JSON.stringify(body.tools), JSON.stringify(first.tools));
    }
    assert.equal(JSON.stringify(followup.input.slice(0, first.input.length)), JSON.stringify(first.input));
    assert.equal(JSON.stringify(next.input.slice(0, followup.input.length)), JSON.stringify(followup.input));
    assert.equal(followup.input.find(x => x.type === 'function_call').call_id, call.call_id);
    const toolOutput = followup.input.find(x => x.type === 'function_call_output');
    assert.equal(toolOutput.call_id, call.call_id);
    assert.match(toolOutput.output, /使用柔光/);
});

test('分镜流式入口自动走 Responses，同一模型显式指定 Chat 时保留 Chat Completions', async t => {
    const { seen, request, profile } = await studioWithUpstream(t, entry => entry.path === '/v1/responses'
        ? responseFrames(textItem('灯光变暗。'), 3200, 2304)
        : [
            { choices: [{ delta: { content: '兼容回复' }, finish_reason: 'stop' }] },
            { choices: [], usage: { prompt_tokens: 400, prompt_tokens_details: { cached_tokens: 0 } } }, '[DONE]',
        ]);
    const payload = { ...profile, chatId: 'scene', messages: [{ role: 'system', content: '静态角色' }, { role: 'user', content: '第一幕' }] };
    const stream = await request('/api/studio/llm/chat', payload);
    assert.equal(stream.map(e => e.delta || '').join(''), '灯光变暗。');
    assert.deepEqual(stream.at(-1), { done: true, usage: { inputTokens: 3200, cacheReadTokens: 2304, cacheWriteTokens: null } });
    const legacy = await request('/api/studio/llm/chat', { ...payload, openAiApiMode: 'chat' });
    assert.equal(legacy.map(e => e.delta || '').join(''), '兼容回复');
    assert.equal(legacy.at(-1).usage.cacheReadTokens, 0);
    assert.deepEqual(seen.map(x => x.path), ['/v1/responses', '/v1/chat/completions']);
    assert.deepEqual(seen[1].body.messages, payload.messages);
});

test('视觉导演 Responses 多轮保留同一底图和参考图块，流式 JSON 携带缓存用量', async t => {
    const result = { directorReply: '已审片', shouldRunEdit: true, compiledPrompt: 'Refine the lighting.', mossRefinePrompt: '' };
    const { seen, request, profile } = await studioWithUpstream(t, () => responseFrames(textItem(JSON.stringify(result)), 8400, 8192));
    const image = label => 'data:image/png;base64,' + Buffer.from(label).toString('base64');
    const payload = { ...profile, sessionId: 'canvas', baseDataUrl: image('base'), refDataUrls: [image('ref')] };
    for (const i of [1, 2]) {
        const json = await request('/api/studio/director/vision-compile', {
            ...payload, userText: '修订 ' + i, spatialAnchors: [{ x: i }], overlayDataUrl: image('overlay' + i),
        });
        assert.deepEqual(json.result, result);
        assert.equal(json.usage.cacheReadTokens, 8192);
    }
    assert.deepEqual(seen.map(x => x.path), ['/v1/responses', '/v1/responses']);
    const [first, second] = seen.map(x => x.body);
    assert.ok(first.prompt_cache_key);
    assert.equal(second.prompt_cache_key, first.prompt_cache_key);
    const parts = body => body.input.filter(item => item.role === 'user').flatMap(item => item.content);
    assert.equal(first.input.filter(item => item.role === 'user').length, 2);
    assert.deepEqual(first.input.find(item => item.role === 'user'), second.input.find(item => item.role === 'user'));
    assert.equal(JSON.stringify(parts(first).slice(0, 4)), JSON.stringify(parts(second).slice(0, 4)));
    for (const [i, body] of [first, second].entries()) {
        assert.deepEqual(parts(body).filter(x => x.type === 'input_image').map(x => x.image_url), [
            image('base'), image('ref'), image('overlay' + (i + 1)),
        ]);
        assert.match(parts(body).at(-1).text, new RegExp('修订 ' + (i + 1)));
    }
});
