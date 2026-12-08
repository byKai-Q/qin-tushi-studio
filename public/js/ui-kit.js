/**
 * Qin图视工作室 —— 共享 UI 工具（Toast 通知、高清灯箱、A/B 卷帘对比、PNG/JSON 透视镜）
 * 全部采用精细线性 SVG 图标，零 Emoji。
 */

import { escapeHtml, copyTextToClipboard, formatDurationMs, formatBytes, inspectDroppedFile } from './canvas-utils.js';
import { t } from './i18n.js';
import { formatQueueStageText } from './queue-engine.js';
import { icon } from './icons.js';
import { EASE_OUT, MOTION_MS, dismissElement, prefersReducedMotion } from './motion.js';

let toastContainer = null;

function ensureToastContainer() {
    if (!toastContainer || !document.body.contains(toastContainer)) {
        toastContainer = document.createElement('div');
        toastContainer.className = 'qin-toast-stack';
        document.body.appendChild(toastContainer);
    }
    return toastContainer;
}

/**
 * @param {string} message
 * @param {'info'|'success'|'warn'|'error'} [type]
 * @param {number} [duration] 毫秒；0 表示不自动消失
 * @param {{ action?: { label: string, run: () => void } }} [opts] 通知右侧的操作按钮，点了先执行再关闭
 */
export function showToast(message, type = 'info', duration = 3200, { action } = {}) {
    const stack = ensureToastContainer();
    const el = document.createElement('div');
    el.className = `qin-toast qin-toast-${type}`;
    const icoName =
        type === 'success' ? 'check' : type === 'error' ? 'x' : type === 'warn' ? 'alert' : 'info';
    el.innerHTML = `<span class="qin-toast-icon">${icon(icoName, 14)}</span><span class="qin-toast-msg">${escapeHtml(message)}</span>${
        action?.label ? `<button type="button" class="qin-toast-action">${escapeHtml(action.label)}</button>` : ''
    }`;
    // 入场由 CSS @starting-style 完成；其它通知被新通知顶起时平滑让位
    const settle = flipToastStack(stack);
    stack.appendChild(el);
    settle();

    let timer = 0;
    const remove = () => {
        if (el.classList.contains('is-leaving')) return;
        clearTimeout(timer);
        el.classList.add('is-leaving');
        const finish = () => {
            const settleRest = flipToastStack(stack, el);
            el.remove();
            settleRest();
        };
        if (prefersReducedMotion() || typeof el.animate !== 'function') return finish();
        el.animate([{ opacity: 0, translate: '14px 0', scale: '0.98' }], { duration: MOTION_MS.fast, easing: EASE_OUT, fill: 'forwards' })
            .finished.then(finish, finish);
    };
    el.addEventListener('click', event => {
        if (action?.run && event.target.closest('.qin-toast-action')) {
            try {
                action.run();
            } catch (err) {
                console.error(err);
            }
        }
        remove();
    });
    if (duration > 0) timer = setTimeout(remove, duration);
}

/**
 * FLIP：先记下现有通知的位置，DOM 变化后调用返回的函数，让它们从旧位置滑到新位置。
 * 用 transform + composite:'add' 叠加在入场用的 translate 之上，连续弹出多条也不会互相打断。
 */
function flipToastStack(stack, exclude = null) {
    if (prefersReducedMotion()) return () => {};
    const before = new Map();
    for (const node of stack.children) {
        if (node !== exclude) before.set(node, node.getBoundingClientRect().top);
    }
    return () => {
        for (const [node, top] of before) {
            if (!node.isConnected) continue;
            const dy = top - node.getBoundingClientRect().top;
            if (Math.abs(dy) < 0.5) continue;
            node.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: MOTION_MS.base, easing: EASE_OUT, composite: 'add' });
        }
    };
}

/**
 * 舞台骨架屏的占位画幅（宽 / 高）：任务请求的宽高 → 比例字符串（16:9、1024x768）→ 源图尺寸 → 兜底参数。
 * 极端长条画幅收敛到 0.42–2.4，占位形状始终看得清。
 */
export function stageAspect(task, fallback = [1, 1]) {
    const pairs = [
        [task?.width, task?.height],
        /^\s*(\d+(?:\.\d+)?)\s*[:x×]\s*(\d+(?:\.\d+)?)\s*$/.exec(String(task?.aspectRatio || task?.size || ''))?.slice(1) || [],
        [task?.sourceWidth, task?.sourceHeight],
        fallback,
    ];
    for (const [w, h] of pairs) {
        if (Number(w) > 0 && Number(h) > 0) return Math.min(2.4, Math.max(0.42, Number(w) / Number(h)));
    }
    return 1;
}

/**
 * 还没有成品时的舞台骨架屏：按请求画幅占位，一道流光扫过，阶段文字带流光。
 * data-live-task / data-live-stage / data-live-percent 让进度心跳只改文字，不整块重绘。
 */
export function renderStageSkeleton(task, ratio) {
    const r = Number(ratio) > 0 ? Number(ratio).toFixed(4) : '1';
    return `<div class="qin-stage-skeleton" data-live-task="${escapeHtml(task.id)}">
        <div class="qin-skeleton qin-stage-skeleton-frame" style="width:min(100%, calc(min(44vh, 340px) * ${r}));aspect-ratio:${r};"></div>
        <div class="qin-stage-skeleton-caption">
            <span class="qin-shimmer-text" data-live-stage>${escapeHtml(formatQueueStageText(task))}</span>
            <span class="qin-num-slot" data-live-percent>${Number(task.progress) || 0}%</span>
        </div>
    </div>`;
}

/**
 * 打开高清作品灯箱（支持图片/视频、完整正负面复制、元信息、送去导演画布精修与转视频）
 */
export function openLightbox(item, actions = {}) {
    if (!item) return;
    const old = document.getElementById('qin_lightbox_modal');
    if (old) old.remove();

    const modal = document.createElement('div');
    modal.id = 'qin_lightbox_modal';
    modal.className = 'qin-modal-backdrop';
    const isVideo = item.mediaType === 'video';
    const generationDuration = formatDurationMs(item.durationMs);

    modal.innerHTML = `
        <div class="qin-lightbox-shell">
            <div class="qin-lightbox-stage">
                ${
                    isVideo
                        ? `<video src="${escapeHtml(item.url)}" controls autoplay loop playsinline class="qin-lightbox-media"></video>`
                        : `<img src="${escapeHtml(item.url)}" alt="preview" class="qin-lightbox-media" />`
                }
            </div>
            <aside class="qin-lightbox-info">
                <div class="qin-lightbox-header">
                    <div class="qin-inline-row" style="gap:8px;">
                        <span class="qin-badge is-accent">${isVideo ? t("图生视频", "Image-to-video") : escapeHtml(item.engine || 'ComfyUI')}</span>
                        <span class="qin-meta-dim mono">${item.width || '?'} × ${item.height || '?'}</span>
                    </div>
                    <button type="button" class="qin-icon-btn" data-close="1" title="${t("关闭 (Esc)", "Close (Esc)")}">${icon('x', 15)}</button>
                </div>

                <div class="qin-kv-grid">
                    <div class="qin-kv"><span>${t("模型 / 工作流", "Model / workflow")}</span><strong>${escapeHtml(item.modelLabel || item.workflowLabel || t("默认", "Default"))}</strong></div>
                    <div class="qin-kv"><span>${t("随机种子", "Seed")}</span><strong class="mono">${item.seed ?? '—'}</strong></div>
                    <div class="qin-kv"><span>${t("生成耗时", "Generation time")}</span><strong class="qin-generation-time">${generationDuration === '—' ? t("未记录", "Not recorded") : generationDuration}</strong></div>
                    <div class="qin-kv"><span>${t("文件体积", "File size")}</span><strong>${formatBytes(item.sizeBytes)}</strong></div>
                    ${item.frameCount ? `<div class="qin-kv"><span>${t("帧数 / FPS", "Frames / FPS")}</span><strong>${item.frameCount} ${t("帧", "frames")} / ${item.fps || '?'} fps</strong></div>` : ''}
                </div>

                <div class="qin-lightbox-section">
                    <div class="qin-lightbox-sec-head">
                        <span>${t("正向提示词（完整合并）", "Positive prompt (fully merged)")}</span>
                        <button type="button" class="qin-btn-xs" data-copy-pos="1">${icon('copy', 12)} ${t("复制正面", "Copy positive")}</button>
                    </div>
                    <pre class="qin-prompt-pre">${escapeHtml(item.fullPositivePrompt || item.prompt || t("（空）", "(Empty)"))}</pre>
                </div>

                ${
                    item.fullNegativePrompt
                        ? `<div class="qin-lightbox-section">
                            <div class="qin-lightbox-sec-head">
                                <span>${t("负向提示词", "Negative prompt")}</span>
                                <button type="button" class="qin-btn-xs" data-copy-neg="1">${icon('copy', 12)} ${t("复制负面", "Copy negative")}</button>
                            </div>
                            <pre class="qin-prompt-pre is-neg">${escapeHtml(item.fullNegativePrompt)}</pre>
                        </div>`
                        : ''
                }

                <div class="qin-lightbox-actions">
                    ${!isVideo && actions.onSendToDirector ? `<button type="button" class="qin-btn qin-btn-primary" data-act="to_director">${icon('crosshair', 14)} ${t("送去局部精修", "Send to Retouch")}</button>` : ''}
                    ${!isVideo && actions.onSendToVideo ? `<button type="button" class="qin-btn qin-btn-soft" data-act="to_video">${icon('film', 14)} ${t("转图生视频", "Create video")}</button>` : ''}
                    ${!isVideo && actions.onRemix ? `<button type="button" class="qin-btn" data-act="remix">${icon('refresh', 14)} ${t("复刻参数", "Remix settings")}</button>` : ''}
                    ${!isVideo && actions.onSetRef ? `<button type="button" class="qin-btn" data-act="set_ref">${icon('users', 14)} ${t("设为参考图", "Set as reference")}</button>` : ''}
                    <a class="qin-btn" href="${escapeHtml(item.url)}" download="${escapeHtml(item.filename || 'qin_media')}">${icon('download', 14)} ${t("下载原文件", "Download original")}</a>
                </div>
            </aside>
        </div>
    `;

    const close = () => {
        document.removeEventListener('keydown', onEsc);
        // 先暂停定格画面，退场动画播完再释放视频资源，避免淡出时闪黑
        const vid = modal.querySelector('video');
        try {
            vid?.pause();
        } catch {
            // ignore
        }
        dismissElement(modal).then(() => {
            if (!vid) return;
            try {
                vid.removeAttribute('src');
                vid.load();
            } catch {
                // ignore
            }
        });
    };
    const onEsc = e => {
        if (e.key === 'Escape') close();
    };
    document.addEventListener('keydown', onEsc);

    modal.addEventListener('click', async e => {
        if (e.target === modal || e.target.closest('[data-close]')) return close();
        if (e.target.closest('[data-copy-pos]')) {
            const ok = await copyTextToClipboard(item.fullPositivePrompt || item.prompt || '');
            showToast(ok ? t("已复制完整正面提示词", "Copied full positive prompt") : t("复制失败", "Copy failed"), ok ? 'success' : 'error');
            return;
        }
        if (e.target.closest('[data-copy-neg]')) {
            const ok = await copyTextToClipboard(item.fullNegativePrompt || '');
            showToast(ok ? t("已复制完整负面提示词", "Copied full negative prompt") : t("复制失败", "Copy failed"), ok ? 'success' : 'error');
            return;
        }
        const actBtn = e.target.closest('[data-act]');
        if (actBtn) {
            const act = actBtn.dataset.act;
            close();
            if (act === 'to_director') actions.onSendToDirector?.(item);
            if (act === 'to_video') actions.onSendToVideo?.(item);
            if (act === 'remix') actions.onRemix?.(item);
            if (act === 'set_ref') actions.onSetRef?.(item);
        }
    });

    document.body.appendChild(modal);
}

/**
 * 打开 A/B 双图卷帘对比弹窗
 */
export function openCompareModal(itemA, itemB) {
    if (!itemA || !itemB) {
        showToast(t("需要至少两张图片才能开启 A/B 卷帘对比", "At least two images are required for A/B comparison"), 'warn');
        return;
    }
    const old = document.getElementById('qin_compare_modal');
    if (old) old.remove();

    const modal = document.createElement('div');
    modal.id = 'qin_compare_modal';
    modal.className = 'qin-modal-backdrop';
    modal.innerHTML = `
        <div class="qin-compare-shell">
            <div class="qin-modal-header">
                <div>
                    <h3>${t("A / B 对比", "A / B comparison")}</h3>
                    <span class="qin-meta-dim">${t("拖动中轴滑块实时对比两张成图的构图、光影与细节", "Drag the divider to compare composition, lighting and details")}</span>
                </div>
                <button type="button" class="qin-icon-btn" data-close="1">${icon('x', 15)}</button>
            </div>
            <div class="qin-compare-stage" id="qin_compare_stage">
                <img src="${escapeHtml(itemB.url)}" class="qin-compare-img" alt="B" />
                <div class="qin-compare-overlay" id="qin_compare_overlay" style="clip-path: inset(0 50% 0 0);">
                    <img src="${escapeHtml(itemA.url)}" class="qin-compare-img" alt="A" />
                </div>
                <div class="qin-compare-divider" id="qin_compare_divider" style="left: 50%;">
                    <div class="qin-compare-handle">${icon('swap', 15)}</div>
                </div>
                <span class="qin-compare-tag is-left">A · ${escapeHtml(itemA.modelLabel || t("左图", "Left image"))}</span>
                <span class="qin-compare-tag is-right">B · ${escapeHtml(itemB.modelLabel || t("右图", "Right image"))}</span>
                <input type="range" min="0" max="100" value="50" class="qin-compare-range" id="qin_compare_range" />
            </div>
        </div>
    `;

    const range = modal.querySelector('#qin_compare_range');
    const overlay = modal.querySelector('#qin_compare_overlay');
    const divider = modal.querySelector('#qin_compare_divider');
    range.addEventListener('input', () => {
        const pct = Number(range.value);
        overlay.style.clipPath = `inset(0 ${100 - pct}% 0 0)`;
        divider.style.left = `${pct}%`;
    });

    const close = () => {
        document.removeEventListener('keydown', onEsc);
        dismissElement(modal);
    };
    const onEsc = e => {
        if (e.key === 'Escape') close();
    };
    document.addEventListener('keydown', onEsc);
    modal.addEventListener('click', e => {
        if (e.target === modal || e.target.closest('[data-close]')) close();
    });

    document.body.appendChild(modal);
}

/**
 * 打开万能 PNG / JSON 透视镜弹窗
 */
export function openInspectorModal(handlers = {}) {
    const old = document.getElementById('qin_inspector_modal');
    if (old) old.remove();

    const modal = document.createElement('div');
    modal.id = 'qin_inspector_modal';
    modal.className = 'qin-modal-backdrop';
    modal.innerHTML = `
        <div class="qin-dialog-card is-wide">
            <div class="qin-modal-header">
                <div>
                    <h3>${t("透视镜：读取 PNG / JSON 工作流", "Inspector: Read PNG / JSON workflows")}</h3>
                    <span class="qin-meta-dim">${t("读出 ComfyUI / NovelAI 原图 PNG、工作流 JSON 或 STLP 预设包里的参数，一键透视与导入", "Inspect and import parameters from ComfyUI or NovelAI PNGs, workflow JSON or STLP presets")}</span>
                </div>
                <button type="button" class="qin-icon-btn" data-close="1">${icon('x', 15)}</button>
            </div>
            <div class="qin-dropzone" id="qin_insp_drop">
                <input type="file" id="qin_insp_file" accept=".png,.json,image/png,application/json" hidden />
                <div class="qin-dropzone-icon">${icon('upload', 28)}</div>
                <div class="qin-dropzone-title">${matchMedia('(pointer: coarse)').matches ? t("点这里选择 PNG 原图或 JSON 文件", "Select an original PNG or JSON file here") : t("拖拽 PNG 原图或 JSON 文件到这里，或点击选择文件", "Drop an original PNG or JSON here, or click to choose")}</div>
                <div class="qin-dropzone-sub">${t("自动识别 ComfyUI UI/API JSON、PNG 隐藏工作流、NovelAI 参数及 st-comfy-auto 预设包", "Automatically detects ComfyUI UI/API JSON, embedded PNG workflows, NovelAI parameters and st-comfy-auto presets")}</div>
            </div>
            <div id="qin_insp_result" class="qin-insp-result" style="display:none;"></div>
        </div>
    `;

    const drop = modal.querySelector('#qin_insp_drop');
    const fileInput = modal.querySelector('#qin_insp_file');
    const resultEl = modal.querySelector('#qin_insp_result');

    const close = () => {
        document.removeEventListener('keydown', onEsc);
        dismissElement(modal);
    };
    const onEsc = e => {
        if (e.key === 'Escape') close();
    };
    document.addEventListener('keydown', onEsc);

    const handleFile = async file => {
        if (!file) return;
        try {
            const info = await inspectDroppedFile(file);
            resultEl.style.display = 'block';
            const nodeCount =
                info.workflow && typeof info.workflow === 'object'
                    ? Array.isArray(info.workflow.nodes)
                        ? info.workflow.nodes.length
                        : Object.keys(info.workflow).length
                    : 0;

            resultEl.innerHTML = `
                <div class="qin-insp-summary">
                    ${info.previewUrl ? `<img src="${info.previewUrl}" class="qin-insp-thumb" alt="preview" />` : ''}
                    <div class="qin-insp-meta">
                        <div class="qin-insp-title">${escapeHtml(info.filename)}</div>
                        <div class="qin-badge is-accent">${escapeHtml(info.summary)}</div>
                        ${nodeCount > 0 ? `<div class="qin-meta-dim" style="margin-top:6px;">${t(`检测到约 ${nodeCount} 个工作流节点`, t.format`Detected approximately ${nodeCount} workflow nodes`)}</div>` : ''}
                        ${
                            info.novelai
                                ? `<div class="qin-prompt-pre" style="margin-top:8px;max-height:110px;">${escapeHtml(info.novelai.prompt)}</div>`
                                : ''
                        }
                    </div>
                </div>
                <div class="qin-insp-actions">
                    ${
                        info.kind === 'stlp_preset'
                            ? `<button type="button" class="qin-btn qin-btn-primary" data-insp-act="import_preset">${icon('package', 14)} ${t("导入为工作室预设", "Import as studio preset")}</button>`
                            : ''
                    }
                    ${
                        info.workflow
                            ? `
                                <button type="button" class="qin-btn qin-btn-primary" data-insp-act="load_image_wf">${icon('workflow', 14)} ${t("载入为生图工作流", "Load as image workflow")}</button>
                                <button type="button" class="qin-btn qin-btn-soft" data-insp-act="load_video_wf">${icon('film', 14)} ${t("载入为视频工作流", "Load as video workflow")}</button>
                            `
                            : ''
                    }
                    ${
                        info.novelai?.prompt
                            ? `<button type="button" class="qin-btn qin-btn-primary" data-insp-act="use_prompt">${icon('arrowRight', 14)} ${t("提示词填入生成页", "Use prompts in Generate")}</button>`
                            : ''
                    }
                    ${
                        info.previewUrl
                            ? `<button type="button" class="qin-btn" data-insp-act="use_as_director_base">${icon('crosshair', 14)} ${t("送去局部精修", "Send to Retouch")}</button>
                               <button type="button" class="qin-btn" data-insp-act="use_as_i2v_frame">${icon('film', 14)} ${t("作为图生视频首帧", "Use as first video frame")}</button>`
                            : ''
                    }
                </div>
            `;

            resultEl.onclick = async e => {
                const btn = e.target.closest('[data-insp-act]');
                if (!btn) return;
                const act = btn.dataset.inspAct;
                if (act === 'import_preset') {
                    await handlers.onImportPreset?.(info.raw);
                    close();
                } else if (act === 'load_image_wf') {
                    await handlers.onLoadImageWorkflow?.(info.workflow, info.filename);
                    close();
                } else if (act === 'load_video_wf') {
                    await handlers.onLoadVideoWorkflow?.(info.workflow, info.filename);
                    close();
                } else if (act === 'use_prompt') {
                    handlers.onUsePrompt?.(info.novelai.prompt, info.novelai.negative);
                    close();
                } else if (act === 'use_as_director_base') {
                    await handlers.onUseAsDirectorBase?.(file, info.previewUrl);
                    close();
                } else if (act === 'use_as_i2v_frame') {
                    await handlers.onUseAsVideoFrame?.(file, info.previewUrl);
                    close();
                }
            };
        } catch (err) {
            showToast(err?.message || t("文件解析失败", "Failed to parse file"), 'error');
        }
    };

    drop.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => handleFile(fileInput.files?.[0]));
    drop.addEventListener('dragover', e => {
        e.preventDefault();
        drop.classList.add('is-dragover');
    });
    drop.addEventListener('dragleave', () => drop.classList.remove('is-dragover'));
    drop.addEventListener('drop', e => {
        e.preventDefault();
        drop.classList.remove('is-dragover');
        handleFile(e.dataTransfer?.files?.[0]);
    });

    modal.addEventListener('click', e => {
        if (e.target === modal || e.target.closest('[data-close]')) close();
    });

    document.body.appendChild(modal);
}

export function renderDatalistOptions(items) {
    return items.filter(item => typeof item === 'string' || typeof item?.value === 'string').map(item => {
        const value = typeof item === 'string' ? item : item.value;
        const label = typeof item === 'string' ? '' : item.label;
        return `<option value="${escapeHtml(value)}">${label ? escapeHtml(label) : ''}</option>`;
    }).join('');
}

/**
 * 让带 <datalist> 的输入框“点击即展示全部候选”：
 * 1) datalist 默认按已有输入过滤，聚焦时临时清空值、失焦时若未选择则恢复原值；
 * 2) 若候选为空，通过 onNeedLoad 异步加载并直接回填 datalist（不重绘页面，避免丢失焦点）。
 * @param {HTMLInputElement} input
 * @param {{ getOptions: () => (string|{value:string,label:string})[], onNeedLoad?: () => Promise<(string|{value:string,label:string})[]|void> }} opts
 */
export function bindDatalistDropdown(input, { getOptions, onNeedLoad } = {}) {
    if (!input) return;
    const listEl = input.list || document.getElementById(input.getAttribute('list') || '');
    const fill = items => {
        if (!listEl || !Array.isArray(items)) return;
        listEl.innerHTML = renderDatalistOptions(items);
    };
    let prev = '';
    let loading = false;
    input.addEventListener('focus', async () => {
        prev = input.value;
        input.value = '';
        if (onNeedLoad && !(getOptions?.() || []).length && !loading) {
            loading = true;
            try { fill(await onNeedLoad()); } catch { /* 静默失败，用户仍可手填 */ } finally { loading = false; }
        }
    });
    input.addEventListener('blur', () => {
        if (!input.value.trim() && prev) input.value = prev;
        prev = '';
    });
}
