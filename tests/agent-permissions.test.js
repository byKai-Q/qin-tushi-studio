import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createStudioServer } from '../server.mjs';

const AGENT = '/api/studio/agent';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const OBJECT_INFO = {
    LoadImage: { input: { required: { image: [['source.png']] } }, output: ['IMAGE', 'MASK'] },
    SaveImage: { input: { required: { images: ['IMAGE'], filename_prefix: ['STRING', { default: 'ComfyUI' }] } }, output: [], output_node: true },
    PreviewImage: { input: { required: { images: ['IMAGE'] } }, output: [], output_node: true },
    MockDeleteNode: { input: { required: {} }, output: [], output_node: true },
};
const graphOps = [
    { op: 'add_node', id: '1', class_type: 'LoadImage' },
    { op: 'add_node', id: '2', class_type: 'SaveImage' },
    { op: 'connect', from_id: '1', from_slot: 0, to_id: '2', to_input: 'images' },
];

async function listen(t, server) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
    }));
    return `http://127.0.0.1:${server.address().port}`;
}

async function startStudio(t) {
    const submissions = [];
    const reviews = [];
    const reviewReply = { decision: 'pause', reason: '模拟哨兵发现操作超出授权目标。' };
    let statusReads = 0;
    const upstream = await listen(t, http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://localhost');
        const send = (value, status = 200) => {
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(value));
        };
        if (url.pathname === '/system_stats') {
            statusReads++;
            return send({ system: { comfyui_version: 'mock-comfy' }, devices: [] });
        }
        if (url.pathname === '/queue') return send({ queue_running: [], queue_pending: [] });
        if (url.pathname === '/object_info') return send(OBJECT_INFO);
        if (url.pathname === '/view') {
            res.writeHead(200, { 'Content-Type': 'image/png' });
            return res.end(PNG);
        }
        if (url.pathname.startsWith('/history/')) {
            const id = url.pathname.split('/').at(-1);
            const submitted = submissions[Number(id.slice(2)) - 1];
            if (!submitted) return send({});
            const temporary = Object.values(submitted).some(node => node.class_type === 'PreviewImage');
            return send({ [id]: { status: { status_str: 'success', completed: true }, outputs: {
                2: { images: [{ filename: `${id}.png`, subfolder: '', type: temporary ? 'temp' : 'output' }] },
            } } });
        }
        if (req.method === 'POST') {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const request = JSON.parse(Buffer.concat(chunks));
            if (url.pathname === '/prompt') {
                submissions.push(request.prompt);
                return send({ prompt_id: `p-${submissions.length}` });
            }
            if (url.pathname === '/v1/chat/completions') {
                reviews.push(request);
                return send({ choices: [{ message: { content: JSON.stringify(reviewReply) }, finish_reason: 'stop' }] });
            }
        }
        send({ error: '未配置的模拟路由' }, 404);
    }));
    const tempRoot = path.resolve(os.tmpdir());
    const dataDir = await mkdtemp(path.join(tempRoot, 'qin-agent-permissions-'));
    const studio = createStudioServer({ dataDir, upstreamOrigins: [upstream] });
    await studio.studioReady;
    const origin = await listen(t, studio);
    t.after(() => {
        assert.equal(path.dirname(path.resolve(dataDir)), tempRoot);
        assert.ok(path.basename(dataDir).startsWith('qin-agent-permissions-'));
        return rm(dataDir, { recursive: true, force: true });
    });
    const api = async (url, { method = 'GET', body, bearer = '' } = {}) => {
        const response = await fetch(origin + url, {
            method,
            headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(8000),
        });
        return { status: response.status, data: await response.json() };
    };
    const post = (url, body, bearer) => api(url, { method: 'POST', body, bearer });
    const config = await api('/api/studio/config', { method: 'PUT', body: { config: {
        comfyUrl: upstream,
        llm: { activeProfileId: 'sentinel', profiles: [
            { id: 'sentinel', provider: 'openai_compat', baseUrl: `${upstream}/v1`, model: 'fixture-review', apiKey: 'fixture-key' },
        ] },
    } } });
    assert.equal(config.status, 200);
    const tokenResult = await post(`${AGENT}/mcp-token`, {});
    assert.equal(tokenResult.status, 200);
    const token = tokenResult.data.token;
    const rpc = async (method, params = {}) => {
        const result = await post('/api/mcp', { jsonrpc: '2.0', id: 1, method, params }, token);
        assert.equal(result.status, 200);
        assert.ok(!result.data.error, JSON.stringify(result.data.error));
        return result.data.result;
    };
    const tool = (name, args = {}) => rpc('tools/call', { name, arguments: args });
    async function waitForAction(id, status) {
        const deadline = Date.now() + 8000;
        let action;
        do {
            ({ action } = (await tool('action_status', { action_id: id })).structuredContent);
            if (action.status === status || ['completed', 'failed', 'rejected', 'risk_paused', 'stale', 'expired', 'cancelled'].includes(action.status)) break;
            await sleep(25);
        } while (Date.now() < deadline);
        assert.equal(action.status, status, JSON.stringify(action));
        return action;
    }
    const setMode = (settings, bearer) => post(`${AGENT}/permissions`, settings, bearer);
    const decide = (id, decision, bearer) => post(`${AGENT}/actions/${id}/decision`, { decision }, bearer);
    const getGallery = async () => (await api('/api/studio/gallery')).data.items;
    return { api, rpc, tool, waitForAction, setMode, decide, getGallery, token, submissions, reviews, reviewReply, statusReads: () => statusReads };
}

test('默认半自动直接查询、改草稿和试跑，正式运行在工作室放行后才提交和入库', async t => {
    const studio = await startStudio(t);
    assert.equal((await studio.api(`${AGENT}/permissions`)).data.settings.mode, 2);
    const initial = await studio.rpc('initialize');
    assert.match(initial.instructions, /半自动（默认）/);
    assert.match(initial.instructions, /approval_required/);
    assert.match(initial.instructions, /action_status/);
    const read = await studio.tool('comfy_status');
    assert.equal(read.structuredContent.status, 'completed');
    assert.equal(studio.statusReads(), 1);
    assert.match(read.content[0].text, /mock-comfy/);

    const edit = await studio.tool('workflow_edit', { ops: graphOps, note: '搭建图片工作流' });
    assert.equal(edit.structuredContent.status, 'completed');
    assert.equal(edit.structuredContent.effect, 'graph_edit');
    const changed = await studio.tool('workflow_edit', { ops: [{ op: 'set_input', id: '2', name: 'filename_prefix', value: 'approved-prefix' }] });
    assert.equal(changed.structuredContent.changes.ops[0].previous, 'ComfyUI');

    const preview = (await studio.tool('workflow_test', { note: '先看预览' })).structuredContent;
    await studio.waitForAction(preview.action_id, 'completed');
    assert.equal(studio.submissions.length, 1);
    assert.equal(studio.submissions[0][2].class_type, 'PreviewImage');
    assert.deepEqual(await studio.getGallery(), []);

    const run = (await studio.tool('workflow_run', { note: '确认后正式运行' })).structuredContent;
    assert.equal(run.status, 'approval_required');
    assert.equal(run.reason, '确认后正式运行');
    assert.match(run.impact, /素材库/);
    assert.match(run.approval_path, new RegExp(run.action_id));
    assert.equal((await studio.api(`${AGENT}/actions?pending=1`)).data.actions[0].action_id, run.action_id);
    assert.equal((await studio.decide(run.action_id, 'approve', studio.token)).status, 403);
    await studio.waitForAction(run.action_id, 'approval_required');
    assert.equal(studio.submissions.length, 1);
    assert.deepEqual(await studio.getGallery(), []);

    assert.equal((await studio.decide(run.action_id, 'approve')).status, 200);
    await studio.waitForAction(run.action_id, 'completed');
    assert.equal(studio.submissions.length, 2);
    assert.equal(studio.submissions[1][2].class_type, 'SaveImage');
    assert.equal(studio.submissions[1][2].inputs.filename_prefix, 'approved-prefix');
    assert.equal((await studio.getGallery()).length, 1);
    assert.equal((await studio.decide(run.action_id, 'approve')).status, 404);
});

test('全手动每次只读也分别放行，升级两种自动档需要用户二次确认', async t => {
    const studio = await startStudio(t);
    assert.equal((await studio.setMode({ mode: 1 })).data.settings.mode, 1);
    const [first, second] = await Promise.all([studio.tool('comfy_status'), studio.tool('comfy_status')]);
    const a = first.structuredContent;
    const b = second.structuredContent;
    assert.equal(a.status, 'approval_required');
    assert.equal(b.status, 'approval_required');
    assert.notEqual(a.action_id, b.action_id);
    assert.equal(studio.statusReads(), 0);
    assert.equal((await studio.decide(a.action_id, 'approve')).status, 200);
    await studio.waitForAction(a.action_id, 'completed');
    assert.equal(studio.statusReads(), 1);
    assert.equal((await studio.decide(b.action_id, 'reject')).status, 200);
    await studio.waitForAction(b.action_id, 'rejected');
    assert.equal(studio.statusReads(), 1);

    for (const mode of [3, 4]) {
        assert.equal((await studio.setMode({ mode })).status, 400);
        assert.equal((await studio.setMode({ mode, confirmHigh: true }, studio.token)).status, 403);
    }
    assert.equal((await studio.api(`${AGENT}/permissions`)).data.settings.mode, 1);
    assert.equal((await studio.setMode({ mode: 3, confirmHigh: true })).data.settings.mode, 3);
    assert.equal((await studio.tool('comfy_status')).structuredContent.status, 'completed');
    assert.equal(studio.statusReads(), 2);
});

test('自动放行加风控只送高危规则给独立模型，暂停无副作用，放行后执行一次', async t => {
    const studio = await startStudio(t);
    const mode = await studio.setMode({ mode: 4, confirmHigh: true, sentinelProfileId: 'sentinel', sentinelModel: 'fixture-review' });
    assert.equal(mode.data.settings.mode, 4);
    assert.equal((await studio.tool('comfy_status')).structuredContent.status, 'completed');
    const edit = await studio.tool('workflow_edit', { ops: [...graphOps, { op: 'add_node', id: '3', class_type: 'MockDeleteNode' }] });
    assert.equal(edit.structuredContent.status, 'completed');
    assert.equal(studio.reviews.length, 0);

    const first = (await studio.tool('workflow_run', { note: '运行含模拟删除节点的图' })).structuredContent;
    const paused = await studio.waitForAction(first.action_id, 'risk_paused');
    assert.deepEqual(paused.risk, studio.reviewReply);
    assert.match(paused.matched_rules[0], /MockDeleteNode/);
    assert.equal(studio.reviews.length, 1);
    assert.equal(studio.reviews[0].model, 'fixture-review');
    const context = JSON.parse(studio.reviews[0].messages[1].content);
    assert.equal(context.name, 'workflow_run');
    assert.match(context.matched_rules[0], /MockDeleteNode/);
    assert.equal(studio.submissions.length, 0);
    assert.deepEqual(await studio.getGallery(), []);

    Object.assign(studio.reviewReply, { decision: 'allow', reason: '确认这是隔离的模拟节点。' });
    const second = (await studio.tool('workflow_run', { note: '再次验证获准的同一张图' })).structuredContent;
    const completed = await studio.waitForAction(second.action_id, 'completed');
    assert.deepEqual(completed.risk, studio.reviewReply);
    assert.equal(studio.reviews.length, 2);
    assert.equal(studio.submissions.length, 1);
    assert.equal((await studio.getGallery()).length, 1);
});

test('切换档位会重新判定待办，用请求键重连不会重复执行', async t => {
    const studio = await startStudio(t);
    await studio.setMode({ mode: 1 });
    const first = (await studio.tool('comfy_status', { request_key: 'status-reconnect' })).structuredContent;
    assert.equal(first.status, 'approval_required');
    const retry = (await studio.tool('comfy_status', { request_key: 'status-reconnect' })).structuredContent;
    assert.equal(retry.action_id, first.action_id);
    assert.equal(retry.reused, true);
    assert.equal(studio.statusReads(), 0);

    await studio.setMode({ mode: 2 });
    await studio.waitForAction(first.action_id, 'completed');
    const after = (await studio.tool('comfy_status', { request_key: 'status-reconnect' })).structuredContent;
    assert.equal(after.action_id, first.action_id);
    assert.equal(after.status, 'completed');
    assert.equal(studio.statusReads(), 1);
    const conflict = await studio.tool('workflow_get', { request_key: 'status-reconnect' });
    assert.equal(conflict.isError, true);
    assert.equal(conflict.structuredContent.status, 'request_conflict');
});
