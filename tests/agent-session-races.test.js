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
