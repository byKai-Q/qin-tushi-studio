/**
 * 视图：工作流与参数中心（Workflow & Parameters）—— 全矢量 SVG + 极简克制排版
 */

import { t } from '../i18n.js';
import {
    extractParamSpecsAndPipeline,
    buildExportedApiPrompt,
    buildWorkflowPresetBundle,
    isVideoOnlyWorkflow,
} from '../core/workflow-analyzer.js';
import { convertApiWorkflowToUi } from '../core/workflow-converter.js';
import { store } from '../state.js';
import { imageComfyClient, syncClientUrls } from '../queue-engine.js';
import { escapeHtml, downloadTextFile } from '../canvas-utils.js';
import { icon } from '../icons.js';
import { showToast } from '../ui-kit.js';
import { applyWorkflowToStore, renderPipelineHtml, mountParamGroupsEditor } from '../workflow-helpers.js';

let savedWorkflowListCache = [];

export function renderWorkflowView(root, ctx) {
    const cfg = store.config;
    const hasWf = Boolean(cfg.workflowApiPrompt);
    const hasVideoWorkflow = isVideoOnlyWorkflow(cfg.workflowApiPrompt, cfg.workflowNodeSchemas);
    const textIds = (cfg.textSlotsMeta || []).map(s => s.slotId);
    const { pipelineStages } = hasWf
        ? extractParamSpecsAndPipeline(cfg.workflowApiPrompt, cfg.workflowNodeSchemas || {}, textIds)
        : { pipelineStages: [] };
    const presetNames = Object.keys(cfg.presets || {});
    const overrideCount = Object.keys(cfg.paramOverrides || {}).length;

    root.innerHTML = `
        <div class="qin-stack-layout">
            <section class="qin-panel">
                <div class="qin-panel-head">
                    <div>
                        <h2>${t("导入图片工作流", "Import image workflow")}</h2>
                        <span class="qin-meta-dim">
                            ${hasWf ? `${t("当前已载入：", "Loaded: ")}<strong>${escapeHtml(cfg.workflowSourceLabel || t('未命名工作流', "Untitled workflow"))}</strong>${t('（', ' (')}${Object.keys(cfg.workflowApiPrompt).length} ${t("节点 ·", "nodes ·")} ${cfg.textSlotsMeta?.length || 0} ${t("文本框）", "text slots)")}` : t('尚未载入 ComfyUI 生图工作流', "No ComfyUI image workflow loaded")}
                        </span>
                    </div>
                    <div class="qin-btn-group">
                        <button type="button" class="qin-btn qin-btn-primary" id="wf_capture_auto">${icon('zap', 14)} ${t("一键自动捕获当前工作流", "Capture current workflow")}</button>
                        <button type="button" class="qin-btn" id="wf_sync_schema">${icon('refresh', 14)} ${t("同步节点定义", "Synchronize node definitions")}</button>
                    </div>
                </div>

                ${hasVideoWorkflow ? `
                    <div class="qin-banner is-warn" style="margin-bottom:10px;">
                        <span>${t("当前载入的工作流输出视频。请在这里换成图片工作流，视频工作流在「视频」页管理。", "The loaded workflow outputs video. Switch to an image workflow here. Manage video workflows on the Video page.")}</span>
                        <button type="button" class="qin-btn-xs" id="wf_open_video">${t("前往视频", "Go to Video")}</button>
                    </div>` : ''}

                <div class="qin-two-col">
                    <div class="qin-box" style="margin-top:0;">
                        <div class="qin-field-bar">
                            <span>${t("从 ComfyUI 已保存工作流 (workflows/) 拉取", "Fetch saved workflows from ComfyUI (workflows/)")}</span>
                            <button type="button" class="qin-btn-xs" id="wf_refresh_saved">${icon('refresh', 11)} ${t("刷新列表", "Refresh list")}</button>
                        </div>
                        <div class="qin-inline-row" style="margin-top:8px;">
                            <select class="qin-select" id="wf_saved_select">
                                <option value="">${savedWorkflowListCache.length ? t('选择服务端工作流...', "Select server workflow...") : t('点击“刷新列表”拉取 ComfyUI workflows/...', "Click Refresh list to fetch ComfyUI workflows/...")}</option>
                                ${savedWorkflowListCache.map(w => `<option value="${escapeHtml(w)}">${escapeHtml(w)}</option>`).join('')}
                            </select>
                            <button type="button" class="qin-btn qin-btn-soft" id="wf_load_saved_btn">${t("载入", "Load")}</button>
                        </div>
                    </div>

                    <div class="qin-dropzone is-compact" id="wf_dropzone">
                        <input type="file" id="wf_file_input" accept=".json,.png,application/json,image/png" hidden />
                        ${icon('upload', 16)}
                        <span>${t("拖拽或点击导入", "Drag and drop or click to import")} <strong>${t("JSON 工作流", "JSON workflow")}</strong> / <strong>${t("PNG 原图", "Original PNG")}</strong> / <strong>${t("STLP 预设包", "STLP preset bundle")}</strong></span>
                    </div>
                </div>

                <details class="qin-box" style="margin-top:10px;">
                    <summary class="qin-param-group-head"><span>${icon('copy', 14)} ${t("手动粘贴工作流 JSON（自动识别 UI / API 格式）", "Paste workflow JSON (auto-detect UI / API format)")}</span></summary>
                    <textarea id="wf_paste_json" class="qin-textarea mono" rows="5" style="margin-top:8px;" placeholder="${t("粘贴 ComfyUI UI JSON、API JSON 或 st-comfy-auto-preset JSON...", "Paste ComfyUI UI JSON, API JSON or st-comfy-auto-preset JSON...")}"></textarea>
                    <div class="qin-btn-group" style="margin-top:8px;">
                        <button type="button" class="qin-btn qin-btn-primary" id="wf_parse_paste_btn">${t("解析并载入", "Parse and load")}</button>
                    </div>
                </details>

                ${
                    cfg.bypassedLoraNodes?.length > 0
                        ? `<div class="qin-banner is-warn" style="margin-top:10px;">
                            <span>${icon('alert', 14)} ${t("原画布存在", "The canvas contains")} ${cfg.bypassedLoraNodes.length} ${t("个处于 Bypass/Muted 状态的 LoRA 节点（", "bypassed/muted LoRA nodes (")}${escapeHtml(cfg.bypassedLoraNodes.map(n => `#${n.nodeId} ${n.title || n.classType}`).join('、'))}${t("），已在执行时跳过。", "), skipped during execution.")}</span>
                        </div>`
                        : ''
                }
            </section>

            <section class="qin-panel">
                <div class="qin-panel-head">
                    <div>
                        <h2>${t("预设与配置包", "Presets & configuration bundles")}</h2>
                        <span class="qin-meta-dim">${t("导出配置包与 SillyTavern st-comfy-auto-preset 格式互通", "Export bundles compatible with SillyTavern st-comfy-auto-preset")}</span>
                    </div>
                    <div class="qin-btn-group">
                        <button type="button" class="qin-btn-xs" id="wf_export_bundle" ${hasWf ? '' : 'disabled'}>${icon('package', 12)} ${t("导出 STLP 包", "Export STLP bundle")}</button>
                        <button type="button" class="qin-btn-xs" id="wf_export_api" ${hasWf ? '' : 'disabled'}>${icon('download', 12)} API JSON</button>
                        <button type="button" class="qin-btn-xs" id="wf_export_ui" ${hasWf ? '' : 'disabled'}>${icon('download', 12)} ${t("画布 UI JSON", "Canvas UI JSON")}</button>
                    </div>
                </div>

                <div class="qin-inline-row" style="flex-wrap:wrap;gap:8px;">
                    <select class="qin-select" id="wf_preset_select" style="flex:1;min-width:220px;">
                        <option value="">${t("选择已保存的工作流预设 (", "Select saved workflow preset (")}${presetNames.length})</option>
                        ${presetNames.map(name => `<option value="${escapeHtml(name)}" ${cfg.activePreset === name ? 'selected' : ''}>${escapeHtml(name)}</option>`).join('')}
                    </select>
                    <button type="button" class="qin-btn qin-btn-primary" id="wf_preset_save_new" ${hasWf ? '' : 'disabled'}>${icon('plus', 14)} ${t("另存为新预设", "Save as new preset")}</button>
                    <button type="button" class="qin-btn" id="wf_preset_update" ${cfg.activePreset && hasWf ? '' : 'disabled'}>${icon('save', 14)} ${t("更新当前", "Update current")}</button>
                    <button type="button" class="qin-btn is-danger" id="wf_preset_delete" ${cfg.activePreset ? '' : 'disabled'}>${icon('trash', 14)} ${t("删除", "Delete")}</button>
                </div>
            </section>

            <section class="qin-panel">
                <div class="qin-panel-head">
                    <div>
                        <h2>${t("节点链路", "Node pipeline")}</h2>
                        <span class="qin-meta-dim">${t("模型加载 → 条件编码 → 潜空间 → K 采样 → VAE 解码输出", "Model loading → conditioning → latent → K sampling → VAE decoding")}</span>
                    </div>
                </div>
                ${renderPipelineHtml(pipelineStages)}
            </section>

            <section class="qin-panel">
                <div class="qin-panel-head">
                    <div>
                        <h2>${t("模型与采样参数", "Model & sampling parameters")}</h2>
                        <span class="qin-meta-dim">${t(`当前已覆写 ${overrideCount} 项参数（蓝色高亮表示已偏离默认值）`, t.format`${overrideCount} parameters overridden (blue highlights indicate changes from defaults)`)}</span>
                    </div>
                    ${overrideCount > 0 ? `<button type="button" class="qin-btn-xs" id="wf_reset_all_params">${icon('undo', 12)} ${t("全部还原默认", "Reset all to defaults")}</button>` : ''}
                </div>
                <div id="wf_params_mount"></div>
            </section>
        </div>
    `;

    const paramsMount = root.querySelector('#wf_params_mount');
    if (paramsMount) {
        mountParamGroupsEditor(paramsMount, {
            apiPrompt: cfg.workflowApiPrompt,
            nodeSchemas: cfg.workflowNodeSchemas,
            textSlotsMeta: cfg.textSlotsMeta,
            paramOverrides: cfg.paramOverrides || {},
            onOverrideChange: (slotId, val, isReset) => {
                store.updateConfig(c => {
                    if (isReset) delete c.paramOverrides[slotId];
                    else c.paramOverrides[slotId] = val;
                });
            },
        });
    }

    root.querySelector('#wf_capture_auto')?.addEventListener('click', async () => {
        syncClientUrls();
        try {
            showToast(t('正在捕获 ComfyUI 当前/最近运行工作流...', "Capturing current/recent ComfyUI workflow..."), 'info');
            const cap = await imageComfyClient.captureAndAlignWorkflow('auto');
            const res = await applyWorkflowToStore('image', cap.apiPrompt, {
                sourceLabel: cap.sourceLabel || '自动捕获工作流',
                sourceKey: cap.sourceKey || '',
                objectInfo: cap.objectInfo,
            });
            showToast(t(`捕获成功：${cap.sourceLabel || '当前工作流'}（识别 ${res.analysis.textSlots.length} 个文本框）`, t.format`Captured ${cap.sourceLabel || 'current workflow'} (${res.analysis.textSlots.length} text fields found)`), 'success');
        } catch (err) {
            showToast(err?.message || t('自动捕获失败，请检查 ComfyUI 连接或直接拖入 JSON/PNG', "Automatic capture failed. Check your ComfyUI connection or drop in a JSON/PNG file."), 'error', 5000);
        }
    });

    root.querySelector('#wf_sync_schema')?.addEventListener('click', async () => {
        if (!store.config.workflowApiPrompt) return showToast(t('请先载入工作流', "Load a workflow first"), 'warn');
        syncClientUrls();
        try {
            const info = await imageComfyClient.getObjectInfo(true);
            await applyWorkflowToStore('image', store.config.workflowApiPrompt, {
                sourceLabel: store.config.workflowSourceLabel,
                objectInfo: info,
            });
            showToast(t('已同步最新 /object_info 节点定义', "Latest /object_info node definitions synchronized"), 'success');
        } catch (err) {
            showToast(t(`同步失败：${err?.message || err}`, t.format`Synchronization failed: ${err?.message || err}`), 'error');
        }
    });

    root.querySelector('#wf_refresh_saved')?.addEventListener('click', async () => {
        syncClientUrls();
        try {
            const list = await imageComfyClient.listSavedWorkflows();
            savedWorkflowListCache = Array.isArray(list) ? list : [];
            renderWorkflowView(root, ctx);
            showToast(t(`获取到 ${savedWorkflowListCache.length} 个已保存工作流`, t.format`Found ${savedWorkflowListCache.length} saved workflows`), 'success');
        } catch (err) {
            showToast(t(`读取列表失败：${err?.message || err}`, t.format`Failed to read list: ${err?.message || err}`), 'error');
        }
    });

    root.querySelector('#wf_load_saved_btn')?.addEventListener('click', async () => {
        const rel = root.querySelector('#wf_saved_select')?.value;
        if (!rel) return showToast(t('请先选择工作流文件', "Select a workflow file first"), 'warn');
        syncClientUrls();
        try {
            const raw = await imageComfyClient.fetchSavedWorkflow(rel);
            const info = await imageComfyClient.getObjectInfo(false).catch(() => ({}));
            await applyWorkflowToStore('image', raw, { sourceLabel: rel, sourceKey: `saved:${rel}`, objectInfo: info });
            showToast(t(`已载入工作流：${rel}`, t.format`Workflow loaded: ${rel}`), 'success');
        } catch (err) {
            showToast(t(`载入失败：${err?.message || err}`, t.format`Failed to load: ${err?.message || err}`), 'error');
        }
    });

    const drop = root.querySelector('#wf_dropzone');
    const fileInput = root.querySelector('#wf_file_input');
    drop?.addEventListener('click', () => fileInput?.click());
    fileInput?.addEventListener('change', async () => { if (fileInput.files?.[0]) await ctx.importWorkflowFile(fileInput.files[0], 'image'); });
    drop?.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('is-dragover'); });
    drop?.addEventListener('dragleave', () => drop.classList.remove('is-dragover'));
    drop?.addEventListener('drop', async e => {
        e.preventDefault();
        drop.classList.remove('is-dragover');
        if (e.dataTransfer?.files?.[0]) await ctx.importWorkflowFile(e.dataTransfer.files[0], 'image');
    });

    root.querySelector('#wf_parse_paste_btn')?.addEventListener('click', async () => {
        const rawText = root.querySelector('#wf_paste_json')?.value.trim();
        if (!rawText) return showToast(t('请先粘贴 JSON 内容', "Paste JSON first"), 'warn');
        try {
            const parsed = JSON.parse(rawText);
            if (parsed?.format === 'st-comfy-auto-preset') return await ctx.importPresetBundleObject(parsed);
            const res = await applyWorkflowToStore('image', parsed, { sourceLabel: '手动粘贴 JSON' });
            showToast(t(`解析完成（${res.analysis.textSlots.length} 文本框${res.objectInfoSynced ? ' · 已对齐节点定义' : ' · 离线模式'}）`, t.format`Parsed (${res.analysis.textSlots.length} text fields · ${res.objectInfoSynced ? 'node definitions aligned' : 'offline mode'})`), 'success');
        } catch (err) {
            showToast(t(`无法载入工作流：${err?.message || err}`, t.format`Could not load workflow: ${err?.message || err}`), 'error');
        }
    });

    root.querySelector('#wf_open_video')?.addEventListener('click', () => ctx.navigate('video'));
    root.querySelector('#wf_preset_select')?.addEventListener('change', e => { if (e.target.value) ctx.applyWorkflowPreset(e.target.value); });
    root.querySelector('#wf_preset_save_new')?.addEventListener('click', () => {
        const name = prompt(t('请输入新工作流预设名称：', "Enter a name for the new workflow preset:"), cfg.workflowSourceLabel || `预设_${Date.now()}`);
        if (name?.trim()) ctx.saveCurrentAsWorkflowPreset(name.trim());
    });
    root.querySelector('#wf_preset_update')?.addEventListener('click', () => cfg.activePreset && ctx.saveCurrentAsWorkflowPreset(cfg.activePreset));
    root.querySelector('#wf_preset_delete')?.addEventListener('click', () => {
        if (!cfg.activePreset || !confirm(t(`确定删除工作流预设「${cfg.activePreset}」吗？`, t.format`Delete workflow preset "${cfg.activePreset}"?`))) return;
        store.updateConfig(c => { delete c.presets[c.activePreset]; c.activePreset = ''; }, { immediate: true });
        showToast(t('已删除工作流预设', "Workflow preset deleted"), 'success');
    });

    root.querySelector('#wf_export_bundle')?.addEventListener('click', () => {
        const bundle = buildWorkflowPresetBundle(store.config, { name: store.config.activePreset || store.config.workflowSourceLabel || 'QinStudio_Preset' });
        downloadTextFile(`${(bundle.preset?.name || 'qin_preset').replace(/[^\w\u4e00-\u9fa5-]/g, '_')}.stlp-preset.json`, JSON.stringify(bundle, null, 2));
        showToast(t('已导出 STLP 通用配置包', "STLP configuration bundle exported"), 'success');
    });
    root.querySelector('#wf_export_api')?.addEventListener('click', () => {
        const apiJson = buildExportedApiPrompt(store.config, { applyEdits: true });
        downloadTextFile(`qin_workflow_api_${Date.now()}.json`, JSON.stringify(apiJson, null, 2));
        showToast(t('已导出 ComfyUI API JSON', "ComfyUI API JSON exported"), 'success');
    });
    root.querySelector('#wf_export_ui')?.addEventListener('click', () => {
        const apiJson = buildExportedApiPrompt(store.config, { applyEdits: true });
        const uiJson = convertApiWorkflowToUi(apiJson, store.config.workflowNodeSchemas || {});
        downloadTextFile(`qin_workflow_ui_${Date.now()}.json`, JSON.stringify(uiJson, null, 2));
        showToast(t('已还原 ComfyUI 画布 UI JSON', "ComfyUI canvas UI JSON restored"), 'success');
    });
    root.querySelector('#wf_reset_all_params')?.addEventListener('click', () => {
        store.updateConfig(c => (c.paramOverrides = {}), { immediate: true });
        showToast(t('已恢复全部参数至默认值', "All parameters reset to defaults"), 'success');
    });
}
