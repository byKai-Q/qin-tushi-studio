/**
 * 视图：图生视频工坊（Video I2V Studio）—— 全矢量 SVG + 极简克制排版
 */

import {
    VIDEO_RESOLUTION_PRESETS,
    computeScaledVideoSize,
    snapToMultiple,
} from '../core/workflow-analyzer.js';
import { t } from '../i18n.js';
import { store } from '../state.js';
import { bindTrustHints } from './trust-dialog.js';
import { queueEngine, videoComfyClient, syncClientUrls, formatQueueStageText } from '../queue-engine.js';
import {
    escapeHtml,
    formatGenerationDuration,
    renderVideoThumbnail,
    mountVideoThumbnails,
    mountSingleActiveVideo,
    releaseActiveInlineVideo,
} from '../canvas-utils.js';
import { icon } from '../icons.js';
import { showToast, renderStageSkeleton, stageAspect } from '../ui-kit.js';
import { applyWorkflowToStore, mountParamGroupsEditor } from '../workflow-helpers.js';
import { openGraphInWorkshop } from './workshop-view.js';
import { CUSTOM_MEDIA_PROTOCOL, cloudVideoReferenceSettings, mediaDimensionsLabel, mediaFileExtension } from '../core/cloud-media-inputs.js';
import { resolveComfyVideoMediaBindings } from '../core/comfy-video-media.js';
import { bindVideoMediaPanel, getVideoMediaDraft, renderVideoMediaPanel, videoMediaTaskInputs } from './video-media-panel.js';

function renderMediaBindings(vcfg, bindings, expanded) {
    const { images, videos } = bindings.candidates;
    if (!images.length && !videos.length) {
        return `<p class="qin-meta-dim">${t('导入带图片或视频加载节点的工作流，即可绑定对应素材。', 'Import a workflow with an image or video loader to bind media.')}</p>`;
    }
    const overrides = vcfg.mediaBindings || {};
    const optionLabel = slot => `#${slot.nodeId} ${slot.title || slot.inputKey}`;
    const single = (key, name) => {
        const assigned = bindings[key];
        const explicit = Object.hasOwn(overrides, key);
        const autoLabel = `${t('自动', 'Auto')}${!explicit && assigned ? ` · ${optionLabel(assigned)}` : ''}`;
        return `<label class="qin-field"><span>${name}</span><select class="qin-select" data-video-bind-single="${key}">
            <option value="auto" ${!explicit ? 'selected' : ''}>${escapeHtml(autoLabel)}</option>
            <option value="" ${explicit && !assigned ? 'selected' : ''}>${t('不绑定', 'Unbound')}</option>
            ${images.map(slot => `<option value="${escapeHtml(slot.slotId)}" ${explicit && slot.slotId === assigned?.slotId ? 'selected' : ''}>${escapeHtml(optionLabel(slot))}</option>`).join('')}
        </select></label>`;
    };
    const multiple = (key, name, options) => {
        if (!options.length) return '';
        const assigned = new Set(bindings[key].map(slot => slot.slotId));
        const frameIds = new Set([bindings.firstFrame?.slotId, bindings.lastFrame?.slotId]);
        return `<div class="qin-field" data-video-bind-list="${key}"><div class="qin-field-bar"><strong>${name}</strong>
            ${Object.hasOwn(overrides, key) ? `<button type="button" class="qin-btn-xs" data-video-bind-reset="${key}">${t('恢复自动绑定', 'Restore auto binding')}</button>` : ''}
        </div><div class="qin-video-binding-options">${options.map(slot => `<label class="qin-check-mini" title="${escapeHtml(slot.inputKey)}">
            <input type="checkbox" value="${escapeHtml(slot.slotId)}" ${assigned.has(slot.slotId) ? 'checked' : ''} ${frameIds.has(slot.slotId) ? 'disabled' : ''} />
            <span>${escapeHtml(optionLabel(slot))}</span></label>`).join('')}</div></div>`;
    };
    return `<details class="qin-video-bindings" id="vid_media_bindings" ${expanded ? 'open' : ''}>
        <summary>${t('绑定工作流素材节点', 'Bind workflow media nodes')}</summary>
        ${images.length ? `<div class="qin-two-col">${single('firstFrame', t('首帧加载节点', 'First frame loader'))}${single('lastFrame', t('尾帧加载节点', 'Last frame loader'))}</div>` : ''}
        ${multiple('referenceImages', t('参考图加载节点', 'Reference image loaders'), images)}
        ${multiple('referenceVideos', t('参考视频加载节点', 'Reference video loaders'), videos)}
    </details>`;
}

export function renderVideoView(root, ctx) {
    const cfg = store.config;
    const vcfg = cfg.video;
    const activeVid = store.activeVideoItem;
    const snap = queueEngine.getSnapshot();
    const runningVid = snap.runningTasks.find(task => task.kind === 'video');
    const videoGallery = store.gallery.filter(x => x.mediaType === 'video').slice(0, 20);
    const isCloudVid = cfg.videoEngine === 'cloud_api';
    const activeCloudVid = store.getActiveCloudVideoProfile();
    const customCloud = isCloudVid && activeCloudVid?.protocol === CUSTOM_MEDIA_PROTOCOL;
    const mediaDraft = getVideoMediaDraft(cfg, isCloudVid ? activeCloudVid?.id || 'unconfigured' : '');
    const bindings = isCloudVid ? null : resolveComfyVideoMediaBindings(vcfg);
    const mediaSettings = isCloudVid ? cloudVideoReferenceSettings(activeCloudVid) || {} : {
        firstFrame: bindings.firstFrame || !vcfg.workflowApiPrompt ? 'data_url' : 'none',
        lastFrame: bindings.lastFrame ? 'data_url' : 'none',
        images: bindings.referenceImages.length ? 'data_url' : 'none', maxImages: bindings.referenceImages.length,
        videos: bindings.referenceVideos.length ? 'data_url' : 'none', maxVideos: bindings.referenceVideos.length,
    };
    const src = (mediaSettings.firstFrame === 'data_url' && store.videoStageSource) ||
        (mediaSettings.lastFrame === 'data_url' && mediaDraft.lastFrame[0]) || null;

    const calcSize =
        vcfg.sizeMode !== 'fixed' && src?.width > 0 && src?.height > 0
            ? computeScaledVideoSize(src.width, src.height, {
                  scale: Number(vcfg.resolutionScale) || 0.5,
                  align32: vcfg.align32 !== false,
                  fallbackWidth: vcfg.width || 480,
                  fallbackHeight: vcfg.height || 832,
              })
            : {
                  width: vcfg.align32 !== false ? snapToMultiple(vcfg.width || 480, 32, 480) : vcfg.width || 480,
                  height: vcfg.align32 !== false ? snapToMultiple(vcfg.height || 832, 32, 832) : vcfg.height || 832,
              };

    const customSizing = customCloud ? activeCloudVid?.protocolConfig?.sizing : null;
    const resolutionChoices = customSizing?.resolutions || mediaSettings.resolutions || ['480p', '720p', '768P', '1080p', '1080P'];
    const preferredResolution = String(activeCloudVid?.resolution || customSizing?.defaultResolution || '720p');
    const cloudResolution = resolutionChoices.find(value => value.toLowerCase() === preferredResolution.toLowerCase()) || resolutionChoices[0];
    const minCloudDuration = mediaSettings.minDuration || (customCloud ? 0.1 : 2);
    const maxCloudDuration = mediaSettings.maxDuration || (customCloud ? Infinity : 30);
    const cloudDuration = Math.min(maxCloudDuration, Math.max(minCloudDuration, Number(activeCloudVid?.duration) || 5));
    const ratioChoices = [['auto', t("自动（按首帧）", "Auto (first frame)")], ...(customSizing?.ratios || mediaSettings.ratios || ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9']).map(ratio => [ratio, ratio])];

    root.innerHTML = `
        <div class="qin-studio-grid">
            <section class="qin-panel qin-studio-controls">
                <div class="qin-panel-head is-nowrap">
                    <div style="min-width:0;flex:1;">
                        <h2>${t("视频", "Video")}</h2>
                        <span class="qin-meta-dim">${isCloudVid ? t("云端 API", "Cloud API") : t("ComfyUI 视频端", "ComfyUI video endpoint")}</span>
                    </div>
                    <div class="qin-seg-ctrl" id="vid_engine_seg" style="flex-shrink:0;">
                        <button type="button" class="${!isCloudVid ? 'is-active' : ''}" data-veng="comfyui">ComfyUI</button>
                        <button type="button" class="${isCloudVid ? 'is-active' : ''}" data-veng="cloud_api">${t("云端中转", "Cloud")}</button>
                    </div>
                    ${
                        !isCloudVid
                            ? `<button type="button" class="qin-btn-xs qin-btn-accent" id="vid_open_workshop" style="flex-shrink:0;" title="${t("在节点工坊里可视化编辑这个视频工作流：查报错、加节点、AI 一键修复", "Edit this video workflow in the Node Workshop: inspect errors, add nodes, and use AI fixes")}">${icon('cpu', 12)} ${t("节点工坊 + AI 调试", "Node Workshop + AI debug")}</button>`
                            : ''
                    }
                </div>

                ${
                    isCloudVid
                        ? `<div class="qin-box" style="margin-top:0;margin-bottom:10px;">
                            <div class="qin-field-bar" style="margin-bottom:6px;">
                                <span>${icon('cloud', 13)} ${t("当前云端视频档案", "Current cloud video profile")}</span>
                                <button type="button" class="qin-btn-xs" id="vid_go_cloud_cfg">${t("配置海螺 / 即梦 / 中转", "Configure Hailuo / Seedance / providers")} ${icon('arrowRight', 12)}</button>
                            </div>
                            <select class="qin-select" id="vid_cloud_profile_sel">
                                ${(cfg.cloud?.videoProfiles || [])
                                    .map(p => `<option value="${escapeHtml(p.id)}" ${p.id === activeCloudVid?.id ? 'selected' : ''}>${escapeHtml(p.name)} · ${escapeHtml(p.model || t("未填模型", "No model set"))}</option>`)
                                    .join('')}
                            </select>
                            <div class="qin-three-col" style="margin-top:8px;gap:6px;">
                                <label class="qin-field">
                                    <span>${t("时长 (秒)", "Duration (seconds)")}</span>
                                    <input type="number" class="qin-input mono" id="vid_cloud_dur" value="${cloudDuration}" min="${minCloudDuration}" ${Number.isFinite(maxCloudDuration) ? `max="${maxCloudDuration}"` : ''} ${customCloud ? 'step="any"' : ''} style="height:30px;" />
                                </label>
                                ${!customCloud || customSizing?.resolutions?.length ? `<label class="qin-field">
                                    <span>${t("清晰度", "Quality")}</span>
                                    <select class="qin-select" id="vid_cloud_res" style="height:30px;">
                                        ${resolutionChoices
                                            .map(r => `<option value="${escapeHtml(r)}" ${cloudResolution === r ? 'selected' : ''}>${escapeHtml(r)}</option>`)
                                            .join('')}
                                    </select>
                                </label>` : ''}
                                ${!customCloud || customSizing?.mode === 'ratio' || customSizing?.ratios?.length ? `<label class="qin-field">
                                    <span>${t("画幅比例", "Aspect ratio")}</span>
                                    <select class="qin-select" id="vid_cloud_ratio" style="height:30px;">
                                        ${ratioChoices.map(([v, l]) => `<option value="${escapeHtml(v)}" ${(activeCloudVid?.aspectRatio || 'auto') === v ? 'selected' : ''}>${escapeHtml(l)}</option>`)
                                            .join('')}
                                    </select>
                                </label>` : ''}
                            </div>
                            ${customSizing?.mode === 'pixels' ? `<div class="qin-two-col" style="margin-top:8px;gap:6px;">
                                <label class="qin-field"><span>${t("像素宽度（可选）", "Width (px, optional)")}</span><input type="number" class="qin-input mono" id="vid_cloud_width" min="1" value="${escapeHtml(activeCloudVid.width || '')}" /></label>
                                <label class="qin-field"><span>${t("像素高度（可选）", "Height (px, optional)")}</span><input type="number" class="qin-input mono" id="vid_cloud_height" min="1" value="${escapeHtml(activeCloudVid.height || '')}" /></label>
                            </div>` : ''}
                        </div>`
                        : ''
                }

                ${renderVideoMediaPanel({ draft: mediaDraft, settings: mediaSettings, isCloud: isCloudVid })}

                <div class="qin-field" style="margin-top:12px;">
                    <div class="qin-field-bar" style="flex-wrap:wrap;">
                        <label for="vid_prompt">${t("视频动作与运镜提示词", "Motion and camera prompt")}</label>
                        <button type="button" class="qin-btn-xs" id="vid_go_prompt_cfg">${t("视频提示词设置", "Video prompt settings")} ${icon('arrowRight', 12)}</button>
                    </div>
                    <textarea id="vid_prompt" class="qin-textarea" rows="3" placeholder="slow dolly in, hair swaying gently in the evening breeze, smooth cinematic motion...">${escapeHtml(cfg.studioDraft?.videoPrompt || '')}</textarea>
                </div>

                ${
                    !isCloudVid
                        ? `
                <div class="qin-box">
                    <div class="qin-field-bar">
                        <span>${t("分辨率与帧率", "Resolution and frame rate")}</span>
                        <div class="qin-seg-ctrl is-sm" id="vid_size_mode_seg">
                            <button type="button" class="${vcfg.sizeMode !== 'fixed' ? 'is-active' : ''}" data-vmode="scale">${t("按原图倍率", "Scale to source")}</button>
                            <button type="button" class="${vcfg.sizeMode === 'fixed' ? 'is-active' : ''}" data-vmode="fixed">${t("固定预设", "Fixed preset")}</button>
                        </div>
                    </div>

                    ${
                        vcfg.sizeMode !== 'fixed'
                            ? `<div class="qin-inline-row" style="margin-top:10px;flex-wrap:wrap;">
                                <span class="qin-meta-dim">${t("倍率", "Scale")}</span>
                                <div class="qin-btn-group" id="vid_scale_btns">
                                    ${[0.4, 0.5, 0.6, 0.75, 1.0]
                                        .map(
                                            s =>
                                                `<button type="button" class="qin-pill-btn ${Number(vcfg.resolutionScale) === s ? 'is-active' : ''}" data-scale="${s}">${s}×</button>`,
                                        )
                                        .join('')}
                                </div>
                                <input type="number" class="qin-input mono" id="vid_scale_input" value="${vcfg.resolutionScale ?? 0.5}" step="0.05" min="0.1" max="2" style="width:74px;height:28px;" />
                            </div>`
                            : `<div class="qin-size-row" style="margin-top:8px;">
                                <select class="qin-select" id="vid_size_preset">
                                    <option value="">${t("32 倍数预设...", "Multiple-of-32 presets...")}</option>
                                    ${Object.entries(VIDEO_RESOLUTION_PRESETS)
                                        .map(
                                            ([k, p]) =>
                                                `<option value="${k}" ${Number(vcfg.width) === p.width && Number(vcfg.height) === p.height ? 'selected' : ''}>${escapeHtml(p.label)}</option>`,
                                        )
                                        .join('')}
                                </select>
                                <div class="qin-dim-inputs">
                                    <input type="number" class="qin-input mono" id="vid_width" value="${vcfg.width || 480}" step="32" min="64" max="2048" />
                                    <span class="qin-meta-dim">×</span>
                                    <input type="number" class="qin-input mono" id="vid_height" value="${vcfg.height || 832}" step="32" min="64" max="2048" />
                                </div>
                            </div>`
                    }

                    <div class="qin-check-row" style="margin-top:10px;">
                        <label class="qin-check-mini"><input type="checkbox" id="vid_align32" ${vcfg.align32 !== false ? 'checked' : ''} /><span>${t("严格对齐 32 倍数", "Align to multiples of 32")}</span></label>
                        <label class="qin-check-mini"><input type="checkbox" id="vid_resize_frame" ${vcfg.resizeInputFrame !== false ? 'checked' : ''} /><span>${t("Canvas 重采样上传首帧", "Resample first frame before upload")}</span></label>
                    </div>

                    <div class="qin-two-col" style="margin-top:10px;">
                        <div class="qin-mini-kv">
                            <label class="qin-check-mini"><input type="checkbox" id="vid_ovr_len" ${vcfg.overrideLength ? 'checked' : ''} /><span>${t("覆写帧数 (length)", "Override frame count (length)")}</span></label>
                            <input type="number" class="qin-input mono" id="vid_frame_count" value="${vcfg.frameCount || 81}" step="4" min="1" max="401" />
                        </div>
                        <div class="qin-mini-kv">
                            <label class="qin-check-mini"><input type="checkbox" id="vid_ovr_fps" ${vcfg.overrideFps ? 'checked' : ''} /><span>${t("覆写帧率 (FPS)", "Override frame rate (FPS)")}</span></label>
                            <input type="number" class="qin-input mono" id="vid_fps" value="${vcfg.fps || 16}" step="1" min="1" max="120" />
                        </div>
                    </div>
                </div>

                <div class="qin-box" id="vid_comfy_workflow_box">
                    <div class="qin-field-bar">
                        <span>${t("视频工作流与独立端口", "Video workflow and endpoint")}</span>
                        <span class="qin-meta-dim">${escapeHtml(vcfg.workflowSourceLabel || t("未载入", "Not loaded"))}</span>
                    </div>
                    <input type="text" class="qin-input mono" id="vid_comfy_url" style="margin-top:8px;" value="${escapeHtml(vcfg.comfyUrl || '')}" placeholder="${t(`独立视频端地址（留空自动沿用 ${escapeHtml(cfg.comfyUrl)}）`, t.format`Video endpoint (blank uses ${escapeHtml(cfg.comfyUrl)})`)}" />
                    <div class="qin-btn-group" style="margin-top:8px;">
                        <button type="button" class="qin-btn qin-btn-soft" id="vid_capture_btn">${icon('zap', 14)} ${t("捕获视频流", "Capture video workflow")}</button>
                        <button type="button" class="qin-btn" id="vid_import_json_btn">${icon('upload', 14)} ${t("导入 JSON/PNG", "Import JSON/PNG")}</button>
                        <button type="button" class="qin-btn" id="vid_sync_schema_btn">${icon('refresh', 14)} ${t("同步节点定义", "Sync node definitions")}</button>
                        <input type="file" id="vid_wf_file" accept=".json,.png" hidden />
                    </div>
                    ${
                        vcfg.bypassedLoraNodes?.length > 0
                            ? `<div class="qin-banner is-warn" style="margin-top:8px;">
                                <span>${icon('alert', 14)} ${t(`原 JSON 存在 ${vcfg.bypassedLoraNodes.length} 个 Bypass/Muted 状态 LoRA 节点，执行时已跳过。`, t.format`The source JSON contains ${vcfg.bypassedLoraNodes.length} bypassed or muted LoRA nodes. They will be skipped.`)}</span>
                            </div>`
                            : ''
                    }
                    ${renderMediaBindings(vcfg, bindings, mediaDraft.bindingsOpen)}
                </div>
                `
                        : ''
                }

                <div class="qin-gen-actions" style="margin-top:14px;">
                    <button type="button" class="qin-btn qin-btn-primary qin-btn-lg" id="vid_generate_btn" style="flex:1;">
                        ${icon('play', 14)} ${
                            isCloudVid
                                ? t(`云端生成视频 (${escapeHtml(activeCloudVid?.model || t("未填模型", "No model set"))})`, t.format`Generate cloud video (${escapeHtml(activeCloudVid?.model || t("未填模型", "No model set"))})`)
                                : t(`生成视频 (${calcSize.width} × ${calcSize.height})`, t.format`Generate video (${calcSize.width} × ${calcSize.height})`)
                        }
                    </button>
                </div>
            </section>

            <section class="qin-panel qin-studio-stage">
                <div class="qin-panel-head is-nowrap">
                    <div>
                        <h2>${t("预览", "Preview")}</h2>
                        <span class="qin-meta-dim mono">${
                            activeVid
                                ? [mediaDimensionsLabel(activeVid), activeVid.frameCount ? t(`${activeVid.frameCount} 帧`, t.format`${activeVid.frameCount} frames`) : ''].filter(Boolean).join(' · ')
                                : '—'
                        }</span>
                        ${activeVid ? `<div class="qin-generation-time">${formatGenerationDuration(activeVid.durationMs)}</div>` : ''}
                    </div>
                    ${
                        activeVid
                            ? `<a class="qin-btn-xs" href="${escapeHtml(activeVid.url)}" download="${escapeHtml(activeVid.filename || `qin_video.${mediaFileExtension(activeVid)}`)}">${icon('download', 12)} ${t("下载", "Download")} ${mediaFileExtension(activeVid).toUpperCase()}</a>`
                            : ''
                    }
                </div>

                ${
                    runningVid
                        ? `<div class="qin-live-progress" data-live-task="${escapeHtml(runningVid.id)}">
                            <div class="qin-live-progress-top">
                                <span>${icon('film', 13)} <span data-live-stage>${escapeHtml(formatQueueStageText(runningVid))}</span></span>
                                <div class="qin-btn-group">
                                    <strong class="mono" data-live-percent>${runningVid.progress}%</strong>
                                    <button type="button" class="qin-btn-xs is-danger" id="vid_stop_active">${icon('square', 11)} ${t("停止", "Stop")}</button>
                                </div>
                            </div>
                            <div class="qin-progress-track"><div class="qin-progress-fill" style="width:${Math.max(4, runningVid.progress)}%"></div></div>
                        </div>`
                        : ''
                }

                <div class="qin-stage-canvas ${runningVid ? 'is-rendering' : ''}" id="vid_player_stage" ${runningVid ? 'aria-busy="true"' : ''}>
                    ${
                        !activeVid && runningVid
                            ? renderStageSkeleton(runningVid, stageAspect(runningVid, [calcSize.width, calcSize.height]))
                            : activeVid
                            ? `<div class="qin-video-poster-card" id="vid_poster_holder">
                                ${renderVideoThumbnail(activeVid, icon('film', 32))}
                                <button type="button" class="qin-play-overlay-btn" id="vid_play_btn">
                                    ${icon('play', 16)}
                                    <span>${t("播放", "Play")}</span>
                                </button>
                            </div>`
                            : `<div class="qin-stage-empty">
                                <div class="qin-stage-empty-orb">${icon('film', 20)}</div>
                                <h3>${t("还没有视频", "No videos yet")}</h3>
                                <p>${t("任务完成后，视频会出现在这里。", "The video appears here when generation completes.")}</p>
                            </div>`
                    }
                </div>

                <div class="qin-filmstrip-wrap">
                    <div class="qin-filmstrip-head"><span>${t(`历史视频作品（${videoGallery.length}）`, t.format`Recent videos (${videoGallery.length})`)}</span></div>
                    <div class="qin-filmstrip" id="vid_filmstrip">
                        ${
                            videoGallery.length > 0
                                ? videoGallery
                                      .map(
                                          v => `
                                    <button type="button" class="qin-film-item is-video ${activeVid?.id === v.id ? 'is-active' : ''}" data-vid-id="${escapeHtml(v.id)}" title="${escapeHtml(`${formatGenerationDuration(v.durationMs)} · ${v.prompt || v.filename || ''}`)}">
                                        ${renderVideoThumbnail(v, icon('film', 18))}
                                        <span class="qin-film-badge">${mediaFileExtension(v).toUpperCase()}</span>
                                    </button>
                                `,
                                      )
                                      .join('')
                                : `<div class="qin-meta-dim" style="padding:8px 2px;">${t("暂无已生成的视频作品", "No generated videos yet")}</div>`
                        }
                    </div>
                </div>

                <details class="qin-box" style="margin-top:12px;">
                    <summary class="qin-param-group-head">
                        <span>${icon('sliders', 14)} ${t("视频工作流全量参数（模型 / LoRA / 采样器 / 动态子参数）与前后缀", "Video workflow parameters (model / LoRA / sampler / dynamic options) and affixes")}</span>
                    </summary>
                    <div style="margin-top:12px;">
                        <div class="qin-two-col" style="margin-bottom:10px;">
                            <label class="qin-field">
                                <span>${t("视频正向前缀", "Video positive prefix")}</span>
                                <input type="text" class="qin-input" id="vid_pos_prefix" value="${escapeHtml(vcfg.positivePrefix || '')}" placeholder="${t("自动拼接在动作词之前...", "Automatically prepended to the motion prompt...")}" />
                            </label>
                            <label class="qin-field">
                                <span>${t("视频正向后缀", "Video positive suffix")}</span>
                                <input type="text" class="qin-input" id="vid_pos_suffix" value="${escapeHtml(vcfg.positiveSuffix || '')}" placeholder="${t("自动拼接在动作词之后...", "Automatically appended to the motion prompt...")}" />
                            </label>
                        </div>
                        <div id="vid_params_mount"></div>
                    </div>
                </details>
            </section>
        </div>
    `;

    const paramsMount = root.querySelector('#vid_params_mount');
    if (paramsMount) {
        mountParamGroupsEditor(paramsMount, {
            apiPrompt: vcfg.workflowApiPrompt,
            nodeSchemas: vcfg.workflowNodeSchemas,
            textSlotsMeta: vcfg.textSlotsMeta,
            paramOverrides: vcfg.paramOverrides || {},
            onOverrideChange: (slotId, val, isReset) => {
                store.updateConfig(c => {
                    if (isReset) delete c.video.paramOverrides[slotId];
                    else c.video.paramOverrides[slotId] = val;
                });
            },
        });
    }

    bindVideoMediaPanel(root.querySelector('.qin-video-inputs'), {
        draft: mediaDraft, settings: mediaSettings, isCloud: isCloudVid, config: cfg, workspaceId: store.auth.user?.userId,
    });

    const mediaBindings = root.querySelector('#vid_media_bindings');
    mediaBindings?.addEventListener('toggle', () => {
        if (mediaBindings.isConnected) mediaDraft.bindingsOpen = mediaBindings.open;
    });
    root.querySelector('#vid_jump_to_bindings')?.addEventListener('click', () => {
        if (mediaBindings) mediaBindings.open = true;
        const target = mediaBindings?.querySelector('summary') || root.querySelector('#vid_import_json_btn');
        target?.focus({ preventScroll: true });
        target?.scrollIntoView({ block: 'nearest' });
    });
    const setMediaBindings = (key, value) => {
        mediaDraft.bindingsOpen = true;
        store.updateConfig(config => {
            const next = { ...config.video.mediaBindings };
            if (value === undefined) delete next[key];
            else next[key] = value;
            config.video.mediaBindings = next;
        }, { immediate: true });
    };
    for (const select of root.querySelectorAll('[data-video-bind-single]')) {
        select.addEventListener('change', () => setMediaBindings(select.dataset.videoBindSingle, select.value === 'auto' ? undefined : select.value));
    }
    for (const list of root.querySelectorAll('[data-video-bind-list]')) {
        list.addEventListener('change', () => {
            const slots = [...list.querySelectorAll('input:checked:not(:disabled)')].map(input => input.value);
            setMediaBindings(list.dataset.videoBindList, slots);
        });
    }
    for (const button of root.querySelectorAll('[data-video-bind-reset]')) {
        button.addEventListener('click', () => setMediaBindings(button.dataset.videoBindReset, undefined));
    }

    root.querySelector('#vid_prompt')?.addEventListener('input', e => {
        store.config.studioDraft.videoPrompt = e.target.value;
        store.scheduleSave(false);
    });
    root.querySelector('#vid_size_mode_seg')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-vmode]');
        if (btn) store.updateConfig(c => (c.video.sizeMode = btn.dataset.vmode));
    });
    root.querySelector('#vid_scale_btns')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-scale]');
        if (btn) store.updateConfig(c => (c.video.resolutionScale = Number(btn.dataset.scale)));
    });
    root.querySelector('#vid_scale_input')?.addEventListener('change', e => {
        store.updateConfig(c => (c.video.resolutionScale = Math.min(4, Math.max(0.1, Number(e.target.value) || 0.5))));
    });
    root.querySelector('#vid_size_preset')?.addEventListener('change', e => {
        const p = VIDEO_RESOLUTION_PRESETS[e.target.value];
        if (p) store.updateConfig(c => { c.video.width = p.width; c.video.height = p.height; });
    });
    root.querySelector('#vid_width')?.addEventListener('change', e => {
        store.updateConfig(c => { const v = Number(e.target.value) || 480; c.video.width = c.video.align32 !== false ? snapToMultiple(v, 32, 480) : v; });
    });
    root.querySelector('#vid_height')?.addEventListener('change', e => {
        store.updateConfig(c => { const v = Number(e.target.value) || 832; c.video.height = c.video.align32 !== false ? snapToMultiple(v, 32, 832) : v; });
    });
    root.querySelector('#vid_align32')?.addEventListener('change', e => store.updateConfig(c => (c.video.align32 = e.target.checked)));
    root.querySelector('#vid_resize_frame')?.addEventListener('change', e => store.updateConfig(c => (c.video.resizeInputFrame = e.target.checked)));
    root.querySelector('#vid_ovr_len')?.addEventListener('change', e => store.updateConfig(c => (c.video.overrideLength = e.target.checked)));
    root.querySelector('#vid_frame_count')?.addEventListener('change', e => store.updateConfig(c => (c.video.frameCount = Math.max(1, Number(e.target.value) || 81))));
    root.querySelector('#vid_ovr_fps')?.addEventListener('change', e => store.updateConfig(c => (c.video.overrideFps = e.target.checked)));
    root.querySelector('#vid_fps')?.addEventListener('change', e => store.updateConfig(c => (c.video.fps = Math.max(1, Number(e.target.value) || 16))));
    bindTrustHints(root);
    root.querySelector('#vid_comfy_url')?.addEventListener('change', e => {
        store.updateConfig(c => (c.video.comfyUrl = e.target.value.trim()), { immediate: true, topic: 'engines_silent' });
        syncClientUrls();
    });
    root.querySelector('#vid_pos_prefix')?.addEventListener('change', e => store.updateConfig(c => (c.video.positivePrefix = e.target.value)));
    root.querySelector('#vid_pos_suffix')?.addEventListener('change', e => store.updateConfig(c => (c.video.positiveSuffix = e.target.value)));

    root.querySelector('#vid_capture_btn')?.addEventListener('click', async () => {
        syncClientUrls();
        try {
            showToast(t("正在从视频 ComfyUI 端捕获工作流...", "Capturing workflow from the ComfyUI video endpoint..."), 'info');
            const cap = await videoComfyClient.captureAndAlignWorkflow('auto');
            await applyWorkflowToStore('video', cap.apiPrompt, {
                sourceLabel: cap.sourceLabel || '捕获的视频工作流',
                sourceKey: cap.sourceKey || '',
                objectInfo: cap.objectInfo,
            });
            showToast(t(`已捕获视频工作流：${cap.sourceLabel || t("当前运行流", "Current workflow")}`, t.format`Captured video workflow: ${cap.sourceLabel || t("当前运行流", "Current workflow")}`), 'success');
        } catch (err) {
            showToast(err?.message || t("捕获视频工作流失败", "Failed to capture video workflow"), 'error', 5000);
        }
    });

    const wfFileInput = root.querySelector('#vid_wf_file');
    root.querySelector('#vid_import_json_btn')?.addEventListener('click', () => wfFileInput?.click());
    wfFileInput?.addEventListener('change', async () => {
        const f = wfFileInput.files?.[0];
        if (f) await ctx.importWorkflowFile(f, 'video');
    });

    root.querySelector('#vid_sync_schema_btn')?.addEventListener('click', async () => {
        if (!store.config.video.workflowApiPrompt) return showToast(t("请先载入视频工作流", "Load a video workflow first"), 'warn');
        syncClientUrls();
        try {
            const info = await videoComfyClient.getObjectInfo(true);
            await applyWorkflowToStore('video', store.config.video.workflowApiPrompt, {
                sourceLabel: store.config.video.workflowSourceLabel,
                objectInfo: info,
            });
            showToast(t("已同步视频端 /object_info 节点定义", "Synced video /object_info node definitions"), 'success');
        } catch (err) {
            showToast(t(`同步失败：${err?.message || err}`, t.format`Sync failed: ${err?.message || err}`), 'error');
        }
    });

    root.querySelector('#vid_open_workshop')?.addEventListener('click', () => {
        // 把当前视频工作流带进节点工坊（未载入则打开空白/上次的画布）
        if (store.config.video?.workflowApiPrompt) openGraphInWorkshop(store.config.video.workflowApiPrompt, store.config.video.workflowSourceLabel || '视频工作流');
        ctx.navigate('workshop');
    });
    root.querySelector('#vid_engine_seg')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-veng]');
        if (btn) store.updateConfig(c => (c.videoEngine = btn.dataset.veng), { immediate: true });
    });
    root.querySelector('#vid_go_cloud_cfg')?.addEventListener('click', () => ctx.navigateEnginesTab('cloud'));
    root.querySelector('#vid_go_prompt_cfg')?.addEventListener('click', () => ctx.navigatePromptsTab('video'));
    root.querySelector('#vid_cloud_profile_sel')?.addEventListener('change', e => {
        store.updateConfig(c => (c.cloud.activeVideoProfileId = e.target.value), { immediate: true });
    });
    root.querySelector('#vid_cloud_dur')?.addEventListener('change', e => {
        store.updateConfig(c => {
            const p = c.cloud.videoProfiles.find(x => x.id === activeCloudVid?.id);
            if (p) p.duration = Math.min(maxCloudDuration, Math.max(minCloudDuration, Number(e.target.value) || cloudDuration));
        }, { immediate: true });
    });
    root.querySelector('#vid_cloud_res')?.addEventListener('change', e => {
        store.updateConfig(c => {
            const p = c.cloud.videoProfiles.find(x => x.id === activeCloudVid?.id);
            if (p) p.resolution = e.target.value.trim();
        }, { immediate: true });
    });
    root.querySelector('#vid_cloud_ratio')?.addEventListener('change', e => {
        store.updateConfig(c => {
            const p = c.cloud.videoProfiles.find(x => x.id === activeCloudVid?.id);
            if (p) p.aspectRatio = e.target.value.trim();
        }, { immediate: true });
    });
    for (const field of ['width', 'height']) {
        root.querySelector(`#vid_cloud_${field}`)?.addEventListener('change', event => {
            store.updateConfig(c => {
                const p = c.cloud.videoProfiles.find(item => item.id === activeCloudVid?.id);
                if (p) p[field] = Math.max(0, Math.trunc(Number(event.target.value) || 0));
            }, { immediate: true });
        });
    }

    root.querySelector('#vid_generate_btn')?.addEventListener('click', () => {
        const promptVal = root.querySelector('#vid_prompt')?.value || '';
        if (store.config !== cfg) return;
        try {
            const { hasMedia, input } = videoMediaTaskInputs(mediaDraft, mediaSettings, isCloudVid);
            if (!isCloudVid && !vcfg.workflowApiPrompt) throw new Error(t('请先载入视频工作流。', 'Load a video workflow first.'));
            if (isCloudVid && !activeCloudVid) throw new Error(t('请先配置云端视频档案。', 'Configure a cloud video profile first.'));
            if (isCloudVid && !hasMedia && !promptVal.trim()) throw new Error(t('请输入视频提示词或添加素材。', 'Enter a video prompt or add media.'));
            if (customCloud && Boolean(activeCloudVid.width) !== Boolean(activeCloudVid.height)) {
                throw new Error(t('像素宽度和高度需一起填写。', 'Enter both width and height.'));
            }
            queueEngine.enqueueVideo({
                prompt: promptVal, ...input, sourceTag: 'video',
                ...(isCloudVid ? { cloudVideoProfileId: activeCloudVid.id, duration: cloudDuration, resolution: cloudResolution } : {}),
                ...(customCloud ? { width: activeCloudVid.width, height: activeCloudVid.height } : {}),
            });
            showToast(isCloudVid ? t('云端视频任务已加入队列', 'Cloud video task queued') : t('视频任务已加入队列', 'Video task queued'), 'info');
        } catch (error) {
            showToast(error.message, 'warn');
        }
    });

    root.querySelector('#vid_stop_active')?.addEventListener('click', () => {
        if (runningVid) {
            queueEngine.cancelTask(runningVid.id);
            showToast(t("已中断视频渲染", "Video rendering interrupted"), 'warn');
        }
    });

    mountVideoThumbnails(root);

    root.querySelector('#vid_play_btn')?.addEventListener('click', () => {
        const stage = root.querySelector('#vid_player_stage');
        const poster = stage?.querySelector('[data-video-thumbnail-image]:not([hidden])');
        if (stage && activeVid) mountSingleActiveVideo(stage, activeVid.url, poster?.currentSrc || poster?.src || '');
    });

    root.querySelector('#vid_filmstrip')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-vid-id]');
        if (!btn) return;
        releaseActiveInlineVideo();
        const found = store.gallery.find(x => x.id === btn.dataset.vidId);
        if (found) {
            store.activeVideoItem = found;
            store.emit('stage');
        }
    });
}
