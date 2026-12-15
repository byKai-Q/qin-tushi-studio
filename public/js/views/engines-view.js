/**
 * 视图：连接与引擎中心（Engines & Connections）
 * 四大清爽子页：
 * 1. AI 大语言模型 API（多档案管理、OpenAI 兼容 / Anthropic / Gemini、/models 拉取、玩家人设 {{user}}）
 * 2. ComfyUI 算力与超时（图/视频/导演三端地址、书签、GPU 显存监测、独立超时）
 * 3. NovelAI 旗舰引擎（V5/V4.5/V4/V3、Anlas 查验、Opus 保护）
 * 4. 视觉导演、多账号与迁移（AI 审片视觉 API、多账号隔离入口、局域网地址、STLP 迁移）
 */

import { t } from '../i18n.js';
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
    CLOUD_PROTOCOLS_EN,
    CLOUD_TEMPLATE_NAMES_EN,
    MUPIXART_SD55_PROTOCOL,
    MUPIXART_SD55_BASE_URL,
    MUPIXART_SD55_RESOLUTIONS,
    parseMupixartReferenceUrls,
} from '../core/cloud-presets.js';
import { CUSTOM_MEDIA_PROTOCOL as CUSTOM_CLOUD_PROTOCOL, cloudVideoReferenceSettings } from '../core/cloud-media-inputs.js';
import { CLOUD_MEDIA_PROTOCOL_CONVERSION_PROMPT } from '../core/cloud-channel-format.js';
import { formatDurationHint } from '../core/comfy-client.js';
import { resolveDirectorVisionProfile, store } from '../state.js';
import { studioApi } from '../api.js';
import { novelAiClient, queueEngine, syncClientUrls } from '../queue-engine.js';
import { escapeHtml, formatBytes, formatTimeAgo, copyTextToClipboard, downloadTextFile } from '../canvas-utils.js';
import { icon } from '../icons.js';
import { showToast, bindDatalistDropdown, renderDatalistOptions } from '../ui-kit.js';
import { removeAfterExit } from '../motion.js';
import { renderAgentSettingsHtml, bindAgentSettings } from './agent-settings.js';
import { bindTrustHints } from './trust-dialog.js';
import { renderComfyPrivatePanel, bindComfyPrivatePanel } from './comfy-private-panel.js';
import { bindModelPicker, llmProtocolLabel, loadLlmModelCatalog, renderModelPicker, saveLlmModelCatalog } from '../model-picker.js';

let activeSubTab = 'llm'; // 'llm' | 'agent' | 'cloud' | 'comfy' | 'novelai' | 'director_lan'
let naiStatusCache = null;
let directorModelCatalog = null;
const cloudRecoveries = new Map();
const recoveryTaskPhaseLabels = {
    get accepted() { return t('已受理', 'Accepted'); },
    get result_ready() { return t('成图待取', 'Result ready'); },
    get saved() { return t('已入库', 'Saved to library'); },
    get failed() { return t('生成失败', 'Generation failed'); },
};
const cloudMediaKindLabels = {
    get image() { return t('生图', 'Image'); },
    get video() { return t('视频', 'Video'); },
};

async function waitForCloudProfileSave(workspaceId) {
    try { await store.flushConfigSave(); }
    catch { throw new Error(t('云端档案保存失败，请检查工作室连接后重试。', "Failed to save cloud profile. Check your Studio connection and try again.")); }
    if (store.auth.user?.userId !== workspaceId) throw new Error(t('工作区已切换，请在当前工作区重新操作。', "Workspace changed. Retry in the current workspace."));
}

function cloudProtocolOptions(protocols, current) {
    const choices = protocols.filter(protocol => protocol.id !== CUSTOM_CLOUD_PROTOCOL);
    if (current?.protocol === CUSTOM_CLOUD_PROTOCOL) choices.push({ id: CUSTOM_CLOUD_PROTOCOL, label: t('通用渠道协议（JSON）', "Universal channel protocol (JSON)") });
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
        <button type="button" class="qin-icon-btn" data-cloud-close aria-label="${t("关闭", "Close")}">${icon('x', 15)}</button>
    </header>${body}`;
    dialog.querySelector('[data-cloud-close]').addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => removeAfterExit(dialog), { once: true });
    document.body.append(dialog);
    dialog.showModal();
    return dialog;
}

function openCloudProtocolImport(workspaceId) {
    const dialog = openCloudProtocolDialog(t('导入渠道协议', "Import channel protocol"), `
        <form class="qin-cloud-protocol-form">
            <label class="qin-field"><span>${t("配置文件（JSON）", "Configuration file (JSON)")}</span><input type="file" name="file" accept=".json,application/json" /></label>
            <label class="qin-field"><span>${t("协议内容或配置链接", "Protocol content or configuration link")}</span>
                <textarea class="qin-textarea mono" name="source" rows="6" placeholder="${t("粘贴协议 JSON 或 qin-cloud-media://import#… 配置链接", "Paste protocol JSON or a qin-cloud-media://import#… configuration link")}" required></textarea>
            </label>
            <div class="qin-box qin-cloud-protocol-form" data-protocol-preview hidden>
                <strong data-protocol-summary></strong>
                <p class="qin-meta-dim mono" data-protocol-base></p>
                <label class="qin-field" data-protocol-key><span>${t("API Key（可稍后填写）", "API key (optional for now)")}</span>
                    <input type="password" class="qin-input mono" name="apiKey" autocomplete="new-password" />
                </label>
            </div>
            <p class="qin-meta-dim" role="status"></p>
            <div class="qin-btn-group"><button type="submit" class="qin-btn qin-btn-primary">${t("检查协议", "Validate protocol")}</button></div>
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
        action.textContent = t('检查协议', "Validate protocol");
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
        catch { status.textContent = t('无法读取这个配置文件，请重新选择或粘贴内容。', "Could not read the file. Select it again or paste its contents."); }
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
                status.textContent = t('正在检查协议…', "Validating protocol…");
                const { profile, kind } = await studioApi.importCloudProtocol(form.elements.source.value.trim(), { workspaceId, signal: controller.signal });
                if (!profile || !cloudMediaKindLabels[kind]) throw new Error(t('导入未返回可用的渠道档案。', "Import returned no usable channel profile."));
                const id = profile.id || `cloud_${kind}_${crypto.randomUUID?.() || Date.now()}`;
                draft = { profile, kind, id };
                preview.querySelector('[data-protocol-summary]').textContent = `${cloudMediaKindLabels[kind]} · ${profile.name || t('未命名档案', "Untitled profile")}`;
                preview.querySelector('[data-protocol-base]').textContent = [profile.baseUrl, profile.model].filter(Boolean).join(' · ');
                preview.querySelector('[data-protocol-key]').hidden = profile.protocolConfig?.auth?.type === 'none';
                preview.hidden = false;
                action.textContent = t('保存档案', "Save profile");
                status.textContent = t('协议检查通过。保存后可选用此档案。', "Protocol validated. This profile will be available after saving.");
                return;
            }
            status.textContent = t('正在保存档案…', "Saving profile…");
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
            showToast(t(`已保存${cloudMediaKindLabels[kind]}档案「${profile.name}」`, t.format`Saved ${cloudMediaKindLabels[kind].toLowerCase()} profile "${profile.name}"`), 'success');
            requestAnimationFrame(() => document.getElementById(kind === 'image' ? 'cimg_profile_select' : 'cvid_profile_select')?.scrollIntoView({ block: 'nearest' }));
        } catch (err) {
            if (err?.name !== 'AbortError') status.textContent = err?.message || t('协议处理失败。', "Protocol processing failed.");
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
    if (!json || !url) throw new Error(t('工作室未返回可分享的配置。', "Studio returned no shareable configuration."));
    const dialog = openCloudProtocolDialog(t('导出渠道协议', "Export channel protocol"), `
        <div class="qin-cloud-protocol-form">
            <p class="qin-meta-dim">${t("配置 JSON 和链接可分享。使用者在自己的工作室填写 API Key。", "Share the configuration JSON and link. Recipients enter their own API key in Studio.")}</p>
            <label class="qin-field"><span>${t("配置链接", "Configuration link")}</span><input type="text" class="qin-input mono" data-cloud-config-url readonly /></label>
            <label class="qin-field"><span>${t("配置 JSON", "Configuration JSON")}</span><textarea class="qin-textarea mono" data-cloud-config-json rows="7" readonly></textarea></label>
            <div class="qin-btn-group">
                <button type="button" class="qin-btn-xs" data-cloud-copy-url>${icon('copy', 12)} ${t("复制链接", "Copy link")}</button>
                <button type="button" class="qin-btn-xs" data-cloud-copy-json>${icon('copy', 12)} ${t("复制 JSON", "Copy JSON")}</button>
                <button type="button" class="qin-btn-xs" data-cloud-download>${icon('download', 12)} ${t("下载 JSON 文件", "Download JSON file")}</button>
            </div>
        </div>`);
    const urlField = dialog.querySelector('[data-cloud-config-url]');
    const jsonField = dialog.querySelector('[data-cloud-config-json]');
    urlField.value = url;
    jsonField.value = json;
    for (const [selector, input, label] of [['[data-cloud-copy-url]', urlField, t('配置链接', "Configuration link")], ['[data-cloud-copy-json]', jsonField, t('配置 JSON', "Configuration JSON")]]) {
        dialog.querySelector(selector).addEventListener('click', async () => {
            if (await copyTextToClipboard(input.value)) showToast(t(`已复制${label}`, t.format`Copied ${label.toLowerCase()}`), 'success');
            else { input.focus(); input.select(); }
        });
    }
    dialog.querySelector('[data-cloud-download]').addEventListener('click', () => downloadTextFile(`qin-${kind}-channel.json`, json));
}

async function copyCloudProtocolPrompt(workspaceId) {
    if (store.auth.user?.userId !== workspaceId) return;
    const prompt = CLOUD_MEDIA_PROTOCOL_CONVERSION_PROMPT;
    if (await copyTextToClipboard(prompt)) {
        showToast(t('已复制协议转换提示词，可与接口文档一起发给其他 AI。', "Protocol conversion prompt copied. Send it to another AI with the API documentation."), 'success');
        return;
    }
    const dialog = openCloudProtocolDialog(t('协议转换提示词', "Protocol conversion prompt"), `<label class="qin-field">
        <span>${t("提示词已全选，按 Ctrl+C 复制后与接口文档一起发给其他 AI", "Prompt selected. Press Ctrl+C and send it to another AI with the API documentation.")}</span>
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
        <summary class="qin-param-group-head" style="font-size:12.5px;"><span>${icon('sliders', 13)} ${t("通用渠道协议 JSON", "Universal channel protocol JSON")}</span></summary>
        <form class="qin-cloud-protocol-form" data-cloud-protocol-editor="${kind}" style="margin-top:8px;">
            <label class="qin-field"><span>${t("渠道声明（包括 API 地址、提交与取件方式）", "Channel declaration (API URL, submission and retrieval methods)")}</span>
                <textarea class="qin-textarea mono" name="source" rows="9" placeholder="${t("粘贴可导入的通用渠道协议 JSON", "Paste importable universal channel protocol JSON")}" required>${escapeHtml(declaration)}</textarea>
            </label>
            <p class="qin-meta-dim" role="status"></p>
            <div class="qin-btn-group"><button type="submit" class="qin-btn-xs">${t("检查并保存声明", "Validate and save declaration")}</button></div>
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
            if (imported.kind !== kind || imported.profile?.protocol !== CUSTOM_CLOUD_PROTOCOL) throw new Error(t(`请填写${cloudMediaKindLabels[kind]}通用协议。`, t.format`Enter a universal ${cloudMediaKindLabels[kind].toLowerCase()} protocol.`));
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
            showToast(clearedKey ? t('渠道协议已保存。API 地址已更换来源，旧 Key 已清空。', "Channel protocol saved. API origin changed, so the old key was cleared.") : t('渠道协议已保存', "Channel protocol saved"), 'success');
        } catch (err) {
            const message = err?.message || t('协议保存失败。', "Could not save protocol.");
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
    const media = kind === 'image' ? t('成图', "image") : t('成片', "video");
    const platform = mupixart ? 'Mupixart' : t('渠道', "provider");
    return `<form class="qin-box" id="${prefix}_recovery" data-cloud-recovery="${kind}" style="margin-top:10px;">
        <div class="qin-field-bar" style="margin-bottom:6px;"><strong>${t(`按任务 ID 取回${media}`, t.format`Retrieve ${media} by task ID`)}</strong></div>
        <div class="qin-inline-row" style="gap:6px;align-items:end;">
            <label class="qin-field" style="flex:1;">
                <span>${t(`最近的${mupixart ? ' Mupixart ' : '渠道'}任务`, t.format`Recent ${platform} tasks`)}</span>
                <select class="qin-select" name="recentTask" aria-describedby="${prefix}_recent_hint"></select>
            </label>
            <button class="qin-btn-xs" name="refreshTasks" type="button">${icon('refresh', 12)} ${t("刷新", "Refresh")}</button>
        </div>
        <p id="${prefix}_recent_hint" data-cloud-recent-hint class="qin-meta-dim" style="margin:4px 0 8px;" aria-live="polite"></p>
        <label class="qin-field">
            <span>${platform}${t("任务 ID", " task ID")}</span>
            <input class="qin-input mono" name="taskId" type="text" placeholder="${t("粘贴完整的任务 ID", "Paste full task ID")}" spellcheck="false" autocomplete="off" aria-describedby="${prefix}_recovery_hint" />
        </label>
        <p id="${prefix}_recovery_hint" class="qin-meta-dim" style="margin:6px 0;">${mupixart
            ? t('从 Mupixart 任务记录复制完整 ID，使用同一账号的 Key 续查并下载，避免重新提交和扣费。', "Copy the full ID from Mupixart history and use the same account key to resume checking and download without submitting and paying again.")
            : t('选择已记录的任务，或从渠道复制完整 ID。取回只查询已提交任务。', "Select a recorded task or copy the full ID from your provider. Retrieval only checks previously submitted tasks.")}</p>
        <div class="qin-inline-row" style="gap:6px;flex-wrap:wrap;">
            <button class="qin-btn-xs" name="recover" type="submit">${icon('download', 12)} <span>${t(`取回${media}`, t.format`Retrieve ${media}`)}</span></button>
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
    const media = kind === 'image' ? t('成图', "image") : t('成片', "video");
    const platform = mupixart ? 'Mupixart' : t('渠道', "provider");
    const recovery = getCloudRecovery(workspaceId, kind, profileId);
    const findTask = taskId => recovery.tasks.find(task => task.taskId === taskId);
    const getActiveProfile = () => kind === 'image' ? store.getActiveCloudImageProfile() : store.getActiveCloudVideoProfile();
    const phaseLabel = phase => phase === 'result_ready' ? t(`${media}待取`, t.format`${media === 'image' ? 'Image' : 'Video'} ready`) : recoveryTaskPhaseLabels[phase];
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
        currentForm.elements.recover.querySelector('span').textContent = recovery.running ? t('正在取回…', "Retrieving…") : t(`取回${media}`, t.format`Retrieve ${media}`);
        currentForm.querySelector('[role="status"]').textContent = recovery.detail || phaseLabel(selectedTask?.phase) || '';
    }
    function renderRecentTasks() {
        const currentForm = getCurrentForm();
        if (!currentForm) return;
        const hint = recovery.loadingTasks ? t('正在读取最近任务…', "Loading recent tasks…") : recovery.tasksError ? t('最近任务暂不可用，可手填任务 ID。', "Recent tasks unavailable. Enter the task ID manually.")
            : recovery.tasks.length ? '' : t('这个档案暂无已记录的任务。', "No tasks recorded for this profile.");
        currentForm.querySelector('[data-cloud-recent-hint]').textContent = hint;
        currentForm.elements.refreshTasks.disabled = recovery.loadingTasks;
        const placeholder = new Option(t('选择一项任务', "Select a task"), '');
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
            recovery.detail = recovery.completedTaskId && recovery.taskId.trim() === recovery.completedTaskId ? t(`该任务的${media}已保存到素材库。`, t.format`This task's ${media} has been saved to the media library.`) : '';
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
            recovery.detail = t(`请从${mupixart ? ' Mupixart ' : '渠道'}任务记录复制完整任务 ID。`, t.format`Copy the full task ID from ${platform} task history.`);
            update();
            form.elements.taskId.focus();
            return;
        }
        if ((mupixart || profile.protocolConfig?.auth?.type !== 'none') && !String(profile.apiKey || '').trim()) {
            recovery.detail = t(`请填写创建该任务时所用账号的 ${platform} API Key。`, t.format`Enter the ${platform} API key for the account that created this task.`);
            update();
            root.querySelector(kind === 'image' ? '#cimg_key' : '#cvid_key')?.focus();
            return;
        }
        recovery.taskId = remoteTaskId;
        recovery.running = true;
        recovery.detail = t('正在查询已提交的任务…', "Checking submitted task…");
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
            recovery.detail = t(`已取回${media}并保存到素材库。`, t.format`Retrieved ${media} and saved to the media library.`);
            if (store.auth.user?.userId === workspaceId) {
                if (!store.gallery.some(item => item.id === result.id)) store.prependGalleryItem(result);
                showToast(recovery.detail, 'success');
            }
        } catch (err) {
            recovery.detail = t(`未取回${media}。${err?.message || '工作室连接中断，可用原任务 ID 再试。'}`, t.format`Could not retrieve ${media}. ${err?.message || 'Studio connection interrupted. Retry with the original task ID.'}`);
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
    const profile = resolveDirectorVisionProfile(config);
    return {
        provider: profile.provider,
        baseUrl: String(profile.baseUrl || '').trim(),
        apiKey: String(profile.apiKey || '').trim(),
    };
}

function renderLlmCacheFields(profile, prefix, { streaming = false } = {}) {
    if (profile.provider === 'anthropic') {
        return `<label class="qin-field">
            <span>${t('缓存保留时间', 'Cache lifetime')}</span>
            <select class="qin-select" id="${prefix}_cache_ttl">
                <option value="5m" ${profile.anthropicCacheTtl !== '1h' ? 'selected' : ''}>${t('5 分钟（默认）', '5 minutes (default)')}</option>
                <option value="1h" ${profile.anthropicCacheTtl === '1h' ? 'selected' : ''}>${t('1 小时（写入费用较高）', '1 hour (higher write cost)')}</option>
            </select>
        </label>
        <label class="qin-check-mini">
            <input type="checkbox" id="${prefix}_session_header" ${profile.anthropicSessionHeader === true ? 'checked' : ''}>
            <span>${t('向 Anthropic 中转站发送会话头', 'Send the session header to Anthropic relays')} <code>X-Session-ID</code></span>
        </label>`;
    }
    if (profile.provider === 'gemini') return '';
    return `<label class="qin-field">
        <span>${t('OpenAI 兼容接口', 'OpenAI-compatible endpoint')}</span>
        <select class="qin-select" id="${prefix}_api_mode">
            <option value="auto" ${!['chat', 'responses'].includes(profile.openAiApiMode) ? 'selected' : ''}>${t('自动（新款 GPT 优先使用 Responses）', 'Auto (prefer Responses for newer GPT models)')}</option>
            <option value="chat" ${profile.openAiApiMode === 'chat' ? 'selected' : ''}>Chat Completions</option>
            <option value="responses" ${profile.openAiApiMode === 'responses' ? 'selected' : ''}>Responses</option>
        </select>
    </label>
    <label class="qin-field">
        <span>${t('会话缓存路由键', 'Session cache routing key')} <code>prompt_cache_key</code></span>
        <select class="qin-select" id="${prefix}_cache_key">
            <option value="auto" ${!['on', 'off'].includes(profile.promptCacheKey) ? 'selected' : ''}>${t('自动（官方与兼容接口均尝试）', 'Auto (try on official and compatible endpoints)')}</option>
            <option value="on" ${profile.promptCacheKey === 'on' ? 'selected' : ''}>${t('启用（接口拒收时自动回退）', 'On (retry without the field if rejected)')}</option>
            <option value="off" ${profile.promptCacheKey === 'off' ? 'selected' : ''}>${t('关闭', 'Off')}</option>
        </select>
    </label>
    ${streaming ? `<label class="qin-check-mini">
        <input type="checkbox" id="${prefix}_stream_usage" ${profile.streamUsage !== false ? 'checked' : ''}>
        <span>${t('请求流式用量统计（接口拒收时自动回退）', 'Request streaming usage (retry without the field if rejected)')}</span>
    </label>` : ''}`;
}

function getDirectorCatalog(config) {
    const catalog = directorModelCatalog;
    if (!catalog || catalog.config !== config.director || catalog.workspaceId !== store.auth.user?.userId) return null;
    const connection = getDirectorConnection(config);
    return Object.keys(connection).every(key => connection[key] === catalog.connection[key]) ? catalog : null;
}

function updateDirectorCatalogControls(root) {
    const select = root.querySelector('#dir_cfg_model_list');
    if (!select) return;
    const config = store.config.director;
    const catalog = getDirectorCatalog(store.config);
    const models = catalog?.models || [];
    const button = root.querySelector('#dir_cfg_fetch_models');
    button.disabled = Boolean(catalog?.loading);
    button.querySelector('span').textContent = catalog?.loading ? t('正在拉取…', "Fetching…") : t('拉取模型', "Fetch models");
    select.replaceChildren(new Option(t(`选择已拉取的模型（${models.length}）`, t.format`Select a fetched model (${models.length})`), ''), ...models.map(model => new Option(model, model)));
    select.value = models.includes(config.visionModel) ? config.visionModel : '';
    select.hidden = models.length === 0;
    root.querySelector('#dir_cfg_model_status').textContent = catalog?.error
        ? t(`拉取失败 · ${catalog.error}`, t.format`Fetch failed · ${catalog.error}`)
        : catalog?.loading ? t('正在请求模型列表…', "Requesting model list…")
        : models.length ? t('请选择支持图片输入的模型。', "Select a model supporting image input.")
        : catalog ? t('接口未返回模型，可以手填模型 ID。', "No models returned. Enter a model ID manually.") : '';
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
    const llm = cfg.llm || { profiles: [], activeProfileId: '', userName: '导演', userPersona: '' };
    const visionProfile = resolveDirectorVisionProfile(cfg);
    const linkedVisionProfile = store.getLlmProfileFor('vision');
    const activeLlm = store.getLlmEditorProfile();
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
    const relayVideoFields = ['openai_videos', 'custom_async_video'].includes(activeCloudVid?.protocol);
    const nativeVideoInputs = cloudVideoReferenceSettings(activeCloudVid);
    const imgStat = store.comfyStats.image || {};
    const vidStat = store.comfyStats.video || {};
    const isV3 = isNovelAiV3Model(nai.customModel || nai.model);
    const lanUrls = store.health?.lanUrls || [];

    const renderGpuCard = (label, stat) => {
        if (!stat.ok) {
            return `<div class="qin-stat-box">
                <div class="qin-stat-head"><span class="qin-dot is-off"></span><strong>${label}</strong><span class="qin-meta-dim mono">${escapeHtml(stat.url || '')}</span></div>
                <div class="qin-meta-dim" style="margin-top:4px;">${t("未连接：", "Disconnected: ")}${escapeHtml(stat.error || t('点击“探测算力”检查', "Click Probe GPU to check"))}</div>
            </div>`;
        }
        const dev = stat.device;
        const used = dev ? Math.max(0, dev.vramTotal - dev.vramFree) : 0;
        const pct = dev && dev.vramTotal > 0 ? Math.round((used / dev.vramTotal) * 100) : 0;
        return `<div class="qin-stat-box is-online">
            <div class="qin-stat-head">
                <span class="qin-dot is-on"></span>
                <strong>${label}</strong>
                <span class="qin-badge is-ok">${t("运行", "Running")} ${stat.queueRunning || 0} ${t("/ 排队", "/ Queued")} ${stat.queuePending || 0}</span>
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
                    <button type="button" class="qin-subtab ${activeSubTab === 'llm' ? 'is-active' : ''}" data-sub="llm">${icon('bot', 14)} ${t("AI 大语言模型 API", "AI language model API")}</button>
                    <button type="button" class="qin-subtab ${activeSubTab === 'agent' ? 'is-active' : ''}" data-sub="agent">${icon('sparkles', 14)} ${t("AI 伙伴 · 信任来源 · MCP", "AI assistant · Trusted sources · MCP")}</button>
                    <button type="button" class="qin-subtab ${activeSubTab === 'cloud' ? 'is-active' : ''}" data-sub="cloud">${icon('cloud', 14)} ${t("云端图视中转 (Relay)", "Cloud media relay")}</button>
                    <button type="button" class="qin-subtab ${activeSubTab === 'comfy' ? 'is-active' : ''}" data-sub="comfy">${icon('cpu', 14)} ${t("ComfyUI 算力与超时", "ComfyUI compute & timeouts")}</button>
                    <button type="button" class="qin-subtab ${activeSubTab === 'novelai' ? 'is-active' : ''}" data-sub="novelai">${icon('zap', 14)} NovelAI</button>
                    <button type="button" class="qin-subtab ${activeSubTab === 'director_lan' ? 'is-active' : ''}" data-sub="director_lan">${icon('shield', 14)} ${t("账号 · 审图模型 · 备份", "Accounts · Vision model · Backup")}</button>
                </div>

                ${
                    activeSubTab === 'agent'
                        ? renderAgentSettingsHtml()
                        : activeSubTab === 'llm'
                        ? `
                            <div class="qin-panel-head">
                                <div>
                                    <h2>${t("对话模型（LLM API）", "Chat models (LLM API)")}</h2>
                                    <span class="qin-meta-dim">${t('每份 API 档案保存地址、Key 和默认协议。下面可为各入口单独选择调用协议。', 'Each API profile stores a URL, key, and default protocol. Set individual request protocols for each feature below.')}</span>
                                </div>
                                <div class="qin-btn-group">
                                    <button type="button" class="qin-btn" id="llm_add_profile">${icon('plus', 14)} ${t("新增 API 档案", "Add API profile")}</button>
                                    <button type="button" class="qin-btn qin-btn-primary" id="llm_fetch_models">${icon('refresh', 14)} ${t("测试并拉取模型", "Test & fetch models")}</button>
                                </div>
                            </div>

                            <div class="qin-inline-row" style="gap:8px;margin-bottom:14px;flex-wrap:wrap;">
                                <select class="qin-select" id="llm_profile_select" aria-label="${t('选择要编辑的 API 档案', 'Choose an API profile to edit')}" style="flex:1;min-width:220px;">
                                    ${(llm.profiles || [])
                                        .map(
                                            p => `<option value="${escapeHtml(p.id)}" ${p.id === activeLlm?.id ? 'selected' : ''}>${escapeHtml(`${p.name || p.id} · ${llmProtocolLabel(p.provider)}`)}</option>`,
                                        )
                                        .join('')}
                                </select>
                                ${(llm.profiles || []).length > 1 ? `<button type="button" class="qin-btn is-danger" id="llm_del_profile">${icon('trash', 14)} ${t("删除当前档案", "Delete current profile")}</button>` : ''}
                            </div>

                            ${
                                activeLlm
                                    ? `<div class="qin-two-col">
                                        <label class="qin-field">
                                            <span>${t("档案名称", "Profile name")}</span>
                                            <input type="text" class="qin-input" id="llm_p_name" value="${escapeHtml(activeLlm.name || '')}" />
                                        </label>
                                        <label class="qin-field">
                                            <span>${t("接口协议", "API protocol")}</span>
                                            <select class="qin-select" id="llm_p_provider" aria-describedby="llm_protocol_hint">
                                                <option value="openai_compat" ${!['gemini', 'anthropic'].includes(activeLlm.provider) ? 'selected' : ''}>${t("OpenAI 兼容（DeepSeek / OpenRouter / 中转站 / Ollama）", "OpenAI compatible (DeepSeek / OpenRouter / relay / Ollama)")}</option>
                                                <option value="anthropic" ${activeLlm.provider === 'anthropic' ? 'selected' : ''}>${t('Anthropic 原生协议', 'Native Anthropic protocol')}</option>
                                                <option value="gemini" ${activeLlm.provider === 'gemini' ? 'selected' : ''}>${t("Google Gemini 原生协议", "Native Google Gemini protocol")}</option>
                                            </select>
                                        </label>
                                        <label class="qin-field">
                                            <span>API Base URL</span>
                                            <input type="text" class="qin-input mono" id="llm_p_url" value="${escapeHtml(activeLlm.baseUrl || '')}" placeholder="${t('留空使用该协议的官方地址', 'Leave blank for the official endpoint for this protocol')}" />
                                        </label>
                                        <label class="qin-field">
                                            <span>API Key</span>
                                            <input type="password" class="qin-input mono" id="llm_p_key" value="${escapeHtml(activeLlm.apiKey || '')}" placeholder="${t("sk-... 或 AIza...", "sk-... or AIza...")}" autocomplete="off" />
                                        </label>
                                        <label class="qin-field" style="grid-column: 1 / -1;">
                                            <span>${t("模型 ID（可直接手填，或点上方「测试并拉取模型」后从下拉候选选择）", "Model ID (enter manually or choose after testing and fetching models)")}</span>
                                            <input type="text" class="qin-input mono" id="llm_p_model" value="${escapeHtml(activeLlm.model || '')}" list="llm_models_datalist" placeholder="${t("例如 deepseek-chat / claude-3-7-sonnet / gemini-2.5-flash", "e.g. deepseek-chat / claude-3-7-sonnet / gemini-2.5-flash")}" />
                                            <datalist id="llm_models_datalist">
                                                ${loadLlmModelCatalog(activeLlm).map(m => `<option value="${escapeHtml(m)}"></option>`).join('')}
                                            </datalist>
                                        </label>
                                        ${renderLlmCacheFields(activeLlm, 'llm_p', { streaming: true })}
                                        <div class="qin-meta-dim" id="llm_protocol_hint" style="grid-column:1 / -1;">
                                            ${t('Claude 系列优先选 Anthropic 原生协议，可使用完整缓存断点。OpenAI 兼容协议会尝试读取 GPT、DeepSeek、OpenRouter 等接口返回的前缀缓存统计。', 'For Claude, use the native Anthropic protocol for cache breakpoints. OpenAI-compatible profiles read prefix cache statistics reported by GPT, DeepSeek, OpenRouter, and other endpoints.')}
                                        </div>
                                    </div>`
                                    : ''
                            }

                            <div class="qin-divider"></div>

                            <div class="qin-panel-head">
                                <div>
                                    <h2>${t('各入口使用的 API 档案、协议和模型', 'API profile, protocol, and model by feature')}</h2>
                                    <span class="qin-meta-dim">${t('同一个档案可以供多个入口复用地址和 Key，各入口按中转所支持的接口选择协议。', 'Features can share the same profile URL and key and use different protocols supported by the gateway.')}</span>
                                </div>
                            </div>
                            <div class="qin-two-col">
                                ${[
                                    ['storyboard', t('分镜对话', 'Storyboard chat')],
                                    ['director', t('局部精修 AI 助手', 'Local refinement AI assistant')],
                                    ['workshop', t('节点工坊 AI 助手', 'Node workshop AI assistant')],
                                    ['vision', t('视觉审片编译', 'Vision review compilation')],
                                ].map(([scope, label]) => `<div class="qin-field"><span>${label}</span>${renderModelPicker(scope)}</div>`).join('')}
                            </div>
                            <p class="qin-meta-dim" style="margin:6px 0 0;">${t('视觉审片选择「独立填写」时，连接信息在「账号 · 审图模型 · 备份」中设置。', 'When vision review is configured separately, set its connection under Accounts · Vision model · Backup.')}</p>

                            <div class="qin-divider"></div>

                            <div class="qin-panel-head">
                                <div>
                                    <h2>${t("玩家身份（{{user}} / {{persona}}）", "Player identity ({{user}} / {{persona}})")}</h2>
                                    <span class="qin-meta-dim">${t("在 RP 剧场对话时自动注入系统提示，让角色准确称呼你并记住你的人设", "Automatically adds your name and persona to RP system prompts so characters remember who you are.")}</span>
                                </div>
                            </div>
                            <div class="qin-two-col">
                                <label class="qin-field">
                                    <span>${t("玩家称呼 ({{user}})", "Player name ({{user}})")}</span>
                                    <input type="text" class="qin-input" id="llm_user_name" value="${escapeHtml(llm.userName || '导演')}" />
                                </label>
                                <label class="qin-field">
                                    <span>${t("玩家外貌 / 身份设定 ({{persona}}，选填)", "Player appearance / identity ({{persona}}, optional)")}</span>
                                    <input type="text" class="qin-input" id="llm_user_persona" value="${escapeHtml(llm.userPersona || '')}" placeholder="${t("例如：黑发青年，擅长摄影与剧本调度", "e.g. a dark-haired young adult skilled in photography and directing")}" />
                                </label>
                            </div>
                        `
                        : activeSubTab === 'cloud'
                          ? `
                            <div class="qin-box" style="margin:0 0 14px;">
                                <div class="qin-field-bar" style="gap:8px;flex-wrap:wrap;"><strong>${t("渠道协议", "Channel protocol")}</strong>
                                    <div class="qin-btn-group">
                                        <button type="button" class="qin-btn-xs" id="cloud_protocol_import">${icon('upload', 12)} ${t("导入协议", "Import protocol")}</button>
                                        <button type="button" class="qin-btn-xs" id="cloud_protocol_copy_prompt">${icon('copy', 12)} ${t("复制给其他 AI 的转换提示词", "Copy conversion prompt for another AI")}</button>
                                    </div>
                                </div>
                                <div class="qin-meta-dim" style="margin-top:6px;">${t("支持 JSON 文件、粘贴 JSON 和配置链接。可将转换提示词与供应商接口文档一起发给其他 AI。", "Supports JSON files, pasted JSON and configuration links. Send the conversion prompt and provider documentation to another AI.")}</div>
                            </div>
                            <div class="qin-check-row" style="margin-bottom:16px;">
                                <label class="qin-check-mini">
                                    <input type="checkbox" id="cloud_allow_parallel" ${cloud.allowParallel === true ? 'checked' : ''} aria-describedby="cloud_parallel_hint" />
                                    <span>${t("允许并发", "Allow concurrent requests")}</span>
                                </label>
                                <span class="qin-meta-dim" id="cloud_parallel_hint">${t("开启后，云端生图和视频任务同时提交。实际执行速度取决于中转平台。", "Submit cloud image and video jobs concurrently. Actual speed depends on the relay provider.")}</span>
                            </div>

                            <!-- 云端生图 / 改图 API 档案 -->
                            <div class="qin-panel-head">
                                <div>
                                    <h2>${t("云端生图 API（GPT-Image / Seedream / 即梦 / Nano Banana / H3）", "Cloud image API (GPT-Image / Seedream / Jimeng / Nano Banana / H3)")}</h2>
                                    <span class="qin-meta-dim">${t("档案自动保存，保存后可调用档案的 API 地址，成图自动存入素材库。", "Profiles are saved automatically. Generated images are saved to the media library.")}</span>
                                </div>
                                <div class="qin-btn-group">
                                    <button type="button" class="qin-btn ${cfg.imageEngine === 'cloud_api' ? 'qin-btn-soft' : ''}" id="cimg_activate_eng">
                                        ${icon('check', 14)} ${cfg.imageEngine === 'cloud_api' ? t('当前生图引擎已激活', "Current image engine is active") : t('设为当前生图引擎', "Set as active image engine")}
                                    </button>
                                    ${mupixartActive ? '' : `<button type="button" class="qin-btn qin-btn-primary" id="cimg_fetch_models">${icon('refresh', 14)} ${t("测试并拉取模型", "Test & fetch models")}</button>`}
                                </div>
                            </div>

                            <!-- 一键模板快捷新增 -->
                            <div class="qin-box" style="margin-top:0;margin-bottom:12px;">
                                <div class="qin-field-bar" style="margin-bottom:8px;">
                                    <span>${t("一键套用主流中转模板新建生图档案", "Create an image profile from a popular relay template")}</span>
                                    <span class="qin-meta-dim">${t("自动填好协议与接口参数", "Automatically fills protocol and API parameters")}</span>
                                </div>
                                <div class="qin-chip-wrap" id="cimg_tpl_bar">
                                    ${CLOUD_IMAGE_TEMPLATES.map(
                                        template => `<button type="button" class="qin-chip" data-cimg-tpl="${escapeHtml(template.key)}">${icon('plus', 11)} ${escapeHtml(t(template.name, CLOUD_TEMPLATE_NAMES_EN[template.key] || template.name))}</button>`,
                                    ).join('')}
                                </div>
                            </div>

                            <div class="qin-inline-row" style="gap:8px;margin-bottom:12px;flex-wrap:wrap;">
                                <select class="qin-select" id="cimg_profile_select" style="flex:1;min-width:240px;">
                                    ${(cloud.imageProfiles || [])
                                        .map(
                                            p => `<option value="${escapeHtml(p.id)}" ${p.id === activeCloudImg?.id ? 'selected' : ''}>${escapeHtml(p.name)} (${escapeHtml(p.model || t('未填模型', "No model set"))})</option>`,
                                        )
                                        .join('')}
                                </select>
                                ${activeCloudImg ? `<button type="button" class="qin-btn" data-cloud-protocol-export="image">${icon('download', 13)} ${t("导出生图协议", "Export image protocol")}</button>` : ''}
                                ${(cloud.imageProfiles || []).length > 1 ? `<button type="button" class="qin-btn is-danger" id="cimg_del_profile">${icon('trash', 14)} ${t("删除当前档案", "Delete current profile")}</button>` : ''}
                            </div>

                            ${
                                activeCloudImg
                                    ? `
                                    <div class="qin-two-col">
                                        <label class="qin-field">
                                            <span>${t("档案名称", "Profile name")}</span>
                                            <input type="text" class="qin-input" id="cimg_name" value="${escapeHtml(activeCloudImg.name || '')}" />
                                        </label>
                                        <label class="qin-field">
                                            <span>${t("生图接口协议", "Image API protocol")}</span>
                                            <select class="qin-select" id="cimg_protocol">
                                                ${cloudProtocolOptions(CLOUD_IMAGE_PROTOCOLS, activeCloudImg).map(
                                                    pr => `<option value="${escapeHtml(pr.id)}" ${activeCloudImg.protocol === pr.id ? 'selected' : ''}>${escapeHtml(t(pr.label, CLOUD_PROTOCOLS_EN[pr.id]?.label || pr.label))}</option>`,
                                                ).join('')}
                                            </select>
                                        </label>
                                        <label class="qin-field">
                                            <span>${mupixartActive ? t('Mupixart API 地址', "Mupixart API URL") : t('中转 / 平台 Base URL', "Relay / provider base URL")}</span>
                                            <input type="text" class="qin-input mono" id="cimg_url" value="${escapeHtml((mupixartActive ? MUPIXART_SD55_BASE_URL : activeCloudImg.baseUrl) || '')}" ${mupixartActive || declaredImage ? 'readonly' : t('placeholder="https://your-relay.com/v1 或 https://ark.cn-beijing.volces.com/api/v3"', "placeholder=\"https://your-relay.com/v1 or https://ark.cn-beijing.volces.com/api/v3\"")} />
                                        </label>
                                        <label class="qin-field">
                                            <span>${mupixartActive ? 'Mupixart API Key' : 'API Key'}</span>
                                            <input type="password" class="qin-input mono" id="cimg_key" value="${escapeHtml(activeCloudImg.apiKey || '')}" placeholder="${mupixartActive ? t('输入 Mupixart API Key', "Enter Mupixart API key") : t('sk-... 或 AIza...', "sk-... or AIza...")}" autocomplete="off" />
                                        </label>
                                        ${mupixartActive ? `
                                        <label class="qin-field">
                                            <span>${t("默认分辨率", "Default resolution")}</span>
                                            <select class="qin-select" id="cimg_resolution">
                                                ${MUPIXART_SD55_RESOLUTIONS.map(({ value, label, credits }) =>
                                                    `<option value="${value}" ${mupixartResolution === value ? 'selected' : ''}>${label} · ${credits} ${t("积分/张", "credits/image")}</option>`,
                                                ).join('')}
                                            </select>
                                        </label>
                                        ` : `
                                        <label class="qin-field">
                                            <span>${t("生图模型 ID（可手填或点击“拉取模型”下拉选择）", "Image model ID (enter manually or fetch and select models)")}</span>
                                            <input type="text" class="qin-input mono" id="cimg_model" value="${escapeHtml(activeCloudImg.model || '')}" list="cimg_models_datalist" placeholder="gpt-image-1 / gpt-image-2.6 / doubao-seedream-5-0-lite / gemini-2.5-flash-image" />
                                            <datalist id="cimg_models_datalist">
                                                ${renderDatalistOptions(loadModels('cimg', activeCloudImg?.id))}
                                            </datalist>
                                        </label>
                                        ${declaredImage ? '' : `<div class="qin-two-col" style="gap:8px;">
                                            <label class="qin-field">
                                                <span>${t("画幅传参方式", "Aspect ratio parameter format")}</span>
                                                <select class="qin-select" id="cimg_sizemode">
                                                    <option value="wxh" ${activeCloudImg.sizeMode !== 'ratio' && activeCloudImg.sizeMode !== 'none' ? 'selected' : ''}>${t("像素尺寸 (size: WxH)", "Pixel dimensions (size: WxH)")}</option>
                                                    <option value="ratio" ${activeCloudImg.sizeMode === 'ratio' ? 'selected' : ''}>${t("比例 (aspect_ratio: 16:9)", "Aspect ratio (aspect_ratio: 16:9)")}</option>
                                                    <option value="none" ${activeCloudImg.sizeMode === 'none' ? 'selected' : ''}>${t("不传画幅 (走模型默认)", "Omit dimensions (use model default)")}</option>
                                                </select>
                                            </label>
                                            <label class="qin-field">
                                                <span>${t("参考图改图方式", "Reference image editing method")}</span>
                                                <select class="qin-select" id="cimg_editmode">
                                                    <option value="json_image" ${activeCloudImg.editMode !== 'multipart_edits' ? 'selected' : ''}>${t("JSON 带图 (Seedream/中转)", "Images in JSON (Seedream/relay)")}</option>
                                                    <option value="multipart_edits" ${activeCloudImg.editMode === 'multipart_edits' ? 'selected' : ''}>Multipart (/images/edits)</option>
                                                </select>
                                            </label>
                                        </div>`}
                                        `}
                                    </div>
                                    <div class="qin-meta-dim" style="margin-top:6px;">
                                        ${escapeHtml(t(CLOUD_IMAGE_PROTOCOLS.find(x => x.id === activeCloudImg.protocol)?.hint || '', CLOUD_PROTOCOLS_EN[activeCloudImg.protocol]?.hint || ''))}
                                    </div>
                                    ${mupixartActive ? `
                                    <div class="qin-box" style="margin-top:10px;">
                                        <label class="qin-field">
                                            <span>${t("默认参考图地址", "Default reference image URLs")}</span>
                                            <textarea id="cimg_ref_urls" class="qin-textarea mono" rows="3" aria-describedby="cimg_ref_urls_hint" placeholder="https://example.com/reference.png">${escapeHtml(activeCloudImg.referenceUrlsText || '')}</textarea>
                                        </label>
                                        <p id="cimg_ref_urls_hint" class="qin-meta-dim" style="margin:6px 0 0;">${t("每行一个公网图片 URL，最多 10 个，留空可直接文生图。", "One public image URL per line, up to 10. Leave blank for text-to-image.")}</p>
                                    </div>
                                    ` : declaredImage ? renderCloudProtocolEditor(activeCloudImg, 'image') : `<details class="qin-box" style="margin-top:10px;">
                                        <summary class="qin-param-group-head" style="font-size:12.5px;">
                                            <span>${icon('sliders', 13)} ${t("高级自定义路径、参考图字段与额外 JSON 参数", "Advanced custom paths, reference image fields and additional JSON parameters")}</span>
                                        </summary>
                                        <div class="qin-three-col" style="margin-top:10px;gap:8px;">
                                            <label class="qin-field">
                                                <span>${t("提交路径 (Submit Path)", "Submit path")}</span>
                                                <input type="text" class="qin-input mono" id="cimg_submit_path" value="${escapeHtml(activeCloudImg.submitPath || '')}" placeholder="/images/generations" />
                                            </label>
                                            <label class="qin-field">
                                                <span>${t("改图/轮询路径 (Edit / Poll Path)", "Edit / poll path")}</span>
                                                <input type="text" class="qin-input mono" id="cimg_poll_path" value="${escapeHtml(activeCloudImg.protocol === 'async_image_task' ? activeCloudImg.pollPath || '/tasks/{task_id}' : activeCloudImg.editPath || '/images/edits')}" placeholder="${t("/images/edits 或 /tasks/{task_id}", "/images/edits or /tasks/{task_id}")}" />
                                            </label>
                                            <label class="qin-field">
                                                <span>${t("参考图字段名 / 质量 (quality)", "Reference image field / quality")}</span>
                                                <div class="qin-inline-row" style="gap:6px;">
                                                    <input type="text" class="qin-input mono" id="cimg_reffield" value="${escapeHtml(activeCloudImg.refField || 'image')}" placeholder="image / image_urls" style="flex:1;" />
                                                    <input type="text" class="qin-input mono" id="cimg_quality" value="${escapeHtml(activeCloudImg.quality || '')}" placeholder="high / hd" style="width:82px;" />
                                                </div>
                                            </label>
                                        </div>
                                        <label class="qin-field" style="margin-top:8px;">
                                            <span>${t("额外合并进请求体的 JSON 参数（如 {\"watermark\": false, \"resolution\": \"2K\"}）", "Additional JSON parameters merged into the request (e.g. {\"watermark\": false, \"resolution\": \"2K\"})")}</span>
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
                                    <h2>${t("云端视频 API（海螺 H3 / 即梦 Seedance / Sora 2 / Veo / 可灵）", "Cloud video API (Hailuo H3 / Jimeng Seedance / Sora 2 / Veo / Kling)")}</h2>
                                    <span class="qin-meta-dim">${t("档案保存后可调用对应的 API 地址，生成时实时显示进度，成片自动存入素材库。", "Saved profiles can call the corresponding API and display live progress. Videos are saved to the media library.")}</span>
                                </div>
                                <div class="qin-btn-group">
                                    <button type="button" class="qin-btn ${cfg.videoEngine === 'cloud_api' ? 'qin-btn-soft' : ''}" id="cvid_activate_eng">
                                        ${icon('check', 14)} ${cfg.videoEngine === 'cloud_api' ? t('当前视频引擎已激活', "Current video engine is active") : t('设为当前视频引擎', "Set as active video engine")}
                                    </button>
                                    <button type="button" class="qin-btn qin-btn-primary" id="cvid_fetch_models">${icon('refresh', 14)} ${t("测试并拉取模型", "Test & fetch models")}</button>
                                </div>
                            </div>

                            <div class="qin-box" style="margin-top:0;margin-bottom:12px;">
                                <div class="qin-field-bar" style="margin-bottom:8px;">
                                    <span>${t("一键套用主流平台/中转模板新建视频档案", "Create a video profile from a popular provider / relay template")}</span>
                                    <span class="qin-meta-dim">${t("涵盖 New-API / MiniMax 海螺 H3 / 火山方舟即梦 / OpenAI Sora / 对话流 / 万能自定义异步", "Includes New-API / MiniMax Hailuo H3 / Volcengine Jimeng / OpenAI Sora / chat streaming / custom asynchronous APIs")}</span>
                                </div>
                                <div class="qin-chip-wrap" id="cvid_tpl_bar">
                                    ${CLOUD_VIDEO_TEMPLATES.map(
                                        template => `<button type="button" class="qin-chip" data-cvid-tpl="${escapeHtml(template.key)}">${icon('plus', 11)} ${escapeHtml(t(template.name, CLOUD_TEMPLATE_NAMES_EN[template.key] || template.name))}</button>`,
                                    ).join('')}
                                </div>
                            </div>

                            <div class="qin-inline-row" style="gap:8px;margin-bottom:12px;flex-wrap:wrap;">
                                <select class="qin-select" id="cvid_profile_select" style="flex:1;min-width:240px;">
                                    ${(cloud.videoProfiles || [])
                                        .map(
                                            p => `<option value="${escapeHtml(p.id)}" ${p.id === activeCloudVid?.id ? 'selected' : ''}>${escapeHtml(p.name)} (${escapeHtml(p.model || t('未填模型', "No model set"))})</option>`,
                                        )
                                        .join('')}
                                </select>
                                ${activeCloudVid ? `<button type="button" class="qin-btn" data-cloud-protocol-export="video">${icon('download', 13)} ${t("导出视频协议", "Export video protocol")}</button>` : ''}
                                ${(cloud.videoProfiles || []).length > 1 ? `<button type="button" class="qin-btn is-danger" id="cvid_del_profile">${icon('trash', 14)} ${t("删除当前档案", "Delete current profile")}</button>` : ''}
                            </div>

                            ${
                                activeCloudVid
                                    ? `
                                    <div class="qin-two-col">
                                        <label class="qin-field">
                                            <span>${t("视频档案名称", "Video profile name")}</span>
                                            <input type="text" class="qin-input" id="cvid_name" value="${escapeHtml(activeCloudVid.name || '')}" />
                                        </label>
                                        <label class="qin-field">
                                            <span>${t("视频接口协议", "Video API protocol")}</span>
                                            <select class="qin-select" id="cvid_protocol">
                                                ${cloudProtocolOptions(CLOUD_VIDEO_PROTOCOLS, activeCloudVid).map(
                                                    pr => `<option value="${escapeHtml(pr.id)}" ${activeCloudVid.protocol === pr.id ? 'selected' : ''}>${escapeHtml(t(pr.label, CLOUD_PROTOCOLS_EN[pr.id]?.label || pr.label))}</option>`,
                                                ).join('')}
                                            </select>
                                        </label>
                                        <label class="qin-field">
                                            <span>${t("中转 / 平台 Base URL", "Relay / provider base URL")}</span>
                                            <input type="text" class="qin-input mono" id="cvid_url" value="${escapeHtml(activeCloudVid.baseUrl || '')}" ${declaredVideo ? 'readonly' : t('placeholder="https://your-relay.com/v1 或 https://api.minimaxi.com"', "placeholder=\"https://your-relay.com/v1 or https://api.minimaxi.com\"")} />
                                        </label>
                                        <label class="qin-field">
                                            <span>API Key</span>
                                            <input type="password" class="qin-input mono" id="cvid_key" value="${escapeHtml(activeCloudVid.apiKey || '')}" placeholder="${t("sk-... 或平台 Token", "sk-... or provider token")}" autocomplete="off" />
                                        </label>
                                        <label class="qin-field">
                                            <span>${t("视频模型 ID", "Video model ID")}</span>
                                            <input type="text" class="qin-input mono" id="cvid_model" value="${escapeHtml(activeCloudVid.model || '')}" list="cvid_models_datalist" placeholder="MiniMax-H3 / doubao-seedance-2-5-260628 / veo3-fast" />
                                            <datalist id="cvid_models_datalist">
                                                ${renderDatalistOptions(loadModels('cvid', activeCloudVid?.id))}
                                            </datalist>
                                        </label>
                                        <div class="qin-three-col" style="gap:6px;">
                                            <label class="qin-field">
                                                <span>${t("默认时长(秒)", "Default duration (seconds)")}</span>
                                                <input type="number" class="qin-input mono" id="cvid_dur" value="${Number(activeCloudVid.duration) || 5}" min="${nativeVideoInputs.minDuration || 2}" max="${nativeVideoInputs.maxDuration || 30}" />
                                            </label>
                                            <label class="qin-field">
                                                <span>${t("清晰度", "Resolution")}</span>
                                                <select class="qin-select" id="cvid_res">
                                                    ${(nativeVideoInputs.resolutions || ['480p', '720p', '768P', '1080p', '1080P'])
                                                        .map(r => `<option value="${r}" ${String(activeCloudVid.resolution || '720p') === r ? 'selected' : ''}>${r}</option>`)
                                                        .join('')}
                                                </select>
                                            </label>
                                            <label class="qin-field">
                                                <span>${t("画幅比例", "Aspect ratio")}</span>
                                                <select class="qin-select" id="cvid_ratio">
                                                    ${[
                                                        ['auto', t('自动(按首帧)', "Auto (based on first frame)")],
                                                        ['16:9', t('16:9 横屏', "16:9 landscape")],
                                                        ['9:16', t('9:16 竖屏', "9:16 portrait")],
                                                        ['1:1', t('1:1 方形', "1:1 square")],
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
                                        ${escapeHtml(t(CLOUD_VIDEO_PROTOCOLS.find(x => x.id === activeCloudVid.protocol)?.hint || '', CLOUD_PROTOCOLS_EN[activeCloudVid.protocol]?.hint || ''))}
                                    </div>
                                    ${declaredVideo ? renderCloudProtocolEditor(activeCloudVid, 'video') : `<details class="qin-box" style="margin-top:10px;">
                                        <summary class="qin-param-group-head" style="font-size:12.5px;">
                                            <span>${icon('sliders', 13)} ${t("高级设置：提交路径、媒体字段与额外参数", "Advanced settings: submit paths, media fields and parameters")}</span>
                                        </summary>
                                        <div class="qin-three-col" style="margin-top:10px;gap:8px;">
                                            <label class="qin-field">
                                                <span>${t("提交路径 (Submit Path)", "Submit path")}</span>
                                                <input type="text" class="qin-input mono" id="cvid_submit_path" value="${escapeHtml(activeCloudVid.submitPath || '')}" placeholder="/video/generations" />
                                            </label>
                                            <label class="qin-field">
                                                <span>${t("轮询路径 (支持 {task_id})", "Poll path (supports {task_id})")}</span>
                                                <input type="text" class="qin-input mono" id="cvid_poll_path" value="${escapeHtml(activeCloudVid.pollPath || '')}" placeholder="/video/generations/{task_id}" />
                                            </label>
                                            <label class="qin-field">
                                                <span>${t("首帧字段名 / 提交方式", "First-frame field / submission method")}</span>
                                                <div class="qin-inline-row" style="gap:6px;">
                                                    <input type="text" class="qin-input mono" id="cvid_frame_field" value="${escapeHtml(activeCloudVid.firstFrameField || 'image')}" placeholder="image / first_frame_image / images" style="flex:1;" />
                                                    <select class="qin-select" id="cvid_submit_mode" style="width:92px;">
                                                        <option value="json" ${activeCloudVid.submitMode !== 'multipart' ? 'selected' : ''}>JSON</option>
                                                        <option value="multipart" ${activeCloudVid.submitMode === 'multipart' ? 'selected' : ''}>Multipart</option>
                                                    </select>
                                                </div>
                                            </label>
                                        </div>
                                        ${relayVideoFields ? `<div class="qin-three-col" style="margin-top:8px;gap:8px;">
                                            <label class="qin-field">
                                                <span>${t("尾帧字段名", "Last-frame field")}</span>
                                                <input class="qin-input mono" id="cvid_last_frame_field" value="${escapeHtml(activeCloudVid.lastFrameField || '')}" />
                                            </label>
                                            <label class="qin-field">
                                                <span>${t("参考图数组字段名", "Reference image array field")}</span>
                                                <input class="qin-input mono" id="cvid_reference_image_field" value="${escapeHtml(activeCloudVid.referenceImageField || '')}" />
                                            </label>
                                            <label class="qin-field">
                                                <span>${t("参考视频数组字段名", "Reference video array field")}</span>
                                                <input class="qin-input mono" id="cvid_reference_video_field" value="${escapeHtml(activeCloudVid.referenceVideoField || '')}" />
                                            </label>
                                            <label class="qin-field">
                                                <span>${t("参考图上限", "Reference image limit")}</span>
                                                <input class="qin-input mono" type="number" min="1" max="50" id="cvid_max_reference_images" value="${Number(activeCloudVid.maxReferenceImages) || 3}" />
                                            </label>
                                            <label class="qin-field">
                                                <span>${t("参考视频上限", "Reference video limit")}</span>
                                                <input class="qin-input mono" type="number" min="1" max="16" id="cvid_max_reference_videos" value="${Number(activeCloudVid.maxReferenceVideos) || 1}" />
                                            </label>
                                            <label class="qin-field">
                                                <span>${t("参考视频传输格式", "Reference video transport")}</span>
                                                <select class="qin-select" id="cvid_reference_video_mode">
                                                    <option value="url" ${activeCloudVid.referenceVideoMode !== 'data_url' ? 'selected' : ''}>${t("公网链接", "Public URLs")}</option>
                                                    <option value="data_url" ${activeCloudVid.referenceVideoMode === 'data_url' ? 'selected' : ''}>${t("本地文件（JSON Data URL / Multipart 文件）", "Local file (JSON Data URL / multipart file)")}</option>
                                                </select>
                                            </label>
                                        </div>
                                        <div class="qin-meta-dim" style="margin-top:6px;">${t("按中转站文档填写字段，留空关闭对应能力。参考素材使用 JSON 数组或 Multipart 同名字段。要求嵌套对象的渠道可导入自定义协议。", "Set fields documented by the relay. Blank fields disable those inputs. References use JSON arrays or repeated multipart fields. Import a custom protocol for nested structures.")}</div>` : ''}
                                        ${activeCloudVid.protocol === 'volcengine_seedance' ? `<label class="qin-field" style="margin-top:8px;">
                                            <span>${t("模型能力（使用 ep-* 端点时按实际模型选择）", "Model capabilities (select the backing model for an ep-* endpoint)")}</span>
                                            <select class="qin-select" id="cvid_seedance_media_model">
                                                ${[['', t("从模型 ID 识别", "Detect from model ID")], ['2.5', 'Seedance 2.5'], ['2.5-flash', 'Seedance 2.5 Flash'],
                                                    ['2.0', 'Seedance 2.0'], ['2.0-fast', 'Seedance 2.0 Fast'], ['2.0-mini', 'Seedance 2.0 Mini'],
                                                    ['first_last', t("仅首尾帧", "First and last frames only")]]
                                                    .map(([value, label]) => `<option value="${value}" ${(activeCloudVid.seedanceMediaModel || '') === value ? 'selected' : ''}>${escapeHtml(label)}</option>`).join('')}
                                            </select>
                                        </label>` : ''}
                                        ${
                                            activeCloudVid.protocol === 'minimax_hailuo'
                                                ? `<label class="qin-field" style="margin-top:8px;">
                                                    <span>${t("MiniMax 取件路径 (支持 {file_id})", "MiniMax retrieval path (supports {file_id})")}</span>
                                                    <input type="text" class="qin-input mono" id="cvid_retrieve_path" value="${escapeHtml(activeCloudVid.retrievePath || '/v1/files/retrieve?file_id={file_id}')}" />
                                                </label>`
                                                : ''
                                        }
                                        <label class="qin-field" style="margin-top:8px;">
                                            <span>${t("额外合并进请求体的 JSON 参数（如 {\"prompt_optimizer\": true, \"camerafixed\": false}）", "Additional JSON parameters merged into the request (e.g. {\"prompt_optimizer\": true, \"camerafixed\": false})")}</span>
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
                                    <h2>${t("ComfyUI 地址与状态", "ComfyUI addresses & status")}</h2>
                                    <span class="qin-meta-dim">${t("本地零依赖免 CORS 代理，生图端、视频端、局部精修端可分别指向不同端口", "Local dependency-free proxy bypasses CORS. Image, video and refinement endpoints can use different ports.")}</span>
                                </div>
                                <button type="button" class="qin-btn qin-btn-primary" id="eng_probe_all">${icon('refresh', 14)} ${t("探测 GPU 与队列", "Probe GPU & queue")}</button>
                            </div>

                            <div class="qin-three-col">
                                <label class="qin-field">
                                    <span>${t("生图 ComfyUI 地址", "Image ComfyUI URL")}</span>
                                    <input type="text" class="qin-input mono" id="eng_img_url" value="${escapeHtml(cfg.comfyUrl || 'http://127.0.0.1:8188')}" />
                                </label>
                                <label class="qin-field">
                                    <span>${t("独立视频端地址（留空沿用生图端）", "Separate video URL (blank uses image endpoint)")}</span>
                                    <input type="text" class="qin-input mono" id="eng_vid_url" value="${escapeHtml(cfg.video?.comfyUrl || '')}" placeholder="${t('留空沿用', 'Leave blank to use')} ${escapeHtml(cfg.comfyUrl)}" />
                                </label>
                                <label class="qin-field">
                                    <span>${t("局部精修端地址（留空沿用生图端）", "Refinement URL (blank uses image endpoint)")}</span>
                                    <input type="text" class="qin-input mono" id="eng_dir_url" value="${escapeHtml(dcfg.comfyUrl || '')}" placeholder="${t("例如 http://127.0.0.1:8288", "e.g. http://127.0.0.1:8288")}" />
                                </label>
                            </div>

                            <div class="qin-two-col" style="margin-top:12px;">
                                ${renderGpuCard(t('生图端状态', "Image endpoint status"), imgStat)}
                                ${renderGpuCard(vidStat.shared ? t('视频端状态（共用生图端）', "Video endpoint status (shared with image)") : t('独立视频端状态', "Separate video endpoint status"), vidStat)}
                            </div>

                            ${renderComfyPrivatePanel()}

                            <div class="qin-box">
                                <div class="qin-field-bar">
                                    <span>${t("常用算力节点书签", "Compute endpoint bookmarks")}</span>
                                    <button type="button" class="qin-btn-xs" id="eng_add_endpoint">${icon('plus', 11)} ${t("添加节点", "Add endpoint")}</button>
                                </div>
                                <div class="qin-endpoints-list" id="eng_endpoints_list">
                                    ${(cfg.endpoints || [])
                                        .map(
                                            (ep, idx) => `
                                        <div class="qin-ep-chip">
                                            <span class="qin-ep-name">${escapeHtml(ep.name)}</span>
                                            <code class="qin-meta-dim">${escapeHtml(ep.url)}</code>
                                            <div class="qin-ep-actions">
                                                <button type="button" class="qin-btn-xs" data-ep-use-img="${idx}">${t("设为图端", "Set for images")}</button>
                                                <button type="button" class="qin-btn-xs" data-ep-use-vid="${idx}">${t("设为视频端", "Set for video")}</button>
                                                <button type="button" class="qin-btn-xs" data-ep-use-dir="${idx}">${t("设为精修端", "Set for refinement")}</button>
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
                                    <h2>${t("超时（0 = 不限时）", "Timeout (0 = unlimited)")}</h2>
                                    <span class="qin-meta-dim">${t("彻底告别长工作流与图生视频 10 分钟强制断开", "Avoid interruption of long workflows and image-to-video generation")}</span>
                                </div>
                            </div>
                            <div class="qin-two-col">
                                <div class="qin-box" style="margin-top:0;">
                                    <div class="qin-field-bar">
                                        <span>${t("生图与局部精修超时", "Image & refinement timeout")}</span>
                                        <strong class="qin-badge is-accent">${formatDurationHint((Number(cfg.imageTimeoutSec) || 0) * 1000)}</strong>
                                    </div>
                                    <div class="qin-inline-row" style="margin-top:8px;flex-wrap:wrap;">
                                        <input type="number" class="qin-input mono" id="eng_img_timeout" value="${cfg.imageTimeoutSec ?? 600}" min="0" step="60" style="width:96px;" />
                                        <span class="qin-meta-dim">${t("秒", "sec")}</span>
                                        <div class="qin-btn-group">
                                            ${[[300, t('5分', "5 min")], [600, t('10分', "10 min")], [1800, t('30分', "30 min")], [0, t('不限时', "Unlimited")]]
                                                .map(([s, l]) => `<button type="button" class="qin-pill-btn ${Number(cfg.imageTimeoutSec) === s ? 'is-active' : ''}" data-img-to="${s}">${l}</button>`)
                                                .join('')}
                                        </div>
                                    </div>
                                </div>

                                <div class="qin-box" style="margin-top:0;">
                                    <div class="qin-field-bar">
                                        <span>${t("图生视频 (I2V) 超时", "Image-to-video (I2V) timeout")}</span>
                                        <strong class="qin-badge is-accent">${formatDurationHint((Number(cfg.video?.timeoutSec) || 0) * 1000)}</strong>
                                    </div>
                                    <div class="qin-inline-row" style="margin-top:8px;flex-wrap:wrap;">
                                        <input type="number" class="qin-input mono" id="eng_vid_timeout" value="${cfg.video?.timeoutSec ?? 1800}" min="0" step="60" style="width:96px;" />
                                        <span class="qin-meta-dim">${t("秒", "sec")}</span>
                                        <div class="qin-btn-group">
                                            ${[[900, t('15分', "15 min")], [1800, t('30分', "30 min")], [3600, t('1小时', "1 hour")], [0, t('不限时', "Unlimited")]]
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
                                    <span class="qin-meta-dim">${t("内置免 CORS 代理与零依赖 ZIP 解压，支持 V5 params_version=4 与 Opus 免费防扣点保护", "Built-in CORS-free proxy and dependency-free ZIP extraction support V5 params_version=4 and Opus free-generation protection.")}</span>
                                </div>
                                <button type="button" class="qin-btn qin-btn-primary" id="nai_test_btn">${icon('key', 14)} ${t("测试 Key 并查 Anlas", "Test key & check Anlas")}</button>
                            </div>

                            ${
                                naiStatusCache
                                    ? `<div class="qin-banner is-ok">
                                        <span>${icon('check', 14)} ${t("NovelAI 已连通 · 订阅：", "NovelAI connected · Subscription: ")}<strong>${escapeHtml(naiStatusCache.tierLabel)}</strong> ${t("· 剩余 Anlas：", "· Remaining Anlas: ")}<strong>${naiStatusCache.anlas}</strong></span>
                                    </div>`
                                    : ''
                            }

                            <div class="qin-two-col">
                                <label class="qin-field">
                                    <span>Persistent API Token（pst-...）</span>
                                    <input type="password" class="qin-input mono" id="nai_api_key" value="${escapeHtml(nai.apiKey || '')}" placeholder="pst-xxxxxxxxxxxxxxxx" autocomplete="off" />
                                </label>
                                <label class="qin-field">
                                    <span>${t("自定义反代地址（留空直连官方）", "Custom proxy URL (leave blank for official API)")}</span>
                                    <input type="text" class="qin-input mono" id="nai_api_url" value="${escapeHtml(nai.apiUrl || '')}" placeholder="${t("留空使用官方地址", "Leave blank for official API")}" />
                                </label>
                            </div>

                            <div class="qin-three-col" style="margin-top:12px;">
                                <label class="qin-field">
                                    <span>${t("模型版本", "Model version")}</span>
                                    <select class="qin-select" id="nai_model">
                                        ${NOVELAI_MODELS.map(m => `<option value="${escapeHtml(m.id)}" ${nai.model === m.id ? 'selected' : ''}>${escapeHtml(t(m.label, m.labelEn))}</option>`).join('')}
                                        <option value="custom" ${nai.model === 'custom' ? 'selected' : ''}>${t("自定义模型 ID...", "Custom model ID...")}</option>
                                    </select>
                                </label>
                                <label class="qin-field">
                                    <span>${t("自定义模型 ID", "Custom model ID")}</span>
                                    <input type="text" class="qin-input mono" id="nai_custom_model" value="${escapeHtml(nai.customModel || '')}" placeholder="${t("例如 nai-diffusion-5-full", "e.g. nai-diffusion-5-full")}" />
                                </label>
                                <label class="qin-field">
                                    <span>${t("采样器", "Sampler")}</span>
                                    <select class="qin-select" id="nai_sampler">
                                        ${NOVELAI_SAMPLERS.map(s => `<option value="${escapeHtml(s.id)}" ${nai.sampler === s.id ? 'selected' : ''}>${escapeHtml(t(s.label, s.labelEn))}</option>`).join('')}
                                    </select>
                                </label>
                            </div>

                            <div class="qin-four-col" style="margin-top:12px;">
                                <label class="qin-field">
                                    <span>${t("噪声调度", "Noise schedule")}</span>
                                    <select class="qin-select" id="nai_noise">
                                        ${NOVELAI_NOISE_SCHEDULES.map(n => `<option value="${escapeHtml(n.id)}" ${nai.noiseSchedule === n.id ? 'selected' : ''}>${escapeHtml(t(n.label, n.labelEn))}</option>`).join('')}
                                    </select>
                                </label>
                                <label class="qin-field">
                                    <span>${t("步数 Steps", "Steps")}</span>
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
                                        ${NOVELAI_UC_PRESETS.map(u => `<option value="${u.id}" ${Number(nai.ucPreset ?? 0) === u.id ? 'selected' : ''}>${escapeHtml(t(u.label, u.labelEn))}</option>`).join('')}
                                    </select>
                                </label>
                                <div class="qin-check-row" style="align-self:end;padding-bottom:6px;">
                                    <label class="qin-check-mini"><input type="checkbox" id="nai_anlas_guard" ${nai.anlasGuard !== false ? 'checked' : ''} /><span>${t("Opus 免费保护", "Opus free-generation protection")}</span></label>
                                    <label class="qin-check-mini"><input type="checkbox" id="nai_quality" ${nai.qualityToggle !== false ? 'checked' : ''} /><span>${t("画质增强", "Quality enhancement")}</span></label>
                                    <label class="qin-check-mini"><input type="checkbox" id="nai_variety" ${nai.varietyPlus ? 'checked' : ''} /><span>Variety+</span></label>
                                    <label class="qin-check-mini"><input type="checkbox" id="nai_global_affix" ${nai.useGlobalAffixes !== false ? 'checked' : ''} /><span>${t("沿用全局前后缀", "Use global prefix/suffix")}</span></label>
                                    ${
                                        isV3
                                            ? `<label class="qin-check-mini"><input type="checkbox" id="nai_smea" ${nai.smea ? 'checked' : ''} /><span>V3 SMEA</span></label>
                                               <label class="qin-check-mini"><input type="checkbox" id="nai_smea_dyn" ${nai.smeaDyn ? 'checked' : ''} /><span>DYN</span></label>`
                                            : ''
                                    }
                                </div>
                            </div>

                            <label class="qin-field" style="margin-top:12px;">
                                <span>${t("NovelAI 独立负面提示词", "NovelAI negative prompt")}</span>
                                <textarea id="nai_neg" class="qin-textarea" rows="3">${escapeHtml(nai.negativePrompt || '')}</textarea>
                            </label>
                        `
                            : `
                            <div class="qin-panel-head">
                                <div>
                                    <h2>${t("多账号与数据隔离", "Multiple accounts & data isolation")}</h2>
                                    <span class="qin-meta-dim">${t("支持本地单账号免密（含本地多工作空间）与局域网/公网多账号密码隔离模式，每个账号文件独立存储于", "Supports local passwordless single-account mode (including multiple workspaces) and password-protected accounts over LAN/internet. Separate account files are stored in")} <code>data/users/&lt;uid&gt;/</code></span>
                                </div>
                                <button type="button" class="qin-btn qin-btn-primary" id="eng_open_account_mgr">${icon('shield', 14)} ${t("管理账号与切换模式", "Manage accounts and switch mode")}</button>
                            </div>

                            <div class="qin-divider"></div>

                            <div class="qin-panel-head">
                                <div>
                                    <h2>${t("精修审图模型", "Refinement vision model")}</h2>
                                    <span class="qin-meta-dim">${t("可选配置：不填也可直接使用本地空间几何直编译", "Optional. Local geometry-based compilation works without a vision model.")}</span>
                                </div>
                                <div class="qin-btn-group">
                                    <label class="qin-check-mini">
                                        <input type="checkbox" id="dir_cfg_use_vision" ${dcfg.useVisionApi ? 'checked' : ''} />
                                        <span>${t("默认启用 AI 视觉审片", "Enable AI vision review by default")}</span>
                                    </label>
                                    ${!linkedVisionProfile ? `<button type="button" class="qin-btn qin-btn-primary" id="dir_cfg_fetch_models">
                                        ${icon('refresh', 14)} <span>${t("拉取模型", "Fetch models")}</span>
                                    </button>` : ''}
                                </div>
                            </div>

                            <div class="qin-two-col">
                                <div class="qin-field" style="grid-column:1 / -1;">
                                    <span>${t('视觉审片连接', 'Vision review connection')}</span>
                                    ${renderModelPicker('vision')}
                                </div>
                                ${linkedVisionProfile ? `<div class="qin-meta-dim" style="grid-column:1 / -1;">${t('使用所选档案的连接信息和缓存设置，调用协议在上方选择。请选择支持图片输入的模型。', 'Uses the selected profile connection and cache settings. Choose a request protocol above and a model that supports image input.')}</div>` : `
                                <label class="qin-field">
                                    <span>${t("视觉接口协议", "Vision API protocol")}</span>
                                    <select class="qin-select" id="dir_cfg_provider">
                                        <option value="gemini" ${visionProfile.provider === 'gemini' ? 'selected' : ''}>${t("Google Gemini 原生协议", "Native Google Gemini protocol")}</option>
                                        <option value="anthropic" ${visionProfile.provider === 'anthropic' ? 'selected' : ''}>${t('Anthropic 原生协议', 'Native Anthropic protocol')}</option>
                                        <option value="openai_compat" ${visionProfile.provider === 'openai_compat' ? 'selected' : ''}>${t("OpenAI 兼容多模态", "OpenAI-compatible multimodal")}</option>
                                    </select>
                                </label>
                                <div class="qin-field">
                                    <label for="dir_cfg_model">${t("视觉模型名称", "Vision model name")}</label>
                                    <input type="text" class="qin-input mono" id="dir_cfg_model" value="${escapeHtml(dcfg.visionModel ?? 'gemini-2.5-flash')}" placeholder="${t("手填模型 ID", "Enter model ID manually")}" />
                                    <select class="qin-select mono" id="dir_cfg_model_list" aria-label="${t("从已拉取的列表选择视觉模型", "Select a fetched vision model")}" hidden></select>
                                </div>
                                <label class="qin-field">
                                    <span>API Base URL</span>
                                    <input type="text" class="qin-input mono" id="dir_cfg_baseurl" value="${escapeHtml(dcfg.visionBaseUrl || '')}" placeholder="${t("留空使用官方地址", "Leave blank for official API")}" />
                                </label>
                                <label class="qin-field">
                                    <span>API Key</span>
                                    <input type="password" class="qin-input mono" id="dir_cfg_apikey" value="${escapeHtml(dcfg.visionApiKey || '')}" autocomplete="off" />
                                </label>
                                ${renderLlmCacheFields(visionProfile, 'dir_cfg', { streaming: true })}`}
                            </div>
                            <div id="dir_cfg_model_status" class="qin-meta-dim" role="status" style="margin-top:8px;"></div>

                            <div class="qin-divider"></div>

                            <div class="qin-panel-head">
                                <div>
                                    <h2>${t("局域网访问与备份", "LAN access & backup")}</h2>
                                    <span class="qin-meta-dim">${t("支持同局域网多设备登录，以及导入旧版 SillyTavern st-comfy-auto 配置", "Supports multi-device LAN access and importing legacy SillyTavern st-comfy-auto configuration.")}</span>
                                </div>
                                <div class="qin-btn-group">
                                    <button type="button" class="qin-btn" id="eng_export_all_cfg">${icon('download', 14)} ${t("导出全量配置", "Export all configuration")}</button>
                                    <button type="button" class="qin-btn qin-btn-soft" id="eng_import_stlp_btn">${icon('upload', 14)} ${t("导入配置 / STLP", "Import configuration / STLP")}</button>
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
                                                <span class="qin-meta-dim">${t("局域网直连：", "LAN access: ")}</span>
                                                <code class="mono">${escapeHtml(u)}</code>
                                                <button type="button" class="qin-btn-xs" data-copy-url="${escapeHtml(u)}">${icon('copy', 11)} ${t("复制链接", "Copy link")}</button>
                                            </div>
                                        `,
                                              )
                                              .join('')
                                        : `<span class="qin-meta-dim">${t("本机地址：http://127.0.0.1:", "Local address: http://127.0.0.1:")}${store.health?.port || 3888}</span>`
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
    else bindTrustHints(root);

    // LLM 子页事件
    if (activeSubTab === 'llm') {
        for (const scope of ['storyboard', 'director', 'workshop', 'vision']) bindModelPicker(root, scope);
    }
    root.querySelector('#llm_profile_select')?.addEventListener('change', e => {
        store.updateConfig(c => (c.llm.editorProfileId = e.target.value), { immediate: true });
    });
    root.querySelector('#llm_add_profile')?.addEventListener('click', () => {
        const name = prompt(t('新建 LLM API 档案名称（例如：DeepSeek V3 / Claude 中转）：', "New LLM API profile name (e.g. DeepSeek V3 / Claude relay):"));
        if (!name?.trim()) return;
        const id = `llm_${Date.now()}`;
        store.updateConfig(c => {
            c.llm.profiles.push({
                id,
                name: name.trim(),
                provider: 'openai_compat',
                baseUrl: '',
                apiKey: '',
                model: '',
            });
            c.llm.editorProfileId = id;
        }, { immediate: true });
        showToast(t(`已新增 LLM 档案「${name.trim()}」`, t.format`Added LLM profile "${name.trim()}"`), 'success');
    });
    root.querySelector('#llm_del_profile')?.addEventListener('click', () => {
        if (!activeLlm || !confirm(t(`确定删除 LLM 档案「${activeLlm.name}」吗？`, t.format`Delete LLM profile "${activeLlm.name}"?`))) return;
        store.updateConfig(c => {
            c.llm.profiles = c.llm.profiles.filter(p => p.id !== activeLlm.id);
            c.llm.editorProfileId = '';
            if (c.llm.activeProfileId === activeLlm.id) c.llm.activeProfileId = c.llm.profiles[0]?.id || '';
        }, { immediate: true });
    });

    const bindLlm = (sel, key, read = input => input.value.trim()) => {
        root.querySelector(sel)?.addEventListener('change', e => {
            store.updateConfig(c => {
                const p = store.getLlmEditorProfile();
                if (p) p[key] = read(e.target);
            }, { immediate: true, topic: key === 'baseUrl' ? 'engines_silent' : 'config' });
        });
    };
    bindLlm('#llm_p_name', 'name');
    root.querySelector('#llm_p_provider')?.addEventListener('change', e => {
        store.updateConfig(c => {
            const profile = store.getLlmEditorProfile();
            if (!profile) return;
            const officialHosts = {
                openai_compat: 'https://api.openai.com/v1',
                gemini: 'https://generativelanguage.googleapis.com',
                anthropic: 'https://api.anthropic.com',
            };
            if (String(profile.baseUrl || '').trim().replace(/\/+$/, '') === officialHosts[profile.provider]) profile.baseUrl = '';
            profile.provider = e.target.value;
        }, { immediate: true });
    });
    bindLlm('#llm_p_url', 'baseUrl');
    bindLlm('#llm_p_key', 'apiKey');
    bindLlm('#llm_p_model', 'model');
    bindLlm('#llm_p_api_mode', 'openAiApiMode');
    bindLlm('#llm_p_cache_key', 'promptCacheKey');
    bindLlm('#llm_p_stream_usage', 'streamUsage', input => input.checked);
    bindLlm('#llm_p_cache_ttl', 'anthropicCacheTtl');
    bindLlm('#llm_p_session_header', 'anthropicSessionHeader', input => input.checked);

    const doFetchLlm = async () => {
        const p = { ...store.getLlmEditorProfile() };
        const workspaceId = store.auth.user?.userId;
        const res = await studioApi.fetchLlmModels({ provider: p.provider, baseUrl: p.baseUrl, apiKey: p.apiKey });
        const list = Array.isArray(res.models) ? res.models : [];
        if (store.auth.user?.userId === workspaceId) saveLlmModelCatalog(p, list, workspaceId);
        return list;
    };
    root.querySelector('#llm_fetch_models')?.addEventListener('click', async () => {
        if (!store.getLlmEditorProfile()) return;
        try {
            showToast(t('正在通过服务端免跨域代理拉取模型列表...', "Fetching model list through the server proxy..."), 'info');
            const list = await doFetchLlm();
            renderEnginesView(root, ctx);
            showToast(t(`连通成功！共获取到 ${list.length} 个可用模型，可在模型框下拉选择`, t.format`Connected! ${list.length} available models found. Select one from the model dropdown.`), 'success');
        } catch (err) {
            showToast(err?.message || t('拉取模型失败，请检查地址与 API Key', "Failed to fetch models. Check URL and API key."), 'error', 5000);
        }
    });
    // 点击模型框展示全部候选；刷新后无缓存则静默拉取并直接回填
    bindDatalistDropdown(root.querySelector('#llm_p_model'), {
        getOptions: () => loadLlmModelCatalog(store.getLlmEditorProfile()),
        onNeedLoad: async () => {
            const p = store.getLlmEditorProfile();
            return p?.apiKey || (p?.provider === 'openai_compat' && p?.baseUrl) ? doFetchLlm() : [];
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
        catch (err) { showToast(err?.message || t('无法获取转换提示词。', "Could not retrieve conversion prompt."), 'error'); }
        finally { button.disabled = false; }
    });
    root.querySelectorAll('[data-cloud-protocol-export]').forEach(button => button.addEventListener('click', async () => {
        const kind = button.dataset.cloudProtocolExport;
        const profile = kind === 'image' ? store.getActiveCloudImageProfile() : store.getActiveCloudVideoProfile();
        button.disabled = true;
        try { await openCloudProtocolExport(profile, kind, workspaceId); }
        catch (err) { showToast(err?.message || t('无法导出渠道协议。', "Could not export channel protocol."), 'error'); }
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
        showToast(t('已切换全局生图引擎为「云端中转 API」', "Global image engine switched to cloud relay API"), 'success');
    });
    root.querySelector('#cvid_activate_eng')?.addEventListener('click', () => {
        store.updateConfig(c => (c.videoEngine = 'cloud_api'), { immediate: true });
        showToast(t('已切换全局视频引擎为「云端中转 API」', "Global video engine switched to cloud relay API"), 'success');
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
        showToast(t(`已按模板新建生图档案「${tpl.name}」`, t.format`Created image profile from template "${tpl.name}"`), 'success');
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
        showToast(t(`已按模板新建视频档案「${tpl.name}」`, t.format`Created video profile from template "${tpl.name}"`), 'success');
    });

    root.querySelector('#cimg_profile_select')?.addEventListener('change', e => {
        store.updateConfig(c => (c.cloud.activeImageProfileId = e.target.value), { immediate: true });
    });
    root.querySelector('#cimg_del_profile')?.addEventListener('click', () => {
        if (!activeCloudImg || !confirm(t(`确定删除云端生图档案「${activeCloudImg.name}」吗？`, t.format`Delete cloud image profile "${activeCloudImg.name}"?`))) return;
        store.updateConfig(c => {
            c.cloud.imageProfiles = c.cloud.imageProfiles.filter(p => p.id !== activeCloudImg.id);
            c.cloud.activeImageProfileId = c.cloud.imageProfiles[0]?.id || '';
        }, { immediate: true });
    });

    root.querySelector('#cvid_profile_select')?.addEventListener('change', e => {
        store.updateConfig(c => (c.cloud.activeVideoProfileId = e.target.value), { immediate: true });
    });
    root.querySelector('#cvid_del_profile')?.addEventListener('click', () => {
        if (!activeCloudVid || !confirm(t(`确定删除云端视频档案「${activeCloudVid.name}」吗？`, t.format`Delete cloud video profile "${activeCloudVid.name}"?`))) return;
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
            const message = error?.message || t('请填写有效的公网图片 URL', "Enter a valid public image URL.");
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
    bindCloudVid('#cvid_dur', 'duration', v => Math.max(nativeVideoInputs.minDuration || 2, Math.min(nativeVideoInputs.maxDuration || 30, Number(v) || 5)));
    bindCloudVid('#cvid_res', 'resolution');
    bindCloudVid('#cvid_ratio', 'aspectRatio');
    bindCloudVid('#cvid_submit_path', 'submitPath');
    bindCloudVid('#cvid_poll_path', 'pollPath');
    bindCloudVid('#cvid_frame_field', 'firstFrameField');
    bindCloudVid('#cvid_last_frame_field', 'lastFrameField');
    bindCloudVid('#cvid_reference_image_field', 'referenceImageField');
    bindCloudVid('#cvid_reference_video_field', 'referenceVideoField');
    bindCloudVid('#cvid_reference_video_mode', 'referenceVideoMode');
    bindCloudVid('#cvid_max_reference_images', 'maxReferenceImages', v => Math.max(1, Math.min(50, Math.trunc(Number(v) || 3))));
    bindCloudVid('#cvid_max_reference_videos', 'maxReferenceVideos', v => Math.max(1, Math.min(16, Math.trunc(Number(v) || 1))));
    bindCloudVid('#cvid_seedance_media_model', 'seedanceMediaModel');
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
            showToast(t('正在通过服务端免跨域拉取中转模型列表...', "Fetching relay models through the server proxy..."), 'info');
            const res = await requestCloudModels(profile, isVideo);
            const list = cloudModelOptions(res);
            saveModels(isVideo ? 'cvid' : 'cimg', profile.id, list);
            renderEnginesView(root, ctx);
            showToast(res.configuredOnly ? t('当前渠道协议未声明模型列表接口，可以直接填写模型 ID。', "Channel protocol has no model list endpoint. Enter the model ID manually.")
                : t(`已拉取 ${list.length} 个模型，可在模型 ID 框中选择。`, t.format`Fetched ${list.length} models. Select one in the model ID field.`), 'success');
        } catch (err) {
            showToast(err?.message || t('拉取模型失败（部分中转未开放 /models，可直接手填模型 ID 使用）', "Failed to fetch models. Some relays omit /models. Enter the model ID manually."), 'warn', 5500);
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
        showToast(t('正在探测 ComfyUI GPU 显存与排队状态...', "Probing ComfyUI GPU memory and queue status..."), 'info');
        await store.refreshComfyStats();
        showToast(store.comfyStats.image.ok ? t('ComfyUI 算力节点连接正常', "ComfyUI compute endpoint connected") : t('部分节点未响应', "Some endpoints did not respond"), store.comfyStats.image.ok ? 'success' : 'warn');
    });
    // 地址输入框失焦时保留按钮，避免重绘打断紧接着的授信点击。
    const saveUrl = update => {
        store.updateConfig(update, { immediate: true, topic: 'engines_silent' });
        syncClientUrls();
    };
    root.querySelector('#eng_img_url')?.addEventListener('change', e => saveUrl(c => (c.comfyUrl = e.target.value.trim() || 'http://127.0.0.1:8188')));
    root.querySelector('#eng_vid_url')?.addEventListener('change', e => saveUrl(c => (c.video.comfyUrl = e.target.value.trim())));
    root.querySelector('#eng_dir_url')?.addEventListener('change', e => saveUrl(c => (c.director.comfyUrl = e.target.value.trim())));
    root.querySelector('#eng_add_endpoint')?.addEventListener('click', () => {
        const name = prompt(t('节点名称：', "Endpoint name:"));
        if (!name?.trim()) return;
        const url = prompt(t('ComfyUI 地址：', "ComfyUI URL:"), 'http://127.0.0.1:8188');
        if (!url?.trim()) return;
        store.updateConfig(c => { c.endpoints = [...(c.endpoints || []), { id: `ep_${Date.now()}`, name: name.trim(), url: url.trim(), role: 'both' }]; }, { immediate: true });
    });
    root.querySelector('#eng_endpoints_list')?.addEventListener('click', e => {
        const imgBtn = e.target.closest('[data-ep-use-img]');
        if (imgBtn) { const ep = store.config.endpoints[Number(imgBtn.dataset.epUseImg)]; if (ep) { store.updateConfig(c => (c.comfyUrl = ep.url), { immediate: true }); syncClientUrls(); showToast(t(`生图端已切至：${ep.name}`, t.format`Image endpoint switched to ${ep.name}`), 'success'); } return; }
        const vidBtn = e.target.closest('[data-ep-use-vid]');
        if (vidBtn) { const ep = store.config.endpoints[Number(vidBtn.dataset.epUseVid)]; if (ep) { store.updateConfig(c => (c.video.comfyUrl = ep.url), { immediate: true }); syncClientUrls(); showToast(t(`视频端已切至：${ep.name}`, t.format`Video endpoint switched to ${ep.name}`), 'success'); } return; }
        const dirBtn = e.target.closest('[data-ep-use-dir]');
        if (dirBtn) { const ep = store.config.endpoints[Number(dirBtn.dataset.epUseDir)]; if (ep) { store.updateConfig(c => (c.director.comfyUrl = ep.url), { immediate: true }); syncClientUrls(); showToast(t(`精修端已切至：${ep.name}`, t.format`Refinement endpoint switched to ${ep.name}`), 'success'); } return; }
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
            store.updateConfig(c => (c.novelai[key] = val), { immediate: true, topic: key === 'apiUrl' ? 'engines_silent' : 'config' });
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
        if (!key) return showToast(t('请先填入 NovelAI API Token', "Enter a NovelAI API token first"), 'warn');
        try {
            showToast(t('正在查询 NovelAI 订阅与 Anlas 余额...', "Checking NovelAI subscription and Anlas balance..."), 'info');
            const st = await novelAiClient.testConnection({ apiKey: key, subscriptionUrl: store.config.novelai?.subscriptionUrl || '' });
            naiStatusCache = st;
            renderEnginesView(root, ctx);
            showToast(t(`连接成功：${st.tierLabel} · 余额 ${st.anlas} Anlas`, t.format`Connected: ${st.tierLabel} · Balance ${st.anlas} Anlas`), 'success');
        } catch (err) {
            showToast(err?.message || t('连接失败', "Connection failed"), 'error', 5000);
        }
    });

    // 导演 API 与多账号
    root.querySelector('#eng_open_account_mgr')?.addEventListener('click', () => ctx.openAccountManager());
    root.querySelector('#dir_cfg_use_vision')?.addEventListener('change', e => store.updateConfig(c => (c.director.useVisionApi = e.target.checked), { immediate: true }));
    if (activeSubTab === 'director_lan') {
        bindModelPicker(root, 'vision', { onChange: () => {
            if (Boolean(store.getLlmProfileFor('vision')) !== Boolean(linkedVisionProfile)) renderEnginesView(root, ctx);
        } });
    }
    root.querySelector('#dir_cfg_session_header')?.addEventListener('change', e =>
        store.updateConfig(c => (c.director.visionAnthropicSessionHeader = e.target.checked), { immediate: true, topic: 'engines_silent' }));
    root.querySelector('#dir_cfg_stream_usage')?.addEventListener('change', e =>
        store.updateConfig(c => (c.director.visionStreamUsage = e.target.checked), { immediate: true, topic: 'engines_silent' }));
    updateDirectorCatalogControls(root);
    for (const [id, key] of [
        ['dir_cfg_provider', 'visionProvider'],
        ['dir_cfg_baseurl', 'visionBaseUrl'],
        ['dir_cfg_apikey', 'visionApiKey'],
        ['dir_cfg_model', 'visionModel'],
        ['dir_cfg_model_list', 'visionModel'],
        ['dir_cfg_api_mode', 'visionOpenAiApiMode'],
        ['dir_cfg_cache_key', 'visionPromptCacheKey'],
        ['dir_cfg_cache_ttl', 'visionAnthropicCacheTtl'],
    ]) {
        root.querySelector(`#${id}`)?.addEventListener('change', e => {
            const value = e.target.value.trim();
            if (id === 'dir_cfg_model_list' && !value) return;
            if (key === 'visionProvider') {
                directorModelCatalog = null;
                store.updateConfig(c => (c.director[key] = value), { immediate: true });
                return;
            }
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
        const connection = getDirectorConnection(store.config);
        if (!connection.apiKey && (connection.provider !== 'openai_compat' || !connection.baseUrl)) {
            showToast(t('请先填写精修审图模型的 API Key', "Enter the API key for the refinement vision model first"), 'warn');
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
            let message = String(err?.message || t('请检查 API 地址和 Key', "Check API URL and key"));
            if (connection.apiKey) {
                message = message.replaceAll(connection.apiKey, '[已隐藏]').replaceAll(encodeURIComponent(connection.apiKey), '[已隐藏]');
            }
            request.error = message.slice(0, 280);
        } finally {
            request.loading = false;
            if (getDirectorCatalog(store.config) === request) updateDirectorCatalogControls(root);
        }
    });

    root.querySelectorAll('[data-copy-url]').forEach(btn => {
        btn.addEventListener('click', async () => {
            const ok = await copyTextToClipboard(btn.dataset.copyUrl);
            showToast(ok ? t('已复制局域网访问链接', "LAN access link copied") : t('复制失败', "Copy failed"), ok ? 'success' : 'warn');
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
        showToast(t('已导出全量配置备份', "Full configuration backup exported"), 'success');
    });
    const impInput = root.querySelector('#eng_import_file');
    root.querySelector('#eng_import_stlp_btn')?.addEventListener('click', () => impInput?.click());
    impInput?.addEventListener('change', async () => {
        const f = impInput.files?.[0];
        if (!f) return;
        try {
            store.importLegacyStlpSettings(JSON.parse(await f.text()));
            syncClientUrls();
            showToast(t('配置已导入并持久化', "Configuration imported and saved"), 'success');
        } catch (err) {
            showToast(t(`导入失败：${err?.message || err}`, t.format`Import failed: ${err?.message || err}`), 'error');
        }
    });
}
