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
import { escapeHtml } from './canvas-utils.js';
import { icon } from './icons.js';
import { store } from './state.js';
import { imageComfyClient, videoComfyClient, syncClientUrls } from './queue-engine.js';

export const PARAM_GROUP_META = [
    { key: 'model', title: '主模型 / Diffusion 权重', ico: 'cpu' },
    { key: 'lora_other', title: 'LoRA 与附加模块', ico: 'layers' },
    { key: 'clip_vae', title: 'CLIP 编码器与 VAE', ico: 'sliders' },
    { key: 'sampler', title: '采样器 / 步数 / CFG', ico: 'zap' },
    { key: 'advanced', title: '高级与动态节点参数', ico: 'workflow' },
];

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
            objectInfoError = '当前未连接到 ComfyUI，已使用离线模式解析（连接后可点“同步节点定义”）';
        }
    }

    const pickedSchemas = pickWorkflowNodeSchemas(apiPrompt, objectInfo);
    const existingSchemas =
        target === 'video'
            ? store.config.video?.workflowNodeSchemas || {}
            : store.config.workflowNodeSchemas || {};
    const mergedSchemas = { ...existingSchemas, ...pickedSchemas };

    if (target === 'image' && isVideoOnlyWorkflow(apiPrompt, mergedSchemas)) {
        throw new Error('这个工作流输出视频，请到「视频」页捕获或导入。');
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
            v.inputImageNodeId = videoTargets.imageInputNodes?.[0]?.nodeId || '';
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
        return `<div class="qin-empty-mini">暂无可展示的工作流拓扑链路，请先捕获或导入工作流。</div>`;
    }
    return `
        <div class="qin-pipeline-track">
            ${pipelineStages
                .map(
                    (stage, idx) => `
                <div class="qin-pipe-stage">
                    <div class="qin-pipe-stage-title">${escapeHtml(stage.title)}</div>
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
                                              .map(h => `<span class="qin-pipe-tag">${escapeHtml(h)}</span>`)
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
        container.innerHTML = `<div class="qin-empty-mini">导入或捕获工作流后，此处将自动解析主模型、LoRA、CLIP/VAE、采样器及动态节点参数。</div>`;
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
                    <span class="qin-badge">${items.length} 项</span>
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
                                            <div class="qin-param-label">${escapeHtml(item.labelZh)}</div>
                                            <div class="qin-param-sub">#${escapeHtml(item.nodeId)} ${escapeHtml(item.nodeTitle)} · <code>${escapeHtml(item.inputKey)}</code></div>
                                        </div>
                                        ${
                                            hasOverride
                                                ? `<button type="button" class="qin-btn-xs" data-reset-param="${escapeHtml(item.slotId)}" title="恢复工作流默认值">↺ 还原</button>`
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

    container.innerHTML = sectionsHtml || `<div class="qin-empty-mini">该工作流中未检测到可调标量参数。</div>`;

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
                <span>${currentVal ? '已开启 (true)' : '已关闭 (false)'}</span>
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
