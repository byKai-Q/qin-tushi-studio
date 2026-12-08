/**
 * 视图：视觉创作台（Studio）
 * 纯矢量 SVG 图标 · 极简克制排版 · 1280×800 首屏主按钮无遮挡 · 一键联动导演画布与图生视频
 */

import { RESOLUTION_PRESETS, snapToMultipleOf64 } from '../core/workflow-analyzer.js';
import { CUSTOM_MEDIA_PROTOCOL, cloudReferenceSettings, mediaDimensionsLabel, parseCloudMediaUrls } from '../core/cloud-media-inputs.js';
import { computeAspectRatioString } from '../core/cloud-presets.js';
import { store } from '../state.js';
import { queueEngine, buildPreviewPrompts } from '../queue-engine.js';
import { escapeHtml, copyTextToClipboard, formatGenerationDuration, readFileAsDataUrl } from '../canvas-utils.js';
import { icon } from '../icons.js';
import { showToast, openLightbox, openCompareModal, renderStageSkeleton, stageAspect } from '../ui-kit.js';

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
    return `${count} / ${limit} 张 · ${inherits ? '档案默认' : count ? '本批覆盖' : '本批不使用参考图'}`;
}

function renderReferenceUrls(text, count, inherits, limit) {
    return `<div class="qin-box">
        <div class="qin-field-bar">
            <label for="st_mupixart_ref_urls">参考图片链接</label>
            <span class="qin-meta-dim" id="st_mupixart_ref_status" role="status">${referenceUrlSummary(count, inherits, limit)}</span>
        </div>
        <textarea class="qin-textarea mono" id="st_mupixart_ref_urls" rows="3" spellcheck="false" aria-describedby="st_mupixart_ref_help" placeholder="每行一个公网图片链接">${escapeHtml(text)}</textarea>
        <div class="qin-meta-dim" id="st_mupixart_ref_help">可粘贴 0–${limit} 个公网 HTTP(S) 图片链接。平台需要直接访问这些链接。</div>
        <div class="qin-btn-group qin-st-ref-url-actions">
            <button type="button" class="qin-btn-xs" id="st_mupixart_ref_none">本批不使用参考图</button>
            <button type="button" class="qin-btn-xs" id="st_mupixart_ref_default" ${inherits ? 'disabled' : ''}>恢复档案默认</button>
        </div>
    </div>`;
}

export function renderStudioView(root, ctx) {
    const cfg = store.config;
    const draft = cfg.studioDraft || {};
    const snap = queueEngine.getSnapshot();
    const activeJob = snap.runningTasks.find(task => task.kind === 'image');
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
                        <h2>生成</h2>
                        <span class="qin-meta-dim">Ctrl+Enter 生成</span>
                    </div>
                    <div class="qin-seg-ctrl" id="st_engine_seg" style="flex-shrink:0;">
                        <button type="button" class="${isComfy ? 'is-active' : ''}" data-eng="comfyui">ComfyUI</button>
                        <button type="button" class="${cfg.imageEngine === 'novelai' ? 'is-active' : ''}" data-eng="novelai">NovelAI</button>
                        <button type="button" class="${isCloud ? 'is-active' : ''}" data-eng="cloud_api">云端中转</button>
                    </div>
                </div>

                ${
                    isCloud
                        ? `<div class="qin-box" style="margin-top:0;">
                            <div class="qin-field-bar" style="margin-bottom:6px;">
                                <span>${icon('cloud', 13)} 当前云端生图档案</span>
                                <button type="button" class="qin-btn-xs" id="st_go_cloud_cfg">配置中转与模板 ${icon('arrowRight', 12)}</button>
                            </div>
                            <select class="qin-select" id="st_cloud_img_sel">
                                ${(cfg.cloud?.imageProfiles || [])
                                    .map(p => `<option value="${escapeHtml(p.id)}" ${p.id === activeCloudImg?.id ? 'selected' : ''}>${escapeHtml(p.name)} · ${escapeHtml(p.model || '未填模型')}</option>`)
                                    .join('')}
                            </select>
                            ${!activeCloudImg?.apiKey ? `<div class="qin-meta-dim" style="margin-top:5px;">提示：当前档案尚未填写 API Key，请点上方「配置中转与模板」。</div>` : ''}
                        </div>`
                        : `<!-- 预设快切条 -->
                        <div class="qin-two-col">
                            <label class="qin-field">
                                <span>工作流预设</span>
                                <select class="qin-select" id="st_quick_preset">
                                    <option value="">${cfg.workflowSourceLabel ? `当前：${escapeHtml(cfg.workflowSourceLabel)}` : '未载入工作流'}</option>
                                    ${presetNames
                                        .map(
                                            name =>
                                                `<option value="${escapeHtml(name)}" ${cfg.activePreset === name ? 'selected' : ''}>${escapeHtml(name)}</option>`,
                                        )
                                        .join('')}
                                </select>
                            </label>
                            <label class="qin-field">
                                <span>固定提示词套装</span>
                                <select class="qin-select" id="st_quick_prompt_preset">
                                    <option value="">沿用当前固定词</option>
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
                            <span>${icon('alert', 14)} 尚未捕获 ComfyUI 生图工作流，可前往捕获或切换 NovelAI / 云端中转。</span>
                            <button type="button" class="qin-btn-xs" id="st_go_workflow">去配置 ${icon('arrowRight', 12)}</button>
                        </div>`
                        : ''
                }

                <!-- 主提示词输入 -->
                <div class="qin-field" style="margin-top:10px;">
                    <div class="qin-field-bar">
                        <span>正向提示词（保留换行与 BREAK）</span>
                        <div class="qin-btn-group" style="flex-wrap:nowrap;">
                            <button type="button" class="qin-btn-xs" id="st_expand_prompt">${icon('expand', 12)} 放大</button>
                            <button type="button" class="qin-btn-xs" id="st_clear_prompt">清空</button>
                        </div>
                    </div>
                    <textarea id="st_main_prompt" class="qin-textarea qin-prompt-box" rows="4" placeholder="描述画面，或输入标签…">${escapeHtml(draft.prompt || '')}</textarea>
                </div>

                <!-- 实时合并预览 -->
                <details class="qin-preview-collapse">
                    <summary>
                        <span>合并预览（替换 ${preview.appliedReplacementCount} · 参考图 <span id="st_preview_reference_count">${usesPublicReferences ? referenceUrlCount : acceptsLocalReferences ? store.cloudRefImages.length : isComfy ? preview.selectedImages.length : 0}</span>）</span>
                        <span class="qin-preview-copy-btns">
                            <button type="button" class="qin-btn-xs" id="st_copy_full_pos">${icon('copy', 11)} 正面</button>
                            <button type="button" class="qin-btn-xs" id="st_copy_full_neg">${icon('copy', 11)} 负面</button>
                        </span>
                    </summary>
                    <div class="qin-preview-body">
                        <div class="qin-preview-label">最终正面（${escapeHtml(preview.positiveSummary || '合并后')}）</div>
                        <pre class="qin-prompt-pre" id="st_preview_pos">${escapeHtml(preview.finalPositive || '（空）')}</pre>
                        <div class="qin-preview-label" style="margin-top:8px;">最终负面（${escapeHtml(preview.negativeSummary || '合并后')}）</div>
                        <pre class="qin-prompt-pre is-neg" id="st_preview_neg">${escapeHtml(preview.finalNegative || '（无负面提示词）')}</pre>
                    </div>
                </details>

                <!-- 分辨率控制 -->
                ${customSizing?.mode === 'none' ? '' : customSizing && ['ratio', 'resolution'].includes(customSizing.mode) ? `<div class="qin-box qin-two-col">
                    ${customSizing.mode === 'ratio' || customSizing.ratios?.length ? `<label class="qin-field">
                        <span>画幅比例</span>
                        <select class="qin-select" id="st_cloud_aspect_ratio">
                            ${ratios.map(ratio => `<option value="${escapeHtml(ratio)}" ${ratio === activeRatio ? 'selected' : ''}>${escapeHtml(ratio)}</option>`).join('')}
                        </select>
                    </label>` : ''}
                    ${customSizing.resolutions?.length ? `<label class="qin-field">
                        <span>清晰度</span>
                        <select class="qin-select" id="st_cloud_image_resolution">
                            ${customSizing.resolutions.map(resolution => `<option value="${escapeHtml(resolution)}" ${resolution === (activeCloudImg.resolution || customSizing.defaultResolution) ? 'selected' : ''}>${escapeHtml(resolution)}</option>`).join('')}
                        </select>
                    </label>` : ''}
                </div>` : `<div class="qin-box">
                    <div class="qin-field-bar">
                        <span>出图分辨率</span>
                        <label class="qin-check-mini">
                            <input type="checkbox" id="st_align64" ${cfg.align64 !== false ? 'checked' : ''} />
                            <span>64 倍数对齐</span>
                        </label>
                    </div>
                    <div class="qin-size-row">
                        <select class="qin-select" id="st_size_preset">
                            <option value="">常用画幅比例...</option>
                            ${Object.entries(RESOLUTION_PRESETS)
                                .map(
                                    ([k, p]) =>
                                        `<option value="${k}" ${Number(cfg.width) === p.width && Number(cfg.height) === p.height ? 'selected' : ''}>${escapeHtml(p.label)}</option>`,
                                )
                                .join('')}
                        </select>
                        <div class="qin-dim-inputs">
                            <input type="number" class="qin-input mono" id="st_width" value="${cfg.width || 832}" step="64" min="64" max="4096" />
                            <button type="button" class="qin-icon-btn" id="st_swap_dim" title="横竖屏互换">${icon('swap', 14)}</button>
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
                                <span>云端参考图片（最多 ${maxReferences} 张）</span>
                                <div class="qin-btn-group">
                                    <button type="button" class="qin-btn-xs" id="st_cloud_add_ref">${icon('upload', 11)} 添加参考图</button>
                                    ${store.cloudRefImages.length > 0 ? `<button type="button" class="qin-btn-xs is-danger" id="st_cloud_clear_ref">清空</button>` : ''}
                                    <input type="file" id="st_cloud_ref_file" accept="image/*" multiple hidden />
                                </div>
                            </div>
                            ${
                                store.cloudRefImages.length > 0
                                    ? `<div class="qin-mini-strip" style="margin-top:8px;" id="st_cloud_ref_strip">
                                        ${store.cloudRefImages
                                            .map(
                                                (img, idx) => `
                                            <button type="button" class="qin-film-item is-sm" data-del-cref="${idx}" title="点击移除参考图 #${idx + 1}">
                                                <img src="${escapeHtml(img.dataUrl)}" alt="ref" />
                                                <span class="qin-film-badge">#${idx + 1} ×</span>
                                            </button>
                                        `,
                                            )
                                            .join('')}
                                    </div>`
                                    : `<div class="qin-meta-dim" style="margin-top:4px;">添加图片后，生成任务会随提示词一起提交。</div>`
                            }
                        </div>`
                        : isComfy
                          ? `<div class="qin-box">
                            <div class="qin-field-bar">
                                <span>角色参考图快速绑定（Picture 1~N）</span>
                                <button type="button" class="qin-btn-xs" id="st_go_refs">管理 ${icon('arrowRight', 12)}</button>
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
                                    : `<div class="qin-meta-dim" style="margin-top:4px;">暂未配置参考图规则，可在「角色参考图」页上传并绑定。</div>`
                            }
                        </div>`
                          : ''
                }

                <!-- 连抽、种子与生成主操作 -->
                <div class="qin-gen-footer">
                    <div class="qin-gen-opts">
                        <div class="qin-batch-group">
                            <span class="qin-meta-dim">连抽</span>
                            ${[1, 2, 4, 8]
                                .map(
                                    n =>
                                        `<button type="button" class="qin-pill-btn ${(Number(draft.batchCount) || 1) === n ? 'is-active' : ''}" data-batch="${n}">×${n}</button>`,
                                )
                                .join('')}
                        </div>
                        <div class="qin-seed-ctrl">
                            <label class="qin-check-mini" title="锁定种子：每次都用右边这个种子，方便只改提示词对比">
                                <input type="checkbox" id="st_lock_seed" ${draft.lockSeed ? 'checked' : ''} />
                                <span>锁定种子</span>
                            </label>
                            <input type="number" class="qin-input mono qin-seed-input" id="st_seed_val" value="${cfg.fixedSeed ?? 42}" />
                        </div>
                    </div>

                    <div class="qin-gen-actions">
                        <button type="button" class="qin-btn qin-btn-primary qin-btn-lg" id="st_generate_btn">
                            ${icon('play', 13)}
                            <span>生成${(Number(draft.batchCount) || 1) > 1 ? ` (${draft.batchCount} 张)` : ''}</span>
                            <kbd>Ctrl+↵</kbd>
                        </button>
                        <button type="button" class="qin-btn qin-btn-lg" id="st_open_inspector" title="拖入 PNG 或 JSON 透视并载入">${icon('scan', 15)} 透视镜</button>
                    </div>
                </div>
            </section>

            <!-- 右侧成品监视舞台 -->
            <section class="qin-panel qin-studio-stage">
                <div class="qin-panel-head is-nowrap">
                    <div class="qin-stage-title-wrap">
                        <h2>预览</h2>
                        ${
                            stageItem
                                ? `<span class="qin-badge is-accent">${escapeHtml(stageItem.engine)}</span>
                                   <span class="qin-meta-dim mono">${[mediaDimensionsLabel(stageItem), stageItem.seed ?? ''].filter(value => value !== '').join(' · ')}</span>
                                   <span class="qin-generation-time">${formatGenerationDuration(stageItem.durationMs)}</span>
                                   ${sizeDiffers ? `<span class="qin-badge" title="成品使用中转返回的原始像素尺寸">请求 ${escapeHtml(stageItem.requestedSize.replace('x', '×'))}</span>` : ''}`
                                : `<span class="qin-meta-dim">等待出图</span>`
                        }
                    </div>
                    <div class="qin-btn-group">
                        ${
                            stageItem && store.prevStageItem
                                ? `<button type="button" class="qin-btn-xs qin-btn-accent" id="st_compare_btn">${icon('compare', 12)} 卷帘对比</button>`
                                : ''
                        }
                        ${stageItem ? `<button type="button" class="qin-btn-xs" id="st_lightbox_btn">${icon('expand', 12)} 大图检视</button>` : ''}
                    </div>
                </div>

                ${
                    activeJob
                        ? `<div class="qin-live-progress" data-live-task="${escapeHtml(activeJob.id)}">
                            <div class="qin-live-progress-top">
                                <span>${icon('zap', 13)} <span data-live-stage>${escapeHtml(activeJob.stageText)}</span></span>
                                <div class="qin-btn-group">
                                    <strong class="mono" data-live-percent>${activeJob.progress}%</strong>
                                    <button type="button" class="qin-btn-xs is-danger" id="st_stop_active">${icon('square', 11)} 停止</button>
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
                                <h3>还没有图片</h3>
                                <p>写好提示词点「生成」，或用「透视镜」读取工作流 JSON / PNG 直接载入。</p>
                                <div class="qin-btn-group" style="margin-top:16px;justify-content:center;">
                                    <button type="button" class="qin-btn" id="st_empty_go_wf">${icon('workflow', 14)} 导入工作流</button>
                                    <button type="button" class="qin-btn" id="st_empty_go_dir">${icon('crosshair', 14)} 局部精修</button>
                                </div>
                            </div>`
                    }
                </div>

                ${
                    stageItem
                        ? `<div class="qin-stage-actions">
                            <button type="button" class="qin-btn qin-btn-primary" id="st_act_to_director">${icon('crosshair', 14)} 送去局部精修</button>
                            <button type="button" class="qin-btn qin-btn-soft" id="st_act_to_video">${icon('film', 14)} 转图生视频</button>
                            <button type="button" class="qin-btn" id="st_act_remix">${icon('refresh', 14)} 复刻种子</button>
                            <button type="button" class="qin-btn" id="st_act_fav">${icon('star', 14)} ${stageItem.favorite ? '已收藏' : '收藏'}</button>
                            ${isComfy ? `<button type="button" class="qin-btn" id="st_act_ref">${icon('users', 14)} 设为参考图</button>` : ''}
                            <a class="qin-btn" href="${escapeHtml(stageItem.url)}" download="${escapeHtml(stageItem.filename || 'qin_image.png')}">${icon('download', 14)} 下载</a>
                        </div>`
                        : ''
                }

                <div class="qin-filmstrip-wrap">
                    <div class="qin-filmstrip-head">
                        <span>近期成图胶片带（${imageGallery.length}）</span>
                        <button type="button" class="qin-btn-xs" id="st_open_gallery">全部图库 ${icon('arrowRight', 12)}</button>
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
                                : `<div class="qin-meta-dim" style="padding:8px 2px;">生成后的作品将自动落盘并展示于此</div>`
                        }
                    </div>
                </div>
            </section>
        </div>
    `;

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
        if (posEl) posEl.textContent = live.finalPositive || '（空）';
        if (negEl) negEl.textContent = live.finalNegative || '（无负面提示词）';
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
        showToast(ok ? '已复制完整合并正面提示词' : '当前正面为空', ok ? 'success' : 'warn');
    });
    root.querySelector('#st_copy_full_neg')?.addEventListener('click', async e => {
        e.preventDefault();
        e.stopPropagation();
        const live = buildPreviewPrompts(promptEl.value, { pinnedRefImages: store.config.studioDraft?.pinnedRefImages || [] });
        const ok = await copyTextToClipboard(live.finalNegative);
        showToast(ok ? '已复制完整合并负面提示词' : '当前负面为空', ok ? 'success' : 'warn');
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
    root.querySelector('#st_width')?.addEventListener('change', e => {
        store.updateConfig(c => {
            const v = Number(e.target.value) || 832;
            c.width = c.align64 !== false ? snapToMultipleOf64(v, 832) : Math.max(64, Math.min(4096, Math.round(v)));
        });
    });
    root.querySelector('#st_height')?.addEventListener('change', e => {
        store.updateConfig(c => {
            const v = Number(e.target.value) || 1216;
            c.height = c.align64 !== false ? snapToMultipleOf64(v, 1216) : Math.max(64, Math.min(4096, Math.round(v)));
        });
    });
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
    root.querySelector('#st_seed_val')?.addEventListener('change', e => store.updateConfig(c => (c.fixedSeed = Number(e.target.value) || 42)));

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
                showToast(err.message, 'warn');
                return;
            }
        }
        queueEngine.enqueueImage({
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
        showToast(queueEngine.paused ? '已加入队列（当前已暂停）' : `已提交 ${c.studioDraft?.batchCount || 1} 个生图任务`, 'info');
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
            showToast('已发送中断指令并释放显存', 'warn');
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
        map.set(cfg.refDefaultImage, { label: `默认图 (${cfg.refDefaultImage.split(/[\\/]/).pop()})`, path: cfg.refDefaultImage });
    }
    for (const r of cfg.refImageRules || []) {
        if (r?.comfyImage && !map.has(r.comfyImage)) {
            map.set(r.comfyImage, { label: r.label || r.trigger || r.comfyImage.split(/[\\/]/).pop(), path: r.comfyImage });
        }
    }
    return Array.from(map.values());
}
