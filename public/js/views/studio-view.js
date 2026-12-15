/**
 * 视图：视觉创作台（Studio）
 * 纯矢量 SVG 图标 · 极简克制排版 · 1280×800 首屏主按钮无遮挡 · 一键联动导演画布与图生视频
 */

import { RESOLUTION_PRESETS, snapToMultipleOf64 } from '../core/workflow-analyzer.js';
import { CUSTOM_MEDIA_PROTOCOL, cloudReferenceSettings, mediaDimensionsLabel, parseCloudMediaUrls } from '../core/cloud-media-inputs.js';
import { computeAspectRatioString } from '../core/cloud-presets.js';
import { t } from '../i18n.js';
import { store } from '../state.js';
import { queueEngine, buildPreviewPrompts, formatQueueStageText } from '../queue-engine.js';
import { escapeHtml, copyTextToClipboard, formatGenerationDuration, readFileAsDataUrl } from '../canvas-utils.js';
import { icon } from '../icons.js';
import { showToast, openLightbox, openCompareModal, renderStageSkeleton, stageAspect } from '../ui-kit.js';
import { bindGenerationStatus, generationState, trackGeneration } from './generation-status.js';

const cloudRefUrlDrafts = new WeakMap();

function getCloudRefUrlDrafts(config) {
    let drafts = cloudRefUrlDrafts.get(config);
    if (!drafts) cloudRefUrlDrafts.set(config, drafts = new Map());
    return drafts;
}

function splitReferenceUrlText(text) {
    return String(text || '').trim().split(/\s+/).filter(Boolean);
}

function referenceUrlSummary(count, inherits, limit) {
    return `${count} / ${limit} ${t("张", "images")} · ${inherits ? t("档案默认", "Profile default") : count ? t("本批覆盖", "Batch override") : t("本批不使用参考图", "No references for this batch")}`;
}

function renderReferenceUrls(text, count, inherits, limit) {
    return `<div class="qin-box">
        <div class="qin-field-bar">
            <label for="st_mupixart_ref_urls">${t("参考图片链接", "Reference image links")}</label>
            <span class="qin-meta-dim" id="st_mupixart_ref_status" role="status">${referenceUrlSummary(count, inherits, limit)}</span>
        </div>
        <textarea class="qin-textarea mono" id="st_mupixart_ref_urls" rows="3" spellcheck="false" aria-describedby="st_mupixart_ref_help" placeholder="${t("每行一个公网图片链接", "One public image URL per line")}">${escapeHtml(text)}</textarea>
        <div class="qin-meta-dim" id="st_mupixart_ref_help">${t(`可粘贴 0–${limit} 个公网 HTTP(S) 图片链接。平台需要直接访问这些链接。`, t.format`Paste 0–${limit} public HTTP(S) image URLs. The provider must be able to access them.`)}</div>
        <div class="qin-btn-group qin-st-ref-url-actions">
            <button type="button" class="qin-btn-xs" id="st_mupixart_ref_none">${t("本批不使用参考图", "No references for this batch")}</button>
            <button type="button" class="qin-btn-xs" id="st_mupixart_ref_default" ${inherits ? 'disabled' : ''}>${t("恢复档案默认", "Restore profile default")}</button>
        </div>
    </div>`;
}

export function renderStudioView(root, ctx) {
    const cfg = store.config;
    const draft = cfg.studioDraft || {};
    const snap = queueEngine.getSnapshot();
    const state = generationState(cfg, snap, store.auth.user?.userId || '');
    const activeJob = state.running || snap.runningTasks.find(task => task.kind === 'image' && task.workspaceId === store.auth.user?.userId);
    const stageItem = store.activeStageItem;
    const sizeDiffers = stageItem?.width > 0 && stageItem?.height > 0 && /^\d+x\d+$/.test(stageItem.requestedSize || '') &&
        stageItem.requestedSize !== `${stageItem.width}x${stageItem.height}`;
    const imageGallery = store.gallery.filter(x => x.mediaType !== 'video').slice(0, 24);
    const preview = buildPreviewPrompts(draft.prompt || '', { pinnedRefImages: draft.pinnedRefImages || [] });

    const presetNames = Object.keys(cfg.presets || {});
    const promptPresetNames = Object.keys(cfg.promptPresets || {});
    const refPool = collectAvailableRefImages(cfg);
    const pinnedSet = new Set(draft.pinnedRefImages || []);
    const activeCloudImg = store.getActiveCloudImageProfile();
    const isComfy = cfg.imageEngine !== 'novelai' && cfg.imageEngine !== 'cloud_api';
    const isCloud = cfg.imageEngine === 'cloud_api';
    const cloudReferences = isCloud ? cloudReferenceSettings(activeCloudImg) : null;
    const customSizing = isCloud && activeCloudImg?.protocol === CUSTOM_MEDIA_PROTOCOL ? activeCloudImg.protocolConfig?.sizing : null;
    const ratios = customSizing?.ratios?.length ? customSizing.ratios : ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'];
    const activeRatio = ratios.includes(activeCloudImg?.aspectRatio) ? activeCloudImg.aspectRatio : computeAspectRatioString(cfg.width, cfg.height, ratios);
    const usesPublicReferences = cloudReferences?.images === 'url';
    const acceptsLocalReferences = isCloud && (!cloudReferences || cloudReferences.images === 'data_url');
    const maxReferences = cloudReferences?.maxImages ?? 4;
    const refUrlDrafts = getCloudRefUrlDrafts(cfg);
    const inheritsRefUrls = usesPublicReferences && !refUrlDrafts.has(activeCloudImg.id);
    const referenceUrlText = usesPublicReferences ? refUrlDrafts.get(activeCloudImg.id) ?? activeCloudImg.referenceUrlsText ?? '' : '';
    const referenceUrlCount = splitReferenceUrlText(referenceUrlText).length;

    root.innerHTML = `
        <div class="qin-studio-grid">
            <!-- 左侧作业面板 -->
            <section class="qin-panel qin-studio-controls">
                <div class="qin-panel-head is-nowrap">
                    <div style="min-width:0;flex:1;">
                        <h2>${t("生成", "Generate")}</h2>
                        <span class="qin-meta-dim">${t("Ctrl+Enter 生成", "Ctrl+Enter to generate")}</span>
                    </div>
                    <div class="qin-seg-ctrl" id="st_engine_seg" style="flex-shrink:0;">
                        <button type="button" class="${isComfy ? 'is-active' : ''}" data-eng="comfyui">ComfyUI</button>
                        <button type="button" class="${cfg.imageEngine === 'novelai' ? 'is-active' : ''}" data-eng="novelai">NovelAI</button>
                        <button type="button" class="${isCloud ? 'is-active' : ''}" data-eng="cloud_api">${t("云端中转", "Cloud")}</button>
                    </div>
                </div>

                ${
                    isCloud
                        ? `<div class="qin-box" style="margin-top:0;">
                            <div class="qin-field-bar" style="margin-bottom:6px;">
                                <span>${icon('cloud', 13)} ${t("当前云端生图档案", "Current cloud image profile")}</span>
                                <button type="button" class="qin-btn-xs" id="st_go_cloud_cfg">${t("配置中转与模板", "Configure providers and templates")} ${icon('arrowRight', 12)}</button>
                            </div>
                            <select class="qin-select" id="st_cloud_img_sel">
                                ${(cfg.cloud?.imageProfiles || [])
                                    .map(p => `<option value="${escapeHtml(p.id)}" ${p.id === activeCloudImg?.id ? 'selected' : ''}>${escapeHtml(p.name)} · ${escapeHtml(p.model || t("未填模型", "No model set"))}</option>`)
                                    .join('')}
                            </select>
                            ${!activeCloudImg?.apiKey ? `<div class="qin-meta-dim" style="margin-top:5px;">${t("提示：当前档案尚未填写 API Key，请点上方「配置中转与模板」。", "The current profile has no API key. Open Configure providers and templates above.")}</div>` : ''}
                        </div>`
                        : `<!-- 预设快切条 -->
                        <div class="qin-two-col">
                            <label class="qin-field">
                                <span>${t("工作流预设", "Workflow preset")}</span>
                                <select class="qin-select" id="st_quick_preset">
                                    <option value="">${cfg.workflowSourceLabel ? t(`当前：${escapeHtml(cfg.workflowSourceLabel)}`, t.format`Current: ${escapeHtml(cfg.workflowSourceLabel)}`) : t("未载入工作流", "No workflow loaded")}</option>
                                    ${presetNames
                                        .map(
                                            name =>
                                                `<option value="${escapeHtml(name)}" ${cfg.activePreset === name ? 'selected' : ''}>${escapeHtml(name)}</option>`,
                                        )
                                        .join('')}
                                </select>
                            </label>
                            <label class="qin-field">
                                <span>${t("固定提示词套装", "Prompt preset")}</span>
                                <select class="qin-select" id="st_quick_prompt_preset">
                                    <option value="">${t("沿用当前固定词", "Keep current fixed prompts")}</option>
                                    ${promptPresetNames
                                        .map(
                                            name =>
                                                `<option value="${escapeHtml(name)}" ${cfg.activePromptPreset === name ? 'selected' : ''}>${escapeHtml(name)}</option>`,
                                        )
                                        .join('')}
                                </select>
                            </label>
                        </div>`
                }

                ${
                    isComfy && !cfg.workflowApiPrompt
                        ? `<div class="qin-banner is-warn">
                            <span>${icon('alert', 14)} ${t("尚未捕获 ComfyUI 生图工作流，可前往捕获或切换 NovelAI / 云端中转。", "No ComfyUI image workflow captured. Capture one or switch to NovelAI or Cloud.")}</span>
                            <button type="button" class="qin-btn-xs" id="st_go_workflow">${t("去配置", "Configure")} ${icon('arrowRight', 12)}</button>
                        </div>`
                        : ''
                }

                <!-- 主提示词输入 -->
                <div class="qin-field" style="margin-top:10px;">
                    <div class="qin-field-bar">
                        <span>${t("正向提示词（保留换行与 BREAK）", "Positive prompt (preserve newlines and BREAK)")}</span>
                        <div class="qin-btn-group" style="flex-wrap:nowrap;">
                            <button type="button" class="qin-btn-xs" id="st_expand_prompt">${icon('expand', 12)} ${t("放大", "Expand")}</button>
                            <button type="button" class="qin-btn-xs" id="st_clear_prompt">${t("清空", "Clear")}</button>
                        </div>
                    </div>
                    <textarea id="st_main_prompt" class="qin-textarea qin-prompt-box" rows="4" placeholder="${t("描述画面，或输入标签…", "Describe the scene or enter tags…")}">${escapeHtml(draft.prompt || '')}</textarea>
                </div>

                <!-- 实时合并预览 -->
                <details class="qin-preview-collapse">
                    <summary>
                        <span>${t(`合并预览（替换 ${preview.appliedReplacementCount} · 参考图`, t.format`Merged preview (${preview.appliedReplacementCount} replacements · References`)} <span id="st_preview_reference_count">${usesPublicReferences ? referenceUrlCount : acceptsLocalReferences ? store.cloudRefImages.length : isComfy ? preview.selectedImages.length : 0}</span>${t("）", ")")}</span>
                        <span class="qin-preview-copy-btns">
                            <button type="button" class="qin-btn-xs" id="st_copy_full_pos">${icon('copy', 11)} ${t("正面", "Positive")}</button>
                            <button type="button" class="qin-btn-xs" id="st_copy_full_neg">${icon('copy', 11)} ${t("负面", "Negative")}</button>
                        </span>
                    </summary>
                    <div class="qin-preview-body">
                        <div class="qin-preview-label">${t("最终正面（", "Final positive (")}${escapeHtml(preview.positiveSummary || t("合并后", "Merged"))}${t("）", ")")}</div>
                        <pre class="qin-prompt-pre" id="st_preview_pos">${escapeHtml(preview.finalPositive || t("（空）", "(Empty)"))}</pre>
                        <div class="qin-preview-label" style="margin-top:8px;">${t("最终负面（", "Final negative (")}${escapeHtml(preview.negativeSummary || t("合并后", "Merged"))}${t("）", ")")}</div>
                        <pre class="qin-prompt-pre is-neg" id="st_preview_neg">${escapeHtml(preview.finalNegative || t("（无负面提示词）", "(No negative prompt)"))}</pre>
                    </div>
                </details>

                <!-- 分辨率控制 -->
                ${customSizing?.mode === 'none' ? '' : customSizing && ['ratio', 'resolution'].includes(customSizing.mode) ? `<div class="qin-box qin-two-col">
                    ${customSizing.mode === 'ratio' || customSizing.ratios?.length ? `<label class="qin-field">
                        <span>${t("画幅比例", "Aspect ratio")}</span>
                        <select class="qin-select" id="st_cloud_aspect_ratio">
                            ${ratios.map(ratio => `<option value="${escapeHtml(ratio)}" ${ratio === activeRatio ? 'selected' : ''}>${escapeHtml(ratio)}</option>`).join('')}
                        </select>
                    </label>` : ''}
                    ${customSizing.resolutions?.length ? `<label class="qin-field">
                        <span>${t("清晰度", "Quality")}</span>
                        <select class="qin-select" id="st_cloud_image_resolution">
                            ${customSizing.resolutions.map(resolution => `<option value="${escapeHtml(resolution)}" ${resolution === (activeCloudImg.resolution || customSizing.defaultResolution) ? 'selected' : ''}>${escapeHtml(resolution)}</option>`).join('')}
                        </select>
                    </label>` : ''}
                </div>` : `<div class="qin-box">
                    <div class="qin-field-bar">
                        <span>${t("出图分辨率", "Output resolution")}</span>
                        <label class="qin-check-mini">
                            <input type="checkbox" id="st_align64" ${cfg.align64 !== false ? 'checked' : ''} />
                            <span>${t("64 倍数对齐", "Align to multiples of 64")}</span>
                        </label>
                    </div>
                    <div class="qin-size-row">
                        <select class="qin-select" id="st_size_preset">
                            <option value="">${t("常用画幅比例...", "Common aspect ratios...")}</option>
                            ${Object.entries(RESOLUTION_PRESETS)
                                .map(
                                    ([k, p]) =>
                                        `<option value="${k}" ${Number(cfg.width) === p.width && Number(cfg.height) === p.height ? 'selected' : ''}>${escapeHtml(p.label)}</option>`,
                                )
                                .join('')}
                        </select>
                        <div class="qin-dim-inputs">
                            <input type="number" class="qin-input mono" id="st_width" value="${cfg.width || 832}" step="64" min="64" max="4096" />
                            <button type="button" class="qin-icon-btn" id="st_swap_dim" title="${t("横竖屏互换", "Swap width and height")}">${icon('swap', 14)}</button>
                            <input type="number" class="qin-input mono" id="st_height" value="${cfg.height || 1216}" step="64" min="64" max="4096" />
                        </div>
                    </div>
                </div>`}

                <!-- 角色参考图快速绑定 -->
                ${
                    usesPublicReferences
                        ? renderReferenceUrls(referenceUrlText, referenceUrlCount, inheritsRefUrls, maxReferences)
                        : acceptsLocalReferences && maxReferences > 0
                        ? `<div class="qin-box">
                            <div class="qin-field-bar">
                                <span>${t(`云端参考图片（最多 ${maxReferences} 张）`, t.format`Cloud reference images (up to ${maxReferences})`)}</span>
                                <div class="qin-btn-group">
                                    <button type="button" class="qin-btn-xs" id="st_cloud_add_ref">${icon('upload', 11)} ${t("添加参考图", "Add reference image")}</button>
                                    ${store.cloudRefImages.length > 0 ? `<button type="button" class="qin-btn-xs is-danger" id="st_cloud_clear_ref">${t("清空", "Clear")}</button>` : ''}
                                    <input type="file" id="st_cloud_ref_file" accept="image/*" multiple hidden />
                                </div>
                            </div>
                            ${
                                store.cloudRefImages.length > 0
                                    ? `<div class="qin-mini-strip" style="margin-top:8px;" id="st_cloud_ref_strip">
                                        ${store.cloudRefImages
                                            .map(
                                                (img, idx) => `
                                            <button type="button" class="qin-film-item is-sm" data-del-cref="${idx}" title="${t(`点击移除参考图 #${idx + 1}`, t.format`Remove reference image #${idx + 1}`)}">
                                                <img src="${escapeHtml(img.dataUrl)}" alt="ref" />
                                                <span class="qin-film-badge">#${idx + 1} ×</span>
                                            </button>
                                        `,
                                            )
                                            .join('')}
                                    </div>`
                                    : `<div class="qin-meta-dim" style="margin-top:4px;">${t("添加图片后，生成任务会随提示词一起提交。", "Images are submitted with the prompt.")}</div>`
                            }
                        </div>`
                        : isComfy
                          ? `<div class="qin-box">
                            <div class="qin-field-bar">
                                <span>${t("角色参考图快速绑定（Picture 1~N）", "Quick character references (Picture 1–N)")}</span>
                                <button type="button" class="qin-btn-xs" id="st_go_refs">${t("管理", "Manage")} ${icon('arrowRight', 12)}</button>
                            </div>
                            ${
                                refPool.length > 0
                                    ? `<div class="qin-chip-wrap" id="st_ref_chips">
                                        ${refPool
                                            .map(
                                                r => `
                                            <button type="button" class="qin-chip ${pinnedSet.has(r.path) ? 'is-selected' : ''}" data-ref-path="${escapeHtml(r.path)}" title="${escapeHtml(r.path)}">
                                                ${pinnedSet.has(r.path) ? icon('check', 11) : icon('plus', 11)} ${escapeHtml(r.label)}
                                            </button>
                                        `,
                                            )
                                            .join('')}
                                    </div>`
                                    : `<div class="qin-meta-dim" style="margin-top:4px;">${t("暂未配置参考图规则，可在「角色参考图」页上传并绑定。", "No reference rules configured. You can upload and bind them in Character References.")}</div>`
                            }
                        </div>`
                          : ''
                }

                <!-- 连抽、种子与生成主操作 -->
                <div class="qin-gen-footer">
                    <div class="qin-gen-opts">
                        <div class="qin-batch-group">
                            <span class="qin-meta-dim">${t("连抽", "Batch")}</span>
                            ${[1, 2, 4, 8]
                                .map(
                                    n =>
                                        `<button type="button" class="qin-pill-btn ${(Number(draft.batchCount) || 1) === n ? 'is-active' : ''}" data-batch="${n}">×${n}</button>`,
                                )
                                .join('')}
                        </div>
                        <div class="qin-seed-ctrl">
                            <label class="qin-check-mini" title="${t("锁定种子：每次都用右边这个种子，方便只改提示词对比", "Reuse the same seed to compare prompt changes")}">
                                <input type="checkbox" id="st_lock_seed" ${draft.lockSeed ? 'checked' : ''} />
                                <span>${t("锁定种子", "Lock seed")}</span>
                            </label>
                            <input type="number" class="qin-input mono qin-seed-input" id="st_seed_val" value="${cfg.fixedSeed ?? 42}" />
                        </div>
                    </div>

                    <div id="st_generation_status" aria-live="polite" hidden></div>
                    <div class="qin-gen-actions">
                        <button type="button" class="qin-btn qin-btn-primary qin-btn-lg" id="st_generate_btn">
                            ${icon('play', 13)}
                            <span>${t("生成", "Generate")}${(Number(draft.batchCount) || 1) > 1 ? t(` (${draft.batchCount} 张)`, t.format` (${draft.batchCount} images)`) : ''}</span>
                            <kbd>Ctrl+↵</kbd>
                        </button>
                        <button type="button" class="qin-btn qin-btn-lg" id="st_open_inspector" title="${t("拖入 PNG 或 JSON 透视并载入", "Drop a PNG or JSON to inspect and load")}">${icon('scan', 15)} ${t("透视镜", "Inspector")}</button>
                    </div>
                </div>
            </section>

            <!-- 右侧成品监视舞台 -->
            <section class="qin-panel qin-studio-stage">
                <div class="qin-panel-head is-nowrap">
                    <div class="qin-stage-title-wrap">
                        <h2>${t("预览", "Preview")}</h2>
                        ${
                            stageItem
                                ? `<span class="qin-badge is-accent">${escapeHtml(stageItem.engine)}</span>
                                   <span class="qin-meta-dim mono">${[mediaDimensionsLabel(stageItem), stageItem.seed ?? ''].filter(value => value !== '').join(' · ')}</span>
                                   <span class="qin-generation-time">${formatGenerationDuration(stageItem.durationMs)}</span>
                                   ${sizeDiffers ? `<span class="qin-badge" title="${t("成品使用中转返回的原始像素尺寸", "The output uses the provider's original pixel dimensions")}">${t("请求", "Requested")} ${escapeHtml(stageItem.requestedSize.replace('x', '×'))}</span>` : ''}`
                                : `<span class="qin-meta-dim">${t("等待出图", "Waiting for generation")}</span>`
                        }
                    </div>
                    <div class="qin-btn-group">
                        ${
                            stageItem && store.prevStageItem
                                ? `<button type="button" class="qin-btn-xs qin-btn-accent" id="st_compare_btn">${icon('compare', 12)} ${t("卷帘对比", "Compare")}</button>`
                                : ''
                        }
                        ${stageItem ? `<button type="button" class="qin-btn-xs" id="st_lightbox_btn">${icon('expand', 12)} ${t("大图检视", "View full size")}</button>` : ''}
                    </div>
                </div>

                ${
                    activeJob
                        ? `<div class="qin-live-progress" data-live-task="${escapeHtml(activeJob.id)}">
                            <div class="qin-live-progress-top">
                                <span>${icon('zap', 13)} <span data-live-stage>${escapeHtml(formatQueueStageText(activeJob))}</span></span>
                                <div class="qin-btn-group">
                                    <strong class="mono" data-live-percent>${activeJob.progress}%</strong>
                                    <button type="button" class="qin-btn-xs is-danger" id="st_stop_active">${icon('square', 11)} ${t("停止", "Stop")}</button>
                                </div>
                            </div>
                            <div class="qin-progress-track"><div class="qin-progress-fill" style="width:${Math.max(4, activeJob.progress)}%"></div></div>
                        </div>`
                        : ''
                }

                <div class="qin-stage-canvas ${activeJob ? 'is-rendering' : ''}" id="st_stage_canvas" ${activeJob ? 'aria-busy="true"' : ''}>
                    ${
                        stageItem
                            ? `<img src="${escapeHtml(stageItem.url)}" alt="stage result" class="qin-stage-img" id="st_stage_img" />`
                            : activeJob
                            ? renderStageSkeleton(activeJob, stageAspect(activeJob, [cfg.width, cfg.height]))
                            : `<div class="qin-stage-empty">
                                <div class="qin-stage-empty-orb">${icon('aperture', 20)}</div>
                                <h3>${t("还没有图片", "No images yet")}</h3>
                                <p>${t("写好提示词点「生成」，或用「透视镜」读取工作流 JSON / PNG 直接载入。", "Enter a prompt and click Generate, or use the Inspector to load a workflow JSON or PNG.")}</p>
                                <div class="qin-btn-group" style="margin-top:16px;justify-content:center;">
                                    <button type="button" class="qin-btn" id="st_empty_go_wf">${icon('workflow', 14)} ${t("导入工作流", "Import workflow")}</button>
                                    <button type="button" class="qin-btn" id="st_empty_go_dir">${icon('crosshair', 14)} ${t("局部精修", "Retouch")}</button>
                                </div>
                            </div>`
                    }
                </div>

                ${
                    stageItem
                        ? `<div class="qin-stage-actions">
                            <button type="button" class="qin-btn qin-btn-primary" id="st_act_to_director">${icon('crosshair', 14)} ${t("送去局部精修", "Send to Retouch")}</button>
                            <button type="button" class="qin-btn qin-btn-soft" id="st_act_to_video">${icon('film', 14)} ${t("转图生视频", "Create video")}</button>
                            <button type="button" class="qin-btn" id="st_act_remix">${icon('refresh', 14)} ${t("复刻种子", "Remix seed")}</button>
                            <button type="button" class="qin-btn" id="st_act_fav">${icon('star', 14)} ${stageItem.favorite ? t("已收藏", "Favorited") : t("收藏", "Favorite")}</button>
                            ${isComfy ? `<button type="button" class="qin-btn" id="st_act_ref">${icon('users', 14)} ${t("设为参考图", "Set as reference")}</button>` : ''}
                            <a class="qin-btn" href="${escapeHtml(stageItem.url)}" download="${escapeHtml(stageItem.filename || 'qin_image.png')}">${icon('download', 14)} ${t("下载", "Download")}</a>
                        </div>`
                        : ''
                }

                <div class="qin-filmstrip-wrap">
                    <div class="qin-filmstrip-head">
                        <span>${t(`近期成图胶片带（${imageGallery.length}）`, t.format`Recent images (${imageGallery.length})`)}</span>
                        <button type="button" class="qin-btn-xs" id="st_open_gallery">${t("全部图库", "Full gallery")} ${icon('arrowRight', 12)}</button>
                    </div>
                    <div class="qin-filmstrip" id="st_filmstrip">
                        ${
                            imageGallery.length > 0
                                ? imageGallery
                                      .map(
                                          item => `
                                    <button type="button" class="qin-film-item ${stageItem?.id === item.id ? 'is-active' : ''}" data-film-id="${escapeHtml(item.id)}" title="${escapeHtml(`${formatGenerationDuration(item.durationMs)} · ${(item.prompt || '').slice(0, 80)}`)}">
                                        <img src="${escapeHtml(item.url)}" loading="lazy" alt="thumb" />
                                        ${item.favorite ? '<span class="qin-film-star">★</span>' : ''}
                                    </button>
                                `,
                                      )
                                      .join('')
                                : `<div class="qin-meta-dim" style="padding:8px 2px;">${t("生成后的作品将自动落盘并展示于此", "Generated works will be saved and shown here")}</div>`
                        }
                    </div>
                </div>
            </section>
        </div>
    `;

    bindGenerationStatus(root, ctx, cfg, state, Boolean(stageItem));
    root.querySelector('#st_engine_seg')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-eng]');
        if (!btn) return;
        store.updateConfig(c => (c.imageEngine = btn.dataset.eng), { immediate: true });
    });

    root.querySelector('#st_cloud_img_sel')?.addEventListener('change', e => {
        store.updateConfig(c => (c.cloud.activeImageProfileId = e.target.value), { immediate: true });
    });
    root.querySelector('#st_go_cloud_cfg')?.addEventListener('click', () => ctx.navigateEnginesTab('cloud'));

    const refUrlsInput = root.querySelector('#st_mupixart_ref_urls');
    if (refUrlsInput) {
        const status = root.querySelector('#st_mupixart_ref_status');
        const defaultButton = root.querySelector('#st_mupixart_ref_default');
        const previewCount = root.querySelector('#st_preview_reference_count');
        const updateRefUrls = inherits => {
            if (inherits) {
                refUrlDrafts.delete(activeCloudImg.id);
                refUrlsInput.value = activeCloudImg.referenceUrlsText ?? '';
            } else {
                refUrlDrafts.set(activeCloudImg.id, refUrlsInput.value);
            }
            const count = splitReferenceUrlText(refUrlsInput.value).length;
            status.textContent = referenceUrlSummary(count, inherits, maxReferences);
            refUrlsInput.removeAttribute('aria-invalid');
            if (previewCount) previewCount.textContent = String(count);
            defaultButton.disabled = inherits;
        };
        refUrlsInput.addEventListener('input', () => updateRefUrls(false));
        refUrlsInput.addEventListener('keydown', e => {
            if (!e.isComposing && (e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                triggerGenerate();
            }
        });
        root.querySelector('#st_mupixart_ref_none').addEventListener('click', () => {
            refUrlsInput.value = '';
            updateRefUrls(false);
        });
        defaultButton.addEventListener('click', () => updateRefUrls(true));
    }

    const crefFile = root.querySelector('#st_cloud_ref_file');
    root.querySelector('#st_cloud_add_ref')?.addEventListener('click', () => crefFile?.click());
    crefFile?.addEventListener('change', async () => {
        const files = Array.from(crefFile.files || []).slice(0, maxReferences);
        for (const f of files) {
            try {
                const dataUrl = await readFileAsDataUrl(f);
                store.cloudRefImages.push({ name: f.name, dataUrl });
            } catch {
                // ignore
            }
        }
        store.cloudRefImages = store.cloudRefImages.slice(-maxReferences);
        store.emit('stage');
    });
    root.querySelector('#st_cloud_clear_ref')?.addEventListener('click', () => {
        store.cloudRefImages = [];
        store.emit('stage');
    });
    root.querySelector('#st_cloud_ref_strip')?.addEventListener('click', e => {
        const b = e.target.closest('[data-del-cref]');
        if (!b) return;
        store.cloudRefImages.splice(Number(b.dataset.delCref), 1);
        store.emit('stage');
    });

    root.querySelector('#st_quick_preset')?.addEventListener('change', e => {
        if (e.target.value) ctx.applyWorkflowPreset(e.target.value);
    });
    root.querySelector('#st_quick_prompt_preset')?.addEventListener('change', e => {
        if (e.target.value) ctx.applyPromptPreset(e.target.value);
    });

    const promptEl = root.querySelector('#st_main_prompt');
    const updatePreviewLive = () => {
        const live = buildPreviewPrompts(promptEl.value, { pinnedRefImages: store.config.studioDraft?.pinnedRefImages || [] });
        const posEl = root.querySelector('#st_preview_pos');
        const negEl = root.querySelector('#st_preview_neg');
        if (posEl) posEl.textContent = live.finalPositive || t("（空）", "(Empty)");
        if (negEl) negEl.textContent = live.finalNegative || t("（无负面提示词）", "(No negative prompt)");
    };

    promptEl?.addEventListener('input', () => {
        store.config.studioDraft.prompt = promptEl.value;
        store.scheduleSave(false);
        updatePreviewLive();
    });
    promptEl?.addEventListener('keydown', e => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault();
            triggerGenerate();
        }
    });

    root.querySelector('#st_expand_prompt')?.addEventListener('click', () => promptEl?.classList.toggle('is-expanded'));
    root.querySelector('#st_clear_prompt')?.addEventListener('click', () => {
        promptEl.value = '';
        store.updateConfig(c => (c.studioDraft.prompt = ''));
    });

    root.querySelector('#st_copy_full_pos')?.addEventListener('click', async e => {
        e.preventDefault();
        e.stopPropagation();
        const live = buildPreviewPrompts(promptEl.value, { pinnedRefImages: store.config.studioDraft?.pinnedRefImages || [] });
        const ok = await copyTextToClipboard(live.finalPositive);
        showToast(ok ? t("已复制完整合并正面提示词", "Copied the full merged positive prompt") : t("当前正面为空", "The positive prompt is empty"), ok ? 'success' : 'warn');
    });
    root.querySelector('#st_copy_full_neg')?.addEventListener('click', async e => {
        e.preventDefault();
        e.stopPropagation();
        const live = buildPreviewPrompts(promptEl.value, { pinnedRefImages: store.config.studioDraft?.pinnedRefImages || [] });
        const ok = await copyTextToClipboard(live.finalNegative);
        showToast(ok ? t("已复制完整合并负面提示词", "Copied the full merged negative prompt") : t("当前负面为空", "The negative prompt is empty"), ok ? 'success' : 'warn');
    });

    root.querySelector('#st_align64')?.addEventListener('change', e => {
        store.updateConfig(c => {
            c.align64 = e.target.checked;
            if (c.align64) {
                c.width = snapToMultipleOf64(c.width, 832);
                c.height = snapToMultipleOf64(c.height, 1216);
            }
        });
    });
    root.querySelector('#st_cloud_aspect_ratio')?.addEventListener('change', event => {
        store.updateConfig(c => {
            const profile = c.cloud.imageProfiles.find(item => item.id === activeCloudImg.id);
            if (profile) profile.aspectRatio = event.target.value;
        }, { immediate: true });
    });
    root.querySelector('#st_cloud_image_resolution')?.addEventListener('change', event => {
        store.updateConfig(c => {
            const profile = c.cloud.imageProfiles.find(item => item.id === activeCloudImg.id);
            if (profile) profile.resolution = event.target.value;
        }, { immediate: true });
    });
    root.querySelector('#st_size_preset')?.addEventListener('change', e => {
        const preset = RESOLUTION_PRESETS[e.target.value];
        if (preset) store.updateConfig(c => { c.width = preset.width; c.height = preset.height; });
    });
    // 点生成会先让数字框失焦。原地校正数值，避免整页重画吞掉随后触发的点击。
    for (const [field, fallback] of [['width', 832], ['height', 1216]]) {
        root.querySelector('#st_' + field)?.addEventListener('change', ({ target }) => {
            const value = Number(target.value) || fallback;
            cfg[field] = cfg.align64 !== false ? snapToMultipleOf64(value, fallback) : Math.max(64, Math.min(4096, Math.round(value)));
            target.value = cfg[field];
            const preset = root.querySelector('#st_size_preset');
            preset.value = Object.keys(RESOLUTION_PRESETS).find(key => RESOLUTION_PRESETS[key].width === cfg.width && RESOLUTION_PRESETS[key].height === cfg.height) || '';
            store.scheduleSave(false);
        });
    }
    root.querySelector('#st_swap_dim')?.addEventListener('click', () => {
        store.updateConfig(c => { const t = c.width; c.width = c.height; c.height = t; });
    });

    root.querySelector('#st_ref_chips')?.addEventListener('click', e => {
        const chip = e.target.closest('[data-ref-path]');
        if (!chip) return;
        const p = chip.dataset.refPath;
        store.updateConfig(c => {
            const arr = Array.isArray(c.studioDraft.pinnedRefImages) ? [...c.studioDraft.pinnedRefImages] : [];
            const idx = arr.indexOf(p);
            if (idx >= 0) arr.splice(idx, 1);
            else arr.push(p);
            c.studioDraft.pinnedRefImages = arr;
        });
    });

    root.querySelectorAll('[data-batch]').forEach(btn => {
        btn.addEventListener('click', () => store.updateConfig(c => (c.studioDraft.batchCount = Number(btn.dataset.batch) || 1)));
    });
    root.querySelector('#st_lock_seed')?.addEventListener('change', e => store.updateConfig(c => (c.studioDraft.lockSeed = e.target.checked)));
    root.querySelector('#st_seed_val')?.addEventListener('change', ({ target }) => {
        cfg.fixedSeed = Number(target.value) || 42;
        target.value = cfg.fixedSeed;
        store.scheduleSave(false);
    });

    const triggerGenerate = () => {
        const p = promptEl?.value || '';
        const c = store.config;
        const cloudProfile = c.imageEngine === 'cloud_api' ? store.getActiveCloudImageProfile() : null;
        let cloudRefUrls;
        if (usesPublicReferences) {
            try {
                const input = getCloudRefUrlDrafts(c).get(cloudProfile.id) ?? cloudProfile.referenceUrlsText;
                cloudRefUrls = parseCloudMediaUrls(input, maxReferences);
            } catch (err) {
                refUrlsInput?.setAttribute('aria-invalid', 'true');
                refUrlsInput?.focus();
                trackGeneration(c, [], err.message);
                bindGenerationStatus(root, ctx, c, generationState(c, queueEngine.getSnapshot(), store.auth.user?.userId || ''), Boolean(stageItem));
                return;
            }
        }
        const tasks = queueEngine.enqueueImage({
            prompt: p,
            batchCount: Number(c.studioDraft?.batchCount) || 1,
            lockSeed: Boolean(c.studioDraft?.lockSeed),
            fixedSeed: Number(c.fixedSeed) || 42,
            aspectRatio: root.querySelector('#st_cloud_aspect_ratio')?.value || '',
            pinnedRefImages: c.studioDraft?.pinnedRefImages || [],
            cloudRefDataUrls: acceptsLocalReferences ? store.cloudRefImages.slice(0, maxReferences).map(x => x.dataUrl) : [],
            ...(cloudRefUrls ? { cloudRefUrls } : {}),
            sourceTag: 'studio',
        });
        trackGeneration(c, tasks);
    };

    root.querySelector('#st_generate_btn')?.addEventListener('click', triggerGenerate);
    root.querySelector('#st_open_inspector')?.addEventListener('click', () => ctx.openInspector());
    root.querySelector('#st_go_workflow')?.addEventListener('click', () => ctx.navigate('workflow'));
    root.querySelector('#st_go_refs')?.addEventListener('click', () => ctx.navigate('refimages'));
    root.querySelector('#st_empty_go_wf')?.addEventListener('click', () => ctx.navigate('workflow'));
    root.querySelector('#st_empty_go_dir')?.addEventListener('click', () => ctx.navigate('director'));
    root.querySelector('#st_open_gallery')?.addEventListener('click', () => ctx.navigate('gallery'));

    root.querySelector('#st_stop_active')?.addEventListener('click', () => {
        if (activeJob) {
            queueEngine.cancelTask(activeJob.id);
            showToast(t("已发送中断指令并释放显存", "Interrupt sent and VRAM released"), 'warn');
        }
    });
    root.querySelector('#st_compare_btn')?.addEventListener('click', () => openCompareModal(store.prevStageItem, store.activeStageItem));

    const openStageLightbox = () => {
        if (!stageItem) return;
        openLightbox(stageItem, {
            onSendToDirector: item => ctx.sendItemToDirector(item),
            onSendToVideo: item => ctx.sendItemToVideo(item),
            onRemix: item => ctx.remixItem(item),
            onSetRef: item => ctx.uploadGalleryItemAsRef(item),
        });
    };
    root.querySelector('#st_lightbox_btn')?.addEventListener('click', openStageLightbox);
    root.querySelector('#st_stage_img')?.addEventListener('click', openStageLightbox);

    root.querySelector('#st_act_to_director')?.addEventListener('click', () => stageItem && ctx.sendItemToDirector(stageItem));
    root.querySelector('#st_act_to_video')?.addEventListener('click', () => stageItem && ctx.sendItemToVideo(stageItem));
    root.querySelector('#st_act_remix')?.addEventListener('click', () => stageItem && ctx.remixItem(stageItem));
    root.querySelector('#st_act_fav')?.addEventListener('click', () => stageItem && ctx.toggleFavorite(stageItem));
    root.querySelector('#st_act_ref')?.addEventListener('click', () => stageItem && ctx.uploadGalleryItemAsRef(stageItem));

    root.querySelector('#st_filmstrip')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-film-id]');
        if (!btn) return;
        const found = store.gallery.find(x => x.id === btn.dataset.filmId);
        if (found) {
            if (store.activeStageItem && store.activeStageItem.id !== found.id) store.prevStageItem = store.activeStageItem;
            store.activeStageItem = found;
            store.emit('stage');
        }
    });
}

function collectAvailableRefImages(cfg) {
    const map = new Map();
    if (cfg.refDefaultImage) {
        map.set(cfg.refDefaultImage, { label: `${t("默认图", "Default image")} (${cfg.refDefaultImage.split(/[\\/]/).pop()})`, path: cfg.refDefaultImage });
    }
    for (const r of cfg.refImageRules || []) {
        if (r?.comfyImage && !map.has(r.comfyImage)) {
            map.set(r.comfyImage, { label: r.label || r.trigger || r.comfyImage.split(/[\\/]/).pop(), path: r.comfyImage });
        }
    }
    return Array.from(map.values());
}
