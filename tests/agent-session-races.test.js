import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStudioServer } from '../server.mjs';

const SESSIONS = '/api/studio/agent/sessions';
const IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

async function listen(t, server) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
    }));
    return `http://127.0.0.1:${server.address().port}`;
}

function request(base, route, method = 'GET', body) {
    return fetch(`${base}${route}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
    });
}

async function startStudio(t, upstreamOrigins = []) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-agent-session-'));
    const studio = createStudioServer({ dataDir: dir, upstreamOrigins });
    await studio.studioReady;
    const base = await listen(t, studio);
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    return { base, dir };
}

test('同一会话只启动一轮对话，删除后晚到的工具结果不会恢复会话或附件', { timeout: 20_000 }, async t => {
    let releaseTool;
    const toolResult = new Promise(resolve => { releaseTool = resolve; });
    let markToolStarted;
    const toolStarted = new Promise(resolve => { markToolStarted = resolve; });
    t.after(() => releaseTool());

    const comfyUrl = await listen(t, http.createServer(async (req, res) => {
        assert.equal(req.url, '/object_info');
        markToolStarted();
        await toolResult;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ SaveImage: { input: {}, output: [] } }));
    }));
    let calls = 0;
    const llmUrl = await listen(t, http.createServer(async (req, res) => {
        for await (const _ of req) { /* 读取请求体后再回复。 */ }
        calls++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: {
            role: 'assistant', content: '', tool_calls: [{ id: 'comfy-node-info', type: 'function', function: {
                name: 'comfy_node_info', arguments: JSON.stringify({ class_type: 'SaveImage' }),
            } }],
        } }] }));
    }));

    const { dir, base } = await startStudio(t, [comfyUrl, llmUrl]);

    const configure = await request(base, '/api/studio/config', 'PUT', { config: {
        comfyUrl,
        llm: { activeProfileId: 'mock', profiles: [{ id: 'mock', provider: 'openai_compat', baseUrl: llmUrl, apiKey: 'test-key', model: 'mock' }] },
    } });
    assert.equal(configure.status, 200);
    const created = await request(base, SESSIONS, 'POST', { kind: 'workshop' });
    assert.equal(created.status, 200);
    const { session } = await created.json();
    const sessionRoute = `${SESSIONS}/${session.id}`;

    const chats = await Promise.all([
        request(base, `${sessionRoute}/chat`, 'POST', { text: '核对节点' }),
        request(base, `${sessionRoute}/chat`, 'POST', { text: '再次核对' }),
    ]);
    assert.deepEqual(chats.map(chat => chat.status).sort(), [200, 409]);
    const chat = chats.find(chat => chat.status === 200);
    await toolStarted;
    const uploaded = await request(base, `${sessionRoute}/attachments`, 'POST', { dataUrl: IMAGE });
    assert.equal(uploaded.status, 200);
    const { attachment } = await uploaded.json();
    assert.equal((await request(base, attachment.url)).status, 200);
    const current = await request(base, sessionRoute);
    assert.equal((await current.json()).running, true);

    const deleted = await request(base, sessionRoute, 'DELETE');
    assert.equal(deleted.status, 200);
    assert.equal((await request(base, sessionRoute)).status, 404);
    assert.equal((await request(base, attachment.url)).status, 404);

    releaseTool();
    assert.match(await chat.text(), /"aborted":true/);
    assert.equal(calls, 1);
    assert.equal((await request(base, sessionRoute)).status, 404);
    const list = await request(base, SESSIONS);
    assert.deepEqual((await list.json()).sessions, []);
    const sessionsDir = path.join(dir, 'users', 'local_owner', 'agent', 'sessions');
    assert.deepEqual(await fs.readdir(sessionsDir), []);
});

test('并行更新同一空闲会话时保留各项修改与附件', async t => {
    const { base } = await startStudio(t);
    const created = await request(base, SESSIONS, 'POST', { kind: 'workshop' });
    const { session } = await created.json();
    const sessionRoute = `${SESSIONS}/${session.id}`;
    const responses = await Promise.all([
        request(base, sessionRoute, 'PATCH', { title: '重命名' }),
        request(base, sessionRoute, 'PATCH', { workflowId: 'wf_saved' }),
        request(base, `${sessionRoute}/attachments`, 'POST', { dataUrl: IMAGE, label: '底图' }),
        request(base, `${sessionRoute}/attachments`, 'POST', { dataUrl: IMAGE, label: '参考图' }),
    ]);
    assert.deepEqual(responses.map(response => response.status), [200, 200, 200, 200]);
    const updated = await request(base, sessionRoute);
    const { session: saved } = await updated.json();
    assert.equal(saved.title, '重命名');
    assert.equal(saved.workflowId, 'wf_saved');
    assert.deepEqual(new Set(saved.attachments.map(attachment => attachment.label)), new Set(['底图', '参考图']));
});

test('精修查看图片后连接重置只重发当前模型步骤，并保留已执行的工具和审图预览', async t => {
    const requests = [];
    const preview = 'data:image/jpeg;base64,' + Buffer.from('fixture-preview').toString('base64');
    let attachmentId;
    const llmUrl = await listen(t, http.createServer(async (req, res) => {
        assert.equal(req.url, '/v1/responses');
        let raw = '';
        for await (const chunk of req) raw += chunk;
        requests.push({ raw, body: JSON.parse(raw) });
        if (requests.length === 2) {
            req.socket.destroy();
            return;
        }
        const output = requests.length === 1 ? [
            { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '我先看图。' }] },
            { type: 'function_call', call_id: 'view', name: 'view_image', arguments: JSON.stringify({ source: `attachment:${attachmentId}` }) },
            { type: 'function_call', call_id: 'memory', name: 'memory_add', arguments: '{"text":"精修单测的设置"}' },
        ] : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '恢复后已完成。' }] }];
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Request-Id': `req_${requests.length}` });
        res.end(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output } })}\n\n`);
    }));
    const { base } = await startStudio(t, [llmUrl]);
    await request(base, '/api/studio/config', 'PUT', { config: {
        llm: { activeProfileId: 'mock', profiles: [{ id: 'mock', provider: 'openai_compat', baseUrl: llmUrl, model: 'gpt-6.2-sol' }] },
    } });
    assert.ok((await request(base, '/api/studio/agent/permissions', 'POST', { mode: 3, confirmHigh: true })).ok);
    const { session } = await (await request(base, SESSIONS, 'POST', { kind: 'edit' })).json();
    const route = `${SESSIONS}/${session.id}`;
    const { attachment } = await (await request(base, `${route}/attachments`, 'POST', {
        dataUrl: IMAGE, visionDataUrl: preview, kind: 'base', forVision: false,
    })).json();
    attachmentId = attachment.id;

    const initial = await request(base, `${route}/chat`, 'POST', { text: '请看精修底图' });
    const events = (await initial.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    assert.deepEqual(events.filter(event => event.type === 'tool_start').map(event => event.name), ['view_image', 'memory_add']);
    assert.deepEqual(events.filter(event => event.type === 'retry').map(event => [event.step, event.attempt]), [[2, 1]]);
    assert.equal(events.at(-1).type, 'done');
    assert.equal(events.at(-1).session.messages.at(-1).content, '恢复后已完成。');
    assert.equal(requests[1].raw, requests[2].raw, '只重发字节相同的模型请求');
    const images = requests[2].body.input.flatMap(message => Array.isArray(message.content) ? message.content : [])
        .filter(content => content.type === 'input_image');
    assert.deepEqual(images.map(image => image.image_url), [preview]);
    assert.equal((await (await request(base, `${route}/attachments/${attachment.id}`)).arrayBuffer()).byteLength,
        Buffer.from(IMAGE.split(',')[1], 'base64').length, '本地仍保留原尺寸文件');
    assert.equal((await (await request(base, '/api/studio/agent/memory')).json()).memory.length, 1);

    const next = await request(base, `${route}/chat`, 'POST', { text: '继续下一步' });
    assert.equal(next.status, 200);
    assert.match(await next.text(), /"type":"done"/);
});

test('精修接口拒绝请求后结束本轮，原会话马上可以继续发消息', async t => {
    let calls = 0;
    const llmUrl = await listen(t, http.createServer(async (req, res) => {
        for await (const _ of req) { /* 读取请求体后再回复。 */ }
        res.writeHead(++calls === 1 ? 401 : 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(calls === 1 ? { error: { message: 'fixture invalid credentials' } } : {
            choices: [{ message: { content: '续聊成功' }, finish_reason: 'stop' }],
        }));
    }));
    const { base } = await startStudio(t, [llmUrl]);
    await request(base, '/api/studio/config', 'PUT', { config: {
        llm: { activeProfileId: 'mock', profiles: [{ id: 'mock', provider: 'openai_compat', baseUrl: llmUrl, model: 'fixture' }] },
    } });
    const { session } = await (await request(base, SESSIONS, 'POST', { kind: 'edit' })).json();
    const route = `${SESSIONS}/${session.id}`;
    const chat = await request(base, `${route}/chat`, 'POST', { text: '开始' });
    const events = (await chat.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    assert.equal(events.at(-1).type, 'error');
    assert.equal(events.at(-1).session.messages.at(-1).isError, true);
    assert.equal(calls, 1);
    assert.equal((await (await request(base, route)).json()).running, false);

    const next = await request(base, `${route}/chat`, 'POST', { text: '继续' });
    assert.equal(next.status, 200);
    assert.match(await next.text(), /续聊成功/);
    assert.equal(calls, 2);
});

test('联网设置随会话持久保存，新会话默认关闭', async t => {
    const { base } = await startStudio(t);
    const { session: workshop } = await (await request(base, SESSIONS, 'POST', { kind: 'workshop' })).json();
    assert.equal(workshop.webResearchEnabled, false);
    const route = `${SESSIONS}/${workshop.id}`;
    const save = await request(base, route, 'PATCH', { webResearchEnabled: true });
    assert.equal(save.status, 200);
    const { session: saved } = await (await request(base, route)).json();
    assert.equal(saved.webResearchEnabled, true);
    const { session: edit } = await (await request(base, SESSIONS, 'POST', { kind: 'edit' })).json();
    assert.equal(edit.webResearchEnabled, false);
});

test('同一中转档案的 Claude 精修走 Anthropic Messages，GPT 工坊仍走 Responses', async t => {
    const requests = [];
    const upstreamOrigin = await listen(t, http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks));
        requests.push({ path: req.url, headers: req.headers, body });
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-Request-Id': `fixture-${requests.length}` });
        if (req.url === '/relay/v1/messages') {
            res.end(JSON.stringify({
                content: [{ type: 'text', text: 'Anthropic 精修' }],
                usage: { input_tokens: 40, cache_read_input_tokens: 10 },
            }));
            return;
        }
        res.end(JSON.stringify({
            id: 'resp_fixture', object: 'response', status: 'completed', output: [{
                type: 'message', id: 'output-1', role: 'assistant', status: 'completed',
                content: [{ type: 'output_text', text: 'OpenAI 工坊' }],
            }],
            usage: { input_tokens: 60, input_tokens_details: { cached_tokens: 40 }, output_tokens: 5 },
        }));
    }));
    const { base } = await startStudio(t, [upstreamOrigin]);
    const relay = {
        id: 'relay', baseUrl: `${upstreamOrigin}/relay/v1/responses`, provider: 'openai_compat',
        openAiApiMode: 'responses', apiKey: 'fixture-key', model: 'gpt-6.2-sol',
    };
    const model = '[示例渠道]claude-sonnet-5-5';
    const config = { llm: { activeProfileId: relay.id, profiles: [relay], modelSelections: {
        director: { profileId: relay.id, model, provider: 'anthropic' },
        workshop: { profileId: relay.id, model: relay.model, provider: 'openai_compat' },
    } } };
    assert.equal((await request(base, '/api/studio/config', 'PUT', { config })).status, 200);
    const saved = await (await request(base, '/api/studio/config')).json();
    assert.deepEqual(saved.config.llm, config.llm);

    for (const [kind, selectedModel, route] of [
        ['edit', model, 'messages'], ['workshop', relay.model, 'responses'],
    ]) {
        const { session } = await (await request(base, SESSIONS, 'POST', { kind, skillIds: [] })).json();
        const response = await request(base, `${SESSIONS}/${session.id}/chat`, 'POST', {
            profileId: relay.id, model: selectedModel, text: '请回答，不执行任何改动',
        });
        const frames = (await response.text()).split('\n')
            .filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
        const done = frames.find(item => item.type === 'done');
        assert.ok(done, JSON.stringify(frames));
        assert.deepEqual(done.session.messages.at(-1).requestInfo, { api: route, requestId: `fixture-${requests.length}` });
    }
    const [anthropic, openai] = requests;
    assert.deepEqual(requests.map(item => item.path), ['/relay/v1/messages', '/relay/v1/responses']);
    assert.equal(anthropic.body.model, model);
    assert.equal(anthropic.headers['x-api-key'], relay.apiKey);
    assert.equal(anthropic.headers['anthropic-version'], '2023-06-01');
    assert.equal(anthropic.body.tools.at(-1).cache_control.type, 'ephemeral');
    assert.equal(openai.body.model, relay.model);
    assert.equal(openai.headers.authorization, `Bearer ${relay.apiKey}`);
    assert.ok(Array.isArray(openai.body.input));
});
