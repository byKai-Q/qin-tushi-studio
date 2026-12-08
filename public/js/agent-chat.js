/**
 * AI 伙伴对话面板（局部精修 / 节点工坊共用）
 * - 会话持久化在服务端 data/users/<uid>/agent/sessions，可切换、续聊、删除
 * - SSE 实时展示思考步数、工具调用、ComfyUI 节点执行进度与产出
 * - 技能包按会话启用，支持导入 / 导出 / 新建 / 编辑
 */

import { store } from './state.js';
import { studioApi } from './api.js';
import { escapeHtml, downloadTextFile, formatTimeAgo } from './canvas-utils.js';
import { icon } from './icons.js';
import { showToast } from './ui-kit.js';
import { bindModelPicker, renderModelPicker } from './model-picker.js';
import { dismissElement } from './motion.js';

export const TOOL_LABELS = {
    comfy_status: '查看 ComfyUI 状态',
    comfy_search_nodes: '搜索节点',
    comfy_node_info: '查询节点接口',
    comfy_list_models: '列出模型文件',
    comfy_upload_image: '上传图片到 ComfyUI',
    comfy_history: '查看执行历史',
    workflow_get: '读取工作流',
    workflow_edit: '修改工作流',
    workflow_set_json: '替换整个工作流',
    workflow_load_template: '加载技能模板',
    workflow_validate: '校验工作流',
    workflow_run: '运行工作流',
    workflow_save: '保存到本地工作流库',
    workflow_library: '本地工作流库',
    view_image: '查看图片',
    skill_list: '列出技能',
    skill_get: '读取技能',
    memory_add: '写入长期记忆',
    runs_list: '查看运行记录',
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

/** 极简 Markdown：代码块 / 行内代码 / 粗体 / 换行 */
export function renderMiniMarkdown(text) {
    const src = String(text || '');
    const segs = src.split(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g);
    return segs
        .map((seg, i) => {
            if (i % 2 === 1) return `<pre class="qin-md-pre">${escapeHtml(seg.replace(/\n$/, ''))}</pre>`;
            return escapeHtml(seg)
                .replace(/`([^`\n]+)`/g, '<code>$1</code>')
                .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
                .replace(/\n/g, '<br>');
        })
        .join('');
}

function summarizeArgs(name, args = {}) {
    if (name === 'workflow_edit') return `${(args.ops || []).length} 项操作${args.note ? ` · ${args.note}` : ''}`;
    if (name === 'comfy_search_nodes') return args.query || '';
    if (name === 'comfy_node_info') return args.class_type || '';
    if (name === 'comfy_list_models') return args.folder || '全部目录';
    if (name === 'comfy_upload_image' || name === 'view_image') return args.source || '';
    if (name === 'workflow_load_template') return `${args.skill_id || ''} / ${args.template_id || ''}`;
    if (name === 'workflow_run') return args.note || '';
    if (name === 'workflow_save') return args.name || '';
    if (name === 'memory_add') return String(args.text || '').slice(0, 40);
    return '';
}

/**
 * @param {object} opts
 * @param {'edit'|'workshop'} opts.kind
 * @param {string} opts.containerId 面板挂载容器 ID（视图整体重绘后按 ID 重新寻找）
 * @param {() => object} [opts.capture] 发出一轮请求时固定本轮上下文
 * @param {(session: object, text: string, context?: object) => Promise<{ text?: string, contextText?: string, attachmentIds?: string[], graph?: object }>} [opts.prepare]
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
        abort: null,
        loadedFor: '',
        showReasoning: false,
    };
    const reasoningBySession = new Map();

    const container = () => document.getElementById(opts.containerId);
    function liveText() {
        const run = ctl.runInfo;
        return (ctl.status || '执行中...') + (run?.title ? ` · ${run.title}` : '') + (run?.max ? ` ${run.value}/${run.max}` : '');
    }
    function refreshLiveText() {
        const label = container()?.querySelector('.qin-agent-live-text');
        if (label) label.textContent = liveText();
    }

    ctl.ensureLoaded = async () => {
        const uid = store.auth.user?.userId || '';
        if (ctl.loadedFor === uid || ctl.loading) return;
        ctl.loading = true;
        ctl.showReasoning = false;
        reasoningBySession.clear();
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
            ctl.render();
        }
    };

    ctl.refreshSessions = async () => {
        const res = await studioApi.agentListSessions(opts.kind).catch(() => ({ sessions: [] }));
        ctl.sessions = res.sessions || [];
        ctl.render();
    };

    ctl.newSession = async () => {
        const res = await studioApi.agentCreateSession({ kind: opts.kind, skillIds: store.config.agent?.[skillKey] || [] });
        ctl.session = res.session;
        store.updateConfig(c => (c.agent[sessionKey] = res.session.id), { topic: 'agent_silent' });
        ctl.opts.onSessionChange?.(ctl.session);
        ctl.render();
        return ctl.session;
    };

    ctl.ensureSession = async () => {
        if (ctl.session) return ctl.session;
        return ctl.newSession();
    };

    ctl.openSession = async id => {
        const res = await studioApi.agentGetSession(id);
        ctl.session = res.session;
        ctl.showSessions = false;
        store.updateConfig(c => (c.agent[sessionKey] = id), { topic: 'agent_silent' });
        ctl.opts.onSessionChange?.(ctl.session);
        ctl.render();
    };

    ctl.deleteSession = async id => {
        if (!confirm('删除这个会话及其附件？（已生成到素材库的作品不会被删除）')) return;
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
            await studioApi.agentPatchSession(ctl.session.id, { skillIds: ids }).catch(() => {});
        }
        ctl.render();
    };

    ctl.stop = async () => {
        ctl.abort?.abort();
        if (ctl.session) await studioApi.agentStopSession(ctl.session.id).catch(() => {});
    };

    ctl.send = async rawText => {
        const submittedDraft = ctl.draft;
        const text = String(rawText ?? ctl.draft).trim();
        if (ctl.running) return;
        const workspaceId = store.auth.user?.userId;
        const profile = store.getLlmProfileFor(modelScope);
        if (!profile?.model) {
            showToast('请先在「连接 → AI 大语言模型 API」中配置模型', 'warn', 4500);
            return;
        }
        ctl.running = true;
        ctl.status = '准备上下文...';
        ctl.runInfo = null;
        ctl.render();
        try {
            const context = opts.capture?.();
            const session = await ctl.ensureSession();
            if (workspaceId !== store.auth.user?.userId) return;
            const prep = (await opts.prepare?.(session, text, context)) || {};
            if (workspaceId !== store.auth.user?.userId) return;
            const finalText = text || prep.defaultText || '';
            if (!finalText && !prep.contextText) {
                ctl.running = false;
                ctl.status = '';
                ctl.render();
                return;
            }
            if (ctl.draft === submittedDraft && submittedDraft.trim() === text) {
                ctl.draft = '';
                const draftBox = container()?.querySelector('textarea');
                if (draftBox) draftBox.value = '';
            }
            ctl.status = '发送中...';
            ctl.render();
            ctl.abort = new AbortController();
            await studioApi.agentChat(
                session.id,
                {
                    text: finalText,
                    contextText: prep.contextText || '',
                    attachmentIds: prep.attachmentIds || [],
                    graph: prep.graph,
                    comfyUrl: opts.getComfyUrl?.() || store.getAgentComfyUrl(),
                    profileId: profile.id,
                    model: profile.model,
                    showReasoning: ctl.showReasoning,
                },
                {
                    signal: ctl.abort.signal,
                    onEvent: ev => {
                        if (workspaceId !== store.auth.user?.userId) return;
                        if (ctl.session?.id === session.id || ev.type === 'media') ctl.handleEvent(ev, context);
                    },
                },
            );
        } catch (err) {
            if (workspaceId !== store.auth.user?.userId) return;
            if (err?.name !== 'AbortError') showToast(err?.message || 'AI 请求失败', 'error', 5000);
            if (ctl.session) {
                const res = await studioApi.agentGetSession(ctl.session.id).catch(() => null);
                if (res?.session) ctl.session = res.session;
            }
        } finally {
            ctl.running = false;
            ctl.status = '';
            ctl.runInfo = null;
            ctl.abort = null;
            ctl.render();
        }
    };

    ctl.handleEvent = (ev, context) => {
        const s = ctl.session;
        switch (ev.type) {
            case 'message':
                if (s && !ev.message.synthetic) {
                    s.messages = [...(s.messages || []), ev.message];
                    if (ctl.showReasoning && ev.reasoning && ev.message.role === 'assistant') {
                        if (!reasoningBySession.has(s.id)) reasoningBySession.set(s.id, new Map());
                        reasoningBySession.get(s.id).set(ev.message.id, ev.reasoning);
                    }
                }
                break;
            case 'thinking':
                ctl.status = `思考中 · 第 ${ev.step} 步`;
                return refreshLiveText();
            case 'tool_start':
                ctl.status = `${TOOL_LABELS[ev.name] || ev.name}${summarizeArgs(ev.name, ev.args) ? `：${summarizeArgs(ev.name, ev.args)}` : ''}`;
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
                    ctl.status = 'ComfyUI 执行中...';
                    ctl.runInfo = {};
                } else {
                    ctl.runInfo = null;
                }
                opts.onRunEvent?.(ev);
                return refreshLiveText();
            case 'media':
                if (!ev.item) break;
                store.prependGalleryItem(ev.item);
                opts.onMedia?.(ev.item, context);
                break;
            case 'memory':
                showToast(`AI 记住了：${ev.item?.text?.slice(0, 40) || ''}`, 'info');
                break;
            case 'workflow_saved':
                showToast(`已保存到本地工作流库：${ev.workflow?.name}`, 'success');
                break;
            case 'done':
                if (ev.session) ctl.session = ev.session;
                break;
            case 'error':
                if (!ev.aborted) showToast(ev.error || 'AI 执行出错', 'error', 6000);
                if (s) s.messages = [...(s.messages || []), { id: `err_${Date.now()}`, role: 'assistant', content: ev.aborted ? '（已手动停止）' : `出错了：${ev.error}`, isError: !ev.aborted, toolCalls: [] }];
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
        const toolMap = new Map((s?.messages || []).filter(m => m.role === 'tool').map(m => [m.toolCallId, m]));
        if (!msgs.length) {
            const tips = opts.quickPrompts || [];
            return `<div class="qin-agent-empty">
                <div class="qin-agent-empty-orb">${icon('bot', 18)}</div>
                <strong>${opts.kind === 'edit' ? 'AI 精修伙伴' : 'AI 工作流伙伴'}</strong>
                <span>${escapeHtml(opts.emptyText || '直接说出你的需求，我会调用 ComfyUI 工具完成。')}</span>
                ${tips.length ? `<div class="qin-agent-quick">${tips.map(t => `<button type="button" class="qin-btn-xs" data-agent-quick="${escapeHtml(t)}">${escapeHtml(t)}</button>`).join('')}</div>` : ''}
            </div>`;
        }
        return msgs
            .map(m => {
                if (m.role === 'user') {
                    const atts = (m.attachmentIds || []).map(id => (s.attachments || []).find(a => a.id === id)).filter(Boolean);
                    return `<div class="qin-agent-msg is-user">
                        <div class="qin-agent-bubble">${renderMiniMarkdown(m.content)}</div>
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
                            <pre class="qin-md-pre">${escapeHtml(JSON.stringify(tc.args || {}, null, 1).slice(0, 2400))}</pre>
                            ${res ? `<pre class="qin-md-pre is-result">${escapeHtml(String(res.content || '').slice(0, 3000))}</pre>` : ''}
                        </details>${thumbs ? `<div class="qin-agent-thumbs">${thumbs}</div>` : ''}`;
                    })
                    .join('');
                const reasoning = ctl.showReasoning && reasoningBySession.get(s.id)?.get(m.id);
                return `<div class="qin-agent-msg is-ai ${m.isError ? 'is-error' : ''}">
                    ${reasoning ? `<details class="qin-agent-tool" data-tc="reasoning:${escapeHtml(m.id)}"><summary>模型返回的思考摘要</summary><pre class="qin-md-pre">${escapeHtml(reasoning)}</pre></details>` : ''}
                    ${m.content ? `<div class="qin-agent-bubble">${renderMiniMarkdown(m.content)}</div>` : ''}
                    ${tools ? `<div class="qin-agent-tools">${tools}</div>` : ''}
                </div>`;
            })
            .join('');
    };

    ctl.render = () => {
        const el = container();
        if (!el) return;
        const prevScroll = el.querySelector('.qin-agent-log');
        const wasAtBottom = !prevScroll || prevScroll.scrollHeight - prevScroll.scrollTop - prevScroll.clientHeight < 60;
        const enabledIds = ctl.session?.skillIds?.length ? ctl.session.skillIds : store.config.agent?.[skillKey] || [];
        const skills = (skillsCache || []).filter(sk => enabledIds.includes(sk.id));
        // 已挂载的输入框始终留在文档中，浏览器才能继续处理输入法候选词。
        const oldTa = el.querySelector('textarea');
        const openTools = new Set([...el.querySelectorAll('details.qin-agent-tool[open]')].map(d => d.dataset.tc));
        const template = document.createElement('template');
        template.innerHTML = `
            <div class="qin-agent-panel">
                <div class="qin-agent-head">
                    <button type="button" class="qin-agent-title" data-agent-act="sessions" title="会话历史">
                        ${icon('message', 13)}
                        <span>${escapeHtml(ctl.session?.title || '新会话')}</span>
                        ${icon(ctl.showSessions ? 'chevronUp' : 'chevronDown', 12)}
                    </button>
                    <div class="qin-btn-group">
                        <button type="button" class="qin-icon-btn is-sm" data-agent-act="new" title="新建会话">${icon('plus', 13)}</button>
                        <button type="button" class="qin-icon-btn is-sm" data-agent-act="skills" title="技能包">${icon('package', 13)}</button>
                    </div>
                </div>
                ${
                    ctl.showSessions
                        ? `<div class="qin-agent-sessions">
                            ${ctl.sessions.length ? '' : '<div class="qin-meta-dim" style="padding:8px;">暂无历史会话</div>'}
                            ${ctl.sessions
                                .map(
                                    x => `<div class="qin-agent-sess ${x.id === ctl.session?.id ? 'is-active' : ''}" data-agent-open="${escapeHtml(x.id)}">
                                        <div><strong>${escapeHtml(x.title || '未命名')}</strong><span class="qin-meta-dim">${x.messageCount} 条 · ${escapeHtml(formatTimeAgo(x.updatedAt))}</span></div>
                                        <button type="button" class="qin-icon-btn is-sm" data-agent-del="${escapeHtml(x.id)}" title="删除">${icon('trash', 12)}</button>
                                    </div>`,
                                )
                                .join('')}
                        </div>`
                        : ''
                }
                <div class="qin-agent-skillbar">
                    ${skills.map(sk => `<span class="qin-agent-skill-chip" title="${escapeHtml(sk.description || '')}">${escapeHtml(sk.name)}</span>`).join('') || '<span class="qin-meta-dim">未启用技能</span>'}
                </div>
                <div class="qin-agent-log">${ctl.loading ? '<div class="qin-skeleton-lines" role="status" aria-label="正在加载会话"><span></span><span></span><span></span></div>' : renderMessages()}</div>
                ${
                    ctl.running
                        ? `<div class="qin-agent-live">
                            <span class="qin-agent-spinner"></span>
                            <span class="qin-agent-live-text qin-shimmer-text">${escapeHtml(liveText())}</span>
                            <button type="button" class="qin-btn-xs is-danger" data-agent-act="stop">${icon('square', 11)} 停止</button>
                        </div>`
                        : ''
                }
                <div class="qin-agent-input">
                    <div class="qin-meta-dim">工具进度实时更新，模型每步完成后显示该步正文。</div>
                    <label class="qin-inline-row" title="仅显示服务商提供的摘要，刷新后清除。">
                        <input type="checkbox" data-agent-reasoning ${ctl.showReasoning ? 'checked' : ''} ${ctl.running ? 'disabled' : ''}>显示 API 思考摘要
                    </label>
                    <textarea class="qin-textarea" id="${opts.containerId}_input" rows="3" placeholder="${escapeHtml(opts.placeholder || '说说你想怎么做…（Enter 发送，Shift+Enter 换行）')}">${escapeHtml(ctl.draft)}</textarea>
                    <div class="qin-agent-input-bar">
                        ${renderModelPicker(modelScope, { disabled: ctl.running })}
                        <button type="button" class="qin-btn qin-btn-primary" data-agent-act="send" ${ctl.running ? 'disabled' : ''}>${icon('send', 13)} 发送</button>
                    </div>
                </div>
            </div>`;

        if (oldTa) {
            const input = oldTa.closest('.qin-agent-input');
            const panel = input.parentElement;
            const nextPanel = template.content.firstElementChild;
            const nextInput = nextPanel.querySelector('.qin-agent-input');
            // 更新输入栏周围的控件；不移动、替换或重新赋值 textarea。
            while (input.previousElementSibling) input.previousElementSibling.remove();
            while (nextPanel.firstElementChild !== nextInput) panel.insertBefore(nextPanel.firstElementChild, input);
            input.querySelector('.qin-agent-input-bar').replaceWith(nextInput.querySelector('.qin-agent-input-bar'));
            input.querySelector('[data-agent-reasoning]').disabled = ctl.running;
            input.querySelector('[data-agent-reasoning]').checked = ctl.showReasoning;
        } else {
            el.replaceChildren(template.content);
        }

        const log = el.querySelector('.qin-agent-log');
        if (log) log.scrollTop = wasAtBottom ? log.scrollHeight : prevScroll.scrollTop;
        if (openTools.size) el.querySelectorAll('details.qin-agent-tool').forEach(d => openTools.has(d.dataset.tc) && (d.open = true));
        const ta = el.querySelector('textarea');
        if (!oldTa) ta?.addEventListener('input', () => (ctl.draft = ta.value));
        if (!oldTa) ta?.addEventListener('keydown', e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                e.preventDefault();
                ctl.send(ta.value);
            }
        });
        el.querySelector('[data-agent-act="send"]')?.addEventListener('click', () => ctl.send(ta?.value || ''));
        if (!oldTa) el.querySelector('[data-agent-reasoning]')?.addEventListener('change', e => {
            ctl.showReasoning = e.target.checked;
            ctl.render();
        });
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
                    <h3>${icon('package', 16)} 技能包</h3>
                    <span class="qin-meta-dim">技能 = 注入给 AI 的专业知识 + 可一键加载的 ComfyUI 工作流模板。勾选后对当前${scope === 'edit' ? '精修' : '工坊'}会话生效，可导入他人分享的 JSON。</span>
                </div>
                <button type="button" class="qin-icon-btn" data-close="1">${icon('x', 15)}</button>
            </div>
            ${
                editing
                    ? `<div class="qin-field">
                        <span>编辑技能 JSON（format / name / description / instructions / templates[]）</span>
                        <textarea class="qin-textarea mono" id="qin_skill_json" rows="18" style="font-size:12px;">${escapeHtml(editing.json)}</textarea>
                       </div>
                       <div class="qin-btn-group" style="justify-content:flex-end;margin-top:10px;">
                            <button type="button" class="qin-btn" data-sk="cancel">取消</button>
                            <button type="button" class="qin-btn qin-btn-primary" data-sk="save">${icon('save', 13)} 保存技能</button>
                       </div>`
                    : `<div class="qin-btn-group" style="margin-bottom:10px;">
                            <button type="button" class="qin-btn-xs" data-sk="import">${icon('upload', 12)} 导入 JSON</button>
                            <button type="button" class="qin-btn-xs" data-sk="new">${icon('plus', 12)} 新建技能</button>
                            <button type="button" class="qin-btn-xs" data-sk="export">${icon('download', 12)} 导出已勾选</button>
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
                                            ${s.builtin ? '<span class="qin-badge">内置</span>' : ''}
                                            ${s.scope && s.scope !== 'any' ? `<span class="qin-badge">${s.scope === 'edit' ? '精修' : '工坊'}</span>` : ''}
                                            ${(s.templates || []).length ? `<span class="qin-badge is-accent">${s.templates.length} 个模板</span>` : ''}
                                        </div>
                                        <span class="qin-meta-dim">${escapeHtml(s.description || '')}</span>
                                    </div>
                                    <div class="qin-btn-group">
                                        <button type="button" class="qin-icon-btn is-sm" data-sk-edit="${escapeHtml(s.id)}" title="${s.builtin ? '复制为自定义后编辑' : '编辑'}">${icon('edit', 12)}</button>
                                        ${s.builtin ? '' : `<button type="button" class="qin-icon-btn is-sm" data-sk-del="${escapeHtml(s.id)}" title="删除">${icon('trash', 12)}</button>`}
                                    </div>
                                </label>`,
                            )
                            .join('')}
                       </div>
                       <div class="qin-btn-group" style="justify-content:flex-end;margin-top:12px;">
                            <button type="button" class="qin-btn qin-btn-primary" data-sk="apply">${icon('check', 13)} 应用到当前会话（${enabled.size}）</button>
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
            showToast(`已启用 ${enabled.size} 个技能`, 'success');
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
                    showToast(`${f.name} 不是合法 JSON`, 'error');
                }
            }
            if (!items.length) return;
            const res = await studioApi.agentSaveSkills(items).catch(err => showToast(err.message, 'error'));
            if (res?.skills) {
                res.skills.forEach(s => enabled.add(s.id));
                skills = await loadSkills(true);
                showToast(`已导入 ${res.skills.length} 个技能并勾选`, 'success');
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
            if (!chosen.length) return showToast('请先勾选要导出的技能', 'warn');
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
                if (!confirm('删除这个自定义技能？')) return;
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
                return showToast(`JSON 格式错误：${err.message}`, 'error');
            }
            const res = await studioApi.agentSaveSkills([parsed]).catch(err => showToast(err.message, 'error'));
            if (res?.skills?.[0]) {
                enabled.add(res.skills[0].id);
                skills = await loadSkills(true);
                editing = null;
                showToast('技能已保存', 'success');
                render();
            }
        });
    };
    modal.addEventListener('click', e => {
        if (e.target === modal) close();
    });
    render();
}
