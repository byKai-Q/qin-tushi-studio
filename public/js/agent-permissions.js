import { studioApi } from './api.js';
import { store } from './state.js';
import { escapeHtml } from './canvas-utils.js';
import { showToast } from './ui-kit.js';
import { t } from './i18n.js';

const modes = [
    () => t('全手动', 'Manual'),
    () => t('半自动', 'Assisted'),
    () => t('一切放行', 'Autonomous'),
    () => t('一切放行＋哨兵', 'Autonomous with review'),
];
const modeDetails = [
    () => t('每项操作都要逐条确认，包括查询。', 'Approve each action, including queries.'),
    () => t('自动查询、调参和隔离试跑。下载、安装、文件修改及重启要逐条确认。', 'Queries, workflow edits, and isolated tests run automatically. Downloads, installs, file changes, and restarts require approval.'),
    () => t('模型在已连接算力的授权范围内自主执行。', 'The model runs actions within the connected compute permissions.'),
    () => t('常规操作自主执行，只有命中高危规则时才由独立模型复核。', 'Routine actions run automatically. Only operations matching a high-risk rule go to the independent review model.'),
];
const workspaceId = () => store.auth.user?.userId;
const modeLabel = mode => `${mode} · ${modes[mode - 1]?.() || modes[1]()}`;
const state = { uid: null, settings: null, pending: new Map(), dismissed: new Set(), busy: false, modal: null };
let poll;

function resetWorkspace() {
    const uid = workspaceId();
    if (uid !== state.uid) {
        state.modal?.close();
        Object.assign(state, { uid, settings: null, pending: new Map(), dismissed: new Set(), busy: false, modal: null });
    }
    return uid;
}

function updateButtons() {
    for (const button of document.querySelectorAll('[data-agent-permission-open]')) {
        const label = state.settings ? modeLabel(state.settings.mode) : t('权限', 'Permissions');
        button.textContent = state.pending.size ? `${label} · ${state.pending.size}` : label;
    }
}

function createDialog(title, content) {
    const dialog = document.createElement('dialog');
    dialog.className = 'qin-media-picker qin-agent-permission-dialog';
    dialog.setAttribute('aria-label', title);
    dialog.innerHTML = `<div class="qin-modal-header"><strong>${escapeHtml(title)}</strong><button type="button" class="qin-btn-xs" data-close>${t('关闭', 'Close')}</button></div>${content}`;
    dialog.querySelector('[data-close]').onclick = () => dialog.close();
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    document.body.append(dialog);
    dialog.showModal();
    return dialog;
}

function renderActionSummary(action) {
    return `<dl class="qin-agent-action-summary">
        <dt>${t('档位', 'Mode')}</dt><dd>${escapeHtml(modeLabel(action.mode))}</dd>
        <dt>${t('目标', 'Target')}</dt><dd>${escapeHtml(action.target || '')}</dd>
        <dt>${t('操作', 'Action')}</dt><dd><code>${escapeHtml(action.label || action.name)}</code></dd>
        <dt>${t('原因', 'Reason')}</dt><dd>${escapeHtml(action.reason || '')}</dd>
        <dt>${t('影响', 'Impact')}</dt><dd>${escapeHtml(action.impact || '')}</dd>
        <dt>${t('验证', 'Verification')}</dt><dd>${escapeHtml(action.verification || '')}</dd>
    </dl>${Object.keys(action.changes || {}).length ? `<pre>${escapeHtml(JSON.stringify(action.changes, null, 2))}</pre>` : ''}`;
}

function showApproval(action) {
    const uid = state.uid;
    if (state.modal?.open || state.dismissed.has(action.action_id)) return;
    const dialog = createDialog(t('操作待放行', 'Action awaiting approval'), `${renderActionSummary(action)}
        <div class="qin-agent-permission-buttons">
            <button type="button" class="qin-btn" data-decision="reject">${t('拒绝', 'Reject')}</button>
            <button type="button" class="qin-btn qin-btn-primary" data-decision="approve">${t('放行此项', 'Approve this action')}</button>
        </div>`);
    state.modal = dialog;
    dialog.dataset.actionId = action.action_id;
    dialog.addEventListener('close', () => {
        if (uid !== workspaceId() || state.modal !== dialog) return;
        state.modal = null;
        if (state.pending.has(action.action_id)) state.dismissed.add(action.action_id);
        const next = [...state.pending.values()].find(item => !state.dismissed.has(item.action_id));
        if (next) showApproval(next);
    });
    dialog.querySelectorAll('[data-decision]').forEach(button => button.onclick = async () => {
        dialog.querySelectorAll('[data-decision]').forEach(control => control.disabled = true);
        try {
            await studioApi.agentDecideAction(action.action_id, button.dataset.decision, uid);
            if (workspaceId() !== uid) return;
            state.pending.delete(action.action_id);
            dialog.close();
            updateButtons();
        } catch (error) {
            showToast(error.message, 'error');
            dialog.querySelectorAll('[data-decision]').forEach(control => control.disabled = false);
        }
    });
}

export function handleAgentAction(action) {
    if (!action?.action_id || !resetWorkspace()) return;
    if (action.status === 'approval_required') {
        state.pending.set(action.action_id, action);
        showApproval(action);
    } else {
        state.pending.delete(action.action_id);
        state.dismissed.delete(action.action_id);
        if (state.modal?.dataset.actionId === action.action_id) state.modal.close();
        if (action.status === 'risk_paused') showToast(`${t('哨兵暂停了操作', 'Risk review paused the action')} · ${action.risk?.reason || action.name}`, 'warn', 7000);
    }
    updateButtons();
}

function renderActionHistory(actions, dialog, uid) {
    const box = dialog.querySelector('[data-history]');
    box.innerHTML = actions.length ? actions.slice(0, 24).map(action => {
        const status = {
            approval_required: t('待放行', 'Waiting for approval'), queued: t('已排队', 'Queued'),
            running: t('执行中', 'Running'), completed: t('已完成', 'Completed'), failed: t('失败', 'Failed'),
            rejected: t('已拒绝', 'Rejected'), risk_paused: t('哨兵暂停', 'Paused by review'),
            stale: t('目标已变更', 'Target changed'), expired: t('已过期', 'Expired'), cancelled: t('已取消', 'Cancelled'),
            cancelling: t('正在停止', 'Cancelling'),
        }[action.status] || action.status;
        let outputs;
        try { outputs = JSON.parse(action.result?.text || '{}').outputs; } catch { outputs = []; }
        const previews = (Array.isArray(outputs) ? outputs : []).filter(item => /^[a-f0-9-]{36}$/i.test(item.preview_id || '')).map(item => {
            const url = `/api/studio/agent/previews/${item.preview_id}`;
            return item.media_type === 'video' ? `<video controls preload="metadata" src="${url}"></video>` : `<img loading="lazy" src="${url}" alt="${t('试跑预览', 'Test preview')}">`;
        }).join('');
        return `<details><summary>${escapeHtml(action.label || action.name)} · ${escapeHtml(status)}</summary>${renderActionSummary(action)}
            ${action.risk?.reason || action.message ? `<p>${escapeHtml(action.risk?.reason || action.message)}</p>` : ''}
            ${previews ? `<div class="qin-agent-action-previews">${previews}</div>` : ''}
            ${action.result?.text ? `<details><summary>${t('执行结果', 'Result')}</summary><pre>${escapeHtml(action.result.text)}</pre></details>` : ''}
            ${action.status === 'approval_required' ? `<button type="button" class="qin-btn-xs" data-open-action="${escapeHtml(action.action_id)}">${t('查看并放行', 'Review approval')}</button>` : ''}
            ${['queued', 'running'].includes(action.status) ? `<button type="button" class="qin-btn-xs" data-cancel-action="${escapeHtml(action.action_id)}">${t('停止操作', 'Stop action')}</button>` : ''}</details>`;
    }).join('') : `<p>${t('暂无操作记录', 'No actions yet')}</p>`;
    for (const button of box.querySelectorAll('[data-open-action]')) button.onclick = () => {
        const action = actions.find(item => item.action_id === button.dataset.openAction);
        state.dismissed.delete(action.action_id);
        showApproval(action);
    };
    for (const button of box.querySelectorAll('[data-cancel-action]')) button.onclick = async () => {
        try {
            await studioApi.agentCancelAction(button.dataset.cancelAction, uid);
            await refreshHistory(dialog, uid);
        } catch (error) { showToast(error.message, 'error'); }
    };
}

async function refreshHistory(dialog, uid) {
    try {
        const { actions } = await studioApi.agentActions(uid);
        if (dialog.open && uid === workspaceId()) renderActionHistory(actions, dialog, uid);
    } catch (error) { showToast(error.message, 'error'); }
}

async function openPermissions(target = '') {
    const uid = resetWorkspace();
    if (!uid) return;
    try {
        const { settings } = await studioApi.agentPermissions(uid);
        if (uid !== workspaceId()) return;
        state.settings = settings;
        updateButtons();
        const profiles = (store.config.llm?.profiles || []).map(profile => `<option value="${escapeHtml(profile.id)}" ${profile.id === settings.sentinelProfileId ? 'selected' : ''}>${escapeHtml(profile.name || profile.model || profile.id)}</option>`).join('');
        const dialog = createDialog(t('AI 操作权限', 'AI action permissions'), `<form data-permissions class="qin-agent-permission-form">
            <label>${t('当前档位', 'Permission mode')} <select name="mode" class="qin-select">${modes.map((_, index) => `<option value="${index + 1}" ${index + 1 === settings.mode ? 'selected' : ''}>${escapeHtml(modeLabel(index + 1))}</option>`).join('')}</select></label>
            <p class="qin-meta-dim" data-mode-description aria-live="polite">${escapeHtml(modeDetails[settings.mode - 1]())}</p>
            <label>${t('独立哨兵 API 档案', 'Independent review API profile')} <select class="qin-select" name="sentinelProfileId"><option value="">${t('选择已配置的档案', 'Select a configured profile')}</option>${profiles}</select></label>
            <label>${t('哨兵模型 ID', 'Review model ID')} <input class="qin-input" name="sentinelModel" value="${escapeHtml(settings.sentinelModel || '')}" placeholder="${t('留空使用档案模型', 'Leave blank to use the profile model')}"></label>
            <div class="qin-agent-permission-buttons"><button type="submit" class="qin-btn qin-btn-primary">${t('应用设置', 'Apply settings')}</button></div>
        </form><div class="qin-modal-header"><strong>${t('操作记录', 'Actions')}</strong><button class="qin-btn-xs" type="button" data-refresh>${t('刷新', 'Refresh')}</button></div><section data-history></section>`);
        dialog.querySelector('[data-refresh]').onclick = () => refreshHistory(dialog, uid);
        void refreshHistory(dialog, uid);
        dialog.querySelector('[name="mode"]').onchange = event => {
            dialog.querySelector('[data-mode-description]').textContent = modeDetails[Number(event.currentTarget.value) - 1]();
        };
        dialog.querySelector('form').onsubmit = async event => {
            event.preventDefault();
            const form = event.currentTarget;
            const values = Object.fromEntries(new FormData(form));
            values.mode = Number(values.mode);
            if (settings.mode < 3 && values.mode >= 3) {
                const warning = t('开启一切放行后，AI 可在已有权限内自动下载和安装、修改或删除文件、调整启动参数并重启算力服务。请确认是否进入该档位。', 'Autonomous mode can download and install, modify or delete files, change startup parameters, and restart compute services within existing access. Enter this mode?');
                const confirmed = window.confirm(target ? `${warning}\n${t('当前算力', 'Current compute')} ${target}` : warning);
                if (!confirmed) return;
                values.confirmHigh = true;
            }
            try {
                const { settings: updated } = await studioApi.agentSetPermissions(values, uid);
                if (uid !== workspaceId()) return;
                state.settings = updated;
                dialog.close();
                updateButtons();
            } catch (error) { showToast(error.message, 'error'); }
        };
    } catch (error) { showToast(error.message, 'error'); }
}

async function syncActions() {
    const uid = resetWorkspace();
    if (!uid || state.busy || !document.querySelector('[data-agent-permission-open]')) return;
    state.busy = true;
    try {
        const [{ settings }, { actions }] = await Promise.all([studioApi.agentPermissions(uid), studioApi.agentActions(uid, { pending: true })]);
        if (workspaceId() !== uid) return;
        state.settings = settings;
        const liveIds = new Set(actions.map(item => item.action_id));
        for (const id of state.pending.keys()) {
            if (liveIds.has(id)) continue;
            state.pending.delete(id);
            state.dismissed.delete(id);
            if (state.modal?.dataset.actionId === id) state.modal.close();
        }
        for (const action of actions) handleAgentAction(action);
        const requested = new URLSearchParams(location.search).get('agentAction');
        if (requested && !liveIds.has(requested) && !state.dismissed.has(requested)) {
            state.dismissed.add(requested);
            void openPermissions();
        }
        updateButtons();
    } catch {
        // 离开页面或换号后，保留控件，后台同步会重试。
    } finally {
        if (workspaceId() === uid) state.busy = false;
    }
}

export function mountAgentPermissions(root, target) {
    const button = root.querySelector('[data-agent-permission-open]');
    if (!button) return;
    const previous = state.uid;
    resetWorkspace();
    button.onclick = () => openPermissions(target);
    if (!poll) {
        poll = setInterval(() => { void syncActions(); }, 4000);
        void syncActions();
    } else if (previous !== state.uid) {
        void syncActions();
    }
    updateButtons();
}
