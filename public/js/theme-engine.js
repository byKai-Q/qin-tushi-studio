/**
 * Qin图视工作室 —— 完整 ST 级 UI 主题引擎与可视化外观工坊
 * 特性：
 * - 6 套精选内置大师级主题（纯净亮白 / 羊皮暖纸 / Qin 暖黄纸 V2 / 卡布奇诺 / 深邃曜石 / Qin 极致暗夜）
 * - 完整可视化自定义：色彩板、剧场阅读宽度、正文字号、行高、圆角、字体、无框纯纸张流、隐藏头像、背景壁纸与毛玻璃模糊、自定义 CSS
 * - 支持另存为独立账号主题 JSON（持久化至 data/users/<uid>/themes/）、导入/导出（兼容 SillyTavern 主题 JSON 字段！）
 */

import { t as tr } from './i18n.js';
import { store } from './state.js';
import { studioApi } from './api.js';
import { escapeHtml, downloadTextFile, readFileAsDataUrl } from './canvas-utils.js';
import { icon } from './icons.js';
import { showToast } from './ui-kit.js';
import { dismissElement, runThemeTransition } from './motion.js';

export const FONT_PRESETS = [
    { id: 'sans', get label() { return tr("现代无衬线 (Inter / 雅黑)", "Modern Sans (Inter / YaHei)"); }, stack: "'Inter', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei UI', sans-serif" },
    { id: 'serif', get label() { return tr("书卷宋体 (Noto Serif / 宋体 · 适合长文阅读)", "Book Serif (Noto Serif / Songti, for long-form reading)"); }, stack: "'Noto Serif SC', 'Source Han Serif SC', 'Songti SC', 'SimSun', Georgia, serif" },
    { id: 'kai', get label() { return tr("雅致楷体 (楷体 · 轻小说感)", "Elegant Kai (Kai style, for light novels)"); }, stack: "'LXGW WenKai', 'Kaiti SC', 'STKaiti', 'KaiTi', serif" },
    { id: 'mono', get label() { return tr("极客等宽 (JetBrains Mono)", "Monospace (JetBrains Mono)"); }, stack: "'JetBrains Mono', 'Cascadia Code', Consolas, monospace" },
];

/**
 * 氛围背景（scene）：主题除了色值，还可以带一层「材质」
 * - kind：aurora（暗房极光，深色）/ mist（白瓷晨雾，浅色）/ none
 * - motion：光斑是否缓慢流动；blur：玻璃面板的背景模糊半径；grain：胶片颗粒；intensity：光斑强度
 * 光斑配色写在 experience.css 里，跟随 kind 切换；面板通透度沿用 layout.surfaceOpacity
 */
export const SCENE_KINDS = [
    { id: 'none', get label() { return tr("无（纯色底）", "None (solid background)"); } },
    { id: 'aurora', get label() { return tr("暗房极光 · 冷光流动", "Darkroom Aurora · cool glowing light"); } },
    { id: 'mist', get label() { return tr("白瓷晨雾 · 暖雾流动", "Porcelain Mist · warm flowing mist"); } },
];

export function normalizeScene(raw) {
    const kind = SCENE_KINDS.some(k => k.id === raw?.kind) ? raw.kind : 'none';
    if (kind === 'none') return null;
    const num = (v, min, max, fb) => (Number.isFinite(Number(v)) ? Math.max(min, Math.min(max, Number(v))) : fb);
    return {
        kind,
        motion: raw.motion !== false,
        grain: raw.grain !== false,
        blur: num(raw.blur, 0, 40, 26),
        intensity: num(raw.intensity, 0.2, 1.4, 1),
    };
}

export const BUILTIN_THEMES = [
    {
        id: 'darkroom_aurora',
        builtin: true,
        signature: true,
        pair: 'porcelain_mist',
        name: '暗房极光 (Darkroom Aurora)',
        tagline: '深夜暗房漏进一束极光：磨砂玻璃面板，冷光缓缓流动，琥珀色点睛',
        baseMode: 'dark',
        colors: {
            bgApp: '#07080c',
            bgSurface: '#14161d',
            bgSurface2: '#1c1f29',
            bgStage: '#050609',
            border: '#2e3242',
            textPrimary: '#eceef5',
            textSecondary: '#a4a9b9',
            textQuote: '#ffc47c',
            textItalic: '#9ba2b5',
            accent: '#f2a545',
            primaryBtnBg: '#f4f1ea',
            primaryBtnFg: '#0b0c10',
        },
        layout: {
            chatWidthPx: 840,
            fontSizePx: 15,
            lineHeight: 1.8,
            radiusPx: 10,
            fontPreset: 'sans',
            customFont: '',
            borderlessChat: false,
            hideAvatars: false,
            compactMode: false,
            surfaceOpacity: 0.58,
            bgImageUrl: '',
            bgBlurPx: 0,
            bgDimOpacity: 0,
        },
        scene: { kind: 'aurora', motion: true, grain: true, blur: 26, intensity: 1 },
        customCss: '',
    },
    {
        id: 'porcelain_mist',
        builtin: true,
        signature: true,
        pair: 'darkroom_aurora',
        name: '白瓷晨雾 (Porcelain Mist)',
        tagline: '清晨薄雾里的一件白瓷：通透磨砂玻璃，暖雾流动，朱砂红点睛',
        baseMode: 'light',
        colors: {
            bgApp: '#f1eee9',
            bgSurface: '#fcfbf9',
            bgSurface2: '#f2efea',
            bgStage: '#e6e2db',
            border: '#d8d2c8',
            textPrimary: '#1b1916',
            textSecondary: '#59544c',
            textQuote: '#b0402b',
            textItalic: '#6e675d',
            accent: '#cf4b31',
            primaryBtnBg: '#1d1b18',
            primaryBtnFg: '#fcfbf9',
        },
        layout: {
            chatWidthPx: 840,
            fontSizePx: 15,
            lineHeight: 1.8,
            radiusPx: 10,
            fontPreset: 'sans',
            customFont: '',
            borderlessChat: false,
            hideAvatars: false,
            compactMode: false,
            surfaceOpacity: 0.62,
            bgImageUrl: '',
            bgBlurPx: 0,
            bgDimOpacity: 0,
        },
        scene: { kind: 'mist', motion: true, grain: true, blur: 28, intensity: 1 },
        customCss: '',
    },
    {
        id: 'studio_graphite',
        builtin: true,
        pair: 'studio_concrete',
        name: '石墨 · 深色 (Graphite)',
        baseMode: 'dark',
        colors: {
            bgApp: '#161616',
            bgSurface: '#1f1f1f',
            bgSurface2: '#262626',
            bgStage: '#0e0e0e',
            border: '#2e2e2e',
            textPrimary: '#dcdcdc',
            textSecondary: '#a0a0a0',
            textQuote: '#e0b36a',
            textItalic: '#9a9a9a',
            accent: '#d99a3c',
            primaryBtnBg: '#d0d0d0',
            primaryBtnFg: '#161616',
        },
        layout: {
            chatWidthPx: 820,
            fontSizePx: 14.5,
            lineHeight: 1.75,
            radiusPx: 8,
            fontPreset: 'sans',
            customFont: '',
            borderlessChat: false,
            hideAvatars: false,
            compactMode: false,
            surfaceOpacity: 1,
            bgImageUrl: '',
            bgBlurPx: 0,
            bgDimOpacity: 0,
        },
        customCss: '',
    },
    {
        id: 'studio_concrete',
        builtin: true,
        pair: 'studio_graphite',
        name: '水泥 · 浅色 (Concrete)',
        baseMode: 'light',
        colors: {
            bgApp: '#e4e4e2',
            bgSurface: '#f4f4f2',
            bgSurface2: '#eaeae8',
            bgStage: '#d6d6d3',
            border: '#d0d0cb',
            textPrimary: '#1c1c1a',
            textSecondary: '#4e4e4a',
            textQuote: '#8a5a12',
            textItalic: '#6a6a64',
            accent: '#b3761b',
            primaryBtnBg: '#2a2a28',
            primaryBtnFg: '#f4f4f2',
        },
        layout: {
            chatWidthPx: 820,
            fontSizePx: 14.5,
            lineHeight: 1.75,
            radiusPx: 8,
            fontPreset: 'sans',
            customFont: '',
            borderlessChat: false,
            hideAvatars: false,
            compactMode: false,
            surfaceOpacity: 1,
            bgImageUrl: '',
            bgBlurPx: 0,
            bgDimOpacity: 0,
        },
        customCss: '',
    },
    {
        id: 'porcelain_light',
        builtin: true,
        pair: 'obsidian_dark',
        name: '纯净亮白 (Porcelain Light)',
        baseMode: 'light',
        colors: {
            bgApp: '#f5f6f8',
            bgSurface: '#ffffff',
            bgSurface2: '#f8f9fb',
            bgStage: '#eff1f5',
            border: '#e2e6ed',
            textPrimary: '#111827',
            textSecondary: '#475467',
            textQuote: '#1d4ed8',
            textItalic: '#64748b',
            accent: '#2563eb',
            primaryBtnBg: '#111827',
            primaryBtnFg: '#ffffff',
        },
        layout: {
            chatWidthPx: 820,
            fontSizePx: 14.5,
            lineHeight: 1.75,
            radiusPx: 10,
            fontPreset: 'sans',
            customFont: '',
            borderlessChat: false,
            hideAvatars: false,
            compactMode: false,
            surfaceOpacity: 1,
            bgImageUrl: '',
            bgBlurPx: 0,
            bgDimOpacity: 0,
        },
        customCss: '',
    },
    {
        id: 'parchment_lite',
        builtin: true,
        name: '羊皮暖纸 (Parchment Lite)',
        baseMode: 'light',
        colors: {
            bgApp: '#ede8d8',
            bgSurface: '#f7f3e6',
            bgSurface2: '#efe9d7',
            bgStage: '#e6e0ce',
            border: '#d8cfb8',
            textPrimary: '#2c251d',
            textSecondary: '#5f5548',
            textQuote: '#8c4a1c',
            textItalic: '#706556',
            accent: '#8a5a2b',
            primaryBtnBg: '#3a3026',
            primaryBtnFg: '#faf6eb',
        },
        layout: {
            chatWidthPx: 840,
            fontSizePx: 15,
            lineHeight: 1.82,
            radiusPx: 8,
            fontPreset: 'sans',
            customFont: '',
            borderlessChat: true,
            hideAvatars: false,
            compactMode: false,
            surfaceOpacity: 0.96,
            bgImageUrl: '',
            bgBlurPx: 0,
            bgDimOpacity: 0,
        },
        customCss: '',
    },
    {
        id: 'qin_paper_yellow',
        builtin: true,
        name: 'Qin 护眼暖黄纸 (Qin Paper Yellow)',
        baseMode: 'light',
        colors: {
            bgApp: '#e9e2cc',
            bgSurface: '#f3edda',
            bgSurface2: '#ebe4cf',
            bgStage: '#e2dac2',
            border: '#d3c8ab',
            textPrimary: '#262119',
            textSecondary: '#5a5143',
            textQuote: '#7c4319',
            textItalic: '#6d6251',
            accent: '#785028',
            primaryBtnBg: '#2e271f',
            primaryBtnFg: '#f5efe0',
        },
        layout: {
            chatWidthPx: 860,
            fontSizePx: 15.5,
            lineHeight: 1.85,
            radiusPx: 8,
            fontPreset: 'serif',
            customFont: '',
            borderlessChat: true,
            hideAvatars: false,
            compactMode: false,
            surfaceOpacity: 0.96,
            bgImageUrl: '',
            bgBlurPx: 0,
            bgDimOpacity: 0,
        },
        customCss: '',
    },
    {
        id: 'cappuccino',
        builtin: true,
        name: '卡布奇诺 (Cappuccino)',
        baseMode: 'light',
        colors: {
            bgApp: '#eae3dc',
            bgSurface: '#f6f1ec',
            bgSurface2: '#eee7e0',
            bgStage: '#e3dad1',
            border: '#d5c9be',
            textPrimary: '#2e241f',
            textSecondary: '#65564d',
            textQuote: '#7d4427',
            textItalic: '#786960',
            accent: '#7c533c',
            primaryBtnBg: '#3b2e26',
            primaryBtnFg: '#faf5f0',
        },
        layout: {
            chatWidthPx: 820,
            fontSizePx: 15,
            lineHeight: 1.8,
            radiusPx: 10,
            fontPreset: 'sans',
            customFont: '',
            borderlessChat: true,
            hideAvatars: false,
            compactMode: false,
            surfaceOpacity: 0.96,
            bgImageUrl: '',
            bgBlurPx: 0,
            bgDimOpacity: 0,
        },
        customCss: '',
    },
    {
        id: 'obsidian_dark',
        builtin: true,
        pair: 'porcelain_light',
        name: '深邃曜石 (Obsidian Dark)',
        baseMode: 'dark',
        colors: {
            bgApp: '#0d0e11',
            bgSurface: '#15171c',
            bgSurface2: '#1b1d24',
            bgStage: '#090a0d',
            border: '#272a34',
            textPrimary: '#f3f4f6',
            textSecondary: '#9ca3af',
            textQuote: '#93c5fd',
            textItalic: '#94a3b8',
            accent: '#3b82f6',
            primaryBtnBg: '#f3f4f6',
            primaryBtnFg: '#111216',
        },
        layout: {
            chatWidthPx: 820,
            fontSizePx: 14.5,
            lineHeight: 1.78,
            radiusPx: 10,
            fontPreset: 'sans',
            customFont: '',
            borderlessChat: false,
            hideAvatars: false,
            compactMode: false,
            surfaceOpacity: 1,
            bgImageUrl: '',
            bgBlurPx: 0,
            bgDimOpacity: 0,
        },
        customCss: '',
    },
    {
        id: 'qin_ultra_dark',
        builtin: true,
        pair: 'qin_paper_yellow',
        name: 'Qin 极致暗夜 (Qin Ultra Dark)',
        baseMode: 'dark',
        colors: {
            bgApp: '#060709',
            bgSurface: '#0f1014',
            bgSurface2: '#15171d',
            bgStage: '#040507',
            border: '#22242d',
            textPrimary: '#e5e7eb',
            textSecondary: '#8b93a3',
            textQuote: '#c7d2fe',
            textItalic: '#828b9c',
            accent: '#60a5fa',
            primaryBtnBg: '#e5e7eb',
            primaryBtnFg: '#0a0b0e',
        },
        layout: {
            chatWidthPx: 860,
            fontSizePx: 15,
            lineHeight: 1.82,
            radiusPx: 8,
            fontPreset: 'sans',
            customFont: '',
            borderlessChat: true,
            hideAvatars: false,
            compactMode: false,
            surfaceOpacity: 0.96,
            bgImageUrl: '',
            bgBlurPx: 0,
            bgDimOpacity: 0,
        },
        customCss: '',
    },
];

function hexToRgb(hex) {
    const clean = String(hex || '').replace('#', '').trim();
    if (clean.length === 3) {
        return [
            parseInt(clean[0] + clean[0], 16),
            parseInt(clean[1] + clean[1], 16),
            parseInt(clean[2] + clean[2], 16),
        ];
    }
    if (clean.length >= 6) {
        return [
            parseInt(clean.slice(0, 2), 16),
            parseInt(clean.slice(2, 4), 16),
            parseInt(clean.slice(4, 6), 16),
        ];
    }
    return null;
}

function rgbaWithOpacity(hex, opacity = 1) {
    const rgb = hexToRgb(hex);
    if (!rgb || opacity >= 0.995) return hex;
    return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${Math.max(0.25, Math.min(1, Number(opacity) || 1)).toFixed(2)})`;
}

export function getAllThemes() {
    return [...BUILTIN_THEMES, ...(store.customThemes || [])];
}

export function getActiveThemeProfile() {
    const ui = store.config.uiTheme;
    if (ui && ui.colors && ui.layout) return ui;
    // 没保存过主题的用户直接用招牌主题
    const id = store.config.theme === 'light' ? 'porcelain_mist' : 'darkroom_aurora';
    return JSON.parse(JSON.stringify(BUILTIN_THEMES.find(t => t.id === id) || BUILTIN_THEMES[0]));
}

/** 深浅快速切换的目标：优先主题自带的配对，其次是另一种基底的招牌主题 */
export function pairedThemeFor(profile) {
    const isDark = profile?.baseMode === 'dark';
    const builtinPair = BUILTIN_THEMES.find(t => t.id === profile?.pair && t.baseMode !== profile?.baseMode);
    return builtinPair || BUILTIN_THEMES.find(t => t.id === (isDark ? 'porcelain_mist' : 'darkroom_aurora')) || BUILTIN_THEMES[0];
}

const SCENE_LAYER_ID = 'qin_scene';
const SCENE_LONG_EDGE = 320;
const SCENE_FRAME_MS = 84; // ~12fps：34~53s 缓慢呼吸光斑每帧位移仅 1~2px，肉眼顺滑且彻底告别 240Hz 全屏空转
const sceneMotionPreference = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');

const SCENE_PALETTES = {
    aurora: {
        baseStops: [[0, '#0a0c15'], [0.62, '#07080c'], [1, '#050507']],
        baseRadials: [
            { cx: 0.12, cy: -0.08, rx: 1.2, ry: 0.8, rgb: [22, 33, 77], a: 1, stop: 0.58 },
            { cx: 1.0, cy: 0.0, rx: 0.9, ry: 0.7, rgb: [36, 18, 60], a: 1, stop: 0.55 },
        ],
        blobs: [
            { rgb: [25, 195, 176], a: 0.6 },
            { rgb: [122, 92, 255], a: 0.56 },
            { rgb: [217, 70, 143], a: 0.3 },
            { rgb: [242, 165, 69], a: 0.28 },
        ],
        ribbon1: { rgb: [64, 232, 190], a: 0.34 },
        ribbon2: { rgb: [140, 110, 255], a: 0.28 },
        ribbonCurtain: true,
        ribbonTop: 0.02,
        ribbonHeight: 0.5,
        ribbonRotate: (-9 * Math.PI) / 180,
        ribbonDur: 27,
        vignette: { rgb: [0, 0, 0], a: 0.62 },
    },
    mist: {
        baseStops: [[0, '#f8f5f0'], [0.55, '#f2eee8'], [1, '#ebe6de']],
        baseRadials: [
            { cx: 0.88, cy: -0.06, rx: 0.9, ry: 0.7, rgb: [255, 244, 230], a: 1, stop: 0.6 },
        ],
        blobs: [
            { rgb: [255, 190, 150], a: 0.9 },
            { rgb: [210, 196, 255], a: 0.82 },
            { rgb: [178, 216, 255], a: 0.85 },
            { rgb: [190, 234, 210], a: 0.8 },
        ],
        ribbon1: { rgb: [255, 255, 255], a: 0.85 },
        ribbon2: { rgb: [255, 224, 196], a: 0.55 },
        ribbonCurtain: false,
        ribbonTop: 0.44,
        ribbonHeight: 0.46,
        ribbonRotate: (5 * Math.PI) / 180,
        ribbonDur: 38,
        vignette: { rgb: [110, 90, 70], a: 0.12 },
    },
};

const sceneEngine = {
    layer: null,
    canvas: null,
    ctx: null,
    kind: '',
    motion: true,
    intensity: 1,
    cw: 0,
    ch: 0,
    timer: 0,
    startTime: 0,
    cacheKey: '',
    baseCanvas: null,
    blobSprites: [],
    ribbonSprite: null,
    vignetteCanvas: null,
    bodyObserver: null,
    dialogObservers: new Map(),
    resizeTimer: 0,
};

function makeOffscreen(w, h) {
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round(w));
    cv.height = Math.max(1, Math.round(h));
    return cv;
}

function rgbaStr(rgb, a) {
    return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${a})`;
}

function drawEllipticalRadial(ctx, cx, cy, rx, ry, rgb, a, stop = 0.74) {
    if (rx <= 0 || ry <= 0) return;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(rx, ry);
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    g.addColorStop(0, rgbaStr(rgb, a));
    g.addColorStop(stop, rgbaStr(rgb, 0));
    g.addColorStop(1, rgbaStr(rgb, 0));
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, 1, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
}

/** 预烘焙当前主题与画布尺寸的静态基底、4 团光斑贴图、光带贴图与暗角贴图；运行帧仅做轻量 drawImage 合成 */
function rebuildSceneCache(kind, cw, ch) {
    const key = `${kind}:${cw}x${ch}`;
    if (sceneEngine.cacheKey === key && sceneEngine.baseCanvas) return;
    const pal = SCENE_PALETTES[kind] || SCENE_PALETTES.aurora;

    // 1. 静态基底（线性渐变 + 环境色晕）
    const baseCanvas = makeOffscreen(cw, ch);
    const bctx = baseCanvas.getContext('2d', { alpha: false });
    const lin = bctx.createLinearGradient(0, 0, 0, ch);
    for (const [stop, color] of pal.baseStops) lin.addColorStop(stop, color);
    bctx.fillStyle = lin;
    bctx.fillRect(0, 0, cw, ch);
    for (const r of pal.baseRadials) {
        drawEllipticalRadial(bctx, r.cx * cw, r.cy * ch, r.rx * cw, r.ry * ch, r.rgb, r.a, r.stop);
    }

    // 2. 4 团柔光球预烘焙精灵（128×128，同色 Alpha→0 避免浅色主题灰边）
    const blobSprites = pal.blobs.map(({ rgb, a }) => {
        const sp = makeOffscreen(128, 128);
        const sctx = sp.getContext('2d');
        const g = sctx.createRadialGradient(64, 64, 0, 64, 64, 64);
        g.addColorStop(0, rgbaStr(rgb, a));
        g.addColorStop(0.74, rgbaStr(rgb, 0));
        g.addColorStop(1, rgbaStr(rgb, 0));
        sctx.fillStyle = g;
        sctx.fillRect(0, 0, 128, 128);
        return sp;
    });

    // 3. 极光光带 / 晨雾光带预烘焙精灵
    const rw = 384;
    const rh = 128;
    const ribbonSprite = makeOffscreen(rw, rh);
    const rctx = ribbonSprite.getContext('2d');
    drawEllipticalRadial(rctx, rw * 0.36, rh * 0.52, rw * 0.48, rh * 0.24, pal.ribbon1.rgb, pal.ribbon1.a, 0.7);
    drawEllipticalRadial(rctx, rw * 0.66, rh * 0.4, rw * 0.4, rh * 0.2, pal.ribbon2.rgb, pal.ribbon2.a, 0.7);
    if (pal.ribbonCurtain) {
        // 极光竖向光幕条纹遮罩（离线烘焙一次，运行期零 mask RenderPass）
        const mask = makeOffscreen(rw, rh);
        const mctx = mask.getContext('2d');
        mctx.save();
        mctx.translate(rw * 0.5, rh * 0.5);
        mctx.rotate((6 * Math.PI) / 180);
        const stripe = Math.max(6, rw / 38);
        for (let x = -rw; x < rw; x += stripe) {
            const g = mctx.createLinearGradient(x, 0, x + stripe, 0);
            g.addColorStop(0, 'rgba(0,0,0,1)');
            g.addColorStop(0.39, 'rgba(0,0,0,1)');
            g.addColorStop(0.65, 'rgba(0,0,0,0.55)');
            g.addColorStop(1, 'rgba(0,0,0,1)');
            mctx.fillStyle = g;
            mctx.fillRect(x, -rh, stripe + 0.5, rh * 2);
        }
        mctx.restore();
        rctx.globalCompositeOperation = 'destination-in';
        rctx.drawImage(mask, 0, 0);
        rctx.globalCompositeOperation = 'source-over';
    }

    // 4. 边缘暗角
    const vignetteCanvas = makeOffscreen(cw, ch);
    const vctx = vignetteCanvas.getContext('2d');
    vctx.save();
    vctx.translate(cw * 0.5, ch * 0.32);
    vctx.scale(cw * 1.3, ch * 1.0);
    const vg = vctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    vg.addColorStop(0, rgbaStr(pal.vignette.rgb, 0));
    vg.addColorStop(0.52, rgbaStr(pal.vignette.rgb, 0));
    vg.addColorStop(1, rgbaStr(pal.vignette.rgb, pal.vignette.a));
    vctx.fillStyle = vg;
    vctx.fillRect(-2, -2, 4, 4);
    vctx.restore();

    sceneEngine.cacheKey = key;
    sceneEngine.baseCanvas = baseCanvas;
    sceneEngine.blobSprites = blobSprites;
    sceneEngine.ribbonSprite = ribbonSprite;
    sceneEngine.vignetteCanvas = vignetteCanvas;
}

function syncSceneCanvasSize() {
    if (!sceneEngine.canvas || typeof window === 'undefined') return false;
    const vw = Math.max(1, window.innerWidth || 1440);
    const vh = Math.max(1, window.innerHeight || 900);
    const ratio = SCENE_LONG_EDGE / Math.max(vw, vh);
    const cw = Math.max(120, Math.round(vw * ratio));
    const ch = Math.max(120, Math.round(vh * ratio));
    if (cw !== sceneEngine.canvas.width || ch !== sceneEngine.canvas.height) {
        sceneEngine.cw = cw;
        sceneEngine.ch = ch;
        sceneEngine.canvas.width = cw;
        sceneEngine.canvas.height = ch;
        return true;
    }
    sceneEngine.cw = cw;
    sceneEngine.ch = ch;
    return false;
}

function breathePingPong(sec, dur, delay = 0) {
    return 0.5 - 0.5 * Math.cos(((sec - delay) / dur) * Math.PI);
}

function renderSceneFrame(nowMs) {
    if (!sceneEngine.ctx || !sceneEngine.kind) return;
    syncSceneCanvasSize();
    const { ctx, cw, ch, kind, intensity } = sceneEngine;
    if (!cw || !ch) return;
    rebuildSceneCache(kind, cw, ch);

    const pal = SCENE_PALETTES[kind] || SCENE_PALETTES.aurora;
    const sec = Math.max(0, (nowMs - sceneEngine.startTime) * 0.001);
    const vmax = Math.max(cw, ch) / 100;

    // 1. 基底
    ctx.globalAlpha = 1;
    ctx.drawImage(sceneEngine.baseCanvas, 0, 0);

    // 2. 4 团缓慢漂移的光斑（几何路径与原 CSS 保持一致）
    const blobAlpha = Math.max(0, Math.min(1, 0.72 * intensity));
    if (blobAlpha > 0.001) {
        ctx.globalAlpha = blobAlpha;
        const defs = [
            { sp: sceneEngine.blobSprites[0], bx: 14 * vmax, by: 8 * vmax, d: 64 * vmax, dx: 22 * vmax, dy: 14 * vmax, s0: 1, s1: 1.18, dur: 34, delay: 0 },
            { sp: sceneEngine.blobSprites[1], bx: cw - 11 * vmax, by: 7 * vmax, d: 70 * vmax, dx: -18 * vmax, dy: 20 * vmax, s0: 1.05, s1: 0.86, dur: 41, delay: -9 },
            { sp: sceneEngine.blobSprites[2], bx: cw - 24 * vmax, by: ch, d: 64 * vmax, dx: -24 * vmax, dy: -16 * vmax, s0: 0.95, s1: 1.16, dur: 47, delay: -21 },
            { sp: sceneEngine.blobSprites[3], bx: 10 * vmax, by: ch + 2 * vmax, d: 56 * vmax, dx: 20 * vmax, dy: -18 * vmax, s0: 1, s1: 0.9, dur: 53, delay: -33 },
        ];
        for (const b of defs) {
            const p = breathePingPong(sec, b.dur, b.delay);
            const cx = b.bx + b.dx * p;
            const cy = b.by + b.dy * p;
            const size = b.d * (b.s0 + (b.s1 - b.s0) * p);
            ctx.drawImage(b.sp, cx - size * 0.5, cy - size * 0.5, size, size);
        }
    }

    // 3. 极光光幕 / 晨雾光带
    const ribbonAlpha = Math.max(0, Math.min(1, 0.85 * intensity));
    if (ribbonAlpha > 0.001 && sceneEngine.ribbonSprite) {
        const p = breathePingPong(sec, pal.ribbonDur, 0);
        // 与 qinRibbon 0% -> 50% -> 100% 关键帧分段插值一致
        let tx, ty, sx, sy;
        if (p <= 0.5) {
            const u = p * 2;
            tx = -0.05 + 0.07 * u;
            ty = 0.04 * u;
            sx = 1 + 0.08 * u;
            sy = 0.82 + 0.3 * u;
        } else {
            const u = (p - 0.5) * 2;
            tx = 0.02 + 0.04 * u;
            ty = 0.04 - 0.06 * u;
            sx = 1.08 - 0.13 * u;
            sy = 1.12 - 0.22 * u;
        }
        const rw = cw * 1.5;
        const rh = ch * pal.ribbonHeight;
        const rcx = cw * 0.5 + tx * rw;
        const rcy = ch * (pal.ribbonTop + pal.ribbonHeight * 0.5) + ty * rh;
        ctx.save();
        ctx.globalAlpha = ribbonAlpha;
        ctx.translate(rcx, rcy);
        ctx.rotate(pal.ribbonRotate);
        ctx.scale(sx, sy);
        ctx.drawImage(sceneEngine.ribbonSprite, -rw * 0.5, -rh * 0.5, rw, rh);
        ctx.restore();
    }

    // 4. 边缘暗角
    ctx.globalAlpha = 1;
    ctx.drawImage(sceneEngine.vignetteCanvas, 0, 0);
}

function isCoveredByOverlay() {
    if (typeof document === 'undefined' || !document.body) return false;
    return Boolean(document.querySelector('body > .qin-auth-gate, body > .qin-modal-backdrop, dialog[open]'));
}

function shouldAnimateScene() {
    if (typeof document === 'undefined') return false;
    if (!sceneEngine.layer || !sceneEngine.layer.isConnected || !sceneEngine.ctx) return false;
    if (document.hidden || isCoveredByOverlay()) return false;
    return true;
}

function stopSceneLoop() {
    if (sceneEngine.timer) {
        clearInterval(sceneEngine.timer);
        sceneEngine.timer = 0;
    }
}

function resetSceneCache() {
    sceneEngine.cacheKey = '';
    sceneEngine.baseCanvas = null;
    sceneEngine.blobSprites = [];
    sceneEngine.ribbonSprite = null;
    sceneEngine.vignetteCanvas = null;
}

function setSceneCanvasReady(ready, { canvasFailed = false } = {}) {
    sceneEngine.canvas?.classList.toggle('is-ready', ready);
    document.documentElement.classList.toggle('qin-scene-fallback', canvasFailed);
}

function useStaticScene({ canvasFailed = false } = {}) {
    stopSceneLoop();
    sceneEngine.ctx = null;
    resetSceneCache();
    setSceneCanvasReady(false, { canvasFailed });
}

function paintScene() {
    try {
        if (!sceneEngine.ctx || sceneEngine.ctx.isContextLost?.()) {
            useStaticScene({ canvasFailed: true });
            return;
        }
        renderSceneFrame(performance.now());
        setSceneCanvasReady(true);
    } catch {
        // 2D Canvas 资源分配失败时，用静态主题背景接管，避免不完整的画布盖住底图。
        useStaticScene({ canvasFailed: true });
    }
}

function startSceneCanvas() {
    if (!sceneEngine.canvas) return;
    if (!sceneEngine.motion || sceneMotionPreference?.matches) {
        useStaticScene();
        return;
    }
    try {
        sceneEngine.ctx = sceneEngine.canvas.getContext('2d');
    } catch {
        useStaticScene({ canvasFailed: true });
        return;
    }
    paintScene();
    syncScenePlayback();
}

function syncScenePlayback() {
    if (shouldAnimateScene()) {
        if (!sceneEngine.timer) {
            sceneEngine.timer = setInterval(() => {
                if (!shouldAnimateScene()) {
                    stopSceneLoop();
                    return;
                }
                paintScene();
            }, SCENE_FRAME_MS);
        }
    } else {
        stopSceneLoop();
    }
}

function syncDialogObservers() {
    if (typeof document === 'undefined' || !document.body || typeof MutationObserver === 'undefined') return;
    const dialogs = new Set(document.querySelectorAll('dialog'));
    for (const [dlg, obs] of sceneEngine.dialogObservers) {
        if (!dialogs.has(dlg)) {
            obs.disconnect();
            sceneEngine.dialogObservers.delete(dlg);
        }
    }
    for (const dlg of dialogs) {
        if (!sceneEngine.dialogObservers.has(dlg)) {
            const obs = new MutationObserver(() => syncScenePlayback());
            obs.observe(dlg, { attributes: true, attributeFilter: ['open'] });
            sceneEngine.dialogObservers.set(dlg, obs);
        }
    }
}

function attachSceneObservers() {
    if (typeof document === 'undefined' || !document.body || typeof MutationObserver === 'undefined') return;
    if (!sceneEngine.bodyObserver) {
        sceneEngine.bodyObserver = new MutationObserver(() => {
            syncDialogObservers();
            syncScenePlayback();
        });
        sceneEngine.bodyObserver.observe(document.body, { childList: true });
    }
    syncDialogObservers();
}

function destroySceneLayer() {
    stopSceneLoop();
    clearTimeout(sceneEngine.resizeTimer);
    if (sceneEngine.bodyObserver) {
        sceneEngine.bodyObserver.disconnect();
        sceneEngine.bodyObserver = null;
    }
    for (const obs of sceneEngine.dialogObservers.values()) obs.disconnect();
    sceneEngine.dialogObservers.clear();
    document.getElementById(SCENE_LAYER_ID)?.remove();
    sceneEngine.layer = null;
    sceneEngine.canvas = null;
    sceneEngine.ctx = null;
    sceneEngine.kind = '';
    sceneEngine.cw = 0;
    sceneEngine.ch = 0;
    sceneEngine.startTime = 0;
    resetSceneCache();
    setSceneCanvasReady(false);
}

/** 标签页切到后台时给 <html> 挂上 qin-page-hidden，并立即停掉氛围 Canvas 定时渲染省下 GPU */
function syncPageVisibility() {
    if (typeof document === 'undefined' || !document.documentElement) return;
    document.documentElement.classList.toggle('qin-page-hidden', Boolean(document.hidden));
    syncScenePlayback();
}
if (typeof document !== 'undefined') {
    syncPageVisibility();
    document.addEventListener('visibilitychange', syncPageVisibility);
    sceneMotionPreference?.addEventListener('change', startSceneCanvas);
}
if (typeof window !== 'undefined') {
    window.addEventListener('resize', () => {
        if (!sceneEngine.canvas) return;
        clearTimeout(sceneEngine.resizeTimer);
        sceneEngine.resizeTimer = setTimeout(() => {
            if (sceneEngine.ctx) paintScene();
        }, 160);
    }, { passive: true });
}

/** 氛围背景层：单张低分 Canvas（长边 320px，12fps 合成全部光斑/光带/暗角）+ 原生分辨率胶片颗粒 */
function ensureSceneLayer(kind, motion, intensity) {
    let layer = document.getElementById(SCENE_LAYER_ID);
    if (!layer || !layer.querySelector('.qin-scene-canvas')) {
        layer?.remove();
        layer = document.createElement('div');
        layer.id = SCENE_LAYER_ID;
        layer.className = 'qin-scene';
        layer.setAttribute('aria-hidden', 'true');
        layer.innerHTML = '<canvas class="qin-scene-canvas"></canvas><i class="qin-scene-grain"></i>';
        document.body.prepend(layer);
    }
    layer.dataset.kind = kind;
    const canvas = layer.querySelector('.qin-scene-canvas');
    if (sceneEngine.canvas !== canvas) {
        canvas.addEventListener('contextlost', () => {
            // 保留 2D Canvas 的默认行为，让浏览器尝试恢复上下文。
            if (sceneEngine.canvas === canvas) useStaticScene({ canvasFailed: true });
        });
        canvas.addEventListener('contextrestored', () => {
            if (sceneEngine.canvas !== canvas) return;
            resetSceneCache();
            startSceneCanvas();
        });
    }
    sceneEngine.layer = layer;
    sceneEngine.canvas = canvas;
    sceneEngine.kind = kind;
    sceneEngine.motion = Boolean(motion);
    sceneEngine.intensity = Number.isFinite(Number(intensity)) ? Number(intensity) : 1;
    if (!sceneEngine.startTime) sceneEngine.startTime = performance.now();
    attachSceneObservers();
    startSceneCanvas();
    return layer;
}

/**
 * 将任意主题配置实时注入到 DOM CSS 变量与自定义 <style> 中
 */
export function applyThemeProfileToDom(profile) {
    if (!profile) return;
    const mode = profile.baseMode === 'dark' ? 'dark' : 'light';
    const root = document.documentElement;
    root.setAttribute('data-theme', mode);

    const c = profile.colors || {};
    const l = profile.layout || {};
    // 壁纸优先于氛围背景；两者都没有时面板保持不透明
    const scene = l.bgImageUrl ? null : normalizeScene(profile.scene);
    const op = l.bgImageUrl
        ? Math.min(0.95, Number(l.surfaceOpacity ?? 0.88))
        : scene
          ? Math.max(0.35, Math.min(1, Number(l.surfaceOpacity ?? 0.6)))
          : Number(l.surfaceOpacity ?? 1);

    const setVar = (name, val) => {
        if (val !== undefined && val !== null && val !== '') root.style.setProperty(name, String(val));
    };

    setVar('--bg-app', c.bgApp);
    setVar('--bg-sidebar', rgbaWithOpacity(c.bgSurface, op));
    setVar('--bg-topbar', rgbaWithOpacity(c.bgSurface, Math.min(0.94, op)));
    setVar('--bg-surface', rgbaWithOpacity(c.bgSurface, op));
    setVar('--bg-surface-2', rgbaWithOpacity(c.bgSurface2, op));
    // 不透明版本：伸出玻璃表面的浮层、节点卡片、「减少透明度」时用
    setVar('--bg-surface-solid', c.bgSurface);
    setVar('--bg-surface-2-solid', c.bgSurface2);
    setVar('--bg-stage', c.bgStage);
    setVar('--bg-input', rgbaWithOpacity(c.bgSurface, Math.min(1, op + 0.04)));
    setVar('--bg-code', c.bgSurface2);
    // 卡片与分隔线的半透明细描边由样式表按深浅基底给出；主题「分割线色」只用于输入框等控件描边
    root.style.removeProperty('--border-subtle');
    setVar('--border-default', c.border);
    setVar('--text-primary', c.textPrimary);
    setVar('--text-secondary', c.textSecondary);
    setVar('--text-quote', c.textQuote || c.accent);
    setVar('--text-italic', c.textItalic || c.textSecondary);
    setVar('--accent', c.accent);
    setVar('--accent-hover', c.accent);
    const accRgb = hexToRgb(c.accent);
    if (accRgb) {
        setVar('--accent-soft', `rgba(${accRgb[0]}, ${accRgb[1]}, ${accRgb[2]}, ${mode === 'dark' ? 0.13 : 0.12})`);
        setVar('--accent-border', `rgba(${accRgb[0]}, ${accRgb[1]}, ${accRgb[2]}, 0.4)`);
        // 按强调色亮度决定其上的文字颜色：亮色强调（如暗色主题的琥珀）配深字，深色强调配白字
        const accLuma = 0.299 * accRgb[0] + 0.587 * accRgb[1] + 0.114 * accRgb[2];
        setVar('--accent-fg', accLuma > 150 ? '#161616' : '#ffffff');
    }
    setVar('--btn-primary-bg', c.primaryBtnBg);
    setVar('--btn-primary-hover', c.primaryBtnBg);
    setVar('--btn-primary-fg', c.primaryBtnFg);
    setVar('--brand-mark-bg', c.primaryBtnBg);
    setVar('--brand-mark-fg', c.primaryBtnFg);

    // 排版变量
    const fontObj = FONT_PRESETS.find(f => f.id === l.fontPreset) || FONT_PRESETS[0];
    const fontStack = l.customFont?.trim() ? `'${l.customFont.trim()}', ${fontObj.stack}` : fontObj.stack;
    setVar('--rp-font-family', fontStack);
    setVar('--rp-chat-width', `${Math.max(520, Math.min(1400, Number(l.chatWidthPx) || 840))}px`);
    setVar('--rp-font-size', `${Math.max(12, Math.min(24, Number(l.fontSizePx) || 15))}px`);
    setVar('--rp-line-height', `${Math.max(1.3, Math.min(2.3, Number(l.lineHeight) || 1.8))}`);
    // 只写基准圆角，sm / lg / xl 由样式表按比例推导，保证内外嵌套圆角随滑杆一起协调变化
    const radiusPx = Number(l.radiusPx);
    setVar('--radius-md', `${Math.max(0, Math.min(20, Number.isFinite(radiusPx) ? radiusPx : 8))}px`);
    root.style.removeProperty('--radius-lg');

    root.classList.toggle('qin-chat-borderless', Boolean(l.borderlessChat));
    root.classList.toggle('qin-hide-avatars', Boolean(l.hideAvatars));
    root.classList.toggle('qin-compact-ui', Boolean(l.compactMode));
    root.classList.toggle('qin-has-wallpaper', Boolean(l.bgImageUrl));

    // 全局背景图与毛玻璃暗化层
    let bgLayer = document.getElementById('qin_theme_bg_layer');
    if (l.bgImageUrl) {
        if (!bgLayer) {
            bgLayer = document.createElement('div');
            bgLayer.id = 'qin_theme_bg_layer';
            bgLayer.className = 'qin-theme-bg-layer';
            document.body.prepend(bgLayer);
        }
        bgLayer.style.backgroundImage = `url("${l.bgImageUrl}")`;
        bgLayer.style.filter = `blur(${Number(l.bgBlurPx) || 0}px)`;
        bgLayer.style.setProperty('--bg-dim', String(Math.max(0, Math.min(0.85, Number(l.bgDimOpacity) || 0))));
    } else if (bgLayer) {
        bgLayer.remove();
    }

    // 氛围背景 + 玻璃材质
    root.classList.toggle('qin-has-scene', Boolean(scene));
    root.classList.toggle('qin-scene-still', Boolean(scene && !scene.motion));
    // 注意别和颗粒层元素 .qin-scene-grain 同名：同名类挂到 <html> 上会命中它的 display:none，整页消失
    root.classList.toggle('qin-has-grain', Boolean(scene?.grain));
    if (scene || l.bgImageUrl) {
        const blur = scene ? scene.blur : Math.max(14, Number(l.bgBlurPx) || 0);
        root.dataset.material = blur > 0 ? 'glass' : 'tint';
        root.style.setProperty('--glass-blur', `${blur}px`);
    } else {
        delete root.dataset.material;
        root.style.removeProperty('--glass-blur');
    }
    if (scene) {
        ensureSceneLayer(scene.kind, scene.motion, scene.intensity);
        root.dataset.scene = scene.kind;
        root.style.setProperty('--scene-intensity', String(scene.intensity));
    } else {
        destroySceneLayer();
        delete root.dataset.scene;
        root.style.removeProperty('--scene-intensity');
    }

    // 自定义 CSS 注入
    let cssTag = document.getElementById('qin_user_custom_css');
    if (!cssTag) {
        cssTag = document.createElement('style');
        cssTag.id = 'qin_user_custom_css';
        document.head.appendChild(cssTag);
    }
    cssTag.textContent = String(profile.customCss || '');

    try {
        localStorage.setItem('qin_studio_theme_profile', JSON.stringify(profile));
    } catch {
        // ignore
    }
}

/**
 * 导入主题 JSON（原生 qin-ui-theme 或自动兼容 SillyTavern 主题 JSON！）
 */
export function normalizeImportedThemeJson(raw, fallbackName = '导入主题') {
    if (!raw || typeof raw !== 'object') throw new Error(tr("无效的主题 JSON", "Invalid theme JSON"));
    if (raw.format === 'qin-ui-theme' && raw.colors && raw.layout) {
        return {
            ...raw,
            id: undefined,
            builtin: false,
            signature: undefined,
            tagline: undefined,
            name: String(raw.name || fallbackName),
        };
    }
    // 兼容 SillyTavern 导出的 Theme JSON
    if (raw.main_text_color || raw.blur_tint_color || raw.chat_tint_color) {
        const toHex = (val, fb) => {
            if (!val) return fb;
            if (String(val).startsWith('#')) return String(val).slice(0, 7);
            const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(String(val));
            if (m) {
                const h = n => Math.max(0, Math.min(255, Number(n))).toString(16).padStart(2, '0');
                return `#${h(m[1])}${h(m[2])}${h(m[3])}`;
            }
            return fb;
        };
        const bgApp = toHex(raw.blur_tint_color || raw.smart_theme_bg_color, '#ede8d8');
        const rgb = hexToRgb(bgApp) || [240, 236, 224];
        const luma = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
        const isDark = luma < 128;
        const base = JSON.parse(JSON.stringify(BUILTIN_THEMES.find(t => t.id === (isDark ? 'obsidian_dark' : 'parchment_lite'))));
        base.id = undefined;
        base.builtin = false;
        base.name = String(raw.name || fallbackName.replace(/\.json$/i, ''));
        base.colors.bgApp = bgApp;
        base.colors.bgSurface = toHex(raw.chat_tint_color || raw.smart_theme_surface_color, base.colors.bgSurface);
        base.colors.textPrimary = toHex(raw.main_text_color, base.colors.textPrimary);
        base.colors.textQuote = toHex(raw.quote_text_color, base.colors.textQuote);
        base.colors.textItalic = toHex(raw.italics_text_color, base.colors.textItalic);
        base.colors.border = toHex(raw.border_color, base.colors.border);
        if (Number(raw.font_scale) > 0) base.layout.fontSizePx = Math.round(15 * Number(raw.font_scale));
        if (Number(raw.chat_width) >= 40 && Number(raw.chat_width) <= 100) {
            base.layout.chatWidthPx = Math.round((Number(raw.chat_width) / 100) * 1240);
        }
        base.customCss = String(raw.custom_css || '');
        return base;
    }
    throw new Error(tr("未能识别主题格式，请导入 Qin 主题 JSON 或 SillyTavern 主题 JSON", "Unrecognized theme format. Import Qin or SillyTavern theme JSON."));
}

/**
 * 打开完整的 ST 级可视化「主题与外观工坊」模态弹窗
 */
function themeDisplayName(theme, compact = false) {
    const name = theme.name || '';
    const match = name.match(/\s*[(（]([^)）]*)[)）]\s*$/);
    const shortName = match ? name.slice(0, match.index) : name;
    if (theme.builtin && match) return tr(compact ? shortName : name, match[1]);
    return compact ? shortName : name;
}

function themeDisplayTagline(theme) {
    if (!theme.builtin) return theme.tagline || '';
    const english = {
        darkroom_aurora: 'Aurora light in a midnight darkroom: frosted glass, flowing cool glows and amber accents.',
        porcelain_mist: 'Porcelain in the morning mist: frosted glass, flowing warm mist and vermilion accents.',
    }[theme.id];
    return tr(theme.tagline || '', english || theme.tagline || '');
}

export function openThemeStudioModal() {
    const old = document.getElementById('qin_theme_modal');
    if (old) old.remove();

    const modal = document.createElement('div');
    modal.id = 'qin_theme_modal';
    modal.className = 'qin-modal-backdrop';

    const draw = () => {
        const cur = getActiveThemeProfile();
        const all = getAllThemes();
        const isCustomSaved = (store.customThemes || []).some(t => t.id === cur.id);
        const c = cur.colors;
        const l = cur.layout;
        const sceneCfg = normalizeScene(cur.scene);

        modal.innerHTML = `
            <div class="qin-dialog-card" style="width:min(820px, 95vw);max-height:90dvh;overflow-y:auto;">
                <div class="qin-modal-header">
                    <div>
                        <h3>${tr("外观与主题", "Appearance and themes")}</h3>
                        <span class="qin-meta-dim">${tr("调整即时生效，可导入 SillyTavern 主题 JSON", "Changes apply instantly. SillyTavern theme JSON can be imported.")}</span>
                    </div>
                    <button type="button" class="qin-icon-btn" data-close="1">${icon('x', 15)}</button>
                </div>

                <!-- 预设主题切换与 JSON 导入导出 -->
                <div class="qin-box" style="margin-top:0;">
                    <div class="qin-field-bar" style="margin-bottom:8px;">
                        <span>${tr("主题", "Theme")}</span>
                        <div class="qin-btn-group">
                            <button type="button" class="qin-btn-xs" id="thm_import_btn">${icon('upload', 11)} ${tr("导入主题 JSON", "Import theme JSON")}</button>
                            <button type="button" class="qin-btn-xs" id="thm_export_btn">${icon('download', 11)} ${tr("导出 JSON", "Export JSON")}</button>
                            <button type="button" class="qin-btn-xs qin-btn-accent" id="thm_save_new_btn">${icon('save', 11)} ${tr("另存为新主题", "Save as new theme")}</button>
                            ${isCustomSaved ? `<button type="button" class="qin-btn-xs is-danger" id="thm_del_btn">${icon('trash', 11)}</button>` : ''}
                            <input type="file" id="thm_import_file" accept=".json" hidden />
                        </div>
                    </div>
                    <div id="thm_swatches">
                        <div class="qin-theme-heroes">
                            ${all
                                .filter(t => t.signature)
                                .map(
                                    t => `
                                <button type="button" class="qin-theme-hero ${cur.id === t.id ? 'is-active' : ''}" data-thm-id="${escapeHtml(t.id)}" data-kind="${escapeHtml(t.scene?.kind || 'none')}" aria-pressed="${cur.id === t.id}">
                                    <span class="qin-theme-hero-art" aria-hidden="true">
                                        <i class="is-a"></i><i class="is-b"></i><i class="is-c"></i>
                                        <span class="qin-theme-hero-glass"><b></b><b></b><b style="background:${escapeHtml(t.colors.accent)}"></b></span>
                                    </span>
                                    <span class="qin-theme-hero-text">
                                        <strong>${escapeHtml(themeDisplayName(t, true))}<em>${t.baseMode === 'dark' ? tr("深色", "Dark") : tr("浅色", "Light")}</em></strong>
                                        <small>${escapeHtml(themeDisplayTagline(t))}</small>
                                    </span>
                                    ${cur.id === t.id ? `<span class="qin-theme-hero-check">${icon('check', 12)}</span>` : ''}
                                </button>`,
                                )
                                .join('')}
                        </div>
                        <div class="qin-theme-swatches">
                            ${all
                                .filter(t => !t.signature)
                                .map(
                                    t => `
                                <button type="button" class="qin-theme-swatch ${cur.id === t.id ? 'is-active' : ''}" data-thm-id="${escapeHtml(t.id)}" aria-pressed="${cur.id === t.id}">
                                    <span class="qin-swatch-preview" style="background:${escapeHtml(t.colors.bgApp)};border-color:${escapeHtml(t.colors.border)};">
                                        <i style="background:${escapeHtml(t.colors.bgSurface)};"></i>
                                        <i style="background:${escapeHtml(t.colors.accent)};"></i>
                                        <i style="background:${escapeHtml(t.colors.textPrimary)};"></i>
                                    </span>
                                    <span class="qin-swatch-name" title="${escapeHtml(themeDisplayName(t))}">${escapeHtml(themeDisplayName(t, true))}</span>
                                </button>
                            `,
                                )
                                .join('')}
                        </div>
                    </div>
                </div>

                <!-- 材质与氛围：任何主题都能叠加流动光斑 + 玻璃面板 -->
                <div class="qin-box">
                    <div class="qin-field-bar" style="margin-bottom:10px;">
                        <strong>${tr("材质与氛围", "Materials and atmosphere")}</strong>
                        <span class="qin-meta-dim">${l.bgImageUrl ? tr("已使用自定义壁纸，氛围背景暂停", "Atmospheric background is paused while custom wallpaper is active") : tr("流动光斑 + 磨砂玻璃面板，任何主题都能叠加", "Add flowing glows and frosted glass panels to any theme")}</span>
                    </div>
                    <div class="qin-two-col" style="gap:12px;">
                        <div style="display:flex;flex-direction:column;gap:10px;">
                            <label class="qin-field">
                                <span>${tr("氛围背景", "Atmospheric background")}</span>
                                <select class="qin-select" id="thm_scene_kind">
                                    ${SCENE_KINDS.map(k => `<option value="${k.id}" ${(sceneCfg?.kind || 'none') === k.id ? 'selected' : ''}>${escapeHtml(k.label)}</option>`).join('')}
                                </select>
                            </label>
                            <div class="qin-check-row">
                                <label class="qin-check-mini"><input type="checkbox" id="thm_scene_motion" ${sceneCfg?.motion !== false ? 'checked' : ''} ${sceneCfg ? '' : 'disabled'} /><span>${tr("光斑缓慢流动", "Animated glow")}</span></label>
                                <label class="qin-check-mini"><input type="checkbox" id="thm_scene_grain" ${sceneCfg?.grain !== false ? 'checked' : ''} ${sceneCfg ? '' : 'disabled'} /><span>${tr("胶片颗粒", "Film grain")}</span></label>
                            </div>
                        </div>
                        <div style="display:flex;flex-direction:column;gap:8px;">
                            <label class="qin-slider-row">
                                <span>${tr("玻璃模糊", "Glass blur")} <strong class="mono">${sceneCfg ? sceneCfg.blur : 0}px</strong></span>
                                <input type="range" min="0" max="40" step="1" value="${sceneCfg ? sceneCfg.blur : 0}" data-s-range="blur" ${sceneCfg ? '' : 'disabled'} />
                            </label>
                            <label class="qin-slider-row">
                                <span>${tr("光斑强度", "Glow intensity")} <strong class="mono">${Math.round((sceneCfg?.intensity ?? 1) * 100)}%</strong></span>
                                <input type="range" min="0.2" max="1.4" step="0.05" value="${sceneCfg?.intensity ?? 1}" data-s-range="intensity" ${sceneCfg ? '' : 'disabled'} />
                            </label>
                            <label class="qin-slider-row">
                                <span>${tr("面板不透明度", "Panel opacity")} <strong class="mono">${Math.round((l.surfaceOpacity ?? 1) * 100)}%</strong></span>
                                <input type="range" min="0.35" max="1" step="0.02" value="${l.surfaceOpacity ?? 1}" data-l-range="surfaceOpacity" />
                            </label>
                        </div>
                    </div>
                </div>

                <!-- 阅读排版与防拥挤控制 -->
                <div class="qin-two-col" style="margin-top:12px;">
                    <div class="qin-box" style="margin-top:0;">
                        <div class="qin-field-bar" style="margin-bottom:10px;"><strong>${tr("排版与阅读舒适度", "Typography and readability")}</strong></div>
                        <div style="display:flex;flex-direction:column;gap:10px;">
                            <label class="qin-slider-row">
                                <span>${tr("剧场阅读宽度", "Storyboard reading width")} <strong class="mono" id="lbl_chat_w">${l.chatWidthPx}px</strong></span>
                                <input type="range" min="560" max="1320" step="20" value="${l.chatWidthPx || 840}" data-l-range="chatWidthPx" />
                            </label>
                            <label class="qin-slider-row">
                                <span>${tr("正文字号", "Body font size")} <strong class="mono" id="lbl_fs">${l.fontSizePx}px</strong></span>
                                <input type="range" min="13" max="22" step="0.5" value="${l.fontSizePx || 15}" data-l-range="fontSizePx" />
                            </label>
                            <label class="qin-slider-row">
                                <span>${tr("段落行高", "Line height")} <strong class="mono" id="lbl_lh">${l.lineHeight}</strong></span>
                                <input type="range" min="1.4" max="2.2" step="0.05" value="${l.lineHeight || 1.8}" data-l-range="lineHeight" />
                            </label>
                            <label class="qin-slider-row">
                                <span>${tr("组件圆角", "Corner radius")} <strong class="mono" id="lbl_rad">${l.radiusPx}px</strong></span>
                                <input type="range" min="0" max="18" step="1" value="${l.radiusPx ?? 10}" data-l-range="radiusPx" />
                            </label>
                            <label class="qin-field">
                                <span>${tr("字体风格", "Font style")}</span>
                                <select class="qin-select" id="thm_font_preset">
                                    ${FONT_PRESETS.map(f => `<option value="${f.id}" ${l.fontPreset === f.id ? 'selected' : ''}>${escapeHtml(f.label)}</option>`).join('')}
                                </select>
                            </label>
                            <div class="qin-check-row" style="margin-top:2px;">
                                <label class="qin-check-mini"><input type="checkbox" id="thm_borderless" ${l.borderlessChat ? 'checked' : ''} /><span>${tr("无框纯纸张对话流（ST 风）", "Borderless chat layout (ST style)")}</span></label>
                                <label class="qin-check-mini"><input type="checkbox" id="thm_hide_av" ${l.hideAvatars ? 'checked' : ''} /><span>${tr("隐藏对话头像", "Hide chat avatars")}</span></label>
                            </div>
                        </div>
                    </div>

                    <!-- 色彩调色板与壁纸毛玻璃 -->
                    <div class="qin-box" style="margin-top:0;">
                        <div class="qin-field-bar" style="margin-bottom:10px;">
                            <strong>${tr("色彩与背景壁纸", "Colors and wallpaper")}</strong>
                            <div class="qin-seg-ctrl is-sm" id="thm_base_seg">
                                <button type="button" class="${cur.baseMode !== 'dark' ? 'is-active' : ''}" data-bm="light">${tr("浅色基底", "Light base")}</button>
                                <button type="button" class="${cur.baseMode === 'dark' ? 'is-active' : ''}" data-bm="dark">${tr("深色基底", "Dark base")}</button>
                            </div>
                        </div>
                        <div class="qin-color-grid">
                            ${[
                                ['bgApp', tr("页面底色", "App background")],
                                ['bgSurface', tr("卡片表面", "Card surface")],
                                ['bgSurface2', tr("次级面板", "Secondary panel")],
                                ['border', tr("分割线色", "Border color")],
                                ['textPrimary', tr("正文主色", "Primary text")],
                                ['textQuote', tr("对话引号", "Dialogue quotes")],
                                ['textItalic', tr("斜体描写", "Italic narration")],
                                ['accent', tr("强调主色", "Accent")],
                            ]
                                .map(
                                    ([k, label]) => `
                                <label class="qin-color-pick">
                                    <input type="color" value="${escapeHtml(c[k] || '#888888')}" data-c-pick="${k}" />
                                    <span>${label}</span>
                                </label>
                            `,
                                )
                                .join('')}
                        </div>

                        <div class="qin-divider" style="margin:10px 0;"></div>

                        <div class="qin-field-bar">
                            <span>${tr("自定义背景壁纸", "Custom wallpaper")}</span>
                            <div class="qin-btn-group">
                                <button type="button" class="qin-btn-xs" id="thm_upload_bg">${icon('upload', 11)} ${tr("上传壁纸", "Upload wallpaper")}</button>
                                ${l.bgImageUrl ? `<button type="button" class="qin-btn-xs is-danger" id="thm_clear_bg">${tr("清除壁纸", "Clear wallpaper")}</button>` : ''}
                                <input type="file" id="thm_bg_file" accept="image/*" hidden />
                            </div>
                        </div>
                        <div style="display:flex;flex-direction:column;gap:8px;margin-top:8px;">
                            <label class="qin-slider-row">
                                <span>${tr("壁纸模糊度", "Wallpaper blur")} <strong class="mono">${l.bgBlurPx || 0}px</strong></span>
                                <input type="range" min="0" max="24" step="1" value="${l.bgBlurPx || 0}" data-l-range="bgBlurPx" />
                            </label>
                        </div>
                    </div>
                </div>

                <!-- 自定义 CSS -->
                <details class="qin-box" style="margin-top:12px;">
                    <summary class="qin-param-group-head"><span>${icon('sliders', 13)} ${tr("高级自定义 CSS（实时注入，随主题导出）", "Advanced custom CSS (applied instantly and exported with theme)")}</span></summary>
                    <textarea id="thm_custom_css" class="qin-textarea mono" rows="4" style="margin-top:8px;font-size:12px;" placeholder="${tr("/* 例如：.qin-rp-prose { letter-spacing: 0.03em; } */", "/* Example: .qin-rp-prose { letter-spacing: 0.03em; } */")}">${escapeHtml(cur.customCss || '')}</textarea>
                </details>
            </div>
        `;

        const mutateCurrent = fn => {
            const next = JSON.parse(JSON.stringify(getActiveThemeProfile()));
            fn(next);
            store.config.uiTheme = next;
            store.config.theme = next.baseMode;
            applyThemeProfileToDom(next);
            store.scheduleSave(false);
        };

        modal.querySelector('#thm_swatches')?.addEventListener('click', e => {
            const btn = e.target.closest('[data-thm-id]');
            if (!btn) return;
            const found = getAllThemes().find(t => t.id === btn.dataset.thmId);
            if (!found) return;
            const clone = JSON.parse(JSON.stringify(found));
            runThemeTransition(() => {
                store.config.uiTheme = clone;
                store.config.theme = clone.baseMode;
                applyThemeProfileToDom(clone);
                store.scheduleSave(true);
                store.emit('theme');
                draw();
            });
        });

        modal.querySelector('#thm_base_seg')?.addEventListener('click', e => {
            const b = e.target.closest('[data-bm]');
            if (!b) return;
            mutateCurrent(t => (t.baseMode = b.dataset.bm));
            draw();
        });

        modal.querySelectorAll('[data-c-pick]').forEach(inp => {
            inp.addEventListener('input', () => {
                mutateCurrent(t => (t.colors[inp.dataset.cPick] = inp.value));
            });
        });

        modal.querySelectorAll('[data-l-range]').forEach(inp => {
            inp.addEventListener('input', () => {
                const k = inp.dataset.lRange;
                const val = Number(inp.value);
                mutateCurrent(t => (t.layout[k] = val));
                const lbl = inp.parentElement.querySelector('strong');
                if (lbl) {
                    lbl.textContent = k === 'surfaceOpacity' ? `${Math.round(val * 100)}%` : k === 'lineHeight' ? `${val}` : `${val}px`;
                }
            });
        });

        modal.querySelector('#thm_scene_kind')?.addEventListener('change', e => {
            const kind = e.target.value;
            mutateCurrent(t => {
                if (kind === 'none') {
                    t.scene = { ...(t.scene || {}), kind: 'none' };
                    if (!t.layout.bgImageUrl) t.layout.surfaceOpacity = 1;
                } else {
                    t.scene = { motion: true, grain: true, blur: kind === 'mist' ? 28 : 26, intensity: 1, ...(t.scene || {}), kind };
                    // 打开氛围背景时面板必须透一点，否则光斑完全被盖住
                    if ((t.layout.surfaceOpacity ?? 1) >= 0.95) t.layout.surfaceOpacity = t.baseMode === 'dark' ? 0.58 : 0.62;
                }
            });
            draw();
        });
        modal.querySelector('#thm_scene_motion')?.addEventListener('change', e => mutateCurrent(t => (t.scene = { ...t.scene, motion: e.target.checked })));
        modal.querySelector('#thm_scene_grain')?.addEventListener('change', e => mutateCurrent(t => (t.scene = { ...t.scene, grain: e.target.checked })));
        modal.querySelectorAll('[data-s-range]').forEach(inp => {
            inp.addEventListener('input', () => {
                const k = inp.dataset.sRange;
                const val = Number(inp.value);
                mutateCurrent(t => (t.scene = { ...t.scene, [k]: val }));
                const lbl = inp.parentElement.querySelector('strong');
                if (lbl) lbl.textContent = k === 'intensity' ? `${Math.round(val * 100)}%` : `${val}px`;
            });
        });

        modal.querySelector('#thm_font_preset')?.addEventListener('change', e => mutateCurrent(t => (t.layout.fontPreset = e.target.value)));
        modal.querySelector('#thm_borderless')?.addEventListener('change', e => mutateCurrent(t => (t.layout.borderlessChat = e.target.checked)));
        modal.querySelector('#thm_hide_av')?.addEventListener('change', e => mutateCurrent(t => (t.layout.hideAvatars = e.target.checked)));
        modal.querySelector('#thm_custom_css')?.addEventListener('input', e => mutateCurrent(t => (t.customCss = e.target.value)));

        const bgFile = modal.querySelector('#thm_bg_file');
        modal.querySelector('#thm_upload_bg')?.addEventListener('click', () => bgFile?.click());
        bgFile?.addEventListener('change', async () => {
            const f = bgFile.files?.[0];
            if (!f) return;
            try {
                const dataUrl = await readFileAsDataUrl(f);
                const saved = await studioApi.saveMedia({ dataUrl, isAvatar: true, mediaType: 'image' });
                mutateCurrent(t => {
                    t.layout.bgImageUrl = saved.item.url;
                    if ((t.layout.surfaceOpacity ?? 1) >= 0.98) t.layout.surfaceOpacity = 0.86;
                });
                draw();
                showToast(tr("背景壁纸已生效，可拖动毛玻璃不透明度与模糊度微调", "Wallpaper applied. Adjust glass opacity and blur to fine-tune the effect."), 'success');
            } catch (err) {
                showToast(err?.message || tr("上传壁纸失败", "Failed to upload wallpaper"), 'error');
            }
        });
        modal.querySelector('#thm_clear_bg')?.addEventListener('click', () => {
            mutateCurrent(t => { t.layout.bgImageUrl = ''; t.layout.surfaceOpacity = 1; });
            draw();
        });

        modal.querySelector('#thm_save_new_btn')?.addEventListener('click', async () => {
            const name = prompt(tr("请输入新主题名称（例如：Qin_Paper_Yellow_My）：", "Enter a new theme name (e.g. Qin_Paper_Yellow_My):"), cur.name);
            if (!name?.trim()) return;
            const copy = JSON.parse(JSON.stringify(getActiveThemeProfile()));
            delete copy.id;
            delete copy.signature;
            delete copy.tagline;
            copy.builtin = false;
            copy.name = name.trim();
            const res = await studioApi.saveTheme(copy);
            await store.refreshCustomThemes();
            store.config.uiTheme = res.theme;
            store.scheduleSave(true);
            draw();
            showToast(tr(`已保存自定义主题「${res.theme.name}」`, tr.format`Saved custom theme “${res.theme.name}”`), 'success');
        });

        modal.querySelector('#thm_del_btn')?.addEventListener('click', async () => {
            if (!isCustomSaved || !confirm(tr(`确定删除自定义主题「${cur.name}」吗？`, tr.format`Delete the custom theme “${cur.name}”?`))) return;
            await studioApi.deleteTheme(cur.id);
            await store.refreshCustomThemes();
            draw();
            showToast(tr("主题已删除", "Theme deleted"), 'success');
        });

        modal.querySelector('#thm_export_btn')?.addEventListener('click', () => {
            const p = getActiveThemeProfile();
            downloadTextFile(`${(p.name || 'qin_theme').replace(/[^\w\u4e00-\u9fa5-]/g, '_')}.qin-theme.json`, JSON.stringify(p, null, 2));
            showToast(tr("已导出主题 JSON", "Theme JSON exported"), 'success');
        });

        const impFile = modal.querySelector('#thm_import_file');
        modal.querySelector('#thm_import_btn')?.addEventListener('click', () => impFile?.click());
        impFile?.addEventListener('change', async () => {
            const f = impFile.files?.[0];
            if (!f) return;
            try {
                const norm = normalizeImportedThemeJson(JSON.parse(await f.text()), f.name);
                const res = await studioApi.saveTheme(norm);
                await store.refreshCustomThemes();
                store.config.uiTheme = res.theme;
                store.config.theme = res.theme.baseMode;
                applyThemeProfileToDom(res.theme);
                store.scheduleSave(true);
                draw();
                showToast(tr(`已导入并应用主题「${res.theme.name}」`, tr.format`Imported and applied theme “${res.theme.name}”`), 'success');
            } catch (err) {
                showToast(err?.message || tr("主题导入失败", "Failed to import theme"), 'error');
            }
        });
    };

    const close = () => dismissElement(modal);
    modal.addEventListener('click', e => {
        if (e.target === modal || e.target.closest('[data-close]')) close();
    });
    draw();
    document.body.appendChild(modal);
}
