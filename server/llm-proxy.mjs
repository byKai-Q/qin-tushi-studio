/**
 * Qin图视工作室 —— 大语言模型（LLM）免 CORS 代理与实时 SSE 流式引擎
 * 支持：
 * 1. OpenAI 兼容协议（DeepSeek / OpenRouter / SiliconFlow / Claude 中转 / 本地 Ollama / vLLM 等）
 * 2. Google Gemini 原生协议（generativelanguage.googleapis.com）
 * 3. /models 列表自动拉取与连通性检测
 * 4. SSE 流式逐字输出（规范化为统一的 `data: {"delta":"..."}` 与 `data: {"done":true}` 事件）
 */

import { fetchUpstream as fetch } from './outbound-policy.mjs';
import { redactDiagnostic } from '../public/js/core/error-diagnostics.js';
import { GEMINI_EMPTY_CONVERSATION, groupGeminiMessages } from '../public/js/core/llm-messages.js';
import { normalizeSamplingValue } from '../public/js/core/llm-sampling.js';

function writeSse(res, obj) {
    res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function startChatStream(res) {
    res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
        Connection: 'keep-alive',
    });
    res.flushHeaders();
    // 推理期间可能很久没有正文，SSE 注释让下游代理保持连接。
    const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
    res.once('close', () => clearInterval(heartbeat));
}

export async function fetchLlmModels({ provider = 'openai_compat', baseUrl = '', apiKey = '' }) {
    const cleanKey = String(apiKey || '').trim();
    if (provider === 'gemini') {
        if (!cleanKey) throw new Error('请先填写 Gemini API Key');
        const root = String(baseUrl || 'https://generativelanguage.googleapis.com').trim().replace(/\/+$/, '');
        const resp = await fetch(`${root}/v1beta/models?key=${encodeURIComponent(cleanKey)}`, {
            signal: AbortSignal.timeout(15000),
        });
        if (!resp.ok) throw new Error(`拉取 Gemini 模型失败 (${resp.status}): ${await resp.text()}`);
        const json = await resp.json();
        return (json.models || [])
            .map(m => String(m.name || '').replace(/^models\//, ''))
            .filter(Boolean);
    }

    const root = String(baseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
    const headers = {};
    if (cleanKey) headers.Authorization = `Bearer ${cleanKey}`;
    const resp = await fetch(`${root}/models`, {
        headers,
        signal: AbortSignal.timeout(15000),
    });
    if (!resp.ok) throw new Error(`拉取模型列表失败 (${resp.status}): ${await resp.text()}`);
    const json = await resp.json();
    return (json.data || json.models || [])
        .map(m => (typeof m === 'string' ? m : m.id || m.name))
        .filter(Boolean)
        .sort();
}

/**
 * 流式或非流式转发对话请求至上游 LLM，并统一向浏览器推送 SSE 事件流
 */
export async function streamLlmChat(req, res, payload) {
    const {
        provider = 'openai_compat',
        baseUrl = '',
        apiKey = '',
        model = '',
        messages = [],
        temperature: rawTemperature,
        top_p: rawTopP,
        max_tokens = 2048,
        stream = true,
        showReasoning = false,
    } = payload || {};

    const cleanKey = String(apiKey || '').trim();
    const cleanModel = String(model || '').trim();
    const temperature = normalizeSamplingValue(rawTemperature, 0.85);
    const topP = normalizeSamplingValue(rawTopP, 0.92);
    if (!cleanModel) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ error: '请先在 LLM API 设置中选择或填写模型名称' }));
    }

    req.setTimeout(0);
    res.setTimeout(0);

    const abortController = new AbortController();
    // 分镜预设允许数万输出 token，长回复需要超过通用下载的两分钟时限。
    const chatLimits = { timeoutMs: 15 * 60_000 };
    res.once('close', () => {
        if (!res.writableEnded) abortController.abort();
    });

    if (provider === 'gemini') {
        if (!cleanKey) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            return res.end(JSON.stringify({ error: '缺少 Gemini API Key' }));
        }
        const root = String(baseUrl || 'https://generativelanguage.googleapis.com').trim().replace(/\/+$/, '');
        const { system, conversation } = groupGeminiMessages(messages);
        const joinedText = list => list.map(message => String(message.content)).join('\n\n');
        const contents = conversation.map(({ role, messages: group }) => ({ role, parts: [{ text: joinedText(group) }] }));
        if (contents.length === 0) {
            contents.push({ role: 'user', parts: [{ text: GEMINI_EMPTY_CONVERSATION }] });
        }

        const body = {
            contents,
            generationConfig: {
                temperature,
                topP,
                maxOutputTokens: Number(max_tokens) || 2048,
            },
        };
        if (system.length > 0) {
            body.systemInstruction = { parts: [{ text: joinedText(system) }] };
        }
        if (showReasoning === true) body.generationConfig.thinkingConfig = { includeThoughts: true };

        const action = stream ? 'streamGenerateContent?alt=sse&' : 'generateContent?';
        const endpoint = `${root}/v1beta/models/${encodeURIComponent(cleanModel)}:${action}key=${encodeURIComponent(cleanKey)}`;

        const upstream = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: abortController.signal,
        }, chatLimits);

        return relayChatResponse(upstream, res, { stream, provider, cleanKey, showReasoning });
    }

    // OpenAI 兼容协议
    const root = String(baseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
    const endpoint = root.endsWith('/chat/completions') ? root : `${root}/chat/completions`;
    const headers = { 'Content-Type': 'application/json' };
    if (cleanKey) headers.Authorization = `Bearer ${cleanKey}`;

    const upstream = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
            model: cleanModel,
            messages: messages.map(m => ({ role: m.role || 'user', content: String(m.content || '') })),
            temperature,
            top_p: topP,
            max_tokens: Number(max_tokens) || 2048,
            stream: Boolean(stream),
        }),
        signal: abortController.signal,
    }, chatLimits);

    return relayChatResponse(upstream, res, { stream, provider, cleanKey, showReasoning });
}

async function relayChatResponse(upstream, res, { stream, provider, cleanKey, showReasoning }) {
    let requestId = upstream.headers.get('x-request-id') || upstream.headers.get('request-id');
    let finishReason = '';
    let hasText = false;
    let sawReasoning = false;
    const isGemini = provider === 'gemini';
    const diagnostic = reason => redactDiagnostic([
        `上游 HTTP ${upstream.status}`, requestId && `请求 ID：${requestId}`,
        finishReason && `结束原因：${finishReason}`, sawReasoning && '已收到模型思考片段', reason,
    ].filter(Boolean).join('\n'), [cleanKey]).slice(0, 4000);

    if (!upstream.ok) {
        const raw = await upstream.text().catch(() => '');
        let reason = raw;
        try {
            const data = JSON.parse(raw);
            reason = data.error?.message || data.message || (typeof data.error === 'string' && data.error) || data.error?.code || '';
        } catch { /* 代理也可能直接返回纯文本错误。 */ }
        res.writeHead(upstream.status, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ error: `对话 API 请求失败（HTTP ${upstream.status}）`, detail: diagnostic(reason) }));
    }

    function relayEvent(data) {
        requestId ||= data.id || data.responseId;
        if (data.error) throw new Error(data.error.message || (typeof data.error === 'string' && data.error) || '上游返回错误');
        const choice = data.choices?.[0];
        const message = choice?.delta || choice?.message;
        const candidate = data.candidates?.[0];
        const parts = candidate?.content?.parts || [];
        finishReason = choice?.finish_reason || candidate?.finishReason || data.promptFeedback?.blockReason || finishReason;
        const reasoning = isGemini ? parts.filter(p => p.thought === true && typeof p.text === 'string').map(p => p.text).join('') : message?.reasoning_content;
        if (typeof reasoning === 'string' && reasoning) {
            sawReasoning = true;
            if (showReasoning === true) writeSse(res, { reasoning });
        }
        const content = isGemini ? parts.filter(p => !p.thought).map(p => p.text || '').join('') : message?.content;
        if (typeof content === 'string' && content) {
            hasText ||= Boolean(content.trim());
            writeSse(res, { delta: content });
        }
    }

    startChatStream(res);
    try {
        const isJson = !stream || upstream.headers.get('content-type')?.includes('application/json');
        if (isJson) {
            relayEvent(await upstream.json());
        } else {
            const done = await pipeSseStream(upstream.body, relayEvent);
            if (!done && !finishReason) throw new Error('上游连接已结束，未收到流结束标记或模型结束原因');
        }
        if (!hasText) throw new Error('上游响应已结束，没有返回可显示的正文');
        if (['length', 'MAX_TOKENS', 'content_filter', 'SAFETY'].includes(finishReason)) {
            throw new Error(`模型提前结束了回复（${finishReason}）`);
        }
        writeSse(res, { done: true });
    } catch (err) {
        if (!res.destroyed) {
            const message = err instanceof SyntaxError ? '上游返回的响应格式无效' : err.name === 'TimeoutError' ? '对话 API 请求超时' : err.message || '读取上游输出失败';
            writeSse(res, { error: redactDiagnostic(message, [cleanKey]).slice(0, 250), detail: diagnostic(message) });
        }
    }
    res.end();
}

async function pipeSseStream(readable, relayEvent) {
    const reader = readable.getReader();
    const dec = new TextDecoder('utf-8');
    let buffer = '';
    try {
        while (true) {
            const { done, value } = await reader.read();
            buffer += done ? dec.decode() + '\n' : dec.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || '';
            for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line.startsWith('data:')) continue;
                const dataStr = line.slice(5).trim();
                if (dataStr === '[DONE]') return true;
                if (dataStr) relayEvent(JSON.parse(dataStr));
            }
            if (done) return false;
        }
    } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}
