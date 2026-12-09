import test from 'node:test';
import assert from 'node:assert/strict';
import { executeTool, runAgentTurn } from '../server/agent-runtime.mjs';

const profile = { baseUrl: 'https://api.openai.com/v1', apiKey: 'fixture', model: 'mock-model', provider: 'openai_compat' };
const toolCall = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });

function fixture(t, responses, messages = []) {
    const requests = [];
    const modelFolders = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        if (url.pathname.startsWith('/models/')) {
            const folder = url.pathname.slice('/models/'.length);
            modelFolders.push(folder);
            return Response.json([`${folder}.safetensors`]);
        }
        assert.equal(url.pathname, '/v1/chat/completions');
        const reply = responses[requests.length];
        requests.push(JSON.parse(options.body));
        assert.ok(reply, '模型不应再收到请求');
        return Response.json({
            choices: [{ message: reply }],
            usage: { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 5 } },
        });
    });
    const ctx = {
        uid: 'local_owner',
        comfyBase: 'http://127.0.0.1:8188',
        session: { id: 'test', kind: 'workshop', skillSelectionExplicit: true, messages },
        ws: {
            listMemory: async () => [],
            listSkills: async () => [{ id: 'test', name: '测试技能', description: '技能说明' }],
        },
        pendingImages: [],
        emit: () => {},
    };
    const run = () => runAgentTurn(ctx, { profile, userMessage: { content: '请检查可用节点' }, persistSession: async () => {} });
    return { ctx, run, requests, modelFolders };
}

test('节点搜索缺参或传入空关键词时直接反馈，复杂工具缺必填项也不执行', async () => {
    const ctx = { get objectInfo() { assert.fail('无效的工具参数不能读取节点定义'); } };
    for (const args of [{}, { query: ' ' }, { query: ' ,，' }, { query: 123 }]) {
        const result = await executeTool(ctx, 'comfy_search_nodes', args);
        assert.equal(result.ok, false);
        assert.match(JSON.parse(result.text).error, /必填参数 query/);
    }
    const result = await executeTool(ctx, 'workflow_edit', { ops: [{ id: '1' }] });
    assert.equal(result.ok, false);
    assert.match(JSON.parse(result.text).error, /ops\[0\]\.op/);
});

test('重复只读查询无进展时暂停本轮，并保留同名但不同目录的合法步骤', async t => {
    const turns = [
        { tool_calls: [toolCall('a', 'skill_list', {}), toolCall('b', 'comfy_list_models', { folder: 'checkpoints' })] },
        { tool_calls: [toolCall('c', 'skill_list', {}), toolCall('d', 'comfy_list_models', { folder: 'loras' })] },
        { tool_calls: [toolCall('e', 'skill_list', {})] },
        { tool_calls: [toolCall('f', 'skill_list', {})] },
    ];
    const { ctx, run, requests, modelFolders } = fixture(t, turns);
    const result = await run();
    assert.equal(result.finished, false);
    assert.equal(result.steps, 4);
    assert.equal(requests.length, 4);
    assert.equal(result.usage.inputTokens, 40);
    assert.deepEqual(modelFolders, ['checkpoints', 'loras']);
    const toolResults = ctx.session.messages.filter(message => message.role === 'tool' && message.name === 'skill_list');
    assert.match(toolResults[0].content, /测试技能/);
    for (const entry of toolResults.slice(1)) assert.match(entry.content, /使用已有结果/);
    assert.match(ctx.session.messages.at(-1).content, /结果没有变化/);
});

test('单轮连续调用工具跨过软上限时保留前缀，下次用户发言时才裁剪', async t => {
    const initial = Array.from({ length: 78 }, (_, index) => ({
        id: `previous-${index}`, role: index % 2 ? 'assistant' : 'user', content: `历史 ${index}`,
    }));
    const turns = [
        { tool_calls: [toolCall('a', 'skill_list', {})] },
        { tool_calls: [toolCall('b', 'workflow_get', {})] },
        { content: '本轮完成' },
        { content: '下轮完成' },
    ];
    const { ctx, run, requests } = fixture(t, turns, initial);
    assert.equal((await run()).finished, true);
    assert.equal(ctx.session.promptCacheState.historyAnchorId, 'previous-0');
    for (let i = 1; i < 3; i++) {
        assert.deepEqual(requests[i].messages.slice(0, requests[i - 1].messages.length), requests[i - 1].messages);
    }
    assert.equal((await run()).finished, true);
    assert.equal(ctx.session.promptCacheState.historyAnchorId, 'previous-26');
    assert.equal(requests.at(-1).messages[1].content, '历史 26');
});

test('工具批次超出上下文硬上限时不发送超量请求', async t => {
    const { ctx, run, requests } = fixture(t, [{
        tool_calls: Array.from({ length: 160 }, (_, index) => toolCall(`query-${index}`, 'comfy_search_nodes', {})),
    }]);
    const result = await run();
    assert.equal(result.finished, false);
    assert.equal(result.steps, 1);
    assert.equal(requests.length, 1);
    assert.match(ctx.session.messages.at(-1).content, /上下文已达到发送上限/);
});
