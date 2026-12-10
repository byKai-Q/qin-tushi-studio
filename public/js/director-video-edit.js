import { t } from './i18n.js';
import { openMaskEditor } from './mask-editor.js';
import { openMediaPicker } from './media-picker.js';
import { requestTela, telaWorkspaceMediaPath, uploadTelaAsset } from './core/tela-client.js';
import { clipVideoInBrowser } from './core/video-clip.js';
import { prepareVideoMaskPainter } from './core/video-mask.js';
import { store } from './state.js';

const VIDEO_EXTENSIONS = /\.(mp4|mov|webm|mkv|avi)$/i;
const MAX_ASSET_BYTES = 256 * 1024 * 1024;

function selectedFileKind(file) {
    if (VIDEO_EXTENSIONS.test(file.name)) return 'video';
    if (/\.(png|jpe?g|webp|bmp)$/i.test(file.name)) return 'image';
    return '';
}

function assetSizeError() {
    return new Error(t('单个素材不能超过 256 MiB，文件也不能为空。', 'Each asset must be nonempty and at most 256 MiB.'));
}

function grabFrame(video) {
    video.pause();
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d').drawImage(video, 0, 0);
    return canvas.toDataURL('image/png');
}

export function openDirectorVideoEdit({ initialFile, initialItem, onReady } = {}) {
    const workspaceId = store.auth.user?.userId;
    const ctl = new AbortController();
    const dialog = document.createElement('dialog');
    const title = t('视频精修', 'Video retouch');
    dialog.className = 'qin-media-picker qin-mask-editor';
    dialog.setAttribute('aria-label', title);
    dialog.innerHTML = `<div class="qin-modal-header">
        <h3>${title}</h3><button type="button" class="qin-icon-btn" data-video-edit="close" aria-label="${t('关闭', 'Close')}">×</button>
    </div>
    <div class="qin-inline-row qin-mask-controls">
        <button type="button" class="qin-btn-xs" data-video-edit="choose-video">${t('上传源视频', 'Upload source video')}</button>
        <button type="button" class="qin-btn-xs" data-video-edit="choose-gallery">${t('从素材库选视频', 'Select library video')}</button>
        <input type="file" accept=".mp4,.mov,.webm,.mkv,.avi" data-video-edit="video-file" hidden />
        <span class="qin-meta-dim" data-video-edit="name"></span>
    </div>
    <div class="qin-mask-stage" data-video-edit="stage"><video controls playsinline preload="metadata" data-video-edit="preview" hidden></video></div>
    <div class="qin-inline-row qin-mask-controls">
        <button type="button" class="qin-btn-xs" data-video-edit="draw">${t('在当前帧绘制静态蒙版', 'Draw a static mask on this frame')}</button>
        <button type="button" class="qin-btn-xs" data-video-edit="keyframe">${t('添加或编辑关键帧蒙版', 'Add or edit a keyframe mask')}</button>
        <button type="button" class="qin-btn-xs" data-video-edit="choose-mask">${t('导入图片或视频蒙版', 'Import an image or video mask')}</button>
        <input type="file" accept=".png,.jpg,.jpeg,.webp,.bmp,.mp4,.mov,.webm,.mkv,.avi" data-video-edit="mask-file" hidden />
        <span class="qin-meta-dim" data-video-edit="mask-name"></span>
    </div>
    <div class="qin-inline-row qin-mask-controls" data-video-edit="keyframes" aria-label="${t('蒙版关键帧', 'Mask keyframes')}"></div>
    <label class="qin-field"><span>${t('精修指令', 'Retouch instructions')}</span>
        <textarea class="qin-input" data-video-edit="prompt" rows="3"></textarea>
    </label>
    <div class="qin-inline-row qin-mask-controls">
        <label>${t('入点（秒）', 'Start (seconds)')} <input class="qin-input mono" type="number" data-video-edit="start" value="0" min="0" step="0.01" /></label>
        <label>${t('出点（秒）', 'End (seconds)')} <input class="qin-input mono" type="number" data-video-edit="end" min="0" step="0.01" /></label>
        <button type="button" class="qin-btn-xs" data-video-edit="mark-in">${t('当前帧设入点', 'Set current frame as start')}</button>
        <button type="button" class="qin-btn-xs" data-video-edit="mark-out">${t('当前帧设出点', 'Set current frame as end')}</button>
    </div>
    <div class="qin-inline-row qin-mask-controls">
        <label>${t('试跑帧数', 'Preview frames')}
            <input class="qin-input mono" type="number" data-video-edit="frames" value="22" min="0" max="100000" step="1" />
        </label>
        <label><input type="checkbox" data-video-edit="keep-audio" /> ${t('沿用源音轨', 'Reuse source audio')}</label>
    </div>
    <p class="qin-meta-dim">${t('出点留空则到片尾。帧数 0 为选定整段，试跑最少 5 帧。视频蒙版须与原片使用同一时间线。', 'A blank end goes to the end of the clip. Enter 0 for the selected segment or at least 5 frames for a preview. Video masks must share the source timeline.')}</p>
    <p class="qin-meta-dim" role="status" data-video-edit="status"></p>
    <button type="button" class="qin-btn qin-btn-primary" data-video-edit="continue">${t('送到 Tela 确认参数', 'Continue to Tela to review settings')}</button>`;
    const field = name => dialog.querySelector(`[data-video-edit="${name}"]`);
    const preview = field('preview');
    let material = null;
    let mask = null;
    let maskDraft = null;
    let keyframes = [];
    let localUrl = '';
    let busy = false;

    const status = value => { field('status').textContent = value; };
    const checkWorkspace = () => {
        ctl.signal.throwIfAborted();
        if (store.auth.user?.userId !== workspaceId) throw new Error(t('工作区已切换，请重新打开视频精修。', 'The workspace changed. Open video retouch again.'));
    };
    function update() {
        dialog.querySelectorAll('[data-video-edit]:is(button,input,textarea):not([data-video-edit="close"])').forEach(el => { el.disabled = busy; });
        field('draw').disabled = busy || preview.readyState < 2 || preview.seeking || !material;
        field('keyframe').disabled = field('draw').disabled;
        field('mark-in').disabled = field('draw').disabled;
        field('mark-out').disabled = field('draw').disabled;
        field('choose-mask').disabled = busy || !material;
        field('continue').disabled = busy || !material || (!mask && keyframes.length < 2);
        field('name').textContent = material?.name || '';
        field('mask-name').textContent = keyframes.length
            ? t('至少绘制两个关键帧，帧间会移动蒙版中心并渐变形状。', 'Draw at least two keyframes. Mask centers move and shapes blend between them.')
            : mask?.name || '';
        field('keyframes').replaceChildren(...keyframes.map(frame => {
            const group = document.createElement('span');
            const hop = document.createElement('button');
            hop.type = 'button';
            hop.className = 'qin-btn-xs';
            hop.textContent = `${frame.time.toFixed(2)}s`;
            hop.disabled = busy;
            hop.addEventListener('click', () => { preview.currentTime = frame.time; });
            const del = document.createElement('button');
            del.type = 'button';
            del.className = 'qin-btn-xs';
            del.textContent = '×';
            del.setAttribute('aria-label', t('删除关键帧', 'Remove keyframe'));
            del.disabled = busy;
            del.addEventListener('click', () => {
                keyframes = keyframes.filter(item => item !== frame);
                update();
            });
            group.append(hop, del);
            return group;
        }));
    }
    function setMaterial(next) {
        checkWorkspace();
        if (next.file && (!VIDEO_EXTENSIONS.test(next.file.name) || !next.file.size || next.file.size > MAX_ASSET_BYTES)) {
            throw new Error(t('请选择 256 MiB 以内的 MP4、MOV、WebM、MKV 或 AVI 视频。', 'Choose an MP4, MOV, WebM, MKV or AVI video no larger than 256 MiB.'));
        }
        if (localUrl) URL.revokeObjectURL(localUrl);
        localUrl = next.file ? URL.createObjectURL(next.file) : '';
        material = next;
        mask = null;
        maskDraft = null;
        keyframes = [];
        field('start').value = '0';
        field('end').value = '';
        preview.src = localUrl || next.url;
        preview.hidden = false;
        status('');
        update();
    }
    function setMask(file, draft = null) {
        checkWorkspace();
        if (!file.size || file.size > MAX_ASSET_BYTES) throw assetSizeError();
        if (!selectedFileKind(file)) throw new Error(t('请选择图片或视频蒙版文件。', 'Choose an image or video mask file.'));
        mask = file;
        maskDraft = draft;
        keyframes = [];
        update();
    }
    function setGalleryMaterial(item) {
        const url = telaWorkspaceMediaPath(item.url, workspaceId);
        if (!url || !VIDEO_EXTENSIONS.test(item.filename)) {
            throw new Error(t('请选择当前工作区中受支持的视频。', 'Select a supported video from this workspace.'));
        }
        setMaterial({ url, name: item.filename });
    }
    function bindFiles(fieldName, load) {
        field(fieldName).addEventListener('change', event => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (!file) return;
            try {
                load(file);
            } catch (error) { status(error.message); }
        });
    }
    preview.addEventListener('loadeddata', update);
    preview.addEventListener('seeked', update);
    preview.addEventListener('seeking', update);
    preview.addEventListener('error', () => {
        update();
        if (material) status(t('浏览器无法预览该编码。可导入同尺寸蒙版继续。', 'The browser cannot preview this codec. You can continue by importing a matching mask.'));
    });
    field('close').addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => {
        ctl.abort();
        preview.removeAttribute('src');
        preview.load();
        if (localUrl) URL.revokeObjectURL(localUrl);
        dialog.remove();
    }, { once: true });
    field('choose-video').addEventListener('click', () => field('video-file').click());
    field('choose-gallery').addEventListener('click', () => {
        openMediaPicker({
            kind: 'video',
            title: t('从素材库选择视频底稿', 'Select a source video from the library'),
            onSelect: setGalleryMaterial,
        });
    });
    field('choose-mask').addEventListener('click', () => field('mask-file').click());
    field('mark-in').addEventListener('click', () => { field('start').value = preview.currentTime.toFixed(2); });
    field('mark-out').addEventListener('click', () => { field('end').value = preview.currentTime.toFixed(2); });
    field('stage').addEventListener('dragover', event => { if (!busy) event.preventDefault(); });
    field('stage').addEventListener('drop', event => {
        event.preventDefault();
        event.stopPropagation();
        const file = event.dataTransfer?.files?.[0];
        if (busy || !file) return;
        try {
            setMaterial({ name: file.name, file });
        } catch (error) { status(error.message); }
    });
    bindFiles('video-file', file => setMaterial({ name: file.name, file }));
    bindFiles('mask-file', file => setMask(file));
    field('draw').addEventListener('click', () => {
        try {
            openMaskEditor({
                sourceUrl: grabFrame(preview),
                maskUrl: maskDraft?.url,
                feather: maskDraft?.feather,
                onApply: (_url, file, { draftUrl, feather }) => setMask(file, { url: draftUrl, feather }),
            });
        } catch (error) { status(error.message); }
    });
    field('keyframe').addEventListener('click', () => {
        try {
            const time = preview.currentTime;
            const existing = keyframes.find(frame => Math.abs(frame.time - time) < 1 / 48);
            openMaskEditor({
                sourceUrl: grabFrame(preview),
                maskUrl: existing?.draftUrl || maskDraft?.url,
                feather: existing?.feather ?? maskDraft?.feather,
                onApply: (dataUrl, _file, { draftUrl, feather }) => {
                    checkWorkspace();
                    mask = null;
                    maskDraft = null;
                    const frame = { time: existing?.time ?? time, dataUrl, draftUrl, feather };
                    keyframes = [...keyframes.filter(item => item !== existing), frame].sort((a, b) => a.time - b.time);
                    update();
                },
            });
        } catch (error) { status(error.message); }
    });
    field('continue').addEventListener('click', async () => {
        if (busy || !material || (!mask && keyframes.length < 2)) return;
        const framesField = field('frames');
        const frames = Number(framesField.value);
        if (!framesField.reportValidity() || (frames && frames < 5)) {
            status(t('帧数请填 0 或至少 5。', 'Enter 0 or at least 5 frames.'));
            return;
        }
        const startField = field('start');
        const endField = field('end');
        const start = Number(startField.value);
        const end = endField.value ? Number(endField.value) : undefined;
        if (!startField.reportValidity() || !endField.reportValidity() || (end !== undefined && end <= start)) {
            status(t('请输入有效的入点和出点，出点须大于入点。', 'Enter valid start and end times, with the end after the start.'));
            return;
        }
        const trim = start > 0 || end !== undefined;
        const preserveAudio = field('keep-audio').checked;
        busy = true;
        update();
        status(t('正在准备 Tela 素材…', 'Preparing Tela assets…'));
        try {
            checkWorkspace();
            const { signal } = ctl;
            const state = await requestTela('/state', { workspaceId, signal });
            if (!state.connected) throw new Error(t('请先在「Tela 视频画布」连接算力端，再提交视频精修。', 'Connect an endpoint in Tela Canvas before submitting video retouch.'));
            let clip = material.file;
            if (!clip) {
                const response = await fetch(material.url, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal });
                if (!response.ok) throw new Error(t('无法读取素材库视频。', 'Could not read the library video.'));
                if (Number(response.headers.get('Content-Length')) > MAX_ASSET_BYTES) throw assetSizeError();
                clip = await response.blob();
            }
            if (!clip.size || clip.size > MAX_ASSET_BYTES) throw assetSizeError();
            checkWorkspace();
            let clipName = material.name;
            let maskFile = mask;
            let audioFile;
            const reportProgress = name => fraction => status(`${name} ${Math.round(fraction * 100)}%`);
            if (keyframes.length >= 2) {
                const drawFrame = await prepareVideoMaskPainter(keyframes);
                const generatedMask = await clipVideoInBrowser(clip, {
                    start, end, drawFrame, signal,
                    onProgress: reportProgress(t('本地生成关键帧蒙版…', 'Building the keyframe mask locally…')),
                });
                maskFile = generatedMask.videoFile;
            }
            if (trim || preserveAudio) {
                const prepared = await clipVideoInBrowser(clip, {
                    start, end, video: trim, audio: preserveAudio, signal,
                    audioEnd: frames ? Math.min(end ?? Infinity, start + frames / 24) : end,
                    onProgress: reportProgress(t('本地处理源视频…', 'Processing the source video locally…')),
                });
                audioFile = prepared.audioFile;
                if (prepared.videoFile) {
                    clip = prepared.videoFile;
                    clipName = clip.name;
                }
                if (trim && mask && selectedFileKind(maskFile) === 'video') {
                    const preparedMask = await clipVideoInBrowser(maskFile, {
                        start, end, signal, onProgress: reportProgress(t('本地裁剪视频蒙版…', 'Trimming the video mask locally…')),
                    });
                    maskFile = preparedMask.videoFile;
                }
            }
            for (const file of [clip, maskFile, audioFile].filter(Boolean)) {
                if (!file.size || file.size > MAX_ASSET_BYTES) throw assetSizeError();
            }
            checkWorkspace();
            status(t('正在上传 Tela 素材…', 'Uploading Tela assets…'));
            const options = { workspaceId, signal, ephemeral: state.privacy?.enabled === true };
            const canvasAsset = await uploadTelaAsset(clip, clipName, options);
            const maskAsset = await uploadTelaAsset(maskFile, maskFile.name, options);
            const audioAsset = audioFile ? await uploadTelaAsset(audioFile, audioFile.name, options) : null;
            checkWorkspace();
            onReady?.({ canvasAsset, maskAsset, audioAsset, frames, prompt: field('prompt').value.trim(), title: material.name });
            dialog.close();
        } catch (error) {
            if (!ctl.signal.aborted) status(error.message || String(error));
        } finally {
            busy = false;
            update();
        }
    });
    document.body.append(dialog);
    dialog.showModal();
    if (initialFile || initialItem) {
        try {
            if (initialFile) setMaterial({ name: initialFile.name, file: initialFile });
            else setGalleryMaterial(initialItem);
        } catch (error) { status(error.message); }
    }
    update();
}
