import { t } from '../i18n.js';
import { studioApi } from '../api.js';
import { store } from '../state.js';
import { icon } from '../icons.js';
import { copyTextToClipboard, escapeHtml, readFileAsDataUrl } from '../canvas-utils.js';
import { showToast } from '../ui-kit.js';
import { isStoryboardImage, pictureMarker } from '../core/storyboard-references.js';

// 编辑角色卡草稿时，图片只保存到当前账号。公网 URL 只作为文本，不发起预览请求。
export function mountCharacterReferences(root, draft, { workspaceId, legacy = [], mode, onBusy = () => {} }) {
    if (!Array.isArray(draft.imageReferences)) draft.imageReferences = [];
    const refs = draft.imageReferences;
    const kinds = [['character', t('人物', 'Character')], ['background', t('背景', 'Background')], ['object', t('物品', 'Object')]];
    const hint = mode === 'url' ? t('当前档案使用公网 URL', 'This profile uses public URLs')
        : mode === 'data_url' ? t('当前档案使用图片', 'This profile uses images')
            : t('当前档案不接收参考图', 'This profile does not accept references');
    root.classList.add('qin-box', 'qin-char-refs');
    root.innerHTML = `
        <div class="qin-field-bar">
            <strong>${icon('images', 14)} ${t('生图参考图', 'Image references')} <span data-cr-count></span></strong>
            <div class="qin-btn-group">
                ${legacy.length ? `<button type="button" class="qin-btn-xs" data-cr-import title="${t('只导入未占用的原编号', 'Only import unused numbers')}">${icon('download', 12)} ${t('导入旧参考图', 'Import previous references')}</button>` : ''}
                <button type="button" class="qin-btn-xs qin-btn-accent" data-cr-add>${icon('plus', 12)} ${t('添加参考', 'Add reference')}</button>
            </div>
        </div>
        <p class="qin-meta-dim"><b>${hint}</b> · ${t('同一编号可同时保存图片和 URL。生图只发送提示词点名的参考，点击标记即可复制。视频仍用 boy / girl。', 'Each number can hold both an image and a URL. Only references named in the image prompt are sent. Click a marker to copy it. Use boy / girl for video.')}</p>
        <div role="alert" class="qin-rp-pa-error" data-cr-error hidden></div>
        <div class="qin-char-ref-list"></div>`;
    const error = root.querySelector('[data-cr-error]');
    const report = message => {
        error.hidden = !message;
        error.textContent = message;
        if (message) error.scrollIntoView({ block: 'nearest' });
    };
    const list = root.querySelector('.qin-char-ref-list');
    const importButton = root.querySelector('[data-cr-import]');
    const addButton = root.querySelector('[data-cr-add]');
    function refreshNumbers() {
        const counts = new Map();
        for (const ref of refs) counts.set(ref.number, (counts.get(ref.number) || 0) + 1);
        root.querySelector('[data-cr-count]').textContent = refs.length;
        addButton.disabled = counts.size >= 9999;
        if (importButton) importButton.disabled = legacy.every(ref => counts.has(ref.number));
        refs.forEach(({ number, kind }, index) => {
            const row = list.children[index];
            const field = row.querySelector('[data-cr-field="number"]');
            const copy = row.querySelector('[data-cr-copy]');
            const duplicate = counts.get(number) > 1;
            field.setCustomValidity(duplicate ? t('这个编号已使用', 'Number already in use') : '');
            copy.disabled = !field.validity.valid;
            copy.querySelector('span').textContent = duplicate ? t('编号重复', 'Duplicate number')
                : copy.disabled ? t('请填 1–9999', 'Use 1–9999') : pictureMarker(number, kind);
        });
    }
    function appendRow(ref) {
        const row = document.createElement('div');
        row.className = 'qin-char-ref-row';
        row.dataset.crRow = '';
        row.innerHTML = `
            <div class="qin-char-ref-image">
                <label class="qin-rp-reference-add" title="${t('选择或替换图片（PNG、JPG、WebP，最大 20 MB）', 'Choose or replace image (PNG, JPG, WebP, up to 20 MB)')}">
                    <input type="file" data-cr-file accept="image/png,image/jpeg,image/webp" aria-label="${t('选择或替换图片', 'Choose or replace image')}" />
                    <img hidden alt="" loading="lazy" />
                    <span>${icon('upload', 14)} ${t('选图', 'Image')}</span>
                </label>
                <button type="button" class="qin-icon-btn" data-cr-clear-image title="${t('清除图片', 'Clear image')}">${icon('x', 12)}</button>
            </div>
            <input class="qin-input mono" data-cr-field="number" type="number" min="1" max="9999" required value="${escapeHtml(ref.number)}" aria-label="${t('参考编号', 'Reference number')}" />
            <select class="qin-select" data-cr-field="kind" aria-label="${t('参考类型', 'Reference type')}">
                ${kinds.map(([kind, label]) => `<option value="${kind}" ${kind === ref.kind ? 'selected' : ''}>${label}</option>`).join('')}
            </select>
            <input class="qin-input" data-cr-field="description" value="${escapeHtml(ref.description)}" placeholder="${t('名称或描述，如小明、窗边书桌', 'Name or description')}" aria-label="${t('参考描述', 'Reference description')}" />
            <button type="button" class="qin-btn-xs is-danger" data-cr-remove title="${t('删除此编号', 'Remove reference')}">${icon('trash', 13)}</button>
            <button type="button" class="qin-btn-xs mono" data-cr-copy title="${t('复制标记', 'Copy marker')}">${icon('copy', 11)} <span></span></button>
            <input type="url" class="qin-input" data-cr-field="publicUrl" spellcheck="false" autocomplete="off" value="${escapeHtml(ref.publicUrl)}" placeholder="${t('公网图片 URL', 'Public image URL')}" aria-label="${t('公网图片 URL', 'Public image URL')}" />
            <button type="button" class="qin-icon-btn" data-cr-clear-url title="${t('清除 URL', 'Clear URL')}">${icon('x', 13)}</button>`;
        const image = row.querySelector('img');
        const clearImage = row.querySelector('[data-cr-clear-image]');
        const clearUrl = row.querySelector('[data-cr-clear-url]');
        const updateImage = () => {
            const safe = isStoryboardImage(ref.imageUrl, workspaceId);
            if (safe) image.src = ref.imageUrl;
            else image.removeAttribute('src');
            image.hidden = !safe;
            image.nextElementSibling.hidden = Boolean(safe);
            clearImage.hidden = !ref.imageUrl;
        };
        updateImage();
        clearUrl.disabled = !ref.publicUrl;
        row.addEventListener('input', ({ target }) => {
            const field = target.dataset.crField;
            if (!field) return;
            ref[field] = field === 'number' ? Number(target.value) : target.value;
            if (field === 'kind' || field === 'number') refreshNumbers();
            if (field === 'publicUrl') clearUrl.disabled = !ref.publicUrl;
        });
        clearImage.onclick = () => { ref.imageUrl = ''; updateImage(); };
        clearUrl.onclick = () => {
            row.querySelector('[data-cr-field="publicUrl"]').value = ref.publicUrl = '';
            clearUrl.disabled = true;
        };
        row.querySelector('[data-cr-remove]').onclick = () => {
            refs.splice(refs.indexOf(ref), 1);
            row.remove();
            refreshNumbers();
        };
        row.querySelector('[data-cr-copy]').onclick = async () => {
            const ok = await copyTextToClipboard(pictureMarker(ref.number, ref.kind));
            showToast(ok ? t('已复制参考标记', 'Marker copied') : t('复制失败', 'Copy failed'), ok ? 'success' : 'warn');
        };
        row.querySelector('[data-cr-file]').onchange = async ({ target }) => {
            const file = target.files[0];
            target.value = '';
            const active = () => row.isConnected && workspaceId && store.auth.user?.userId === workspaceId;
            if (!file || !active()) return;
            if (file.size > 20 * 1024 * 1024) return report(t('单张参考图最大 20 MB', 'Each image must be at most 20 MB'));
            report('');
            root.inert = true;
            onBusy(true);
            try {
                const dataUrl = await readFileAsDataUrl(file);
                if (!active()) return;
                const { item } = await studioApi.saveMedia({ dataUrl, isStoryboardReference: true }, { workspaceId });
                if (!active()) return;
                ref.imageUrl = item.url;
                updateImage();
            } catch (err) {
                if (active()) report(err.message);
            } finally {
                root.inert = false;
                onBusy(false);
            }
        };
        list.append(row);
    }
    refs.forEach(appendRow);
    refreshNumbers();
    addButton.onclick = () => {
        const used = new Set(refs.map(ref => ref.number));
        let number = Math.max(0, ...used) + 1;
        if (number > 9999) for (number = 1; used.has(number); number++) {}
        const ref = { number, kind: 'character', description: '', imageUrl: '', publicUrl: '' };
        refs.push(ref);
        appendRow(ref);
        refreshNumbers();
        list.lastElementChild.querySelector('[data-cr-field="description"]').focus();
    };
    if (importButton) importButton.onclick = () => {
        const used = new Set(refs.map(ref => ref.number));
        for (const item of legacy) {
            if (used.has(item.number)) continue;
            used.add(item.number);
            const ref = { ...item };
            refs.push(ref);
            appendRow(ref);
        }
        refreshNumbers();
    };
}
