import { studioApi } from './api.js';
import { escapeHtml } from './canvas-utils.js';
import { t } from './i18n.js';
import { icon } from './icons.js';
import { store } from './state.js';

const PAGE_SIZE = 30;

function localMediaUrl(value) {
    if (typeof value !== 'string' || !value.startsWith('/media/')) return '';
    const url = new URL(value, location.origin);
    return url.origin === location.origin && url.pathname.startsWith('/media/') ? url.href : '';
}

export function openMediaPicker({ kind, title, onSelect }) {
    const workspaceId = store.auth.user?.userId;
    const controller = new AbortController();
    const { signal } = controller;
    const dialog = document.createElement('dialog');
    dialog.className = 'qin-media-picker';
    dialog.setAttribute('aria-label', title);
    dialog.innerHTML = `<div class="qin-modal-header">
        <h3>${escapeHtml(title)}</h3>
        <button type="button" class="qin-icon-btn" data-media-picker-close aria-label="${t('关闭', 'Close')}">${icon('x', 15)}</button>
    </div>
    <input type="search" class="qin-input" autocomplete="off" data-media-picker-search placeholder="${t('搜索文件名或提示词', 'Search filename or prompt')}" aria-label="${t('搜索文件名或提示词', 'Search filename or prompt')}" />
    <p class="qin-meta-dim" role="status" data-media-picker-status>${t('正在读取素材库…', 'Loading the library…')}</p>
    <div class="qin-media-picker-grid" data-media-picker-grid></div>
    <button type="button" class="qin-btn-xs" data-media-picker-more hidden>${t('显示更多', 'Show more')}</button>`;

    const search = dialog.querySelector('[data-media-picker-search]');
    const status = dialog.querySelector('[data-media-picker-status]');
    const grid = dialog.querySelector('[data-media-picker-grid]');
    const more = dialog.querySelector('[data-media-picker-more]');
    let items = [];
    let limit = PAGE_SIZE;
    let loading = true;
    let selecting = false;
    const checkWorkspace = () => {
        signal.throwIfAborted();
        if (store.auth.user?.userId !== workspaceId) throw new Error(t('工作区已切换，请重新打开素材库。', 'The workspace changed. Reopen the library.'));
    };
    const label = item => item.label || item.filename || (kind === 'video' ? t('视频', 'Video') : t('图片', 'Image'));

    function render() {
        const query = search.value.trim().toLowerCase();
        const visible = items.filter(item => `${label(item)} ${item.filename || ''} ${item.prompt || ''}`.toLowerCase().includes(query));
        grid.innerHTML = visible.slice(0, limit).map(item => {
            const caption = label(item);
            const preview = localMediaUrl(kind === 'video' ? item.posterUrl : item.url);
            return `<button type="button" class="qin-media-picker-item" data-media-picker-id="${escapeHtml(String(item.id))}" title="${escapeHtml(caption)}">
                <span class="qin-media-picker-preview">${preview ? `<img src="${escapeHtml(preview)}" alt="" loading="lazy" />` : icon(kind === 'video' ? 'film' : 'images', 26)}</span>
                <span>${escapeHtml(caption)}</span>
            </button>`;
        }).join('');
        more.hidden = visible.length <= limit;
        status.textContent = visible.length ? t(`${visible.length} 个素材`, t.format`${visible.length} assets`) : t('没有符合条件的素材。', 'No matching assets.');
    }

    dialog.querySelector('[data-media-picker-close]').addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => { controller.abort(); dialog.remove(); }, { once: true });
    search.addEventListener('input', () => { if (!loading && !selecting) { limit = PAGE_SIZE; render(); } });
    more.addEventListener('click', () => { if (!selecting) { limit += PAGE_SIZE; render(); } });
    grid.addEventListener('click', async event => {
        const button = event.target.closest('[data-media-picker-id]');
        const item = button && items.find(candidate => String(candidate.id) === button.dataset.mediaPickerId);
        if (!item || selecting) return;
        selecting = true;
        search.disabled = true;
        more.disabled = true;
        grid.setAttribute('aria-busy', 'true');
        status.textContent = t('正在添加素材…', 'Adding the asset…');
        try {
            checkWorkspace();
            await onSelect(item, { signal });
            checkWorkspace();
            dialog.close();
        } catch (error) {
            if (!signal.aborted) status.textContent = error.message || String(error);
        } finally {
            selecting = false;
            search.disabled = false;
            more.disabled = false;
            grid.removeAttribute('aria-busy');
        }
    });
    document.body.append(dialog);
    dialog.showModal();

    studioApi.getGallery({ workspaceId, signal }).then(result => {
        checkWorkspace();
        items = (result.items || []).filter(item => (item.mediaType === 'video' ? 'video' : 'image') === kind && localMediaUrl(item.url));
        loading = false;
        render();
    }).catch(error => {
        if (!signal.aborted) status.textContent = t(`无法读取素材库：${error.message}`, t.format`Unable to load the library: ${error.message}`);
    });
    return dialog;
}
