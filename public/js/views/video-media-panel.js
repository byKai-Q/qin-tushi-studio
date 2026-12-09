import { t } from '../i18n.js';
import { escapeHtml, inspectAndResizeImage, readFileAsDataUrl, renderVideoThumbnail } from '../canvas-utils.js';
import { icon } from '../icons.js';
import { openMediaPicker } from '../media-picker.js';
import { showToast } from '../ui-kit.js';
import { store } from '../state.js';
import { CLOUD_VIDEO_INLINE_LIMIT, parseCloudMediaUrls } from '../core/cloud-media-inputs.js';

const draftsByConfig = new WeakMap();
const mediaSlots = [
    { key: 'firstFrame', kind: 'image', get label() { return t('首帧', 'First frame'); } },
    { key: 'lastFrame', kind: 'image', get label() { return t('尾帧', 'Last frame'); } },
    { key: 'images', kind: 'image', multiple: true, get label() { return t('参考图', 'Reference images'); } },
    { key: 'videos', kind: 'video', multiple: true, get label() { return t('参考视频', 'Reference videos'); } },
];

export function getVideoMediaDraft(config, profileId) {
    let drafts = draftsByConfig.get(config);
    if (!drafts) draftsByConfig.set(config, drafts = new Map());
    const key = profileId ? `cloud:${profileId}` : 'comfyui';
    if (!drafts.has(key)) drafts.set(key, { lastFrame: [], images: [], videos: [], urls: {}, pending: new Map() });
    return drafts.get(key);
}

function selectedAssets(draft, key) {
    if (key === 'firstFrame') return store.videoStageSource ? [store.videoStageSource] : [];
    return draft[key];
}

function maxFor(slot, limits) {
    return slot.key === 'images' ? limits.maxImages : slot.key === 'videos' ? limits.maxVideos : 1;
}

function assetCard(asset, index, slot) {
    const name = asset.label || t('已选素材', 'Selected asset');
    const preview = slot.kind === 'image'
        ? `<img src="${escapeHtml(asset.url)}" alt="" loading="lazy" />`
        : asset.galleryItem ? renderVideoThumbnail(asset.galleryItem, icon('film', 18)) : icon('film', 18);
    const resolution = asset.width && asset.height ? ` · ${asset.width}×${asset.height}` : '';
    return `<div class="qin-video-input-chip">
        <div class="qin-video-input-preview">${preview}</div>
        <span class="qin-video-input-name" title="${escapeHtml(name)}">${escapeHtml(name + resolution)}</span>
        <button type="button" class="qin-icon-btn is-sm" data-video-media-remove="${index}" aria-label="${t('移除素材', 'Remove asset')}">${icon('x', 13)}</button>
    </div>`;
}

export function renderVideoMediaPanel({ draft, settings, isCloud }) {
    const help = isCloud
        ? t('当前档案未开放', 'Unavailable in this profile')
        : t('需绑定加载节点', 'Needs a workflow loader');
    return `<section class="qin-box qin-video-inputs" aria-labelledby="vid_media_heading" style="margin-top:0;">
        <div class="qin-field-bar"><strong id="vid_media_heading">${t('视频素材', 'Video inputs')}</strong>
            ${!isCloud ? `<button class="qin-btn-xs" type="button" id="vid_jump_to_bindings">${t('绑定加载节点', 'Bind loaders')} ${icon('arrowRight', 12)}</button>` : ''}</div>
        ${settings.exclusiveFrameReferences ? `<div class="qin-meta-dim">${t('首尾帧与参考素材择一使用。', 'Choose keyframes or reference assets.')}</div>` : ''}
        <div class="qin-video-input-grid">${mediaSlots.map(slot => {
            const mode = settings[slot.key];
            const max = maxFor(slot, settings);
            const assets = selectedAssets(draft, slot.key);
            if (!mode || mode === 'none' || !max) return `<div class="qin-video-input-slot is-unavailable" data-video-media-slot="${slot.key}">
                <strong>${slot.label}</strong><span class="qin-meta-dim">${help}</span>
                ${assets.map((asset, index) => assetCard(asset, index, slot)).join('')}
            </div>`;
            if (mode === 'url') {
                const value = escapeHtml(draft.urls[slot.key] || '');
                const hint = slot.key === 'videos' && settings.videoAssetIds
                    ? t(`每行一条公网链接或 asset:// 素材 ID，最多 ${max} 条`, t.format`One public URL or asset:// ID per line, up to ${max}`)
                    : slot.multiple ? t(`每行一条公网链接，最多 ${max} 条`, t.format`One public URL per line, up to ${max}`) : t('公网链接', 'Public URL');
                return `<div class="qin-video-input-slot" data-video-media-slot="${slot.key}"><label class="qin-field"><strong>${slot.label}</strong>
                    ${slot.multiple ? `<textarea class="qin-textarea mono" data-video-media-url rows="2" placeholder="${hint}" title="${hint}">${value}</textarea>`
                        : `<input class="qin-input mono" data-video-media-url type="url" placeholder="https://…" title="${hint}" value="${value}" />`}
                </label>${assets.map((asset, index) => assetCard(asset, index, slot)).join('')}</div>`;
            }
            const loading = draft.pending.has(slot.key);
            const disabled = loading || slot.multiple && assets.length >= max ? 'disabled' : '';
            return `<div class="qin-video-input-slot" data-video-media-slot="${slot.key}" data-video-media-drop ${loading ? 'aria-busy="true"' : ''}>
                <div class="qin-field-bar"><strong>${slot.label}</strong>
                    ${slot.multiple ? `<span class="qin-meta-dim mono">${assets.length} / ${max}</span>` : ''}</div>
                ${assets.length ? assets.map((asset, index) => assetCard(asset, index, slot)).join('')
                    : `<div class="qin-video-input-empty qin-meta-dim">${loading ? t('正在读取…', 'Reading…') : t('拖入本地文件', 'Drop a local file')}</div>`}
                <div class="qin-btn-group">
                    <button class="qin-btn-xs" type="button" data-video-media-upload ${disabled}>${icon('upload', 12)} ${t('上传文件', 'Upload file')}</button>
                    <button class="qin-btn-xs" type="button" data-video-media-gallery ${disabled}>${icon('images', 12)} ${t('从素材库选', 'Pick from library')}</button>
                    <input type="file" data-video-media-file accept="${escapeHtml(slot.kind === 'video' && settings.videoAccept || `${slot.kind}/*`)}" ${slot.multiple ? 'multiple' : ''} hidden />
                </div>
                ${slot.key === 'videos' && settings.videoUrlAlso ? `<label class="qin-field"><span>${t('也可粘贴公网视频链接', 'Or paste public video URLs')}</span>
                    <textarea class="qin-textarea mono" data-video-media-url rows="2" placeholder="https://…">${escapeHtml(draft.urls.videos || '')}</textarea></label>` : ''}
            </div>`;
        }).join('')}</div>
    </section>`;
}

function localVideo(file) {
    const types = { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo' };
    const mime = types[file.name.split('.').pop()?.toLowerCase()];
    if (file.type.startsWith('video/')) return file;
    if (mime && (!file.type || file.type === 'application/octet-stream')) return new File([file], file.name, { type: mime });
    throw new Error(t('请选择视频文件。', 'Choose a video file.'));
}

async function localAsset(file, slot) {
    if (slot.kind === 'video') return { blob: localVideo(file), label: file.name, name: file.name };
    if (file.type && !file.type.startsWith('image/') && file.type !== 'application/octet-stream') {
        throw new Error(t('请选择图片文件。', 'Choose an image file.'));
    }
    const info = await inspectAndResizeImage(file, { shouldResize: false });
    return {
        url: await readFileAsDataUrl(file), blob: file, label: file.name, name: file.name,
        width: info.naturalWidth, height: info.naturalHeight,
    };
}

async function galleryAsset(item, slot) {
    const media = { url: item.url, itemId: item.id, label: item.filename, name: item.filename, width: item.width, height: item.height };
    if (slot.kind === 'video') return { ...media, galleryItem: item };
    if (slot.key !== 'firstFrame' || media.width && media.height) return media;
    const info = await inspectAndResizeImage(item.url, { shouldResize: false });
    return { ...media, width: info.naturalWidth, height: info.naturalHeight };
}

export function bindVideoMediaPanel(root, { draft, settings, isCloud, config, workspaceId }) {
    const change = () => store.emit('video_source');
    const sameWorkspace = () => store.config === config && store.auth.user?.userId === workspaceId;
    for (const element of root.querySelectorAll('[data-video-media-slot]')) {
        const slot = mediaSlots.find(item => item.key === element.dataset.videoMediaSlot);
        const url = element.querySelector('[data-video-media-url]');
        url?.addEventListener('input', () => (draft.urls[slot.key] = url.value));
        const setAssets = assets => {
            if (slot.key === 'firstFrame') store.videoStageSource = assets[0] || null;
            else draft[slot.key] = assets;
        };
        for (const remove of element.querySelectorAll('[data-video-media-remove]')) {
            remove.addEventListener('click', () => {
                setAssets(selectedAssets(draft, slot.key).filter((_, index) => index !== Number(remove.dataset.videoMediaRemove)));
                change();
            });
        }
        const input = element.querySelector('[data-video-media-file]');
        if (!input) continue;
        const max = maxFor(slot, settings);
        const append = newAssets => {
            const assets = slot.multiple ? selectedAssets(draft, slot.key) : [];
            const known = new Set(assets.map(asset => asset.itemId).filter(Boolean));
            const added = newAssets.filter(asset => !asset.itemId || !known.has(asset.itemId));
            if (assets.length + added.length > max) throw new Error(t(`此处最多可选 ${max} 个素材。`, t.format`Select up to ${max} assets here.`));
            setAssets([...assets, ...added]);
        };
        const load = async files => {
            if (!files.length || !sameWorkspace() || draft.pending.has(slot.key)) return;
            const next = slot.multiple ? files : files.slice(0, 1);
            if (slot.multiple && selectedAssets(draft, slot.key).length + next.length > max) {
                showToast(t(`此处最多可选 ${max} 个素材。`, t.format`Select up to ${max} assets here.`), 'warn');
                return;
            }
            const maxVideoBytes = settings.maxVideoBytes || CLOUD_VIDEO_INLINE_LIMIT;
            if (isCloud && slot.kind === 'video' && [...selectedAssets(draft, slot.key), ...next]
                .reduce((size, item) => size + (item.blob?.size || item.size || 0), 0) > maxVideoBytes) {
                const maxMiB = Math.floor(maxVideoBytes / (1024 * 1024));
                showToast(t(`参考视频文件合计最多 ${maxMiB} MiB。`, t.format`Reference video files are limited to ${maxMiB} MiB in total.`), 'warn');
                return;
            }
            const pending = Promise.all(next.map(file => localAsset(file, slot)));
            draft.pending.set(slot.key, pending);
            change();
            try {
                const assets = await pending;
                if (sameWorkspace()) append(assets);
            } catch (error) {
                if (sameWorkspace()) showToast(error.message, 'error');
            } finally {
                draft.pending.delete(slot.key);
                if (sameWorkspace()) change();
            }
        };
        element.querySelector('[data-video-media-upload]').addEventListener('click', () => input.click());
        input.addEventListener('change', () => {
            const files = [...input.files];
            input.value = '';
            void load(files);
        });
        element.querySelector('[data-video-media-gallery]').addEventListener('click', () => openMediaPicker({
            kind: slot.kind, title: slot.label,
            onSelect: async (item, options) => {
                const asset = await galleryAsset(item, slot);
                options?.signal?.throwIfAborted();
                if (!sameWorkspace()) throw new Error(t('工作区已切换。', 'The workspace changed.'));
                append([asset]);
                change();
            },
        }));
        element.addEventListener('dragover', event => { event.preventDefault(); element.classList.add('is-dragover'); });
        element.addEventListener('dragleave', event => {
            if (!element.contains(event.relatedTarget)) element.classList.remove('is-dragover');
        });
        element.addEventListener('drop', event => {
            event.preventDefault();
            element.classList.remove('is-dragover');
            void load([...(event.dataTransfer?.files || [])]);
        });
    }
}

export function videoMediaTaskInputs(draft, settings, isCloud) {
    if (draft.pending.size) throw new Error(t('素材正在读取，请稍候。', 'Media is still loading.'));
    const unavailable = mediaSlots.find(slot => settings[slot.key] !== 'data_url' && selectedAssets(draft, slot.key).length);
    if (unavailable) throw new Error(t(`当前配置无法上传已选${unavailable.label}。请移除素材或调整输入设置。`, t.format`The current setup cannot upload the selected ${unavailable.label}. Remove it or change the input settings.`));
    const valueFor = key => settings[key] === 'data_url' ? selectedAssets(draft, key) : [];
    const first = valueFor('firstFrame')[0];
    const last = valueFor('lastFrame')[0];
    const images = valueFor('images');
    const videos = valueFor('videos');
    const links = (key, max) => isCloud && settings[key] === 'url' ? parseCloudMediaUrls(draft.urls[key], max) : [];
    const [firstFrameUrl] = links('firstFrame', 1);
    const [lastFrameUrl] = links('lastFrame', 1);
    const cloudRefUrls = links('images', settings.maxImages);
    const cloudRefVideoUrls = isCloud && (settings.videos === 'url' || settings.videoUrlAlso)
        ? parseCloudMediaUrls(draft.urls.videos, settings.maxVideos, { allowAssetIds: settings.videoAssetIds }) : [];
    const hasFirst = Boolean(first || firstFrameUrl);
    const hasLast = Boolean(last || lastFrameUrl);
    const hasReferences = Boolean(images.length || videos.length || cloudRefUrls.length || cloudRefVideoUrls.length);
    if (settings.lastFrameNeedsFirst && hasLast && !hasFirst) {
        throw new Error(t('当前模型使用尾帧时也需要首帧。', 'This model needs a first frame when using a last frame.'));
    }
    if (settings.exclusiveFrameReferences && (hasFirst || hasLast) && hasReferences) {
        throw new Error(t('当前模型不能同时使用首尾帧和参考素材，请移除其中一组。', 'This model cannot combine keyframes with reference assets. Remove one group.'));
    }
    if (images.length > settings.maxImages || videos.length + cloudRefVideoUrls.length > settings.maxVideos) {
        throw new Error(t('已选参考素材超过当前配置的上限。', 'Selected reference assets exceed the current limit.'));
    }
    return {
        hasMedia: hasFirst || hasLast || hasReferences,
        input: {
            sourceImageUrl: first?.blob ? '' : first?.url || '', sourceImageBlob: first?.blob || null, sourceItemId: first?.itemId || '',
            sourceWidth: first?.width || last?.width || 0, sourceHeight: first?.height || last?.height || 0,
            lastFrameUrl: lastFrameUrl || (last?.blob ? '' : last?.url || ''), lastFrameBlob: last?.blob || null, lastFrameItemId: last?.itemId || '',
            ...(isCloud ? {
                firstFrameUrl, cloudRefUrls, cloudRefVideoUrls, cloudRefImageInputs: images, cloudRefVideoInputs: videos,
            } : { videoReferenceImages: images, videoReferenceVideos: videos }),
        },
    };
}
