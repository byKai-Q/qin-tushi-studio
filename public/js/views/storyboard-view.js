import { getLanguage, t as tr } from '../i18n.js';
/**
 * 视图：剧本分镜 RP 剧场（Storyboard & RP Theater）
 * ST 级清爽沉浸式阅读体验 + 一键捕捉出图/图生视频/进导演台：
 * - 居中悬浮单行图标栏（角色 / 预设 / 设置 / 主题 / 亮暗 / 全屏），零冗余杂讯
 * - 左右面板改为按需滑出浮层抽屉（绝不挤压中央阅读区宽度），进入全屏自动收起抽屉
 * - 支持无框纯纸张阅读流、引号/斜体分色高亮、隐藏头像、可调阅读宽度与字号
 * - 内嵌分镜卡片默认超紧凑单行收纳（点击「微调词」按需展开），告别占屏大输入框
 * - 底部采用类 ST 单行自适应纤薄输入条，把 90% 以上的屏幕空间留给文字与画面
 */

import { TAG_PRESETS, buildTagRegExp, normalizeMediaCapture, streamingProsePrefix } from '../core/tag-parser.js';
import { getStoryboardCards, resolveStoryboardFrames } from '../core/storyboard-frames.js';
import { normalizeCharacterReferences, pictureNumbers, storyboardImageOptions, storyboardReferenceSettings } from '../core/storyboard-references.js';
import { mountCharacterReferences } from './character-references.js';
import { resolveComfyVideoMediaBindings } from '../core/comfy-video-media.js';
import { MUPIXART_SD55_PROTOCOL } from '../core/cloud-presets.js';
import { cloudReferenceSettings, cloudVideoReferenceSettings, mediaDimensionsLabel, mediaFileExtension, parseCloudMediaUrls } from '../core/cloud-media-inputs.js';
import { requestTela, telaPrivacyEnabled } from '../core/tela-client.js';
import { normalizeTelaFrameScale, telaStoryboardSizeSettings } from '../core/tela-frame-size.js';
import { redactDiagnostic } from '../core/error-diagnostics.js';
import { normalizeSamplingValue } from '../core/llm-sampling.js';
import { formatPromptCacheUsage } from '../core/llm-usage.js';
import {
    buildRpRequest,
    buildStoryboardContextPreview,
    getRpCachePolicy,
    MAX_RP_ENTRY_DEPTH,
    moveStoryboardContextEntry,
    normalizeImportedPresetJson,
    normalizeImportedCharacterJson,
} from '../core/rp-engine.js';
import { resolveDirectorVisionProfile, store } from '../state.js';
import { studioApi } from '../api.js';
import { queueEngine, buildPreviewPrompts, formatQueueStageText } from '../queue-engine.js';
import {
    escapeHtml,
    copyTextToClipboard,
    downloadTextFile,
    readFileAsDataUrl,
    mountSingleActiveVideo,
    releaseActiveInlineVideo,
    formatGenerationDuration,
    formatTimeAgo,
} from '../canvas-utils.js';
import { icon } from '../icons.js';
import { showToast, openLightbox } from '../ui-kit.js';
import { getActiveThemeProfile } from '../theme-engine.js';
import { renderModelPicker, bindModelPicker } from '../model-picker.js';
import { resolveActiveWorldBooks } from '../core/world-info.js';
import { openWorldBookManager } from './world-book-modal.js';
import { dismissElement } from '../motion.js';
import { bindChatMarkdownCopy, preserveChatMarkdownScroll, renderChatMarkdown } from '../chat-markdown.js';
import {
    PROMPT_ASSISTANT_CHIPS,
    buildPromptAssistantEdit,
    buildPromptAssistantMessages,
    normalizePromptAssistantTarget,
    parsePromptAssistantReply,
    promptAssistantPatch,
} from '../core/prompt-assistant.js';

const rpRuntime = {
    isSubmitting: false,
    streamingMsgId: null,
    streamStartedAt: 0,
    get isStreaming() { return this.streamingMsgId !== null; },
    isBranching: false,
    get isBusy() { return this.isSubmitting || this.isStreaming || this.isBranching; },
    streamAbort: null,
    editingMsgId: null,
    draftInput: '',
    expandedEntryId: null,
    expandedContextRows: new Set(),
    contextSettingsOpen: false,
    movingContextPresets: new WeakSet(),
    captureRuleOpen: false,
    activePanel: null, // null | 'left' | 'right' | 'settings'
    expandedCards: new Set(), // 手动展开微调词的卡片 cardKey
    promptOverrides: new Map(), // 当前工作区、会话及候选分镜的待保存画面提示词
    videoPromptOverrides: new Map(), // 当前工作区、会话及候选分镜的待保存视频提示词
    pendingPromptSaves: new Map(),
    promptAssistants: new Map(), // 每张分镜卡独立的「提示词修改小助手」运行态与多轮上下文
    referenceUploads: new Set(),
    telaConnection: null,
    privateVideoWorkspace: '',
    privateVideos: new Map(),
    privateReferenceItems: [],
    privateVideoCheckedAt: 0,
    privateVideoTimer: null,
    freeformVideoSettingsOpen: false,
    freeformResults: null,
    stickToBottom: true, // 贴底跟随：用户上翻后暂停自动滚动，回到底部再恢复
    lastUserScrollUpAt: 0,
    lastChatId: '',
    lastRenderedPanel: null, // 上一次重绘时打开的浮层；只有变化时才播入场动画
    chatSaveChain: Promise.resolve(),
    deletingChatIds: new Set(),
};

const RP_PANEL_SHEETS = '.qin-rp-canvas > .qin-rp-float-drawer, .qin-rp-canvas > .qin-rp-popover';
const RP_PANEL_LAYERS = `.qin-rp-canvas > .qin-rp-backdrop, ${RP_PANEL_SHEETS}`;

/** 关闭浮层抽屉 / 设置浮窗：先播退场（左抽屉向左、右抽屉向右、浮窗上收），播完再重绘 */
function closeRpPanel() {
    if (!rpRuntime.activePanel) return;
    rpRuntime.activePanel = null;
    // 退场期间又立刻点开，也要重新播入场
    rpRuntime.lastRenderedPanel = null;
    document.querySelectorAll('.qin-rp-dock-btn.is-active').forEach(btn => btn.classList.remove('is-active'));
    const exits = [...document.querySelectorAll(RP_PANEL_LAYERS)].map(layer => {
        if (layer.classList.contains('qin-rp-backdrop')) return dismissElement(layer, { translate: '0 0', scale: 1 });
        if (layer.classList.contains('is-left')) return dismissElement(layer, { translate: '-14px 0', scale: 0.99 });
        if (layer.classList.contains('is-right')) return dismissElement(layer, { translate: '14px 0', scale: 0.99 });
        return dismissElement(layer, { translate: '0 -6px', scale: 0.98 });
    });
    Promise.all(exits).then(() => store.emit('rp'));
}

const STICK_THRESHOLD_PX = 48;
// 公开思考文本仅随当前页面的消息对象保留，不写入聊天文件或下一轮提示词。
const replyReasoning = new WeakMap();

const replyTimeOptions = {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
};
const replyTimeFormats = new Map();

function replyTimeFormat() {
    const language = getLanguage();
    if (!replyTimeFormats.has(language)) replyTimeFormats.set(language, new Intl.DateTimeFormat(language, replyTimeOptions));
    return replyTimeFormats.get(language);
}

function renderReplyTime(timestamp) {
    if (!timestamp) return '';
    const date = new Date(timestamp);
    if (!Number.isFinite(date.getTime())) return '';
    return `<time class="qin-meta-dim" datetime="${date.toISOString()}">${replyTimeFormat().format(date)}</time>`;
}

function elapsedReplyTime() {
    return tr(`已用 ${Math.floor((performance.now() - rpRuntime.streamStartedAt) / 1000)} 秒`, tr.format`Elapsed ${Math.floor((performance.now() - rpRuntime.streamStartedAt) / 1000)}s`);
}

function isNearBottom(box) {
    return box.scrollHeight - box.scrollTop - box.clientHeight < STICK_THRESHOLD_PX;
}

/** 仅在贴底状态下滚到底；用户正在往上翻看时绝不抢滚动条 */
function followStreamIfSticky(force = false) {
    const box = document.getElementById('rp_messages_box');
    if (box && rpRuntime.stickToBottom) {
        if (!force && (box.querySelector('video') || box.contains(document.activeElement) && document.activeElement.matches('textarea, input, select'))) {
            rpRuntime.stickToBottom = false;
        } else box.scrollTop = box.scrollHeight;
    }
    syncJumpLatestBtn();
}

function syncJumpLatestBtn() {
    const btn = document.getElementById('rp_jump_latest');
    const box = document.getElementById('rp_messages_box');
    if (!btn || !box) return;
    const show = !(rpRuntime.stickToBottom || isNearBottom(box));
    // 按钮与输入栏同在画布容器内：贴在消息区可视底边上方，避免压住输入框
    if (show) btn.style.bottom = `${Math.max(14, box.parentElement.clientHeight - (box.offsetTop + box.clientHeight) + 14)}px`;
    // 显隐走 CSS 过渡（浮入 / 淡出）；visibility 收起后按钮也不会被 Tab 聚焦
    btn.classList.toggle('is-visible', show);
}

function bindStickyScroll(box) {
    if (!box) return;
    const markUp = () => {
        rpRuntime.stickToBottom = false;
        rpRuntime.lastUserScrollUpAt = Date.now();
        syncJumpLatestBtn();
    };
    box.addEventListener('wheel', e => e.deltaY < 0 && markUp(), { passive: true });
    let touchY = 0;
    box.addEventListener('touchstart', e => (touchY = e.touches[0]?.clientY || 0), { passive: true });
    box.addEventListener('touchmove', e => (e.touches[0]?.clientY || 0) > touchY + 4 && markUp(), { passive: true });
    box.addEventListener('keydown', e => ['ArrowUp', 'PageUp', 'Home'].includes(e.key) && markUp());
    // 拖动滚动条：按下时先暂停跟随，松手后按位置判断
    box.addEventListener('pointerdown', e => {
        if (e.target === box && e.offsetX > box.clientWidth) markUp();
    });
    box.addEventListener(
        'scroll',
        () => {
            // 平滑滚动动画的头几帧仍可能离底部很近，上翻后 400ms 内不重新贴底，避免被下一段流式输出拽回去
            if (isNearBottom(box)) {
                if (Date.now() - rpRuntime.lastUserScrollUpAt > 400) rpRuntime.stickToBottom = true;
            } else if (!rpRuntime.isStreaming) {
                rpRuntime.stickToBottom = false;
            }
            syncJumpLatestBtn();
        },
        { passive: true },
    );
}

// 全局 Esc 关闭浮层抽屉（仅绑定一次）
if (!window.__qinRpEscBound) {
    window.__qinRpEscBound = true;
    document.addEventListener('keydown', e => {
        // 正在播退场的弹窗（.is-leaving）不算打开中
        if (e.key === 'Escape' && rpRuntime.activePanel && !document.querySelector('.qin-modal-backdrop:not(.is-leaving)')) {
            closeRpPanel();
        }
    });
}

export function getLegacyTagConfig() {
    const cfg = store.config;
    const vcfg = cfg.video || {};
    return {
        mode: cfg.tagMode || 'tag_pair',
        startTag: cfg.startTag || '<image>',
        endTag: cfg.endTag || '</image>',
        regexPattern: cfg.regexPattern || '',
        regexFlags: cfg.regexFlags || '',
        legacyCardSlots: true,
        videoEnabled: true,
        mediaStartTag: vcfg.mediaStartTag || '<media>',
        mediaEndTag: vcfg.mediaEndTag || '</media>',
        videoStartTag: vcfg.videoStartTag || '[video]',
        videoEndTag: vcfg.videoEndTag || '[/video]',
    };
}

export function getTagConfig(preset = getActivePreset()) {
    return { ...getLegacyTagConfig(), ...normalizeMediaCapture(preset?.mediaCapture), legacyCardSlots: false };
}

export function getReplyTagConfig(message, index = message?.activeSwipe || 0) {
    return message?.swipeTagConfigs?.[index] || getLegacyTagConfig();
}

function getActivePreset() {
    return store.rpPresets.find(p => p.id === store.config.rp.activePresetId) || store.rpPresets[0] || null;
}

function getActiveCharacter() {
    return store.rpCharacters.find(c => c.id === store.config.rp.activeCharId) || store.rpCharacters[0] || null;
}

function storyboardCardKey(msg, slot) {
    return `${msg.id}:${msg.activeSwipe || 0}:${slot}`;
}

function scopedStoryboardCardKey(cardKey) {
    return `${store.auth.user?.userId}/${store.activeRpChat?.id}/${cardKey}`;
}

function resetPrivateVideoWorkspace() {
    const workspaceId = store.auth.user?.userId || '';
    if (rpRuntime.privateVideoWorkspace === workspaceId) return;
    rpRuntime.privateVideoWorkspace = workspaceId;
    clearTimeout(rpRuntime.privateVideoTimer);
    rpRuntime.privateVideoTimer = null;
    rpRuntime.privateVideos.clear();
    for (const state of rpRuntime.promptAssistants.values()) state.abort?.abort();
    rpRuntime.promptAssistants.clear();
    for (const item of rpRuntime.privateReferenceItems) URL.revokeObjectURL(item.url);
    rpRuntime.privateReferenceItems = [];
    rpRuntime.privateVideoCheckedAt = 0;
    if (rpRuntime.freeformResults?.workspaceId !== workspaceId) rpRuntime.freeformResults = null;
}

store.subscribe(topic => {
    if (topic === 'auth' || topic === 'init') resetPrivateVideoWorkspace();
});

function storyboardVideoHistory(history, key) {
    resetPrivateVideoWorkspace();
    const saved = Array.isArray(history?.videos) ? history.videos : [];
    const temporary = rpRuntime.privateVideos.get(key);
    const privateItems = temporary?.items || [];
    return {
        versions: [...saved, ...privateItems],
        active: privateItems.find(item => item.id === temporary?.selectedId) || saved[history?.activeVidIdx ?? 0] || saved.at(-1) || privateItems.at(-1),
    };
}

function removePrivateVideoItem(key, id) {
    const entry = rpRuntime.privateVideos.get(key);
    if (!entry) return;
    entry.items = entry.items.filter(item => item.id !== id);
    if (entry.selectedId === id) entry.selectedId = entry.items.at(-1)?.id;
    if (!entry.items.length) rpRuntime.privateVideos.delete(key);
}

function privateVideoRequest(item, method) {
    const url = new URL(item.url, location.origin);
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/studio/tela/private-media/')) throw new Error(tr('无效的临时视频地址', "Invalid temporary video URL"));
    return fetch(url, { method, cache: 'no-store', credentials: 'same-origin', headers: { 'X-Studio-Workspace': store.auth.user?.userId || '' } });
}

function checkPrivateVideoAvailability() {
    resetPrivateVideoWorkspace();
    const privateFreeformSlots = [...(rpRuntime.freeformResults?.slots.values() || [])].filter(slot => slot.videos?.some(item => item.ephemeral));
    if (!rpRuntime.privateVideos.size && !privateFreeformSlots.length) return;
    if (!rpRuntime.privateVideoTimer) rpRuntime.privateVideoTimer = setTimeout(() => {
        rpRuntime.privateVideoTimer = null;
        checkPrivateVideoAvailability();
    }, 15000);
    if (Date.now() - rpRuntime.privateVideoCheckedAt < 15000) return;
    rpRuntime.privateVideoCheckedAt = Date.now();
    const workspace = rpRuntime.privateVideoWorkspace;
    const checkedIds = new Set([...rpRuntime.privateVideos.values()].flatMap(entry => entry.items.map(item => item.id))
        .concat(privateFreeformSlots.flatMap(slot => slot.videos.filter(item => item.ephemeral).map(item => item.id))));
    void requestTela('/state', { workspaceId: workspace }).then(state => {
        if (workspace !== store.auth.user?.userId || workspace !== rpRuntime.privateVideoWorkspace || !Array.isArray(state.jobs)) return;
        const retained = new Set(state.jobs.filter(job => job.result?.ephemeral).map(job => job.result.id));
        let changed = false;
        for (const [key, entry] of rpRuntime.privateVideos) {
            for (const item of [...entry.items]) {
                if (!checkedIds.has(item.id) || retained.has(item.id)) continue;
                removePrivateVideoItem(key, item.id);
                changed = true;
            }
        }
        for (const slot of privateFreeformSlots) {
            const videos = slot.videos.filter(item => !item.ephemeral || !checkedIds.has(item.id) || retained.has(item.id));
            if (videos.length !== slot.videos.length) {
                slot.videos = videos;
                if (!videos.some(item => item.id === slot.video?.id)) slot.video = videos.at(-1);
                changed = true;
            }
        }
        if (changed) store.emit(store.config.rp.mode === 'freeform' ? 'rp' : 'rp_media');
    }).catch(() => { /* 网络临时失败时保留会话记录，等待下一次检查 */ });
}

function renderMediaTiming(item) {
    const known = item?.durationMs != null && Number(item.durationMs) > 0;
    return `<span class="qin-meta-dim mono" title="${known ? tr('实际任务生成耗时', "Actual generation duration") : tr('此历史作品未记录生成耗时', "Generation duration was not recorded for this item")}"><strong>${escapeHtml(formatGenerationDuration(item?.durationMs))}</strong></span>`;
}

async function persistActiveChat(chat = store.activeRpChat, ch = getActiveCharacter(), workspaceId = store.auth.user?.userId, replyId) {
    if (!ch || !chat || rpRuntime.deletingChatIds.has(chat.id) || store.auth.user?.userId !== workspaceId) return;
    const historyWindowAtSave = chat.historyWindow;
    const snapshot = structuredClone(chat);
    // 同时完工的分镜按快照顺序保存，保留页面中可能已经产生的后续修改。
    const save = rpRuntime.chatSaveChain.catch(() => {}).then(async () => {
        if (store.auth.user?.userId !== workspaceId || rpRuntime.deletingChatIds.has(chat.id)) return;
        if (replyId && store.activeRpChat !== chat) {
            // 生成期间可以切换剧场。只更新原回复，避免用旧会话覆盖其他编辑或恢复已删除的剧场。
            const current = await studioApi.getRpChat(ch.id, chat.id).catch(err => {
                if (err.status !== 404) throw err;
            });
            const destination = current?.chat?.messages.find(m => m.id === replyId);
            const source = snapshot.messages.find(m => m.id === replyId);
            if (!destination || !source || store.auth.user?.userId !== workspaceId || rpRuntime.deletingChatIds.has(chat.id)) return;
            for (const field of ['content', 'swipes', 'activeSwipe', 'swipeTimes', 'swipeErrors', 'swipeTagConfigs', 'swipeUsages']) {
                if (field in source) destination[field] = source[field];
            }
            return studioApi.saveRpChat(ch.id, current.chat, workspaceId);
        }
        return studioApi.saveRpChat(ch.id, snapshot, workspaceId);
    });
    rpRuntime.chatSaveChain = save;
    const res = await save;
    if (res?.chat && store.auth.user?.userId === workspaceId && getActiveCharacter()?.id === ch.id) {
        if (store.activeRpChat === chat) {
            chat.updatedAt = res.chat.updatedAt;
            if (chat.historyWindow === historyWindowAtSave && res.chat.historyWindow) chat.historyWindow = res.chat.historyWindow;
        }
        store.upsertRpChatSummary(res.chat);
    }
}

export async function attachDirectorResultToStoryboard(source, item) {
    const { workspaceId, characterId, chatId } = source;
    if (workspaceId !== store.auth.user?.userId) return false;
    const save = rpRuntime.chatSaveChain.catch(() => {}).then(async () => {
        if (workspaceId !== store.auth.user?.userId || rpRuntime.deletingChatIds.has(chatId)) return false;
        const result = await studioApi.attachRpRefinement(source, item.id);
        if (workspaceId !== store.auth.user?.userId) return false;
        applyStoryboardMediaHistory({ ...source, cardKey: result.cardKey }, result);
        const summary = store.rpChatList.find(entry => entry.id === chatId && entry.characterId === characterId);
        if (summary) summary.updatedAt = result.updatedAt;
        return result.added;
    });
    rpRuntime.chatSaveChain = save;
    return save;
}

function getStoryboardCardSource(cardKey, messageId) {
    const workspaceId = store.auth.user?.userId;
    const characterId = getActiveCharacter()?.id;
    const chatId = store.activeRpChat?.id;
    if (!workspaceId || !characterId || !chatId || !messageId || !cardKey) return null;
    return { workspaceId, characterId, chatId, messageId, cardKey };
}

function getStoryboardImageSource(control, itemId) {
    const source = getStoryboardCardSource(control.closest('[data-rp-card]')?.dataset.rpCard, control.closest('[data-msg-id]')?.dataset.msgId);
    return source && { ...source, sourceItemId: itemId };
}

/**
 * 将单条消息正文与其中的画面/复合标签切片，便于原地折叠渲染内嵌图视卡片
 */
function sliceMessageWithTags(content, matches) {
    const text = String(content || '');
    if (!matches.length) return [{ type: 'text', text }];
    const parts = [];
    let cursor = 0;
    for (let i = 0; i < matches.length; i++) {
        const m = matches[i];
        if (m.startOffset > cursor) {
            const seg = text.slice(cursor, m.startOffset);
            if (seg.trim()) parts.push({ type: 'text', text: seg });
        }
        parts.push({ type: 'tag', match: m, slotIdx: m.index });
        cursor = m.endOffset;
    }
    if (cursor < text.length) {
        const tail = text.slice(cursor);
        if (tail.trim()) parts.push({ type: 'text', text: tail });
    }
    return parts;
}

function renderMessageBody(msg, character, snap, renderCard) {
    const text = msg.content || '';
    const prose = value => `<div class="qin-rp-prose qin-chat-markdown">${renderChatMarkdown(value, { narrative: true })}</div>`;
    if (msg.role === 'user') return prose(text);
    if (!text.trim()) {
        // 等首个字之前：三行流光骨架占位正文，读屏仍能读到状态
        if (rpRuntime.streamingMsgId === msg.id) return ('<div class="qin-skeleton-lines is-prose" role="status" aria-label="' + tr("正在等待模型返回正文", "Waiting for the model's reply") + '"><span></span><span></span><span></span></div>');
        return msg.swipeErrors?.[msg.activeSwipe || 0] ? '' : ('<span class="qin-meta-dim">' + tr("这次回复没有正文，当时没有保存错误详情。", "This reply has no content, and error details were not saved.") + '</span>');
    }
    const tagConfig = getReplyTagConfig(msg);
    renderCard ??= (match, slot) => renderInlineMediaCard(msg, match, slot, character, snap);
    const matches = getStoryboardCards(text, tagConfig);
    if (store.config.rp?.collapseRawTags === false) {
        return prose(text) + matches.map(match => renderCard(match, match.index)).join('');
    }
    const parts = sliceMessageWithTags(text, matches);
    return parts.map((part, i) => {
        if (part.type === 'tag') return renderCard(part.match, part.slotIdx);
        if (i === parts.length - 1 && rpRuntime.streamingMsgId === msg.id) {
            const visible = streamingProsePrefix(part.text, tagConfig);
            if (visible.length < part.text.length) {
                return (visible.trim() ? prose(visible.trimEnd()) : '') + ('<span class="qin-meta-dim qin-shimmer-text">' + tr("正在编写分镜…", "Writing storyboard…") + '</span>');
            }
        }
        return prose(part.text);
    }).join('');
}

function renderReplyFailure(msg) {
    const index = msg.activeSwipe || 0;
    const failure = msg.swipeErrors?.[index];
    if (!failure) return '';
    const key = `chat:${msg.id}:${index}`;
    return `<details class="qin-error-details" data-error-key="${escapeHtml(key)}"><summary>${escapeHtml(failure.message)} ${tr("· 查看错误详情", "· View error details")}</summary><pre>${escapeHtml(failure.detail)}</pre></details>`;
}

function renderReplyReasoning(msg) {
    if (!store.config.rp?.showReasoning) return '';
    const text = replyReasoning.get(msg)?.[msg.activeSwipe || 0];
    if (!text && rpRuntime.streamingMsgId !== msg.id) return '';
    return `<details data-rp-reasoning ${text ? '' : 'hidden'}><summary style="cursor:pointer">${tr("查看模型思考文本", "View model reasoning")}</summary><pre style="white-space:pre-wrap;overflow-wrap:anywhere">${escapeHtml(text)}</pre></details>`;
}

function buildEffectiveImagePrompt(rawPrompt, character) {
    const base = String(rawPrompt || '').trim();
    if (store.config.rp?.injectCharVisualPrompt && character?.visualPrompt) {
        const vp = character.visualPrompt.trim();
        if (pictureNumbers(base).length || pictureNumbers(vp).length) return base;
        if (vp && !base.toLowerCase().includes(vp.slice(0, 20).toLowerCase())) {
            return `${vp}, ${base}`;
        }
    }
    return base;
}

function autoResizeComposer(ta) {
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(180, Math.max(36, ta.scrollHeight))}px`;
}

/**
 * 超紧凑内嵌分镜图视卡片：
 * 默认单行轻盈收纳（~40px），点击「微调词」再按需展开编辑，绝不喧宾夺主
 */
function mediaFailureRecord(task) {
    return {
        id: task.id, kind: task.kind, engine: task.engine, finishedAt: task.finishedAt,
        failureStage: redactDiagnostic(task.failureStage || ''),
        error: redactDiagnostic(task.error || task.stageText || tr('执行失败', "Execution failed")),
        errorDetails: redactDiagnostic(task.errorDetails || ''),
        ...(task.remoteTaskId && (task.cloudImageProfileId || task.cloudVideoProfileId) ? {
            remoteTaskId: task.remoteTaskId, cloudImageProfileId: task.cloudImageProfileId, cloudVideoProfileId: task.cloudVideoProfileId,
            remoteTaskPhase: task.remoteTaskPhase, sourceItemId: task.sourceItemId,
            ...(task.lastFrameCardKey ? { lastFrameCardKey: task.lastFrameCardKey, lastFrameItemId: task.lastFrameItemId } : {}),
        } : {}),
    };
}

function renderMediaFailure(failure) {
    if (!failure) return '';
    const summary = redactDiagnostic(failure.error || tr('执行失败', "Execution failed")).replace('（点击展开查看详细日志）', '');
    const log = [
        tr(`任务：${failure.id} · ${failure.engine}`, tr.format`Task: ${failure.id} · ${failure.engine}`),
        failure.finishedAt && `${tr('失败时间：', 'Failed at: ')}${new Date(failure.finishedAt).toLocaleString(getLanguage())}`,
        failure.failureStage && tr(`执行阶段：${failure.failureStage}`, tr.format`Stage: ${failure.failureStage}`),
        tr(`错误：${summary}`, tr.format`Error: ${summary}`),
        failure.errorDetails || tr('未收到额外的错误日志。', "No additional error log received."),
    ].filter(Boolean).join('\n');
    return `<details class="qin-error-details" data-error-key="media-${escapeHtml(failure.id)}">
        <summary>${failure.kind === 'video' ? tr('视频', "Video") : tr('生图', "Image")}${tr('失败 ·', ' failed ·')} ${escapeHtml(summary)} ${tr("· 查看错误详情", "· View error details")}</summary>
        <pre>${escapeHtml(redactDiagnostic(log))}</pre>
    </details>`;
}

function renderPendingMediaTask(pending) {
    if (!pending) return '';
    const heading = tr(`${pending.remoteTaskPhase === 'result_ready' ? tr('已生成', "Generated") : tr('已受理', "Accepted")} · 成品待取回`, tr.format`${pending.remoteTaskPhase === 'result_ready' ? tr('已生成', "Generated") : tr('已受理', "Accepted")} · Output awaiting retrieval`);
    const details = [pending.error, pending.errorDetails].filter(Boolean).join('\n');
    return `<div class="qin-box">
        <strong>${pending.kind === 'video' ? tr('视频 · ', "Video · ") : ''}${heading}</strong>
        <div class="qin-meta-dim" style="overflow-wrap:anywhere;">${tr("任务 ID ·", "Task ID ·")} <code>${escapeHtml(pending.remoteTaskId)}</code></div>
        ${details ? `<details data-error-key="remote-${escapeHtml(pending.remoteTaskId)}">
            <summary>${tr("取回详情", "Retrieval details")}</summary><pre class="qin-prompt-pre">${escapeHtml(redactDiagnostic(details))}</pre>
        </details>` : ''}
    </div>`;
}

function getPendingMediaTask(history, tasks, kind) {
    const isVideo = kind === 'video';
    const pending = history?.[isVideo ? 'pendingVideoTask' : 'pendingImageTask'];
    if (pending) return pending;
    const recent = tasks.find(task => task.kind === kind);
    const profileId = recent?.[isVideo ? 'cloudVideoProfileId' : 'cloudImageProfileId'];
    const closed = history?.[isVideo ? 'closedVideoTaskIds' : 'closedImageTaskIds'];
    if (recent?.remoteTaskId && profileId && recent.status !== 'done' && !closed?.includes(recent.remoteTaskId)) {
        return { ...mediaFailureRecord(recent), error: redactDiagnostic(recent.error || '') };
    }
    return null;
}

function usesLocalStoryboardFrame() {
    const engine = getRpVideoEngine();
    if (engine === 'tela' || store.config.rp.videoUseStoryboardFrame === false) return false;
    if (engine === 'comfyui') return Boolean(resolveComfyVideoMediaBindings(store.config.video).firstFrame);
    const capabilities = getRpMediaReferenceSettings('video');
    return !capabilities || capabilities.firstFrame === 'data_url';
}

function supportsStoryboardFramePair() {
    const rp = store.config.rp;
    const engine = getRpVideoEngine();
    if (engine === 'tela') return getRpTelaMode(rp) === 'fl2va' && rp.telaUseStoryboardFrame !== false;
    if (rp.videoUseStoryboardFrame === false) return false;
    if (engine === 'comfyui') {
        const inputs = resolveComfyVideoMediaBindings(store.config.video);
        return Boolean(inputs.firstFrame && inputs.lastFrame);
    }
    const inputs = getRpMediaReferenceSettings('video');
    return inputs?.firstFrame === 'data_url' && inputs.lastFrame === 'data_url';
}

function storyboardFramePairHint() {
    return tr('该段需要首尾帧。可绑定 ComfyUI 的首尾帧加载节点、选择支持上传首尾帧的云端档案，或使用 Tela FL2VA。', 'This shot needs both frames. Bind ComfyUI frame loaders, choose a cloud profile that accepts both frame uploads, or use Tela FL2VA.');
}

function clearPromptAssistantResult(state) {
    Object.assign(state, {
        error: '', notice: '', diagnosis: '', changes: '',
        proposedImagePrompt: '', proposedVideoPrompt: '', proposal: null,
    });
}

function getPromptAssistantState(scopedKey, { hasVideo, videoOnly } = {}) {
    let state = rpRuntime.promptAssistants.get(scopedKey);
    if (!state) {
        state = {
            target: videoOnly ? 'video' : 'image',
            attachImage: false,
            draftInput: '',
            running: false,
            saving: false,
            abort: null,
            history: [],
            undoSnapshot: null,
        };
        clearPromptAssistantResult(state);
        rpRuntime.promptAssistants.set(scopedKey, state);
    }
    const target = normalizePromptAssistantTarget(state.target, { hasVideo });
    if (state.target !== target && !state.running && !state.saving) {
        state.target = target;
        clearPromptAssistantResult(state);
    }
    return state;
}

function resolvePromptAssistantLlm({ attachImage = false } = {}) {
    if (attachImage) {
        const vision = resolveDirectorVisionProfile(store.config);
        // 独立审图配置即使从未设置也带有默认模型名，不能因此抢走分镜档案。
        if (vision?.model && (vision.id || vision.apiKey?.trim() ||
            (vision.provider === 'openai_compat' && vision.baseUrl?.trim()))) return vision;
    }
    return store.getLlmProfileFor('storyboard');
}

function renderPromptAssistantHtml(cardKey, msgId, slotIdx, { hasVideo = false, hasImage = false, videoOnly = false } = {}) {
    const scopedKey = scopedStoryboardCardKey(cardKey);
    const state = getPromptAssistantState(scopedKey, { hasVideo, videoOnly });
    const llm = resolvePromptAssistantLlm({ attachImage: hasImage && state.attachImage });
    const busy = state.running || state.saving;
    const hasResult = Boolean(busy || state.notice || state.error || state.diagnosis || state.changes || state.proposedImagePrompt || state.proposedVideoPrompt);
    const canApply = !busy && state.proposal && state.proposal !== state.undoSnapshot;
    const targetOptions = hasVideo
        ? [
            ['image', tr('修画面', 'Image')],
            ['video', tr('修视频', 'Video')],
            ['both', tr('一起修', 'Both')],
        ]
        : [];
    const changesLines = String(state.changes || '')
        .split(/\r?\n/)
        .map(line => line.replace(/^\s*[-*•]\s*/, '').trim())
        .filter(Boolean);

    return `
        <div class="qin-rp-pa-box" data-rp-prompt-assistant="${escapeHtml(cardKey)}" data-msg-id="${escapeHtml(msgId)}" data-slot-idx="${slotIdx}" data-has-video="${hasVideo ? '1' : '0'}">
            <div class="qin-rp-pa-head">
                <div class="qin-rp-pa-title">
                    ${icon('wand', 12)}
                    <strong>${tr('提示词修改小助手', 'Prompt Fix Assistant')}</strong>
                    ${llm?.model ? `<span class="qin-meta-dim mono qin-rp-pa-model" title="${escapeHtml(llm.model)}">${escapeHtml(llm.model)}</span>` : `<span class="qin-meta-dim">${tr('未配置模型', 'No model')}</span>`}
                </div>
                <div class="qin-rp-pa-controls">
                    ${targetOptions.length ? `<div class="qin-seg-ctrl is-sm qin-rp-pa-target" role="group" aria-label="${tr('修改范围', 'Fix scope')}">
                        ${targetOptions.map(([val, label]) => `<button type="button" class="${state.target === val ? 'is-active' : ''}" aria-pressed="${state.target === val}" data-rp-pa-target="${val}" data-card-key="${escapeHtml(cardKey)}" ${busy ? 'disabled' : ''}>${label}</button>`).join('')}
                    </div>` : ''}
                    <label class="qin-check-mini qin-rp-pa-attach" data-rp-pa-attach-wrap ${hasImage ? '' : 'hidden'} title="${tr('把当前生成的图片发给视觉模型一起诊断问题', 'Attach the generated image for visual diagnosis')}">
                        <input type="checkbox" data-rp-pa-attach="${escapeHtml(cardKey)}" ${state.attachImage ? 'checked' : ''} ${busy ? 'disabled' : ''} />
                        <span>${tr('带当前成图', 'Attach image')}</span>
                    </label>
                    ${state.undoSnapshot ? `<button type="button" class="qin-btn-xs" data-rp-pa-undo="${escapeHtml(cardKey)}" ${busy ? 'disabled' : ''}>${icon('undo', 11)} ${tr('撤销修改', 'Undo')}</button>` : ''}
                    ${(state.history.length || hasResult) && !busy ? `<button type="button" class="qin-btn-xs" data-rp-pa-reset="${escapeHtml(cardKey)}" title="${tr('清空小助手记录', 'Reset assistant')}">${icon('x', 11)}</button>` : ''}
                </div>
            </div>

            <div class="qin-rp-pa-chips">
                ${PROMPT_ASSISTANT_CHIPS.map(chip => {
                    const label = tr(chip.zh, chip.en);
                    const text = tr(chip.textZh, chip.textEn);
                    return `<button type="button" class="qin-rp-pa-chip" data-rp-pa-chip="${escapeHtml(cardKey)}" data-chip-text="${escapeHtml(text)}" ${state.running ? 'disabled' : ''}>${escapeHtml(label)}</button>`;
                }).join('')}
            </div>

            <div class="qin-rp-pa-input-row">
                <input type="text" class="qin-input qin-rp-pa-input" data-rp-pa-input="${escapeHtml(cardKey)}" value="${escapeHtml(state.draftInput)}" placeholder="${escapeHtml(tr('描述图片或视频哪里不对（如：手多一根手指、杯子悬空、镜头太远、转身方向反了…）', 'Describe what went wrong in the image/video (e.g., extra finger, floating cup, wrong camera distance...)'))}" ${state.running ? 'disabled' : ''} />
                ${
                    state.running
                        ? `<button type="button" class="qin-btn-xs is-danger qin-rp-pa-send" data-rp-pa-stop="${escapeHtml(cardKey)}">${icon('square', 11)} ${tr('停止', 'Stop')}</button>`
                        : `<button type="button" class="qin-btn-xs qin-btn-accent qin-rp-pa-send" data-rp-pa-run="${escapeHtml(cardKey)}" ${state.saving ? 'disabled' : ''}>${icon('sparkles', 11)} ${state.saving ? tr('保存中…', 'Saving…') : tr('分析并修改', 'Diagnose & fix')}</button>`
                }
            </div>

            ${
                hasResult
                    ? `<div class="qin-rp-pa-result">
                        ${state.running ? `<div class="qin-rp-pa-status">${icon('sparkles', 11)} ${tr('正在分析原提示词逻辑并生成修改方案…', 'Analyzing prompt logic and drafting fixes…')}</div>` : ''}
                        ${state.notice ? `<div class="qin-rp-pa-notice">${escapeHtml(state.notice)}</div>` : ''}
                        ${state.error ? `<div class="qin-rp-pa-error">${escapeHtml(state.error)}</div>` : ''}
                        ${state.diagnosis ? `<div class="qin-rp-pa-block"><div class="qin-rp-pa-label">${tr('原因诊断', 'Diagnosis')}</div><div class="qin-rp-pa-text">${escapeHtml(state.diagnosis)}</div></div>` : ''}
                        ${changesLines.length ? `<div class="qin-rp-pa-block"><div class="qin-rp-pa-label">${tr('修改要点', 'Key changes')}</div><ul class="qin-rp-pa-list">${changesLines.map(line => `<li>${escapeHtml(line)}</li>`).join('')}</ul></div>` : ''}
                        ${state.proposedImagePrompt ? `<div class="qin-rp-pa-block"><div class="qin-rp-pa-label">${tr('建议画面提示词', 'Revised image prompt')}</div><pre class="qin-rp-pa-pre mono">${escapeHtml(state.proposedImagePrompt)}</pre></div>` : ''}
                        ${state.proposedVideoPrompt ? `<div class="qin-rp-pa-block"><div class="qin-rp-pa-label">${tr('建议视频动态提示词', 'Revised video prompt')}</div><pre class="qin-rp-pa-pre mono">${escapeHtml(state.proposedVideoPrompt)}</pre></div>` : ''}
                        ${canApply ? `<div class="qin-rp-pa-actions">
                            <button type="button" class="qin-btn-xs qin-btn-accent" data-rp-pa-apply="${escapeHtml(cardKey)}">${icon('check', 11)} ${tr('一键应用到微调词', 'Apply to prompt')}</button>
                            <button type="button" class="qin-btn-xs" data-rp-pa-apply-run="${escapeHtml(cardKey)}">${icon('play', 11)} ${state.target === 'video' ? tr('应用并重做视频', 'Apply & regenerate video') : tr('应用并重绘', 'Apply & regenerate')}</button>
                        </div>` : ''}
                    </div>`
                    : ''
            }
        </div>
    `;
}

function renderInlineMediaCard(msg, match, slotIdx, character, snap) {
    const cardKey = storyboardCardKey(msg, slotIdx);
    const scopedKey = scopedStoryboardCardKey(cardKey);
    const hist = msg.mediaHistory?.[cardKey] || { images: [], activeImgIdx: 0, videos: [], activeVidIdx: 0 };
    const activeImg = hist.images?.[hist.activeImgIdx || 0] || null;
    const videoHistory = storyboardVideoHistory(hist, scopedKey);
    const activeVid = videoHistory.active || null;
    const videoDimensions = mediaDimensionsLabel(activeVid);
    const imgPrompt = rpRuntime.promptOverrides.get(scopedKey) ?? hist.imagePrompt ?? match.prompt ?? '';
    const vidPrompt = rpRuntime.videoPromptOverrides.get(scopedKey) ?? hist.videoPrompt ?? match.videoPrompt ?? '';
    const usesStoryboardFrame = usesLocalStoryboardFrame();
    const needsPair = match.lastFrameSlot != null;
    const canPair = supportsStoryboardFramePair();
    const isStreaming = rpRuntime.streamingMsgId === msg.id;
    const videoAvailable = !isStreaming && (!match.isTailFrame || match.hasVideo || Boolean(vidPrompt) || Boolean(hist.pendingVideoTask));
    const tasks = snap.tasks.filter(t => t.cardId === scopedKey && t.workspaceId === store.auth.user?.userId);
    const cardTask = tasks[0];
    const runningTask = tasks.find(t => t.status === 'running' || t.status === 'queued');
    const canStop = runningTask && (queueEngine.canCancelTask?.(runningTask) ?? true);
    const pendingImage = getPendingMediaTask(hist, tasks, 'image');
    const pendingVideo = getPendingMediaTask(hist, tasks, 'video');
    const videoAction = pendingVideo ? tr('取回视频', "Retrieve video") : getRpVideoEngine() === 'tela' ? tr('Tela 生成视频', "Generate video with Tela") : tr('生成视频', "Generate video");
    const failure = cardTask ? (cardTask.status === 'error' && !cardTask.remoteTaskId ? mediaFailureRecord(cardTask) : null) : hist.lastError;
    const visibleFailure = (pendingImage && failure?.kind === 'image') || (pendingVideo && failure?.kind === 'video') ? null : failure;
    const isExpanded = rpRuntime.expandedCards.has(scopedKey);
    const previewOneLine = String(imgPrompt || '').replace(/\s+/g, ' ').trim();

    return `
        <div class="qin-rp-media-card ${activeImg ? 'has-image' : 'is-compact'}" data-rp-card="${escapeHtml(cardKey)}">
            <div class="qin-rp-media-head" data-rp-card-part="head">
                <div class="qin-rp-media-lead">
                    <span class="qin-badge is-accent">${match.hasVideo ? tr('图 + 视频', "Image + video") : match.isTailFrame ? tr('尾帧', 'Last frame') : tr('画面', "Image")} #${match.number}</span>
                    ${needsPair ? `<span class="qin-meta-dim">${tr(`尾帧 #${match.tailFrameNumber}`, tr.format`Last frame #${match.tailFrameNumber}`)}</span>` : ''}
                    ${
                        activeImg
                            ? `<span class="qin-meta-dim mono">${mediaDimensionsLabel(activeImg)}</span>${renderMediaTiming(activeImg)}`
                            : `<span class="qin-rp-prompt-preview" title="${escapeHtml(previewOneLine)}">${escapeHtml(previewOneLine || tr('空画面提示词', "Empty image prompt"))}</span>`
                    }
                </div>
                <div class="qin-btn-group qin-rp-media-actions">
                    ${match.sequenceVideoCount > 1 && canPair && !isStreaming ? `<button type="button" class="qin-btn-xs qin-btn-accent" data-rp-gen-chain="${escapeHtml(msg.id)}" data-slot-idx="${slotIdx}">${icon('film', 11)} ${tr(`生成整段（${match.sequenceVideoCount} 段）`, tr.format`Generate sequence (${match.sequenceVideoCount})`)}</button>` : ''}
                    <button type="button" class="qin-btn-xs ${isExpanded ? 'qin-btn-accent' : ''}" data-rp-toggle-edit="${escapeHtml(cardKey)}" title="${tr("展开或折叠画面/视频提示词微调", "Expand or collapse image/video prompt editing")}">
                        ${icon('edit', 11)} ${isExpanded ? tr('收起词', "Collapse prompt") : tr('微调词', "Edit prompt")}
                    </button>
                    <button type="button" class="qin-btn-xs" data-rp-copy-pos="${escapeHtml(cardKey)}" title="${tr("复制完整合并后的正面提示词", "Copy the complete merged positive prompt")}">${icon('copy', 11)} ${tr("正面", "Positive")}</button>
                    ${
                        runningTask
                            ? canStop ? `<button type="button" class="qin-btn-xs is-danger" data-rp-stop-task="${escapeHtml(runningTask.id)}">${icon('square', 11)} ${tr("停止", "Stop")}</button>` : ''
                            : `<button type="button" class="qin-btn-xs qin-btn-accent" data-rp-gen-img="${escapeHtml(cardKey)}" data-msg-id="${escapeHtml(msg.id)}" data-slot-idx="${slotIdx}">${icon(pendingImage ? 'download' : 'play', 11)} ${pendingImage ? tr('取回成图', "Retrieve image") : activeImg ? tr('重绘', "Regenerate") : tr('生成图片', "Generate image")}</button>`
                    }
                    ${(needsPair || !usesStoryboardFrame || pendingVideo) && !activeImg && !runningTask && videoAvailable ? `<button type="button" class="qin-btn-xs" data-rp-gen-vid="${escapeHtml(cardKey)}" data-msg-id="${escapeHtml(msg.id)}" data-slot-idx="${slotIdx}">${icon(pendingVideo ? 'download' : 'film', 11)} ${videoAction}</button>` : ''}
                </div>
            </div>

            <div data-rp-card-part="reference">${isStreaming || pendingImage ? '' : referenceSummary(imgPrompt, character, isExpanded)}</div>
            <div data-rp-card-part="status">${
                runningTask
                    ? `<div class="qin-live-progress is-compact" data-live-task="${escapeHtml(runningTask.id)}">
                        <div class="qin-live-progress-top">
                            <span data-live-stage>${escapeHtml(formatQueueStageText(runningTask))}</span>
                            <strong class="mono" data-live-percent>${runningTask.progress}%</strong>
                        </div>
                        <div class="qin-progress-track"><div class="qin-progress-fill" style="width:${Math.max(5, runningTask.progress)}%"></div></div>
                    </div>`
                    : renderPendingMediaTask(pendingImage) + renderPendingMediaTask(pendingVideo) + renderMediaFailure(visibleFailure)
            }</div>

            ${
                activeImg
                    ? `<div class="qin-rp-media-visual" data-rp-card-part="image">
                        <img src="${escapeHtml(activeImg.url)}" class="qin-rp-img" data-rp-zoom="${escapeHtml(activeImg.id)}" alt="storyboard shot" />
                        <div class="qin-rp-img-bar">
                            <div class="qin-btn-group">
                                ${
                                    hist.images.length > 1
                                        ? `<label class="qin-inline-row" style="gap:6px;">
                                               <span class="qin-meta-dim">${tr("首帧版本", "First-frame versions")}</span>
                                               <select class="qin-select" style="height:30px;" data-rp-img-version="${escapeHtml(cardKey)}" data-msg-id="${escapeHtml(msg.id)}">
                                                   ${hist.images.map((img, index) => `<option value="${escapeHtml(img.id)}" ${img.id === activeImg.id ? 'selected' : ''}>${img.refinedFromItemId ? tr('精修', "Refined") : tr('原图', "Original")} · ${tr('版本', 'Version')} ${index + 1}</option>`).join('')}
                                               </select>
                                           </label>`
                                        : ''
                                }
                            </div>
                            <div class="qin-btn-group">
                                <button type="button" class="qin-btn-xs" data-rp-to-director="${escapeHtml(activeImg.id)}">${icon('crosshair', 11)} ${tr("局部精修", "Refine")}</button>
                                ${videoAvailable ? `<button type="button" class="qin-btn-xs" data-rp-gen-vid="${escapeHtml(cardKey)}" data-msg-id="${escapeHtml(msg.id)}" data-slot-idx="${slotIdx}" ${runningTask && !needsPair ? 'disabled' : ''}>${icon(pendingVideo ? 'download' : 'film', 11)} ${videoAction}</button>` : ''}
                            </div>
                        </div>
                    </div>`
                    : ''
            }

            ${
                activeVid
                    ? `<div class="qin-rp-video-bar" data-rp-card-part="video-controls" data-rp-video-id="${escapeHtml(activeVid.id)}">
                        <label class="qin-inline-row" style="gap:6px;">
                            <span class="qin-meta-dim">${tr("视频版本", "Video versions")}</span>
                            <select class="qin-select" style="height:30px;" data-rp-vid-version="${escapeHtml(cardKey)}" data-msg-id="${escapeHtml(msg.id)}">
                                ${videoHistory.versions.map((vid, index) => {
                                    const imageVersion = hist.images?.findIndex(img => img.id === vid.sourceItemId) ?? -1;
                                    const suffix = [vid.ephemeral && tr('临时', "Temporary"), imageVersion >= 0 && tr(`首帧 ${imageVersion + 1}`, tr.format`First frame ${imageVersion + 1}`), vid.lastFrameItemId && tr('含尾帧', 'With last frame')].filter(Boolean).join(' · ');
                                    return `<option value="${escapeHtml(vid.id)}" ${vid.id === activeVid.id ? 'selected' : ''}>${tr("版本", "Version")} ${index + 1}${suffix ? ` · ${suffix}` : ''}</option>`;
                                }).join('')}
                            </select>
                        </label>
                        ${renderMediaTiming(activeVid)}
                        <button type="button" class="qin-btn qin-btn-soft qin-btn-sm" data-rp-play-vid="${escapeHtml(cardKey)}" data-msg-id="${escapeHtml(msg.id)}">
                            ${icon('play', 13)} ${tr('单活播放分镜视频', 'Play storyboard video')}${videoDimensions ? ` (${videoDimensions})` : ''}
                        </button>
                        <a class="qin-btn-xs" href="${escapeHtml(activeVid.url)}" download="${escapeHtml(activeVid.filename || `shot.${mediaFileExtension({ ...activeVid, mediaType: 'video' })}`)}">${icon('download', 11)} ${mediaFileExtension({ ...activeVid, mediaType: 'video' }).toUpperCase()}</a>
                        ${activeVid.ephemeral ? `<button type="button" class="qin-btn-xs" data-rp-remove-private-vid="${escapeHtml(cardKey)}" data-msg-id="${escapeHtml(msg.id)}" data-vid-id="${escapeHtml(activeVid.id)}">${icon('trash', 11)} ${tr("清理临时版本", "Clear temporary versions")}</button>` : ''}
                    </div>`
                    : ''
            }
            <div data-rp-vid-holder="${escapeHtml(cardKey)}"></div>

            ${
                isExpanded
                    ? `<div class="qin-rp-prompt-editors">
                        <div class="qin-field-bar" style="margin-bottom:4px;font-size:11px;">
                            <span>${tr("画面提示词", "Image prompt")}</span>
                            <span class="qin-meta-dim">${tr("修改后点击「生成图片」即时生效", "Changes take effect when you click Generate Image")}</span>
                        </div>
                        <textarea class="qin-textarea mono" rows="2" data-rp-edit-img="${escapeHtml(cardKey)}" style="font-size:11.5px;">${escapeHtml(imgPrompt)}</textarea>
                        ${
                            match.hasVideo || activeImg || !usesStoryboardFrame
                                ? `<div data-rp-video-editor style="margin-top:6px;">
                                    <div class="qin-field-bar" style="margin-bottom:4px;font-size:11px;">
                                        <span>${match.videoIncomplete && rpRuntime.streamingMsgId !== msg.id ? tr('视频动态提示词（回复中断，可补全）', "Video motion prompt (reply interrupted, can complete)") : tr('视频动态提示词', "Video motion prompt")}</span>
                                        ${!activeImg && usesStoryboardFrame ? `<span class="qin-meta-dim" data-rp-image-needed>${tr("出图后可一键接力图生视频", "Generate an image first to make a video from it")}</span>` : ''}
                                    </div>
                                    <textarea class="qin-textarea mono" rows="2" data-rp-edit-vid="${escapeHtml(cardKey)}" placeholder="${tr("视频动作/运镜词...", "Video action/camera prompt...")}" style="font-size:11.5px;">${escapeHtml(vidPrompt)}</textarea>
                                </div>`
                                : ''
                        }
                        ${renderPromptAssistantHtml(cardKey, msg.id, slotIdx, { hasVideo: Boolean(match.hasVideo || activeImg || !usesStoryboardFrame), hasImage: Boolean(activeImg), videoOnly: Boolean(vidPrompt && !imgPrompt) })}
                    </div>`
                    : ''
            }
        </div>
    `;
}

function patchStoryboardCard(card, next) {
    if (card.className !== next.className) card.className = next.className;
    const holder = card.querySelector('[data-rp-vid-holder]');
    const selectedVideoId = next.querySelector('[data-rp-video-id]')?.dataset.rpVideoId;
    if (holder?.querySelector('video') && holder.dataset.rpVideoId !== selectedVideoId) releaseActiveInlineVideo();
    for (const part of ['head', 'reference', 'status', 'image', 'video-controls']) {
        const selector = `[data-rp-card-part="${part}"]`;
        const current = card.querySelector(selector);
        const replacement = next.querySelector(selector);
        if (!replacement) {
            current?.remove();
            continue;
        }
        const open = current?.querySelector('details[open][data-error-key]');
        const error = replacement.querySelector('details[data-error-key]');
        if (open && error?.dataset.errorKey === open.dataset.errorKey) error.open = true;
        if (!current) card.insertBefore(replacement, holder);
        else if (!current.isEqualNode(replacement)) current.replaceWith(replacement);
    }
    const editors = card.querySelector('.qin-rp-prompt-editors');
    const nextEditors = next.querySelector('.qin-rp-prompt-editors');
    if (!nextEditors) {
        editors?.remove();
        return;
    }
    if (!editors) {
        card.append(nextEditors);
        return;
    }
    const videoEditor = nextEditors.querySelector('[data-rp-video-editor]');
    const existingAssistant = editors.querySelector('[data-rp-prompt-assistant]');
    if (videoEditor && !editors.querySelector('[data-rp-video-editor]')) {
        if (existingAssistant) editors.insertBefore(videoEditor, existingAssistant);
        else editors.append(videoEditor);
    }
    if (card.classList.contains('has-image')) editors.querySelector('[data-rp-image-needed]')?.remove();
    const nextAssistant = nextEditors.querySelector('[data-rp-prompt-assistant]');
    if (existingAssistant && nextAssistant) {
        // 首次出图时同步视频范围、附图选项和模型名，保留问题输入框的光标。
        for (const selector of ['.qin-rp-pa-head', '.qin-rp-pa-result']) {
            const current = existingAssistant.querySelector(selector);
            const nextPart = nextAssistant.querySelector(selector);
            if (!nextPart) current?.remove();
            else if (!current) existingAssistant.append(nextPart);
            else if (!current.isEqualNode(nextPart)) current.replaceWith(nextPart);
        }
        existingAssistant.dataset.hasVideo = nextAssistant.dataset.hasVideo;
    } else if (!existingAssistant && nextAssistant) {
        editors.append(nextAssistant);
    }
}

export function refreshStoryboardMedia(root, snap) {
    checkPrivateVideoAvailability();
    if (store.config.rp.mode === 'freeform') {
        const tasks = new Map();
        for (const task of snap.tasks) {
            if (task.cardId && !tasks.has(task.cardId)) tasks.set(task.cardId, task);
        }
        for (const status of root.querySelectorAll('[data-ff-status]')) {
            const html = renderFreeformTaskStatus(tasks.get(status.dataset.ffStatus));
            if (status.innerHTML !== html) status.innerHTML = html;
        }
        return;
    }
    const character = getActiveCharacter();
    const chat = store.activeRpChat;
    if (!character || !chat) return;
    const tmpl = document.createElement('template');
    for (const article of root.querySelectorAll('#rp_messages_box [data-msg-id].qin-rp-msg')) {
        const message = chat.messages.find(msg => msg.id === article.dataset.msgId);
        const cards = article.querySelectorAll('[data-rp-card]');
        if (!message || !cards.length) continue;
        const matches = new Map(getStoryboardCards(message.content || '', getReplyTagConfig(message)).map(match => [match.index, match]));
        for (const card of cards) {
            const slot = Number(card.dataset.rpCard.split(':').at(-1));
            if (!matches.has(slot) || card.dataset.rpCard !== storyboardCardKey(message, slot)) continue;
            tmpl.innerHTML = renderInlineMediaCard(message, matches.get(slot), slot, character, snap);
            patchStoryboardCard(card, tmpl.content.firstElementChild);
        }
    }
    syncJumpLatestBtn();
}

function renderLeftDrawerHtml(activeChar, activeChat) {
    return `
        <aside class="qin-rp-float-drawer is-left" id="rp_drawer_left">
            <div class="qin-dir-col-head">
                <span style="display:inline-flex;align-items:center;gap:6px;">${icon('users', 14)} ${tr('角色卡', 'Characters')} (${store.rpCharacters.length})</span>
                <div class="qin-btn-group" style="flex-wrap:nowrap;">
                    <button type="button" class="qin-btn-xs" id="rp_import_char_btn" title="${tr("导入角色卡 JSON（兼容酒馆 V2）", "Import character card JSON (SillyTavern V2 compatible)")}">${icon('upload', 11)}</button>
                    <button type="button" class="qin-btn-xs qin-btn-accent" id="rp_new_char_btn">${icon('plus', 11)} ${tr("新建", "New")}</button>
                    <button type="button" class="qin-icon-btn" data-rp-close-panel="1" title="${tr("关闭抽屉", "Close drawer")}" style="width:26px;height:26px;">${icon('x', 13)}</button>
                    <input type="file" id="rp_import_char_file" accept=".json" hidden />
                </div>
            </div>
            <div class="qin-rp-char-list" id="rp_char_list">
                ${store.rpCharacters
                    .map(
                        c => `
                    <div class="qin-rp-char-item ${c.id === activeChar?.id ? 'is-active' : ''}" data-char-select="${escapeHtml(c.id)}">
                        <div class="qin-rp-avatar">
                            ${c.avatarUrl ? `<img src="${escapeHtml(c.avatarUrl)}" alt="${escapeHtml(c.name)}" />` : `<span>${escapeHtml((c.name || '?').slice(0, 1))}</span>`}
                        </div>
                        <div class="qin-rp-char-meta">
                            <strong>${escapeHtml(c.name)}</strong>
                            <span>${escapeHtml(c.tagline || tr('点击进入角色剧场', "Click to enter character theater"))}</span>
                        </div>
                        <button type="button" class="qin-btn-xs" data-char-edit="${escapeHtml(c.id)}" title="${tr("编辑角色设定", "Edit character")}" style="height:22px;padding:0 5px;">${icon('edit', 11)}</button>
                    </div>
                `,
                    )
                    .join('')}
            </div>

            <div class="qin-dir-col-head" style="border-top:1px solid var(--border-subtle);">
                <span>${tr("聊天历史 (", "Chat history (")}${store.rpChatList.length})</span>
                <button type="button" class="qin-btn-xs" id="rp_new_chat_btn" ${activeChar ? '' : 'disabled'}>${icon('plus', 11)} ${tr("新剧本", "New chat")}</button>
            </div>
            <div class="qin-rp-chat-list" id="rp_chat_list">
                ${
                    store.rpChatList.length > 0
                        ? store.rpChatList
                              .map(
                                  ch => `
                            <div class="qin-rp-chat-item ${ch.id === activeChat?.id ? 'is-active' : ''}" data-chat-select="${escapeHtml(ch.id)}">
                                <div class="qin-rp-chat-title">${escapeHtml(ch.title)}</div>
                                <div class="qin-rp-chat-sub">
                                    <span>${ch.messageCount || 0} ${tr('条', 'messages')}${ch.branchFrom ? ` · ${icon('gitBranch', 10)} ${tr('分支', 'Branch')} #${ch.branchFrom.messageCount}` : ''} · ${formatTimeAgo(ch.updatedAt)}</span>
                                    <button type="button" class="qin-btn-xs is-danger" data-chat-del="${escapeHtml(ch.id)}" style="height:18px;padding:0 4px;">${icon('x', 10)}</button>
                                </div>
                            </div>
                        `,
                              )
                              .join('')
                        : `<div class="qin-meta-dim" style="padding:12px;text-align:center;">${tr("暂无记录，点击右上角「新剧本」开启", "No chats yet. Click New Chat to start.")}</div>`
                }
            </div>
        </aside>
    `;
}

function renderCaptureRuleHtml(preset) {
    if (!preset) return '';
    const cfg = getTagConfig(preset);
    const tagField = (name, label, required = false) => `<label class="qin-field"><span>${label}</span>
        <input type="text" name="${name}" class="qin-input mono" value="${escapeHtml(cfg[name])}" ${required ? 'required' : ''} />
    </label>`;
    return `<details class="qin-box" id="rp_capture_rules" ${rpRuntime.captureRuleOpen ? 'open' : ''}>
        <summary class="qin-param-group-head">
            <span>${icon('sliders', 12)} ${tr("媒体捕捉规则", "Media capture rules")}</span>
            <span class="qin-meta-dim">${preset.mediaCapture ? tr('当前预设', "Current preset") : tr('沿用全局', "Use global")}</span>
        </summary>
        <form id="rp_capture_form">
            <label class="qin-field"><span>${tr("图片捕捉方式", "Image capture method")}</span>
                <select class="qin-select" name="mode">
                    <option value="tag_pair" ${cfg.mode !== 'regex' ? 'selected' : ''}>${tr("起止标签", "Opening and closing tags")}</option>
                    <option value="regex" ${cfg.mode === 'regex' ? 'selected' : ''}>${tr("正则表达式", "Regular expression")}</option>
                </select>
            </label>
            <label class="qin-field" data-capture-tag-template ${cfg.mode === 'regex' ? 'hidden' : ''}><span>${tr("套用图片标签", "Image tag template")}</span>
                <select class="qin-select" data-capture-template>
                    <option value="">${tr("手动填写", "Enter manually")}</option>
                    <option value="zh_image">[图片]…[/图片]</option>
                    ${Object.entries(TAG_PRESETS).filter(([id]) => id !== 'custom').map(([id, value]) =>
                        `<option value="${id}">${escapeHtml(value.label)}</option>`).join('')}
                </select>
            </label>
            <label class="qin-field" data-capture-regex ${cfg.mode !== 'regex' ? 'hidden' : ''}><span>${tr("图片正则（第一个捕获组为提示词）", "Image regex (first capture group is the prompt)")}</span>
                <input type="text" name="regexPattern" class="qin-input mono" value="${escapeHtml(cfg.regexPattern)}" ${cfg.mode === 'regex' ? 'required' : ''} />
            </label>
            <div class="qin-two-col qin-rp-capture-pair">
                ${tagField('startTag', tr('图片起始标签', "Image opening tag"), cfg.mode !== 'regex')}${tagField('endTag', tr('图片结束标签', "Image closing tag"), cfg.mode !== 'regex')}
                ${tagField('videoStartTag', tr('视频起始标签', "Video opening tag"))}${tagField('videoEndTag', tr('视频结束标签', "Video closing tag"))}
                ${tagField('mediaStartTag', tr('外层起始标签', "Outer opening tag"))}${tagField('mediaEndTag', tr('外层结束标签', "Outer closing tag"))}
            </div>
            <p class="qin-meta-dim">${tr("外层或视频标签可成对留空。格式条例可用", "Leave outer or video tag pairs blank if unused. Format rules can use")} <code>{{image_start}}</code>、<code>{{video_start}}</code>、<code>{{media_start}}</code> ${tr("和对应的结束宏。", "and corresponding closing macros.")}</p>
            <p class="qin-meta-dim">${tr('在同一个媒体块中按「图 → 视频 → 图 → 视频 → 图」排列。中间图同时作为上一段尾帧和下一段首帧。', 'Use image → video → image → video → image in one media block. The middle image is shared by the adjacent clips.')}</p>
            <div class="qin-btn-group">
                <button type="submit" class="qin-btn-xs qin-btn-accent">${tr("保存捕捉规则", "Save capture rules")}</button>
                <button type="button" class="qin-btn-xs" data-capture-output-rule>${tr("编写输出格式条例", "Write output format rule")}</button>
                ${preset.mediaCapture ? ('<button type="button" class="qin-btn-xs" data-capture-reset>' + tr("沿用全局", "Use global") + '</button>') : ''}
            </div>
        </form>
    </details>`;
}

const contextNumberFormats = new Map();
function contextNumber() {
    const language = getLanguage();
    if (!contextNumberFormats.has(language)) contextNumberFormats.set(language, new Intl.NumberFormat(language));
    return contextNumberFormats.get(language);
}
const contextKindLabels = {
    get top() { return tr('顶层条例', "Top rules"); },
    get character() { return tr('角色卡', "Character card"); },
    get after_char() { return tr('角色后条例', "After-character rules"); },
    get chat() { return tr('聊天记录', "Chat history"); },
    get history() { return tr('聊天记录', "Chat history"); },
    get depth() { return tr('深度插入', "Depth insertion"); },
    get draft() { return tr('待发送草稿', "Outgoing draft"); },
    get fallback() { return tr('默认输入', "Default input"); },
};
const contextRoleLabels = {
    get system() { return tr('系统', "System"); },
    get user() { return tr('用户', "User"); },
    get assistant() { return tr('助手', "Assistant"); },
};

function getDrawerContextOptions(preset) {
    const character = getActiveCharacter();
    const messages = store.activeRpChat?.messages || (character?.firstMessage
        ? [{ role: 'assistant', content: character.firstMessage }] : []);
    const chatMessages = rpRuntime.streamingMsgId
        ? messages.map(message => message?.id === rpRuntime.streamingMsgId ? { ...message, content: '' } : message)
        : messages;
    return {
        preset, character, chatMessages,
        userName: store.config.llm?.userName,
        userPersona: store.config.llm?.userPersona,
        tagConfig: getTagConfig(preset),
        legacyTagConfig: getLegacyTagConfig(),
        provider: store.getLlmProfileFor('storyboard')?.provider,
        draft: rpRuntime.draftInput,
        sessionKey: store.activeRpChat?.id,
        historyWindow: store.activeRpChat?.historyWindow,
        worldBooks: resolveActiveWorldBooks(store.worldBooks, character),
    };
}

function contextTokenBadge(tokens) {
    const estimate = tokens ? '≈ ' : '';
    return `<span class="qin-rp-context-tokens mono">${estimate}${contextNumber().format(tokens)}<span class="qin-rp-context-token-unit"> Token</span></span>`;
}

function contextRequestLabel(part) {
    if (!part.requestIndex) return '';
    return part.section === 'system' ? tr(`第 ${part.requestIndex} 段 · 系统段`, tr.format`Segment ${part.requestIndex} · System`) : tr(`第 ${part.requestIndex} 段`, tr.format`Segment ${part.requestIndex}`);
}

function contextRowLabel(label, meta) {
    return `<span class="qin-rp-context-row-label"><strong title="${escapeHtml(label)}">${escapeHtml(label)}</strong>${meta ? `<span>${escapeHtml(meta)}</span>` : ''}</span>`;
}

function renderContextEntryEditor(entry, part, options, sections) {
    const idx = part.entryIndex;
    const role = entry.role || 'system';
    const position = entry.position || 'top';
    const moving = rpRuntime.movingContextPresets.has(options.preset);
    const canMoveUp = !moving && Boolean(moveStoryboardContextEntry(options, idx, -1, sections));
    const canMoveDown = !moving && Boolean(moveStoryboardContextEntry(options, idx, 1, sections));
    const moveHint = moving ? tr('正在保存条例位置', "Saving rule placement") : options.provider === 'gemini'
        ? tr('已到当前发送区边界，Gemini 的系统段和聊天段分别发送', "Current section boundary reached. Gemini sends system and chat separately.") : tr('已到发送列表边界', "Sending order boundary reached");
    return `<div class="qin-rp-entry-body">
        <input type="text" class="qin-input" data-ent-field="name" value="${escapeHtml(entry.name)}" aria-label="${tr("条例名称", "Rule name")}" placeholder="${tr("条例名称", "Rule name")}" />
        <div class="qin-rp-entry-options">
            <select class="qin-select" data-ent-field="role" aria-label="${tr("消息角色", "Message role")}">
                <option value="system" ${role === 'system' ? 'selected' : ''}>${tr("系统", "System")}</option>
                <option value="user" ${role === 'user' ? 'selected' : ''}>${tr("用户", "User")}</option>
                <option value="assistant" ${role === 'assistant' ? 'selected' : ''}>${tr("助手", "Assistant")}</option>
            </select>
            <select class="qin-select" data-ent-field="position" aria-label="${tr("发送位置", "Placement")}">
                <option value="top" ${position === 'top' ? 'selected' : ''}>${tr("顶层", "Top")}</option>
                <option value="after_char" ${position === 'after_char' ? 'selected' : ''}>${tr("角色后", "After character")}</option>
                <option value="depth" ${position === 'depth' ? 'selected' : ''}>${tr("按深度插入", "Insert by depth")}</option>
            </select>
            ${position === 'depth' ? `<input type="number" class="qin-input mono" data-ent-field="depth" value="${part.depth ?? 0}" min="0" max="${MAX_RP_ENTRY_DEPTH}" aria-label="${tr("插入深度，0 为末尾", "Insertion depth, 0 is the end")}" title="${tr("0 为末尾", "0 is the end")}" />` : ''}
        </div>
        <textarea class="qin-textarea mono" rows="5" data-ent-field="content" aria-label="${tr("条例内容", "Rule content")}" placeholder="${tr('支持 {{char}}、{{user}}、{{image_start}} 等宏', 'Supports macros such as {{char}}, {{user}}, {{image_start}}')}">${escapeHtml(entry.content || '')}</textarea>
        <div class="qin-rp-entry-actions">
            <button type="button" class="qin-btn-xs" data-ent-up="${idx}" ${canMoveUp ? '' : `disabled title="${moveHint}"`}>${icon('chevronUp', 12)} ${tr("上移", "Move up")}</button>
            <button type="button" class="qin-btn-xs" data-ent-down="${idx}" ${canMoveDown ? '' : `disabled title="${moveHint}"`}>${icon('chevronDown', 12)} ${tr("下移", "Move down")}</button>
            <button type="button" class="qin-btn-xs is-danger" data-ent-del="${idx}">${icon('trash', 12)} ${tr("删除条例", "Delete rule")}</button>
        </div>
    </div>`;
}

function renderContextEntry(part, entry, options, sections) {
    const label = part.label || tr('预设条例', "Preset rule");
    const open = rpRuntime.expandedEntryId === entry.id;
    const meta = [
        entry.enabled === false ? tr('已停用', "Disabled") : part.included === false ? tr('内容为空', "Empty content") : contextRequestLabel(part),
        part.kind === 'depth' ? tr(`深度 ${part.depth}`, tr.format`Depth ${part.depth}`) : contextKindLabels[part.kind],
        part.section === 'system' && part.requestIndex ? '' : contextRoleLabels[part.role],
    ].filter(Boolean).join(' · ');
    return `<li class="qin-rp-entry${entry.enabled === false ? ' is-disabled' : ''}" data-entry-idx="${part.entryIndex}" data-context-kind="${part.kind}">
        <div class="qin-rp-entry-head">
            <input type="checkbox" data-ent-toggle="${part.entryIndex}" aria-label="${tr('启用', 'Enable ')}${escapeHtml(label)}" ${entry.enabled !== false ? 'checked' : ''} />
            <button type="button" class="qin-rp-entry-title" data-ent-expand="${escapeHtml(entry.id)}" aria-expanded="${open}">
                ${contextRowLabel(label, meta)}${contextTokenBadge(part.tokens)}${icon(open ? 'chevronDown' : 'chevronRight', 12)}
            </button>
        </div>
        ${open ? renderContextEntryEditor(entry, part, options, sections) : ''}
    </li>`;
}

function renderFixedContextRow(part, { label, meta, key = part.kind, renderDetail }) {
    const rowLabel = contextRowLabel(label, [tr('固定', "Fixed"), meta].filter(Boolean).join(' · '));
    const open = rpRuntime.expandedContextRows.has(key);
    const rowBody = `${rowLabel}${contextTokenBadge(part.tokens)}`;
    return `<li class="qin-rp-entry is-fixed" data-context-kind="${part.kind}">
        <div class="qin-rp-entry-head">
            ${icon('lock', 12, 'qin-rp-context-lock')}
            ${renderDetail ? `<button type="button" class="qin-rp-entry-title" data-context-expand="${escapeHtml(key)}" aria-expanded="${open}">${rowBody}${icon(open ? 'chevronDown' : 'chevronRight', 12)}</button>`
                : `<div class="qin-rp-entry-title is-static">${rowBody}</div>`}
        </div>
        ${open && renderDetail ? renderDetail() : ''}
    </li>`;
}

function renderChatContext(items) {
    const first = items[0];
    const last = items.at(-1);
    const meta = first.kind === 'history' ? tr('当前没有可发送的消息', "No outgoing messages") : [
        first.requestIndex === last.requestIndex ? contextRequestLabel(first) : tr(`第 ${first.requestIndex}–${last.requestIndex} 段`, tr.format`Segments ${first.requestIndex}–${last.requestIndex}`),
        tr(`${items.length} 条`, tr.format`${items.length} messages`),
    ].filter(Boolean).join(' · ');
    const key = `history-${first.floor || 0}`;
    const renderDetail = first.kind === 'chat' ? () => `<ol class="qin-rp-context-details" aria-label="${tr("发送的聊天楼层", "Chat messages sent")}">
        ${items.map(part => {
            const messageMeta = [contextRequestLabel(part), part.imagePrompts ? tr(`图 ${part.imagePrompts}`, tr.format`Image ${part.imagePrompts}`) : '', part.videoPrompts ? tr(`视频 ${part.videoPrompts}`, tr.format`Video ${part.videoPrompts}`) : ''].filter(Boolean).join(' · ');
            return `<li><div><strong>${tr(`第 ${part.floor} 楼`, tr.format`Message #${part.floor}`)} · ${contextRoleLabels[part.role] || ''}</strong><span>${escapeHtml(messageMeta)}</span></div>${contextTokenBadge(part.tokens)}
                <p>${escapeHtml(part.content)}</p></li>`;
        }).join('')}
        </ol>` : null;
    return renderFixedContextRow({ ...first, kind: 'history', tokens: items.reduce((sum, item) => sum + item.tokens, 0) }, { label: tr('聊天记录', "Chat history"), meta, key, renderDetail });
}

function renderContextRows({ sections }, options) {
    const groups = [];
    for (const part of sections) {
        const current = groups.at(-1);
        if (part.kind === 'chat' && current?.[0].kind === 'chat') current.push(part);
        else groups.push([part]);
    }
    return groups.map(items => {
        const part = items[0];
        const entry = options.preset.entries?.[part.entryIndex];
        if (entry) return renderContextEntry(part, entry, options, sections);
        if (part.kind === 'chat' || part.kind === 'history') return renderChatContext(items);

        const labels = [contextRequestLabel(part), part.kind === 'character' && part.included === false ? tr('尚未选择或填写', "Not selected or filled in yet") : '',
            part.label !== '角色卡' && part.kind === 'character' ? part.label : '',
            part.kind === 'worldinfo' && part.depth != null ? tr(`深度 ${part.depth}`, tr.format`Depth ${part.depth}`) : '',
            part.floor ? tr(`第 ${part.floor} 楼`, tr.format`Message ${part.floor}`) : ''];
        const renderDetail = part.components?.length ? () => `<ul class="qin-rp-context-details" aria-label="${tr("角色卡组成", "Character card details")}">
            ${part.components.map(component => `<li><strong>${escapeHtml(component.label)}</strong>${contextTokenBadge(component.tokens)}<p>${escapeHtml(component.content)}</p></li>`).join('')}
            </ul>` : part.content ? () => `<div class="qin-rp-context-details is-single"><p>${escapeHtml(part.content)}</p></div>` : null;
        return renderFixedContextRow(part, {
            label: contextKindLabels[part.kind] || part.label, meta: labels.filter(Boolean).join(' · '),
            key: part.worldKey ? `worldinfo-${part.worldKey}` : part.kind, renderDetail,
        });
    }).join('');
}

function contextHistorySummary(history) {
    return tr(`${history.messages} 条聊天 · 图片词 ${history.imagePrompts}/${history.availableImagePrompts} · 视频词 ${history.videoPrompts}/${history.availableVideoPrompts}`, tr.format`${history.messages} messages · image prompts ${history.imagePrompts}/${history.availableImagePrompts} · video prompts ${history.videoPrompts}/${history.availableVideoPrompts}`);
}

function contextOrderNote(context) {
    return context.sections.some(part => part.section === 'system')
        ? tr('按下一次请求排列。Gemini 将系统段合并发送，Token 为估算值。', "Sorted by the next request. Gemini combines system segments. Token counts are estimates.")
        : tr('按下一次请求排列，Token 为估算值。', "Sorted by the next request. Token counts are estimates.");
}

function refreshDrawerContextPreview() {
    const preview = document.getElementById('rp_context_preview');
    const preset = getActivePreset();
    if (!preview || !preset) return;
    const options = getDrawerContextOptions(preset);
    const context = buildStoryboardContextPreview(options);
    preview.querySelector('[data-rp-context-total]').textContent = `≈ ${contextNumber().format(context.totalTokens)} Token`;
    preview.querySelector('[data-rp-context-history]').textContent = contextHistorySummary(context.history);
    preview.querySelector('[data-rp-context-note]').textContent = contextOrderNote(context);
    const entries = preview.querySelector('#rp_entries_list');
    if (!document.activeElement?.closest('.qin-rp-entry-body') || !entries.contains(document.activeElement)) {
        entries.innerHTML = renderContextRows(context, options);
    }
}

function checkCaptureTagOverlap(capture) {
    const pair = (start, end) => start && end ? [start.toLowerCase(), end.toLowerCase()] : null;
    const image = capture.mode === 'tag_pair' ? pair(capture.startTag, capture.endTag) : null;
    const video = pair(capture.videoStartTag, capture.videoEndTag);
    const outer = pair(capture.mediaStartTag, capture.mediaEndTag);
    const overlaps = (a, b) => a.includes(b) || b.includes(a);
    for (const [a, b, isOuter] of [[image, video, false], [image, outer, true], [video, outer, true]]) {
        if (!a || !b) continue;
        if (overlaps(a[0], b[0]) || overlaps(a[1], b[0]) || overlaps(a[0], b[1]) || (isOuter && overlaps(a[1], b[1]))) {
            throw new Error(tr('图片、视频和外层标签有字面重叠，可能截断另一段提示词。请换成不同的标签。', "Image, video and outer tags overlap and may truncate other prompts. Use distinct tags."));
        }
    }
}

function bindCaptureRuleForm(root, preset, savePresetPatch) {
    const details = root.querySelector('#rp_capture_rules');
    const form = details?.querySelector('form');
    if (!form) return;
    details.addEventListener('toggle', () => { rpRuntime.captureRuleOpen = details.open; });
    form.elements.mode.addEventListener('change', () => {
        const regex = form.elements.mode.value === 'regex';
        form.querySelector('[data-capture-regex]').hidden = !regex;
        form.querySelector('[data-capture-tag-template]').hidden = regex;
        form.elements.startTag.required = form.elements.endTag.required = !regex;
        form.elements.regexPattern.required = regex;
    });
    form.querySelector('[data-capture-template]').addEventListener('change', event => {
        const key = event.target.value;
        const tags = key === 'zh_image' ? { startTag: '[图片]', endTag: '[/图片]' } : TAG_PRESETS[key];
        if (!tags) return;
        form.elements.startTag.value = tags.startTag;
        form.elements.endTag.value = tags.endTag;
    });
    form.addEventListener('submit', async event => {
        event.preventDefault();
        try {
            const capture = normalizeMediaCapture({ ...getTagConfig(preset), ...Object.fromEntries(new FormData(form)) });
            if (capture.mode === 'tag_pair' && (!capture.startTag || !capture.endTag)) throw new Error(tr('请填写图片的起止标签。', "Enter both image opening and closing tags."));
            if (capture.mode === 'regex' && !buildTagRegExp(capture)) throw new Error(tr('请填写图片捕捉正则。', "Enter an image capture regular expression."));
            for (const [open, close, label] of [
                [capture.mediaStartTag, capture.mediaEndTag, tr('外层', "Outer")],
                [capture.videoStartTag, capture.videoEndTag, tr('视频', "Video")],
            ]) {
                if (Boolean(open) !== Boolean(close)) throw new Error(tr(`${label}标签的起止两项需一起填写或一起留空。`, tr.format`Enter both ${label} tags or leave both blank.`));
            }
            checkCaptureTagOverlap(capture);
            await savePresetPatch(p => (p.mediaCapture = capture));
            showToast(tr('媒体捕捉规则已保存', "Media capture rules saved"), 'success');
        } catch (err) {
            showToast(err.message, 'error');
        }
    });
    form.querySelector('[data-capture-reset]')?.addEventListener('click', async () => {
        try {
            await savePresetPatch(p => { delete p.mediaCapture; });
            showToast(tr('当前预设已恢复沿用全局标签', "Current preset restored to global tags"), 'success');
        } catch (err) {
            showToast(err.message, 'error');
        }
    });
    form.querySelector('[data-capture-output-rule]').addEventListener('click', async () => {
        const entries = preset.entries || [];
        const entry = entries.find(item => item.name === '媒体输出格式') || entries.find(item =>
            /输出格式|分镜输出|标签格式/.test(item.name) || /\{\{(?:image|video|media)_(?:start|end)\}\}/.test(item.content));
        const id = entry?.id || `e_media_format_${Date.now()}`;
        rpRuntime.expandedEntryId = id;
        try {
            if (entry) store.emit('rp');
            else await savePresetPatch(p => {
                p.entries ??= [];
                p.entries.push({ id, name: '媒体输出格式', role: 'system', position: 'after_char', enabled: true, depth: 0, content: '' });
            });
            requestAnimationFrame(() => {
                const row = root.querySelector(`[data-ent-expand="${CSS.escape(id)}"]`)?.closest('[data-entry-idx]');
                const input = row?.querySelector('[data-ent-field="content"]');
                input?.focus({ preventScroll: true });
                row?.scrollIntoView({ block: 'center' });
            });
        } catch (err) {
            showToast(err.message, 'error');
        }
    });
}

function renderRightDrawerHtml(activePreset, cfg) {
    const contextOptions = activePreset ? getDrawerContextOptions(activePreset) : null;
    const context = contextOptions ? buildStoryboardContextPreview(contextOptions) : null;
    const { cacheFriendly, stableHistory } = getRpCachePolicy(activePreset, store.activeRpChat?.id);
    return `
        <aside class="qin-rp-float-drawer is-right" id="rp_drawer_right">
            <div class="qin-dir-col-head">
                <span style="display:inline-flex;align-items:center;gap:6px;">${icon('sliders', 14)} ${tr("分镜主预设 (JSON)", "Storyboard preset (JSON)")}</span>
                <div class="qin-btn-group" style="flex-wrap:nowrap;flex-shrink:0;">
                    <button type="button" class="qin-btn-xs" id="rp_import_preset_btn" title="${tr("导入预设 JSON（兼容酒馆预设）", "Import preset JSON (SillyTavern compatible)")}">${icon('upload', 11)}</button>
                    <button type="button" class="qin-btn-xs" id="rp_export_preset_btn" title="${tr("导出当前预设 JSON", "Export current preset JSON")}" ${activePreset ? '' : 'disabled'}>${icon('download', 11)}</button>
                    <button type="button" class="qin-btn-xs qin-btn-accent" id="rp_new_preset_btn">${icon('plus', 11)} ${tr("新建", "New")}</button>
                    <button type="button" class="qin-icon-btn" data-rp-close-panel="1" title="${tr("关闭抽屉", "Close drawer")}" style="width:26px;height:26px;">${icon('x', 13)}</button>
                    <input type="file" id="rp_import_preset_file" accept=".json" hidden />
                </div>
            </div>
            <div class="qin-dir-col-body">
                <div class="qin-inline-row" style="gap:6px;">
                    <select class="qin-select" id="rp_preset_select" style="flex:1;">
                        ${store.rpPresets
                            .map(p => `<option value="${escapeHtml(p.id)}" ${p.id === activePreset?.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`)
                            .join('')}
                    </select>
                    <button type="button" class="qin-btn-xs" id="rp_rename_preset_btn" title="${tr("重命名预设", "Rename preset")}" ${activePreset ? '' : 'disabled'}>${icon('edit', 11)}</button>
                    <button type="button" class="qin-btn-xs is-danger" id="rp_del_preset_btn" title="${tr("删除预设", "Delete preset")}" ${store.rpPresets.length > 1 ? '' : 'disabled'}>${icon('trash', 11)}</button>
                </div>

                ${
                    activePreset
                        ? `
                        <div>
                            <label class="qin-check-mini">
                                <input type="checkbox" id="rp_p_cache_friendly" aria-describedby="rp_p_cache_friendly_help" ${cacheFriendly ? 'checked' : ''} />
                                <span>${tr("缓存优先", "Cache-friendly context")}</span>
                            </label>
                            <p class="qin-meta-dim qin-rp-context-preview-note" id="rp_p_cache_friendly_help">${stableHistory && !cacheFriendly
                                ? tr("这个旧预设已按批裁剪历史。开启后，关键词触发的世界书也会移到对话尾部。", "This older preset already trims history in batches. Turn this on to also move keyword-activated lore to the end.")
                                : tr("批量裁剪聊天历史，将关键词触发的世界书放在对话尾部。", "Trim chat history in batches and place keyword-activated lore at the end of the conversation.")}</p>
                        </div>
                        <details class="qin-box qin-rp-context-settings" id="rp_context_settings" ${rpRuntime.contextSettingsOpen ? 'open' : ''}>
                            <summary class="qin-param-group-head"><span>${icon('chevronDown', 12)} ${tr("生成与历史设置", "Generation and history settings")}</span></summary>
                            <div class="qin-two-col" style="gap:8px;">
                                <label class="qin-field">
                                    <span>Temperature</span>
                                    <input type="number" class="qin-input mono" id="rp_p_temp" value="${activePreset.params?.temperature ?? 0.85}" step="0.05" min="0" max="2" style="height:28px;" />
                                </label>
                                <label class="qin-field">
                                    <span>Top P</span>
                                    <input type="number" class="qin-input mono" id="rp_p_topp" value="${activePreset.params?.top_p ?? 0.92}" step="0.02" min="0" max="1" style="height:28px;" />
                                </label>
                                <label class="qin-field">
                                    <span>${tr("回复上限（Token）", "Reply limit (tokens)")}</span>
                                    <input type="number" class="qin-input mono" id="rp_p_maxtok" value="${activePreset.params?.max_tokens ?? 2048}" step="128" min="128" max="32768" style="height:28px;" />
                                </label>
                                <label class="qin-field">
                                    <span>${tr("上下文条数", "Context message count")}</span>
                                    <input type="number" class="qin-input mono" id="rp_p_hist" value="${activePreset.params?.max_history_messages ?? 30}" step="2" min="2" max="200" style="height:28px;" />
                                </label>
                            </div>
                            <div class="qin-two-col qin-rp-history-prompts">
                                <label class="qin-field">
                                    <span>${tr("历史图片提示词条数", "Max historical image prompts")}</span>
                                    <input type="number" class="qin-input mono" id="rp_p_hist_img" value="${escapeHtml(activePreset.params?.max_history_image_prompts ?? '')}" step="1" min="0" max="9999" placeholder="${tr("不限", "Unlimited")}" aria-describedby="rp_history_prompt_help" />
                                </label>
                                <label class="qin-field">
                                    <span>${tr("历史视频提示词条数", "Max historical video prompts")}</span>
                                    <input type="number" class="qin-input mono" id="rp_p_hist_vid" value="${escapeHtml(activePreset.params?.max_history_video_prompts ?? '')}" step="1" min="0" max="9999" placeholder="${tr("不限", "Unlimited")}" aria-describedby="rp_history_prompt_help" />
                                </label>
                                <p class="qin-meta-dim" id="rp_history_prompt_help">${stableHistory
                                    ? tr("留空不限，填 0 则省略。正数预算在批量裁剪时生效，两次裁剪之间可暂时超出。", "Leave blank for unlimited. Enter 0 to omit. Positive limits apply at batch trims and can be exceeded between trims.")
                                    : tr("留空不限，填 0 则省略该类提示词。", "Leave blank for unlimited. Enter 0 to omit this prompt type.")}</p>
                            </div>
                        </details>

                        <section class="qin-rp-context-preview" id="rp_context_preview" aria-labelledby="rp_context_heading" ${rpRuntime.movingContextPresets.has(activePreset) ? 'inert' : ''}>
                            <div class="qin-field-bar">
                                <h3 id="rp_context_heading">${tr("发送上下文", "Outgoing context")}</h3>
                                <div class="qin-btn-group">
                                    <strong class="mono" data-rp-context-total>≈ ${contextNumber().format(context.totalTokens)} Token</strong>
                                    <button type="button" class="qin-btn-xs" id="rp_add_entry_btn">${icon('plus', 11)} ${tr("添加条例", "Add rule")}</button>
                                </div>
                            </div>
                            <p class="qin-meta-dim qin-rp-context-preview-note" data-rp-context-note>${contextOrderNote(context)}</p>
                            <p class="qin-meta-dim qin-rp-context-preview-note" data-rp-context-history title="${tr("带入的提示词数 / 选中历史里的提示词数", "Included prompts / prompts in selected history")}">${contextHistorySummary(context.history)}</p>
                            <ol class="qin-rp-entries" id="rp_entries_list" aria-label="${tr("发送顺序与各项 Token 估算", "Sending order and estimated tokens")}">${renderContextRows(context, contextOptions)}</ol>
                        </section>
                        `
                        : `<div class="qin-empty-mini">${tr("请新建或导入一个分镜主预设 JSON", "Create or import a storyboard preset JSON")}</div>`
                }

                ${renderCaptureRuleHtml(activePreset)}
            </div>
        </aside>
    `;
}

function getRpReferenceUrls(kind) {
    const rp = store.config.rp;
    const mode = rp[`${kind}ReferenceMode`];
    if (mode === 'none') return [];
    if (mode !== 'custom') return null;
    return (rp[`${kind}ReferenceItems`] || []).map(item => item.url);
}

function getRpCloudProfile(kind) {
    if (kind === 'image') return store.config.imageEngine === 'cloud_api' ? store.getActiveCloudImageProfile() : null;
    return getRpVideoEngine() === 'cloud_api' ? store.getActiveCloudVideoProfile() : null;
}

function getRpMediaReferenceSettings(kind) {
    const profile = getRpCloudProfile(kind);
    if (!profile) return null;
    return kind === 'video' ? cloudVideoReferenceSettings(profile) : cloudReferenceSettings(profile);
}

function getRpVideoEngine(cfg = store.config) {
    return cfg.rp.videoEngine === 'tela' ? 'tela' : cfg.videoEngine || 'comfyui';
}

function getRpTelaMode(rp = store.config.rp) {
    return rp.telaVideoMode === 'ref2va' ? 'ref2va' : 'fl2va';
}

function rpReferenceUrlField(kind) {
    if (kind === 'image' && getRpCloudProfile(kind)?.protocol === MUPIXART_SD55_PROTOCOL) return 'mupixartImageReferenceUrlsText';
    return `${kind}ReferenceUrlsText`;
}

function referenceSummary(raw, character, expanded) {
    if (!raw?.trim()) return '';
    const numbers = pictureNumbers(raw);
    try {
        const plan = storyboardImageOptions(buildEffectiveImagePrompt(raw, character), character, store.config,
            getRpCloudProfile('image'), store.auth.user?.userId);
        if (!numbers.length) return expanded && character?.imageReferences?.length
            ? `<span class="qin-meta-dim">${tr('本镜未点名参考图，不会发送角色素材', 'No references named for this shot')}</span>` : '';
        const kind = plan.cloudRefUrls.length ? 'URL' : tr('图片', 'Image');
        const slots = numbers.map((id, index) => `#${id} → #${index + 1}`).join(' · ');
        return `<span class="qin-meta-dim">${tr('本镜参考', 'References')} · ${kind} · ${slots}</span>`;
    } catch (error) {
        return `<div role="alert" class="qin-rp-pa-error">${escapeHtml(error.message)}
            <button type="button" class="qin-btn-xs" data-edit-refs>${tr('角色设定', 'Character settings')}</button></div>`;
    }
}

function refreshReferenceSummary(control) {
    const target = control?.closest('[data-rp-card]')?.querySelector('[data-rp-card-part="reference"]');
    if (target) target.innerHTML = referenceSummary(control.value, getActiveCharacter(), true);
}

function getRpImageQueueOptions(prompt, character) {
    try {
        return storyboardImageOptions(prompt, character, store.config, getRpCloudProfile('image'), store.auth.user?.userId);
    } catch (err) {
        showToast(err.message, 'warn');
        return null;
    }
}

function getRpQueueReferenceOptions(kind) {
    const references = getRpMediaReferenceSettings(kind);
    const rp = store.config.rp;
    const mode = rp[`${kind}ReferenceMode`];
    if (references?.images === 'none') return {};
    try {
        if (references?.images === 'url') {
            if (mode === 'none') return { cloudRefUrls: [] };
            if (mode !== 'custom') return {};
            return { cloudRefUrls: parseCloudMediaUrls(rp[rpReferenceUrlField(kind)], references.maxImages) };
        }
        const urls = getRpReferenceUrls(kind);
        if (references && urls?.length > references.maxImages) throw new Error(tr(`当前档案最多接受 ${references.maxImages} 张参考图。`, tr.format`The current profile accepts up to ${references.maxImages} reference images.`));
        return { storyboardReferences: urls };
    } catch (err) {
        showToast(err.message, 'warn');
        return null;
    }
}

function rpCustomReferenceLabel(count) {
    return tr(`自定义 (${count} 张)`, tr.format`Custom (${count} images)`);
}

function countReferenceUrlLines(text = '') {
    return text.split(/\r?\n/).filter(line => line.trim()).length;
}

function renderRpReferencePicker(rp, kind, label, defaultLabel) {
    const capabilities = getRpMediaReferenceSettings(kind);
    if (capabilities?.images === 'none' || capabilities?.maxImages === 0) return '';
    const publicUrls = capabilities?.images === 'url';
    const tela = kind === 'video' && getRpVideoEngine() === 'tela';
    const configuredMode = rp[`${kind}ReferenceMode`];
    const mode = tela && configuredMode !== 'custom' ? 'none' : configuredMode;
    resetPrivateVideoWorkspace();
    const refs = [...(rp[`${kind}ReferenceItems`] || []), ...(tela ? rpRuntime.privateReferenceItems : [])];
    const uploading = rpRuntime.referenceUploads.has(`${store.auth.user?.userId}/${kind}`);
    const urlsText = rp[rpReferenceUrlField(kind)] || '';
    const customLabel = rpCustomReferenceLabel(publicUrls ? countReferenceUrlLines(urlsText) : refs.length);
    return `<div class="qin-rp-references">
        <label class="qin-field">
            <span>${label}</span>
            <select class="qin-select" data-rp-reference-mode="${kind}">
                ${tela ? '' : `<option value="auto" ${mode === 'auto' ? 'selected' : ''}>${publicUrls ? tr('沿用云端档案', "Use cloud profile") : defaultLabel}</option>`}
                <option value="none" ${mode === 'none' ? 'selected' : ''}>${tr("0 张", "0 images")}</option>
                <option value="custom" ${mode === 'custom' ? 'selected' : ''}>${customLabel}</option>
            </select>
        </label>
        ${mode === 'custom' ? publicUrls ? `<label class="qin-field qin-rp-reference-urls">
            <span>${tr("公网参考图链接", "Public image reference URLs")}</span>
            <textarea class="qin-textarea mono" rows="3" spellcheck="false" data-rp-reference-urls="${kind}" aria-describedby="rp_ref_urls_help_${kind}" placeholder="${tr("每行一条", "One per line")}">${escapeHtml(urlsText)}</textarea>
            <span class="qin-meta-dim" id="rp_ref_urls_help_${kind}">${tr("档案接收 0–", "Profile accepts 0–")}${capabilities.maxImages} ${tr("个公网 HTTP(S) 图片链接。", "public HTTP(S) image URLs.")}</span>
        </label>` : `<div class="qin-rp-reference-items">
            ${refs.map((item, index) => `<div class="qin-rp-reference-item">
                <img src="${escapeHtml(item.url)}" alt="" loading="lazy" />
                <span class="qin-meta-dim" title="${escapeHtml(item.name || '')}">${tr("参考图", "Reference images")} ${index + 1}${item.ephemeral ? tr(' · 临时', " · Temporary") : ''}</span>
                <button type="button" class="qin-icon-btn" aria-label="${tr('移除', 'Remove')} ${label} ${index + 1}" data-rp-reference-remove="${kind}" data-reference-id="${escapeHtml(item.id)}">${icon('x', 12)}</button>
            </div>`).join('')}
            <label class="qin-btn-xs qin-rp-reference-add">
                <input type="file" data-rp-reference-files="${kind}" multiple accept="image/png,image/jpeg,image/webp" aria-label="${tr('添加', 'Add ')}${label}" ${uploading ? 'disabled' : ''} />
                ${icon('upload', 11)} ${uploading ? tr('上传中…', "Uploading…") : tr('添加参考图', "Add reference image")}
            </label>
        </div>` : ''}
    </div>`;
}

function renderRpVideoEngineField() {
    const engine = getRpVideoEngine();
    const cloud = store.getActiveCloudVideoProfile();
    return `<label class="qin-field">
        <span>${tr("分镜视频引擎", "Storyboard video engine")}</span>
        <select class="qin-select" id="rp_vid_engine_sel" style="height:30px;font-size:12px;">
            <option value="comfyui" ${engine === 'comfyui' ? 'selected' : ''}>${tr("ComfyUI 图生视频", "ComfyUI image-to-video")}</option>
            <option value="cloud_api" ${engine === 'cloud_api' ? 'selected' : ''}>${tr("云端中转 (", "Cloud API (")}${escapeHtml(cloud?.model || 'H3/即梦')})</option>
            <option value="tela" ${engine === 'tela' ? 'selected' : ''}>Tela</option>
        </select>
    </label>`;
}

function renderRpTelaVideoSettings(rp) {
    const mode = getRpTelaMode(rp);
    const { mode: sizeMode, scale } = telaStoryboardSizeSettings({ rp, video: store.config.video });
    return `<div class="qin-box qin-rp-reference-settings">
        <div class="qin-field-bar">
            <span data-rp-tela-connection class="qin-meta-dim" role="status">${tr("正在读取 Tela 连接状态…", "Checking Tela connection…")}</span>
            <button type="button" class="qin-btn-xs" id="rp_goto_tela">${tr("打开 Tela 视频画布", "Open Tela video canvas")}</button>
        </div>
        <label class="qin-field"><span>${tr("Tela 生成模式", "Tela generation mode")}</span>
            <select class="qin-select" id="rp_tela_video_mode">
                <option value="fl2va" ${mode === 'fl2va' ? 'selected' : ''}>${tr("FL2VA · 文生视频 / 首尾帧", "FL2VA · Text to video / first and last frames")}</option>
                <option value="ref2va" ${mode === 'ref2va' ? 'selected' : ''}>${tr("Ref2VA · 多参考图", "Ref2VA · Multiple references")}</option>
            </select>
        </label>
        ${mode === 'fl2va' ? `<label class="qin-check-mini"><input type="checkbox" id="rp_tela_use_first_frame" ${rp.telaUseStoryboardFrame !== false ? 'checked' : ''} />
            <span>${tr("有分镜成图时用作首帧", "Use storyboard image as first frame when available")}</span></label>` : `<label class="qin-check-mini"><input type="checkbox" id="rp_tela_use_first_ref" ${rp.telaUseStoryboardReference !== false ? 'checked' : ''} />
            <span>${tr("有分镜成图时用作第 1 张参考图", "Use storyboard image as the first reference when available")}</span></label>
            ${renderRpReferencePicker(rp, 'video', tr('额外参考图', "Extra references"), '')}
            <p class="qin-meta-dim">${tr("Ref2VA 接收 1–5 张图片。选中的分镜成图排第一，其余按添加顺序排列。", "Ref2VA accepts 1–5 images. The selected storyboard image comes first, followed by other images in the order added.")}</p>`}
        ${mode === 'fl2va' ? `<label class="qin-field"><span>${tr('视频分辨率', 'Video resolution')}</span>
            <select class="qin-select" id="rp_tela_size_mode">
                <option value="scale" ${sizeMode === 'scale' ? 'selected' : ''}>${tr('按首帧比例和倍率', 'Scale to the first frame')}</option>
                <option value="fixed" ${sizeMode === 'fixed' ? 'selected' : ''}>${tr('固定宽高（沿用 Tela 分镜参数）', 'Fixed dimensions (use saved Tela settings)')}</option>
            </select>
        </label>
        ${sizeMode === 'scale' ? `<div class="qin-inline-row">
            <label class="qin-inline-row" for="rp_tela_scale">${tr('倍率', 'Scale')} <input class="qin-input" id="rp_tela_scale" type="number" min="0.1" max="4" step="0.01" value="${scale}" style="width:80px"></label>
            <div class="qin-btn-group">${[0.5, 0.75, 1].map(value => `<button type="button" class="qin-btn-xs" data-rp-tela-scale="${value}" aria-pressed="${value === scale}">${value}×</button>`).join('')}</div>
        </div>
        <p class="qin-meta-dim">${tr('按图片的实际宽高计算，再对齐到 32 的倍数。只有尾帧时按尾帧计算，无图时沿用保存的宽高。', 'Uses the actual image dimensions, aligned to multiples of 32. Uses the last frame if it is the only image, or saved dimensions with no images.')}</p>` : ''}` : ''}
        <p class="qin-meta-dim">${tr("在 Tela 视频画布点「保存为分镜参数」，这里会沿用对应模式的参数。", "Click Save as Storyboard Settings in Tela to reuse the parameters for this mode.")}</p>
    </div>`;
}

function bindRpVideoEngineSettings(root, ctx) {
    root.querySelector('#rp_vid_engine_sel')?.addEventListener('change', e => {
        const engine = e.target.value;
        store.updateConfig(c => {
            if (engine === 'tela') c.rp.videoEngine = 'tela';
            else {
                delete c.rp.videoEngine;
                c.videoEngine = engine;
            }
        }, { immediate: true });
    });
    for (const [id, field] of [['rp_tela_use_first_frame', 'telaUseStoryboardFrame'], ['rp_tela_use_first_ref', 'telaUseStoryboardReference']]) {
        root.querySelector(`#${id}`)?.addEventListener('change', e => {
            store.updateConfig(c => (c.rp[field] = e.target.checked), { immediate: true });
        });
    }
    root.querySelector('#rp_tela_video_mode')?.addEventListener('change', e => {
        store.updateConfig(c => (c.rp.telaVideoMode = e.target.value), { immediate: true });
    });
    root.querySelector('#rp_tela_size_mode')?.addEventListener('change', e => {
        store.updateConfig(c => (c.rp.telaSizeMode = e.target.value), { immediate: true });
    });
    const saveTelaScale = value => store.updateConfig(c => (c.rp.telaResolutionScale = normalizeTelaFrameScale(value)), { immediate: true });
    root.querySelector('#rp_tela_scale')?.addEventListener('change', e => saveTelaScale(e.target.value));
    root.querySelectorAll('[data-rp-tela-scale]').forEach(button => button.addEventListener('click', () => saveTelaScale(button.dataset.rpTelaScale)));
    root.querySelector('#rp_goto_tela')?.addEventListener('click', () => {
        rpRuntime.activePanel = null;
        rpRuntime.telaConnection = null;
        store.config.rp.immersiveFullscreen = false;
        ctx.navigate('tela');
    });
    const status = root.querySelector('[data-rp-tela-connection]');
    if (!status) return;
    const workspaceId = store.auth.user?.userId;
    let connection = rpRuntime.telaConnection;
    if (!connection || connection.workspaceId !== workspaceId || Date.now() - connection.checkedAt > 15000) {
        connection = {
            workspaceId, checkedAt: Date.now(),
            status: requestTela('/state', { workspaceId }).then(state => {
                return state.connected ? [tr('Tela 已连接', "Tela connected"), state.version, state.privacy?.enabled &&
                    (state.privacy.outputStorage === 'library' ? tr('算力端内存运行，成品保存本地', "Compute RAM mode, outputs saved locally")
                        : tr('重启工作室以启用成品本地保存', "Restart studio to save private outputs locally"))].filter(Boolean).join(' · ') : tr('Tela 尚未连接，请先在视频画布配置', "Tela disconnected. Configure it in the video canvas first.");
            }).catch(() => tr('无法读取 Tela 连接状态，请到视频画布检查', "Could not check Tela connection. Check the video canvas.")),
        };
        rpRuntime.telaConnection = connection;
    }
    void connection.status.then(message => {
        if (status.isConnected && store.auth.user?.userId === workspaceId) status.textContent = message;
    });
}

function bindRpReferenceSettings(root) {
    root.querySelectorAll('[data-rp-reference-mode]').forEach(field => field.addEventListener('change', () => {
        const key = `${field.dataset.rpReferenceMode}ReferenceMode`;
        store.updateConfig(c => (c.rp[key] = field.value), { immediate: true });
    }));
    root.querySelectorAll('[data-rp-reference-urls]').forEach(field => field.addEventListener('input', () => {
        const kind = field.dataset.rpReferenceUrls;
        const text = field.value;
        store.config.rp[rpReferenceUrlField(kind)] = text;
        store.scheduleSave(false);
        const option = root.querySelector(`[data-rp-reference-mode="${kind}"] [value="custom"]`);
        if (option) option.textContent = rpCustomReferenceLabel(countReferenceUrlLines(text));
    }));
    root.querySelectorAll('[data-rp-reference-files]').forEach(field => field.addEventListener('change', () => {
        void uploadRpReferences(field.dataset.rpReferenceFiles, [...field.files]);
    }));
    root.querySelectorAll('[data-rp-reference-remove]').forEach(button => button.addEventListener('click', () => {
        const temporary = button.dataset.rpReferenceRemove === 'video' && rpRuntime.privateReferenceItems.find(item => item.id === button.dataset.referenceId);
        if (temporary) {
            URL.revokeObjectURL(temporary.url);
            rpRuntime.privateReferenceItems = rpRuntime.privateReferenceItems.filter(item => item.id !== temporary.id);
            store.emit('rp');
            return;
        }
        const key = `${button.dataset.rpReferenceRemove}ReferenceItems`;
        store.updateConfig(c => (c.rp[key] = c.rp[key].filter(item => item.id !== button.dataset.referenceId)), { immediate: true });
    }));
}

function renderSettingsPopoverHtml(rp, activePreset) {
    const cfg = store.config;
    const activeCloudImg = store.getActiveCloudImageProfile();
    const isTela = getRpVideoEngine() === 'tela';
    const videoMaterials = getRpMediaReferenceSettings('video');
    return `
        <div class="qin-rp-popover" id="rp_settings_popover">
            <div class="qin-field-bar" style="margin-bottom:8px;">
                <strong style="font-size:13px;display:inline-flex;align-items:center;gap:6px;">${icon('bot', 14)} ${tr("模型与剧场引擎", "Models and theater engines")}</strong>
                <button type="button" class="qin-icon-btn" data-rp-close-panel="1" style="width:24px;height:24px;">${icon('x', 13)}</button>
            </div>

            <div class="qin-field" style="margin-bottom:10px;">
                <span>${tr("分镜对话模型", "Storyboard chat model")}</span>
                <div class="qin-inline-row" style="gap:6px;">
                    ${renderModelPicker('storyboard', { disabled: rpRuntime.isBusy })}
                    <button type="button" class="qin-btn-xs" id="rp_goto_llm" style="height:32px;padding:0 10px;">${icon('plug', 12)} ${tr("配置 Key", "Configure Key")}</button>
                </div>
            </div>

            <div class="qin-two-col" style="gap:8px;margin-bottom:10px;">
                <label class="qin-field">
                    <span>${tr("分镜生图引擎", "Storyboard image engine")}</span>
                    <select class="qin-select" id="rp_img_engine_sel" style="height:30px;font-size:12px;">
                        <option value="comfyui" ${cfg.imageEngine === 'comfyui' ? 'selected' : ''}>${tr("ComfyUI 工作流", "ComfyUI workflow")}</option>
                        <option value="novelai" ${cfg.imageEngine === 'novelai' ? 'selected' : ''}>NovelAI V5</option>
                        <option value="cloud_api" ${cfg.imageEngine === 'cloud_api' ? 'selected' : ''}>${tr("云端中转 (", "Cloud API (")}${escapeHtml(activeCloudImg?.model || 'API')})</option>
                    </select>
                </label>
                ${renderRpVideoEngineField()}
            </div>

            <div class="qin-two-col qin-rp-reference-settings">
                <div class="qin-field">
                    <span>${tr('生图参考图', 'Image references')}</span>
                    <button type="button" class="qin-btn-xs" id="rp_edit_image_refs">${icon('images', 13)} ${tr('在角色设定中管理', 'Manage in character settings')} · ${getActiveCharacter()?.imageReferences?.length || 0}</button>
                </div>
                ${isTela ? '' : renderRpReferencePicker(rp, 'video', tr('视频参考图', "Video references"), tr('沿用工作流', "Use workflow"))}
            </div>
            ${isTela ? renderRpTelaVideoSettings(rp) : !videoMaterials || videoMaterials.firstFrame === 'data_url' ? `<label class="qin-check-mini" style="margin-bottom:8px;">
                <input type="checkbox" id="rp_use_storyboard_frame" ${rp.videoUseStoryboardFrame !== false ? 'checked' : ''} />
                <span>${tr("使用分镜成图作视频首帧", "Use storyboard image as video first frame")}</span>
            </label>` : ''}
            ${videoMaterials?.firstFrame === 'url' || videoMaterials?.lastFrame === 'url' ? `<div class="qin-two-col qin-rp-reference-settings">
                ${['firstFrame', 'lastFrame'].filter(type => videoMaterials[type] === 'url').map(type => `<label class="qin-field"><span>${type === 'firstFrame' ? tr('视频首帧', "First video frame") : tr('视频尾帧', "Last video frame")}${tr("公网链接", "Public URL")}</span>
                    <input type="url" class="qin-input mono" data-rp-video-frame-url="${type}" value="${escapeHtml(rp[`${type}Url`] || '')}" placeholder="https://…" />
                </label>`).join('')}
            </div>` : ''}

            <div class="qin-rp-pop-toggles">
                <label class="qin-check-mini" title="${tr("控制当前预设的对话回复是否逐段显示", "Control whether replies for this preset appear progressively")}">
                    <input type="checkbox" id="rp_stream_reply" ${activePreset?.params?.stream !== false ? 'checked' : ''} ${!activePreset || rpRuntime.isBusy ? 'disabled' : ''} />
                    <span>${tr("流式输出（当前预设）", "Stream replies (current preset)")}</span>
                </label>
                <label class="qin-check-mini" title="${tr("模型支持时可展开其 API 返回的思考文本，仅在本页显示", "Expand the reasoning returned by the model API when supported, visible on this page only")}">
                    <input type="checkbox" id="rp_show_reasoning" ${rp.showReasoning ? 'checked' : ''} ${rpRuntime.isBusy ? 'disabled' : ''} />
                    <span>${tr("显示模型返回的思考文本", "Show model reasoning")}</span>
                </label>
                <label class="qin-check-mini" title="${tr("AI 每次回复结束后，自动捕捉标签并顺序入队生图", "Automatically capture tags and queue images after each AI reply")}">
                    <input type="checkbox" id="rp_auto_gen" ${rp.autoGenerateOnReply ? 'checked' : ''} />
                    <span>${tr("回复结束后自动捕捉出图", "Generate images after replies")}</span>
                </label>
                <label class="qin-check-mini" title="${tr("隐藏原始标签文本，在原位展示清爽的单行分镜卡片", "Hide raw tags and show a compact storyboard card in place")}">
                    <input type="checkbox" id="rp_collapse_tags" ${rp.collapseRawTags !== false ? 'checked' : ''} />
                    <span>${tr("原地折叠原始画面标签", "Collapse raw media tags")}</span>
                </label>
                <label class="qin-check-mini" title="${tr("生图时自动拼接当前角色卡的固定视觉外貌词", "Automatically add the current character card's visual appearance to image prompts")}">
                    <input type="checkbox" id="rp_inject_vis" ${rp.injectCharVisualPrompt ? 'checked' : ''} />
                    <span>${tr("生图自动融合角色固定外貌词", "Merge character appearance into image prompts")}</span>
                </label>
            </div>

            <div class="qin-divider" style="margin:10px 0;"></div>

            <div class="qin-field-bar">
                <button type="button" class="qin-btn-xs" id="rp_goto_cloud">${icon('cloud', 11)} ${tr("管理云端图视中转", "Manage cloud media API")}</button>
                <div class="qin-seg-ctrl is-sm" id="rp_mode_seg">
                    <button type="button" class="is-active" data-rpm="rp">${icon('message', 11)} ${tr("RP 对话", "RP chat")}</button>
                    <button type="button" data-rpm="freeform">${icon('bookOpen', 11)} ${tr("粘贴拆镜", "Paste and split shots")}</button>
                </div>
            </div>
        </div>
    `;
}

function renderRpMessage(msg, mIdx, messages, cfg, activeChar, snap) {
    const isUser = msg.role === 'user';
    const isEditing = rpRuntime.editingMsgId === msg.id;
    const swipes = Array.isArray(msg.swipes) ? msg.swipes : [msg.content];
    const activeSwipe = Number(msg.activeSwipe) || 0;
    const speakerName = isUser ? cfg.llm?.userName || tr('导演', "Director") : activeChar?.name || 'AI';
    const cacheUsage = !isUser && msg.swipeUsages?.[activeSwipe]
        ? formatPromptCacheUsage(msg.swipeUsages[activeSwipe]) : '';

    let bodyHtml = '';
    if (isEditing) {
        bodyHtml = `
          <textarea class="qin-textarea" id="rp_edit_msg_ta" rows="6">${escapeHtml(msg.content || '')}</textarea>
          <div class="qin-btn-group" style="margin-top:6px;">
              <button type="button" class="qin-btn-xs qin-btn-accent" data-msg-save="${escapeHtml(msg.id)}">${icon('check', 11)} ${tr("保存修改", "Save changes")}</button>
              <button type="button" class="qin-btn-xs" data-msg-cancel-edit="1">${tr("取消", "Cancel")}</button>
          </div>`;
    } else {
        bodyHtml = renderMessageBody(msg, activeChar, snap);
    }

    const avatarHtml = isUser
        ? `<div class="qin-rp-avatar qin-rp-msg-av is-user-av"><span>${escapeHtml(speakerName.slice(0, 1))}</span></div>`
        : `<div class="qin-rp-avatar qin-rp-msg-av">${activeChar?.avatarUrl ? `<img src="${escapeHtml(activeChar.avatarUrl)}" alt="${escapeHtml(speakerName)}" />` : `<span>${escapeHtml(speakerName.slice(0, 1))}</span>`}</div>`;

    return `
      <article class="qin-rp-msg ${isUser ? 'is-user' : 'is-assistant'}" data-msg-id="${escapeHtml(msg.id)}" data-rp-swipe="${activeSwipe}">
          ${avatarHtml}
          <div class="qin-rp-msg-main">
              <div class="qin-rp-msg-head">
                  <div class="qin-rp-msg-byline">
                      <strong class="qin-rp-speaker">${escapeHtml(speakerName)}</strong>
                      <span class="qin-meta-dim">#${mIdx + 1}</span>
                      ${!isUser ? renderReplyTime(msg.swipeTimes?.[activeSwipe] ?? msg.createdAt) : ''}
                      ${cacheUsage ? `<span class="qin-meta-dim">${escapeHtml(cacheUsage)}</span>` : ''}
                      ${
                          !isUser && swipes.length > 1
                              ? `<span class="qin-rp-swipes">
                                  <button type="button" class="qin-btn-xs" data-swipe-prev="${escapeHtml(msg.id)}" aria-label="${tr("上一个回复版本", "Previous reply version")}" ${rpRuntime.isBranching || rpRuntime.streamingMsgId === msg.id ? 'disabled' : ''}>${icon('chevronLeft', 11)}</button>
                                  <span class="qin-meta-dim mono">${activeSwipe + 1}/${swipes.length}</span>
                                  <button type="button" class="qin-btn-xs" data-swipe-next="${escapeHtml(msg.id)}" aria-label="${tr("下一个回复版本", "Next reply version")}" ${rpRuntime.isBranching || rpRuntime.streamingMsgId === msg.id ? 'disabled' : ''}>${icon('chevronRight', 11)}</button>
                              </span>`
                              : ''
                      }
                  </div>
                  <div class="qin-rp-msg-acts">
                      ${!isUser && mIdx === messages.length - 1 ? `<button type="button" class="qin-btn-xs" data-msg-regen="${escapeHtml(msg.id)}" aria-label="${tr("重答", "Regenerate")}" title="${tr("重新生成候选版本 (Swipe)", "Generate another reply (Swipe)")}" ${rpRuntime.isBusy ? 'disabled' : ''}>${icon('refresh', 11)}<span>${tr("重答", "Regenerate")}</span></button>` : ''}
                      <button type="button" class="qin-btn-xs" data-msg-branch="${escapeHtml(msg.id)}" aria-label="${tr('从此处创建分支', 'Create branch from here')}" title="${tr('保留当前对话，从此条消息创建新分支', 'Keep this chat and start a new branch from this message')}" ${rpRuntime.isBusy ? 'disabled' : ''}>${icon('gitBranch', 11)}<span>${tr('分支', 'Branch')}</span></button>
                      <button type="button" class="qin-btn-xs" data-msg-edit="${escapeHtml(msg.id)}" title="${tr("编辑此楼正文", "Edit this message")}" ${rpRuntime.isBranching || rpRuntime.streamingMsgId === msg.id ? 'disabled' : ''}>${icon('edit', 11)}</button>
                      <button type="button" class="qin-btn-xs is-danger" data-msg-del="${escapeHtml(msg.id)}" title="${tr("删除此楼", "Delete this message")}" ${rpRuntime.isBranching || rpRuntime.streamingMsgId === msg.id ? 'disabled' : ''}>${icon('trash', 11)}</button>
                  </div>
              </div>
              ${!isUser ? renderReplyReasoning(msg) : ''}
              <div class="qin-rp-msg-body">${bodyHtml}</div>
              ${!isUser ? renderReplyFailure(msg) : ''}
          </div>
      </article>
    `;
}

function renderReplyControls() {
    if (rpRuntime.isStreaming) {
        return `<span id="rp_elapsed" class="qin-meta-dim mono" role="timer" style="white-space:nowrap">${elapsedReplyTime()}</span>
            <button type="button" class="qin-icon-btn qin-rp-send-btn is-danger" id="rp_stop_stream" title="${tr("停止输出", "Stop generation")}">${icon('square', 14)}</button>`;
    }
    return `<button type="button" class="qin-icon-btn qin-rp-send-btn is-primary" id="rp_send_btn" title="${tr("发送（Ctrl + Enter）", "Send (Ctrl + Enter)")}" ${rpRuntime.isBusy ? 'disabled' : ''}>${icon('send', 15)}</button>`;
}

// 模型会反复补齐正文和分镜标签。相同分镜编号复用原有卡片和其中的播放器、输入框。
function patchReplyBody(body, next, streaming) {
    const cards = new Map([...body.children].filter(el => el.hasAttribute('data-rp-card')).map(el => [el.dataset.rpCard, el]));
    const incoming = [...next.children];
    const newCardKeys = new Set(incoming.map(el => el.dataset.rpCard).filter(Boolean));
    function keepCard(el) {
        return el.hasAttribute('data-rp-card') && (newCardKeys.has(el.dataset.rpCard) || streaming || el.querySelector('video') || el.contains(document.activeElement));
    }
    let current = body.firstElementChild;
    for (const child of incoming) {
        const card = cards.get(child.dataset.rpCard);
        if (card) {
            while (current && current !== card) {
                const before = current;
                current = current.nextElementSibling;
                if (!keepCard(before)) before.remove();
            }
            if (!child.hasAttribute('data-rp-keep-card')) patchStoryboardCard(card, child);
            current = card.nextElementSibling;
        } else if (current && !current.hasAttribute('data-rp-card') && !child.hasAttribute('data-rp-card')) {
            const before = current;
            current = before.nextElementSibling;
            if (!before.isEqualNode(child)) before.replaceWith(child);
        } else {
            body.insertBefore(child, current);
        }
    }
    while (current) {
        const before = current;
        current = current.nextElementSibling;
        if (!keepCard(before)) before.remove();
    }
}

function refreshStoryboardReplies(messageId, { editing = false } = {}) {
    const chat = store.activeRpChat;
    const box = document.getElementById('rp_messages_box');
    if (store.activeView !== 'storyboard' || !box) return;
    refreshDrawerContextPreview();
    const controls = document.getElementById('rp_reply_controls');
    if (controls && Boolean(controls.querySelector('#rp_stop_stream')) !== rpRuntime.isStreaming) controls.innerHTML = renderReplyControls();
    const send = document.getElementById('rp_send_btn');
    if (send) send.disabled = rpRuntime.isBusy;
    const advance = document.getElementById('rp_continue_btn');
    if (advance) advance.disabled = rpRuntime.isBusy;
    const streamSetting = document.getElementById('rp_stream_reply');
    if (streamSetting) streamSetting.disabled = rpRuntime.isBusy || !getActivePreset();
    const thinkingSetting = document.getElementById('rp_show_reasoning');
    if (thinkingSetting) thinkingSetting.disabled = rpRuntime.isBusy;
    if (!chat || box.dataset.rpChatId !== chat.id) return;

    const articles = new Map([...box.querySelectorAll('article[data-msg-id]')].map(el => [el.dataset.msgId, el]));
    const template = document.createElement('template');
    let inserted = false;
    chat.messages.forEach((msg, idx) => {
        const current = articles.get(msg.id);
        if (!current || msg.id === messageId) {
            template.innerHTML = renderRpMessage(msg, idx, chat.messages, store.config, getActiveCharacter(), queueEngine.getSnapshot());
            const next = template.content.firstElementChild;
            if (!current) {
                box.querySelector('[data-rp-empty]')?.remove();
                box.append(next);
                inserted = true;
                return;
            }
            const body = current.querySelector('.qin-rp-msg-body');
            const nextBody = next.querySelector('.qin-rp-msg-body');
            if (editing || current.dataset.rpSwipe !== next.dataset.rpSwipe) {
                // 切换候选是明确切换内容，旧版的播放器和编辑器不能留在新版里。
                if (body.querySelector('video')) releaseActiveInlineVideo();
                body.replaceWith(nextBody);
                current.dataset.rpSwipe = next.dataset.rpSwipe;
            }
            else if (rpRuntime.editingMsgId !== msg.id) patchReplyBody(body, nextBody, rpRuntime.streamingMsgId === msg.id);
            current.querySelector('.qin-rp-msg-head').replaceWith(next.querySelector('.qin-rp-msg-head'));
            for (const selector of ['[data-rp-reasoning]', '.qin-error-details[data-error-key^="chat:"]']) {
                const before = current.querySelector(selector);
                const after = next.querySelector(selector);
                if (before && after) {
                    after.open = before.open;
                    if (!before.isEqualNode(after)) before.replaceWith(after);
                } else if (before) before.remove();
                else if (after) {
                    if (after.hasAttribute('data-rp-reasoning')) current.querySelector('.qin-rp-msg-body').before(after);
                    else current.querySelector('.qin-rp-msg-main').append(after);
                }
            }
        }
        const regen = current?.querySelector('[data-msg-regen]');
        if (regen) {
            if (idx < chat.messages.length - 1) regen.remove();
            else regen.disabled = rpRuntime.isBusy;
        }
        const branch = current?.querySelector('[data-msg-branch]');
        if (branch) branch.disabled = rpRuntime.isBusy;
        for (const control of current?.querySelectorAll('[data-msg-edit], [data-msg-del], [data-swipe-prev], [data-swipe-next]') || []) {
            control.disabled = rpRuntime.isBranching || rpRuntime.streamingMsgId === msg.id;
        }
    });
    if (inserted || messageId && !editing) followStreamIfSticky();
}

export function renderStoryboardView(root, ctx) {
    checkPrivateVideoAvailability();
    const cfg = store.config;
    const rp = cfg.rp || {};
    const activeLlm = store.getLlmProfileFor('storyboard');
    const activePreset = getActivePreset();
    const activeChar = getActiveCharacter();
    const activeChat = store.activeRpChat;
    const tagCfg = getTagConfig();
    const snap = queueEngine.getSnapshot();

    const isImmersive = Boolean(rp.immersiveFullscreen);
    const isDark = getActiveThemeProfile().baseMode === 'dark';

    if (rp.mode === 'freeform') {
        renderFreeformPasteMode(root, ctx, rp, tagCfg, snap);
        return;
    }

    const messages = Array.isArray(activeChat?.messages) ? activeChat.messages : [];
    const panel = rpRuntime.activePanel;
    // 整页重绘前记住阅读位置（流式输出期间队列/素材库事件也会触发重绘）
    const prevScrollTop = root.querySelector('#rp_messages_box')?.scrollTop;
    const prevPresetScroll = root.querySelector('#rp_drawer_right .qin-dir-col-body')?.scrollTop;
    if ((activeChat?.id || '') !== rpRuntime.lastChatId) {
        rpRuntime.lastChatId = activeChat?.id || '';
        rpRuntime.editingMsgId = null;
        rpRuntime.stickToBottom = true;
    }

    root.innerHTML = `
        <div class="qin-rp-shell ${isImmersive ? 'is-immersive' : ''}">
            <!-- 居中悬浮纤薄图标栏（类 ST 顶栏，不占满行、零杂讯） -->
            <header class="qin-rp-dock-wrap">
                <nav class="qin-rp-dock" aria-label="${tr("剧场控制栏", "Theater controls")}">
                    <button type="button" class="qin-rp-dock-btn ${panel === 'left' ? 'is-active' : ''}" id="rp_toggle_left" title="${tr("角色卡与聊天历史（浮层抽屉）", "Character cards and chat history")}">
                        ${icon('users', 15)}<span>${tr("角色", "Characters")}</span>
                    </button>
                    <button type="button" class="qin-rp-dock-btn ${panel === 'right' ? 'is-active' : ''}" id="rp_toggle_right" title="${tr("分镜主预设 JSON 与条例（浮层抽屉）", "Storyboard preset JSON and rules")}">
                        ${icon('sliders', 15)}<span>${tr("预设", "Presets")}</span>
                    </button>
                    <button type="button" class="qin-rp-dock-btn ${panel === 'settings' ? 'is-active' : ''}" id="rp_toggle_settings" title="${tr("选择 LLM 模型、自动出图开关与粘贴拆镜模式", "Select LLM, automatic generation, and paste-and-split mode")}">
                        ${icon('bot', 15)}<span>${tr("设置", "Settings")}</span>
                    </button>
                    <span class="qin-rp-dock-sep"></span>
                    <button type="button" class="qin-rp-dock-btn" id="rp_open_theme" title="${tr("外观与主题工坊（羊皮暖纸 / 护眼黄 / 配色 / 壁纸 / 阅读宽度 / 导入 ST 主题）", "Appearance and theme studio (colors, wallpaper, reading width, ST themes)")}">
                        ${icon('palette', 15)}<span>${tr("主题", "Theme")}</span>
                    </button>
                    <button type="button" class="qin-rp-dock-btn is-icon-only" id="rp_quick_mode" title="${isDark ? tr('快速切回浅色主题', "Quick switch to light theme") : tr('快速切回暗夜主题', "Quick switch to dark theme")}">
                        ${icon(isDark ? 'sun' : 'moon', 15)}
                    </button>
                    <span class="qin-rp-dock-sep"></span>
                    <button type="button" class="qin-rp-dock-btn ${isImmersive ? 'is-primary' : ''}" id="rp_toggle_immersive" title="${isImmersive ? tr('退出全屏回到工作室导航', "Exit fullscreen and return to studio navigation") : tr('全屏沉浸剧场', "Fullscreen theater")}">
                        ${icon(isImmersive ? 'minimize' : 'expand', 14)}<span>${isImmersive ? tr('退出全屏', "Exit fullscreen") : tr('全屏', "Fullscreen")}</span>
                    </button>
                </nav>
            </header>

            <!-- 100% 满宽清爽阅读剧场（左右永不被挤窄！） -->
            <div class="qin-rp-canvas">
                <button type="button" class="qin-rp-jump-latest" id="rp_jump_latest" title="${tr("回到最新消息并继续跟随输出", "Jump to the latest message and follow generation")}">${icon('chevronDown', 14)}<span>${tr("回到最新", "Jump to latest")}</span></button>
                <div class="qin-rp-messages" id="rp_messages_box" tabindex="-1" data-rp-chat-id="${escapeHtml(activeChat?.id || '')}">
                    <!-- 轻盈无框剧场信息带 -->
                    <div class="qin-rp-context-strip">
                        <div class="qin-rp-context-left">
                            <strong>${escapeHtml(activeChar?.name || tr('未选角色', "No character selected"))}</strong>
                            ${activeChat ? `<span>·</span><span class="qin-rp-chat-current" title="${escapeHtml(activeChat.title)}">${escapeHtml(activeChat.title)}</span>` : ''}
                            <span class="qin-rp-context-config">·</span>
                            <span class="qin-rp-context-config">${escapeHtml(activePreset?.name || tr('默认预设', "Default preset"))}</span>
                            <span class="qin-rp-context-config">·</span>
                            <span class="qin-rp-context-config mono">${escapeHtml(activeLlm?.model || tr('未配模型', "No model configured"))}</span>
                        </div>
                        <div class="qin-rp-context-right">
                            ${activeChat ? `<button type="button" class="qin-rp-ghost-link" id="rp_rename_chat_btn">${tr("改名", "Rename")}</button>` : ''}
                            <button type="button" class="qin-rp-ghost-link" id="rp_worldbook_btn" title="${tr("管理世界书（关键词触发的设定）", "Manage world books (keyword-triggered lore)")}">${tr("世界书", "World books")}${activeChar ? ` (${resolveActiveWorldBooks(store.worldBooks, activeChar).length})` : ''}</button>
                            ${activeChar ? `<button type="button" class="qin-rp-ghost-link" id="rp_export_char_btn">${tr("导出角色", "Export character")}</button>` : ''}
                        </div>
                    </div>

                    ${
                        messages.length > 0
                            ? messages
                                  .map((msg, mIdx) => renderRpMessage(msg, mIdx, messages, cfg, activeChar, snap))
                                  .join('')
                            : `<div class="qin-stage-empty" data-rp-empty style="margin:auto;">
                                <div class="qin-stage-empty-orb">${icon('message', 20)}</div>
                                <h3>${tr("开始一段对话", "Start a conversation")}</h3>
                                <p>${tr("在下方输入剧情或台词。回复里带的画面 / 视频标签可以直接拿去生成。", "Enter a story or dialogue below. Image and video tags in replies can be sent directly to generation.")}</p>
                            </div>`
                    }
                </div>

                <!-- 底部类 ST 单行自适应纤薄输入栏 -->
                <div class="qin-rp-composer-wrap">
                    <div class="qin-rp-slim-composer">
                        <button type="button" class="qin-icon-btn qin-rp-bar-btn" id="rp_continue_btn" title="${tr("不发新消息，直接让 AI 继续演绎", "Let AI continue the story without sending a new message")}" ${rpRuntime.isBusy ? 'disabled' : ''}>
                            ${icon('play', 15)}
                        </button>
                        <textarea id="rp_input_box" class="qin-rp-slim-input" rows="1" aria-label="${tr("台词、动作或剧情指示", "Dialogue, actions, or story instructions")}" aria-keyshortcuts="Control+Enter" placeholder="${tr("输入台词或动作…", "Enter dialogue or actions…")}">${escapeHtml(rpRuntime.draftInput)}</textarea>
                        <div id="rp_reply_controls" style="display:contents">${renderReplyControls()}</div>
                    </div>
                </div>

                <!-- 按需滑出浮层抽屉与设置浮窗（绝不挤占主舞台！） -->
                ${panel ? `<div class="qin-rp-backdrop" id="rp_backdrop"></div>` : ''}
                ${panel === 'left' ? renderLeftDrawerHtml(activeChar, activeChat) : ''}
                ${panel === 'right' ? renderRightDrawerHtml(activePreset, cfg) : ''}
                ${panel === 'settings' ? renderSettingsPopoverHtml(rp, activePreset) : ''}
            </div>
        </div>
    `;

    if (prevPresetScroll) root.querySelector('#rp_drawer_right .qin-dir-col-body')?.scrollTo({ top: prevPresetScroll });

    // 浮层只在「刚打开 / 换成另一个面板」的这次重绘播入场；流式输出期间的整页重绘保持静止。
    // 面板之间直接切换时遮罩一直在，不再重新淡入。
    if (panel && panel !== rpRuntime.lastRenderedPanel) {
        const entering = rpRuntime.lastRenderedPanel ? RP_PANEL_SHEETS : RP_PANEL_LAYERS;
        root.querySelectorAll(entering).forEach(layer => layer.classList.add('is-entering'));
    }
    rpRuntime.lastRenderedPanel = panel;

    // 自动自适应底部输入框高度 & 滚动消息到底部
    const ta = root.querySelector('#rp_input_box');
    autoResizeComposer(ta);
    const msgBox = root.querySelector('#rp_messages_box');
    msgBox?.addEventListener('change', async e => {
        const select = e.target.closest('[data-rp-img-version], [data-rp-vid-version]');
        if (!select) return;
        const video = select.hasAttribute('data-rp-vid-version');
        const source = getStoryboardCardSource(video ? select.dataset.rpVidVersion : select.dataset.rpImgVersion, select.dataset.msgId);
        if (!source) return;
        const key = scopedStoryboardCardKey(source.cardKey);
        resetPrivateVideoWorkspace();
        const entry = video ? rpRuntime.privateVideos.get(key) : undefined;
        const temporary = entry?.items.find(item => item.id === select.value);
        const previousPrivateId = entry?.selectedId;
        if (video && select.closest('[data-rp-card]')?.querySelector('[data-rp-vid-holder] video')) releaseActiveInlineVideo();
        try {
            if (temporary) {
                const response = await privateVideoRequest(temporary, 'HEAD');
                if (store.auth.user?.userId !== source.workspaceId) return;
                if ([404, 410].includes(response.status)) {
                    removePrivateVideoItem(key, temporary.id);
                    store.emit('rp_media');
                    return showToast(tr('该临时视频已自动清理', "Temporary video was automatically cleared"), 'warn');
                }
                if (!response.ok) throw new Error(tr('暂时无法访问该临时视频', "Unable to access this temporary video"));
                entry.selectedId = temporary.id;
                store.emit('rp_media');
            } else {
                if (entry) delete entry.selectedId;
                await saveStoryboardMediaChange(source, { kind: video ? 'select-video' : 'select-image', itemId: select.value });
                if (entry) store.emit('rp_media');
            }
        } catch (err) {
            if (entry) entry.selectedId = previousPrivateId;
            store.emit('rp_media');
            showToast(err?.message || (video ? tr('切换视频版本失败', "Failed to switch video version") : tr('保存首帧版本失败', "Failed to save first-frame version")), 'error');
        }
    });
    if (msgBox) {
        bindStickyScroll(msgBox);
        if (rpRuntime.stickToBottom && !rpRuntime.editingMsgId && !panel) msgBox.scrollTop = msgBox.scrollHeight;
        else if (prevScrollTop !== undefined) msgBox.scrollTop = prevScrollTop;
        syncJumpLatestBtn();
    }
    root.querySelector('#rp_jump_latest')?.addEventListener('click', () => {
        rpRuntime.stickToBottom = true;
        rpRuntime.lastUserScrollUpAt = 0;
        followStreamIfSticky(true);
    });

    bindRpEvents(root, ctx, activePreset, activeChar);
}

function bindRpEvents(root, ctx, activePreset, activeChar) {
    const togglePanel = name => {
        if (rpRuntime.activePanel === name) return closeRpPanel();
        rpRuntime.activePanel = name;
        store.emit('rp');
    };

    // 居中悬浮顶栏控制
    root.querySelector('#rp_toggle_left')?.addEventListener('click', () => togglePanel('left'));
    root.querySelector('#rp_toggle_right')?.addEventListener('click', () => togglePanel('right'));
    root.querySelector('#rp_toggle_settings')?.addEventListener('click', () => togglePanel('settings'));
    root.querySelector('#rp_open_theme')?.addEventListener('click', () => {
        rpRuntime.activePanel = null;
        ctx.openThemeStudio();
    });
    root.querySelector('#rp_quick_mode')?.addEventListener('click', event => {
        Promise.resolve(ctx.toggleTheme(event)).then(() => store.emit('rp'));
    });
    root.querySelector('#rp_toggle_immersive')?.addEventListener('click', () => {
        rpRuntime.activePanel = null;
        store.updateConfig(c => (c.rp.immersiveFullscreen = !c.rp.immersiveFullscreen));
    });

    // 关闭浮层抽屉
    root.querySelector('#rp_backdrop')?.addEventListener('click', closeRpPanel);
    root.querySelectorAll('[data-rp-close-panel]').forEach(btn => btn.addEventListener('click', closeRpPanel));

    // 设置浮窗内控件
    root.querySelector('#rp_mode_seg')?.addEventListener('click', e => {
        const b = e.target.closest('[data-rpm]');
        if (b) {
            rpRuntime.activePanel = null;
            store.updateConfig(c => (c.rp.mode = b.dataset.rpm));
        }
    });
    bindModelPicker(root, 'storyboard', { onChange: () => store.emit('rp') });
    root.querySelector('#rp_goto_llm')?.addEventListener('click', () => {
        rpRuntime.activePanel = null;
        store.config.rp.immersiveFullscreen = false;
        ctx.navigateEnginesTab('llm');
    });
    root.querySelector('#rp_goto_cloud')?.addEventListener('click', () => {
        rpRuntime.activePanel = null;
        store.config.rp.immersiveFullscreen = false;
        ctx.navigateEnginesTab('cloud');
    });
    root.querySelector('#rp_img_engine_sel')?.addEventListener('change', e => {
        store.updateConfig(c => (c.imageEngine = e.target.value), { immediate: true });
    });
    bindRpVideoEngineSettings(root, ctx);
    bindRpReferenceSettings(root);
    root.querySelector('#rp_use_storyboard_frame')?.addEventListener('change', e => {
        store.updateConfig(c => (c.rp.videoUseStoryboardFrame = e.target.checked), { immediate: true });
    });
    root.querySelectorAll('[data-rp-video-frame-url]').forEach(field => field.addEventListener('input', () => {
        store.config.rp[`${field.dataset.rpVideoFrameUrl}Url`] = field.value;
        store.scheduleSave(false);
    }));
    root.querySelector('#rp_auto_gen')?.addEventListener('change', e => store.updateConfig(c => (c.rp.autoGenerateOnReply = e.target.checked), { immediate: true }));
    root.querySelector('#rp_collapse_tags')?.addEventListener('change', e => store.updateConfig(c => (c.rp.collapseRawTags = e.target.checked), { immediate: true }));
    root.querySelector('#rp_inject_vis')?.addEventListener('change', e => store.updateConfig(c => (c.rp.injectCharVisualPrompt = e.target.checked), { immediate: true }));

    // 角色卡操作
    root.querySelector('#rp_new_char_btn')?.addEventListener('click', () => openCharacterEditorModal(null));
    root.querySelector('#rp_edit_image_refs')?.addEventListener('click', () => openCharacterEditorModal(activeChar, true));
    root.querySelector('#rp_worldbook_btn')?.addEventListener('click', () => openWorldBookManager({ character: activeChar }));
    root.querySelector('#rp_export_char_btn')?.addEventListener('click', () => {
        if (activeChar) exportCharacterCard(activeChar);
    });

    const impCharFile = root.querySelector('#rp_import_char_file');
    root.querySelector('#rp_import_char_btn')?.addEventListener('click', () => impCharFile?.click());
    impCharFile?.addEventListener('change', async () => {
        const f = impCharFile.files?.[0];
        if (!f) return;
        try {
            const norm = normalizeImportedCharacterJson(JSON.parse(await f.text()), f.name.replace(/\.json$/i, ''), store.auth.user?.userId);
            const res = await studioApi.saveRpCharacter(norm);
            await store.refreshRpCharacters();
            await createAndSelectNewChat(res.character, '导入初始剧场');
            showToast(tr(`已导入角色卡「${res.character.name}」`, tr.format`Imported character card “${res.character.name}”`), 'success');
        } catch (err) {
            showToast(err?.message || tr('角色卡导入失败', "Character card import failed"), 'error');
        }
    });

    root.querySelector('#rp_char_list')?.addEventListener('click', async e => {
        const editBtn = e.target.closest('[data-char-edit]');
        if (editBtn) {
            e.stopPropagation();
            const ch = store.rpCharacters.find(x => x.id === editBtn.dataset.charEdit);
            if (ch) openCharacterEditorModal(ch);
            return;
        }
        const item = e.target.closest('[data-char-select]');
        if (item) {
            await store.selectRpCharacter(item.dataset.charSelect);
        }
    });

    // 聊天历史操作
    root.querySelector('#rp_new_chat_btn')?.addEventListener('click', async () => {
        if (!activeChar) return;
        const title = prompt(tr('新剧本对话标题：', "New storyboard chat title:"), `新剧情 ${new Date().toLocaleDateString()}`);
        if (!title?.trim()) return;
        await createAndSelectNewChat(activeChar, title.trim());
        rpRuntime.activePanel = null;
        showToast(tr(`已创建新剧本「${title.trim()}」`, tr.format`Created new storyboard chat “${title.trim()}”`), 'success');
    });

    root.querySelector('#rp_rename_chat_btn')?.addEventListener('click', async () => {
        if (!store.activeRpChat) return;
        const next = prompt(tr('修改剧本标题：', "Edit storyboard chat title:"), store.activeRpChat.title);
        if (!next?.trim()) return;
        store.activeRpChat.title = next.trim();
        await persistActiveChat();
        store.emit('rp');
    });

    root.querySelector('#rp_chat_list')?.addEventListener('click', async e => {
        const delBtn = e.target.closest('[data-chat-del]');
        if (delBtn) {
            e.stopPropagation();
            if (!activeChar || !confirm(tr('确定永久删除该段聊天历史吗？', "Permanently delete this chat history?"))) return;
            const chatId = delBtn.dataset.chatDel;
            const workspaceId = store.auth.user?.userId;
            if (rpRuntime.deletingChatIds.has(chatId)) return;
            rpRuntime.deletingChatIds.add(chatId);
            try {
                await rpRuntime.chatSaveChain.catch(() => {});
                if (store.auth.user?.userId !== workspaceId) return;
                await studioApi.deleteRpChat(activeChar.id, chatId);
                await store.selectRpCharacter(activeChar.id);
                showToast(tr('聊天历史已删除', "Chat history deleted"), 'success');
            } finally {
                rpRuntime.deletingChatIds.delete(chatId);
            }
            return;
        }
        const row = e.target.closest('[data-chat-select]');
        if (row && activeChar) {
            await store.selectRpChat(activeChar.id, row.dataset.chatSelect);
            rpRuntime.activePanel = null;
            store.emit('rp');
        }
    });

    // 预设系统操作
    const savePresetPatch = async (mutator, { contextOnly = false } = {}) => {
        if (!activePreset) return;
        mutator(activePreset);
        await studioApi.saveRpPreset(activePreset);
        if (contextOnly) refreshDrawerContextPreview();
        else store.emit('rp');
    };
    root.querySelector('#rp_stream_reply')?.addEventListener('change', e => savePresetPatch(p => {
        p.params ??= {};
        p.params.stream = e.target.checked;
    }));
    root.querySelector('#rp_show_reasoning')?.addEventListener('change', e => {
        store.updateConfig(c => (c.rp.showReasoning = e.target.checked), { immediate: true });
        store.emit('rp');
    });

    root.querySelector('#rp_preset_select')?.addEventListener('change', e => {
        rpRuntime.expandedEntryId = null;
        rpRuntime.expandedContextRows.clear();
        store.updateConfig(c => (c.rp.activePresetId = e.target.value), { immediate: true });
    });

    root.querySelector('#rp_new_preset_btn')?.addEventListener('click', async () => {
        const name = prompt(tr('请输入新分镜主预设名称：', "Enter new storyboard preset name:"), `我的RP分镜预设_${store.rpPresets.length + 1}`);
        if (!name?.trim()) return;
        const res = await studioApi.saveRpPreset({
            name: name.trim(),
            description: '自定义 RP 与分镜格式预设',
            params: { cache_friendly: true },
            entries: [
                {
                    id: `e_${Date.now()}`,
                    name: '核心叙事与标签格式规范',
                    role: 'system',
                    enabled: true,
                    position: 'top',
                    depth: 0,
                    content: '扮演 {{char}} 与 {{user}} 互动，并在回复末尾输出 {{image_start}}英文画面描述{{image_end}}。',
                },
            ],
        });
        await store.refreshRpPresets();
        store.updateConfig(c => (c.rp.activePresetId = res.preset.id), { immediate: true });
        showToast(tr(`已新建预设「${res.preset.name}」`, tr.format`Created preset “${res.preset.name}”`), 'success');
    });

    root.querySelector('#rp_rename_preset_btn')?.addEventListener('click', async () => {
        if (!activePreset) return;
        const name = prompt(tr('重命名预设：', "Rename preset:"), activePreset.name);
        if (!name?.trim()) return;
        await savePresetPatch(p => (p.name = name.trim()));
        showToast(tr('预设已重命名', "Preset renamed"), 'success');
    });

    root.querySelector('#rp_del_preset_btn')?.addEventListener('click', async () => {
        if (!activePreset || store.rpPresets.length <= 1) return;
        if (!confirm(tr(`确定删除预设「${activePreset.name}」吗？`, tr.format`Delete preset “${activePreset.name}”?`))) return;
        await studioApi.deleteRpPreset(activePreset.id);
        await store.refreshRpPresets();
        showToast(tr('预设已删除', "Preset deleted"), 'success');
    });

    root.querySelector('#rp_export_preset_btn')?.addEventListener('click', () => {
        if (!activePreset) return;
        downloadTextFile(`${activePreset.name.replace(/[^\w\u4e00-\u9fa5-]/g, '_')}.qin-preset.json`, JSON.stringify(activePreset, null, 2));
        showToast(tr('已导出分镜主预设 JSON', "Exported storyboard preset JSON"), 'success');
    });

    const impPresetFile = root.querySelector('#rp_import_preset_file');
    root.querySelector('#rp_import_preset_btn')?.addEventListener('click', () => impPresetFile?.click());
    impPresetFile?.addEventListener('change', async () => {
        const f = impPresetFile.files?.[0];
        if (!f) return;
        try {
            const norm = normalizeImportedPresetJson(JSON.parse(await f.text()), f.name.replace(/\.json$/i, ''));
            const res = await studioApi.saveRpPreset(norm);
            await store.refreshRpPresets();
            store.updateConfig(c => (c.rp.activePresetId = res.preset.id), { immediate: true });
            showToast(tr(`已导入预设「${res.preset.name}」（共 ${res.preset.entries.length} 条条例）`, tr.format`Imported preset “${res.preset.name}” (${res.preset.entries.length} rules)`), 'success');
        } catch (err) {
            showToast(err?.message || tr('预设 JSON 导入失败', "Preset JSON import failed"), 'error', 5000);
        }
    });

    root.querySelector('#rp_p_temp')?.addEventListener('change', e => savePresetPatch(p => (p.params.temperature = normalizeSamplingValue(e.target.value, 0.85))));
    root.querySelector('#rp_p_topp')?.addEventListener('change', e => savePresetPatch(p => (p.params.top_p = normalizeSamplingValue(e.target.value, 0.92))));
    root.querySelector('#rp_p_maxtok')?.addEventListener('change', e => savePresetPatch(p => (p.params.max_tokens = Math.max(128, Number(e.target.value) || 2048))));
    root.querySelector('#rp_p_hist')?.addEventListener('change', e => savePresetPatch(p => (p.params.max_history_messages = Math.max(2, Number(e.target.value) || 30))));
    root.querySelector('#rp_p_cache_friendly')?.addEventListener('change', async e => {
        const input = e.target;
        const previous = activePreset.params?.cache_friendly;
        input.disabled = true;
        try {
            await savePresetPatch(p => {
                p.params ??= {};
                p.params.cache_friendly = input.checked;
            });
        } catch (err) {
            activePreset.params.cache_friendly = previous;
            input.checked = previous === true;
            showToast(err?.message || tr('保存缓存优先设置失败', "Failed to save cache-friendly context settings"), 'error');
        } finally {
            input.disabled = false;
        }
    });
    root.querySelector('#rp_context_settings')?.addEventListener('toggle', e => {
        if (e.target.isConnected) rpRuntime.contextSettingsOpen = e.target.open;
    });
    for (const [id, key] of [['rp_p_hist_img', 'max_history_image_prompts'], ['rp_p_hist_vid', 'max_history_video_prompts']]) {
        root.querySelector(`#${id}`)?.addEventListener('change', async e => {
            const input = e.target;
            if (!input.reportValidity()) return;
            const value = input.value === '' ? null : Number(input.value);
            const previous = activePreset.params?.[key] ?? null;
            if (previous === value) return;
            try {
                await savePresetPatch(p => {
                    p.params ??= {};
                    p.params[key] = value;
                }, { contextOnly: true });
            } catch (err) {
                if (activePreset.params?.[key] === value) {
                    activePreset.params[key] = previous;
                    if (input.isConnected) input.value = previous ?? '';
                    refreshDrawerContextPreview();
                }
                showToast(err?.message || tr('保存历史提示词条数失败', "Failed to save historical prompt limits"), 'error');
            }
        });
    }
    root.querySelector('#rp_add_entry_btn')?.addEventListener('click', async () => {
        const id = `e_${Date.now()}`;
        rpRuntime.expandedEntryId = id;
        await savePresetPatch(p => {
            p.entries ??= [];
            p.entries.push({ id, name: `新条例 #${p.entries.length + 1}`, role: 'system', enabled: true, position: 'after_char', depth: 0, content: '' });
        });
        requestAnimationFrame(() => {
            const row = root.querySelector(`[data-ent-expand="${CSS.escape(id)}"]`)?.closest('[data-entry-idx]');
            row?.querySelector('[data-ent-field="name"]')?.focus({ preventScroll: true });
            row?.scrollIntoView({ block: 'nearest' });
        });
    });

    const entList = root.querySelector('#rp_entries_list');
    entList?.addEventListener('click', async e => {
        const fixed = e.target.closest('[data-context-expand]');
        if (fixed) {
            const key = fixed.dataset.contextExpand;
            if (!rpRuntime.expandedContextRows.delete(key)) rpRuntime.expandedContextRows.add(key);
            refreshDrawerContextPreview();
            entList.querySelector(`[data-context-expand="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
            return;
        }
        const expBtn = e.target.closest('[data-ent-expand]');
        if (expBtn) {
            const eid = expBtn.dataset.entExpand;
            rpRuntime.expandedEntryId = rpRuntime.expandedEntryId === eid ? null : eid;
            refreshDrawerContextPreview();
            entList.querySelector(`[data-ent-expand="${CSS.escape(eid)}"]`)?.focus({ preventScroll: true });
            return;
        }
        const move = e.target.closest('[data-ent-up], [data-ent-down]');
        if (move) {
            if (rpRuntime.movingContextPresets.has(activePreset)) return;
            const entryIndex = Number(move.dataset.entUp ?? move.dataset.entDown);
            const direction = move.dataset.entUp == null ? 1 : -1;
            const entry = activePreset.entries?.[entryIndex];
            const previousEntries = activePreset.entries;
            const moved = moveStoryboardContextEntry(getDrawerContextOptions(activePreset), entryIndex, direction);
            if (!entry || !moved) return;
            rpRuntime.movingContextPresets.add(activePreset);
            // 等行号重新渲染后，再允许操作其他条例。
            const contextPanel = entList.closest('#rp_context_preview');
            if (contextPanel) contextPanel.inert = true;
            try {
                await savePresetPatch(p => (p.entries = moved));
                requestAnimationFrame(() => {
                    if (getActivePreset() !== activePreset) return;
                    const title = root.querySelector(`[data-ent-expand="${CSS.escape(entry.id)}"]`);
                    const row = title?.closest('[data-entry-idx]');
                    const movedButton = row?.querySelector(direction > 0 ? '[data-ent-down]' : '[data-ent-up]');
                    (movedButton && !movedButton.disabled ? movedButton : title)?.focus({ preventScroll: true });
                    row?.scrollIntoView({ block: 'nearest' });
                });
            } catch (err) {
                if (activePreset.entries === moved) activePreset.entries = previousEntries;
                showToast(err?.message || tr('条例位置保存失败', "Failed to save rule placement"), 'error');
                store.emit('rp');
            } finally {
                rpRuntime.movingContextPresets.delete(activePreset);
                if (contextPanel) contextPanel.inert = false;
            }
            return;
        }
        const delBtn = e.target.closest('[data-ent-del]');
        if (delBtn) {
            rpRuntime.expandedEntryId = null;
            await savePresetPatch(p => p.entries.splice(Number(delBtn.dataset.entDel), 1));
        }
    });

    entList?.addEventListener('change', async e => {
        const chk = e.target.closest('[data-ent-toggle]');
        if (chk) return savePresetPatch(p => (p.entries[Number(chk.dataset.entToggle)].enabled = chk.checked));
        const row = e.target.closest('[data-entry-idx]');
        const field = e.target.dataset.entField;
        if (row && field) {
            const idx = Number(row.dataset.entryIdx);
            const val = field === 'depth' ? Math.min(MAX_RP_ENTRY_DEPTH, Math.max(0, Math.trunc(Number(e.target.value) || 0))) : e.target.value;
            await savePresetPatch(p => { if (p.entries[idx]) p.entries[idx][field] = val; });
        }
    });

    bindCaptureRuleForm(root, activePreset, savePresetPatch);

    // 底部纤薄输入框自适应与发送
    const inputEl = root.querySelector('#rp_input_box');
    inputEl?.addEventListener('input', () => {
        rpRuntime.draftInput = inputEl.value;
        autoResizeComposer(inputEl);
        refreshDrawerContextPreview();
    });
    inputEl?.addEventListener('keydown', e => {
        if (!e.isComposing && (e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault();
            handleSendOrContinue(false);
        }
    });
    root.querySelector('#rp_reply_controls')?.addEventListener('click', e => {
        if (e.target.closest('#rp_send_btn')) handleSendOrContinue(false);
        else if (e.target.closest('#rp_stop_stream')) rpRuntime.streamAbort?.abort();
    });
    root.querySelector('#rp_continue_btn')?.addEventListener('click', () => handleSendOrContinue(true));

    // 消息流内嵌操作与生图/生视频卡片事件委托
    const msgBox = root.querySelector('#rp_messages_box');
    msgBox?.addEventListener('input', e => {
        if (e.target.matches('[data-rp-pa-input]')) {
            const cardKey = e.target.dataset.rpPaInput;
            const state = getPromptAssistantState(scopedStoryboardCardKey(cardKey));
            state.draftInput = e.target.value;
            return;
        }
        scheduleStoryboardPromptSave(e.target);
    });
    msgBox?.addEventListener('change', e => {
        if (e.target.matches('[data-rp-pa-attach]')) {
            const cardKey = e.target.dataset.rpPaAttach;
            const state = getPromptAssistantState(scopedStoryboardCardKey(cardKey));
            state.attachImage = e.target.checked;
            refreshPromptAssistantUi(root, cardKey);
            return;
        }
        scheduleStoryboardPromptSave(e.target, { immediate: true });
    });
    msgBox?.addEventListener('keydown', e => {
        if (!e.isComposing && e.target.matches('[data-rp-pa-input]') && e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            void runPromptAssistant(root, e.target.dataset.rpPaInput);
        }
    });
    bindChatMarkdownCopy(msgBox);

    msgBox?.addEventListener('click', async e => {
        const paTarget = e.target.closest('[data-rp-pa-target]');
        if (paTarget) {
            const cardKey = paTarget.dataset.cardKey;
            const state = getPromptAssistantState(scopedStoryboardCardKey(cardKey));
            if (state.running || state.saving || state.target === paTarget.dataset.rpPaTarget) return;
            clearPromptAssistantResult(state);
            state.target = paTarget.dataset.rpPaTarget;
            refreshPromptAssistantUi(root, cardKey);
            return;
        }
        const paChip = e.target.closest('[data-rp-pa-chip]');
        if (paChip) {
            const cardKey = paChip.dataset.rpPaChip;
            const chipText = paChip.dataset.chipText || '';
            const state = getPromptAssistantState(scopedStoryboardCardKey(cardKey));
            const cur = state.draftInput.trim();
            state.draftInput = cur ? (cur.includes(chipText) ? cur : `${cur}；${chipText}`) : chipText;
            const input = msgBox.querySelector(`[data-rp-pa-input="${CSS.escape(cardKey)}"]`);
            if (input) {
                input.value = state.draftInput;
                input.focus();
            }
            return;
        }
        const paRun = e.target.closest('[data-rp-pa-run]');
        if (paRun) {
            void runPromptAssistant(root, paRun.dataset.rpPaRun);
            return;
        }
        const paStop = e.target.closest('[data-rp-pa-stop]');
        if (paStop) {
            const state = rpRuntime.promptAssistants.get(scopedStoryboardCardKey(paStop.dataset.rpPaStop));
            state?.abort?.abort();
            return;
        }
        const paApply = e.target.closest('[data-rp-pa-apply]');
        if (paApply) {
            await applyPromptAssistantResult(root, paApply.dataset.rpPaApply, { regenerate: false, activeChar });
            return;
        }
        const paApplyRun = e.target.closest('[data-rp-pa-apply-run]');
        if (paApplyRun) {
            await applyPromptAssistantResult(root, paApplyRun.dataset.rpPaApplyRun, { regenerate: true, activeChar });
            return;
        }
        const paUndo = e.target.closest('[data-rp-pa-undo]');
        if (paUndo) {
            await applyPromptAssistantResult(root, paUndo.dataset.rpPaUndo, { undo: true });
            return;
        }
        const paReset = e.target.closest('[data-rp-pa-reset]');
        if (paReset) {
            const cardKey = paReset.dataset.rpPaReset;
            const state = rpRuntime.promptAssistants.get(scopedStoryboardCardKey(cardKey));
            if (state && !state.running && !state.saving) {
                clearPromptAssistantResult(state);
                state.history = [];
                state.draftInput = '';
                refreshPromptAssistantUi(root, cardKey);
            }
            return;
        }

        if (e.target.closest('[data-edit-refs]')) return openCharacterEditorModal(getActiveCharacter(), true);
        const toggleEdit = e.target.closest('[data-rp-toggle-edit]');
        if (toggleEdit) {
            const key = scopedStoryboardCardKey(toggleEdit.dataset.rpToggleEdit);
            if (rpRuntime.expandedCards.has(key)) rpRuntime.expandedCards.delete(key);
            else rpRuntime.expandedCards.add(key);
            refreshStoryboardMedia(root, queueEngine.getSnapshot());
            return;
        }

        const editBtn = e.target.closest('[data-msg-edit]');
        if (editBtn) {
            const previous = rpRuntime.editingMsgId;
            rpRuntime.editingMsgId = editBtn.dataset.msgEdit;
            if (previous && previous !== rpRuntime.editingMsgId) refreshStoryboardReplies(previous, { editing: true });
            refreshStoryboardReplies(rpRuntime.editingMsgId, { editing: true });
            return;
        }
        if (e.target.closest('[data-msg-cancel-edit]')) {
            const previous = rpRuntime.editingMsgId;
            rpRuntime.editingMsgId = null;
            refreshStoryboardReplies(previous, { editing: true });
            return;
        }
        const saveBtn = e.target.closest('[data-msg-save]');
        if (saveBtn) {
            const m = store.activeRpChat?.messages.find(x => x.id === saveBtn.dataset.msgSave);
            const ta = root.querySelector('#rp_edit_msg_ta');
            if (m && ta) {
                m.content = ta.value;
                if (Array.isArray(m.swipes)) m.swipes[m.activeSwipe || 0] = ta.value;
                rpRuntime.editingMsgId = null;
                refreshStoryboardReplies(m.id, { editing: true });
                await persistActiveChat();
            }
            return;
        }
        const branchBtn = e.target.closest('[data-msg-branch]');
        if (branchBtn) {
            await handleCreateChatBranch(branchBtn.dataset.msgBranch);
            return;
        }
        const delBtn = e.target.closest('[data-msg-del]');
        if (delBtn && store.activeRpChat) {
            if (!confirm(tr('删除这条消息？', "Delete this message?"))) return;
            store.activeRpChat.messages = store.activeRpChat.messages.filter(x => x.id !== delBtn.dataset.msgDel);
            await persistActiveChat();
            store.emit('rp');
            return;
        }
        const swPrev = e.target.closest('[data-swipe-prev]');
        if (swPrev && store.activeRpChat) {
            const m = store.activeRpChat.messages.find(x => x.id === swPrev.dataset.swipePrev);
            if (m?.swipes?.length > 1) {
                m.activeSwipe = ((m.activeSwipe || 0) - 1 + m.swipes.length) % m.swipes.length;
                m.content = m.swipes[m.activeSwipe];
                refreshStoryboardReplies(m.id);
                await persistActiveChat();
            }
            return;
        }
        const swNext = e.target.closest('[data-swipe-next]');
        if (swNext && store.activeRpChat) {
            const m = store.activeRpChat.messages.find(x => x.id === swNext.dataset.swipeNext);
            if (m?.swipes?.length > 1) {
                m.activeSwipe = ((m.activeSwipe || 0) + 1) % m.swipes.length;
                m.content = m.swipes[m.activeSwipe];
                refreshStoryboardReplies(m.id);
                await persistActiveChat();
            }
            return;
        }
        const regenBtn = e.target.closest('[data-msg-regen]');
        if (regenBtn) {
            await handleRegenerateSwipe(regenBtn.dataset.msgRegen);
            return;
        }

        // 内嵌分镜卡片操作
        const copyPos = e.target.closest('[data-rp-copy-pos]');
        if (copyPos) {
            const key = copyPos.dataset.rpCopyPos;
            const raw = getCardPromptText(key, 'image');
            // 复制和编辑保留本地编号，只有实际生成的请求才按上传槽位重排。
            const live = buildPreviewPrompts(buildEffectiveImagePrompt(raw, activeChar), { referenceImages: [] });
            const ok = await copyTextToClipboard(live.finalPositive);
            showToast(ok ? tr('已复制该镜完整合并正面提示词', "Full merged positive prompt copied for this shot") : tr('复制失败', "Copy failed"), ok ? 'success' : 'warn');
            return;
        }
        const stopTask = e.target.closest('[data-rp-stop-task]');
        if (stopTask) return queueEngine.cancelTask(stopTask.dataset.rpStopTask);

        const genImgBtn = e.target.closest('[data-rp-gen-img]');
        if (genImgBtn) {
            const key = genImgBtn.dataset.rpGenImg;
            triggerRpCardImage(genImgBtn.dataset.msgId, Number(genImgBtn.dataset.slotIdx), key, activeChar);
            return;
        }
        const genChainBtn = e.target.closest('[data-rp-gen-chain]');
        if (genChainBtn) {
            triggerRpCardSequence(genChainBtn.dataset.rpGenChain, Number(genChainBtn.dataset.slotIdx));
            return;
        }
        const genVidBtn = e.target.closest('[data-rp-gen-vid]');
        if (genVidBtn) {
            const key = genVidBtn.dataset.rpGenVid;
            triggerRpCardVideo(genVidBtn.dataset.msgId, Number(genVidBtn.dataset.slotIdx), key);
            return;
        }
        const toDir = e.target.closest('[data-rp-to-director]');
        if (toDir) {
            const item = store.gallery.find(x => x.id === toDir.dataset.rpToDirector);
            if (item) {
                store.config.rp.immersiveFullscreen = false;
                await ctx.sendItemToDirector(item, { storyboardSource: getStoryboardImageSource(toDir, item.id) });
            }
            return;
        }
        const zoomImg = e.target.closest('[data-rp-zoom]');
        if (zoomImg) {
            const item = store.gallery.find(x => x.id === zoomImg.dataset.rpZoom);
            if (item) {
                const storyboardSource = getStoryboardImageSource(zoomImg, item.id);
                openLightbox(item, {
                    onSendToDirector: it => { store.config.rp.immersiveFullscreen = false; ctx.sendItemToDirector(it, { storyboardSource }); },
                    onSendToVideo: it => { store.config.rp.immersiveFullscreen = false; ctx.sendItemToVideo(it); },
                    onRemix: it => { store.config.rp.immersiveFullscreen = false; ctx.remixItem(it); },
                    onSetRef: it => ctx.uploadGalleryItemAsRef(it),
                });
            }
            return;
        }
        const removePrivateVid = e.target.closest('[data-rp-remove-private-vid]');
        if (removePrivateVid) {
            const source = getStoryboardCardSource(removePrivateVid.dataset.rpRemovePrivateVid, removePrivateVid.dataset.msgId);
            if (!source) return;
            const key = scopedStoryboardCardKey(source.cardKey);
            const item = rpRuntime.privateVideos.get(key)?.items.find(vid => vid.id === removePrivateVid.dataset.vidId);
            if (!item) return;
            try {
                const response = await privateVideoRequest(item, 'DELETE');
                if (!response.ok && ![404, 410].includes(response.status)) throw new Error(tr('清理临时视频失败', "Failed to clear temporary video"));
                if (store.auth.user?.userId !== source.workspaceId) return;
                removePrivateVideoItem(key, item.id);
                store.emit('rp_media');
                showToast(tr('临时视频已清理', "Temporary video cleared"), 'info');
            } catch (error) { showToast(error.message || tr('清理临时视频失败', "Failed to clear temporary video"), 'error'); }
            return;
        }
        const playVid = e.target.closest('[data-rp-play-vid]');
        if (playVid) {
            const key = playVid.dataset.rpPlayVid;
            const m = store.activeRpChat?.messages.find(x => x.id === playVid.dataset.msgId);
            const h = m?.mediaHistory?.[key];
            const scopedKey = scopedStoryboardCardKey(key);
            const vid = storyboardVideoHistory(h, scopedKey).active;
            const holder = msgBox.querySelector(`[data-rp-vid-holder="${CSS.escape(key)}"]`);
            if (!vid || !holder) return;
            if (vid.ephemeral) {
                try {
                    const response = await privateVideoRequest(vid, 'HEAD');
                    if ([404, 410].includes(response.status)) {
                        removePrivateVideoItem(scopedKey, vid.id);
                        store.emit('rp_media');
                        return showToast(tr('该临时视频已自动清理', "Temporary video was automatically cleared"), 'warn');
                    }
                    if (!response.ok) throw new Error(tr('暂时无法访问该临时视频', "Unable to access this temporary video"));
                } catch (error) { return showToast(error.message || tr('播放临时视频失败', "Failed to play temporary video"), 'error'); }
            }
            if (!holder.isConnected || storyboardVideoHistory(h, scopedKey).active?.id !== vid.id) return;
            mountSingleActiveVideo(holder, vid.url, vid.posterUrl || vid.thumbnailUrl || vid.sourceImageUrl || '', () => {
                delete holder.dataset.rpVideoId;
                holder.replaceChildren();
            });
            holder.dataset.rpVideoId = vid.id;
        }
    });
}

function getCardPromptText(cardKey, kind = 'image', match) {
    const [, msgId, , idxStr] = /^(.*):([0-9]+):([0-9]+)$/.exec(cardKey) || [];
    const msg = store.activeRpChat?.messages.find(x => x.id === msgId);
    if (!msg || cardKey !== storyboardCardKey(msg, Number(idxStr))) return '';
    const scopedKey = scopedStoryboardCardKey(cardKey);
    const history = msg.mediaHistory?.[cardKey];
    const m = match ?? getStoryboardCards(msg.content || '', getReplyTagConfig(msg)).find(card => card.index === Number(idxStr));
    return kind === 'video'
        ? rpRuntime.videoPromptOverrides.get(scopedKey) ?? history?.videoPrompt ?? m?.videoPrompt ?? ''
        : rpRuntime.promptOverrides.get(scopedKey) ?? history?.imagePrompt ?? m?.prompt ?? '';
}

function applyStoryboardMediaHistory(source, result) {
    if (!result?.history || store.auth.user?.userId !== source.workspaceId) return;
    const chat = store.activeRpChat;
    if (chat?.id !== source.chatId || chat.characterId !== source.characterId) return;
    const msg = chat.messages.find(m => m.id === source.messageId);
    if (!msg || (msg.mediaHistory?.[source.cardKey]?.revision || 0) > (result.history.revision || 0)) return;
    msg.mediaHistory ??= {};
    msg.mediaHistory[source.cardKey] = result.history;
    chat.updatedAt = Math.max(chat.updatedAt || 0, result.updatedAt || 0);
    store.emit('rp_media');
}

function saveStoryboardMediaChange(source, change) {
    const save = rpRuntime.chatSaveChain.catch(() => {}).then(async () => {
        if (store.auth.user?.userId !== source.workspaceId || rpRuntime.deletingChatIds.has(source.chatId)) return;
        const result = await studioApi.updateRpMediaHistory(source, change);
        applyStoryboardMediaHistory(source, result);
        return result;
    });
    rpRuntime.chatSaveChain = save;
    return save;
}

// 同一毫秒内失焦保存、应用建议和撤销也要保持先后顺序，服务端按字段比较时间戳。
let lastPromptEditTime = 0;
function nextPromptEditTime() {
    lastPromptEditTime = Math.max(Date.now(), lastPromptEditTime + 1);
    return lastPromptEditTime;
}

function scheduleStoryboardPromptSave(control, { immediate = false } = {}) {
    const cardKey = control.dataset.rpEditImg || control.dataset.rpEditVid;
    if (!cardKey) return;
    const source = getStoryboardCardSource(cardKey, control.closest('article')?.dataset.msgId);
    if (!source) return;
    const isImage = control.hasAttribute('data-rp-edit-img');
    if (isImage && !immediate) refreshReferenceSummary(control);
    const field = isImage ? 'imagePrompt' : 'videoPrompt';
    const scopedKey = scopedStoryboardCardKey(cardKey);
    const draftKey = `${scopedKey}/${field}`;
    const pending = rpRuntime.pendingPromptSaves.get(draftKey);
    if (immediate && !pending) return;
    clearTimeout(pending?.timer);
    const overrides = isImage ? rpRuntime.promptOverrides : rpRuntime.videoPromptOverrides;
    const value = control.value;
    overrides.set(scopedKey, value);
    const editedAt = nextPromptEditTime();
    const flush = async () => {
        clearTimeout(rpRuntime.pendingPromptSaves.get(draftKey)?.timer);
        rpRuntime.pendingPromptSaves.delete(draftKey);
        try {
            await saveStoryboardMediaChange(source, { kind: 'prompts', prompts: { [field]: value }, editedAt });
            if (overrides.get(scopedKey) === value && !rpRuntime.pendingPromptSaves.has(draftKey)) overrides.delete(scopedKey);
            return true;
        } catch (err) {
            if (!rpRuntime.pendingPromptSaves.has(draftKey) && overrides.get(scopedKey) === value) {
                // 保留失败的草稿以便显式重试，分支不能从漏掉修改的快照创建。
                rpRuntime.pendingPromptSaves.set(draftKey, { editedAt, flush });
            }
            if (store.auth.user?.userId === source.workspaceId) showToast(tr(`微调词保存失败：${err.message}`, tr.format`Failed to save edited prompt: ${err.message}`), 'error');
            return false;
        }
    };
    if (immediate) void flush();
    else rpRuntime.pendingPromptSaves.set(draftKey, { editedAt, timer: setTimeout(flush, 400), flush });
}

async function encodeShotImageForAssistant(url, signal) {
    if (!url) return '';
    try {
        const resp = await fetch(url, { credentials: 'same-origin', signal });
        if (!resp.ok) return '';
        const blob = await resp.blob();
        const objUrl = URL.createObjectURL(blob);
        try {
            const img = await new Promise((resolve, reject) => {
                const el = new Image();
                el.onload = () => resolve(el);
                el.onerror = reject;
                el.src = objUrl;
            });
            const maxEdge = 1024;
            const nw = img.naturalWidth || img.width || 0;
            const nh = img.naturalHeight || img.height || 0;
            if (!nw || !nh) return '';
            const scale = Math.min(1, maxEdge / Math.max(nw, nh));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(nw * scale));
            canvas.height = Math.max(1, Math.round(nh * scale));
            canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
            return canvas.toDataURL('image/jpeg', 0.84);
        } finally {
            URL.revokeObjectURL(objUrl);
        }
    } catch {
        return '';
    }
}

function getPromptAssistantCardContext(cardKey) {
    const [, msgId, , idxStr] = /^(.*):([0-9]+):([0-9]+)$/.exec(cardKey) || [];
    const slotIdx = Number(idxStr);
    const msg = store.activeRpChat?.messages.find(x => x.id === msgId);
    if (!msg || cardKey !== storyboardCardKey(msg, slotIdx)) return null;
    const hist = msg.mediaHistory?.[cardKey] || {};
    const activeImg = hist.images?.[hist.activeImgIdx || 0] || null;
    const cards = getStoryboardCards(msg.content || '', getReplyTagConfig(msg));
    const match = cards.find(card => card.index === slotIdx);
    if (!match) return null;
    const hasVideo = Boolean(match.hasVideo || activeImg || !usesLocalStoryboardFrame());
    return { msg, msgId, slotIdx, cards, activeImg, match, hasVideo };
}

function refreshPromptAssistantUi(root, cardKey) {
    const box = root?.querySelector(`[data-rp-prompt-assistant="${CSS.escape(cardKey)}"]`);
    if (!box) return;
    const ctx = getPromptAssistantCardContext(cardKey);
    if (!ctx) return;
    const tmpl = document.createElement('template');
    tmpl.innerHTML = renderPromptAssistantHtml(cardKey, ctx.msgId, ctx.slotIdx, {
        hasVideo: ctx.hasVideo,
        hasImage: Boolean(ctx.activeImg),
    }).trim();
    const next = tmpl.content.firstElementChild;
    if (next) box.replaceWith(next);
}

async function runPromptAssistant(root, cardKey) {
    const ctx = getPromptAssistantCardContext(cardKey);
    if (!ctx) return;
    const scopedKey = scopedStoryboardCardKey(cardKey);
    const state = getPromptAssistantState(scopedKey, { hasVideo: ctx.hasVideo });
    if (state.running || state.saving) return;

    const inputEl = root?.querySelector(`[data-rp-pa-input="${CSS.escape(cardKey)}"]`);
    if (inputEl) state.draftInput = inputEl.value;
    const issue = state.draftInput.trim();
    if (!issue) {
        showToast(tr('请先描述图片或视频出现了什么问题，或点击上方快捷标签', 'Describe the issue first or pick a quick chip above'), 'warn');
        inputEl?.focus();
        return;
    }

    const wantsImageAttachment = Boolean(ctx.activeImg && state.attachImage);
    const llm = resolvePromptAssistantLlm({ attachImage: wantsImageAttachment });
    if (!llm?.model) {
        state.error = tr('请先在「连接 → AI 大语言模型 API」配置模型，再使用小助手。', 'Configure a model in Connections → AI language model API first.');
        refreshPromptAssistantUi(root, cardKey);
        return;
    }

    const imgTa = root?.querySelector(`[data-rp-edit-img="${CSS.escape(cardKey)}"]`);
    const vidTa = root?.querySelector(`[data-rp-edit-vid="${CSS.escape(cardKey)}"]`);
    const currentImagePrompt = imgTa ? imgTa.value : getCardPromptText(cardKey, 'image', ctx.match);
    const currentVideoPrompt = vidTa ? vidTa.value : getCardPromptText(cardKey, 'video', ctx.match);
    const target = state.target;
    const storyExcerpt = sliceMessageWithTags(ctx.msg.content, ctx.cards)
        .filter(part => part.type === 'text').map(part => part.text).join(' ');
    const tail = ctx.cards.find(card => card.index === ctx.match.lastFrameSlot);
    const lastFramePrompt = tail ? getCardPromptText(storyboardCardKey(ctx.msg, tail.index), 'image', tail) : '';

    clearPromptAssistantResult(state);
    state.running = true;
    state.abort = new AbortController();
    const { signal } = state.abort;
    refreshPromptAssistantUi(root, cardKey);

    const imageEngine = store.config.imageEngine || 'comfyui';
    const videoEngine = getRpVideoEngine();
    const imageReferences = getActiveCharacter()?.imageReferences || [];

    const invokeOnce = async imageDataUrl => {
        const messages = buildPromptAssistantMessages({
            target,
            issue,
            imagePrompt: currentImagePrompt,
            videoPrompt: currentVideoPrompt,
            lastFramePrompt,
            storyExcerpt,
            imageEngine,
            videoEngine,
            imageDataUrl,
            imageReferences,
            history: state.history,
        });
        let rafPending = false;
        const schedulePaint = acc => {
            const parsed = parsePromptAssistantReply(acc, {
                target,
                originalImagePrompt: currentImagePrompt,
                originalVideoPrompt: currentVideoPrompt,
            });
            state.diagnosis = parsed.diagnosis;
            state.changes = parsed.changes;
            state.proposedImagePrompt = parsed.imagePrompt;
            state.proposedVideoPrompt = parsed.videoPrompt;
            if (!rafPending) {
                rafPending = true;
                requestAnimationFrame(() => {
                    rafPending = false;
                    if (state.running && !signal.aborted && scopedStoryboardCardKey(cardKey) === scopedKey) refreshPromptAssistantUi(root, cardKey);
                });
            }
        };
        const fullText = await studioApi.streamLlmChat(
            {
                provider: llm.provider || 'openai_compat',
                baseUrl: llm.baseUrl || '',
                apiKey: llm.apiKey || '',
                model: llm.model,
                messages,
                chatId: `prompt-assistant/${scopedKey}`,
                openAiApiMode: llm.openAiApiMode,
                streamUsage: llm.streamUsage,
                promptCacheKey: llm.promptCacheKey,
                anthropicCacheTtl: llm.anthropicCacheTtl,
                anthropicSessionHeader: llm.anthropicSessionHeader,
                temperature: 0.35,
                top_p: 0.9,
                max_tokens: 4096,
                stream: true,
                showReasoning: false,
            },
            {
                signal,
                onDelta: (_delta, acc) => schedulePaint(acc),
            },
        );
        return parsePromptAssistantReply(fullText, {
            target,
            originalImagePrompt: currentImagePrompt,
            originalVideoPrompt: currentVideoPrompt,
        });
    };

    try {
        const imageDataUrl = wantsImageAttachment ? await encodeShotImageForAssistant(ctx.activeImg.url, signal) : '';
        signal.throwIfAborted();
        if (wantsImageAttachment && !imageDataUrl) {
            state.notice = tr('当前成图读取失败，本次只根据文字分析。', 'The image could not be loaded. Using text only.');
        }
        let parsed;
        try {
            parsed = await invokeOnce(imageDataUrl);
        } catch (err) {
            if (signal.aborted || err?.name === 'AbortError' || !imageDataUrl) throw err;
            // 若当前模型拒绝图片输入，自动退回纯文本提示词诊断，避免卡死工作流
            const msgText = [err.message, err.detail].filter(Boolean).join(' ');
            const looksVisionRejected = /image|vision|multimodal|图片|图像|多模态|视觉/i.test(msgText);
            if (!looksVisionRejected) throw err;
            state.notice = tr('当前模型暂不支持看图，已自动切换为纯原提示词文本诊断。', 'Current model rejected image input; fell back to text-only prompt diagnosis.');
            parsed = await invokeOnce('');
        }
        signal.throwIfAborted();
        state.diagnosis = parsed.diagnosis;
        state.changes = parsed.changes;
        state.proposedImagePrompt = parsed.imagePrompt;
        state.proposedVideoPrompt = parsed.videoPrompt;
        if (!parsed.complete) {
            state.error = tr('回复缺少完整的提示词，已保留你的问题。请重试或切换模型。', 'The reply is missing a complete prompt. Your issue was kept. Retry or switch models.');
            return;
        }
        state.proposal = buildPromptAssistantEdit(parsed, { imagePrompt: currentImagePrompt, videoPrompt: currentVideoPrompt });
        if (!state.proposal) state.notice = [state.notice, tr('建议与当前提示词相同。', 'The suggested prompt is unchanged.')].filter(Boolean).join(' ');
        state.draftInput = '';
        state.history = [
            ...state.history.slice(-4),
            { role: 'user', content: issue },
            { role: 'assistant', content: parsed.rawText },
        ];
    } catch (err) {
        if (signal.aborted || err?.name === 'AbortError') {
            state.notice = tr('已停止，原提示词未修改。', 'Stopped. Your prompts are unchanged.');
        } else {
            state.error = err?.message || tr('提示词诊断失败', 'Prompt diagnosis failed');
        }
    } finally {
        state.running = false;
        state.abort = null;
        if (scopedStoryboardCardKey(cardKey) === scopedKey) refreshPromptAssistantUi(root, cardKey);
    }
}

async function applyPromptAssistantResult(root, cardKey, { undo = false, regenerate = false, activeChar = null } = {}) {
    const ctx = getPromptAssistantCardContext(cardKey);
    const scopedKey = scopedStoryboardCardKey(cardKey);
    const state = rpRuntime.promptAssistants.get(scopedKey);
    if (!ctx || !state || state.running || state.saving) return;
    const edit = undo ? state.undoSnapshot : state.proposal;
    if (!edit || (!undo && edit === state.undoSnapshot)) return;
    const source = getStoryboardCardSource(cardKey, ctx.msgId);
    if (!source) return;
    const current = {
        imagePrompt: getCardPromptText(cardKey, 'image', ctx.match),
        videoPrompt: getCardPromptText(cardKey, 'video', ctx.match),
    };
    const prompts = promptAssistantPatch(edit, current, undo);
    if (!prompts) {
        state.proposal = null;
        state.error = tr('分析后提示词已有手动修改。已保留手改，请根据最新内容重新分析。', 'Prompts changed after analysis. Your edits were kept. Run the assistant again.');
        refreshPromptAssistantUi(root, cardKey);
        return;
    }
    const keys = Object.keys(prompts);
    if (!keys.length) {
        state.undoSnapshot = null;
        if (state.proposal === edit) state.proposal = null;
        state.notice = tr('已保留后续手动修改，没有需要撤销的内容。', 'Later manual edits were kept. Nothing to undo.');
        refreshPromptAssistantUi(root, cardKey);
        return;
    }

    state.saving = true;
    state.error = '';
    refreshPromptAssistantUi(root, cardKey);
    try {
        // 先让已排队的手动编辑入库，再沿同一保存队列提交助手改动。失败时保留编辑框原值。
        const pending = keys.map(key => rpRuntime.pendingPromptSaves.get(`${scopedKey}/${key}`)).filter(Boolean);
        if (pending.length && !(await Promise.all(pending.map(item => item.flush()))).every(Boolean)) return;
        if (scopedStoryboardCardKey(cardKey) !== scopedKey) return;
        const isUnchanged = key => getCardPromptText(cardKey, key === 'imagePrompt' ? 'image' : 'video', ctx.match) === current[key];
        if (!keys.every(isUnchanged)) return;
        const result = await saveStoryboardMediaChange(source, { kind: 'prompts', prompts, editedAt: nextPromptEditTime() });
        if (!result?.history) return;
        if (!keys.every(key => result.history[key] === prompts[key])) {
            state.error = tr('该分镜已有更新，请刷新后重新分析。', 'A newer edit was saved. Refresh and try again.');
            return;
        }
        state.undoSnapshot = undo ? null : edit;
        if (scopedStoryboardCardKey(cardKey) !== scopedKey || !getPromptAssistantCardContext(cardKey)) return;
        let newerEdits = false;
        for (const key of keys) {
            const image = key === 'imagePrompt';
            const control = root?.querySelector(`[data-rp-edit-${image ? 'img' : 'vid'}="${CSS.escape(cardKey)}"]`);
            if ((image ? rpRuntime.promptOverrides : rpRuntime.videoPromptOverrides).has(scopedKey) ||
                (control && control.value !== current[key] && control.value !== prompts[key])) {
                newerEdits = true;
                continue;
            }
            if (control) control.value = prompts[key];
            if (image) refreshReferenceSummary(control);
        }
        if (newerEdits || (undo && keys.length !== Object.keys(edit.after).length)) {
            state.notice = tr('已保留后续手动修改。', 'Later manual edits were kept.');
            return;
        }
        showToast(undo ? tr('已撤销助手修改', 'Assistant edits undone') : tr('已应用修改后的提示词', 'Applied revised prompt'), undo ? 'info' : 'success');
        if (regenerate) {
            if (state.target === 'video') triggerRpCardVideo(ctx.msgId, ctx.slotIdx, cardKey);
            else triggerRpCardImage(ctx.msgId, ctx.slotIdx, cardKey, activeChar || getActiveCharacter());
        }
    } catch (err) {
        state.error = tr(`微调词保存失败：${err.message}`, tr.format`Failed to save edited prompt: ${err.message}`);
    } finally {
        state.saving = false;
        if (scopedStoryboardCardKey(cardKey) === scopedKey) refreshPromptAssistantUi(root, cardKey);
    }
}

function saveRpMediaError(source, failure, finishedAt, completedRemoteTask) {
    const save = rpRuntime.chatSaveChain.catch(() => {}).then(async () => {
        if (store.auth.user?.userId !== source.workspaceId || rpRuntime.deletingChatIds.has(source.chatId)) return;
        const result = await studioApi.setRpMediaError(source, failure, finishedAt, completedRemoteTask);
        applyStoryboardMediaHistory(source, result);
    });
    rpRuntime.chatSaveChain = save;
    return save;
}

async function recordRpRemoteTask(source, task) {
    if (task.telaPrivacy) return;
    const accepted = { ...mediaFailureRecord(task), error: '', errorDetails: '' };
    try {
        await saveRpMediaError(source, accepted, Date.now());
    } catch (err) {
        if (store.auth.user?.userId === task.workspaceId) showToast(tr(`待取回任务保存失败：${err.message}`, tr.format`Failed to save pending retrieval task: ${err.message}`), 'error');
    }
}

async function recordRpMediaOutcome(source, task, item) {
    if (store.auth.user?.userId !== task.workspaceId || rpRuntime.deletingChatIds.has(source.chatId)) return;
    resetPrivateVideoWorkspace();
    const key = `${source.workspaceId}/${source.chatId}/${source.cardKey}`;
    if (item?.ephemeral) {
        if (task.kind === 'video' && item?.ephemeral) {
            if (!rpRuntime.privateVideos.has(key)) rpRuntime.privateVideos.set(key, { items: [] });
            const entry = rpRuntime.privateVideos.get(key);
            if (!entry.items.some(vid => vid.id === item.id)) entry.items.push({
                ...item, sourceItemId: task.sourceItemId, sourceImageUrl: task.sourceImageUrl,
                lastFrameItemId: task.lastFrameItemId, lastFrameCardKey: task.lastFrameCardKey,
            });
            entry.selectedId = item.id;
            rpRuntime.privateVideoCheckedAt = 0;
            checkPrivateVideoAvailability();
            store.emit('rp_media');
        }
        return;
    }
    if (task.telaPrivacy && !item) return;
    if (item && task.kind === 'video') {
        const entry = rpRuntime.privateVideos.get(key);
        if (entry) delete entry.selectedId;
    }
    const failure = task.status === 'error' ? mediaFailureRecord(task) : null;
    try {
        if (item) await saveStoryboardMediaChange(source, {
            kind: task.kind, itemId: item.id, sourceItemId: task.sourceItemId,
            ...(task.lastFrameCardKey ? { lastFrameItemId: task.lastFrameItemId, lastFrameCardKey: task.lastFrameCardKey } : {}),
        });
        const completedRemoteTaskId = task.terminalRemoteTaskId || (item ? task.remoteTaskId : undefined);
        await saveRpMediaError(source, failure, task.finishedAt, { completedRemoteTaskId, completedRemoteTaskKind: task.kind });
    } catch (err) {
        if (store.auth.user?.userId === task.workspaceId) showToast(tr(`分镜${item ? tr('成品关联', "output association") : tr('错误记录', "error record")}保存失败：${err.message}`, tr.format`Failed to save storyboard ${item ? tr('成品关联', "output association") : tr('错误记录', "error record")}: ${err.message}`), 'error');
    }
}

async function uploadRpReferences(kind, files) {
    if (!files.length) return;
    const workspaceId = store.auth.user?.userId;
    const uploadKey = `${workspaceId}/${kind}`;
    if (!workspaceId || rpRuntime.referenceUploads.has(uploadKey)) return;
    resetPrivateVideoWorkspace();
    const tela = kind === 'video' && getRpVideoEngine() === 'tela';
    if (tela && (store.config.rp.videoReferenceItems?.length || 0) + rpRuntime.privateReferenceItems.length + files.length > 5) {
        return showToast(tr('Tela 最多使用 5 张参考图，请减少后再添加。', "Tela supports up to 5 reference images. Remove one before adding more."), 'warn');
    }
    rpRuntime.referenceUploads.add(uploadKey);
    store.emit('rp');
    const items = [];
    const errors = [];
    try {
        if (tela) {
            let privacy;
            try { privacy = (await requestTela('/state', { workspaceId })).privacy?.enabled; }
            catch { return showToast(tr('无法确认 Tela 隐私状态，请重试上传。', "Could not check Tela privacy status. Retry upload."), 'warn'); }
            if (store.auth.user?.userId !== workspaceId) return;
            if (typeof privacy !== 'boolean') return showToast(tr('请重启工作室以启用 Tela 隐私状态，再添加参考图。', "Restart the studio to enable Tela privacy status before adding reference images."), 'warn');
            if (privacy) {
                for (const file of files) {
                    if (file.size > 20 * 1024 * 1024) errors.push(tr(`${file.name} · 单张参考图最大 20 MB`, tr.format`${file.name} · Each reference image must be at most 20 MB`));
                    else rpRuntime.privateReferenceItems.push({ id: crypto.randomUUID(), name: file.name, url: URL.createObjectURL(file), blob: file, ephemeral: true });
                }
                if (errors.length) showToast(tr(`${errors.length} 张参考图添加失败 · ${errors[0]}`, tr.format`Failed to add ${errors.length} reference images · ${errors[0]}`), 'error');
                return;
            }
        }
        for (const file of files) {
            if (store.auth.user?.userId !== workspaceId) return;
            try {
                if (file.size > 20 * 1024 * 1024) throw new Error(tr('单张参考图最大 20 MB', "Each reference image must be at most 20 MB"));
                const dataUrl = await readFileAsDataUrl(file);
                const { item } = await studioApi.saveMedia({ dataUrl, isStoryboardReference: true }, { workspaceId });
                items.push({ id: item.id, name: file.name, url: item.url });
            } catch (err) {
                errors.push(`${file.name} · ${err.message}`);
            }
        }
        if (store.auth.user?.userId !== workspaceId) return;
        if (items.length) {
            const key = `${kind}ReferenceItems`;
            store.updateConfig(c => (c.rp[key] = [...(c.rp[key] || []), ...items]), { immediate: true });
            try {
                await store.flushConfigSave();
            } catch (err) {
                showToast(tr(`参考图设置保存失败 · ${err.message}`, tr.format`Failed to save reference settings · ${err.message}`), 'error');
            }
        }
        if (errors.length) showToast(tr(`${errors.length} 张参考图上传失败 · ${errors[0]}`, tr.format`Failed to upload ${errors.length} reference images · ${errors[0]}`), 'error');
    } finally {
        rpRuntime.referenceUploads.delete(uploadKey);
        if (store.auth.user?.userId === workspaceId) store.emit('rp');
    }
}

const activeMediaTask = task => task.status === 'queued' || task.status === 'running';

function triggerRpCardImage(msgId, slotIdx, cardKey, character, match) {
    const source = getStoryboardCardSource(cardKey, msgId);
    if (!source) return;
    const cardId = scopedStoryboardCardKey(cardKey);
    const tasks = queueEngine.getSnapshot().tasks.filter(task => task.cardId === cardId && task.workspaceId === source.workspaceId);
    const inProgress = tasks.find(task => task.kind === 'image' && activeMediaTask(task));
    if (inProgress) return inProgress;
    const message = store.activeRpChat?.messages.find(msg => msg.id === msgId);
    const pending = getPendingMediaTask(message?.mediaHistory?.[cardKey], tasks, 'image');
    const raw = getCardPromptText(cardKey, 'image', match);
    if (!pending && !String(raw || '').trim()) {
        showToast(tr('这一镜缺少画面提示词。可检查主预设的媒体捕捉规则，或点「微调词」手动填写。', "This shot has no image prompt. Check the preset media capture rules or enter a prompt in Edit Prompt."), 'warn', 6500);
        return;
    }
    const finalPrompt = buildEffectiveImagePrompt(raw, character);
    // 续取只轮询已受理的远程任务，无须再次读取当前角色卡的参考图。
    const options = pending ? {
        engine: 'cloud_api', remoteTaskId: pending.remoteTaskId, cloudImageProfileId: pending.cloudImageProfileId,
    } : getRpImageQueueOptions(finalPrompt, character);
    if (!options) return;
    const number = match?.number ?? slotIdx + 1;
    return queueEngine.enqueueImage({
        title: tr(`分镜 #${number}${pending ? tr(' · 取回成图', " · Retrieve image") : ''}`, tr.format`Storyboard #${number}${pending ? tr(' · 取回成图', " · Retrieve image") : ''}`),
        prompt: finalPrompt,
        ...options,
        sourceTag: 'storyboard',
        cardId,
        onRemoteTask: task => recordRpRemoteTask(source, task),
        onError: (_err, task) => recordRpMediaOutcome(source, task),
        onComplete: (item, task) => recordRpMediaOutcome(source, task, item),
    })[0];
}

function getRpTelaQueueOptions(prompt, image) {
    const rp = store.config.rp;
    const telaMode = getRpTelaMode(rp);
    const ref2va = telaMode === 'ref2va';
    const selectedImage = (ref2va ? rp.telaUseStoryboardReference : rp.telaUseStoryboardFrame) !== false ? image : null;
    resetPrivateVideoWorkspace();
    const temporary = ref2va && rp.videoReferenceMode === 'custom' ? rpRuntime.privateReferenceItems.map(item => item.blob) : [];
    const references = ref2va ? [...new Set(getRpReferenceUrls('video') || [])].filter(url => url !== selectedImage?.url).concat(temporary) : [];
    if (!prompt.trim()) {
        showToast(tr('Tela 需要视频动作提示词。请在分镜「微调词」里填写。', "Tela requires a video motion prompt. Enter one in the storyboard's Edit Prompt control."), 'warn');
        return null;
    }
    const count = references.length + (selectedImage ? 1 : 0);
    if (ref2va && (count < 1 || count > 5)) {
        showToast(count ? tr('Ref2VA 最多使用 5 张图，分镜成图也计入。', "Ref2VA supports up to 5 images, including the storyboard image.") : tr('Ref2VA 至少需要 1 张图片。请选用分镜成图或添加参考图。', "Ref2VA requires at least 1 image. Select the storyboard image or add a reference image."), 'warn');
        return null;
    }
    return {
        engine: 'tela', telaMode, telaPrivacy: temporary.length > 0 || telaPrivacyEnabled(store.auth.user?.userId), ...(ref2va ? { storyboardReferences: references } : {}),
        sourceImageUrl: selectedImage?.url, sourceItemId: selectedImage?.id,
        sourceWidth: selectedImage?.width, sourceHeight: selectedImage?.height,
        storyboardWithoutFrame: !selectedImage || ref2va,
    };
}

function triggerRpCardSequence(msgId, group) {
    const msg = store.activeRpChat?.messages.find(message => message.id === msgId);
    if (!msg || rpRuntime.streamingMsgId === msgId) return;
    if (!supportsStoryboardFramePair()) return showToast(storyboardFramePairHint(), 'warn');
    const cards = getStoryboardCards(msg.content || '', getReplyTagConfig(msg));
    const bySlot = new Map(cards.map(card => [card.index, card]));
    let queued = 0;
    for (const card of cards) {
        if (card.mediaGroup === group && card.hasVideo && !card.videoIncomplete &&
            triggerRpCardVideo(msgId, card.index, storyboardCardKey(msg, card.index), { bySlot, quiet: true })) queued++;
    }
    if (queued) showToast(tr(`已入队 ${queued} 段视频，将复用相邻段的交接帧`, tr.format`Queued ${queued} clips with shared transition frames`), 'info');
}

function triggerRpCardVideo(msgId, slotIdx, cardKey, { bySlot, quiet = false } = {}) {
    const source = getStoryboardCardSource(cardKey, msgId);
    if (!source) return;
    const cardId = scopedStoryboardCardKey(cardKey);
    const tasks = queueEngine.getSnapshot().tasks.filter(task => task.cardId === cardId && task.workspaceId === source.workspaceId);
    if (tasks.some(task => task.kind === 'video' && activeMediaTask(task))) return;
    const chat = store.activeRpChat;
    const msg = chat?.messages.find(x => x.id === msgId);
    if (!msg || rpRuntime.streamingMsgId === msgId) return;
    bySlot ??= new Map(getStoryboardCards(msg.content || '', getReplyTagConfig(msg)).map(card => [card.index, card]));
    const match = bySlot.get(slotIdx);
    if (!match) return;
    const hist = msg?.mediaHistory?.[cardKey];
    const pending = getPendingMediaTask(hist, tasks, 'video');
    const hasLinkedFrames = !pending && match.mediaGroup != null && match.hasVideo;
    const useTelaFirst = !pending && getRpVideoEngine() === 'tela' && getRpTelaMode() === 'fl2va' &&
        store.config.rp.telaUseStoryboardFrame !== false && match.hasVideo && Boolean(match.prompt);
    if (hasLinkedFrames && !supportsStoryboardFramePair()) return showToast(storyboardFramePairHint(), 'warn');
    const usesStoryboardFrame = usesLocalStoryboardFrame();
    const activeImg = pending ? hist?.images?.find(image => image.id === pending.sourceItemId)
        : usesStoryboardFrame ? hist?.images?.[hist.activeImgIdx || 0] : null;
    if (!pending && !hasLinkedFrames && usesStoryboardFrame && !activeImg) return showToast(tr('请先生成本镜图片再生成视频', "Generate an image for this shot before generating video"), 'warn');
    const vidPrompt = getCardPromptText(cardKey, 'video', match);
    if (hasLinkedFrames && !vidPrompt.trim()) return showToast(tr('请填写视频动作提示词。', 'Enter a video motion prompt.'), 'warn');
    let options;
    if (pending) {
        options = {
            engine: 'cloud_api', remoteTaskId: pending.remoteTaskId, remoteTaskPhase: pending.remoteTaskPhase, cloudVideoProfileId: pending.cloudVideoProfileId,
            lastFrameItemId: pending.lastFrameItemId, lastFrameCardKey: pending.lastFrameCardKey,
        };
    } else if (getRpVideoEngine() === 'tela') {
        options = getRpTelaQueueOptions(vidPrompt, hist?.images?.[hist.activeImgIdx || 0]);
        if (!options) return;
    } else {
        options = getRpQueueReferenceOptions('video');
        if (!options) return;
        try {
            const capabilities = getRpMediaReferenceSettings('video');
            const rp = store.config.rp;
            if (capabilities?.firstFrame === 'url') options.firstFrameUrl = parseCloudMediaUrls(rp.firstFrameUrl, 1)[0];
            if (capabilities?.lastFrame === 'url') options.lastFrameUrl = parseCloudMediaUrls(rp.lastFrameUrl, 1)[0];
        } catch (err) {
            return showToast(err.message, 'warn');
        }
        if (!hasLinkedFrames && !activeImg && !vidPrompt.trim() && !options.storyboardReferences?.length && !options.cloudRefUrls?.length &&
            !options.firstFrameUrl && !options.lastFrameUrl) return showToast(tr('请填写视频动作提示词或添加视频素材', "Enter a motion prompt or add video assets"), 'warn');
    }
    let frames;
    if (hasLinkedFrames || useTelaFirst) {
        frames = resolveStoryboardFrames(match, slot => {
            const frameCard = bySlot.get(slot);
            if (!frameCard) return null;
            const frameKey = storyboardCardKey(msg, slot);
            const history = msg.mediaHistory?.[frameKey];
            const image = history?.images?.[history.activeImgIdx ?? 0];
            if (image) return { image };
            const frameId = scopedStoryboardCardKey(frameKey);
            const recent = queueEngine.getSnapshot().tasks.find(task =>
                task.cardId === frameId && task.workspaceId === source.workspaceId && task.kind === 'image');
            if (recent && activeMediaTask(recent)) return { task: recent };
            if (recent?.status === 'done' && recent.resultItem?.url) return { image: recent.resultItem };
            const task = triggerRpCardImage(msgId, slot, frameKey, getActiveCharacter(), frameCard);
            return task ? { task } : null;
        }, { useFirst: useTelaFirst });
        if (!frames) return;
        if (match.lastFrameSlot != null) frames.lastFrameCardKey = storyboardCardKey(msg, match.lastFrameSlot);
    }
    const task = queueEngine.enqueueVideo({
        title: tr(`分镜视频 #${match.number}${pending ? tr(' · 取回视频', " · Retrieve video") : ''}`, tr.format`Storyboard video #${match.number}${pending ? tr(' · 取回视频', " · Retrieve video") : ''}`),
        prompt: vidPrompt,
        sourceImageUrl: activeImg?.url,
        sourceItemId: activeImg?.id,
        sourceWidth: activeImg?.width,
        sourceHeight: activeImg?.height,
        storyboardWithoutFrame: !usesStoryboardFrame,
        ...options,
        ...frames,
        sourceTag: 'storyboard',
        cardId,
        onRemoteTask: task => recordRpRemoteTask(source, task),
        onError: (_err, task) => recordRpMediaOutcome(source, task),
        onComplete: (item, task) => recordRpMediaOutcome(source, task, item),
    });
    if (!quiet) showToast(pending ? tr('已加入视频取回队列', "Added to video retrieval queue") : tr('已将该分镜送入视频队列', "Storyboard shot added to video queue"), 'info');
    return task;
}

async function createAndSelectNewChat(character, title = '新剧本对话') {
    const now = Date.now();
    const messages = character.firstMessage
        ? [{ id: `msg_${now}`, role: 'assistant', content: character.firstMessage, swipes: [character.firstMessage], activeSwipe: 0, createdAt: now, mediaHistory: {} }]
        : [];
    const res = await studioApi.saveRpChat(character.id, { title, messages });
    await store.selectRpCharacter(character.id);
    if (res?.chat?.id) await store.selectRpChat(character.id, res.chat.id);
}

async function handleCreateChatBranch(messageId) {
    const source = store.activeRpChat;
    const character = getActiveCharacter();
    const workspaceId = store.auth.user?.userId;
    const selection = store.rpChatSelectionVersion;
    if (rpRuntime.isBusy || !source || !character || !workspaceId || rpRuntime.deletingChatIds.has(source.id)) return;
    const floor = source.messages.findIndex(message => message.id === messageId);
    if (floor < 0) return;
    if (rpRuntime.editingMsgId) return showToast(tr('请先保存或取消当前消息编辑', 'Save or cancel the current message edit first'), 'warn');

    rpRuntime.isBranching = true;
    refreshStoryboardReplies();
    try {
        const prefix = `${workspaceId}/${source.id}/`;
        const earlierSave = await rpRuntime.chatSaveChain.then(() => true, () => false);
        const pending = [...rpRuntime.pendingPromptSaves].filter(([key]) => key.startsWith(prefix)).map(([, save]) => save.flush());
        if (!(await Promise.all(pending)).every(Boolean)) throw new Error(tr('请先完成分镜提示词保存', 'Finish saving storyboard prompts first'));
        if (!earlierSave) {
            if (store.activeRpChat !== source || store.auth.user?.userId !== workspaceId) throw new Error(tr('请返回原对话重试保存', 'Return to the original chat and retry saving'));
            await persistActiveChat(source, character, workspaceId);
        }
        const title = `${source.title || tr('未命名剧本', 'Untitled chat')} · ${tr('分支', 'Branch')} #${floor + 1}`;
        const branch = rpRuntime.chatSaveChain.then(async () => {
            if (store.auth.user?.userId !== workspaceId || rpRuntime.deletingChatIds.has(source.id)) return null;
            return studioApi.branchRpChat(character.id, source.id, messageId, title, workspaceId);
        });
        rpRuntime.chatSaveChain = branch.catch(() => {});
        const result = await branch;
        if (!result?.chat || store.auth.user?.userId !== workspaceId) return;
        if (store.activeRpChat === source && store.rpChatSelectionVersion === selection) {
            rpRuntime.editingMsgId = null;
            rpRuntime.activePanel = null;
            releaseActiveInlineVideo();
        }
        store.registerRpChatBranch(source, result.chat, workspaceId, selection);
        showToast(tr('已创建分支。可从角色面板的聊天历史切回原对话。', 'Branch created. Switch back to the original chat in the character panel.'), 'success');
    } catch (err) {
        showToast(tr(`创建分支失败：${err?.message || ''}`, tr.format`Failed to create branch: ${err?.message || ''}`), 'error');
    } finally {
        rpRuntime.isBranching = false;
        refreshStoryboardReplies();
    }
}

async function runLlmIntoMessage(targetMsg, historyBeforeTarget) {
    const llm = store.getLlmProfileFor('storyboard');
    const preset = getActivePreset();
    const character = getActiveCharacter();
    const chat = store.activeRpChat;
    const workspaceId = store.auth.user?.userId;
    const index = targetMsg.activeSwipe || 0;
    const { cacheFriendly, stableHistory } = getRpCachePolicy(preset, chat.id);
    const isLatestReply = chat.messages.at(-1)?.id === targetMsg.id;

    rpRuntime.streamingMsgId = targetMsg.id;
    rpRuntime.streamStartedAt = performance.now();
    targetMsg.swipeTimes ??= [];
    targetMsg.swipeTimes[index] = Date.now();
    const tagConfig = getTagConfig(preset);
    targetMsg.swipeTagConfigs ??= [];
    targetMsg.swipeTagConfigs[index] = tagConfig;
    rpRuntime.streamAbort = new AbortController();
    refreshStoryboardReplies(targetMsg.id);

    const replyTemplate = document.createElement('template');
    const renderedTags = new Map();
    let replyFrame = null;
    const findReply = () => {
        const box = document.getElementById('rp_messages_box');
        if (store.activeRpChat === chat && box?.dataset.rpChatId === chat.id) {
            return box.querySelector(`article[data-msg-id="${CSS.escape(targetMsg.id)}"]`);
        }
        return null;
    };
    const drawReplyText = () => {
        replyFrame = null;
        const body = findReply()?.querySelector('.qin-rp-msg-body');
        if (body && rpRuntime.editingMsgId !== targetMsg.id) {
            const existingCards = new Set([...body.querySelectorAll('[data-rp-card]')].map(card => card.dataset.rpCard));
            const snap = queueEngine.getSnapshot();
            replyTemplate.innerHTML = renderMessageBody(targetMsg, character, snap, (match, slot) => {
                const key = storyboardCardKey(targetMsg, slot);
                const signature = JSON.stringify([match.rawMatch, match.number, match.mediaGroup, match.tailFrameNumber, match.isTailFrame, match.sequenceVideoCount]);
                const previous = renderedTags.get(key);
                renderedTags.set(key, signature);
                return previous === signature && existingCards.has(key)
                    ? `<div data-rp-card="${escapeHtml(key)}" data-rp-keep-card></div>`
                    : renderInlineMediaCard(targetMsg, match, slot, character, snap);
            });
            preserveChatMarkdownScroll(body, () => patchReplyBody(body, replyTemplate.content, true));
            followStreamIfSticky();
        }
    };
    const elapsedTimer = setInterval(() => {
        const timer = document.getElementById('rp_elapsed');
        if (timer) timer.textContent = elapsedReplyTime();
    }, 1000);
    try {
        const request = llm?.model ? buildRpRequest({
            preset, character, chatMessages: historyBeforeTarget,
            userName: store.config.llm?.userName || '导演',
            userPersona: store.config.llm?.userPersona || '',
            tagConfig,
            legacyTagConfig: getLegacyTagConfig(),
            worldBooks: resolveActiveWorldBooks(store.worldBooks, character),
            sessionKey: chat.id,
            historyWindow: isLatestReply ? chat.historyWindow : null,
        }) : null;
        if (isLatestReply && request?.historyWindow) chat.historyWindow = request.historyWindow;
        // 流式正文可能先露出可操作的分镜，先保存新候选，后续任务才能定位它。
        await persistActiveChat(chat, character, workspaceId);
        if (!request) throw new Error(tr('未配置分镜对话模型，请在「设置 → 配置 Key」选择模型', "Storyboard chat model not configured. Select a model in Settings → Configure Key."));
        let usage = null;
        const fullText = await studioApi.streamLlmChat(
            {
                provider: llm.provider || 'openai_compat',
                baseUrl: llm.baseUrl || '',
                apiKey: llm.apiKey || '',
                model: llm.model,
                messages: request.messages,
                chatId: chat.id,
                cacheFriendly,
                stableHistory,
                promptCacheKey: llm.promptCacheKey,
                openAiApiMode: llm.openAiApiMode,
                streamUsage: llm.streamUsage,
                anthropicCacheTtl: llm.anthropicCacheTtl,
                anthropicSessionHeader: llm.anthropicSessionHeader,
                temperature: preset?.params?.temperature ?? 0.85,
                top_p: preset?.params?.top_p ?? 0.92,
                max_tokens: preset?.params?.max_tokens ?? 2048,
                stream: preset?.params?.stream !== false,
                showReasoning: Boolean(store.config.rp?.showReasoning),
            },
            {
                signal: rpRuntime.streamAbort.signal,
                onUsage: value => { usage = value; },
                onReasoning: chunk => {
                    let versions = replyReasoning.get(targetMsg);
                    if (!versions) replyReasoning.set(targetMsg, versions = []);
                    versions[index] = (versions[index] || '') + chunk;
                    const details = findReply()?.querySelector('[data-rp-reasoning]');
                    if (!details) return;
                    details.hidden = false;
                    const pre = details.querySelector('pre');
                    if (pre.lastChild) pre.lastChild.appendData(chunk);
                    else pre.textContent = chunk;
                },
                onDelta: (_delta, acc) => {
                    targetMsg.content = acc;
                    if (Array.isArray(targetMsg.swipes)) targetMsg.swipes[index] = acc;
                    if (replyFrame === null) replyFrame = requestAnimationFrame(drawReplyText);
                },
            },
        );
        targetMsg.swipeUsages ??= [];
        targetMsg.swipeUsages[index] = usage || {};
        targetMsg.content = fullText;
        if (Array.isArray(targetMsg.swipes)) targetMsg.swipes[index] = fullText;
    } catch (err) {
        const stopped = rpRuntime.streamAbort.signal.aborted;
        const message = stopped ? tr('已手动停止模型输出', "Model generation stopped manually") : (err?.message || tr('对话 API 调用失败', "Chat API call failed"));
        let origin;
        try {
            const defaultLlmOrigins = {
                gemini: 'https://generativelanguage.googleapis.com',
                anthropic: 'https://api.anthropic.com',
            };
            origin = new URL(llm?.baseUrl || defaultLlmOrigins[llm?.provider] || 'https://api.openai.com').origin;
        } catch { /* 填错的地址可能嵌有凭据。 */ }
        const details = [llm?.model && tr(`模型：${llm.model}`, tr.format`Model: ${llm.model}`), llm?.model && origin && tr(`服务地址：${origin}`, tr.format`Service URL: ${origin}`), tr(`用时：${Math.round((performance.now() - rpRuntime.streamStartedAt) / 1000)} 秒`, tr.format`Elapsed: ${Math.round((performance.now() - rpRuntime.streamStartedAt) / 1000)}s`),
            tr(`已收到正文：${targetMsg.content.length} 个字符`, tr.format`Received content: ${targetMsg.content.length} characters`), (stopped ? message : (err?.detail || message))].filter(Boolean);
        const secrets = llm?.apiKey ? [llm.apiKey] : [];
        targetMsg.swipeErrors ??= [];
        targetMsg.swipeErrors[index] = {
            message: redactDiagnostic(message, secrets).slice(0, 180),
            detail: redactDiagnostic(details.join('\n'), secrets).slice(0, 5000),
        };
        showToast(stopped ? message : tr('分镜对话失败，详情已标在这条回复下方', "Storyboard chat failed. Details appear below this reply."), stopped ? 'warn' : 'error');
    } finally {
        clearInterval(elapsedTimer);
        if (replyFrame !== null) {
            cancelAnimationFrame(replyFrame);
            drawReplyText();
        }
        try {
            await persistActiveChat(chat, character, workspaceId, targetMsg.id);
        } catch (err) {
            showToast(tr(`回复保存失败：${err?.message || tr('工作室连接中断', "Studio connection interrupted")}`, tr.format`Failed to save reply: ${err?.message || tr('工作室连接中断', "Studio connection interrupted")}`), 'error', 6000);
        } finally {
            rpRuntime.streamingMsgId = null;
            rpRuntime.streamAbort = null;
            if (store.activeRpChat === chat) refreshStoryboardReplies(targetMsg.id);
            else refreshStoryboardReplies();
        }
    }
    if (!targetMsg.swipeErrors?.[index] && store.activeRpChat === chat && store.config.rp?.autoGenerateOnReply && targetMsg.content) {
        const matches = getStoryboardCards(targetMsg.content, tagConfig).filter(match => match.prompt);
        if (matches.length > 0) {
            const queued = matches.filter(match => triggerRpCardImage(targetMsg.id, match.index, storyboardCardKey(targetMsg, match.index), character, match)).length;
            if (queued) showToast(tr(`已自动捕捉到 ${queued} 个分镜标签并入队生图`, tr.format`Automatically captured ${queued} storyboard tags and queued images`), 'info');
        }
    }
}

async function handleSendOrContinue(isContinueOnly = false) {
    if (rpRuntime.isBusy) return;
    const ch = getActiveCharacter();
    if (!ch) return showToast(tr('请先点击顶栏「角色」选择或新建一个角色卡', "Select or create a character card from Characters in the toolbar"), 'warn');
    const draft = rpRuntime.draftInput;
    const text = draft.trim();
    if (!isContinueOnly && !text) return;

    // 在创建或保存会话前锁定提交，挡住等待期间的重复点击。
    rpRuntime.isSubmitting = true;
    refreshStoryboardReplies();
    try {
        if (!store.activeRpChat) await createAndSelectNewChat(ch, '默认剧场');
        const chat = store.activeRpChat;
        if (!chat) return;

        if (!isContinueOnly) {
            chat.messages.push({
                id: `msg_u_${Date.now()}`,
                role: 'user',
                content: text,
                createdAt: Date.now(),
            });
            if (rpRuntime.draftInput === draft) {
                rpRuntime.draftInput = '';
                const input = document.getElementById('rp_input_box');
                if (input) {
                    input.value = '';
                    autoResizeComposer(input);
                }
            }
        }

        const historySnapshot = [...chat.messages];
        const aiMsg = {
            id: `msg_a_${Date.now() + 1}`,
            role: 'assistant',
            content: '',
            swipes: [''],
            activeSwipe: 0,
            createdAt: Date.now(),
            mediaHistory: {},
        };
        chat.messages.push(aiMsg);
        refreshStoryboardReplies();
        if (store.activeRpChat === chat) await runLlmIntoMessage(aiMsg, historySnapshot);
    } catch (err) {
        showToast(err?.message || tr('提交对话失败', "Failed to submit chat"), 'error', 6000);
    } finally {
        rpRuntime.isSubmitting = false;
        refreshStoryboardReplies();
    }
}

async function handleRegenerateSwipe(msgId) {
    if (!store.activeRpChat || rpRuntime.isBusy) return;
    const idx = store.activeRpChat.messages.findIndex(x => x.id === msgId);
    if (idx < 0) return;
    if (rpRuntime.editingMsgId === msgId) return showToast(tr('请先保存或取消这条消息的编辑', "Save or cancel editing this message first"), 'warn');
    const targetMsg = store.activeRpChat.messages[idx];
    const historyBefore = store.activeRpChat.messages.slice(0, idx);
    if (!Array.isArray(targetMsg.swipes)) targetMsg.swipes = [targetMsg.content || ''];
    targetMsg.swipes.push('');
    targetMsg.activeSwipe = targetMsg.swipes.length - 1;
    targetMsg.content = '';
    await runLlmIntoMessage(targetMsg, historyBefore);
}

/**
 * 新建 / 编辑角色卡模态窗（含头像上传 + 视觉外貌锚定 + 无限自定义设定栏）
 */
function exportCharacterCard(character) {
    const name = character.name.trim();
    if (!name) return showToast(tr('请填写角色名称', "Enter character name"), 'warn');
    const filename = `${name.replace(/[^\w\u4e00-\u9fa5-]/g, '_')}.qin-char.json`;
    downloadTextFile(filename, JSON.stringify(character, null, 2));
    showToast(tr('已导出角色卡 JSON', "Character card JSON exported"), 'success');
}

// 旧版参考按位置存储。只有用户在当前角色卡点击导入时才复制，原设置保持不变。
function legacyImageReferences() {
    const rp = store.config.rp;
    const items = rp.imageReferenceItems || [];
    const urls = (rp[rpReferenceUrlField('image')] || rp.imageReferenceUrlsText || rp.mupixartImageReferenceUrlsText || '').trim().split(/\s+/).filter(Boolean);
    return Array.from({ length: Math.max(items.length, urls.length) }, (_, index) => ({
        number: index + 1, kind: 'character', description: '',
        imageUrl: items[index]?.url || '', publicUrl: urls[index] || '',
    }));
}

function openCharacterEditorModal(existingChar, focusReferences = false) {
    const old = document.getElementById('qin_char_modal');
    if (old) old.remove();

    const draft = existingChar
        ? JSON.parse(JSON.stringify(existingChar))
        : {
              name: '',
              tagline: '',
              avatarUrl: '',
              description: '',
              personality: '',
              scenario: '',
              visualPrompt: '',
              firstMessage: '',
              customFields: [{ key: '服装/特征补充', value: '' }],
          };
    if (!Array.isArray(draft.customFields)) draft.customFields = [];
    const workspaceId = store.auth.user?.userId;

    const modal = document.createElement('div');
    modal.id = 'qin_char_modal';
    modal.className = 'qin-modal-backdrop';

    const draw = () => {
        modal.innerHTML = `
            <div class="qin-dialog-card is-wide" style="max-height:90dvh;overflow-y:auto;">
                <div class="qin-modal-header">
                    <div>
                        <h3>${icon('user', 16)} ${existingChar ? tr(`编辑角色卡：${escapeHtml(existingChar.name)}`, tr.format`Edit character card: ${escapeHtml(existingChar.name)}`) : tr('新建自定义角色卡', "New custom character card")}</h3>
                        <span class="qin-meta-dim">${tr("所有角色设定、自定义栏位与对话历史均独立存储在你的专属账号目录", "Character settings, custom fields, and chats are stored separately in your account")}</span>
                    </div>
                    <button type="button" class="qin-icon-btn" data-close="1">${icon('x', 15)}</button>
                </div>

                <div class="qin-inline-row" style="gap:14px;margin-bottom:12px;">
                    <div class="qin-rp-avatar is-lg" id="ch_avatar_preview">
                        ${draft.avatarUrl ? `<img src="${escapeHtml(draft.avatarUrl)}" alt="avatar" />` : `<span>${escapeHtml((draft.name || tr('角', "C")).slice(0, 1))}</span>`}
                    </div>
                    <div style="flex:1;display:flex;flex-direction:column;gap:8px;">
                        <div class="qin-two-col">
                            <label class="qin-field">
                                <span>${tr("角色名称 *", "Character name *")}</span>
                                <input type="text" class="qin-input" id="ch_name" value="${escapeHtml(draft.name)}" placeholder="${tr("例如：汐里", "e.g. Shiori")}" />
                            </label>
                            <label class="qin-field">
                                <span>${tr("一句话身份简介", "Short identity summary")}</span>
                                <input type="text" class="qin-input" id="ch_tagline" value="${escapeHtml(draft.tagline)}" placeholder="${tr("例如：雨夜胶片摄影师", "e.g. Rainy-night film photographer")}" />
                            </label>
                        </div>
                        <div class="qin-btn-group">
                            <button type="button" class="qin-btn-xs" id="ch_upload_avatar">${icon('upload', 11)} ${tr("上传角色头像", "Upload character avatar")}</button>
                            <input type="file" id="ch_avatar_file" accept="image/*" hidden />
                        </div>
                    </div>
                </div>

                <div class="qin-two-col">
                    <label class="qin-field">
                        <span>${tr("核心设定 (Description)", "Description")}</span>
                        <textarea class="qin-textarea" id="ch_desc" rows="4" placeholder="${tr("外貌、背景故事、身份经历...", "Appearance, backstory, life experience...")}">${escapeHtml(draft.description)}</textarea>
                    </label>
                    <label class="qin-field">
                        <span>${tr("性格与说话风格 (Personality)", "Personality")}</span>
                        <textarea class="qin-textarea" id="ch_pers" rows="4" placeholder="${tr("性格特征、口癖、语气节奏...", "Personality traits, speech patterns, tone...")}">${escapeHtml(draft.personality)}</textarea>
                    </label>
                </div>

                <label class="qin-field" style="margin-top:10px;">
                    <span>${tr("场景背景 (Scenario)", "Scenario")}</span>
                    <textarea class="qin-textarea" id="ch_scen" rows="2" placeholder="${tr("故事开始的时代、地点与氛围...", "Time, place, and atmosphere where the story begins...")}">${escapeHtml(draft.scenario)}</textarea>
                </label>

                <label class="qin-field" style="margin-top:10px;">
                    <span>${tr("固定视觉外貌词（Visual Prompt · 生图时可一键自动融合保证角色不崩脸）", "Visual prompt (automatically merged into image prompts for character consistency)")}</span>
                    <input type="text" class="qin-input mono" id="ch_vis" value="${escapeHtml(draft.visualPrompt)}" placeholder="1girl, short dark-blue hair, amber eyes, off-white trench coat..." />
                </label>

                <div id="ch_image_refs" style="margin-top:10px;"></div>

                <label class="qin-field" style="margin-top:10px;">
                    <span>${tr("角色开场白（First Message · 可直接带 &lt;image&gt; 或 &lt;media&gt; 标签）", "First message (may contain &lt;image&gt; or &lt;media&gt; tags)")}</span>
                    <textarea class="qin-textarea" id="ch_first" rows="4">${escapeHtml(draft.firstMessage)}</textarea>
                </label>

                <div class="qin-box" style="margin-top:10px;">
                    <div class="qin-field-bar">
                        <span>${tr("自定义角色栏（可自由扩展任意设定项，自动注入上下文）", "Custom character fields (add any setting, automatically injected into context)")}</span>
                        <button type="button" class="qin-btn-xs" id="ch_add_cf">${icon('plus', 11)} ${tr("添加自定义栏", "Add custom field")}</button>
                    </div>
                    <div id="ch_cf_list" style="display:flex;flex-direction:column;gap:6px;margin-top:8px;">
                        ${draft.customFields
                            .map(
                                (cf, i) => `
                            <div class="qin-inline-row" data-cf-idx="${i}">
                                <input type="text" class="qin-input" data-cf-key="${i}" value="${escapeHtml(cf.key)}" placeholder="${tr("栏位名（如：羁绊关系）", "Field name (e.g. relationship)")}" style="max-width:160px;height:30px;" />
                                <input type="text" class="qin-input" data-cf-val="${i}" value="${escapeHtml(cf.value)}" placeholder="${tr("栏位设定内容...", "Field description...")}" style="flex:1;height:30px;" />
                                <button type="button" class="qin-btn-xs is-danger" data-cf-del="${i}">${icon('x', 11)}</button>
                            </div>
                        `,
                            )
                            .join('')}
                    </div>
                </div>

                <div id="ch_error" role="alert" class="qin-rp-pa-error" hidden></div>
                <div class="qin-inline-row" style="justify-content:space-between;flex-wrap:wrap;margin-top:14px;">
                    ${existingChar ? `<button type="button" class="qin-btn is-danger" id="ch_delete_btn">${icon('trash', 14)} ${tr("删除此角色及聊天", "Delete character and chats")}</button>` : '<span></span>'}
                    <div class="qin-btn-group">
                        <button type="button" class="qin-btn" id="ch_export_btn">${icon('download', 14)} ${tr("导出角色卡", "Export character card")}</button>
                        <button type="button" class="qin-btn" data-close="1">${tr("取消", "Cancel")}</button>
                        <button type="button" class="qin-btn qin-btn-primary" id="ch_save_btn">${icon('save', 14)} ${tr("保存角色卡", "Save character card")}</button>
                    </div>
                </div>
            </div>
        `;

        const save = modal.querySelector('#ch_save_btn');
        const exportButton = modal.querySelector('#ch_export_btn');
        mountCharacterReferences(modal.querySelector('#ch_image_refs'), draft, {
            workspaceId, legacy: legacyImageReferences(),
            mode: storyboardReferenceSettings(store.config.imageEngine, getRpCloudProfile('image')).images,
            onBusy(busy) {
                save.disabled = exportButton.disabled = busy;
                modal.querySelectorAll('#ch_add_cf, [data-cf-del], #ch_upload_avatar').forEach(button => { button.disabled = busy; });
            },
        });
        const syncDraftFromDom = () => {
            draft.name = modal.querySelector('#ch_name')?.value || '';
            draft.tagline = modal.querySelector('#ch_tagline')?.value || '';
            draft.description = modal.querySelector('#ch_desc')?.value || '';
            draft.personality = modal.querySelector('#ch_pers')?.value || '';
            draft.scenario = modal.querySelector('#ch_scen')?.value || '';
            draft.visualPrompt = modal.querySelector('#ch_vis')?.value || '';
            draft.firstMessage = modal.querySelector('#ch_first')?.value || '';
            modal.querySelectorAll('[data-cf-idx]').forEach(row => {
                const i = Number(row.dataset.cfIdx);
                if (draft.customFields[i]) {
                    draft.customFields[i].key = row.querySelector('[data-cf-key]')?.value || '';
                    draft.customFields[i].value = row.querySelector('[data-cf-val]')?.value || '';
                }
            });
        };

        const avFile = modal.querySelector('#ch_avatar_file');
        modal.querySelector('#ch_upload_avatar')?.addEventListener('click', () => avFile?.click());
        avFile?.addEventListener('change', async () => {
            const f = avFile.files?.[0];
            if (!f) return;
            syncDraftFromDom();
            try {
                const dataUrl = await readFileAsDataUrl(f);
                const saved = await studioApi.saveMedia({ dataUrl, isAvatar: true, mediaType: 'image' });
                draft.avatarUrl = saved.item.url;
                draw();
                showToast(tr('角色头像已上传', "Character avatar uploaded"), 'success');
            } catch (err) {
                showToast(err?.message || tr('上传头像失败', "Avatar upload failed"), 'error');
            }
        });

        modal.querySelector('#ch_add_cf')?.addEventListener('click', () => {
            syncDraftFromDom();
            draft.customFields.push({ key: '', value: '' });
            draw();
        });
        modal.querySelector('#ch_cf_list')?.addEventListener('click', e => {
            const del = e.target.closest('[data-cf-del]');
            if (!del) return;
            syncDraftFromDom();
            draft.customFields.splice(Number(del.dataset.cfDel), 1);
            draw();
        });

        modal.querySelector('#ch_delete_btn')?.addEventListener('click', async () => {
            if (!existingChar || !confirm(tr(`确定删除角色「${existingChar.name}」及其名下所有聊天记录吗？`, tr.format`Delete character “${existingChar.name}” and all associated chats?`))) return;
            await studioApi.deleteRpCharacter(existingChar.id);
            dismissElement(modal);
            await store.refreshRpCharacters();
            if (store.config.rp.activeCharId) await store.selectRpCharacter(store.config.rp.activeCharId);
            showToast(tr('角色及历史记录已删除', "Character and history deleted"), 'success');
        });

        const reportCardError = err => {
            const field = modal.querySelector('#ch_error');
            field.textContent = err.message;
            field.hidden = false;
            field.scrollIntoView({ block: 'nearest' });
        };
        const validatedCard = () => {
            syncDraftFromDom();
            if (!workspaceId || workspaceId !== store.auth.user?.userId) throw new Error(tr('账号已切换，请重新打开角色卡。', 'Account changed. Reopen the character card.'));
            if (!draft.name.trim()) throw new Error(tr('请填写角色名称', "Enter character name"));
            return { ...draft, imageReferences: normalizeCharacterReferences(draft.imageReferences, workspaceId) };
        };
        exportButton.addEventListener('click', () => {
            try { exportCharacterCard(validatedCard()); }
            catch (err) { reportCardError(err); }
        });

        save.addEventListener('click', async () => {
            try {
                const card = validatedCard();
                save.disabled = true;
                const res = await studioApi.saveRpCharacter(card);
                dismissElement(modal);
                if (workspaceId !== store.auth.user?.userId) return;
                await store.refreshRpCharacters();
                if (!existingChar) {
                    await createAndSelectNewChat(res.character, '初次相遇 · 默认剧场');
                } else {
                    store.emit('rp');
                }
                showToast(tr(`角色卡「${res.character.name}」已保存`, tr.format`Character card “${res.character.name}” saved`), 'success');
            } catch (err) {
                save.disabled = false;
                reportCardError(err);
            }
        });
    };

    modal.addEventListener('click', e => { if (e.target === modal || e.target.closest('[data-close]')) dismissElement(modal); });
    draw();
    document.body.appendChild(modal);
    if (focusReferences) modal.querySelector('#ch_image_refs')?.scrollIntoView({ block: 'center' });
}

function renderFreeformTaskStatus(task) {
    if (!task) return '';
    if (task.status === 'error') return renderMediaFailure(mediaFailureRecord(task));
    if (!activeMediaTask(task)) return '';
    return `<div class="qin-live-progress is-compact" data-live-task="${escapeHtml(task.id)}">
        <div class="qin-live-progress-top">
            <span data-live-stage>${escapeHtml(formatQueueStageText(task))}</span>
            <strong data-live-percent>${task.progress}%</strong>
        </div>
        <div class="qin-progress-track"><div class="qin-progress-fill" style="width:${Math.max(5, task.progress)}%"></div></div>
    </div>`;
}

/**
 * 兼容保留的「自由粘贴拆镜模式」（粘贴任意含标签长文本批量抽镜）
 */
function renderFreeformPasteMode(root, ctx, rp, tagCfg, snap) {
    if (root.querySelector('[data-ff-vid-holder] video')) releaseActiveInlineVideo();
    const rawText = store.config.studioDraft?.storyboardText ?? '';
    const parsed = getStoryboardCards(rawText, tagCfg);
    const bySlot = new Map(parsed.map(card => [card.index, card]));
    const imageMatches = parsed.filter(match => match.prompt);
    const useTela = getRpVideoEngine() === 'tela';
    const workspaceId = store.auth.user?.userId;
    const character = getActiveCharacter();
    const captureKey = JSON.stringify([tagCfg, character?.id]);
    if (rpRuntime.freeformResults?.workspaceId !== workspaceId || rpRuntime.freeformResults?.text !== rawText || rpRuntime.freeformResults?.captureKey !== captureKey) {
        rpRuntime.freeformResults = { workspaceId, text: rawText, captureKey, id: `ff-${Date.now()}-${Math.random().toString(36).slice(2)}`, slots: new Map() };
    }
    const resultContext = rpRuntime.freeformResults;
    const taskCardId = index => `${workspaceId}/${resultContext.id}/${index}`;
    const getFreeformTask = (tasks, index, kind) => tasks.find(task => task.cardId === taskCardId(index) && task.kind === kind);

    root.innerHTML = `
        <div class="qin-rp-shell">
            <header class="qin-rp-dock-wrap">
                <nav class="qin-rp-dock">
                    <button type="button" class="qin-rp-dock-btn" data-rpm="rp">${icon('message', 14)}<span>${tr("返回 RP 剧场", "Return to RP theater")}</span></button>
                    <span class="qin-rp-dock-sep"></span>
                    <button type="button" class="qin-rp-dock-btn is-primary" id="ff_batch_all" ${imageMatches.length === 0 ? 'disabled' : ''}>${icon('play', 13)}<span>${tr("全部入队生图 (", "Queue all images (")}${imageMatches.length} ${tr("镜)", "shots)")}</span></button>
                </nav>
            </header>
            <div style="flex:1;overflow-y:auto;padding:12px 18px;">
                <div class="qin-stack-layout" style="max-width:var(--rp-chat-width, 900px);margin:0 auto;">
                    <section class="qin-panel">
                        <textarea id="ff_input" class="qin-textarea mono" rows="6" placeholder="${tr('粘贴包含', 'Paste a long script containing')} ${escapeHtml(tagCfg.startTag)}...${escapeHtml(tagCfg.endTag)} ${tr('或', 'or')} ${escapeHtml(tagCfg.mediaStartTag)}...${escapeHtml(tagCfg.mediaEndTag)} ${tr('的长篇剧本...', '...')}">${escapeHtml(rawText)}</textarea>
                        <details class="qin-box" id="ff_video_settings" ${rpRuntime.freeformVideoSettingsOpen ? 'open' : ''}>
                            <summary>${tr("分镜视频设置", "Storyboard video settings")}</summary>
                            ${renderRpVideoEngineField()}
                            ${useTela ? renderRpTelaVideoSettings(rp) : ''}
                        </details>
                    </section>
                    <section class="qin-storyboard-grid">
                        ${
                            parsed.length > 0
                                ? parsed
                                      .map(
                                          m => {
                                    const idx = m.index;
                                    const result = resultContext.slots.get(idx);
                                    const task = snap.tasks.find(item => item.cardId === taskCardId(idx));
                                    return `
                                    <article class="qin-panel qin-sb-card">
                                        <div class="qin-sb-card-head">
                                            <span class="qin-badge is-accent">${m.isTailFrame && !m.hasVideo ? tr('尾帧', 'Last frame') : tr('镜号', 'Shot')} #${m.number}</span>
                                            ${m.tailFrameNumber ? `<span class="qin-meta-dim">${tr(`尾帧 #${m.tailFrameNumber}`, tr.format`Last frame #${m.tailFrameNumber}`)}</span>` : ''}
                                            <div class="qin-btn-group">
                                                ${useTela && supportsStoryboardFramePair() && m.sequenceVideoCount > 1 ? `<button type="button" class="qin-btn-xs qin-btn-accent" data-ff-chain="${idx}">${icon('film', 11)} ${tr(`生成整段（${m.sequenceVideoCount} 段）`, tr.format`Generate sequence (${m.sequenceVideoCount})`)}</button>` : ''}
                                                ${m.prompt ? `<button type="button" class="qin-btn-xs qin-btn-accent" data-ff-gen="${idx}">${icon('play', 11)} ${tr("入队生图", "Queue image")}</button>` : ''}
                                                ${useTela && m.videoPrompt ? `<button type="button" class="qin-btn-xs" data-ff-tela="${idx}">${icon('film', 11)} ${tr("Tela 生成视频", "Generate video with Tela")}</button>` : ''}
                                            </div>
                                        </div>
                                        <div data-ff-status="${escapeHtml(taskCardId(idx))}">${renderFreeformTaskStatus(task)}</div>
                                        ${referenceSummary(m.prompt, character, false)}
                                        <pre class="qin-prompt-pre">${escapeHtml(m.prompt || '')}</pre>
                                        ${useTela && m.videoPrompt ? `<pre class="qin-prompt-pre">${escapeHtml(m.videoPrompt)}</pre>` : ''}
                                        ${result?.image ? `<img class="qin-rp-img" src="${escapeHtml(result.image.url)}" alt="${tr("分镜成图", "Storyboard image")}" />${renderMediaTiming(result.image)}` : ''}
                                        ${result?.video ? `<div class="qin-rp-video-bar">
                                            <label class="qin-inline-row" style="gap:6px;"><span class="qin-meta-dim">${tr("视频版本", "Video versions")}</span><select class="qin-select" data-ff-vid-version="${idx}">
                                                ${(result.videos || [result.video]).map((item, index) => `<option value="${escapeHtml(item.id)}" ${item.id === result.video.id ? 'selected' : ''}>${tr("版本", "Version")} ${index + 1}${item.ephemeral ? tr(' · 临时', " · Temporary") : ''}</option>`).join('')}
                                            </select></label>
                                            ${renderMediaTiming(result.video)}
                                            <button type="button" class="qin-btn-xs" data-ff-vid-play="${idx}">${icon('play', 11)} ${tr("播放", "Play")}</button>
                                            <a class="qin-btn-xs" href="${escapeHtml(result.video.url)}" download="${escapeHtml(result.video.filename || 'shot.mp4')}">${tr("下载本镜视频", "Download shot video")}</a>
                                            ${result.video.ephemeral ? `<button type="button" class="qin-btn-xs" data-ff-vid-remove="${idx}">${icon('trash', 11)} ${tr("清理临时版本", "Clear temporary versions")}</button>` : ''}
                                        </div><div data-ff-vid-holder="${idx}"></div>` : ''}
                                    </article>
                                `; },
                                      )
                                      .join('')
                                : `<div class="qin-panel qin-stage-empty" style="grid-column:1/-1;"><p>${tr("粘贴含画面标签的文本即可自动拆镜", "Paste text containing image tags to split it into shots")}</p></div>`
                        }
                    </section>
                </div>
            </div>
        </div>
    `;

    root.querySelector('[data-rpm="rp"]')?.addEventListener('click', () => store.updateConfig(c => (c.rp.mode = 'rp')));
    root.querySelectorAll('[data-edit-refs]').forEach(button => button.addEventListener('click', () => openCharacterEditorModal(character, true)));
    const videoSettings = root.querySelector('#ff_video_settings');
    videoSettings?.addEventListener('toggle', () => { rpRuntime.freeformVideoSettingsOpen = videoSettings.open; });
    bindRpVideoEngineSettings(root, ctx);
    bindRpReferenceSettings(root);
    const setResult = (index, kind, item) => {
        if (rpRuntime.freeformResults !== resultContext || store.auth.user?.userId !== workspaceId) return;
        const slot = resultContext.slots.get(index) || {};
        if (kind === 'video') {
            slot.videos ??= slot.video ? [slot.video] : [];
            if (!slot.videos.some(vid => vid.id === item.id)) slot.videos.push(item);
            if (item.ephemeral) rpRuntime.privateVideoCheckedAt = 0;
        }
        slot[kind] = item;
        resultContext.slots.set(index, slot);
        if (kind === 'video' && item.ephemeral) checkPrivateVideoAvailability();
        if (store.activeView === 'storyboard' && store.config.rp.mode === 'freeform') store.emit('rp');
    };
    const queueFreeformImage = card => {
        const current = getFreeformTask(queueEngine.getSnapshot().tasks, card.index, 'image');
        if (current && activeMediaTask(current)) return current;
        if (!card.prompt) return;
        const options = getRpImageQueueOptions(card.prompt, character);
        if (!options) return;
        return queueEngine.enqueueImage({
            title: tr(`自由分镜 #${card.number}`, tr.format`Freeform shot #${card.number}`), prompt: card.prompt, ...options,
            sourceTag: 'storyboard', cardId: taskCardId(card.index),
            onComplete: item => setResult(card.index, 'image', item),
        })[0];
    };
    const queueFreeformVideo = card => {
        const { index, number, videoPrompt } = card;
        const current = getFreeformTask(queueEngine.getSnapshot().tasks, index, 'video');
        if (current && activeMediaTask(current)) return;
        if (card.mediaGroup != null && !supportsStoryboardFramePair()) return showToast(storyboardFramePairHint(), 'warn');
        const options = getRpTelaQueueOptions(videoPrompt, resultContext.slots.get(index)?.image);
        if (!options) return;
        const useFirst = getRpTelaMode() === 'fl2va' && rp.telaUseStoryboardFrame !== false && Boolean(card.prompt);
        const frames = resolveStoryboardFrames(card, slot => {
            const image = resultContext.slots.get(slot)?.image;
            if (image) return { image };
            const frame = bySlot.get(slot);
            const task = frame && queueFreeformImage(frame);
            return task ? { task } : null;
        }, { useFirst });
        if (!frames) return;
        return queueEngine.enqueueVideo({
            title: tr(`自由分镜视频 #${number}`, tr.format`Freeform video shot #${number}`), prompt: videoPrompt, ...options, ...frames,
            cardId: taskCardId(index),
            onComplete: item => setResult(index, 'video', item),
        });
    };
    const removeFreeformVideo = (slot, id) => {
        slot.videos = (slot.videos || []).filter(item => item.id !== id);
        if (slot.video?.id === id) slot.video = slot.videos.at(-1);
        store.emit('rp');
    };
    root.querySelectorAll('[data-ff-vid-version]').forEach(select => select.addEventListener('change', () => {
        const slot = resultContext.slots.get(Number(select.dataset.ffVidVersion));
        if (!slot) return;
        const video = slot.videos?.find(item => item.id === select.value);
        if (!video) return;
        releaseActiveInlineVideo();
        slot.video = video;
        store.emit('rp');
    }));
    root.querySelectorAll('[data-ff-vid-play]').forEach(button => button.addEventListener('click', async () => {
        const index = Number(button.dataset.ffVidPlay);
        const slot = resultContext.slots.get(index);
        const video = slot?.video;
        const holder = root.querySelector(`[data-ff-vid-holder="${index}"]`);
        if (!video || !holder) return;
        try {
            if (video.ephemeral) {
                const response = await privateVideoRequest(video, 'HEAD');
                if ([404, 410].includes(response.status)) {
                    removeFreeformVideo(slot, video.id);
                    return showToast(tr('该临时视频已自动清理', "Temporary video was automatically cleared"), 'warn');
                }
                if (!response.ok) throw new Error(tr('暂时无法访问该临时视频', "Unable to access this temporary video"));
            }
            if (holder.isConnected && slot.video?.id === video.id) mountSingleActiveVideo(holder, video.url, video.posterUrl || video.thumbnailUrl || video.sourceImageUrl || '', () => holder.replaceChildren());
        } catch (error) { showToast(error.message || tr('视频播放失败', "Video playback failed"), 'error'); }
    }));
    root.querySelectorAll('[data-ff-vid-remove]').forEach(button => button.addEventListener('click', async () => {
        const slot = resultContext.slots.get(Number(button.dataset.ffVidRemove));
        const video = slot?.video;
        if (!video?.ephemeral) return;
        try {
            const response = await privateVideoRequest(video, 'DELETE');
            if (!response.ok && ![404, 410].includes(response.status)) throw new Error(tr('清理临时视频失败', "Failed to clear temporary video"));
            if (store.auth.user?.userId === workspaceId) removeFreeformVideo(slot, video.id);
        } catch (error) { showToast(error.message || tr('清理临时视频失败', "Failed to clear temporary video"), 'error'); }
    }));
    let t = null;
    root.querySelector('#ff_input')?.addEventListener('input', e => {
        store.config.studioDraft.storyboardText = e.target.value;
        store.scheduleSave(false);
        clearTimeout(t);
        t = setTimeout(() => store.emit('rp'), 260);
    });
    root.querySelector('#ff_batch_all')?.addEventListener('click', () => {
        const queued = imageMatches.filter(queueFreeformImage).length;
        if (queued) showToast(tr(`已将 ${queued} 张分镜入队生图`, tr.format`Queued ${queued} shots for image generation`), 'info');
    });
    root.querySelectorAll('[data-ff-gen]').forEach(btn => {
        btn.addEventListener('click', () => {
            const card = bySlot.get(Number(btn.dataset.ffGen));
            if (card && queueFreeformImage(card)) {
                showToast(tr('已加入生图队列', "Added to image queue"), 'info');
            }
        });
    });
    root.querySelectorAll('[data-ff-tela]').forEach(button => button.addEventListener('click', () => {
        const card = bySlot.get(Number(button.dataset.ffTela));
        if (card && queueFreeformVideo(card)) showToast(tr('已将分镜送入 Tela 视频队列', "Storyboard shot added to Tela video queue"), 'info');
    }));
    root.querySelectorAll('[data-ff-chain]').forEach(button => button.addEventListener('click', () => {
        const group = Number(button.dataset.ffChain);
        let queued = 0;
        for (const card of parsed) {
            if (card.mediaGroup === group && card.hasVideo && !card.videoIncomplete && queueFreeformVideo(card)) queued++;
        }
        if (queued) showToast(tr(`已入队 ${queued} 段视频，将复用相邻段的交接帧`, tr.format`Queued ${queued} clips with shared transition frames`), 'info');
    }));
}
