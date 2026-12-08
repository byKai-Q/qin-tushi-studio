/**
 * 连接 → AI 伙伴：页面模型 / ComfyUI 目标 / 信任来源 / MCP 外部接入 / 长期记忆 / 默认技能
 * 数据异步加载，只局部重绘 #eng_agent_body，不触发整页重建
 */

import { store } from '../state.js';
import { studioApi } from '../api.js';
import { escapeHtml, formatTimeAgo } from '../canvas-utils.js';
import { icon } from '../icons.js';
import { showToast } from '../ui-kit.js';
import { openSkillsModal, loadSkills } from '../agent-chat.js';
import { bindModelPicker, renderModelPicker } from '../model-picker.js';

const data = {
    loaded: false,
    loading: false,
    trusted: { builtin: [], custom: [] },
    canEdit: false,
    mcp: null,
    freshToken: '',
    memory: [],
    skills: [],
    showBuiltin: false,
    error: '',
};

/** 与服务端 normalizeOrigin 同规则：容错 "https:/host" 单斜杠写法，只保留协议+主机+端口 */
function toOrigin(raw) {
    const s = String(raw || '').trim().replace(/^(https?):\/(?!\/)/i, '$1://');
    if (!s) return '';
    try {
        const u = new URL(/^https?:\/\//i.test(s) ? s : `http://${s}`);
        return u.origin;
    } catch {
        return '';
    }
}

function suggestedOrigins() {
    const allowed = new Set([...data.trusted.builtin, ...data.trusted.custom]);
    const out = new Map();
    const add = (url, label) => {
        const o = toOrigin(url);
        if (o && !allowed.has(o) && !out.has(o)) out.set(o, label);
    };
    for (const p of store.config.llm?.profiles || []) add(p.baseUrl, `LLM · ${p.name}`);
    add(store.config.comfyUrl, 'ComfyUI 生图端');
    add(store.getEffectiveVideoComfyUrl(), 'ComfyUI 视频端');
    add(store.getEffectiveDirectorComfyUrl(), 'ComfyUI 精修端');
    add(store.config.agent?.customComfyUrl, 'AI 伙伴自定义 ComfyUI');
    for (const ep of store.config.endpoints || []) add(ep.url, `ComfyUI · ${ep.name}`);
    return [...out.entries()].map(([origin, label]) => ({ origin, label }));
}

async function loadAll() {
    if (data.loading) return;
    data.loading = true;
    data.error = '';
    try {
        const [t, m, mem, skills] = await Promise.all([
            studioApi.agentTrustedOrigins(),
            studioApi.agentMcpInfo(),
            studioApi.agentListMemory(),
            loadSkills(true),
        ]);
        data.trusted = { builtin: t.builtin || [], custom: t.custom || [] };
        data.canEdit = Boolean(t.canEdit);
        data.mcp = m;
        data.memory = mem.memory || [];
        data.skills = skills || [];
        data.loaded = true;
    } catch (err) {
        data.error = err?.message || String(err);
    } finally {
        data.loading = false;
        renderBody();
    }
}

export function renderAgentSettingsHtml() {
    return `
        <div class="qin-panel-head">
            <div>
                <h2>AI 伙伴 · 局部精修 & 节点工坊</h2>
                <span class="qin-meta-dim">AI 通过函数工具直接读写 ComfyUI 工作流；所有产出、工作流版本、运行快照、会话与记忆都只保存在本机 data/ 目录</span>
            </div>
            <button type="button" class="qin-btn" id="agent_cfg_reload">${icon('refresh', 14)} 刷新</button>
        </div>
        <div id="eng_agent_body"></div>`;
}

export function bindAgentSettings() {
    document.getElementById('agent_cfg_reload')?.addEventListener('click', () => loadAll());
    renderBody();
    if (!data.loaded) loadAll();
}

function renderBody() {
    const el = document.getElementById('eng_agent_body');
    if (!el) return;
    const a = store.config.agent || {};
    const suggestions = data.loaded ? suggestedOrigins() : [];
    const mcpUrl = `${location.origin}/api/mcp`;
    const tokenForSnippet = data.freshToken || '<你的令牌>';
    const skillName = id => data.skills.find(s => s.id === id)?.name || id;

    el.innerHTML = `
        ${data.error ? `<div class="qin-banner is-danger">${icon('alert', 14)} ${escapeHtml(data.error)}</div>` : ''}

        <div class="qin-two-col" style="gap:14px;">
            <div class="qin-field">
                <span>局部精修模型</span>
                ${renderModelPicker('director')}
                <span>节点工坊模型</span>
                ${renderModelPicker('workshop')}
                <span class="qin-meta-dim" style="font-size:11.5px;">AI 伙伴需要支持工具调用的模型。需要读图时，请选择支持图片输入的模型。</span>
            </div>
            <div class="qin-field">
                <span>AI 伙伴操作的 ComfyUI</span>
                <div class="qin-inline-row" style="gap:6px;">
                    <select class="qin-select" id="agent_cfg_target" style="max-width:170px;">
                        ${[
                            ['main', '生图端'],
                            ['video', '视频端'],
                            ['director', '精修端'],
                            ['custom', '自定义地址'],
                        ]
                            .map(([v, l]) => `<option value="${v}" ${a.comfyTarget === v ? 'selected' : ''}>${l}</option>`)
                            .join('')}
                    </select>
                    <input class="qin-input" id="agent_cfg_custom_url" placeholder="http://127.0.0.1:8188 或云端隧道地址" value="${escapeHtml(a.customComfyUrl || '')}" ${a.comfyTarget === 'custom' ? '' : 'disabled'} />
                </div>
                <span class="qin-meta-dim" style="font-size:11.5px;">当前生效：<code class="mono">${escapeHtml(store.getAgentComfyUrl())}</code>（节点工坊顶部可临时切换）</span>
            </div>
            <div class="qin-field">
                <span>单轮最多工具调用步数</span>
                <input type="number" class="qin-input" id="agent_cfg_steps" min="4" max="40" value="${Number(a.maxSteps) || 16}" />
                <span class="qin-meta-dim" style="font-size:11.5px;">一次对话里 AI 最多连续调用多少次工具（查节点 / 改图 / 运行 / 看结果）。调试复杂报错可调高。</span>
            </div>
            <div class="qin-field">
                <span>视觉自查</span>
                <label class="qin-inline-row" style="gap:8px;font-size:12.5px;">
                    <input type="checkbox" id="agent_cfg_vision" ${a.sendImages !== false ? 'checked' : ''} />
                    允许把底图 / 参考图 / 产出图发给模型看（模型不支持图片时请关闭）
                </label>
            </div>
        </div>

        <div class="qin-divider"></div>
        <div class="qin-panel-subhead"><strong>${icon('package', 14)} 默认启用的技能包</strong><span class="qin-meta-dim">新会话默认加载；每个会话也可以在对话框顶部单独调整</span></div>
        <div class="qin-agent-cfg-list">
            <div class="qin-agent-cfg-row">
                <strong style="white-space:nowrap;">局部精修</strong>
                <span>${(a.editSkillIds || []).map(id => `<span class="qin-agent-skill-chip">${escapeHtml(skillName(id))}</span>`).join(' ') || '<span class="qin-meta-dim">未启用</span>'}</span>
                <button type="button" class="qin-btn-xs" data-skill-scope="edit">${icon('edit', 12)} 管理 / 导入导出</button>
            </div>
            <div class="qin-agent-cfg-row">
                <strong style="white-space:nowrap;">节点工坊</strong>
                <span>${(a.workshopSkillIds || []).map(id => `<span class="qin-agent-skill-chip">${escapeHtml(skillName(id))}</span>`).join(' ') || '<span class="qin-meta-dim">未启用</span>'}</span>
                <button type="button" class="qin-btn-xs" data-skill-scope="workshop">${icon('edit', 12)} 管理 / 导入导出</button>
            </div>
        </div>

        <div class="qin-divider"></div>
        <div class="qin-panel-subhead">
            <strong>${icon('shield', 14)} 信任来源（服务端外呼白名单）</strong>
            <span class="qin-meta-dim">用于让工作室后端访问内置名单之外的 ComfyUI 隧道、自建 ComfyUI 或语言模型中转。${data.canEdit ? '' : '仅管理员可修改。'}</span>
            <span class="qin-meta-dim">公网生图和视频服务保存档案后即可使用。工作室会自动校验并下载公网成品，API 地址和成品 CDN 无需添加到这里。</span>
        </div>
        ${
            suggestions.length
                ? `<div class="qin-banner is-warn" style="flex-direction:column;align-items:stretch;gap:6px;">
                    <div>${icon('alert', 14)} 以下 ComfyUI 或模型接口需要加入信任来源后才能从工作室访问。</div>
                    ${suggestions
                        .map(
                            s => `<div class="qin-inline-row" style="gap:8px;"><code class="mono">${escapeHtml(s.origin)}</code><span class="qin-meta-dim">${escapeHtml(s.label)}</span><span style="flex:1"></span>
                                ${data.canEdit ? `<button type="button" class="qin-btn-xs qin-btn-accent" data-trust-add="${escapeHtml(s.origin)}">${icon('check', 11)} 信任</button>` : ''}</div>`,
                        )
                        .join('')}
                </div>`
                : ''
        }
        <div class="qin-agent-cfg-list" style="margin-top:6px;">
            ${
                data.trusted.custom.length
                    ? data.trusted.custom
                          .map(
                              o => `<div class="qin-agent-cfg-row"><span><code class="mono">${escapeHtml(o)}</code></span>
                                ${data.canEdit ? `<button type="button" class="qin-icon-btn is-sm" data-trust-del="${escapeHtml(o)}" title="移除">${icon('trash', 12)}</button>` : ''}</div>`,
                          )
                          .join('')
                    : `<div class="qin-meta-dim" style="font-size:12px;">${data.loading ? '加载中…' : '暂无自定义信任来源'}</div>`
            }
        </div>
        ${
            data.canEdit
                ? `<div class="qin-inline-row" style="gap:6px;margin-top:6px;">
                    <input class="qin-input" id="agent_trust_input" placeholder="https://your-relay.example.com 或 http://192.168.1.20:8188" />
                    <button type="button" class="qin-btn" id="agent_trust_add">${icon('plus', 13)} 添加</button>
                </div>`
                : ''
        }
        <button type="button" class="qin-btn-xs" id="agent_trust_builtin" style="margin-top:6px;">${icon(data.showBuiltin ? 'chevronUp' : 'chevronDown', 11)} 内置白名单（${data.trusted.builtin.length}）</button>
        ${data.showBuiltin ? `<div class="qin-meta-dim mono" style="font-size:11px;line-height:1.7;margin-top:4px;">${data.trusted.builtin.map(escapeHtml).join('<br>')}</div>` : ''}

        <div class="qin-divider"></div>
        <div class="qin-panel-subhead">
            <strong>${icon('plug', 14)} MCP 外部接入（Claude Code / Cursor 等直接操作本工作室）</strong>
            <span class="qin-meta-dim">Streamable HTTP 端点，共 ${data.mcp?.tools?.length || 0} 个工具；外部 AI 的运行产出同样落盘到你的本地素材库</span>
        </div>
        <div class="qin-agent-cfg-row">
            <span>端点：<code class="mono">${escapeHtml(mcpUrl)}</code> · 令牌：${
                data.mcp?.exists ? `已签发（尾号 …${escapeHtml(data.mcp.hint)}，${escapeHtml(formatTimeAgo(data.mcp.createdAt))}）` : '未签发'
            }</span>
            <button type="button" class="qin-btn-xs qin-btn-accent" id="agent_mcp_issue">${icon('key', 12)} ${data.mcp?.exists ? '重新签发（旧令牌失效）' : '签发令牌'}</button>
        </div>
        ${
            data.freshToken
                ? `<div class="qin-banner is-ok" style="flex-direction:column;align-items:stretch;gap:6px;margin-top:6px;">
                    <div>${icon('check', 14)} 新令牌只显示这一次，请立即复制保存：</div>
                    <div class="qin-inline-row" style="gap:6px;"><code class="mono" style="word-break:break-all;flex:1;">${escapeHtml(data.freshToken)}</code>
                    <button type="button" class="qin-btn-xs" data-copy="${escapeHtml(data.freshToken)}">${icon('copy', 11)} 复制</button></div>
                </div>`
                : ''
        }
        <div class="qin-field" style="margin-top:6px;">
            <span>Claude Code 一键接入命令</span>
            <div class="qin-inline-row" style="gap:6px;">
                <pre class="qin-md-pre" style="flex:1;margin:0;">claude mcp add --transport http qin-studio ${escapeHtml(mcpUrl)} --header "Authorization: Bearer ${escapeHtml(tokenForSnippet)}"</pre>
                <button type="button" class="qin-btn-xs" data-copy="claude mcp add --transport http qin-studio ${escapeHtml(mcpUrl)} --header &quot;Authorization: Bearer ${escapeHtml(tokenForSnippet)}&quot;">${icon('copy', 11)}</button>
            </div>
            <span class="qin-meta-dim" style="font-size:11.5px;">令牌绑定当前账号，外部 AI 只能访问你自己的工作区；可用工具：${escapeHtml((data.mcp?.tools || []).join(', '))}</span>
        </div>

        <div class="qin-divider"></div>
        <div class="qin-panel-subhead">
            <strong>${icon('bookOpen', 14)} AI 长期记忆（${data.memory.length}）</strong>
            <span class="qin-meta-dim">AI 调试中总结的经验（如「这台机器的 H3 模型文件名是…」）会写在这里，每次对话自动带上</span>
        </div>
        <div class="qin-inline-row" style="gap:6px;">
            <input class="qin-input" id="agent_mem_input" placeholder="手动添加一条记忆，例如：我的 ComfyUI 里 SDXL 主模型叫 juggernautXL_v9.safetensors" />
            <button type="button" class="qin-btn" id="agent_mem_add">${icon('plus', 13)} 添加</button>
        </div>
        <div class="qin-agent-cfg-list" style="margin-top:6px;max-height:320px;overflow-y:auto;">
            ${
                data.memory.length
                    ? data.memory
                          .map(
                              m => `<div class="qin-agent-cfg-row"><span style="white-space:normal;">${escapeHtml(m.text)} <span class="qin-meta-dim">· ${escapeHtml(formatTimeAgo(m.createdAt))}</span></span>
                                <button type="button" class="qin-icon-btn is-sm" data-mem-del="${escapeHtml(m.id)}" title="删除">${icon('trash', 12)}</button></div>`,
                          )
                          .join('')
                    : '<div class="qin-meta-dim" style="font-size:12px;">暂无记忆</div>'
            }
        </div>`;

    bindBody(el);
}

function bindBody(el) {
    const silent = fn => store.updateConfig(fn, { topic: 'agent_silent' });
    bindModelPicker(el, 'director');
    bindModelPicker(el, 'workshop');
    el.querySelector('#agent_cfg_target')?.addEventListener('change', e => {
        silent(c => (c.agent.comfyTarget = e.target.value));
        renderBody();
    });
    el.querySelector('#agent_cfg_custom_url')?.addEventListener('change', e => {
        silent(c => (c.agent.customComfyUrl = e.target.value.trim()));
        renderBody();
    });
    el.querySelector('#agent_cfg_steps')?.addEventListener('change', e => {
        const n = Math.max(4, Math.min(40, Math.round(Number(e.target.value) || 16)));
        silent(c => (c.agent.maxSteps = n));
    });
    el.querySelector('#agent_cfg_vision')?.addEventListener('change', e => silent(c => (c.agent.sendImages = e.target.checked)));

    el.querySelectorAll('[data-skill-scope]').forEach(b =>
        b.addEventListener('click', () => {
            const key = b.dataset.skillScope === 'edit' ? 'editSkillIds' : 'workshopSkillIds';
            openSkillsModal({
                enabledIds: store.config.agent?.[key] || [],
                scope: b.dataset.skillScope,
                onChange: ids => {
                    silent(c => (c.agent[key] = ids));
                    loadSkills(true).then(list => {
                        data.skills = list || [];
                        renderBody();
                    });
                },
            });
        }),
    );

    const addTrusted = async origin => {
        try {
            const res = await studioApi.agentAddTrustedOrigin(origin);
            showToast(`已信任 ${res.origin}，立即生效`, 'success');
            await loadAll();
        } catch (err) {
            showToast(err?.message || '添加失败', 'error');
        }
    };
    el.querySelectorAll('[data-trust-add]').forEach(b => b.addEventListener('click', () => addTrusted(b.dataset.trustAdd)));
    el.querySelector('#agent_trust_add')?.addEventListener('click', () => {
        const v = el.querySelector('#agent_trust_input')?.value || '';
        if (v.trim()) addTrusted(v.trim());
    });
    el.querySelectorAll('[data-trust-del]').forEach(b =>
        b.addEventListener('click', async () => {
            if (!confirm(`从信任来源移除 ${b.dataset.trustDel}？使用此地址的 ComfyUI、语言模型等连接可能受影响。`)) return;
            await studioApi.agentRemoveTrustedOrigin(b.dataset.trustDel).catch(err => showToast(err.message, 'error'));
            loadAll();
        }),
    );
    el.querySelector('#agent_trust_builtin')?.addEventListener('click', () => {
        data.showBuiltin = !data.showBuiltin;
        renderBody();
    });

    el.querySelector('#agent_mcp_issue')?.addEventListener('click', async () => {
        if (data.mcp?.exists && !confirm('重新签发后旧令牌立即失效，已接入的外部客户端需要更新。继续？')) return;
        try {
            const res = await studioApi.agentIssueMcpToken();
            data.freshToken = res.token;
            data.mcp = await studioApi.agentMcpInfo();
            renderBody();
        } catch (err) {
            showToast(err?.message || '签发失败', 'error');
        }
    });
    el.querySelectorAll('[data-copy]').forEach(b =>
        b.addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(b.dataset.copy);
                showToast('已复制', 'success');
            } catch {
                showToast('复制失败，请手动选择复制', 'warn');
            }
        }),
    );

    el.querySelector('#agent_mem_add')?.addEventListener('click', async () => {
        const input = el.querySelector('#agent_mem_input');
        const text = input?.value.trim();
        if (!text) return;
        try {
            await studioApi.agentAddMemory(text);
            const mem = await studioApi.agentListMemory();
            data.memory = mem.memory || [];
            renderBody();
        } catch (err) {
            showToast(err?.message || '添加失败', 'error');
        }
    });
    el.querySelectorAll('[data-mem-del]').forEach(b =>
        b.addEventListener('click', async () => {
            await studioApi.agentDeleteMemory(b.dataset.memDel).catch(() => {});
            data.memory = data.memory.filter(m => m.id !== b.dataset.memDel);
            renderBody();
        }),
    );
}
