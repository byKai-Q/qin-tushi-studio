/**
 * 新手引导：第一次打开且什么都没配置时自动弹出，也可随时从顶栏「新手引导」重新打开。
 * 不强迫走完整个流程，只按用户手里的资源给出 4 条最短路线，并显示每条路线当前是否已就绪。
 */
import { store, createDefaultConfig } from './state.js';
import { escapeHtml } from './canvas-utils.js';
import { icon } from './icons.js';
import { removeAfterExit } from './motion.js';
import { t } from './i18n.js';

const DEFAULT_COMFY_URL = 'http://127.0.0.1:8188';
const seenKey = userId => `qin_onboarding_seen:${userId || 'local'}`;

const hasKey = value => typeof value === 'string' && value.trim().length > 0;

/** 纯函数：根据配置判断每条路线是否已就绪。comfyReachable 来自运行时探测，可缺省。 */
export function computeSetupStatus(config = {}, comfyReachable = false) {
    const llm = (config.llm?.profiles || []).some(profile => hasKey(profile?.apiKey));
    const cloudProfiles = [...(config.cloud?.imageProfiles || []), ...(config.cloud?.videoProfiles || [])];
    const cloud = cloudProfiles.some(profile => hasKey(profile?.apiKey));
    const novelai = hasKey(config.novelai?.apiKey);
    // 默认配置自带几条算力节点书签，只有用户自己新增的才算「配置过」。
    const builtinEndpointIds = new Set(createDefaultConfig().endpoints.map(endpoint => endpoint.id));
    const comfyCustomized = Boolean(config.comfyUrl && config.comfyUrl !== DEFAULT_COMFY_URL)
        || (config.endpoints || []).some(endpoint => !builtinEndpointIds.has(endpoint?.id));
    return {
        llm, cloud, novelai,
        comfy: Boolean(comfyReachable),
        comfyCustomized,
        // 完全空白：没有任何模型 Key、没有改过 ComfyUI 地址
        blank: !llm && !cloud && !novelai && !comfyCustomized,
    };
}

export function hasSeenOnboarding(userId, storage = globalThis.localStorage) {
    try { return storage?.getItem(seenKey(userId)) === '1'; } catch { return true; }
}

export function markOnboardingSeen(userId, storage = globalThis.localStorage) {
    try { storage?.setItem(seenKey(userId), '1'); } catch { /* 隐私模式下无法写入时忽略 */ }
}

/** 是否应在启动时自动弹出：从未看过且完全空白。已有配置的老用户不打扰。 */
export function shouldAutoShow(status, seen) {
    return !seen && status.blank;
}

const ROUTES = [
    {
        id: 'cloud', tab: 'cloud', get title() { return t('我有云端 API Key（最省事）', 'I have a cloud API key (easiest)'); },
        get steps() { return t('打开「连接 → 云端图视中转」，选一个一键模板，填入 API Key，保存。然后去「生成」页写提示词出图。', 'Open Connections → Cloud API, choose a template, enter your API key and save. Then go to Generate and enter a prompt.'); },
        ready: status => status.cloud, get action() { return t('去配置云端中转', 'Configure cloud API'); },
    },
    {
        id: 'comfy', tab: 'comfy', get title() { return t('我有 ComfyUI（本机或云机）', 'I have ComfyUI (local or cloud)'); },
        get steps() { return t('打开「连接 → ComfyUI」，填写 ComfyUI 地址（默认 http://127.0.0.1:8188），点「探测 GPU 与队列」。再到「生成」页点「捕获工作流」，不用手动上传文件。', 'Open Connections → ComfyUI, enter its address (default http://127.0.0.1:8188) and check the GPU and queue. Then use Capture workflow on the Generate page.'); },
        ready: status => status.comfy, get action() { return t('去填 ComfyUI 地址', 'Configure ComfyUI'); },
    },
    {
        id: 'private', tab: 'comfy', get title() { return t('我用云机，并且不想在云机硬盘上留数据', 'I use a cloud GPU and want memory-only storage'); },
        get steps() { return t('在「连接 → ComfyUI」页的「隐私实例」里填 SSH 信息和云机上 ComfyUI 的目录，点「启动隐私实例」。参考图、成品、临时文件只存在云机内存里，停止后自动清除。', 'Under Connections → ComfyUI → Private instance, enter SSH information and the ComfyUI directory, then start the instance. Reference images, outputs and temporary files are stored in memory and cleared on shutdown.'); },
        ready: () => false, get action() { return t('去看隐私实例', 'View private instance'); }, get hint() { return t('需要云机的 /dev/shm 足够大', 'Requires sufficient /dev/shm space'); },
    },
    {
        id: 'llm', tab: 'llm', get title() { return t('我想用对话 / 剧本分镜 / AI 伙伴', 'I want chat, storyboards or an AI partner'); },
        get steps() { return t('打开「连接 → AI 大语言模型 API」，配置档案的地址和 Key，再为所用入口选择 OpenAI 兼容、Anthropic 原生或 Gemini 原生协议。然后拉取或手填模型。', 'Open Connections → LLM API, configure a profile URL and key, and choose OpenAI compatible, Native Anthropic, or Native Gemini for your feature. Then fetch or enter a model.'); },
        ready: status => status.llm, get action() { return t('去配置对话模型', 'Configure chat models'); },
    },
];

export function openOnboarding(ctx, { auto = false } = {}) {
    document.getElementById('qin_onboarding_dialog')?.remove();
    const status = computeSetupStatus(store.config, store.comfyStats?.image?.ok === true);
    const userId = store.auth?.user?.userId;
    const dialog = document.createElement('dialog');
    dialog.id = 'qin_onboarding_dialog';
    dialog.className = 'qin-onboarding-dialog';
    dialog.setAttribute('aria-labelledby', 'qin_onboarding_title');
    dialog.innerHTML = `
        <header class="qin-modal-header">
            <div>
                <h3 id="qin_onboarding_title">${icon('sparkles', 16)} ${t('欢迎使用 Qin图视工作室', 'Welcome to Qin Vision Studio')}</h3>
                <span class="qin-meta-dim">${t('不用全配。选一条适合你手头资源的路线，几分钟就能出第一张图。', 'Choose a route that matches your resources and generate your first image in minutes.')}</span>
            </div>
            <button type="button" class="qin-icon-btn" data-ob-close aria-label="${t('关闭', 'Close')}">${icon('x', 15)}</button>
        </header>
        <div class="qin-onboarding-routes">
            ${ROUTES.map(route => {
                const ready = route.ready(status);
                return `<section class="qin-onboarding-card ${ready ? 'is-ready' : ''}">
                    <div class="qin-onboarding-head">
                        <strong>${escapeHtml(route.title)}</strong>
                        <span class="qin-onboarding-badge">${ready ? t('已就绪', 'Ready') : t('待配置', 'Setup needed')}</span>
                    </div>
                    <p>${escapeHtml(route.steps)}</p>
                    ${route.hint ? `<p class="qin-meta-dim">${escapeHtml(route.hint)}</p>` : ''}
                    <button type="button" class="qin-btn qin-btn-sm" data-ob-go="${route.tab}">${escapeHtml(route.action)}</button>
                </section>`;
            }).join('')}
        </div>
        <footer class="qin-onboarding-foot">
            <span class="qin-meta-dim">${t('之后想再看，点顶栏的「新手引导」。所有数据只保存在你自己的电脑上（data 目录）。', 'Reopen this guide from the top bar. All your data is stored on your own computer in the data directory.')}</span>
            <button type="button" class="qin-btn qin-btn-primary" data-ob-close>${t('开始使用', 'Get started')}</button>
        </footer>`;
    const close = () => dialog.close();
    dialog.querySelectorAll('[data-ob-close]').forEach(button => button.addEventListener('click', close));
    dialog.querySelectorAll('[data-ob-go]').forEach(button => button.addEventListener('click', () => {
        close();
        ctx.navigateEnginesTab(button.dataset.obGo);
    }));
    dialog.addEventListener('close', () => { markOnboardingSeen(userId); removeAfterExit(dialog); }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
    return { dialog, auto, status };
}

/** 启动时调用：完全空白且没看过才自动弹出，否则静默记为已看过。 */
export function maybeShowOnboarding(ctx) {
    const userId = store.auth?.user?.userId;
    const status = computeSetupStatus(store.config, false);
    if (shouldAutoShow(status, hasSeenOnboarding(userId))) return openOnboarding(ctx, { auto: true });
    if (!status.blank) markOnboardingSeen(userId);
    return null;
}
