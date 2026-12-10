/** 局部精修和节点工坊的聊天栏分隔线。宽度偏好按视图保存在当前浏览器。 */
import { t } from './i18n.js';

const separatorSelector = '.qin-agent-panel-separator';
const widthProperty = '--qin-agent-panel-preferred';
const preferredWidths = new Map();
let activeDrag = null;

export function renderAgentPanelSeparator(panelId) {
    return `<div class="qin-agent-panel-separator" role="separator" aria-orientation="vertical" tabindex="0" aria-controls="${panelId}"></div>`;
}

export function labelAgentPanelSeparator(root) {
    const separator = root.querySelector(separatorSelector);
    separator.setAttribute('aria-label', t('调整聊天栏宽度', 'Resize chat panel'));
    separator.title = t('拖动分隔线，或按左右方向键调整聊天栏宽度', 'Drag the divider or use the left and right arrow keys to resize the chat panel');
}

export function bindAgentPanelResize(root, view) {
    const separator = root.querySelector(separatorSelector);
    const layout = separator.parentElement;
    const panel = document.getElementById(separator.getAttribute('aria-controls'));
    const storageKey = `qin.agent-panel-width.${view}`;
    let preferred = preferredWidths.get(view) ?? null;

    try {
        const stored = Number(localStorage.getItem(storageKey));
        if (Number.isFinite(stored) && stored > 0) preferred = stored;
    } catch {
        // 存储不可用时仍允许调整当前页面。
    }

    function applyWidth(width) {
        if (width === null) layout.style.removeProperty(widthProperty);
        else layout.style.setProperty(widthProperty, `${width}px`);
    }

    function saveWidth(width) {
        preferred = width;
        preferredWidths.set(view, width);
        try {
            localStorage.setItem(storageKey, String(width));
        } catch {
            // 已在当前页面应用宽度。
        }
    }

    function getRange() {
        const style = getComputedStyle(layout);
        const min = Number.parseFloat(style.getPropertyValue('--qin-agent-panel-min'));
        const reserved = ['--qin-agent-panel-left', '--qin-agent-panel-gaps', '--qin-agent-panel-canvas']
            .reduce((total, property) => total + Number.parseFloat(style.getPropertyValue(property)), 0);
        return { min, max: Math.max(min, layout.clientWidth - reserved) };
    }

    function syncRange() {
        if (!separator.offsetWidth) {
            if (activeDrag?.binding === binding) finishDrag(false);
            return;
        }
        const { min, max } = getRange();
        const width = Math.round(panel.getBoundingClientRect().width);
        separator.setAttribute('aria-valuemin', String(min));
        separator.setAttribute('aria-valuemax', String(max));
        separator.setAttribute('aria-valuenow', String(Math.min(max, Math.max(min, width))));
    }

    function restoreWidth(width) {
        if (width !== null) saveWidth(width);
        applyWidth(preferred);
        layout.classList.remove('is-agent-panel-resizing');
        syncRange();
    }

    const binding = { separator, getRange, applyWidth, restoreWidth };
    labelAgentPanelSeparator(root);
    if (activeDrag?.root === root && activeDrag.view === view) {
        activeDrag.binding = binding;
        layout.classList.add('is-agent-panel-resizing');
        applyWidth(activeDrag.width);
        separator.focus({ preventScroll: true });
    } else {
        applyWidth(preferred);
    }
    syncRange();
    const observer = new ResizeObserver(() => {
        if (layout.isConnected) syncRange();
        else observer.disconnect();
    });
    observer.observe(layout);
    observer.observe(panel);
    observer.observe(separator);

    separator.addEventListener('pointerdown', event => {
        if (event.button !== 0 || activeDrag) return;
        event.preventDefault();
        separator.focus({ preventScroll: true });
        separator.setPointerCapture(event.pointerId);
        const width = Math.round(panel.getBoundingClientRect().width);
        const events = new AbortController();
        activeDrag = { root, view, binding, events, pointerId: event.pointerId, startX: event.clientX, startWidth: width, width };
        layout.classList.add('is-agent-panel-resizing');
        // 精修页会因素材和任务更新重建 DOM，手势在 window 上跟踪，并接续到新分隔线。
        const options = { capture: true, signal: events.signal };
        window.addEventListener('pointermove', updateDrag, options);
        window.addEventListener('pointerup', updateDrag, options);
        window.addEventListener('pointercancel', updateDrag, options);
        window.addEventListener('blur', () => finishDrag(false), { signal: events.signal });
    });

    separator.addEventListener('keydown', event => {
        if (activeDrag || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        const { min, max } = getRange();
        const current = Math.round(panel.getBoundingClientRect().width);
        const step = event.shiftKey ? 64 : 16;
        let width = current;
        if (event.key === 'ArrowLeft') width = Math.min(max, current + step);
        if (event.key === 'ArrowRight') width = Math.max(min, current - step);
        if (event.key === 'Home') width = min;
        if (event.key === 'End') width = max;
        if (width === current) return;
        layout.classList.add('is-agent-panel-resizing');
        saveWidth(width);
        applyWidth(width);
        syncRange();
        layout.classList.remove('is-agent-panel-resizing');
    });
}

function updateDrag(event) {
    const drag = activeDrag;
    if (event.pointerId !== drag?.pointerId) return;
    if (!drag.binding.separator.offsetWidth || event.type === 'pointercancel' || (event.type === 'pointermove' && !event.buttons)) {
        finishDrag(false);
        return;
    }
    const { min, max } = drag.binding.getRange();
    const width = drag.startWidth + drag.startX - event.clientX;
    drag.width = Math.round(Math.max(min, Math.min(max, width)));
    drag.binding.applyWidth(drag.width);
    if (event.type === 'pointerup') finishDrag(true);
}

function finishDrag(commit) {
    const drag = activeDrag;
    activeDrag = null;
    drag.events.abort();
    drag.binding.restoreWidth(commit && drag.width !== drag.startWidth ? drag.width : null);
}
