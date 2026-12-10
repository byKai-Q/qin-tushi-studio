/**
 * 视图：Qin 视觉导演台（Director Canvas）—— 圈选批注式 AI 局部/多图精修大功能
 * 功能概览：
 * - 四合一交互式画布工具：选择 / 编号图钉 Pin / 矩形框选 Box / 自由套索 Lasso / 涂抹画笔 Brush
 * - 双轨防污染离屏渲染：带 #1/#2 编号线框的标注合成图（给视觉导演看）+ 纯黑白 Alpha Mask（给 ComfyUI 锁区）+ 100% 干净底图 (<Picture 1>)
 * - 多参考图栈 (<Picture 2..N>) 与 @图2/@图3 快捷插入胶囊
 * - 三大动态工作流管线：H3 6步极速 / H3→MOSS V3 低重绘精修 / MOSS 局部直修 + 4 种 MOSS LoRA 预设 + 锁死圈外像素
 * - 本地零 Key 空间几何直编译 + 多模态 AI 视觉导演（Gemini / OpenAI 兼容 / Anthropic）
 * - 版本时间线 (v0 -> v1 -> v2) + 画布原地 Before/After 卷帘对比 + 一键送去图生视频
 */

import {
    DIRECTOR_LORA_PRESETS,
    buildSpatialAnchors,
    compileLocalDirectorPrompt,
} from '../core/director-workflows.js';
import { t } from '../i18n.js';
import { resolveDirectorVisionProfile, store } from '../state.js';
import { studioApi } from '../api.js';
import { formatPromptCacheUsage } from '../core/llm-usage.js';
import { queueEngine, syncClientUrls, formatQueueStageText } from '../queue-engine.js';
import { escapeHtml, readFileAsDataUrl, inspectAndResizeImage } from '../canvas-utils.js';
import { icon } from '../icons.js';
import { showToast, openCompareModal, openLightbox } from '../ui-kit.js';
import { createAgentChat } from '../agent-chat.js';
import { bindAgentPanelResize, renderAgentPanelSeparator } from '../agent-panel-resize.js';
import { openMaskEditor } from '../mask-editor.js';
import { openDirectorVideoEdit } from '../director-video-edit.js';
import { stageDirectorInpaint } from './tela-view.js';
import {
    compileCloudEditPrompt,
    listCloudEditProfiles,
    planCloudEdit,
    planCloudEditImages,
    resolveCloudEditProfile,
} from '../core/director-cloud-edit.js';

const LORA_LABELS_EN = {
    clean_edit: 'Clean edit (Edit LoRA only)',
    anime_sakuga: 'Anime cel shading',
    realism_skin: 'Realistic skin and image detail',
    phone_photo: 'Natural phone photography',
};

const MARKER_COLORS = ['#ef4444', '#2563eb', '#10b981', '#d97706', '#7c3aed', '#0891b2'];

let activeCanvas = null;
let latestVideoVersions = [];

// 导演台内存会话态（切换视图不丢失当前画布标注、参考图与版本链）
export const directorState = {
    baseDataUrl: '',
    baseWidth: 0,
    baseHeight: 0,
    baseLabel: '',
    references: [], // [{ id, dataUrl, role, note, name }]
    annotations: [], // [{ id, index, kind, color, comment, x, y, w, h, points, strokes, pinRadius, visible }]
    customMask: null,
    selectedAnnId: null,
    tool: 'box', // 'select' | 'pin' | 'box' | 'lasso' | 'brush'
    brushSizeNorm: 0.03,
    globalNote: '',
    manualCompiledPrompt: '',
    versions: [], // [{ id, label, url, dataUrl, width, height, pipelineMode, seed, prompt, createdAt, itemId }]
    activeVersionIdx: -1,
    messages: [], // [{ role: 'user'|'ai', text, compiledPrompt? }]
    compilingVision: false,
};

export async function loadImageIntoDirectorBase(sourceUrl, label = '画布底图', meta = {}) {
    const workspaceId = store.auth.user?.userId;
    const info = await inspectAndResizeImage(sourceUrl, { shouldResize: false });
    const dataUrl = sourceUrl.startsWith('data:') ? sourceUrl : await readFileAsDataUrl(info.blob);
    if (workspaceId !== store.auth.user?.userId) throw new Error(t("工作区已切换，请重新载入底图", "Workspace changed. Reload the base image."));
    activeCanvas = {
        workspaceId,
        visionSessionId: Array.from(globalThis.crypto.getRandomValues(new Uint32Array(4)), value => value.toString(16).padStart(8, '0')).join(''),
        storyboardSource: meta.storyboardSource?.workspaceId === workspaceId ? { ...meta.storyboardSource } : null,
    };
    directorState.baseDataUrl = dataUrl;
    directorState.baseWidth = info.naturalWidth || meta.width || 1024;
    directorState.baseHeight = info.naturalHeight || meta.height || 1024;
    directorState.baseLabel = label;
    directorState.annotations = [];
    directorState.customMask = null;
    directorState.selectedAnnId = null;
    directorState.versions = [
        {
            id: `v0_${Date.now()}`,
            label: 'v0 原图',
            url: sourceUrl,
            dataUrl,
            width: directorState.baseWidth,
            height: directorState.baseHeight,
            pipelineMode: 'source',
            seed: meta.seed ?? null,
            prompt: '',
            createdAt: Date.now(),
            itemId: meta.itemId || '',
        },
    ];
    directorState.activeVersionIdx = 0;
    directorState.manualCompiledPrompt = '';
}

function versionDisplayLabel(version) {
    if (version.pipelineMode === 'source') return t('v0 原图', 'v0 Original');
    const cloud = /^(.*) 云端$/.exec(version.label);
    if (cloud) return t(version.label, t.format`${cloud[1]} Cloud`);
    const retouch = /^(.*) 精修$/.exec(version.label);
    return retouch ? t(version.label, t.format`${retouch[1]} Retouch`) : version.label;
}

// ---------------------------------------------------------------------------
// 精修引擎：本地 ComfyUI（默认，行为不变）或云端改图档案（仅经典管线模式）
// ---------------------------------------------------------------------------
const isCloudRefine = dcfg => dcfg?.uiMode === 'classic' && dcfg?.refineEngine === 'cloud';

/** 当前引擎下的指令预览：本地管线是英文 <Picture N> 指令，云端改图是中文自然语言指令。 */
function compileDirectorPreview() {
    const dcfg = store.config.director;
    if (!isCloudRefine(dcfg)) {
        return compileLocalDirectorPrompt({
            annotations: directorState.annotations,
            globalNote: directorState.globalNote,
            references: directorState.references,
        }).compiledPrompt;
    }
    const choice = resolveCloudEditProfile(store.config, dcfg.cloudEditProfileId);
    const { slots } = planCloudEditImages({
        references: directorState.references,
        attachOverlay: dcfg.cloudAttachOverlay === true,
        maxImages: choice?.capability?.maxImages || 1,
    });
    return compileCloudEditPrompt({
        annotations: directorState.annotations,
        globalNote: directorState.globalNote,
        references: directorState.references,
        slots,
    });
}

/** 云端改图的工具栏：档案下拉、标注示意图开关；没有可用档案时给出引导。 */
function renderCloudRefineToolbar(dcfg, entries, choice) {
    if (!entries.length) {
        return `<span class="qin-meta-dim" id="dir_cloud_empty">${t("还没有能带图改图的云端档案（需 GPT-Image / Seedream / Nano Banana 等支持参考图的生图档案）。", "No cloud profiles support editing images yet. Use GPT-Image, Seedream, Nano Banana, or another model supporting reference images.")}</span>
            <button type="button" class="qin-btn-xs" id="dir_cloud_goto">${icon('cloud', 12)} ${t("去添加云端档案", "Add cloud profile")}</button>`;
    }
    const options = entries.map(({ profile, problem }) => {
        const name = profile.name || profile.model || t("未命名档案", "Unnamed profile");
        const label = `${name}${profile.model && profile.name ? ` · ${profile.model}` : ''}${problem ? `（${problem}）` : ''}`;
        return `<option value="${escapeHtml(profile.id)}" ${choice?.profile.id === profile.id ? 'selected' : ''}>${escapeHtml(label)}</option>`;
    }).join('');
    const canOverlay = (choice?.capability?.maxImages || 0) >= 2;
    return `<select class="qin-select" id="dir_cloud_profile" style="width:230px;height:30px;" title="${t("只列出已保存且支持带图改图的云端生图档案", "Only saved cloud image profiles supporting edits are listed")}">${options}</select>
        <label class="qin-check-mini" title="${canOverlay ? t("把带编号圈选标记的示意图一并发给云端，帮助模型定位；模型可能偶尔把标记画进成图", "Send the numbered annotation overlay to help the cloud model locate regions; the model may occasionally include marks in the output") : t("当前档案只支持 1 张图，无法附带示意图", "This profile supports only one image and cannot include an overlay")}">
            <input type="checkbox" id="dir_cloud_overlay" ${dcfg.cloudAttachOverlay && canOverlay ? 'checked' : ''} ${canOverlay ? '' : 'disabled'} />
            <span>${t("附标注示意图", "Include annotation overlay")}</span>
        </label>
        ${choice?.problem ? `<span class="qin-meta-dim" style="color:var(--qin-danger,#e5534b);">${t("该档案暂不可用：", "This profile is unavailable: ")}${escapeHtml(choice.problem)}</span><button type="button" class="qin-btn-xs" id="dir_cloud_goto">${icon('cloud', 12)} ${t("去完善", "Complete setup")}</button>` : ''}`;
}

/** 云端请求体里的图太大时先缩小（长边 2048），避免超出云端单图大小限制；小图原样发送。 */
async function fitForCloud(dataUrl, maxSide = 2048) {
    if (!dataUrl) return dataUrl;
    const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error(t("图片解码失败", "Image decoding failed")));
        el.src = dataUrl;
    });
    const longSide = Math.max(img.naturalWidth, img.naturalHeight);
    if (longSide <= maxSide && dataUrl.length < 8 * 1024 * 1024) return dataUrl;
    return downscaleDataUrl(dataUrl, maxSide, 0.92);
}

function captureDirectorRun() {
    if (!directorState.baseDataUrl || !activeCanvas || activeCanvas.workspaceId !== store.auth.user?.userId) {
        throw new Error(t("请先在当前工作区载入画布底图", "Load a base image in the current workspace first"));
    }
    return {
        canvas: activeCanvas,
        baseDataUrl: directorState.baseDataUrl,
        baseWidth: directorState.baseWidth,
        baseHeight: directorState.baseHeight,
        baseLabel: directorState.baseLabel,
        references: directorState.references.map(ref => ({ ...ref })),
        annotations: structuredClone(directorState.annotations),
        customMask: directorState.customMask,
        globalNote: directorState.globalNote,
        manualCompiledPrompt: directorState.manualCompiledPrompt,
        versions: directorState.versions.slice(),
        activeVersionIdx: directorState.activeVersionIdx,
    };
}

function applyDirectorResult(ctx, run, item, pipelineMode, prompt = item?.prompt || '') {
    if (!run || !item?.id || !item.url || item.mediaType === 'video' || run.canvas.workspaceId !== store.auth.user?.userId) return;
    if (activeCanvas === run.canvas && !directorState.versions.some(version => version.itemId === item.id)) {
        const number = directorState.versions.length;
        const label = { agent: 'AI', h3_fast: 'H3', h3_to_moss: 'H3→MOSS', moss_direct: 'MOSS', cloud_edit: '云端' }[pipelineMode] || '精修';
        directorState.versions.push({
            id: item.id,
            label: `v${number} ${label}`,
            url: item.url,
            dataUrl: '',
            width: item.width,
            height: item.height,
            pipelineMode,
            seed: item.seed,
            prompt,
            createdAt: item.createdAt,
            itemId: item.id,
        });
        directorState.activeVersionIdx = directorState.versions.length - 1;
        if (pipelineMode !== 'agent') {
            directorState.messages.push({ role: 'ai', text: t(`精修完成，已生成 v${number}，可用「前后对比」查看。`, t.format`Retouch complete. Version v${number} is ready to compare.`) });
        }
        store.emit('director');
    }
    if (run.canvas.storyboardSource) {
        ctx.attachDirectorResultToStoryboard(run.canvas.storyboardSource, item).catch(err => {
            showToast(t(`精修图已保存到素材库，回传分镜失败：${err?.message || err}`, t.format`Retouched image saved to the gallery, but could not send to storyboard: ${err?.message || err}`), 'error', 6000);
        });
    }
}

function getBounds(a) {
    if (a.kind === 'pin') {
        const r = a.pinRadius ?? 0.08;
        return { x1: Math.max(0, a.x - r), y1: Math.max(0, a.y - r), x2: Math.min(1, a.x + r), y2: Math.min(1, a.y + r) };
    }
    if (a.kind === 'lasso' && a.points?.length) {
        let minX = 1, minY = 1, maxX = 0, maxY = 0;
        for (const p of a.points) {
            minX = Math.min(minX, p.x);
            minY = Math.min(minY, p.y);
            maxX = Math.max(maxX, p.x);
            maxY = Math.max(maxY, p.y);
        }
        return { x1: minX, y1: minY, x2: maxX, y2: maxY };
    }
    if (a.kind === 'brush' && a.strokes?.length) {
        let minX = 1, minY = 1, maxX = 0, maxY = 0;
        for (const s of a.strokes) {
            const pad = s.radiusNorm || 0.025;
            for (const p of s.points || []) {
                minX = Math.min(minX, Math.max(0, p.x - pad));
                minY = Math.min(minY, Math.max(0, p.y - pad));
                maxX = Math.max(maxX, Math.min(1, p.x + pad));
                maxY = Math.max(maxY, Math.min(1, p.y + pad));
            }
        }
        return { x1: minX, y1: minY, x2: maxX, y2: maxY };
    }
    return { x1: a.x, y1: a.y, x2: a.x + a.w, y2: a.y + a.h };
}

function drawAnnotationsOnCanvas(ctx2d, w, h, annotations, selectedId = null, previewShape = null) {
    ctx2d.clearRect(0, 0, w, h);
    const list = previewShape ? [...annotations, previewShape] : annotations;
    const strokeW = Math.max(2, Math.min(w, h) * 0.004);
    const fontSize = Math.max(12, Math.round(Math.min(w, h) * 0.024));

    for (let i = 0; i < list.length; i++) {
        const a = list[i];
        if (a.visible === false) continue;
        const num = a.index || i + 1;
        const color = a.color || MARKER_COLORS[i % MARKER_COLORS.length];
        const isSel = a.id && a.id === selectedId;
        const b = getBounds(a);

        ctx2d.save();
        ctx2d.strokeStyle = color;
        ctx2d.fillStyle = color;
        ctx2d.lineWidth = isSel ? strokeW * 1.5 : strokeW;

        if (a.kind === 'pin') {
            const cx = a.x * w;
            const cy = a.y * h;
            const r = (a.pinRadius ?? 0.08) * Math.min(w, h);
            ctx2d.save();
            ctx2d.globalAlpha = 0.14;
            ctx2d.beginPath();
            ctx2d.arc(cx, cy, r, 0, Math.PI * 2);
            ctx2d.fill();
            ctx2d.restore();

            ctx2d.save();
            ctx2d.setLineDash([6, 4]);
            ctx2d.beginPath();
            ctx2d.arc(cx, cy, r, 0, Math.PI * 2);
            ctx2d.stroke();
            ctx2d.restore();

            ctx2d.beginPath();
            ctx2d.arc(cx, cy, Math.max(11, fontSize * 0.78), 0, Math.PI * 2);
            ctx2d.fill();
            ctx2d.strokeStyle = '#ffffff';
            ctx2d.lineWidth = 2;
            ctx2d.stroke();

            ctx2d.fillStyle = '#ffffff';
            ctx2d.font = `700 ${Math.max(11, Math.round(fontSize * 0.75))}px system-ui, sans-serif`;
            ctx2d.textAlign = 'center';
            ctx2d.textBaseline = 'middle';
            ctx2d.fillText(`#${num}`, cx, cy + 0.5);
        } else if (a.kind === 'lasso' && a.points?.length >= 2) {
            ctx2d.beginPath();
            a.points.forEach((p, idx) => {
                if (idx === 0) ctx2d.moveTo(p.x * w, p.y * h);
                else ctx2d.lineTo(p.x * w, p.y * h);
            });
            if (a.points.length >= 3) {
                ctx2d.closePath();
                ctx2d.save();
                ctx2d.globalAlpha = 0.16;
                ctx2d.fill();
                ctx2d.restore();
            }
            ctx2d.stroke();
        } else if (a.kind === 'brush' && a.strokes?.length) {
            ctx2d.lineCap = 'round';
            ctx2d.lineJoin = 'round';
            for (const s of a.strokes) {
                if (!s.points?.length) continue;
                ctx2d.save();
                ctx2d.globalAlpha = 0.42;
                ctx2d.lineWidth = Math.max(6, (s.radiusNorm || 0.03) * Math.min(w, h) * 2);
                ctx2d.beginPath();
                s.points.forEach((p, idx) => {
                    if (idx === 0) ctx2d.moveTo(p.x * w, p.y * h);
                    else ctx2d.lineTo(p.x * w, p.y * h);
                });
                ctx2d.stroke();
                ctx2d.restore();
            }
        } else {
            const rx = b.x1 * w;
            const ry = b.y1 * h;
            const rw = Math.max(3, (b.x2 - b.x1) * w);
            const rh = Math.max(3, (b.y2 - b.y1) * h);
            ctx2d.save();
            ctx2d.globalAlpha = 0.14;
            ctx2d.fillRect(rx, ry, rw, rh);
            ctx2d.restore();
            ctx2d.strokeRect(rx, ry, rw, rh);
        }

        if (a.kind !== 'pin' && a.id) {
            const bx = Math.max(4, Math.min(w - 96, b.x1 * w + 4));
            const by = Math.max(4, b.y1 * h - fontSize - 8 > 0 ? b.y1 * h - fontSize - 6 : b.y1 * h + 4);
            const label = `#${num}${a.comment ? ` ${a.comment.slice(0, 10)}` : ''}`;
            ctx2d.font = `700 ${Math.round(fontSize * 0.72)}px system-ui, sans-serif`;
            const tw = Math.min(w - bx - 6, ctx2d.measureText(label).width + 12);
            ctx2d.fillStyle = color;
            ctx2d.beginPath();
            ctx2d.roundRect(bx, by, tw, fontSize + 5, 4);
            ctx2d.fill();
            ctx2d.fillStyle = '#ffffff';
            ctx2d.textBaseline = 'middle';
            ctx2d.fillText(label, bx + 6, by + (fontSize + 5) / 2);
        }

        ctx2d.restore();
    }
}

/**
 * 离屏同时渲染两份核心产物：
 * 1) 带彩色 #1/#2 标记的标注合成图（给视觉大模型审片定位）
 * 2) 纯黑白精确 Alpha Mask（给 ComfyUI 锁区合成）
 */
async function renderDirectorOverlayAndMask(baseDataUrl, width, height, annotations, customMask) {
    const active = annotations.filter(a => a.visible !== false);
    const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error(t("底图加载失败", "Failed to load base image")));
        el.src = baseDataUrl;
    });
    const w = width || img.naturalWidth || 1024;
    const h = height || img.naturalHeight || 1024;

    const scale = Math.min(1, 1024 / Math.max(w, h));
    const ow = Math.max(64, Math.round(w * scale));
    const oh = Math.max(64, Math.round(h * scale));
    const ovCanvas = document.createElement('canvas');
    ovCanvas.width = ow;
    ovCanvas.height = oh;
    const octx = ovCanvas.getContext('2d');
    octx.drawImage(img, 0, 0, ow, oh);
    drawAnnotationsOnCanvas(octx, ow, oh, active);

    let maskDataUrl = '';
    if (active.length > 0) {
        const mCanvas = document.createElement('canvas');
        mCanvas.width = w;
        mCanvas.height = h;
        const mctx = mCanvas.getContext('2d');
        mctx.fillStyle = '#000000';
        mctx.fillRect(0, 0, w, h);
        mctx.fillStyle = '#ffffff';
        mctx.strokeStyle = '#ffffff';
        mctx.lineCap = 'round';
        mctx.lineJoin = 'round';

        for (const a of active) {
            const b = getBounds(a);
            if (a.kind === 'pin') {
                mctx.beginPath();
                mctx.arc(a.x * w, a.y * h, (a.pinRadius ?? 0.08) * Math.min(w, h), 0, Math.PI * 2);
                mctx.fill();
            } else if (a.kind === 'lasso' && a.points?.length >= 3) {
                mctx.beginPath();
                a.points.forEach((p, idx) => {
                    if (idx === 0) mctx.moveTo(p.x * w, p.y * h);
                    else mctx.lineTo(p.x * w, p.y * h);
                });
                mctx.closePath();
                mctx.fill();
            } else if (a.kind === 'brush' && a.strokes?.length) {
                for (const s of a.strokes) {
                    if (!s.points?.length) continue;
                    mctx.lineWidth = Math.max(8, (s.radiusNorm || 0.03) * Math.min(w, h) * 2);
                    mctx.beginPath();
                    s.points.forEach((p, idx) => {
                        if (idx === 0) mctx.moveTo(p.x * w, p.y * h);
                        else mctx.lineTo(p.x * w, p.y * h);
                    });
                    mctx.stroke();
                }
            } else {
                mctx.fillRect(b.x1 * w, b.y1 * h, Math.max(4, (b.x2 - b.x1) * w), Math.max(4, (b.y2 - b.y1) * h));
            }
        }
        maskDataUrl = mCanvas.toDataURL('image/png');
    }

    return {
        overlayDataUrl: ovCanvas.toDataURL('image/jpeg', 0.86),
        maskDataUrl: customMask?.dataUrl || maskDataUrl,
    };
}

export function renderDirectorView(root, ctx) {
    const restoreSeparatorFocus = document.activeElement?.matches('.qin-agent-panel-separator') && root.contains(document.activeElement);
    const cfg = store.config;
    const dcfg = cfg.director;
    const snap = queueEngine.getSnapshot();
    const runningDir = snap.runningTasks.find(task => task.kind === 'director');
    const activeVer =
        directorState.activeVersionIdx >= 0 ? directorState.versions[directorState.activeVersionIdx] : null;
    const displayImgUrl = activeVer?.dataUrl || activeVer?.url || directorState.baseDataUrl;
    const galleryImages = store.gallery.filter(x => x.mediaType !== 'video').slice(0, 14);
    const anchors = buildSpatialAnchors(directorState.annotations);
    const effectiveDirUrl = store.getEffectiveDirectorComfyUrl();
    const dirMode = dcfg.uiMode === 'classic' ? 'classic' : 'agent';
    const cloudRefine = isCloudRefine(dcfg);
    const cloudEntries = listCloudEditProfiles(cfg);
    const cloudChoice = resolveCloudEditProfile(cfg, dcfg.cloudEditProfileId);
    const cloudBlocked = cloudRefine && (!cloudChoice || Boolean(cloudChoice.problem));
    const compiledPreview = compileDirectorPreview();
    const workspaceId = store.auth.user?.userId;
    const videoVersions = latestVideoVersions.filter(version => version.workspaceId === workspaceId);
    const editVideo = options => openDirectorVideoEdit({
        ...options,
        onReady: draft => {
            stageDirectorInpaint({
                ...draft,
                onResult: item => {
                    if (store.auth.user?.userId !== workspaceId || item.mediaType !== 'video') return;
                    if (!latestVideoVersions.some(version => version.workspaceId === workspaceId && version.item.id === item.id)) {
                        latestVideoVersions = [{ workspaceId, item, title: draft.title }, ...latestVideoVersions].slice(0, 20);
                        store.emit('director');
                    }
                },
            });
            ctx.navigate('tela');
        },
    });

    root.innerHTML = `
        <div class="qin-director-shell">
            <!-- 顶部模式栏：AI 伙伴（技能驱动）/ 经典固定管线 -->
            <div class="qin-dir-toolbar">
                <div class="qin-inline-row" style="flex-wrap:wrap;gap:10px;">
                    <div class="qin-seg-ctrl" id="dir_mode_seg">
                        <button type="button" class="${dirMode === 'agent' ? 'is-active' : ''}" data-dmode="agent">${icon('bot', 13)} ${t("AI 伙伴", "AI Partner")}</button>
                        <button type="button" class="${dirMode === 'classic' ? 'is-active' : ''}" data-dmode="classic">${icon('sliders', 13)} ${t("经典管线", "Classic pipeline")}</button>
                    </div>
                    ${
                        dirMode === 'classic'
                            ? `<div class="qin-seg-ctrl" id="dir_engine_seg" title="${t("精修引擎：本地 ComfyUI 需要显卡；云端改图使用「连接 → 云端图视中转」里已保存的档案", "Retouch engine: local ComfyUI requires a GPU. Cloud edit uses a saved cloud provider profile in Connections.")}">
                                <button type="button" class="${cloudRefine ? '' : 'is-active'}" data-engine="comfyui">${t("本地 ComfyUI", "Local ComfyUI")}</button>
                                <button type="button" class="${cloudRefine ? 'is-active' : ''}" data-engine="cloud">${t("云端改图", "Cloud edit")}</button>
                            </div>
                            ${cloudRefine ? renderCloudRefineToolbar(dcfg, cloudEntries, cloudChoice) : `<div class="qin-seg-ctrl" id="dir_pipeline_seg">
                                <button type="button" class="${dcfg.pipelineMode === 'h3_fast' ? 'is-active' : ''}" data-pm="h3_fast">${t("H3 6步", "H3 6 steps")}</button>
                                <button type="button" class="${dcfg.pipelineMode === 'h3_to_moss' ? 'is-active' : ''}" data-pm="h3_to_moss">H3→MOSS</button>
                                <button type="button" class="${dcfg.pipelineMode === 'moss_direct' ? 'is-active' : ''}" data-pm="moss_direct">${t("MOSS 直修", "MOSS direct")}</button>
                            </div>
                            <label class="qin-check-mini" title="${t("仅修改圈选区域，圈外像素保持不变", "Modify only the selected regions and keep outside pixels unchanged")}">
                                <input type="checkbox" id="dir_lock_mask" ${dcfg.lockOutsideMask ? 'checked' : ''} />
                                <span>${t("锁死圈外像素", "Lock outside selection")}</span>
                            </label>
                            ${
                                dcfg.pipelineMode !== 'h3_fast'
                                    ? `<select class="qin-select" id="dir_lora_preset" style="width:185px;height:30px;">
                                        ${DIRECTOR_LORA_PRESETS.map(p => `<option value="${p.id}" ${dcfg.loraPreset === p.id ? 'selected' : ''}>${escapeHtml(t(p.label, LORA_LABELS_EN[p.id] || p.label))}</option>`).join('')}
                                    </select>
                                    <div class="qin-inline-row" style="gap:6px;">
                                        <span class="qin-meta-dim">${t("重绘幅度", "Denoise")}</span>
                                        <input type="number" class="qin-input mono" id="dir_denoise" value="${dcfg.mossDenoise ?? 0.34}" step="0.02" min="0.15" max="0.95" style="width:66px;height:30px;" />
                                    </div>`
                                    : ''
                            }`}`
                            : `<span class="qin-meta-dim">${t("圈选区域 + 写批注，直接告诉 AI 想怎么改；改图方法由对话区的「技能包」决定，可导入/导出。", "Select regions and add notes to tell the AI what to edit. Its methods are defined by the skill packs in the chat, which can be imported or exported.")}</span>
                               <button type="button" class="qin-btn-xs" id="dir_try_cloud" title="${t("没有大显存？切到经典管线，用云端改图档案修图", "Limited VRAM? Switch to the classic pipeline for cloud image editing")}">${icon('cloud', 12)} <span class="qin-dir-try-cloud-q">${t("没有显卡？", "No GPU?")}</span>${t("用云端改图", "Use cloud edit")}</button>`
                    }
                </div>
                <div class="qin-inline-row" style="gap:8px;">
                    ${cloudRefine
                        ? `<span class="qin-badge" title="${t("精修请求发往「连接 → 云端图视中转」里的已保存档案", "Retouch requests use a saved cloud provider profile from Connections")}">${icon('cloud', 12)} ${escapeHtml(cloudChoice ? (cloudChoice.profile.name || cloudChoice.profile.model || t("云端档案", "Cloud profile")) : t("未选择云端档案", "No cloud profile selected"))}</span>`
                        : `<span class="qin-badge" title="${t("AI 伙伴操作的 ComfyUI", "ComfyUI endpoint used by AI Partner")}">${icon('plug', 12)} ${escapeHtml((dirMode === 'agent' ? store.getAgentComfyUrl() : effectiveDirUrl).replace(/^https?:\/\//, ''))}</span>`}
                    <button type="button" class="qin-btn-xs" id="dir_goto_settings">${icon('sliders', 12)} ${t("设置", "Settings")}</button>
                </div>
            </div>

            ${
                runningDir
                    ? `<div class="qin-live-progress" data-live-task="${escapeHtml(runningDir.id)}" style="margin:0;">
                        <div class="qin-live-progress-top">
                            <span>${icon('zap', 14)} <span data-live-stage>${escapeHtml(formatQueueStageText(runningDir))}</span></span>
                            <div class="qin-btn-group">
                                <strong class="mono" data-live-percent>${runningDir.progress}%</strong>
                                <button type="button" class="qin-btn-xs is-danger" id="dir_stop_job">${icon('square', 11)} ${t("停止", "Stop")}</button>
                            </div>
                        </div>
                        <div class="qin-progress-track"><div class="qin-progress-fill" style="width:${Math.max(4, runningDir.progress)}%"></div></div>
                    </div>`
                    : ''
            }

            <!-- 三栏专业精修主体 -->
            <div class="qin-dir-workspace">
                <!-- 左栏：底图与多参考图栈 (<Picture 1..N>) -->
                <aside class="qin-dir-col">
                    <div class="qin-dir-col-head">
                        <span>${t("素材与参考图栈", "Assets and references")}</span>
                        <button type="button" class="qin-btn-xs" id="dir_upload_base_btn">${icon('upload', 12)} ${t("换底图", "Change base")}</button>
                        <input type="file" id="dir_base_file" accept="image/*,.mp4,.mov,.webm,.mkv,.avi" hidden />
                    </div>
                    <div class="qin-dir-col-body">
                        <div class="qin-field">
                            <span>${t("底图 &lt;Picture 1&gt;（永远传无涂鸦原图）", "Base &lt;Picture 1&gt; (always the clean original)")}</span>
                            ${
                                directorState.baseDataUrl
                                    ? `<div class="qin-dir-asset-card">
                                        <img src="${escapeHtml(directorState.baseDataUrl)}" alt="base" />
                                        <div class="qin-dir-asset-info">
                                            <strong style="font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(directorState.baseLabel || t("当前底图", "Current base image"))}</strong>
                                            <span class="qin-meta-dim mono">${directorState.baseWidth} × ${directorState.baseHeight}</span>
                                        </div>
                                    </div>`
                                    : `<div class="qin-empty-mini">${t("拖入图片或从下方图库选取底图", "Drop an image or select a base image below")}</div>`
                            }
                        </div>
                        <button type="button" class="qin-btn-xs" id="dir_edit_video">${icon('film', 13)} ${t('视频精修', 'Video retouch')}</button>
                        ${videoVersions.length ? `<div class="qin-field">
                            <span>${t('本次会话的视频成片', 'Videos from this session')}</span>
                            ${videoVersions.map(({ item, title }, index) => `<div class="qin-inline-row">
                                <button type="button" class="qin-btn-xs" data-dir-view-video="${index}" title="${escapeHtml(item.filename || title)}">${icon('play', 12)} ${t('播放', 'Play')} ${escapeHtml(title)}</button>
                                <button type="button" class="qin-btn-xs" data-dir-edit-video="${index}">${t('继续精修', 'Retouch again')}</button>
                            </div>`).join('')}
                        </div>` : ''}

                        <div class="qin-divider" style="margin:4px 0;"></div>

                        <div class="qin-field-bar">
                            <span>${t("参考图 &lt;Picture 2..N&gt;", "References &lt;Picture 2..N&gt;")}</span>
                            <button type="button" class="qin-btn-xs" id="dir_add_ref_btn">${icon('plus', 12)} ${t("添加", "Add")}</button>
                            <input type="file" id="dir_ref_file" accept="image/*" multiple hidden />
                        </div>

                        ${
                            directorState.references.length > 0
                                ? directorState.references
                                      .map(
                                          (r, idx) => `
                                    <div class="qin-dir-asset-card" data-dref-idx="${idx}">
                                        <img src="${escapeHtml(r.dataUrl)}" alt="ref" />
                                        <div class="qin-dir-asset-info">
                                            <div style="display:flex;justify-content:space-between;align-items:center;">
                                                <span class="qin-badge is-accent">@图${idx + 2}</span>
                                                <button type="button" class="qin-btn-xs is-danger" data-dref-del="${idx}" style="height:20px;padding:0 5px;">${icon('x', 11)}</button>
                                            </div>
                                            <input type="text" class="qin-input" data-dref-note="${idx}" value="${escapeHtml(r.note || '')}" placeholder="${t("用途（如：服装/背景）", "Purpose (e.g. outfit or background)")}" style="height:26px;font-size:11.5px;" />
                                        </div>
                                    </div>
                                `,
                                      )
                                      .join('')
                                : `<div class="qin-meta-dim">${t("可添加多张参考图，批注里写", "Add multiple reference images. Writing")} <code>@图2</code> ${t("会自动映射为", "in a note maps it to")} <code>&lt;Picture&nbsp;2&gt;</code>${t("。", ".")}</div>`
                        }

                        ${
                            galleryImages.length > 0
                                ? `<div class="qin-divider" style="margin:4px 0;"></div>
                                   <div class="qin-field-bar"><span>${t("从资产库快选底图", "Choose base from gallery")}</span></div>
                                   <div class="qin-mini-strip" style="flex-wrap:wrap;" id="dir_gal_pick">
                                        ${galleryImages
                                            .map(
                                                g => `
                                            <button type="button" class="qin-film-item is-sm" data-dir-pick-base="${escapeHtml(g.id)}" title="${t("设为底图", "Set as base image")}">
                                                <img src="${escapeHtml(g.url)}" loading="lazy" alt="pick" />
                                            </button>
                                        `,
                                            )
                                            .join('')}
                                   </div>`
                                : ''
                        }
                    </div>
                </aside>

                <!-- 中栏：核心交互标注画布 + 底部矢量工具坞 + 版本时间线 -->
                <section class="qin-dir-stage-col">
                    <div class="qin-dir-canvas-wrap" id="dir_canvas_drop">
                        ${
                            displayImgUrl
                                ? `<div class="qin-dir-canvas-inner" id="dir_canvas_inner">
                                    <img src="${escapeHtml(displayImgUrl)}" alt="director canvas" class="qin-dir-base-img" id="dir_base_img" />
                                    <canvas class="qin-dir-draw-canvas" id="dir_draw_canvas"></canvas>
                                </div>`
                                : `<div class="qin-stage-empty">
                                    <div class="qin-stage-empty-orb">${icon('crosshair', 20)}</div>
                                    <h3>${t("放一张底图进来", "Add a base image")}</h3>
                                    <p>${matchMedia('(pointer: coarse)').matches
                                        ? t("点下面的按钮从相册选一张，或在素材栈里从资产库挑一张，然后圈出要改的区域。", "Choose an image from your album using the button below, or select one from the gallery. Then mark the regions to edit.")
                                        : t("拖入图片、Ctrl+V 粘贴截图，或在素材栈里从资产库挑一张，然后框选要改的区域。", "Drop an image, paste with Ctrl+V, or select one from the gallery. Then mark the regions to edit.")}</p>
                                    <div class="qin-btn-group" style="margin-top:14px;">
                                        <button type="button" class="qin-btn qin-btn-primary" id="dir_empty_upload">${icon('upload', 14)} ${t("选择本地底图", "Choose local image")}</button>
                                    </div>
                                </div>`
                        }
                    </div>

                    <!-- 悬浮感精细线性工具坞 -->
                    <div class="qin-dir-dock">
                        <div class="qin-tool-group" id="dir_tool_group">
                            <button type="button" class="qin-tool-btn ${directorState.tool === 'select' ? 'is-active' : ''}" data-tool="select">${icon('pointer', 14)} ${t("选择", "Select")}</button>
                            <button type="button" class="qin-tool-btn ${directorState.tool === 'pin' ? 'is-active' : ''}" data-tool="pin">${icon('pin', 14)} ${t("图钉", "Pin")}</button>
                            <button type="button" class="qin-tool-btn ${directorState.tool === 'box' ? 'is-active' : ''}" data-tool="box">${icon('boxSelect', 14)} ${t("框选", "Rectangle")}</button>
                            <button type="button" class="qin-tool-btn ${directorState.tool === 'lasso' ? 'is-active' : ''}" data-tool="lasso">${icon('lasso', 14)} ${t("套索", "Lasso")}</button>
                            <button type="button" class="qin-tool-btn ${directorState.tool === 'brush' ? 'is-active' : ''}" data-tool="brush">${icon('brush', 14)} ${t("画笔", "Brush")}</button>
                        </div>

                        <div class="qin-btn-group">
                            <button type="button" class="qin-btn-xs" id="dir_undo_btn" ${directorState.annotations.length ? '' : 'disabled'}>${icon('undo', 13)} ${t("撤销", "Undo")}</button>
                            <button type="button" class="qin-btn-xs" id="dir_clear_ann_btn" ${directorState.annotations.length ? '' : 'disabled'}>${icon('trash', 13)} ${t("清空圈选", "Clear regions")}</button>
                            <button type="button" class="qin-btn-xs" id="dir_edit_mask" ${directorState.baseDataUrl && !cloudRefine ? '' : 'disabled'}>${icon('brush', 13)} ${directorState.customMask ? t('已应用自定义蒙版', 'Custom mask applied') : t('编辑蒙版', 'Edit mask')}</button>
                            ${directorState.customMask ? `<button type="button" class="qin-btn-xs" id="dir_reset_mask">${t('恢复圈选蒙版', 'Use marked regions as mask')}</button>` : ''}
                            ${cloudRefine && directorState.customMask ? `<span class="qin-meta-dim">${t('当前云端档案未接收像素蒙版', 'This cloud profile does not accept pixel masks')}</span>` : ''}
                            ${
                                directorState.versions.length >= 2
                                    ? `<button type="button" class="qin-btn-xs qin-btn-accent" id="dir_compare_btn">${icon('compare', 13)} ${t("前后对比", "Compare")}</button>`
                                    : ''
                            }
                            ${
                                activeVer && directorState.activeVersionIdx > 0
                                    ? `<button type="button" class="qin-btn-xs" id="dir_set_as_base">${icon('layers', 13)} ${t("设为新一轮底图", "Use as new base")}</button>`
                                    : ''
                            }
                            ${activeVer ? `<button type="button" class="qin-btn-xs" id="dir_send_video">${icon('film', 13)} ${t("用当前版本做首帧", "Use version as first frame")}</button>` : ''}
                        </div>
                    </div>

                    <!-- 版本胶片时间线 -->
                    ${
                        directorState.versions.length > 0
                            ? `<div class="qin-dir-versions" id="dir_versions_strip">
                                ${directorState.versions
                                    .map(
                                        (v, idx) => `
                                    <button type="button" class="qin-ver-card ${idx === directorState.activeVersionIdx ? 'is-active' : ''}" data-ver-idx="${idx}">
                                        <img src="${escapeHtml(v.dataUrl || v.url)}" alt="${escapeHtml(versionDisplayLabel(v))}" />
                                        <div class="qin-ver-meta">
                                            <strong>${escapeHtml(versionDisplayLabel(v))}</strong>
                                            <span>${v.pipelineMode === 'source' ? t("初始底图", "Initial base image") : v.pipelineMode === 'cloud_edit' ? t("云端改图", "Cloud edit") : escapeHtml(v.pipelineMode)}</span>
                                        </div>
                                    </button>
                                `,
                                    )
                                    .join('')}
                            </div>`
                            : ''
                    }
                </section>

${dirMode === 'agent' ? renderAgentRightColumn(anchors) : `                <!-- 右栏：批注清单、指令编译与导演审片 -->
                <aside class="qin-dir-col">
                    <div class="qin-dir-col-head">
                        <span>${t(`局部批注与改图指令 (${directorState.annotations.length})`, t.format`Region notes and edit instructions (${directorState.annotations.length})`)}</span>
                        ${cloudRefine ? '' : `<label class="qin-check-mini" title="${t("开启后先调用配置的 Gemini / OpenAI 视觉模型看图审意并编译英文指令", "Use the configured Gemini or OpenAI vision model to review and compile English instructions")}">
                            <input type="checkbox" id="dir_use_vision_api" ${dcfg.useVisionApi ? 'checked' : ''} />
                            <span>${t("AI 视觉审片", "AI vision review")}</span>
                        </label>`}
                    </div>

                    <div class="qin-dir-col-body">
                        <!-- 批注清单 -->
                        ${
                            directorState.annotations.length > 0
                                ? directorState.annotations
                                      .map((a, idx) => {
                                          const anc = anchors.find(x => x.index === a.index);
                                          return `
                                            <div class="qin-ann-card ${directorState.selectedAnnId === a.id ? 'is-selected' : ''}" data-ann-id="${escapeHtml(a.id)}">
                                                <div class="qin-ann-head">
                                                    <div class="qin-inline-row" style="gap:6px;">
                                                        <span class="qin-ann-dot" style="background:${escapeHtml(a.color)};">${a.index}</span>
                                                        <strong>${anc ? escapeHtml(t(anc.regionLabelZh, anc.regionLabelEn)) : a.kind}</strong>
                                                        ${anc ? `<span class="qin-meta-dim mono">${anc.areaPct}%</span>` : ''}
                                                    </div>
                                                    <button type="button" class="qin-btn-xs is-danger" data-ann-del="${escapeHtml(a.id)}" style="height:22px;padding:0 6px;">${icon('x', 11)}</button>
                                                </div>
                                                <input type="text" class="qin-input" data-ann-comment="${escapeHtml(a.id)}" value="${escapeHtml(a.comment || '')}" placeholder="${t("写下这处怎么改（支持 @图2）...", "Describe what to edit here (supports @图2)...")}" style="height:30px;font-size:12px;" />
                                                ${
                                                    directorState.references.length > 0
                                                        ? `<div class="qin-btn-group">
                                                            ${directorState.references
                                                                .map(
                                                                    (_r, rIdx) =>
                                                                        `<button type="button" class="qin-btn-xs" data-ann-ins-ref="${escapeHtml(a.id)}" data-ref-num="${rIdx + 2}" style="height:20px;font-size:10.5px;">+@图${rIdx + 2}</button>`,
                                                                )
                                                                .join('')}
                                                        </div>`
                                                        : ''
                                                }
                                            </div>
                                          `;
                                      })
                                      .join('')
                                : `<div class="qin-empty-mini">${t("在画布上用「图钉 / 框选 / 套索 / 画笔」圈出局部，或直接在下方输入全图修改指令。", "Select regions on the canvas using Pin, Rectangle, Lasso, or Brush. You can also enter instructions for the entire image below.")}</div>`
                        }

                        <!-- 全局补充指令 -->
                        <div class="qin-field">
                            <div class="qin-field-bar">
                                <span>${t("整体补充意图（可点击 @图N 引用参考图）", "Additional instructions (click @图N to reference images)")}</span>
                                ${
                                    directorState.references.length > 0
                                        ? `<div class="qin-btn-group">
                                            ${directorState.references
                                                .map(
                                                    (_r, rIdx) =>
                                                        `<button type="button" class="qin-btn-xs" data-global-ins-ref="${rIdx + 2}" style="height:20px;font-size:10.5px;">@图${rIdx + 2}</button>`,
                                                )
                                                .join('')}
                                        </div>`
                                        : ''
                                }
                            </div>
                            <textarea id="dir_global_note" class="qin-textarea" rows="3" placeholder="${t("例如：把整体光影改成黄昏逆光，保持人物五官不变，手势改成自然托腮...", "For example: use sunset backlighting, preserve the face, and adjust the gesture to naturally rest the chin on a hand...")}">${escapeHtml(directorState.globalNote)}</textarea>
                        </div>

                        <!-- 编译后英文 Prompt 预览/微调 -->
                        <details class="qin-preview-collapse" style="margin-top:0;">
                            <summary>
                                <span>${cloudRefine ? t("云端改图指令预览（中文，可手改微调）", "Cloud edit instructions (Chinese, editable)") : t("英文执行指令预览（可手改微调）", "English execution instructions (editable)")}</span>
                                <button type="button" class="qin-btn-xs" id="dir_reset_compiled">${t("自动重编", "Recompile")}</button>
                            </summary>
                            <textarea id="dir_compiled_prompt" class="qin-textarea mono" rows="4" style="margin-top:8px;font-size:11.5px;">${escapeHtml(directorState.manualCompiledPrompt || compiledPreview)}</textarea>
                        </details>

                        <!-- 审片对话日志 -->
                        ${
                            directorState.messages.length > 0
                                ? `<div class="qin-dir-chat-log">
                                    ${directorState.messages
                                        .slice(-8)
                                        .map(
                                            m => `<div class="qin-chat-bubble ${m.role === 'user' ? 'is-user' : 'is-ai'}">${escapeHtml(m.text)}
                                                ${Object.hasOwn(m, 'usage') ? `<div class="qin-meta-dim">${escapeHtml(formatPromptCacheUsage(m.usage))}</div>` : ''}</div>`,
                                        )
                                        .join('')}
                                </div>`
                                : ''
                        }

                        <div style="margin-top:auto;padding-top:6px;display:flex;flex-direction:column;gap:8px;">
                            <button type="button" class="qin-btn qin-btn-primary qin-btn-lg ${directorState.compilingVision ? 'is-thinking' : ''}" id="dir_run_btn" ${!directorState.baseDataUrl || directorState.compilingVision || cloudBlocked ? 'disabled' : ''} ${directorState.compilingVision ? 'aria-busy="true"' : ''}>
                                ${icon('send', 15)}
                                <span class="${directorState.compilingVision ? 'qin-shimmer-text' : ''}">${directorState.compilingVision ? t("AI 正在看图审意...", "AI is reviewing the image...") : cloudRefine ? (cloudBlocked ? t("请先选择可用的云端改图档案", "Choose an available cloud edit profile first") : t("提交云端改图", "Submit cloud edit")) : dcfg.useVisionApi ? t("AI 看图编译并执行精修", "Review, compile, and retouch with AI") : t("编译指令并立即执行精修", "Compile instructions and retouch")}</span>
                            </button>
                        </div>
                    </div>
                </aside>
`}
            </div>
        </div>
    `;

    // 绑定画布交互绘制引擎
    setupInteractiveCanvas(root);

    // 顶部管线与参数切换
    root.querySelector('#dir_pipeline_seg')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-pm]');
        if (!btn) return;
        store.updateConfig(c => (c.director.pipelineMode = btn.dataset.pm), { immediate: true });
    });
    root.querySelector('#dir_lock_mask')?.addEventListener('change', e => {
        store.updateConfig(c => (c.director.lockOutsideMask = e.target.checked), { immediate: true });
    });
    root.querySelector('#dir_lora_preset')?.addEventListener('change', e => {
        store.updateConfig(c => (c.director.loraPreset = e.target.value), { immediate: true });
    });
    root.querySelector('#dir_denoise')?.addEventListener('change', e => {
        store.updateConfig(c => (c.director.mossDenoise = Math.max(0.12, Math.min(0.98, Number(e.target.value) || 0.34))), { immediate: true });
    });
    root.querySelector('#dir_use_vision_api')?.addEventListener('change', e => {
        store.updateConfig(c => (c.director.useVisionApi = e.target.checked), { immediate: true });
    });
    root.querySelector('#dir_goto_settings')?.addEventListener('click', () => {
        if (cloudRefine) return ctx.navigateEnginesTab('cloud');
        return dirMode === 'agent' ? ctx.navigateEnginesTab('agent') : ctx.navigate('engines');
    });
    // 精修引擎：本地 ComfyUI ⇄ 云端改图档案（切换时清掉手改的指令，避免英文/中文指令串台）
    root.querySelector('#dir_engine_seg')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-engine]');
        if (!btn) return;
        const next = btn.dataset.engine === 'cloud' ? 'cloud' : 'comfyui';
        if (next === (store.config.director.refineEngine === 'cloud' ? 'cloud' : 'comfyui')) return;
        directorState.manualCompiledPrompt = '';
        store.updateConfig(c => (c.director.refineEngine = next), { immediate: true });
    });
    root.querySelector('#dir_try_cloud')?.addEventListener('click', () => {
        directorState.manualCompiledPrompt = '';
        store.updateConfig(c => {
            c.director.uiMode = 'classic';
            c.director.refineEngine = 'cloud';
        }, { immediate: true });
    });
    root.querySelector('#dir_cloud_profile')?.addEventListener('change', e => {
        store.updateConfig(c => (c.director.cloudEditProfileId = e.target.value), { immediate: true });
    });
    root.querySelector('#dir_cloud_overlay')?.addEventListener('change', e => {
        directorState.manualCompiledPrompt = '';
        store.updateConfig(c => (c.director.cloudAttachOverlay = e.target.checked), { immediate: true });
    });
    root.querySelector('#dir_cloud_goto')?.addEventListener('click', () => ctx.navigateEnginesTab('cloud'));
    root.querySelector('#dir_mode_seg')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-dmode]');
        if (!btn) return;
        store.updateConfig(c => (c.director.uiMode = btn.dataset.dmode), { immediate: true });
    });
    if (dirMode === 'agent') {
        bindAgentRightColumn(root, ctx);
        if (restoreSeparatorFocus) root.querySelector('.qin-agent-panel-separator').focus({ preventScroll: true });
    }
    root.querySelector('#dir_stop_job')?.addEventListener('click', () => {
        if (runningDir) queueEngine.cancelTask(runningDir.id);
    });

    // 上传底图 / 拖放底图 / 添加参考图
    root.querySelector('#dir_edit_video')?.addEventListener('click', () => editVideo({}));
    root.querySelectorAll('[data-dir-view-video]').forEach(button => button.addEventListener('click', () => {
        const version = videoVersions[Number(button.dataset.dirViewVideo)];
        if (version) openLightbox(version.item);
    }));
    root.querySelectorAll('[data-dir-edit-video]').forEach(button => button.addEventListener('click', () => {
        const version = videoVersions[Number(button.dataset.dirEditVideo)];
        if (version) editVideo({ initialItem: version.item });
    }));
    const handleBaseFile = async file => {
        if (file && (/\.(mp4|mov|webm|mkv|avi)$/i.test(file.name) || file.type.startsWith('video/'))) {
            editVideo({ initialFile: file });
            return;
        }
        if (!file || !file.type.startsWith('image/')) return;
        try {
            const url = await readFileAsDataUrl(file);
            await loadImageIntoDirectorBase(url, file.name);
            store.emit('director');
            showToast(t(`已载入底图：${file.name}`, t.format`Loaded base image: ${file.name}`), 'success');
        } catch (err) {
            showToast(err?.message || t("底图载入失败", "Failed to load base image"), 'error');
        }
    };

    const baseFileInput = root.querySelector('#dir_base_file');
    root.querySelector('#dir_upload_base_btn')?.addEventListener('click', () => baseFileInput?.click());
    root.querySelector('#dir_empty_upload')?.addEventListener('click', () => baseFileInput?.click());
    baseFileInput?.addEventListener('change', () => handleBaseFile(baseFileInput.files?.[0]));

    const canvasDrop = root.querySelector('#dir_canvas_drop');
    canvasDrop?.addEventListener('dragover', e => e.preventDefault());
    canvasDrop?.addEventListener('drop', e => {
        e.preventDefault();
        handleBaseFile(e.dataTransfer?.files?.[0]);
    });

    const refFileInput = root.querySelector('#dir_ref_file');
    root.querySelector('#dir_add_ref_btn')?.addEventListener('click', () => refFileInput?.click());
    refFileInput?.addEventListener('change', async () => {
        for (const f of Array.from(refFileInput.files || [])) {
            if (!f.type.startsWith('image/')) continue;
            const dataUrl = await readFileAsDataUrl(f);
            directorState.references.push({
                id: `ref_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
                dataUrl,
                name: f.name,
                role: 'reference',
                note: f.name.replace(/\.[^.]+$/, ''),
            });
        }
        store.emit('director');
    });

    root.querySelectorAll('[data-dref-del]').forEach(btn => {
        btn.addEventListener('click', () => {
            directorState.references.splice(Number(btn.dataset.drefDel), 1);
            store.emit('director');
        });
    });
    root.querySelectorAll('[data-dref-note]').forEach(inp => {
        inp.addEventListener('input', () => {
            const r = directorState.references[Number(inp.dataset.drefNote)];
            if (r) r.note = inp.value;
        });
    });

    root.querySelector('#dir_gal_pick')?.addEventListener('click', async e => {
        const btn = e.target.closest('[data-dir-pick-base]');
        if (!btn) return;
        const item = store.gallery.find(x => x.id === btn.dataset.dirPickBase);
        if (!item) return;
        await loadImageIntoDirectorBase(item.url, item.filename || '图库作品', { width: item.width, height: item.height, seed: item.seed, itemId: item.id });
        store.emit('director');
        showToast(t("已把素材库作品设为底图", "Set gallery work as the base image"), 'success');
    });

    // 工具切换、撤销、清空、版本切换与前后对比
    root.querySelector('#dir_tool_group')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-tool]');
        if (!btn) return;
        directorState.tool = btn.dataset.tool;
        store.emit('director');
    });

    root.querySelector('#dir_undo_btn')?.addEventListener('click', () => {
        directorState.annotations.pop();
        directorState.annotations.forEach((a, i) => (a.index = i + 1));
        store.emit('director');
    });

    root.querySelector('#dir_clear_ann_btn')?.addEventListener('click', () => {
        directorState.annotations = [];
        directorState.selectedAnnId = null;
        store.emit('director');
    });

    root.querySelector('#dir_edit_mask')?.addEventListener('click', async () => {
        try {
            const run = captureDirectorRun();
            const { maskDataUrl } = await renderDirectorOverlayAndMask(run.baseDataUrl, run.baseWidth, run.baseHeight, run.annotations, run.customMask);
            if (activeCanvas !== run.canvas || directorState.baseDataUrl !== run.baseDataUrl || run.canvas.workspaceId !== store.auth.user?.userId) return;
            openMaskEditor({
                sourceUrl: run.baseDataUrl,
                maskUrl: run.customMask?.draftUrl || maskDataUrl,
                feather: run.customMask?.feather,
                onApply: (dataUrl, _file, { draftUrl, feather }) => {
                    if (activeCanvas !== run.canvas || directorState.baseDataUrl !== run.baseDataUrl || run.canvas.workspaceId !== store.auth.user?.userId) {
                        throw new Error(t('底图已换，请重新编辑蒙版。', 'The base image changed. Open the mask editor again.'));
                    }
                    directorState.customMask = { dataUrl, draftUrl, feather };
                    store.emit('director');
                },
            });
        } catch (error) {
            showToast(error.message, 'error');
        }
    });
    root.querySelector('#dir_reset_mask')?.addEventListener('click', () => {
        directorState.customMask = null;
        store.emit('director');
    });

    root.querySelector('#dir_compare_btn')?.addEventListener('click', () => {
        const v0 = directorState.versions[0];
        const cur = directorState.versions[directorState.activeVersionIdx];
        if (!v0 || !cur || v0 === cur) {
            const last = directorState.versions[directorState.versions.length - 1];
            openCompareModal({ url: v0.dataUrl || v0.url, modelLabel: versionDisplayLabel(v0), seed: v0.seed }, { url: last.dataUrl || last.url, modelLabel: versionDisplayLabel(last), seed: last.seed });
        } else {
            openCompareModal({ url: v0.dataUrl || v0.url, modelLabel: versionDisplayLabel(v0), seed: v0.seed }, { url: cur.dataUrl || cur.url, modelLabel: versionDisplayLabel(cur), seed: cur.seed });
        }
    });

    root.querySelector('#dir_set_as_base')?.addEventListener('click', async () => {
        if (!activeVer) return;
        directorState.baseDataUrl = activeVer.dataUrl || activeVer.url;
        directorState.baseWidth = activeVer.width || directorState.baseWidth;
        directorState.baseHeight = activeVer.height || directorState.baseHeight;
        directorState.baseLabel = `${activeVer.label} (接力底图)`;
        directorState.annotations = [];
        directorState.customMask = null;
        directorState.selectedAnnId = null;
        store.emit('director');
        showToast(t(`已将 ${activeVer.label} 设为新一轮干净底图，可继续圈选精修！`, t.format`Set ${versionDisplayLabel(activeVer)} as the new clean base. Select regions to continue retouching.`), 'success');
    });

    root.querySelector('#dir_send_video')?.addEventListener('click', async () => {
        if (!activeVer) return;
        const found = activeVer.itemId ? store.gallery.find(x => x.id === activeVer.itemId) : null;
        await ctx.sendItemToVideo(
            found || {
                id: activeVer.id,
                url: activeVer.url || activeVer.dataUrl,
                width: activeVer.width,
                height: activeVer.height,
                filename: `${activeVer.label}.png`,
            },
        );
    });

    root.querySelector('#dir_versions_strip')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-ver-idx]');
        if (!btn) return;
        directorState.activeVersionIdx = Number(btn.dataset.verIdx);
        store.emit('director');
    });

    // 右栏批注编辑与 @图N 快捷插入
    root.querySelectorAll('[data-ann-del]').forEach(btn => {
        btn.addEventListener('click', () => {
            const id = btn.dataset.annDel;
            directorState.annotations = directorState.annotations.filter(a => a.id !== id);
            directorState.annotations.forEach((a, i) => (a.index = i + 1));
            store.emit('director');
        });
    });
    root.querySelectorAll('[data-ann-comment]').forEach(inp => {
        inp.addEventListener('input', () => {
            const ann = directorState.annotations.find(a => a.id === inp.dataset.annComment);
            if (ann) ann.comment = inp.value;
            const compEl = root.querySelector('#dir_compiled_prompt');
            if (compEl && !directorState.manualCompiledPrompt) compEl.value = compileDirectorPreview();
        });
    });
    root.querySelectorAll('[data-ann-ins-ref]').forEach(btn => {
        btn.addEventListener('click', () => {
            const ann = directorState.annotations.find(a => a.id === btn.dataset.annInsRef);
            if (!ann) return;
            ann.comment = `${ann.comment ? ann.comment + ' ' : ''}@图${btn.dataset.refNum}`;
            store.emit('director');
        });
    });
    root.querySelectorAll('[data-global-ins-ref]').forEach(btn => {
        btn.addEventListener('click', () => {
            directorState.globalNote = `${directorState.globalNote ? directorState.globalNote + ' ' : ''}@图${btn.dataset.globalInsRef}`;
            store.emit('director');
        });
    });

    root.querySelector('#dir_global_note')?.addEventListener('input', e => {
        directorState.globalNote = e.target.value;
        const compEl = root.querySelector('#dir_compiled_prompt');
        if (compEl && !directorState.manualCompiledPrompt) compEl.value = compileDirectorPreview();
    });

    root.querySelector('#dir_compiled_prompt')?.addEventListener('input', e => {
        directorState.manualCompiledPrompt = e.target.value;
    });

    root.querySelector('#dir_reset_compiled')?.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        directorState.manualCompiledPrompt = '';
        store.emit('director');
    });

    // 核心执行按钮（支持 AI 视觉审片编译 或 本地空间几何直编译 → 调度 ComfyUI 导演三大管线）
    root.querySelector('#dir_run_btn')?.addEventListener('click', async () => {
        syncClientUrls();

        try {
            const run = captureDirectorRun();
            const userSummary =
                run.globalNote.trim() ||
                run.annotations.map(a => `#${a.index} ${a.comment || a.kind}`).join('；') ||
                '按画布区域精修';
            directorState.messages.push({ role: 'user', text: userSummary });
            const historyLines = directorState.messages.map(m => `${m.role}: ${m.text}`);
            const vision = { ...store.config.director };
            const visionProfile = resolveDirectorVisionProfile(store.config);

            // 云端改图：不依赖本地 ComfyUI / 视觉审片，用已保存的云端档案直接带图改
            if (isCloudRefine(vision)) {
                const choice = resolveCloudEditProfile(store.config, vision.cloudEditProfileId);
                if (!choice) throw new Error(t("还没有可用于改图的云端档案，请先到「连接 → 云端图视中转」添加。", "No cloud edit profile is available. Add one under Connections → Cloud providers."));
                if (choice.problem) throw new Error(t(`云端改图档案暂不可用：${choice.problem}`, t.format`Cloud edit profile is unavailable: ${choice.problem}`));
                const { overlayDataUrl: cloudOverlay } = await renderDirectorOverlayAndMask(
                    run.baseDataUrl, run.baseWidth, run.baseHeight, run.annotations,
                );
                const wantOverlay = vision.cloudAttachOverlay === true && choice.capability.maxImages >= 2;
                const refs = [];
                for (const ref of run.references) refs.push({ ...ref, dataUrl: await fitForCloud(ref.dataUrl) });
                const plan = planCloudEdit({
                    baseDataUrl: await fitForCloud(run.baseDataUrl),
                    baseWidth: run.baseWidth,
                    baseHeight: run.baseHeight,
                    overlayDataUrl: wantOverlay ? await fitForCloud(cloudOverlay) : '',
                    references: refs,
                    annotations: run.annotations,
                    globalNote: run.globalNote,
                    manualPrompt: run.manualCompiledPrompt,
                    capability: choice.capability,
                    attachOverlay: wantOverlay,
                    budgetWidth: store.config.width,
                    budgetHeight: store.config.height,
                });
                if (run.canvas.workspaceId !== store.auth.user?.userId) return;
                if (activeCanvas === run.canvas) {
                    const droppedNote = plan.dropped.length ? t(`（该档案最多带 ${choice.capability.maxImages} 张图，@图${plan.dropped.join('、@图')} 本次未发送）`, t.format` (Profile supports up to ${choice.capability.maxImages} images. @图${plan.dropped.join(', @图')} omitted)`) : '';
                    directorState.messages.push({ role: 'ai', text: t(`已把 ${run.annotations.length} 处圈选编译为云端改图指令，正提交到「${choice.profile.name || choice.profile.model}」${droppedNote}...`, t.format`Compiled ${run.annotations.length} regions into cloud edit instructions. Submitting to ${choice.profile.name || choice.profile.model}${droppedNote}...`) });
                }
                queueEngine.enqueueDirectorEdit({
                    engine: 'cloud_api',
                    compiledPrompt: plan.prompt,
                    cloudImageProfileId: choice.profile.id,
                    cloudRefDataUrls: plan.referenceDataUrls,
                    width: plan.width,
                    height: plan.height,
                    baseDataUrl: run.baseDataUrl,
                    baseWidth: run.baseWidth,
                    baseHeight: run.baseHeight,
                    onComplete: item => {
                        applyDirectorResult(ctx, run, item, 'cloud_edit', plan.prompt);
                        if (activeCanvas === run.canvas) showToast(t("云端改图完成，已保存到素材库", "Cloud edit completed and saved to the gallery"), 'success');
                    },
                });
                store.emit('director');
                return;
            }

            const { overlayDataUrl, maskDataUrl } = await renderDirectorOverlayAndMask(
                run.baseDataUrl,
                run.baseWidth,
                run.baseHeight,
                run.annotations,
                run.customMask,
            );

            let finalPrompt =
                run.manualCompiledPrompt.trim() ||
                compileLocalDirectorPrompt({
                    annotations: run.annotations,
                    globalNote: run.globalNote,
                    references: run.references,
                }).compiledPrompt;
            let mossRefinePrompt = '';

            if (run.canvas.workspaceId !== store.auth.user?.userId) return;
            if (vision.useVisionApi) {
                directorState.compilingVision = true;
                store.emit('director');
                try {
                    const visRes = await studioApi.visionCompileDirector({
                        provider: visionProfile.provider,
                        baseUrl: visionProfile.baseUrl,
                        apiKey: visionProfile.apiKey,
                        model: visionProfile.model,
                        promptCacheKey: visionProfile.promptCacheKey,
                        openAiApiMode: visionProfile.openAiApiMode,
                        streamUsage: visionProfile.streamUsage,
                        anthropicCacheTtl: visionProfile.anthropicCacheTtl,
                        anthropicSessionHeader: visionProfile.anthropicSessionHeader,
                        sessionId: run.canvas.visionSessionId,
                        overlayDataUrl,
                        baseDataUrl: run.baseDataUrl,
                        refDataUrls: run.references.map(r => r.dataUrl),
                        userText: userSummary,
                        spatialAnchors: buildSpatialAnchors(run.annotations),
                        historyLines,
                        canvasSize: `${run.baseWidth}x${run.baseHeight}`,
                    });
                    if (run.canvas.workspaceId !== store.auth.user?.userId) return;
                    const r = visRes.result;
                    if (activeCanvas === run.canvas) directorState.messages.push({
                        role: 'ai',
                        text: r.directorReply || t("已审片编译完成！", "Image review and compilation complete!"),
                        usage: visRes.usage,
                    });
                    if (!r.shouldRunEdit) {
                        directorState.compilingVision = false;
                        store.emit('director');
                        showToast(t("AI 已给出审片回复（这次没有出图）", "AI responded to the image review (no image generated this time)"), 'info');
                        return;
                    }
                    if (r.compiledPrompt) finalPrompt = r.compiledPrompt;
                    if (r.mossRefinePrompt) mossRefinePrompt = r.mossRefinePrompt;
                } finally {
                    directorState.compilingVision = false;
                }
            } else if (activeCanvas === run.canvas) {
                directorState.messages.push({
                    role: 'ai',
                    text: t(`已完成空间几何直编译（${run.annotations.length} 处坐标锚点），正按「${vision.pipelineMode}」管线提交精修端 ComfyUI...`, t.format`Compiled ${run.annotations.length} spatial anchors. Submitting to ComfyUI using the ${vision.pipelineMode} pipeline...`),
                });
            }

            queueEngine.enqueueDirectorEdit({
                compiledPrompt: finalPrompt,
                mossRefinePrompt,
                pipelineMode: vision.pipelineMode,
                loraPreset: vision.loraPreset,
                lockOutsideMask: vision.lockOutsideMask || Boolean(run.customMask),
                maskPreprocessed: Boolean(run.customMask),
                mossDenoise: vision.mossDenoise,
                mossSpeedMode: vision.mossSpeedMode,
                baseDataUrl: run.baseDataUrl,
                baseWidth: run.baseWidth,
                baseHeight: run.baseHeight,
                refDataUrls: run.references.map(r => r.dataUrl),
                maskDataUrl,
                onComplete: item => {
                    applyDirectorResult(ctx, run, item, vision.pipelineMode, finalPrompt);
                    if (activeCanvas === run.canvas) showToast(t("局部精修完成，已保存到素材库", "Retouch completed and saved to the gallery"), 'success');
                },
            });
            store.emit('director');
        } catch (err) {
            directorState.compilingVision = false;
            directorState.messages.push({ role: 'ai', text: t(`执行受阻：${err?.message || err}`, t.format`Execution blocked: ${err?.message || err}`) });
            store.emit('director');
            showToast(err?.message || t("精修任务提交失败", "Failed to submit retouch task"), 'error', 5000);
        }
    });
}

// ============================================================================
// AI 伙伴模式：右栏 = 圈选批注卡片 + AI 对话（技能驱动，会话持久化在本地）
// ============================================================================
let dirAgentChat = null;
let directorAttachmentSession = '';
const directorAttachments = new Map();

async function downscaleDataUrl(dataUrl, maxSide = 1280, quality = 0.85) {
    const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error(t("图片解码失败", "Image decoding failed")));
        el.src = dataUrl;
    });
    const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(img.naturalWidth * scale));
    c.height = Math.max(1, Math.round(img.naturalHeight * scale));
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', quality);
}

function getDirectorAgentChat(ctx) {
    if (dirAgentChat) return dirAgentChat;
    dirAgentChat = createAgentChat({
        kind: 'edit',
        containerId: 'dir_agent_chat',
        get placeholder() { return t("描述想怎么改（可引用 #1 #2 圈选编号、@图2 参考图）… Enter 发送", "Describe your edits (reference #1, #2 or @图2)… Enter to send"); },
        get emptyText() { return t("载入底图，圈出要改的地方并写批注，然后在这里说「开始改」。我会按启用的技能挑工作流、上传素材到 ComfyUI、出图并自查结果。", "Load a base image, select regions and write notes. Tell me to start editing here. I will choose a workflow using the enabled skills, upload assets to ComfyUI, generate and review the result."); },
        get quickPrompts() { return [t("按圈选批注开始精修", "Retouch based on the region notes"), t("先帮我分析这张图适合怎么改", "Suggest improvements to this image first"), t("上一张效果不够好，再自然一点", "Make the previous result more natural")]; },
        capture: captureDirectorRun,
        prepare: async (session, _text, run, { signal }) => {
            const { overlayDataUrl, maskDataUrl } = await renderDirectorOverlayAndMask(
                run.baseDataUrl,
                run.baseWidth,
                run.baseHeight,
                run.annotations,
                run.customMask,
            );
            const refs = run.references;
            if (directorAttachmentSession !== session.id) {
                directorAttachments.clear();
                directorAttachmentSession = session.id;
            }
            const attachment = async (dataUrl, kind, label, { forVision = false, previewSize, width, height } = {}) => {
                const cached = directorAttachments.get(kind);
                if (cached?.dataUrl === dataUrl && session.attachments?.some(a => a.id === cached.attachment.id)) return cached.attachment;
                signal.throwIfAborted();
                dirAgentChat.status = t("上传画布素材到本地会话...", "Uploading canvas assets to the local session...");
                dirAgentChat.render();
                const visionDataUrl = previewSize ? await downscaleDataUrl(dataUrl, previewSize) : undefined;
                signal.throwIfAborted();
                if (run.canvas.workspaceId !== store.auth.user?.userId) throw new Error(t("工作区已切换，请重新提交", "Workspace changed. Submit again."));
                const result = await studioApi.agentUploadAttachment(session.id, { dataUrl, kind, label, forVision, visionDataUrl, width, height });
                session.attachments = [...(session.attachments || []), result.attachment];
                directorAttachments.set(kind, { dataUrl, attachment: result.attachment });
                return result.attachment;
            };
            const size = { width: run.baseWidth, height: run.baseHeight };
            // 供 ComfyUI 使用原图；模型调用 view_image 时读取单独的审图预览。
            const baseAtt = await attachment(run.baseDataUrl, 'base', run.baseLabel || '底图', { ...size, previewSize: 1536 });
            const maskAtt = maskDataUrl ? await attachment(maskDataUrl, 'mask', '蒙版（白色=修改区）', size) : null;
            const refAtts = [];
            for (const [i, ref] of refs.entries()) {
                refAtts.push(await attachment(ref.dataUrl, `ref${i + 2}`, ref.note || ref.name || `参考图${i + 2}`, { forVision: true, previewSize: 1024 }));
            }
            const overlayAtt = await attachment(overlayDataUrl, 'overlay', '带编号标注的预览图', { forVision: true });

            const anchors = buildSpatialAnchors(run.annotations);
            const annLines = anchors.map(a => {
                const ann = run.annotations.find(x => x.index === a.index);
                const box = Array.isArray(a.bboxPct) ? `，范围 x:${a.bboxPct[0]}%-${a.bboxPct[2]}% y:${a.bboxPct[1]}%-${a.bboxPct[3]}%` : '';
                return `#${a.index} ${a.regionLabelZh}（${a.regionLabelEn}，面积 ${a.areaPct}%${box}）：${ann?.comment || '（未写批注）'}`;
            });
            const lines = [
                `底图 <Picture 1>：attachment:${baseAtt.id}（${run.baseWidth}×${run.baseHeight}，${run.baseLabel || ''}）`,
                ...refAtts.map((a, i) => `参考图 <Picture ${i + 2}>：attachment:${a.id}（用途：${refs[i].note || '未注明'}）`),
                maskAtt ? `蒙版：attachment:${maskAtt.id}（${run.customMask ? '已处理的自定义蒙版，应锁圈外，白色修改、灰色羽化，直接使用，请勿再次扩张或羽化' : '白色=全部圈选区域的并集'}）` : '蒙版：无（用户未圈选，按全图理解）',
                `标注预览图（仅供理解，已附给你看）：attachment:${overlayAtt.id}`,
                annLines.length ? `圈选批注：\n${annLines.join('\n')}` : '圈选批注：无',
                run.globalNote.trim() ? `整体补充意图：${run.globalNote.trim()}` : '',
                run.versions.length > 1
                    ? `已有版本：${run.versions.map(v => `${v.label}${v.itemId ? `(gallery:${v.itemId})` : ''}`).join('、')}；当前选中 ${run.versions[run.activeVersionIdx]?.label || ''}`
                    : '',
            ].filter(Boolean);
            return {
                defaultText: '按圈选批注开始精修',
                contextText: lines.join('\n'),
                attachmentIds: [overlayAtt.id, ...refAtts.map(a => a.id)],
            };
        },
        onMedia: (item, run) => applyDirectorResult(ctx, run, item, 'agent'),
        onOpenMedia: item => openLightbox(item, { onSendToVideo: () => ctx.sendItemToVideo(item) }),
    });
    return dirAgentChat;
}

function renderAgentRightColumn(anchors) {
    const anns = directorState.annotations;
    const annHtml = anns.length
        ? anns
              .map(a => {
                  const anc = anchors.find(x => x.index === a.index);
                  return `<div class="qin-ann-mini ${directorState.selectedAnnId === a.id ? 'is-selected' : ''}" data-ann-id="${escapeHtml(a.id)}">
                        <span class="qin-ann-dot" style="background:${escapeHtml(a.color)};">${a.index}</span>
                        <input type="text" class="qin-input" data-ann-comment="${escapeHtml(a.id)}" value="${escapeHtml(a.comment || '')}" placeholder="${anc ? escapeHtml(t(anc.regionLabelZh, anc.regionLabelEn)) : ''}${t("：这里改成…", ": Change this to…")}" />
                        <button type="button" class="qin-icon-btn is-sm" data-ann-del="${escapeHtml(a.id)}" title="${t("删除圈选", "Delete region")}">${icon('x', 11)}</button>
                    </div>`;
              })
              .join('')
        : `<div class="qin-meta-dim" style="font-size:11.5px;">${t("可选：用工具坞圈选区域并写批注，AI 会结合编号与位置理解；不圈选则按全图处理。", "Optional: select regions with the toolbar and write notes. The AI uses their numbers and locations. With no selections, it edits the whole image.")}</div>`;
    return `
        ${renderAgentPanelSeparator('dir_agent_panel')}
        <aside class="qin-dir-col qin-dir-agent-col" id="dir_agent_panel">
            <div class="qin-dir-ann-strip">${annHtml}</div>
            <div id="dir_agent_chat" class="qin-dir-agent-chat"></div>
        </aside>`;
}

function bindAgentRightColumn(root, ctx) {
    bindAgentPanelResize(root, 'director');
    const chat = getDirectorAgentChat(ctx);
    chat.render();
    chat.ensureLoaded();
}

function setupInteractiveCanvas(root) {
    const canvas = root.querySelector('#dir_draw_canvas');
    const imgEl = root.querySelector('#dir_base_img');
    if (!canvas || !imgEl) return;

    const syncSizeAndRedraw = (preview = null) => {
        const rect = imgEl.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const cw = Math.round(rect.width * dpr);
        const ch = Math.round(rect.height * dpr);
        if (canvas.width !== cw || canvas.height !== ch) {
            canvas.width = cw;
            canvas.height = ch;
        }
        const ctx2d = canvas.getContext('2d');
        drawAnnotationsOnCanvas(ctx2d, cw, ch, directorState.annotations, directorState.selectedAnnId, preview);
    };

    if (imgEl.complete) syncSizeAndRedraw();
    imgEl.onload = () => syncSizeAndRedraw();

    let drawing = false;
    let draftShape = null;

    const getNormPos = e => {
        const rect = canvas.getBoundingClientRect();
        return {
            x: Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width))),
            y: Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height))),
        };
    };

    canvas.style.cursor = directorState.tool === 'select' ? 'default' : 'crosshair';

    canvas.onpointerdown = e => {
        e.preventDefault();
        canvas.setPointerCapture(e.pointerId);
        const pt = getNormPos(e);

        if (directorState.tool === 'select') {
            // 命中检测：从后往前找包含点击坐标的标注
            const hit = [...directorState.annotations].reverse().find(a => {
                const b = getBounds(a);
                return pt.x >= b.x1 && pt.x <= b.x2 && pt.y >= b.y1 && pt.y <= b.y2;
            });
            directorState.selectedAnnId = hit ? hit.id : null;
            store.emit('director');
            return;
        }

        const nextIndex = directorState.annotations.length + 1;
        const color = MARKER_COLORS[(nextIndex - 1) % MARKER_COLORS.length];

        if (directorState.tool === 'pin') {
            const ann = {
                id: `ann_${Date.now()}`,
                index: nextIndex,
                kind: 'pin',
                color,
                comment: '',
                x: pt.x,
                y: pt.y,
                w: 0,
                h: 0,
                pinRadius: 0.08,
                visible: true,
            };
            directorState.annotations.push(ann);
            directorState.selectedAnnId = ann.id;
            store.emit('director');
            return;
        }

        drawing = true;
        if (directorState.tool === 'box') {
            draftShape = { kind: 'box', index: nextIndex, color, startX: pt.x, startY: pt.y, x: pt.x, y: pt.y, w: 0.01, h: 0.01, visible: true };
        } else if (directorState.tool === 'lasso') {
            draftShape = { kind: 'lasso', index: nextIndex, color, points: [pt], x: pt.x, y: pt.y, w: 0, h: 0, visible: true };
        } else if (directorState.tool === 'brush') {
            draftShape = {
                kind: 'brush',
                index: nextIndex,
                color,
                strokes: [{ radiusNorm: directorState.brushSizeNorm, points: [pt] }],
                x: pt.x,
                y: pt.y,
                w: 0,
                h: 0,
                visible: true,
            };
        }
        syncSizeAndRedraw(draftShape);
    };

    canvas.onpointermove = e => {
        if (!drawing || !draftShape) return;
        const pt = getNormPos(e);
        if (draftShape.kind === 'box') {
            draftShape.x = Math.min(draftShape.startX, pt.x);
            draftShape.y = Math.min(draftShape.startY, pt.y);
            draftShape.w = Math.max(0.01, Math.abs(pt.x - draftShape.startX));
            draftShape.h = Math.max(0.01, Math.abs(pt.y - draftShape.startY));
        } else if (draftShape.kind === 'lasso') {
            draftShape.points.push(pt);
        } else if (draftShape.kind === 'brush') {
            draftShape.strokes[0].points.push(pt);
        }
        syncSizeAndRedraw(draftShape);
    };

    canvas.onpointerup = () => {
        if (!drawing || !draftShape) return;
        drawing = false;
        const finalAnn = {
            ...draftShape,
            id: `ann_${Date.now()}`,
            comment: '',
        };
        delete finalAnn.startX;
        delete finalAnn.startY;
        const valid =
            (finalAnn.kind === 'box' && (finalAnn.w > 0.015 || finalAnn.h > 0.015)) ||
            (finalAnn.kind === 'lasso' && finalAnn.points.length >= 3) ||
            (finalAnn.kind === 'brush' && finalAnn.strokes[0].points.length >= 2);
        draftShape = null;
        if (valid) {
            directorState.annotations.push(finalAnn);
            directorState.selectedAnnId = finalAnn.id;
            store.emit('director');
        } else {
            syncSizeAndRedraw();
        }
    };
}
