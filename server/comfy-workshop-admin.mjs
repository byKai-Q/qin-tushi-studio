import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { getObjectInfo, getSystemStatus, listModels, normalizeComfyBase } from './comfy-bridge.mjs';
import { assertOriginAllowed, createOutboundPolicy, fetchUpstream } from './outbound-policy.mjs';
import { getNodeSpec, isLinkValue } from '../public/js/core/graph-ops.js';
import { extractExecutionDurationMs } from '../public/js/core/comfy-timing.js';
import { validateGraph } from '../public/js/core/workflow-validate.js';

const GiB = 1024 ** 3;
const safeFolder = /^[a-z][a-z0-9_]{0,63}$/;
const safePackage = /^[a-z0-9][a-z0-9_.-]{0,127}$/i;
const releaseVersion = /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i;
const safeFilename = /^[\p{L}\p{N}_-][\p{L}\p{N}_. ()+-]{0,170}\.(?:safetensors|gguf)$/iu;
const windowsDevice = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const registryOrigin = 'https://api.comfy.org';
const withRegistryOrigin = createOutboundPolicy([registryOrigin]);
const inUseManagers = new Set();
const detachedManagerWaitMs = 60 * 60 * 1000;
const foregroundManagerWaitMs = 60_000;
const lifecycleProtocol = 'qin-comfy-lifecycle-v1';
const performanceChoices = {
    memory_mode: ['auto', 'highvram', 'normalvram', 'lowvram', 'novram', 'cpu'],
    precision: ['auto', 'fp32', 'fp16', 'bf16'],
    cache_strategy: ['auto', 'classic', 'lru', 'none', 'ram'],
};

function defineTool(name, description, properties = {}, required = []) {
    return { name, description, parameters: { type: 'object', properties, ...(required.length ? { required } : {}) } };
}

const string = { type: 'string' };
const performanceSchema = { type: 'object', properties: Object.fromEntries(Object.entries(performanceChoices).map(([key, values]) => [key, { type: 'string', enum: values }])) };
export const COMFY_WORKSHOP_TOOLS = [
    defineTool('comfy_target_capabilities', '检查当前算力的 ComfyUI 连通性、GPU、模型下载和 Manager 注册节点安装能力。'),
    defineTool('comfy_resolve_dependencies', '按当前算力的节点定义识别工作流缺失节点类、缺失或无效的模型选项，附核对建议。'),
    defineTool('comfy_model_download', '将指定来源的 safetensors/gguf 下载到当前算力明确配置的本机模型目录，校验 SHA-256，不覆盖文件。', {
        folder: string, filename: string, url: string, sha256: string, bytes: { type: 'integer' },
    }, ['folder', 'filename', 'url', 'sha256']),
    defineTool('comfy_search_catalog_models', '查当前算力的 ComfyUI Manager 模型目录，返回可安装的文件名、发布来源和已安装状态。', { query: string }, ['query']),
    defineTool('comfy_install_catalog_model', '让目标算力安装其 ComfyUI Manager 目录中的模型，适用于本机及已接入 Manager 的云端。文件名和来源须匹配目录原值。', {
        filename: string, url: string,
    }, ['filename', 'url']),
    defineTool('comfy_install_node', '通过当前算力的 ComfyUI Manager 安装一个固定 Registry 版本，可选传缺失的节点类型用于核验。安装可能执行该节点包的依赖安装脚本。', {
        package_id: string, version: string, class_type: string,
    }, ['package_id', 'version']),
    defineTool('comfy_restart', '经已配准、允许重启的专用 ComfyUI Manager 重启当前算力。仅在推理和安装队列均空时操作，随后检查重新上线。'),
    defineTool('comfy_startup_options', '读取当前算力生命周期服务的显存模式、精度和缓存策略，返回当前配置版本与支持的值。'),
    defineTool('comfy_set_startup_options', '通过已配准的算力生命周期服务更新性能启动配置。提交版本、现用值及目标值，仅改变列出的性能选项，重启为独立步骤。', {
        expected_revision: string, before: performanceSchema, changes: performanceSchema,
    }, ['expected_revision', 'before', 'changes']),
    defineTool('workflow_benchmark_plan', '试算工作流参数变更和静态校验，生成固定输入和种子的对照方案，不执行、不保存。', {
        variant_ops: { type: 'array', items: { type: 'object', properties: { node_id: string, input: string, value: { type: 'string', description: '待测参数的新值，按端口类型转换' } }, required: ['node_id', 'input', 'value'] } },
    }, ['variant_ops']),
    defineTool('workflow_benchmark_compare', '比较当前账号的两次已完成运行。返回真实推理计时或独立标明的端到端耗时、图差异和素材 ID。', {
        baseline_run_id: string, variant_run_id: string,
    }, ['baseline_run_id', 'variant_run_id']),
];

export const COMFY_WORKSHOP_EFFECTS = {
    comfy_target_capabilities: 'read',
    comfy_resolve_dependencies: 'read',
    comfy_model_download: 'download_model',
    comfy_search_catalog_models: 'read',
    comfy_install_catalog_model: 'download_model',
    comfy_install_node: 'install_node',
    comfy_restart: 'restart',
    comfy_startup_options: 'read',
    comfy_set_startup_options: 'startup_change',
    workflow_benchmark_plan: 'read',
    workflow_benchmark_compare: 'read',
};

function managedTarget(ctx) {
    const source = ctx.comfyManagedTargets ?? process.env.STUDIO_COMFY_MANAGED_TARGETS;
    if (!source) return null;
    const targets = typeof source === 'string' ? JSON.parse(source) : source;
    if (!Array.isArray(targets)) throw new Error('STUDIO_COMFY_MANAGED_TARGETS 须为 JSON 数组');
    const base = normalizeComfyBase(ctx.comfyBase);
    return targets.find(target => {
        const users = target?.allowedUsers ?? ['local_owner'];
        return typeof target?.comfyUrl === 'string' && normalizeComfyBase(target.comfyUrl) === base && Array.isArray(users) && users.includes(ctx.uid);
    }) || null;
}

async function managerRequest(ctx, endpoint, body) {
    const response = await fetchUpstream(`${normalizeComfyBase(ctx.comfyBase)}${endpoint}`, {
        signal: ctx.signal,
        ...(body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    }, { timeoutMs: 15_000, maxBytes: 4 * 1024 ** 2 });
    if (!response.ok) {
        await response.body?.cancel();
        const reason = response.status === 403 ? '，目标端拒绝管理权限' : '';
        throw Object.assign(new Error(`ComfyUI Manager ${endpoint} 返回 HTTP ${response.status}${reason}`), { status: response.status });
    }
    return response;
}

async function managerVersion(ctx) {
    const version = (await (await managerRequest(ctx, '/manager/version')).text()).trim();
    if (!/^[vV]?3\.\d+(?:\.\d+)?$/.test(version)) throw new Error('目标端未回应已支持的 ComfyUI Manager 3.x 版本');
    return version;
}

async function checkManagedManager(ctx) {
    if (managedTarget(ctx)?.manager !== 'manager-v3') throw new Error('当前算力未配置支持的 ComfyUI Manager 安装适配器');
    return managerVersion(ctx);
}

async function managerQueue(ctx) {
    const state = await (await managerRequest(ctx, '/manager/queue/status')).json();
    if (typeof state?.is_processing !== 'boolean' || !Number.isSafeInteger(state.total_count) || !Number.isSafeInteger(state.done_count) ||
        state.done_count < 0 || state.total_count < state.done_count) {
        throw new Error('ComfyUI Manager 队列状态格式不受支持');
    }
    return { busy: state.is_processing || state.total_count > state.done_count, processing: state.is_processing };
}

async function installedPackage(ctx, id, imported = false) {
    const response = await managerRequest(ctx, `/customnode/installed${imported ? '?mode=imported' : ''}`);
    const records = await response.json();
    if (!records || Array.isArray(records) || typeof records !== 'object') throw new Error('ComfyUI Manager 节点包清单格式不受支持');
    return Object.entries(records).find(([key, record]) => [record?.cnr_id, key].some(name => typeof name === 'string' && name.toLowerCase() === id.toLowerCase()))?.[1] || null;
}

async function registryVersion(id, version, signal) {
    const response = await withRegistryOrigin(() => fetchUpstream(`${registryOrigin}/nodes/${encodeURIComponent(id)}/versions`, { signal }, {
        timeoutMs: 12_000, maxBytes: 4 * 1024 ** 2,
    }));
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Comfy Registry 返回 HTTP ${response.status}，无法确认正式版本`);
    }
    const versions = await response.json();
    const release = Array.isArray(versions) && versions.find(item => item?.version === version && item?.node_id?.toLowerCase() === id.toLowerCase());
    if (!release || release.deprecated || release.status !== 'NodeVersionStatusActive') throw new Error('Comfy Registry 未提供该有效正式版本，请重新选择节点包与版本');
}

function supportedCatalogItem(item) {
    if (typeof item?.filename !== 'string' || !safeFilename.test(item.filename) || windowsDevice.test(item.filename) ||
        typeof item.save_path !== 'string' || typeof item.base !== 'string' || typeof item.type !== 'string') return false;
    const directoryParts = item.save_path.split('/');
    if (directoryParts.some(part => !safeFolder.test(part))) return false;
    const url = URL.canParse(item.url) ? new URL(item.url) : null;
    return Boolean(url && url.protocol === 'https:' && !url.username && !url.password && !url.hash);
}

async function managerCatalog(ctx) {
    const response = await managerRequest(ctx, '/externalmodel/getlist?mode=cache');
    const catalog = await response.json();
    if (!Array.isArray(catalog?.models)) throw new Error('ComfyUI Manager 模型目录格式不受支持');
    return catalog.models.filter(supportedCatalogItem);
}

function catalogItemInfo(item) {
    return { name: item.name || item.filename, filename: item.filename, url: item.url, category: item.type,
        save_path: item.save_path, installed: item.installed === true || item.installed === 'True' };
}

async function searchCatalogModels(ctx, { query }) {
    const keywords = typeof query === 'string' ? query.trim().toLowerCase().split(/\s+/) : [];
    if (!keywords[0] || query.length > 160) throw new Error('请提供 1–160 字的模型查询关键词');
    await checkManagedManager(ctx);
    const items = await managerCatalog(ctx);
    const entries = items.filter(item => {
        const label = `${item.filename} ${item.name || ''} ${item.type}`.toLowerCase();
        return keywords.every(keyword => label.includes(keyword));
    });
    return { items: entries.slice(0, 15).map(catalogItemInfo), total: entries.length };
}

async function targetCapabilities(ctx) {
    const target = managedTarget(ctx);
    const [system, manager, modelRoot, lifecycle] = await Promise.allSettled([
        getSystemStatus(ctx.comfyBase),
        target?.manager === 'manager-v3' ? Promise.all([managerVersion(ctx), managerQueue(ctx)]) : null,
        target?.modelRoot ? modelDirectory(target) : null,
        target?.lifecycle ? startupOptions(ctx) : null,
    ]);
    const available = system.status === 'fulfilled';
    return {
        target: normalizeComfyBase(ctx.comfyBase),
        connected: available,
        status: available ? system.value : null,
        ...(available ? {} : { connection_error: system.reason.message }),
        capabilities: {
            inspect_and_run_workflow: available,
            install_registry_node: manager.status === 'fulfilled' && Boolean(manager.value),
            install_catalog_model: manager.status === 'fulfilled' && Boolean(manager.value),
            local_model_download: modelRoot.status === 'fulfilled' && Boolean(modelRoot.value),
            edit_launch_flags: lifecycle.status === 'fulfilled' && Boolean(lifecycle.value),
            restart: manager.status === 'fulfilled' && Boolean(manager.value) && target?.allowRestart === true,
        },
        ...(manager.status === 'fulfilled' && manager.value ? { manager_version: manager.value[0], manager_busy: manager.value[1].busy } : {}),
        ...(manager.status === 'rejected' ? { manager_error: manager.reason.message } : {}),
        ...(modelRoot.status === 'rejected' ? { model_root_error: '当前工作室无法访问配置的模型目录' } : {}),
        ...(lifecycle.status === 'rejected' ? { lifecycle_error: lifecycle.reason.message } : {}),
    };
}

function modelInput(name) {
    return /(?:^|_)(?:ckpt|checkpoint|unet|gguf|diffusion|lora|vae|clip(?:_vision)?|control_net|controlnet|upscale|model|text_encoder)(?:_?name|_?file|_?path|_[0-9]+|$)/i.test(name);
}

async function resolveDependencies(ctx) {
    const graph = ctx.session?.graph || {};
    const info = await getObjectInfo(ctx.comfyBase, { force: true });
    if (!Object.keys(info).length) throw new Error('当前算力没有返回节点定义，无法判断依赖是否缺失');
    const nodes = new Map();
    const models = [];
    for (const [nodeId, node] of Object.entries(graph)) {
        if (!node?.class_type) continue;
        const spec = getNodeSpec(info, node.class_type);
        if (!spec) {
            const affected = nodes.get(node.class_type) || [];
            affected.push(nodeId);
            nodes.set(node.class_type, affected);
            continue;
        }
        for (const field of spec.inputs) {
            const value = node.inputs?.[field.name];
            if (field.type !== 'COMBO' || !modelInput(field.name) || isLinkValue(value)) continue;
            if (!value && field.required || value && !field.options?.includes(String(value))) {
                models.push({ node_id: nodeId, class_type: node.class_type, input: field.name,
                    requested_value: value ?? null, installed_options: (field.options || []).slice(0, 10) });
            }
        }
    }
    return {
        target: normalizeComfyBase(ctx.comfyBase),
        missing_nodes: [...nodes].map(([class_type, node_ids]) => ({ class_type, node_ids })),
        unresolved_model_inputs: models,
        validation: validateGraph(graph, info).slice(0, 20),
        note: '节点类型与 Registry 包名需要按发布记录核对。模型控件未匹配时，请确认此算力的模型目录、文件名及工作流要求。',
    };
}

async function modelDirectory(target, folder) {
    if (!path.isAbsolute(target.modelRoot)) throw new Error('本机模型目录须配置为绝对路径');
    const root = await fs.realpath(target.modelRoot);
    if (!(await fs.stat(root)).isDirectory()) throw new Error('本机模型目录不是目录');
    if (!folder) return root;
    const dir = path.join(root, folder);
    if (!(await fs.lstat(dir)).isDirectory() || await fs.realpath(dir) !== dir) throw new Error('目标模型分类目录须是实际目录');
    return dir;
}

async function existingFileMatches(file, expectedHash, signal) {
    const stat = await fs.lstat(file).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
    });
    if (!stat) return false;
    if (!stat.isFile()) throw new Error('模型目标位置已存在，无法安全写入');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
    if (hash.digest('hex') !== expectedHash) throw new Error('同名模型文件已存在且校验值不同，已保留该文件');
    return true;
}

async function downloadModel(ctx, { folder, filename, url, sha256, bytes }) {
    const target = managedTarget(ctx);
    if (!target?.modelRoot) throw new Error('当前算力未接入本机模型写入管理');
    if (!safeFolder.test(folder || '') || !safeFilename.test(filename || '') || windowsDevice.test(filename) || !/^[a-f0-9]{64}$/i.test(sha256 || '')) {
        throw new Error('请提供有效的模型分类、.safetensors/.gguf 文件名及完整 SHA-256');
    }
    const origin = new URL(url);
    if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.hash) throw new Error('请提供可信的 HTTP(S) 模型下载地址');
    const maxBytes = target.maxModelBytes ?? 64 * GiB;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || bytes !== undefined && (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > maxBytes)) {
        throw new Error('模型文件大小超出目标端配置允许的范围');
    }
    const directory = await modelDirectory(target, folder);
    const destination = path.join(directory, filename);
    const expectedHash = sha256.toLowerCase();
    if (await existingFileMatches(destination, expectedHash, ctx.signal)) return { status: 'already_present', folder, filename, sha256: expectedHash };
    ctx.signal?.throwIfAborted();
    const response = await fetchUpstream(origin, { signal: ctx.signal }, { timeoutMs: 60 * 60 * 1000, maxBytes: bytes ?? maxBytes, followDownloadRedirects: true });
    if (response.status !== 200 || !response.body) {
        await response.body?.cancel();
        throw new Error(`模型来源未返回完整文件（HTTP ${response.status}）`);
    }
    const staging = path.join(directory, `.qin-model-${randomUUID()}.part`);
    const hash = createHash('sha256');
    let received = 0;
    let lastProgress = 0;
    let status = 'downloaded';
    try {
        const check = new Transform({ transform(chunk, _, done) {
            received += chunk.length;
            hash.update(chunk);
            if (Date.now() - lastProgress >= 1000) {
                lastProgress = Date.now();
                ctx.emit?.({ type: 'comfy_admin_progress', action: 'download_model', received_bytes: received, total_bytes: bytes ?? (Number(response.headers.get('content-length')) || null) });
            }
            done(null, chunk);
        } });
        await pipeline(Readable.fromWeb(response.body), check, createWriteStream(staging, { flags: 'wx', mode: 0o644 }), { signal: ctx.signal });
        if (bytes !== undefined && received !== bytes || hash.digest('hex') !== expectedHash) throw new Error('模型文件大小或 SHA-256 校验失败');
        ctx.signal?.throwIfAborted();
        try {
            await fs.link(staging, destination);
        } catch (error) {
            if (error.code !== 'EEXIST' || !await existingFileMatches(destination, expectedHash, ctx.signal)) throw error;
            status = 'already_present';
        }
    } finally {
        await fs.unlink(staging).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    let models = await listModels(ctx.comfyBase, folder).catch(() => null);
    if (!models?.models?.includes(filename)) {
        await getObjectInfo(ctx.comfyBase, { force: true }).catch(() => null);
        models = await listModels(ctx.comfyBase, folder).catch(() => null);
    }
    return { status, folder, filename, bytes: received, sha256: expectedHash, visible_in_comfy: models?.models?.includes(filename) ?? null,
        note: models?.models?.includes(filename) ? '目标算力已列出文件，可以使用模型名重新校验工作流。' : '文件已校验并写入配置目录，请刷新目标算力模型下拉项后核对。' };
}

async function withManagerQueue(ctx, action) {
    const base = normalizeComfyBase(ctx.comfyBase);
    if (inUseManagers.has(base)) throw new Error('此算力已有工作室依赖安装请求正在处理，请稍后查询');
    inUseManagers.add(base);
    try {
        await checkManagedManager(ctx);
        return await action();
    } finally {
        inUseManagers.delete(base);
    }
}

async function observeManagerResult(ctx, id, resultKey) {
    let socket;
    let result = null;
    const close = () => { try { socket?.close(); } catch { /* 已断开 */ } };
    if (typeof WebSocket !== 'function') return { result: () => result, close };
    try {
        const base = normalizeComfyBase(ctx.comfyBase);
        assertOriginAllowed(base);
        socket = new WebSocket(`${base.replace(/^http/i, 'ws')}/ws?clientId=${encodeURIComponent(id)}`);
        socket.onmessage = ({ data }) => {
            if (typeof data !== 'string' || data.length > 1024 ** 2 || result) return;
            try {
                const event = JSON.parse(data);
                const results = event.data?.[resultKey];
                if (event.type !== 'cm-queue-status' || event.data?.status !== 'done' || !results || !Object.hasOwn(results, id)) return;
                result = typeof results[id] === 'string' && results[id].toLowerCase() === 'success' ? 'success' : 'failed';
            } catch { /* 忽略与本任务无关的数据 */ }
        };
        await new Promise(resolve => {
            const finish = () => {
                clearTimeout(timer);
                ctx.signal?.removeEventListener('abort', finish);
                resolve();
            };
            const timer = setTimeout(finish, 500);
            socket.onopen = finish;
            socket.onerror = finish;
            socket.onclose = finish;
            ctx.signal?.addEventListener('abort', finish, { once: true });
            if (ctx.signal?.aborted) finish();
        });
    } catch {
        close();
    }
    return { result: () => result, close };
}

async function waitForManager(ctx, observer, checkInstalled, { startError, waitMs, pollMs }) {
    const deadline = performance.now() + waitMs;
    const managerFailed = { status: 'failed', message: 'Manager 报告该项安装失败，请查看算力端 Manager 日志。' };
    let badReads = 0;
    let idleUnverified = 0;
    let unstartedReads = 0;
    let previousError = '';
    while (!ctx.signal?.aborted && performance.now() < deadline) {
        if (observer.result() === 'failed') return managerFailed;
        try {
            const queue = observer.result() === 'success' ? null : await managerQueue(ctx);
            if (observer.result() === 'failed') return managerFailed;
            if (observer.result() === 'success' || !queue?.busy) {
                const installed = await checkInstalled();
                if (installed) return { status: 'verified', installed };
                if (++idleUnverified >= 3) {
                    return { status: 'unconfirmed', message: 'Manager 队列已结束处理，但安装清单未确认此项；请核对目标端日志和文件。' };
                }
            } else {
                idleUnverified = 0;
                unstartedReads = startError && !queue.processing ? unstartedReads + 1 : 0;
                if (unstartedReads >= 5) {
                    return { status: 'unconfirmed', message: 'Manager 已接收任务，但未确认队列启动，任务可能仍在待处理队列。' };
                }
            }
            previousError = '';
            badReads = 0;
        } catch (error) {
            if (ctx.signal?.aborted) break;
            previousError = String(error.message);
            // 为临时断连留出恢复机会。有关联的 WebSocket 结果时可跳过队列查询。
            if (++badReads >= 5) {
                if (observer.result() === 'failed') return managerFailed;
                return { status: 'unconfirmed', message: `连续无法核验 Manager 队列或安装清单。${previousError}` };
            }
        }
        await delay(Math.max(0, Math.min(pollMs, deadline - performance.now())), undefined, { signal: ctx.signal }).catch(error => {
            if (!ctx.signal?.aborted) throw error;
        });
    }
    if (ctx.signal?.aborted) return { status: 'cancelled', message: '已停止跟进。Manager 已接收任务，目标端可能仍在执行。' };
    if (observer.result() === 'failed') return managerFailed;
    return { status: 'unconfirmed', message: `已达到 Manager 等待时限，尚未核实结果。${previousError}` };
}

async function submitManagerQueue(ctx, endpoint, payload, progress, resultKey, checkInstalled) {
    if ((await managerQueue(ctx)).busy) throw new Error('目标算力的 Manager 共享队列正在处理其他操作，请完成后再安装');
    const managerId = `qin-${randomUUID()}`;
    const observer = await observeManagerResult(ctx, managerId, resultKey);
    const diagnostic = (status, message, accepted) => ({ ok: false, status, message, manager_id: managerId,
        ...(accepted && status !== 'failed' ? { remote_may_continue: true } : {}) });
    try {
        ctx.signal?.throwIfAborted();
        try {
            await (await managerRequest(ctx, endpoint, { ...payload, ui_id: managerId })).text();
        } catch (error) {
            if (ctx.signal?.aborted) return diagnostic('cancelled', '已停止跟进。提交时连接中断，目标端可能已接收任务。', true);
            if (error.status >= 400 && error.status < 500) return diagnostic('failed', error.message, false);
            return diagnostic('unconfirmed', `未确认 Manager 是否已接收任务，请核对目标队列或安装清单。${error.message}`, true);
        }
        if (ctx.signal?.aborted) return diagnostic('cancelled', '已停止跟进。Manager 已接收任务，目标端可能仍在执行。', true);
        ctx.emit?.({ type: 'comfy_admin_progress', status: 'queued', manager_id: managerId, ...progress });
        let startError = false;
        try {
            await (await managerRequest(ctx, '/manager/queue/start', {})).text();
        } catch {
            // 启动请求失败也可能已生效，以队列和实际核验结果为准，避免再次启动共享队列。
            startError = true;
        }
        const limits = ctx.managerMonitorOptions || {};
        const detached = ctx.detachedAction || ctx.actionDelivery === 'mcp';
        const waitMs = detached ? limits.detachedWaitMs ?? detachedManagerWaitMs : limits.foregroundWaitMs ?? foregroundManagerWaitMs;
        const result = await waitForManager(ctx, observer, checkInstalled, { startError, waitMs, pollMs: limits.pollMs ?? (detached ? 2500 : 1000) });
        if (result.status === 'verified') return { ...result, manager_id: managerId };
        return diagnostic(result.status, result.message, true);
    } finally {
        observer.close();
    }
}

async function installCatalogModel(ctx, { filename, url }) {
    return withManagerQueue(ctx, async () => {
        const items = await managerCatalog(ctx);
        const entries = items.filter(item => item.filename === filename && item.url === url);
        if (entries.length !== 1) throw new Error('请从当前目标的 Manager 模型目录选择唯一匹配的文件和来源');
        const entry = entries[0];
        const info = catalogItemInfo(entry);
        if (info.installed) return { status: 'already_present', ...info, verification: 'manager_catalog' };
        const payload = { name: info.name, filename, url, type: entry.type, base: entry.base, save_path: entry.save_path };
        const result = await submitManagerQueue(ctx, '/manager/queue/install_model', payload, { action: 'download_model', filename }, 'model_result', async () => {
            const confirmed = (await managerCatalog(ctx)).find(item => item.filename === filename && item.url === url);
            return confirmed && catalogItemInfo(confirmed).installed ? confirmed : null;
        });
        if (result.status !== 'verified') return { ...info, ...result };
        return { status: 'downloaded', ...catalogItemInfo(result.installed), manager_id: result.manager_id, verification: 'manager_catalog',
            note: '目标算力已报告文件存在。此接口只核对 Manager 目录，请用加载器模型列表校验工作流。' };
    });
}

async function installNode(ctx, { package_id: id, version, class_type: classType }) {
    if (!safePackage.test(id || '') || !releaseVersion.test(version || '') || classType !== undefined && (typeof classType !== 'string' || classType.length > 180)) {
        throw new Error('请提供 Comfy Registry 包 ID 与固定版本，如 1.2.3');
    }
    return withManagerQueue(ctx, async () => {
        const installed = await installedPackage(ctx, id);
        if (installed) {
            if (installed.ver !== version || !installed.enabled) throw new Error('目标已有此节点包的其他版本或已停用，请先在 Manager 中处理现有安装');
            return verifyNode(ctx, id, version, classType, 'already_installed');
        }
        await registryVersion(id, version, ctx.signal);
        const payload = { id, version, selected_version: version, channel: 'default', mode: 'cache', skip_post_install: false };
        const result = await submitManagerQueue(ctx, '/manager/queue/install', payload, { action: 'install_node', package_id: id, version }, 'nodepack_result', async () => {
            const verified = await installedPackage(ctx, id);
            return verified?.ver === version && verified.enabled === true ? verified : null;
        });
        if (result.status !== 'verified') return { package_id: id, version, ...result };
        return { ...await verifyNode(ctx, id, version, classType, 'installed'), manager_id: result.manager_id };
    });
}

async function verifyNode(ctx, id, version, classType, status) {
    const imported = await installedPackage(ctx, id, true).catch(() => null);
    const info = classType ? await getObjectInfo(ctx.comfyBase, { force: true }).catch(() => null) : null;
    const available = imported?.ver === version && imported.enabled === true && (!classType || info && Object.hasOwn(info, classType));
    return { status: available ? status : 'installed_restart_pending', package_id: id, version, class_type: classType || null,
        available_in_running_comfy: Boolean(available), note: available ? '当前 ComfyUI 已能使用该节点。' : '磁盘已确认安装，当前进程未确认加载。请按需在目标端重启并重新校验节点。' };
}

async function restartComfy(ctx) {
    if (managedTarget(ctx)?.allowRestart !== true) throw new Error('当前算力未启用专用实例重启能力');
    return withManagerQueue(ctx, async () => {
        const base = normalizeComfyBase(ctx.comfyBase);
        if (!await comfyResponds(ctx, base)) throw new Error('目标算力当前不可用，请检查服务再重启');
        const [queue, manager] = await Promise.all([
            managerRequest(ctx, '/queue').then(response => response.json()), managerQueue(ctx),
        ]);
        if (!Array.isArray(queue?.queue_running) || !Array.isArray(queue?.queue_pending)) throw new Error('无法确认目标推理队列为空，请检查算力状态');
        if (queue.queue_running.length || queue.queue_pending.length || manager.busy) throw new Error('目标还有推理或安装任务，请待队列清空后重启');
        let acknowledged = true;
        try {
            await (await managerRequest(ctx, '/manager/reboot', {})).body?.cancel();
        } catch (error) {
            if (error.code !== 'UPSTREAM_CONNECT_FAILED') throw error;
            // Manager 可直接替换进程，HTTP 链路会在发送响应前断开。
            acknowledged = false;
        }
        ctx.emit?.({ type: 'comfy_admin_progress', action: 'restart', status: 'checking' });
        let observedOffline = false;
        let online = false;
        const until = Date.now() + 20_000;
        while (Date.now() < until && !ctx.signal?.aborted) {
            online = await comfyResponds(ctx, base);
            if (!online) observedOffline = true;
            if (online && observedOffline) break;
            await delay(500);
        }
        if (online) await getObjectInfo(base, { force: true }).catch(() => null);
        const verified = online && observedOffline;
        return { target: base, status: verified ? 'restarted' : 'unconfirmed', acknowledged, online,
            note: verified ? '已观察到算力离线后重新上线，并请求刷新节点定义。' : '未确认完整的重启过程，请查看目标算力状态或日志。' };
    });
}

async function comfyResponds(ctx, base) {
    try {
        const response = await fetchUpstream(`${base}/system_stats`, { signal: ctx.signal }, { timeoutMs: 1500, maxBytes: 256 * 1024 });
        if (!response.ok) {
            await response.body?.cancel();
            return false;
        }
        const payload = await response.json();
        return Boolean(payload?.system && typeof payload.system === 'object');
    } catch {
        return false;
    }
}

function lifecycleTarget(ctx) {
    const service = managedTarget(ctx)?.lifecycle;
    if (service?.type !== lifecycleProtocol || typeof service.baseUrl !== 'string') throw new Error('当前算力未配准受支持的生命周期管理接口');
    const url = new URL(service.baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('生命周期服务须使用无内嵌凭据的 HTTP(S) 地址');
    let token = '';
    if (service.tokenEnv !== undefined) {
        if (typeof service.tokenEnv !== 'string' || !/^[A-Z][A-Z0-9_]{0,79}$/.test(service.tokenEnv)) throw new Error('生命周期服务的凭据环境变量配置无效');
        token = process.env[service.tokenEnv];
        if (!token || /[\r\n]/.test(token)) throw new Error('生命周期服务的凭据未配置或格式无效');
        if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('带凭据的生命周期服务须使用 HTTPS 或工作室本机隧道');
    }
    return { url: `${url.href.replace(/\/+$/, '')}/v1/performance`, token };
}

async function lifecycleRequest(ctx, target, patch) {
    const headers = { accept: 'application/json' };
    if (target.token) headers.authorization = `Bearer ${target.token}`;
    if (patch) headers['content-type'] = 'application/json';
    const response = await fetchUpstream(target.url, {
        headers, signal: ctx.signal,
        ...(patch ? { method: 'PATCH', body: JSON.stringify(patch) } : {}),
    }, { timeoutMs: 10_000, maxBytes: 128 * 1024 });
    if (!response.ok) {
        await response.body?.cancel();
        if ([409, 412].includes(response.status)) throw new Error('启动配置版本已变化，请重新读取当前值后提交差异');
        throw new Error(`算力生命周期服务返回 HTTP ${response.status}`);
    }
    if (!patch) return response.json();
    await response.body?.cancel();
}

async function performanceSnapshot(ctx, target) {
    const value = await lifecycleRequest(ctx, target);
    if (value?.protocol !== lifecycleProtocol || typeof value.revision !== 'string' || !value.revision || value.revision.length > 120 ||
        typeof value.restart_required !== 'boolean') throw new Error('生命周期服务的性能配置响应不符合版本契约');
    const options = {};
    const allowed = {};
    for (const [key, values] of Object.entries(performanceChoices)) {
        const choices = value.allowed?.[key];
        const current = value.options?.[key];
        if (!Array.isArray(choices) || !values.includes(current) || !choices.includes(current)) continue;
        options[key] = current;
        allowed[key] = values.filter(candidate => choices.includes(candidate));
    }
    if (!Object.keys(options).length) throw new Error('目标生命周期服务没有提供受支持的性能选项');
    return { revision: value.revision, options, allowed, restart_required: value.restart_required };
}

async function startupOptions(ctx) {
    const snapshot = await performanceSnapshot(ctx, lifecycleTarget(ctx));
    return { target: normalizeComfyBase(ctx.comfyBase), protocol: lifecycleProtocol, ...snapshot };
}

async function setStartupOptions(ctx, { expected_revision: revision, before, changes }) {
    if (typeof revision !== 'string' || !revision.trim() || !before || !changes || typeof before !== 'object' || typeof changes !== 'object' ||
        Array.isArray(before) || Array.isArray(changes)) throw new Error('请先读取当前启动配置，再提供版本和前后参数');
    const names = Object.keys(changes);
    if (!names.length || Object.keys(before).length !== names.length || names.some(name => !Object.hasOwn(before, name) ||
        !Object.hasOwn(performanceChoices, name) || !performanceChoices[name].includes(changes[name]) || before[name] === changes[name])) {
        throw new Error('请在 before 与 changes 中提供一致且有实际变动的性能选项');
    }
    const target = lifecycleTarget(ctx);
    const current = await performanceSnapshot(ctx, target);
    if (current.revision !== revision || names.some(name => current.options[name] !== before[name])) throw new Error('启动配置已变化，请重新读取并确认新的差异');
    if (names.some(name => !current.allowed[name]?.includes(changes[name]))) throw new Error('当前算力不支持请求的性能参数值');
    await lifecycleRequest(ctx, target, { expected_revision: revision, changes });
    const after = await performanceSnapshot(ctx, target).catch(error => {
        throw new Error(`已提交配置，但未完成更新后核验。请重新读取启动配置。${error.message}`);
    });
    if (after.revision === current.revision || names.some(name => after.options[name] !== changes[name])) throw new Error('生命周期服务未确认预期配置，请重新读取启动配置');
    return { target: normalizeComfyBase(ctx.comfyBase), status: after.restart_required ? 'saved_restart_pending' : 'updated', before, changes,
        revision: after.revision, restart_required: after.restart_required };
}

function parameterValue(field, raw) {
    if (typeof raw !== 'string') throw new Error('待测参数的新值须传为字符串');
    if (field.type === 'INT' || field.type === 'FLOAT') {
        const number = Number(raw);
        if (!raw.trim() || !Number.isFinite(number) || field.type === 'INT' && !Number.isSafeInteger(number)) throw new Error(`参数 ${field.name} 需要有效${field.type === 'INT' ? '整数' : '数字'}`);
        return number;
    }
    if (field.type === 'BOOLEAN') {
        if (!/^(true|false)$/i.test(raw)) throw new Error(`参数 ${field.name} 需要 true 或 false`);
        return raw.toLowerCase() === 'true';
    }
    return raw;
}

async function benchmarkPlan(ctx, { variant_ops: operations }) {
    if (!Array.isArray(operations) || !operations.length || operations.length > 12) throw new Error('每组对照请提供 1–12 个参数变更');
    const graph = ctx.session?.graph || {};
    const variant = structuredClone(graph);
    const info = await getObjectInfo(ctx.comfyBase);
    if (!Object.keys(info).length) throw new Error('当前算力没有返回节点定义，无法确认参数是否可用');
    const changes = [];
    const seen = new Set();
    for (const { node_id: id, input, value } of operations) {
        const node = Object.hasOwn(variant, id) ? variant[id] : null;
        const field = node && getNodeSpec(info, node.class_type)?.inputs.find(item => item.name === input);
        const key = JSON.stringify([id, input]);
        const before = node?.inputs?.[input];
        if (!field?.isWidget || isLinkValue(before) || seen.has(key)) throw new Error(`请提供可编辑且未接线的参数 #${id}.${input}，每个参数只改一次`);
        if (/^(?:noise_)?seed$/i.test(input)) throw new Error('对照试验需要使用相同种子');
        const after = parameterValue(field, value);
        seen.add(key);
        node.inputs = { ...node.inputs, [input]: after };
        if (!isDeepStrictEqual(before, after)) changes.push({ node_id: id, input, before: before ?? null, after });
    }
    if (!changes.length) throw new Error('对照方案没有产生参数变化');
    const issues = validateGraph(variant, info);
    const inputs = Object.entries(graph).flatMap(([id, node]) => Object.entries(node?.inputs || {}).filter(([name]) => /^(?:noise_)?seed$/i.test(name)).map(([input, value]) => ({ node_id: id, input, value })));
    return { target: normalizeComfyBase(ctx.comfyBase), changes, seed_inputs: inputs, issues: issues.slice(0, 20),
        valid: !issues.some(issue => issue.level === 'error'), workflow_edit_ops: changes.map(change => ({ op: 'set_input', id: change.node_id, name: change.input, value: String(change.after) })),
        note: '先在同一算力跑现有基线，再以同样素材、输出范围和种子验证这一组候选参数。预热条件保持一致，比较推理时间和出图质量。' };
}

async function readRunTiming(target, run, signal) {
    const stored = run.generationDurationMs;
    const source = run.generationDurationSource;
    if (Number.isFinite(stored) && stored > 0 && (source === 'comfy-history' || source === 'comfy-observed')) return { duration: stored, source };
    const promptId = run.promptId;
    if (!promptId) return null;
    const response = await fetchUpstream(`${target}/history/${encodeURIComponent(promptId)}`, { signal }, { timeoutMs: 8000, maxBytes: 16 * 1024 ** 2 });
    if (!response.ok) {
        await response.body?.cancel();
        return null;
    }
    const history = await response.json();
    const duration = extractExecutionDurationMs(history?.[promptId]);
    return duration > 0 ? { duration, source: 'comfy-history' } : null;
}

function graphDifferences(baseline, variant) {
    const differences = [];
    for (const id of new Set([...Object.keys(baseline), ...Object.keys(variant)])) {
        const before = baseline[id];
        const after = variant[id];
        if (before?.class_type !== after?.class_type) {
            differences.push({ node_id: id, before_class: before?.class_type ?? null, after_class: after?.class_type ?? null });
            continue;
        }
        for (const input of new Set([...Object.keys(before?.inputs || {}), ...Object.keys(after?.inputs || {})])) {
            const prior = before?.inputs?.[input];
            const next = after?.inputs?.[input];
            if (!isDeepStrictEqual(prior, next)) differences.push({ node_id: id, input, before: prior ?? null, after: next ?? null });
        }
    }
    return differences;
}

async function benchmarkCompare(ctx, { baseline_run_id: baselineId, variant_run_id: variantId }) {
    if (baselineId === variantId) throw new Error('请提供不同的基线和候选运行 ID');
    const runs = await ctx.ws.listRuns(ctx.uid, { limit: 400 });
    const baseline = runs.find(run => run.id === baselineId && run.ok);
    const variant = runs.find(run => run.id === variantId && run.ok);
    const target = normalizeComfyBase(ctx.comfyBase);
    if (!baseline?.comfyUrl || !variant?.comfyUrl || [baseline, variant].some(run => normalizeComfyBase(run.comfyUrl) !== target)) {
        throw new Error('需要当前账号在当前算力上两次成功的运行记录');
    }
    const [baseGraph, variantGraph, baseTime, variantTime] = await Promise.all([
        ctx.ws.getRunGraph(ctx.uid, baselineId), ctx.ws.getRunGraph(ctx.uid, variantId),
        readRunTiming(target, baseline, ctx.signal).catch(() => null), readRunTiming(target, variant, ctx.signal).catch(() => null),
    ]);
    ctx.signal?.throwIfAborted();
    const differences = baseGraph && variantGraph ? graphDifferences(baseGraph, variantGraph) : null;
    const comparable = Boolean(baseTime && variantTime);
    const result = (run, time) => {
        const telemetry = run.benchmarkTelemetry || {};
        return { run_id: run.id, execution_ms: time?.duration ?? null, execution_source: time?.source ?? null,
            end_to_end_ms: run.durationMs, output_ids: run.outputIds || [], queue_wait_ms: telemetry.queueWaitMs ?? null,
            queue_wait_source: telemetry.queueWaitSource ?? null, download_ms: telemetry.downloadMs ?? null,
            device_peak_vram_used_bytes: telemetry.devicePeakVramUsedBytes ?? null, device_vram_total_bytes: telemetry.deviceVramTotalBytes ?? null,
            device_vram_samples: telemetry.deviceVramSamples ?? null };
    };
    return { target, baseline: result(baseline, baseTime), variant: result(variant, variantTime),
        execution_saving_pct: comparable ? Math.round((baseTime.duration - variantTime.duration) * 10_000 / baseTime.duration) / 100 : null,
        graph_changes: differences?.slice(0, 20) ?? null, graph_change_count: differences?.length ?? null,
        vram_scope: 'ComfyUI 执行窗口内的设备级采样观测，可能包括同设备的其他占用。',
        note: comparable ? '推理时间来自 ComfyUI 的执行记录或执行事件。请根据图变化、缓存和结果质量判断是否采用。' : '缺少一组或两组 ComfyUI 推理时间，端到端时间包含排队和下载，不能据此判断推理加速。' };
}

const implementations = {
    comfy_target_capabilities: targetCapabilities,
    comfy_resolve_dependencies: resolveDependencies,
    comfy_model_download: downloadModel,
    comfy_search_catalog_models: searchCatalogModels,
    comfy_install_catalog_model: installCatalogModel,
    comfy_install_node: installNode,
    comfy_restart: restartComfy,
    comfy_startup_options: startupOptions,
    comfy_set_startup_options: setStartupOptions,
    workflow_benchmark_plan: benchmarkPlan,
    workflow_benchmark_compare: benchmarkCompare,
};

export async function executeComfyWorkshopTool(ctx, name, args = {}) {
    if (!Object.hasOwn(implementations, name)) throw new Error('未知的节点工坊管理工具');
    ctx.signal?.throwIfAborted();
    return implementations[name](ctx, args);
}
