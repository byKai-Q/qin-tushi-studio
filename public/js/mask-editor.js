import { t } from './i18n.js';

const MAX_MASK_PIXELS = 4096 * 4096;
const PREVIEW_EDGE = 960;

function loadImage(source) {
    return new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error(t('无法读取图片。', 'Could not read the image.')));
        image.src = source;
    });
}

async function readLocalImage(file) {
    const url = URL.createObjectURL(file);
    try {
        return await loadImage(url);
    } finally {
        URL.revokeObjectURL(url);
    }
}

function resizeMask(mask, width, height) {
    if (width * height > MAX_MASK_PIXELS) {
        throw new Error(t('蒙版尺寸最多为 1678 万像素。', 'Mask dimensions cannot exceed 16.78 megapixels.'));
    }
    mask.width = width;
    mask.height = height;
}

function fillMask(ctx, width, height, color = '#000') {
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, width, height);
}

function applyMaskImage(ctx, image, width, height) {
    fillMask(ctx, width, height);
    ctx.drawImage(image, 0, 0, width, height);
    const pixels = ctx.getImageData(0, 0, width, height);
    for (let i = 0; i < pixels.data.length; i += 4) {
        const gray = Math.round(pixels.data[i] * 0.2126 + pixels.data[i + 1] * 0.7152 + pixels.data[i + 2] * 0.0722);
        pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = gray;
    }
    ctx.putImageData(pixels, 0, 0);
}

function drawFeathered(ctx, source, width, height, radius) {
    fillMask(ctx, width, height);
    ctx.save();
    if (radius) ctx.filter = `blur(${radius}px)`;
    ctx.drawImage(source, 0, 0, width, height);
    ctx.restore();
}

function maskOutput(source, radius, output) {
    const canvas = document.createElement('canvas');
    canvas.width = source.width;
    canvas.height = source.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: output === 'comfy-alpha' });
    drawFeathered(ctx, source, canvas.width, canvas.height, radius);
    if (output === 'comfy-alpha') {
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
        for (let i = 0; i < pixels.data.length; i += 4) {
            // ComfyUI LoadImageMask 的 alpha 通道将透明度反转为蒙版强度。
            pixels.data[i + 3] = 255 - pixels.data[i];
            pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = 0;
        }
        ctx.putImageData(pixels, 0, 0);
    }
    return canvas;
}

export function openMaskEditor({ sourceUrl, maskUrl, feather = 0, width = 512, height = 512, output = 'grayscale', onApply } = {}) {
    const dialog = document.createElement('dialog');
    const title = t('编辑蒙版', 'Edit mask');
    dialog.className = 'qin-media-picker qin-mask-editor';
    dialog.setAttribute('aria-label', title);
    dialog.innerHTML = `<div class="qin-modal-header">
        <h3>${title}</h3><button type="button" class="qin-icon-btn" data-mask="close" aria-label="${t('关闭', 'Close')}">×</button>
    </div>
    <div class="qin-inline-row qin-mask-controls">
        <button type="button" class="qin-btn-xs is-active" data-mask="brush" aria-pressed="true">${t('画笔', 'Brush')}</button>
        <button type="button" class="qin-btn-xs" data-mask="eraser" aria-pressed="false">${t('橡皮擦', 'Eraser')}</button>
        <button type="button" class="qin-btn-xs" data-mask="undo">${t('撤销', 'Undo')}</button>
        <button type="button" class="qin-btn-xs" data-mask="clear">${t('清空', 'Clear')}</button>
        ${sourceUrl ? '' : `<button type="button" class="qin-btn-xs" data-mask="choose-source">${t('打开底图', 'Open base image')}</button><input type="file" accept="image/png,image/jpeg,image/webp,image/bmp" data-mask="source-file" hidden />`}
        <button type="button" class="qin-btn-xs" data-mask="choose-mask">${t('导入蒙版', 'Import mask')}</button>
        <input type="file" accept="image/png,image/jpeg,image/webp,image/bmp" data-mask="mask-file" hidden />
    </div>
    <div class="qin-inline-row qin-mask-controls">
        <label>${t('笔刷直径（像素）', 'Brush diameter (px)')} <input type="number" class="qin-input mono" data-mask="size" min="1" max="1024" step="1" value="48" /></label>
        <label>${t('羽化（像素）', 'Feather (px)')} <input type="number" class="qin-input mono" data-mask="feather" min="0" max="128" step="1" value="0" /></label>
        <label><input type="checkbox" data-mask="solo" /> ${t('只看黑白蒙版', 'Show grayscale mask')}</label>
    </div>
    <div class="qin-mask-stage"><canvas data-mask="preview" aria-label="${t('蒙版画布', 'Mask canvas')}"></canvas></div>
    <p class="qin-meta-dim" role="status" data-mask="status"></p>
    <div class="qin-inline-row qin-mask-controls">
        <button type="button" class="qin-btn-xs" data-mask="export">${t('导出 PNG', 'Export PNG')}</button>
        <button type="button" class="qin-btn qin-btn-primary" data-mask="apply">${t('应用蒙版', 'Apply mask')}</button>
    </div>`;
    const field = name => dialog.querySelector(`[data-mask="${name}"]`);
    const ctl = new AbortController();
    const preview = field('preview');
    const previewCtx = preview.getContext('2d');
    const mask = document.createElement('canvas');
    const maskCtx = mask.getContext('2d', { willReadFrequently: true });
    const overlay = document.createElement('canvas');
    const overlayCtx = overlay.getContext('2d', { willReadFrequently: true });
    const history = [];
    let source = null;
    let tool = 'brush';
    let stroke = null;
    let busy = true;
    let drawingFrame = 0;

    const bounded = (fieldName, limit, fallback) => {
        const value = Number(field(fieldName).value);
        return Number.isFinite(value) ? Math.max(fallback, Math.min(limit, value)) : fallback;
    };
    const radius = () => bounded('feather', 128, 0);
    field('feather').value = Math.max(0, Math.min(128, Number(feather) || 0));
    const status = message => { field('status').textContent = message; };
    function setBusy(value) {
        busy = value;
        dialog.querySelectorAll('[data-mask]:is(button, input):not([data-mask="close"])').forEach(el => { el.disabled = value; });
        field('undo').disabled = value || !history.length;
    }
    function requestRender() {
        if (!drawingFrame) drawingFrame = requestAnimationFrame(() => {
            drawingFrame = 0;
            render();
        });
    }
    function render() {
        const scale = Math.min(1, PREVIEW_EDGE / Math.max(mask.width, mask.height));
        const w = Math.max(1, Math.round(mask.width * scale));
        const h = Math.max(1, Math.round(mask.height * scale));
        if (preview.width !== w || preview.height !== h) {
            preview.width = overlay.width = w;
            preview.height = overlay.height = h;
        }
        drawFeathered(overlayCtx, mask, w, h, radius() * scale);
        if (!source || field('solo').checked) {
            previewCtx.drawImage(overlay, 0, 0);
            return;
        }
        previewCtx.clearRect(0, 0, w, h);
        previewCtx.drawImage(source, 0, 0, w, h);
        const tint = overlayCtx.getImageData(0, 0, w, h);
        for (let i = 0; i < tint.data.length; i += 4) {
            tint.data[i + 3] = Math.round(tint.data[i] * 0.62);
            tint.data[i] = 255;
            tint.data[i + 1] = 72;
            tint.data[i + 2] = 112;
        }
        overlayCtx.putImageData(tint, 0, 0);
        previewCtx.drawImage(overlay, 0, 0);
    }
    function remember() {
        history.push(mask.toDataURL('image/png'));
        if (history.length > 8) history.shift();
        field('undo').disabled = false;
    }
    function coords(event) {
        const rect = preview.getBoundingClientRect();
        return { x: (event.clientX - rect.left) * mask.width / rect.width, y: (event.clientY - rect.top) * mask.height / rect.height };
    }
    function paint(point) {
        maskCtx.strokeStyle = maskCtx.fillStyle = tool === 'brush' ? '#fff' : '#000';
        maskCtx.lineWidth = bounded('size', 1024, 1);
        maskCtx.lineCap = 'round';
        maskCtx.beginPath();
        if (stroke.point) {
            maskCtx.moveTo(stroke.point.x, stroke.point.y);
            maskCtx.lineTo(point.x, point.y);
            maskCtx.stroke();
        } else {
            maskCtx.arc(point.x, point.y, maskCtx.lineWidth / 2, 0, Math.PI * 2);
            maskCtx.fill();
        }
        stroke.point = point;
        requestRender();
    }
    async function action(run) {
        if (busy) return;
        setBusy(true);
        try {
            await run();
        } catch (error) {
            if (!ctl.signal.aborted) status(error.message || String(error));
        } finally {
            setBusy(false);
        }
    }
    function bind(name, event, handler) { field(name)?.addEventListener(event, handler); }

    for (const name of ['brush', 'eraser']) {
        bind(name, 'click', () => {
            tool = name;
            for (const choice of ['brush', 'eraser']) {
                field(choice).setAttribute('aria-pressed', String(choice === tool));
                field(choice).classList.toggle('is-active', choice === tool);
            }
        });
    }
    bind('close', 'click', () => dialog.close());
    dialog.addEventListener('close', () => {
        ctl.abort();
        cancelAnimationFrame(drawingFrame);
        dialog.remove();
    }, { once: true });
    preview.addEventListener('pointerdown', event => {
        if (busy || event.button !== 0 || stroke) return;
        remember();
        preview.setPointerCapture(event.pointerId);
        stroke = { id: event.pointerId };
        paint(coords(event));
    });
    preview.addEventListener('pointermove', event => {
        if (stroke?.id === event.pointerId) paint(coords(event));
    });
    preview.addEventListener('lostpointercapture', () => { stroke = null; });
    bind('undo', 'click', () => action(async () => {
        const image = await loadImage(history.pop());
        if (!source) resizeMask(mask, image.naturalWidth, image.naturalHeight);
        maskCtx.drawImage(image, 0, 0, mask.width, mask.height);
        requestRender();
    }));
    bind('clear', 'click', () => {
        remember();
        fillMask(maskCtx, mask.width, mask.height);
        requestRender();
    });
    bind('choose-mask', 'click', () => field('mask-file').click());
    bind('choose-source', 'click', () => field('source-file').click());
    for (const fieldName of ['mask-file', 'source-file']) {
        bind(fieldName, 'change', event => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (!file) return;
            void action(async () => {
                const image = await readLocalImage(file);
                ctl.signal.throwIfAborted();
                if (fieldName === 'source-file') {
                    const hasMask = history.length > 0;
                    if (hasMask && (image.naturalWidth !== mask.width || image.naturalHeight !== mask.height)) {
                        throw new Error(t('底图尺寸需与当前蒙版一致。', 'The base image must match the current mask dimensions.'));
                    }
                    if (!hasMask) {
                        resizeMask(mask, image.naturalWidth, image.naturalHeight);
                        fillMask(maskCtx, mask.width, mask.height);
                    }
                    source = image;
                } else {
                    if (source && (image.naturalWidth !== mask.width || image.naturalHeight !== mask.height)) {
                        throw new Error(t('导入蒙版的尺寸需与底图一致。', 'The imported mask must match the base image dimensions.'));
                    }
                    remember();
                    if (!source) resizeMask(mask, image.naturalWidth, image.naturalHeight);
                    applyMaskImage(maskCtx, image, mask.width, mask.height);
                }
                status(`${mask.width} × ${mask.height}`);
                requestRender();
            });
        });
    }
    bind('solo', 'change', requestRender);
    bind('feather', 'input', requestRender);
    bind('export', 'click', () => action(async () => {
        const download = document.createElement('a');
        download.download = 'mask.png';
        download.href = maskOutput(mask, radius(), 'grayscale').toDataURL('image/png');
        download.click();
    }));
    bind('apply', 'click', () => action(async () => {
        const result = maskOutput(mask, radius(), output);
        const blob = await new Promise(resolve => result.toBlob(resolve, 'image/png'));
        if (!blob) throw new Error(t('无法生成蒙版文件。', 'Could not encode the mask.'));
        ctl.signal.throwIfAborted();
        const file = new File([blob], 'mask.png', { type: 'image/png' });
        await onApply?.(result.toDataURL('image/png'), file, {
            signal: ctl.signal,
            draftUrl: mask.toDataURL('image/png'),
            feather: radius(),
        });
        dialog.close();
    }));
    document.body.append(dialog);
    dialog.showModal();
    setBusy(true);
    void (async () => {
        try {
            source = sourceUrl ? await loadImage(sourceUrl) : null;
            const initialMask = maskUrl ? await loadImage(maskUrl) : null;
            ctl.signal.throwIfAborted();
            resizeMask(mask, source?.naturalWidth || initialMask?.naturalWidth || width, source?.naturalHeight || initialMask?.naturalHeight || height);
            if (initialMask) applyMaskImage(maskCtx, initialMask, mask.width, mask.height);
            else fillMask(maskCtx, mask.width, mask.height);
            status(`${mask.width} × ${mask.height}`);
            requestRender();
            setBusy(false);
        } catch (error) {
            if (!ctl.signal.aborted) status(error.message || String(error));
        }
    })();
}
