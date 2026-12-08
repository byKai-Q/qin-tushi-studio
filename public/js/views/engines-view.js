/**
 * 视图：连接与引擎中心（Engines & Connections）
 * 四大清爽子页：
 * 1. AI 大语言模型 API（多档案管理、OpenAI 兼容 / Gemini 原生、/models 拉取、玩家人设 {{user}}）
 * 2. ComfyUI 算力与超时（图/视频/导演三端地址、书签、GPU 显存监测、独立超时）
 * 3. NovelAI 旗舰引擎（V5/V4.5/V4/V3、Anlas 查验、Opus 保护）
 * 4. 视觉导演、多账号与迁移（AI 审片视觉 API、多账号隔离入口、局域网地址、STLP 迁移）
 */

import {
    NOVELAI_MODELS,
    NOVELAI_SAMPLERS,
    NOVELAI_NOISE_SCHEDULES,
    NOVELAI_UC_PRESETS,
    isNovelAiV3Model,
} from '../core/novelai-client.js';
import {
    CLOUD_IMAGE_PROTOCOLS,
    CLOUD_VIDEO_PROTOCOLS,
    CLOUD_IMAGE_TEMPLATES,
    CLOUD_VIDEO_TEMPLATES,
    MUPIXART_SD55_PROTOCOL,
    MUPIXART_SD55_BASE_URL,
    MUPIXART_SD55_RESOLUTIONS,
    parseMupixartReferenceUrls,
} from '../core/cloud-presets.js';
import { CUSTOM_MEDIA_PROTOCOL as CUSTOM_CLOUD_PROTOCOL } from '../core/cloud-media-inputs.js';
import { CLOUD_MEDIA_PROTOCOL_CONVERSION_PROMPT } from '../core/cloud-channel-format.js';
import { formatDurationHint } from '../core/comfy-client.js';
import { store } from '../state.js';
import { studioApi } from '../api.js';
import { novelAiClient, queueEngine, syncClientUrls } from '../queue-engine.js';
import { escapeHtml, formatBytes, formatTimeAgo, copyTextToClipboard, downloadTextFile } from '../canvas-utils.js';
import { icon } from '../icons.js';
import { showToast, bindDatalistDropdown, renderDatalistOptions } from '../ui-kit.js';
import { removeAfterExit } from '../motion.js';
import { renderAgentSettingsHtml, bindAgentSettings } from './agent-settings.js';
import { renderComfyPrivatePanel, bindComfyPrivatePanel } from './comfy-private-panel.js';
import { loadLlmModelCatalog, saveLlmModelCatalog } from '../model-picker.js';

let activeSubTab = 'llm'; // 'llm' | 'agent' | 'cloud' | 'comfy' | 'novelai' | 'director_lan'
let naiStatusCache = null;
let directorModelCatalog = null;
const cloudRecoveries = new Map();
const recoveryTaskPhaseLabels = { accepted: '已受理', result_ready: '成图待取', saved: '已入库', failed: '生成失败' };
const cloudMediaKindLabels = { image: '生图', video: '视频' };

async function waitForCloudProfileSave(workspaceId) {
    try { await store.flushConfigSave(); }
    catch { throw new Error('云端档案保存失败，请检查工作室连接后重试。'); }
    if (store.auth.user?.userId !== workspaceId) throw new Error('工作区已切换，请在当前工作区重新操作。');
}

function cloudProtocolOptions(protocols, current) {
    const choices = protocols.filter(protocol => protocol.id !== CUSTOM_CLOUD_PROTOCOL);
    if (current?.protocol === CUSTOM_CLOUD_PROTOCOL) choices.push({ id: CUSTOM_CLOUD_PROTOCOL, label: '通用渠道协议（JSON）' });
    return choices;
}

function openCloudProtocolDialog(title, body) {
    const previous = document.getElementById('cloud_protocol_dialog');
    previous?.close();
    previous?.remove();
    const dialog = document.createElement('dialog');
    dialog.id = 'cloud_protocol_dialog';
    dialog.className = 'qin-cloud-protocol-dialog';
    dialog.setAttribute('aria-labelledby', 'cloud_protocol_dialog_title');
    dialog.innerHTML = `<header class="qin-modal-header">
        <h3 id="cloud_protocol_dialog_title">${escapeHtml(title)}</h3>
        <button type="button" class="qin-icon-btn" data-cloud-close aria-label="关闭">${icon('x', 15)}</button>
    </header>${body}`;
    dialog.querySelector('[data-cloud-close]').addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => removeAfterExit(dialog), { once: true });
    document.body.append(dialog);
    dialog.showModal();
    return dialog;
}

function openCloudProtocolImport(workspaceId) {
    const dialog = openCloudProtocolDialog('导入渠道协议', `
        <form class="qin-cloud-protocol-form">
            <label class="qin-field"><span>配置文件（JSON）</span><input type="file" name="file" accept=".json,application/json" /></label>
            <label class="qin-field"><span>协议内容或配置链接</span>
                <textarea class="qin-textarea mono" name="source" rows="6" placeholder="粘贴协议 JSON 或 qin-cloud-media://import#… 配置链接" required></textarea>
            </label>
            <div class="qin-box qin-cloud-protocol-form" data-protocol-preview hidden>
                <strong data-protocol-summary></strong>
                <p class="qin-meta-dim mono" data-protocol-base></p>
                <label class="qin-field" data-protocol-key><span>API Key（可稍后填写）</span>
                    <input type="password" class="qin-input mono" name="apiKey" autocomplete="new-password" />
                </label>
            </div>
            <p class="qin-meta-dim" role="status"></p>
            <div class="qin-btn-group"><button type="submit" class="qin-btn qin-btn-primary">检查协议</button></div>
        </form>`);
    const form = dialog.querySelector('form');
    const preview = form.querySelector('[data-protocol-preview]');
    const action = form.querySelector('[type="submit"]');
    const status = form.querySelector('[role="status"]');
    const controller = new AbortController();
    let draft;
    let saving = false;
    function resetDraft() {
        draft = null;
        preview.hidden = true;
        form.elements.apiKey.value = '';
        action.textContent = '检查协议';
        status.textContent = '';
    }
    dialog.addEventListener('close', () => controller.abort(), { once: true });
    dialog.addEventListener('cancel', event => { if (saving) event.preventDefault(); });
    form.elements.source.addEventListener('input', resetDraft);
    form.elements.file.addEventListener('change', async () => {
        const file = form.elements.file.files[0];
        if (!file) return;
        resetDraft();
        try { form.elements.source.value = await file.text(); }
        catch { status.textContent = '无法读取这个配置文件，请重新选择或粘贴内容。'; }
    });
    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (action.disabled || store.auth.user?.userId !== workspaceId) return;
        if (draft) {
            saving = true;
            dialog.querySelector('[data-cloud-close]').disabled = true;
        }
        action.disabled = form.elements.source.disabled = form.elements.file.disabled = true;
        try {
            if (!draft) {
                status.textContent = '正在检查协议…';
                const { profile, kind } = await studioApi.importCloudProtocol(form.elements.source.value.trim(), { workspaceId, signal: controller.signal });
                if (!profile || !cloudMediaKindLabels[kind]) throw new Error('导入未返回可用的渠道档案。');
                const id = profile.id || `cloud_${kind}_${crypto.randomUUID?.() || Date.now()}`;
                draft = { profile, kind, id };
                preview.querySelector('[data-protocol-summary]').textContent = `${cloudMediaKindLabels[kind]} · ${profile.name || '未命名档案'}`;
                preview.querySelector('[data-protocol-base]').textContent = [profile.baseUrl, profile.model].filter(Boolean).join(' · ');
                preview.querySelector('[data-protocol-key]').hidden = profile.protocolConfig?.auth?.type === 'none';
                preview.hidden = false;
                action.textContent = '保存档案';
                status.textContent = '协议检查通过。保存后可选用此档案。';
                return;
            }
            status.textContent = '正在保存档案…';
            const { profile, kind, id } = draft;
            const savedProfile = { ...profile, id, apiKey: form.elements.apiKey.value.trim() };
            store.updateConfig(c => {
                const list = c.cloud[`${kind}Profiles`];
                const index = list.findIndex(item => item.id === id);
                if (index < 0) list.push(savedProfile);
                else list[index] = savedProfile;
                c.cloud[kind === 'image' ? 'activeImageProfileId' : 'activeVideoProfileId'] = id;
            }, { immediate: true });
            await waitForCloudProfileSave(workspaceId);
            dialog.close();
            showToast(`已保存${cloudMediaKindLabels[kind]}档案「${profile.name}」`, 'success');
            requestAnimationFrame(() => document.getElementById(kind === 'image' ? 'cimg_profile_select' : 'cvid_profile_select')?.scrollIntoView({ block: 'nearest' }));
        } catch (err) {
            if (err?.name !== 'AbortError') status.textContent = err?.message || '协议处理失败。';
        } finally {
            saving = false;
            dialog.querySelector('[data-cloud-close]').disabled = false;
            action.disabled = form.elements.source.disabled = form.elements.file.disabled = false;
        }
    });
}

async function openCloudProtocolExport(profile, kind, workspaceId) {
    if (!profile) return;
    const { apiKey: _localKey, referenceUrlsText: _localReferences, ...portableProfile } = profile;
    const { config, url } = await studioApi.exportCloudProtocol(portableProfile, kind, { workspaceId });
    if (store.auth.user?.userId !== workspaceId) return;
    const json = typeof config === 'string' ? config : JSON.stringify(config, null, 2);
    if (!json || !url) throw new Error('工作室未返回可分享的配置。');
    const dialog = openCloudProtocolDialog('导出渠道协议', `
        <div class="qin-cloud-protocol-form">
            <p class="qin-meta-dim">配置 JSON 和链接可分享。使用者在自己的工作室填写 API Key。</p>
            <label class="qin-field"><span>配置链接</span><input type="text" class="qin-input mono" data-cloud-config-url readonly /></label>
            <label class="qin-field"><span>配置 JSON</span><textarea class="qin-textarea mono" data-cloud-config-json rows="7" readonly></textarea></label>
            <div class="qin-btn-group">
                <button type="button" class="qin-btn-xs" data-cloud-copy-url>${icon('copy', 12)} 复制链接</button>
                <button type="button" class="qin-btn-xs" data-cloud-copy-json>${icon('copy', 12)} 复制 JSON</button>
                <button type="button" class="qin-btn-xs" data-cloud-download>${icon('download', 12)} 下载 JSON 文件</button>
            </div>
        </div>`);
    const urlField = dialog.querySelector('[data-cloud-config-url]');
    const jsonField = dialog.querySelector('[data-cloud-config-json]');
    urlField.value = url;
    jsonField.value = json;
    for (const [selector, input, label] of [['[data-cloud-copy-url]', urlField, '配置链接'], ['[data-cloud-copy-json]', jsonField, '配置 JSON']]) {
        dialog.querySelector(selector).addEventListener('click', async () => {
            if (await copyTextToClipboard(input.value)) showToast(`已复制${label}`, 'success');
            else { input.focus(); input.select(); }
        });
    }
    dialog.querySelector('[data-cloud-download]').addEventListener('click', () => downloadTextFile(`qin-${kind}-channel.json`, json));
}

async function copyCloudProtocolPrompt(workspaceId) {
    if (store.auth.user?.userId !== workspaceId) return;
    const prompt = CLOUD_MEDIA_PROTOCOL_CONVERSION_PROMPT;
    if (await copyTextToClipboard(prompt)) {
        showToast('已复制协议转换提示词，可与接口文档一起发给其他 AI。', 'success');
        return;
    }
    const dialog = openCloudProtocolDialog('协议转换提示词', `<label class="qin-field">
        <span>提示词已全选，按 Ctrl+C 复制后与接口文档一起发给其他 AI</span>
        <textarea class="qin-textarea mono" rows="14" readonly></textarea>
    </label>`);
    const field = dialog.querySelector('textarea');
    field.value = prompt;
    field.focus();
    field.select();
}

function renderCloudProtocolEditor(profile, kind) {
    const declaration = profile.protocolConfig ? JSON.stringify(profile.protocolConfig, null, 2) : '';
    return `<details class="qin-box" style="margin-top:10px;" ${declaration ? '' : 'open'}>
        <summary class="qin-param-group-head" style="font-size:12.5px;"><span>${icon('sliders', 13)} 通用渠道协议 JSON</span></summary>
        <form class="qin-cloud-protocol-form" data-cloud-protocol-editor="${kind}" style="margin-top:8px;">
            <label class="qin-field"><span>渠道声明（包括 API 地址、提交与取件方式）</span>
                <textarea class="qin-textarea mono" name="source" rows="9" placeholder="粘贴可导入的通用渠道协议 JSON" required>${escapeHtml(declaration)}</textarea>
            </label>
            <p class="qin-meta-dim" role="status"></p>
            <div class="qin-btn-group"><button type="submit" class="qin-btn-xs">检查并保存声明</button></div>
        </form>
    </details>`;
}

function bindCloudProtocolEditor(root, profile, kind, workspaceId) {
    const form = root.querySelector(`[data-cloud-protocol-editor="${kind}"]`);
    if (!form) return;
    form.addEventListener('submit', async event => {
        event.preventDefault();
        const status = form.querySelector('[role="status"]');
        const button = form.querySelector('[type="submit"]');
        button.disabled = true;
        let clearedKey = false;
        try {
            const imported = await studioApi.importCloudProtocol(form.elements.source.value.trim(), { workspaceId });
            if (imported.kind !== kind || imported.profile?.protocol !== CUSTOM_CLOUD_PROTOCOL) throw new Error(`请填写${cloudMediaKindLabels[kind]}通用协议。`);
            if (store.auth.user?.userId !== workspaceId) return;
            store.updateConfig(c => {
                const current = c.cloud[`${kind}Profiles`].find(item => item.id === profile.id);
                if (!current || current.protocol !== CUSTOM_CLOUD_PROTOCOL) return;
                let sameOrigin = false;
                try { sameOrigin = new URL(current.baseUrl).origin === new URL(imported.profile.baseUrl).origin; }
                catch { /* 无有效原地址时，旧凭据不能沿用。 */ }
                clearedKey = !sameOrigin && Boolean(current.apiKey);
                const apiKey = sameOrigin ? current.apiKey : '';
                Object.assign(current, imported.profile, { id: profile.id, apiKey });
            }, { immediate: true });
            await waitForCloudProfileSave(workspaceId);
            showToast(clearedKey ? '渠道协议已保存。API 地址已更换来源，旧 Key 已清空。' : '渠道协议已保存', 'success');
        } catch (err) {
            const message = err?.message || '协议保存失败。';
            if (status.isConnected) status.textContent = message;
            else showToast(message, 'error');
        } finally { button.disabled = false; }
    });
}

function setCloudProfileField(profile, key, value) {
    if (profile.protocol === CUSTOM_CLOUD_PROTOCOL && profile.protocolConfig) {
        if (key === 'name') value ||= profile.protocolConfig.name;
        if (key === 'name' || key === 'model') {
            if (value) profile.protocolConfig[key] = value;
            else delete profile.protocolConfig[key];
        }
    }
    profile[key] = value;
}

function supportsCloudRecovery(profile) {
    return profile?.protocol === MUPIXART_SD55_PROTOCOL || (profile?.protocol === CUSTOM_CLOUD_PROTOCOL && Boolean(profile.protocolConfig?.poll));
}

function renderCloudRecovery(profile, kind) {
    const mupixart = profile.protocol === MUPIXART_SD55_PROTOCOL;
    const prefix = mupixart ? 'cimg_mupixart' : `cloud_${kind}`;
    const media = kind === 'image' ? '成图' : '成片';
    const platform = mupixart ? 'Mupixart' : '渠道';
    return `<form class="qin-box" id="${prefix}_recovery" data-cloud-recovery="${kind}" style="margin-top:10px;">
        <div class="qin-field-bar" style="margin-bottom:6px;"><strong>按任务 ID 取回${media}</strong></div>
        <div class="qin-inline-row" style="gap:6px;align-items:end;">
            <label class="qin-field" style="flex:1;">
                <span>最近的${mupixart ? ' Mupixart ' : '渠道'}任务</span>
                <select class="qin-select" name="recentTask" aria-describedby="${prefix}_recent_hint"></select>
            </label>
            <button class="qin-btn-xs" name="refreshTasks" type="button">${icon('refresh', 12)} 刷新</button>
        </div>
        <p id="${prefix}_recent_hint" data-cloud-recent-hint class="qin-meta-dim" style="margin:4px 0 8px;" aria-live="polite"></p>
        <label class="qin-field">
            <span>${platform}任务 ID</span>
            <input class="qin-input mono" name="taskId" type="text" placeholder="粘贴完整的任务 ID" spellcheck="false" autocomplete="off" aria-describedby="${prefix}_recovery_hint" />
        </label>
        <p id="${prefix}_recovery_hint" class="qin-meta-dim" style="margin:6px 0;">${mupixart
            ? '从 Mupixart 任务记录复制完整 ID，使用同一账号的 Key 续查并下载，避免重新提交和扣费。'
            : '选择已记录的任务，或从渠道复制完整 ID。取回只查询已提交任务。'}</p>
        <div class="qin-inline-row" style="gap:6px;flex-wrap:wrap;">
            <button class="qin-btn-xs" name="recover" type="submit">${icon('download', 12)} <span>取回${media}</span></button>
            <span class="qin-meta-dim" role="status" style="overflow-wrap:anywhere;"></span>
        </div>
    </form>`;
}

function getCloudRecovery(workspaceId, kind, profileId) {
    const key = JSON.stringify([workspaceId, kind, profileId]);
    if (!cloudRecoveries.has(key)) {
        cloudRecoveries.set(key, { taskId: '', running: false, completedTaskId: '', detail: '', tasks: [], loadingTasks: false, tasksError: false });
    }
    return cloudRecoveries.get(key);
}

function bindCloudRecovery(root, profile, kind, workspaceId) {
    const selector = `[data-cloud-recovery="${kind}"]`;
    const form = root.querySelector(selector);
    if (!form) return;
    const profileId = profile.id;
    const mupixart = profile.protocol === MUPIXART_SD55_PROTOCOL;
    const media = kind === 'image' ? '成图' : '成片';
    const platform = mupixart ? 'Mupixart' : '渠道';
    const recovery = getCloudRecovery(workspaceId, kind, profileId);
    const findTask = taskId => recovery.tasks.find(task => task.taskId === taskId);
    const getActiveProfile = () => kind === 'image' ? store.getActiveCloudImageProfile() : store.getActiveCloudVideoProfile();
    const phaseLabel = phase => phase === 'result_ready' ? `${media}待取` : recoveryTaskPhaseLabels[phase];
    const getCurrentForm = () => store.auth.user?.userId === workspaceId && getActiveProfile()?.id === profileId
        ? root.querySelector(selector) : null;
    function update() {
        const currentForm = getCurrentForm();
        if (!currentForm) return;
        if (currentForm.elements.taskId.value !== recovery.taskId) currentForm.elements.taskId.value = recovery.taskId;
        currentForm.elements.taskId.disabled = recovery.running;
        const selectedTask = findTask(recovery.taskId.trim());
        currentForm.elements.recentTask.value = selectedTask?.taskId || '';
        currentForm.elements.recentTask.disabled = recovery.running || !recovery.tasks.length;
        currentForm.elements.recover.disabled = recovery.running || Boolean(recovery.completedTaskId && recovery.taskId.trim() === recovery.completedTaskId);
        currentForm.elements.recover.querySelector('span').textContent = recovery.running ? '正在取回…' : `取回${media}`;
        currentForm.querySelector('[role="status"]').textContent = recovery.detail || phaseLabel(selectedTask?.phase) || '';
    }
    function renderRecentTasks() {
        const currentForm = getCurrentForm();
        if (!currentForm) return;
        const hint = recovery.loadingTasks ? '正在读取最近任务…' : recovery.tasksError ? '最近任务暂不可用，可手填任务 ID。'
            : recovery.tasks.length ? '' : '这个档案暂无已记录的任务。';
        currentForm.querySelector('[data-cloud-recent-hint]').textContent = hint;
        currentForm.elements.refreshTasks.disabled = recovery.loadingTasks;
        const placeholder = new Option('选择一项任务', '');
        placeholder.disabled = true;
        currentForm.elements.recentTask.replaceChildren(
            placeholder,
            ...recovery.tasks.map(task => {
                const shortId = task.taskId.length > 23 ? `${task.taskId.slice(0, 12)}…${task.taskId.slice(-8)}` : task.taskId;
                const label = [phaseLabel(task.phase), shortId, formatTimeAgo(task.updatedAt)].filter(Boolean).join(' · ');
                return new Option(label, task.taskId);
            }),
        );
        update();
    }
    async function loadRecentTasks() {
        if (recovery.loadingTasks || !getCurrentForm()) return;
        recovery.loadingTasks = true;
        renderRecentTasks();
        try {
            if (!mupixart) await waitForCloudProfileSave(workspaceId);
            const { tasks } = await (mupixart ? studioApi.listMupixartTasks(profileId) : studioApi.listCloudMediaTasks(kind, profileId, { workspaceId }));
            recovery.tasks = Array.isArray(tasks) ? tasks.filter(task => task?.profileId === profileId && typeof task.taskId === 'string' && task.taskId) : [];
            recovery.tasksError = false;
        } catch {
            recovery.tasksError = true;
        } finally {
            recovery.loadingTasks = false;
            renderRecentTasks();
        }
    }
    form.elements.refreshTasks.addEventListener('click', () => void loadRecentTasks());
    form.elements.recentTask.addEventListener('change', e => {
        if (!e.target.value || recovery.running) return;
        recovery.taskId = e.target.value;
        recovery.detail = '';
        update();
    });
    form.elements.taskId.addEventListener('input', e => {
        recovery.taskId = e.target.value;
        if (!recovery.running) {
            recovery.detail = recovery.completedTaskId && recovery.taskId.trim() === recovery.completedTaskId ? `该任务的${media}已保存到素材库。` : '';
            update();
        }
    });
    form.addEventListener('submit', async e => {
        e.preventDefault();
        const remoteTaskId = recovery.taskId.trim();
        if (recovery.running || (remoteTaskId && remoteTaskId === recovery.completedTaskId)) return;
        const profile = getActiveProfile();
        if (store.auth.user?.userId !== workspaceId || profile?.id !== profileId || !supportsCloudRecovery(profile)) return;
        if (!remoteTaskId || remoteTaskId === '.' || remoteTaskId === '..') {
            recovery.detail = `请从${mupixart ? ' Mupixart ' : '渠道'}任务记录复制完整任务 ID。`;
            update();
            form.elements.taskId.focus();
            return;
        }
        if ((mupixart || profile.protocolConfig?.auth?.type !== 'none') && !String(profile.apiKey || '').trim()) {
            recovery.detail = `请填写创建该任务时所用账号的 ${platform} API Key。`;
            update();
            root.querySelector(kind === 'image' ? '#cimg_key' : '#cvid_key')?.focus();
            return;
        }
        recovery.taskId = remoteTaskId;
        recovery.running = true;
        recovery.detail = '正在查询已提交的任务…';
        update();
        try {
            await waitForCloudProfileSave(workspaceId);
            const result = await studioApi.runCloudMediaTask(kind, {
                profile: mupixart ? { ...profile, baseUrl: MUPIXART_SD55_BASE_URL } : profile, remoteTaskId, prompt: '',
            }, {
                workspaceId,
                onProgress({ detail }) {
                    if (detail) recovery.detail = detail;
                    update();
                },
            });
            recovery.completedTaskId = remoteTaskId;
            recovery.detail = `已取回${media}并保存到素材库。`;
            if (store.auth.user?.userId === workspaceId) {
                if (!store.gallery.some(item => item.id === result.id)) store.prependGalleryItem(result);
                showToast(recovery.detail, 'success');
            }
        } catch (err) {
            recovery.detail = `未取回${media}。${err?.message || '工作室连接中断，可用原任务 ID 再试。'}`;
            if (store.auth.user?.userId === workspaceId) showToast(recovery.detail, 'error', 6500);
        } finally {
            recovery.running = false;
            update();
            void loadRecentTasks();
        }
    });
    if (recovery.loadingTasks) renderRecentTasks();
    else void loadRecentTasks();
}

function getDirectorConnection(config) {
    return {
        provider: config.visionProvider === 'gemini' ? 'gemini' : 'openai_compat',
        baseUrl: String(config.visionBaseUrl || '').trim(),
        apiKey: String(config.visionApiKey || '').trim(),
    };
}

function getDirectorCatalog(config) {
    const catalog = directorModelCatalog;
    if (!catalog || catalog.config !== config || catalog.workspaceId !== store.auth.user?.userId) return null;
    const connection = getDirectorConnection(config);
    return Object.keys(connection).every(key => connection[key] === catalog.connection[key]) ? catalog : null;
}

function updateDirectorCatalogControls(root) {
    const select = root.querySelector('#dir_cfg_model_list');
    if (!select) return;
    const config = store.config.director;
    const catalog = getDirectorCatalog(config);
    const models = catalog?.models || [];
    const button = root.querySelector('#dir_cfg_fetch_models');
    button.disabled = Boolean(catalog?.loading);
    button.querySelector('span').textContent = catalog?.loading ? '正在拉取…' : '拉取模型';
    select.replaceChildren(new Option(`选择已拉取的模型（${models.length}）`, ''), ...models.map(model => new Option(model, model)));
    select.value = models.includes(config.visionModel) ? config.visionModel : '';
    select.hidden = models.length === 0;
    root.querySelector('#dir_cfg_model_status').textContent = catalog?.error
        ? `拉取失败 · ${catalog.error}`
        : catalog?.loading ? '正在请求模型列表…'
        : models.length ? '请选择支持图片输入的模型。'
        : catalog ? '接口未返回模型，可以手填模型 ID。' : '';
}

// 模型列表按「类别 + 档案 ID」持久化到 localStorage，刷新页面后不丢失
const MODELS_LS_KEY = 'qin_models_cache_v2';
function loadModels(kind, profileId) {
    try {
        const all = JSON.parse(localStorage.getItem(MODELS_LS_KEY) || '{}');
        const list = all[`${kind}:${profileId}`];
        return Array.isArray(list) ? list : [];
    } catch { return []; }
}
function saveModels(kind, profileId, models) {
    try {
        const all = JSON.parse(localStorage.getItem(MODELS_LS_KEY) || '{}');
        all[`${kind}:${profileId}`] = models;
        localStorage.setItem(MODELS_LS_KEY, JSON.stringify(all));
    } catch { /* 存储不可用时忽略 */ }
}

export function renderEnginesView(root, ctx) {
    if (store._preferredEnginesSubTab) {
        activeSubTab = store._preferredEnginesSubTab;
        store._preferredEnginesSubTab = '';
    }

    const cfg = store.config;
    const nai = cfg.novelai || {};
    const dcfg = cfg.director || {};
    const visionConnection = getDirectorConnection(dcfg);
    const llm = cfg.llm || { profiles: [], activeProfileId: '', userName: '导演', userPersona: '' };
    const activeLlm = store.getActiveLlmProfile();
    const cloud = cfg.cloud || { imageProfiles: [], videoProfiles: [] };
    const activeCloudImg = store.getActiveCloudImageProfile();
    const mupixartActive = activeCloudImg?.protocol === MUPIXART_SD55_PROTOCOL;
    const workspaceId = store.auth.user?.userId;
    const declaredImage = activeCloudImg?.protocol === CUSTOM_CLOUD_PROTOCOL;
    const mupixartTemplate = CLOUD_IMAGE_TEMPLATES.find(t => t.key === MUPIXART_SD55_PROTOCOL);
    const savedResolution = String(activeCloudImg?.resolution || '').toLowerCase();
    const mupixartResolution = MUPIXART_SD55_RESOLUTIONS.some(option => option.value === savedResolution)
        ? savedResolution : mupixartTemplate?.resolution;
    const activeCloudVid = store.getActiveCloudVideoProfile();
    const declaredVideo = activeCloudVid?.protocol === CUSTOM_CLOUD_PROTOCOL;
    const imgStat = store.comfyStats.image || {};
    const vidStat = store.comfyStats.video || {};
    const isV3 = isNovelAiV3Model(nai.customModel || nai.model);
    const lanUrls = store.health?.lanUrls || [];

    const renderGpuCard = (label, stat) => {
        if (!stat.ok) {
            return `<div class="qin-stat-box">
                <div class="qin-stat-head"><span class="qin-dot is-off"></span><strong>${label}</strong><span class="qin-meta-dim mono">${escapeHtml(stat.url || '')}</span></div>
                <div class="qin-meta-dim" style="margin-top:4px;">未连接：${escapeHtml(stat.error || '点击“探测算力”检查')}</div>
            </div>`;
        }
        const dev = stat.device;
        const used = dev ? Math.max(0, dev.vramTotal - dev.vramFree) : 0;
        const pct = dev && dev.vramTotal > 0 ? Math.round((used / dev.vramTotal) * 100) : 0;
        return `<div class="qin-stat-box is-online">
            <div class="qin-stat-head">
                <span class="qin-dot is-on"></span>
                <strong>${label}</strong>
                <span class="qin-badge is-ok">运行 ${stat.queueRunning || 0} / 排队 ${stat.queuePending || 0}</span>
            </div>
            <div class="qin-meta-dim" style="margin-top:4px;">${escapeHtml(dev?.name || 'ComfyUI Ready')} ${stat.comfyuiVersion ? `· v${escapeHtml(stat.comfyuiVersion)}` : ''}</div>
            ${
                dev && dev.vramTotal > 0
                    ? `<div class="qin-vram-bar">
                        <div class="qin-progress-track"><div class="qin-progress-fill ${pct > 85 ? 'is-danger' : ''}" style="width:${pct}%"></div></div>
                        <span class="mono qin-meta-dim">VRAM ${formatBytes(used)} / ${formatBytes(dev.vramTotal)} (${pct}%)</span>
                    </div>`
                    : ''
            }
        </div>`;
    };

    root.innerHTML = `
        <div class="qin-stack-layout">
            <div class="qin-panel">
                <div class="qin-subtabs" id="eng_subtabs">
                    <button type="button" class="qin-subtab ${activeSubTab === 'llm' ? 'is-active' : ''}" data-sub="llm">${icon('bot', 14)} AI 大语言模型 API</button>
                    <button type="button" class="qin-subtab ${activeSubTab === 'agent' ? 'is-active' : ''}" data-sub="agent">${icon('sparkles', 14)} AI 伙伴 · 信任来源 · MCP</button>
                    <button type="button" class="qin-subtab ${activeSubTab === 'cloud' ? 'is-active' : ''}" data-sub="cloud">${icon('cloud', 14)} 云端图视中转 (Relay)</button>
                    <button type="button" class="qin-subtab ${activeSubTab === 'comfy' ? 'is-active' : ''}" data-sub="comfy">${icon('cpu', 14)} ComfyUI 算力与超时</button>
                    <button type="button" class="qin-subtab ${activeSubTab === 'novelai' ? 'is-active' : ''}" data-sub="novelai">${icon('zap', 14)} NovelAI</button>
                    <button type="button" class="qin-subtab ${activeSubTab === 'director_lan' ? 'is-active' : ''}" data-sub="director_lan">${icon('shield', 14)} 账号 · 审图模型 · 备份</button>
                </div>

                ${
                    activeSubTab === 'agent'
                        ? renderAgentSettingsHtml()
                        : activeSubTab === 'llm'
                        ? `
                            <div class="qin-panel-head">
                                <div>
                                    <h2>对话模型（LLM API）</h2>
                                    <span class="qin-meta-dim">驱动「分镜对话」里的实时角色扮演，并自动写出图片 / 视频提示词；请求由服务端转发，不受浏览器跨域限制</span>
                                </div>
                                <div class="qin-btn-group">
                                    <button type="button" class="qin-btn" id="llm_add_profile">${icon('plus', 14)} 新增 API 档案</button>
                                    <button type="button" class="qin-btn qin-btn-primary" id="llm_fetch_models">${icon('refresh', 14)} 测试并拉取模型</button>
                                </div>
                            </div>

                            <div class="qin-inline-row" style="gap:8px;margin-bottom:14px;flex-wrap:wrap;">
                                <select class="qin-select" id="llm_profile_select" style="flex:1;min-width:220px;">
                                    ${(llm.profiles || [])
                                        .map(
                                            p => `<option value="${escapeHtml(p.id)}" ${p.id === activeLlm?.id ? 'selected' : ''}>${escapeHtml(p.name)} (${escapeHtml(p.model || '未填模型')})</option>`,
                                        )
                                        .join('')}
                                </select>
                                ${(llm.profiles || []).length > 1 ? `<button type="button" class="qin-btn is-danger" id="llm_del_profile">${icon('trash', 14)} 删除当前档案</button>` : ''}
                            </div>

                            ${
                                activeLlm
                                    ? `<div class="qin-two-col">
                                        <label class="qin-field">
                                            <span>档案名称</span>
                                            <input type="text" class="qin-input" id="llm_p_name" value="${escapeHtml(activeLlm.name || '')}" />
                                        </label>
                                        <label class="qin-field">
                                            <span>接口协议</span>
                                            <select class="qin-select" id="llm_p_provider">
                                                <option value="openai_compat" ${activeLlm.provider !== 'gemini' ? 'selected' : ''}>OpenAI 兼容（DeepSeek / OpenRouter / 中转站 / Ollama）</option>
                                                <option value="gemini" ${activeLlm.provider === 'gemini' ? 'selected' : ''}>Google Gemini 原生协议</option>
                                            </select>
                                        </label>
                                        <label class="qin-field">
                                            <span>API Base URL</span>
                                            <input type="text" class="qin-input mono" id="llm_p_url" value="${escapeHtml(activeLlm.baseUrl || '')}" placeholder="https://api.openai.com/v1 或 https://api.deepseek.com/v1" />
                                        </label>
                                        <label class="qin-field">
                                            <span>API Key</span>
                                            <input type="password" class="qin-input mono" id="llm_p_key" value="${escapeHtml(activeLlm.apiKey || '')}" placeholder="sk-... 或 AIza..." autocomplete="off" />
                                        </label>
                                        <label class="qin-field" style="grid-column: 1 / -1;">
                                            <span>模型 ID（可直接手填，或点上方「测试并拉取模型」后从下拉候选选择）</span>
                                            <input type="text" class="qin-input mono" id="llm_p_model" value="${escapeHtml(activeLlm.model || '')}" list="llm_models_datalist" placeholder="例如 deepseek-chat / claude-3-7-sonnet / gemini-2.5-flash" />
                                            <datalist id="llm_models_datalist">
                                                ${loadLlmModelCatalog(activeLlm).map(m => `<option value="${escapeHtml(m)}"></option>`).join('')}
                                            </datalist>
                                        </label>
                                    </div>`
                                    : ''
                            }

                            <div class="qin-divider"></div>

                            <div class="qin-panel-head">
                                <div>
                                    <h2>玩家身份（{{user}} / {{persona}}）</h2>
                                    <span class="qin-meta-dim">在 RP 剧场对话时自动注入系统提示，让角色准确称呼你并记住你的人设</span>
                                </div>
                            </div>
                            <div class="qin-two-col">
                                <label class="qin-field">
                                    <span>玩家称呼 ({{user}})</span>
                                    <input type="text" class="qin-input" id="llm_user_name" value="${escapeHtml(llm.userName || '导演')}" />
                                </label>
                                <label class="qin-field">
                                    <span>玩家外貌 / 身份设定 ({{persona}}，选填)</span>
                                    <input type="text" class="qin-input" id="llm_user_persona" value="${escapeHtml(llm.userPersona || '')}" placeholder="例如：黑发青年，擅长摄影与剧本调度" />
                                </label>
                            </div>
                        `
                        : activeSubTab === 'cloud'
                          ? `
                            <div class="qin-box" style="margin:0 0 14px;">
                                <div class="qin-field-bar" style="gap:8px;flex-wrap:wrap;"><strong>渠道协议</strong>
                                    <div class="qin-btn-group">
                                        <button type="button" class="qin-btn-xs" id="cloud_protocol_import">${icon('upload', 12)} 导入协议</button>
                                        <button type="button" class="qin-btn-xs" id="cloud_protocol_copy_prompt">${icon('copy', 12)} 复制给其他 AI 的转换提示词</button>
                                    </div>
                                </div>
                                <div class="qin-meta-dim" style="margin-top:6px;">支持 JSON 文件、粘贴 JSON 和配置链接。可将转换提示词与供应商接口文档一起发给其他 AI。</div>
                            </div>
                            <div class="qin-check-row" style="margin-bottom:16px;">
                                <label class="qin-check-mini">
                                    <input type="checkbox" id="cloud_allow_parallel" ${cloud.allowParallel === true ? 'checked' : ''} aria-describedby="cloud_parallel_hint" />
                                    <span>允许并发</span>
                                </label>
                                <span class="qin-meta-dim" id="cloud_parallel_hint">开启后，云端生图和视频任务同时提交。实际执行速度取决于中转平台。</span>
                            </div>

                            <!-- 云端生图 / 改图 API 档案 -->
                            <div class="qin-panel-head">
                                <div>
                                    <h2>云端生图 API（GPT-Image / Seedream / 即梦 / Nano Banana / H3）</h2>
                                    <span class="qin-meta-dim">档案自动保存，保存后可调用档案的 API 地址，成图自动存入素材库。</span>
                                </div>
                                <div class="qin-btn-group">
                                    <button type="button" class="qin-btn ${cfg.imageEngine === 'cloud_api' ? 'qin-btn-soft' : ''}" id="cimg_activate_eng">
                                        ${icon('check', 14)} ${cfg.imageEngine === 'cloud_api' ? '当前生图引擎已激活' : '设为当前生图引擎'}
                                    </button>
                                    ${mupixartActive ? '' : `<button type="button" class="qin-btn qin-btn-primary" id="cimg_fetch_models">${icon('refresh', 14)} 测试并拉取模型</button>`}
                                </div>
                            </div>

                            <!-- 一键模板快捷新增 -->
                            <div class="qin-box" style="margin-top:0;margin-bottom:12px;">
                                <div class="qin-field-bar" style="margin-bottom:8px;">
                                    <span>一键套用主流中转模板新建生图档案</span>
                                    <span class="qin-meta-dim">自动填好协议与接口参数</span>
                                </div>
                                <div class="qin-chip-wrap" id="cimg_tpl_bar">
                                    ${CLOUD_IMAGE_TEMPLATES.map(
                                        t => `<button type="button" class="qin-chip" data-cimg-tpl="${escapeHtml(t.key)}">${icon('plus', 11)} ${escapeHtml(t.name)}</button>`,
                                    ).join('')}
                                </div>
                            </div>

                            <div class="qin-inline-row" style="gap:8px;margin-bottom:12px;flex-wrap:wrap;">
                                <select class="qin-select" id="cimg_profile_select" style="flex:1;min-width:240px;">
                                    ${(cloud.imageProfiles || [])
                                        .map(
                                            p => `<option value="${escapeHtml(p.id)}" ${p.id === activeCloudImg?.id ? 'selected' : ''}>${escapeHtml(p.name)} (${escapeHtml(p.model || '未填模型')})</option>`,
                                        )
                                        .join('')}
                                </select>
                                ${activeCloudImg ? `<button type="button" class="qin-btn" data-cloud-protocol-export="image">${icon('download', 13)} 导出生图协议</button>` : ''}
                                ${(cloud.imageProfiles || []).length > 1 ? `<button type="button" class="qin-btn is-danger" id="cimg_del_profile">${icon('trash', 14)} 删除当前档案</button>` : ''}
                            </div>

                            ${
                                activeCloudImg
                                    ? `
                                    <div class="qin-two-col">
                                        <label class="qin-field">
                                            <span>档案名称</span>
                                            <input type="text" class="qin-input" id="cimg_name" value="${escapeHtml(activeCloudImg.name || '')}" />
                                        </label>
                                        <label class="qin-field">
                                            <span>生图接口协议</span>
                                            <select class="qin-select" id="cimg_protocol">
                                                ${cloudProtocolOptions(CLOUD_IMAGE_PROTOCOLS, activeCloudImg).map(
                                                    pr => `<option value="${escapeHtml(pr.id)}" ${activeCloudImg.protocol === pr.id ? 'selected' : ''}>${escapeHtml(pr.label)}</option>`,
                                                ).join('')}
                                            </select>
                                        </label>
                                        <label class="qin-field">
                                            <span>${mupixartActive ? 'Mupixart API 地址' : '中转 / 平台 Base URL'}</span>
                                            <input type="text" class="qin-input mono" id="cimg_url" value="${escapeHtml((mupixartActive ? MUPIXART_SD55_BASE_URL : activeCloudImg.baseUrl) || '')}" ${mupixartActive || declaredImage ? 'readonly' : 'placeholder="https://your-relay.com/v1 或 https://ark.cn-beijing.volces.com/api/v3"'} />
                                        </label>
                                        <label class="qin-field">
                                            <span>${mupixartActive ? 'Mupixart API Key' : 'API Key'}</span>
                                            <input type="password" class="qin-input mono" id="cimg_key" value="${escapeHtml(activeCloudImg.apiKey || '')}" placeholder="${mupixartActive ? '输入 Mupixart API Key' : 'sk-... 或 AIza...'}" autocomplete="off" />
                                        </label>
                                        ${mupixartActive ? `
                                        <label class="qin-field">
                                            <span>默认分辨率</span>
                                            <select class="qin-select" id="cimg_resolution">
                                                ${MUPIXART_SD55_RESOLUTIONS.map(({ value, label, credits }) =>
                                                    `<option value="${value}" ${mupixartResolution === value ? 'selected' : ''}>${label} · ${credits} 积分/张</option>`,
                                                ).join('')}
                                            </select>
                                        </label>
                                        ` : `
                                        <label class="qin-field">
                                            <span>生图模型 ID（可手填或点击“拉取模型”下拉选择）</span>
                                            <input type="text" class="qin-input mono" id="cimg_model" value="${escapeHtml(activeCloudImg.model || '')}" list="cimg_models_datalist" placeholder="gpt-image-1 / gpt-image-2.6 / doubao-seedream-5-0-lite / gemini-2.5-flash-image" />
                                            <datalist id="cimg_models_datalist">
                                                ${renderDatalistOptions(loadModels('cimg', activeCloudImg?.id))}
                                            </datalist>
                                        </label>
                                        ${declaredImage ? '' : `<div class="qin-two-col" style="gap:8px;">
                                            <label class="qin-field">
                                                <span>画幅传参方式</span>
                                                <select class="qin-select" id="cimg_sizemode">
                                                    <option value="wxh" ${activeCloudImg.sizeMode !== 'ratio' && activeCloudImg.sizeMode !== 'none' ? 'selected' : ''}>像素尺寸 (size: WxH)</option>
                                                    <option value="ratio" ${activeCloudImg.sizeMode === 'ratio' ? 'selected' : ''}>比例 (aspect_ratio: 16:9)</option>
                                                    <option value="none" ${activeCloudImg.sizeMode === 'none' ? 'selected' : ''}>不传画幅 (走模型默认)</option>
                                                </select>
                                            </label>
                                            <label class="qin-field">
                                                <span>参考图改图方式</span>
                                                <select class="qin-select" id="cimg_editmode">
                                                    <option value="json_image" ${activeCloudImg.editMode !== 'multipart_edits' ? 'selected' : ''}>JSON 带图 (Seedream/中转)</option>
                                                    <option value="multipart_edits" ${activeCloudImg.editMode === 'multipart_edits' ? 'selected' : ''}>Multipart (/images/edits)</option>
                                                </select>
                                            </label>
                                        </div>`}
                                        `}
                                    </div>
                                    <div class="qin-meta-dim" style="margin-top:6px;">
                                        ${escapeHtml(CLOUD_IMAGE_PROTOCOLS.find(x => x.id === activeCloudImg.protocol)?.hint || '')}
                                    </div>
                                    ${mupixartActive ? `
                                    <div class="qin-box" style="margin-top:10px;">
                                        <label class="qin-field">
                                            <span>默认参考图地址</span>
                                            <textarea id="cimg_ref_urls" class="qin-textarea mono" rows="3" aria-describedby="cimg_ref_urls_hint" placeholder="https://example.com/reference.png">${escapeHtml(activeCloudImg.referenceUrlsText || '')}</textarea>
                                        </label>
                                        <p id="cimg_ref_urls_hint" class="qin-meta-dim" style="margin:6px 0 0;">每行一个公网图片 URL，最多 10 个，留空可直接文生图。</p>
                                    </div>
                                    ` : declaredImage ? renderCloudProtocolEditor(activeCloudImg, 'image') : `<details class="qin-box" style="margin-top:10px;">
                                        <summary class="qin-param-group-head" style="font-size:12.5px;">
                                            <span>${icon('sliders', 13)} 高级自定义路径、参考图字段与额外 JSON 参数</span>
                                        </summary>
                                        <div class="qin-three-col" style="margin-top:10px;gap:8px;">
                                            <label class="qin-field">
                                                <span>提交路径 (Submit Path)</span>
                                                <input type="text" class="qin-input mono" id="cimg_submit_path" value="${escapeHtml(activeCloudImg.submitPath || '')}" placeholder="/images/generations" />
                                            </label>
                                            <label class="qin-field">
                                                <span>改图/轮询路径 (Edit / Poll Path)</span>
                                                <input type="text" class="qin-input mono" id="cimg_poll_path" value="${escapeHtml(activeCloudImg.protocol === 'async_image_task' ? activeCloudImg.pollPath || '/tasks/{task_id}' : activeCloudImg.editPath || '/images/edits')}" placeholder="/images/edits 或 /tasks/{task_id}" />
                                            </label>
                                            <label class="qin-field">
                                                <span>参考图字段名 / 质量 (quality)</span>
                                                <div class="qin-inline-row" style="gap:6px;">
                                                    <input type="text" class="qin-input mono" id="cimg_reffield" value="${escapeHtml(activeCloudImg.refField || 'image')}" placeholder="image / image_urls" style="flex:1;" />
                                                    <input type="text" class="qin-input mono" id="cimg_quality" value="${escapeHtml(activeCloudImg.quality || '')}" placeholder="high / hd" style="width:82px;" />
                                                </div>
                                            </label>
                                        </div>
                                        <label class="qin-field" style="margin-top:8px;">
                                            <span>额外合并进请求体的 JSON 参数（如 {"watermark": false, "resolution": "2K"}）</span>
                                            <textarea id="cimg_extra_json" class="qin-textarea mono" rows="2" style="font-size:12px;">${escapeHtml(activeCloudImg.extraBodyText || '{}')}</textarea>
                                        </label>
                                    </details>`}
                                    ${supportsCloudRecovery(activeCloudImg) ? renderCloudRecovery(activeCloudImg, 'image') : ''}
                                    `
                                    : ''
                            }

                            <div class="qin-divider" style="margin:20px 0;"></div>

                            <!-- 云端视频 / 图生视频 API 档案 -->
                            <div class="qin-panel-head">
                                <div>
                                    <h2>云端视频 API（海螺 H3 / 即梦 Seedance / Sora 2 / Veo / 可灵）</h2>
                                    <span class="qin-meta-dim">档案保存后可调用对应的 API 地址，生成时实时显示进度，成片自动存入素材库。</span>
                                </div>
                                <div class="qin-btn-group">
                                    <button type="button" class="qin-btn ${cfg.videoEngine === 'cloud_api' ? 'qin-btn-soft' : ''}" id="cvid_activate_eng">
                                        ${icon('check', 14)} ${cfg.videoEngine === 'cloud_api' ? '当前视频引擎已激活' : '设为当前视频引擎'}
                                    </button>
                                    <button type="button" class="qin-btn qin-btn-primary" id="cvid_fetch_models">${icon('refresh', 14)} 测试并拉取模型</button>
                                </div>
                            </div>

                            <div class="qin-box" style="margin-top:0;margin-bottom:12px;">
                                <div class="qin-field-bar" style="margin-bottom:8px;">
                                    <span>一键套用主流平台/中转模板新建视频档案</span>
                                    <span class="qin-meta-dim">涵盖 New-API / MiniMax 海螺 H3 / 火山方舟即梦 / OpenAI Sora / 对话流 / 万能自定义异步</span>
                                </div>
                                <div class="qin-chip-wrap" id="cvid_tpl_bar">
                                    ${CLOUD_VIDEO_TEMPLATES.map(
                                        t => `<button type="button" class="qin-chip" data-cvid-tpl="${escapeHtml(t.key)}">${icon('plus', 11)} ${escapeHtml(t.name)}</button>`,
                                    ).join('')}
                                </div>
                            </div>

                            <div class="qin-inline-row" style="gap:8px;margin-bottom:12px;flex-wrap:wrap;">
                                <select class="qin-select" id="cvid_profile_select" style="flex:1;min-width:240px;">
                                    ${(cloud.videoProfiles || [])
                                        .map(
                                            p => `<option value="${escapeHtml(p.id)}" ${p.id === activeCloudVid?.id ? 'selected' : ''}>${escapeHtml(p.name)} (${escapeHtml(p.model || '未填模型')})</option>`,
                                        )
                                        .join('')}
                                </select>
                                ${activeCloudVid ? `<button type="button" class="qin-btn" data-cloud-protocol-export="video">${icon('download', 13)} 导出视频协议</button>` : ''}
                                ${(cloud.videoProfiles || []).length > 1 ? `<button type="button" class="qin-btn is-danger" id="cvid_del_profile">${icon('trash', 14)} 删除当前档案</button>` : ''}
                            </div>

                            ${
                                activeCloudVid
                                    ? `
                                    <div class="qin-two-col">
                                        <label class="qin-field">
                                            <span>视频档案名称</span>
                                            <input type="text" class="qin-input" id="cvid_name" value="${escapeHtml(activeCloudVid.name || '')}" />
                                        </label>
                                        <label class="qin-field">
                                            <span>视频接口协议</span>
                                            <select class="qin-select" id="cvid_protocol">
                                                ${cloudProtocolOptions(CLOUD_VIDEO_PROTOCOLS, activeCloudVid).map(
                                                    pr => `<option value="${escapeHtml(pr.id)}" ${activeCloudVid.protocol === pr.id ? 'selected' : ''}>${escapeHtml(pr.label)}</option>`,
                                                ).join('')}
                                            </select>
                                        </label>
                                        <label class="qin-field">
                                            <span>中转 / 平台 Base URL</span>
                                            <input type="text" class="qin-input mono" id="cvid_url" value="${escapeHtml(activeCloudVid.baseUrl || '')}" ${declaredVideo ? 'readonly' : 'placeholder="https://your-relay.com/v1 或 https://api.minimaxi.com"'} />
                                        </label>
                                        <label class="qin-field">
                                            <span>API Key</span>
                                            <input type="password" class="qin-input mono" id="cvid_key" value="${escapeHtml(activeCloudVid.apiKey || '')}" placeholder="sk-... 或平台 Token" autocomplete="off" />
                                        </label>
                                        <label class="qin-field">
                                            <span>视频模型 ID</span>
                                            <input type="text" class="qin-input mono" id="cvid_model" value="${escapeHtml(activeCloudVid.model || '')}" list="cvid_models_datalist" placeholder="MiniMax-Hailuo-2.3 / doubao-seedance-1-0-lite-i2v / veo3 / sora-2 / kling-v2-1" />
                                            <datalist id="cvid_models_datalist">
                                                ${renderDatalistOptions(loadModels('cvid', activeCloudVid?.id))}
                                            </datalist>
                                        </label>
                                        <div class="qin-three-col" style="gap:6px;">
                                            <label class="qin-field">
                                                <span>默认时长(秒)</span>
                                                <input type="number" class="qin-input mono" id="cvid_dur" value="${activeCloudVid.duration ?? 5}" min="2" max="30" />
                                            </label>
                                            <label class="qin-field">
                                                <span>清晰度</span>
                                                <select class="qin-select" id="cvid_res">
                                                    ${['480p', '720p', '768P', '1080p', '1080P']
                                                        .map(r => `<option value="${r}" ${String(activeCloudVid.resolution || '720p') === r ? 'selected' : ''}>${r}</option>`)
                                                        .join('')}
                                                </select>
                                            </label>
                                            <label class="qin-field">
                                                <span>画幅比例</span>
                                                <select class="qin-select" id="cvid_ratio">
                                                    ${[
                                                        ['auto', '自动(按首帧)'],
                                                        ['16:9', '16:9 横屏'],
                                                        ['9:16', '9:16 竖屏'],
                                                        ['1:1', '1:1 方形'],
                                                        ['4:3', '4:3'],
                                                        ['3:4', '3:4'],
                                                    ]
                                                        .map(([v, l]) => `<option value="${v}" ${(activeCloudVid.aspectRatio || 'auto') === v ? 'selected' : ''}>${l}</option>`)
                                                        .join('')}
                                                </select>
                                            </label>
                                        </div>
                                    </div>
                                    <div class="qin-meta-dim" style="margin-top:6px;">
                                        ${escapeHtml(CLOUD_VIDEO_PROTOCOLS.find(x => x.id === activeCloudVid.protocol)?.hint || '')}
                                    </div>
                                    ${declaredVideo ? renderCloudProtocolEditor(activeCloudVid, 'video') : `<details class="qin-box" style="margin-top:10px;">
                                        <summary class="qin-param-group-head" style="font-size:12.5px;">
                                            <span>${icon('sliders', 13)} 高级自定义提交/轮询路径、首帧字段与额外 JSON 参数</span>
                                        </summary>
                                        <div class="qin-three-col" style="margin-top:10px;gap:8px;">
                                            <label class="qin-field">
                                                <span>提交路径 (Submit Path)</span>
                                                <input type="text" class="qin-input mono" id="cvid_submit_path" value="${escapeHtml(activeCloudVid.submitPath || '')}" placeholder="/video/generations" />
                                            </label>
                                            <label class="qin-field">
                                                <span>轮询路径 (支持 {task_id})</span>
                                                <input type="text" class="qin-input mono" id="cvid_poll_path" value="${escapeHtml(activeCloudVid.pollPath || '')}" placeholder="/video/generations/{task_id}" />
                                            </label>
                                            <label class="qin-field">
                                                <span>首帧字段名 / 提交方式</span>
                                                <div class="qin-inline-row" style="gap:6px;">
                                                    <input type="text" class="qin-input mono" id="cvid_frame_field" value="${escapeHtml(activeCloudVid.firstFrameField || 'image')}" placeholder="image / first_frame_image / images" style="flex:1;" />
                                                    <select class="qin-select" id="cvid_submit_mode" style="width:92px;">
                                                        <option value="json" ${activeCloudVid.submitMode !== 'multipart' ? 'selected' : ''}>JSON</option>
                                                        <option value="multipart" ${activeCloudVid.submitMode === 'multipart' ? 'selected' : ''}>Multipart</option>
                                                    </select>
                                                </div>
                                            </label>
                                        </div>
                                        ${
                                            activeCloudVid.protocol === 'minimax_hailuo'
                                                ? `<label class="qin-field" style="margin-top:8px;">
                                                    <span>MiniMax 取件路径 (支持 {file_id})</span>
                                                    <input type="text" class="qin-input mono" id="cvid_retrieve_path" value="${escapeHtml(activeCloudVid.retrievePath || '/v1/files/retrieve?file_id={file_id}')}" />
                                                </label>`
                                                : ''
                                        }
                                        <label class="qin-field" style="margin-top:8px;">
                                            <span>额外合并进请求体的 JSON 参数（如 {"prompt_optimizer": true, "camerafixed": false}）</span>
                                            <textarea id="cvid_extra_json" class="qin-textarea mono" rows="2" style="font-size:12px;">${escapeHtml(activeCloudVid.extraBodyText || '{}')}</textarea>
                                        </label>
                                    </details>`}
                                    ${supportsCloudRecovery(activeCloudVid) ? renderCloudRecovery(activeCloudVid, 'video') : ''}
                                    `
                                    : ''
                            }
                        `
                        : activeSubTab === 'comfy'
                          ? `
                            <div class="qin-panel-head">
                                <div>
                                    <h2>ComfyUI 地址与状态</h2>
                                    <span class="qin-meta-dim">本地零依赖免 CORS 代理，生图端、视频端、局部精修端可分别指向不同端口</span>
                                </div>
                                <button type="button" class="qin-btn qin-btn-primary" id="eng_probe_all">${icon('refresh', 14)} 探测 GPU 与队列</button>
                            </div>

                            <div class="qin-three-col">
                                <label class="qin-field">
                                    <span>生图 ComfyUI 地址</span>
                                    <input type="text" class="qin-input mono" id="eng_img_url" value="${escapeHtml(cfg.comfyUrl || 'http://127.0.0.1:8188')}" />
                                </label>
                                <label class="qin-field">
                                    <span>独立视频端地址（留空沿用生图端）</span>
                                    <input type="text" class="qin-input mono" id="eng_vid_url" value="${escapeHtml(cfg.video?.comfyUrl || '')}" placeholder="留空沿用 ${escapeHtml(cfg.comfyUrl)}" />
                                </label>
                                <label class="qin-field">
                                    <span>局部精修端地址（留空沿用生图端）</span>
                                    <input type="text" class="qin-input mono" id="eng_dir_url" value="${escapeHtml(dcfg.comfyUrl || '')}" placeholder="例如 http://127.0.0.1:8288" />
                                </label>
                            </div>

                            <div class="qin-two-col" style="margin-top:12px;">
                                ${renderGpuCard('生图端状态', imgStat)}
                                ${renderGpuCard(vidStat.shared ? '视频端状态（共用生图端）' : '独立视频端状态', vidStat)}
                            </div>

                            ${renderComfyPrivatePanel()}

                            <div class="qin-box">
                                <div class="qin-field-bar">
                                    <span>常用算力节点书签</span>
                                    <button type="button" class="qin-btn-xs" id="eng_add_endpoint">${icon('plus', 11)} 添加节点</button>
                                </div>
                                <div class="qin-endpoints-list" id="eng_endpoints_list">
                                    ${(cfg.endpoints || [])
                                        .map(
                                            (ep, idx) => `
                                        <div class="qin-ep-chip">
                                            <span class="qin-ep-name">${escapeHtml(ep.name)}</span>
                                            <code class="qin-meta-dim">${escapeHtml(ep.url)}</code>
                                            <div class="qin-ep-actions">
                                                <button type="button" class="qin-btn-xs" data-ep-use-img="${idx}">设为图端</button>
                                                <button type="button" class="qin-btn-xs" data-ep-use-vid="${idx}">设为视频端</button>
                                                <button type="button" class="qin-btn-xs" data-ep-use-dir="${idx}">设为精修端</button>
                                                <button type="button" class="qin-btn-xs is-danger" data-ep-del="${idx}">${icon('x', 11)}</button>
                                            </div>
                                        </div>
                                    `,
                                        )
                                        .join('')}
                                </div>
                            </div>

                            <div class="qin-divider"></div>

                            <div class="qin-panel-head">
                                <div>
                                    <h2>超时（0 = 不限时）</h2>
                                    <span class="qin-meta-dim">彻底告别长工作流与图生视频 10 分钟强制断开</span>
                                </div>
                            </div>
                            <div class="qin-two-col">
                                <div class="qin-box" style="margin-top:0;">
                                    <div class="qin-field-bar">
                                        <span>生图与局部精修超时</span>
                                        <strong class="qin-badge is-accent">${formatDurationHint((Number(cfg.imageTimeoutSec) || 0) * 1000)}</strong>
                                    </div>
                                    <div class="qin-inline-row" style="margin-top:8px;flex-wrap:wrap;">
                                        <input type="number" class="qin-input mono" id="eng_img_timeout" value="${cfg.imageTimeoutSec ?? 600}" min="0" step="60" style="width:96px;" />
                                        <span class="qin-meta-dim">秒</span>
                                        <div class="qin-btn-group">
                                            ${[[300, '5分'], [600, '10分'], [1800, '30分'], [0, '不限时']]
                                                .map(([s, l]) => `<button type="button" class="qin-pill-btn ${Number(cfg.imageTimeoutSec) === s ? 'is-active' : ''}" data-img-to="${s}">${l}</button>`)
                                                .join('')}
                                        </div>
                                    </div>
                                </div>

                                <div class="qin-box" style="margin-top:0;">
                                    <div class="qin-field-bar">
                                        <span>图生视频 (I2V) 超时</span>
                                        <strong class="qin-badge is-accent">${formatDurationHint((Number(cfg.video?.timeoutSec) || 0) * 1000)}</strong>
                                    </div>
                                    <div class="qin-inline-row" style="margin-top:8px;flex-wrap:wrap;">
                                        <input type="number" class="qin-input mono" id="eng_vid_timeout" value="${cfg.video?.timeoutSec ?? 1800}" min="0" step="60" style="width:96px;" />
                                        <span class="qin-meta-dim">秒</span>
                                        <div class="qin-btn-group">
                                            ${[[900, '15分'], [1800, '30分'], [3600, '1小时'], [0, '不限时']]
                                                .map(([s, l]) => `<button type="button" class="qin-pill-btn ${Number(cfg.video?.timeoutSec) === s ? 'is-active' : ''}" data-vid-to="${s}">${l}</button>`)
                                                .join('')}
                                        </div>
                                    </div>
                                </div>
                            </div>
                        `
                          : activeSubTab === 'novelai'
                            ? `
                            <div class="qin-panel-head">
                                <div>
                                    <h2>NovelAI</h2>
                                    <span class="qin-meta-dim">内置免 CORS 代理与零依赖 ZIP 解压，支持 V5 params_version=4 与 Opus 免费防扣点保护</span>
                                </div>
                                <button type="button" class="qin-btn qin-btn-primary" id="nai_test_btn">${icon('key', 14)} 测试 Key 并查 Anlas</button>
                            </div>

                            ${
                                naiStatusCache
                                    ? `<div class="qin-banner is-ok">
                                        <span>${icon('check', 14)} NovelAI 已连通 · 订阅：<strong>${escapeHtml(naiStatusCache.tierLabel)}</strong> · 剩余 Anlas：<strong>${naiStatusCache.anlas}</strong></span>
                                    </div>`
                                    : ''
                            }

                            <div class="qin-two-col">
                                <label class="qin-field">
                                    <span>Persistent API Token（pst-...）</span>
                                    <input type="password" class="qin-input mono" id="nai_api_key" value="${escapeHtml(nai.apiKey || '')}" placeholder="pst-xxxxxxxxxxxxxxxx" autocomplete="off" />
                                </label>
                                <label class="qin-field">
                                    <span>自定义反代地址（留空直连官方）</span>
                                    <input type="text" class="qin-input mono" id="nai_api_url" value="${escapeHtml(nai.apiUrl || '')}" placeholder="留空使用官方地址" />
                                </label>
                            </div>

                            <div class="qin-three-col" style="margin-top:12px;">
                                <label class="qin-field">
                                    <span>模型版本</span>
                                    <select class="qin-select" id="nai_model">
                                        ${NOVELAI_MODELS.map(m => `<option value="${escapeHtml(m.id)}" ${nai.model === m.id ? 'selected' : ''}>${escapeHtml(m.label)}</option>`).join('')}
                                        <option value="custom" ${nai.model === 'custom' ? 'selected' : ''}>自定义模型 ID...</option>
                                    </select>
                                </label>
                                <label class="qin-field">
                                    <span>自定义模型 ID</span>
                                    <input type="text" class="qin-input mono" id="nai_custom_model" value="${escapeHtml(nai.customModel || '')}" placeholder="例如 nai-diffusion-5-full" />
                                </label>
                                <label class="qin-field">
                                    <span>采样器</span>
                                    <select class="qin-select" id="nai_sampler">
                                        ${NOVELAI_SAMPLERS.map(s => `<option value="${escapeHtml(s.id)}" ${nai.sampler === s.id ? 'selected' : ''}>${escapeHtml(s.label)}</option>`).join('')}
                                    </select>
                                </label>
                            </div>

                            <div class="qin-four-col" style="margin-top:12px;">
                                <label class="qin-field">
                                    <span>噪声调度</span>
                                    <select class="qin-select" id="nai_noise">
                                        ${NOVELAI_NOISE_SCHEDULES.map(n => `<option value="${escapeHtml(n.id)}" ${nai.noiseSchedule === n.id ? 'selected' : ''}>${escapeHtml(n.label)}</option>`).join('')}
                                    </select>
                                </label>
                                <label class="qin-field">
                                    <span>步数 Steps</span>
                                    <input type="number" class="qin-input mono" id="nai_steps" value="${nai.steps ?? 28}" min="1" max="50" />
                                </label>
                                <label class="qin-field">
                                    <span>CFG Scale</span>
                                    <input type="number" class="qin-input mono" id="nai_scale" value="${nai.scale ?? 5.5}" step="0.1" min="0" max="20" />
                                </label>
                                <label class="qin-field">
                                    <span>CFG Rescale</span>
                                    <input type="number" class="qin-input mono" id="nai_rescale" value="${nai.cfgRescale ?? 0}" step="0.05" min="0" max="1" />
                                </label>
                            </div>

                            <div class="qin-two-col" style="margin-top:12px;">
                                <label class="qin-field">
                                    <span>UC Preset</span>
                                    <select class="qin-select" id="nai_uc_preset">
                                        ${NOVELAI_UC_PRESETS.map(u => `<option value="${u.id}" ${Number(nai.ucPreset ?? 0) === u.id ? 'selected' : ''}>${escapeHtml(u.label)}</option>`).join('')}
                                    </select>
                                </label>
                                <div class="qin-check-row" style="align-self:end;padding-bottom:6px;">
                                    <label class="qin-check-mini"><input type="checkbox" id="nai_anlas_guard" ${nai.anlasGuard !== false ? 'checked' : ''} /><span>Opus 免费保护</span></label>
                                    <label class="qin-check-mini"><input type="checkbox" id="nai_quality" ${nai.qualityToggle !== false ? 'checked' : ''} /><span>画质增强</span></label>
                                    <label class="qin-check-mini"><input type="checkbox" id="nai_variety" ${nai.varietyPlus ? 'checked' : ''} /><span>Variety+</span></label>
                                    <label class="qin-check-mini"><input type="checkbox" id="nai_global_affix" ${nai.useGlobalAffixes !== false ? 'checked' : ''} /><span>沿用全局前后缀</span></label>
                                    ${
                                        isV3
                                            ? `<label class="qin-check-mini"><input type="checkbox" id="nai_smea" ${nai.smea ? 'checked' : ''} /><span>V3 SMEA</span></label>
                                               <label class="qin-check-mini"><input type="checkbox" id="nai_smea_dyn" ${nai.smeaDyn ? 'checked' : ''} /><span>DYN</span></label>`
                                            : ''
                                    }
                                </div>
                            </div>

                            <label class="qin-field" style="margin-top:12px;">
                                <span>NovelAI 独立负面提示词</span>
                                <textarea id="nai_neg" class="qin-textarea" rows="3">${escapeHtml(nai.negativePrompt || '')}</textarea>
                            </label>
                        `
                            : `
                            <div class="qin-panel-head">
                                <div>
                                    <h2>多账号与数据隔离</h2>
                                    <span class="qin-meta-dim">支持本地单账号免密（含本地多工作空间）与局域网/公网多账号密码隔离模式，每个账号文件独立存储于 <code>data/users/&lt;uid&gt;/</code></span>
                                </div>
                                <button type="button" class="qin-btn qin-btn-primary" id="eng_open_account_mgr">${icon('shield', 14)} 管理账号与切换模式</button>
                            </div>

                            <div class="qin-divider"></div>

                            <div class="qin-panel-head">
                                <div>
                                    <h2>精修审图模型</h2>
                                    <span class="qin-meta-dim">可选配置：不填也可直接使用本地空间几何直编译</span>
                                </div>
                                <div class="qin-btn-group">
                                    <label class="qin-check-mini">
                                        <input type="checkbox" id="dir_cfg_use_vision" ${dcfg.useVisionApi ? 'checked' : ''} />
                                        <span>默认启用 AI 视觉审片</span>
                                    </label>
                                    <button type="button" class="qin-btn qin-btn-primary" id="dir_cfg_fetch_models">
                                        ${icon('refresh', 14)} <span>拉取模型</span>
                                    </button>
                                </div>
                            </div>

                            <div class="qin-two-col">
                                <label class="qin-field">
                                    <span>视觉接口协议</span>
                                    <select class="qin-select" id="dir_cfg_provider">
                                        <option value="gemini" ${visionConnection.provider === 'gemini' ? 'selected' : ''}>Google Gemini 原生协议</option>
                                        <option value="openai_compat" ${visionConnection.provider === 'openai_compat' ? 'selected' : ''}>OpenAI 兼容多模态</option>
                                    </select>
                                </label>
                                <div class="qin-field">
                                    <label for="dir_cfg_model">视觉模型名称</label>
                                    <input type="text" class="qin-input mono" id="dir_cfg_model" value="${escapeHtml(dcfg.visionModel ?? 'gemini-2.5-flash')}" placeholder="手填模型 ID" />
                                    <select class="qin-select mono" id="dir_cfg_model_list" aria-label="从已拉取的列表选择视觉模型" hidden></select>
                                </div>
                                <label class="qin-field">
                                    <span>API Base URL</span>
                                    <input type="text" class="qin-input mono" id="dir_cfg_baseurl" value="${escapeHtml(dcfg.visionBaseUrl || '')}" placeholder="留空使用官方地址" />
                                </label>
                                <label class="qin-field">
                                    <span>API Key</span>
                                    <input type="password" class="qin-input mono" id="dir_cfg_apikey" value="${escapeHtml(dcfg.visionApiKey || '')}" autocomplete="off" />
                                </label>
                            </div>
                            <div id="dir_cfg_model_status" class="qin-meta-dim" role="status" style="margin-top:8px;"></div>

                            <div class="qin-divider"></div>

                            <div class="qin-panel-head">
                                <div>
                                    <h2>局域网访问与备份</h2>
                                    <span class="qin-meta-dim">支持同局域网多设备登录，以及导入旧版 SillyTavern st-comfy-auto 配置</span>
                                </div>
                                <div class="qin-btn-group">
                                    <button type="button" class="qin-btn" id="eng_export_all_cfg">${icon('download', 14)} 导出全量配置</button>
                                    <button type="button" class="qin-btn qin-btn-soft" id="eng_import_stlp_btn">${icon('upload', 14)} 导入配置 / STLP</button>
                                    <input type="file" id="eng_import_file" accept=".json" hidden />
                                </div>
                            </div>

                            <div class="qin-lan-box">
                                ${
                                    lanUrls.length > 0
                                        ? lanUrls
                                              .map(
                                                  u => `
                                            <div class="qin-lan-item">
                                                <span class="qin-meta-dim">局域网直连：</span>
                                                <code class="mono">${escapeHtml(u)}</code>
                                                <button type="button" class="qin-btn-xs" data-copy-url="${escapeHtml(u)}">${icon('copy', 11)} 复制链接</button>
                                            </div>
                                        `,
                                              )
                                              .join('')
                                        : `<span class="qin-meta-dim">本机地址：http://127.0.0.1:${store.health?.port || 3888}</span>`
                                }
                            </div>
                        `
                }
            </div>
        </div>
    `;

    root.querySelector('#eng_subtabs')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-sub]');
        if (!btn) return;
        activeSubTab = btn.dataset.sub;
        renderEnginesView(root, ctx);
    });
    if (activeSubTab === 'agent') bindAgentSettings();

    // LLM 子页事件
    root.querySelector('#llm_profile_select')?.addEventListener('change', e => {
        store.updateConfig(c => (c.llm.activeProfileId = e.target.value), { immediate: true });
    });
    root.querySelector('#llm_add_profile')?.addEventListener('click', () => {
        const name = prompt('新建 LLM API 档案名称（例如：DeepSeek V3 / Claude 中转）：');
        if (!name?.trim()) return;
        const id = `llm_${Date.now()}`;
        store.updateConfig(c => {
            c.llm.profiles.push({
                id,
                name: name.trim(),
                provider: 'openai_compat',
                baseUrl: 'https://api.openai.com/v1',
                apiKey: '',
                model: '',
            });
            c.llm.activeProfileId = id;
        }, { immediate: true });
        showToast(`已新增 LLM 档案「${name.trim()}」`, 'success');
    });
    root.querySelector('#llm_del_profile')?.addEventListener('click', () => {
        if (!activeLlm || !confirm(`确定删除 LLM 档案「${activeLlm.name}」吗？`)) return;
        store.updateConfig(c => {
            c.llm.profiles = c.llm.profiles.filter(p => p.id !== activeLlm.id);
            c.llm.activeProfileId = c.llm.profiles[0]?.id || '';
        }, { immediate: true });
    });

    const bindLlm = (sel, key) => {
        root.querySelector(sel)?.addEventListener('change', e => {
            store.updateConfig(c => {
                const p = c.llm.profiles.find(x => x.id === c.llm.activeProfileId) || c.llm.profiles[0];
                if (p) p[key] = e.target.value.trim();
            }, { immediate: true });
        });
    };
    bindLlm('#llm_p_name', 'name');
    bindLlm('#llm_p_provider', 'provider');
    bindLlm('#llm_p_url', 'baseUrl');
    bindLlm('#llm_p_key', 'apiKey');
    bindLlm('#llm_p_model', 'model');

    const doFetchLlm = async () => {
        const p = { ...store.getActiveLlmProfile() };
        const workspaceId = store.auth.user?.userId;
        const res = await studioApi.fetchLlmModels({ provider: p.provider, baseUrl: p.baseUrl, apiKey: p.apiKey });
        const list = Array.isArray(res.models) ? res.models : [];
        if (store.auth.user?.userId === workspaceId) saveLlmModelCatalog(p, list, workspaceId);
        return list;
    };
    root.querySelector('#llm_fetch_models')?.addEventListener('click', async () => {
        if (!store.getActiveLlmProfile()) return;
        try {
            showToast('正在通过服务端免跨域代理拉取模型列表...', 'info');
            const list = await doFetchLlm();
            renderEnginesView(root, ctx);
            showToast(`连通成功！共获取到 ${list.length} 个可用模型，可在模型框下拉选择`, 'success');
        } catch (err) {
            showToast(err?.message || '拉取模型失败，请检查地址与 API Key', 'error', 5000);
        }
    });
    // 点击模型框展示全部候选；刷新后无缓存则静默拉取并直接回填
    bindDatalistDropdown(root.querySelector('#llm_p_model'), {
        getOptions: () => loadLlmModelCatalog(store.getActiveLlmProfile()),
        onNeedLoad: async () => {
            const p = store.getActiveLlmProfile();
            return p?.baseUrl && p?.apiKey ? doFetchLlm() : [];
        },
    });

    root.querySelector('#llm_user_name')?.addEventListener('change', e => {
        store.updateConfig(c => (c.llm.userName = e.target.value.trim() || '导演'), { immediate: true });
    });
    root.querySelector('#llm_user_persona')?.addEventListener('change', e => {
        store.updateConfig(c => (c.llm.userPersona = e.target.value.trim()), { immediate: true });
    });

    // 云端图视中转子页事件
    root.querySelector('#cloud_protocol_import')?.addEventListener('click', () => openCloudProtocolImport(workspaceId));
    root.querySelector('#cloud_protocol_copy_prompt')?.addEventListener('click', async event => {
        const button = event.currentTarget;
        button.disabled = true;
        try { await copyCloudProtocolPrompt(workspaceId); }
        catch (err) { showToast(err?.message || '无法获取转换提示词。', 'error'); }
        finally { button.disabled = false; }
    });
    root.querySelectorAll('[data-cloud-protocol-export]').forEach(button => button.addEventListener('click', async () => {
        const kind = button.dataset.cloudProtocolExport;
        const profile = kind === 'image' ? store.getActiveCloudImageProfile() : store.getActiveCloudVideoProfile();
        button.disabled = true;
        try { await openCloudProtocolExport(profile, kind, workspaceId); }
        catch (err) { showToast(err?.message || '无法导出渠道协议。', 'error'); }
        finally { button.disabled = false; }
    }));
    bindCloudProtocolEditor(root, activeCloudImg, 'image', workspaceId);
    bindCloudProtocolEditor(root, activeCloudVid, 'video', workspaceId);
    bindCloudRecovery(root, activeCloudImg, 'image', workspaceId);
    bindCloudRecovery(root, activeCloudVid, 'video', workspaceId);
    root.querySelector('#cloud_allow_parallel')?.addEventListener('change', e => {
        queueEngine.setCloudParallel(e.target.checked);
    });
    root.querySelector('#cimg_activate_eng')?.addEventListener('click', () => {
        store.updateConfig(c => (c.imageEngine = 'cloud_api'), { immediate: true });
        showToast('已切换全局生图引擎为「云端中转 API」', 'success');
    });
    root.querySelector('#cvid_activate_eng')?.addEventListener('click', () => {
        store.updateConfig(c => (c.videoEngine = 'cloud_api'), { immediate: true });
        showToast('已切换全局视频引擎为「云端中转 API」', 'success');
    });

    root.querySelector('#cimg_tpl_bar')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-cimg-tpl]');
        if (!btn) return;
        const tpl = CLOUD_IMAGE_TEMPLATES.find(t => t.key === btn.dataset.cimgTpl);
        if (!tpl) return;
        const id = `cimg_${Date.now()}`;
        store.updateConfig(c => {
            c.cloud.imageProfiles.push({ id, ...JSON.parse(JSON.stringify(tpl)), apiKey: '' });
            c.cloud.activeImageProfileId = id;
        }, { immediate: true });
        showToast(`已按模板新建生图档案「${tpl.name}」`, 'success');
    });

    root.querySelector('#cvid_tpl_bar')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-cvid-tpl]');
        if (!btn) return;
        const tpl = CLOUD_VIDEO_TEMPLATES.find(t => t.key === btn.dataset.cvidTpl);
        if (!tpl) return;
        const id = `cvid_${Date.now()}`;
        store.updateConfig(c => {
            c.cloud.videoProfiles.push({ id, ...JSON.parse(JSON.stringify(tpl)), apiKey: '' });
            c.cloud.activeVideoProfileId = id;
        }, { immediate: true });
        showToast(`已按模板新建视频档案「${tpl.name}」`, 'success');
    });

    root.querySelector('#cimg_profile_select')?.addEventListener('change', e => {
        store.updateConfig(c => (c.cloud.activeImageProfileId = e.target.value), { immediate: true });
    });
    root.querySelector('#cimg_del_profile')?.addEventListener('click', () => {
        if (!activeCloudImg || !confirm(`确定删除云端生图档案「${activeCloudImg.name}」吗？`)) return;
        store.updateConfig(c => {
            c.cloud.imageProfiles = c.cloud.imageProfiles.filter(p => p.id !== activeCloudImg.id);
            c.cloud.activeImageProfileId = c.cloud.imageProfiles[0]?.id || '';
        }, { immediate: true });
    });

    root.querySelector('#cvid_profile_select')?.addEventListener('change', e => {
        store.updateConfig(c => (c.cloud.activeVideoProfileId = e.target.value), { immediate: true });
    });
    root.querySelector('#cvid_del_profile')?.addEventListener('click', () => {
        if (!activeCloudVid || !confirm(`确定删除云端视频档案「${activeCloudVid.name}」吗？`)) return;
        store.updateConfig(c => {
            c.cloud.videoProfiles = c.cloud.videoProfiles.filter(p => p.id !== activeCloudVid.id);
            c.cloud.activeVideoProfileId = c.cloud.videoProfiles[0]?.id || '';
        }, { immediate: true });
    });

    const bindCloudImg = (sel, key, transform = v => v.trim()) => {
        root.querySelector(sel)?.addEventListener('change', e => {
            store.updateConfig(c => {
                const p = c.cloud.imageProfiles.find(x => x.id === c.cloud.activeImageProfileId) || c.cloud.imageProfiles[0];
                if (p) setCloudProfileField(p, key, transform(e.target.value));
            }, { immediate: true });
        });
    };
    bindCloudImg('#cimg_name', 'name');
    root.querySelector('#cimg_protocol')?.addEventListener('change', e => {
        const protocol = e.target.value;
        store.updateConfig(c => {
            const p = c.cloud.imageProfiles.find(x => x.id === c.cloud.activeImageProfileId) || c.cloud.imageProfiles[0];
            if (!p) return;
            if (protocol === MUPIXART_SD55_PROTOCOL && p.protocol !== protocol && mupixartTemplate) {
                let priorOrigin = '';
                try { priorOrigin = new URL(p.baseUrl).origin; } catch { /* 旧档案的地址可留空。 */ }
                if (priorOrigin !== new URL(MUPIXART_SD55_BASE_URL).origin) p.apiKey = '';
                p.baseUrl = MUPIXART_SD55_BASE_URL;
                p.model = mupixartTemplate.model;
                if (!MUPIXART_SD55_RESOLUTIONS.some(option => option.value === p.resolution)) p.resolution = mupixartTemplate.resolution;
            }
            if (p.protocol === MUPIXART_SD55_PROTOCOL && protocol !== p.protocol) p.apiKey = '';
            p.protocol = protocol;
        }, { immediate: true });
    });
    if (!mupixartActive && !declaredImage) bindCloudImg('#cimg_url', 'baseUrl');
    bindCloudImg('#cimg_key', 'apiKey');
    bindCloudImg('#cimg_model', 'model');
    bindCloudImg('#cimg_sizemode', 'sizeMode');
    bindCloudImg('#cimg_editmode', 'editMode');
    bindCloudImg('#cimg_submit_path', 'submitPath');
    bindCloudImg('#cimg_reffield', 'refField');
    bindCloudImg('#cimg_quality', 'quality');
    bindCloudImg('#cimg_extra_json', 'extraBodyText', v => v);
    bindCloudImg('#cimg_resolution', 'resolution', v => v === '2k' ? '2k' : '1k');
    const mupixartRefs = root.querySelector('#cimg_ref_urls');
    mupixartRefs?.addEventListener('input', () => mupixartRefs.setCustomValidity(''));
    mupixartRefs?.addEventListener('change', () => {
        let urls;
        try { urls = parseMupixartReferenceUrls(mupixartRefs.value); }
        catch (error) {
            const message = error?.message || '请填写有效的公网图片 URL';
            mupixartRefs.setCustomValidity(message);
            mupixartRefs.reportValidity();
            showToast(message, 'warn');
            return;
        }
        store.updateConfig(c => {
            const p = c.cloud.imageProfiles.find(x => x.id === activeCloudImg.id);
            if (p?.protocol === MUPIXART_SD55_PROTOCOL) p.referenceUrlsText = urls.join('\n');
        }, { immediate: true });
    });
    root.querySelector('#cimg_poll_path')?.addEventListener('change', e => {
        store.updateConfig(c => {
            const p = c.cloud.imageProfiles.find(x => x.id === c.cloud.activeImageProfileId) || c.cloud.imageProfiles[0];
            if (!p) return;
            if (p.protocol === 'async_image_task') p.pollPath = e.target.value.trim();
            else p.editPath = e.target.value.trim();
        }, { immediate: true });
    });

    const bindCloudVid = (sel, key, transform = v => v.trim()) => {
        root.querySelector(sel)?.addEventListener('change', e => {
            store.updateConfig(c => {
                const p = c.cloud.videoProfiles.find(x => x.id === c.cloud.activeVideoProfileId) || c.cloud.videoProfiles[0];
                if (p) setCloudProfileField(p, key, transform(e.target.value));
            }, { immediate: true });
        });
    };
    bindCloudVid('#cvid_name', 'name');
    bindCloudVid('#cvid_protocol', 'protocol');
    if (!declaredVideo) bindCloudVid('#cvid_url', 'baseUrl');
    bindCloudVid('#cvid_key', 'apiKey');
    bindCloudVid('#cvid_model', 'model');
    bindCloudVid('#cvid_dur', 'duration', v => Math.max(2, Math.min(30, Number(v) || 5)));
    bindCloudVid('#cvid_res', 'resolution');
    bindCloudVid('#cvid_ratio', 'aspectRatio');
    bindCloudVid('#cvid_submit_path', 'submitPath');
    bindCloudVid('#cvid_poll_path', 'pollPath');
    bindCloudVid('#cvid_frame_field', 'firstFrameField');
    bindCloudVid('#cvid_submit_mode', 'submitMode');
    bindCloudVid('#cvid_retrieve_path', 'retrievePath');
    bindCloudVid('#cvid_extra_json', 'extraBodyText', v => v);

    const requestCloudModels = async (profile, isVideo) => {
        await waitForCloudProfileSave(workspaceId);
        return studioApi.fetchLlmModels({ cloudProfile: { id: profile.id, kind: isVideo ? 'video' : 'image' } });
    };
    const cloudModelOptions = ({ models, modelLabels }) => (Array.isArray(models) ? models : [])
        .map(id => modelLabels && Object.hasOwn(modelLabels, id) && modelLabels[id] !== id ? { value: id, label: modelLabels[id] } : id);
    const fetchCloudModelsFor = async (profile, isVideo) => {
        if (!profile || profile.protocol === MUPIXART_SD55_PROTOCOL) return;
        try {
            showToast('正在通过服务端免跨域拉取中转模型列表...', 'info');
            const res = await requestCloudModels(profile, isVideo);
            const list = cloudModelOptions(res);
            saveModels(isVideo ? 'cvid' : 'cimg', profile.id, list);
            renderEnginesView(root, ctx);
            showToast(res.configuredOnly ? '当前渠道协议未声明模型列表接口，可以直接填写模型 ID。'
                : `已拉取 ${list.length} 个模型，可在模型 ID 框中选择。`, 'success');
        } catch (err) {
            showToast(err?.message || '拉取模型失败（部分中转未开放 /models，可直接手填模型 ID 使用）', 'warn', 5500);
        }
    };
    const silentCloudFetch = (getProfile, isVideo) => async () => {
        const profile = getProfile();
        if (!profile?.baseUrl || (!profile.apiKey && profile.protocolConfig?.auth?.type !== 'none') || profile.protocol === MUPIXART_SD55_PROTOCOL) return [];
        const res = await requestCloudModels(profile, isVideo);
        const list = cloudModelOptions(res);
        saveModels(isVideo ? 'cvid' : 'cimg', profile.id, list);
        return list;
    };
    bindDatalistDropdown(root.querySelector('#cimg_model'), {
        getOptions: () => loadModels('cimg', store.getActiveCloudImageProfile()?.id),
        onNeedLoad: silentCloudFetch(() => store.getActiveCloudImageProfile(), false),
    });
    bindDatalistDropdown(root.querySelector('#cvid_model'), {
        getOptions: () => loadModels('cvid', store.getActiveCloudVideoProfile()?.id),
        onNeedLoad: silentCloudFetch(() => store.getActiveCloudVideoProfile(), true),
    });
    root.querySelector('#cimg_fetch_models')?.addEventListener('click', () => fetchCloudModelsFor(store.getActiveCloudImageProfile(), false));
    root.querySelector('#cvid_fetch_models')?.addEventListener('click', () => fetchCloudModelsFor(store.getActiveCloudVideoProfile(), true));

    // ComfyUI 子页事件
    bindComfyPrivatePanel(root);
    root.querySelector('#eng_probe_all')?.addEventListener('click', async () => {
        showToast('正在探测 ComfyUI GPU 显存与排队状态...', 'info');
        await store.refreshComfyStats();
        showToast(store.comfyStats.image.ok ? 'ComfyUI 算力节点连接正常' : '部分节点未响应', store.comfyStats.image.ok ? 'success' : 'warn');
    });
    root.querySelector('#eng_img_url')?.addEventListener('change', e => { store.updateConfig(c => (c.comfyUrl = e.target.value.trim() || 'http://127.0.0.1:8188'), { immediate: true }); syncClientUrls(); });
    root.querySelector('#eng_vid_url')?.addEventListener('change', e => { store.updateConfig(c => (c.video.comfyUrl = e.target.value.trim()), { immediate: true }); syncClientUrls(); });
    root.querySelector('#eng_dir_url')?.addEventListener('change', e => { store.updateConfig(c => (c.director.comfyUrl = e.target.value.trim()), { immediate: true }); syncClientUrls(); });
    root.querySelector('#eng_add_endpoint')?.addEventListener('click', () => {
        const name = prompt('节点名称：');
        if (!name?.trim()) return;
        const url = prompt('ComfyUI 地址：', 'http://127.0.0.1:8188');
        if (!url?.trim()) return;
        store.updateConfig(c => { c.endpoints = [...(c.endpoints || []), { id: `ep_${Date.now()}`, name: name.trim(), url: url.trim(), role: 'both' }]; }, { immediate: true });
    });
    root.querySelector('#eng_endpoints_list')?.addEventListener('click', e => {
        const imgBtn = e.target.closest('[data-ep-use-img]');
        if (imgBtn) { const ep = store.config.endpoints[Number(imgBtn.dataset.epUseImg)]; if (ep) { store.updateConfig(c => (c.comfyUrl = ep.url), { immediate: true }); syncClientUrls(); showToast(`生图端已切至：${ep.name}`, 'success'); } return; }
        const vidBtn = e.target.closest('[data-ep-use-vid]');
        if (vidBtn) { const ep = store.config.endpoints[Number(vidBtn.dataset.epUseVid)]; if (ep) { store.updateConfig(c => (c.video.comfyUrl = ep.url), { immediate: true }); syncClientUrls(); showToast(`视频端已切至：${ep.name}`, 'success'); } return; }
        const dirBtn = e.target.closest('[data-ep-use-dir]');
        if (dirBtn) { const ep = store.config.endpoints[Number(dirBtn.dataset.epUseDir)]; if (ep) { store.updateConfig(c => (c.director.comfyUrl = ep.url), { immediate: true }); syncClientUrls(); showToast(`精修端已切至：${ep.name}`, 'success'); } return; }
        const delBtn = e.target.closest('[data-ep-del]');
        if (delBtn) store.updateConfig(c => c.endpoints.splice(Number(delBtn.dataset.epDel), 1), { immediate: true });
    });
    root.querySelector('#eng_img_timeout')?.addEventListener('change', e => store.updateConfig(c => (c.imageTimeoutSec = Math.max(0, Number(e.target.value) || 0)), { immediate: true }));
    root.querySelector('#eng_vid_timeout')?.addEventListener('change', e => store.updateConfig(c => (c.video.timeoutSec = Math.max(0, Number(e.target.value) || 0)), { immediate: true }));
    root.querySelectorAll('[data-img-to]').forEach(btn => btn.addEventListener('click', () => store.updateConfig(c => (c.imageTimeoutSec = Number(btn.dataset.imgTo)), { immediate: true })));
    root.querySelectorAll('[data-vid-to]').forEach(btn => btn.addEventListener('click', () => store.updateConfig(c => (c.video.timeoutSec = Number(btn.dataset.vidTo)), { immediate: true })));

    // NovelAI 子页
    const bindNai = (sel, key, transform = v => v) => {
        root.querySelector(sel)?.addEventListener('change', e => {
            const val = e.target.type === 'checkbox' ? e.target.checked : transform(e.target.value);
            store.updateConfig(c => (c.novelai[key] = val), { immediate: true });
        });
    };
    bindNai('#nai_api_key', 'apiKey', v => v.trim());
    bindNai('#nai_api_url', 'apiUrl', v => v.trim());
    bindNai('#nai_model', 'model');
    bindNai('#nai_custom_model', 'customModel', v => v.trim());
    bindNai('#nai_sampler', 'sampler');
    bindNai('#nai_noise', 'noiseSchedule');
    bindNai('#nai_steps', 'steps', v => Math.max(1, Math.min(50, Number(v) || 28)));
    bindNai('#nai_scale', 'scale', v => Math.max(0, Math.min(20, Number(v) || 5.5)));
    bindNai('#nai_rescale', 'cfgRescale', v => Math.max(0, Math.min(1, Number(v) || 0)));
    bindNai('#nai_uc_preset', 'ucPreset', v => Number(v) || 0);
    bindNai('#nai_anlas_guard', 'anlasGuard');
    bindNai('#nai_quality', 'qualityToggle');
    bindNai('#nai_variety', 'varietyPlus');
    bindNai('#nai_global_affix', 'useGlobalAffixes');
    bindNai('#nai_smea', 'smea');
    bindNai('#nai_smea_dyn', 'smeaDyn');
    bindNai('#nai_neg', 'negativePrompt');
    root.querySelector('#nai_test_btn')?.addEventListener('click', async () => {
        const key = store.config.novelai?.apiKey?.trim();
        if (!key) return showToast('请先填入 NovelAI API Token', 'warn');
        try {
            showToast('正在查询 NovelAI 订阅与 Anlas 余额...', 'info');
            const st = await novelAiClient.testConnection({ apiKey: key, subscriptionUrl: store.config.novelai?.subscriptionUrl || '' });
            naiStatusCache = st;
            renderEnginesView(root, ctx);
            showToast(`连接成功：${st.tierLabel} · 余额 ${st.anlas} Anlas`, 'success');
        } catch (err) {
            showToast(err?.message || '连接失败', 'error', 5000);
        }
    });

    // 导演 API 与多账号
    root.querySelector('#eng_open_account_mgr')?.addEventListener('click', () => ctx.openAccountManager());
    root.querySelector('#dir_cfg_use_vision')?.addEventListener('change', e => store.updateConfig(c => (c.director.useVisionApi = e.target.checked), { immediate: true }));
    updateDirectorCatalogControls(root);
    for (const [id, key] of [
        ['dir_cfg_provider', 'visionProvider'],
        ['dir_cfg_baseurl', 'visionBaseUrl'],
        ['dir_cfg_apikey', 'visionApiKey'],
        ['dir_cfg_model', 'visionModel'],
        ['dir_cfg_model_list', 'visionModel'],
    ]) {
        root.querySelector(`#${id}`)?.addEventListener('change', e => {
            const value = e.target.value.trim();
            if (id === 'dir_cfg_model_list' && !value) return;
            store.updateConfig(c => (c.director[key] = value), { immediate: true, topic: 'engines_silent' });
            if (id === 'dir_cfg_model_list') {
                root.querySelector('#dir_cfg_model').value = value;
            } else {
                if (key !== 'visionModel') directorModelCatalog = null;
                updateDirectorCatalogControls(root);
            }
        });
    }

    root.querySelector('#dir_cfg_fetch_models')?.addEventListener('click', async () => {
        const connection = getDirectorConnection(dcfg);
        if (!connection.apiKey) {
            showToast('请先填写精修审图模型的 API Key', 'warn');
            root.querySelector('#dir_cfg_apikey')?.focus();
            return;
        }
        const request = { config: dcfg, workspaceId: store.auth.user?.userId, connection, loading: true, models: [], error: '' };
        directorModelCatalog = request;
        updateDirectorCatalogControls(root);
        try {
            const { models } = await studioApi.fetchLlmModels(connection);
            request.models = Array.isArray(models) ? [...new Set(models.filter(model => typeof model === 'string' && model.trim()))] : [];
        } catch (err) {
            request.error = String(err?.message || '请检查 API 地址和 Key')
                .replaceAll(connection.apiKey, '[已隐藏]')
                .replaceAll(encodeURIComponent(connection.apiKey), '[已隐藏]')
                .slice(0, 280);
        } finally {
            request.loading = false;
            if (getDirectorCatalog(store.config.director) === request) updateDirectorCatalogControls(root);
        }
    });

    root.querySelectorAll('[data-copy-url]').forEach(btn => {
        btn.addEventListener('click', async () => {
            const ok = await copyTextToClipboard(btn.dataset.copyUrl);
            showToast(ok ? '已复制局域网访问链接' : '复制失败', ok ? 'success' : 'warn');
        });
    });
    root.querySelector('#eng_export_all_cfg')?.addEventListener('click', () => {
        const blob = new Blob([JSON.stringify(store.config, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `qin_tushi_studio_config_${Date.now()}.json`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        showToast('已导出全量配置备份', 'success');
    });
    const impInput = root.querySelector('#eng_import_file');
    root.querySelector('#eng_import_stlp_btn')?.addEventListener('click', () => impInput?.click());
    impInput?.addEventListener('change', async () => {
        const f = impInput.files?.[0];
        if (!f) return;
        try {
            store.importLegacyStlpSettings(JSON.parse(await f.text()));
            syncClientUrls();
            showToast('配置已导入并持久化', 'success');
        } catch (err) {
            showToast(`导入失败：${err?.message || err}`, 'error');
        }
    });
}
