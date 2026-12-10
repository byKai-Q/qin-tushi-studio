import { t } from './i18n.js';
import { escapeHtml, formatBytes } from './canvas-utils.js';

const pending = new Set(['queued', 'running', 'cancelling', 'approval_required']);
const reviewing = new Set(['waiting', 'queued', 'running']);
const failed = new Set(['failed', 'cancelled', 'rejected', 'stale', 'expired', 'risk_paused']);

export function isLiveAgentTask(action) {
    return pending.has(action.status) || reviewing.has(action.review_status);
}

export function mergeAgentTask(current, incoming, { snapshot = false } = {}) {
    if (!current) return incoming;
    if (!incoming || current.action_id !== incoming.action_id) return current;
    const oldStamp = Number(current.updated_at || current.created_at) || 0;
    const newStamp = Number(incoming.updated_at || incoming.created_at) || 0;
    if (newStamp < oldStamp || (snapshot && newStamp === oldStamp)) return current;
    // 延迟到达的工作中事件不能重开已结束的操作。
    if (!pending.has(current.status) && pending.has(incoming.status)) return current;
    return { ...current, ...incoming };
}

function stateText(action) {
    return {
        approval_required: () => t('待放行', 'Awaiting approval'),
        queued: () => t('已排队', 'Queued'),
        running: () => t('执行中', 'Running'),
        cancelling: () => t('正在停止', 'Cancelling'),
        completed: () => t('已完成', 'Completed'),
        failed: () => t('失败', 'Failed'),
        cancelled: () => t('已取消', 'Cancelled'),
        rejected: () => t('已拒绝', 'Rejected'),
        stale: () => t('目标已变更', 'Target changed'),
        expired: () => t('已过期', 'Expired'),
        risk_paused: () => t('哨兵已暂停', 'Paused by risk review'),
    }[action.status]?.() || t('状态未知', 'Unknown status');
}

function reviewText(action) {
    return {
        waiting: () => t('等待结果验收', 'Awaiting result review'),
        queued: () => t('结果验收排队中', 'Result review queued'),
        running: () => t('AI 正在验收结果', 'The AI is reviewing the result'),
        completed: () => t('已自动回报', 'Reported automatically'),
        failed: () => t('自动回报失败', 'Automatic report failed'),
    }[action.review_status]?.() || '';
}

export function agentTaskProgress(action) {
    const progress = action.progress || {};
    if (!['running', 'cancelling'].includes(action.status)) return { detail: '', percent: null };
    const { received_bytes, total_bytes, title, node, value, max, text, message } = progress;
    if (Number.isFinite(received_bytes) && received_bytes >= 0) {
        const total = Number.isFinite(total_bytes) && total_bytes > 0;
        return {
            detail: total ? `${formatBytes(received_bytes)} / ${formatBytes(total_bytes)}` : formatBytes(received_bytes),
            percent: total ? Math.min(100, Math.floor(received_bytes * 100 / total_bytes)) : null,
        };
    }
    const nodeTitle = title || (node ? t(`节点 ${node}`, t.format`Node ${node}`) : '');
    if (Number.isFinite(value) && Number.isFinite(max) && max > 0) {
        return { detail: [nodeTitle, `${value} / ${max}`].filter(Boolean).join(' · '), percent: Math.max(0, Math.min(100, Math.floor(value * 100 / max))) };
    }
    if (Number.isFinite(progress.percent)) return { detail: String(text || message || ''), percent: Math.max(0, Math.min(100, Math.round(progress.percent))) };
    const stage = {
        checking: () => t('正在检查算力端', 'Checking the compute endpoint'),
        queued: () => t('算力端排队中', 'Queued at the compute endpoint'),
    }[progress.status || progress.kind]?.() || '';
    return { detail: String(text || message || nodeTitle || stage), percent: null };
}

function resultData(action) {
    try {
        const result = JSON.parse(action.result?.text || '{}');
        return result && typeof result === 'object' ? result : {};
    } catch {
        return {};
    }
}

function assetMarkup(action, result) {
    const outputs = Array.isArray(result.outputs) ? result.outputs : [];
    const media = Array.isArray(action.media) ? action.media : [];
    const previewTypes = new Map();
    for (const item of outputs) {
        if (/^[a-f0-9-]{36}$/i.test(item?.preview_id || '')) previewTypes.set(item.preview_id, item.media_type);
    }
    for (const item of media) {
        const id = /^\/api\/studio\/agent\/previews\/([a-f0-9-]{36})$/i.exec(item?.url || '')?.[1];
        if (id) previewTypes.set(id, item.mediaType);
    }
    const previews = [...previewTypes].slice(0, 8).map(([id, kind]) => {
        const src = `/api/studio/agent/previews/${id}`;
        return kind === 'video'
            ? `<video controls preload="none" src="${src}"></video>`
            : `<a href="${src}" target="_blank" rel="noopener noreferrer"><img src="${src}" alt="${t('试跑预览', 'Test preview')}" loading="lazy" /></a>`;
    });
    const galleryIds = [...new Set(media.filter(item => /^\/media\//.test(item?.url || '')).map(item => item.id)
        .concat(outputs.map(item => item?.gallery_id)).filter(id => typeof id === 'string' && id))];
    const buttons = galleryIds.slice(0, 8).map((id, index) => `<button type="button" class="qin-btn-xs" data-task-media="${escapeHtml(id)}">${t(`查看成品 ${index + 1}`, t.format`View output ${index + 1}`)}</button>`);
    return (previews.length ? `<div class="qin-agent-action-previews">${previews.join('')}</div>` : '')
        + (buttons.length ? `<div class="qin-agent-task-controls">${buttons.join('')}</div>` : '');
}

function taskMarkup(action, attached) {
    const { detail, percent } = agentTaskProgress(action);
    const result = resultData(action);
    const message = attached ? '' : action.risk?.reason || action.message || result.error
        || (result.outputs?.length ? '' : result.note) || '';
    const reviewMessage = attached ? '' : action.review_message || '';
    const label = action.label || action.name || t('后台任务', 'Background task');
    const active = ['running', 'cancelling'].includes(action.status);
    const duration = Number(result.generation_duration_ms || result.duration_ms);
    const askLabel = pending.has(action.status) ? t('询问进度', 'Ask for status')
        : action.review_status === 'failed' ? t('询问结果', 'Ask about the result') : '';
    return `<div class="qin-agent-task-title">
        <strong>${escapeHtml(String(label))}</strong><span class="qin-agent-task-state" data-task-state>${stateText(action)}</span>
    </div>
    <div class="qin-agent-task-progress">${active ? `<progress ${percent === null ? '' : `value="${percent}"`} max="100" aria-label="${t('任务进度', 'Task progress')}"></progress>` : ''}
        ${detail || percent !== null ? `<span class="qin-meta-dim">${escapeHtml(detail)}${detail && percent !== null ? ' · ' : ''}${percent !== null ? `${percent}%` : ''}</span>` : ''}
    </div>
    ${!attached && reviewText(action) ? `<span class="qin-meta-dim" data-task-review>${reviewText(action)}</span>` : ''}
    ${message ? `<p class="qin-agent-task-note">${escapeHtml(String(message).slice(0, 600))}</p>` : ''}
    ${reviewMessage ? `<p class="qin-agent-task-note">${escapeHtml(String(reviewMessage).slice(0, 600))}</p>` : ''}
    ${duration > 0 ? `<span class="qin-meta-dim">${t(`耗时 ${(duration / 1000).toFixed(1)} 秒`, t.format`Elapsed ${(duration / 1000).toFixed(1)} s`)}</span>` : ''}
    ${assetMarkup(action, result)}
    ${askLabel ? `<div class="qin-agent-task-controls">
        <button type="button" class="qin-btn-xs" data-task-ask>${askLabel}</button>
        ${['queued', 'running'].includes(action.status) ? `<button type="button" class="qin-btn-xs is-danger" data-task-cancel>${t('取消任务', 'Cancel task')}</button>` : ''}
    </div>` : ''}`;
}

export function renderAgentTaskCards(section, actions, handlers) {
    const list = section.querySelector('[data-agent-task-list]');
    const archive = section.querySelector('[data-agent-task-archive]');
    const archiveList = archive.querySelector('[data-agent-task-archive-list]');
    const targets = new Map(Array.from(section.parentElement.querySelectorAll('[data-agent-review-result]'),
        target => [target.dataset.agentReviewResult, target]));
    const cards = new Map([list, archiveList, ...targets.values()].flatMap(parent =>
        Array.from(parent.children, card => [card.dataset.actionId, card])));
    let activeCount = 0;
    let archivedCount = 0;
    for (const action of actions) {
        const target = targets.get(action.action_id);
        const attached = action.review_status === 'completed' && target
            && (!action.review_reply_id || action.review_reply_id === target.dataset.agentReviewMessage);
        // 验收正文回到聊天历史后，任务卡随正文展示。
        const recentReport = (action.review_status === 'failed' || action.review_message)
            && (action.updated_at || action.created_at || 0) >= handlers.lastUserAt;
        const showLive = !attached && (isLiveAgentTask(action) || recentReport);
        if (!attached && !showLive && archivedCount >= 8) continue;
        const parent = attached ? target : showLive ? list : archiveList;
        if (showLive) activeCount++;
        if (parent === archiveList) archivedCount++;
        let card = cards.get(action.action_id);
        cards.delete(action.action_id);
        if (!card) {
            card = document.createElement('article');
            card.className = 'qin-agent-task-card';
            card.dataset.actionId = action.action_id;
        }
        if (card.parentElement !== parent) parent.append(card);
        updateTaskCard(section, card, action, handlers, attached);
    }
    for (const card of cards.values()) card.remove();
    for (const target of targets.values()) target.hidden = !target.firstElementChild;
    section.hidden = !activeCount && !archivedCount;
    section.querySelector('h3').hidden = !activeCount;
    list.hidden = !activeCount;
    archive.hidden = !archivedCount;
    archive.querySelector('summary').textContent = t(`任务记录（${archivedCount}）`, t.format`Task history (${archivedCount})`);
}

function updateTaskCard(section, card, action, handlers, attached) {
    const focused = card.contains(document.activeElement) ? document.activeElement : null;
    const focusSelector = focused ? ['data-task-ask', 'data-task-cancel', 'data-task-media'].find(attr => focused.hasAttribute(attr)) : '';
    const markup = taskMarkup(action, attached);
    if (card._taskMarkup !== markup) {
        const stateChanged = card.dataset.status !== action.status || card.dataset.reviewStatus !== (action.review_status || '');
        card._taskMarkup = markup;
        card.innerHTML = markup;
        card.dataset.status = action.status;
        card.dataset.reviewStatus = action.review_status || '';
        card.classList.toggle('is-failed', failed.has(action.status));
        if (stateChanged) {
            const status = section.querySelector('[data-agent-task-announcement]');
            status.textContent = [action.label || action.name, stateText(action), reviewText(action)].filter(Boolean).join(' · ');
        }
        if (focusSelector) {
            const equivalent = Array.from(card.querySelectorAll(`[${focusSelector}]`))
                .find(el => el.getAttribute(focusSelector) === focused.getAttribute(focusSelector));
            (equivalent || card.querySelector('[data-task-ask]'))?.focus({ preventScroll: true });
        }
        const ask = card.querySelector('[data-task-ask]');
        if (ask) ask.onclick = () => handlers.ask(action);
        const cancel = card.querySelector('[data-task-cancel]');
        if (cancel) cancel.onclick = () => handlers.cancel(action);
        card.querySelectorAll('[data-task-media]').forEach(button => {
            button.onclick = () => handlers.openMedia(button.dataset.taskMedia);
        });
    }
    const cancel = card.querySelector('[data-task-cancel]');
    if (cancel) cancel.disabled = handlers.cancelling.has(action.action_id);
}
