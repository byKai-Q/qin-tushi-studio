import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { executeGraph } from '../server/comfy-bridge.mjs';
import { COMFY_WORKSHOP_EFFECTS, COMFY_WORKSHOP_TOOLS, executeComfyWorkshopTool } from '../server/comfy-workshop-admin.mjs';
import { createOutboundPolicy } from '../server/outbound-policy.mjs';

const nodeInfo = {
    Sampler: { input: { required: { steps: ['INT', { min: 1, max: 80 }], seed: ['INT', {}], model_name: [['installed.safetensors']] } }, output: ['IMAGE'] },
    SaveImage: { input: { required: { images: ['IMAGE'] } }, output_node: true },
};

async function mockTarget(t, handle) {
    const server = createServer(handle);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const target = `http://127.0.0.1:${server.address().port}`;
    return { target, run: createOutboundPolicy([target]) };
}

function json(res, data) {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(data));
}

test('节点工坊识别依赖并生成不修改图的参数对照方案', async t => {
    const { target, run } = await mockTarget(t, (req, res) => json(res, req.url === '/system_stats' ? { system: { comfyui_version: '测试版' } } : req.url === '/object_info' ? nodeInfo : {}));
    const ctx = { comfyBase: target, uid: 'local_owner', session: { graph: {
        1: { class_type: 'Sampler', inputs: { steps: 40, seed: 7, model_name: 'missing.safetensors' } },
        2: { class_type: 'CustomThing', inputs: {} },
        3: { class_type: 'SaveImage', inputs: { images: ['1', 0] } },
    } } };
    assert.deepEqual(Object.keys(COMFY_WORKSHOP_EFFECTS).sort(), COMFY_WORKSHOP_TOOLS.map(tool => tool.name).sort());
    const capabilities = await run(() => executeComfyWorkshopTool(ctx, 'comfy_target_capabilities'));
    assert.equal(capabilities.connected, true);
    assert.equal(capabilities.capabilities.install_registry_node, false);
    const dependencies = await run(() => executeComfyWorkshopTool(ctx, 'comfy_resolve_dependencies'));
    assert.deepEqual(dependencies.missing_nodes, [{ class_type: 'CustomThing', node_ids: ['2'] }]);
    assert.deepEqual(dependencies.unresolved_model_inputs.map(item => item.requested_value), ['missing.safetensors']);
    const plan = await run(() => executeComfyWorkshopTool(ctx, 'workflow_benchmark_plan', {
        variant_ops: [{ node_id: '1', input: 'steps', value: '20' }, { node_id: '1', input: 'model_name', value: 'installed.safetensors' }],
    }));
    assert.equal(plan.changes[0].after, 20);
    assert.deepEqual(plan.seed_inputs, [{ node_id: '1', input: 'seed', value: 7 }]);
    assert.equal(plan.valid, false);
    assert.equal(ctx.session.graph['1'].inputs.steps, 40);
    await assert.rejects(run(() => executeComfyWorkshopTool(ctx, 'workflow_benchmark_plan', { variant_ops: [{ node_id: '1', input: 'seed', value: '8' }] })), /相同种子/);
});

test('模型下载只写配准目标，验证哈希，不覆盖同名文件且清理半成品', async t => {
    const content = Buffer.from('local test weight');
    const digest = createHash('sha256').update(content).digest('hex');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-model-test-'));
    const folder = 'loras';
    const filename = 'fixture.safetensors';
    const targetFolder = path.join(root, folder);
    await fs.mkdir(targetFolder);
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    let transfers = 0;
    const { target, run } = await mockTarget(t, (req, res) => {
        if (req.url === '/model') {
            transfers++;
            res.end(content);
        } else if (req.url === '/models/loras') json(res, [filename]);
        else res.writeHead(404).end();
    });
    const ctx = { comfyBase: target, uid: 'local_owner', comfyManagedTargets: [{ comfyUrl: target, modelRoot: root }] };
    const args = { folder, filename, url: `${target}/model`, sha256: digest, bytes: content.length };
    const download = (overrides = {}, context = ctx) => run(() => executeComfyWorkshopTool(context, 'comfy_model_download', { ...args, ...overrides }));
    await assert.rejects(download({}, { ...ctx, uid: 'other' }), /未接入/);
    await assert.rejects(download({ filename: '../hidden.safetensors' }), /有效的模型分类/);
    await assert.rejects(download({ sha256: '0'.repeat(64) }), /校验失败/);
    assert.deepEqual(await fs.readdir(targetFolder), []);
    const ready = await download();
    assert.equal(ready.status, 'downloaded');
    assert.equal(ready.visible_in_comfy, true);
    assert.deepEqual(await fs.readFile(path.join(targetFolder, filename)), content);
    assert.equal((await download()).status, 'already_present');
    await assert.rejects(download({ sha256: '0'.repeat(64) }), /已保留/);
    assert.equal(transfers, 2);
    assert.deepEqual(await fs.readdir(targetFolder), [filename]);
});

test('Manager 注册节点与目录模型验证版本、来源、队列和实际安装状态', async t => {
    const model = { name: 'Vanilla LoRA', filename: 'vanilla.safetensors', url: 'https://models.example/vanilla.safetensors', type: 'lora', base: 'SDXL', save_path: 'default' };
    const nativeFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (input, init) => {
        if (String(input) === 'https://api.comfy.org/nodes/test-pack/versions') {
            return Promise.resolve(Response.json([{ node_id: 'test-pack', version: '1.0.0', status: 'NodeVersionStatusActive' }]));
        }
        return nativeFetch(input, init);
    });
    let installedNode = false;
    let installedModel = false;
    let busy = false;
    let pending = '';
    const queue = [];
    const { target, run } = await mockTarget(t, async (req, res) => {
        if (req.url === '/manager/version') return res.end('V3.41.4');
        if (req.url === '/manager/queue/status') return json(res, { is_processing: busy, total_count: busy ? 1 : 0, done_count: 0 });
        if (req.url === '/customnode/installed?mode=imported') return json(res, {});
        if (req.url === '/customnode/installed') return json(res, installedNode ? { test: { cnr_id: 'test-pack', ver: '1.0.0', enabled: true } } : {});
        if (req.url === '/externalmodel/getlist?mode=cache') return json(res, { models: [{ ...model, installed: installedModel ? 'True' : 'False' }] });
        if (req.url === '/object_info') return json(res, nodeInfo);
        if (req.url === '/manager/queue/install' || req.url === '/manager/queue/install_model') {
            pending = req.url;
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            queue.push(JSON.parse(Buffer.concat(chunks).toString()));
            return res.end();
        }
        if (req.url === '/manager/queue/start') {
            installedNode ||= pending === '/manager/queue/install';
            installedModel ||= pending === '/manager/queue/install_model';
            return res.end();
        }
        return res.writeHead(404).end();
    });
    const ctx = { comfyBase: target, uid: 'local_owner', comfyManagedTargets: [{ comfyUrl: target, manager: 'manager-v3' }] };
    const call = (tool, args) => run(() => executeComfyWorkshopTool(ctx, tool, args));
    const node = { package_id: 'test-pack', version: '1.0.0', class_type: 'CustomThing' };
    await assert.rejects(call('comfy_install_node', { ...node, version: '9.0.0' }), /未提供该有效正式版本/);
    busy = true;
    await assert.rejects(call('comfy_install_node', node), /共享队列/);
    assert.equal(queue.length, 0);
    busy = false;
    assert.equal((await call('comfy_install_node', node)).status, 'installed_restart_pending');
    assert.equal(queue[0].selected_version, '1.0.0');
    assert.equal((await call('comfy_install_node', node)).status, 'installed_restart_pending');
    assert.equal(queue.length, 1);
    const catalog = await call('comfy_search_catalog_models', { query: 'vanilla lora' });
    assert.equal(catalog.items[0].url, model.url);
    await assert.rejects(call('comfy_install_catalog_model', { filename: model.filename, url: 'https://models.example/different.safetensors' }), /唯一匹配/);
    const result = await call('comfy_install_catalog_model', model);
    assert.equal(result.verification, 'manager_catalog');
    assert.equal(result.installed, true);
    assert.deepEqual({ ...queue[1], ui_id: undefined }, { ...model, ui_id: undefined });
});

async function mockManagerModel(t, hooks) {
    const entry = { name: 'Fixture', filename: 'fixture.safetensors', url: 'https://models.example/fixture.safetensors',
        type: 'lora', base: 'SDXL', save_path: 'default' };
    const events = [];
    const count = { enqueue: 0, start: 0, polls: 0 };
    let active = false;
    let managerId;
    const { target, run } = await mockTarget(t, async (req, res) => {
        if (req.url === '/manager/version') return res.end('V3.41.4');
        if (req.url === '/externalmodel/getlist?mode=cache') {
            const installed = active && hooks.installed?.(count);
            return json(res, { models: [{ ...entry, installed: installed ? 'True' : 'False' }] });
        }
        if (req.url === '/manager/queue/status') {
            const response = active && hooks.status?.(++count.polls, count);
            if (response === 'unavailable') return res.writeHead(503).end();
            return json(res, { is_processing: Boolean(response), total_count: response ? 1 : 0, done_count: 0 });
        }
        if (req.url === '/manager/queue/install_model') {
            count.enqueue++;
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            managerId = JSON.parse(Buffer.concat(chunks).toString()).ui_id;
            return res.end();
        }
        if (req.url === '/manager/queue/start') {
            count.start++;
            active = true;
            hooks.started?.(managerId);
            return res.end();
        }
        res.writeHead(404).end();
    });
    const ctx = { comfyBase: target, uid: 'local_owner', detachedAction: true, emit: event => events.push(event),
        managerMonitorOptions: { foregroundWaitMs: 10, detachedWaitMs: 300, pollMs: 10 },
        comfyManagedTargets: [{ comfyUrl: target, manager: 'manager-v3' }] };
    return { count, events, install: (options = {}) => run(() => executeComfyWorkshopTool({ ...ctx, ...options }, 'comfy_install_catalog_model', entry)) };
}

function stubManagerSocket(t, createSocket) {
    const original = globalThis.WebSocket;
    globalThis.WebSocket = createSocket;
    t.after(() => {
        if (original === undefined) delete globalThis.WebSocket;
        else globalThis.WebSocket = original;
    });
}

test('后台 Manager 模型安装超过前台时限后仍等待文件核验，短暂掉线可以恢复', async t => {
    stubManagerSocket(t, undefined);
    const fixture = await mockManagerModel(t, {
        status: polls => polls === 2 ? 'unavailable' : polls < 5,
        installed: ({ polls }) => polls >= 5,
    });
    const result = await fixture.install();
    assert.equal(result.status, 'downloaded');
    assert.equal(result.manager_id, fixture.events[0].manager_id);
    assert.deepEqual(fixture.count, { enqueue: 1, start: 1, polls: 5 });
});

test('Manager 用真实 ui_id 识别准确失败，忽略共享队列的其他任务', async t => {
    let socket;
    let closed = false;
    stubManagerSocket(t, class {
        constructor(url) {
            assert.equal(new URL(url).pathname, '/ws');
            socket = this;
            queueMicrotask(() => this.onopen());
        }
        close() { closed = true; }
        finish(results) {
            this.onmessage({ data: JSON.stringify({ type: 'cm-queue-status', data: { status: 'done', model_result: results } }) });
        }
    });
    const fixture = await mockManagerModel(t, { status: () => true, started: id => {
        socket.finish({ unrelated_task: 'failed' });
        socket.finish({ [id]: 'Model installation error' });
    } });
    const result = await fixture.install();
    assert.equal(result.ok, false);
    assert.equal(result.status, 'failed');
    assert.match(result.message, /该项安装失败/);
    assert.equal(fixture.count.polls, 0);
    assert.equal(closed, true);
});

test('Manager 失联、耗尽监控和已受理后取消如实返回状态，避免重复提交', async t => {
    stubManagerSocket(t, undefined);
    const lost = await mockManagerModel(t, { status: () => 'unavailable' });
    const unconfirmed = await lost.install();
    assert.equal(unconfirmed.ok, false);
    assert.equal(unconfirmed.status, 'unconfirmed');
    assert.equal(unconfirmed.remote_may_continue, true);
    assert.match(unconfirmed.message, /连续无法核验/);
    assert.deepEqual(lost.count, { enqueue: 1, start: 1, polls: 5 });
    const missing = await mockManagerModel(t, { status: () => false });
    const missingFile = await missing.install();
    assert.equal(missingFile.status, 'unconfirmed');
    assert.match(missingFile.message, /安装清单未确认/);
    assert.equal(missing.count.enqueue, 1);
    const long = await mockManagerModel(t, { status: () => true });
    const timeout = await long.install({ managerMonitorOptions: { detachedWaitMs: 30, pollMs: 10 } });
    assert.equal(timeout.status, 'unconfirmed');
    assert.match(timeout.message, /等待时限/);
    assert.equal(long.count.enqueue, 1);
    const controller = new AbortController();
    const remote = await mockManagerModel(t, { status: () => true, started: () => setTimeout(() => controller.abort(), 8) });
    const cancelled = await remote.install({ signal: controller.signal });
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.remote_may_continue, true);
    assert.match(cancelled.message, /目标端可能仍在执行/);
    assert.equal(remote.count.enqueue, 1);
    assert.equal(remote.count.start, 1);
});

test('对照速度只采用同一目标的 ComfyUI 推理时间', async t => {
    const { target, run } = await mockTarget(t, (req, res) => {
        const id = req.url.split('/').at(-1);
        const end = id === 'prompt1' ? 1400 : 1100;
        json(res, { [id]: { status: { messages: [['execution_start', { timestamp: 1000 }], ['execution_success', { timestamp: end }]] } } });
    });
    const runs = [
        { id: 'base', ok: true, comfyUrl: target, promptId: 'prompt1', durationMs: 800, outputIds: ['image1'],
            benchmarkTelemetry: { queueWaitMs: 30, queueWaitSource: 'comfy-history', devicePeakVramUsedBytes: 350, deviceVramSamples: 1 } },
        { id: 'variant', ok: true, comfyUrl: target, promptId: 'prompt2', durationMs: 900, outputIds: ['image2'] },
    ];
    const ctx = { uid: 'local_owner', comfyBase: target, ws: {
        listRuns: async () => runs,
        getRunGraph: async (_, id) => ({ 1: { class_type: 'Sampler', inputs: { steps: id === 'base' ? 40 : 20, seed: 7 } } }),
    } };
    const args = { baseline_run_id: 'base', variant_run_id: 'variant' };
    const result = await run(() => executeComfyWorkshopTool(ctx, 'workflow_benchmark_compare', args));
    assert.equal(result.execution_saving_pct, 75);
    assert.equal(result.variant.end_to_end_ms, 900);
    assert.equal(result.baseline.queue_wait_ms, 30);
    assert.equal(result.baseline.device_peak_vram_used_bytes, 350);
    assert.equal(result.variant.device_peak_vram_used_bytes, null);
    assert.deepEqual(result.graph_changes, [{ node_id: '1', input: 'steps', before: 40, after: 20 }]);
    runs[1].comfyUrl = 'http://127.0.0.1:23456';
    await assert.rejects(run(() => executeComfyWorkshopTool(ctx, 'workflow_benchmark_compare', args)), /当前算力/);
});

test('试跑把排队、执行、回传和设备显存观测分别计时，缺记录回 null', async t => {
    const originalWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = function () { throw new Error('测试只用 HTTP'); };
    t.after(() => {
        if (originalWebSocket === undefined) delete globalThis.WebSocket;
        else globalThis.WebSocket = originalWebSocket;
    });
    let haveMetrics = true;
    let gpuSamples = 0;
    let queueReads = 0;
    const id = 'trial1';
    const { target, run } = await mockTarget(t, async (req, res) => {
        if (req.url === '/prompt') return json(res, { prompt_id: id });
        if (req.url === '/queue') {
            queueReads++;
            return json(res, { queue_running: haveMetrics ? [[0, id]] : [] });
        }
        if (req.url === '/system_stats') {
            gpuSamples++;
            return json(res, { devices: [{ name: 'Fake GPU', type: 'cuda', vram_total: 1000, vram_free: 650 }] });
        }
        if (req.url === `/history/${id}`) {
            const entry = haveMetrics ? {
                prompt: [0, id, {}, { create_time: 1000 }],
                status: { completed: true, messages: [['execution_start', { timestamp: 1030 }], ['execution_success', { timestamp: 1100 }]] },
                outputs: { 1: { images: [{ filename: 'test.png', type: 'temp' }] } },
            } : { status: { completed: true } };
            if (haveMetrics) await delay(50);
            return json(res, { [id]: entry });
        }
        if (req.url.startsWith('/view?')) {
            await delay(15);
            return res.end('png');
        }
        return res.writeHead(404).end();
    });
    const graph = { 1: { class_type: 'PreviewImage', inputs: {} } };
    const result = await run(() => executeGraph(target, graph, { benchmarkTelemetry: true }));
    assert.equal(result.durationMs, 70);
    assert.equal(result.benchmarkTelemetry.queueWaitMs, 30);
    assert.equal(result.benchmarkTelemetry.queueWaitSource, 'comfy-history');
    assert.ok(result.benchmarkTelemetry.downloadMs >= 10);
    assert.equal(result.benchmarkTelemetry.devicePeakVramUsedBytes, 350);
    assert.equal(result.benchmarkTelemetry.deviceVramSamples, 1);
    assert.equal(gpuSamples, 1);
    haveMetrics = false;
    const missing = await run(() => executeGraph(target, graph, { benchmarkTelemetry: true }));
    assert.deepEqual(missing.benchmarkTelemetry, { queueWaitMs: null, queueWaitSource: null, downloadMs: null,
        devicePeakVramUsedBytes: null, deviceVramTotalBytes: null, deviceVramSamples: 0 });
    const currentQueueReads = queueReads;
    const regular = await run(() => executeGraph(target, graph));
    assert.equal(regular.benchmarkTelemetry, undefined);
    assert.equal(queueReads, currentQueueReads);
    assert.equal(gpuSamples, 1);
});

test('执行中止只针对已取得 ID 的任务，兼容旧算力仅按 ID 删队', async t => {
    const originalWebSocket = globalThis.WebSocket;
    globalThis.WebSocket = function () { throw new Error('测试只用 HTTP'); };
    t.after(() => {
        if (originalWebSocket === undefined) delete globalThis.WebSocket;
        else globalThis.WebSocket = originalWebSocket;
    });
    const id = '5e12ed03-b8f6-4b7a-ae08-68e65d56ce54';
    const received = [];
    let modern = true;
    const { target, run } = await mockTarget(t, async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
        received.push({ url: req.url, body });
        if (req.url === '/prompt') return json(res, { prompt_id: id });
        if (req.url === `/api/jobs/${id}/cancel` && modern) return json(res, { cancelled: true });
        if (req.url === '/queue') return res.end();
        return res.writeHead(404).end();
    });
    const executeAndAbort = type => {
        const controller = new AbortController();
        return run(() => executeGraph(target, {}, { signal: controller.signal, onEvent(event) {
            if (event.type === type) controller.abort();
        } }));
    };
    await assert.rejects(executeAndAbort('status'), { name: 'AbortError' });
    assert.deepEqual(received, []);
    await assert.rejects(executeAndAbort('queued'), { name: 'AbortError' });
    assert.deepEqual(received.map(request => request.url), ['/prompt', `/api/jobs/${id}/cancel`]);
    received.length = 0;
    modern = false;
    await assert.rejects(executeAndAbort('queued'), { name: 'AbortError' });
    assert.deepEqual(received.map(request => request.url), ['/prompt', `/api/jobs/${id}/cancel`, '/queue']);
    assert.deepEqual(received.at(-1).body, { delete: [id] });
});

test('只重启明确配准的空闲算力，并验证 Manager 断开后重新上线', async t => {
    let running = true;
    let restarts = 0;
    let offlineOnce = false;
    let refreshed = false;
    const { target, run } = await mockTarget(t, (req, res) => {
        if (req.url === '/manager/version') return res.end('V3.41.4');
        if (req.url === '/manager/queue/status') return json(res, { is_processing: false, total_count: 0, done_count: 0 });
        if (req.url === '/queue') return json(res, { queue_running: running ? [[1]] : [], queue_pending: [] });
        if (req.url === '/manager/reboot' && req.method === 'POST') {
            restarts++;
            offlineOnce = true;
            return req.socket.destroy();
        }
        if (req.url === '/system_stats') {
            if (offlineOnce) {
                offlineOnce = false;
                return res.writeHead(503).end();
            }
            return json(res, { system: {} });
        }
        if (req.url === '/object_info') {
            refreshed = true;
            return json(res, nodeInfo);
        }
        return res.writeHead(404).end();
    });
    const options = { comfyUrl: target, manager: 'manager-v3' };
    const ctx = { comfyBase: target, uid: 'local_owner', comfyManagedTargets: [options] };
    const restart = () => run(() => executeComfyWorkshopTool(ctx, 'comfy_restart'));
    await assert.rejects(restart(), /未启用专用实例/);
    options.allowRestart = true;
    await assert.rejects(restart(), /队列清空/);
    assert.equal(restarts, 0);
    running = false;
    const result = await restart();
    assert.equal(result.status, 'restarted');
    assert.equal(result.acknowledged, false);
    assert.equal(restarts, 1);
    assert.equal(refreshed, true);
});

test('已配准的生命周期服务只接收版本一致且获支持的性能差异', async t => {
    const secretKey = 'QIN_TEST_COMFY_LIFECYCLE_TOKEN';
    const existing = process.env[secretKey];
    process.env[secretKey] = 'mock-lifecycle-only';
    t.after(() => {
        if (existing === undefined) delete process.env[secretKey];
        else process.env[secretKey] = existing;
    });
    let revision = 'old';
    let mode = 'auto';
    let rejectPatch = false;
    const writes = [];
    const { target, run } = await mockTarget(t, async (req, res) => {
        if (req.url !== '/gpu01/v1/performance' || req.headers.authorization !== 'Bearer mock-lifecycle-only') return res.writeHead(403).end();
        if (req.method === 'GET') return json(res, {
            protocol: 'qin-comfy-lifecycle-v1', revision, options: { memory_mode: mode, raw_command: 'private' },
            allowed: { memory_mode: ['auto', 'lowvram', 'unexpected'], raw_command: ['private'] }, restart_required: revision === 'new',
        });
        if (req.method !== 'PATCH') return res.writeHead(405).end();
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        writes.push(body);
        if (rejectPatch || body.expected_revision !== revision) return res.writeHead(409).end();
        mode = body.changes.memory_mode;
        revision = 'new';
        res.writeHead(204).end();
    });
    const ctx = { comfyBase: target, uid: 'local_owner', comfyManagedTargets: [{ comfyUrl: target, lifecycle: {
        type: 'qin-comfy-lifecycle-v1', baseUrl: `${target}/gpu01`, tokenEnv: secretKey,
    } }] };
    const call = (tool, args) => run(() => executeComfyWorkshopTool(ctx, tool, args));
    const read = await call('comfy_startup_options');
    assert.deepEqual(read.options, { memory_mode: 'auto' });
    assert.deepEqual(read.allowed, { memory_mode: ['auto', 'lowvram'] });
    const update = { expected_revision: read.revision, before: { memory_mode: 'auto' }, changes: { memory_mode: 'lowvram' } };
    await assert.rejects(call('comfy_set_startup_options', { ...update, expected_revision: 'stale' }), /已变化/);
    await assert.rejects(call('comfy_set_startup_options', { ...update, changes: { memory_mode: 'highvram' } }), /不支持/);
    await assert.rejects(call('comfy_set_startup_options', { ...update, before: { shell: 'none' }, changes: { shell: 'testing' } }), /性能选项/);
    assert.deepEqual(writes, []);
    rejectPatch = true;
    await assert.rejects(call('comfy_set_startup_options', update), /版本已变化/);
    rejectPatch = false;
    const result = await call('comfy_set_startup_options', update);
    assert.equal(result.status, 'saved_restart_pending');
    assert.equal(result.revision, 'new');
    assert.deepEqual(writes.at(-1), { expected_revision: 'old', changes: { memory_mode: 'lowvram' } });
});
