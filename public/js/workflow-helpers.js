/**
 * 工作流对齐载入、五阶段流水线预览与五分组参数控制器（生图端 & 视频端共用）
 */

import {
    analyzeWorkflow,
    extractParamSpecsAndPipeline,
    pickWorkflowNodeSchemas,
    computeWorkflowKey,
    resolveTextValuesOnWorkflowSwitch,
    healMissingRequiredDefaults,
    checkPromptSlotsCompatibility,
    detectVideoWorkflowTargets,
    isVideoOnlyWorkflow,
} from './core/workflow-analyzer.js';
import { ensureApiWorkflow } from './core/workflow-converter.js';
import { t } from './i18n.js';
import { escapeHtml } from './canvas-utils.js';
import { icon } from './icons.js';
import { store } from './state.js';
import { imageComfyClient, videoComfyClient, syncClientUrls } from './queue-engine.js';

export const PARAM_GROUP_META = [
    { key: 'model', get title() { return t('主模型 / Diffusion 权重', 'Checkpoint / diffusion weights'); }, ico: 'cpu' },
    { key: 'lora_other', get title() { return t('LoRA 与附加模块', 'LoRA & additional modules'); }, ico: 'layers' },
    { key: 'clip_vae', get title() { return t('CLIP 编码器与 VAE', 'CLIP encoders & VAE'); }, ico: 'sliders' },
    { key: 'sampler', get title() { return t('采样器 / 步数 / CFG', 'Sampler / steps / CFG'); }, ico: 'zap' },
    { key: 'advanced', get title() { return t('高级与动态节点参数', 'Advanced & dynamic node parameters'); }, ico: 'workflow' },
];

const PARAM_LABELS_EN = {
    ckpt_name: 'Checkpoint',
    unet_name: 'Diffusion model (UNET)',
    diffusion_name: 'Diffusion model',
    model_name: 'Model file',
    weight_dtype: 'Model precision (dtype)',
    vae_name: 'VAE decoder',
    clip_name: 'CLIP text encoder',
    clip_name1: 'CLIP encoder 1',
    clip_name2: 'CLIP encoder 2',
    clip_name3: 'CLIP encoder 3',
    clip_name4: 'CLIP encoder 4',
    type: 'Encoder architecture',
    device: 'Execution device',
    lora_name: 'LoRA model',
    strength_model: 'LoRA model strength',
    strength_clip: 'LoRA CLIP strength',
    sampler_name: 'Sampler',
    scheduler: 'Scheduler',
    steps: 'Sampling steps',
    cfg: 'CFG strength',
    guidance: 'Flux guidance',
    denoise: 'Denoise strength',
    shift: 'Sampling shift',
    seed: 'Seed',
    noise_seed: 'Noise seed',
    start_at_step: 'Start step',
    end_at_step: 'End step',
    add_noise: 'Add noise',
    return_with_leftover_noise: 'Return leftover noise',
    stop_at_clip_layer: 'CLIP skip',
    batch_size: 'Batch size',
    filename_prefix: 'Output filename prefix',
};

const PIPELINE_STAGE_EN = {
    loader: '1. Model & encoder loading',
    conditioning: '2. Prompt & conditioning',
    latent: '3. Latent canvas',
    sampler: '4. K sampling',
    output: '5. VAE decoding & output',
};

const SLOT_ROLE_EN = {
    '疑似正向提示词': 'Likely positive prompt',
    '疑似负向提示词': 'Likely negative prompt',
    '其他文本框': 'Other text field',
    '旧节点文本框': 'Previous node text field',
    '旧负向提示词': 'Previous negative prompt',
};

export function displayWorkflowSlotRole(slot) {
    return t(slot.roleLabel, Object.hasOwn(SLOT_ROLE_EN, slot.roleLabel) ? SLOT_ROLE_EN[slot.roleLabel] : slot.roleLabel);
}

export function displayWorkflowFlowTarget(target) {
    return String(target ?? '')
        .replace(/(#\d+) 正向(?= \/ |$)/g, (match, id) => t(match, t.format`${id} positive`))
        .replace(/(#\d+) 负向(?= \/ |$)/g, (match, id) => t(match, t.format`${id} negative`));
}

/**
 * 统一将捕获或手动导入的原始工作流（UI 或 API）对齐并写入生图端或视频端配置
 * @param {'image'|'video'} target
 * @param {any} rawWorkflow
 * @param {{ sourceLabel?: string, sourceKey?: string, objectInfo?: Record<string, any> }} [meta]
 */
export async function applyWorkflowToStore(target, rawWorkflow, meta = {}) {
    syncClientUrls();
    const client = target === 'video' ? videoComfyClient : imageComfyClient;
    let objectInfo = meta.objectInfo || null;
    let objectInfoSynced = Boolean(objectInfo && Object.keys(objectInfo).length > 0);
    let objectInfoError = '';
    let apiPrompt = null;
    let bypassedLoraNodes = [];

    if (objectInfoSynced) {
        const conv = ensureApiWorkflow(rawWorkflow, objectInfo);
        apiPrompt = conv.apiPrompt;
        bypassedLoraNodes = conv.bypassedLoraNodes || [];
    } else {
        try {
            const aligned = await client.alignManualWorkflow(rawWorkflow);
            apiPrompt = aligned.apiPrompt;
            objectInfo = aligned.objectInfo || {};
            objectInfoSynced = Boolean(aligned.objectInfoSynced);
            objectInfoError = aligned.objectInfoError || '';
            bypassedLoraNodes = aligned.bypassedLoraNodes || [];
        } catch {
            // 离线模式兜底：直接不依赖服务端 /object_info 转换
            const existingSchemas =
                target === 'video'
                    ? store.config.video?.workflowNodeSchemas || {}
                    : store.config.workflowNodeSchemas || {};
            const conv = ensureApiWorkflow(rawWorkflow, existingSchemas);
            apiPrompt = conv.apiPrompt;
            objectInfo = existingSchemas;
            bypassedLoraNodes = conv.bypassedLoraNodes || [];
            objectInfoSynced = false;
            objectInfoError = t('当前未连接到 ComfyUI，已使用离线模式解析（连接后可点“同步节点定义”）', 'ComfyUI is disconnected. Parsed in offline mode (synchronize node definitions after reconnecting).');
        }
    }

    const pickedSchemas = pickWorkflowNodeSchemas(apiPrompt, objectInfo);
    const existingSchemas =
        target === 'video'
            ? store.config.video?.workflowNodeSchemas || {}
            : store.config.workflowNodeSchemas || {};
    const mergedSchemas = { ...existingSchemas, ...pickedSchemas };

    if (target === 'image' && isVideoOnlyWorkflow(apiPrompt, mergedSchemas)) {
        throw new Error(t('这个工作流输出视频，请到「视频」页捕获或导入。', 'This workflow outputs video. Capture or import it on the Video page.'));
    }

    healMissingRequiredDefaults(apiPrompt, mergedSchemas);
    const analysis = analyzeWorkflow(apiPrompt, mergedSchemas);
    const nextKey = computeWorkflowKey({
        sourceKey: meta.sourceKey || '',
        workflowSourceLabel: meta.sourceLabel || '',
        apiPrompt,
    });

    if (target === 'video') {
        const videoTargets = detectVideoWorkflowTargets(apiPrompt);
        store.updateConfig(cfg => {
            const v = cfg.video;
            const prevKey = v.workflowKey || '';
            const resolved = resolveTextValuesOnWorkflowSwitch({
                prevWorkflowKey: prevKey,
                nextWorkflowKey: nextKey,
                prevTextSlotsMeta: v.textSlotsMeta || [],
                prevCustomTextValues: v.customTextValues || {},
                nextTextSlotsMeta: analysis.textSlots,
                workflowMemory: v.workflowMemory || {},
            });
            v.workflowMemory = resolved.workflowMemory;
            v.customTextValues = resolved.nextCustomTextValues;
            v.workflowApiPrompt = apiPrompt;
            v.workflowSourceLabel = meta.sourceLabel || '视频工作流';
            v.workflowKey = nextKey;
            v.workflowNodeSchemas = mergedSchemas;
            v.bypassedLoraNodes = bypassedLoraNodes;
            v.textSlotsMeta = analysis.textSlots;
            v.positiveSlotId = analysis.recommendedPositiveSlotId || '';
            v.inputImageNodesMeta = videoTargets.imageInputNodes || [];
            if (prevKey !== nextKey) {
                v.mediaBindings = {};
                v.inputImageNodeId = '';
            }
            v.paramOverrides = {};
            v.activePromptPreset = '';
        }, { immediate: true });
    } else {
        store.updateConfig(cfg => {
            const prevKey = cfg.workflowKey || '';
            const prevSlots = cfg.textSlotsMeta || [];
            const prevCustom = cfg.customTextValues || {};
            const prevPosSlot = cfg.positiveSlotId || '';

            // 检查提示词节点结构是否变化（防静默覆盖用户辛苦写的固定词）
            let mismatch = null;
            if (prevSlots.length > 0 && Object.keys(prevCustom).length > 0) {
                const compat = checkPromptSlotsCompatibility(
                    analysis.textSlots,
                    analysis.recommendedPositiveSlotId || '',
                    prevCustom,
                    prevSlots,
                );
                if (!compat.compatible) {
                    mismatch = {
                        reason: '新工作流的文本框节点结构与旧工作流不一致，已暂存旧提示词供参考或比对。',
                        savedCustomValues: { ...prevCustom },
                        savedSlotMetaSnapshot: prevSlots.filter(s => s.slotId !== prevPosSlot),
                        savedAt: Date.now(),
                    };
                }
            }

            const resolved = resolveTextValuesOnWorkflowSwitch({
                prevWorkflowKey: prevKey,
                nextWorkflowKey: nextKey,
                prevTextSlotsMeta: prevSlots,
                prevCustomTextValues: prevCustom,
                nextTextSlotsMeta: analysis.textSlots,
                workflowMemory: cfg.workflowMemory || {},
            });

            cfg.workflowMemory = resolved.workflowMemory;
            cfg.customTextValues = resolved.nextCustomTextValues;
            cfg.workflowApiPrompt = apiPrompt;
            cfg.workflowSourceLabel = meta.sourceLabel || '已导入工作流';
            cfg.workflowKey = nextKey;
            cfg.workflowNodeSchemas = mergedSchemas;
            cfg.bypassedLoraNodes = bypassedLoraNodes;
            cfg.textSlotsMeta = analysis.textSlots;
            cfg.sizeTargetsMeta = analysis.sizeTargets;
            cfg.positiveSlotId = analysis.recommendedPositiveSlotId || '';
            cfg.paramOverrides = {};
            cfg.activePromptPreset = '';
            if (mismatch) cfg.promptMismatchState = mismatch;
        }, { immediate: true });
    }

    return {
        apiPrompt,
        analysis,
        objectInfoSynced,
        objectInfoError,
        bypassedLoraNodes,
    };
}

/**
 * 渲染 5 阶段可视化流水线拓扑条
 */
export function renderPipelineHtml(pipelineStages = []) {
    if (!Array.isArray(pipelineStages) || pipelineStages.length === 0) {
        return `<div class="qin-empty-mini">${t('暂无可展示的工作流拓扑链路，请先捕获或导入工作流。', 'No workflow pipeline to display. Capture or import a workflow first.')}</div>`;
    }
    return `
        <div class="qin-pipeline-track">
            ${pipelineStages
                .map(
                    (stage, idx) => `
                <div class="qin-pipe-stage">
                    <div class="qin-pipe-stage-title">${escapeHtml(t(stage.title, PIPELINE_STAGE_EN[stage.stage]))}</div>
                    <div class="qin-pipe-nodes">
                        ${stage.nodes
                            .map(
                                n => `
                            <div class="qin-pipe-node">
                                <div class="qin-pipe-node-head">
                                    <span class="qin-pipe-nid">#${escapeHtml(n.nodeId)}</span>
                                    <span class="qin-pipe-ntitle">${escapeHtml(n.nodeTitle)}</span>
                                </div>
                                ${
                                    n.highlights?.length
                                        ? `<div class="qin-pipe-tags">${n.highlights
                                              .map(h => `<span class="qin-pipe-tag">${escapeHtml(stage.stage === 'sampler' ? h.replace(/^(\d+(?:\.\d+)?)步$/, (match, count) => t(match, t.format`${count} steps`)) : h)}</span>`)
                                              .join('')}</div>`
                                        : ''
                                }
                            </div>
                        `,
                            )
                            .join('')}
                    </div>
                </div>
                ${idx < pipelineStages.length - 1 ? `<div class="qin-pipe-arrow">${icon('arrowRight', 14)}</div>` : ''}
            `,
                )
                .join('')}
        </div>
    `;
}

/**
 * 渲染完整 5 分组参数编辑器，并绑定双向修改事件
 * @param {HTMLElement} container
 * @param {{ apiPrompt: any, nodeSchemas: any, textSlotsMeta: any[], paramOverrides: Record<string, any>, onOverrideChange: (slotId: string, val: any, reset?: boolean) => void }} opts
 */
export function mountParamGroupsEditor(container, opts) {
    const { apiPrompt, nodeSchemas, textSlotsMeta, paramOverrides = {}, onOverrideChange } = opts;
    if (!apiPrompt) {
        container.innerHTML = `<div class="qin-empty-mini">${t('导入或捕获工作流后，此处将自动解析主模型、LoRA、CLIP/VAE、采样器及动态节点参数。', 'Import or capture a workflow to automatically detect the checkpoint, LoRA, CLIP/VAE, sampler and dynamic node parameters.')}</div>`;
        return;
    }

    const textIds = (textSlotsMeta || []).map(s => s.slotId);
    const { groups } = extractParamSpecsAndPipeline(apiPrompt, nodeSchemas || {}, textIds);

    const sectionsHtml = PARAM_GROUP_META.map(gMeta => {
        const items = groups[gMeta.key] || [];
        if (items.length === 0) return '';
        const openByDefault = gMeta.key !== 'advanced';
        return `
            <details class="qin-param-group" ${openByDefault ? 'open' : ''}>
                <summary class="qin-param-group-head">
                    <span>${icon(gMeta.ico, 14)} ${gMeta.title}</span>
                    <span class="qin-badge">${t(`${items.length} 项`, t.format`${items.length} items`)}</span>
                </summary>
                <div class="qin-param-grid">
                    ${items
                        .map(item => {
                            const hasOverride = Object.prototype.hasOwnProperty.call(paramOverrides, item.slotId);
                            const currentVal = hasOverride ? paramOverrides[item.slotId] : item.defaultValue;
                            const inputHtml = renderParamControl(item, currentVal);
                            return `
                                <div class="qin-param-card ${hasOverride ? 'is-modified' : ''}" data-param-slot="${escapeHtml(item.slotId)}">
                                    <div class="qin-param-card-top">
                                        <div>
                                            <div class="qin-param-label">${escapeHtml(t(item.labelZh, Object.hasOwn(PARAM_LABELS_EN, item.inputKey) ? PARAM_LABELS_EN[item.inputKey] : item.labelZh))}</div>
                                            <div class="qin-param-sub">#${escapeHtml(item.nodeId)} ${escapeHtml(item.nodeTitle)} · <code>${escapeHtml(item.inputKey)}</code></div>
                                        </div>
                                        ${
                                            hasOverride
                                                ? `<button type="button" class="qin-btn-xs" data-reset-param="${escapeHtml(item.slotId)}" title="${t('恢复工作流默认值', 'Restore workflow default')}">↺ ${t('还原', 'Reset')}</button>`
                                                : ''
                                        }
                                    </div>
                                    <div class="qin-param-ctrl">${inputHtml}</div>
                                </div>
                            `;
                        })
                        .join('')}
                </div>
            </details>
        `;
    })
        .filter(Boolean)
        .join('');

    container.innerHTML = sectionsHtml || `<div class="qin-empty-mini">${t('该工作流中未检测到可调标量参数。', 'No adjustable scalar parameters detected in this workflow.')}</div>`;

    container.onchange = e => {
        const ctrl = e.target.closest('[data-param-input]');
        if (!ctrl) return;
        const slotId = ctrl.dataset.paramInput;
        const type = ctrl.dataset.widgetType;
        let val;
        if (type === 'boolean') {
            val = Boolean(ctrl.checked);
        } else if (type === 'int') {
            val = parseInt(ctrl.value, 10);
            if (Number.isNaN(val)) return;
        } else if (type === 'float') {
            val = parseFloat(ctrl.value);
            if (Number.isNaN(val)) return;
        } else {
            val = ctrl.value;
        }
        onOverrideChange?.(slotId, val, false);
    };

    container.onclick = e => {
        const resetBtn = e.target.closest('[data-reset-param]');
        if (!resetBtn) return;
        onOverrideChange?.(resetBtn.dataset.resetParam, undefined, true);
    };
}

function renderParamControl(item, currentVal) {
    const slotAttr = `data-param-input="${escapeHtml(item.slotId)}" data-widget-type="${escapeHtml(item.widgetType)}"`;
    if (item.widgetType === 'combo' && Array.isArray(item.choices) && item.choices.length > 0) {
        const hasCurrent = item.choices.some(c => String(c) === String(currentVal));
        const options = hasCurrent ? item.choices : [currentVal, ...item.choices];
        return `
            <select class="qin-select" ${slotAttr}>
                ${options
                    .map(
                        opt =>
                            `<option value="${escapeHtml(opt)}" ${String(opt) === String(currentVal) ? 'selected' : ''}>${escapeHtml(opt)}</option>`,
                    )
                    .join('')}
            </select>
        `;
    }
    if (item.widgetType === 'boolean') {
        return `
            <label class="qin-switch-inline">
                <input type="checkbox" ${slotAttr} ${currentVal ? 'checked' : ''} />
                <span>${currentVal ? t('已开启 (true)', 'Enabled (true)') : t('已关闭 (false)', 'Disabled (false)')}</span>
            </label>
        `;
    }
    if (item.widgetType === 'int' || item.widgetType === 'float') {
        const step = item.step || (item.widgetType === 'float' ? 0.1 : 1);
        const minAttr = item.min !== undefined ? `min="${item.min}"` : '';
        const maxAttr = item.max !== undefined ? `max="${item.max}"` : '';
        return `<input type="number" class="qin-input mono" ${slotAttr} value="${escapeHtml(currentVal)}" step="${step}" ${minAttr} ${maxAttr} />`;
    }
    return `<input type="text" class="qin-input" ${slotAttr} value="${escapeHtml(currentVal)}" />`;
}
