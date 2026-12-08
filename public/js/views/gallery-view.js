/**
 * 视图：图视资产库（Gallery & Cleanup）—— 全矢量 SVG + 联动导演画布精修
 */

import { store } from '../state.js';
import { studioApi } from '../api.js';
import { escapeHtml, formatBytes, formatGenerationDuration, formatTimeAgo, renderVideoThumbnail, mountVideoThumbnails } from '../canvas-utils.js';
import { icon } from '../icons.js';
import { showToast, openLightbox, openCompareModal } from '../ui-kit.js';
import { mediaDimensionsLabel, mediaFileExtension } from '../core/cloud-media-inputs.js';

const galleryUiState = {
    filter: 'all', // 'all' | 'image' | 'video' | 'fav' | 'director' | 'novelai'
    query: '',
    selectedIds: new Set(),
};

export function renderGalleryView(root, ctx) {
    const items = store.gallery || [];
    const q = galleryUiState.query.trim().toLowerCase();

    const filtered = items.filter(it => {
        if (galleryUiState.filter === 'image' && it.mediaType === 'video') return false;
        if (galleryUiState.filter === 'video' && it.mediaType !== 'video') return false;
        if (galleryUiState.filter === 'fav' && !it.favorite) return false;
        if (galleryUiState.filter === 'director' && it.engine !== 'director') return false;
        if (galleryUiState.filter === 'novelai' && it.engine !== 'novelai') return false;
        if (q) {
            const hay = `${it.prompt || ''} ${it.fullPositivePrompt || ''} ${it.modelLabel || ''} ${it.seed ?? ''} ${(it.tags || []).join(' ')}`.toLowerCase();
            if (!hay.includes(q)) return false;
        }
        return true;
    });

    const imgCount = items.filter(x => x.mediaType !== 'video').length;
    const vidCount = items.filter(x => x.mediaType === 'video').length;
    const favCount = items.filter(x => x.favorite).length;
    const dirCount = items.filter(x => x.engine === 'director').length;
    const selList = Array.from(galleryUiState.selectedIds);
    const selectedImages = selList
        .map(id => items.find(x => x.id === id))
        .filter(x => x && x.mediaType !== 'video');

    root.innerHTML = `
        <div class="qin-stack-layout">
            <section class="qin-panel">
                <div class="qin-panel-head">
                    <div>
                        <h2>素材库</h2>
                        <span class="qin-meta-dim">
                            ${items.length} 件 · 图片 ${imgCount} · 视频 ${vidCount} · 收藏 ${favCount} · ${formatBytes(store.diskUsage?.totalBytes || 0)}
                        </span>
                    </div>
                    <div class="qin-btn-group">
                        ${
                            selectedImages.length === 2
                                ? `<button type="button" class="qin-btn qin-btn-primary" id="gal_compare_sel">${icon('compare', 14)} 卷帘对比 2 图</button>`
                                : ''
                        }
                        ${
                            selList.length > 0
                                ? `<button type="button" class="qin-btn is-danger" id="gal_del_sel">${icon('trash', 14)} 删除已选 (${selList.length})</button>
                                   <button type="button" class="qin-btn" id="gal_clear_sel">取消选择</button>`
                                : ''
                        }
                        <button type="button" class="qin-btn" id="gal_cleanup_orphans">${icon('broom', 14)} 清理孤儿文件</button>
                        <button type="button" class="qin-btn" id="gal_prune_30d">${icon('clock', 14)} 清理30天前非收藏</button>
                    </div>
                </div>

                <div class="qin-gallery-toolbar">
                    <div class="qin-seg-ctrl" id="gal_filter_seg">
                        <button type="button" class="${galleryUiState.filter === 'all' ? 'is-active' : ''}" data-flt="all">全部 (${items.length})</button>
                        <button type="button" class="${galleryUiState.filter === 'image' ? 'is-active' : ''}" data-flt="image">图片 (${imgCount})</button>
                        <button type="button" class="${galleryUiState.filter === 'video' ? 'is-active' : ''}" data-flt="video">视频 (${vidCount})</button>
                        <button type="button" class="${galleryUiState.filter === 'director' ? 'is-active' : ''}" data-flt="director">局部精修 (${dirCount})</button>
                        <button type="button" class="${galleryUiState.filter === 'fav' ? 'is-active' : ''}" data-flt="fav">收藏 (${favCount})</button>
                        <button type="button" class="${galleryUiState.filter === 'novelai' ? 'is-active' : ''}" data-flt="novelai">NovelAI</button>
                    </div>
                    <input type="search" class="qin-input qin-search-input" id="gal_search" value="${escapeHtml(galleryUiState.query)}" placeholder="搜索提示词、模型、种子..." />
                </div>
            </section>

            <section class="qin-gallery-grid" id="gal_grid">
                ${
                    filtered.length > 0
                        ? filtered
                              .map(item => {
                                  const isVid = item.mediaType === 'video';
                                  const isSel = galleryUiState.selectedIds.has(item.id);
                                  return `
                                    <article class="qin-gal-card ${isSel ? 'is-selected' : ''}" data-gal-id="${escapeHtml(item.id)}">
                                        <div class="qin-gal-thumb" data-gal-open="${escapeHtml(item.id)}">
                                            ${
                                                isVid
                                                    ? `${renderVideoThumbnail(item, icon('film', 28))}
                                                       <span class="qin-gal-video-pill">${mediaFileExtension(item).toUpperCase()}${item.frameCount ? ` · ${item.frameCount} 帧` : ''}</span>`
                                                    : `<img src="${escapeHtml(item.url)}" loading="lazy" alt="art" />`
                                            }
                                            <label class="qin-gal-check" title="勾选以批量删除或两图对比">
                                                <input type="checkbox" data-gal-sel="${escapeHtml(item.id)}" aria-label="选中这件作品" ${isSel ? 'checked' : ''} />
                                            </label>
                                            <button type="button" class="qin-gal-fav ${item.favorite ? 'is-fav' : ''}" data-gal-fav="${escapeHtml(item.id)}" title="收藏">${icon('star', 14)}</button>
                                        </div>
                                        <div class="qin-gal-meta">
                                            <div class="qin-gal-prompt" title="${escapeHtml(item.prompt || '')}">${escapeHtml(item.prompt || '（无文本提示词）')}</div>
                                            <div class="qin-generation-time">${formatGenerationDuration(item.durationMs)}</div>
                                            <div class="qin-gal-sub">
                                                <span class="mono">${mediaDimensionsLabel(item)}</span>
                                                <span>${formatTimeAgo(item.createdAt)}</span>
                                            </div>
                                            <div class="qin-gal-acts">
                                                ${!isVid ? `<button type="button" class="qin-btn-xs qin-btn-accent" data-gal-dir="${escapeHtml(item.id)}" title="送去局部精修" aria-label="送去局部精修">${icon('crosshair', 11)} 精修</button>` : ''}
                                                ${!isVid ? `<button type="button" class="qin-btn-xs" data-gal-video="${escapeHtml(item.id)}" title="转图生视频" aria-label="转图生视频">${icon('film', 11)} 视频</button>` : ''}
                                                ${!isVid ? `<button type="button" class="qin-btn-xs" data-gal-remix="${escapeHtml(item.id)}" title="复刻参数" aria-label="复刻参数">${icon('refresh', 11)} 复刻</button>` : ''}
                                                <button type="button" class="qin-btn-xs is-danger" data-gal-del="${escapeHtml(item.id)}" title="永久删除" aria-label="永久删除">${icon('trash', 11)}</button>
                                            </div>
                                        </div>
                                    </article>
                                  `;
                              })
                              .join('')
                        : `<div class="qin-panel qin-stage-empty" style="grid-column: 1 / -1;">
                            <div class="qin-stage-empty-orb">${icon('images', 22)}</div>
                            <h3>当前筛选条件下暂无作品</h3>
                            <p>去「生成」「局部精修」或「分镜对话」出图、出视频，作品都会自动保存到这里。</p>
                        </div>`
                }
            </section>
        </div>
    `;

    mountVideoThumbnails(root);

    root.querySelector('#gal_filter_seg')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-flt]');
        if (!btn) return;
        galleryUiState.filter = btn.dataset.flt;
        renderGalleryView(root, ctx);
    });
    root.querySelector('#gal_search')?.addEventListener('input', e => {
        galleryUiState.query = e.target.value;
        renderGalleryView(root, ctx);
    });
    root.querySelector('#gal_compare_sel')?.addEventListener('click', () => {
        if (selectedImages.length === 2) openCompareModal(selectedImages[0], selectedImages[1]);
    });
    root.querySelector('#gal_clear_sel')?.addEventListener('click', () => {
        galleryUiState.selectedIds.clear();
        renderGalleryView(root, ctx);
    });
    root.querySelector('#gal_del_sel')?.addEventListener('click', async () => {
        if (!confirm(`确定永久删除选中的 ${selList.length} 件作品及磁盘文件吗？`)) return;
        try {
            const res = await studioApi.batchDeleteMedia({ mode: 'ids', ids: selList });
            galleryUiState.selectedIds.clear();
            await store.refreshGallery();
            showToast(`已永久删除 ${res.deletedCount} 件作品`, 'success');
        } catch (err) {
            showToast(err?.message || '删除失败', 'error');
        }
    });
    root.querySelector('#gal_cleanup_orphans')?.addEventListener('click', async () => {
        try {
            const res = await studioApi.cleanupOrphans();
            await store.refreshGallery();
            showToast(res.removedFiles > 0 ? `已清理 ${res.removedFiles} 个孤儿文件，释放 ${formatBytes(res.freedBytes)}` : '磁盘非常干净，无孤儿文件', 'success');
        } catch (err) {
            showToast(err?.message || '清理失败', 'error');
        }
    });
    root.querySelector('#gal_prune_30d')?.addEventListener('click', async () => {
        if (!confirm('确定清理 30 天前所有未收藏的作品吗？（收藏作品将被保留）')) return;
        try {
            const res = await studioApi.batchDeleteMedia({ mode: 'older', olderThanDays: 30, keepFavorites: true });
            await store.refreshGallery();
            showToast(`清理完成，共移除 ${res.deletedCount} 件旧作品`, 'success');
        } catch (err) {
            showToast(err?.message || '清理失败', 'error');
        }
    });

    const grid = root.querySelector('#gal_grid');
    grid?.addEventListener('change', e => {
        const chk = e.target.closest('[data-gal-sel]');
        if (!chk) return;
        if (chk.checked) galleryUiState.selectedIds.add(chk.dataset.galSel);
        else galleryUiState.selectedIds.delete(chk.dataset.galSel);
        renderGalleryView(root, ctx);
    });
    grid?.addEventListener('click', async e => {
        if (e.target.closest('.qin-gal-check')) return;
        const favBtn = e.target.closest('[data-gal-fav]');
        if (favBtn) {
            e.stopPropagation();
            const item = items.find(x => x.id === favBtn.dataset.galFav);
            if (item) await ctx.toggleFavorite(item);
            return;
        }
        const dirBtn = e.target.closest('[data-gal-dir]');
        if (dirBtn) {
            const item = items.find(x => x.id === dirBtn.dataset.galDir);
            if (item) await ctx.sendItemToDirector(item);
            return;
        }
        const vidBtn = e.target.closest('[data-gal-video]');
        if (vidBtn) {
            const item = items.find(x => x.id === vidBtn.dataset.galVideo);
            if (item) await ctx.sendItemToVideo(item);
            return;
        }
        const remixBtn = e.target.closest('[data-gal-remix]');
        if (remixBtn) {
            const item = items.find(x => x.id === remixBtn.dataset.galRemix);
            if (item) ctx.remixItem(item);
            return;
        }
        const delBtn = e.target.closest('[data-gal-del]');
        if (delBtn) {
            const id = delBtn.dataset.galDel;
            if (!confirm('确定永久删除该作品及磁盘文件吗？')) return;
            try {
                await studioApi.deleteMedia(id);
                galleryUiState.selectedIds.delete(id);
                await store.refreshGallery();
                showToast('作品已永久删除', 'success');
            } catch (err) {
                showToast(err?.message || '删除失败', 'error');
            }
            return;
        }
        const openTarget = e.target.closest('[data-gal-open]');
        if (openTarget) {
            const item = items.find(x => x.id === openTarget.dataset.galOpen);
            if (item) {
                openLightbox(item, {
                    onSendToDirector: it => ctx.sendItemToDirector(it),
                    onSendToVideo: it => ctx.sendItemToVideo(it),
                    onRemix: it => ctx.remixItem(it),
                    onSetRef: it => ctx.uploadGalleryItemAsRef(it),
                });
            }
        }
    });
}
