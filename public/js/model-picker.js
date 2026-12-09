import { t } from './i18n.js';
import { studioApi } from './api.js';
import { escapeHtml } from './canvas-utils.js';
import { icon } from './icons.js';
import { store } from './state.js';
import { showToast } from './ui-kit.js';
import { LLM_PROTOCOLS } from './core/llm-profile.js';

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

export function llmProtocolLabel(provider) {
    if (provider === 'anthropic') return t('Anthropic 原生', 'Native Anthropic');
    if (provider === 'gemini') return t('Gemini 原生', 'Native Gemini');
    return t('OpenAI 兼容', 'OpenAI compatible');
}

function listModels(profile) {
    const saved = (store.config.llm?.profiles || []).find(item => item.id === profile.id);
    // 一个中转可能只从其中一种协议返回目录，切换调用协议时沿用这个档案已知的模型 ID。
    const models = [...new Set([profile.model, saved?.model, ...loadLlmModelCatalog(profile), ...loadLlmModelCatalog(saved)].filter(Boolean))];
    return [
        !profile.model ? `<option value="" selected disabled>${t('选择模型', 'Select model')}</option>` : '',
        ...models.map(model => `<option value="${escapeHtml(JSON.stringify(model))}" ${model === profile.model ? 'selected' : ''}>${escapeHtml(model)}</option>`),
        `<option value="manual">${t('手填模型 ID…', 'Enter model ID…')}</option>`,
    ].join('');
}

function recommendsAnthropic(profile) {
    return profile?.provider === 'openai_compat' && /\bclaude\b/i.test(profile.model || '');
}

function renderControls(scope, disabled) {
    const active = store.getLlmProfileFor(scope);
    const profiles = store.config.llm?.profiles || [];
    const storedProfile = profiles.find(profile => profile.id === active?.id);
    const protocolOverride = store.getLlmProtocol(scope);
    const placeholder = scope === 'vision'
        ? `<option value="" ${active ? '' : 'selected'}>${t('独立填写', 'Configure separately')}</option>`
        : !active ? `<option value="" disabled selected>${t('请先添加 API 档案', 'Add an API profile first')}</option>` : '';
    const options = profiles.map(profile => `<option value="${escapeHtml(profile.id)}" ${profile.id === active?.id ? 'selected' : ''}>${escapeHtml(profile.name || profile.id)}</option>`).join('');
    const protocols = LLM_PROTOCOLS.map(provider =>
        `<option value="${provider}" ${provider === protocolOverride ? 'selected' : ''}>${llmProtocolLabel(provider)}</option>`).join('');
    const inherit = `${t('沿用档案', 'Use profile default')} · ${llmProtocolLabel(storedProfile?.provider)}`;
    return `<select class="qin-select" data-model-profile aria-label="${t('API 档案', 'API profile')}" title="${escapeHtml(storedProfile?.name || storedProfile?.id || t('API 档案提供地址和 Key', 'The API profile provides the URL and key'))}" style="flex:1 1 125px;min-width:min(125px,100%);" ${disabled ? 'disabled' : ''}>${placeholder}${options}</select>
        ${active ? `<select class="qin-select" data-model-protocol aria-label="${t('调用协议', 'Request protocol')}" title="${t('只切换当前入口的调用协议，沿用已选档案的地址和 Key', 'Change the protocol for this entry while using its selected profile URL and key')}" style="flex:1 1 125px;min-width:min(125px,100%);" ${disabled ? 'disabled' : ''}>
            <option value="" ${protocolOverride ? '' : 'selected'}>${inherit}</option>${protocols}
        </select>` : ''}
        ${active ? `<div style="display:flex;align-items:center;gap:4px;flex:2.7 1 190px;min-width:min(190px,100%);">
            <select class="qin-select" data-model-choice aria-label="${t('选择模型', 'Select model')}" title="${escapeHtml(active.model || '')}" style="width:100%;min-width:0;" ${disabled ? 'disabled' : ''}>${listModels(active)}</select>
            <button type="button" class="qin-btn-xs" data-model-refresh title="${t('拉取当前档案的模型列表', 'Fetch models from the selected profile')}" aria-label="${t('拉取当前档案的模型列表', 'Fetch models from the selected profile')}" ${disabled ? 'disabled' : ''}>${icon('refresh', 13)}</button>
        </div>
        <span class="qin-meta-dim" data-model-protocol-tip style="flex-basis:100%;" ${recommendsAnthropic(active) ? '' : 'hidden'}>${t('当前 Claude 走 OpenAI 兼容。若中转支持 Messages，可在此切换 Anthropic 原生。', 'This Claude model uses OpenAI compatible requests. If the gateway supports Messages, select Native Anthropic here.')}</span>` : ''}`;
}

export function renderModelPicker(scope, { disabled = false } = {}) {
    return `<div data-model-picker="${scope}" style="display:flex;flex-wrap:wrap;align-items:center;gap:4px;min-width:0;flex:1;">${renderControls(scope, disabled)}</div>`;
}

function fetchCatalog(profile, workspaceId, force) {
    const key = catalogKey(profile, workspaceId);
    const { apiKey = '', provider, baseUrl } = profile;
    const pending = requests.get(key);
    if (pending?.apiKey === apiKey) return pending.promise;
    const tried = attempts.has(key);
    if (!force && (tried ? attempts.get(key) === apiKey : loadLlmModelCatalog(profile, workspaceId).length)) return null;
    attempts.set(key, apiKey);
    const saved = (store.config.llm?.profiles || []).find(item => item.id === profile.id);
    const savedKey = saved && catalogKey(saved, workspaceId);
    const entry = { apiKey, promise: studioApi.fetchLlmModels({ provider, baseUrl, apiKey }) };
    entry.promise = entry.promise.then(res => {
        if (requests.get(key) !== entry || store.auth.user?.userId !== workspaceId) return;
        const current = (store.config.llm?.profiles || []).find(p => p.id === profile.id);
        if (current && catalogKey(current, workspaceId) === savedKey && (current.apiKey || '') === apiKey) {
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
    const disabled = picker.querySelector('[data-model-profile]').disabled;

    const refresh = async (force) => {
        const workspaceId = store.auth.user?.userId;
        const profile = store.getLlmProfileFor(scope);
        if (!workspaceId || !profile) return;
        if (!profile.apiKey && !(force && profile.baseUrl && profile.provider === 'openai_compat')) {
            if (force) showToast(t('请在「连接」中填写当前档案的 API 地址或 Key', 'Enter an API URL or key for this profile in Connections'), 'warn');
            return;
        }
        const pending = fetchCatalog(profile, workspaceId, force);
        if (!pending) return;
        const button = picker.querySelector('[data-model-refresh]');
        button.setAttribute('aria-busy', 'true');
        button.disabled = true;
        try {
            await pending;
            if (store.auth.user?.userId !== workspaceId) return;
            for (const mounted of root.querySelectorAll('[data-model-picker]')) {
                const current = store.getLlmProfileFor(mounted.dataset.modelPicker);
                const choice = mounted.querySelector('[data-model-choice]');
                if (choice && current?.id === profile.id) choice.innerHTML = listModels(current);
            }
            if (findPicker() === picker) onRender?.();
            if (force) showToast(t('模型列表已更新', 'Model list updated'), 'success');
        } catch {
            if (force && store.auth.user?.userId === workspaceId) {
                showToast(t('当前档案未能拉取模型，请检查连接配置或手填模型 ID', 'Failed to fetch models for this profile. Check the connection or enter a model ID manually.'), 'warn');
            }
        } finally {
            button.removeAttribute('aria-busy');
            button.disabled = disabled;
        }
    };
    picker.addEventListener('change', event => {
        const select = event.target;
        if (select.matches('[data-model-profile], [data-model-protocol]')) {
            const changingProtocol = select.matches('[data-model-protocol]');
            if (changingProtocol) store.setLlmProtocol(scope, select.value);
            else store.setLlmSelection(scope, select.value);
            picker.innerHTML = renderControls(scope, disabled);
            picker.querySelector(changingProtocol ? '[data-model-protocol]' : '[data-model-profile]')?.focus({ preventScroll: true });
            onChange?.();
            if (findPicker() === picker) refresh(false);
        } else if (select.matches('[data-model-choice]')) {
            const active = store.getLlmProfileFor(scope);
            if (!active) return;
            const model = select.value === 'manual'
                ? prompt(t('输入模型 ID', 'Enter model ID'), active.model || '')
                : select.value && JSON.parse(select.value);
            if (model?.trim()) store.setLlmSelection(scope, active.id, model);
            const next = store.getLlmProfileFor(scope);
            select.innerHTML = listModels(next);
            select.title = next.model || '';
            picker.querySelector('[data-model-protocol-tip]').hidden = !recommendsAnthropic(next);
            if (model?.trim()) onChange?.();
        }
    });
    picker.addEventListener('click', event => {
        if (event.target.closest('[data-model-refresh]')) refresh(true);
    });
    if (!disabled) refresh(false);
}
