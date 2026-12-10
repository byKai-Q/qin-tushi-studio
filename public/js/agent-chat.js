/**
 * AI 伙伴对话面板（局部精修 / 节点工坊共用）
 * - 会话持久化在服务端 data/users/<uid>/agent/sessions，可切换、续聊、删除
 * - SSE 实时展示思考步数、工具调用、ComfyUI 节点执行进度与产出
 * - 技能包按会话启用，支持导入 / 导出 / 新建 / 编辑
 */

import { t as tr } from './i18n.js';
import { store } from './state.js';
import { studioApi } from './api.js';
import { escapeHtml, downloadTextFile, formatTimeAgo } from './canvas-utils.js';
import { icon } from './icons.js';
import { showToast } from './ui-kit.js';
import { bindModelPicker, renderModelPicker } from './model-picker.js';
import { dismissElement } from './motion.js';
import { formatPromptCacheUsage } from './core/llm-usage.js';
import { handleAgentAction, mountAgentPermissions } from './agent-permissions.js';
import { isLiveAgentTask, mergeAgentTask, renderAgentTaskCards } from './agent-task-cards.js';
import { bindChatMarkdownCopy, preserveChatMarkdownScroll, renderChatMarkdown } from './chat-markdown.js';

export const TOOL_LABELS = {
    get comfy_status() { return tr("查看 ComfyUI 状态", "Check ComfyUI status"); },
    get comfy_search_nodes() { return tr("搜索节点", "Search nodes"); },
    get comfy_node_info() { return tr("查询节点接口", "Inspect node interface"); },
    get comfy_list_models() { return tr("列出模型文件", "List model files"); },
    get comfy_upload_image() { return tr("上传图片到 ComfyUI", "Upload image to ComfyUI"); },
    get comfy_history() { return tr("查看执行历史", "View execution history"); },
    get background_task_status() { return tr('查询后台任务', 'Check background task'); },
    get workflow_get() { return tr("读取工作流", "Read workflow"); },
    get workflow_edit() { return tr("修改工作流", "Edit workflow"); },
    get workflow_set_json() { return tr("替换整个工作流", "Replace workflow"); },
    get workflow_load_template() { return tr("加载技能模板", "Load skill template"); },
    get workflow_validate() { return tr("校验工作流", "Validate workflow"); },
    get workflow_run() { return tr("运行工作流", "Run workflow"); },
    get workflow_save() { return tr("保存到本地工作流库", "Save to local workflow library"); },
    get workflow_library() { return tr("本地工作流库", "Local workflow library"); },
    get view_image() { return tr("查看图片", "View image"); },
    get skill_list() { return tr("列出技能", "List skills"); },
    get skill_get() { return tr("读取技能", "Read skill"); },
    get memory_add() { return tr("写入长期记忆", "Write long-term memory"); },
    get runs_list() { return tr("查看运行记录", "View run history"); },
    get web_search() { return tr('联网搜索', 'Search online'); },
    get web_read() { return tr('读取公开资料', 'Read public docs'); },
};

let skillsCache = null;

export async function loadSkills(force = false) {
    if (skillsCache && !force) return skillsCache;
    const res = await studioApi.agentListSkills();
    skillsCache = res.skills || [];
    return skillsCache;
}

function parseJson(text) {
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

function isTaskReviewReply(message) {
    return message.role === 'assistant' && message.backgroundReviewId && !message.synthetic
        && !message.uiOnly && !message.toolCalls?.length
        && typeof message.content === 'string' && Boolean(message.content.trim());
}

function summarizeArgs(name, args = {}) {
    if (name === 'workflow_edit') return `${tr(`${(args.ops || []).length} 项操作`, tr.format`${(args.ops || []).length} operations`)}${args.note ? ` · ${args.note}` : ''}`;
    if (name === 'comfy_search_nodes' || name === 'web_search') return args.query || '';
    if (name === 'web_read') return args.id || '';
    if (name === 'comfy_node_info') return args.class_type || '';
    if (name === 'comfy_list_models') return args.folder || tr("全部目录", "All directories");
    if (name === 'comfy_upload_image' || name === 'view_image') return args.source || '';
    if (name === 'workflow_load_template') return `${args.skill_id || ''} / ${args.template_id || ''}`;
    if (name === 'workflow_run') return args.note || '';
    if (name === 'workflow_save') return args.name || '';
    if (name === 'memory_add') return String(args.text || '').slice(0, 40);
    return '';
}

function renderResearchLinks(name, data) {
    if (!data || !['web_search', 'web_read'].includes(name)) return '';
    const results = name === 'web_search' ? data.results || [] : [data];
    if (!Array.isArray(results)) return '';
    const links = results.flatMap(item => {
        if (!URL.canParse(item?.url)) return [];
        const url = new URL(item.url);
        if (!['https://github.com', 'https://huggingface.co', 'https://registry.comfy.org'].includes(url.origin) || url.username || url.password) return [];
        return [`<li><a href="${escapeHtml(url.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.title || item.id)}</a></li>`];
    });
    return links.length ? `<ul class="qin-agent-research-links">${links.join('')}</ul>` : '';
}

/**
 * @param {object} opts
 * @param {'edit'|'workshop'} opts.kind
 * @param {string} opts.containerId 面板挂载容器 ID（视图整体重绘后按 ID 重新寻找）
 * @param {() => object} [opts.capture] 发出一轮请求时固定本轮上下文
 * @param {(session: object, text: string, context: object, options: { signal: AbortSignal }) => Promise<{ text?: string, contextText?: string, attachmentIds?: string[], graph?: object }>} [opts.prepare]
 * @param {(graph: object, reason: string) => void} [opts.onGraph]
 * @param {(item: object, context?: object) => void} [opts.onMedia]
 * @param {(issues: Array) => void} [opts.onIssues]
 * @param {(ev: object) => void} [opts.onRunEvent]
 * @param {(item: object) => void} [opts.onOpenMedia]
 * @param {() => string} [opts.getComfyUrl]
 * @param {string} [opts.placeholder]
 * @param {string[]} [opts.quickPrompts]
 */
export function createAgentChat(opts) {
    const modelScope = opts.kind === 'edit' ? 'director' : 'workshop';
    const sessionKey = opts.kind === 'edit' ? 'editSessionId' : 'workshopSessionId';
    const skillKey = opts.kind === 'edit' ? 'editSkillIds' : 'workshopSkillIds';
    const ctl = {
        opts,
        session: null,
        sessions: [],
        loading: false,
        running: false,
        status: '',
        runInfo: null,
        draft: '',
        showSessions: false,
        loadedFor: '',
        showReasoning: false,
        webResearchSaving: false,
    };
    const reasoningBySession = new Map();
    let streamedMessage = null;
    let streamRenderQueued = false;
    let taskTracker = null;
    const submittedTasks = new Map();
    const deliveredTaskMedia = new Set();

    const container = () => document.getElementById(opts.containerId);
    let followingLatest = true;
    let lastLogHeight = 0;
    let lastScrollHeight = 0;
    let logResizeObserver;
    const isNearLatest = log => log.scrollHeight - log.clientHeight - log.scrollTop <= 24;
    const logSizeChanged = log => log.clientHeight !== lastLogHeight || log.scrollHeight !== lastScrollHeight;
    const rememberLogSize = log => {
        lastLogHeight = log.clientHeight;
        lastScrollHeight = log.scrollHeight;
    };
    const updateJumpToLatest = log => {
        log.parentElement.querySelector('[data-agent-act="latest"]').hidden = isNearLatest(log);
    };
    ctl.scrollToLatest = () => {
        const log = container()?.querySelector('.qin-agent-log');
        if (!log) return;
        followingLatest = true;
        log.scrollTop = log.scrollHeight;
        updateJumpToLatest(log);
    };

    function liveText() {
        const run = ctl.runInfo;
        const status = typeof ctl.status === 'function' ? ctl.status() : ctl.status;
        return (status || tr("执行中...", "Running...")) + (run?.title ? ` · ${run.title}` : '') + (run?.max ? ` ${run.value}/${run.max}` : '');
    }
    function refreshLiveText() {
        const label = container()?.querySelector('.qin-agent-live-text');
        if (label) label.textContent = liveText();
    }
    function renderStreamDelta() {
        if (streamRenderQueued) return;
        streamRenderQueued = true;
        requestAnimationFrame(() => {
            streamRenderQueued = false;
            if (!streamedMessage || streamedMessage.sessionId !== ctl.session?.id) return;
            const bubble = container()?.querySelector('[data-agent-stream-text]');
            if (!bubble) return ctl.render();
            // 只刷新正在输出的气泡，保留阅读位置、输入法及已展开的工具详情。
            preserveChatMarkdownScroll(bubble, () => {
                bubble.innerHTML = renderChatMarkdown(streamedMessage.content);
            });
            if (followingLatest) ctl.scrollToLatest();
        });
    }

    function currentTracker(tracker) {
        return tracker && tracker === taskTracker && tracker.root.isConnected &&
            tracker.workspaceId === store.auth.user?.userId && tracker.sessionId === ctl.session?.id;
    }

    function taskCacheKey(task) {
        return JSON.stringify([store.auth.user?.userId, task.session_id, task.action_id]);
    }

    function requestTaskStatus(action) {
        const label = action.label || action.name || tr('后台任务', 'background task');
        const question = tr(
            `请告诉我「${label}」（任务 ${action.action_id}）的当前进度或结果。只查询状态。`,
            tr.format`What is the current progress or result for ${label} (task ${action.action_id})? Check status only.`,
        );
        const box = container()?.querySelector('textarea');
        if (ctl.running || ctl.draft.trim()) {
            ctl.draft = [ctl.draft.trimEnd(), question].filter(Boolean).join('\n');
            if (box) {
                box.value = ctl.draft;
                box.focus();
            }
        } else {
            void ctl.send(question, { statusOnly: true });
        }
    }

    async function openTaskMedia(tracker, id) {
        let item = store.gallery.find(candidate => candidate.id === id);
        if (!item) {
            try {
                const { items } = await studioApi.getGallery({ workspaceId: tracker.workspaceId });
                item = items?.find(candidate => candidate.id === id);
            } catch (error) {
                if (currentTracker(tracker)) showToast(error.message, 'error');
                return;
            }
        }
        if (!currentTracker(tracker)) return;
        if (item) opts.onOpenMedia?.(item);
        else showToast(tr('素材库里已找不到这项成品。', 'This output is no longer in the library.'), 'info');
    }

    async function cancelTask(tracker, action) {
        if (!currentTracker(tracker) || tracker.cancelling.has(action.action_id)) return;
        tracker.cancelling.add(action.action_id);
        renderTasks(tracker);
        try {
            const result = await studioApi.agentCancelAction(action.action_id, tracker.workspaceId);
            if (currentTracker(tracker) && result?.action) acceptTask(tracker, result.action);
        } catch (error) {
            if (currentTracker(tracker)) showToast(error.message, 'error');
        } finally {
            tracker.cancelling.delete(action.action_id);
            if (currentTracker(tracker)) {
                renderTasks(tracker);
                scheduleTaskPoll(tracker, 0);
            }
        }
    }

    function renderTasks(tracker) {
        if (!currentTracker(tracker)) return;
        const tasks = Array.from(tracker.actions.values()).sort((a, b) => b.created_at - a.created_at);
        const lastUserAt = ctl.session?.messages?.findLast(message => message.role === 'user' && !message.synthetic)?.at || 0;
        renderAgentTaskCards(tracker.root, tasks, {
            ask: requestTaskStatus,
            cancel: action => cancelTask(tracker, action),
            openMedia: id => openTaskMedia(tracker, id),
            cancelling: tracker.cancelling,
            lastUserAt,
        });
    }

    function acceptTask(tracker, task, options) {
        if (!task?.background || !task.action_id || task.session_id !== tracker.sessionId) return;
        const current = tracker.actions.get(task.action_id);
        const merged = mergeAgentTask(current, task, options);
        if (merged === current) return;
        tracker.actions.set(task.action_id, merged);
        if (merged.review_status === 'completed' && current?.review_status !== 'completed') tracker.unconfirmedReviews.set(merged.action_id, 3);
        if ((!isLiveAgentTask(merged) || merged.status === 'completed') &&
            (merged.status !== current?.status || merged.review_status !== current?.review_status)) tracker.syncPending = true;
        const key = taskCacheKey(merged);
        for (const item of (merged.status === 'completed' && Array.isArray(merged.media) ? merged.media : [])) {
            if (!item?.id || !/^\/media\//.test(item.url || '')) continue;
            const mediaKey = JSON.stringify([tracker.workspaceId, item.id]);
            if (deliveredTaskMedia.has(mediaKey)) continue;
            deliveredTaskMedia.add(mediaKey);
            if (deliveredTaskMedia.size > 256) deliveredTaskMedia.delete(deliveredTaskMedia.values().next().value);
            if (!store.gallery.some(candidate => candidate.id === item.id)) store.prependGalleryItem(item);
            if (submittedTasks.has(key)) opts.onMedia?.(item, submittedTasks.get(key));
        }
        if (!isLiveAgentTask(merged)) submittedTasks.delete(key);
    }

    async function pollTasks(tracker) {
        if (!currentTracker(tracker) || tracker.polling) return;
        tracker.polling = true;
        let retry = 0;
        const beforePoll = new Map(tracker.actions);
        try {
            const options = { workspaceId: tracker.workspaceId, signal: AbortSignal.any([tracker.abort.signal, AbortSignal.timeout(5500)]) };
            const snapshot = await studioApi.agentSessionActions(tracker.sessionId, options);
            if (!currentTracker(tracker)) return;
            for (const action of snapshot?.actions || []) {
                acceptTask(tracker, action, { snapshot: tracker.actions.get(action.action_id) !== beforePoll.get(action.action_id) });
            }
            if (tracker.wasServerRunning && !snapshot.running) tracker.syncPending = true;
            tracker.wasServerRunning = Boolean(snapshot.running);
            tracker.reviewing = Boolean(snapshot.reviewing);
            renderTasks(tracker);
            if (activeTurn?.sessionId === tracker.sessionId && !activeTurn.started) refreshLiveText();
            if (tracker.syncPending && !snapshot.running && !ctl.running && !ctl.loading && !ctl.webResearchSaving) {
                const session = ctl.session;
                const runningTurn = lastTurn;
                const refreshed = await studioApi.agentGetSession(tracker.sessionId, options);
                if (!currentTracker(tracker) || ctl.running || ctl.session !== session || lastTurn !== runningTurn) return;
                if (refreshed?.session && !refreshed.running) {
                    const previousLast = session.messages?.at(-1)?.id;
                    ctl.session = refreshed.session;
                    for (const [id, attempts] of tracker.unconfirmedReviews) {
                        const replyId = tracker.actions.get(id)?.review_reply_id;
                        const confirmed = ctl.session.messages?.some(message =>
                            message.backgroundReviewId === id && isTaskReviewReply(message) && (!replyId || message.id === replyId));
                        if (confirmed || attempts <= 1) tracker.unconfirmedReviews.delete(id);
                        else tracker.unconfirmedReviews.set(id, attempts - 1);
                    }
                    tracker.syncPending = tracker.unconfirmedReviews.size > 0;
                    if (previousLast !== ctl.session.messages?.at(-1)?.id) ctl.render();
                }
            }
        } catch (error) {
            if ([401, 403, 404].includes(error.status)) tracker.stopped = true;
            else retry = 4500;
        } finally {
            tracker.polling = false;
            if (currentTracker(tracker)) {
                const busy = tracker.wasServerRunning || tracker.reviewing || tracker.syncPending || [...tracker.actions.values()].some(isLiveAgentTask);
                scheduleTaskPoll(tracker, retry || (busy ? 1100 : 6500));
            }
        }
    }

    function scheduleTaskPoll(tracker, delay) {
        if (!currentTracker(tracker) || tracker.stopped || tracker.polling) return;
        clearTimeout(tracker.timer);
        tracker.timer = setTimeout(() => void pollTasks(tracker), delay);
    }

    function attachTasks(root) {
        const workspaceId = store.auth.user?.userId;
        const sessionId = ctl.session?.id;
        if (taskTracker?.root === root && taskTracker.workspaceId === workspaceId && taskTracker.sessionId === sessionId) return renderTasks(taskTracker);
        if (taskTracker) {
            clearTimeout(taskTracker.timer);
            taskTracker.abort.abort();
            taskTracker = null;
        }
        root.hidden = true;
        root.querySelector('[data-agent-task-list]').replaceChildren();
        root.querySelector('[data-agent-task-archive-list]').replaceChildren();
        root.querySelector('[data-agent-task-archive]').open = false;
        if (!workspaceId || !sessionId) return;
        taskTracker = { root, workspaceId, sessionId, actions: new Map(), unconfirmedReviews: new Map(), cancelling: new Set(), abort: new AbortController() };
        scheduleTaskPoll(taskTracker, 0);
    }

    ctl.ensureLoaded = async () => {
        const uid = store.auth.user?.userId || '';
        if (ctl.loadedFor === uid || ctl.loading) return;
        ctl.loading = true;
        ctl.showReasoning = false;
        reasoningBySession.clear();
        streamedMessage = null;
        ctl.session = null;
        ctl.sessions = [];
        try {
            await loadSkills().catch(() => []);
            const sid = store.config.agent?.[sessionKey];
            if (sid) {
                const res = await studioApi.agentGetSession(sid).catch(() => null);
                if (res?.session) ctl.session = res.session;
            }
            ctl.loadedFor = uid;
        } finally {
            ctl.loading = false;
            ctl.render({ jumpToLatest: true });
        }
    };

    ctl.refreshSessions = async () => {
        const res = await studioApi.agentListSessions(opts.kind).catch(() => ({ sessions: [] }));
        ctl.sessions = res.sessions || [];
        ctl.render();
    };

    ctl.newSession = async ({ webResearchEnabled = false } = {}) => {
        const res = await studioApi.agentCreateSession({ kind: opts.kind, skillIds: store.config.agent?.[skillKey] || [], webResearchEnabled });
        ctl.session = res.session;
        store.updateConfig(c => (c.agent[sessionKey] = res.session.id), { topic: 'agent_silent' });
        ctl.opts.onSessionChange?.(ctl.session);
        ctl.render({ jumpToLatest: true });
        return ctl.session;
    };

    ctl.ensureSession = async () => {
        if (ctl.session) return ctl.session;
        return ctl.newSession();
    };

    ctl.setWebResearch = async enabled => {
        if (ctl.loading || ctl.running || ctl.webResearchSaving) return;
        ctl.webResearchSaving = true;
        const selected = ctl.session;
        ctl.render();
        try {
            if (!selected) await ctl.newSession({ webResearchEnabled: enabled });
            else {
                const { session } = await studioApi.agentPatchSession(selected.id, { webResearchEnabled: enabled });
                if (ctl.session?.id === selected.id) ctl.session.webResearchEnabled = session.webResearchEnabled;
            }
        } catch (error) {
            showToast(error.message, 'error');
        } finally {
            ctl.webResearchSaving = false;
            ctl.render();
        }
    };

    ctl.openSession = async id => {
        const res = await studioApi.agentGetSession(id);
        ctl.session = res.session;
        ctl.showSessions = false;
        store.updateConfig(c => (c.agent[sessionKey] = id), { topic: 'agent_silent' });
        ctl.opts.onSessionChange?.(ctl.session);
        ctl.render({ jumpToLatest: true });
    };

    ctl.deleteSession = async id => {
        if (!confirm(tr("删除这个会话及其附件？（已生成到素材库的作品不会被删除）", "Delete this session and its attachments? Generated works in the gallery will be kept."))) return;
        await studioApi.agentDeleteSession(id);
        reasoningBySession.delete(id);
        if (ctl.session?.id === id) {
            ctl.session = null;
            store.updateConfig(c => (c.agent[sessionKey] = ''), { topic: 'agent_silent' });
        }
        await ctl.refreshSessions();
    };

    ctl.setSkills = async ids => {
        store.updateConfig(c => (c.agent[skillKey] = ids), { topic: 'agent_silent' });
        if (ctl.session) {
            ctl.session.skillIds = ids;
            ctl.session.skillSelectionExplicit = true;
            await studioApi.agentPatchSession(ctl.session.id, { skillIds: ids }).catch(() => {});
        }
        ctl.render();
    };

    let activeTurn = null;
    let lastTurn = null;
    ctl.stop = async () => {
        const turn = activeTurn;
        if (turn?.started && turn.workspaceId === store.auth.user?.userId) {
            const result = await studioApi.agentStopSession(turn.sessionId).catch(() => null);
            if (result?.stopped) return;
        }
        turn?.abort.abort();
    };

    ctl.send = async (rawText, { statusOnly = false } = {}) => {
        const queryOnly = statusOnly;
        const submittedDraft = ctl.draft;
        const text = String(rawText ?? ctl.draft).trim();
        if (ctl.running || ctl.webResearchSaving) return;
        const workspaceId = store.auth.user?.userId;
        const profile = store.getLlmProfileFor(modelScope);
        if (!profile?.model) {
            showToast(tr("请先在「连接 → AI 大语言模型 API」中配置模型", "Configure a model in Connections → LLM API first"), 'warn', 4500);
            return;
        }
        const turn = { workspaceId, sessionId: null, sent: false, abort: new AbortController() };
        lastTurn = activeTurn = turn;
        const { signal } = turn.abort;
        let accepted = false;
        let clearedDraft = false;
        let finalText;
        let previousUserId;
        ctl.running = true;
        ctl.status = () => tr("准备上下文...", "Preparing context...");
        ctl.runInfo = null;
        ctl.render();
        try {
            let context;
            if (!statusOnly) {
                try {
                    context = opts.capture?.();
                } catch (error) {
                    if (opts.kind !== 'edit' || !text || !taskTracker?.actions.size || !currentTracker(taskTracker)) throw error;
                    // 已恢复的精修会话允许继续追问，即使原画布已不在当前页面。
                    statusOnly = true;
                }
            }
            const session = await ctl.ensureSession();
            if (workspaceId !== store.auth.user?.userId) return;
            signal.throwIfAborted();
            turn.sessionId = session.id;
            previousUserId = (session.messages || []).findLast(m => m.role === 'user' && !m.synthetic)?.id;
            const prep = statusOnly ? {} : (await opts.prepare?.(session, text, context, { signal })) || {};
            await store.flushConfigSave();
            if (workspaceId !== store.auth.user?.userId) return;
            signal.throwIfAborted();
            finalText = text || prep.defaultText || '';
            if (!finalText && !prep.contextText) return;
            if (ctl.draft === submittedDraft && submittedDraft.trim() === text) {
                clearedDraft = true;
                ctl.draft = '';
                const draftBox = container()?.querySelector('textarea');
                if (draftBox) draftBox.value = '';
            }
            ctl.status = () => taskTracker?.sessionId === turn.sessionId && taskTracker.reviewing
                ? tr('消息已提交，等待本次验收结束…', 'Message submitted. Waiting for the current review…')
                : tr("发送中...", "Sending...");
            ctl.render({ jumpToLatest: true });
            turn.sent = true;
            await studioApi.agentChat(
                session.id,
                {
                    text: finalText,
                    contextText: prep.contextText || '',
                    attachmentIds: prep.attachmentIds || [],
                    graph: prep.graph,
                    comfyUrl: statusOnly ? session.comfyUrl || store.getAgentComfyUrl() : opts.getComfyUrl?.() || store.getAgentComfyUrl(),
                    profileId: profile.id,
                    model: profile.model,
                    showReasoning: ctl.showReasoning,
                    ...(queryOnly ? { statusOnly: true } : {}),
                },
                {
                    signal,
                    onEvent: ev => {
                        turn.started = true;
                        if (ev.type === 'message' && ev.message.role === 'user' && !ev.message.synthetic) accepted = true;
                        if (workspaceId !== store.auth.user?.userId) return;
                        if (ev.type === 'action' && ev.action?.background && ev.action.session_id === session.id && isLiveAgentTask(ev.action)) {
                            const key = taskCacheKey(ev.action);
                            if (!submittedTasks.has(key)) {
                                submittedTasks.set(key, context);
                                if (submittedTasks.size > 128) submittedTasks.delete(submittedTasks.keys().next().value);
                            }
                        }
                        if (ctl.session?.id === session.id || ev.type === 'media') ctl.handleEvent(ev, context);
                    },
                },
            );
        } catch (err) {
            if (workspaceId !== store.auth.user?.userId) return;
            streamedMessage = null;
            if (err?.name !== 'AbortError') showToast(err?.message || tr("AI 请求失败", "AI request failed"), 'error', 5000);
            if (turn.sent) {
                ctl.status = () => tr('正在从工作室同步会话…', 'Recovering the session from the studio…');
                ctl.render();
                const syncSession = () => studioApi.agentGetSession(turn.sessionId, { signal: AbortSignal.timeout(4000) }).catch(() => null);
                let result = await syncSession();
                while (result?.session && workspaceId === store.auth.user?.userId) {
                    const lastUser = (result.session.messages || []).findLast(m => m.role === 'user' && !m.synthetic);
                    if (err?.status !== 409 && lastUser?.id !== previousUserId && lastUser?.content === finalText) accepted = true;
                    if (ctl.session?.id === turn.sessionId) ctl.session = result.session;
                    if (!result.running || signal.aborted) break;
                    ctl.render();
                    await new Promise(resolve => setTimeout(resolve, 1250));
                    if (signal.aborted || workspaceId !== store.auth.user?.userId) break;
                    result = await syncSession();
                }
            }
            if (!accepted && clearedDraft && !ctl.draft && workspaceId === store.auth.user?.userId) {
                ctl.draft = submittedDraft;
                const draftBox = container()?.querySelector('textarea');
                if (draftBox) draftBox.value = submittedDraft;
            }
        } finally {
            ctl.running = false;
            ctl.status = '';
            ctl.runInfo = null;
            streamedMessage = null;
            activeTurn = null;
            ctl.render();
            scheduleTaskPoll(taskTracker, 0);
        }
    };

    ctl.handleEvent = (ev, context) => {
        const s = ctl.session;
        switch (ev.type) {
            case 'action': {
                handleAgentAction(ev.action);
                if (ev.action?.background && currentTracker(taskTracker)) {
                    acceptTask(taskTracker, ev.action);
                    renderTasks(taskTracker);
                    scheduleTaskPoll(taskTracker, 0);
                    return;
                }
                const { label, progress } = ev.action || {};
                if (progress?.type !== 'comfy_admin_progress') return;
                ctl.status = () => {
                    const received = progress.received_bytes;
                    const percent = progress.total_bytes && Number.isFinite(received) ? Math.min(100, Math.round(received * 100 / progress.total_bytes)) : null;
                    return [label, percent === null ? '' : `${percent}%`].filter(Boolean).join(' · ');
                };
                return refreshLiveText();
            }
            case 'message_delta':
                if (!s || !ev.messageId || typeof ev.delta !== 'string' || !ev.delta) return;
                if (streamedMessage?.id !== ev.messageId) {
                    streamedMessage = { id: ev.messageId, sessionId: s.id, role: 'assistant', content: '' };
                    ctl.status = () => tr('正在回复…', 'Writing reply…');
                    refreshLiveText();
                }
                streamedMessage.content += ev.delta;
                return renderStreamDelta();
            case 'message_delta_clear':
                if (streamedMessage?.id !== ev.messageId) return;
                streamedMessage = null;
                break;
            case 'message':
                if (streamedMessage?.id === ev.message.id) streamedMessage = null;
                if (s && !ev.message.synthetic) {
                    s.messages = [...(s.messages || []), ev.message];
                    if (ctl.showReasoning && ev.reasoning && ev.message.role === 'assistant') {
                        if (!reasoningBySession.has(s.id)) reasoningBySession.set(s.id, new Map());
                        reasoningBySession.get(s.id).set(ev.message.id, ev.reasoning);
                    }
                }
                break;
            case 'thinking':
                ctl.status = () => tr(`思考中 · 第 ${ev.step} 步`, tr.format`Thinking · Step ${ev.step}`);
                return refreshLiveText();
            case 'retry':
                ctl.status = () => tr(`上游暂时断开 · 第 ${ev.step} 步重试 ${ev.attempt}/${ev.maxRetries}`, tr.format`Upstream interrupted · Step ${ev.step}, retry ${ev.attempt}/${ev.maxRetries}`);
                return refreshLiveText();
            case 'tool_start':
                ctl.status = () => {
                    const summary = summarizeArgs(ev.name, ev.args);
                    return `${TOOL_LABELS[ev.name] || ev.name}${summary ? tr(`：${summary}`, tr.format`: ${summary}`) : ''}`;
                };
                return refreshLiveText();
            case 'graph':
                opts.onGraph?.(ev.graph, ev.reason);
                if (s) s.graph = ev.graph;
                return;
            case 'issues':
                opts.onIssues?.(ev.issues);
                return;
            case 'run':
                if (ev.phase === 'progress') {
                    if (ev.kind === 'node' && ev.node) ctl.runInfo = { ...(ctl.runInfo || {}), node: ev.node, title: ev.title || ctl.runInfo?.title };
                    if (ev.max) ctl.runInfo = { ...(ctl.runInfo || {}), value: ev.value, max: ev.max };
                    if (ev.text) ctl.status = ev.text;
                } else if (ev.phase === 'start') {
                    ctl.status = () => tr("ComfyUI 执行中...", "ComfyUI is running...");
                    ctl.runInfo = {};
                } else {
                    ctl.runInfo = null;
                }
                opts.onRunEvent?.(ev);
                return refreshLiveText();
            case 'media':
                if (!ev.item) break;
                if (!store.gallery.some(candidate => candidate.id === ev.item.id)) store.prependGalleryItem(ev.item);
                opts.onMedia?.(ev.item, context);
                break;
            case 'memory':
                showToast(tr(`AI 记住了：${ev.item?.text?.slice(0, 40) || ''}`, tr.format`AI remembered: ${ev.item?.text?.slice(0, 40) || ''}`), 'info');
                break;
            case 'workflow_saved':
                showToast(tr(`已保存到本地工作流库：${ev.workflow?.name}`, tr.format`Saved to local workflow library: ${ev.workflow?.name}`), 'success');
                break;
            case 'done':
                streamedMessage = null;
                if (ev.session) ctl.session = ev.session;
                break;
            case 'error':
                streamedMessage = null;
                if (!ev.aborted) showToast(ev.error || tr("AI 执行出错", "AI execution failed"), 'error', 6000);
                if (ev.session) ctl.session = ev.session;
                else if (s) s.messages = [...(s.messages || []), { id: `err_${Date.now()}`, role: 'assistant', content: ev.aborted ? tr("（已手动停止）", "(Stopped manually)") : tr(`出错了：${ev.error}`, tr.format`Error: ${ev.error}`), isError: !ev.aborted, toolCalls: [] }];
                break;
            default:
                break;
        }
        ctl.render();
    };

    // ------------------------------------------------------------------ 渲染
    const renderMessages = () => {
        const s = ctl.session;
        const msgs = (s?.messages || []).filter(m => !m.synthetic && m.role !== 'tool');
        if (streamedMessage && streamedMessage.sessionId === s?.id) msgs.push(streamedMessage);
        const toolMap = new Map((s?.messages || []).filter(m => m.role === 'tool').map(m => [m.toolCallId, m]));
        const taskReplies = new Map(msgs.filter(isTaskReviewReply).map(m => [m.backgroundReviewId, m.id]));
        if (!msgs.length) {
            const tips = opts.quickPrompts || [];
            return `<div class="qin-agent-empty">
                <div class="qin-agent-empty-orb">${icon('bot', 18)}</div>
                <strong>${opts.kind === 'edit' ? tr("AI 精修伙伴", "AI Retouch Partner") : tr("AI 工作流伙伴", "AI Workflow Partner")}</strong>
                <span>${escapeHtml(opts.emptyText || tr("直接说出你的需求，我会调用 ComfyUI 工具完成。", "Describe what you need and I will use ComfyUI tools to complete it."))}</span>
                ${tips.length ? `<div class="qin-agent-quick">${tips.map(t => `<button type="button" class="qin-btn-xs" data-agent-quick="${escapeHtml(t)}">${escapeHtml(t)}</button>`).join('')}</div>` : ''}
            </div>`;
        }
        return msgs
            .map(m => {
                if (m.role === 'user') {
                    const atts = (m.attachmentIds || []).map(id => (s.attachments || []).find(a => a.id === id)).filter(Boolean);
                    return `<div class="qin-agent-msg is-user" data-agent-message="${escapeHtml(m.id)}">
                        <div class="qin-agent-bubble qin-chat-markdown">${renderChatMarkdown(m.content)}</div>
                        ${atts.length ? `<div class="qin-agent-atts">${atts.map(a => `<img src="${escapeHtml(a.url)}" title="${escapeHtml(a.kind)} · ${escapeHtml(a.label || '')}" loading="lazy" />`).join('')}</div>` : ''}
                    </div>`;
                }
                const tools = (m.toolCalls || [])
                    .map(tc => {
                        const res = toolMap.get(tc.id);
                        const parsed = res ? parseJson(res.content) : null;
                        const state = !res ? 'is-pending' : res.ok === false ? 'is-fail' : 'is-ok';
                        const outputs = tc.name === 'workflow_run' && parsed?.outputs ? parsed.outputs : [];
                        const thumbs = outputs
                            .map(o => store.gallery.find(g => g.id === o.gallery_id))
                            .filter(Boolean)
                            .map(g =>
                                g.mediaType === 'video'
                                    ? `<button type="button" class="qin-agent-thumb" data-agent-media="${escapeHtml(g.id)}"><video src="${escapeHtml(g.url)}" muted></video></button>`
                                    : `<button type="button" class="qin-agent-thumb" data-agent-media="${escapeHtml(g.id)}"><img src="${escapeHtml(g.url)}" loading="lazy" /></button>`,
                            )
                            .join('');
                        const errText = parsed?.error ? `<div class="qin-agent-tool-err">${escapeHtml(String(parsed.error).slice(0, 400))}</div>` : '';
                        return `<details class="qin-agent-tool ${state}" data-tc="${escapeHtml(tc.id || '')}">
                            <summary>
                                <span class="qin-agent-tool-dot"></span>
                                <span class="qin-agent-tool-name">${escapeHtml(TOOL_LABELS[tc.name] || tc.name)}</span>
                                <span class="qin-agent-tool-arg">${escapeHtml(summarizeArgs(tc.name, tc.args))}</span>
                            </summary>
                            ${errText}
                            ${renderResearchLinks(tc.name, parsed)}
                            <pre class="qin-md-pre">${escapeHtml(JSON.stringify(tc.args || {}, null, 1).slice(0, 2400))}</pre>
                            ${res ? `<pre class="qin-md-pre is-result">${escapeHtml(String(res.content || '').slice(0, 3000))}</pre>` : ''}
                        </details>${thumbs ? `<div class="qin-agent-thumbs">${thumbs}</div>` : ''}`;
                    })
                    .join('');
                const reasoning = ctl.showReasoning && reasoningBySession.get(s.id)?.get(m.id);
                const cacheUsage = Object.hasOwn(m, 'usage') ? formatPromptCacheUsage(m.usage) : '';
                const requestUsage = Object.hasOwn(m, 'requestUsage') ? formatPromptCacheUsage(m.requestUsage, { showInput: true }) : '';
                const requestRoute = m.requestInfo?.api || '';
                const requestId = m.requestInfo?.requestId || '';
                const taskResult = taskReplies.get(m.backgroundReviewId) === m.id;
                return `<div class="qin-agent-msg is-ai ${m.isError ? 'is-error' : ''}" data-agent-message="${escapeHtml(m.id)}">
                    ${taskResult ? `<span class="qin-meta-dim">${tr('后台任务回报', 'Background task report')}</span>` : ''}
                    ${reasoning ? `<details class="qin-agent-tool" data-tc="reasoning:${escapeHtml(m.id)}"><summary>${tr("模型返回的思考摘要", "Model reasoning summary")}</summary><pre class="qin-md-pre">${escapeHtml(reasoning)}</pre></details>` : ''}
                    ${m.content ? `<div class="qin-agent-bubble qin-chat-markdown"${m === streamedMessage ? ' data-agent-stream-text' : ''}>${renderChatMarkdown(m.content)}</div>` : ''}
                    ${taskResult ? `<div data-agent-review-result="${escapeHtml(m.backgroundReviewId)}" data-agent-review-message="${escapeHtml(m.id)}" hidden></div>` : ''}
                    ${tools ? `<div class="qin-agent-tools">${tools}</div>` : ''}
                    ${cacheUsage ? `<span class="qin-meta-dim">${escapeHtml(cacheUsage)}</span>` : ''}
                    ${requestUsage ? `<details class="qin-agent-tool" data-tc="usage:${escapeHtml(m.id)}">
                        <summary>${tr('本次模型请求', 'Model request')}${requestRoute ? ' · ' + escapeHtml(requestRoute) : ''}</summary>
                        <div class="qin-meta-dim">${escapeHtml(requestUsage)}</div>
                        ${requestId ? `<div class="qin-meta-dim">${tr('请求 ID', 'Request ID')} <code>${escapeHtml(requestId)}</code></div>` : ''}
                    </details>` : ''}
                </div>`;
            })
            .join('');
    };

    ctl.render = ({ jumpToLatest = false } = {}) => {
        const el = container();
        if (!el) return;
        const prevLog = el.querySelector('.qin-agent-log');
        const prevMessages = prevLog?.firstElementChild;
        const followLatest = jumpToLatest || !prevLog || isNearLatest(prevLog) ||
            (followingLatest && logSizeChanged(prevLog));
        const previousTop = prevLog?.scrollTop || 0;
        const logTop = !followLatest && prevLog.getBoundingClientRect().top;
        // 工具详情可能在可见楼层上方展开，用楼层定位可以维持正在阅读的位置。
        const anchor = !followLatest && Array.from(prevMessages.children).find(row =>
            row.dataset.agentMessage && row.getBoundingClientRect().bottom > logTop,
        );
        const anchorOffset = anchor && anchor.getBoundingClientRect().top - logTop;
        const enabledIds = ctl.session?.skillSelectionExplicit || ctl.session?.skillIds?.length ? ctl.session.skillIds || [] : store.config.agent?.[skillKey] || [];
        const skills = (skillsCache || []).filter(sk => enabledIds.includes(sk.id));
        // 已挂载的输入框始终留在文档中，浏览器才能继续处理输入法候选词。
        const oldTa = el.querySelector('textarea');
        const openTools = new Set([...el.querySelectorAll('details.qin-agent-tool[open]')].map(d => d.dataset.tc));
        const template = document.createElement('template');
        template.innerHTML = `
            <div class="qin-agent-panel">
                <div class="qin-agent-heading">
                    <div class="qin-agent-head">
                        <button type="button" class="qin-agent-title" data-agent-act="sessions" title="${tr("会话历史", "Session history")}">
                            ${icon('message', 13)}
                            <span>${escapeHtml(ctl.session?.title || tr("新会话", "New session"))}</span>
                            ${icon(ctl.showSessions ? 'chevronUp' : 'chevronDown', 12)}
                        </button>
                        <div class="qin-btn-group">
                            <button type="button" class="qin-btn-xs qin-agent-permission-trigger" data-agent-permission-open title="${tr('AI 操作权限', 'AI action permissions')}">${tr('权限', 'Permissions')}</button>
                            <button type="button" class="qin-icon-btn is-sm" data-agent-act="new" title="${tr("新建会话", "New session")}">${icon('plus', 13)}</button>
                            <button type="button" class="qin-icon-btn is-sm" data-agent-act="skills" title="${tr("技能包", "Skill packs")}">${icon('package', 13)}</button>
                        </div>
                    </div>
                    ${
                        ctl.showSessions
                            ? `<div class="qin-agent-sessions">
                                ${ctl.sessions.length ? '' : `<div class="qin-meta-dim" style="padding:8px;">${tr("暂无历史会话", "No previous sessions")}</div>`}
                                ${ctl.sessions
                                    .map(
                                        x => `<div class="qin-agent-sess ${x.id === ctl.session?.id ? 'is-active' : ''}" data-agent-open="${escapeHtml(x.id)}">
                                            <div><strong>${escapeHtml(x.title || tr("未命名", "Untitled"))}</strong><span class="qin-meta-dim">${tr(`${x.messageCount} 条`, tr.format`${x.messageCount} messages`)} · ${escapeHtml(formatTimeAgo(x.updatedAt))}</span></div>
                                            <button type="button" class="qin-icon-btn is-sm" data-agent-del="${escapeHtml(x.id)}" title="${tr("删除", "Delete")}">${icon('trash', 12)}</button>
                                        </div>`,
                                    )
                                    .join('')}
                            </div>`
                            : ''
                    }
                    <div class="qin-agent-skillbar">
                        ${skills.map(sk => `<span class="qin-agent-skill-chip" title="${escapeHtml(sk.description || '')}">${escapeHtml(sk.name)}</span>`).join('') || `<span class="qin-meta-dim">${tr("未启用技能", "No skills enabled")}</span>`}
                    </div>
                </div>
                <div class="qin-agent-transcript">
                    <div class="qin-agent-log" tabindex="0" role="region" aria-label="${tr('聊天记录', 'Chat history')}">
                        <div class="qin-agent-log-messages">${ctl.loading ? `<div class="qin-skeleton-lines" role="status" aria-label="${tr("正在加载会话", "Loading session")}"><span></span><span></span><span></span></div>` : renderMessages()}</div>
                        <section class="qin-agent-task-section" data-agent-tasks hidden>
                            <h3>${tr('后台任务', 'Background tasks')}</h3>
                            <div data-agent-task-list></div>
                            <details class="qin-agent-task-archive" data-agent-task-archive hidden>
                                <summary></summary>
                                <div data-agent-task-archive-list></div>
                            </details>
                            <span class="qin-agent-task-announcement" data-agent-task-announcement role="status"></span>
                        </section>
                    </div>
                    <button type="button" class="qin-btn-xs qin-agent-jump-latest" data-agent-act="latest" hidden>${icon('chevronDown', 14)} ${tr('回到最新', 'Jump to latest')}</button>
                </div>
                <div class="qin-agent-status">
                    ${
                        ctl.running
                            ? `<div class="qin-agent-live">
                                <span class="qin-agent-spinner"></span>
                                <span class="qin-agent-live-text qin-shimmer-text">${escapeHtml(liveText())}</span>
                                <button type="button" class="qin-btn-xs is-danger" data-agent-act="stop">${icon('square', 11)} ${tr("停止", "Stop")}</button>
                            </div>`
                            : ''
                    }
                </div>
                <div class="qin-agent-input">
                    <div class="qin-agent-chat-options">
                        <label class="qin-inline-row" title="${tr("仅显示服务商提供的摘要，刷新后清除。", "Shows provider-supplied summaries only, cleared on refresh.")}">
                            <input type="checkbox" data-agent-reasoning ${ctl.showReasoning ? 'checked' : ''} ${ctl.running ? 'disabled' : ''}><span>${tr("显示 API 思考摘要", "Show API reasoning summary")}</span>
                        </label>
                        <label class="qin-inline-row" title="${tr('仅对当前会话开启。发送公开关键词到 Comfy Registry、GitHub 和 Hugging Face。', 'Enable for this session only. Sends public keywords to Comfy Registry, GitHub and Hugging Face.')}">
                            <input type="checkbox" data-agent-research ${ctl.session?.webResearchEnabled ? 'checked' : ''} ${ctl.running || ctl.loading || ctl.webResearchSaving ? 'disabled' : ''}>${icon('globe', 13)}<span>${tr('联网查资料', 'Search online')}</span>
                        </label>
                    </div>
                    <textarea class="qin-textarea" id="${opts.containerId}_input" rows="3" placeholder="${escapeHtml(opts.placeholder || tr("说说你想怎么做…（Enter 发送，Shift+Enter 换行）", "Describe what you want to do… (Enter to send, Shift+Enter for a new line)"))}">${escapeHtml(ctl.draft)}</textarea>
                    <div class="qin-agent-input-bar">
                        ${renderModelPicker(modelScope, { disabled: ctl.running })}
                        <button type="button" class="qin-btn qin-btn-primary" data-agent-act="send" ${ctl.running || ctl.webResearchSaving ? 'disabled' : ''}>${icon('send', 13)} ${tr("发送", "Send")}</button>
                    </div>
                </div>
            </div>`;

        if (oldTa) {
            const input = oldTa.closest('.qin-agent-input');
            const panel = input.parentElement;
            const nextPanel = template.content.firstElementChild;
            const nextInput = nextPanel.querySelector('.qin-agent-input');
            // 保留触摸滚动容器与输入法所在的 textarea，更新周围的控件。
            for (const selector of ['.qin-agent-heading', '.qin-agent-status', '[data-agent-act="latest"]']) {
                panel.querySelector(selector).replaceWith(nextPanel.querySelector(selector));
            }
            const nextLog = nextPanel.querySelector('.qin-agent-log');
            prevLog.setAttribute('aria-label', nextLog.getAttribute('aria-label'));
            const nextMessages = nextLog.firstElementChild;
            const previousResults = new Map(Array.from(prevMessages.querySelectorAll('[data-agent-review-message]'),
                target => [target.dataset.agentReviewMessage, target]));
            for (const target of nextMessages.querySelectorAll('[data-agent-review-message]')) {
                const previous = previousResults.get(target.dataset.agentReviewMessage);
                if (previous) target.replaceWith(previous);
            }
            prevMessages.replaceChildren(...nextMessages.childNodes);
            input.querySelector('.qin-agent-input-bar').replaceWith(nextInput.querySelector('.qin-agent-input-bar'));
            input.querySelector('.qin-agent-chat-options').replaceWith(nextInput.querySelector('.qin-agent-chat-options'));
            oldTa.placeholder = nextInput.querySelector('textarea').placeholder;
        } else {
            el.replaceChildren(template.content);
        }

        const log = el.querySelector('.qin-agent-log');
        const messages = log.firstElementChild;
        const taskSection = log.querySelector('[data-agent-tasks]');
        taskSection.querySelector('h3').textContent = tr('后台任务', 'Background tasks');
        attachTasks(taskSection);
        mountAgentPermissions(el, opts.getComfyUrl?.() || store.getAgentComfyUrl());
        if (openTools.size) el.querySelectorAll('details.qin-agent-tool').forEach(d => openTools.has(d.dataset.tc) && (d.open = true));
        if (followLatest) ctl.scrollToLatest();
        else {
            followingLatest = false;
            const nextAnchor = anchor && Array.from(messages.children).find(row => row.dataset.agentMessage === anchor.dataset.agentMessage);
            log.scrollTop = nextAnchor
                ? log.scrollTop + nextAnchor.getBoundingClientRect().top - log.getBoundingClientRect().top - anchorOffset
                : previousTop;
            updateJumpToLatest(log);
        }
        rememberLogSize(log);
        if (!prevLog) {
            bindChatMarkdownCopy(log);
            log.addEventListener('scroll', () => {
                if (!logSizeChanged(log)) followingLatest = isNearLatest(log);
                updateJumpToLatest(log);
            }, { passive: true });
            logResizeObserver?.disconnect();
            if (typeof ResizeObserver === 'function') {
                const observer = new ResizeObserver(() => {
                    if (!log.isConnected) return observer.disconnect();
                    rememberLogSize(log);
                    if (followingLatest) ctl.scrollToLatest();
                    else updateJumpToLatest(log);
                });
                logResizeObserver = observer;
                observer.observe(log);
                // 图片加载和工具详情展开可以改变内容高度，而滚动区自身不变。
                observer.observe(messages);
                observer.observe(taskSection);
            }
        }
        el.querySelector('[data-agent-act="latest"]').addEventListener('click', event => {
            if (event.detail === 0) log.focus({ preventScroll: true });
            ctl.scrollToLatest();
        });
        const ta = el.querySelector('textarea');
        if (!oldTa) ta?.addEventListener('input', () => (ctl.draft = ta.value));
        if (!oldTa) ta?.addEventListener('keydown', e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                e.preventDefault();
                ctl.send(ta.value);
            }
        });
        el.querySelector('[data-agent-act="send"]')?.addEventListener('click', () => ctl.send(ta?.value || ''));
        el.querySelector('[data-agent-reasoning]')?.addEventListener('change', e => {
            ctl.showReasoning = e.target.checked;
            ctl.render();
        });
        el.querySelector('[data-agent-research]')?.addEventListener('change', e => ctl.setWebResearch(e.target.checked));
        el.querySelector('[data-agent-act="stop"]')?.addEventListener('click', () => ctl.stop());
        el.querySelector('[data-agent-act="new"]')?.addEventListener('click', () => ctl.newSession().catch(err => showToast(err.message, 'error')));
        el.querySelector('[data-agent-act="skills"]')?.addEventListener('click', () => openSkillsModal({ enabledIds, onChange: ids => ctl.setSkills(ids), scope: opts.kind }));
        el.querySelector('[data-agent-act="sessions"]')?.addEventListener('click', () => {
            ctl.showSessions = !ctl.showSessions;
            if (ctl.showSessions) ctl.refreshSessions();
            ctl.render();
        });
        bindModelPicker(el, modelScope);
        el.querySelectorAll('[data-agent-open]').forEach(row =>
            row.addEventListener('click', e => {
                if (e.target.closest('[data-agent-del]')) return;
                ctl.openSession(row.dataset.agentOpen).catch(err => showToast(err.message, 'error'));
            }),
        );
        el.querySelectorAll('[data-agent-del]').forEach(btn => btn.addEventListener('click', () => ctl.deleteSession(btn.dataset.agentDel)));
        el.querySelectorAll('[data-agent-quick]').forEach(btn => btn.addEventListener('click', () => ctl.send(btn.dataset.agentQuick)));
        el.querySelectorAll('[data-agent-media]').forEach(btn =>
            btn.addEventListener('click', () => {
                const item = store.gallery.find(g => g.id === btn.dataset.agentMedia);
                if (item) opts.onOpenMedia?.(item);
            }),
        );
    };

    return ctl;
}

// ============================================================================
// 技能包管理弹窗：启用 / 导入 / 导出 / 新建 / 编辑 / 删除
// ============================================================================
const SKILL_TEMPLATE_EXAMPLE = {
    format: 'qin-agent-skill',
    name: '我的 Flux 生图技能',
    description: '一句话说明这个技能适合做什么',
    scope: 'any',
    tags: ['Flux'],
    instructions: '写给 AI 的专业知识：推荐模型文件名、采样参数、提示词写法、常见坑位与修复办法……',
    templates: [
        {
            id: 'flux_basic',
            name: 'Flux 基础文生图',
            description: 'vars: prompt, seed, width, height',
            vars: { prompt: '', seed: 1, width: 1024, height: 1024 },
            graph: { '1': { class_type: 'SaveImage', inputs: {} } },
        },
    ],
};

export async function openSkillsModal({ enabledIds = [], onChange, scope = 'any' } = {}) {
    document.getElementById('qin_skills_modal')?.remove();
    let skills = await loadSkills(true).catch(() => []);
    let enabled = new Set(enabledIds);
    let editing = null; // { json: string, id }

    const modal = document.createElement('div');
    modal.id = 'qin_skills_modal';
    modal.className = 'qin-modal-backdrop';
    document.body.appendChild(modal);
    const close = () => dismissElement(modal);

    const render = () => {
        modal.innerHTML = `
        <div class="qin-dialog-card qin-skills-card">
            <div class="qin-modal-header">
                <div>
                    <h3>${icon('package', 16)} ${tr("技能包", "Skill packs")}</h3>
                    <span class="qin-meta-dim">${tr("技能 = 注入给 AI 的专业知识 + 可一键加载的 ComfyUI 工作流模板。勾选后对当前", "Skills include expert knowledge for the AI and ready-to-load ComfyUI workflow templates. Selecting a skill applies it to this ")}${scope === 'edit' ? tr("精修", "retouch") : tr("工坊", "workshop")}${tr("会话生效，可导入他人分享的 JSON。", " session. You can import shared JSON.")}</span>
                </div>
                <button type="button" class="qin-icon-btn" data-close="1">${icon('x', 15)}</button>
            </div>
            ${
                editing
                    ? `<div class="qin-field">
                        <span>${tr("编辑技能 JSON（format / name / description / instructions / templates[]）", "Edit skill JSON (format / name / description / instructions / templates[])")}</span>
                        <textarea class="qin-textarea mono" id="qin_skill_json" rows="18" style="font-size:12px;">${escapeHtml(editing.json)}</textarea>
                       </div>
                       <div class="qin-btn-group" style="justify-content:flex-end;margin-top:10px;">
                            <button type="button" class="qin-btn" data-sk="cancel">${tr("取消", "Cancel")}</button>
                            <button type="button" class="qin-btn qin-btn-primary" data-sk="save">${icon('save', 13)} ${tr("保存技能", "Save skill")}</button>
                       </div>`
                    : `<div class="qin-btn-group" style="margin-bottom:10px;">
                            <button type="button" class="qin-btn-xs" data-sk="import">${icon('upload', 12)} ${tr("导入 JSON", "Import JSON")}</button>
                            <button type="button" class="qin-btn-xs" data-sk="new">${icon('plus', 12)} ${tr("新建技能", "New skill")}</button>
                            <button type="button" class="qin-btn-xs" data-sk="export">${icon('download', 12)} ${tr("导出已勾选", "Export selected")}</button>
                            <input type="file" id="qin_skill_file" accept=".json,application/json" multiple hidden />
                       </div>
                       <div class="qin-skill-list">
                        ${skills
                            .map(
                                s => `<label class="qin-skill-row ${enabled.has(s.id) ? 'is-on' : ''}">
                                    <input type="checkbox" data-sk-toggle="${escapeHtml(s.id)}" ${enabled.has(s.id) ? 'checked' : ''} />
                                    <div class="qin-skill-main">
                                        <div class="qin-skill-title">
                                            <strong>${escapeHtml(s.name)}</strong>
                                            ${s.builtin ? `<span class="qin-badge">${tr("内置", "Built-in")}</span>` : ''}
                                            ${s.scope && s.scope !== 'any' ? `<span class="qin-badge">${s.scope === 'edit' ? tr("精修", "Retouch") : tr("工坊", "Workshop")}</span>` : ''}
                                            ${(s.templates || []).length ? `<span class="qin-badge is-accent">${tr(`${s.templates.length} 个模板`, tr.format`${s.templates.length} templates`)}</span>` : ''}
                                        </div>
                                        <span class="qin-meta-dim">${escapeHtml(s.description || '')}</span>
                                    </div>
                                    <div class="qin-btn-group">
                                        <button type="button" class="qin-icon-btn is-sm" data-sk-edit="${escapeHtml(s.id)}" title="${s.builtin ? tr("复制为自定义后编辑", "Copy as custom skill to edit") : tr("编辑", "Edit")}">${icon('edit', 12)}</button>
                                        ${s.builtin ? '' : `<button type="button" class="qin-icon-btn is-sm" data-sk-del="${escapeHtml(s.id)}" title="${tr("删除", "Delete")}">${icon('trash', 12)}</button>`}
                                    </div>
                                </label>`,
                            )
                            .join('')}
                       </div>
                       <div class="qin-btn-group" style="justify-content:flex-end;margin-top:12px;">
                            <button type="button" class="qin-btn qin-btn-primary" data-sk="apply">${icon('check', 13)} ${tr(`应用到当前会话（${enabled.size}）`, tr.format`Apply to session (${enabled.size})`)}</button>
                       </div>`
            }
        </div>`;

        modal.querySelector('[data-close]')?.addEventListener('click', close);
        modal.querySelectorAll('[data-sk-toggle]').forEach(cb =>
            cb.addEventListener('change', () => {
                if (cb.checked) enabled.add(cb.dataset.skToggle);
                else enabled.delete(cb.dataset.skToggle);
                render();
            }),
        );
        modal.querySelector('[data-sk="apply"]')?.addEventListener('click', () => {
            onChange?.([...enabled]);
            close();
            showToast(tr(`已启用 ${enabled.size} 个技能`, tr.format`Enabled ${enabled.size} skills`), 'success');
        });
        const fileInput = modal.querySelector('#qin_skill_file');
        modal.querySelector('[data-sk="import"]')?.addEventListener('click', () => fileInput?.click());
        fileInput?.addEventListener('change', async () => {
            const items = [];
            for (const f of Array.from(fileInput.files || [])) {
                try {
                    const parsed = JSON.parse(await f.text());
                    if (Array.isArray(parsed)) items.push(...parsed);
                    else if (Array.isArray(parsed?.skills)) items.push(...parsed.skills);
                    else items.push(parsed);
                } catch {
                    showToast(tr(`${f.name} 不是合法 JSON`, tr.format`${f.name} is not valid JSON`), 'error');
                }
            }
            if (!items.length) return;
            const res = await studioApi.agentSaveSkills(items).catch(err => showToast(err.message, 'error'));
            if (res?.skills) {
                res.skills.forEach(s => enabled.add(s.id));
                skills = await loadSkills(true);
                showToast(tr(`已导入 ${res.skills.length} 个技能并勾选`, tr.format`Imported and selected ${res.skills.length} skills`), 'success');
                render();
            }
        });
        modal.querySelector('[data-sk="export"]')?.addEventListener('click', async () => {
            const chosen = [];
            for (const id of enabled) {
                const res = await studioApi.agentGetSkill(id).catch(() => null);
                if (res?.skill) {
                    const { builtin, ...rest } = res.skill;
                    chosen.push(rest);
                }
            }
            if (!chosen.length) return showToast(tr("请先勾选要导出的技能", "Select skills to export first"), 'warn');
            downloadTextFile(`qin-skills-${Date.now()}.json`, JSON.stringify(chosen.length === 1 ? chosen[0] : { format: 'qin-agent-skill-bundle', skills: chosen }, null, 2));
        });
        modal.querySelector('[data-sk="new"]')?.addEventListener('click', () => {
            editing = { json: JSON.stringify(SKILL_TEMPLATE_EXAMPLE, null, 2), id: '' };
            render();
        });
        modal.querySelectorAll('[data-sk-edit]').forEach(btn =>
            btn.addEventListener('click', async e => {
                e.preventDefault();
                const res = await studioApi.agentGetSkill(btn.dataset.skEdit).catch(() => null);
                if (!res?.skill) return;
                const { builtin, ...rest } = res.skill;
                if (builtin) {
                    rest.id = '';
                    rest.name = `${rest.name}（自定义）`;
                }
                editing = { json: JSON.stringify(rest, null, 2), id: rest.id };
                render();
            }),
        );
        modal.querySelectorAll('[data-sk-del]').forEach(btn =>
            btn.addEventListener('click', async e => {
                e.preventDefault();
                if (!confirm(tr("删除这个自定义技能？", "Delete this custom skill?"))) return;
                await studioApi.agentDeleteSkill(btn.dataset.skDel).catch(err => showToast(err.message, 'error'));
                enabled.delete(btn.dataset.skDel);
                skills = await loadSkills(true);
                render();
            }),
        );
        modal.querySelector('[data-sk="cancel"]')?.addEventListener('click', () => {
            editing = null;
            render();
        });
        modal.querySelector('[data-sk="save"]')?.addEventListener('click', async () => {
            let parsed;
            try {
                parsed = JSON.parse(modal.querySelector('#qin_skill_json').value);
            } catch (err) {
                return showToast(tr(`JSON 格式错误：${err.message}`, tr.format`Invalid JSON: ${err.message}`), 'error');
            }
            const res = await studioApi.agentSaveSkills([parsed]).catch(err => showToast(err.message, 'error'));
            if (res?.skills?.[0]) {
                enabled.add(res.skills[0].id);
                skills = await loadSkills(true);
                editing = null;
                showToast(tr("技能已保存", "Skill saved"), 'success');
                render();
            }
        });
    };
    modal.addEventListener('click', e => {
        if (e.target === modal) close();
    });
    render();
}
