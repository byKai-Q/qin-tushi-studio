import { t } from './i18n.js';
import { studioApi } from './api.js';
import { escapeHtml } from './canvas-utils.js';
import { icon } from './icons.js';
import { store } from './state.js';
import { showToast } from './ui-kit.js';

const CACHE_PREFIX = 'qin_llm_models_v1:';
const attempts = new Map();
const requests = new Map();
const catalogs = new Map();

function catalogKey(profile, workspaceId) {
    let locator = '';
    try {
        const url = new URL(profile.baseUrl);
        locator = url.origin + url.pathname.replace(/\/+$/, '');
    } catch { /* 空地址使用协议默认端点 */ }
    return CACHE_PREFIX + JSON.stringify([workspaceId, profile.id, profile.provider, locator]);
}

export function loadLlmModelCatalog(profile, workspaceId = store.auth.user?.userId) {
    if (!profile || !workspaceId) return [];
    const key = catalogKey(profile, workspaceId);
    if (catalogs.has(key)) return catalogs.get(key);
    try {
        const saved = JSON.parse(localStorage.getItem(key) || '[]');
        if (Array.isArray(saved)) return saved.filter(model => typeof model === 'string' && model.trim());
    } catch { /* 存储不可用时仍可按已有配置和手填选择 */ }
    return [];
}

export function saveLlmModelCatalog(profile, models, workspaceId = store.auth.user?.userId) {
    if (!profile || !workspaceId) return;
    const key = catalogKey(profile, workspaceId);
    const names = [...new Set((Array.isArray(models) ? models : [])
        .filter(model => typeof model === 'string')
        .map(model => model.trim()).filter(Boolean))];
    catalogs.set(key, names);
    try { localStorage.setItem(key, JSON.stringify(names)); } catch { /* 当页仍能使用已拉取的列表 */ }
}

function listOptions(scope) {
    const active = store.getLlmProfileFor(scope);
    const entries = (store.config.llm?.profiles || []).flatMap(profile =>
        [...new Set([
            profile.id === active?.id && active.model,
            ...loadLlmModelCatalog(profile),
            profile.model,
        ].filter(Boolean))].map(model => ({ profile, model })),
    );
    const countByModel = new Map();
    for (const { model } of entries) countByModel.set(model, (countByModel.get(model) || 0) + 1);
    const models = entries.map(({ profile, model }) => {
        const label = countByModel.get(model) > 1 ? `${model} · ${profile.name || profile.id}` : model;
        const selected = profile.id === active?.id && model === active.model;
        return `<option value="${escapeHtml(JSON.stringify([profile.id, model]))}" ${selected ? 'selected' : ''}>${escapeHtml(label)}</option>`;
    }).join('');
    const placeholder = !active?.model ? `<option value="" selected disabled>${t("选择模型", "Select model")}</option>` : '';
    const manual = active ? `<option value="manual">${t("手填模型 ID…", "Enter model ID…")}</option>` : '';
    return placeholder + models + manual;
}

export function renderModelPicker(scope, { disabled = false } = {}) {
    return `<div data-model-picker="${scope}" style="display:flex;align-items:center;gap:4px;min-width:0;flex:1;">
        <select class="qin-select" data-model-choice aria-label="${t("选择模型", "Select model")}" style="width:100%;min-width:0;" ${disabled ? 'disabled' : ''}>${listOptions(scope)}</select>
        <button type="button" class="qin-btn-xs" data-model-refresh title="${t("拉取模型列表", "Fetch model list")}" aria-label="${t("拉取模型列表", "Fetch model list")}" ${disabled ? 'disabled' : ''}>${icon('refresh', 13)}</button>
    </div>`;
}

function fetchCatalog(profile, workspaceId, force) {
    const key = catalogKey(profile, workspaceId);
    const { apiKey = '', provider, baseUrl } = profile;
    const pending = requests.get(key);
    if (pending?.apiKey === apiKey) return pending.promise;
    const tried = attempts.has(key);
    if (!force && (tried ? attempts.get(key) === apiKey : loadLlmModelCatalog(profile, workspaceId).length)) return null;
    attempts.set(key, apiKey);
    const entry = { apiKey, promise: studioApi.fetchLlmModels({ provider, baseUrl, apiKey }) };
    entry.promise = entry.promise.then(res => {
        if (requests.get(key) !== entry || store.auth.user?.userId !== workspaceId) return;
        const current = (store.config.llm?.profiles || []).find(p => p.id === profile.id);
        if (current && catalogKey(current, workspaceId) === key && (current.apiKey || '') === apiKey) {
            saveLlmModelCatalog(profile, res?.models, workspaceId);
        }
    }).finally(() => {
        if (requests.get(key) === entry) requests.delete(key);
    });
    requests.set(key, entry);
    return entry.promise;
}

export function bindModelPicker(root, scope, { onChange, onRender } = {}) {
    const findPicker = () => root.querySelector(`[data-model-picker="${scope}"]`);
    const picker = findPicker();
    if (!picker) return;
    const select = picker.querySelector('[data-model-choice]');
    const button = picker.querySelector('[data-model-refresh]');
    select.addEventListener('change', () => {
        if (select.value === 'manual') {
            const active = store.getLlmProfileFor(scope);
            const name = active && prompt(t("输入模型 ID", "Enter model ID"), active.model || '');
            if (name?.trim()) store.setLlmSelection(scope, active.id, name);
        } else if (select.value) {
            store.setLlmSelection(scope, ...JSON.parse(select.value));
        }
        select.innerHTML = listOptions(scope);
        onChange?.();
    });

    const refresh = async (force) => {
        const workspaceId = store.auth.user?.userId;
        if (!workspaceId) return;
        const available = (store.config.llm?.profiles || []).filter(p => p.apiKey || (force && p.baseUrl && p.provider !== 'gemini'));
        const pending = available.map(p => fetchCatalog({ ...p }, workspaceId, force)).filter(Boolean);
        if (pending.length === 0) {
            if (force) showToast(t("请在「连接」中填写模型 API 地址或 Key", "Enter a model API URL or key in Connections"), 'warn');
            return;
        }
        button.setAttribute('aria-busy', 'true');
        button.disabled = true;
        const result = await Promise.allSettled(pending);
        if (store.auth.user?.userId !== workspaceId) return;
        const current = findPicker();
        if (current === picker) {
            for (const mounted of root.querySelectorAll('[data-model-picker]')) {
                const choice = mounted.querySelector('[data-model-choice]');
                if (choice) choice.innerHTML = listOptions(mounted.dataset.modelPicker);
            }
            button.removeAttribute('aria-busy');
            button.disabled = select.disabled;
            onRender?.();
        }
        if (force) {
            const failures = result.filter(item => item.status === 'rejected').length;
            if (failures) showToast(t(`${failures} 个接口未能拉取模型，请检查连接配置或手填模型 ID`, t.format`${failures} endpoints failed to fetch models. Check the connection settings or enter a model ID manually.`), 'warn');
            else showToast(t("模型列表已更新", "Model list updated"), 'success');
        }
    };
    button.addEventListener('click', () => refresh(true));
    if (!select.disabled) refresh(false);
}
