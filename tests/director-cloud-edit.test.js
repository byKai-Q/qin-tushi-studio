import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStudioServer } from '../server.mjs';
import { studioApi } from '../public/js/api.js';
import { StudioQueueEngine } from '../public/js/queue-engine.js';
import { createDefaultConfig, store } from '../public/js/state.js';
import { createDefaultCloudConfig } from '../public/js/core/cloud-presets.js';
import { CUSTOM_MEDIA_PROTOCOL } from '../public/js/core/cloud-media-inputs.js';
import {
    cloudEditCapability,
    cloudEditProblem,
    cloudEditSize,
    compileCloudEditPrompt,
    listCloudEditProfiles,
    planCloudEdit,
    planCloudEditImages,
    resolveCloudEditProfile,
} from '../public/js/core/director-cloud-edit.js';

// 以下图片只在内容上互不相同，用来在请求体里区分「底图 / 标注示意图 / 参考图」。
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const marked = tag => `data:image/png;base64,${Buffer.concat([png, Buffer.from(tag)]).toString('base64')}`;
const BASE = marked('BASE-MARK-0001');
const OVERLAY = marked('OVERLAY-MARK-0002');
const REF_A = marked('REFERENCE-A-0003');
const REF_B = marked('REFERENCE-B-0004');

const customProfile = (images, maxImages) => ({
    id: `custom_${images}_${maxImages}`, name: `自定义 ${images}`, protocol: CUSTOM_MEDIA_PROTOCOL,
    baseUrl: 'https://custom.example.test', model: 'x', apiKey: '',
    protocolConfig: { references: { images, maxImages } },
});

function configWith(imageProfiles, director = {}) {
    const base = createDefaultConfig();
    return { ...base, director: { ...base.director, ...director }, cloud: { ...createDefaultCloudConfig(), imageProfiles } };
}

test('只列出能带图改图的云端档案，并说明不可用原因', () => {
    const defaults = createDefaultCloudConfig().imageProfiles;
    const config = configWith([
        ...defaults,
        customProfile('data_url', 3),
        customProfile('url', 3),
        customProfile('none', 0),
        { id: 'weird', protocol: 'some_future_protocol', baseUrl: 'https://x.test', model: 'm', apiKey: 'k' },
    ]);
    const ids = listCloudEditProfiles(config).map(entry => entry.profile.id);
    assert.deepEqual(ids, ['cimg_relay_default', 'cimg_chat_relay', 'cimg_ark_seedream', 'custom_data_url_3']);
    assert.equal(cloudEditCapability(defaults.find(p => p.id === 'cimg_mupixart_sd55')).ok, false);
    assert.match(cloudEditCapability(customProfile('url', 3)).reason, /公网图片链接/);
    assert.match(cloudEditCapability(customProfile('none', 0)).reason, /没有声明参考图支持/);
    assert.equal(cloudEditCapability(customProfile('data_url', 20)).maxImages, 8);
    // 未填 Key 的默认模板能列出，但标明问题，不会被当成可用档案
    const entry = listCloudEditProfiles(config)[0];
    assert.equal(entry.problem, '尚未填写 API Key');
    assert.equal(cloudEditProblem({ ...entry.profile, apiKey: 'k' }), '');
    assert.match(cloudEditProblem({ ...entry.profile, apiKey: 'k', baseUrl: '' }), /Base URL/);
    // 异步任务协议的单图字段只能带一张图
    assert.equal(cloudEditCapability({ protocol: 'async_image_task', refField: 'image' }).maxImages, 1);
    assert.equal(cloudEditCapability({ protocol: 'async_image_task', refField: 'image_urls' }).maxImages, 4);
});

test('没有可用档案时选择结果为空；失效的选择回退到已配置完整的档案', () => {
    assert.equal(resolveCloudEditProfile(configWith([customProfile('url', 2)]), 'custom_url_2'), null);
    assert.equal(resolveCloudEditProfile(configWith([]), ''), null);
    const defaults = createDefaultCloudConfig().imageProfiles.map(p => ({ ...p }));
    defaults[1].apiKey = 'k';
    const config = configWith(defaults);
    assert.equal(resolveCloudEditProfile(config, 'cimg_ark_seedream').profile.id, 'cimg_ark_seedream');
    assert.equal(resolveCloudEditProfile(config, 'deleted_profile').profile.id, 'cimg_chat_relay');
});

test('请求图序：底图永远第一张，示意图与参考图受档案上限约束', () => {
    const plan = planCloudEditImages({ references: [{}, {}, {}], attachOverlay: true, maxImages: 3 });
    assert.deepEqual(plan.slots.map(slot => slot.role), ['base', 'overlay', 'reference']);
    assert.deepEqual(plan.dropped, [3, 4]); // @图3、@图4 本次未发送
    assert.deepEqual(planCloudEditImages({ references: [{}], attachOverlay: true, maxImages: 1 }).slots, [{ role: 'base' }]);
});

test('批注编译成中文改图指令，@图N 换成请求里的真实图序', () => {
    const annotations = [
        { id: 'a1', index: 1, kind: 'box', x: 0.1, y: 0.1, w: 0.3, h: 0.3, comment: '把外套换成 @图2 的款式' },
        { id: 'a2', index: 2, kind: 'box', x: 0.6, y: 0.5, w: 0.2, h: 0.2, comment: '' },
    ];
    const plan = planCloudEdit({
        baseDataUrl: BASE, baseWidth: 1536, baseHeight: 1024, overlayDataUrl: OVERLAY,
        references: [{ dataUrl: REF_A, role: '服装参考', note: '深蓝色西装外套' }, { dataUrl: REF_B }],
        annotations, globalNote: '整体光线更暖，参考 @图3', capability: { ok: true, maxImages: 3 }, attachOverlay: true,
        budgetWidth: 1024, budgetHeight: 1024,
    });
    assert.deepEqual(plan.referenceDataUrls, [BASE, OVERLAY, REF_A]);
    assert.deepEqual(plan.dropped, [3]);
    assert.match(plan.prompt, /请编辑第1张图/);
    assert.match(plan.prompt, /区域 #1.*把外套换成 第3张图 的款式/);
    assert.match(plan.prompt, /区域 #2.*自然优化该区域/);
    assert.match(plan.prompt, /参考图3（本次未发送）/);
    assert.match(plan.prompt, /第2张图是带彩色编号圈选标记的位置示意图/);
    assert.match(plan.prompt, /第3张图作为服装参考：深蓝色西装外套/);
    // 画幅比例随底图（3:2），像素量参考生图页设定
    assert.equal(plan.width / plan.height > 1.4 && plan.width / plan.height < 1.6, true);
    assert.equal(plan.width % 64, 0);
    assert.equal(plan.height % 64, 0);
    // 手动改过的指令优先，但 @图N 仍会翻译
    const manual = planCloudEdit({
        baseDataUrl: BASE, baseWidth: 512, baseHeight: 512, references: [{ dataUrl: REF_A }], manualPrompt: '换成 @图2 的发型',
        capability: { ok: true, maxImages: 4 },
    });
    assert.equal(manual.prompt, '换成 第2张图 的发型');
    assert.deepEqual(cloudEditSize(1024, 1024, 1024, 1024), { width: 1024, height: 1024 });
    assert.match(compileCloudEditPrompt({}), /提升画面细节与质感/);
});

test('不能改图的档案、缺底图都会被拒绝，不会生成请求', () => {
    const base = { baseDataUrl: BASE, baseWidth: 512, baseHeight: 512 };
    assert.throws(() => planCloudEdit({ ...base, capability: { ok: false, reason: '只接收公网图片链接' } }), /只接收公网图片链接/);
    assert.throws(() => planCloudEdit({ baseDataUrl: '', capability: { ok: true, maxImages: 1 } }), /缺少干净底图/);
});

test('精修引擎默认本地 ComfyUI，选择按账号保存并能随配置还原', async t => {
    const defaults = createDefaultConfig().director;
    assert.equal(defaults.refineEngine, 'comfyui');
    assert.equal(defaults.cloudEditProfileId, '');
    assert.equal(defaults.cloudAttachOverlay, false);

    const originalAuth = store.auth;
    const originalConfig = store.config;
    const originalSaveChain = store._saveChain;
    t.after(() => { store.auth = originalAuth; store.config = originalConfig; store._saveChain = originalSaveChain; });
    store.auth = { ...originalAuth, user: { userId: 'workspace_a' } };
    store.config = createDefaultConfig();
    const saved = [];
    t.mock.method(studioApi, 'saveConfig', async (config, workspaceId) => { saved.push({ workspaceId, director: structuredClone(config.director) }); return {}; });

    store.updateConfig(c => { c.director.refineEngine = 'cloud'; c.director.cloudEditProfileId = 'cimg_ark_seedream'; }, { immediate: true });
    await store.flushConfigSave();
    assert.equal(saved.at(-1).workspaceId, 'workspace_a');
    assert.equal(saved.at(-1).director.refineEngine, 'cloud');
    assert.equal(saved.at(-1).director.cloudEditProfileId, 'cimg_ark_seedream');

    // 重新登录该账号：保存的选择还原；没有这些字段的旧配置补上默认值（本地 ComfyUI）
    const stored = { workspace_a: structuredClone(saved.at(-1)), workspace_b: { director: { uiMode: 'classic' } } };
    t.mock.method(studioApi, 'getConfig', async () => ({ config: { director: stored[store.auth.user.userId].director } }));
    t.mock.method(studioApi, 'getGallery', async () => ({ items: [], disk: {} }));
    for (const method of ['getHealth', 'listRpPresets', 'listRpCharacters', 'listThemes']) t.mock.method(studioApi, method, async () => null);
    await store.loadUserWorkspaceData();
    assert.equal(store.config.director.refineEngine, 'cloud');
    assert.equal(store.config.director.cloudEditProfileId, 'cimg_ark_seedream');
    store.auth = { ...store.auth, user: { userId: 'workspace_b' } };
    await store.loadUserWorkspaceData();
    assert.equal(store.config.director.refineEngine, 'comfyui');
    assert.equal(store.config.director.uiMode, 'classic');
});

// ---------------------------------------------------------------------------
// 与真实 studio 服务端联调（上游是本机 mock，不产生任何真实付费调用）
// ---------------------------------------------------------------------------
async function setup(t, handler) {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-director-cloud-'));
    const requests = [];
    const provider = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const record = { url: req.url, headers: req.headers, body: Buffer.concat(chunks) };
        requests.push(record);
        handler(record, res);
    });
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const providerOrigin = `http://127.0.0.1:${provider.address().port}`;
    const studio = createStudioServer({ dataDir, upstreamOrigins: [providerOrigin] });
    studio.listen(0, '127.0.0.1');
    await once(studio, 'listening');
    const studioOrigin = `http://127.0.0.1:${studio.address().port}`;

    const originalAuth = store.auth;
    const originalConfig = store.config;
    t.after(async () => {
        store.auth = originalAuth;
        store.config = originalConfig;
        for (const server of [studio, provider]) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
        await fs.rm(dataDir, { recursive: true, force: true });
    });
    await studio.studioReady;
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (url, options) => realFetch(String(url).startsWith('/') ? new URL(url, studioOrigin) : url, options));
    t.mock.method(store, 'prependGalleryItem', () => {});
    store.auth = { ...originalAuth, user: { userId: 'local_owner' } };
    return { providerOrigin, studioOrigin, requests };
}

const imageOk = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
};

function useProfiles(providerOrigin, director = {}) {
    const defaults = createDefaultCloudConfig().imageProfiles.map(p => ({ ...p }));
    const edits = { ...defaults[0], id: 'edit_multipart', name: '测试改图', baseUrl: `${providerOrigin}/v1`, model: 'test-edit', apiKey: 'mock-key' };
    const json = { ...defaults[2], id: 'edit_json', name: '测试 JSON 改图', baseUrl: `${providerOrigin}/v1`, model: 'test-json', apiKey: 'mock-key' };
    store.config = configWith([edits, json, defaults[3]], { uiMode: 'classic', refineEngine: 'cloud', cloudEditProfileId: 'edit_multipart', ...director });
    return { edits, json };
}

async function settle(queue, task) {
    for (let i = 0; i < 400 && ['queued', 'running'].includes(task.status); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(!['queued', 'running'].includes(task.status), '任务应在超时前结束');
    assert.ok(queue);
}

const countOf = (buffer, text) => buffer.toString('latin1').split(text).length - 1;

test('云端改图：multipart 请求带底图、示意图、参考图和中文指令，成品回填并保存到素材库', { timeout: 20_000 }, async t => {
    const env = await setup(t, imageOk);
    useProfiles(env.providerOrigin);
    const queue = new StudioQueueEngine();
    const plan = planCloudEdit({
        baseDataUrl: BASE, baseWidth: 1024, baseHeight: 1024, overlayDataUrl: OVERLAY, references: [{ dataUrl: REF_A, note: '参考发型' }],
        annotations: [{ id: 'a1', index: 1, kind: 'box', x: 0.2, y: 0.2, w: 0.3, h: 0.3, comment: '换成 @图2 的发型' }],
        capability: cloudEditCapability(store.config.cloud.imageProfiles[0]), attachOverlay: true, budgetWidth: 1024, budgetHeight: 1024,
    });
    let completed = null;
    const task = queue.enqueueDirectorEdit({
        engine: 'cloud_api', compiledPrompt: plan.prompt, cloudImageProfileId: 'edit_multipart', cloudRefDataUrls: plan.referenceDataUrls,
        width: plan.width, height: plan.height, baseDataUrl: BASE, baseWidth: 1024, baseHeight: 1024, onComplete: item => { completed = item; },
    });
    assert.equal(task.engine, 'cloud_api');
    assert.equal(task.title, '局部精修 · 云端改图');
    await settle(queue, task);
    assert.equal(task.status, 'done', task.error);

    const request = env.requests.find(item => item.url === '/v1/images/edits');
    assert.ok(request, '应走 /images/edits');
    assert.match(request.headers['content-type'], /^multipart\/form-data/);
    assert.equal(request.headers.authorization, 'Bearer mock-key');
    // 3 张图都按顺序上传：底图、示意图、参考图
    assert.equal(countOf(request.body, 'name="image[]"'), 3);
    const body = request.body.toString('latin1');
    const at = tag => body.indexOf(tag);
    assert.ok(at('BASE-MARK-0001') > 0 && at('BASE-MARK-0001') < at('OVERLAY-MARK-0002') && at('OVERLAY-MARK-0002') < at('REFERENCE-A-0003'));
    assert.match(request.body.toString('utf8'), /请编辑第1张图/);
    assert.match(request.body.toString('utf8'), /换成 第3张图 的发型/);
    assert.match(body, /name="model"\r\n\r\ntest-edit/);

    // 成品回填：与本地管线一致，进入任务结果、带导演精修标签，并真的写进了素材库
    assert.equal(completed?.id, task.resultItem.id);
    assert.equal(completed.engine, 'cloud_api');
    assert.ok(completed.tags.includes('导演精修') && completed.tags.includes('云端改图'));
    assert.match(completed.url, /^\/media\/local_owner\//);
    const gallery = await (await fetch(`${env.studioOrigin}/api/studio/gallery`, { headers: { 'X-Studio-Workspace': 'local_owner' } })).json();
    assert.ok(gallery.items.some(item => item.id === completed.id && item.tags.includes('云端改图')));
    // 云端任务不碰本地 ComfyUI：没有任何发往 ComfyUI 的请求，也不会同步本地地址
    assert.equal(env.requests.every(item => item.url.startsWith('/v1/')), true);
});

test('云端改图：JSON 档案把底图放进 image 字段，只带一张图', { timeout: 20_000 }, async t => {
    const env = await setup(t, imageOk);
    useProfiles(env.providerOrigin, { cloudEditProfileId: 'edit_json' });
    const queue = new StudioQueueEngine();
    const task = queue.enqueueDirectorEdit({
        engine: 'cloud_api', compiledPrompt: '把背景换成夜景', cloudImageProfileId: 'edit_json', cloudRefDataUrls: [BASE],
        width: 1024, height: 1024, baseDataUrl: BASE, baseWidth: 1024, baseHeight: 1024,
    });
    await settle(queue, task);
    assert.equal(task.status, 'done', task.error);
    const request = env.requests.find(item => item.url === '/v1/images/generations');
    assert.ok(request);
    const payload = JSON.parse(request.body.toString('utf8'));
    assert.equal(payload.model, 'test-json');
    assert.equal(payload.prompt, '把背景换成夜景');
    const image = Array.isArray(payload.image) ? payload.image : [payload.image];
    assert.equal(image.length, 1);
    assert.equal(Buffer.from(String(image[0]).replace(/^data:[^,]*,/, ''), 'base64').toString('latin1').includes('BASE-MARK-0001'), true);
});

test('云端改图失败：任务报错、不触发完成回调、不污染版本，也不影响随后的本地任务', { timeout: 20_000 }, async t => {
    const env = await setup(t, (_req, res) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: '上游模型繁忙 key=mock-key' } }));
    });
    useProfiles(env.providerOrigin);
    const queue = new StudioQueueEngine();
    let completions = 0;
    let failure = '';
    const task = queue.enqueueDirectorEdit({
        engine: 'cloud_api', compiledPrompt: '换发色', cloudImageProfileId: 'edit_multipart', cloudRefDataUrls: [BASE],
        width: 1024, height: 1024, baseDataUrl: BASE, baseWidth: 1024, baseHeight: 1024,
        onComplete: () => { completions++; }, onError: err => { failure = err.message; },
    });
    await settle(queue, task);
    assert.equal(task.status, 'error');
    assert.equal(completions, 0);
    assert.equal(task.resultItem, null);
    assert.ok(failure.length > 0);
    assert.doesNotMatch(task.error, /mock-key/, '错误信息里的密钥必须脱敏');
    const gallery = await (await fetch(`${env.studioOrigin}/api/studio/gallery`, { headers: { 'X-Studio-Workspace': 'local_owner' } })).json();
    assert.equal(gallery.items.length, 0);

    // 本地管线不受影响：本地导演任务照常进入本地执行分支（这里替换为桩，只验证调度路径）
    const local = t.mock.method(queue, '_executeDirectorTask', async () => ({ id: 'local_item', mediaType: 'image', width: 8, height: 8 }));
    const localTask = queue.enqueueDirectorEdit({ compiledPrompt: 'local', pipelineMode: 'h3_fast', baseDataUrl: BASE });
    await settle(queue, localTask);
    assert.equal(localTask.status, 'done');
    assert.equal(localTask.engine, 'director-comfyui');
    assert.equal(local.mock.callCount(), 1);
});

test('云端档案被删除或不可用时给出明确提示，且不向任何上游发请求', { timeout: 20_000 }, async t => {
    const env = await setup(t, imageOk);
    const { edits } = useProfiles(env.providerOrigin);
    const queue = new StudioQueueEngine();
    const submit = id => queue.enqueueDirectorEdit({
        engine: 'cloud_api', compiledPrompt: 'x', cloudImageProfileId: id, cloudRefDataUrls: [BASE],
        width: 512, height: 512, baseDataUrl: BASE, baseWidth: 512, baseHeight: 512,
    });
    const missing = submit('deleted_profile');
    await settle(queue, missing);
    assert.equal(missing.status, 'error');
    assert.match(missing.error, /档案已不存在/);

    const mupixart = submit('cimg_mupixart_sd55');
    await settle(queue, mupixart);
    assert.equal(mupixart.status, 'error');
    assert.match(mupixart.error, /暂不可用.*公网图片链接/);

    store.config.cloud.imageProfiles[0] = { ...edits, apiKey: '' };
    const noKey = submit('edit_multipart');
    await settle(queue, noKey);
    assert.match(noKey.error, /尚未填写 API Key/);
    assert.equal(env.requests.length, 0);
});

test('云端改图沿用云端任务的串行调度与取消规则', { timeout: 20_000 }, async t => {
    const env = await setup(t, (_req, res) => setTimeout(() => imageOk(_req, res), 150));
    useProfiles(env.providerOrigin);
    const queue = new StudioQueueEngine();
    const submit = () => queue.enqueueDirectorEdit({
        engine: 'cloud_api', compiledPrompt: 'x', cloudImageProfileId: 'edit_multipart', cloudRefDataUrls: [BASE],
        width: 512, height: 512, baseDataUrl: BASE, baseWidth: 512, baseHeight: 512,
    });
    const first = submit();
    const second = submit();
    assert.deepEqual([first.status, second.status], ['running', 'queued']); // 默认不并行
    queue.cancelTask(first.id);
    await settle(queue, first);
    assert.equal(first.status, 'cancelled');
    assert.equal(first.stageText, '已手动停止');
    await settle(queue, second);
    assert.equal(second.status, 'done', second.error);
});
