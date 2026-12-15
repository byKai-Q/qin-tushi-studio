/**
 * Qin图视工作室 —— 后端 REST & SSE 流式 API 客户端封装
 */

import { checkStudioTrust, notifyBlockedOrigin } from './core/trust-notice.js';

let workspaceUserId = '';

export function bindWorkspaceUser(userId) {
    workspaceUserId = userId || '';
}

function workspaceHeaders(userId = workspaceUserId) {
    return userId ? { 'X-Studio-Workspace': userId } : {};
}

async function requestJson(url, { workspaceId, headers, background, ...options } = {}) {
    const resp = await fetch(url, {
        credentials: 'same-origin',
        ...options,
        headers: {
            'Content-Type': 'application/json',
            ...(url.startsWith('/api/studio/') ? workspaceHeaders(workspaceId) : {}),
            ...headers,
        },
    });
    const text = await resp.text();
    let data = null;
    try {
        data = text ? JSON.parse(text) : null;
    } catch {
        data = { raw: text };
    }
    if (!resp.ok) {
        const err = new Error(data?.error || `请求失败 (${resp.status})`);
        err.status = resp.status;
        err.needAuth = Boolean(data?.needAuth);
        throw background ? err : checkStudioTrust(resp, err);
    }
    if (!background) checkStudioTrust(resp);
    return data;
}

async function requestCloudProtocol(route, options) {
    const unsupported = '工作室后台尚未加载渠道协议功能。请重启本地工作室后再导入或导出。';
    let result;
    try {
        result = await requestJson(`/api/studio/cloud/protocol/${route}`, options);
    } catch (error) {
        if (error.status === 404) throw new Error(unsupported, { cause: error });
        throw error;
    }
    if (typeof result?.raw === 'string' && /^\s*</.test(result.raw)) throw new Error(unsupported);
    return result;
}

export const studioApi = {
    // ---------- 多账号鉴权 ----------
    getAuthMe() {
        return requestJson('/api/auth/me', { method: 'GET' });
    },
    login(payload) {
        return requestJson('/api/auth/login', { method: 'POST', body: JSON.stringify(payload) });
    },
    register(payload) {
        return requestJson('/api/auth/register', { method: 'POST', body: JSON.stringify(payload) });
    },
    logout() {
        return requestJson('/api/auth/logout', { method: 'POST', body: '{}' });
    },
    switchLocalAccount(userId) {
        return requestJson('/api/auth/switch-local', { method: 'POST', body: JSON.stringify({ userId }) });
    },
    updatePassword(payload) {
        return requestJson('/api/auth/password', { method: 'POST', body: JSON.stringify(payload) });
    },
    updateSystemMode(payload) {
        return requestJson('/api/auth/system-mode', { method: 'PUT', body: JSON.stringify(payload) });
    },

    // ---------- 工作室核心 ----------
    getHealth() {
        return requestJson('/api/studio/health', { method: 'GET' });
    },
    getConfig() {
        return requestJson('/api/studio/config', { method: 'GET' });
    },
    saveConfig(config, workspaceId) {
        return requestJson('/api/studio/config', { method: 'PUT', workspaceId, body: JSON.stringify({ config }) });
    },
    getGallery({ workspaceId, signal } = {}) {
        return requestJson('/api/studio/gallery', { method: 'GET', workspaceId, signal });
    },
    saveMedia(payload, { workspaceId, signal } = {}) {
        return requestJson('/api/studio/media', { method: 'POST', workspaceId, signal, body: JSON.stringify(payload) });
    },
    patchMedia(id, patch) {
        return requestJson(`/api/studio/media/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) });
    },
    // 视频封面：浏览器取到的第一帧 JPEG 存到服务器，下次（尤其手机）直接加载小图，不用再解码视频
    saveMediaPoster(id, dataUrl) {
        return requestJson(`/api/studio/media/${encodeURIComponent(id)}/poster`, { method: 'PUT', body: JSON.stringify({ dataUrl }) });
    },
    deleteMedia(id) {
        return requestJson(`/api/studio/media/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },
    batchDeleteMedia(payload) {
        return requestJson('/api/studio/media/batch-delete', { method: 'POST', body: JSON.stringify(payload) });
    },
    cleanupOrphans() {
        return requestJson('/api/studio/media/cleanup-orphans', { method: 'POST', body: '{}' });
    },
    fetchComfyStats(baseUrl, background = false) {
        return requestJson('/api/studio/comfy-stats', { method: 'POST', body: JSON.stringify({ baseUrl }), background });
    },
    visionCompileDirector(payload) {
        return requestJson('/api/studio/director/vision-compile', { method: 'POST', body: JSON.stringify(payload) });
    },

    // ---------- 自定义 UI 主题 ----------
    listThemes() {
        return requestJson('/api/studio/themes', { method: 'GET' });
    },
    saveTheme(theme) {
        return requestJson('/api/studio/themes', { method: 'POST', body: JSON.stringify(theme) });
    },
    deleteTheme(id) {
        return requestJson(`/api/studio/themes/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },

    // ---------- RP 分镜预设 / 角色卡 / 对话历史 ----------
    listRpPresets() {
        return requestJson('/api/studio/rp/presets', { method: 'GET' });
    },
    saveRpPreset(preset) {
        return requestJson('/api/studio/rp/presets', { method: 'POST', body: JSON.stringify(preset) });
    },
    deleteRpPreset(id) {
        return requestJson(`/api/studio/rp/presets/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },

    listRpCharacters() {
        return requestJson('/api/studio/rp/characters', { method: 'GET' });
    },
    saveRpCharacter(character) {
        return requestJson('/api/studio/rp/characters', { method: 'POST', body: JSON.stringify(character) });
    },
    deleteRpCharacter(id) {
        return requestJson(`/api/studio/rp/characters/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },

    // 世界书（Lorebook）
    listWorldBooks() {
        return requestJson('/api/studio/rp/worldbooks', { method: 'GET' });
    },
    saveWorldBook(book) {
        return requestJson('/api/studio/rp/worldbooks', { method: 'POST', body: JSON.stringify(book) });
    },
    importWorldBook(data, name) {
        return requestJson('/api/studio/rp/worldbooks/import', { method: 'POST', body: JSON.stringify({ data, name }) });
    },
    deleteWorldBook(id) {
        return requestJson(`/api/studio/rp/worldbooks/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },
    /** 返回导出的 JSON 文本；format: 'st'（SillyTavern）或 'qin'。 */
    async exportWorldBook(id, format = 'st') {
        const response = await fetch(`/api/studio/rp/worldbooks/${encodeURIComponent(id)}/export?format=${format === 'qin' ? 'qin' : 'st'}`, {
            credentials: 'same-origin', headers: workspaceHeaders(),
        });
        if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || `导出失败 (${response.status})`);
        return response.text();
    },

    listRpChats(charId) {
        return requestJson(`/api/studio/rp/characters/${encodeURIComponent(charId)}/chats`, { method: 'GET' });
    },
    getRpChat(charId, chatId) {
        return requestJson(`/api/studio/rp/characters/${encodeURIComponent(charId)}/chats/${encodeURIComponent(chatId)}`, { method: 'GET' });
    },
    saveRpChat(charId, chat, workspaceId) {
        return requestJson(`/api/studio/rp/characters/${encodeURIComponent(charId)}/chats`, { method: 'POST', body: JSON.stringify(chat), workspaceId });
    },
    branchRpChat(charId, chatId, messageId, title, workspaceId) {
        return requestJson(`/api/studio/rp/characters/${encodeURIComponent(charId)}/chats/${encodeURIComponent(chatId)}/branch`, {
            method: 'POST', body: JSON.stringify({ messageId, title }), workspaceId,
        });
    },
    setRpMediaError({ characterId, chatId, workspaceId, messageId, cardKey }, failure, finishedAt, { completedRemoteTaskId, completedRemoteTaskKind } = {}) {
        return requestJson(`/api/studio/rp/characters/${encodeURIComponent(characterId)}/chats/${encodeURIComponent(chatId)}/media-error`, {
            method: 'POST', workspaceId, body: JSON.stringify({ messageId, cardKey, failure, finishedAt, completedRemoteTaskId, completedRemoteTaskKind }),
        });
    },
    updateRpMediaHistory({ characterId, chatId, workspaceId, messageId, cardKey }, change) {
        return requestJson(`/api/studio/rp/characters/${encodeURIComponent(characterId)}/chats/${encodeURIComponent(chatId)}/media-history`, {
            method: 'POST', workspaceId, body: JSON.stringify({ ...change, messageId, cardKey }),
        });
    },
    attachRpRefinement(source, itemId) {
        const { characterId, chatId, workspaceId, messageId, cardKey, sourceItemId } = source;
        return requestJson(`/api/studio/rp/characters/${encodeURIComponent(characterId)}/chats/${encodeURIComponent(chatId)}/refinements`, {
            method: 'POST',
            body: JSON.stringify({ messageId, cardKey, sourceItemId, itemId }),
            workspaceId,
        });
    },
    deleteRpChat(charId, chatId) {
        return requestJson(`/api/studio/rp/characters/${encodeURIComponent(charId)}/chats/${encodeURIComponent(chatId)}`, { method: 'DELETE' });
    },

    // ---------- 大语言模型 LLM 代理 ----------
    fetchLlmModels(payload) {
        return requestJson('/api/studio/llm/models', { method: 'POST', body: JSON.stringify(payload) });
    },

    // ---------- 云端图视中转站代理 (SSE 进度流 + 服务端免 CORS 落盘) ----------
    importCloudProtocol(source, { workspaceId, signal } = {}) {
        return requestCloudProtocol('import', { method: 'POST', workspaceId, signal, body: JSON.stringify({ source }) });
    },
    exportCloudProtocol(profile, kind, { workspaceId } = {}) {
        return requestCloudProtocol('export', { method: 'POST', workspaceId, body: JSON.stringify({ profile, kind }) });
    },
    listCloudMediaTasks(kind, profileId, { workspaceId } = {}) {
        const query = new URLSearchParams({ kind, profileId });
        return requestJson(`/api/studio/cloud/tasks?${query}`, { workspaceId });
    },
    listMupixartTasks(profileId) {
        const query = profileId ? `?profileId=${encodeURIComponent(profileId)}` : '';
        return requestJson(`/api/studio/cloud/mupixart/tasks${query}`);
    },

    async runCloudMediaTask(kind, payload, { onProgress, signal, workspaceId } = {}) {
        const endpoint = kind === 'video' ? '/api/studio/cloud/video' : '/api/studio/cloud/image';
        const resp = await fetch(endpoint, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', ...workspaceHeaders(workspaceId) },
            body: JSON.stringify(payload),
            signal,
        });
        if (!resp.ok) {
            const errTxt = await resp.text().catch(() => '');
            let msg = errTxt;
            try {
                msg = JSON.parse(errTxt)?.error || errTxt;
            } catch {
                // ignore
            }
            throw checkStudioTrust(resp, new Error(msg || `云端中转请求失败 (${resp.status})`));
        }
        const reader = resp.body.getReader();
        const dec = new TextDecoder('utf-8');
        let buffer = '';
        let finalItem = null;
        let blockedOrigin;
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += dec.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || '';
            for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line.startsWith('data:')) continue;
                const dataStr = line.slice(5).trim();
                if (!dataStr) continue;
                let obj;
                try {
                    obj = JSON.parse(dataStr);
                } catch {
                    continue;
                }
                if (obj.type === 'studio_origin_blocked') {
                    blockedOrigin = notifyBlockedOrigin(obj.origin);
                } else if (obj.type === 'progress') {
                    onProgress?.({ stage: 'cloud', percent: obj.percent, detail: obj.detail, remoteTaskId: obj.remoteTaskId,
                        remoteTaskPhase: obj.remoteTaskPhase });
                } else if (obj.type === 'error') {
                    const error = new Error(obj.error || '云端中转生成失败');
                    if (blockedOrigin) error.blockedOrigin = blockedOrigin;
                    if (obj.remoteTaskTerminal) error.remoteTaskTerminal = true;
                    if (obj.remoteTaskId) error.remoteTaskId = obj.remoteTaskId;
                    if (obj.remoteTaskPhase) error.remoteTaskPhase = obj.remoteTaskPhase;
                    throw error;
                } else if (obj.type === 'done' && obj.item) {
                    finalItem = obj.item;
                }
            }
        }
        if (!finalItem) {
            throw new Error('云端中转连接已结束，但未返回成图或视频结果');
        }
        return finalItem;
    },

    // ---------- AI 伙伴 / 节点工坊 / 技能包 / 本地工作流库 ----------
    agentListSkills() {
        return requestJson('/api/studio/agent/skills', { method: 'GET' });
    },
    agentGetSkill(id) {
        return requestJson(`/api/studio/agent/skills/${encodeURIComponent(id)}`, { method: 'GET' });
    },
    agentSaveSkills(skills) {
        return requestJson('/api/studio/agent/skills', { method: 'POST', body: JSON.stringify({ skills }) });
    },
    agentDeleteSkill(id) {
        return requestJson(`/api/studio/agent/skills/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },
    agentListSessions(kind = '') {
        return requestJson(`/api/studio/agent/sessions?kind=${encodeURIComponent(kind)}`, { method: 'GET' });
    },
    agentCreateSession(payload) {
        return requestJson('/api/studio/agent/sessions', { method: 'POST', body: JSON.stringify(payload || {}) });
    },
    agentGetSession(id, { signal, workspaceId } = {}) {
        return requestJson(`/api/studio/agent/sessions/${encodeURIComponent(id)}`, { method: 'GET', signal, workspaceId });
    },
    agentSessionActions(id, { signal, workspaceId } = {}) {
        return requestJson(`/api/studio/agent/sessions/${encodeURIComponent(id)}/actions`, { method: 'GET', cache: 'no-store', signal, workspaceId });
    },
    agentPatchSession(id, patch) {
        return requestJson(`/api/studio/agent/sessions/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) });
    },
    agentDeleteSession(id) {
        return requestJson(`/api/studio/agent/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },
    agentStopSession(id) {
        return requestJson(`/api/studio/agent/sessions/${encodeURIComponent(id)}/stop`, { method: 'POST', body: '{}' });
    },
    agentPermissions(workspaceId) {
        return requestJson('/api/studio/agent/permissions', { method: 'GET', workspaceId });
    },
    agentSetPermissions(settings, workspaceId) {
        return requestJson('/api/studio/agent/permissions', { method: 'POST', body: JSON.stringify(settings), workspaceId });
    },
    agentActions(workspaceId, { pending = false } = {}) {
        return requestJson(`/api/studio/agent/actions${pending ? '?pending=1' : ''}`, { method: 'GET', workspaceId });
    },
    agentDecideAction(id, decision, workspaceId) {
        return requestJson(`/api/studio/agent/actions/${encodeURIComponent(id)}/decision`, { method: 'POST', body: JSON.stringify({ decision }), workspaceId });
    },
    agentCancelAction(id, workspaceId) {
        return requestJson(`/api/studio/agent/actions/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}', workspaceId });
    },
    agentUploadAttachment(id, payload) {
        return requestJson(`/api/studio/agent/sessions/${encodeURIComponent(id)}/attachments`, { method: 'POST', body: JSON.stringify(payload) });
    },
    agentListWorkflows() {
        return requestJson('/api/studio/agent/workflows', { method: 'GET' });
    },
    agentGetWorkflow(id) {
        return requestJson(`/api/studio/agent/workflows/${encodeURIComponent(id)}`, { method: 'GET' });
    },
    agentSaveWorkflow(payload) {
        return requestJson('/api/studio/agent/workflows', { method: 'POST', body: JSON.stringify(payload) });
    },
    agentDeleteWorkflow(id) {
        return requestJson(`/api/studio/agent/workflows/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },
    agentListMemory() {
        return requestJson('/api/studio/agent/memory', { method: 'GET' });
    },
    agentAddMemory(text) {
        return requestJson('/api/studio/agent/memory', { method: 'POST', body: JSON.stringify({ text }) });
    },
    agentDeleteMemory(id) {
        return requestJson(`/api/studio/agent/memory/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },
    agentListRuns(params = {}) {
        const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v)).toString();
        return requestJson(`/api/studio/agent/runs?${q}`, { method: 'GET' });
    },
    agentGetRunGraph(id) {
        return requestJson(`/api/studio/agent/runs/${encodeURIComponent(id)}/graph`, { method: 'GET' });
    },
    agentTrustedOrigins() {
        return requestJson('/api/studio/agent/trusted-origins', { method: 'GET' });
    },
    agentAddTrustedOrigin(origin) {
        return requestJson('/api/studio/agent/trusted-origins', { method: 'POST', body: JSON.stringify({ origin }) });
    },
    agentRemoveTrustedOrigin(origin) {
        return requestJson('/api/studio/agent/trusted-origins', { method: 'DELETE', body: JSON.stringify({ origin }) });
    },
    agentMcpInfo() {
        return requestJson('/api/studio/agent/mcp-info', { method: 'GET' });
    },
    agentIssueMcpToken() {
        return requestJson('/api/studio/agent/mcp-token', { method: 'POST', body: '{}' });
    },
    // ComfyUI SSH 隐私实例（仅工作室主机上的管理员可用）
    comfyPrivateState(probe = false) {
        return requestJson(`/api/studio/comfy-private/state${probe ? '?probe=1' : ''}`, { method: 'GET' });
    },
    comfyPrivateStart(payload) {
        return requestJson('/api/studio/comfy-private/start', { method: 'POST', body: JSON.stringify(payload) });
    },
    comfyPrivateStop(payload = {}) {
        return requestJson('/api/studio/comfy-private/stop', { method: 'POST', body: JSON.stringify(payload) });
    },
    comfyPrivateLog() {
        return requestJson('/api/studio/comfy-private/log', { method: 'GET' });
    },
    comfyObjectInfo(url, force = false) {
        return requestJson(`/api/studio/comfy/object-info?url=${encodeURIComponent(url || '')}${force ? '&force=1' : ''}`, { method: 'GET' });
    },
    comfyUploadImage(payload, { workspaceId, signal } = {}) {
        return requestJson('/api/studio/comfy/upload-image', { method: 'POST', body: JSON.stringify(payload), workspaceId, signal });
    },
    comfyStatus(url) {
        return requestJson(`/api/studio/comfy/status?url=${encodeURIComponent(url || '')}`, { method: 'GET' });
    },
    /** 通用 SSE POST：逐条回调 onEvent，有结束事件的任务用它区分正常完成和连接中断。 */
    async streamSse(url, payload, { onEvent, signal, terminalTypes } = {}) {
        const resp = await fetch(url, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', ...workspaceHeaders() },
            body: JSON.stringify(payload || {}),
            signal,
        });
        if (!resp.ok) {
            const t = await resp.text().catch(() => '');
            let msg = t;
            try {
                msg = JSON.parse(t)?.error || t;
            } catch {
                // ignore
            }
            throw checkStudioTrust(resp, Object.assign(new Error(msg || `请求失败 (${resp.status})`), { status: resp.status }));
        }
        const reader = resp.body.getReader();
        const dec = new TextDecoder('utf-8');
        let buffer = '';
        let terminal;
        try {
            while (true) {
                const { done, value } = await reader.read().catch(error => {
                    if (signal?.aborted) throw signal.reason;
                    throw new Error('与工作室的连接在任务执行时中断。', { cause: error });
                });
                buffer += done ? dec.decode() + '\n\n' : dec.decode(value, { stream: true });
                const blocks = buffer.split(/\r?\n\r?\n/);
                buffer = blocks.pop() || '';
                for (const block of blocks) {
                    const line = block.split(/\r?\n/).find(l => l.startsWith('data:'));
                    if (!line) continue;
                    const event = JSON.parse(line.slice(5).trim());
                    if (event?.type === 'studio_origin_blocked') {
                        notifyBlockedOrigin(event.origin);
                        continue;
                    }
                    onEvent?.(event);
                    if (terminalTypes?.includes(event?.type)) terminal = event;
                }
                if (done || terminal) break;
            }
        } finally {
            await reader.cancel().catch(() => {});
            reader.releaseLock();
        }
        if (!terminal && terminalTypes) throw Object.assign(new Error('与工作室的连接提前结束，未收到本轮结束状态。'), { code: 'STUDIO_STREAM_INCOMPLETE' });
        return terminal;
    },
    agentChat(sessionId, payload, opts) {
        return this.streamSse(`/api/studio/agent/sessions/${encodeURIComponent(sessionId)}/chat`, payload, { ...opts, terminalTypes: ['done', 'error'] });
    },
    agentRun(payload, opts) {
        return this.streamSse('/api/studio/agent/run', payload, { ...opts, terminalTypes: ['result', 'error'] });
    },

    async streamLlmChat(payload, { onDelta, onReasoning, onUsage, onToolCalls, signal } = {}) {
        const resp = await fetch('/api/studio/llm/chat', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', ...workspaceHeaders() },
            body: JSON.stringify(payload),
            signal,
        });
        if (!resp.ok) {
            const errTxt = await resp.text().catch(() => '');
            let data;
            try {
                data = JSON.parse(errTxt);
            } catch {
                // 网络代理可能直接返回文本。
            }
            const message = data?.error || `对话 API 请求失败（HTTP ${resp.status}）`;
            throw checkStudioTrust(resp, Object.assign(new Error(message), { detail: data?.detail || [`工作室 HTTP ${resp.status}`, data?.error || errTxt].filter(Boolean).join('\n') }));
        }
        const reader = resp.body.getReader();
        const dec = new TextDecoder('utf-8');
        let buffer = '';
        let fullText = '';
        let completed = false;
        let hasToolCalls = false;
        while (true) {
            const { done, value } = await reader.read();
            buffer += done ? dec.decode() + '\n' : dec.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || '';
            for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line.startsWith('data:')) continue;
                const dataStr = line.slice(5).trim();
                if (!dataStr) continue;
                const obj = JSON.parse(dataStr);
                if (obj.type === 'studio_origin_blocked') {
                    notifyBlockedOrigin(obj.origin);
                    continue;
                }
                if (obj.error) throw Object.assign(new Error(obj.error), { detail: obj.detail });
                if (obj.done) completed = true;
                if (Object.hasOwn(obj, 'usage')) onUsage?.(obj.usage);
                if (obj.toolCalls?.length) {
                    hasToolCalls = true;
                    onToolCalls?.(obj.toolCalls);
                }
                if (typeof obj.reasoning === 'string') onReasoning?.(obj.reasoning);
                if (obj.delta) {
                    fullText += obj.delta;
                    onDelta?.(obj.delta, fullText);
                }
            }
            if (done) break;
        }
        if (!completed) throw new Error('模型输出连接提前结束，请重试');
        if (!fullText.trim() && !hasToolCalls) throw new Error('本次请求结束，但没有收到模型正文，请重试或切换模型');
        return fullText;
    },
};
