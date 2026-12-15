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
import { queueEngine, imageComfyClient, syncClientUrls, formatQueueStageText, formatQueueTaskTitle } from './queue-engine.js';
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
import { applyDocumentLanguage, t } from './i18n.js';
import { renderLanguageView } from './views/language-view.js';

import { renderStudioView } from './views/studio-view.js';
import { installTrustDialogs } from './views/trust-dialog.js';
import { trackGeneration } from './views/generation-status.js';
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
    { id: 'storyboard', get label() { return t('分镜对话', 'Storyboard'); }, ico: 'bookOpen', group: 'create', fullbleed: true, render: renderStoryboardView },
    { id: 'studio', get label() { return t('生成', 'Generate'); }, ico: 'aperture', group: 'create', render: renderStudioView },
    { id: 'director', get label() { return t('局部精修', 'Refine'); }, ico: 'crosshair', group: 'create', fullbleed: true, render: renderDirectorView },
    { id: 'video', get label() { return t('视频', 'Video'); }, ico: 'film', group: 'create', render: renderVideoView },
    { id: 'tela', get label() { return t('Tela 视频画布', 'Tela Canvas'); }, ico: 'clapper', group: 'create', render: renderTelaView },
    { id: 'workshop', get label() { return t('节点工坊', 'Node Workshop'); }, ico: 'cpu', group: 'create', fullbleed: true, render: renderWorkshopView },
    { id: 'gallery', get label() { return t('素材库', 'Gallery'); }, ico: 'images', group: 'create', render: renderGalleryView },
    { id: 'workflow', get label() { return t('工作流', 'Workflows'); }, ico: 'workflow', group: 'config', render: renderWorkflowView },
    { id: 'prompts', get label() { return t('提示词', 'Prompts'); }, ico: 'type', group: 'config', render: renderPromptsView },
    { id: 'refimages', get label() { return t('角色参考', 'References'); }, ico: 'users', group: 'config', render: renderRefImagesView },
    { id: 'engines', get label() { return t('连接', 'Connections'); }, ico: 'plug', group: 'config', render: renderEnginesView },
    { id: 'language', get label() { return t('语言', 'Language'); }, ico: 'globe', group: 'config', render: renderLanguageView },
];

// 手机底部导航：最常用的四个页面直达，其余收进「更多」面板
const TABBAR_VIEWS = ['storyboard', 'studio', 'video', 'gallery'];
const SHORT_LABELS = {
    get storyboard() { return t('分镜', 'Shots'); },
    get studio() { return t('生成', 'Create'); },
    get video() { return t('视频', 'Video'); },
    get gallery() { return t('素材', 'Gallery'); },
    get director() { return t('精修', 'Refine'); },
    tela: 'Tela',
    get workshop() { return t('工坊', 'Nodes'); },
    get workflow() { return t('工作流', 'Flows'); },
    get prompts() { return t('提示词', 'Prompts'); },
    get refimages() { return t('角色', 'Refs'); },
    get engines() { return t('连接', 'Connect'); },
    get language() { return t('语言', 'Language'); },
};
const MORE_GROUPS = [
    { get label() { return t('创作', 'Create'); }, ids: ['director', 'tela', 'workshop'] },
    { get label() { return t('设置', 'Settings'); }, ids: ['workflow', 'prompts', 'refimages', 'engines', 'language'] },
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
                showToast(t(`已载入生图工作流：${filename}（识别 ${res.analysis.textSlots.length} 个文本框）`, t.format`Loaded image workflow: ${filename} (${res.analysis.textSlots.length} text fields detected)`), 'success');
                ctx.navigate('workflow');
            },
            onLoadVideoWorkflow: async (wf, filename) => {
                const res = await applyWorkflowToStore('video', wf, { sourceLabel: filename || '透视镜视频流' });
                showToast(t(`已载入图生视频工作流：${filename}（识别 ${res.analysis.textSlots.length} 个文本框）`, t.format`Loaded image-to-video workflow: ${filename} (${res.analysis.textSlots.length} text fields detected)`), 'success');
                ctx.navigate('video');
            },
            onUsePrompt: (pos, neg) => {
                store.updateConfig(c => {
                    c.studioDraft.prompt = pos || '';
                    if (neg) c.novelai.negativePrompt = neg;
                });
                showToast(t('提示词已填进「生成」页', 'Prompt added to Generate'), 'success');
                ctx.navigate('studio');
            },
            onUseAsDirectorBase: async (file, previewUrl) => {
                await loadImageIntoDirectorBase(previewUrl, file.name);
                showToast(t(`已把 ${file.name} 送进「局部精修」`, t.format`Sent ${file.name} to Refine`), 'success');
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
                showToast(t(`已设为图生视频首帧 (${info.naturalWidth}×${info.naturalHeight})`, t.format`Set as the first video frame (${info.naturalWidth}×${info.naturalHeight})`), 'success');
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
                throw new Error(t('该文件中未检测到 ComfyUI 工作流数据', 'No ComfyUI workflow data found in this file'));
            }
            const res = await applyWorkflowToStore(target, info.workflow, { sourceLabel: info.filename });
            showToast(
                t(`已导入${target === 'video' ? '视频' : '生图'}工作流：${info.filename}（${res.analysis.textSlots.length} 文本框${res.objectInfoSynced ? ' · 已同步节点定义' : ' · 离线解析'}）`, t.format`Imported ${target === 'video' ? 'video' : 'image'} workflow: ${info.filename} (${res.analysis.textSlots.length} text fields${res.objectInfoSynced ? ' · Node definitions synced' : ' · Parsed offline'})`),
                'success',
            );
        } catch (err) {
            showToast(err?.message || t('导入工作流失败', 'Workflow import failed'), 'error', 5000);
        }
    },

    async importPresetBundleObject(rawJson) {
        const parsed = parseWorkflowPresetBundle(rawJson);
        if (!parsed.ok) {
            showToast(parsed.error || t('预设包格式无效', 'Invalid preset format'), 'error');
            return;
        }
        const { name, preset } = parsed;
        if (isVideoOnlyWorkflow(preset.workflowApiPrompt, preset.workflowNodeSchemas)) {
            showToast(t('该预设包含视频工作流，请在「视频」页载入工作流', 'This preset contains a video workflow. Use the Video page to load it.'), 'warn', 5000);
            return;
        }
        store.updateConfig(c => {
            c.presets[name] = preset;
        }, { immediate: true });
        ctx.applyWorkflowPreset(name);
        showToast(t(`已成功导入 STLP 通用预设包「${name}」`, t.format`Imported STLP preset “${name}”`), 'success');
    },

    saveCurrentAsWorkflowPreset(name) {
        const c = store.config;
        if (!c.workflowApiPrompt) return showToast(t('当前尚未载入工作流', 'No workflow loaded'), 'warn');
        if (isVideoOnlyWorkflow(c.workflowApiPrompt, c.workflowNodeSchemas)) {
            return showToast(t('当前是视频工作流，请先载入生图工作流', 'The current workflow is for video. Load an image workflow first.'), 'warn');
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
        showToast(t(`工作流预设「${name}」已保存`, t.format`Workflow preset “${name}” saved`), 'success');
    },

    applyWorkflowPreset(name) {
        const preset = store.config.presets?.[name];
        if (!preset) return;
        if (isVideoOnlyWorkflow(preset.workflowApiPrompt, preset.workflowNodeSchemas)) {
            return showToast(t('该预设包含视频工作流，请在「视频」页载入工作流', 'This preset contains a video workflow. Use the Video page to load it.'), 'warn', 5000);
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
        showToast(t(`已切换工作流预设「${name}」`, t.format`Switched to workflow preset “${name}”`), 'success');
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
        showToast(t(`已套用${isVideo ? '视频' : '图片'}提示词套装「${name}」`, t.format`Applied ${isVideo ? 'video' : 'image'} prompt preset “${name}”`), 'success');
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
            showToast(t('已送进「局部精修」，可以直接打图钉或框选要改的地方', 'Sent to Refine. Use pins or boxes to mark the areas to edit.'), 'success');
            ctx.navigate('director');
        } catch (err) {
            showToast(t(`送去局部精修失败：${err?.message || err}`, t.format`Could not send to Refine: ${err?.message || err}`), 'error');
        }
    },

    async sendItemToVideo(item, opts = {}) {
        if (!item?.url || item.mediaType === 'video') return;
        const workspaceId = store.auth.user?.userId;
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
        if (workspaceId !== store.auth.user?.userId) return;
        store.videoStageSource = {
            url: item.url,
            blob: null,
            width: w,
            height: h,
            itemId: item.id,
            label: item.filename || '图库作品',
        };
        if (!opts.staySilent) {
            showToast(t(`已送入图生视频工坊 (${w}×${h})，自动按 32 倍数计算分辨率`, t.format`Sent to Video (${w}×${h}); output size aligns to multiples of 32.`), 'success');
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
        showToast(t(`已复刻作品提示词、尺寸与种子 (${item.seed ?? '随机'})`, t.format`Reused prompt, size and seed (${item.seed ?? 'random'})`), 'success');
        ctx.navigate('studio');
    },

    async toggleFavorite(item) {
        if (!item?.id) return;
        try {
            const res = await studioApi.patchMedia(item.id, { favorite: !item.favorite });
            item.favorite = res.item.favorite;
            store.emit('gallery');
            showToast(item.favorite ? t('已加入收藏', 'Added to favorites') : t('已取消收藏', 'Removed from favorites'), 'info', 1600);
        } catch (err) {
            showToast(err?.message || t('操作失败', 'Operation failed'), 'error');
        }
    },

    async uploadGalleryItemAsRef(item) {
        if (!item?.url) return;
        syncClientUrls();
        try {
            showToast(t('正在上传成品至 ComfyUI 参考图目录...', 'Uploading output to the ComfyUI reference image folder...'), 'info');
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
            showToast(t(`已上传至 ${comfyPath} 并建立 Picture ${nextNum} 规则`, t.format`Uploaded to ${comfyPath} and created the Picture ${nextNum} rule`), 'success');
        } catch (err) {
            showToast(t(`上传参考图失败：${err?.message || err}`, t.format`Reference upload failed: ${err?.message || err}`), 'error', 5000);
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
    const toggle = document.getElementById('qin_sidebar_toggle');
    if (toggle) {
        toggle.title = toggle.getAttribute('aria-pressed') === 'true' ? t('展开侧栏', 'Expand sidebar') : t('收起侧栏', 'Collapse sidebar');
        toggle.setAttribute('aria-label', toggle.title);
    }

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
        <div class="qin-nav-group-label">${t('创作', 'Create')}</div>
        ${createViews.map(itemHtml).join('')}
        <div class="qin-nav-group-label" style="margin-top:8px;">${t('设置', 'Settings')}</div>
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
        }).join('')}${tab('data-tab-more aria-haspopup="dialog" aria-expanded="false"', 'grid', t('更多', 'More'))}`;
    }
    const active = store.activeView;
    const inMore = !TABBAR_VIEWS.includes(active);
    for (const tab of bar.querySelectorAll('[data-tab]')) {
        const on = tab.dataset.tab === active;
        tab.querySelector('.qin-tab-label').textContent = SHORT_LABELS[tab.dataset.tab];
        tab.classList.toggle('is-active', on);
        if (on) tab.setAttribute('aria-current', 'page');
        else tab.removeAttribute('aria-current');
    }
    // 当前页在「更多」里时，第五格显示它的名字，一眼知道自己在哪
    const more = bar.querySelector('[data-tab-more]');
    const label = inMore ? SHORT_LABELS[active] || t('更多', 'More') : t('更多', 'More');
    more.classList.toggle('is-active', inMore);
    if (inMore) more.setAttribute('aria-current', 'page');
    else more.removeAttribute('aria-current');
    more.querySelector('.qin-tab-label').textContent = label;
    more.setAttribute('aria-label', inMore ? t(`更多页面，当前：${VIEWS.find(v => v.id === active)?.label || label}`, t.format`More pages, current: ${VIEWS.find(v => v.id === active)?.label || label}`) : t('更多页面', 'More pages'));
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
        <section class="qin-more-sheet" role="dialog" aria-modal="true" aria-label="${t('更多页面', 'More pages')}">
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
        toggle.title = collapsed ? t('展开侧栏', 'Expand sidebar') : t('收起侧栏', 'Collapse sidebar');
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
        showToast(t('新增两套招牌主题「暗房极光」「白瓷晨雾」：流动光斑 + 磨砂玻璃。', 'Two new signature themes: Darkroom Aurora and Porcelain Mist, with flowing light and frosted glass.'), 'info', 9000, {
            action: { label: t('去看看', 'Explore'), run: () => ctx.openThemeStudio() },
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
    const queueLabel = runningCount > 1 ? t(`并发渲染中 ${runningCount} 项`, t.format`${runningCount} rendering`)
        : runningCount === 1 ? `${t('渲染中', 'Rendering')} <span class="qin-num-slot" data-topbar-percent></span>`
        : snap.paused ? t('已暂停', 'Paused') : t('任务队列', 'Queue');
    const imgStat = store.comfyStats.image || {};
    const isDark = getActiveThemeProfile().baseMode === 'dark';

    let gpuLabel = t('ComfyUI 离线', 'ComfyUI offline');
    let dotCls = 'is-off';
    if (cfg.imageEngine === 'cloud_api') {
        const cp = store.getActiveCloudImageProfile();
        gpuLabel = `${t('云端 API', 'Cloud API')} · ${cp?.model || t('未配模型', 'No model')}`;
        dotCls = 'is-accent';
    } else if (cfg.imageEngine === 'novelai') {
        gpuLabel = `NovelAI · ${(cfg.novelai?.model || 'V5').replace('nai-diffusion-', 'V')}`;
        dotCls = 'is-accent';
    } else if (imgStat.ok) {
        const dev = imgStat.device;
        const used = dev ? Math.max(0, dev.vramTotal - dev.vramFree) : 0;
        const vramText = dev && dev.vramTotal > 0 ? ` · ${formatBytes(used)}/${formatBytes(dev.vramTotal)}` : '';
        gpuLabel = `${t('ComfyUI 在线', 'ComfyUI online')}${vramText}`;
        dotCls = 'is-on';
    }

    const markup = `
        <div class="qin-queue-pill ${snap.activeCount > 0 ? 'is-busy' : ''}">
            <button type="button" class="qin-queue-main" id="top_queue_open">
                ${icon('list', 13)}
                <span>${queueLabel}</span>
                ${snap.activeCount > 0 ? `<span class="qin-badge is-accent">${snap.activeCount}</span>` : ''}
            </button>
            <button type="button" class="qin-queue-mini-btn" id="top_queue_pause" title="${snap.paused ? t('恢复队列', 'Resume queue') : t('暂停队列', 'Pause queue')}">${icon(snap.paused ? 'play' : 'pause', 12)}</button>
            ${snap.tasks.some(task => queueEngine.canCancelTask(task)) ? `<button type="button" class="qin-queue-mini-btn is-danger" id="top_queue_stop_all" title="${t('停止可取消的任务', 'Stop cancellable tasks')}">${icon('square', 11)}</button>` : ''}
        </div>

        <div class="qin-topbar-actions" id="qin_topbar_actions" role="group" aria-label="${t('工作室工具', 'Studio tools')}">
            <button type="button" class="qin-status-pill" id="top_gpu_pill" title="${cfg.imageEngine === 'cloud_api' || cfg.imageEngine === 'novelai' ? t('打开生图引擎设置', 'Open image engine settings') : t('刷新 ComfyUI 状态', 'Refresh ComfyUI status')}">
                <span class="qin-dot ${dotCls}"></span>
                <span>${escapeHtml(gpuLabel)}</span>
            </button>
            <button type="button" class="qin-btn qin-btn-sm" id="top_inspector_btn" title="${t('拖入 PNG 或 JSON 透视工作流', 'Drop a PNG or JSON to inspect a workflow')}">${icon('scan', 14)} ${t('透视镜', 'Inspector')}</button>
            <button type="button" class="qin-icon-btn" id="top_onboarding_btn" title="${t('新手引导：几分钟上手的最短路线', 'Quick start guide')}">
                ${icon('sparkles', 15)}<span class="qin-mobile-action-label">${t('新手引导', 'Quick start')}</span>
            </button>
            <button type="button" class="qin-status-pill" id="top_account_btn" title="${t('管理本地/多端隔离账号与安全模式', 'Manage accounts and access mode')}">
                ${icon(store.auth.system?.authMode === 'multi_account' ? 'shield' : 'user', 13)}
                <span>${escapeHtml(store.auth.user?.displayName || t('本地账号', 'Local account'))}</span>
            </button>
            <button type="button" class="qin-icon-btn" id="top_theme_studio_btn" title="${t('外观与主题', 'Appearance and themes')}">
                ${icon('palette', 15)}<span class="qin-mobile-action-label">${t('外观与主题', 'Appearance and themes')}</span>
            </button>
            <button type="button" class="qin-icon-btn" id="top_theme_btn" title="${isDark ? t('快速切换至浅色主题', 'Switch to light theme') : t('快速切换至暗夜主题', 'Switch to dark theme')}">
                ${icon(isDark ? 'sun' : 'moon', 15)}<span class="qin-mobile-action-label">${isDark ? t('切换至浅色', 'Light theme') : t('切换至深色', 'Dark theme')}</span>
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
        showToast(t('正在刷新 ComfyUI 节点心跳...', 'Refreshing ComfyUI status...'), 'info', 1400);
        await store.refreshComfyStats();
    });

    bar.querySelector('#top_queue_open')?.addEventListener('click', () => {
        queueDrawerOpen = !queueDrawerOpen;
        renderQueueDrawer();
    });

    bar.querySelector('#top_queue_pause')?.addEventListener('click', () => {
        queueEngine.togglePause();
        showToast(queueEngine.paused ? t('已全局暂停任务队列', 'Queue paused') : t('已恢复任务队列执行', 'Queue resumed'), 'info');
    });

    bar.querySelector('#top_queue_stop_all')?.addEventListener('click', () => {
        queueEngine.cancelAll();
        showToast(t('已向可取消的任务发送停止指令', 'Stop requested for cancellable tasks'), 'warn');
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
        const stageText = formatQueueStageText(task);
        if (stage && stage.textContent !== stageText) stage.textContent = stageText;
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
                <h3>${t('任务队列', 'Task queue')}</h3>
                <span class="qin-meta-dim">${t('活跃', 'Active')} ${snap.activeCount} / ${t('历史', 'History')} ${snap.tasks.length}</span>
            </div>
            <div class="qin-btn-group" style="flex-wrap:nowrap;flex-shrink:0;">
                <button type="button" class="qin-btn-xs" id="qd_pause">${icon(snap.paused ? 'play' : 'pause', 11)} ${snap.paused ? t('恢复', 'Resume') : t('暂停', 'Pause')}</button>
                <button type="button" class="qin-btn-xs is-danger" id="qd_stop_all">${icon('square', 11)} ${t('全停', 'Stop all')}</button>
                <button type="button" class="qin-btn-xs" id="qd_clear">${t('清历史', 'Clear history')}</button>
                <button type="button" class="qin-icon-btn" id="qd_close" title="${t('关闭', 'Close')}">${icon('x', 14)}</button>
            </div>
        </div>
        <div class="qin-drawer-body">
            ${snap.tasks.length > 0
            ? snap.tasks
                .map(task => {
                    const statusMap = {
                        running: [t('渲染中', 'Rendering'), 'is-accent'],
                        queued: [t('排队中', 'Queued'), ''],
                        done: [t('已完成', 'Completed'), 'is-ok'],
                        error: [t('失败', 'Failed'), 'is-danger'],
                        cancelled: [t('已取消', 'Cancelled'), ''],
                    };
                    const [sLabel, sCls] = statusMap[task.status] || [task.status, ''];
                    return `
                                <div class="qin-q-card is-${task.status}" data-live-task="${escapeHtml(task.id)}">
                                    <div class="qin-q-card-top">
                                        <div class="qin-inline-row" style="gap:6px;">
                                            <span class="qin-badge ${sCls}">${sLabel}</span>
                                            <strong style="font-size:12.5px;">${escapeHtml(formatQueueTaskTitle(task))}</strong>
                                        </div>
                                        <span class="qin-meta-dim">${formatTimeAgo(task.createdAt)}</span>
                                    </div>
                                    <div class="qin-q-prompt">${escapeHtml(task.prompt || t('（默认提示词）', '(Default prompt)'))}</div>
                                    <div class="qin-q-stage" data-live-stage>${escapeHtml(formatQueueStageText(task))}</div>
                                    ${task.status === 'running'
                            ? `<div class="qin-progress-track" style="margin-top:6px;"><div class="qin-progress-fill" style="width:${Math.max(4, task.progress)}%"></div></div>`
                            : ''
                        }
                                    ${task.errorDetails
                            ? `<details class="qin-error-details" data-error-key="queue:${escapeHtml(task.id)}"><summary>${t('查看错误详情', 'View error details')}</summary><pre>${escapeHtml(task.errorDetails)}</pre></details>`
                            : ''
                        }
                                    <div class="qin-q-acts">
                                        ${queueEngine.canCancelTask(task)
                            ? `<button type="button" class="qin-btn-xs is-danger" data-q-cancel="${escapeHtml(task.id)}">${icon('square', 11)} ${t('停止', 'Stop')}</button>`
                            : ''
                        }
                                        ${(task.status === 'error' || task.status === 'cancelled') && !task.telaSubmissionUnknown
                            ? `<button type="button" class="qin-btn-xs qin-btn-accent" data-q-retry="${escapeHtml(task.id)}">${icon(task.remoteTaskId || task.telaJobId ? 'download' : 'refresh', 11)} ${task.remoteTaskId || task.telaJobId ? t('取回成品', 'Retrieve result') : t('重试', 'Retry')}</button>`
                            : ''
                        }
                                    </div>
                                </div>
                              `;
                })
                .join('')
            : `<div class="qin-empty-mini" style="margin-top:32px;">${t('队列为空', 'Queue is empty')}</div>`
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
        if (retryBtn) {
            const retried = queueEngine.retryTask(retryBtn.dataset.qRetry);
            if (Array.isArray(retried) && retried[0]?.sourceTag === 'studio') trackGeneration(store.config, retried);
            return;
        }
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
    renderShellLanguage();
    applyActiveTheme();
    renderSidebar();
    renderTabbar();
    renderTopbar();
    renderActiveView();
    renderQueueDrawer();
}

function renderShellLanguage() {
    applyDocumentLanguage();
    document.querySelector('.qin-brand-title').textContent = t('Qin 图视工作室', 'Qin Vision Studio');
    document.getElementById('qin_sidebar_nav').setAttribute('aria-label', t('主导航', 'Main navigation'));
    document.getElementById('qin_tabbar').setAttribute('aria-label', t('底部导航', 'Bottom navigation'));
    document.getElementById('qin_queue_drawer').setAttribute('aria-label', t('任务队列', 'Task queue'));
    const tools = document.getElementById('qin_mobile_tools');
    tools.title = t('工具', 'Tools');
    const label = tools.querySelector('.qin-sr-only');
    if (label) label.textContent = tools.title;
    const loading = document.querySelector('.qin-loading-boot');
    if (loading) loading.textContent = t('加载中…', 'Loading…');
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
        if (topics.includes('language')) renderShellLanguage();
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
    installTrustDialogs();
    window.addEventListener('studio-origin-trusted', ({ detail }) => {
        for (const task of queueEngine.getSnapshot().tasks) {
            if (task.blockedOrigin === detail) task.originTrusted = true;
        }
        if (store.activeView === 'studio') scheduleRender('queue');
    });
    renderShellLanguage();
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
    toolsToggle.innerHTML = `${icon('sliders', 18)}<span class="qin-sr-only">${t('工具', 'Tools')}</span>`;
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
            showToast(t('已把剪贴板图片设为局部精修的底图', 'Clipboard image set as the Refine base image'), 'success');
        };
        reader.readAsDataURL(file);
    });

    document.addEventListener('dragover', e => {
        if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
    });
    document.addEventListener('drop', async e => {
        if (e.target.closest('.qin-dropzone, .qin-video-inputs, .qin-dir-canvas-wrap, .qin-wk-viewport, .qin-agent-panel')) return;
        const file = e.dataTransfer?.files?.[0];
        if (!file) return;
        if (/\.(json|png)$/i.test(file.name)) {
            e.preventDefault();
            if (file.name.toLowerCase().endsWith('.json')) {
                await ctx.importWorkflowFile(file, store.activeView === 'video' ? 'video' : 'image');
            } else {
                ctx.openInspector();
                showToast(t('请将 PNG 原图拖入透视镜框中预览或导入', 'Drop the original PNG into Inspector to preview or import it'), 'info');
            }
        }
    });

    store.subscribe(topic => scheduleRender(topic));
    queueEngine.subscribe((_snapshot, change) => scheduleRender(change === 'progress' ? 'queue_progress' : 'queue'));

    const authed = await store.init();
    if (location.pathname === '/tela' || location.pathname === '/tela/') store.activeView = 'tela';
    if (new URLSearchParams(location.search).has('agentAction')) store.activeView = 'workshop';
    if (!authed) {
        // 这台设备第一次打开：先套上默认招牌主题再出登录页，免得登录页出来后再变一次色
        if (!hadCachedProfile) applyActiveTheme();
        renderAuthGateOverlay(async () => {
            await store.init();
            if (new URLSearchParams(location.search).has('agentAction')) store.activeView = 'workshop';
            syncClientUrls();
            renderApp();
            maybeShowOnboarding(ctx);
            maybeAnnounceSignatureThemes();
            store.refreshComfyStats({ background: true }).catch(() => { });
        });
        return;
    }
    syncClientUrls();
    renderApp();
    maybeShowOnboarding(ctx);
    maybeAnnounceSignatureThemes();

    store.refreshComfyStats({ background: true }).catch(() => { });
}

bootstrap().catch(err => {
    console.error('[Qin图视工作室 启动异常]', err);
    showToast(t(`初始化异常：${err?.message || err}`, t.format`Initialization failed: ${err?.message || err}`), 'error', 6000);
});
