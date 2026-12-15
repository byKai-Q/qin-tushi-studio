import { t } from '../i18n.js';
import { escapeHtml } from '../canvas-utils.js';
import { formatQueueStageText, queueEngine } from '../queue-engine.js';
import { notifyBlockedOrigin } from '../core/trust-notice.js';

const batches = new WeakMap();
let elapsedTimer;

// 记录这次点击返回的任务 ID。即便请求在下一帧前失败，也能显示终态。
export function trackGeneration(config, tasks, error = '') {
    batches.set(config, { ids: tasks.map(task => task.id), error });
}

export function generationState(config, snapshot, userId) {
    const batch = batches.get(config);
    const tasks = snapshot.tasks.filter(task => task.workspaceId === userId && task.kind === 'image'
        && task.sourceTag === 'studio' && batch?.ids.includes(task.id));
    const running = tasks.find(task => task.status === 'running');
    const count = status => tasks.filter(task => task.status === status).length;
    const failed = tasks.filter(task => task.status === 'error');
    return { tasks, running, failed, error: batch?.error, paused: snapshot.paused,
        done: count('done'), queued: count('queued'), cancelled: count('cancelled') };
}

export function bindGenerationStatus(root, ctx, config, state, hasPreview) {
    clearInterval(elapsedTimer);
    const el = root.querySelector('#st_generation_status');
    const { tasks, running, failed, error, done, queued, cancelled, paused } = state;
    el.hidden = !tasks.length && !error;
    if (el.hidden) return;
    const failure = failed.find(task => task.blockedOrigin && !task.originTrusted) || failed.find(task => !task.originTrusted) || failed[0];
    const blocked = failure?.blockedOrigin && !failure.originTrusted;
    const busy = running || queued;
    const title = error ? t('未提交', 'Not submitted')
        : paused && queued && !running ? t('队列已暂停', 'Queue paused')
        : running ? t('生成中', 'Generating')
        : queued ? t('排队中', 'Queued')
        : failure ? (failure.remoteTaskId ? t('成品待取回', 'Awaiting retrieval') : t('生成失败', 'Generation failed'))
        : cancelled ? t('已停止', 'Stopped') : t('生成完成', 'Completed');
    const counts = tasks.length > 1 ? [
        t(`完成 ${done}/${tasks.length}`, t.format`Done ${done}/${tasks.length}`),
        queued && t(`排队 ${queued}`, t.format`Queued ${queued}`),
        failed.length && t(`失败 ${failed.length}`, t.format`Failed ${failed.length}`),
        cancelled && t(`停止 ${cancelled}`, t.format`Stopped ${cancelled}`),
    ].filter(Boolean).join(' · ') : '';
    el.classList.toggle('is-error', Boolean(error || failure));
    el.setAttribute('role', error || failure ? 'alert' : 'status');
    const reason = error || (failure?.originTrusted ? t('已授信，请手动重试原任务。', 'Trusted. Retry the original job manually.') : failure?.error);
    el.innerHTML = `<div class="qin-gen-line"><strong>${title}</strong><span>${counts}</span>
        ${hasPreview && !done ? `<span>${t('预览仍是旧图', 'Previous preview')}</span>` : ''}
        </div>
        ${running ? `<div data-live-task="${escapeHtml(running.id)}">
            <div class="qin-gen-line"><span data-live-stage>${escapeHtml(formatQueueStageText(running))}</span>
                <span><span class="mono" data-st-elapsed aria-live="off"></span> · ${running.engine === 'novelai' ? t('阶段进度', 'Stage') : ''}
                <strong class="mono" data-live-percent>${running.progress}%</strong></span></div>
            <div class="qin-progress-track"><div class="qin-progress-fill" style="width:${Math.max(4, running.progress)}%"></div></div>
        </div>` : ''}
        ${reason ? `<div class="qin-gen-reason">${escapeHtml(reason)}</div>` : ''}
        ${queued && paused ? `<button type="button" class="qin-btn-xs" data-st-resume>${t('恢复队列', 'Resume queue')}</button>` : ''}
        ${blocked ? `<button type="button" class="qin-btn-xs qin-btn-accent" data-st-trust>${t('查看授信', 'Review trust')}</button>` : ''}
        ${failure ? `<button type="button" class="qin-btn-xs" data-st-settings>${t('检查连接设置', 'Check connection')}</button>` : ''}
        ${failure && !busy ? `<button type="button" class="qin-btn-xs qin-btn-accent" data-st-retry>${failure.remoteTaskId
            ? t('取回原任务', 'Retrieve original job') : t('重试原任务', 'Retry original task')}${failed.length > 1 ? ' ×' + failed.length : ''}</button>` : ''}`;
    if (running) {
        const elapsed = el.querySelector('[data-st-elapsed]');
        const tick = () => {
            if (!elapsed.isConnected || running.status !== 'running') return clearInterval(elapsedTimer);
            const seconds = Math.floor(Math.max(0, Date.now() - running.startedAt) / 1000);
            elapsed.textContent = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
        };
        tick();
        elapsedTimer = setInterval(tick, 1000);
    }
    el.querySelector('[data-st-resume]')?.addEventListener('click', () => queueEngine.setPaused(false));
    el.querySelector('[data-st-trust]')?.addEventListener('click', () => notifyBlockedOrigin(failure.blockedOrigin));
    el.querySelector('[data-st-settings]')?.addEventListener('click', () =>
        ctx.navigateEnginesTab(({ cloud_api: 'cloud', novelai: 'novelai' })[failure.engine] || 'comfy'));
    el.querySelector('[data-st-retry]')?.addEventListener('click', event => {
        event.currentTarget.disabled = true;
        const retried = failed.slice().reverse().flatMap(task => queueEngine.retryTask(task.id) || []);
        if (retried.length) trackGeneration(config, retried);
        else event.currentTarget.disabled = false;
    });
    if (el.getBoundingClientRect().bottom > window.innerHeight || el.getBoundingClientRect().top < 0) {
        el.closest('.qin-gen-footer')?.scrollIntoView({ block: 'nearest' });
    }
}
