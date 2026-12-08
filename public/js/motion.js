/**
 * Qin图视工作室 —— 统一动效层（无依赖，原生 Web Animations API）
 *
 * 1. dismissElement()：弹窗、抽屉、浮层先播 180ms 退场再移除。退场期间加 .is-leaving + inert，
 *    点击直接穿透到下面的页面，不会出现「已经在消失却还挡着点不动」的空窗。
 * 2. removeAfterExit()：原生 <dialog> 关闭后，等 CSS 退场过渡（display / overlay allow-discrete）
 *    跑完再从 DOM 移除。
 * 3. installMotion()：
 *    - 各视图是 innerHTML 整块重绘，骨架屏流光、呼吸边框这类循环动画每次重绘都会从 0 重新开始，
 *      看起来像「闪一下」。这里把它们的 startTime 统一对齐到文档时间轴原点，重绘出来的新节点
 *      从同一相位接着播，肉眼看是连续的。
 *    - 弹窗遮罩淡入结束后打上 .is-settled，之后弹窗内容重绘（例如主题工坊切色板）不再重播入场。
 */

export const EASE_OUT = 'cubic-bezier(0.16, 1, 0.3, 1)';
export const MOTION_MS = { fast: 180, base: 210, slow: 240 };

const reduceQuery = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)') ?? null;

export function prefersReducedMotion() {
    return Boolean(reduceQuery?.matches);
}

const leaving = new WeakMap();

function play(el, keyframes, duration) {
    if (typeof el?.animate !== 'function') return Promise.resolve();
    // 只给终点帧：起点取元素当前值，入场动画没播完就关闭也不会跳帧
    return el.animate(keyframes, { duration, easing: EASE_OUT, fill: 'forwards' }).finished.catch(() => {});
}

/**
 * 带退场动画地移除节点；重复调用返回同一个 Promise。
 * 对 .qin-modal-backdrop：遮罩淡出，内部卡片轻微下沉缩小。
 * @param {Element | null | undefined} el
 * @param {{ translate?: string, scale?: number, duration?: number }} [opts]
 */
export function dismissElement(el, { translate = '0 6px', scale = 0.98, duration = MOTION_MS.fast } = {}) {
    if (!el) return Promise.resolve();
    if (leaving.has(el)) return leaving.get(el);
    if (!el.isConnected || prefersReducedMotion() || typeof el.animate !== 'function') {
        el.remove();
        return Promise.resolve();
    }
    el.classList.add('is-leaving');
    el.inert = true;
    const runs = [];
    if (el.classList.contains('qin-modal-backdrop')) {
        runs.push(play(el, [{ opacity: 0 }], duration + 30));
        const card = el.firstElementChild;
        if (card) runs.push(play(card, [{ translate, scale: String(scale) }], duration));
    } else {
        runs.push(play(el, [{ opacity: 0, translate, scale: String(scale) }], duration));
    }
    const done = Promise.all(runs).then(() => {
        leaving.delete(el);
        el.remove();
    });
    leaving.set(el, done);
    return done;
}

/**
 * 原生 <dialog> 在 close 事件里调用：等自身的退场过渡结束后再移除。
 * 浏览器不支持离散过渡、或用户开启「减少动态效果」时立即移除。
 * @param {HTMLElement} el
 */
export function removeAfterExit(el) {
    if (!el?.isConnected) return;
    // getAnimations() 会先刷新样式，刚移除 [open] 触发的退场过渡此时已创建
    const running = typeof el.getAnimations === 'function'
        ? el.getAnimations().filter(anim => anim.effect?.getComputedTiming?.().endTime !== Infinity)
        : [];
    if (!running.length || prefersReducedMotion()) {
        el.remove();
        return;
    }
    Promise.allSettled(running.map(anim => anim.finished)).then(() => {
        // 退场期间又被重新打开（showModal）就保留
        if (!el.open) el.remove();
    });
}

/**
 * 换主题时用 View Transitions API 过渡：
 * - origin 给了点击坐标：新主题从按钮处以圆形扩散铺开（深浅切换）
 * - 没给：整页柔和交叉淡入（主题工坊里切主题）
 * 不支持的浏览器或「减少动态效果」下直接同步执行。返回 Promise：DOM 更新完成后 resolve。
 * @param {() => void} update
 * @param {{ x: number, y: number } | null} [origin]
 */
export function runThemeTransition(update, origin = null) {
    if (typeof document.startViewTransition !== 'function' || prefersReducedMotion()) {
        update();
        return Promise.resolve();
    }
    const root = document.documentElement;
    const reveal = Number.isFinite(origin?.x) && Number.isFinite(origin?.y);
    if (reveal) {
        root.style.setProperty('--vt-x', `${origin.x}px`);
        root.style.setProperty('--vt-y', `${origin.y}px`);
    }
    root.classList.add(reveal ? 'qin-vt-reveal' : 'qin-vt-fade');
    const transition = document.startViewTransition(update);
    transition.finished.finally(() => root.classList.remove('qin-vt-reveal', 'qin-vt-fade'));
    return transition.updateCallbackDone.catch(() => {});
}

/**
 * 底部面板「按住把手往下拖关闭」。拖动时用内联 translate 跟手；松手时位移超过 90px
 * 或向下甩得够快就调用 onDismiss（此时内联 translate 还保留着，退场动画可以从手指位置接着走），
 * 否则清掉内联样式，由面板自身的 CSS translate 过渡弹回原位。
 * @param {HTMLElement} handle
 * @param {HTMLElement} sheet
 * @param {() => void} onDismiss
 */
export function enableSheetDrag(handle, sheet, onDismiss) {
    if (!handle || !sheet || handle.dataset.sheetDrag === 'bound') return;
    handle.dataset.sheetDrag = 'bound';
    handle.addEventListener('pointerdown', e => {
        if (e.button !== 0) return;
        e.preventDefault();
        const startY = e.clientY;
        let dy = 0;
        let samples = [{ y: startY, t: performance.now() }];
        handle.setPointerCapture?.(e.pointerId);
        sheet.getAnimations().forEach(anim => anim.cancel());
        sheet.style.transition = 'none';
        const move = ev => {
            if (ev.pointerId !== e.pointerId) return;
            // 往上拖给一点阻尼，往下 1:1 跟手
            const raw = ev.clientY - startY;
            dy = raw >= 0 ? raw : raw / 4;
            sheet.style.translate = `0 ${dy}px`;
            samples.push({ y: ev.clientY, t: performance.now() });
            if (samples.length > 5) samples = samples.slice(-5);
        };
        const end = ev => {
            if (ev.pointerId !== e.pointerId) return;
            handle.removeEventListener('pointermove', move);
            handle.removeEventListener('pointerup', end);
            handle.removeEventListener('pointercancel', end);
            const first = samples[0];
            const last = samples[samples.length - 1];
            const velocity = (last.y - first.y) / Math.max(16, last.t - first.t);
            sheet.style.transition = '';
            if (ev.type === 'pointerup' && (dy > 90 || (dy > 12 && velocity > 0.6))) {
                onDismiss();
                return;
            }
            sheet.style.translate = '';
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', end);
        handle.addEventListener('pointercancel', end);
    });
}

// 循环类「等待态」动画：重绘时需要保持相位连续
const AMBIENT_NAMES = new Set(['qinShimmer', 'qinShimmerText', 'qinBreathe', 'qinOrb', 'qinPulse', 'qinSpin', 'qinWireFlow', 'qinHeroDrift']);
const AMBIENT_SELECTOR = [
    '.qin-theme-hero-art',
    '.qin-skeleton',
    '.qin-skeleton-lines',
    '.qin-shimmer-text',
    '.qin-live-progress',
    '.is-rendering',
    '.qin-q-card.is-running',
    '.qin-queue-pill.is-busy',
    '.qin-agent-live',
    '.qin-agent-tool.is-pending',
    '.qin-btn.is-thinking',
    '.qin-wk-wires',
].join(', ');

function alignAmbientAnimations() {
    for (const anim of document.getAnimations()) {
        if (anim.startTime !== 0 && AMBIENT_NAMES.has(anim.animationName)) anim.startTime = 0;
    }
}

function touchesAmbient(records) {
    for (const record of records) {
        for (const node of record.addedNodes) {
            if (node.nodeType !== 1) continue;
            // 新增节点本身、其内部、或它被插进了某个等待态容器（例如运行中连线的 path）
            if (node.matches(AMBIENT_SELECTOR) || node.querySelector(AMBIENT_SELECTOR) || node.parentElement?.closest(AMBIENT_SELECTOR)) return true;
        }
    }
    return false;
}

let installed = false;

export function installMotion() {
    if (installed || typeof document === 'undefined' || !document.body) return;
    installed = true;

    document.addEventListener('transitionend', event => {
        const el = event.target;
        if (event.propertyName === 'opacity' && el?.classList?.contains('qin-modal-backdrop')) el.classList.add('is-settled');
    });

    if (typeof MutationObserver !== 'function' || typeof document.getAnimations !== 'function') return;
    // 只看新增节点；先用选择器粗筛（不触发样式计算），命中等待态元素才去对齐动画
    new MutationObserver(records => {
        if (touchesAmbient(records)) alignAmbientAnimations();
    }).observe(document.body, { childList: true, subtree: true });
}
