import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { createStudioServer } from '../server.mjs';
import { createAgentGlobals } from '../server/agent-routes.mjs';
import { createOutboundPolicy } from '../server/outbound-policy.mjs';
import { validateGraph, issuesFromComfyError } from '../public/js/core/workflow-validate.js';
import { applyGraphOps, autoLayout } from '../public/js/core/graph-ops.js';
import { fillTemplate } from '../server/agent-runtime.mjs';

const PNG_1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const OBJECT_INFO = {
    CheckpointLoaderSimple: { input: { required: { ckpt_name: [['sdxl_base.safetensors', 'anime.safetensors']] } }, output: ['MODEL', 'CLIP', 'VAE'], output_name: ['MODEL', 'CLIP', 'VAE'], display_name: 'Load Checkpoint', category: 'loaders' },
    CLIPTextEncode: { input: { required: { text: ['STRING', { multiline: true }], clip: ['CLIP'] } }, output: ['CONDITIONING'], output_name: ['CONDITIONING'], display_name: 'CLIP Text Encode', category: 'conditioning' },
    EmptyLatentImage: { input: { required: { width: ['INT', { default: 512, min: 16, max: 8192 }], height: ['INT', { default: 512, min: 16, max: 8192 }], batch_size: ['INT', { default: 1, min: 1, max: 64 }] } }, output: ['LATENT'], output_name: ['LATENT'], display_name: 'Empty Latent Image', category: 'latent' },
    KSampler: {
        input: {
            required: {
                model: ['MODEL'], seed: ['INT', { default: 0, min: 0, max: 2 ** 53 }], steps: ['INT', { default: 20, min: 1, max: 10000 }], cfg: ['FLOAT', { default: 8, min: 0, max: 100 }],
                sampler_name: [['euler', 'euler_ancestral']], scheduler: [['normal', 'karras']], positive: ['CONDITIONING'], negative: ['CONDITIONING'], latent_image: ['LATENT'], denoise: ['FLOAT', { default: 1, min: 0, max: 1 }],
            },
        },
        output: ['LATENT'], output_name: ['LATENT'], display_name: 'KSampler', category: 'sampling',
    },
    VAEDecode: { input: { required: { samples: ['LATENT'], vae: ['VAE'] } }, output: ['IMAGE'], output_name: ['IMAGE'], display_name: 'VAE Decode', category: 'latent' },
    SaveImage: { input: { required: { images: ['IMAGE'], filename_prefix: ['STRING', { default: 'ComfyUI' }] } }, output: [], output_name: [], output_node: true, display_name: 'Save Image', category: 'image' },
    LoadImage: { input: { required: { image: [['a.png']] } }, output: ['IMAGE', 'MASK'], output_name: ['IMAGE', 'MASK'], display_name: 'Load Image', category: 'image' },
};

function startMockComfy() {
    const history = {};
    let n = 0;
    const server = http.createServer(async (req, res) => {
        const u = new URL(req.url, 'http://x');
        const json = (code, obj) => {
            res.writeHead(code, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(obj));
        };
        const body = await new Promise(r => {
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => r(Buffer.concat(chunks)));
        });
        if (u.pathname === '/object_info') return json(200, OBJECT_INFO);
        if (u.pathname === '/system_stats') return json(200, { system: { comfyui_version: '0.9.mock' }, devices: [{ name: 'MockGPU', vram_total: 24 * 1024 ** 3, vram_free: 20 * 1024 ** 3 }] });
        if (u.pathname === '/queue') return json(200, { queue_running: [], queue_pending: [] });
        if (u.pathname === '/upload/image') return json(200, { name: 'uploaded.png', subfolder: 'qin_agent', type: 'input' });
        if (u.pathname === '/view') {
            res.writeHead(200, { 'Content-Type': 'image/png' });
            return res.end(PNG_1x1);
        }
        if (u.pathname === '/prompt' && req.method === 'POST') {
            const { prompt } = JSON.parse(body.toString());
            const ks = Object.values(prompt).find(x => x.class_type === 'KSampler');
            if (ks && ks.inputs.sampler_name === 'bad_sampler') {
                return json(400, { error: { type: 'prompt_outputs_failed_validation', message: 'Prompt outputs failed validation' }, node_errors: { 3: { errors: [{ type: 'value_not_in_list', message: 'Value not in list', details: "sampler_name: 'bad_sampler' not in ['euler']", extra_info: { input_name: 'sampler_name' } }], class_type: 'KSampler' } } });
            }
            const id = `p${++n}`;
            history[id] = { status: { status_str: 'success', completed: true, messages: [] }, outputs: { 9: { images: [{ filename: 'out.png', subfolder: '', type: 'output' }] } } };
            return json(200, { prompt_id: id, number: n, node_errors: {} });
        }
        const h = /^\/history\/(.+)$/.exec(u.pathname);
        if (h) return json(200, history[h[1]] ? { [h[1]]: history[h[1]] } : {});
        json(404, { error: 'nf' });
    });
    return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

/** 模拟 OpenAI 兼容 LLM：第 1 步搜索节点 → 第 2 步校验 → 第 3 步修复 → 第 4 步运行 → 第 5 步总结 */
function startMockLlm() {
    let calls = 0;
    const seen = [];
    const server = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        seen.push(body);
        calls++;
        const tc = (name, args) => ({ id: `c${calls}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });
        let message;
        if (calls === 1) message = { role: 'assistant', content: '我先查一下采样器节点', tool_calls: [tc('comfy_node_info', { class_type: 'KSampler' })] };
        else if (calls === 2) message = { role: 'assistant', content: '', tool_calls: [tc('workflow_validate', {})] };
        else if (calls === 3) message = { role: 'assistant', content: '采样器名称写错了，改成 euler', tool_calls: [tc('workflow_edit', { ops: [{ op: 'set_input', id: '3', name: 'sampler_name', value: 'euler' }, { op: 'set_input', id: '3', name: 'steps', value: '12' }], note: '修复采样器' })] };
        else if (calls === 4) message = { role: 'assistant', content: '', tool_calls: [tc('workflow_run', { note: '修复后运行' })] };
        else message = { role: 'assistant', content: '修好啦，已出图并保存到素材库。' };
        message.reasoning_content = `test-provider-summary-${calls}`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message }] }));
    });
    return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, seen })));
}

function brokenGraph() {
    return {
        4: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'sdxl_base.safetensors' } },
        5: { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
        6: { class_type: 'CLIPTextEncode', inputs: { text: 'a cat', clip: ['4', 1] } },
        7: { class_type: 'CLIPTextEncode', inputs: { text: 'blurry', clip: ['4', 1] } },
        3: { class_type: 'KSampler', inputs: { model: ['4', 0], seed: 1, steps: 20, cfg: 6, sampler_name: 'bad_sampler', scheduler: 'normal', positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0], denoise: 1 } },
        8: { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
        9: { class_type: 'SaveImage', inputs: { filename_prefix: 'x', images: ['8', 0] } },
    };
}

test('工作流静态校验：未知节点 / 下拉值 / 类型不匹配 / 悬空连线 / 缺输出节点', () => {
    const g = brokenGraph();
    let issues = validateGraph(g, OBJECT_INFO);
    assert.equal(issues.length, 1);
    assert.match(issues[0].message, /sampler_name/);
    g[3].inputs.latent_image = ['6', 0];
    g[8].inputs.vae = ['99', 0];
    g[10] = { class_type: 'NotInstalledNode', inputs: {} };
    delete g[9];
    issues = validateGraph(g, OBJECT_INFO);
    const text = issues.map(i => i.message).join('\n');
    assert.match(text, /类型不匹配/);
    assert.match(text, /不存在的节点 #99/);
    assert.match(text, /未安装节点类型 NotInstalledNode/);
    const parsed = issuesFromComfyError({ node_errors: { 3: { errors: [{ message: 'Value not in list', details: 'x', extra_info: { input_name: 'sampler_name' } }] } } });
    assert.equal(parsed[0].nodeId, '3');
    assert.equal(parsed[0].input, 'sampler_name');
});

test('图操作与模板变量：增删连线、默认值填充、自动排版', () => {
    const r = applyGraphOps({}, [
        { op: 'add_node', id: '1', class_type: 'EmptyLatentImage' },
        { op: 'add_node', id: '2', class_type: 'VAEDecode' },
        { op: 'connect', from: ['1', 0], to: ['2', 'samples'] },
        { op: 'remove_node', id: '1' },
    ], OBJECT_INFO);
    assert.deepEqual(r.errors, []);
    assert.equal(r.graph['2'].inputs.samples, undefined, '删除节点应断开下游连线');
    const r2 = applyGraphOps({}, [{ op: 'add_node', class_type: 'EmptyLatentImage' }], OBJECT_INFO);
    assert.equal(r2.graph['1'].inputs.width, 512);
    const layout = autoLayout(brokenGraph());
    assert.ok(layout['9'].x > layout['4'].x);
    const filled = fillTemplate({ a: { inputs: { seed: '{{seed}}', text: 'hi {{name}}' } } }, { seed: 7, name: 'Qin' });
    assert.equal(filled.graph.a.inputs.seed, 7);
    assert.equal(filled.graph.a.inputs.text, 'hi Qin');
});

test('AI 伙伴端到端：工具调用修复报错 → 运行 → 成品落盘本地 → 会话/运行记录可查 + MCP', async t => {
    const comfy = await startMockComfy();
    const llm = await startMockLlm();
    const comfyUrl = `http://127.0.0.1:${comfy.address().port}`;
    const llmUrl = `http://127.0.0.1:${llm.server.address().port}`;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-agent-'));
    const studio = createStudioServer({ dataDir: dir, upstreamOrigins: [comfyUrl, llmUrl] });
    await studio.studioReady;
    await new Promise(r => studio.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${studio.address().port}`;
    t.after(async () => {
        studio.close();
        comfy.close();
        llm.server.close();
        await fs.rm(dir, { recursive: true, force: true });
    });
    const api = async (p, opts = {}) => {
        const r = await fetch(`${base}${p}`, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
        return { status: r.status, data: await r.json().catch(() => null) };
    };

    // 配置：LLM 档案 + ComfyUI 地址
    const cfg = (await api('/api/studio/config')).data.config || {};
    await api('/api/studio/config', {
        method: 'PUT',
        body: JSON.stringify({ config: { ...cfg, comfyUrl, llm: { activeProfileId: 'p1', profiles: [{ id: 'p1', provider: 'openai_compat', baseUrl: llmUrl, apiKey: 'k', model: 'mock' }] } } }),
    });
    assert.equal((await api('/api/studio/agent/permissions')).data.settings.mode, 2);

    // 技能：内置 + 导入
    const skills = (await api('/api/studio/agent/skills')).data.skills;
    assert.ok(skills.some(s => s.id === 'builtin_h3_edit'));
    const imported = await api('/api/studio/agent/skills', { method: 'POST', body: JSON.stringify({ name: '我的 Flux 技能', instructions: '用 flux', templates: [{ id: 't1', name: 'T1', graph: { 1: { class_type: 'SaveImage', inputs: {} } } }] }) });
    assert.equal(imported.data.skills[0].name, '我的 Flux 技能');

    // 节点定义代理
    const oi = await api(`/api/studio/comfy/object-info?url=${encodeURIComponent(comfyUrl)}`);
    assert.ok(oi.data.objectInfo.KSampler);

    // 会话 + 附件
    const sess = (await api('/api/studio/agent/sessions', { method: 'POST', body: JSON.stringify({ kind: 'workshop' }) })).data.session;
    const att = await api(`/api/studio/agent/sessions/${sess.id}/attachments`, { method: 'POST', body: JSON.stringify({ dataUrl: `data:image/png;base64,${PNG_1x1.toString('base64')}`, kind: 'base', forVision: true }) });
    assert.equal(att.status, 200);
    const attImg = await fetch(`${base}${att.data.attachment.url}`);
    assert.equal(attImg.status, 200);

    // 对话（SSE）
    const resp = await fetch(`${base}/api/studio/agent/sessions/${sess.id}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '生成时报错了，帮我修一下', graph: brokenGraph(), attachmentIds: [att.data.attachment.id], profileId: 'p1', model: 'workshop-model', showReasoning: true }),
        signal: AbortSignal.timeout(12_000),
    });
    assert.equal(resp.status, 200);
    const events = [];
    const approvals = [];
    const lines = createInterface({ input: Readable.fromWeb(resp.body), crlfDelay: Infinity });
    for await (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const event = JSON.parse(line.slice(5));
        events.push(event);
        if (event.type !== 'action' || event.action.status !== 'approval_required') continue;
        approvals.push(event.action.name);
        const result = await api(`/api/studio/agent/actions/${event.action.action_id}/decision`, {
            method: 'POST', body: JSON.stringify({ decision: 'approve' }),
        });
        assert.equal(result.status, 200, JSON.stringify(result.data));
    }
    assert.deepEqual(approvals, ['workflow_run']);
    const done = events.find(e => e.type === 'done');
    assert.ok(done, `未收到 done 事件：${JSON.stringify(events.at(-1))}`);
    assert.equal(done.session.messages.at(-1).usage, null, '上游未提供用量时仍标记本轮缓存统计未上报');
    assert.ok(events.some(e => e.message?.role === 'assistant' && e.reasoning === 'test-provider-summary-1'));
    assert.ok(!JSON.stringify(done.session).includes('test-provider-summary'));
    const sessionFile = await fs.readFile(path.join(dir, 'users', 'local_owner', 'agent', 'sessions', `${sess.id}.json`), 'utf8');
    assert.ok(!sessionFile.includes('test-provider-summary'), '思考摘要仅供当前页面展示');
    assert.ok(events.some(e => e.type === 'graph'), '应推送工作流变更');
    assert.ok(events.some(e => e.type === 'media'), '应推送成品');
    // 运行进度子事件（status / node / progress / cached）必须保持外层 type: 'run'，子类型放在 kind
    const progress = events.filter(e => e.phase === 'progress');
    assert.ok(progress.length > 0, '应推送运行进度事件');
    assert.ok(progress.every(e => e.type === 'run' && typeof e.kind === 'string'), `进度事件 type 被覆盖：${JSON.stringify(progress[0])}`);
    assert.equal(done.session.graph['3'].inputs.sampler_name, 'euler');
    assert.equal(done.session.graph['3'].inputs.steps, 12, '字符串参数应按节点定义转为整数');
    // 首条用户消息应把底图作为图片发给 LLM
    const firstUser = llm.seen[0].messages.find(m => m.role === 'user');
    assert.ok(Array.isArray(firstUser.content) && firstUser.content.some(p => p.type === 'image_url'));
    assert.ok(llm.seen[0].tools.length > 10);
    assert.ok(llm.seen.every(request => request.model === 'workshop-model'), '工具往返应持续使用节点工坊刚选的模型');

    // 本地素材库 + 运行记录 + 会话历史
    const gallery = (await api('/api/studio/gallery')).data.items;
    assert.equal(gallery[0].engine, 'agent');
    const runs = (await api('/api/studio/agent/runs')).data.runs;
    assert.equal(runs[0].ok, true);
    const snap = await api(`/api/studio/agent/runs/${runs[0].id}/graph`);
    assert.equal(snap.data.graph['3'].inputs.sampler_name, 'euler');
    const list = (await api('/api/studio/agent/sessions?kind=workshop')).data.sessions;
    assert.equal(list[0].id, sess.id);
    assert.ok(list[0].messageCount >= 9);

    // 手动运行报错 → 结构化 issues
    const runResp = await fetch(`${base}/api/studio/agent/run`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ graph: brokenGraph(), comfyUrl }) });
    const runEvents = (await runResp.text()).split('\n\n').filter(l => l.startsWith('data:')).map(l => JSON.parse(l.slice(5)));
    const result = runEvents.find(e => e.type === 'result').result;
    assert.equal(result.ok, false);
    assert.equal(result.issues[0].nodeId, '3');

    // 本地工作流库版本历史
    const w1 = (await api('/api/studio/agent/workflows', { method: 'POST', body: JSON.stringify({ name: 'v', graph: brokenGraph() }) })).data.workflow;
    const g2 = { ...brokenGraph(), 9: { class_type: 'SaveImage', inputs: { filename_prefix: 'y', images: ['8', 0] } } };
    const w2 = (await api('/api/studio/agent/workflows', { method: 'POST', body: JSON.stringify({ id: w1.id, name: 'v', graph: g2 }) })).data.workflow;
    assert.equal(w2.revisionCount, 1);

    // MCP
    const noTok = await fetch(`${base}/api/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    assert.equal(noTok.status, 401);
    const token = (await api('/api/studio/agent/mcp-token', { method: 'POST', body: '{}' })).data.token;
    const mcp = async (method, params) =>
        (await fetch(`${base}/api/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json();
    const { name, version } = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
    const initialized = (await mcp('initialize', { protocolVersion: '2025-06-18' })).result.serverInfo;
    assert.equal(initialized.name, name);
    assert.equal(initialized.version, version);
    assert.ok((await mcp('tools/list')).result.tools.some(x => x.name === 'workflow_run'));
    const search = await mcp('tools/call', { name: 'comfy_search_nodes', arguments: { query: 'sampler' } });
    assert.match(search.result.content[0].text, /KSampler/);

    const edits = await Promise.all(['1', '2', '3', '4'].map(id => mcp('tools/call', {
        name: 'workflow_edit', arguments: { ops: [{ op: 'add_node', id, class_type: 'EmptyLatentImage' }] },
    })));
    for (const edit of edits) assert.equal(edit.result.isError, false, edit.result.content[0].text);
    const { data: { session: mcpSession } } = await api('/api/studio/agent/sessions/sess_mcp_default');
    assert.deepEqual(Object.keys(mcpSession.graph), ['1', '2', '3', '4']);
    assert.equal(mcpSession.messages.filter(message => message.name === 'workflow_edit').length, edits.length);

    // 信任来源（本机免密模式视为管理员）
    const trust = await api('/api/studio/agent/trusted-origins', { method: 'POST', body: JSON.stringify({ origin: 'https://relay.example.test/v1/models' }) });
    assert.equal(trust.data.origin, 'https://relay.example.test');
    const trusted = (await api('/api/studio/agent/trusted-origins')).data;
    assert.ok(trusted.custom.includes('https://relay.example.test'));
});

test('全局配置并行更新保留每个来源和账号的令牌，重启后会读取已提交的版本', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-agent-globals-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const outbound = createOutboundPolicy([]);
    const globals = createAgentGlobals(dir, outbound);
    await globals.init();

    const original = await globals.issueMcpToken('alpha');
    const origins = ['https://first.example.test', 'https://second.example.test', 'https://third.example.test'];
    const [alpha, beta] = await Promise.all([
        globals.issueMcpToken('alpha'), globals.issueMcpToken('beta'),
        ...origins.map(origin => globals.addTrusted(origin)),
        globals.removeTrusted(origins[0]),
    ]);
    assert.equal(await globals.resolveMcpToken(original), null);
    assert.equal(await globals.resolveMcpToken(alpha), 'alpha');
    assert.equal(await globals.resolveMcpToken(beta), 'beta');
    assert.deepEqual((await globals.listTrusted()).custom, origins.slice(1));
    assert.deepEqual(origins.map(origin => outbound.allowed.has(origin)), [false, true, true]);

    const restartedOutbound = createOutboundPolicy([]);
    const restarted = createAgentGlobals(dir, restartedOutbound);
    await restarted.init();
    assert.equal(await restarted.resolveMcpToken(original), null);
    assert.equal(await restarted.resolveMcpToken(alpha), 'alpha');
    assert.equal(await restarted.resolveMcpToken(beta), 'beta');
    assert.deepEqual(origins.map(origin => restartedOutbound.allowed.has(origin)), [false, true, true]);
});
