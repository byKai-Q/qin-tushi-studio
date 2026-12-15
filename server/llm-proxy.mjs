/**
 * Qin图视工作室 —— 大语言模型（LLM）免 CORS 代理与实时 SSE 流式引擎
 * 支持：
 * 1. OpenAI 兼容协议（DeepSeek / OpenRouter / SiliconFlow / Claude 中转 / 本地 Ollama / vLLM 等）
 * 2. Google Gemini 原生协议（generativelanguage.googleapis.com）
 * 3. Anthropic 原生 Messages 协议
 * 4. 模型列表及统一 SSE 事件
 */

import { fetchUpstream as fetch } from './outbound-policy.mjs';
import { redactDiagnostic } from '../public/js/core/error-diagnostics.js';
import { GEMINI_EMPTY_CONVERSATION, formatConversationSystemNote, groupGeminiMessages, mapOpenAiConversationMessage } from '../public/js/core/llm-messages.js';
import { normalizeSamplingValue } from '../public/js/core/llm-sampling.js';
import {
    createLlmSessionKey, decodeAnthropicMessage, fetchAnthropicMessages, fetchAnthropicModels, fetchGeminiContent,
    fetchOpenAiChat, geminiEndpoint, mergeLlmUsageFields, normalizeLlmUsage, openAiModelsEndpoint, pipeSseStream,
} from './llm-protocol.mjs';

function writeSse(res, obj) {
    res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function startChatStream(res) {
    res.studioEventStream = true;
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
    if (provider === 'anthropic') return fetchAnthropicModels({ baseUrl, apiKey: cleanKey });
    if (provider === 'gemini') {
        if (!cleanKey) throw new Error('请先填写 Gemini API Key');
        const resp = await fetch(geminiEndpoint(baseUrl, 'models', cleanKey), {
            signal: AbortSignal.timeout(15000),
        });
        if (!resp.ok) throw new Error(`拉取 Gemini 模型失败 (${resp.status}): ${redactDiagnostic(await resp.text(), [cleanKey])}`);
        const json = await resp.json();
        return (json.models || [])
            .map(m => String(m.name || '').replace(/^models\//, ''))
            .filter(Boolean);
    }

    const endpoint = openAiModelsEndpoint(baseUrl);
    const headers = {};
    if (cleanKey) headers.Authorization = `Bearer ${cleanKey}`;
    const resp = await fetch(endpoint, {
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
export async function streamLlmChat(req, res, payload, { accountId } = {}) {
    const {
        provider = 'openai_compat',
        apiKey = '',
        model = '',
        messages = [],
        tools,
        tool_choice,
        chatId,
        cacheFriendly = false,
        stableHistory = false,
        temperature: rawTemperature,
        top_p: rawTopP,
        max_tokens = 2048,
        stream = true,
        showReasoning = false,
    } = payload || {};

    const cleanKey = String(apiKey || '').trim();
    const cleanModel = String(model || '').trim();
    const profile = { ...payload, apiKey: cleanKey, model: cleanModel };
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
    const requestOptions = {
        signal: abortController.signal,
        limits: chatLimits,
        sessionKey: createLlmSessionKey('storyboard', accountId, chatId),
    };
    const outputOptions = { stream, provider, cleanKey, showReasoning };
    const maxTokens = Number(max_tokens) || 2048;

    if (provider === 'gemini') {
        if (!cleanKey) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            return res.end(JSON.stringify({ error: '缺少 Gemini API Key' }));
        }
        const { system, conversation } = groupGeminiMessages(messages, { cacheFriendly });
        const toGeminiParts = content => {
            if (!Array.isArray(content)) {
                const text = String(content ?? '');
                return text ? [{ text }] : [];
            }
            return content.flatMap(block => {
                if (block?.type === 'text') return block.text ? [{ text: String(block.text) }] : [];
                if (block?.type === 'image_url') {
                    const url = block.image_url?.url || '';
                    const match = /^data:(image\/[^;,]+);base64,([\s\S]+)$/i.exec(url);
                    if (match) return [{ inlineData: { mimeType: match[1], data: match[2] } }];
                }
                return [];
            });
        };
        const joinedText = list => list.map(message => toGeminiParts(message.content).map(p => p.text || '').filter(Boolean).join('\n')).filter(Boolean).join('\n\n');
        const contents = conversation.map(({ role, messages: group }) => {
            const hasMedia = group.some(message => Array.isArray(message.content));
            if (hasMedia || cacheFriendly || stableHistory === true) {
                return { role, parts: group.flatMap(message => toGeminiParts(message.content)) };
            }
            return { role, parts: [{ text: joinedText(group) }] };
        }).filter(entry => entry.parts.length > 0);
        if (contents.length === 0) {
            contents.push({ role: 'user', parts: [{ text: GEMINI_EMPTY_CONVERSATION }] });
        }

        const body = {
            contents,
            generationConfig: {
                temperature,
                topP,
                maxOutputTokens: maxTokens,
            },
        };
        if (system.length > 0) {
            body.systemInstruction = { parts: [{ text: joinedText(system) }] };
        }
        if (showReasoning === true) body.generationConfig.thinkingConfig = { includeThoughts: true };

        return relayChatResponse(await fetchGeminiContent(profile, body, { ...requestOptions, stream }), res, outputOptions);
    }

    if (provider === 'anthropic') {
        const { system, conversation, stableHistoryBlockCount } = toAnthropicConversation(messages);
        const body = {
            model: cleanModel, max_tokens: maxTokens, stream: Boolean(stream),
            system, messages: conversation,
        };
        if (tools?.length) {
            body.tools = tools.map(tool => tool.type === 'function' && tool.function ? {
                name: tool.function.name,
                description: tool.function.description,
                input_schema: tool.function.parameters || { type: 'object', properties: {} },
            } : tool);
            if (tool_choice) body.tool_choice = anthropicToolChoice(tool_choice);
        }
        // Anthropic 部分模型会拒绝非默认采样值，使用原生默认值。
        const upstream = await fetchAnthropicMessages(profile, body, { ...requestOptions, stableHistoryBlockCount });
        return relayChatResponse(upstream, res, outputOptions);
    }

    const upstream = await fetchOpenAiChat(profile, {
        model: cleanModel,
        messages: messages.map(message => mapOpenAiConversationMessage(message, { cacheFriendly }))
            .map(({ role = 'user', content, tool_calls, tool_call_id, name }) => ({
                role,
                content: Array.isArray(content) || content === null ? content : String(content || ''),
                ...(tool_calls ? { tool_calls } : {}),
                ...(tool_call_id ? { tool_call_id } : {}),
                ...(name ? { name } : {}),
            })),
        ...(tools?.length ? { tools, ...(tool_choice ? { tool_choice } : {}) } : {}),
        temperature,
        top_p: topP,
        max_tokens: maxTokens,
        stream: Boolean(stream),
    }, { ...requestOptions, allowNonStreamingFallback: true });
    return relayChatResponse(upstream, res, outputOptions);
}

function anthropicToolChoice(choice) {
    if (choice === 'auto' || choice === 'none') return { type: choice };
    if (choice === 'required') return { type: 'any' };
    if (choice?.type === 'function' && choice.function?.name) return { type: 'tool', name: choice.function.name };
    return choice;
}

function parseToolArguments(value) {
    if (typeof value === 'string') return value.trim() ? JSON.parse(value) : {};
    return value || {};
}

function toAnthropicBlocks(content) {
    if (!Array.isArray(content)) return content ? [{ type: 'text', text: String(content) }] : [];
    return content.flatMap(block => {
        if (block.type === 'text') return block.text ? [{ type: 'text', text: block.text }] : [];
        if (block.type !== 'image_url') return [block];
        const url = block.image_url?.url;
        if (!url) return [];
        const image = /^data:(image\/[^;,]+);base64,([\s\S]+)$/.exec(url);
        const source = image ? { type: 'base64', media_type: image[1], data: image[2] } : { type: 'url', url };
        return [{ type: 'image', source }];
    });
}

function toAnthropicConversation(messages) {
    const system = [];
    const conversation = [];
    const latestTurn = messages.findLastIndex(message => message.role !== 'system' && message.promptPlacement !== 'conversation');
    const tailStart = latestTurn < 0 ? messages.length - 1 : latestTurn;
    let stableHistoryBlockCount = 0;
    let inTail = false;
    for (const [index, message] of messages.entries()) {
        const { role, content, promptPlacement } = message;
        if (role === 'system' && !conversation.length && promptPlacement !== 'conversation') {
            system.push(...toAnthropicBlocks(content));
            continue;
        }
        inTail ||= promptPlacement === 'conversation' || index >= tailStart;
        const mappedRole = role === 'assistant' ? 'assistant' : 'user';
        let parts;
        if (role === 'system') {
            parts = toAnthropicBlocks(content).map(block => block.type === 'text'
                ? { ...block, text: formatConversationSystemNote(block.text) } : block);
        } else if (role === 'tool') {
            parts = [{
                type: 'tool_result',
                tool_use_id: message.tool_call_id,
                content: typeof content === 'string' ? content : toAnthropicBlocks(content),
                ...(message.is_error === true ? { is_error: true } : {}),
            }];
        } else {
            parts = toAnthropicBlocks(content);
            for (const toolCall of message.tool_calls || []) {
                parts.push({
                    type: 'tool_use', id: toolCall.id, name: toolCall.function?.name,
                    input: parseToolArguments(toolCall.function?.arguments),
                });
            }
        }
        if (!parts.length) continue;
        if (!conversation.length && mappedRole === 'assistant') {
            conversation.push({ role: 'user', content: toAnthropicBlocks(GEMINI_EMPTY_CONVERSATION) });
            if (!inTail) stableHistoryBlockCount++;
        }
        const previous = conversation.at(-1);
        if (previous?.role === mappedRole) previous.content.push(...parts);
        else conversation.push({ role: mappedRole, content: parts });
        if (!inTail) stableHistoryBlockCount += parts.length;
    }
    if (!conversation.length) conversation.push({ role: 'user', content: toAnthropicBlocks(GEMINI_EMPTY_CONVERSATION) });
    return { system, conversation, stableHistoryBlockCount };
}

async function relayChatResponse(upstream, res, { stream, provider, cleanKey, showReasoning }) {
    let requestId = upstream.headers.get('x-request-id') || upstream.headers.get('request-id');
    let finishReason = '';
    let hasText = false;
    let sawReasoning = false;
    let usageFields;
    let toolCalls = [];
    const pendingTools = new Map();
    const anthropicBlocks = new Map();
    const isGemini = provider === 'gemini';
    const isAnthropic = provider === 'anthropic';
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

    function writeText(content, reasoning) {
        if (typeof reasoning === 'string' && reasoning) {
            sawReasoning = true;
            if (showReasoning === true) writeSse(res, { reasoning });
        }
        if (typeof content === 'string' && content) {
            hasText ||= Boolean(content.trim());
            writeSse(res, { delta: content });
        }
    }

    function relayAnthropicEvent(data) {
        switch (data.type) {
            case 'message_start':
                requestId ||= data.message?.id;
                usageFields = mergeLlmUsageFields(usageFields, data.message?.usage);
                break;
            case 'content_block_start': {
                const block = data.content_block;
                if (block?.type === 'tool_use') anthropicBlocks.set(data.index, { block, partialJson: '' });
                if (block?.type === 'text') writeText(block.text);
                if (block?.type === 'thinking') writeText('', block.thinking);
                break;
            }
            case 'content_block_delta': {
                const delta = data.delta;
                if (delta?.type === 'text_delta') writeText(delta.text);
                if (delta?.type === 'thinking_delta') writeText('', delta.thinking);
                if (delta?.type === 'input_json_delta') {
                    const tool = anthropicBlocks.get(data.index);
                    if (tool) tool.partialJson += delta.partial_json || '';
                }
                break;
            }
            case 'message_delta':
                finishReason = data.delta?.stop_reason || finishReason;
                break;
            case 'message_stop':
                return true;
            case 'message': {
                const decoded = decodeAnthropicMessage(data, { showReasoning: true });
                writeText(decoded.content, decoded.reasoning);
                finishReason = decoded.finishReason;
                toolCalls = decoded.toolCalls;
                break;
            }
            default:
                break;
        }
        return false;
    }

    function relayEvent(data) {
        requestId ||= data.id || data.responseId;
        if (data.error) throw new Error(data.error.message || (typeof data.error === 'string' && data.error) || '上游返回错误');
        usageFields = mergeLlmUsageFields(usageFields, isGemini ? data.usageMetadata : data.usage);
        if (isAnthropic) return relayAnthropicEvent(data);

        const choice = data.choices?.[0];
        const message = choice?.delta || choice?.message;
        const candidate = data.candidates?.[0];
        const parts = candidate?.content?.parts || [];
        finishReason = choice?.finish_reason || candidate?.finishReason || data.promptFeedback?.blockReason || finishReason;
        const reasoning = isGemini ? parts.filter(p => p.thought === true && typeof p.text === 'string').map(p => p.text).join('') : message?.reasoning_content;
        const content = isGemini ? parts.filter(p => !p.thought).map(p => p.text || '').join('')
            : Array.isArray(message?.content) ? message.content.map(part => part.text || '').join('') : message?.content;
        writeText(content, reasoning);
        for (const [index, call] of (message?.tool_calls || []).entries()) {
            const key = call.index ?? index;
            const previous = pendingTools.get(key) || { args: '' };
            if (call.id) previous.id = call.id;
            if (call.function?.name) previous.name = (previous.name || '') + call.function.name;
            if (typeof call.function?.arguments === 'string') previous.args += call.function.arguments;
            else if (call.function?.arguments) previous.args = call.function.arguments;
            pendingTools.set(key, previous);
        }
        return false;
    }

    startChatStream(res);
    try {
        const isJson = !stream || upstream.headers.get('content-type')?.includes('application/json');
        if (isJson) {
            const data = await upstream.json();
            relayEvent(isAnthropic && !data.type ? { ...data, type: 'message' } : data);
        } else {
            const done = await pipeSseStream(upstream.body, relayEvent);
            if (!done && (isAnthropic || !finishReason)) throw new Error('上游连接已结束，未收到流结束标记或模型结束原因');
        }
        if (anthropicBlocks.size) {
            toolCalls = Array.from(anthropicBlocks.entries()).sort(([a], [b]) => a - b).map(([, { block, partialJson }]) => ({
                id: block.id, name: block.name, args: partialJson ? parseToolArguments(partialJson) : block.input || {},
            }));
        } else if (pendingTools.size) {
            toolCalls = Array.from(pendingTools.entries()).sort(([a], [b]) => a - b).map(([, call]) => ({
                ...call, args: parseToolArguments(call.args),
            }));
        }
        if (!hasText && !toolCalls.length) throw new Error('上游响应已结束，没有返回可显示的正文');
        if (['length', 'MAX_TOKENS', 'max_tokens', 'content_filter', 'SAFETY', 'refusal'].includes(finishReason)) {
            throw new Error(`模型提前结束了回复（${finishReason}）`);
        }
        const usage = normalizeLlmUsage(provider, usageFields);
        if (toolCalls.length) writeSse(res, { toolCalls });
        writeSse(res, { done: true, ...(usage ? { usage } : {}) });
    } catch (err) {
        if (!res.destroyed) {
            const message = err instanceof SyntaxError ? '上游返回的响应格式无效' : err.name === 'TimeoutError' ? '对话 API 请求超时' : err.message || '读取上游输出失败';
            writeSse(res, { error: redactDiagnostic(message, [cleanKey]).slice(0, 250), detail: diagnostic(message) });
        }
    }
    res.end();
}
