import { getLanguage, t as tr } from '../i18n.js';
/**
 * 视图：节点工坊（ComfyUI 可视化节点画布 + 实时 AI 工作流伙伴）
 * - 直接读取本地 / 云端 ComfyUI 的 /object_info，新建画布、搜索添加任意已安装节点、拖线连接、编辑参数
 * - 提交前静态校验（未安装节点 / 缺必填 / 类型不匹配 / 下拉值不存在），运行报错后节点红框定位
 * - 右侧 AI 伙伴可读取画布、查节点、改连线、运行并自查，修改实时显示在画布上
 * - 运行产出全部下载保存到本地素材库；工作流保存在本地工作流库（含历史版本），每次运行都有快照可回溯
 */

import { store } from '../state.js';
import { studioApi } from '../api.js';
import { escapeHtml, downloadTextFile, formatTimeAgo, inspectDroppedFile, readFileAsDataUrl } from '../canvas-utils.js';
import { icon } from '../icons.js';
import { showToast, openLightbox, bindDatalistDropdown } from '../ui-kit.js';
import { createAgentChat } from '../agent-chat.js';
import { bindAgentPanelResize, labelAgentPanelSeparator, renderAgentPanelSeparator } from '../agent-panel-resize.js';
import { dismissElement, enableSheetDrag, prefersReducedMotion } from '../motion.js';
import { getNodeSpec, applyGraphOps, autoLayout, isLinkValue, cloneGraph, nextNodeId, defaultInputsFor } from '../core/graph-ops.js';
import { validateGraph } from '../core/workflow-validate.js';
import { ensureApiWorkflow, convertApiWorkflowToUi } from '../core/workflow-converter.js';
import { applyWorkflowToStore } from '../workflow-helpers.js';
import { openMediaPicker } from '../media-picker.js';
import { ComfyClient } from '../core/comfy-client.js';
import { comfyMediaFieldKind, uploadComfyMediaInput } from '../core/comfy-video-media.js';
import { telaWorkspaceMediaPath } from '../core/tela-client.js';
import { openMaskEditor } from '../mask-editor.js';

const LS_DRAFT = 'qin_workshop_draft_v1';
const LS_PANELS = 'qin_workshop_panels_v1';
const NODE_W = 270;
const MAX_NODE_IMAGE_BYTES = 64 * 1024 * 1024;
// 留出代理请求的 multipart 边界和字段开销。
const MAX_NODE_VIDEO_BYTES = 250 * 1024 * 1024;
// 长按画布空白处多久弹出节点搜索；手指移动超过这个距离就算拖动而不是点按
const LONG_PRESS_MS = 520;
const TAP_SLOP_TOUCH = 8;
const TAP_SLOP_MOUSE = 3;
// ≤900px：两侧面板变成盖在画布上的抽屉；≤640px：抽屉改成底部面板
const overlayQuery = matchMedia('(max-width: 900px)');
const phoneQuery = matchMedia('(max-width: 640px)');
const WILDCARD_TYPES = new Set(['*', 'ANY', 'any', '']);
const TYPE_COLORS = {
    MODEL: '#a78bfa',
    CLIP: '#facc15',
    VAE: '#f87171',
    CONDITIONING: '#fb923c',
    LATENT: '#f472b6',
    IMAGE: '#60a5fa',
    MASK: '#4ade80',
    CONTROL_NET: '#2dd4bf',
    CLIP_VISION: '#fde68a',
    CLIP_VISION_OUTPUT: '#fcd34d',
    STYLE_MODEL: '#c4b5fd',
    UPSCALE_MODEL: '#93c5fd',
    NOISE: '#e5e7eb',
    GUIDER: '#fdba74',
    SAMPLER: '#d8b4fe',
    SIGMAS: '#a5b4fc',
    VIDEO: '#38bdf8',
    AUDIO: '#86efac',
};

const wk = {
    graph: {},
    layout: {},
    name: '未命名工作流',
    workflowId: '',
    pan: { x: 40, y: 40 },
    zoom: 0.8,
    selected: '',
    objectInfo: null,
    objectInfoUrl: '',
    objectInfoLoading: false,
    objectInfoError: '',
    issues: [],
    runIssues: [],
    running: false,
    runAbort: null,
    runNode: '',
    runProgress: null,
    cachedNodes: new Set(),
    lastRunError: '',
    lastTraceback: '',
    outputs: [],
    leftTab: 'nodes',
    nodeQuery: '',
    comfyUrl: '',
    history: [],
    future: [],
    runs: [],
    workflows: [],
    revisionsFor: '',
    revisions: [],
    palette: null,
    restored: false,
    saveTimer: null,
    // 手机上底部问题栏默认收起，把高度留给画布
    statusOpen: !phoneQuery.matches,
    // 宽屏下两侧面板是否展开（记住用户的选择）；窄屏下同一时间只开一个抽屉
    panels: readPanels(),
    sheet: '',
    // 点选接线：先点输出口，再点目标输入口
    linking: null,
    menuOpen: '',
    // 当前单指交互（平移 / 拖节点 / 拖线）的取消函数：第二根手指按下时用来打断它，改为双指缩放
    interaction: null,
    pointerType: 'mouse',
    paletteGuardUntil: 0,
    paletteClosedAt: 0,
    clickGuardUntil: 0,
    nodeMediaUploads: new Set(),
    nodeMaskDrafts: new Map(),
};

const touches = new Map();
let pinch = null;
let globalsBound = false;

let workshopChat = null;
let ctxRef = null;

// ---------------------------------------------------------------- 工具函数
function wireColor(type) {
    return TYPE_COLORS[String(type || '').split(',')[0]] || '#9ca3af';
}

function isTyping() {
    const t = document.activeElement?.tagName;
    return t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT' || document.activeElement?.isContentEditable;
}

function currentComfyUrl() {
    return wk.comfyUrl || store.getAgentComfyUrl();
}

function comfyUrlOptions() {
    const list = [];
    const push = (url, label) => {
        const u = String(url || '').trim();
        if (u && !list.some(x => x.url === u)) list.push({ url: u, label });
    };
    push(store.config.comfyUrl, tr('生图端', "Image endpoint"));
    push(store.getEffectiveVideoComfyUrl(), tr('视频端', "Video endpoint"));
    push(store.getEffectiveDirectorComfyUrl(), tr('精修端', "Refine endpoint"));
    for (const ep of store.config.endpoints || []) push(ep.url, ep.name);
    if (store.config.agent?.customComfyUrl) push(store.config.agent.customComfyUrl, tr('自定义', "Custom"));
    if (wk.comfyUrl) push(wk.comfyUrl, tr('当前', "Current"));
    return list;
}

function pushHistory() {
    wk.history.push(JSON.stringify({ graph: wk.graph, layout: wk.layout }));
    if (wk.history.length > 60) wk.history.shift();
    wk.future = [];
}

function undo() {
    const prev = wk.history.pop();
    if (!prev) return;
    wk.future.push(JSON.stringify({ graph: wk.graph, layout: wk.layout }));
    const s = JSON.parse(prev);
    wk.graph = s.graph;
    wk.layout = s.layout;
    afterGraphChange({ skipHistory: true });
}

function redo() {
    const next = wk.future.pop();
    if (!next) return;
    wk.history.push(JSON.stringify({ graph: wk.graph, layout: wk.layout }));
    const s = JSON.parse(next);
    wk.graph = s.graph;
    wk.layout = s.layout;
    afterGraphChange({ skipHistory: true });
}

function validateNow() {
    wk.issues = validateGraph(wk.graph, wk.objectInfo || {});
}

function scheduleSave() {
    clearTimeout(wk.saveTimer);
    wk.saveTimer = setTimeout(() => {
        try {
            localStorage.setItem(LS_DRAFT, JSON.stringify({ graph: wk.graph, layout: wk.layout, name: wk.name, workflowId: wk.workflowId, comfyUrl: wk.comfyUrl }));
        } catch {
            // 存储满时忽略
        }
        const sid = workshopChat?.session?.id;
        if (sid) studioApi.agentPatchSession(sid, { graph: wk.graph, layout: wk.layout, workflowId: wk.workflowId, comfyUrl: currentComfyUrl() }).catch(() => {});
    }, 900);
}

function afterGraphChange({ skipHistory = true, relayout = false } = {}) {
    if (relayout) wk.layout = autoLayout(wk.graph, wk.layout);
    for (const id of Object.keys(wk.layout)) if (!wk.graph[id]) delete wk.layout[id];
    wk.layout = autoLayout(wk.graph, wk.layout);
    validateNow();
    renderCanvas();
    renderStatus();
    scheduleSave();
    void skipHistory;
}

function loadGraph(graph, { name, workflowId, layout, keepName = false } = {}) {
    pushHistory();
    wk.graph = cloneGraph(graph || {});
    wk.layout = layout && Object.keys(layout).length ? { ...layout } : {};
    wk.layout = autoLayout(wk.graph, wk.layout);
    if (!keepName) wk.name = name || wk.name;
    if (workflowId !== undefined) wk.workflowId = workflowId;
    wk.runIssues = [];
    wk.lastRunError = '';
    wk.selected = '';
    validateNow();
    renderShellParts();
    fitView();
    scheduleSave();
}

async function ensureObjectInfo(force = false) {
    const url = currentComfyUrl();
    if (!force && wk.objectInfo && wk.objectInfoUrl === url) return wk.objectInfo;
    if (wk.objectInfoLoading) return wk.objectInfo;
    wk.objectInfoLoading = true;
    wk.objectInfoError = '';
    renderStatus();
    try {
        const res = await studioApi.comfyObjectInfo(url, force);
        wk.objectInfo = res.objectInfo || {};
        wk.objectInfoUrl = url;
    } catch (err) {
        wk.objectInfoError = err?.message || String(err);
        if (wk.objectInfoUrl !== url) wk.objectInfo = null;
    } finally {
        wk.objectInfoLoading = false;
        validateNow();
        renderShellParts();
    }
    return wk.objectInfo;
}

function searchNodeTypes(query, limit = 60) {
    const info = wk.objectInfo || {};
    const tokens = String(query || '').toLowerCase().split(/[\s,，]+/).filter(Boolean);
    const out = [];
    for (const [cls, def] of Object.entries(info)) {
        const name = cls.toLowerCase();
        const disp = String(def?.display_name || '').toLowerCase();
        const cat = String(def?.category || '').toLowerCase();
        let score = tokens.length ? 0 : 1;
        for (const t of tokens) {
            if (name === t || disp === t) score += 20;
            if (name.includes(t)) score += 6;
            if (disp.includes(t)) score += 6;
            if (cat.includes(t)) score += 2;
        }
        if (tokens.length && tokens.some(t => !name.includes(t) && !disp.includes(t) && !cat.includes(t))) score = 0;
        if (score > 0) out.push({ cls, def, score });
    }
    out.sort((a, b) => b.score - a.score || a.cls.localeCompare(b.cls));
    return out.slice(0, limit);
}

function outputsOf(id) {
    const node = wk.graph[id];
    const spec = node ? getNodeSpec(wk.objectInfo || {}, node.class_type) : null;
    if (spec) return spec.outputs;
    // 未知节点：根据下游连线推断输出槽位数量
    let max = -1;
    for (const n of Object.values(wk.graph)) {
        for (const v of Object.values(n.inputs || {})) if (isLinkValue(v) && String(v[0]) === id) max = Math.max(max, v[1]);
    }
    return Array.from({ length: max + 1 }, (_, i) => ({ name: `out${i}`, type: '*' }));
}

function nodeIssues(id) {
    return [...wk.issues, ...wk.runIssues].filter(i => String(i.nodeId) === String(id));
}

function coerceWidget(type, raw) {
    if (type === 'INT') return Number.isFinite(Number(raw)) ? Math.round(Number(raw)) : raw;
    if (type === 'FLOAT') return Number.isFinite(Number(raw)) ? Number(raw) : raw;
    return raw;
}

/**
 * 连线类型是否兼容，规则与静态校验一致：任意一端是通配类型、或类型有交集即可；
 * 下拉框（COMBO）输入在校验里放行任何输出。strict 用于参数框所在行：只认真正同类型的输出，
 * 否则接一个 IMAGE 时画布上所有下拉框都会亮起来。
 */
function typesCompatible(outType, inType, { strict = false } = {}) {
    const outs = String(outType ?? '').split(',').map(s => s.trim());
    const ins = String(inType ?? '').split(',').map(s => s.trim());
    if (outs.some(t => WILDCARD_TYPES.has(t)) || ins.some(t => WILDCARD_TYPES.has(t))) return true;
    if (outs.some(t => ins.includes(t))) return true;
    return !strict && ins.includes('COMBO');
}

function rowAccepts(row, outType) {
    return typesCompatible(outType, row?.dataset.inType, { strict: !row?.classList.contains('is-port') });
}

// ---------------------------------------------------------------- 面板布局：宽屏可收起，窄屏变抽屉
function readPanels() {
    try {
        const saved = JSON.parse(localStorage.getItem(LS_PANELS) || 'null');
        return { left: saved?.left !== false, right: saved?.right !== false };
    } catch {
        return { left: true, right: true };
    }
}

function isOverlayLayout() {
    return overlayQuery.matches;
}

function applyPanelState() {
    const shell = document.getElementById('wk_root');
    if (!shell) return;
    const overlay = isOverlayLayout();
    if (!overlay) wk.sheet = '';
    const leftOpen = overlay ? wk.sheet === 'left' : wk.panels.left;
    const rightOpen = overlay ? wk.sheet === 'right' : wk.panels.right;
    shell.classList.toggle('is-left-collapsed', !overlay && !wk.panels.left);
    shell.classList.toggle('is-right-collapsed', !overlay && !wk.panels.right);
    shell.classList.toggle('is-sheet-left', overlay && wk.sheet === 'left');
    shell.classList.toggle('is-sheet-right', overlay && wk.sheet === 'right');
    // 收起 / 藏在屏幕外的面板不接收焦点，Tab 键不会跳进看不见的地方
    const left = document.getElementById('wk_left_panel');
    const right = document.getElementById('wk_right');
    if (left) left.inert = !leftOpen;
    if (right) {
        const reopening = rightOpen && right.inert;
        right.inert = !rightOpen;
        if (reopening) workshopChat?.scrollToLatest();
    }
    for (const btn of shell.querySelectorAll('[data-wk="toggle_left"]')) btn.setAttribute('aria-pressed', String(leftOpen));
    for (const btn of shell.querySelectorAll('[data-wk="toggle_right"]')) btn.setAttribute('aria-pressed', String(rightOpen));
}

function togglePanel(side) {
    closeMenu();
    if (isOverlayLayout()) {
        wk.sheet = wk.sheet === side ? '' : side;
    } else {
        wk.panels[side] = !wk.panels[side];
        try {
            localStorage.setItem(LS_PANELS, JSON.stringify(wk.panels));
        } catch {
            // ignore
        }
    }
    applyPanelState();
}

function closeSheet() {
    if (!wk.sheet) return;
    wk.sheet = '';
    applyPanelState();
}

// 底部面板拖到一半松手关闭：清掉跟手的内联位移，CSS 过渡从手指位置接着滑出去
function dismissSheetFromDrag(panelId) {
    const panel = document.getElementById(panelId);
    if (panel) panel.style.translate = '';
    closeSheet();
}

/** 窄屏下在左侧面板里做完一件事（加节点、打开工作流）就收起抽屉，让人看到画布上的结果 */
function afterOverlayPick(message) {
    if (!isOverlayLayout() || !wk.sheet) return;
    closeSheet();
    if (message) showToast(message, 'success', 2200);
}

function bindGlobalsOnce() {
    if (globalsBound) return;
    globalsBound = true;
    overlayQuery.addEventListener('change', () => {
        closeMenu();
        applyPanelState();
    });
    // 菜单外按下就收起（捕获阶段，先于画布自己的处理）
    document.addEventListener(
        'pointerdown',
        e => {
            if (wk.menuOpen && !e.target.closest(`#wk_menu, [data-wk="${wk.menuOpen}"]`)) closeMenu();
        },
        true,
    );
    window.addEventListener('resize', () => {
        if (wk.menuOpen) closeMenu();
    });
    // 双指缩放：所有触点的移动 / 抬起都在 window 上统一跟踪
    window.addEventListener('pointermove', onTouchMove);
    window.addEventListener('pointerup', onTouchEnd);
    window.addEventListener('pointercancel', onTouchEnd);
}

// ---------------------------------------------------------------- 工具栏菜单
function menuGroups(menu) {
    const cfg = store.config;
    const loadItems = [
        { act: 'load_image_cfg', ico: 'layers', label: tr(`载入当前生图工作流（${cfg.workflowSourceLabel || tr('未载入', "Not loaded")}）`, tr.format`Load current image workflow (${cfg.workflowSourceLabel || tr('未载入', "Not loaded")})`), disabled: !cfg.workflowApiPrompt },
        { act: 'load_video_cfg', ico: 'film', label: tr(`载入当前视频工作流（${cfg.video?.workflowSourceLabel || tr('未载入', "Not loaded")}）`, tr.format`Load current video workflow (${cfg.video?.workflowSourceLabel || tr('未载入', "Not loaded")})`), disabled: !cfg.video?.workflowApiPrompt },
        { act: 'apply_image_cfg', ico: 'aperture', label: tr('把画布应用为「生成」页工作流', "Apply canvas to Generate page") },
        { act: 'apply_video_cfg', ico: 'film', label: tr('把画布应用为「视频」页工作流', "Apply canvas to Video page") },
    ];
    const exportItems = [
        { act: 'export_api', ico: 'download', label: tr('导出 API 格式 JSON', "Export API JSON") },
        { act: 'export_ui', ico: 'download', label: tr('导出 ComfyUI 画布 JSON', "Export ComfyUI canvas JSON") },
    ];
    if (menu === 'from_cfg') return [{ items: loadItems }];
    if (menu === 'export') return [{ items: exportItems }];
    const cur = currentComfyUrl();
    const errCount = wk.issues.filter(i => i.level === 'error').length;
    return [
        {
            items: [
                { act: 'new', ico: 'plus', label: tr('新建画布', "New canvas") },
                { act: 'import', ico: 'upload', label: tr('导入 JSON / PNG', "Import JSON / PNG") },
                { act: 'save', ico: 'save', label: tr('保存到本地库', "Save to local library") },
                { act: 'undo', ico: 'undo', label: tr('撤销', "Undo"), disabled: !wk.history.length },
                { act: 'redo', ico: 'undo', flip: true, label: tr('重做', "Redo"), disabled: !wk.future.length },
                { act: 'layout', ico: 'workflow', label: tr('自动排版', "Auto layout") },
                { act: 'validate', ico: errCount ? 'alert' : 'check', label: errCount ? tr(`校验（${errCount} 个问题）`, tr.format`Validate (${errCount} issues)`) : tr('校验', "Validate"), danger: errCount > 0 },
            ],
        },
        { label: tr('工作流', "Workflow"), items: [...loadItems, ...exportItems] },
        {
            label: tr('ComfyUI 连接', "ComfyUI connection"),
            items: [
                ...comfyUrlOptions().map(u => ({ url: u.url, ico: u.url === cur ? 'check' : 'link', label: u.label, sub: u.url.replace(/^https?:\/\//, ''), checked: u.url === cur })),
                { act: 'custom_url', ico: 'plus', label: tr('其他地址…', "Other address…") },
                { act: 'sync', ico: 'refresh', label: tr('重新读取节点定义', "Refresh node definitions") },
            ],
        },
    ];
}

function menuItemHtml(it) {
    const attrs = it.url
        ? `role="menuitemradio" aria-checked="${Boolean(it.checked)}" data-wk-url="${escapeHtml(it.url)}"`
        : `role="menuitem" data-wk-menu="${it.act}"`;
    const cls = [it.checked ? 'is-checked' : '', it.danger ? 'is-danger' : ''].join(' ').trim();
    return `<button type="button" ${attrs} class="${cls}" ${it.disabled ? 'disabled' : ''}>
        ${icon(it.ico, 16, it.flip ? 'is-flip-x' : '')}
        <span>${escapeHtml(it.label)}${it.sub ? `<br><span class="qin-wk-menu-url">${escapeHtml(it.sub)}</span>` : ''}</span>
    </button>`;
}

function openMenu(menu) {
    closeMenu();
    const shell = document.getElementById('wk_root');
    const trigger = shell?.querySelector(`[data-wk="${menu}"]`);
    if (!trigger) return;
    // 挂在工坊外壳上，菜单与画布可直接比较层叠顺序。
    const pop = document.createElement('div');
    pop.className = 'qin-wk-menu-pop';
    pop.id = 'wk_menu';
    pop.setAttribute('role', 'menu');
    pop.setAttribute('aria-label', trigger.title || trigger.textContent.trim());
    pop.innerHTML = menuGroups(menu)
        .map(
            g => `<div class="qin-wk-menu-group" role="group" ${g.label ? `aria-label="${escapeHtml(g.label)}"` : ''}>
                ${g.label ? `<div class="qin-wk-menu-label" aria-hidden="true">${escapeHtml(g.label)}</div>` : ''}
                ${g.items.map(menuItemHtml).join('')}
            </div>`,
        )
        .join('');
    shell.appendChild(pop);
    const shellRect = shell.getBoundingClientRect();
    const triggerRect = trigger.getBoundingClientRect();
    const toolbarBottom = document.getElementById('wk_toolbar').getBoundingClientRect().bottom;
    const top = toolbarBottom - shellRect.top + 6;
    const left = menu === 'menu' ? triggerRect.right - shellRect.left - pop.offsetWidth : triggerRect.left - shellRect.left;
    pop.style.top = `${top}px`;
    pop.style.left = `${Math.max(0, Math.min(left, shell.clientWidth - pop.offsetWidth))}px`;
    pop.style.maxHeight = `min(70vh, ${Math.max(0, shell.clientHeight - top)}px)`;
    wk.menuOpen = menu;
    trigger.setAttribute('aria-expanded', 'true');
    trigger.setAttribute('aria-controls', pop.id);
    pop.addEventListener('click', e => {
        const urlBtn = e.target.closest('[data-wk-url]');
        const actBtn = e.target.closest('[data-wk-menu]');
        if (!urlBtn && !actBtn) return;
        closeMenu(true);
        if (urlBtn) changeComfyUrl(urlBtn.dataset.wkUrl);
        else onToolbarAction(actBtn.dataset.wkMenu);
    });
    pop.addEventListener('focusout', e => {
        if (wk.menuOpen === menu && e.relatedTarget !== trigger && !pop.contains(e.relatedTarget)) closeMenu();
    });
    const items = [...pop.querySelectorAll('button:not(:disabled)')];
    pop.addEventListener('keydown', e => {
        const index = items.indexOf(e.target);
        const next = {
            ArrowDown: (index + 1) % items.length,
            ArrowUp: (index + items.length - 1) % items.length,
            Home: 0,
            End: items.length - 1,
        }[e.key];
        if (next === undefined) return;
        e.preventDefault();
        items[next]?.focus();
    });
    items[0]?.focus({ preventScroll: true });
}

function closeMenu(restoreFocus = false) {
    if (!wk.menuOpen) return;
    const trigger = document.querySelector(`#wk_toolbar [data-wk="${wk.menuOpen}"]`);
    wk.menuOpen = '';
    trigger?.setAttribute('aria-expanded', 'false');
    trigger?.removeAttribute('aria-controls');
    if (restoreFocus) trigger?.focus({ preventScroll: true });
    const pop = document.getElementById('wk_menu');
    if (!pop) return;
    // 先去掉 id：退场动画期间立刻重新打开，新菜单不会和正在淡出的旧菜单同名
    pop.removeAttribute('id');
    dismissElement(pop, { translate: '0 -4px', scale: 0.97, duration: 150 });
}

function changeComfyUrl(value) {
    let url = value;
    if (url === '__custom') {
        url = (prompt(tr('输入 ComfyUI 地址（本地或云端隧道，如 http://127.0.0.1:8288）', "Enter a ComfyUI URL (local or remote tunnel, e.g. http://127.0.0.1:8288)"), 'http://127.0.0.1:8188') || '').trim();
        if (!url) return renderToolbar();
        store.updateConfig(c => (c.agent.customComfyUrl = url), { topic: 'agent_silent' });
    }
    wk.comfyUrl = url;
    scheduleSave();
    ensureObjectInfo(true);
}

// ---------------------------------------------------------------- 视图入口
export function renderWorkshopView(root, ctx) {
    ctxRef = ctx;
    if (!wk.restored) restoreDraft();
    const chat = getWorkshopChat();
    // 已挂载：全局 store 事件（素材库新增、配置变化等）只局部刷新画布/工具栏，
    // 不重建 AI 对话面板与视口，避免打断拖拽、输入和正在流式输出的对话
    const shell = root.querySelector('#wk_root');
    if (shell) {
        if (shell.dataset.language !== getLanguage()) {
            shell.dataset.language = getLanguage();
            shell.querySelector('#wk_left_panel').setAttribute('aria-label', tr('节点与工作流库', 'Nodes and workflow library'));
            shell.querySelector('#wk_right').setAttribute('aria-label', tr('AI 工作流伙伴', 'AI workflow assistant'));
            labelAgentPanelSeparator(shell);
            const add = shell.querySelector('.qin-wk-fab');
            add.title = tr('添加节点（也可以双击或长按画布空白处）', 'Add node (or double-click/long-press empty canvas)');
            add.querySelector('span').textContent = tr('添加节点', 'Add node');
            shell.querySelector('[data-wk="zoom_out"]').title = tr('缩小', 'Zoom out');
            shell.querySelector('[data-wk="zoom_in"]').title = tr('放大', 'Zoom in');
            shell.querySelector('[data-wk="fit"]').title = tr('适应画布', 'Fit canvas');
            chat.render();
        }
        renderShellParts();
        return;
    }
    // 重新进入工坊：抽屉、菜单、接线模式都从干净状态开始
    wk.sheet = '';
    wk.linking = null;
    wk.menuOpen = '';
    wk.interaction = null;
    root.innerHTML = `
        <div class="qin-wk-shell" id="wk_root" data-language="${getLanguage()}">
            <div class="qin-wk-toolbar" id="wk_toolbar"></div>
            <div class="qin-wk-body">
                <aside class="qin-wk-left" id="wk_left_panel" aria-label="${tr("节点与工作流库", "Nodes and workflow library")}">
                    <div class="qin-wk-sheet-grab" data-wk-grab="left" aria-hidden="true"></div>
                    <div class="qin-wk-panel-body" id="wk_left"></div>
                </aside>
                <section class="qin-wk-center">
                    <div class="qin-wk-viewport" id="wk_viewport" tabindex="0">
                        <div class="qin-wk-world" id="wk_world">
                            <svg class="qin-wk-wires" id="wk_wires" width="1" height="1"></svg>
                            <div id="wk_nodes"></div>
                        </div>
                        <div id="wk_datalists" hidden></div>
                        <div class="qin-wk-linkbar" id="wk_linkbar" role="status" hidden></div>
                        <button type="button" class="qin-wk-fab" data-wk="add_node" title="${tr("添加节点（也可以双击或长按画布空白处）", "Add node (or double-click/long-press empty canvas)")}">${icon('plus', 18)}<span>${tr("添加节点", "Add node")}</span></button>
                        <div class="qin-wk-zoom-hud">
                            <button type="button" class="qin-icon-btn is-sm" data-wk="zoom_out" title="${tr("缩小", "Zoom out")}">−</button>
                            <span id="wk_zoom_text">${Math.round(wk.zoom * 100)}%</span>
                            <button type="button" class="qin-icon-btn is-sm" data-wk="zoom_in" title="${tr("放大", "Zoom in")}">+</button>
                            <button type="button" class="qin-icon-btn is-sm" data-wk="fit" title="${tr("适应画布", "Fit canvas")}">${icon('expand', 12)}</button>
                        </div>
                    </div>
                    <div class="qin-wk-status" id="wk_status"></div>
                </section>
                ${renderAgentPanelSeparator('wk_right')}
                <aside class="qin-wk-right" id="wk_right" aria-label="${tr("AI 工作流伙伴", "AI workflow assistant")}">
                    <div class="qin-wk-sheet-grab" data-wk-grab="right" aria-hidden="true"></div>
                    <div id="wk_agent_chat" class="qin-wk-agent"></div>
                </aside>
                <div class="qin-wk-scrim" data-wk="close_sheet"></div>
            </div>
        </div>`;
    bindGlobalsOnce();
    bindViewport(root);
    renderShellParts();
    applyPanelState();
    bindAgentPanelResize(root, 'workshop');
    // 首次挂载等节点 DOM 排版完成后再适应视野（fitView 依赖节点实际高度）
    if (Object.keys(wk.graph).length) requestAnimationFrame(() => fitView());
    chat.render();
    chat.ensureLoaded();
    if (!wk.objectInfo || wk.objectInfoUrl !== currentComfyUrl()) ensureObjectInfo();
    if (!wk.runs.length) refreshRuns();
}

function renderShellParts() {
    renderToolbar();
    renderLeft();
    renderCanvas();
    renderStatus();
}

function restoreDraft() {
    wk.restored = true;
    try {
        const d = JSON.parse(localStorage.getItem(LS_DRAFT) || 'null');
        if (d?.graph) {
            wk.graph = d.graph;
            wk.layout = d.layout || {};
            wk.name = d.name || wk.name;
            wk.workflowId = d.workflowId || '';
            wk.comfyUrl = d.comfyUrl || '';
            wk.layout = autoLayout(wk.graph, wk.layout);
        }
    } catch {
        // ignore
    }
}

// ---------------------------------------------------------------- 顶部工具栏
function renderToolbar() {
    const el = document.getElementById('wk_toolbar');
    if (!el) return;
    closeMenu();
    const urls = comfyUrlOptions();
    const cur = currentComfyUrl();
    const errCount = wk.issues.filter(i => i.level === 'error').length;
    const overlay = isOverlayLayout();
    const leftOpen = overlay ? wk.sheet === 'left' : wk.panels.left;
    const rightOpen = overlay ? wk.sheet === 'right' : wk.panels.right;
    el.innerHTML = `
        <div class="qin-wk-tb-main">
            <button type="button" class="qin-wk-tb-toggle" data-wk="toggle_left" aria-pressed="${leftOpen}" aria-controls="wk_left_panel" title="${tr("节点 / 工作流库 / 运行记录", "Nodes / Workflow Library / Runs")}">${icon('sidebarLeft', 15)}</button>
            <input class="qin-input qin-wk-name" id="wk_name" value="${escapeHtml(wk.name)}" title="${tr("工作流名称", "Workflow name")}" aria-label="${tr("工作流名称", "Workflow name")}" />
            <input type="file" id="wk_import_file" accept=".json,.png,application/json,image/png" hidden />
            <div class="qin-wk-tb-tools">
            <button type="button" class="qin-btn-xs" data-wk="new">${icon('plus', 12)} ${tr("新建画布", "New canvas")}</button>
            <button type="button" class="qin-btn-xs" data-wk="import">${icon('upload', 12)} ${tr("导入 JSON/PNG", "Import JSON/PNG")}</button>
            <button type="button" class="qin-btn-xs" data-wk="from_cfg" aria-haspopup="menu" aria-expanded="false">${icon('layers', 12)} ${tr('载入生图/视频工作流', 'Load image/video workflow')} ${icon('chevronDown', 11)}</button>
            <button type="button" class="qin-btn-xs" data-wk="save">${icon('save', 12)} ${tr("保存到本地库", "Save to local library")}</button>
            <button type="button" class="qin-btn-xs" data-wk="export" aria-haspopup="menu" aria-expanded="false">${icon('download', 12)} ${tr('导出', 'Export')} ${icon('chevronDown', 11)}</button>
            <button type="button" class="qin-btn-xs" data-wk="layout">${icon('workflow', 12)} ${tr("自动排版", "Auto layout")}</button>
            <button type="button" class="qin-btn-xs" data-wk="undo" ${wk.history.length ? '' : 'disabled'} title="${tr("撤销（Ctrl+Z）", "Undo (Ctrl+Z)")}">${icon('undo', 12)}</button>
            </div>
        </div>
        <div class="qin-wk-tb-run">
            <div class="qin-wk-tb-url">
                <select class="qin-select" id="wk_comfy_url" title="${tr("节点工坊连接的 ComfyUI（本地或云端隧道）", "ComfyUI endpoint for node workshop (local or cloud tunnel)")}" aria-label="${tr("连接的 ComfyUI", "Connected ComfyUI")}">
                    ${urls.map(u => `<option value="${escapeHtml(u.url)}" ${u.url === cur ? 'selected' : ''}>${escapeHtml(u.label)} · ${escapeHtml(u.url.replace(/^https?:\/\//, ''))}</option>`).join('')}
                    <option value="__custom">${tr("＋ 其他地址…", "＋ Other address…")}</option>
                </select>
                <button type="button" class="qin-icon-btn is-sm" data-wk="sync" title="${tr("重新读取 ComfyUI 节点定义", "Refresh ComfyUI node definitions")}">${icon('refresh', 13)}</button>
            </div>
            <button type="button" class="qin-btn-xs qin-wk-validate ${errCount ? 'is-danger' : ''}" data-wk="validate">${icon(errCount ? 'alert' : 'check', 12)} ${tr('校验', 'Validate')}${errCount ? tr(`（${errCount}）`, tr.format` (${errCount})`) : ''}</button>
            ${
                wk.running
                    ? `<button type="button" class="qin-btn is-danger" data-wk="stop">${icon('square', 13)} ${tr("停止", "Stop")}</button>`
                    : `<button type="button" class="qin-btn qin-btn-primary" data-wk="run" ${Object.keys(wk.graph).length ? '' : 'disabled'}>${icon('play', 13)} ${tr("运行", "Run")}</button>`
            }
            <button type="button" class="qin-wk-tb-toggle qin-wk-tb-more" data-wk="menu" aria-haspopup="menu" aria-expanded="false" title="${tr("更多操作", "More actions")}">${icon('more', 16)}</button>
            <button type="button" class="qin-wk-tb-toggle" data-wk="toggle_right" aria-pressed="${rightOpen}" aria-controls="wk_right" title="${tr("AI 工作流伙伴", "AI workflow assistant")}">${icon('bot', 15)}</button>
        </div>`;

    el.querySelector('#wk_name')?.addEventListener('change', e => {
        wk.name = e.target.value.trim() || '未命名工作流';
        scheduleSave();
    });
    el.querySelector('#wk_comfy_url')?.addEventListener('change', e => changeComfyUrl(e.target.value));
    const fileInput = el.querySelector('#wk_import_file');
    fileInput?.addEventListener('change', () => importFile(fileInput.files?.[0]));
    el.querySelectorAll('[data-wk]').forEach(btn => btn.addEventListener('click', () => onToolbarAction(btn.dataset.wk)));
}

async function onToolbarAction(act) {
    switch (act) {
        case 'new':
            if (Object.keys(wk.graph).length && !confirm(tr('新建空白画布？当前画布可通过撤销（Ctrl+Z）找回。', "Create an empty canvas? You can recover the current canvas using Undo (Ctrl+Z)."))) return;
            loadGraph({}, { name: '未命名工作流', workflowId: '' });
            break;
        case 'import':
            document.getElementById('wk_import_file')?.click();
            break;
        case 'load_image_cfg':
            if (store.config.workflowApiPrompt) loadGraph(store.config.workflowApiPrompt, { name: store.config.workflowSourceLabel || '生图工作流', workflowId: '' });
            break;
        case 'load_video_cfg':
            if (store.config.video?.workflowApiPrompt) loadGraph(store.config.video.workflowApiPrompt, { name: store.config.video.workflowSourceLabel || '视频工作流', workflowId: '' });
            break;
        case 'apply_image_cfg':
        case 'apply_video_cfg': {
            if (!Object.keys(wk.graph).length) return showToast(tr('画布为空', "Canvas is empty"), 'warn');
            const target = act === 'apply_video_cfg' ? 'video' : 'image';
            try {
                await applyWorkflowToStore(target, cloneGraph(wk.graph), { sourceLabel: `节点工坊 · ${wk.name}`, objectInfo: wk.objectInfo || undefined });
                showToast(tr(`已应用为「${target === 'video' ? tr('视频', "Video") : tr('生成', "Generate")}」页工作流`, tr.format`Applied as the ${target === 'video' ? tr('视频', "Video") : tr('生成', "Generate")} page workflow`), 'success');
            } catch (err) {
                showToast(err?.message || tr('应用失败', "Apply failed"), 'error');
            }
            break;
        }
        case 'save':
            await saveToLibrary();
            break;
        case 'export_api':
            downloadTextFile(`${wk.name || 'workflow'}_api.json`, JSON.stringify(wk.graph, null, 2));
            break;
        case 'export_ui':
            try {
                const { uiWorkflow } = convertApiWorkflowToUi(wk.graph, wk.objectInfo || {});
                downloadTextFile(`${wk.name || 'workflow'}.json`, JSON.stringify(uiWorkflow, null, 2));
            } catch (err) {
                showToast(err?.message || tr('导出失败', "Export failed"), 'error');
            }
            break;
        case 'layout':
            pushHistory();
            wk.layout = autoLayout(wk.graph, {});
            renderCanvas();
            fitView();
            scheduleSave();
            break;
        case 'undo':
            undo();
            renderToolbar();
            break;
        case 'sync':
            await ensureObjectInfo(true);
            showToast(wk.objectInfoError ? tr(`读取失败：${wk.objectInfoError}`, tr.format`Failed to load: ${wk.objectInfoError}`) : tr(`已同步 ${Object.keys(wk.objectInfo || {}).length} 个节点定义`, tr.format`Synced ${Object.keys(wk.objectInfo || {}).length} node definitions`), wk.objectInfoError ? 'error' : 'success', 5000);
            break;
        case 'validate': {
            await ensureObjectInfo();
            validateNow();
            renderShellParts();
            const n = wk.issues.filter(i => i.level === 'error').length;
            showToast(n ? tr(`发现 ${n} 个问题，已在画布标红`, tr.format`Found ${n} issues, highlighted on canvas`) : tr('校验通过，可以运行', "Validation passed. Ready to run."), n ? 'warn' : 'success');
            wk.statusOpen = true;
            renderStatus();
            break;
        }
        case 'run':
            await runCanvas();
            break;
        case 'stop':
            wk.runAbort?.abort();
            break;
        case 'zoom_in':
            zoomAt(1.15);
            break;
        case 'zoom_out':
            zoomAt(1 / 1.15);
            break;
        case 'fit':
            fitView();
            break;
        case 'toggle_left':
            togglePanel('left');
            break;
        case 'toggle_right':
            togglePanel('right');
            break;
        case 'close_sheet':
            closeSheet();
            break;
        case 'menu':
        case 'from_cfg':
        case 'export':
            if (wk.menuOpen === act) closeMenu(true);
            else openMenu(act);
            break;
        case 'add_node':
            openPaletteAtCenter();
            break;
        case 'redo':
            redo();
            renderToolbar();
            break;
        case 'custom_url':
            changeComfyUrl('__custom');
            break;
        default:
            break;
    }
}

async function importFile(file) {
    if (!file) return;
    try {
        const info = await inspectDroppedFile(file);
        const raw = info.workflow || info.raw;
        if (!raw) throw new Error(tr('文件中没有找到 ComfyUI 工作流', "No ComfyUI workflow found in the file"));
        await ensureObjectInfo();
        const conv = ensureApiWorkflow(raw, wk.objectInfo || {});
        loadGraph(conv.apiPrompt, { name: file.name.replace(/\.(json|png)$/i, ''), workflowId: '' });
        showToast(tr(`已导入 ${conv.nodeCount} 个节点${conv.warnings?.length ? tr(`（${conv.warnings.length} 条提示）`, tr.format` (${conv.warnings.length} warnings)`) : ''}`, tr.format`Imported ${conv.nodeCount} nodes${conv.warnings?.length ? tr(`（${conv.warnings.length} 条提示）`, tr.format` (${conv.warnings.length} warnings)`) : ''}`), 'success');
    } catch (err) {
        showToast(err?.message || tr('导入失败', "Import failed"), 'error', 5000);
    }
}

async function saveToLibrary() {
    if (!Object.keys(wk.graph).length) return showToast(tr('画布为空', "Canvas is empty"), 'warn');
    const name = prompt(tr('保存到本地工作流库，名称：', "Save to local workflow library. Name:"), wk.name) ?? null;
    if (name === null) return;
    wk.name = name.trim() || wk.name;
    const hasVideo = Object.values(wk.graph).some(n => /video|wan|ltx|hunyuan|animate/i.test(n.class_type));
    try {
        const res = await studioApi.agentSaveWorkflow({ id: wk.workflowId, name: wk.name, kind: hasVideo ? 'video' : 'image', graph: wk.graph, layout: wk.layout, note: '手动保存' });
        wk.workflowId = res.workflow.id;
        showToast(tr(`已保存「${wk.name}」（历史版本 ${res.workflow.revisionCount} 个）`, tr.format`Saved “${wk.name}” (${res.workflow.revisionCount} revisions)`), 'success');
        scheduleSave();
        if (wk.leftTab === 'library') refreshLibrary();
        renderToolbar();
    } catch (err) {
        showToast(err?.message || tr('保存失败', "Save failed"), 'error');
    }
}

// ---------------------------------------------------------------- 左侧面板
function renderLeft() {
    const el = document.getElementById('wk_left');
    if (!el) return;
    const tab = wk.leftTab;
    let body = '';
    if (tab === 'nodes') {
        const hits = wk.objectInfo ? searchNodeTypes(wk.nodeQuery, 80) : [];
        body = `
            <input class="qin-input" id="wk_node_q" placeholder="${tr("搜索节点（名称 / 分类）", "Search nodes (name / category)")}" value="${escapeHtml(wk.nodeQuery)}" />
            <div class="qin-meta-dim" style="font-size:11px;">${
                wk.objectInfoLoading
                    ? tr('正在读取 ComfyUI 节点定义...', "Loading ComfyUI node definitions...")
                    : wk.objectInfo
                      ? tr(`${Object.keys(wk.objectInfo).length} 个节点可用 · 点击添加到画布，或${matchMedia('(pointer: coarse)').matches ? tr('长按', "long-press") : tr('双击', "double-click")}画布空白处搜索`, tr.format`${Object.keys(wk.objectInfo).length} nodes available · click to add, or ${matchMedia('(pointer: coarse)').matches ? tr('长按', "long-press") : tr('双击', "double-click")} an empty canvas area to search`)
                      : tr(`未连接 ComfyUI：${escapeHtml(wk.objectInfoError || '')}`, tr.format`ComfyUI disconnected: ${escapeHtml(wk.objectInfoError || '')}`)
            }</div>
            <div class="qin-wk-nodelist">
                ${hits
                    .map(
                        h => `<button type="button" class="qin-wk-nodeitem" data-add-node="${escapeHtml(h.cls)}" title="${escapeHtml(h.def?.description || h.cls)}">
                            <strong>${escapeHtml(h.def?.display_name || h.cls)}</strong>
                            <span>${escapeHtml(h.cls)} · ${escapeHtml(h.def?.category || '')}</span>
                        </button>`,
                    )
                    .join('')}
            </div>`;
    } else if (tab === 'library') {
        body = `
            <div class="qin-btn-group"><button type="button" class="qin-btn-xs" data-left="refresh_lib">${icon('refresh', 12)} ${tr("刷新", "Refresh")}</button></div>
            <div class="qin-wk-list">
                ${
                    wk.workflows.length
                        ? wk.workflows
                              .map(
                                  w => `<div class="qin-wk-listitem ${w.id === wk.workflowId ? 'is-active' : ''}">
                                    <div class="qin-wk-listmain" data-open-wf="${escapeHtml(w.id)}">
                                        <strong>${escapeHtml(w.name)}</strong>
                                        <span>${w.kind === 'video' ? tr('视频', "Video") : w.kind === 'edit' ? tr('精修', "Refine") : tr('生图', "Image")} · ${w.nodeCount} ${tr('节点', 'nodes')} · ${escapeHtml(formatTimeAgo(w.updatedAt))}</span>
                                    </div>
                                    <div class="qin-btn-group">
                                        <button type="button" class="qin-icon-btn is-sm" data-rev-wf="${escapeHtml(w.id)}" title="${tr(`历史版本（${w.revisionCount}）`, tr.format`Historical revisions (${w.revisionCount})`)}">${icon('clock', 12)}</button>
                                        <button type="button" class="qin-icon-btn is-sm" data-del-wf="${escapeHtml(w.id)}" title="${tr("删除", "Delete")}">${icon('trash', 12)}</button>
                                    </div>
                                </div>
                                ${
                                    wk.revisionsFor === w.id
                                        ? `<div class="qin-wk-revs">${
                                              wk.revisions.length
                                                  ? wk.revisions.map((r, i) => `<button type="button" data-load-rev="${i}">${escapeHtml(new Date(r.savedAt).toLocaleString(getLanguage()))} · ${Object.keys(r.graph || {}).length} ${tr("节点", "Nodes")}</button>`).join('')
                                                  : ('<span class="qin-meta-dim">' + tr("暂无历史版本", "No revision history") + '</span>')
                                          }</div>`
                                        : ''
                                }`,
                              )
                              .join('')
                        : ('<div class="qin-meta-dim">' + tr("本地工作流库为空。画布上点「保存到本地库」，或让 AI 帮你保存。", "The local workflow library is empty. Click Save to Local Library or ask AI to save it.") + '</div>')
                }
            </div>`;
    } else {
        body = `
            <div class="qin-btn-group"><button type="button" class="qin-btn-xs" data-left="refresh_runs">${icon('refresh', 12)} ${tr("刷新", "Refresh")}</button></div>
            <div class="qin-wk-list">
                ${
                    wk.runs.length
                        ? wk.runs
                              .map(
                                  r => `<div class="qin-wk-listitem">
                                    <div class="qin-wk-listmain">
                                        <strong><span class="qin-wk-dot ${r.ok ? 'is-ok' : 'is-fail'}"></span>${escapeHtml(r.note || r.source || tr('运行', "Run"))}</strong>
                                        <span>${escapeHtml(formatTimeAgo(r.createdAt))} · ${Math.round((r.durationMs || 0) / 1000)}s · ${r.nodeCount} ${tr('节点', 'nodes')}${r.outputIds?.length ? tr(` · ${r.outputIds.length} 个产出`, tr.format` · ${r.outputIds.length} outputs`) : ''}</span>
                                        ${r.error ? `<span class="qin-wk-err-line">${escapeHtml(String(r.error).slice(0, 120))}</span>` : ''}
                                    </div>
                                    <button type="button" class="qin-icon-btn is-sm" data-restore-run="${escapeHtml(r.id)}" title="${tr("把画布恢复为这次运行的工作流快照", "Restore canvas from this run's workflow snapshot")}">${icon('undo', 12)}</button>
                                </div>`,
                              )
                              .join('')
                        : ('<div class="qin-meta-dim">' + tr("还没有运行记录。每次运行（手动或 AI）都会保存工作流快照，可随时回溯。", "No runs yet. Every run (manual or AI) saves a workflow snapshot for later restoration.") + '</div>')
                }
            </div>`;
    }
    el.innerHTML = `
        <div class="qin-wk-tabs">
            <button type="button" class="${tab === 'nodes' ? 'is-active' : ''}" data-ltab="nodes">${tr("节点", "Nodes")}</button>
            <button type="button" class="${tab === 'library' ? 'is-active' : ''}" data-ltab="library">${tr("工作流库", "Workflow library")}</button>
            <button type="button" class="${tab === 'runs' ? 'is-active' : ''}" data-ltab="runs">${tr("运行记录", "Run history")}</button>
        </div>
        <div class="qin-wk-left-body">${body}</div>`;

    el.querySelectorAll('[data-ltab]').forEach(b =>
        b.addEventListener('click', () => {
            wk.leftTab = b.dataset.ltab;
            if (wk.leftTab === 'library') refreshLibrary();
            if (wk.leftTab === 'runs') refreshRuns();
            renderLeft();
        }),
    );
    const q = el.querySelector('#wk_node_q');
    q?.addEventListener('input', () => {
        wk.nodeQuery = q.value;
        const pos = q.selectionStart;
        renderLeft();
        const nq = document.getElementById('wk_node_q');
        nq?.focus();
        nq?.setSelectionRange(pos, pos);
    });
    el.querySelectorAll('[data-add-node]').forEach(b =>
        b.addEventListener('click', () => {
            const id = addNode(b.dataset.addNode, freeSpot(viewCenterWorld()));
            if (!id) return;
            rememberRecentNode(b.dataset.addNode);
            revealNode(id);
            afterOverlayPick(tr(`已添加「${b.querySelector('strong')?.textContent || b.dataset.addNode}」`, tr.format`Added “${b.querySelector('strong')?.textContent || b.dataset.addNode}”`));
        }),
    );
    el.querySelector('[data-left="refresh_lib"]')?.addEventListener('click', refreshLibrary);
    el.querySelector('[data-left="refresh_runs"]')?.addEventListener('click', refreshRuns);
    el.querySelectorAll('[data-open-wf]').forEach(b =>
        b.addEventListener('click', async () => {
            const res = await studioApi.agentGetWorkflow(b.dataset.openWf).catch(err => showToast(err.message, 'error'));
            if (res?.workflow) {
                loadGraph(res.workflow.graph, { name: res.workflow.name, workflowId: res.workflow.id, layout: res.workflow.layout });
                afterOverlayPick();
                showToast(tr(`已打开「${res.workflow.name}」`, tr.format`Opened “${res.workflow.name}”`), 'success');
            }
        }),
    );
    el.querySelectorAll('[data-del-wf]').forEach(b =>
        b.addEventListener('click', async () => {
            if (!confirm(tr('从本地工作流库删除？', "Delete from local workflow library?"))) return;
            await studioApi.agentDeleteWorkflow(b.dataset.delWf).catch(() => {});
            if (wk.workflowId === b.dataset.delWf) wk.workflowId = '';
            refreshLibrary();
        }),
    );
    el.querySelectorAll('[data-rev-wf]').forEach(b =>
        b.addEventListener('click', async () => {
            if (wk.revisionsFor === b.dataset.revWf) {
                wk.revisionsFor = '';
                return renderLeft();
            }
            const res = await studioApi.agentGetWorkflow(b.dataset.revWf).catch(() => null);
            wk.revisionsFor = b.dataset.revWf;
            wk.revisions = res?.workflow?.revisions || [];
            renderLeft();
        }),
    );
    el.querySelectorAll('[data-load-rev]').forEach(b =>
        b.addEventListener('click', () => {
            const r = wk.revisions[Number(b.dataset.loadRev)];
            if (r) {
                loadGraph(r.graph, { keepName: true, workflowId: wk.revisionsFor });
                afterOverlayPick();
                showToast(tr('已载入历史版本（保存后成为最新版本）', "Loaded historical revision (saving makes it the latest version)"), 'info');
            }
        }),
    );
    el.querySelectorAll('[data-restore-run]').forEach(b =>
        b.addEventListener('click', async () => {
            const res = await studioApi.agentGetRunGraph(b.dataset.restoreRun).catch(err => showToast(err.message, 'error'));
            if (res?.graph) {
                loadGraph(res.graph, { keepName: true });
                afterOverlayPick();
                showToast(tr('已恢复该次运行的工作流快照', "Restored workflow snapshot from this run"), 'success');
            }
        }),
    );
}

async function refreshLibrary() {
    const res = await studioApi.agentListWorkflows().catch(() => ({ workflows: [] }));
    wk.workflows = res.workflows || [];
    renderLeft();
}

async function refreshRuns() {
    const res = await studioApi.agentListRuns({ limit: 60 }).catch(() => ({ runs: [] }));
    wk.runs = res.runs || [];
    if (wk.leftTab === 'runs') renderLeft();
}

// ---------------------------------------------------------------- 画布渲染
function comboDatalistId(cls, name, options) {
    const id = `wkdl_${cls}_${name}`.replace(/[^a-zA-Z0-9_]/g, '_');
    const holder = document.getElementById('wk_datalists');
    if (holder && !document.getElementById(id)) {
        const dl = document.createElement('datalist');
        dl.id = id;
        dl.innerHTML = options.map(o => `<option value="${escapeHtml(o)}"></option>`).join('');
        holder.appendChild(dl);
    }
    return id;
}

function renderWidget(id, inp, value) {
    const v = value === undefined ? inp.default ?? '' : value;
    const attrs = `data-w-node="${escapeHtml(id)}" data-w-name="${escapeHtml(inp.name)}" data-w-type="${inp.type}"`;
    if (inp.type === 'BOOLEAN') return `<input type="checkbox" class="qin-wk-check" ${attrs} ${v ? 'checked' : ''} />`;
    if (inp.type === 'COMBO') {
        const opts = inp.options || [];
        if (opts.length > 60) {
            const dl = comboDatalistId(wk.graph[id]?.class_type || '', inp.name, opts);
            return `<input class="qin-wk-in" list="${dl}" ${attrs} value="${escapeHtml(String(v))}" />`;
        }
        const inList = opts.includes(String(v));
        return `<select class="qin-wk-in" ${attrs}>${inList ? '' : `<option value="${escapeHtml(String(v))}" selected>⚠ ${escapeHtml(String(v))}</option>`}${opts
            .map(o => `<option value="${escapeHtml(o)}" ${String(o) === String(v) ? 'selected' : ''}>${escapeHtml(o)}</option>`)
            .join('')}</select>`;
    }
    if (inp.type === 'STRING') {
        if (inp.multiline || String(v).length > 60) return `<textarea class="qin-wk-in is-text" rows="3" ${attrs}>${escapeHtml(String(v))}</textarea>`;
        return `<input class="qin-wk-in" ${attrs} value="${escapeHtml(String(v))}" />`;
    }
    const isSeed = /seed/i.test(inp.name);
    return `<span class="qin-wk-num"><input type="number" class="qin-wk-in" ${attrs} value="${escapeHtml(String(v))}" ${inp.step !== undefined ? `step="${inp.step}"` : inp.type === 'FLOAT' ? 'step="any"' : ''} />${isSeed ? `<button type="button" class="qin-wk-dice" data-dice="${escapeHtml(id)}|${escapeHtml(inp.name)}" title="${tr("随机种子", "Random seed")}">⚄</button>` : ''}</span>`;
}

function nodeMediaKind(node, input) {
    if (comfyMediaFieldKind(node.class_type, input.name, wk.objectInfo?.[node.class_type]) === 'videos') return 'video';
    if (input.imageUpload || (input.name === 'image' && ['LoadImage', 'LoadImageMask'].includes(node.class_type))) return 'image';
    return '';
}

function renderMediaActions(id, node, input) {
    const kind = nodeMediaKind(node, input);
    if (!kind) return '';
    const name = input.name;
    const uploading = wk.nodeMediaUploads.has(`${id}|${name}`);
    const disabled = uploading ? 'disabled' : '';
    return `<div class="qin-wk-image-actions" data-node-media="${escapeHtml(id)}|${escapeHtml(name)}" data-media-kind="${kind}" ${uploading ? 'aria-busy="true"' : ''}>
        <button type="button" class="qin-btn-xs" data-node-media-source="local" ${disabled}>${icon('upload', 12)} ${kind === 'video' ? tr('上传视频', 'Upload video') : tr('上传图片', 'Upload image')}</button>
        <button type="button" class="qin-btn-xs" data-node-media-source="gallery" ${disabled}>${icon('images', 12)} ${tr('从素材库选', 'Select from library')}</button>
        ${node.class_type === 'LoadImageMask' ? `<button type="button" class="qin-btn-xs" data-node-media-source="mask" ${disabled}>${icon('brush', 12)} ${tr('编辑蒙版', 'Edit mask')}</button>` : ''}
    </div>`;
}

function renderNodeCard(id) {
    const node = wk.graph[id];
    const pos = wk.layout[id] || { x: 0, y: 0 };
    const spec = getNodeSpec(wk.objectInfo || {}, node.class_type);
    const issues = nodeIssues(id);
    const hasErr = issues.some(i => i.level === 'error');
    const inputs = node.inputs || {};
    const rows = [];
    const seen = new Set();
    const specInputs = spec ? spec.inputs : [];
    for (const inp of specInputs) {
        seen.add(inp.name);
        const v = inputs[inp.name];
        const linked = isLinkValue(v);
        const errHere = issues.some(i => i.input === inp.name);
        if (!inp.isWidget || linked) {
            const srcTitle = linked ? wk.graph[String(v[0])]?._meta?.title || wk.graph[String(v[0])]?.class_type || `#${v[0]}` : '';
            rows.push(`<div class="qin-wk-row is-port ${errHere ? 'is-err' : ''}" data-in-port="${escapeHtml(id)}|${escapeHtml(inp.name)}" data-in-type="${escapeHtml(inp.type)}">
                <span class="qin-wk-port is-in ${linked ? 'is-linked' : ''}" style="--pc:${wireColor(inp.type)}" data-port-in="${escapeHtml(id)}|${escapeHtml(inp.name)}" title="${linked ? tr('点击断开', "Click to disconnect") : tr('把输出拖到这里连接', "Drag an output here to connect")}"></span>
                <span class="qin-wk-pname">${escapeHtml(inp.name)}${inp.required ? '' : '<i>?</i>'}</span>
                <span class="qin-wk-ptype">${linked ? `← ${escapeHtml(srcTitle)}` : escapeHtml(inp.type)}</span>
            </div>`);
        } else {
            rows.push(`<div class="qin-wk-row is-widget ${errHere ? 'is-err' : ''}" data-in-port="${escapeHtml(id)}|${escapeHtml(inp.name)}" data-in-type="${escapeHtml(inp.type)}" title="${escapeHtml(inp.tooltip || '')}">
                <span class="qin-wk-pname">${escapeHtml(inp.name)}</span>
                ${renderWidget(id, inp, v)}
            </div>`);
            rows.push(renderMediaActions(id, node, inp));
        }
    }
    // 规格之外（未知节点 / 自定义字段）的原始输入
    for (const [name, v] of Object.entries(inputs)) {
        if (seen.has(name)) continue;
        const linked = isLinkValue(v);
        rows.push(`<div class="qin-wk-row ${linked ? 'is-port' : 'is-widget'}" data-in-port="${escapeHtml(id)}|${escapeHtml(name)}" data-in-type="*">
            ${linked ? `<span class="qin-wk-port is-in is-linked" style="--pc:#9ca3af" data-port-in="${escapeHtml(id)}|${escapeHtml(name)}"></span>` : ''}
            <span class="qin-wk-pname">${escapeHtml(name)}</span>
            ${linked ? `<span class="qin-wk-ptype">← #${escapeHtml(String(v[0]))}</span>` : `<input class="qin-wk-in" data-w-node="${escapeHtml(id)}" data-w-name="${escapeHtml(name)}" data-w-type="RAW" value="${escapeHtml(typeof v === 'object' ? JSON.stringify(v) : String(v))}" />`}
        </div>`);
        if (!linked) rows.push(renderMediaActions(id, node, { name }));
    }
    const outs = outputsOf(id);
    const outRows = outs
        .map(
            (o, idx) => `<div class="qin-wk-row is-out">
                <span class="qin-wk-ptype">${escapeHtml(o.type)}</span>
                <span class="qin-wk-pname">${escapeHtml(o.name)}</span>
                <span class="qin-wk-port is-out" style="--pc:${wireColor(o.type)}" data-port-out="${escapeHtml(id)}|${idx}" data-out-type="${escapeHtml(o.type)}" title="${tr("拖出连线", "Drag a connection")}"></span>
            </div>`,
        )
        .join('');
    const cat = String(spec?.category || '').split('/')[0];
    const stateCls = [
        wk.selected === id ? 'is-selected' : '',
        hasErr ? 'is-error' : '',
        wk.runNode === id ? 'is-running' : '',
        wk.cachedNodes.has(id) ? 'is-cached' : '',
        !spec && wk.objectInfo ? 'is-missing' : '',
        spec?.outputNode ? 'is-output' : '',
    ].join(' ');
    const prog = wk.runNode === id && wk.runProgress?.max ? Math.round((wk.runProgress.value / wk.runProgress.max) * 100) : 0;
    return `<div class="qin-wk-node ${stateCls}" data-node="${escapeHtml(id)}" data-cat="${escapeHtml(cat)}" style="left:${pos.x}px;top:${pos.y}px;width:${NODE_W}px;">
        <div class="qin-wk-node-head" data-drag="${escapeHtml(id)}">
            <span class="qin-wk-node-id">#${escapeHtml(id)}</span>
            <span class="qin-wk-node-title" title="${escapeHtml(node.class_type)}">${escapeHtml(node._meta?.title || spec?.displayName || node.class_type)}</span>
            <button type="button" class="qin-wk-node-btn" data-node-act="dup" data-id="${escapeHtml(id)}" title="${tr("复制节点", "Duplicate node")}">${icon('copy', 11)}</button>
            <button type="button" class="qin-wk-node-btn" data-node-act="del" data-id="${escapeHtml(id)}" title="${tr("删除节点（Delete）", "Delete node (Delete)")}">${icon('x', 11)}</button>
        </div>
        ${prog ? `<div class="qin-wk-node-prog"><div style="width:${prog}%"></div></div>` : ''}
        ${outRows ? `<div class="qin-wk-outs">${outRows}</div>` : ''}
        <div class="qin-wk-ins">${rows.join('')}</div>
        ${issues.length ? `<div class="qin-wk-node-issues">${issues.slice(0, 4).map(i => `<div>${icon('alert', 11)} ${escapeHtml(i.message)}</div>`).join('')}</div>` : ''}
    </div>`;
}

function renderCanvas() {
    const nodesEl = document.getElementById('wk_nodes');
    if (!nodesEl) return;
    applyTransform();
    const ids = Object.keys(wk.graph);
    nodesEl.innerHTML = ids.length
        ? ids.map(renderNodeCard).join('')
        : '';
    const vp = document.getElementById('wk_viewport');
    vp?.classList.toggle('is-empty', !ids.length);
    let emptyEl = document.getElementById('wk_empty');
    if (!ids.length) {
        if (!emptyEl && vp) {
            emptyEl = document.createElement('div');
            emptyEl.id = 'wk_empty';
            emptyEl.className = 'qin-wk-empty';
            const touch = matchMedia('(pointer: coarse)').matches;
            emptyEl.innerHTML = `<div class="qin-stage-empty-orb">${icon('workflow', 20)}</div>
                <h3>${tr("空白画布", "Empty canvas")}</h3>
                <p>${
                    touch
                        ? tr('点右下角 ＋ 或长按画布空白处添加节点，也可以导入 JSON / PNG，或让 AI 伙伴帮你搭一个工作流。双指缩放画布；轻点输出口、再点亮起的输入口就能接线。', "Tap + or long-press an empty canvas area to add nodes, import JSON / PNG, or ask the AI assistant to build a workflow. Pinch to zoom. Tap an output and then a highlighted input to connect.")
                        : tr('双击画布搜索添加节点、从左侧节点列表点击添加、导入 JSON / PNG，或直接让右侧 AI 帮你搭一个工作流。拖动输出口连线，或轻点输出口再点目标输入口。', "Double-click the canvas to search nodes, click a node from the left list, import JSON / PNG, or ask the AI on the right to build a workflow. Drag an output to connect or click an output and then the target input.")
                }</p>`;
            vp.appendChild(emptyEl);
        }
    } else emptyEl?.remove();
    bindNodeEvents(nodesEl);
    // 节点 DOM 整块重建过：接线模式下的高亮要重新标一遍
    updateLinkHighlights();
    requestAnimationFrame(() => drawWires());
}

function applyTransform() {
    const world = document.getElementById('wk_world');
    if (world) world.style.transform = `translate(${wk.pan.x}px, ${wk.pan.y}px) scale(${wk.zoom})`;
    const zt = document.getElementById('wk_zoom_text');
    if (zt) zt.textContent = `${Math.round(wk.zoom * 100)}%`;
    const vp = document.getElementById('wk_viewport');
    if (vp) vp.style.backgroundPosition = `${wk.pan.x}px ${wk.pan.y}px`;
}

function portCenter(el) {
    const world = document.getElementById('wk_world');
    if (!el || !world) return null;
    const wr = world.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    return { x: (r.left + r.width / 2 - wr.left) / wk.zoom, y: (r.top + r.height / 2 - wr.top) / wk.zoom };
}

function bezier(a, b) {
    const dx = Math.max(40, Math.abs(b.x - a.x) * 0.5);
    return `M ${a.x} ${a.y} C ${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x} ${b.y}`;
}

function drawWires(tempWire = null) {
    const svg = document.getElementById('wk_wires');
    const nodesEl = document.getElementById('wk_nodes');
    if (!svg || !nodesEl) return;
    const paths = [];
    for (const [id, node] of Object.entries(wk.graph)) {
        for (const [name, v] of Object.entries(node.inputs || {})) {
            if (!isLinkValue(v)) continue;
            const outEl = nodesEl.querySelector(`[data-port-out="${CSS.escape(`${v[0]}|${v[1]}`)}"]`);
            const inEl = nodesEl.querySelector(`[data-port-in="${CSS.escape(`${id}|${name}`)}"]`);
            const a = portCenter(outEl);
            const b = portCenter(inEl);
            if (!a || !b) continue;
            const color = outEl?.dataset.outType ? wireColor(outEl.dataset.outType) : '#9ca3af';
            const active = wk.runNode && (wk.runNode === id || wk.runNode === String(v[0]));
            paths.push(`<path d="${bezier(a, b)}" stroke="${color}" class="${active ? 'is-active' : ''}" />`);
        }
    }
    if (tempWire?.a && tempWire?.b) paths.push(`<path d="${bezier(tempWire.a, tempWire.b)}" stroke="${tempWire.color}" class="is-temp" />`);
    svg.innerHTML = paths.join('');
}

function viewCenterWorld() {
    const vp = document.getElementById('wk_viewport');
    const r = vp?.getBoundingClientRect() || { width: 800, height: 600 };
    return { x: (r.width / 2 - wk.pan.x) / wk.zoom - NODE_W / 2, y: (r.height / 2 - wk.pan.y) / wk.zoom - 80 };
}

function clientToWorld(cx, cy) {
    const vp = document.getElementById('wk_viewport');
    const r = vp.getBoundingClientRect();
    return { x: (cx - r.left - wk.pan.x) / wk.zoom, y: (cy - r.top - wk.pan.y) / wk.zoom };
}

function zoomAt(factor, cx, cy) {
    const vp = document.getElementById('wk_viewport');
    if (!vp) return;
    stopPanAnim();
    const r = vp.getBoundingClientRect();
    const px = cx === undefined ? r.width / 2 : cx - r.left;
    const py = cy === undefined ? r.height / 2 : cy - r.top;
    const nz = Math.max(0.2, Math.min(2.2, wk.zoom * factor));
    wk.pan.x = px - ((px - wk.pan.x) * nz) / wk.zoom;
    wk.pan.y = py - ((py - wk.pan.y) * nz) / wk.zoom;
    wk.zoom = nz;
    applyTransform();
}

function fitView() {
    const vp = document.getElementById('wk_viewport');
    const ids = Object.keys(wk.graph);
    if (!vp || !ids.length) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const id of ids) {
        const p = wk.layout[id] || { x: 0, y: 0 };
        const el = document.querySelector(`[data-node="${CSS.escape(id)}"]`);
        const h = el ? el.offsetHeight : 200;
        minX = Math.min(minX, p.x);
        minY = Math.min(minY, p.y);
        maxX = Math.max(maxX, p.x + NODE_W);
        maxY = Math.max(maxY, p.y + h);
    }
    stopPanAnim();
    const r = vp.getBoundingClientRect();
    const z = Math.max(0.2, Math.min(1.1, Math.min((r.width - 60) / (maxX - minX), (r.height - 60) / (maxY - minY))));
    wk.zoom = z;
    wk.pan.x = (r.width - (maxX - minX) * z) / 2 - minX * z;
    wk.pan.y = (r.height - (maxY - minY) * z) / 2 - minY * z;
    applyTransform();
    requestAnimationFrame(() => drawWires());
}

// ---------------------------------------------------------------- 新节点落点 + 平滑移到可见处
/**
 * 从 ＋ 按钮、左侧列表、接线提示条加节点时没有指定落点：中央已被占就按「右、下、左、上…」一圈圈往外找空位，
 * 不然连加几个节点会叠成一摞，手机上根本看不出来、也点不到下面那个的端口。
 */
function freeSpot(pos, h = 190) {
    const gap = 28;
    const rects = Object.entries(wk.layout)
        .filter(([id]) => wk.graph[id])
        .map(([id, p]) => ({ x: p.x, y: p.y, h: document.querySelector(`[data-node="${CSS.escape(id)}"]`)?.offsetHeight || 190 }));
    const blocked = p => rects.some(r => p.x < r.x + NODE_W + gap && p.x + NODE_W + gap > r.x && p.y < r.y + r.h + gap && p.y + h + gap > r.y);
    if (!blocked(pos)) return pos;
    const dirs = [[1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]];
    for (let ring = 1; ring <= 6; ring++) {
        for (const [dx, dy] of dirs) {
            const p = { x: pos.x + dx * ring * (NODE_W + gap), y: pos.y + dy * ring * (h + gap) };
            if (!blocked(p)) return p;
        }
    }
    return { x: pos.x + 36, y: pos.y + 36 };
}

let panAnim = 0;
function stopPanAnim() {
    cancelAnimationFrame(panAnim);
    panAnim = 0;
}

function animatePan(tx, ty) {
    stopPanAnim();
    if (prefersReducedMotion()) {
        wk.pan.x = tx;
        wk.pan.y = ty;
        applyTransform();
        return;
    }
    const sx = wk.pan.x;
    const sy = wk.pan.y;
    const t0 = performance.now();
    const step = now => {
        const k = Math.min(1, (now - t0) / 380);
        const e = 1 - (1 - k) ** 4;
        wk.pan.x = sx + (tx - sx) * e;
        wk.pan.y = sy + (ty - sy) * e;
        applyTransform();
        panAnim = k < 1 ? requestAnimationFrame(step) : 0;
    };
    panAnim = requestAnimationFrame(step);
}

/** 节点落在可视区外时把画布平移过去；节点比画布还大（手机上常见）就保证标题和左侧输入口露出来 */
function revealNode(id) {
    const vp = document.getElementById('wk_viewport');
    const el = vp?.querySelector(`[data-node="${CSS.escape(id)}"]`);
    if (!el) return;
    const vr = vp.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const m = 16;
    const shift = (start, size, vStart, vSize) => {
        if (size + m * 2 <= vSize) {
            if (start < vStart + m) return vStart + m - start;
            if (start + size > vStart + vSize - m) return vStart + vSize - m - (start + size);
            return 0;
        }
        return start < vStart + m || start > vStart + vSize * 0.35 ? vStart + m - start : 0;
    };
    const dx = shift(r.left, r.width, vr.left, vr.width);
    const dy = shift(r.top, r.height, vr.top, vr.height);
    if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) animatePan(wk.pan.x + dx, wk.pan.y + dy);
}

// ---------------------------------------------------------------- 画布编辑操作
/** @returns {string} 新节点 id；失败返回空字符串 */
function addNode(cls, pos) {
    pushHistory();
    const id = nextNodeId(wk.graph);
    const r = applyGraphOps(wk.graph, [{ op: 'add_node', id, class_type: cls }], wk.objectInfo || {});
    if (r.errors.length) {
        showToast(r.errors[0], 'error');
        return '';
    }
    wk.graph = r.graph;
    wk.layout[id] = { x: Math.round(pos.x), y: Math.round(pos.y) };
    wk.selected = id;
    afterGraphChange();
    renderToolbar();
    return id;
}

function removeNode(id) {
    if (!wk.graph[id]) return;
    pushHistory();
    wk.graph = applyGraphOps(wk.graph, [{ op: 'remove_node', id }]).graph;
    delete wk.layout[id];
    if (wk.selected === id) wk.selected = '';
    afterGraphChange();
    renderToolbar();
}

function duplicateNode(id) {
    const node = wk.graph[id];
    if (!node) return;
    pushHistory();
    const nid = nextNodeId(wk.graph);
    wk.graph[nid] = cloneGraph({ n: node }).n;
    const p = wk.layout[id] || { x: 0, y: 0 };
    wk.layout[nid] = { x: p.x + 30, y: p.y + 40 };
    wk.selected = nid;
    afterGraphChange();
}

function setInput(id, name, value) {
    if (!wk.graph[id]) return;
    pushHistory();
    wk.graph[id].inputs = wk.graph[id].inputs || {};
    wk.graph[id].inputs[name] = value;
    wk.runIssues = wk.runIssues.filter(i => !(String(i.nodeId) === String(id) && (!i.input || i.input === name)));
    validateNow();
    renderStatus();
    renderToolbar();
    scheduleSave();
}

function refreshMediaOptions(node, name, inputPath) {
    if (wk.objectInfoUrl !== currentComfyUrl()) return;
    const input = wk.objectInfo?.[node.class_type]?.input;
    const raw = input?.required?.[name] || input?.optional?.[name];
    const options = Array.isArray(raw?.[0]) ? raw[0] : raw?.[1]?.options;
    if (!Array.isArray(options) || options.includes(inputPath)) return;
    options.push(inputPath);
    for (const widget of document.querySelectorAll(`#wk_nodes [data-w-name="${CSS.escape(name)}"][data-w-type="COMBO"]`)) {
        if (wk.graph[widget.dataset.wNode]?.class_type !== node.class_type) continue;
        const list = widget.tagName === 'SELECT' ? widget : document.getElementById(widget.getAttribute('list'));
        if (list && !Array.from(list.options).some(item => item.value === inputPath)) list.append(new Option(inputPath, inputPath));
    }
}

async function uploadNodeVideo(target, source, signal, verifyTarget) {
    const { workspaceId, comfyUrl } = target;
    const limitError = () => new Error(tr('单个视频不能超过 250 MiB。', 'Each video must be 250 MiB or smaller.'));
    let blob = source instanceof Blob ? source : null;
    const filename = blob?.name || source.filename;
    if (!blob) {
        const url = telaWorkspaceMediaPath(source.url, workspaceId);
        if (!url) throw new Error(tr('请选择当前工作区里的视频。', 'Select a video from the current workspace.'));
        const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal });
        if (!response.ok) throw new Error(tr('无法读取素材库视频。', 'Could not read the library video.'));
        if (Number(response.headers.get('Content-Length')) > MAX_NODE_VIDEO_BYTES) throw limitError();
        blob = await response.blob();
    }
    if (blob.size > MAX_NODE_VIDEO_BYTES) throw limitError();
    verifyTarget();
    const client = new ComfyClient({ baseUrl: comfyUrl, getStHeaders: () => ({ 'x-studio-workspace': workspaceId }) });
    return uploadComfyMediaInput(client, { blob, name: filename }, 'videos', { signal, label: tr('视频', 'Video'), prefix: 'qin_workshop_video' });
}

async function setNodeMedia(target, source, signal) {
    const { id, name, key, node, workspaceId, comfyUrl, previousValue, kind, previousChannel } = target;
    const verifyTarget = () => {
        signal?.throwIfAborted();
        if (store.auth.user?.userId !== workspaceId || currentComfyUrl() !== comfyUrl || wk.graph[id] !== node || node.inputs?.[name] !== previousValue || (node.class_type === 'LoadImageMask' && node.inputs?.channel !== previousChannel)) {
            throw new Error(tr('工作区、算力端或目标节点已变化，请重新选择素材。', 'The workspace, endpoint, or target node changed. Select the asset again.'));
        }
    };
    const updateButtons = busy => {
        const group = document.querySelector(`#wk_nodes [data-node-media="${CSS.escape(key)}"]`);
        if (!group) return;
        if (busy) group.setAttribute('aria-busy', 'true');
        else group.removeAttribute('aria-busy');
        group.querySelectorAll('button').forEach(button => { button.disabled = busy; });
    };
    verifyTarget();
    if (wk.nodeMediaUploads.has(key)) return;
    wk.nodeMediaUploads.add(key);
    updateButtons(true);
    try {
        let inputPath;
        if (kind === 'video') {
            inputPath = await uploadNodeVideo(target, source, signal, verifyTarget);
            // 同步服务端缓存，AI 校验时也能看到刚上传的视频。
            await studioApi.comfyObjectInfo(comfyUrl, true).catch(() => null);
        } else {
            if (source.size > MAX_NODE_IMAGE_BYTES) throw new Error(tr('单张图片不能超过 64 MiB。', 'Each image must be 64 MiB or smaller.'));
            const payload = source instanceof File ? { filename: source.name, dataUrl: await readFileAsDataUrl(source) } : { galleryId: source.id };
            verifyTarget();
            ({ inputPath } = await studioApi.comfyUploadImage({ ...payload, comfyUrl }, { workspaceId, signal }));
        }
        verifyTarget();
        if (!inputPath) throw new Error(tr('算力端未返回可用的素材路径。', 'The endpoint did not return a usable asset path.'));
        refreshMediaOptions(node, name, inputPath);
        setInput(id, name, inputPath);
        const card = document.querySelector(`#wk_nodes [data-node="${CSS.escape(id)}"]`);
        if (card) {
            const parent = card.parentElement;
            card.outerHTML = renderNodeCard(id);
            bindNodeEvents(parent.querySelector(`[data-node="${CSS.escape(id)}"]`));
            updateLinkHighlights();
            requestAnimationFrame(() => drawWires());
        }
        showToast(tr('素材已上传并写入节点', 'Asset uploaded and applied to the node'), 'success');
        return inputPath;
    } finally {
        wk.nodeMediaUploads.delete(key);
        updateButtons(false);
    }
}

function chooseNodeMedia(button) {
    const { nodeMedia: key, mediaKind: kind } = button.closest('[data-node-media]').dataset;
    const [id, name] = key.split('|');
    const node = wk.graph[id];
    if (!node || wk.nodeMediaUploads.has(key)) return;
    const previousChannel = node.inputs?.channel;
    const target = { id, name, key, kind, node, previousValue: node.inputs?.[name], previousChannel, workspaceId: store.auth.user?.userId, comfyUrl: currentComfyUrl() };
    if (button.dataset.nodeMediaSource === 'mask') {
        const draftKey = inputPath => JSON.stringify([target.workspaceId, target.comfyUrl, inputPath]);
        const draft = wk.nodeMaskDrafts.get(draftKey(target.previousValue));
        openMaskEditor({
            output: previousChannel === 'alpha' || !previousChannel ? 'comfy-alpha' : 'grayscale',
            maskUrl: draft?.url,
            feather: draft?.feather,
            onApply: async (_url, file, { signal, draftUrl, feather }) => {
                const inputPath = await setNodeMedia(target, file, signal);
                if (!inputPath) return;
                wk.nodeMaskDrafts.set(draftKey(inputPath), { url: draftUrl, feather });
                if (wk.nodeMaskDrafts.size > 20) wk.nodeMaskDrafts.delete(wk.nodeMaskDrafts.keys().next().value);
            },
        });
        return;
    }
    if (button.dataset.nodeMediaSource === 'gallery') {
        openMediaPicker({ kind, title: tr('从素材库选择节点素材', 'Select a node asset from the library'), onSelect: (item, { signal }) => setNodeMedia(target, item, signal) });
        return;
    }
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = kind === 'video' ? 'video/*,.mp4,.webm,.mov,.mkv,.avi,.m4v,.mpg,.mpeg,.ogv' : 'image/png,image/jpeg,image/webp,image/gif';
    picker.hidden = true;
    document.body.append(picker);
    picker.addEventListener('cancel', () => picker.remove(), { once: true });
    picker.addEventListener('change', () => {
        const file = picker.files?.[0];
        picker.remove();
        if (file) setNodeMedia(target, file).catch(error => showToast(error.message, 'error', 5500));
    }, { once: true });
    picker.click();
}

function connect(fromId, slot, toId, toName) {
    if (fromId === toId) return;
    pushHistory();
    wk.graph[toId].inputs = wk.graph[toId].inputs || {};
    wk.graph[toId].inputs[toName] = [String(fromId), Number(slot)];
    afterGraphChange();
}

function disconnect(id, name) {
    pushHistory();
    const node = wk.graph[id];
    const spec = getNodeSpec(wk.objectInfo || {}, node.class_type);
    const inp = spec?.inputs.find(i => i.name === name);
    if (inp?.isWidget) {
        const defaults = defaultInputsFor(wk.objectInfo || {}, node.class_type);
        node.inputs[name] = defaults[name] ?? inp.default ?? '';
    } else delete node.inputs[name];
    afterGraphChange();
}

function bindNodeEvents(nodesEl) {
    nodesEl.querySelectorAll('[data-node-media-source]').forEach(button => button.addEventListener('click', event => {
        event.stopPropagation();
        chooseNodeMedia(button);
    }));
    nodesEl.querySelectorAll('[data-w-node]').forEach(el => {
        const handler = () => {
            const id = el.dataset.wNode;
            const name = el.dataset.wName;
            const type = el.dataset.wType;
            let v;
            if (type === 'BOOLEAN') v = el.checked;
            else if (type === 'RAW') {
                const raw = el.value;
                try {
                    v = JSON.parse(raw);
                } catch {
                    v = raw;
                }
            } else v = coerceWidget(type, el.value);
            setInput(id, name, v);
        };
        el.addEventListener('change', handler);
        if (el.tagName === 'INPUT' && el.getAttribute('list')) bindDatalistDropdown(el, { getOptions: () => [1] });
        el.addEventListener('pointerdown', e => e.stopPropagation());
        el.addEventListener('wheel', e => {
            if (el.tagName === 'TEXTAREA' && el.scrollHeight > el.clientHeight) e.stopPropagation();
        });
    });
    nodesEl.querySelectorAll('[data-dice]').forEach(b =>
        b.addEventListener('click', e => {
            e.stopPropagation();
            const [id, name] = b.dataset.dice.split('|');
            setInput(id, name, Math.floor(Math.random() * 2 ** 32));
            renderCanvas();
        }),
    );
    nodesEl.querySelectorAll('[data-node-act]').forEach(b =>
        b.addEventListener('click', e => {
            e.stopPropagation();
            if (b.dataset.nodeAct === 'del') removeNode(b.dataset.id);
            if (b.dataset.nodeAct === 'dup') duplicateNode(b.dataset.id);
        }),
    );
    nodesEl.querySelectorAll('[data-port-in]').forEach(p =>
        p.addEventListener('click', e => {
            e.stopPropagation();
            // 接线模式里点输入口是「接到这里」，刚接上的那一下也不能被当成「断开」
            if (wk.linking || performance.now() < wk.clickGuardUntil) return;
            const [id, name] = p.dataset.portIn.split('|');
            if (isLinkValue(wk.graph[id]?.inputs?.[name])) disconnect(id, name);
        }),
    );
    nodesEl.querySelectorAll('.qin-wk-node-title').forEach(t =>
        t.addEventListener('dblclick', e => {
            e.stopPropagation();
            const id = t.closest('[data-node]').dataset.node;
            const title = prompt(tr('节点标题', "Node title"), wk.graph[id]?._meta?.title || wk.graph[id]?.class_type || '');
            if (title === null) return;
            pushHistory();
            wk.graph[id]._meta = { ...(wk.graph[id]._meta || {}), title: title.trim() || wk.graph[id].class_type };
            afterGraphChange();
        }),
    );
}

// ---------------------------------------------------------------- 视口交互：平移 / 缩放 / 拖拽节点 / 连线 / 快捷键
function bindViewport(root) {
    const vp = root.querySelector('#wk_viewport');
    if (!vp) return;
    root.querySelectorAll('.qin-wk-zoom-hud [data-wk], .qin-wk-fab, .qin-wk-scrim').forEach(b => b.addEventListener('click', () => onToolbarAction(b.dataset.wk)));
    enableSheetDrag(root.querySelector('[data-wk-grab="left"]'), root.querySelector('#wk_left_panel'), () => dismissSheetFromDrag('wk_left_panel'));
    enableSheetDrag(root.querySelector('[data-wk-grab="right"]'), root.querySelector('#wk_right'), () => dismissSheetFromDrag('wk_right'));
    root.querySelector('#wk_linkbar')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-link]');
        const link = wk.linking;
        if (!btn || !link) return;
        cancelLink();
        if (btn.dataset.link !== 'search') return;
        // 「接新节点」：新节点放在源节点右侧，挑好后自动接上
        const p = wk.layout[link.fromId];
        openPaletteAtCenter({ fromId: link.fromId, slot: link.slot, outType: link.outType }, p ? { x: p.x + NODE_W + 80, y: p.y } : null);
    });

    vp.addEventListener(
        'wheel',
        e => {
            e.preventDefault();
            if (e.ctrlKey || !e.shiftKey) zoomAt(e.deltaY < 0 ? 1.1 : 1 / 1.1, e.clientX, e.clientY);
            else {
                stopPanAnim();
                wk.pan.x -= e.deltaY;
                applyTransform();
            }
            drawWires();
        },
        { passive: false },
    );

    vp.addEventListener('pointerdown', e => {
        wk.pointerType = e.pointerType || 'mouse';
        if (e.pointerType === 'touch') {
            // 第一根手指按下时清掉残留触点（手指在窗口外抬起时收不到 pointerup）
            if (e.isPrimary) touches.clear();
            touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
            if (touches.size === 2) return startPinch();
            if (touches.size > 2) return;
        }
        if (e.button === 2) return;
        if (wk.palette) {
            closePalette();
            wk.paletteClosedAt = performance.now();
        }
        if (e.target.closest('button, input, select, textarea, .qin-wk-linkbar, .qin-wk-zoom-hud')) return;
        const outPort = e.target.closest('[data-port-out]');
        const inRow = e.target.closest('[data-in-port]');
        const dragHead = e.target.closest('[data-drag]');
        const nodeEl = e.target.closest('[data-node]');
        if (outPort) return startConnect(e, outPort);
        // 接线模式：轻点目标输入口完成连接；按住拖动照常平移画布（目标可能在屏幕外）
        if (wk.linking && inRow) return startPan(e, { onTap: () => completeLink(inRow) });
        if (dragHead) return startDragNode(e, dragHead.dataset.drag);
        if (nodeEl) {
            selectNode(nodeEl.dataset.node);
            // 触屏上节点卡片能占半个屏幕：按在卡片上拖动也平移画布
            if (e.pointerType !== 'mouse') startPan(e);
            return;
        }
        startPan(e, {
            longPress: e.pointerType !== 'mouse',
            onTap: () => (wk.linking ? cancelLink() : deselect()),
        });
    });

    vp.addEventListener('dblclick', e => {
        if (e.target.closest('[data-node], .qin-wk-linkbar, .qin-wk-zoom-hud, .qin-wk-fab, .qin-wk-palette')) return;
        // 这次双击里的一下刚把搜索框关掉（比如长按弹出后马上点别处想收起）：别又弹出来
        if (performance.now() - wk.paletteClosedAt < 600) return;
        openPalette(e.clientX, e.clientY);
    });
    vp.addEventListener('contextmenu', e => {
        // 输入框里长按要能弹出系统的粘贴菜单
        if (e.target.closest('input, textarea, select, [contenteditable]')) return;
        // 触屏长按已经由长按计时器打开搜索，这里只拦掉系统菜单
        if (wk.pointerType !== 'mouse') return e.preventDefault();
        if (e.target.closest('[data-node], .qin-wk-palette')) return;
        e.preventDefault();
        openPalette(e.clientX, e.clientY);
    });
    vp.addEventListener('dragover', e => e.preventDefault());
    vp.addEventListener('drop', e => {
        e.preventDefault();
        const f = e.dataTransfer?.files?.[0];
        if (f) importFile(f);
    });

    if (!window.__qinWkKeysBound) {
        window.__qinWkKeysBound = true;
        document.addEventListener('keydown', e => {
            if (store.activeView !== 'workshop') return;
            // Esc 依次收起：菜单 → 接线模式 → 抽屉（节点搜索框自己处理 Esc）
            if (e.key === 'Escape' && !wk.palette) {
                if (wk.menuOpen) closeMenu(true);
                else if (wk.linking) cancelLink();
                else if (wk.sheet) closeSheet();
                return;
            }
            if (wk.menuOpen || isTyping()) return;
            if ((e.key === 'Delete' || e.key === 'Backspace') && wk.selected) {
                e.preventDefault();
                removeNode(wk.selected);
            } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
                e.preventDefault();
                if (e.shiftKey) redo();
                else undo();
                renderToolbar();
            } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
                e.preventDefault();
                redo();
                renderToolbar();
            } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                e.preventDefault();
                saveToLibrary();
            } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                runCanvas();
            } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd' && wk.selected) {
                e.preventDefault();
                duplicateNode(wk.selected);
            }
        });
    }
}

function selectNode(id) {
    if (wk.selected === id) return;
    wk.selected = id;
    document.querySelectorAll('.qin-wk-node.is-selected').forEach(n => n.classList.remove('is-selected'));
    document.querySelector(`[data-node="${CSS.escape(id)}"]`)?.classList.add('is-selected');
}

function deselect() {
    if (!wk.selected) return;
    wk.selected = '';
    document.querySelectorAll('.qin-wk-node.is-selected').forEach(n => n.classList.remove('is-selected'));
}

/**
 * 平移画布。onTap：没移动就抬起（轻点）时调用；longPress：触屏按住不动 520ms 弹出节点搜索。
 * 所有监听都按 pointerId 过滤，第二根手指的事件不会干扰这次交互。
 */
function startPan(e, { onTap = null, longPress = false } = {}) {
    const vp = document.getElementById('wk_viewport');
    stopPanAnim();
    const pid = e.pointerId;
    const sx = e.clientX;
    const sy = e.clientY;
    const ox = wk.pan.x;
    const oy = wk.pan.y;
    const slop = e.pointerType === 'mouse' ? TAP_SLOP_MOUSE : TAP_SLOP_TOUCH;
    let moved = false;
    let pressTimer = 0;
    vp.classList.add('is-panning');
    const move = ev => {
        if (ev.pointerId !== pid) return;
        const dx = ev.clientX - sx;
        const dy = ev.clientY - sy;
        if (!moved) {
            if (Math.hypot(dx, dy) < slop) return;
            moved = true;
            clearTimeout(pressTimer);
        }
        wk.pan.x = ox + dx;
        wk.pan.y = oy + dy;
        applyTransform();
    };
    const finish = () => {
        clearTimeout(pressTimer);
        vp.classList.remove('is-panning');
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', cancel);
        if (wk.interaction?.cancel === finish) wk.interaction = null;
    };
    const up = ev => {
        if (ev.pointerId !== pid) return;
        finish();
        if (!moved) onTap?.();
    };
    const cancel = ev => {
        if (ev.pointerId === pid) finish();
    };
    if (longPress) {
        pressTimer = setTimeout(() => {
            finish();
            navigator.vibrate?.(12);
            // 搜索框弹出在手指下面：抬手那一下的 click 不能直接点中列表里的节点
            wk.paletteGuardUntil = performance.now() + 450;
            // 接线模式里长按空白处：新建节点并直接接上
            const link = wk.linking;
            if (link) cancelLink();
            openPalette(sx, sy, link ? { fromId: link.fromId, slot: link.slot, outType: link.outType } : null);
        }, LONG_PRESS_MS);
    }
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    wk.interaction = { cancel: finish };
}

function startDragNode(e, id) {
    selectNode(id);
    const el = document.querySelector(`[data-node="${CSS.escape(id)}"]`);
    const start = { ...(wk.layout[id] || { x: 0, y: 0 }) };
    const pid = e.pointerId;
    const sx = e.clientX;
    const sy = e.clientY;
    let moved = false;
    const move = ev => {
        if (ev.pointerId !== pid) return;
        const dx = (ev.clientX - sx) / wk.zoom;
        const dy = (ev.clientY - sy) / wk.zoom;
        if (!moved && Math.abs(dx) + Math.abs(dy) > 2) {
            moved = true;
            pushHistory();
        }
        wk.layout[id] = { x: Math.round(start.x + dx), y: Math.round(start.y + dy) };
        if (el) {
            el.style.left = `${wk.layout[id].x}px`;
            el.style.top = `${wk.layout[id].y}px`;
        }
        drawWires();
    };
    const finish = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
        if (wk.interaction?.cancel === finish) wk.interaction = null;
        if (moved) scheduleSave();
    };
    const up = ev => {
        if (ev.pointerId === pid) finish();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    wk.interaction = { cancel: finish };
}

/**
 * 从输出口出发连线，两种手势：
 * - 按住拖到目标输入口（桌面习惯）；拖到空白处松手 → 打开节点搜索，新节点自动接上
 * - 轻点输出口 → 进入点选接线模式，再点一下亮起的输入口完成连接（手机上手指拖线很难对准）
 */
function startConnect(e, outPort) {
    e.preventDefault();
    const [fromId, slot] = outPort.dataset.portOut.split('|');
    const outType = outPort.dataset.outType || '*';
    const a = portCenter(outPort);
    const color = wireColor(outType);
    const pid = e.pointerId;
    const sx = e.clientX;
    const sy = e.clientY;
    const slop = e.pointerType === 'mouse' ? TAP_SLOP_MOUSE : TAP_SLOP_TOUCH;
    const sameSource = wk.linking && wk.linking.fromId === fromId && String(wk.linking.slot) === String(slot);
    let dragging = false;
    let lastTarget = null;
    const move = ev => {
        if (ev.pointerId !== pid) return;
        if (!dragging) {
            if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < slop) return;
            dragging = true;
            cancelLink();
        }
        drawWires({ a, b: clientToWorld(ev.clientX, ev.clientY), color });
        const hit = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('[data-in-port]');
        if (lastTarget && lastTarget !== hit) lastTarget.classList.remove('is-drop', 'is-drop-bad');
        if (hit) hit.classList.add(rowAccepts(hit, outType) ? 'is-drop' : 'is-drop-bad');
        lastTarget = hit;
    };
    const finish = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', cancel);
        lastTarget?.classList.remove('is-drop', 'is-drop-bad');
        if (wk.interaction?.cancel === abort) wk.interaction = null;
    };
    const abort = () => {
        finish();
        drawWires();
    };
    const cancel = ev => {
        if (ev.pointerId === pid) abort();
    };
    const up = ev => {
        if (ev.pointerId !== pid) return;
        finish();
        if (!dragging) {
            if (sameSource) cancelLink();
            else beginLink({ fromId, slot, outType, color });
            return;
        }
        const hit = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('[data-in-port]');
        if (!hit) {
            drawWires();
            openPalette(ev.clientX, ev.clientY, { fromId, slot, outType });
            return;
        }
        const [toId, toName] = hit.dataset.inPort.split('|');
        if (!rowAccepts(hit, outType)) {
            drawWires();
            showToast(tr(`「${toName}」需要 ${hit.dataset.inType}，接不上 ${outType}`, tr.format`“${toName}” requires ${hit.dataset.inType}, incompatible with ${outType}`), 'warn', 2600);
            return;
        }
        connect(fromId, slot, toId, toName);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    wk.interaction = { cancel: abort };
}
// ---------------------------------------------------------------- 点选接线模式
function beginLink(link) {
    closePalette();
    wk.linking = link;
    if (wk.pointerType !== 'mouse') navigator.vibrate?.(8);
    updateLinkHighlights();
}

function cancelLink() {
    if (!wk.linking) return;
    wk.linking = null;
    updateLinkHighlights();
}

function completeLink(row) {
    const link = wk.linking;
    if (!link || !row?.dataset.inPort) return;
    const [toId, toName] = row.dataset.inPort.split('|');
    if (toId === String(link.fromId)) {
        showToast(tr('不能把节点接回它自己', "A node cannot connect to itself"), 'warn', 2200);
        return;
    }
    if (!rowAccepts(row, link.outType)) {
        showToast(tr(`「${toName}」需要 ${row.dataset.inType}，接不上 ${link.outType}`, tr.format`“${toName}” requires ${row.dataset.inType}, incompatible with ${link.outType}`), 'warn', 2600);
        return;
    }
    // 抬手后浏览器还会补发一次 click：别让它落到输入口上，把刚接好的线又断开
    wk.clickGuardUntil = performance.now() + 400;
    wk.linking = null;
    if (wk.pointerType !== 'mouse') navigator.vibrate?.(10);
    connect(link.fromId, link.slot, toId, toName);
    updateLinkHighlights();
}

/** 接线模式下：能接的输入口亮起，一个都接不上的节点淡出，源输出口放大 */
function updateLinkHighlights() {
    let link = wk.linking;
    // 源节点没了（撤销、AI 改图、删除）：接线模式随之结束
    if (link && !wk.graph[link.fromId]) {
        wk.linking = null;
        link = null;
    }
    document.getElementById('wk_root')?.classList.toggle('is-linking', !!link);
    const nodesEl = document.getElementById('wk_nodes');
    if (nodesEl) {
        nodesEl.querySelectorAll('.is-link-ok, .is-link-dim, .is-link-src').forEach(el => el.classList.remove('is-link-ok', 'is-link-dim', 'is-link-src'));
        if (link) {
            for (const node of nodesEl.querySelectorAll('[data-node]')) {
                if (node.dataset.node === String(link.fromId)) continue;
                let any = false;
                for (const row of node.querySelectorAll('[data-in-port]')) {
                    if (!rowAccepts(row, link.outType)) continue;
                    row.classList.add('is-link-ok');
                    any = true;
                }
                if (!any) node.classList.add('is-link-dim');
            }
            nodesEl.querySelector(`[data-port-out="${CSS.escape(`${link.fromId}|${link.slot}`)}"]`)?.classList.add('is-link-src');
        }
    }
    renderLinkbar();
}

function renderLinkbar() {
    const bar = document.getElementById('wk_linkbar');
    if (!bar) return;
    const link = wk.linking;
    bar.hidden = !link;
    if (!link) {
        bar.innerHTML = '';
        return;
    }
    const count = document.querySelectorAll('#wk_nodes .qin-wk-row.is-link-ok').length;
    const type = escapeHtml(link.outType);
    bar.style.setProperty('--pc', link.color || wireColor(link.outType));
    bar.innerHTML = `<i class="qin-wk-linkbar-dot" aria-hidden="true"></i>
        <span>${count ? `<b>${type}</b> ${tr("点亮起的输入口 ·", "Click a highlighted input ·")} ${count} ${tr('处可接', 'compatible inputs')}` : tr(`画布上没有能接 <b>${type}</b> 的输入口`, tr.format`No input on the canvas accepts <b>${type}</b>`)}</span>
        <button type="button" class="qin-btn-xs qin-btn-accent" data-link="search">${icon('plus', 12)} ${tr("接新节点", "Connect new node")}</button>
        <button type="button" class="qin-btn-xs" data-link="cancel" aria-label="${tr("取消接线", "Cancel connection")}" title="${tr("取消接线（Esc）", "Cancel connection (Esc)")}">${icon('x', 12)}</button>`;
}

// ---------------------------------------------------------------- 双指缩放
function startPinch() {
    // 第二根手指落下：结束单指的平移 / 拖节点 / 拖线 / 长按计时，交给双指缩放
    wk.interaction?.cancel();
    wk.interaction = null;
    stopPanAnim();
    const [p1, p2] = [...touches.values()];
    if (!p1 || !p2) return;
    const mid = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
    pinch = {
        dist: Math.max(1, Math.hypot(p2.x - p1.x, p2.y - p1.y)),
        zoom: wk.zoom,
        world: clientToWorld(mid.x, mid.y),
    };
    document.getElementById('wk_viewport')?.classList.add('is-panning');
}

function onTouchMove(e) {
    if (e.pointerType !== 'touch' || !touches.has(e.pointerId)) return;
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (!pinch || touches.size < 2) return;
    const vp = document.getElementById('wk_viewport');
    if (!vp) return;
    const [p1, p2] = [...touches.values()];
    const r = vp.getBoundingClientRect();
    const midX = (p1.x + p2.x) / 2 - r.left;
    const midY = (p1.y + p2.y) / 2 - r.top;
    const dist = Math.max(1, Math.hypot(p2.x - p1.x, p2.y - p1.y));
    wk.zoom = Math.max(0.2, Math.min(2.2, pinch.zoom * (dist / pinch.dist)));
    // 捏合开始时两指中点下的那个画布点，始终跟着两指中点走：缩放和平移一次完成
    wk.pan.x = midX - pinch.world.x * wk.zoom;
    wk.pan.y = midY - pinch.world.y * wk.zoom;
    applyTransform();
}

function onTouchEnd(e) {
    if (e.pointerType !== 'touch') return;
    touches.delete(e.pointerId);
    if (pinch && touches.size < 2) {
        pinch = null;
        document.getElementById('wk_viewport')?.classList.remove('is-panning');
        drawWires();
    }
}

// ---------------------------------------------------------------- 节点搜索浮层
const LS_RECENT_NODES = 'qin_workshop_recent_nodes_v1';

function readRecentNodes() {
    try {
        const list = JSON.parse(localStorage.getItem(LS_RECENT_NODES) || '[]');
        return Array.isArray(list) ? list.filter(x => typeof x === 'string').slice(0, 8) : [];
    } catch {
        return [];
    }
}

function rememberRecentNode(cls) {
    try {
        localStorage.setItem(LS_RECENT_NODES, JSON.stringify([cls, ...readRecentNodes().filter(x => x !== cls)].slice(0, 8)));
    } catch {
        // ignore
    }
}

/** 不跟随指针打开节点搜索（＋按钮、接线提示条）：新节点放在可视区中央，或指定的画布坐标 */
function openPaletteAtCenter(link = null, at = null) {
    const vp = document.getElementById('wk_viewport');
    if (!vp) return;
    const r = vp.getBoundingClientRect();
    openPalette(r.left + r.width / 2 - 160, r.top + Math.min(72, r.height * 0.12), link, { at: at || viewCenterWorld() });
}

/**
 * @param {number} cx @param {number} cy 弹出位置（屏幕坐标），也是新节点默认落点
 * @param {{fromId:string, slot:number|string, outType:string}|null} link 新节点要自动接上的输出
 * @param {{at?:{x:number,y:number}}} [opts] at：新节点落点（画布坐标），覆盖 cx/cy
 */
function openPalette(cx, cy, link = null, { at = null } = {}) {
    closePalette();
    if (!wk.objectInfo) {
        showToast(wk.objectInfoLoading ? tr('正在读取 ComfyUI 节点定义…', "Loading ComfyUI node definitions…") : tr(`未连接 ComfyUI：${wk.objectInfoError || tr('请检查地址', "Check the URL")}`, tr.format`ComfyUI disconnected: ${wk.objectInfoError || tr('请检查地址', "Check the URL")}`), 'warn');
        return;
    }
    const vp = document.getElementById('wk_viewport');
    if (!vp) return;
    const r = vp.getBoundingClientRect();
    const world = at || clientToWorld(cx, cy);
    const el = document.createElement('div');
    el.className = 'qin-wk-palette';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', link ? tr(`添加可接收 ${link.outType} 的节点`, tr.format`Add a node accepting ${link.outType}`) : tr('添加节点', "Add node"));
    // 贴着指针弹出，但不出画布可视区（手机上 CSS 会把它改成底部面板，这里的坐标不生效）
    el.style.left = `${Math.max(8, Math.min(cx - r.left, r.width - 328))}px`;
    el.style.top = `${Math.max(8, Math.min(cy - r.top, r.height - 388))}px`;
    el.innerHTML = `<input class="qin-input" enterkeyhint="go" autocomplete="off" spellcheck="false" placeholder="${link ? tr(`搜索可接收 ${escapeHtml(link.outType)} 的节点…`, tr.format`Search nodes accepting ${escapeHtml(link.outType)}…`) : tr('搜索节点…', "Search nodes…")}" /><div class="qin-wk-palette-list"></div>`;
    vp.appendChild(el);
    wk.palette = el;
    const input = el.querySelector('input');
    const list = el.querySelector('.qin-wk-palette-list');
    const outs = link ? String(link.outType).split(',').map(s => s.trim()) : [];
    // 新节点上接哪个输入：先找同类型的输入口，再找通配输入口，最后找同类型的参数框
    const pickTarget = spec => {
        const inputs = spec?.inputs || [];
        const ports = inputs.filter(x => !x.isWidget);
        return (
            ports.find(x => String(x.type).split(',').some(t => outs.includes(t.trim()))) ||
            ports.find(x => typesCompatible(link.outType, x.type, { strict: true })) ||
            inputs.find(x => x.isWidget && typesCompatible(link.outType, x.type, { strict: true }))
        );
    };
    const acceptCache = new Map();
    const acceptsType = cls => {
        if (!link) return true;
        if (!acceptCache.has(cls)) acceptCache.set(cls, !!pickTarget(getNodeSpec(wk.objectInfo, cls)));
        return acceptCache.get(cls);
    };
    let hits = [];
    let recentCount = 0;
    let active = 0;
    const row = (h, i) =>
        `<button type="button" class="${i === active ? 'is-active' : ''}" data-i="${i}"><strong>${escapeHtml(h.def?.display_name || h.cls)}</strong><span>${escapeHtml(h.def?.category || '')}</span></button>`;
    const draw = () => {
        const q = input.value.trim();
        el.classList.toggle('has-query', !!q);
        // 带接线过滤时先全量搜索再筛：节点很多时，可接的节点可能排在前几百个之后
        const found = searchNodeTypes(q, link ? Infinity : 300).filter(h => acceptsType(h.cls));
        let recent = [];
        if (!q) {
            const info = wk.objectInfo || {};
            recent = readRecentNodes()
                .filter(cls => info[cls] && acceptsType(cls))
                .map(cls => ({ cls, def: info[cls] }));
        }
        const recentSet = new Set(recent.map(h => h.cls));
        hits = [...recent, ...found.filter(h => !recentSet.has(h.cls))].slice(0, 40);
        recentCount = Math.min(recent.length, hits.length);
        active = Math.min(active, Math.max(0, hits.length - 1));
        if (!hits.length) {
            list.innerHTML = `<div class="qin-wk-palette-empty">${q ? tr('没有匹配的节点', "No matching nodes") : link ? tr(`没有能接收 ${escapeHtml(link.outType)} 的节点`, tr.format`No nodes accept ${escapeHtml(link.outType)}`) : tr('没有可用的节点', "No nodes available")}</div>`;
            return;
        }
        list.innerHTML = recentCount
            ? `<div class="qin-wk-palette-label">${tr("最近使用", "Recently used")}</div>${hits.slice(0, recentCount).map(row).join('')}${
                  hits.length > recentCount ? `<div class="qin-wk-palette-label">${tr("全部节点", "All nodes")}</div>${hits.slice(recentCount).map((h, i) => row(h, i + recentCount)).join('')}` : ''
              }`
            : hits.map(row).join('');
    };
    const syncActive = () => {
        list.querySelectorAll('[data-i]').forEach(b => b.classList.toggle('is-active', Number(b.dataset.i) === active));
        list.querySelector(`[data-i="${active}"]`)?.scrollIntoView({ block: 'nearest' });
    };
    const pick = i => {
        const h = hits[i];
        if (!h) return;
        closePalette();
        // 指定了落点（＋按钮、接线提示条）就避开已有节点；指针位置弹出的照原位放
        const newId = addNode(h.cls, at ? freeSpot(world) : world);
        if (!newId) return;
        rememberRecentNode(h.cls);
        if (link) {
            const target = pickTarget(getNodeSpec(wk.objectInfo, h.cls));
            if (target) connect(link.fromId, link.slot, newId, target.name);
        }
        revealNode(newId);
    };
    input.addEventListener('input', () => {
        active = 0;
        draw();
    });
    input.addEventListener('keydown', e => {
        if (e.isComposing) return;
        if (e.key === 'ArrowDown') {
            active = Math.min(hits.length - 1, active + 1);
            syncActive();
            e.preventDefault();
        } else if (e.key === 'ArrowUp') {
            active = Math.max(0, active - 1);
            syncActive();
            e.preventDefault();
        } else if (e.key === 'Enter') {
            e.preventDefault();
            pick(active);
        } else if (e.key === 'Escape') {
            // 只关搜索框，不要连带取消接线 / 收起抽屉
            e.stopPropagation();
            closePalette();
            vp.focus({ preventScroll: true });
        }
    });
    list.addEventListener('click', e => {
        // 长按弹出时搜索框就在手指下面：抬手那一下不算点选
        if (performance.now() < wk.paletteGuardUntil) return;
        const b = e.target.closest('[data-i]');
        if (b) pick(Number(b.dataset.i));
    });
    el.addEventListener('pointerdown', e => e.stopPropagation());
    el.addEventListener('wheel', e => e.stopPropagation());
    draw();
    // 触屏上不自动弹键盘：先让人看见列表，想搜再点输入框
    if (matchMedia('(pointer: fine)').matches) input.focus({ preventScroll: true });
}

function closePalette() {
    dismissElement(wk.palette, { translate: '0 -4px', scale: 0.97, duration: 150 });
    wk.palette = null;
}

// ---------------------------------------------------------------- 底部状态栏：问题 / 运行 / 产出
function renderStatus() {
    const el = document.getElementById('wk_status');
    if (!el) return;
    const allIssues = [...wk.runIssues.map(i => ({ ...i, run: true })), ...wk.issues];
    const errCount = allIssues.filter(i => i.level === 'error').length;
    const nodeCount = Object.keys(wk.graph).length;
    const outputs = wk.outputs.slice(0, 12);
    el.innerHTML = `
        <div class="qin-wk-status-bar">
            <button type="button" class="qin-wk-status-toggle" data-st="toggle">${icon(wk.statusOpen ? 'chevronDown' : 'chevronUp', 12)}</button>
            <span class="qin-meta-dim">${nodeCount} ${tr('个节点', 'nodes')} · ${wk.objectInfoLoading ? tr('读取节点定义中…', "Loading node definitions…") : wk.objectInfo ? `ComfyUI ${escapeHtml(currentComfyUrl().replace(/^https?:\/\//, ''))}` : `<span style="color:var(--danger)">${tr("未连接 ComfyUI", "ComfyUI disconnected")}</span>`}</span>
            ${
                wk.running
                    ? `<span class="qin-wk-run-chip">${icon('zap', 12)} ${tr('运行中', 'Running')}${wk.runNode ? ` · #${escapeHtml(wk.runNode)} ${escapeHtml(wk.graph[wk.runNode]?._meta?.title || wk.graph[wk.runNode]?.class_type || '')}` : ''}${wk.runProgress?.max ? ` ${wk.runProgress.value}/${wk.runProgress.max}` : ''}</span>`
                    : wk.lastRunError
                      ? `<span class="qin-wk-run-chip is-fail">${icon('alert', 12)} ${escapeHtml(wk.lastRunError.slice(0, 80))}</span>`
                      : ''
            }
            <span style="flex:1"></span>
            ${errCount ? `<span class="qin-badge" style="color:var(--danger);border-color:var(--danger-border);">${errCount} ${tr("个问题", "issues")}</span>` : nodeCount ? `<span class="qin-badge" style="color:var(--ok);">${tr("校验通过", "Validation passed")}</span>` : ''}
            ${errCount || wk.lastRunError ? `<button type="button" class="qin-btn-xs qin-btn-accent" data-st="ai_fix">${icon('bot', 12)} ${tr("让 AI 修复", "Ask AI to fix")}</button>` : ''}
        </div>
        ${
            wk.statusOpen && (allIssues.length || outputs.length || wk.objectInfoError)
                ? `<div class="qin-wk-status-body">
                    ${wk.objectInfoError ? `<div class="qin-wk-issue">${icon('alert', 12)} ${tr('读取节点定义失败：', 'Failed to read node definitions: ')}${escapeHtml(wk.objectInfoError)}${/未授权的上游来源/.test(wk.objectInfoError) ? tr('（到「连接 → AI 伙伴」把该地址加入信任来源）', " (Add this address to trusted sources in Connections → AI assistant)") : ''}</div>` : ''}
                    ${allIssues
                        .slice(0, 30)
                        .map(
                            i => `<div class="qin-wk-issue" data-goto="${escapeHtml(String(i.nodeId || ''))}">
                                ${icon('alert', 12)} ${i.run ? ('<span class="qin-badge">' + tr("运行报错", "Run errors") + '</span>') : ''}
                                ${i.nodeId ? `<strong>#${escapeHtml(String(i.nodeId))} ${escapeHtml(wk.graph[i.nodeId]?._meta?.title || wk.graph[i.nodeId]?.class_type || '')}</strong>` : ''}
                                <span>${escapeHtml(i.message)}</span>
                            </div>`,
                        )
                        .join('')}
                    ${wk.lastTraceback ? `<details class="qin-wk-trace"><summary>${tr("Python 报错堆栈（末尾）", "Python error stack (tail)")}</summary><pre class="qin-md-pre">${escapeHtml(wk.lastTraceback)}</pre></details>` : ''}
                    ${
                        outputs.length
                            ? `<div class="qin-wk-outputs">${outputs
                                  .map(o =>
                                      o.mediaType === 'video'
                                          ? `<button type="button" data-open-media="${escapeHtml(o.id)}"><video src="${escapeHtml(o.url)}" muted></video></button>`
                                          : `<button type="button" data-open-media="${escapeHtml(o.id)}"><img src="${escapeHtml(o.url)}" loading="lazy" /></button>`,
                                  )
                                  .join('')}<span class="qin-meta-dim">${tr("产出已保存在本地素材库", "Outputs saved to local asset library")}</span></div>`
                            : ''
                    }
                </div>`
                : ''
        }`;
    el.querySelector('[data-st="toggle"]')?.addEventListener('click', () => {
        wk.statusOpen = !wk.statusOpen;
        renderStatus();
    });
    el.querySelector('[data-st="ai_fix"]')?.addEventListener('click', () => workshopChat?.send('运行或校验报错了，请定位并修复；修复后重新校验，再用临时试跑验证。'));
    el.querySelectorAll('[data-goto]').forEach(row =>
        row.addEventListener('click', () => {
            const id = row.dataset.goto;
            if (!id || !wk.layout[id]) return;
            selectNode(id);
            const vp = document.getElementById('wk_viewport').getBoundingClientRect();
            wk.pan.x = vp.width / 2 - (wk.layout[id].x + NODE_W / 2) * wk.zoom;
            wk.pan.y = vp.height / 3 - wk.layout[id].y * wk.zoom;
            applyTransform();
        }),
    );
    el.querySelectorAll('[data-open-media]').forEach(b =>
        b.addEventListener('click', () => {
            const item = wk.outputs.find(o => o.id === b.dataset.openMedia) || store.gallery.find(g => g.id === b.dataset.openMedia);
            if (item) openLightbox(item, { onSendToVideo: () => ctxRef?.sendItemToVideo(item), onSendToDirector: () => ctxRef?.sendItemToDirector?.(item) });
        }),
    );
}

// ---------------------------------------------------------------- 运行
function handleRunEvent(ev) {
    if (ev.type !== 'run') return;
    if (ev.phase === 'start') {
        wk.running = true;
        wk.runNode = '';
        wk.runProgress = null;
        wk.cachedNodes = new Set();
        wk.lastRunError = '';
        wk.lastTraceback = '';
        wk.runIssues = [];
    } else if (ev.phase === 'progress') {
        if (ev.kind === 'node' && ev.node) {
            wk.runNode = ev.node;
            wk.runProgress = null;
        }
        if (ev.kind === 'progress' && ev.max) {
            if (ev.node) wk.runNode = ev.node;
            wk.runProgress = { value: ev.value, max: ev.max };
        }
        if (ev.kind === 'cached' && Array.isArray(ev.nodes)) ev.nodes.forEach(n => wk.cachedNodes.add(String(n)));
    } else if (ev.phase === 'done') {
        wk.running = false;
        wk.runNode = '';
        wk.runProgress = null;
        refreshRuns();
    } else if (ev.phase === 'error') {
        wk.running = false;
        wk.runNode = '';
        wk.lastRunError = ev.error || tr('运行失败', "Run failed");
        wk.runIssues = ev.issues || [];
        wk.statusOpen = true;
        refreshRuns();
    }
    if (ev.phase === 'progress') {
        // 采样每一步都会来事件：只切换节点状态类与进度条，不重建 DOM（保持用户正在编辑的参数框焦点）
        updateRunHighlight();
        renderStatus();
        return;
    }
    renderCanvas();
    renderStatus();
    renderToolbar();
}

function updateRunHighlight() {
    const nodesEl = document.getElementById('wk_nodes');
    if (!nodesEl) return;
    nodesEl.querySelectorAll('.qin-wk-node').forEach(el => {
        const id = el.dataset.node;
        const running = wk.runNode === id;
        el.classList.toggle('is-running', running);
        el.classList.toggle('is-cached', wk.cachedNodes.has(id));
        let bar = el.querySelector('.qin-wk-node-prog');
        const pct = running && wk.runProgress?.max ? Math.round((wk.runProgress.value / wk.runProgress.max) * 100) : 0;
        if (pct && !bar) {
            bar = document.createElement('div');
            bar.className = 'qin-wk-node-prog';
            bar.innerHTML = '<div></div>';
            el.querySelector('.qin-wk-node-head')?.after(bar);
        }
        if (bar) {
            if (pct) bar.firstElementChild.style.width = `${pct}%`;
            else bar.remove();
        }
    });
    drawWires();
}

async function runCanvas() {
    if (wk.running || !Object.keys(wk.graph).length) return;
    await ensureObjectInfo();
    validateNow();
    const errs = wk.issues.filter(i => i.level === 'error');
    if (errs.length && !confirm(tr(`静态校验发现 ${errs.length} 个问题（已在画布标红）。仍然提交到 ComfyUI 吗？\n\n建议点底部「让 AI 修复」。`, tr.format`Validation found ${errs.length} issues (highlighted on canvas). Submit to ComfyUI anyway?\\n\\nConsider Ask AI to fix at the bottom.`))) {
        renderShellParts();
        return;
    }
    wk.runAbort = new AbortController();
    wk.running = true;
    renderToolbar();
    try {
        await studioApi.agentRun(
            { graph: wk.graph, comfyUrl: currentComfyUrl(), sessionId: workshopChat?.session?.id || '', note: `手动运行 · ${wk.name}`, source: '节点工坊' },
            {
                signal: wk.runAbort.signal,
                onEvent: ev => {
                    if (ev.type === 'run') {
                        handleRunEvent(ev);
                    } else if (ev.type === 'media') {
                        wk.outputs.unshift(ev.item);
                        store.prependGalleryItem(ev.item);
                        renderStatus();
                    } else if (ev.type === 'result') {
                        if (!ev.result.ok) {
                            wk.lastTraceback = ev.result.traceback_tail || '';
                            showToast(tr(`运行失败：${ev.result.error}`, tr.format`Run failed: ${ev.result.error}`), 'error', 6000);
                        } else showToast(tr(`运行完成，${ev.result.outputs.length} 个产出已保存到本地素材库`, tr.format`Run completed. ${ev.result.outputs.length} outputs saved to the local asset library.`), 'success');
                    } else if (ev.type === 'error') {
                        wk.lastRunError = ev.error;
                        showToast(ev.error, 'error', 6000);
                    }
                },
            },
        );
    } catch (err) {
        if (err?.name !== 'AbortError') showToast(err?.message || tr('运行失败', "Run failed"), 'error');
    } finally {
        wk.running = false;
        wk.runNode = '';
        wk.runAbort = null;
        renderShellParts();
    }
}

// ---------------------------------------------------------------- AI 伙伴
function getWorkshopChat() {
    if (workshopChat) return workshopChat;
    workshopChat = createAgentChat({
        kind: 'workshop',
        containerId: 'wk_agent_chat',
        get placeholder() { return tr('让 AI 搭工作流、查报错、加节点、调参数…（Enter 发送）', "Ask AI to build workflows, debug, add nodes, or adjust parameters… (Enter to send)"); },
        get emptyText() { return tr('我能直接读写这张画布：搜索节点、连线、查模型文件名、校验、运行并检查结果。报错了就让我来修。', "I can edit this canvas directly: search nodes, connect, find models, validate, run and inspect outputs. Ask me to fix errors."); },
        quickPrompts: ['帮我搭一个 SDXL 文生图工作流', '检查当前工作流有什么问题并修复', '解释一下这个工作流每一步在做什么'],
        getComfyUrl: () => currentComfyUrl(),
        prepare: async () => {
            await ensureObjectInfo();
            validateNow();
            const errs = [...wk.runIssues, ...wk.issues].filter(i => i.level === 'error');
            const sel = wk.selected && wk.graph[wk.selected] ? `用户当前选中节点：#${wk.selected} ${wk.graph[wk.selected].class_type}` : '';
            const lines = [
                `画布工作流名称：${wk.name}${wk.workflowId ? `（本地库 ID ${wk.workflowId}）` : '（未保存到本地库）'}`,
                `连接的 ComfyUI：${currentComfyUrl()}${wk.objectInfo ? '' : `（节点定义读取失败：${wk.objectInfoError || '未知'}）`}`,
                sel,
                errs.length ? `当前问题（${errs.length}）：\n${errs.slice(0, 15).map(i => `- ${i.nodeId ? `#${i.nodeId} ` : ''}${i.message}`).join('\n')}` : '当前静态校验：无错误',
                wk.lastRunError ? `最近一次运行报错：${wk.lastRunError}` : '',
                wk.lastTraceback ? `报错堆栈末尾：\n${wk.lastTraceback.slice(-1200)}` : '',
            ].filter(Boolean);
            return { graph: wk.graph, contextText: lines.join('\n') };
        },
        onGraph: graph => {
            pushHistory();
            wk.graph = cloneGraph(graph);
            wk.runIssues = [];
            afterGraphChange();
            renderToolbar();
        },
        onIssues: issues => {
            wk.runIssues = issues.filter(i => i.level === 'error' && wk.graph[i.nodeId]);
            renderCanvas();
            renderStatus();
        },
        onRunEvent: ev => handleRunEvent({ ...ev, type: 'run' }),
        onMedia: item => {
            wk.outputs.unshift(item);
            renderStatus();
        },
        onOpenMedia: item => openLightbox(item, { onSendToVideo: () => ctxRef?.sendItemToVideo(item) }),
        onSessionChange: session => {
            if (session?.graph && Object.keys(session.graph).length) {
                loadGraph(session.graph, { layout: session.layout, keepName: true, workflowId: session.workflowId || '' });
                if (session.comfyUrl) wk.comfyUrl = session.comfyUrl;
            } else scheduleSave();
        },
    });
    return workshopChat;
}

/** 供其它页面调用：把一个工作流送进节点工坊 */
export function openGraphInWorkshop(graph, name = '外部工作流') {
    wk.restored = true;
    loadGraph(graph, { name, workflowId: '' });
}
