import test from 'node:test';
import assert from 'node:assert/strict';
import { createWebResearch } from '../server/agent-web-research.mjs';
import { executeTool, runAgentTurn } from '../server/agent-runtime.mjs';
import { assertOriginAllowed } from '../server/outbound-policy.mjs';

const profileByProtocol = {
    openai_compat: { baseUrl: 'https://api.openai.com', model: 'mock-model' },
    anthropic: { baseUrl: 'https://api.anthropic.com', model: 'claude-fixture' },
    gemini: { baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-fixture' },
};

function modelReply(protocol, tool) {
    const args = { query: 'ComfyUI Wan', source: 'github' };
    if (protocol === 'openai_compat') {
        return { choices: [{ message: tool
            ? { tool_calls: [{ id: 'search-1', type: 'function', function: { name: 'web_search', arguments: JSON.stringify(args) } }] }
            : { content: '已核对资料' },
        }] };
    }
    if (protocol === 'anthropic') {
        return { content: [tool ? { type: 'tool_use', id: 'search-1', name: 'web_search', input: args } : { type: 'text', text: '已核对资料' }] };
    }
    return { candidates: [{ content: { parts: [tool ? { functionCall: { name: 'web_search', args } } : { text: '已核对资料' }] } }] };
}

function modelTools(protocol, body) {
    if (protocol === 'openai_compat') return body.tools.map(tool => tool.function.name);
    if (protocol === 'anthropic') return body.tools.map(tool => tool.name);
    return body.tools[0].functionDeclarations.map(tool => tool.name);
}

for (const [protocol, config] of Object.entries(profileByProtocol)) {
    test(`${protocol} 联网按会话启用，并在下一步回传公开资料`, async t => {
        let requests = [];
        let researchRequests = 0;
        let enabled = true;
        t.mock.method(globalThis, 'fetch', async (url, options) => {
            if (url.hostname === 'api.github.com') {
                researchRequests++;
                assert.equal(url.searchParams.get('q'), 'ComfyUI Wan');
                assert.equal(options.body, undefined);
                assert.deepEqual(Object.keys(options.headers).sort(), ['accept', 'user-agent']);
                return Response.json({ items: [{ full_name: 'owner/ComfyUI-Wan', description: '公开示例' }] });
            }
            requests.push(JSON.parse(options.body));
            return Response.json(modelReply(protocol, enabled && requests.length === 1));
        });
        const ctx = {
            uid: 'fixture', session: { id: 'fixture', kind: 'workshop', skillSelectionExplicit: true, webResearchEnabled: true, messages: [] },
            ws: { listMemory: async () => [], listSkills: async () => [] }, pendingImages: [], emit() {},
        };
        const run = () => runAgentTurn(ctx, {
            profile: { ...config, provider: protocol, apiKey: 'llm-key' },
            userMessage: { content: '查一下新节点' }, persistSession: async () => {},
        });
        assert.equal((await run()).finished, true);
        assert.equal(researchRequests, 1);
        assert.equal(requests.length, 2);
        assert.deepEqual(modelTools(protocol, requests[0]).slice(-2), ['web_search', 'web_read']);
        assert.deepEqual(modelTools(protocol, requests[1]), modelTools(protocol, requests[0]));
        assert.match(JSON.stringify(requests[1]), /https:\/\/github.com\/owner\/ComfyUI-Wan/);
        enabled = ctx.session.webResearchEnabled = false;
        requests = [];
        assert.equal((await run()).finished, true);
        assert.ok(!modelTools(protocol, requests[0]).includes('web_search'));
        const denied = await executeTool(ctx, 'web_search', { query: 'ComfyUI' });
        assert.equal(denied.ok, false);
        assert.equal(researchRequests, 1);
    });
}

test('公开搜索合并可访问的来源、读取文档并复用同轮请求', async t => {
    const calls = [];
    t.mock.method(globalThis, 'fetch', async url => {
        calls.push(url);
        if (url.hostname === 'api.comfy.org') return Response.json({ nodes: [{ id: 'test-node', name: 'Node' }] });
        if (url.hostname === 'huggingface.co') return Response.json([{ id: 'test/model', pipeline_tag: 'image-to-video' }]);
        if (url.pathname.startsWith('/search/')) return new Response('', { status: 429 });
        return new Response('内容'.repeat(3000) + '\nModule notes: use this node.');
    });
    const tools = createWebResearch();
    const result = await tools.web_search({ query: 'Wan2.2' });
    assert.equal(result.ok, true);
    assert.deepEqual(result.results.map(item => item.source), ['comfy', 'huggingface']);
    assert.deepEqual(result.unavailable.map(item => item.source), ['github']);
    assert.equal(calls[0].pathname, '/nodes/search');
    assert.equal((await tools.web_search({ query: 'Wan2.2' })), result);
    const doc = await tools.web_read({ source: 'github', id: 'owner/repo', keyword: 'Module notes' });
    assert.equal(doc.url, 'https://github.com/owner/repo');
    assert.match(doc.excerpt, /Module notes/);
    await tools.web_read({ source: 'github', id: 'owner/repo' });
    const read = calls.at(-1);
    assert.equal(read.pathname, '/repos/owner/repo/readme');
    assert.equal(read.search, '');
    assert.equal(calls.length, 4);
    await assert.rejects(tools.web_read({ source: 'github', id: '../../outside' }), /source 和 id/);
    await assert.rejects(tools.web_search({ query: 'http://127.0.0.1:80' }), /公开节点名/);
    await assert.rejects(tools.web_search({ query: 'sk-fake-demo123' }), /公开节点名/);
    assert.equal(calls.length, 4);
    assert.throws(() => assertOriginAllowed('https://api.github.com/'), /未授权/);
});
