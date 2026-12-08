/**
 * Qin图视工作室（Qin Vision Studio）—— 主应用编排与全局控制器
 * 全 SVG 线性图标 + 亮白/曜石黑双主题实时切换 + 融合 Qin视觉导演台大功能
 */

import {
    parseWorkflowPresetBundle,
    applyPromptPresetToState,
    healMissingRequiredDefaults,
    isVideoOnlyWorkflow,
} from './core/workflow-analyzer.js';
import { store } from './state.js';
import { studioApi } from './api.js';
import { queueEngine, imageComfyClient, syncClientUrls } from './queue-engine.js';
import {
    escapeHtml,
    inspectAndResizeImage,
    inspectDroppedFile,
    releaseActiveInlineVideo,
    formatBytes,
    formatTimeAgo,
} from './canvas-utils.js';
import { icon } from './icons.js';
import { showToast, openInspectorModal } from './ui-kit.js';
import { installMotion, runThemeTransition, prefersReducedMotion, enableSheetDrag, EASE_OUT } from './motion.js';
import { renderAuthGateOverlay, openAccountModal } from './auth-ui.js';
import {
    BUILTIN_THEMES,
    getActiveThemeProfile,
    pairedThemeFor,
    applyThemeProfileToDom,
    openThemeStudioModal,
} from './theme-engine.js';
import { applyWorkflowToStore } from './workflow-helpers.js';

import { renderStudioView } from './views/studio-view.js';
import { renderDirectorView, loadImageIntoDirectorBase } from './views/director-view.js';
import { renderVideoView } from './views/video-view.js';
import { renderTelaView } from './views/tela-view.js';
import { renderStoryboardView, refreshStoryboardMedia, attachDirectorResultToStoryboard } from './views/storyboard-view.js';
import { renderGalleryView } from './views/gallery-view.js';
import { renderWorkflowView } from './views/workflow-view.js';
import { renderPromptsView } from './views/prompts-view.js';
import { renderRefImagesView } from './views/refimages-view.js';
import { renderEnginesView } from './views/engines-view.js';
import { maybeShowOnboarding, openOnboarding } from './onboarding.js';
import { renderWorkshopView } from './views/workshop-view.js';

const VIEWS = [
    { id: 'storyboard', label: '分镜对话', ico: 'bookOpen', group: 'create', fullbleed: true, render: renderStoryboardView },
    { id: 'studio', label: '生成', ico: 'aperture', group: 'create', render: renderStudioView },
    { id: 'director', label: '局部精修', ico: 'crosshair', group: 'create', fullbleed: true, render: renderDirectorView },
    { id: 'video', label: '视频', ico: 'film', group: 'create', render: renderVideoView },
    { id: 'tela', label: 'Tela 视频画布', ico: 'clapper', group: 'create', render: renderTelaView },
    { id: 'workshop', label: '节点工坊', ico: 'cpu', group: 'create', fullbleed: true, render: renderWorkshopView },
    { id: 'gallery', label: '素材库', ico: 'images', group: 'create', render: renderGalleryView },
    { id: 'workflow', label: '工作流', ico: 'workflow', group: 'config', render: renderWorkflowView },
    { id: 'prompts', label: '提示词', ico: 'type', group: 'config', render: renderPromptsView },
    { id: 'refimages', label: '角色参考', ico: 'users', group: 'config', render: renderRefImagesView },
    { id: 'engines', label: '连接', ico: 'plug', group: 'config', render: renderEnginesView },
];

// 手机底部导航：最常用的四个页面直达，其余收进「更多」面板
const TABBAR_VIEWS = ['storyboard', 'studio', 'video', 'gallery'];
const SHORT_LABELS = {
    storyboard: '分镜',
    studio: '生成',
    video: '视频',
    gallery: '素材',
    director: '精修',
    tela: 'Tela',
    workshop: '工坊',
    workflow: '工作流',
    prompts: '提示词',
    refimages: '角色',
    engines: '连接',
};
const MORE_GROUPS = [
    { label: '创作', ids: ['director', 'tela', 'workshop'] },
    { label: '设置', ids: ['workflow', 'prompts', 'refimages', 'engines'] },
];
const SIDEBAR_COLLAPSED_KEY = 'qin_sidebar_collapsed';
const THEME_INTRO_KEY = 'qin_theme_intro_v1';
// 平板宽度：侧栏固定收成图标栏，把空间让给内容
const railQuery = matchMedia('(min-width: 781px) and (max-width: 1100px)');
// 切页时依次浮入的表面（只动表面自身，不动带玻璃的祖先，否则模糊会在动画期间失效）
const ENTER_SURFACES = '.qin-panel, .qin-dir-toolbar, .qin-dir-col, .qin-wk-toolbar, .qin-wk-left, .qin-wk-center, .qin-wk-right';

let queueDrawerOpen = false;
let lastRenderedView = '';
const pendingRenderTopics = new Set();
let renderFrame = null;
let lastLightThemeSnapshot = null;
let lastDarkThemeSnapshot = null;

function applyActiveTheme() {
    const profile = getActiveThemeProfile();
    applyThemeProfileToDom(profile);
    try {
        localStorage.setItem('qin_studio_theme', profile.baseMode === 'dark' ? 'dark' : 'light');
    } catch {
        // ignore
    }
}

const ctx = {
    navigate(viewId) {
        if (!VIEWS.some(v => v.id === viewId)) return;
        if (store.activeView !== viewId) {
            releaseActiveInlineVideo();
            store.activeView = viewId;
            renderApp();
        }
    },

    openThemeStudio() {
        openThemeStudioModal();
    },

    /**
     * 深浅快速切换。传入点击事件时，新主题从按钮位置圆形扩散铺开。
     * 返回 Promise：主题真正写入 DOM 后 resolve（View Transition 的更新回调是异步的）。
     */
    toggleTheme(event) {
        const origin = event && Number.isFinite(event.clientX) && (event.clientX || event.clientY)
            ? { x: event.clientX, y: event.clientY }
            : null;
        return runThemeTransition(() => {
            const cur = getActiveThemeProfile();
            const isDark = cur.baseMode === 'dark';
            if (isDark) {
                lastDarkThemeSnapshot = JSON.parse(JSON.stringify(cur));
            } else {
                lastLightThemeSnapshot = JSON.parse(JSON.stringify(cur));
            }
            const target = (isDark ? lastLightThemeSnapshot : lastDarkThemeSnapshot) || pairedThemeFor(cur);
            const clone = JSON.parse(JSON.stringify(target || BUILTIN_THEMES[0]));
            store.updateConfig(
                c => {
                    c.uiTheme = clone;
                    c.theme = clone.baseMode;
                },
                { immediate: true, topic: 'theme' },
            );
            applyActiveTheme();
            renderTopbar();
        }, origin);
    },

    openAccountManager() {
        openAccountModal();
    },

    openOnboarding() {
        openOnboarding(ctx);
    },

    navigateEnginesTab(tabKey) {
        store._preferredEnginesSubTab = tabKey;
        ctx.navigate('engines');
    },

    navigatePromptsTab(kind) {
        store._preferredPromptsKind = kind;
        if (store.activeView === 'prompts') renderActiveView();
        else ctx.navigate('prompts');
    },

    openInspector() {
        openInspectorModal({
            onImportPreset: raw => ctx.importPresetBundleObject(raw),
            onLoadImageWorkflow: async (wf, filename) => {
                const res = await applyWorkflowToStore('image', wf, { sourceLabel: filename || '透视镜导入' });
                showToast(`已载入生图工作流：${filename}（识别 ${res.analysis.textSlots.length} 个文本框）`, 'success');
                ctx.navigate('workflow');
            },
            onLoadVideoWorkflow: async (wf, filename) => {
                const res = await applyWorkflowToStore('video', wf, { sourceLabel: filename || '透视镜视频流' });
                showToast(`已载入图生视频工作流：${filename}（识别 ${res.analysis.textSlots.length} 个文本框）`, 'success');
                ctx.navigate('video');
            },
            onUsePrompt: (pos, neg) => {
                store.updateConfig(c => {
                    c.studioDraft.prompt = pos || '';
                    if (neg) c.novelai.negativePrompt = neg;
                });
                showToast('提示词已填进「生成」页', 'success');
                ctx.navigate('studio');
            },
            onUseAsDirectorBase: async (file, previewUrl) => {
                await loadImageIntoDirectorBase(previewUrl, file.name);
                showToast(`已把 ${file.name} 送进「局部精修」`, 'success');
                ctx.navigate('director');
            },
            onUseAsVideoFrame: async (file, previewUrl) => {
                const info = await inspectAndResizeImage(file, { shouldResize: false });
                store.videoStageSource = {
                    url: previewUrl,
                    blob: file,
                    width: info.naturalWidth,
                    height: info.naturalHeight,
                    itemId: '',
                    label: file.name,
                };
                showToast(`已设为图生视频首帧 (${info.naturalWidth}×${info.naturalHeight})`, 'success');
                ctx.navigate('video');
            },
        });
    },

    async importWorkflowFile(file, target = 'image') {
        try {
            const info = await inspectDroppedFile(file);
            if (info.kind === 'stlp_preset') {
                await ctx.importPresetBundleObject(info.raw);
                return;
            }
            if (!info.workflow) {
                throw new Error('该文件中未检测到 ComfyUI 工作流数据');
            }
            const res = await applyWorkflowToStore(target, info.workflow, { sourceLabel: info.filename });
            showToast(
                `已导入${target === 'video' ? '视频' : '生图'}工作流：${info.filename}（${res.analysis.textSlots.length} 文本框${res.objectInfoSynced ? ' · 已同步节点定义' : ' · 离线解析'}）`,
                'success',
            );
        } catch (err) {
            showToast(err?.message || '导入工作流失败', 'error', 5000);
        }
    },

    async importPresetBundleObject(rawJson) {
        const parsed = parseWorkflowPresetBundle(rawJson);
        if (!parsed.ok) {
            showToast(parsed.error || '预设包格式无效', 'error');
            return;
        }
        const { name, preset } = parsed;
        if (isVideoOnlyWorkflow(preset.workflowApiPrompt, preset.workflowNodeSchemas)) {
            showToast('该预设包含视频工作流，请在「视频」页载入工作流', 'warn', 5000);
            return;
        }
        store.updateConfig(c => {
            c.presets[name] = preset;
        }, { immediate: true });
        ctx.applyWorkflowPreset(name);
        showToast(`已成功导入 STLP 通用预设包「${name}」`, 'success');
    },

    saveCurrentAsWorkflowPreset(name) {
        const c = store.config;
        if (!c.workflowApiPrompt) return showToast('当前尚未载入工作流', 'warn');
        if (isVideoOnlyWorkflow(c.workflowApiPrompt, c.workflowNodeSchemas)) {
            return showToast('当前是视频工作流，请先载入生图工作流', 'warn');
        }
        const snapshot = {
            workflowApiPrompt: JSON.parse(JSON.stringify(c.workflowApiPrompt)),
            workflowSourceLabel: c.workflowSourceLabel || name,
            workflowKey: c.workflowKey || '',
            workflowNodeSchemas: JSON.parse(JSON.stringify(c.workflowNodeSchemas || {})),
            textSlotsMeta: JSON.parse(JSON.stringify(c.textSlotsMeta || [])),
            sizeTargetsMeta: JSON.parse(JSON.stringify(c.sizeTargetsMeta || [])),
            positiveSlotId: c.positiveSlotId || '',
            customTextValues: JSON.parse(JSON.stringify(c.customTextValues || {})),
            paramOverrides: JSON.parse(JSON.stringify(c.paramOverrides || {})),
            positivePrefix: c.positivePrefix || '',
            positiveSuffix: c.positiveSuffix || '',
            width: c.width || 832,
            height: c.height || 1216,
            align64: c.align64 !== false,
            overrideSize: c.overrideSize !== false,
            savedAt: Date.now(),
        };
        store.updateConfig(cfg => {
            cfg.presets[name] = snapshot;
            cfg.activePreset = name;
        }, { immediate: true });
        showToast(`工作流预设「${name}」已保存`, 'success');
    },

    applyWorkflowPreset(name) {
        const preset = store.config.presets?.[name];
        if (!preset) return;
        if (isVideoOnlyWorkflow(preset.workflowApiPrompt, preset.workflowNodeSchemas)) {
            return showToast('该预设包含视频工作流，请在「视频」页载入工作流', 'warn', 5000);
        }
        const cloned = JSON.parse(JSON.stringify(preset.workflowApiPrompt));
        healMissingRequiredDefaults(cloned, preset.workflowNodeSchemas || {});
        store.updateConfig(c => {
            c.activePreset = name;
            c.workflowApiPrompt = cloned;
            c.workflowSourceLabel = preset.workflowSourceLabel || name;
            c.workflowKey = preset.workflowKey || '';
            c.workflowNodeSchemas = JSON.parse(JSON.stringify(preset.workflowNodeSchemas || {}));
            c.textSlotsMeta = JSON.parse(JSON.stringify(preset.textSlotsMeta || []));
            c.sizeTargetsMeta = JSON.parse(JSON.stringify(preset.sizeTargetsMeta || []));
            c.positiveSlotId = preset.positiveSlotId || '';
            c.customTextValues = JSON.parse(JSON.stringify(preset.customTextValues || {}));
            c.paramOverrides = JSON.parse(JSON.stringify(preset.paramOverrides || {}));
            c.positivePrefix = preset.positivePrefix ?? c.positivePrefix;
            c.positiveSuffix = preset.positiveSuffix ?? c.positiveSuffix;
            if (preset.width) c.width = preset.width;
            if (preset.height) c.height = preset.height;
            if (preset.align64 !== undefined) c.align64 = preset.align64;
        }, { immediate: true });
        showToast(`已切换工作流预设「${name}」`, 'success');
    },

    applyPromptPreset(name, kind = 'image') {
        const isVideo = kind === 'video';
        const config = isVideo ? store.config.video : store.config;
        const preset = config.promptPresets?.[name];
        if (!preset) return;
        const hasWrongWorkflow = !isVideo && isVideoOnlyWorkflow(config.workflowApiPrompt, config.workflowNodeSchemas);
        const res = hasWrongWorkflow ? preset : applyPromptPresetToState({
            preset,
            textSlotsMeta: config.textSlotsMeta || [],
            positiveSlotId: config.positiveSlotId || '',
            currentCustomTextValues: config.customTextValues || {},
        });
        store.updateConfig(c => {
            const target = isVideo ? c.video : c;
            target.activePromptPreset = name;
            target.positivePrefix = res.positivePrefix ?? '';
            target.positiveSuffix = res.positiveSuffix ?? '';
            if (!hasWrongWorkflow) target.customTextValues = res.customTextValues || {};
            if (!hasWrongWorkflow && res.mismatch) {
                target.promptMismatchState = {
                    reason: `提示词套装「${name}」保存的旧节点与当前工作流不完全一致，已尽力对齐并保留旧节点快照。`,
                    savedCustomValues: preset.customTextValues || {},
                    savedSlotMetaSnapshot: preset.slotMetaSnapshot || [],
                    savedAt: Date.now(),
                };
            }
        }, { immediate: true });
        showToast(`已套用${isVideo ? '视频' : '图片'}提示词套装「${name}」`, 'success');
    },

    attachDirectorResultToStoryboard,

    async sendItemToDirector(item, { storyboardSource = null } = {}) {
        if (!item?.url) return;
        try {
            await loadImageIntoDirectorBase(item.url, item.filename || '作品底图', {
                width: item.width,
                height: item.height,
                seed: item.seed,
                itemId: item.id,
                storyboardSource,
            });
            showToast('已送进「局部精修」，可以直接打图钉或框选要改的地方', 'success');
            ctx.navigate('director');
        } catch (err) {
            showToast(`送去局部精修失败：${err?.message || err}`, 'error');
        }
    },

    async sendItemToVideo(item, opts = {}) {
        if (!item?.url) return;
        let w = Number(item.width) || 0;
        let h = Number(item.height) || 0;
        if (!w || !h) {
            try {
                const info = await inspectAndResizeImage(item.url, { shouldResize: false });
                w = info.naturalWidth;
                h = info.naturalHeight;
            } catch {
                w = 832;
                h = 1216;
            }
        }
        store.videoStageSource = {
            url: item.url,
            blob: null,
            width: w,
            height: h,
            itemId: item.id,
            label: item.filename || '图库作品',
        };
        if (!opts.staySilent) {
            showToast(`已送入图生视频工坊 (${w}×${h})，自动按 32 倍数计算分辨率`, 'success');
            ctx.navigate('video');
        } else {
            store.emit('video_source');
        }
    },

    remixItem(item) {
        if (!item) return;
        store.updateConfig(c => {
            c.studioDraft.prompt = item.prompt || item.fullPositivePrompt || '';
            if (item.width >= 64 && item.height >= 64) {
                c.width = item.width;
                c.height = item.height;
            }
            if (item.seed != null) {
                c.fixedSeed = Number(item.seed);
                c.studioDraft.lockSeed = true;
            }
            if (item.engine === 'novelai' || item.engine === 'comfyui' || item.engine === 'cloud_api') {
                c.imageEngine = item.engine;
            }
        });
        showToast(`已复刻作品提示词、尺寸与种子 (${item.seed ?? '随机'})`, 'success');
        ctx.navigate('studio');
    },

    async toggleFavorite(item) {
        if (!item?.id) return;
        try {
            const res = await studioApi.patchMedia(item.id, { favorite: !item.favorite });
            item.favorite = res.item.favorite;
            store.emit('gallery');
            showToast(item.favorite ? '已加入收藏' : '已取消收藏', 'info', 1600);
        } catch (err) {
            showToast(err?.message || '操作失败', 'error');
        }
    },

    async uploadGalleryItemAsRef(item) {
        if (!item?.url) return;
        syncClientUrls();
        try {
            showToast('正在上传成品至 ComfyUI 参考图目录...', 'info');
            const resp = await fetch(item.url);
            const blob = await resp.blob();
            const sub = store.config.refSubfolder || 'st_refs';
            const up = await imageComfyClient.uploadImage(blob, {
                filename: item.filename || `qin_ref_${Date.now()}.png`,
                subfolder: sub,
                overwrite: true,
            });
            const comfyPath = up.comfyPath || (sub ? `${sub}/${up.name}` : up.name);
            const nextNum = (store.config.refImageRules?.length || 0) + 1;
            store.updateConfig(c => {
                c.refImageRules = [
                    ...(c.refImageRules || []),
                    {
                        enabled: true,
                        label: `成图参考 #${nextNum}`,
                        trigger: `Picture ${nextNum}`,
                        comfyImage: comfyPath,
                        isRegex: false,
                    },
                ];
            }, { immediate: true });
            showToast(`已上传至 ${comfyPath} 并建立 Picture ${nextNum} 规则`, 'success');
        } catch (err) {
            showToast(`上传参考图失败：${err?.message || err}`, 'error', 5000);
        }
    },
};

// 记录侧栏 / 顶栏上一次写入的 HTML：队列心跳每秒好几次，内容没变就不整块替换
const renderedMarkup = new WeakMap();

function renderSidebar() {
    const navEl = document.getElementById('qin_sidebar_nav');
    if (!navEl) return;
    // 选中滑块常驻、不随列表重绘：切页时它才能从上一项滑到下一项
    let list = navEl.querySelector(':scope > .qin-nav-list');
    if (!list) {
        navEl.innerHTML = '<span class="qin-nav-thumb" aria-hidden="true"></span><div class="qin-nav-list"></div>';
        list = navEl.querySelector('.qin-nav-list');
    }
    const createViews = VIEWS.filter(v => v.group === 'create');
    const configViews = VIEWS.filter(v => v.group === 'config');
    const galCount = store.gallery.length;
    // 收成图标栏时文字看不见，用 title 提示页面名
    const rail = document.querySelector('.qin-sidebar')?.classList.contains('is-rail');

    const itemHtml = v => {
        const active = store.activeView === v.id;
        return `
        <button type="button" class="qin-nav-item ${active ? 'is-active' : ''}" data-nav="${v.id}" ${active ? 'aria-current="page"' : ''} ${rail ? `title="${v.label}"` : ''}>
            ${icon(v.ico, 16)}
            <span class="qin-nav-label">${v.label}</span>
            ${v.id === 'gallery' && galCount > 0 ? `<span class="qin-nav-badge">${galCount}</span>` : ''}
            ${v.badge ? `<span class="qin-nav-badge">${v.badge}</span>` : ''}
        </button>`;
    };

    const markup = `
        <div class="qin-nav-group-label">创作</div>
        ${createViews.map(itemHtml).join('')}
        <div class="qin-nav-group-label" style="margin-top:8px;">设置</div>
        ${configViews.map(itemHtml).join('')}
    `;
    // 内容没变就不替换节点：悬停底色和按下回弹不会被重绘打断
    if (renderedMarkup.get(list) !== markup) {
        renderedMarkup.set(list, markup);
        list.innerHTML = markup;
    }
    syncNavThumb();
}

function syncNavThumb() {
    const navEl = document.getElementById('qin_sidebar_nav');
    const thumb = navEl?.querySelector(':scope > .qin-nav-thumb');
    const item = navEl?.querySelector('.qin-nav-item.is-active');
    // 侧栏被隐藏（手机）时量不到尺寸，等它重新出现由 ResizeObserver 再调一次
    if (!thumb || !item?.offsetHeight) return;
    thumb.style.translate = `0 ${item.offsetTop}px`;
    thumb.style.height = `${item.offsetHeight}px`;
    navEl.classList.add('has-thumb');
    // 第一次定位不播动画，下一帧再打开过渡
    if (!thumb.classList.contains('is-placed')) requestAnimationFrame(() => thumb.classList.add('is-placed'));
}

// ---------------------------------------------------------------- 手机底部导航
function renderTabbar() {
    const bar = document.getElementById('qin_tabbar');
    if (!bar) return;
    // 按钮只建一次，之后只切换状态类：选中滑块才能在两个标签之间滑动
    if (!bar.dataset.ready) {
        bar.dataset.ready = '1';
        const tab = (attrs, ico, label) => `<button type="button" class="qin-tab" ${attrs}><span class="qin-tab-ico">${icon(ico, 20)}</span><span class="qin-tab-label">${label}</span></button>`;
        bar.innerHTML = `<span class="qin-tabbar-thumb" aria-hidden="true"></span>${TABBAR_VIEWS.map(id => {
            const v = VIEWS.find(x => x.id === id);
            return tab(`data-tab="${id}"`, v.ico, SHORT_LABELS[id]);
        }).join('')}${tab('data-tab-more aria-haspopup="dialog" aria-expanded="false"', 'grid', '更多')}`;
    }
    const active = store.activeView;
    const inMore = !TABBAR_VIEWS.includes(active);
    for (const tab of bar.querySelectorAll('[data-tab]')) {
        const on = tab.dataset.tab === active;
        tab.classList.toggle('is-active', on);
        if (on) tab.setAttribute('aria-current', 'page');
        else tab.removeAttribute('aria-current');
    }
    // 当前页在「更多」里时，第五格显示它的名字，一眼知道自己在哪
    const more = bar.querySelector('[data-tab-more]');
    const label = inMore ? SHORT_LABELS[active] || '更多' : '更多';
    more.classList.toggle('is-active', inMore);
    if (inMore) more.setAttribute('aria-current', 'page');
    else more.removeAttribute('aria-current');
    more.querySelector('.qin-tab-label').textContent = label;
    more.setAttribute('aria-label', inMore ? `更多页面，当前：${VIEWS.find(v => v.id === active)?.label || label}` : '更多页面');
    syncTabbarThumb();
}

function syncTabbarThumb() {
    const bar = document.getElementById('qin_tabbar');
    const thumb = bar?.querySelector('.qin-tabbar-thumb');
    const ico = bar?.querySelector('.qin-tab.is-active .qin-tab-ico');
    if (!thumb || !ico || !bar.offsetWidth) return;
    const br = bar.getBoundingClientRect();
    const r = ico.getBoundingClientRect();
    thumb.style.translate = `${Math.round(r.left - br.left - bar.clientLeft)}px ${Math.round(r.top - br.top - bar.clientTop)}px`;
    thumb.style.width = `${Math.round(r.width)}px`;
    if (!thumb.classList.contains('is-placed')) requestAnimationFrame(() => thumb.classList.add('is-placed'));
}

// 「更多」面板：从底部升起，点遮罩 / Esc / 按住把手往下拖都能关
function openMoreSheet() {
    if (document.getElementById('qin_more_sheet')) return;
    const layer = document.createElement('div');
    layer.className = 'qin-sheet-layer';
    layer.id = 'qin_more_sheet';
    const tile = id => {
        const v = VIEWS.find(x => x.id === id);
        if (!v) return '';
        const on = store.activeView === id;
        return `<button type="button" class="qin-more-tile ${on ? 'is-active' : ''}" data-nav="${id}" ${on ? 'aria-current="page"' : ''}>
            <span class="qin-more-tile-ico">${icon(v.ico, 20)}</span><span>${escapeHtml(v.label)}</span></button>`;
    };
    layer.innerHTML = `
        <div class="qin-sheet-scrim" data-sheet-close></div>
        <section class="qin-more-sheet" role="dialog" aria-modal="true" aria-label="更多页面">
            <div class="qin-sheet-grabber" data-sheet-drag aria-hidden="true"></div>
            ${MORE_GROUPS.map(g => `<h4>${g.label}</h4><div class="qin-more-grid">${g.ids.map(tile).join('')}</div>`).join('')}
            <div class="qin-more-foot">${escapeHtml(document.getElementById('qin_app_version')?.textContent || '')}</div>
        </section>`;
    document.body.appendChild(layer);
    // 背后的页面暂时不可操作，读屏和 Tab 键都只在面板里
    const shell = document.querySelector('.qin-app-shell');
    if (shell) shell.inert = true;
    const sheet = layer.querySelector('.qin-more-sheet');
    if (!prefersReducedMotion()) {
        sheet.animate([{ translate: '0 100%' }, { translate: '0 0' }], { duration: 420, easing: EASE_OUT });
        layer.querySelector('.qin-sheet-scrim').animate([{ opacity: 0 }, { opacity: 1 }], { duration: 280, easing: EASE_OUT });
    }
    layer.addEventListener('click', e => {
        const nav = e.target.closest('[data-nav]');
        if (nav) {
            closeMoreSheet();
            ctx.navigate(nav.dataset.nav);
        } else if (e.target.closest('[data-sheet-close]')) closeMoreSheet();
    });
    enableSheetDrag(layer.querySelector('[data-sheet-drag]'), sheet, closeMoreSheet);
    document.querySelector('#qin_tabbar [data-tab-more]')?.setAttribute('aria-expanded', 'true');
    layer.querySelector('.qin-more-tile')?.focus({ preventScroll: true });
}

function closeMoreSheet() {
    const layer = document.getElementById('qin_more_sheet');
    if (!layer || layer.dataset.closing) return;
    layer.dataset.closing = '1';
    layer.inert = true;
    const shell = document.querySelector('.qin-app-shell');
    if (shell) shell.inert = false;
    const moreTab = document.querySelector('#qin_tabbar [data-tab-more]');
    moreTab?.setAttribute('aria-expanded', 'false');
    moreTab?.focus({ preventScroll: true });
    const sheet = layer.querySelector('.qin-more-sheet');
    const remove = () => layer.remove();
    if (prefersReducedMotion() || typeof sheet.animate !== 'function') return remove();
    // 从当前位置（可能是拖到一半）接着滑出去；先关掉 CSS 过渡，免得它和退场动画抢同一个属性
    const from = sheet.style.translate || '0 0';
    sheet.style.transition = 'none';
    sheet.style.translate = '';
    sheet.getAnimations().forEach(anim => anim.cancel());
    sheet.animate([{ translate: from }, { translate: '0 100%' }], { duration: 280, easing: EASE_OUT, fill: 'forwards' }).finished.then(remove, remove);
    layer.querySelector('.qin-sheet-scrim').animate([{ opacity: 0 }], { duration: 240, easing: EASE_OUT, fill: 'forwards' });
}

// ---------------------------------------------------------------- 侧栏收起成图标栏
function setupSidebarRail() {
    const sidebar = document.querySelector('.qin-sidebar');
    const toggle = document.getElementById('qin_sidebar_toggle');
    if (!sidebar || !toggle) return;
    let collapsed = false;
    try {
        collapsed = localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1';
    } catch {
        // ignore
    }
    toggle.innerHTML = icon('sidebarLeft', 16);
    const apply = () => {
        const forced = railQuery.matches;
        sidebar.classList.toggle('is-rail', forced || collapsed);
        sidebar.classList.toggle('is-rail-forced', forced);
        toggle.setAttribute('aria-pressed', String(collapsed));
        toggle.title = collapsed ? '展开侧栏' : '收起侧栏';
        toggle.setAttribute('aria-label', toggle.title);
        renderSidebar();
    };
    toggle.addEventListener('click', () => {
        collapsed = !collapsed;
        try {
            localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0');
        } catch {
            // ignore
        }
        apply();
    });
    railQuery.addEventListener('change', apply);
    apply();
}

function playViewEnter(mainEl) {
    if (prefersReducedMotion() || typeof mainEl.animate !== 'function') return;
    // 分镜剧场有自己的布局动画，沉浸模式还是 fixed 定位，不参与
    if (mainEl.querySelector(':scope > .qin-rp-shell')) return;
    const targets = [...mainEl.querySelectorAll(ENTER_SURFACES)]
        .filter(el => !el.inert && !el.parentElement?.closest(ENTER_SURFACES))
        .slice(0, 8);
    targets.forEach((el, i) => {
        el.animate([{ opacity: 0, translate: '0 10px' }, { opacity: 1, translate: '0 0' }], { duration: 420, delay: i * 40, easing: EASE_OUT, fill: 'backwards' });
    });
}

// 触屏上正在输入时给 <html> 加 .qin-typing：软键盘弹出期间收起底部导航
function setupTypingState() {
    if (!matchMedia('(pointer: coarse)').matches) return;
    const TEXT_INPUT = 'input:not([type="checkbox"], [type="radio"], [type="range"], [type="button"], [type="submit"], [type="file"], [type="color"]), textarea, [contenteditable=""], [contenteditable="true"]';
    let timer = 0;
    document.addEventListener('focusin', e => {
        if (!e.target.matches?.(TEXT_INPUT)) return;
        clearTimeout(timer);
        document.documentElement.classList.add('qin-typing');
    });
    document.addEventListener('focusout', () => {
        clearTimeout(timer);
        // 焦点从一个输入框跳到下一个时中间会短暂失焦：稍等再判断，底部导航不会闪一下
        timer = setTimeout(() => {
            if (!document.activeElement?.matches?.(TEXT_INPUT)) document.documentElement.classList.remove('qin-typing');
        }, 120);
    });
}

// 老用户保存过自己的主题，不会自动换成招牌主题：提示一次，点「去看看」直接打开主题工坊
function maybeAnnounceSignatureThemes() {
    try {
        if (localStorage.getItem(THEME_INTRO_KEY)) return;
        localStorage.setItem(THEME_INTRO_KEY, '1');
    } catch {
        return;
    }
    const cur = getActiveThemeProfile();
    if (cur.signature || (cur.scene?.kind && cur.scene.kind !== 'none')) return;
    setTimeout(() => {
        showToast('新增两套招牌主题「暗房极光」「白瓷晨雾」：流动光斑 + 磨砂玻璃。', 'info', 9000, {
            action: { label: '去看看', run: () => ctx.openThemeStudio() },
        });
    }, 1200);
}

function renderTopbar() {
    const crumb = document.getElementById('qin_topbar_breadcrumb');
    const curView = VIEWS.find(v => v.id === store.activeView) || VIEWS[0];
    if (crumb && crumb.textContent !== curView.label) crumb.textContent = curView.label;

    const bar = document.getElementById('qin_topbar_right');
    if (!bar) return;
    const cfg = store.config;
    const snap = queueEngine.getSnapshot();
    const runningCount = snap.runningTasks.length;
    // 百分比单独放进等宽数字槽，进度跳动只改这一小段文字，顶栏其余部分不重绘
    const percentText = runningCount === 1 ? `${snap.runningTasks[0].progress}%` : '';
    const queueLabel = runningCount > 1 ? `并发渲染中 ${runningCount} 项`
        : runningCount === 1 ? '渲染中 <span class="qin-num-slot" data-topbar-percent></span>'
        : snap.paused ? '已暂停' : '任务队列';
    const imgStat = store.comfyStats.image || {};
    const isDark = getActiveThemeProfile().baseMode === 'dark';

    let gpuLabel = 'ComfyUI 离线';
    let dotCls = 'is-off';
    if (cfg.imageEngine === 'cloud_api') {
        const cp = store.getActiveCloudImageProfile();
        gpuLabel = `云端 API · ${cp?.model || '未配模型'}`;
        dotCls = 'is-accent';
    } else if (cfg.imageEngine === 'novelai') {
        gpuLabel = `NovelAI · ${(cfg.novelai?.model || 'V5').replace('nai-diffusion-', 'V')}`;
        dotCls = 'is-accent';
    } else if (imgStat.ok) {
        const dev = imgStat.device;
        const used = dev ? Math.max(0, dev.vramTotal - dev.vramFree) : 0;
        const vramText = dev && dev.vramTotal > 0 ? ` · ${formatBytes(used)}/${formatBytes(dev.vramTotal)}` : '';
        gpuLabel = `ComfyUI 在线${vramText}`;
        dotCls = 'is-on';
    }

    const markup = `
        <div class="qin-queue-pill ${snap.activeCount > 0 ? 'is-busy' : ''}">
            <button type="button" class="qin-queue-main" id="top_queue_open">
                ${icon('list', 13)}
                <span>${queueLabel}</span>
                ${snap.activeCount > 0 ? `<span class="qin-badge is-accent">${snap.activeCount}</span>` : ''}
            </button>
            <button type="button" class="qin-queue-mini-btn" id="top_queue_pause" title="${snap.paused ? '恢复队列' : '暂停队列'}">${icon(snap.paused ? 'play' : 'pause', 12)}</button>
            ${snap.tasks.some(task => queueEngine.canCancelTask(task)) ? `<button type="button" class="qin-queue-mini-btn is-danger" id="top_queue_stop_all" title="停止可取消的任务">${icon('square', 11)}</button>` : ''}
        </div>

        <div class="qin-topbar-actions" id="qin_topbar_actions" role="group" aria-label="工作室工具">
            <button type="button" class="qin-status-pill" id="top_gpu_pill" title="${cfg.imageEngine === 'cloud_api' || cfg.imageEngine === 'novelai' ? '打开生图引擎设置' : '刷新 ComfyUI 状态'}">
                <span class="qin-dot ${dotCls}"></span>
                <span>${escapeHtml(gpuLabel)}</span>
            </button>
            <button type="button" class="qin-btn qin-btn-sm" id="top_inspector_btn" title="拖入 PNG 或 JSON 透视工作流">${icon('scan', 14)} 透视镜</button>
            <button type="button" class="qin-icon-btn" id="top_onboarding_btn" title="新手引导：几分钟上手的最短路线">
                ${icon('sparkles', 15)}<span class="qin-mobile-action-label">新手引导</span>
            </button>
            <button type="button" class="qin-status-pill" id="top_account_btn" title="管理本地/多端隔离账号与安全模式">
                ${icon(store.auth.system?.authMode === 'multi_account' ? 'shield' : 'user', 13)}
                <span>${escapeHtml(store.auth.user?.displayName || '本地账号')}</span>
            </button>
            <button type="button" class="qin-icon-btn" id="top_theme_studio_btn" title="外观与主题">
                ${icon('palette', 15)}<span class="qin-mobile-action-label">外观与主题</span>
            </button>
            <button type="button" class="qin-icon-btn" id="top_theme_btn" title="${isDark ? '快速切换至浅色主题' : '快速切换至暗夜主题'}">
                ${icon(isDark ? 'sun' : 'moon', 15)}<span class="qin-mobile-action-label">${isDark ? '切换至浅色' : '切换至深色'}</span>
            </button>
        </div>
    `;
    const syncPercent = () => {
        const slot = bar.querySelector('[data-topbar-percent]');
        if (slot && slot.textContent !== percentText) slot.textContent = percentText;
    };
    if (renderedMarkup.get(bar) === markup) return syncPercent();
    renderedMarkup.set(bar, markup);
    const focusedId = bar.contains(document.activeElement) ? document.activeElement.id : '';
    bar.innerHTML = markup;
    syncPercent();
    if (focusedId) document.getElementById(focusedId)?.focus({ preventScroll: true });

    bar.querySelector('#top_gpu_pill')?.addEventListener('click', async () => {
        if (store.config.imageEngine === 'cloud_api') return ctx.navigateEnginesTab('cloud');
        if (store.config.imageEngine === 'novelai') return ctx.navigateEnginesTab('novelai');
        showToast('正在刷新 ComfyUI 节点心跳...', 'info', 1400);
        await store.refreshComfyStats();
    });

    bar.querySelector('#top_queue_open')?.addEventListener('click', () => {
        queueDrawerOpen = !queueDrawerOpen;
        renderQueueDrawer();
    });

    bar.querySelector('#top_queue_pause')?.addEventListener('click', () => {
        queueEngine.togglePause();
        showToast(queueEngine.paused ? '已全局暂停任务队列' : '已恢复任务队列执行', 'info');
    });

    bar.querySelector('#top_queue_stop_all')?.addEventListener('click', () => {
        queueEngine.cancelAll();
        showToast('已向可取消的任务发送停止指令', 'warn');
    });

    bar.querySelector('#top_inspector_btn')?.addEventListener('click', () => ctx.openInspector());
    bar.querySelector('#top_onboarding_btn')?.addEventListener('click', () => ctx.openOnboarding());
    bar.querySelector('#top_account_btn')?.addEventListener('click', () => ctx.openAccountManager());
    bar.querySelector('#top_theme_studio_btn')?.addEventListener('click', () => ctx.openThemeStudio());
    bar.querySelector('#top_theme_btn')?.addEventListener('click', event => ctx.toggleTheme(event));
}

// 工作室会随队列、状态心跳重绘。让用户展开的同一条日志继续停在阅读位置。
function rememberOpenErrorDetails(root) {
    const positions = new Map();
    for (const details of root.querySelectorAll('details[open][data-error-key]')) {
        positions.set(details.dataset.errorKey, details.querySelector('pre')?.scrollTop || 0);
    }
    return () => {
        if (!positions.size) return;
        for (const details of root.querySelectorAll('details[data-error-key]')) {
            if (!positions.has(details.dataset.errorKey)) continue;
            details.open = true;
            const log = details.querySelector('pre');
            if (log) log.scrollTop = positions.get(details.dataset.errorKey);
        }
    };
}

function refreshTaskProgress(root, snap) {
    if (!root) return;
    const running = new Map(snap.runningTasks.map(task => [task.id, task]));
    for (const block of root.querySelectorAll('[data-live-task]')) {
        const task = running.get(block.dataset.liveTask);
        if (!task) continue;
        const stage = block.querySelector('[data-live-stage]');
        if (stage && stage.textContent !== task.stageText) stage.textContent = task.stageText;
        const percent = block.querySelector('[data-live-percent]');
        if (percent && percent.textContent !== `${task.progress}%`) percent.textContent = `${task.progress}%`;
        const fill = block.querySelector('.qin-progress-fill');
        if (fill) fill.style.width = `${Math.max(fill.closest('.is-compact') ? 5 : 4, task.progress)}%`;
    }
}

function renderQueueDrawer() {
    const drawer = document.getElementById('qin_queue_drawer');
    if (!drawer) return;
    drawer.classList.toggle('is-open', queueDrawerOpen);
    if (!queueDrawerOpen) return;

    const snap = queueEngine.getSnapshot();
    const restoreErrors = rememberOpenErrorDetails(drawer);
    drawer.innerHTML = `
        <div class="qin-drawer-head">
            <div style="min-width:0;">
                <h3>任务队列</h3>
                <span class="qin-meta-dim">活跃 ${snap.activeCount} / 历史 ${snap.tasks.length}</span>
            </div>
            <div class="qin-btn-group" style="flex-wrap:nowrap;flex-shrink:0;">
                <button type="button" class="qin-btn-xs" id="qd_pause">${icon(snap.paused ? 'play' : 'pause', 11)} ${snap.paused ? '恢复' : '暂停'}</button>
                <button type="button" class="qin-btn-xs is-danger" id="qd_stop_all">${icon('square', 11)} 全停</button>
                <button type="button" class="qin-btn-xs" id="qd_clear">清历史</button>
                <button type="button" class="qin-icon-btn" id="qd_close" title="关闭">${icon('x', 14)}</button>
            </div>
        </div>
        <div class="qin-drawer-body">
            ${snap.tasks.length > 0
            ? snap.tasks
                .map(t => {
                    const statusMap = {
                        running: ['渲染中', 'is-accent'],
                        queued: ['排队中', ''],
                        done: ['已完成', 'is-ok'],
                        error: ['失败', 'is-danger'],
                        cancelled: ['已取消', ''],
                    };
                    const [sLabel, sCls] = statusMap[t.status] || [t.status, ''];
                    return `
                                <div class="qin-q-card is-${t.status}" data-live-task="${escapeHtml(t.id)}">
                                    <div class="qin-q-card-top">
                                        <div class="qin-inline-row" style="gap:6px;">
                                            <span class="qin-badge ${sCls}">${sLabel}</span>
                                            <strong style="font-size:12.5px;">${escapeHtml(t.title)}</strong>
                                        </div>
                                        <span class="qin-meta-dim">${formatTimeAgo(t.createdAt)}</span>
                                    </div>
                                    <div class="qin-q-prompt">${escapeHtml(t.prompt || '（默认提示词）')}</div>
                                    <div class="qin-q-stage" data-live-stage>${escapeHtml(t.stageText)}</div>
                                    ${t.status === 'running'
                            ? `<div class="qin-progress-track" style="margin-top:6px;"><div class="qin-progress-fill" style="width:${Math.max(4, t.progress)}%"></div></div>`
                            : ''
                        }
                                    ${t.errorDetails
                            ? `<details class="qin-error-details" data-error-key="queue:${escapeHtml(t.id)}"><summary>查看错误详情</summary><pre>${escapeHtml(t.errorDetails)}</pre></details>`
                            : ''
                        }
                                    <div class="qin-q-acts">
                                        ${queueEngine.canCancelTask(t)
                            ? `<button type="button" class="qin-btn-xs is-danger" data-q-cancel="${escapeHtml(t.id)}">${icon('square', 11)} 停止</button>`
                            : ''
                        }
                                        ${(t.status === 'error' || t.status === 'cancelled') && !t.telaSubmissionUnknown
                            ? `<button type="button" class="qin-btn-xs qin-btn-accent" data-q-retry="${escapeHtml(t.id)}">${icon(t.remoteTaskId || t.telaJobId ? 'download' : 'refresh', 11)} ${t.remoteTaskId || t.telaJobId ? '取回成品' : '重试'}</button>`
                            : ''
                        }
                                    </div>
                                </div>
                              `;
                })
                .join('')
            : `<div class="qin-empty-mini" style="margin-top:32px;">队列为空</div>`
        }
        </div>
    `;

    restoreErrors();
    drawer.querySelector('#qd_close')?.addEventListener('click', () => {
        queueDrawerOpen = false;
        renderQueueDrawer();
    });
    drawer.querySelector('#qd_pause')?.addEventListener('click', () => queueEngine.togglePause());
    drawer.querySelector('#qd_stop_all')?.addEventListener('click', () => queueEngine.cancelAll());
    drawer.querySelector('#qd_clear')?.addEventListener('click', () => queueEngine.clearFinished());
    drawer.onclick = e => {
        const cancelBtn = e.target.closest('[data-q-cancel]');
        if (cancelBtn) return queueEngine.cancelTask(cancelBtn.dataset.qCancel);
        const retryBtn = e.target.closest('[data-q-retry]');
        if (retryBtn) return queueEngine.retryTask(retryBtn.dataset.qRetry);
    };
}

function renderActiveView() {
    const mainEl = document.getElementById('qin_view_root');
    if (!mainEl) return;
    const view = VIEWS.find(v => v.id === store.activeView) || VIEWS[0];
    mainEl.classList.toggle('is-fullbleed', Boolean(view.fullbleed));
    const restoreErrors = rememberOpenErrorDetails(mainEl);
    const entering = lastRenderedView !== view.id;
    lastRenderedView = view.id;
    view.render(mainEl, ctx);
    restoreErrors();
    // 只有换页才播入场；同一页因数据变化重绘时不动
    if (entering) {
        mainEl.scrollTop = 0;
        playViewEnter(mainEl);
    }
}

function renderApp() {
    applyActiveTheme();
    renderSidebar();
    renderTabbar();
    renderTopbar();
    renderActiveView();
    renderQueueDrawer();
}

function scheduleRender(topic) {
    // 这些控件自己更新显示，避免保存配置时替换当前聚焦的输入框或按钮。
    if (topic === 'agent_silent' || topic === 'engines_silent') return;
    pendingRenderTopics.add(topic);
    if (renderFrame !== null) return;
    renderFrame = requestAnimationFrame(() => {
        renderFrame = null;
        const topics = [...pendingRenderTopics];
        pendingRenderTopics.clear();
        const view = store.activeView;
        const snap = queueEngine.getSnapshot();
        const main = document.getElementById('qin_view_root');
        const queueChanged = topics.includes('queue');
        const progressChanged = topics.includes('queue_progress');
        const viewChanged = topics.some(t => {
            if (t === 'theme' || t === 'queue_progress') return false;
            if (t === 'stats') return view === 'engines';
            if (t === 'gallery') return ['studio', 'director', 'video', 'gallery'].includes(view);
            if (t === 'queue') return ['studio', 'director', 'video'].includes(view);
            return t !== 'rp_media';
        });
        if (topics.includes('theme') || viewChanged) applyActiveTheme();
        if (viewChanged || topics.includes('gallery') || topics.includes('theme')) {
            renderSidebar();
            renderTabbar();
        }
        renderTopbar();
        if (queueChanged || viewChanged) renderQueueDrawer();
        else if (progressChanged && queueDrawerOpen) refreshTaskProgress(document.getElementById('qin_queue_drawer'), snap);
        if (viewChanged) renderActiveView();
        else if (main && view === 'storyboard' && (queueChanged || topics.includes('rp_media'))) {
            refreshStoryboardMedia(main, snap);
        } else if (progressChanged) {
            refreshTaskProgress(main, snap);
        }
    });
}

async function bootstrap() {
    // 统一动效层：弹窗入场定格、等待态循环动画跨重绘保持相位
    installMotion();
    // 立即按本地缓存主题防闪烁（支持完整自定义主题快照）
    let hadCachedProfile = false;
    try {
        const cachedProfile = localStorage.getItem('qin_studio_theme_profile');
        if (cachedProfile) {
            applyThemeProfileToDom(JSON.parse(cachedProfile));
            hadCachedProfile = true;
        } else {
            const cachedTheme = localStorage.getItem('qin_studio_theme');
            if (cachedTheme === 'dark' || cachedTheme === 'light') {
                document.documentElement.setAttribute('data-theme', cachedTheme);
            }
        }
    } catch {
        // ignore
    }

    document.getElementById('qin_sidebar_nav')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-nav]');
        if (!btn) return;
        ctx.navigate(btn.dataset.nav);
    });

    // 底部导航：常用页直达，第五格打开「更多」面板
    document.getElementById('qin_tabbar')?.addEventListener('click', e => {
        if (e.target.closest('[data-tab-more]')) return openMoreSheet();
        const tab = e.target.closest('[data-tab]');
        if (tab) ctx.navigate(tab.dataset.tab);
    });
    setupSidebarRail();
    setupTypingState();
    // 选中滑块按元素实际位置摆放：窗口尺寸变化、侧栏 / 底栏从隐藏变为显示时重新对齐
    if (typeof ResizeObserver === 'function') {
        const ro = new ResizeObserver(() => {
            syncNavThumb();
            syncTabbarThumb();
        });
        for (const id of ['qin_sidebar_nav', 'qin_tabbar']) {
            const el = document.getElementById(id);
            if (el) ro.observe(el);
        }
    }

    const toolsToggle = document.getElementById('qin_mobile_tools');
    const header = toolsToggle.closest('.qin-topbar');
    toolsToggle.innerHTML = `${icon('sliders', 18)}<span class="qin-sr-only">工具</span>`;
    function setToolsOpen(open) {
        header.classList.toggle('is-tools-open', open);
        toolsToggle.setAttribute('aria-expanded', String(open));
    }
    toolsToggle.addEventListener('click', () => {
        const open = toolsToggle.getAttribute('aria-expanded') !== 'true';
        setToolsOpen(open);
        if (open) document.querySelector('#qin_topbar_actions button')?.focus({ preventScroll: true });
    });
    document.addEventListener('click', e => {
        if (header.classList.contains('is-tools-open') && !toolsToggle.contains(e.target)) setToolsOpen(false);
    });
    document.addEventListener('keydown', e => {
        if (e.key !== 'Escape') return;
        if (document.getElementById('qin_more_sheet')) {
            closeMoreSheet();
        } else if (toolsToggle.getAttribute('aria-expanded') === 'true') {
            setToolsOpen(false);
            toolsToggle.focus();
        }
    });
    matchMedia('(max-width: 780px)').addEventListener('change', e => {
        setToolsOpen(false);
        if (!e.matches) closeMoreSheet();
    });

    // 支持在导演画布中 Ctrl+V 直接粘贴剪贴板图片作为底图
    document.addEventListener('paste', async e => {
        if (store.activeView !== 'director') return;
        const activeTag = document.activeElement?.tagName;
        if (activeTag === 'TEXTAREA' || activeTag === 'INPUT') return;
        const imgItem = Array.from(e.clipboardData?.items || []).find(it => it.type.startsWith('image/'));
        if (!imgItem) return;
        const file = imgItem.getAsFile();
        if (!file) return;
        e.preventDefault();
        const reader = new FileReader();
        reader.onload = async () => {
            await loadImageIntoDirectorBase(String(reader.result), `剪贴板截图_${Date.now()}.png`);
            store.emit('director');
            showToast('已把剪贴板图片设为局部精修的底图', 'success');
        };
        reader.readAsDataURL(file);
    });

    document.addEventListener('dragover', e => {
        if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
    });
    document.addEventListener('drop', async e => {
        if (e.target.closest('.qin-dropzone, .qin-i2v-frame-box, .qin-dir-canvas-wrap, .qin-wk-viewport, .qin-agent-panel')) return;
        const file = e.dataTransfer?.files?.[0];
        if (!file) return;
        if (/\.(json|png)$/i.test(file.name)) {
            e.preventDefault();
            if (file.name.toLowerCase().endsWith('.json')) {
                await ctx.importWorkflowFile(file, store.activeView === 'video' ? 'video' : 'image');
            } else {
                ctx.openInspector();
                showToast('请将 PNG 原图拖入透视镜框中预览或导入', 'info');
            }
        }
    });

    store.subscribe(topic => scheduleRender(topic));
    queueEngine.subscribe((_snapshot, change) => scheduleRender(change === 'progress' ? 'queue_progress' : 'queue'));

    const authed = await store.init();
    if (location.pathname === '/tela' || location.pathname === '/tela/') store.activeView = 'tela';
    if (!authed) {
        // 这台设备第一次打开：先套上默认招牌主题再出登录页，免得登录页出来后再变一次色
        if (!hadCachedProfile) applyActiveTheme();
        renderAuthGateOverlay(async () => {
            await store.init();
            syncClientUrls();
            renderApp();
            maybeShowOnboarding(ctx);
            maybeAnnounceSignatureThemes();
            store.refreshComfyStats().catch(() => { });
        });
        return;
    }
    syncClientUrls();
    renderApp();
    maybeShowOnboarding(ctx);
    maybeAnnounceSignatureThemes();

    store.refreshComfyStats().catch(() => { });
}

bootstrap().catch(err => {
    console.error('[Qin图视工作室 启动异常]', err);
    showToast(`初始化异常：${err?.message || err}`, 'error', 6000);
});
