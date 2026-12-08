/**
 * 视图：角色参考图与 Picture 1~N 动态接节点 —— 全矢量 SVG + 极简克制排版
 */

import { t } from '../i18n.js';
import { detectReferenceImageWorkflow, resolveMatchedReferenceImages } from '../core/workflow-analyzer.js';
import { store } from '../state.js';
import { imageComfyClient, syncClientUrls } from '../queue-engine.js';
import { escapeHtml } from '../canvas-utils.js';
import { icon } from '../icons.js';
import { showToast, bindDatalistDropdown } from '../ui-kit.js';

let inputImagesCache = [];
let refSandboxText = '';

export function renderRefImagesView(root) {
    const cfg = store.config;
    const rules = Array.isArray(cfg.refImageRules) ? cfg.refImageRules : [];
    const wfRefInfo = cfg.workflowApiPrompt ? detectReferenceImageWorkflow(cfg.workflowApiPrompt) : null;
    const testResult = refSandboxText
        ? resolveMatchedReferenceImages(refSandboxText, rules, { defaultImage: cfg.refDefaultImage || '', remapPictureNumbers: true })
        : null;

    root.innerHTML = `
        <div class="qin-stack-layout">
            <section class="qin-panel">
                <div class="qin-panel-head">
                    <div>
                        <h2>${t("角色参考图（Picture 1~N）", "Character reference images (Picture 1–N)")}</h2>
                        <span class="qin-meta-dim">${t("适配 TextEncodeMOSSImageEdit 等多图工作流，自动扩缩 LoadImage 槽位并跳号重排", "Supports multi-image workflows such as TextEncodeMOSSImageEdit, automatically resizing LoadImage slots and renumbering references.")}</span>
                    </div>
                    <label class="qin-check-mini">
                        <input type="checkbox" id="ref_auto_wiring" ${cfg.refAutoDynamicWiring !== false ? 'checked' : ''} />
                        <span>${t("启用动态增减节点", "Enable dynamic node scaling")}</span>
                    </label>
                </div>

                <div class="qin-banner ${wfRefInfo?.supportsDynamicWiring ? 'is-ok' : 'is-info'}">
                    <span>
                        ${
                            !cfg.workflowApiPrompt
                                ? t('尚未载入生图工作流，你仍可提前上传参考图并配置角色触发规则。', "No image workflow loaded. You can still upload references and configure character trigger rules.")
                                : wfRefInfo.supportsDynamicWiring
                                  ? t(`已检测到动态多图工作流（${wfRefInfo.loadImageNodes.length} 个 LoadImage，${wfRefInfo.dynamicTargets.length} 个动态编码节点，支持 1~N 张自动扩缩）。`, t.format`Dynamic multi-image workflow detected (${wfRefInfo.loadImageNodes.length} LoadImage nodes, ${wfRefInfo.dynamicTargets.length} dynamic encoding nodes, automatically scales to 1–N images).`)
                                  : wfRefInfo.hasReferenceNodes
                                    ? t(`已检测到 ${wfRefInfo.loadImageNodes.length} 个静态 LoadImage 节点，将按命中顺序依次注入。`, t.format`Detected ${wfRefInfo.loadImageNodes.length} static LoadImage nodes. Images are injected in matching order.`)
                                    : t('当前生图工作流未包含 LoadImage 节点，切换为多图参考工作流后规则自动生效。', "The image workflow has no LoadImage nodes. Rules apply when a multi-image reference workflow is loaded.")
                        }
                    </span>
                </div>

                <div class="qin-two-col">
                    <div class="qin-dropzone is-compact" id="ref_upload_drop">
                        <input type="file" id="ref_upload_file" accept="image/*" multiple hidden />
                        ${icon('upload', 16)}
                        <span>${t("拖拽或点击上传角色图至 ComfyUI", "Drag or click to upload character images to ComfyUI")} <code>input/${escapeHtml(cfg.refSubfolder || 'st_refs')}</code></span>
                    </div>

                    <div class="qin-box" style="margin-top:0;">
                        <div class="qin-two-col">
                            <label class="qin-field">
                                <span>${t("上传子目录", "Upload subfolder")}</span>
                                <input type="text" class="qin-input mono" id="ref_subfolder" value="${escapeHtml(cfg.refSubfolder || 'st_refs')}" />
                            </label>
                            <label class="qin-field">
                                <span>${t("默认沿用参考图", "Default reference image")}</span>
                                <input type="text" class="qin-input mono" id="ref_default_img" value="${escapeHtml(cfg.refDefaultImage || '')}" placeholder="${t("留空表示不强制注入", "Leave blank to skip forced injection")}" list="ref_input_datalist" />
                            </label>
                        </div>
                        <div class="qin-btn-group" style="margin-top:8px;">
                            <button type="button" class="qin-btn-xs" id="ref_refresh_list">${icon('refresh', 11)} ${t("刷新 ComfyUI input 列表 (", "Refresh ComfyUI input list (")}${inputImagesCache.length})</button>
                        </div>
                    </div>
                </div>
                <datalist id="ref_input_datalist">
                    ${inputImagesCache.map(p => `<option value="${escapeHtml(p)}"></option>`).join('')}
                </datalist>
            </section>

            <section class="qin-panel">
                <div class="qin-panel-head">
                    <div>
                        <h2>${t("触发规则", "Trigger rules")}</h2>
                        <span class="qin-meta-dim">${t("跳号（如 Picture 2 + Picture 4）自动压缩重映射为 Picture 1 + Picture 2 对齐槽位", "Skipped indices (e.g. Picture 2 + Picture 4) are remapped to Picture 1 + Picture 2 to align slots.")}</span>
                    </div>
                    <button type="button" class="qin-btn qin-btn-primary" id="ref_add_rule">${icon('plus', 14)} ${t("新增角色规则", "Add character rule")}</button>
                </div>

                <div class="qin-rules-list" id="ref_rules_list">
                    ${
                        rules.length > 0
                            ? rules
                                  .map(
                                      (r, idx) => `
                                <div class="qin-rule-row" data-ref-idx="${idx}">
                                    <input type="checkbox" data-ref-field="enabled" ${r.enabled !== false ? 'checked' : ''} />
                                    <input type="text" class="qin-input" data-ref-field="label" value="${escapeHtml(r.label || '')}" placeholder="${t("角色备注", "Character note")}" style="max-width:130px;" />
                                    <input type="text" class="qin-input mono" data-ref-field="trigger" value="${escapeHtml(r.trigger || '')}" placeholder="${t("触发词（Picture 1 / 角色名）", "Trigger (Picture 1 / character name)")}" />
                                    <input type="text" class="qin-input mono" data-ref-field="comfyImage" value="${escapeHtml(r.comfyImage || '')}" placeholder="${t("ComfyUI input 路径", "ComfyUI input path")}" list="ref_input_datalist" />
                                    <label class="qin-check-mini"><input type="checkbox" data-ref-field="isRegex" ${r.isRegex ? 'checked' : ''} /><span>${t("正则", "Regex")}</span></label>
                                    <button type="button" class="qin-btn-xs is-danger" data-ref-del="${idx}">${icon('x', 12)}</button>
                                </div>
                            `,
                                  )
                                  .join('')
                            : `<div class="qin-empty-mini">${t("暂无参考图规则，上传图片后将自动创建对应 Picture 规则。", "No reference image rules yet. Upload an image to create the corresponding Picture rule.")}</div>`
                    }
                </div>

                <div class="qin-box" style="margin-top:12px;">
                    <div class="qin-field-bar"><span>${t("Picture 1~N 动态命中与跳号重映射测试", "Picture 1–N dynamic matching and remapping test")}</span></div>
                    <div class="qin-two-col" style="margin-top:8px;">
                        <textarea class="qin-textarea" id="ref_sandbox_in" rows="3" placeholder="${t("例如：Picture 2 and Picture 4 walking together in rain...", "e.g. Picture 2 and Picture 4 walking together in rain...")}">${escapeHtml(refSandboxText)}</textarea>
                        <div class="qin-prompt-pre" id="ref_sandbox_out" style="min-height:76px;">${
                            testResult
                                ? `${t(`命中图片 (${testResult.selectedImages.length} 张)：`, t.format`Matched images (${testResult.selectedImages.length}):`)}\n${testResult.selectedImages.map((img, i) => `  image_${i} ← ${img}`).join('\n') || t('  （无）', "  (None)")}\n\n${t('重映射后提示词：', 'Remapped prompt:')}\n${testResult.remappedPromptText}`
                                : t('输入含触发词或 Picture N 的句子，实时查看挂载方案与重映射结果', "Enter a sentence containing a trigger or Picture N to preview image assignment and remapping.")
                        }</div>
                    </div>
                </div>
            </section>
        </div>
    `;

    root.querySelector('#ref_auto_wiring')?.addEventListener('change', e => store.updateConfig(c => (c.refAutoDynamicWiring = e.target.checked)));
    root.querySelector('#ref_subfolder')?.addEventListener('change', e => store.updateConfig(c => (c.refSubfolder = e.target.value.trim() || 'st_refs')));
    root.querySelector('#ref_default_img')?.addEventListener('change', e => store.updateConfig(c => (c.refDefaultImage = e.target.value.trim())));

    // 点击图片路径框展示全部 ComfyUI input 候选；无缓存时静默拉取并回填
    root.querySelectorAll('#ref_default_img, [data-ref-field="comfyImage"]').forEach(inp =>
        bindDatalistDropdown(inp, {
            getOptions: () => inputImagesCache,
            onNeedLoad: async () => {
                syncClientUrls();
                const list = await imageComfyClient.listInputImages(true);
                inputImagesCache = Array.isArray(list) ? list : [];
                return inputImagesCache;
            },
        })
    );

    root.querySelector('#ref_refresh_list')?.addEventListener('click', async () => {
        syncClientUrls();
        try {
            const list = await imageComfyClient.listInputImages(true);
            inputImagesCache = Array.isArray(list) ? list : [];
            renderRefImagesView(root);
            showToast(t(`获取到 ${inputImagesCache.length} 张 ComfyUI input 参考图`, t.format`Found ${inputImagesCache.length} ComfyUI input reference images`), 'success');
        } catch (err) {
            showToast(t(`拉取列表失败：${err?.message || err}`, t.format`Failed to fetch list: ${err?.message || err}`), 'error');
        }
    });

    const uploadFiles = async fileList => {
        const files = Array.from(fileList || []).filter(f => f.type.startsWith('image/'));
        if (!files.length) return;
        syncClientUrls();
        const sub = store.config.refSubfolder || 'st_refs';
        for (const f of files) {
            try {
                const res = await imageComfyClient.uploadImage(f, { filename: f.name, subfolder: sub, overwrite: true });
                const comfyPath = res.comfyPath || (sub ? `${sub}/${res.name}` : res.name);
                if (!inputImagesCache.includes(comfyPath)) inputImagesCache.unshift(comfyPath);
                const nextPicIdx = (store.config.refImageRules?.length || 0) + 1;
                store.updateConfig(c => {
                    c.refImageRules = [
                        ...(c.refImageRules || []),
                        { enabled: true, label: f.name.replace(/\.[^.]+$/, ''), trigger: `Picture ${nextPicIdx}`, comfyImage: comfyPath, isRegex: false },
                    ];
                });
                showToast(t(`已上传 ${f.name} → ${comfyPath}`, t.format`Uploaded ${f.name} → ${comfyPath}`), 'success');
            } catch (err) {
                showToast(t(`上传 ${f.name} 失败：${err?.message || err}`, t.format`Failed to upload ${f.name}: ${err?.message || err}`), 'error');
            }
        }
    };

    const drop = root.querySelector('#ref_upload_drop');
    const fileInput = root.querySelector('#ref_upload_file');
    drop?.addEventListener('click', () => fileInput?.click());
    fileInput?.addEventListener('change', () => uploadFiles(fileInput.files));
    drop?.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('is-dragover'); });
    drop?.addEventListener('dragleave', () => drop.classList.remove('is-dragover'));
    drop?.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('is-dragover'); uploadFiles(e.dataTransfer?.files); });

    root.querySelector('#ref_add_rule')?.addEventListener('click', () => {
        const nextNum = (store.config.refImageRules?.length || 0) + 1;
        store.updateConfig(c => {
            c.refImageRules = [...(c.refImageRules || []), { enabled: true, label: `角色 ${nextNum}`, trigger: `Picture ${nextNum}`, comfyImage: '', isRegex: false }];
        });
    });

    const listEl = root.querySelector('#ref_rules_list');
    listEl?.addEventListener('change', e => {
        const row = e.target.closest('[data-ref-idx]');
        const field = e.target.dataset.refField;
        if (!row || !field) return;
        const idx = Number(row.dataset.refIdx);
        const val = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
        store.updateConfig(c => { if (c.refImageRules[idx]) c.refImageRules[idx][field] = val; });
    });
    listEl?.addEventListener('click', e => {
        const del = e.target.closest('[data-ref-del]');
        if (del) store.updateConfig(c => c.refImageRules.splice(Number(del.dataset.refDel), 1));
    });

    root.querySelector('#ref_sandbox_in')?.addEventListener('input', e => {
        refSandboxText = e.target.value;
        const out = root.querySelector('#ref_sandbox_out');
        if (!out) return;
        if (!refSandboxText) { out.textContent = t('输入含触发词或 Picture N 的句子，实时查看挂载方案与重映射结果', "Enter a sentence containing a trigger or Picture N to preview image assignment and remapping."); return; }
        const r = resolveMatchedReferenceImages(refSandboxText, store.config.refImageRules || [], { defaultImage: store.config.refDefaultImage || '', remapPictureNumbers: true });
        out.textContent = `${t(`命中图片 (${r.selectedImages.length} 张)：`, t.format`Matched images (${r.selectedImages.length}):`)}\n${r.selectedImages.map((img, i) => `  image_${i} ← ${img}`).join('\n') || t('  （无）', "  (None)")}\n\n${t('重映射后提示词：', 'Remapped prompt:')}\n${r.remappedPromptText}`;
    });
}
