import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createStudioServer } from '../server.mjs';
import { pipeSseStream } from '../server/llm-protocol.mjs';

const AGENT = '/api/studio/agent';
const FIRST = '启动后台测试工作流';
const SECOND = '等后台任务时先回答这条消息';
const SECOND_REPLY = '已经先回答这条消息。';
const ATTACHMENT_MESSAGE = '保留这张历史参考图';
const QUERY_MESSAGE = '只查询原后台任务的状态';
const FAILURE = '模拟保存节点失败';
const GRAPH = {
    1: { class_type: 'LoadImage', inputs: { image: 'fixture.png' } },
    2: { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'background-test' } },
};
const OBJECT_INFO = {
    LoadImage: { input: { required: { image: [['fixture.png']] } }, output: ['IMAGE', 'MASK'] },
    SaveImage: { input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } }, output: [], output_node: true },
    PreviewImage: { input: { required: { images: ['IMAGE'] } }, output: [], output_node: true },
};
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const runCall = {
    id: 'initial-run', type: 'function', function: { name: 'workflow_run', arguments: JSON.stringify({ note: FIRST }) },
};
const repeatCall = { ...runCall, id: 'attempt-to-repeat' };

function attachedImages(message) {
    return Array.isArray(message?.content) ? message.content.filter(part => part.type === 'image_url').map(part => part.image_url.url) : [];
}

async function listen(t, server) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
    }));
    return `http://127.0.0.1:${server.address().port}`;
}

async function until(read, description) {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
        const value = await read();
        if (value) return value;
        await sleep(25);
    }
    assert.fail(`未等到${description}`);
}

function latch() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

async function startStudio(t, { mode, failure, holdReview = false, operation = 'workflow_run', sendImages = true, rejectImages = false, emptyReview = false, videoOutput = false }) {
    const terminalStatus = failure ? 'failed' : 'completed';
    const acceptanceReply = failure ? '后台工作流失败，模拟保存节点报错。' : '后台工作流已验收，有一张新成品。';
    const historyGate = latch();
    const historyStarted = latch();
    const secondGate = latch();
    const secondStarted = latch();
    const reviewGate = latch();
    const reviewStarted = latch();
    const submissions = [];
    const cancellations = [];
    const requests = [];
    const acceptances = [];
    const inquiries = [];
    const repeatResults = [];
    let actionId;
    t.after(historyGate.resolve);
    t.after(secondGate.resolve);
    t.after(reviewGate.resolve);
    const upstream = await listen(t, http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://localhost');
        const respond = (data, status = 200) => {
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(data));
        };
        if (url.pathname === '/object_info') return respond(OBJECT_INFO);
        if (url.pathname === '/prompt') {
            const bytes = [];
            for await (const chunk of req) bytes.push(chunk);
            submissions.push(JSON.parse(Buffer.concat(bytes)).prompt);
            return respond({ prompt_id: 'fixture-prompt' });
        }
        if (url.pathname === '/api/jobs/fixture-prompt/cancel' && req.method === 'POST') {
            cancellations.push(url.pathname);
            return respond({ cancelled: true });
        }
        if (url.pathname === '/history/fixture-prompt') {
            historyStarted.resolve();
            await historyGate.promise;
            const entry = failure ? { status: { status_str: 'error', messages: [['execution_error', {
                node_id: '2', node_type: 'SaveImage', exception_message: FAILURE, traceback: ['模拟堆栈'],
            }]] } } : { status: { completed: true, status_str: 'success' }, outputs: {
                2: videoOutput ? { videos: [{ filename: 'fixture-result.mp4', subfolder: '', type: 'output' }] }
                    : { images: [{ filename: 'fixture-result.png', subfolder: '', type: 'output' }] },
            } };
            return respond({ 'fixture-prompt': entry });
        }
        if (url.pathname === '/view') {
            res.writeHead(200, { 'Content-Type': 'image/png' });
            return res.end(PNG);
        }
        if (url.pathname === '/v1/chat/completions') {
            const bytes = [];
            for await (const chunk of req) bytes.push(chunk);
            const data = JSON.parse(Buffer.concat(bytes));
            const { messages } = data;
            const latest = messages.at(-1);
            const content = Array.isArray(latest?.content) ? latest.content.filter(part => part.type === 'text').map(part => part.text).join('\n') : latest?.content;
            requests.push(messages);
            if (latest?.role === 'tool' && latest.tool_call_id === repeatCall.id) {
                repeatResults.push(content);
                return respond({ choices: [{ message: { content: acceptanceReply } }] });
            }
            if (latest?.role === 'user' && actionId && content?.startsWith('【后台任务结束】') && content.includes(actionId) && content.includes(terminalStatus)) {
                acceptances.push(data);
                reviewStarted.resolve();
                if (rejectImages && attachedImages(latest).length) return respond({ error: 'This model does not support image input.' }, 400);
                if (emptyReview) return respond({ choices: [{ message: { content: ' ' } }] });
                if (holdReview) {
                    await reviewGate.promise;
                    return respond({ choices: [{ message: { content: acceptanceReply } }] });
                }
                return respond({ choices: [{ message: { content: '尝试重新提交同一工作流。', tool_calls: [repeatCall] } }] });
            }
            if (latest?.role === 'user' && content?.includes(SECOND)) {
                secondStarted.resolve();
                await secondGate.promise;
                return respond({ choices: [{ message: { content: SECOND_REPLY } }] });
            }
            if (latest?.role === 'user' && content?.startsWith(ATTACHMENT_MESSAGE)) {
                return respond({ choices: [{ message: { content: '已收到参考图。' } }] });
            }
            if (latest?.role === 'user' && content?.startsWith(QUERY_MESSAGE)) {
                inquiries.push(data);
                return respond({ choices: [{ message: { content: '尝试重新提交同一工作流。', tool_calls: [repeatCall] } }] });
            }
            if (latest?.role === 'user' && content?.startsWith(FIRST)) {
                const call = { ...runCall, function: { ...runCall.function, name: operation } };
                return respond({ choices: [{ message: { content: '开始交给后台。', tool_calls: [call] } }] });
            }
            if (latest?.role === 'tool' && latest.tool_call_id === runCall.id) {
                return respond({ choices: [{ message: { content: '任务已交给后台。' } }] });
            }
            return respond({ error: '未识别的模拟对话输入' }, 400);
        }
        return respond({ error: '未配置的模拟路由' }, 404);
    }));
    const tempRoot = path.resolve(os.tmpdir());
    const dataDir = await mkdtemp(path.join(tempRoot, 'qin-agent-background-'));
    const studio = createStudioServer({ dataDir, upstreamOrigins: [upstream] });
    await studio.studioReady;
    const origin = await listen(t, studio);
    t.after(() => {
        assert.equal(path.dirname(path.resolve(dataDir)), tempRoot);
        assert.ok(path.basename(dataDir).startsWith('qin-agent-background-'));
        return rm(dataDir, { force: true, recursive: true });
    });
    const httpRequest = (url, method = 'GET', body, headers = {}) => fetch(origin + url, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(6000),
    });
    const api = async (...args) => {
        const res = await httpRequest(...args);
        const data = await res.json();
        assert.equal(res.status, 200, JSON.stringify(data));
        return data;
    };
    await api('/api/studio/config', 'PUT', { config: {
        comfyUrl: upstream,
        agent: { sendImages },
        llm: { activeProfileId: 'mock', profiles: [
            { id: 'mock', provider: 'openai_compat', baseUrl: `${upstream}/v1`, apiKey: 'mock-key', model: 'fixture-model' },
        ] },
    } });
    assert.equal((await api(`${AGENT}/permissions`, 'POST', { mode, confirmHigh: true })).settings.mode, mode);
    const { session } = await api(`${AGENT}/sessions`, 'POST', { kind: 'workshop' });
    const route = `${AGENT}/sessions/${session.id}`;
    const chat = async (text, graph, attachmentIds, options = {}) => {
        const res = await httpRequest(`${route}/chat`, 'POST', { text, graph, attachmentIds, profileId: 'mock', ...options });
        assert.equal(res.status, 200, res.status === 200 ? '' : await res.text());
        const events = [];
        await pipeSseStream(res.body, event => { events.push(event); });
        return events;
    };
    return { api, httpRequest, chat, route, submissions, cancellations, requests, acceptances, inquiries, repeatResults, acceptanceReply, terminalStatus,
        setActionId: id => { actionId = id; }, historyGate, historyStarted, secondGate, secondStarted, reviewGate, reviewStarted };
}

test('点击询问结果走只读会话，即使模型越界也不会改图或再提交任务', { timeout: 16_000 }, async t => {
    const studio = await startStudio(t, { mode: 4, holdReview: true });
    const events = await studio.chat(FIRST, GRAPH);
    const id = events.find(event => event.type === 'action' && event.action.background)?.action.action_id;
    assert.ok(id);
    studio.setActionId(id);
    studio.historyGate.resolve();
    studio.reviewGate.resolve();
    await until(async () => {
        const { actions, running } = await studio.api(`${studio.route}/actions`);
        return !running && actions.some(action => action.action_id === id && action.review_status === 'completed');
    }, '验收结束');
    await studio.api(studio.route, 'PATCH', { webResearchEnabled: true });
    const changed = structuredClone(GRAPH);
    changed[2].inputs.filename_prefix = 'unrequested-change';
    const query = await studio.chat(`${QUERY_MESSAGE} ${id}`, changed, undefined, { statusOnly: true });
    assert.equal(query.at(-1)?.type, 'done');
    assert.equal(query.at(-1).session.graph[2].inputs.filename_prefix, 'background-test');
    const offeredTools = studio.inquiries[0].tools.map(tool => tool.function.name);
    assert.ok(offeredTools.includes('background_task_status'));
    assert.ok(!offeredTools.includes('workflow_run') && !offeredTools.includes('web_search'));
    const tool = query.find(event => event.message?.role === 'tool')?.message;
    assert.equal(tool?.ok, false);
    assert.match(tool?.content || '', /只读|重新提交/);
    assert.equal(studio.submissions.length, 1);
});

test('后台验收图片使用临时预算，下一轮仍能看到完整的历史附件窗口', { timeout: 16_000 }, async t => {
    const studio = await startStudio(t, { mode: 4, holdReview: true });
    const dataUrl = `data:image/png;base64,${PNG.toString('base64')}`;
    const { attachment } = await studio.api(`${studio.route}/attachments`, 'POST', { dataUrl, forVision: true });
    for (let index = 0; index < 6; index++) {
        const events = await studio.chat(`${ATTACHMENT_MESSAGE} ${index}`, GRAPH, [attachment.id]);
        assert.equal(events.at(-1)?.type, 'done');
    }
    const events = await studio.chat(FIRST, GRAPH);
    const id = events.find(event => event.type === 'action' && event.action.background)?.action.action_id;
    assert.ok(id);
    studio.setActionId(id);
    studio.historyGate.resolve();
    await studio.reviewStarted.promise;
    assert.equal(studio.acceptances[0].messages.flatMap(attachedImages).length, 4);
    studio.reviewGate.resolve();
    await until(async () => {
        const { actions, running } = await studio.api(`${studio.route}/actions`);
        return !running && actions.some(action => action.action_id === id && action.review_status === 'completed');
    }, '验收结束');
    studio.secondGate.resolve();
    const next = await studio.chat(SECOND);
    assert.equal(next.at(-1)?.type, 'done');
    assert.equal(studio.requests.at(-1).flatMap(attachedImages).length, 6);
    assert.equal(studio.submissions.length, 1);
});

for (const { mode, failure } of [{ mode: 3, failure: false }, { mode: 4, failure: true }]) {
    test(`档 ${mode} 后台任务${failure ? '失败' : '成功'}后自动回同会话，等待时仍然可以发消息`, { timeout: 16_000 }, async t => {
        const studio = await startStudio(t, { mode, failure });
        try {
            const first = await studio.chat(FIRST, GRAPH);
            assert.equal(first.at(-1)?.type, 'done', JSON.stringify(first));
            const pendingEvent = first.find(event => event.message?.role === 'tool' && event.message.name === 'workflow_run');
            assert.ok(pendingEvent, '首轮 SSE 应记录工具的后台受理结果');
            const queued = JSON.parse(pendingEvent.message.content);
            assert.ok(['queued', 'running'].includes(queued.status), JSON.stringify(queued));
            assert.ok(queued.action_id);
            assert.ok(first.some(event => event.type === 'action' && event.action?.action_id === queued.action_id));
            studio.setActionId(queued.action_id);
            await until(async () => studio.submissions.length, 'ComfyUI 收到工作流');
            await studio.historyStarted.promise;
            const getActionState = () => studio.api(`${studio.route}/actions`);
            const taskState = await getActionState();
            assert.equal(taskState.running, false, '空闲对话可接收下一条用户消息');
            assert.equal(taskState.actions.find(action => action.action_id === queued.action_id)?.status, 'running');
            assert.equal(studio.acceptances.length, 0);

            const nextGraph = structuredClone(GRAPH);
            nextGraph[2].inputs.filename_prefix = 'new-draft';
            const secondChat = studio.chat(SECOND, nextGraph);
            // 失败用例让 Comfy 恰好在第二轮模型发言期间结束，复现同会话的实际竞争。
            if (failure) {
                await Promise.race([studio.secondStarted.promise, secondChat]);
                studio.historyGate.resolve();
                await until(async () => (await getActionState()).actions.find(action => action.action_id === queued.action_id)?.status === studio.terminalStatus, '后台任务进入失败状态');
                assert.equal(studio.acceptances.length, 0, '验收轮要等前台模型发言结束');
            }
            studio.secondGate.resolve();
            const second = await secondChat;
            assert.equal(second.at(-1)?.type, 'done', JSON.stringify(second));
            assert.equal(second.at(-1).session.messages.at(-1)?.content, SECOND_REPLY);
            if (!failure) assert.equal((await getActionState()).actions.find(action => action.action_id === queued.action_id)?.status, 'running');
            assert.equal(studio.submissions.length, 1);

            studio.historyGate.resolve();
            const activity = await until(async () => {
                const [latest, tasks] = await Promise.all([studio.api(studio.route), getActionState()]);
                const reviewed = tasks.actions.find(action => action.action_id === queued.action_id)?.review_status === 'completed';
                return reviewed && !latest.running && latest.session.messages.some(message => message.content === studio.acceptanceReply) && latest;
            }, '原会话中的后台验收回复');
            assert.equal(activity.session.messages.filter(message => message.role === 'assistant' && message.content === studio.acceptanceReply).length, 1);
            assert.deepEqual(activity.session.messages.filter(message => message.role === 'user' && !message.synthetic).map(message => message.content), [FIRST, SECOND]);
            assert.equal(activity.session.graph[2].inputs.filename_prefix, 'new-draft');
            assert.equal(studio.submissions[0][2].inputs.filename_prefix, 'background-test');
            assert.equal(studio.acceptances.length, 1);
            assert.deepEqual(attachedImages(studio.acceptances[0].messages.at(-1)), failure ? [] : [`data:image/png;base64,${PNG.toString('base64')}`]);
            assert.ok(studio.acceptances[0].messages.some(message => message.role === 'user' && String(message.content).includes(SECOND)), '唤醒时须读取同会话的新消息');
            assert.ok(!studio.acceptances[0].tools.some(tool => tool.function?.name === 'workflow_run'), '验收轮只提供需要的读工具');
            assert.equal(studio.repeatResults.length, 1);
            assert.match(studio.repeatResults[0], /禁止|只读|无权|验收|未知工具/);
            const terminal = await getActionState();
            assert.equal(terminal.running, false);
            const actions = terminal.actions.filter(action => action.name === 'workflow_run');
            assert.equal(actions.length, 1);
            assert.equal(actions[0].action_id, queued.action_id);
            assert.equal(actions[0].status, studio.terminalStatus);
            assert.equal(actions[0].review_status, 'completed');
            assert.equal(actions[0].review_message, studio.acceptanceReply);
            assert.equal(actions[0].review_reply_id, activity.session.messages.find(message => message.content === studio.acceptanceReply).id);
            assert.equal(studio.submissions.length, 1);
            const gallery = await studio.api('/api/studio/gallery');
            assert.equal(gallery.items.length, failure ? 0 : 1);
            if (failure) assert.match(JSON.stringify(actions[0]), new RegExp(FAILURE));
        } finally {
            studio.historyGate.resolve();
            studio.secondGate.resolve();
        }
    });
}

for (const scenario of [
    { label: '视觉试跑图片直送', operation: 'workflow_test', hasImage: true, sendImages: true },
    { label: '关闭送图后以文字验收', operation: 'workflow_test', hasImage: false, sendImages: false },
    { label: '视频产物只核对元数据', operation: 'workflow_run', hasImage: false, sendImages: true, videoOutput: true },
    { label: '模型拒绝图片后文字回退', operation: 'workflow_run', hasImage: true, sendImages: true, rejectImages: true },
    { label: '模型没有正文时明确失败', operation: 'workflow_run', hasImage: true, sendImages: true, emptyReview: true },
]) {
    test(`档 4 ${scenario.label}，在原会话自动验收且不重复提交`, { timeout: 16_000 }, async t => {
        const studio = await startStudio(t, { mode: 4, ...scenario });
        const events = await studio.chat(FIRST, GRAPH);
        const id = events.find(event => event.type === 'action' && event.action.background)?.action.action_id;
        assert.ok(id);
        studio.setActionId(id);
        studio.historyGate.resolve();
        const task = await until(async () => {
            const { actions, running } = await studio.api(`${studio.route}/actions`);
            const action = actions.find(item => item.action_id === id);
            return !running && ['completed', 'failed'].includes(action?.review_status) && action;
        }, '自动验收终态');
        assert.equal(task.status, 'completed');
        assert.equal(task.review_status, scenario.emptyReview ? 'failed' : 'completed');
        assert.equal(studio.acceptances.length, scenario.rejectImages ? 2 : 1);
        assert.deepEqual(attachedImages(studio.acceptances[0].messages.at(-1)), scenario.hasImage ? [`data:image/png;base64,${PNG.toString('base64')}`] : []);
        const { session } = await studio.api(studio.route);
        assert.deepEqual(session.messages.filter(message => message.role === 'user' && !message.synthetic).map(message => message.content), [FIRST]);
        if (scenario.emptyReview) {
            assert.match(task.review_message, /未返回完整|未能输出/);
            assert.equal(task.review_reply_id, undefined);
        } else {
            const reply = session.messages.find(message => message.id === task.review_reply_id);
            assert.equal(reply?.backgroundReviewId, id);
            assert.equal(reply?.content, task.review_message);
        }
        if (scenario.rejectImages) {
            assert.deepEqual(studio.acceptances[1].messages.flatMap(attachedImages), []);
            assert.match(task.review_message, /模型不接受图片/);
            assert.match(studio.acceptances[1].messages.at(-1).content, /不要描述画面/);
            assert.match(studio.acceptances[1].messages.at(-1).content, /"review_media":\{"images":\[\]/);
        }
        if (scenario.videoOutput) {
            assert.match(studio.acceptances[0].messages.at(-1).content, /"videos_metadata_only":1/);
            assert.match(studio.acceptances[0].messages.at(-1).content, /未查看视频画面/);
        }
        assert.equal(studio.submissions.length, 1);
        if (scenario.operation === 'workflow_test') {
            assert.equal(studio.submissions[0][2].class_type, 'PreviewImage');
            assert.equal((await studio.api('/api/studio/gallery')).items.length, 0);
        }
    });
}

test('MCP 的长任务可查状态，运行期间同会话可读改工作流，成品仍使用启动快照', { timeout: 16_000 }, async t => {
    const studio = await startStudio(t, { mode: 3, failure: false });
    try {
        const { token } = await studio.api(`${AGENT}/mcp-token`, 'POST', {});
        const tool = async (name, args = {}) => {
            const result = await studio.api('/api/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
                name, arguments: args,
            } }, { Authorization: `Bearer ${token}` });
            assert.ok(!result.error && !result.result?.isError, JSON.stringify(result));
            return result.result;
        };
        const seeded = await tool('workflow_set_json', { graph_json: JSON.stringify(GRAPH) });
        assert.equal(seeded.structuredContent.status, 'completed');
        const queued = (await tool('workflow_run')).structuredContent;
        assert.ok(['queued', 'running'].includes(queued.status));
        assert.ok(queued.action_id);
        await until(async () => studio.submissions.length, 'MCP 任务提交到 ComfyUI');
        await studio.historyStarted.promise;
        const action = async () => (await tool('action_status', { action_id: queued.action_id })).structuredContent.action;
        const before = await tool('workflow_get');
        assert.match(before.content[0].text, /background-test/);
        const edit = (await tool('workflow_edit', { ops: [
            { op: 'set_input', id: '2', name: 'filename_prefix', value: 'next-mcp-draft' },
        ] })).structuredContent;
        assert.equal(edit.status, 'completed');
        assert.equal((await action()).status, 'running');
        assert.match((await tool('workflow_get')).content[0].text, /next-mcp-draft/);

        studio.historyGate.resolve();
        await until(async () => (await action()).status === 'completed', 'MCP 后台状态更新为已完成');
        assert.equal(studio.submissions.length, 1);
        assert.equal(studio.submissions[0][2].inputs.filename_prefix, 'background-test');
        assert.match((await tool('workflow_get')).content[0].text, /next-mcp-draft/);
        assert.equal((await studio.api('/api/studio/gallery')).items.length, 1);
        assert.equal(studio.acceptances.length, 0, '外部 MCP 客户端通过 action_status 获取结果');
    } finally {
        studio.historyGate.resolve();
    }
});

test('停止前台对话保留后台运行，单独取消后台任务后才取消对应的 ComfyUI 请求', { timeout: 16_000 }, async t => {
    const studio = await startStudio(t, { mode: 3, failure: false });
    try {
        const first = await studio.chat(FIRST, GRAPH);
        const id = first.find(event => event.type === 'action' && event.action.background)?.action.action_id;
        assert.ok(id);
        studio.setActionId(id);
        await until(async () => studio.submissions.length, '待取消的工作流开始运行');
        await studio.historyStarted.promise;

        const chatting = studio.chat(SECOND);
        await Promise.race([studio.secondStarted.promise, chatting]);
        assert.equal((await studio.api(`${studio.route}/stop`, 'POST', {})).stopped, true);
        const stopped = await chatting;
        assert.equal(stopped.at(-1)?.type, 'error');
        assert.equal(stopped.at(-1).aborted, true);
        const task = async () => (await studio.api(`${AGENT}/actions/${id}`)).action;
        assert.equal((await task()).status, 'running');
        assert.deepEqual(studio.cancellations, []);

        assert.equal((await studio.api(`${AGENT}/actions/${id}/cancel`, 'POST', {})).action.status, 'cancelling');
        await until(async () => {
            const snapshot = await task();
            return snapshot.status === 'cancelled' && snapshot.review_status === 'skipped';
        }, '后台任务已定向取消并跳过验收');
        assert.deepEqual(studio.cancellations, ['/api/jobs/fixture-prompt/cancel']);
        assert.equal(studio.acceptances.length, 0);
        assert.deepEqual((await studio.api('/api/studio/gallery')).items, []);
    } finally {
        studio.secondGate.resolve();
        studio.historyGate.resolve();
    }
});

test('自动验收进行中删除会话，迟到模型结果不会回写或恢复会话', { timeout: 16_000 }, async t => {
    const studio = await startStudio(t, { mode: 3, failure: false, holdReview: true });
    try {
        const events = await studio.chat(FIRST, GRAPH);
        const id = events.find(event => event.type === 'action' && event.action.background)?.action.action_id;
        assert.ok(id);
        studio.setActionId(id);
        studio.historyGate.resolve();
        await until(async () => studio.acceptances.length, '模拟模型收到自动验收片段');
        await studio.reviewStarted.promise;
        const task = async () => (await studio.api(`${AGENT}/actions/${id}`)).action;
        assert.equal((await task()).review_status, 'running');
        assert.equal((await studio.api(studio.route, 'DELETE')).ok, true);
        studio.reviewGate.resolve();

        await until(async () => ['skipped', 'failed'].includes((await task()).review_status), '删除后旧验收轮结束');
        assert.equal((await studio.httpRequest(studio.route)).status, 404);
        assert.deepEqual((await studio.api(`${AGENT}/sessions?kind=workshop`)).sessions, []);
        assert.equal(studio.submissions.length, 1);
        assert.equal(studio.acceptances.length, 1);
    } finally {
        studio.historyGate.resolve();
        studio.reviewGate.resolve();
    }
});
