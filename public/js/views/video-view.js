/**
 * 视图：图生视频工坊（Video I2V Studio）—— 全矢量 SVG + 极简克制排版
 */

import {
    VIDEO_RESOLUTION_PRESETS,
    computeScaledVideoSize,
    snapToMultiple,
    detectVideoWorkflowTargets,
} from '../core/workflow-analyzer.js';
import { t } from '../i18n.js';
import { store } from '../state.js';
import { queueEngine, videoComfyClient, syncClientUrls, formatQueueStageText } from '../queue-engine.js';
import {
    escapeHtml,
    inspectAndResizeImage,
    readFileAsDataUrl,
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
import { CUSTOM_MEDIA_PROTOCOL, cloudReferenceSettings, mediaDimensionsLabel, mediaFileExtension, parseCloudMediaUrls } from '../core/cloud-media-inputs.js';

const cloudVideoMaterials = new WeakMap();

function getCloudVideoMaterials(config, profileId) {
    let profiles = cloudVideoMaterials.get(config);
    if (!profiles) cloudVideoMaterials.set(config, profiles = new Map());
    if (!profiles.has(profileId)) profiles.set(profileId, { referenceDataUrls: [] });
    return profiles.get(profileId);
}

function renderCloudVideoMaterials(settings, materials) {
    if (!settings || settings.firstFrame !== 'url' && settings.lastFrame === 'none' && settings.images === 'none') return '';
    const url = (field, label) => `<label class="qin-field"><span>${label}</span>
        <input class="qin-input mono" type="url" data-cloud-video-material="${field}" value="${escapeHtml(materials[field] || '')}" placeholder="https://…" /></label>`;
    return `<div class="qin-box qin-field" id="vid_cloud_material">
        <strong>${t("视频素材", "Video inputs")}</strong>
        ${settings.firstFrame === 'url' ? url('firstFrameUrl', t("首帧公网链接", "First frame public URL")) : ''}
        ${settings.lastFrame === 'url' ? url('lastFrameUrl', t("尾帧公网链接", "Last frame public URL")) : ''}
        ${settings.lastFrame === 'data_url' ? `<label class="qin-field"><span>${t("尾帧图片", "Last frame image")}</span>
            <input type="file" accept="image/*" id="vid_cloud_last_frame" /></label>
            <div class="qin-field-bar"><span class="qin-meta-dim" id="vid_cloud_last_label">${escapeHtml(materials.lastFrameBlob?.name || t("尚未选择", "None selected"))}</span>
            <button class="qin-btn-xs" type="button" id="vid_cloud_clear_last">${t("移除尾帧", "Remove last frame")}</button></div>` : ''}
        ${settings.maxImages > 0 ? settings.images === 'url' ? `<label class="qin-field"><span>${t(`参考图公网链接（最多 ${settings.maxImages} 张）`, t.format`Public reference image URLs (up to ${settings.maxImages})`)}</span>
            <textarea class="qin-textarea mono" data-cloud-video-material="referenceUrlsText" rows="3" placeholder="${t("每行一条", "One URL per line")}">${escapeHtml(materials.referenceUrlsText || '')}</textarea></label>`
            : settings.images === 'data_url' ? `<label class="qin-field"><span>${t(`参考图片（最多 ${settings.maxImages} 张）`, t.format`Reference images (up to ${settings.maxImages})`)}</span>
                <input type="file" multiple accept="image/*" id="vid_cloud_ref_files" /></label>
                <div class="qin-field-bar"><span class="qin-meta-dim" id="vid_cloud_ref_status">${t(`已选择 ${materials.referenceDataUrls.length} 张`, t.format`${materials.referenceDataUrls.length} images selected`)}</span>
                <button class="qin-btn-xs" type="button" id="vid_cloud_clear_refs">${t("清空参考图", "Clear references")}</button></div>` : '' : ''}
    </div>`;
}

export function renderVideoView(root, ctx) {
    const cfg = store.config;
    const vcfg = cfg.video;
    const src = store.videoStageSource;
    const activeVid = store.activeVideoItem;
    const snap = queueEngine.getSnapshot();
    const runningVid = snap.runningTasks.find(task => task.kind === 'video');
    const videoGallery = store.gallery.filter(x => x.mediaType === 'video').slice(0, 20);
    const imageChoices = store.gallery.filter(x => x.mediaType !== 'video').slice(0, 16);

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

    const videoTargets = vcfg.workflowApiPrompt ? detectVideoWorkflowTargets(vcfg.workflowApiPrompt) : null;
    const effectiveUrl = store.getEffectiveVideoComfyUrl();
    const isCloudVid = cfg.videoEngine === 'cloud_api';
    const activeCloudVid = store.getActiveCloudVideoProfile();
    const customCloud = isCloudVid && activeCloudVid?.protocol === CUSTOM_MEDIA_PROTOCOL;
    const cloudMaterialsSettings = customCloud ? cloudReferenceSettings(activeCloudVid) : null;
    const cloudMaterials = customCloud ? getCloudVideoMaterials(cfg, activeCloudVid.id) : null;
    const customSizing = customCloud ? activeCloudVid?.protocolConfig?.sizing : null;
    const resolutionChoices = customSizing?.resolutions || ['480p', '720p', '768P', '1080p', '1080P'];
    const ratioChoices = [['auto', t("自动（按首帧）", "Auto (first frame)")], ...(customSizing?.ratios || ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9']).map(ratio => [ratio, ratio])];
    const showLocalFrame = !customCloud || cloudMaterialsSettings.firstFrame === 'data_url';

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
                                    <input type="number" class="qin-input mono" id="vid_cloud_dur" value="${escapeHtml(activeCloudVid?.duration ?? 5)}" ${customCloud ? 'min="0.1" step="any"' : 'min="2" max="30"'} style="height:30px;" />
                                </label>
                                ${!customCloud || customSizing?.resolutions?.length ? `<label class="qin-field">
                                    <span>${t("清晰度", "Quality")}</span>
                                    <select class="qin-select" id="vid_cloud_res" style="height:30px;">
                                        ${resolutionChoices
                                            .map(r => `<option value="${escapeHtml(r)}" ${String(activeCloudVid?.resolution || customSizing?.defaultResolution || '720p') === r ? 'selected' : ''}>${escapeHtml(r)}</option>`)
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

                ${customCloud ? renderCloudVideoMaterials(cloudMaterialsSettings, cloudMaterials) : ''}
                ${showLocalFrame ? `<div class="qin-box" style="margin-top:0;">
                    <div class="qin-field-bar">
                        <span>1. ${isCloudVid ? t("视频首帧（可选：留空即纯文生视频 T2V）", "First frame (optional: leave blank for text-to-video)") : t("选择视频首帧（拖拽本地图片或从图库点选）", "Choose first frame (drop a local image or select from gallery)")}</span>
                        <div class="qin-btn-group">
                            ${src?.url && isCloudVid ? `<button type="button" class="qin-btn-xs is-danger" id="vid_clear_frame">${t("清空首帧", "Clear first frame")}</button>` : ''}
                            <button type="button" class="qin-btn-xs" id="vid_pick_local">${icon('upload', 12)} ${t("选择本地图", "Choose local image")}</button>
                        </div>
                        <input type="file" id="vid_local_file" accept="image/*" hidden />
                    </div>
                    <div class="qin-i2v-frame-box" id="vid_frame_drop">
                        ${
                            src?.url
                                ? `<img src="${escapeHtml(src.url)}" class="qin-i2v-frame-thumb" alt="first frame" />
                                   <div class="qin-i2v-frame-info">
                                        <div class="qin-i2v-frame-name">${escapeHtml(src.label || t("已选首帧", "First frame selected"))}</div>
                                        <div class="qin-meta-dim mono">${t("原图：", "Source: ")}${src.width || '?'} × ${src.height || '?'}</div>
                                        ${isCloudVid ? '' : `<div class="qin-badge is-accent" style="margin-top:6px;">${t("输出：", "Output: ")}${calcSize.width} × ${calcSize.height} ${vcfg.resizeInputFrame !== false ? t("(同步缩放)", "(rescaled)") : t("(原尺寸)", "(original size)")}</div>`}
                                   </div>`
                                : `<div class="qin-i2v-frame-empty">${t("拖拽图片到此处作为首帧，或从下方资产库快捷点选", "Drop an image here as the first frame, or select one from the gallery below")}</div>`
                        }
                    </div>
                    ${
                        imageChoices.length > 0
                            ? `<div class="qin-mini-strip" id="vid_img_picker">
                                ${imageChoices
                                    .map(
                                        it => `
                                    <button type="button" class="qin-film-item is-sm ${src?.itemId === it.id ? 'is-active' : ''}" data-pick-img="${escapeHtml(it.id)}" title="${escapeHtml(it.prompt.slice(0, 60))}">
                                        <img src="${escapeHtml(it.url)}" loading="lazy" alt="pick" />
                                    </button>
                                `,
                                    )
                                    .join('')}
                            </div>`
                            : ''
                    }
                </div>` : ''}

                <div class="qin-field" style="margin-top:12px;">
                    <div class="qin-field-bar" style="flex-wrap:wrap;">
                        <label for="vid_prompt">${t("2. 视频动作与运镜提示词", "2. Motion and camera prompt")}</label>
                        <button type="button" class="qin-btn-xs" id="vid_go_prompt_cfg">${t("视频提示词设置", "Video prompt settings")} ${icon('arrowRight', 12)}</button>
                    </div>
                    <textarea id="vid_prompt" class="qin-textarea" rows="3" placeholder="slow dolly in, hair swaying gently in the evening breeze, smooth cinematic motion...">${escapeHtml(cfg.studioDraft?.videoPrompt || '')}</textarea>
                </div>

                ${
                    !isCloudVid
                        ? `
                <div class="qin-box">
                    <div class="qin-field-bar">
                        <span>${t("3. 分辨率与帧率", "3. Resolution and frame rate")}</span>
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

                <div class="qin-box">
                    <div class="qin-field-bar">
                        <span>${t("4. 视频工作流与独立端口", "4. Video workflow and endpoint")}</span>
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
                    ${
                        videoTargets?.imageInputNodes?.length > 1
                            ? `<label class="qin-field" style="margin-top:8px;">
                                <span>${t("首帧注入 LoadImage 节点", "First frame LoadImage node")}</span>
                                <select class="qin-select" id="vid_input_node">
                                    ${videoTargets.imageInputNodes
                                        .map(
                                            n =>
                                                `<option value="${escapeHtml(n.nodeId)}" ${String(vcfg.inputImageNodeId) === String(n.nodeId) ? 'selected' : ''}>#${escapeHtml(n.nodeId)} ${escapeHtml(n.title)}</option>`,
                                        )
                                        .join('')}
                                </select>
                            </label>`
                            : ''
                    }
                </div>
                `
                        : ''
                }

                <div class="qin-gen-actions" style="margin-top:14px;">
                    <button type="button" class="qin-btn qin-btn-primary qin-btn-lg" id="vid_generate_btn" style="flex:1;">
                        ${icon('play', 14)} ${
                            isCloudVid
                                ? t(`云端生成视频 (${escapeHtml(activeCloudVid?.model || t("未填模型", "No model set"))}${customCloud ? '' : src?.url ? t(" · 图生视频", " · Image-to-video") : t(" · 文生视频", " · Text-to-video")})`, t.format`Generate cloud video (${escapeHtml(activeCloudVid?.model || t("未填模型", "No model set"))}${customCloud ? '' : src?.url ? t(" · 图生视频", " · Image-to-video") : t(" · 文生视频", " · Text-to-video")})`)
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
                                <p>${t("选一张首帧，配好 ComfyUI 视频工作流（Wan2.2 / LTX / Hunyuan）后生成。", "Choose a first frame and configure a ComfyUI video workflow (Wan2.2 / LTX / Hunyuan), then generate.")}</p>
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

    const handleLocalFrame = async file => {
        if (!file) return;
        try {
            const dataUrl = await readFileAsDataUrl(file);
            const info = await inspectAndResizeImage(file, { shouldResize: false });
            store.videoStageSource = {
                url: dataUrl,
                blob: file,
                width: info.naturalWidth,
                height: info.naturalHeight,
                itemId: '',
                label: file.name,
            };
            store.emit('video_source');
            showToast(t(`已载入首帧：${file.name} (${info.naturalWidth}×${info.naturalHeight})`, t.format`Loaded first frame: ${file.name} (${info.naturalWidth}×${info.naturalHeight})`), 'success');
        } catch (err) {
            showToast(err?.message || t("首帧图片读取失败", "Failed to read first frame"), 'error');
        }
    };

    const localInput = root.querySelector('#vid_local_file');
    root.querySelector('#vid_pick_local')?.addEventListener('click', () => localInput?.click());
    localInput?.addEventListener('change', () => handleLocalFrame(localInput.files?.[0]));

    const frameDrop = root.querySelector('#vid_frame_drop');
    frameDrop?.addEventListener('dragover', e => { e.preventDefault(); frameDrop.classList.add('is-dragover'); });
    frameDrop?.addEventListener('dragleave', () => frameDrop.classList.remove('is-dragover'));
    frameDrop?.addEventListener('drop', e => {
        e.preventDefault();
        frameDrop.classList.remove('is-dragover');
        handleLocalFrame(e.dataTransfer?.files?.[0]);
    });

    root.querySelectorAll('[data-cloud-video-material]').forEach(field => field.addEventListener('input', () => {
        cloudMaterials[field.dataset.cloudVideoMaterial] = field.value;
    }));
    const lastFrameInput = root.querySelector('#vid_cloud_last_frame');
    const lastFrameLabel = root.querySelector('#vid_cloud_last_label');
    lastFrameInput?.addEventListener('change', () => {
        cloudMaterials.lastFrameBlob = lastFrameInput.files?.[0] || null;
        lastFrameLabel.textContent = cloudMaterials.lastFrameBlob?.name || t("尚未选择", "None selected");
    });
    root.querySelector('#vid_cloud_clear_last')?.addEventListener('click', () => {
        cloudMaterials.lastFrameBlob = null;
        lastFrameInput.value = '';
        lastFrameLabel.textContent = t("尚未选择", "None selected");
    });
    const referencesInput = root.querySelector('#vid_cloud_ref_files');
    const referencesStatus = root.querySelector('#vid_cloud_ref_status');
    const resetReferences = () => {
        cloudMaterials.referenceDataUrls = [];
        referencesInput.value = '';
        referencesStatus.textContent = t("已选择 0 张", "0 images selected");
    };
    referencesInput?.addEventListener('change', async () => {
        const files = [...(referencesInput.files || [])];
        if (files.length > cloudMaterialsSettings.maxImages) {
            showToast(t(`当前档案最多接受 ${cloudMaterialsSettings.maxImages} 张参考图。`, t.format`The current profile accepts up to ${cloudMaterialsSettings.maxImages} reference images.`), 'warn');
            return;
        }
        const upload = Promise.all(files.map(readFileAsDataUrl));
        cloudMaterials.loadingReferences = upload;
        try {
            const urls = await upload;
            if (cloudMaterials.loadingReferences !== upload) return;
            cloudMaterials.referenceDataUrls = urls;
            referencesStatus.textContent = t(`已选择 ${urls.length} 张`, t.format`${urls.length} images selected`);
        } catch (err) {
            if (cloudMaterials.loadingReferences === upload) showToast(err.message, 'error');
        } finally {
            if (cloudMaterials.loadingReferences === upload) delete cloudMaterials.loadingReferences;
        }
    });
    root.querySelector('#vid_cloud_clear_refs')?.addEventListener('click', () => {
        delete cloudMaterials.loadingReferences;
        resetReferences();
    });

    root.querySelector('#vid_img_picker')?.addEventListener('click', async e => {
        const btn = e.target.closest('[data-pick-img]');
        if (!btn) return;
        const item = store.gallery.find(x => x.id === btn.dataset.pickImg);
        if (item) await ctx.sendItemToVideo(item, { staySilent: true });
    });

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
    root.querySelector('#vid_comfy_url')?.addEventListener('change', e => {
        store.updateConfig(c => (c.video.comfyUrl = e.target.value.trim()), { immediate: true });
        syncClientUrls();
    });
    root.querySelector('#vid_input_node')?.addEventListener('change', e => store.updateConfig(c => (c.video.inputImageNodeId = e.target.value)));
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
    root.querySelector('#vid_clear_frame')?.addEventListener('click', () => {
        store.videoStageSource = null;
        store.emit('video_source');
    });
    root.querySelector('#vid_cloud_profile_sel')?.addEventListener('change', e => {
        store.updateConfig(c => (c.cloud.activeVideoProfileId = e.target.value), { immediate: true });
    });
    root.querySelector('#vid_cloud_dur')?.addEventListener('change', e => {
        store.updateConfig(c => {
            const p = c.cloud.videoProfiles.find(x => x.id === activeCloudVid?.id);
            if (p) p.duration = customCloud ? Math.max(0.1, Number(e.target.value) || 5) : Math.max(2, Math.min(30, Number(e.target.value) || 5));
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
        const isCloudMode = store.config.videoEngine === 'cloud_api';
        const frame = showLocalFrame ? store.videoStageSource : null;
        if (!isCloudMode && !frame) return showToast(t("请先选择或拖入首帧图片", "Choose or drop a first frame image first"), 'warn');
        if (cloudMaterials?.loadingReferences) return showToast(t("参考图仍在读取，请稍候。", "Reference images are still loading. Please wait."), 'warn');
        let cloudInputs = {};
        if (cloudMaterials) {
            try {
                cloudInputs = {
                    firstFrameUrl: cloudMaterialsSettings.firstFrame === 'url' ? parseCloudMediaUrls(cloudMaterials.firstFrameUrl, 1)[0] : undefined,
                    lastFrameUrl: cloudMaterialsSettings.lastFrame === 'url' ? parseCloudMediaUrls(cloudMaterials.lastFrameUrl, 1)[0] : undefined,
                    lastFrameBlob: cloudMaterialsSettings.lastFrame === 'data_url' ? cloudMaterials.lastFrameBlob : undefined,
                    cloudRefUrls: cloudMaterialsSettings.images === 'url' ? parseCloudMediaUrls(cloudMaterials.referenceUrlsText, cloudMaterialsSettings.maxImages) : undefined,
                    cloudRefDataUrls: cloudMaterialsSettings.images === 'data_url' ? cloudMaterials.referenceDataUrls : undefined,
                    width: activeCloudVid.width,
                    height: activeCloudVid.height,
                };
                if (Boolean(cloudInputs.width) !== Boolean(cloudInputs.height)) throw new Error(t("像素宽度和高度需一起填写。", "Enter both width and height."));
            } catch (err) {
                return showToast(err.message, 'warn');
            }
        }
        if (isCloudMode && !frame && !promptVal.trim() && !cloudInputs.firstFrameUrl && !cloudInputs.lastFrameUrl &&
            !cloudInputs.lastFrameBlob && !cloudInputs.cloudRefUrls?.length && !cloudInputs.cloudRefDataUrls?.length) {
            return showToast(t("请输入视频提示词或添加素材。", "Enter a video prompt or add media."), 'warn');
        }
        queueEngine.enqueueVideo({
            prompt: promptVal,
            sourceImageUrl: frame?.url || '',
            sourceImageBlob: frame?.blob || null,
            sourceItemId: frame?.itemId || '',
            sourceWidth: frame?.width || 0,
            sourceHeight: frame?.height || 0,
            ...cloudInputs,
            sourceTag: 'video',
        });
        showToast(isCloudMode ? t("云端视频任务已加入队列，请留意实时轮询进度", "Cloud video task queued. Check live polling progress.") : t("图生视频任务已加入串行队列", "Image-to-video task queued"), 'info');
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
