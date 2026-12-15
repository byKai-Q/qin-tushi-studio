/**
 * Qin图视工作室 —— 统一任务调度引擎
 * 核心机制：
 * 1. 默认串行排队，云端中转可开启并发，支持 Batch 批量连抽与剧本多卡一键入队
 * 2. 双客户端隔离（imageComfyClient / videoComfyClient）+ NovelAI V5/V4.5/V4/V3 引擎无缝切换
 * 3. 单任务精准中止（排队态直接移出队列 / 运行态调用 ComfyClient.cancelPrompt 删队或 /interrupt 释放显存）
 * 4. 全局暂停/恢复队列 + 一键全停 + 失败任务一键重试
 * 5. 生成成品自动落盘到服务端 data/media/ 并同步写入图库与分镜卡片回调
 */

import { ComfyClient, ComfyCancelledError } from './core/comfy-client.js';
import { NovelAiClient, NovelAiCancelledError, buildNovelAiGeneratePayload } from './core/novelai-client.js';
import {
    buildExecutablePrompt,
    buildExecutableVideoPrompt,
    computeScaledVideoSize,
    isVideoOnlyWorkflow,
    resolveMatchedReferenceImages,
    applyReferenceImagesToPrompt,
} from './core/workflow-analyzer.js';
import {
    applyPromptReplacements,
    composePositivePrompt,
    assembleFullImagePrompts,
} from './core/tag-parser.js';
import {
    buildH3EditWorkflow,
    buildMossRefineWorkflow,
} from './core/director-workflows.js';
import { formatGenerationDuration, inspectAndResizeImage, readFileAsDataUrl } from './canvas-utils.js';
import { studioApi } from './api.js';
import { store } from './state.js';
import { redactDiagnostic } from './core/error-diagnostics.js';
import { MUPIXART_SD55_PROTOCOL } from './core/cloud-presets.js';
import { CLOUD_VIDEO_INLINE_LIMIT, CUSTOM_MEDIA_PROTOCOL, cloudReferenceSettings, cloudVideoReferenceSettings, mediaRatioDimensions } from './core/cloud-media-inputs.js';
import { storyboardReferenceSettings } from './core/storyboard-references.js';
import { cloudEditProblem } from './core/director-cloud-edit.js';
import { requestTela, telaPrivacyEnabled, telaWorkspaceMediaPath, uploadTelaAsset, waitForTelaPoll } from './core/tela-client.js';
import { computeTelaFrameSize, normalizeTelaFrameScale, telaStoryboardSizeSettings } from './core/tela-frame-size.js';
import { comfyVideoMediaFormat, resolveComfyVideoMediaBindings, uploadComfyMediaInput } from './core/comfy-video-media.js';
import { normalizeGenerationDurationMs } from './core/generation-timing.js';
import { getLanguage, t } from './i18n.js';

// 队列保留原始状态和诊断信息，在界面渲染时翻译工作室自身生成的进度文案。
const QUEUE_STAGE_LABELS_EN = new Map([
    ['队列已暂停（等待恢复）', 'Queue paused (waiting to resume)'],
    ['等待排队中...', 'Waiting in queue...'],
    ['等待分镜首尾帧出图…', 'Waiting for storyboard frames…'],
    ['等待精修管线排队...', 'Waiting in the retouch queue...'],
    ['已取消排队', 'Removed from queue'],
    ['正在取消 Tela 任务准备…', 'Cancelling Tela task preparation…'],
    ['正在取消云端请求...', 'Cancelling cloud request...'],
    ['正在中止并释放显存...', 'Interrupting and releasing VRAM...'],
    ['已批量取消', 'Cancelled in batch'],
    ['正在中止当前渲染...', 'Interrupting current render...'],
    ['正在装配工作流与参数...', 'Preparing workflow and parameters...'],
    ['已手动停止', 'Stopped manually'],
    ['已生成，成品待取回', 'Generated, awaiting retrieval'],
    ['已受理，成品待取回', 'Accepted, awaiting retrieval'],
    ['正在检查 Tela 连接…', 'Checking Tela connection…'],
    ['正在导入分镜首帧…', 'Importing storyboard first frame…'],
    ['正在导入分镜尾帧…', 'Importing storyboard last frame…'],
    ['Tela 正在出片，本镜等待上一单完成…', 'Waiting for the previous Tela render…'],
    ['正在提交分镜到 Tela…', 'Submitting storyboard shot to Tela…'],
    ['Tela 已接单，正在等待成片…', 'Tela accepted the task. Waiting for the video…'],
    ['正在落盘保存至图视资产库...', 'Saving to the gallery...'],
    ['正在落盘保存 NovelAI 成图...', 'Saving NovelAI image...'],
    ['正在准备视频首帧图片...', 'Preparing first video frame...'],
    ['正在读取首帧尺寸并按 32 倍数计算分辨率...', 'Reading first frame dimensions and aligning resolution to multiples of 32...'],
    ['正在落盘保存生成视频...', 'Saving generated video...'],
    ['上传无涂鸦干净底图与参考图至精修端 ComfyUI...', 'Uploading clean base image and references to ComfyUI...'],
    ['阶段 1：运行 MiniMax-H3-Image 6步空间改图...', 'Stage 1: Running MiniMax-H3-Image 6-step spatial edit...'],
    ['阶段 2：将 H3 中间图送入 MOSS V3 低重绘精修...', 'Stage 2: Sending H3 output to MOSS V3 for low-denoise retouch...'],
    ['运行 MOSS V3 局部质感直修管线...', 'Running MOSS V3 local texture retouch...'],
    ['正在保存精修成品...', 'Saving retouched image...'],
    ['渲染完成，正在接收图片...', 'Rendering complete. Receiving images...'],
    ['正在解压 NovelAI 返回的图像包...', 'Unpacking NovelAI image archive...'],
    ['NovelAI 生图完成', 'NovelAI image generation complete'],
    ['正在提交工作流到 ComfyUI...', 'Submitting workflow to ComfyUI...'],
    ['ComfyUI 开始执行工作流...', 'ComfyUI has started executing the workflow...'],
    ['ComfyUI 正在执行工作流...', 'ComfyUI is executing the workflow...'],
    ['已提交至 ComfyUI，等待开始执行...', 'Submitted to ComfyUI. Waiting to start...'],
    ['渲染完成，正在下载生成的视频...', 'Rendering complete. Downloading video...'],
    ['渲染完成，正在下载生成的图片...', 'Rendering complete. Downloading images...'],
    ['正在取回渠道成品…', 'Retrieving output from the provider…'],
    ['Mupixart 已出图，正在取回成品…', 'Mupixart image generated. Retrieving output…'],
    ['正在下载高清成图...', 'Downloading full-resolution image...'],
    ['正在拉取成品图并写入资产库...', 'Downloading image and saving it to the gallery...'],
    ['正在由服务端下载海螺/H3 成片 MP4...', 'Server is downloading the Hailuo/H3 MP4...'],
    ['正在下载即梦 Seedance 成片 MP4...', 'Downloading the Seedance MP4...'],
    ['正在拉取 OpenAI /content 视频二进制流...', 'Retrieving OpenAI /content video stream...'],
    ['正在由服务端下载视频并永久落盘...', 'Server is downloading and saving the video...'],
    ['正在由服务端免跨域下载视频...', 'Server is downloading the video...'],
    ['正在由服务端免跨域下载成品图...', 'Server is downloading the image...'],
    ['正在保存到工作室素材库…', 'Saving to the gallery…'],
]);

const QUEUE_STAGE_PATTERNS_EN = [
    [/^正在准备分镜参考图 (\d+\/\d+)…$/, 'Preparing storyboard references $1…'],
    [/^正在导入参考图 (\d+\/\d+)…$/, 'Importing reference images $1…'],
    [/^正在调度云端中转生图 \((.*)\)\.\.\.$/, 'Dispatching cloud image generation ($1)...'],
    [/^正在提交云端视频 \((.*)\)\.\.\.$/, 'Submitting cloud video ($1)...'],
    [/^上传首帧至视频 ComfyUI \((.*)\)\.\.\.$/, 'Uploading first frame to ComfyUI ($1)...'],
    [/^正在调度云端改图 \((.*)\)\.\.\.$/, 'Dispatching cloud edit ($1)...'],
    [/^正在请求 NovelAI \((.*)\)，等待接口返回\.\.\.$/, 'Requesting NovelAI ($1). Waiting for a response...'],
    [/^正在执行：(.*)$/, 'Executing: $1'],
    [/^采样进度 (.*)$/, 'Sampling progress $1'],
    [/^ComfyUI 队列排队中（前方还有 (\d+) 个任务，开始执行后才计时）\.\.\.$/, 'Waiting in ComfyUI queue ($1 ahead; timer starts when execution begins)...'],
    [/^ComfyUI 正在执行工作流（已运行 (.*)）\.\.\.$/, (label, duration) => t(label, t.format`ComfyUI is executing the workflow (elapsed ${duration.replace(/ 小时/g, 'h').replace(/ 分钟/g, 'm').replace(/ 秒/g, 's').replace('超时上限', t('超时上限', 'timeout')).replace('不限时', t('不限时', 'no time limit'))})...`)],
    [/^视频生成完成（共 (\d+) 个）$/, 'Generated $1 videos'],
    [/^生成完成（共 (\d+) 张）$/, 'Generated $1 images'],
    [/^正在连接对话流中转 \((.*)\)\.\.\.$/, 'Connecting to chat relay ($1)...'],
    [/^中转流式生成中 \((.*)\)\.\.\.$/, 'Streaming relay generation ($1)...'],
    [/^正在提交 Mupixart SD55 (.*) 生图任务…$/, 'Submitting Mupixart SD55 $1 image task…'],
    [/^Mupixart SD55 续查，任务 ID (.*)$/, 'Resuming Mupixart SD55, task ID $1'],
    [/^Mupixart SD55 已受理，任务 ID (.*)$/, 'Mupixart SD55 accepted, task ID $1'],
    [/^正在调用 Gemini 原生画图 \((.*)\)\.\.\.$/, 'Calling native Gemini image generation ($1)...'],
    [/^正在提交异步生图任务 \((.*)\)\.\.\.$/, 'Submitting asynchronous image task ($1)...'],
    [/^正在上传 (\d+) 张参考图并调用改图接口 \((.*)\)\.\.\.$/, 'Uploading $1 references and calling edit API ($2)...'],
    [/^正在调用云端生图接口 \((.*)\)\.\.\.$/, 'Calling cloud image API ($1)...'],
    [/^云端任务 \[(.*)\] · 第 (\d+) 次轮询 \((.*)\)$/, 'Cloud task [$1] · Poll $2 ($3)'],
    [/^正在提交海螺 \/ H3 视频任务 \((.*)\)\.\.\.$/, 'Submitting Hailuo / H3 video task ($1)...'],
    [/^已拿到 file_id \((.*)\)，正在取件下载链接\.\.\.$/, 'Received file_id ($1). Retrieving download link...'],
    [/^正在提交火山方舟 \/ 即梦 Seedance 视频任务 \((.*)\)\.\.\.$/, 'Submitting Volcengine / Seedance video task ($1)...'],
    [/^正在上传首帧并提交云端视频 \((.*)\)\.\.\.$/, 'Uploading first frame and submitting cloud video ($1)...'],
    [/^正在提交云端视频任务 \((.*)\)\.\.\.$/, 'Submitting cloud video task ($1)...'],
    [/^正在提交 (.*)…$/, 'Submitting $1…'],
    [/^正在续查任务 (.*)$/, 'Resuming task $1'],
    [/^渠道已受理任务 (.*)$/, 'Provider accepted task $1'],
    [/^渠道任务状态 (.*) · 第 (\d+) 次查询$/, 'Provider task status $1 · Poll $2'],
    [/^云端暂时无响应（(.*)），(\d+) 秒后重试（第 (\d+\/\d+) 次）$/, (label, reason, delay, attempts) => t(label, t.format`Cloud provider temporarily unresponsive (${reason === '网络异常' ? t('网络异常', 'network error') : reason}). Retrying in ${delay}s (attempt ${attempts})`)],
];

function localizedQueueStage(label) {
    const exact = QUEUE_STAGE_LABELS_EN.get(label);
    if (exact) return t(label, exact);
    const pipeline = /^(H3 改图|MOSS 精修|MOSS 直修)：(.*)$/.exec(label);
    if (pipeline) {
        const names = { 'H3 改图': 'H3 edit', 'MOSS 精修': 'MOSS retouch', 'MOSS 直修': 'MOSS direct' };
        return `${t(pipeline[1], names[pipeline[1]])}: ${localizedQueueStage(pipeline[2])}`;
    }
    for (const [pattern, replacement] of QUEUE_STAGE_PATTERNS_EN) {
        if (pattern.test(label)) return label.replace(pattern, typeof replacement === 'function' ? replacement : t(label, replacement));
    }
    return label;
}

export function formatQueueStageText(task) {
    const label = task?.stageText || '';
    if (task?.status === 'done' && task.resultItem) {
        const { width, height, durationMs } = task.resultItem;
        return `${t('完成', 'Completed')} (${width || '?'}×${height || '?'}) · ${formatGenerationDuration(durationMs)}`;
    }
    if (task?.status === 'error' && label === task.error) return label;
    return getLanguage() === 'zh-CN' ? label : localizedQueueStage(label);
}

const QUEUE_TITLE_LABELS = [
    ['图像生成', 'Image generation'],
    ['云端视频 (Relay)', 'Cloud video (Relay)'],
    ['图生视频 (I2V)', 'Image-to-video (I2V)'],
    ['局部精修 · H3 6步改图', 'Retouch · H3 6-step edit'],
    ['局部精修 · H3→MOSS 两段', 'Retouch · H3→MOSS'],
    ['局部精修 · MOSS 直修', 'Retouch · MOSS direct'],
    ['局部精修 · 云端改图', 'Retouch · Cloud edit'],
    ['局部精修', 'Retouch'],
];

export function formatQueueTaskTitle(task) {
    const title = task?.title || '';
    const retry = /(?: \((?:重试|Retry)\))+$/.exec(title);
    const base = retry ? title.slice(0, retry.index) : title;
    const known = QUEUE_TITLE_LABELS.find(([zh, en]) => base === zh || base === en);
    let label = known ? t(...known) : base;
    const batch = /^(?:生图|Image) #(\d+\/\d+)$/.exec(base);
    if (batch) label = t(`生图 #${batch[1]}`, t.format`Image #${batch[1]}`);
    if (task?.sourceTag === 'storyboard') {
        const shotLabels = [
            ['分镜', 'Storyboard'],
            ['分镜视频', 'Storyboard video'],
            ['自由分镜', 'Freeform shot'],
            ['自由分镜视频', 'Freeform video shot'],
        ];
        const shot = /^(.*?) #(\d+)(?: · (取回成图|取回视频|Retrieve image|Retrieve video))?$/.exec(base);
        const kind = shot && shotLabels.find(([zh, en]) => shot[1] === zh || shot[1] === en);
        if (kind) {
            const retrieval = shot[3] ? (['取回成图', 'Retrieve image'].includes(shot[3]) ? t(' · 取回成图', ' · Retrieve image') : t(' · 取回视频', ' · Retrieve video')) : '';
            label = `${t(...kind)} #${shot[2]}${retrieval}`;
        }
    }
    return label + (retry ? retry[0].replace(/ \((?:重试|Retry)\)/g, t(' (重试)', ' (Retry)')) : '');
}

export const imageComfyClient = new ComfyClient({ baseUrl: 'http://127.0.0.1:8188' });
export const videoComfyClient = new ComfyClient({ baseUrl: 'http://127.0.0.1:8188' });
export const directorComfyClient = new ComfyClient({ baseUrl: 'http://127.0.0.1:8188' });
export const novelAiClient = new NovelAiClient();

export function syncClientUrls() {
    imageComfyClient.setBaseUrl(store.config.comfyUrl || 'http://127.0.0.1:8188');
    videoComfyClient.setBaseUrl(store.getEffectiveVideoComfyUrl());
    directorComfyClient.setBaseUrl(store.getEffectiveDirectorComfyUrl());
}

/**
 * 计算当前配置下最终实际发往引擎的完整正/负面提示词与命中的参考图（供界面实时预览 & 一键复制）
 */
export function buildPreviewPrompts(rawPrompt = '', options = {}) {
    const cfg = store.config;
    const rules = cfg.promptReplacements || [];
    const replRes = applyPromptReplacements(rawPrompt, rules);
    const replaced = replRes.text || '';

    const pinnedRefs = Array.isArray(options.pinnedRefImages) ? options.pinnedRefImages : [];
    const explicitRefs = Array.isArray(options.referenceImages) ? options.referenceImages : null;
    const matchReferences = text => explicitRefs
        ? { selectedImages: explicitRefs, remappedPromptText: text, matchedRules: [] }
        : resolveMatchedReferenceImages(text, cfg.refImageRules || [], {
            defaultImage: cfg.refDefaultImage || '',
            remapPictureNumbers: true,
        });
    const matchInfo = matchReferences(replaced);

    // 合并界面手动勾选的参考图（去重）
    const combinedRefs = [...pinnedRefs];
    for (const img of matchInfo.selectedImages) {
        if (!combinedRefs.includes(img)) combinedRefs.push(img);
    }

    const effectivePrompt = matchInfo.remappedPromptText || replaced;
    const assembled = assembleFullImagePrompts({
        engine: cfg.imageEngine || 'comfyui',
        corePrompt: rawPrompt,
        promptReplacements: rules,
        positivePrefix: cfg.positivePrefix || '',
        positiveSuffix: cfg.positiveSuffix || '',
        novelai: cfg.novelai || {},
        customTextValues: cfg.customTextValues || {},
        textSlotsMeta: cfg.textSlotsMeta || [],
        positiveSlotId: cfg.positiveSlotId || '',
        workflowApiPrompt: cfg.workflowApiPrompt || null,
        remapPositiveFn: text => matchReferences(text).remappedPromptText || text,
    });

    return {
        rawPrompt,
        replacedPrompt: replaced,
        appliedReplacementCount: replRes.appliedCount || 0,
        effectivePrompt,
        finalPositive: assembled.positive,
        finalNegative: assembled.negative,
        positiveSummary: assembled.positiveSummary || '',
        negativeSummary: assembled.negativeSummary || '',
        matchedRules: matchInfo.matchedRules || [],
        selectedImages: combinedRefs,
    };
}

/** 拼装视频主正向提示词，供 ComfyUI、云端中转和预览共用。 */
export function buildVideoPrompt(rawPrompt = '', video = store.config.video || {}) {
    const { text } = applyPromptReplacements(rawPrompt, video.promptReplacements || []);
    return composePositivePrompt(text, video.positivePrefix, video.positiveSuffix);
}

// 分镜按入队时的编号与顺序发送，切换档案格式后不能静默丢图或混发两种素材。
function checkStoryboardImageInputs(task, profile) {
    if (task.storyboardPositive == null || task.remoteTaskId) return;
    const files = task.storyboardReferences.length;
    const urls = task.cloudRefUrls.length;
    if (!files && !urls) return;
    const { images, maxImages } = storyboardReferenceSettings(task.engine, profile);
    if (images === 'none') throw new Error('当前生图引擎或档案不支持参考图，请更换后再生成。');
    if ((files && images !== 'data_url') || (urls && images !== 'url')) {
        throw new Error('当前生图档案与入队时的参考图格式不一致，请从分镜重新生成。');
    }
    if (files + urls > maxImages) throw new Error(`本镜点名了 ${files + urls} 张参考图，当前档案最多接受 ${maxImages} 张。`);
}

export class StudioQueueEngine {
    #frameDependencies = new WeakMap();

    constructor() {
        this.tasks = []; // 保留最近 60 条任务历史（含运行中、排队中、已完成、失败、取消）
        this.paused = false;
        this._dispatching = false;
        this.listeners = new Set();
    }

    subscribe(fn) {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    }

    emit(change = 'state') {
        for (const fn of this.listeners) {
            try {
                fn(this.getSnapshot(), change);
            } catch (err) {
                console.error('[QueueEngine listener]', err);
            }
        }
    }

    getSnapshot() {
        const runningTasks = this.tasks.filter(t => t.status === 'running');
        const queued = this.tasks.filter(t => t.status === 'queued');
        return {
            paused: this.paused,
            runningTasks,
            queuedCount: queued.length,
            activeCount: runningTasks.length + queued.length,
            tasks: this.tasks,
        };
    }

    setPaused(flag) {
        this.paused = Boolean(flag);
        this.emit();
        if (!this.paused) {
            this._drain();
        }
    }

    togglePause() {
        this.setPaused(!this.paused);
    }

    setCloudParallel(enabled) {
        store.updateConfig(c => (c.cloud.allowParallel = Boolean(enabled)), { immediate: true });
        this._drain();
    }

    /**
     * 入队生图任务（支持单张或批量）
     */
    enqueueImage(params = {}) {
        const count = Math.min(8, Math.max(1, Number(params.batchCount) || 1));
        const config = store.config;
        const engine = params.engine || config.imageEngine || 'comfyui';
        const activeCloudProfile = engine === 'cloud_api' ? (params.cloudImageProfileId
            ? config.cloud?.imageProfiles?.find(item => item.id === params.cloudImageProfileId) : store.getActiveCloudImageProfile()) : null;
        const aspectRatio = params.aspectRatio || activeCloudProfile?.aspectRatio || '';
        const customSizing = activeCloudProfile?.protocol === CUSTOM_MEDIA_PROTOCOL ? activeCloudProfile.protocolConfig?.sizing : null;
        const sized = customSizing && ['ratio', 'resolution'].includes(customSizing.mode) ? mediaRatioDimensions(aspectRatio) : null;
        const width = params.width ?? (activeCloudProfile ? sized?.width || config.width : null);
        const height = params.height ?? (activeCloudProfile ? sized?.height || config.height : null);
        const cloudImageProfileId = params.cloudImageProfileId || activeCloudProfile?.id || '';
        // 正面词和引用列表是同一份快照。空数组表示本镜未引用，禁止回退到默认参考图。
        const storyboardPositive = typeof params.storyboardPositive === 'string' ? params.storyboardPositive : undefined;
        const created = [];
        for (let i = 0; i < count; i++) {
            const task = {
                id: `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
                workspaceId: store.auth.user?.userId || '',
                kind: 'image',
                engine,
                title: count > 1 ? `生图 #${i + 1}/${count}` : params.title || '图像生成',
                prompt: String(params.prompt || ''),
                storyboardPositive,
                pinnedRefImages: Array.isArray(params.pinnedRefImages) ? [...params.pinnedRefImages] : [],
                cloudRefDataUrls: Array.isArray(params.cloudRefDataUrls) ? [...params.cloudRefDataUrls] : [],
                cloudRefUrls: Array.isArray(params.cloudRefUrls) ? [...params.cloudRefUrls] : storyboardPositive != null ? [] : null,
                cloudImageProfileId,
                remoteTaskId: params.remoteTaskId || undefined,
                remoteTaskPhase: params.remoteTaskPhase,
                onRemoteTask: params.onRemoteTask || null,
                storyboardReferences: Array.isArray(params.storyboardReferences) ? [...params.storyboardReferences] : storyboardPositive != null ? [] : null,
                lockSeed: Boolean(params.lockSeed),
                fixedSeed: params.fixedSeed ?? null,
                width,
                height,
                aspectRatio,
                size: params.size || '',
                resolution: params.resolution ?? activeCloudProfile?.resolution ?? '',
                sourceTag: params.sourceTag || 'studio', // 'studio' | 'storyboard'
                cardId: params.cardId || null,
                onComplete: params.onComplete || null,
                onProgress: params.onProgress || null,
                onError: params.onError || null,
                status: 'queued', // 'queued' | 'running' | 'done' | 'error' | 'cancelled'
                progress: 0,
                stageText: this.paused ? '队列已暂停（等待恢复）' : '等待排队中...',
                error: '',
                errorDetails: '',
                resultItem: null,
                createdAt: Date.now(),
                startedAt: 0,
                finishedAt: 0,
                abortController: null,
            };
            this.tasks.unshift(task);
            created.push(task);
        }
        this._trimHistory();
        this.emit();
        this._drain();
        return created;
    }

    /**
     * 入队图生视频（I2V）任务
     */
    enqueueVideo(params = {}) {
        const engine = params.engine || (store.config.videoEngine === 'cloud_api' ? 'cloud_api' : 'comfyui-video');
        const telaMode = engine === 'tela' ? (params.telaMode === 'ref2va' ? 'ref2va' : 'fl2va') : undefined;
        const telaSizing = telaMode === 'fl2va' ? telaStoryboardSizeSettings(store.config) : null;
        const activeProfile = engine === 'cloud_api' ? (params.cloudVideoProfileId
            ? store.config.cloud?.videoProfiles?.find(item => item.id === params.cloudVideoProfileId) : store.getActiveCloudVideoProfile()) : null;
        const task = {
            id: `vjob_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            workspaceId: store.auth.user?.userId || '',
            kind: 'video',
            engine,
            title: params.title || (engine === 'tela' ? `Tela ${telaMode === 'ref2va' ? 'Ref2VA' : 'FL2VA'}` : engine === 'cloud_api' ? '云端视频 (Relay)' : '图生视频 (I2V)'),
            prompt: String(params.prompt || ''),
            sourceImageUrl: params.sourceImageUrl || '',
            sourceImageBlob: params.sourceImageBlob || null,
            sourceItemId: params.sourceItemId || '',
            sourceWidth: Number(params.sourceWidth) || 0,
            sourceHeight: Number(params.sourceHeight) || 0,
            telaMode,
            telaSizeMode: telaSizing ? (params.telaSizeMode ?? telaSizing.mode) : undefined,
            telaResolutionScale: telaSizing ? normalizeTelaFrameScale(params.telaResolutionScale ?? telaSizing.scale) : undefined,
            telaRenderOptions: telaMode ? structuredClone(params.telaRenderOptions ?? store.config.telaRenderPresets?.[telaMode] ?? {}) : undefined,
            telaJobId: engine === 'tela' ? params.telaJobId : undefined,
            telaPrivacy: engine === 'tela' && (params.telaPrivacy === true || telaPrivacyEnabled(store.auth.user?.userId)),
            firstFrameUrl: params.firstFrameUrl || '',
            lastFrameUrl: params.lastFrameUrl || '',
            lastFrameBlob: params.lastFrameBlob || null,
            lastFrameItemId: params.lastFrameItemId || '',
            lastFrameCardKey: params.lastFrameCardKey || '',
            videoReferenceImages: Array.isArray(params.videoReferenceImages) ? params.videoReferenceImages.map(material => ({ ...material })) : [],
            videoReferenceVideos: Array.isArray(params.videoReferenceVideos) ? params.videoReferenceVideos.map(material => ({ ...material })) : [],
            cloudRefDataUrls: Array.isArray(params.cloudRefDataUrls) ? [...params.cloudRefDataUrls] : [],
            cloudRefUrls: Array.isArray(params.cloudRefUrls) ? [...params.cloudRefUrls] : null,
            cloudVideoProfileId: params.cloudVideoProfileId || activeProfile?.id || '',
            cloudRefImageInputs: Array.isArray(params.cloudRefImageInputs) ? [...params.cloudRefImageInputs] : [],
            cloudRefVideoInputs: Array.isArray(params.cloudRefVideoInputs) ? [...params.cloudRefVideoInputs] : [],
            cloudRefVideoUrls: Array.isArray(params.cloudRefVideoUrls) ? [...params.cloudRefVideoUrls] : [],
            cloudRefVideoDataUrls: Array.isArray(params.cloudRefVideoDataUrls) ? [...params.cloudRefVideoDataUrls] : [],
            remoteTaskId: params.remoteTaskId || undefined,
            remoteTaskPhase: params.remoteTaskPhase,
            onRemoteTask: params.onRemoteTask || null,
            storyboardReferences: Array.isArray(params.storyboardReferences) ? [...params.storyboardReferences] : null,
            storyboardWithoutFrame: params.storyboardWithoutFrame === true,
            duration: params.duration ?? activeProfile?.duration ?? null,
            resolution: params.resolution || activeProfile?.resolution || '',
            aspectRatio: params.aspectRatio || activeProfile?.aspectRatio || '',
            width: Number(params.width ?? activeProfile?.width) || 0,
            height: Number(params.height ?? activeProfile?.height) || 0,
            sourceTag: params.sourceTag || 'video',
            cardId: params.cardId || null,
            onComplete: params.onComplete || null,
            onProgress: params.onProgress || null,
            onError: params.onError || null,
            status: 'queued',
            progress: 0,
            stageText: this.paused ? '队列已暂停（等待恢复）' : '等待排队中...',
            error: '',
            errorDetails: '',
            resultItem: null,
            createdAt: Date.now(),
            startedAt: 0,
            finishedAt: 0,
            abortController: null,
        };
        if (!task.telaJobId && !task.remoteTaskId && (params.sourceFrameTask || params.lastFrameTask)) {
            this.#frameDependencies.set(task, { first: params.sourceFrameTask, last: params.lastFrameTask });
            if (!this.paused) task.stageText = '等待分镜首尾帧出图…';
        }
        this.tasks.unshift(task);
        this._trimHistory();
        this.emit();
        this._drain();
        return task;
    }

    /**
     * 入队 Qin 视觉导演台精修任务（H3 极速 / H3→MOSS 两阶段精修 / MOSS 局部直修）
     */
    enqueueDirectorEdit(params = {}) {
        const modeMap = {
            h3_fast: '局部精修 · H3 6步改图',
            h3_to_moss: '局部精修 · H3→MOSS 两段',
            moss_direct: '局部精修 · MOSS 直修',
            cloud_edit: '局部精修 · 云端改图',
        };
        // 云端改图沿用 cloud_api 引擎标记，自动继承云端任务的并发、取消、密钥脱敏与队列显示规则；本地管线保持不变。
        const cloudEdit = params.engine === 'cloud_api';
        const task = {
            id: `dir_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            workspaceId: store.auth.user?.userId || '',
            kind: 'director',
            engine: cloudEdit ? 'cloud_api' : 'director-comfyui',
            ...(cloudEdit ? {
                cloudImageProfileId: String(params.cloudImageProfileId || ''),
                cloudRefDataUrls: Array.isArray(params.cloudRefDataUrls) ? [...params.cloudRefDataUrls] : [],
                width: Number(params.width) || 0,
                height: Number(params.height) || 0,
                remoteTaskId: params.remoteTaskId || undefined,
                remoteTaskPhase: params.remoteTaskPhase,
            } : {}),
            title: params.title || modeMap[cloudEdit ? 'cloud_edit' : params.pipelineMode] || '局部精修',
            prompt: String(params.compiledPrompt || ''),
            mossRefinePrompt: String(params.mossRefinePrompt || ''),
            negativePrompt: String(params.negativePrompt || ''),
            pipelineMode: cloudEdit ? 'cloud_edit' : params.pipelineMode || 'h3_fast',
            loraPreset: params.loraPreset || 'clean_edit',
            lockOutsideMask: Boolean(params.lockOutsideMask),
            maskPreprocessed: Boolean(params.maskPreprocessed),
            mossDenoise: Number(params.mossDenoise) || 0.34,
            mossSpeedMode: params.mossSpeedMode || 'fast_8steps',
            baseDataUrl: params.baseDataUrl || '',
            baseWidth: Number(params.baseWidth) || 1024,
            baseHeight: Number(params.baseHeight) || 1024,
            refDataUrls: Array.isArray(params.refDataUrls) ? [...params.refDataUrls] : [],
            maskDataUrl: params.maskDataUrl || '',
            seed: params.seed ?? null,
            onComplete: params.onComplete || null,
            onProgress: params.onProgress || null,
            onError: params.onError || null,
            status: 'queued',
            progress: 0,
            stageText: this.paused ? '队列已暂停（等待恢复）' : '等待精修管线排队...',
            error: '',
            errorDetails: '',
            resultItem: null,
            createdAt: Date.now(),
            startedAt: 0,
            finishedAt: 0,
            abortController: null,
        };
        this.tasks.unshift(task);
        this._trimHistory();
        this.emit();
        this._drain();
        return task;
    }

    canCancelTask(task) {
        return task.status === 'queued' || (task.status === 'running' && !(task.engine === 'tela' && (task.telaSubmitting || task.telaJobId)));
    }

    cancelTask(taskId) {
        const task = this.tasks.find(t => t.id === taskId);
        if (!task || !this.canCancelTask(task)) return;
        if (task.status === 'queued') {
            task.status = 'cancelled';
            task.stageText = '已取消排队';
            task.finishedAt = Date.now();
            this.emit();
            this._drain();
            return;
        }
        if (task.status === 'running' && task.abortController) {
            task.stageText = task.engine === 'tela' ? '正在取消 Tela 任务准备…' : task.engine === 'cloud_api' ? '正在取消云端请求...' : '正在中止并释放显存...';
            this.emit();
            task.abortController.abort();
        }
    }

    cancelAll() {
        for (const task of this.tasks) {
            if (!this.canCancelTask(task)) continue;
            if (task.status === 'queued') {
                task.status = 'cancelled';
                task.stageText = '已批量取消';
                task.finishedAt = Date.now();
            } else if (task.status === 'running' && task.abortController) {
                task.stageText = '正在中止当前渲染...';
                task.abortController.abort();
            }
        }
        this.emit();
    }

    _workspaceOptions(task) {
        const signal = task.abortController.signal;
        signal.throwIfAborted();
        if (!task.workspaceId || task.workspaceId !== store.auth.user?.userId) {
            throw new ComfyCancelledError('工作空间已切换，旧任务不再写入作品');
        }
        return { workspaceId: task.workspaceId, signal };
    }

    async _flushCloudProfile(task) {
        this._workspaceOptions(task);
        try { await store.flushConfigSave(); }
        catch { throw new Error('云端档案保存失败，请检查工作室连接后重试。'); }
    }

    _recordCloudTask(task, { remoteTaskId, remoteTaskPhase }) {
        if (!remoteTaskId) return;
        const phase = task.remoteTaskId === remoteTaskId && task.remoteTaskPhase === 'result_ready' ? 'result_ready' : (remoteTaskPhase || 'accepted');
        if (task.remoteTaskId === remoteTaskId && task.remoteTaskPhase === phase) return;
        task.remoteTaskId = remoteTaskId;
        task.remoteTaskPhase = phase;
        Promise.resolve(task.onRemoteTask?.(task)).catch(error => console.warn('未能回写分镜的云端任务状态', redactDiagnostic(error?.message)));
    }

    _recordCloudTaskError(task, error) {
        if (error.remoteTaskTerminal) {
            task.terminalRemoteTaskId = error.remoteTaskId || task.remoteTaskId;
            task.remoteTaskId = undefined;
            task.remoteTaskPhase = undefined;
        } else {
            this._recordCloudTask(task, error);
        }
    }

    _saveTaskMedia(task, payload) {
        const measured = normalizeGenerationDurationMs(payload.durationMs);
        const elapsed = Number.isFinite(task.startedMonotonic) ? Math.max(1, Math.round(performance.now() - task.startedMonotonic))
            : task.startedAt > 0 ? Math.max(1, Date.now() - task.startedAt) : 0;
        const timing = measured ? { durationMs: measured }
            : { durationMs: elapsed, ...(elapsed ? { durationSource: 'end-to-end' } : {}) };
        return studioApi.saveMedia({ ...payload, ...timing }, this._workspaceOptions(task));
    }

    retryTask(taskId) {
        const old = this.tasks.find(t => t.id === taskId);
        if (!old || old.telaSubmissionUnknown || old.workspaceId !== store.auth.user?.userId) return null;
        if (old.telaJobId && this.tasks.some(task => task.workspaceId === old.workspaceId && task.telaJobId === old.telaJobId &&
            (task.status === 'queued' || task.status === 'running'))) return null;
        if (old.remoteTaskId && this.tasks.some(task => task.kind === old.kind && task.workspaceId === old.workspaceId &&
            task.cloudImageProfileId === old.cloudImageProfileId && task.cloudVideoProfileId === old.cloudVideoProfileId && task.remoteTaskId === old.remoteTaskId &&
            (task.status === 'queued' || task.status === 'running'))) return null;
        if (old.kind === 'director') {
            return this.enqueueDirectorEdit({
                ...old, title: `${old.title} (重试)`, compiledPrompt: old.prompt,
                // 已完成的云端任务重试等于重新生成；未完成的沿用云端任务 ID 继续取回，避免重复付费。
                remoteTaskId: old.status === 'done' ? undefined : old.remoteTaskId,
                remoteTaskPhase: old.status === 'done' ? undefined : old.remoteTaskPhase,
            });
        }
        if (old.kind === 'video') {
            const frames = this.#frameDependencies.get(old);
            return this.enqueueVideo({
                title: `${old.title} (重试)`,
                engine: old.engine,
                prompt: old.prompt,
                sourceImageUrl: old.sourceImageUrl,
                sourceImageBlob: old.sourceImageBlob,
                sourceItemId: old.sourceItemId,
                sourceWidth: old.sourceWidth,
                sourceHeight: old.sourceHeight,
                telaMode: old.telaMode,
                telaSizeMode: old.telaSizeMode,
                telaResolutionScale: old.telaResolutionScale,
                telaRenderOptions: old.telaRenderOptions,
                telaJobId: old.status === 'done' ? undefined : old.telaJobId,
                telaPrivacy: old.telaPrivacy,
                firstFrameUrl: old.firstFrameUrl,
                lastFrameUrl: old.lastFrameUrl,
                lastFrameBlob: old.lastFrameBlob,
                lastFrameItemId: old.lastFrameItemId,
                lastFrameCardKey: old.lastFrameCardKey,
                videoReferenceImages: old.videoReferenceImages,
                videoReferenceVideos: old.videoReferenceVideos,
                sourceFrameTask: this._retryFrameDependency(frames?.first),
                lastFrameTask: this._retryFrameDependency(frames?.last),
                cloudRefDataUrls: old.cloudRefDataUrls,
                cloudRefUrls: old.cloudRefUrls,
                cloudVideoProfileId: old.cloudVideoProfileId,
                cloudRefImageInputs: old.cloudRefImageInputs,
                cloudRefVideoInputs: old.cloudRefVideoInputs,
                cloudRefVideoUrls: old.cloudRefVideoUrls,
                cloudRefVideoDataUrls: old.cloudRefVideoDataUrls,
                remoteTaskId: old.status === 'done' ? undefined : old.remoteTaskId,
                remoteTaskPhase: old.status === 'done' ? undefined : old.remoteTaskPhase,
                onRemoteTask: old.onRemoteTask,
                storyboardReferences: old.storyboardReferences,
                storyboardWithoutFrame: old.storyboardWithoutFrame,
                duration: old.duration,
                resolution: old.resolution,
                aspectRatio: old.aspectRatio,
                width: old.width,
                height: old.height,
                sourceTag: old.sourceTag,
                cardId: old.cardId,
                onComplete: old.onComplete,
                onProgress: old.onProgress,
                onError: old.onError,
            });
        }
        return this.enqueueImage({
            title: `${old.title} (重试)`,
            engine: old.engine,
            prompt: old.prompt,
            storyboardPositive: old.storyboardPositive,
            pinnedRefImages: old.pinnedRefImages,
            cloudRefDataUrls: old.cloudRefDataUrls,
            cloudRefUrls: old.cloudRefUrls,
            cloudImageProfileId: old.cloudImageProfileId,
            remoteTaskId: old.status === 'done' ? undefined : old.remoteTaskId,
            remoteTaskPhase: old.status === 'done' ? undefined : old.remoteTaskPhase,
            onRemoteTask: old.onRemoteTask,
            storyboardReferences: old.storyboardReferences,
            lockSeed: old.lockSeed,
            fixedSeed: old.fixedSeed,
            width: old.width,
            height: old.height,
            aspectRatio: old.aspectRatio,
            size: old.size,
            resolution: old.resolution,
            sourceTag: old.sourceTag,
            cardId: old.cardId,
            onComplete: old.onComplete,
            onProgress: old.onProgress,
            onError: old.onError,
        });
    }

    clearFinished() {
        this.tasks = this.tasks.filter(t => t.status === 'queued' || t.status === 'running');
        this.emit();
    }

    _trimHistory() {
        if (this.tasks.length > 60) {
            const active = this.tasks.filter(t => t.status === 'running' || t.status === 'queued');
            const rest = this.tasks.filter(t => t.status !== 'running' && t.status !== 'queued').slice(0, 45);
            this.tasks = [...active, ...rest];
        }
    }

    _retryFrameDependency(frame) {
        if (!frame?.cardId || !['error', 'cancelled'].includes(frame.status)) return frame;
        return this.tasks.find(task => task.kind === 'image' && task.cardId === frame.cardId &&
            task.workspaceId === frame.workspaceId && task.createdAt >= frame.finishedAt &&
            ['queued', 'running', 'done'].includes(task.status)) || frame;
    }

    _waitingForFrames(task) {
        const frames = this.#frameDependencies.get(task);
        return frames && [frames.first, frames.last].some(frame => frame?.kind === 'image' &&
            frame.workspaceId === task.workspaceId && ['queued', 'running'].includes(frame.status));
    }

    _bindStoryboardFrames(task) {
        const frames = this.#frameDependencies.get(task);
        if (!frames) return;
        const output = (frame, label) => {
            if (!frame) return null;
            if (frame.kind !== 'image' || frame.workspaceId !== task.workspaceId || frame.status !== 'done' || !frame.resultItem?.id || !frame.resultItem.url) {
                throw new Error(`分镜${label}未生成成功。请先重试该图片，再重新生成这段视频。`);
            }
            return frame.resultItem;
        };
        const first = output(frames.first, '首帧');
        const last = output(frames.last, '尾帧');
        if (first) Object.assign(task, {
            sourceImageUrl: first.url, sourceImageBlob: null, sourceItemId: first.id,
            sourceWidth: Number(first.width) || 0, sourceHeight: Number(first.height) || 0, storyboardWithoutFrame: false,
        });
        if (last) Object.assign(task, { lastFrameUrl: last.url, lastFrameBlob: null, lastFrameItemId: last.id });
        this.#frameDependencies.delete(task);
    }

    _drain() {
        if (this._dispatching || this.paused) return;
        this._dispatching = true;
        try {
            while (!this.paused) {
                const parallel = store.config.cloud?.allowParallel === true;
                const serialBusy = this.tasks.some(t => t.status === 'running' && (!parallel || t.engine !== 'cloud_api'));
                // 从队尾取最早可运行的任务，云端任务可跳过正在占用串行通道的任务。
                const next = this.tasks.findLast(t => t.status === 'queued' && !this._waitingForFrames(t) &&
                    (!serialBusy || (parallel && t.engine === 'cloud_api')));
                if (!next) break;
                this._runSingle(next)
                    .catch(err => console.error('[QueueEngine task]', err))
                    .finally(() => this._drain());
            }
        } finally {
            this._dispatching = false;
        }
    }

    async _runSingle(task) {
        task.status = 'running';
        task.startedAt = Date.now();
        task.startedMonotonic = performance.now();
        task.progress = 2;
        task.stageText = '正在装配工作流与参数...';
        task.abortController = new AbortController();
        this.emit();

        const updateProgress = p => {
            if (typeof p?.percent === 'number') task.progress = Math.max(0, Math.min(100, Math.round(p.percent)));
            if (p?.detail) task.stageText = p.detail;
            else if (p?.stage) task.stageText = p.stage;
            this.emit('progress');
            if (typeof task.onProgress === 'function') {
                try {
                    task.onProgress({ ...p, task });
                } catch {
                    // ignore
                }
            }
        };

        try {
            this._workspaceOptions(task);
            if (task.kind === 'video') this._bindStoryboardFrames(task);
            if (!['cloud_api', 'tela'].includes(task.engine)) syncClientUrls();
            let savedItem;
            if (task.kind === 'director') {
                savedItem = await this._executeDirectorTask(task, updateProgress);
            } else if (task.kind === 'video') {
                if (task.engine === 'cloud_api') {
                    savedItem = await this._executeCloudVideoTask(task, updateProgress);
                } else if (task.engine === 'tela') {
                    savedItem = await this._executeTelaTask(task, updateProgress);
                } else {
                    savedItem = await this._executeVideoTask(task, updateProgress);
                }
            } else if (task.engine === 'cloud_api') {
                savedItem = await this._executeCloudImageTask(task, updateProgress);
            } else if (task.engine === 'novelai') {
                savedItem = await this._executeNovelAiTask(task, updateProgress);
            } else {
                savedItem = await this._executeComfyImageTask(task, updateProgress);
            }

            this._workspaceOptions(task);
            task.status = 'done';
            task.progress = 100;
            task.stageText = `完成 (${savedItem.width || '?'}×${savedItem.height || '?'}) · ${formatGenerationDuration(savedItem.durationMs)}`;
            if (task.kind === 'video' && task.lastFrameItemId) savedItem = {
                ...savedItem, lastFrameItemId: task.lastFrameItemId,
                ...(task.lastFrameCardKey ? { lastFrameCardKey: task.lastFrameCardKey } : {}),
            };
            task.resultItem = savedItem;
            task.finishedAt = Date.now();
            if (savedItem.ephemeral === true && task.engine === 'tela') task.telaPrivacy = true;
            if (!savedItem.ephemeral && !store.gallery.some(item => item.id === savedItem.id)) store.prependGalleryItem(savedItem);
            if (typeof task.onComplete === 'function') {
                task.onComplete(savedItem, task);
            }
        } catch (err) {
            task.finishedAt = Date.now();
            if (err?.isCancelled || err instanceof ComfyCancelledError || err instanceof NovelAiCancelledError || task.abortController?.signal?.aborted) {
                task.status = 'cancelled';
                task.stageText = '已手动停止';
                task.error = '';
            } else {
                task.status = 'error';
                const secrets = [store.config.novelai?.apiKey, store.getActiveCloudImageProfile()?.apiKey, store.getActiveCloudVideoProfile()?.apiKey,
                    store.config.cloud?.imageProfiles?.find(profile => profile.id === task.cloudImageProfileId)?.apiKey,
                    store.config.cloud?.videoProfiles?.find(profile => profile.id === task.cloudVideoProfileId)?.apiKey].filter(Boolean);
                task.failureStage = redactDiagnostic(task.stageText, secrets);
                task.error = redactDiagnostic(err?.message || err || '未知执行失败', secrets);
                task.errorDetails = redactDiagnostic(err?.details || '', secrets);
                task.blockedOrigin = err?.blockedOrigin || '';
                task.stageText = task.remoteTaskId
                    ? (task.remoteTaskPhase === 'result_ready' ? '已生成，成品待取回' : '已受理，成品待取回')
                    : task.error;
                if (typeof task.onError === 'function') {
                    task.onError(err, task);
                }
            }
        } finally {
            task.abortController = null;
            this.emit();
        }
    }

    async _prepareStoryboardReferences(task, onProgress, comfyClient = null) {
        const refs = [];
        const signal = task.abortController.signal;
        const scope = `/media/${task.workspaceId}/`;
        for (const url of task.storyboardReferences) {
            const filename = typeof url === 'string' && url.startsWith(scope) ? url.slice(scope.length) : '';
            if (!/^rp_ref_qin_\d+_[a-f0-9]+\.(png|jpg|webp)$/.test(filename)) {
                throw new Error('分镜参考图路径无效，请重新添加这张参考图。');
            }
            onProgress({ stage: 'prepare_references', percent: 6, detail: `正在准备分镜参考图 ${refs.length + 1}/${task.storyboardReferences.length}…` });
            const response = await fetch(url, { signal });
            if (!response.ok) throw new Error(`无法读取分镜参考图 ${refs.length + 1}，请重新添加这张参考图。`);
            const blob = await response.blob();
            if (comfyClient) {
                const uploaded = await comfyClient.uploadImage(blob, { filename, subfolder: 'st_storyboard_refs', overwrite: true, signal });
                refs.push(uploaded.comfyPath || uploaded.name);
            } else {
                refs.push(await readFileAsDataUrl(blob));
            }
        }
        return refs;
    }

    async _uploadTelaImage(task, source, label, onSize) {
        const options = this._workspaceOptions(task);
        let blob = source instanceof Blob ? source : null;
        let name = typeof blob?.name === 'string' ? blob.name : '';
        if (!blob) {
            const path = telaWorkspaceMediaPath(source, task.workspaceId);
            if (!path) throw new Error(`无法使用${label}，请在当前工作室重新选择图片。`);
            const response = await fetch(path, { credentials: 'same-origin', signal: options.signal });
            if (!response.ok) throw new Error(`读取${label}失败（HTTP ${response.status}）。`);
            blob = await response.blob();
            name = decodeURIComponent(path.split('/').at(-1));
        }
        const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/bmp': 'bmp' }[blob.type];
        if (ext) name = `storyboard.${ext}`;
        if (/\.(png|jpe?g|webp|bmp)$/i.test(name)) {
            if (onSize) {
                const { naturalWidth, naturalHeight } = await inspectAndResizeImage(blob, { shouldResize: false });
                onSize(naturalWidth, naturalHeight);
            }
        } else {
            if (!/^image\//i.test(blob.type) && !/\.(gif|avif|heic|heif)$/i.test(name)) throw new Error(`${label}需要是图片。`);
            let image;
            try {
                image = await createImageBitmap(blob);
                const canvas = document.createElement('canvas');
                canvas.width = image.width;
                canvas.height = image.height;
                canvas.getContext('2d').drawImage(image, 0, 0);
                blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
                if (!blob) throw new Error('PNG 编码失败');
                onSize?.(image.width, image.height);
                name = 'storyboard.png';
            } catch (cause) {
                throw new Error(`无法转换${label}，请换成 PNG、JPEG 或 WebP。`, { cause });
            } finally { image?.close(); }
        }
        return (await uploadTelaAsset(blob, name, { ...this._workspaceOptions(task), ephemeral: task.telaPrivacy })).id;
    }

    async _executeTelaTask(task, onProgress) {
        const request = (path, options) => requestTela(path, { ...this._workspaceOptions(task), ...options });
        const wait = ms => waitForTelaPoll(ms, this._workspaceOptions(task).signal);
        const busy = state => state.jobs?.some(job => ['queued', 'running'].includes(job.status));
        const timeout = ms => AbortSignal.any([this._workspaceOptions(task).signal, AbortSignal.timeout(ms)]);
        let current;
        if (!task.telaJobId) {
            const refMode = task.telaMode === 'ref2va';
            const prompt = buildVideoPrompt(task.prompt, store.config.video || {}).trim();
            if (!prompt) throw new Error('请先在这张分镜卡的「微调词」填写视频提示词。');
            const frame = task.sourceImageBlob || task.sourceImageUrl;
            const tail = task.lastFrameBlob || task.lastFrameUrl;
            const refs = [...new Set([...(frame && refMode ? [frame] : []), ...(task.storyboardReferences || [])])];
            if (refMode && tail) throw new Error('Tela 首尾帧视频请使用 FL2VA。');
            if (refMode && (!refs.length || refs.length > 5)) throw new Error('Tela Ref2VA 需要 1–5 张参考图，计入选中的分镜成图。');
            if (!refMode && refs.length) throw new Error('Tela FL2VA 只接收首尾帧。多张参考图请选 Ref2VA。');
            const config = task.telaRenderOptions || {};
            if (config.audio === 'forced') throw new Error('此分镜只提供图片。请在 Tela 画布把音频改为「生成音频」或「关闭」，再保存为分镜参数。');
            const payload = { width: 768, height: 448, frames: 73, ...config, mode: task.telaMode, prompt, firstFrame: '', lastFrame: '', refs: [] };
            const applyFrameSize = task.telaSizeMode === 'scale' ? (width, height) => {
                const dimensions = computeTelaFrameSize(width, height, task.telaResolutionScale);
                Object.assign(payload, dimensions);
                Object.assign(task, dimensions);
            } : undefined;

            onProgress({ percent: 4, detail: '正在检查 Tela 连接…' });
            let state = await request('/state', { signal: timeout(15_000) });
            task.telaPrivacy ||= state.privacy?.enabled === true;
            if (task.telaPrivacy) {
                if (state.privacy?.outputStorage !== 'library') throw new Error('请重启工作室服务，以启用 Tela 隐私成品本地保存。');
                payload.privateExecution = true;
            }
            if (!state.connected) throw new Error('请先在「Tela 视频画布 → 连接与端口」点击「连接并扫描模型」。');
            if (!refMode && frame) {
                onProgress({ percent: 9, detail: '正在导入分镜首帧…' });
                payload.firstFrame = await this._uploadTelaImage(task, frame, '分镜首帧', applyFrameSize);
            }
            if (!refMode && tail) {
                onProgress({ percent: 11, detail: '正在导入分镜尾帧…' });
                payload.lastFrame = tail === frame ? payload.firstFrame : await this._uploadTelaImage(task, tail, '分镜尾帧', !frame ? applyFrameSize : undefined);
            }
            for (const [index, source] of refs.entries()) {
                onProgress({ percent: 8 + index * 2, detail: `正在导入参考图 ${index + 1}/${refs.length}…` });
                payload.refs.push(await this._uploadTelaImage(task, source, `第 ${index + 1} 张参考图`));
            }

            while (!task.telaJobId) {
                if (busy(state)) {
                    onProgress({ percent: 17, detail: 'Tela 正在出片，本镜等待上一单完成…' });
                    await wait(2500);
                    state = await request('/state', { signal: timeout(15_000) });
                    if (!state.connected) throw new Error('Tela 连接已断开，请在 Tela 画布重新连接。');
                    continue;
                }
                task.telaSubmitting = true;
                this.emit();
                onProgress({ percent: 20, detail: '正在提交分镜到 Tela…' });
                try {
                    current = (await request('/jobs', { method: 'POST', payload, signal: timeout(30_000) })).job;
                    if (!current?.id) throw new Error('提交响应缺少任务 ID。');
                    task.telaJobId = current.id;
                } catch (error) {
                    if (error.status === 409) {
                        state = await request('/state', { signal: timeout(15_000) });
                        if (busy(state)) continue;
                    }
                    if (!error.status || error.status >= 500) {
                        task.telaSubmissionUnknown = true;
                        throw new Error('未能确认 Tela 是否已接单。请先在 Tela 画布查看任务，确认后再提交。', { cause: error });
                    }
                    throw error;
                } finally {
                    task.telaSubmitting = false;
                    this.emit();
                }
            }
        }

        let failures = 0;
        let percent = 24;
        while (true) {
            if (current?.status === 'completed' && current.result?.id) return current.result;
            if (current?.status === 'failed') {
                task.telaJobId = undefined;
                throw Object.assign(new Error(current.error || 'Tela 生成失败。'), { details: current.logs?.join('\n') });
            }
            if (current && !['queued', 'running'].includes(current.status)) throw new Error('Tela 任务没有返回可用成片，请在 Tela 画布查看。');
            onProgress({ percent, detail: current?.logs?.at(-1) || 'Tela 已接单，正在等待成片…' });
            await wait(failures ? 2500 : 1200);
            try {
                current = (await request(`/jobs/${encodeURIComponent(task.telaJobId)}`, { signal: timeout(15_000) })).job;
                if (!current) throw new Error('查询响应缺少任务状态。');
                failures = 0;
                percent = Math.min(88, percent + 1);
            } catch (error) {
                this._workspaceOptions(task);
                failures += 1;
                if (error.status === 404 || failures >= 4) {
                    throw new Error(`Tela 任务 ${task.telaJobId} 已提交，暂时读不到成片。可在队列点「取回成品」。`, { cause: error });
                }
                current = null;
            }
        }
    }

    async _executeComfyImageTask(task, onProgress) {
        checkStoryboardImageInputs(task);
        const cfg = store.config;
        if (!cfg.workflowApiPrompt) {
            throw new Error('尚未载入 ComfyUI 生图工作流！请先前往「工作流与参数」一键捕获或拖入 JSON/PNG。');
        }
        if (isVideoOnlyWorkflow(cfg.workflowApiPrompt, cfg.workflowNodeSchemas)) {
            throw new Error('当前工作流输出视频。请在「工作流」页为图片载入生图工作流，或前往「视频」页生成。');
        }

        const storyboardReferences = task.storyboardReferences?.length
            ? await this._prepareStoryboardReferences(task, onProgress, imageComfyClient)
            : task.storyboardReferences;
        // 已编译的分镜不再运行替换词、默认匹配或按文件名去重。仅为图库合并工作流副提示词。
        let preview;
        if (task.storyboardPositive != null) {
            const assembled = assembleFullImagePrompts({
                engine: 'comfyui', corePrompt: task.storyboardPositive,
                customTextValues: cfg.customTextValues, textSlotsMeta: cfg.textSlotsMeta,
                positiveSlotId: cfg.positiveSlotId, workflowApiPrompt: cfg.workflowApiPrompt,
            });
            preview = { selectedImages: storyboardReferences, finalPositive: assembled.positive, finalNegative: assembled.negative };
        } else {
            preview = buildPreviewPrompts(task.prompt, { pinnedRefImages: task.pinnedRefImages, referenceImages: storyboardReferences });
        }
        const useFixedSeed = task.lockSeed || !cfg.randomizeSeed;
        const seedVal = task.fixedSeed != null ? Number(task.fixedSeed) : Number(cfg.fixedSeed) || 42;
        const targetW = Number(task.width) || Number(cfg.width) || 832;
        const targetH = Number(task.height) || Number(cfg.height) || 1216;

        const basePromptObj = JSON.parse(JSON.stringify(cfg.workflowApiPrompt));
        if (storyboardReferences || (preview.selectedImages.length > 0 && cfg.refAutoDynamicWiring !== false)) {
            const applied = applyReferenceImagesToPrompt(basePromptObj, {
                selectedImages: preview.selectedImages,
                allowEmptySelection: Boolean(storyboardReferences),
            });
            if (storyboardReferences && applied.appliedImages.length !== storyboardReferences.length) {
                throw new Error(`当前生图工作流只接入了 ${applied.appliedImages.length} 张参考图。请减少参考图或换用支持多图的工作流。`);
            }
        }

        const composedMain = task.storyboardPositive ?? composePositivePrompt(
            preview.effectivePrompt,
            cfg.positivePrefix || '',
            cfg.positiveSuffix || '',
        );

        const built = buildExecutablePrompt(basePromptObj, {
            positiveSlotId: cfg.positiveSlotId || '',
            positivePrompt: composedMain,
            extraPositiveSlotIds: cfg.extraPositiveSlotIds || [],
            customTextValues: cfg.customTextValues || {},
            paramOverrides: cfg.paramOverrides || {},
            nodeSchemas: cfg.workflowNodeSchemas || {},
            randomizeSeed: !useFixedSeed,
            fixedSeed: useFixedSeed ? seedVal : null,
            overrideSize: cfg.overrideSize !== false,
            width: targetW,
            height: targetH,
            align64: cfg.align64 !== false,
        });

        const timeoutMs = Number(cfg.imageTimeoutSec) === 0 ? 0 : Math.max(30, Number(cfg.imageTimeoutSec) || 600) * 1000;
        const result = await imageComfyClient.executePrompt(built.prompt, {
            mediaKind: 'image',
            timeoutMs,
            signal: task.abortController.signal,
            onProgress,
        });

        const first = result.images?.[0];
        if (!first?.dataUrl) {
            throw new Error('ComfyUI 已完成执行，但未返回任何图片输出');
        }

        onProgress({ stage: 'saving', percent: 96, detail: '正在落盘保存至图视资产库...' });

        // 探测成图真实像素
        let outW = built.appliedSize?.width || targetW;
        let outH = built.appliedSize?.height || targetH;
        try {
            const info = await inspectAndResizeImage(first.dataUrl, { shouldResize: false });
            if (info.naturalWidth > 0) {
                outW = info.naturalWidth;
                outH = info.naturalHeight;
            }
        } catch {
            // ignore
        }

        const saved = await this._saveTaskMedia(task, {
            dataUrl: first.dataUrl,
            mediaType: 'image',
            format: first.format || 'png',
            prompt: task.prompt,
            fullPositivePrompt: preview.finalPositive,
            fullNegativePrompt: preview.finalNegative,
            engine: 'comfyui',
            modelLabel: cfg.activePreset || cfg.workflowSourceLabel || 'ComfyUI 工作流',
            workflowLabel: cfg.workflowSourceLabel || cfg.activePreset || '',
            seed: built.appliedSeed ?? seedVal,
            width: outW,
            height: outH,
            durationMs: result.durationMs ?? result.executionDurationMs,
            durationSource: result.durationSource,
            comfyPromptId: result.promptId,
            tags: preview.selectedImages.length > 0 ? ['参考图'] : [],
        });

        return saved.item;
    }

    async _executeNovelAiTask(task, onProgress) {
        checkStoryboardImageInputs(task);
        if (task.storyboardReferences?.length) {
            throw new Error('当前 NovelAI 生成接口未接入参考图。请在分镜设置选 0 张，或更换为支持参考图的生图引擎。');
        }
        const cfg = store.config;
        const nai = cfg.novelai || {};
        if (!String(nai.apiKey || '').trim()) {
            throw new Error('尚未配置 NovelAI API Key，请前往「引擎与连接」填写 Persistent Token。');
        }

        const positive = task.storyboardPositive ?? buildPreviewPrompts(task.prompt, { referenceImages: task.storyboardReferences }).finalPositive;
        const useFixedSeed = task.lockSeed || !cfg.randomizeSeed;
        const seedVal = useFixedSeed
            ? Number(task.fixedSeed ?? cfg.fixedSeed ?? 42)
            : Math.floor(Math.random() * 4294967295);

        const targetW = Number(task.width) || Number(cfg.width) || 832;
        const targetH = Number(task.height) || Number(cfg.height) || 1216;
        const activeModel = String(nai.customModel || '').trim() || nai.model || 'nai-diffusion-5-full';

        const built = buildNovelAiGeneratePayload({
            positivePrompt: positive,
            negativePrompt: nai.negativePrompt || '',
            model: activeModel,
            width: targetW,
            height: targetH,
            align64: cfg.align64 !== false,
            steps: Number(nai.steps) || 28,
            scale: Number(nai.scale) || 5.5,
            cfgRescale: Number(nai.cfgRescale) || 0,
            sampler: nai.sampler || 'k_euler_ancestral',
            noiseSchedule: nai.noiseSchedule || 'karras',
            ucPreset: Number(nai.ucPreset ?? 0),
            qualityToggle: nai.qualityToggle !== false,
            varietyBoost: Boolean(nai.varietyPlus),
            sm: Boolean(nai.smea),
            smDyn: Boolean(nai.smeaDyn),
            anlasGuard: nai.anlasGuard !== false,
            randomizeSeed: !useFixedSeed,
            seed: seedVal,
        });

        const timeoutMs = Number(cfg.imageTimeoutSec) === 0 ? 0 : Math.max(30, Number(cfg.imageTimeoutSec) || 600) * 1000;
        const res = await novelAiClient.generateImage(built.payload, {
            apiUrl: nai.apiUrl || '',
            apiKey: nai.apiKey,
            timeoutMs,
            signal: task.abortController.signal,
            onProgress,
        });
        const image = res.images?.[0];
        if (!image?.dataUrl) throw new Error('NovelAI 未返回可保存的成图。');

        onProgress({ stage: 'saving', percent: 96, detail: '正在落盘保存 NovelAI 成图...' });

        const saved = await this._saveTaskMedia(task, {
            dataUrl: image.dataUrl,
            mediaType: 'image',
            format: image.format || 'png',
            prompt: task.prompt,
            fullPositivePrompt: positive,
            fullNegativePrompt: nai.negativePrompt || '',
            engine: 'novelai',
            modelLabel: built.appliedModel || activeModel,
            workflowLabel: `NovelAI (${built.appliedSize?.width || targetW}×${built.appliedSize?.height || targetH})`,
            seed: built.appliedSeed ?? seedVal,
            width: built.appliedSize?.width || targetW,
            height: built.appliedSize?.height || targetH,
            durationMs: res.durationMs,
            durationSource: res.durationSource,
            tags: ['NovelAI'],
        });

        return saved.item;
    }

    async _executeCloudImageTask(task, onProgress) {
        const cfg = store.config;
        const profile = task.cloudImageProfileId
            ? cfg.cloud?.imageProfiles?.find(item => item.id === task.cloudImageProfileId)
            : store.getActiveCloudImageProfile();
        const resumable = [MUPIXART_SD55_PROTOCOL, CUSTOM_MEDIA_PROTOCOL].includes(profile?.protocol);
        if (task.remoteTaskId && !resumable) {
            throw new Error('请恢复原云端生图档案后重试，这张图已有云端任务。');
        }
        if (!profile || !String(profile.baseUrl || '').trim()) {
            throw new Error('尚未配置云端生图 API 档案！请前往「连接与引擎 → 云端图视中转」填写中转地址、API Key 与模型。');
        }
        checkStoryboardImageInputs(task, profile);
        const mupixart = profile.protocol === MUPIXART_SD55_PROTOCOL;
        if (mupixart && !task.remoteTaskId && task.storyboardReferences?.length) {
            throw new Error('Mupixart 需要公网图片链接。请在分镜设置中填写公网参考图链接。');
        }
        const inputs = cloudReferenceSettings(profile);
        const storyboardReferences = task.storyboardReferences?.length && !task.remoteTaskId && (!inputs || inputs.images === 'data_url')
            ? await this._prepareStoryboardReferences(task, onProgress) : task.storyboardReferences?.length ? null : task.storyboardReferences;
        const finalPrompt = task.storyboardPositive ?? composePositivePrompt(
            buildPreviewPrompts(task.prompt, { referenceImages: storyboardReferences }).replacedPrompt || task.prompt,
            cfg.positivePrefix || '',
            cfg.positiveSuffix || '',
        );
        const targetW = Number(task.width) || Number(cfg.width) || 1024;
        const targetH = Number(task.height) || Number(cfg.height) || 1024;
        const timeoutMs = Number(cfg.imageTimeoutSec) === 0 ? 0 : Math.max(30, Number(cfg.imageTimeoutSec) || 600) * 1000;

        onProgress({ stage: 'cloud', percent: 8, detail: `正在调度云端中转生图 (${profile.model || '未填模型'})...` });
        try {
            if (store.hasUnsavedCloudProfile('image', profile)) await this._flushCloudProfile(task);
            // 图片读取和配置落盘期间，用户仍可编辑这个档案。
            if (task.storyboardPositive != null && !task.remoteTaskId) {
                const current = store.config.cloud?.imageProfiles?.find(item => item.id === task.cloudImageProfileId);
                if (!current) throw new Error('入队时的生图档案已移除，请从分镜重新生成。');
                checkStoryboardImageInputs(task, current);
            }
            return await studioApi.runCloudMediaTask(
                'image',
                {
                    profile,
                    prompt: finalPrompt,
                    rawPrompt: task.prompt,
                    width: targetW,
                    height: targetH,
                    seed: task.lockSeed ? Number(task.fixedSeed ?? cfg.fixedSeed ?? 42) : undefined,
                    size: task.size || undefined,
                    aspectRatio: task.aspectRatio || undefined,
                    resolution: task.resolution || profile.protocolConfig?.sizing?.defaultResolution || undefined,
                    referenceDataUrls: task.remoteTaskId ? [] : storyboardReferences ?? task.cloudRefDataUrls ?? [],
                    strictReferences: Boolean(storyboardReferences),
                    referenceUrls: task.remoteTaskId ? [] : task.cloudRefUrls ?? undefined,
                    remoteTaskId: resumable ? task.remoteTaskId : undefined,
                    timeoutMs,
                },
                {
                    ...this._workspaceOptions(task),
                    onProgress: event => {
                        if (resumable) this._recordCloudTask(task, event);
                        onProgress(event);
                    },
                },
            );
        } catch (err) {
            if (resumable) this._recordCloudTaskError(task, err);
            throw err;
        }
    }

    async _readCloudVideoMaterial(task, input, kind, {
        maxBytes = Infinity, totalLimit = CLOUD_VIDEO_INLINE_LIMIT, label = kind === 'video' ? '参考视频' : '图片素材',
    } = {}) {
        const { signal } = this._workspaceOptions(task);
        const limitError = () => new Error(`本地参考视频合计超过 ${totalLimit / (1024 * 1024)} MiB。`);
        let blob = input?.blob;
        if (!blob && input?.url) {
            const path = telaWorkspaceMediaPath(input.url, task.workspaceId);
            if (!path) throw new Error(`无法使用${label}，请从当前工作区选择素材。`);
            const response = await fetch(path, { credentials: 'same-origin', signal, headers: { 'X-Studio-Workspace': task.workspaceId } });
            if (!response.ok) throw new Error(`读取${label}失败（HTTP ${response.status}）。`);
            if (Number(response.headers?.get?.('content-length')) > maxBytes) {
                await response.body?.cancel();
                throw limitError();
            }
            blob = await response.blob();
        }
        if (!blob?.size || !blob.type.startsWith(`${kind}/`)) throw new Error(`无法读取${label}，请重新选择。`);
        if (blob.size > maxBytes) throw limitError();
        this._workspaceOptions(task);
        return blob;
    }

    async _executeCloudVideoTask(task, onProgress) {
        const cfg = store.config;
        const vcfg = cfg.video || {};
        const profile = task.cloudVideoProfileId
            ? cfg.cloud?.videoProfiles?.find(item => item.id === task.cloudVideoProfileId)
            : store.getActiveCloudVideoProfile();
        const custom = profile?.protocol === CUSTOM_MEDIA_PROTOCOL;
        if (task.remoteTaskId && !custom) throw new Error('请恢复原云端视频档案后重试，这段视频已有云端任务。');
        if (!profile || !String(profile.baseUrl || '').trim()) {
            throw new Error('尚未配置云端视频 API 档案！请前往「连接与引擎 → 云端图视中转」填写海螺 H3 / 即梦 / New-API 等视频端点。');
        }
        const inputs = cloudVideoReferenceSettings(profile);
        const localTail = task.lastFrameItemId && task.lastFrameUrl;
        const refImageInputs = task.cloudRefImageInputs || [];
        const refVideoInputs = task.cloudRefVideoInputs || [];
        if (!task.remoteTaskId) {
            if ((localTail || task.lastFrameBlob) && inputs.lastFrame !== 'data_url') {
                throw new Error('当前云端视频档案不支持上传尾帧。');
            }
            if (refImageInputs.length && inputs.images !== 'data_url') throw new Error('当前云端视频档案不支持上传本地参考图。');
            if (refVideoInputs.length && inputs.videos !== 'data_url') throw new Error('当前云端视频档案不支持上传本地参考视频。');
            if (refImageInputs.length > inputs.maxImages || refVideoInputs.length > inputs.maxVideos) {
                throw new Error('参考素材数量超过当前云端视频档案限制。');
            }
        }
        const storyboardReferences = !task.remoteTaskId && task.storyboardReferences?.length && inputs.images === 'data_url'
            ? await this._prepareStoryboardReferences(task, onProgress) : null;

        let firstFrameDataUrl = '';
        let sourceWidth = task.sourceWidth;
        let sourceHeight = task.sourceHeight;
        const imgSource = task.sourceImageBlob || task.sourceImageUrl;
        if (!task.remoteTaskId && imgSource && inputs.firstFrame === 'data_url') {
            onProgress({ stage: 'prepare_frame', percent: 6, detail: '正在准备视频首帧图片...' });
            const info = await inspectAndResizeImage(imgSource, { shouldResize: false });
            sourceWidth = info.naturalWidth || 0;
            sourceHeight = info.naturalHeight || 0;
            // 超过 1600px 的超大首帧先轻度缩放，减少上传体积同时保持清晰
            const maxSide = 1440;
            let blobToEncode = info.blob;
            if (sourceWidth > maxSide || sourceHeight > maxSide) {
                const scale = maxSide / Math.max(sourceWidth, sourceHeight);
                const resized = await inspectAndResizeImage(info.blob, {
                    targetWidth: Math.round(sourceWidth * scale),
                    targetHeight: Math.round(sourceHeight * scale),
                    shouldResize: true,
                });
                blobToEncode = resized.blob;
            }
            firstFrameDataUrl = await readFileAsDataUrl(blobToEncode);
        }
        let lastFrameDataUrl = '';
        if (!task.remoteTaskId && inputs.lastFrame === 'data_url') {
            let tailBlob = task.lastFrameBlob;
            if (!tailBlob && localTail) {
                onProgress({ stage: 'prepare_frame', percent: 8, detail: '正在导入素材库尾帧…' });
                tailBlob = await this._readCloudVideoMaterial(task, { url: localTail }, 'image', { label: '分镜尾帧' });
            }
            if (tailBlob) lastFrameDataUrl = await readFileAsDataUrl(tailBlob);
        }
        const referenceDataUrls = task.remoteTaskId ? [] : [...(storyboardReferences ?? task.cloudRefDataUrls ?? [])];
        const referenceVideoDataUrls = task.remoteTaskId ? [] : [...(task.cloudRefVideoDataUrls || [])];
        if (!task.remoteTaskId && (refImageInputs.length || refVideoInputs.length)) {
            onProgress({ stage: 'prepare_frame', percent: 9, detail: '正在读取参考素材…' });
            for (const input of refImageInputs) {
                referenceDataUrls.push(await readFileAsDataUrl(await this._readCloudVideoMaterial(task, input, 'image')));
            }
            const totalLimit = inputs.maxVideoBytes || CLOUD_VIDEO_INLINE_LIMIT;
            let remaining = totalLimit;
            for (const input of refVideoInputs) {
                const blob = await this._readCloudVideoMaterial(task, input, 'video', { maxBytes: remaining, totalLimit });
                remaining -= blob.size;
                referenceVideoDataUrls.push(await readFileAsDataUrl(blob));
            }
        }

        const composedVideoPos = buildVideoPrompt(task.prompt, vcfg);
        const timeoutMs = Number(vcfg.timeoutSec) === 0 ? 0 : Math.max(60, Number(vcfg.timeoutSec) || 1800) * 1000;

        onProgress({ stage: 'cloud', percent: 10, detail: `正在提交云端视频 (${profile.model || '未填模型'})...` });
        try {
            if (store.hasUnsavedCloudProfile('video', profile)) await this._flushCloudProfile(task);
            return await studioApi.runCloudMediaTask(
            'video',
            {
                profile,
                prompt: composedVideoPos,
                rawPrompt: task.prompt,
                firstFrameDataUrl,
                firstFrameUrl: !task.remoteTaskId && task.firstFrameUrl || undefined,
                lastFrameDataUrl: lastFrameDataUrl || undefined,
                lastFrameUrl: task.remoteTaskId || localTail && inputs.lastFrame === 'data_url' ? undefined : task.lastFrameUrl || undefined,
                referenceDataUrls,
                referenceUrls: task.remoteTaskId ? undefined : task.cloudRefUrls ?? undefined,
                referenceVideoUrls: !task.remoteTaskId && task.cloudRefVideoUrls?.length ? task.cloudRefVideoUrls : undefined,
                referenceVideoDataUrls: referenceVideoDataUrls.length ? referenceVideoDataUrls : undefined,
                sourceImageUrl: task.sourceImageUrl || '',
                sourceItemId: task.sourceItemId || '',
                sourceWidth,
                sourceHeight,
                width: task.width || undefined,
                height: task.height || undefined,
                duration: task.duration ?? profile.duration ?? 5,
                seed: vcfg.randomizeSeed === false ? Number(vcfg.fixedSeed) || 42 : undefined,
                resolution: task.resolution || profile.resolution || profile.protocolConfig?.sizing?.defaultResolution || (custom ? undefined : '720p'),
                aspectRatio: task.aspectRatio || profile.aspectRatio || 'auto',
                remoteTaskId: custom ? task.remoteTaskId : undefined,
                timeoutMs,
            },
            { ...this._workspaceOptions(task), onProgress: event => {
                if (custom) this._recordCloudTask(task, event);
                onProgress(event);
            } },
            );
        } catch (err) {
            if (custom) this._recordCloudTaskError(task, err);
            throw err;
        }
    }

    async _readComfyVideoMaterial(task, { blob, url, name }, label) {
        if (blob instanceof Blob) return { blob, name: name || blob.name || '' };
        const path = telaWorkspaceMediaPath(url, task.workspaceId);
        if (!path) throw new Error(`无法读取${label}，请从当前工作室素材库或本地文件重新选择。`);
        const { signal } = this._workspaceOptions(task);
        const response = await fetch(path, { credentials: 'same-origin', signal });
        if (!response.ok) throw new Error(`读取${label}失败（HTTP ${response.status}）。`);
        return { blob: await response.blob(), name: decodeURIComponent(path.split('/').at(-1)) };
    }

    async _uploadComfyVideoMaterial(task, client, material, kind, label) {
        const { signal } = this._workspaceOptions(task);
        const subfolder = kind === 'images' ? 'st_video_frames' : '';
        return uploadComfyMediaInput(client, material, kind, { signal, label, subfolder });
    }

    async _executeVideoTask(task, onProgress) {
        const vcfg = { ...store.config.video };
        if (!vcfg.workflowApiPrompt) {
            throw new Error('尚未载入图生视频（I2V）工作流！请前往「图生视频」页一键捕获或拖入视频工作流 JSON。');
        }
        const client = new ComfyClient({ baseUrl: videoComfyClient.baseUrl, getStHeaders: () => ({ 'x-studio-workspace': task.workspaceId }) });
        const bindings = resolveComfyVideoMediaBindings(vcfg);
        const imgSource = task.sourceImageBlob || task.sourceImageUrl || task.firstFrameUrl;
        const tailSource = task.lastFrameBlob || task.lastFrameUrl;
        const imageRefs = task.videoReferenceImages || [];
        const videoRefs = task.videoReferenceVideos || [];
        const storyboardRefs = task.storyboardReferences || [];
        const mapImageRefs = imageRefs.length || bindings.referenceImages.length || Object.hasOwn(vcfg.mediaBindings || {}, 'referenceImages');
        if (imgSource && !bindings.firstFrame) throw new Error('当前 ComfyUI 工作流没有绑定首帧图片输入。');
        if (tailSource && !bindings.lastFrame) throw new Error('当前 ComfyUI 工作流没有绑定尾帧图片输入，请在视频页配置尾帧节点。');
        if (!tailSource && task.lastFrameItemId) throw new Error('分镜尾帧已不可用，请重新选择尾帧图。');
        if (mapImageRefs && imageRefs.length + storyboardRefs.length > bindings.referenceImages.length) {
            throw new Error(`当前 ComfyUI 工作流绑定了 ${bindings.referenceImages.length} 个参考图输入，请减少参考图或添加绑定。`);
        }
        if (videoRefs.length > bindings.referenceVideos.length) {
            throw new Error(`当前 ComfyUI 工作流绑定了 ${bindings.referenceVideos.length} 个参考视频输入，请减少参考视频或添加绑定。`);
        }
        const hasOtherMedia = tailSource || imageRefs.length || videoRefs.length || storyboardRefs.length;
        if (!imgSource && bindings.firstFrame && (!hasOtherMedia || !bindings.firstFrame.defaultValue || /\{\{.*\}\}/.test(bindings.firstFrame.defaultValue))) {
            throw new Error('缺少视频首帧图片，请先选择或拖拽一张首帧图。');
        }
        let targetW = Number(vcfg.width) || 480;
        let targetH = Number(vcfg.height) || 832;
        const mediaAssignments = [];
        const assign = (target, path) => mediaAssignments.push({ nodeId: target.nodeId, inputKey: target.inputKey, path });
        const uploadFrame = async (source, target, label, useDimensions) => {
            if (!source) return;
            const asset = await this._readComfyVideoMaterial(task, typeof source === 'string' ? { url: source } : { blob: source }, label);
            if (!comfyVideoMediaFormat(asset.blob, asset.name, 'images')) throw new Error(`${label}需要是支持的图片格式。`);
            onProgress({ stage: 'prepare_frame', percent: 8, detail: `正在处理${label}尺寸…` });
            if (useDimensions && vcfg.sizeMode !== 'fixed') {
                const inspect = await inspectAndResizeImage(asset.blob, { shouldResize: false });
                const scaled = computeScaledVideoSize(inspect.naturalWidth, inspect.naturalHeight, {
                    scale: Number(vcfg.resolutionScale) || 0.5,
                    align32: vcfg.align32 !== false,
                    fallbackWidth: targetW,
                    fallbackHeight: targetH,
                });
                targetW = scaled.width;
                targetH = scaled.height;
            }
            const prepared = await inspectAndResizeImage(asset.blob, {
                targetWidth: targetW,
                targetHeight: targetH,
                shouldResize: vcfg.resizeInputFrame !== false,
            });
            onProgress({
                stage: 'upload_frame',
                percent: 16,
                detail: `上传${label}至视频 ComfyUI (${prepared.outputWidth}×${prepared.outputHeight})...`,
            });
            assign(target, await this._uploadComfyVideoMaterial(task, client, { ...asset, blob: prepared.blob }, 'images', label));
        };
        await uploadFrame(imgSource, bindings.firstFrame, '首帧', true);
        await uploadFrame(tailSource, bindings.lastFrame, '尾帧', !imgSource);

        const storyboardReferences = storyboardRefs.length
            ? await this._prepareStoryboardReferences(task, onProgress, client)
            : task.storyboardReferences;
        const refGroups = [
            { sources: imageRefs, targets: bindings.referenceImages, kind: 'images', label: '参考图' },
            { sources: videoRefs, targets: bindings.referenceVideos, kind: 'videos', label: '参考视频' },
        ];
        for (const { sources, targets, kind, label } of refGroups) {
            for (const [index, source] of sources.entries()) {
                const name = `${label} ${index + 1}`;
                onProgress({ stage: 'prepare_references', percent: 18, detail: `正在上传${name}至视频 ComfyUI…` });
                const asset = await this._readComfyVideoMaterial(task, source, name);
                assign(targets[index], await this._uploadComfyVideoMaterial(task, client, asset, kind, name));
            }
        }
        if (mapImageRefs) {
            for (const [index, path] of (storyboardReferences || []).entries()) {
                assign(bindings.referenceImages[imageRefs.length + index], path);
            }
        }

        const composedVideoPos = buildVideoPrompt(task.prompt, vcfg);

        const built = buildExecutableVideoPrompt(vcfg.workflowApiPrompt, {
            positiveSlotId: vcfg.positiveSlotId || '',
            positivePrompt: composedVideoPos,
            extraPositiveSlotIds: vcfg.extraPositiveSlotIds || [],
            customTextValues: vcfg.customTextValues || {},
            paramOverrides: vcfg.paramOverrides || {},
            nodeSchemas: vcfg.workflowNodeSchemas || {},
            mediaAssignments,
            referenceImages: mapImageRefs ? null : storyboardReferences,
            protectedFrameNodeIds: [bindings.firstFrame?.nodeId, bindings.lastFrame?.nodeId],
            randomizeSeed: vcfg.randomizeSeed !== false,
            fixedSeed: vcfg.randomizeSeed === false ? Number(vcfg.fixedSeed) || 42 : null,
            overrideSize: vcfg.overrideSize !== false,
            width: targetW,
            height: targetH,
            align32: vcfg.align32 !== false,
            overrideLength: Boolean(vcfg.overrideLength),
            frameCount: Number(vcfg.frameCount) || 81,
            overrideFps: Boolean(vcfg.overrideFps),
            fps: Number(vcfg.fps) || 16,
        });
        if (!mapImageRefs && storyboardReferences && built.appliedReferenceImages.length !== storyboardReferences.length) {
            throw new Error(`当前视频工作流只接入了 ${built.appliedReferenceImages.length} 张参考图。请减少参考图或换用支持多图的工作流。`);
        }

        const timeoutMs = Number(vcfg.timeoutSec) === 0 ? 0 : Math.max(60, Number(vcfg.timeoutSec) || 1800) * 1000;
        this._workspaceOptions(task);
        const result = await client.executePrompt(built.prompt, {
            mediaKind: 'video',
            timeoutMs,
            signal: task.abortController.signal,
            onProgress,
        });

        const firstVid = result.videos?.[0] || result.images?.[0];
        if (!firstVid?.dataUrl) {
            throw new Error('视频工作流已完成，但未检测到视频或动图输出');
        }

        onProgress({ stage: 'saving', percent: 96, detail: '正在落盘保存生成视频...' });

        const saved = await this._saveTaskMedia(task, {
            dataUrl: firstVid.dataUrl,
            mediaType: 'video',
            format: firstVid.format || 'mp4',
            prompt: task.prompt,
            fullPositivePrompt: composedVideoPos,
            fullNegativePrompt: '',
            engine: 'comfyui-video',
            modelLabel: vcfg.activePreset || vcfg.workflowSourceLabel || 'ComfyUI 图生视频',
            workflowLabel: vcfg.workflowSourceLabel || vcfg.activePreset || '',
            seed: built.appliedSeed ?? null,
            width: built.appliedSize?.width || targetW,
            height: built.appliedSize?.height || targetH,
            durationMs: result.durationMs ?? result.executionDurationMs,
            durationSource: result.durationSource,
            comfyPromptId: result.promptId,
            frameCount: built.appliedLength || (vcfg.overrideLength ? Number(vcfg.frameCount) : null),
            fps: built.appliedFps || (vcfg.overrideFps ? Number(vcfg.fps) : null),
            sourceImageUrl: task.sourceImageUrl || '',
            sourceItemId: task.sourceItemId || '',
            tags: [imgSource || tailSource ? '图生视频' : '视频', ...(imageRefs.length || storyboardRefs.length ? ['参考图'] : []), ...(videoRefs.length ? ['参考视频'] : [])],
        });

        return saved.item;
    }

    /**
     * 导演画布精修 · 云端改图：把无涂鸦底图（及可选的标注示意图、参考图）连同改图指令交给已保存的云端生图档案。
     * 请求走与分镜云端生图完全相同的服务端通道，成品由服务端入库，与本地管线一样回填到版本胶片带。
     * 不触碰 ComfyUI，任何档案问题都只会让这一个任务失败，本地管线不受影响。
     */
    async _executeDirectorCloudTask(task, onProgress) {
        const cfg = store.config;
        const profile = cfg.cloud?.imageProfiles?.find(item => item.id === task.cloudImageProfileId);
        if (!profile) throw new Error('所选云端改图档案已不存在，请在局部精修页重新选择档案。');
        const problem = cloudEditProblem(profile);
        if (problem) throw new Error(`云端改图档案「${profile.name || profile.model || '未命名'}」暂不可用：${problem}。请到「连接 → 云端图视中转」检查，或切回本地 ComfyUI。`);
        const resumable = profile.protocol === CUSTOM_MEDIA_PROTOCOL;
        const references = (task.cloudRefDataUrls || []).filter(Boolean);
        if (!references.length) throw new Error('缺少需要修改的底图，请先在局部精修页载入底图。');
        const timeoutMs = Number(cfg.imageTimeoutSec) === 0 ? 0 : Math.max(30, Number(cfg.imageTimeoutSec) || 600) * 1000;

        onProgress({ stage: 'cloud', percent: 8, detail: `正在调度云端改图 (${profile.model || profile.name || '未填模型'})...` });
        try {
            if (store.hasUnsavedCloudProfile('image', profile)) await this._flushCloudProfile(task);
            return await studioApi.runCloudMediaTask(
                'image',
                {
                    profile,
                    prompt: task.prompt,
                    rawPrompt: task.prompt,
                    width: task.width || task.baseWidth,
                    height: task.height || task.baseHeight,
                    resolution: profile.protocolConfig?.sizing?.defaultResolution || undefined,
                    referenceDataUrls: references,
                    directorEdit: true,
                    remoteTaskId: resumable ? task.remoteTaskId : undefined,
                    timeoutMs,
                },
                {
                    ...this._workspaceOptions(task),
                    onProgress: event => {
                        if (resumable) this._recordCloudTask(task, event);
                        onProgress(event);
                    },
                },
            );
        } catch (err) {
            if (resumable) this._recordCloudTaskError(task, err);
            throw err;
        }
    }

    async _executeDirectorTask(task, onProgress) {
        if (!task.baseDataUrl) {
            throw new Error('缺少干净底图，请先在局部精修页载入底图');
        }
        if (task.engine === 'cloud_api') return this._executeDirectorCloudTask(task, onProgress);
        const cfg = store.config;
        const jobPrefix = `qdc_${Date.now().toString(36)}`;
        const timeoutMs = Number(cfg.imageTimeoutSec) === 0 ? 0 : Math.max(60, Number(cfg.imageTimeoutSec) || 600) * 1000;

        const uploadDataUrl = async (dataUrl, role) => {
            const resp = await fetch(dataUrl);
            const blob = await resp.blob();
            const ext = blob.type.includes('jpeg') ? 'jpg' : 'png';
            const up = await directorComfyClient.uploadImage(blob, {
                filename: `${jobPrefix}_${role}.${ext}`,
                subfolder: '',
                overwrite: true,
            });
            return up.comfyPath || up.name;
        };

        onProgress({ stage: 'upload', percent: 8, detail: '上传无涂鸦干净底图与参考图至精修端 ComfyUI...' });
        const baseFilename = await uploadDataUrl(task.baseDataUrl, 'base');
        const refFilenames = [];
        for (let i = 0; i < task.refDataUrls.length; i++) {
            const rf = await uploadDataUrl(task.refDataUrls[i], `ref${i + 2}`);
            refFilenames.push(rf);
        }
        let maskFilename = null;
        if (task.maskDataUrl && (task.lockOutsideMask || task.pipelineMode === 'moss_direct')) {
            maskFilename = await uploadDataUrl(task.maskDataUrl, 'mask');
        }

        let finalDataUrl = '';
        let finalSeed = task.seed;
        const stageTimings = [];

        if (task.pipelineMode === 'h3_fast' || task.pipelineMode === 'h3_to_moss') {
            onProgress({ stage: 'h3', percent: 18, detail: '阶段 1：运行 MiniMax-H3-Image 6步空间改图...' });
            const h3Built = buildH3EditWorkflow({
                baseFilename,
                refFilenames,
                maskFilename: task.pipelineMode === 'h3_fast' || task.maskPreprocessed ? maskFilename : null,
                prompt: task.prompt,
                seed: task.seed ?? undefined,
                lockOutsideMask: (task.pipelineMode === 'h3_fast' || task.maskPreprocessed) && task.lockOutsideMask,
                maskPreprocessed: task.maskPreprocessed,
            });
            finalSeed = h3Built.seed;
            const h3Res = await directorComfyClient.executePrompt(h3Built.graph, {
                mediaKind: 'image',
                timeoutMs,
                signal: task.abortController.signal,
                onProgress: p => {
                    const scaled = task.pipelineMode === 'h3_to_moss'
                        ? Math.round(18 + (p.percent || 0) * 0.42)
                        : Math.round(18 + (p.percent || 0) * 0.76);
                    onProgress({ stage: 'h3', percent: scaled, detail: `H3 改图：${p.detail || p.stage}` });
                },
            });
            const h3Img = h3Res.images?.[0];
            if (!h3Img?.dataUrl) throw new Error('H3 改图阶段未返回成图');
            finalDataUrl = h3Img.dataUrl;
            stageTimings.push(h3Res);

            if (task.pipelineMode === 'h3_to_moss') {
                onProgress({ stage: 'moss_upload', percent: 62, detail: '阶段 2：将 H3 中间图送入 MOSS V3 低重绘精修...' });
                const h3UploadedName = await uploadDataUrl(finalDataUrl, 'h3mid');
                const mossBuilt = buildMossRefineWorkflow({
                    sourceFilename: h3UploadedName,
                    refFilenames,
                    maskFilename,
                    prompt: task.mossRefinePrompt || task.prompt,
                    negativePrompt: task.negativePrompt,
                    loraPreset: task.loraPreset,
                    denoise: task.mossDenoise,
                    speedMode: task.mossSpeedMode,
                    seed: task.seed ?? undefined,
                    lockOutsideMask: task.lockOutsideMask,
                    maskPreprocessed: task.maskPreprocessed,
                    sourceWidth: task.baseWidth,
                    sourceHeight: task.baseHeight,
                });
                const mossRes = await directorComfyClient.executePrompt(mossBuilt.graph, {
                    mediaKind: 'image',
                    timeoutMs,
                    signal: task.abortController.signal,
                    onProgress: p => {
                        const scaled = Math.round(64 + (p.percent || 0) * 0.30);
                        onProgress({ stage: 'moss', percent: scaled, detail: `MOSS 精修：${p.detail || p.stage}` });
                    },
                });
                const mossImg = mossRes.images?.[0];
                if (!mossImg?.dataUrl) throw new Error('MOSS 精修阶段未返回成图');
                finalDataUrl = mossImg.dataUrl;
                stageTimings.push(mossRes);
            }
        } else {
            onProgress({ stage: 'moss', percent: 18, detail: '运行 MOSS V3 局部质感直修管线...' });
            const mossBuilt = buildMossRefineWorkflow({
                sourceFilename: baseFilename,
                refFilenames,
                maskFilename,
                prompt: task.prompt,
                negativePrompt: task.negativePrompt,
                loraPreset: task.loraPreset,
                denoise: task.mossDenoise,
                speedMode: task.mossSpeedMode,
                seed: task.seed ?? undefined,
                lockOutsideMask: task.lockOutsideMask,
                maskPreprocessed: task.maskPreprocessed,
                sourceWidth: task.baseWidth,
                sourceHeight: task.baseHeight,
            });
            finalSeed = mossBuilt.seed;
            const mossRes = await directorComfyClient.executePrompt(mossBuilt.graph, {
                mediaKind: 'image',
                timeoutMs,
                signal: task.abortController.signal,
                onProgress: p => {
                    const scaled = Math.round(18 + (p.percent || 0) * 0.76);
                    onProgress({ stage: 'moss', percent: scaled, detail: `MOSS 直修：${p.detail || p.stage}` });
                },
            });
            const mossImg = mossRes.images?.[0];
            if (!mossImg?.dataUrl) throw new Error('MOSS 直修未返回成图');
            finalDataUrl = mossImg.dataUrl;
            stageTimings.push(mossRes);
        }

        onProgress({ stage: 'saving', percent: 96, detail: '正在保存精修成品...' });
        let outW = task.baseWidth;
        let outH = task.baseHeight;
        try {
            const info = await inspectAndResizeImage(finalDataUrl, { shouldResize: false });
            if (info.naturalWidth > 0) {
                outW = info.naturalWidth;
                outH = info.naturalHeight;
            }
        } catch {
            // ignore
        }

        const modeLabels = {
            h3_fast: '局部精修 · H3 6步',
            h3_to_moss: '局部精修 · H3→MOSS',
            moss_direct: '局部精修 · MOSS直修',
        };
        const saved = await this._saveTaskMedia(task, {
            dataUrl: finalDataUrl,
            mediaType: 'image',
            format: 'png',
            prompt: task.prompt,
            fullPositivePrompt: task.prompt,
            fullNegativePrompt: task.negativePrompt || '',
            engine: 'director',
            modelLabel: modeLabels[task.pipelineMode] || '局部精修',
            workflowLabel: `${modeLabels[task.pipelineMode]} (${task.loraPreset})`,
            seed: finalSeed ?? null,
            width: outW,
            height: outH,
            durationMs: stageTimings.reduce((sum, stage) => sum + (stage.durationMs ?? stage.executionDurationMs ?? 0), 0),
            durationSource: stageTimings.some(stage => stage.durationSource === 'end-to-end') ? 'end-to-end'
                : stageTimings.some(stage => stage.durationSource === 'comfy-observed') ? 'comfy-observed'
                : stageTimings.every(stage => stage.durationSource === 'comfy-history') ? 'comfy-history' : undefined,
            ...(stageTimings.length === 1 ? { comfyPromptId: stageTimings[0].promptId } : {}),
            tags: ['导演精修', task.pipelineMode],
        });

        return saved.item;
    }
}

export const queueEngine = new StudioQueueEngine();
