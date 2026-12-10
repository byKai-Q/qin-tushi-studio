import { createHash } from 'node:crypto';
import { fetchUpstream } from './outbound-policy.mjs';
import { redactDiagnostic } from '../public/js/core/error-diagnostics.js';
import { asChatResponse, buildResponsesBody, canUseResponses, isConvertedResponse } from './openai-responses.mjs';

const OPENAI_ORIGIN = 'https://api.openai.com';
const ANTHROPIC_ORIGIN = 'https://api.anthropic.com';
const GEMINI_ORIGIN = 'https://generativelanguage.googleapis.com';
const REJECTED_FEATURES_TTL_MS = 15 * 60_000;
const rejectedOpenAiFeatures = new Map();
const openAiRequestInfo = new WeakMap();

export function getOpenAiRequestInfo(response) {
    return openAiRequestInfo.get(response);
}

export function readLlmRequestInfo(response, api) {
    const raw = response.headers.get('x-oneapi-request-id') || response.headers.get('x-request-id') || response.headers.get('request-id') || '';
    return { api, requestId: raw.slice(0, 128).replace(/[^a-z0-9_.:-]/gi, '') };
}

function recordOpenAiRequest(response, api) {
    openAiRequestInfo.set(response, readLlmRequestInfo(response, api));
    return response;
}

export function createLlmSessionKey(scope, accountId, sessionId) {
    if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 256) return undefined;
    const prefix = String(scope || 'chat').replace(/[^a-z0-9_-]/gi, '').slice(0, 12) || 'chat';
    const digest = createHash('sha256').update(JSON.stringify([scope, accountId, sessionId])).digest('hex');
    return `${prefix}:${digest.slice(0, 48)}`;
}

function tokenCount(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function normalizeLlmUsage(provider, raw) {
    let inputTokens, cacheReadTokens, cacheWriteTokens;
    if (provider === 'anthropic') {
        const uncached = tokenCount(raw?.input_tokens);
        cacheReadTokens = tokenCount(raw?.cache_read_input_tokens);
        cacheWriteTokens = tokenCount(raw?.cache_creation_input_tokens);
        inputTokens = uncached === null ? null : uncached + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
    } else if (provider === 'gemini') {
        inputTokens = tokenCount(raw?.promptTokenCount);
        cacheReadTokens = tokenCount(raw?.cachedContentTokenCount);
        cacheWriteTokens = null;
    } else {
        inputTokens = tokenCount(raw?.prompt_tokens) ?? tokenCount(raw?.input_tokens);
        cacheReadTokens = tokenCount(raw?.prompt_tokens_details?.cached_tokens)
            ?? tokenCount(raw?.prompt_cache_hit_tokens)
            ?? tokenCount(raw?.input_tokens_details?.cached_tokens);
        cacheWriteTokens = tokenCount(raw?.prompt_tokens_details?.cache_write_tokens)
            ?? tokenCount(raw?.input_tokens_details?.cache_write_tokens);
    }
    if (inputTokens === null && cacheReadTokens === null && cacheWriteTokens === null) return null;
    return { inputTokens, cacheReadTokens, cacheWriteTokens };
}

// 流式 usage 是累计快照，有些事件只更新输出 token 或个别字段。
export function mergeLlmUsageFields(previous, update) {
    if (!update || typeof update !== 'object') return previous;
    const next = { ...previous };
    for (const [key, value] of Object.entries(update)) {
        if (value != null) next[key] = value;
    }
    if (update.prompt_tokens_details && previous?.prompt_tokens_details) {
        next.prompt_tokens_details = { ...previous.prompt_tokens_details, ...update.prompt_tokens_details };
    }
    return next;
}

function providerUrl(baseUrl, fallback) {
    try {
        return new URL(String(baseUrl || fallback).trim() || fallback);
    } catch {
        throw Object.assign(new Error('上游 URL 无效'), { statusCode: 400 });
    }
}

// 同一档案可填 API 根地址或具体推理接口。切换协议时保留中转路径前缀，替换协议自己的资源路径。
function apiPath(endpoint) {
    const path = endpoint.pathname.replace(/\/+$/, '');
    const resource = /\/(chat\/completions|responses|messages|models(?:\/[^/]+(?::|%3[Aa])(?:streamGenerateContent|generateContent))?)$/.exec(path);
    return { root: resource ? path.slice(0, resource.index) : path, resource: resource?.[1] || '' };
}

function dropGeminiQuery(endpoint, resource) {
    if (!resource.startsWith('models/')) return;
    endpoint.searchParams.delete('key');
    if (endpoint.searchParams.get('alt') === 'sse') endpoint.searchParams.delete('alt');
}

function openAiEndpoint(baseUrl) {
    const endpoint = providerUrl(baseUrl, `${OPENAI_ORIGIN}/v1`);
    const { root, resource } = apiPath(endpoint);
    const explicit = resource === 'chat/completions' ? 'chat' : resource === 'responses' ? 'responses' : null;
    dropGeminiQuery(endpoint, resource);
    return { endpoint, explicit, root: (explicit ? root : root.replace(/\/v1beta$/, '/v1')) || (endpoint.origin === OPENAI_ORIGIN ? '/v1' : '') };
}

export function openAiModelsEndpoint(baseUrl) {
    const { endpoint, root } = openAiEndpoint(baseUrl);
    endpoint.pathname = `${root}/models`;
    return endpoint;
}

export function geminiEndpoint(baseUrl, resource, apiKey) {
    const endpoint = providerUrl(baseUrl, GEMINI_ORIGIN);
    const { root, resource: previous } = apiPath(endpoint);
    const versioned = /\/v1beta$/.test(root) || (previous.startsWith('models/') && /\/v1$/.test(root));
    endpoint.pathname = `${versioned ? root : `${root.replace(/\/v1$/, '')}/v1beta`}/${resource}`;
    if (endpoint.searchParams.get('alt') === 'sse') endpoint.searchParams.delete('alt');
    endpoint.searchParams.set('key', String(apiKey || '').trim());
    return endpoint;
}

function sendJson(endpoint, body, headers, signal, limits) {
    return fetchUpstream(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal,
    }, limits);
}

function featureWasRejected(scope, field) {
    const key = scope + ':' + field;
    const expires = rejectedOpenAiFeatures.get(key);
    if (expires > Date.now()) return true;
    if (expires) rejectedOpenAiFeatures.delete(key);
    return false;
}

function rememberRejectedFeature(scope, field) {
    if (rejectedOpenAiFeatures.size >= 512) rejectedOpenAiFeatures.delete(rejectedOpenAiFeatures.keys().next().value);
    rejectedOpenAiFeatures.set(scope + ':' + field, Date.now() + REJECTED_FEATURES_TTL_MS);
}

function rejectedOpenAiFields(raw, fields) {
    let data;
    try { data = JSON.parse(raw); } catch { /* 一些中转站返回纯文本错误。 */ }
    const error = data?.error ?? data?.detail ?? data;
    const details = Array.isArray(error) ? error : [error ?? raw];
    return fields.filter(field => details.some(detail => {
        const parameter = detail?.param || detail?.parameter || detail?.field ||
            (Array.isArray(detail?.loc) ? detail.loc.join('.') : '');
        const message = typeof detail === 'string' ? detail : detail?.message || detail?.msg || '';
        const knownRejection = /unknown|unrecogni[sz]ed|unsupported|not[_ -]+support(?:ed)?|not (?:allowed|recognized|permitted|expected)|extra[_ -]+(?:inputs?|fields?|forbidden)|unexpected|必须为\s*false|must be (?:set to )?false|不支持|未知|不允许/i
            .test([detail?.code, detail?.type, message].filter(Boolean).join(' '));
        if (!knownRejection) return false;
        const identifiesField = new RegExp(`(?:^|[^\\w])${field}(?:$|[^\\w])`, 'i');
        return identifiesField.test(parameter) || (!parameter && identifiesField.test(message)) ||
            (field === 'stream' && /(?:^|[^\w])streaming(?:$|[^\w])/i.test(parameter || message)) ||
            (field === 'stream_options' && /(?:^|[^\w])include_usage(?:$|[^\w])/i.test(parameter || message));
    }));
}

function responsesRouteUnsupported(status, raw) {
    let error;
    try { const data = JSON.parse(raw); error = data.error || data; } catch { /* 部分网关只返回文本。 */ }
    const detail = typeof error === 'string' ? error : error?.message || error?.detail || raw;
    if (/model[_ -]not[_ -]found|model .*not (?:found|exist)|无此模型|模型不存在/i.test([error?.code, detail].join(' '))) return false;
    if (status === 405) return true;
    if (status !== 404 && status !== 400 && status !== 422) return false;
    if (error?.param || error?.parameter || error?.field) return false;
    if (/^(route_not_found|unknown_endpoint)$/.test(error?.code || '')) return true;
    if (status === 404 && /^(?:404(?: page)? )?not found\.?$/i.test(String(detail).trim())) return true;
    return /(?:endpoint|route|\/v1\/responses|Responses API).{0,100}(?:not (?:found|supported|implemented)|does not (?:exist|support)|unsupported|is unknown|不支持|不存在)|(?:unknown|unsupported|invalid|cannot post|no route|not found|不支持).{0,100}(?:endpoint|route|\/responses|responses api|接口)/i.test(String(detail));
}

async function postOpenAi(endpoint, native, profile, { sessionKey, signal, limits, allowNonStreamingFallback }, scope, responses) {
    const { input, messages, prompt_cache_key, stream_options, ...sameBody } = native;
    function dropExplicitBreakpoint() {
        // 视觉的 input_image 块是本次调用中新建的。同步移除顶层模式，恢复原生隐式缓存。
        delete sameBody.prompt_cache_options;
        for (const item of input) {
            if (item.role === 'user' && Array.isArray(item.content)) delete item.content.at(-1)?.prompt_cache_breakpoint;
        }
    }
    if (sameBody.prompt_cache_options && featureWasRejected(scope, 'explicit-breakpoint')) dropExplicitBreakpoint();
    const headers = profile.apiKey?.trim() ? { Authorization: `Bearer ${profile.apiKey.trim()}` } : {};
    if (sameBody.stream && allowNonStreamingFallback && featureWasRejected(scope, 'stream')) sameBody.stream = false;
    const optional = {};
    if (sessionKey && profile.promptCacheKey !== 'off') optional.prompt_cache_key = sessionKey;
    if (!responses && sameBody.stream && profile.streamUsage !== false) optional.stream_options = { ...stream_options, include_usage: true };
    // 新 GPT 推理模型/不同中转允许的采样组合不同，只记住明确拒绝的字段。
    if (responses) for (const field of ['temperature', 'top_p']) {
        if (sameBody[field] != null) optional[field] = sameBody[field];
        delete sameBody[field];
    }
    for (const field of Object.keys(optional)) {
        if (featureWasRejected(scope, field)) delete optional[field];
    }
    while (true) {
        signal?.throwIfAborted();
        const accept = sameBody.stream ? 'text/event-stream, application/json' : 'application/json';
        const response = await sendJson(endpoint, { ...sameBody, ...optional, ...(responses ? { input } : { messages }) }, { ...headers, Accept: accept }, signal, limits);
        const fields = Object.keys(optional);
        if (sameBody.prompt_cache_options) fields.push('prompt_cache_options', 'prompt_cache_breakpoint');
        if (allowNonStreamingFallback && sameBody.stream) fields.push('stream');
        if (fields.length === 0 || (response.status !== 400 && response.status !== 422)) return response;
        const raw = await response.clone().text().catch(() => '');
        const rejected = rejectedOpenAiFields(raw, fields);
        if (rejected.length === 0) return response;
        await response.body?.cancel().catch(() => {});
        for (const field of rejected) {
            if (field === 'prompt_cache_options' || field === 'prompt_cache_breakpoint') {
                rememberRejectedFeature(scope, 'explicit-breakpoint');
                dropExplicitBreakpoint();
                continue;
            }
            rememberRejectedFeature(scope, field);
            if (field === 'stream') {
                sameBody.stream = false;
                delete optional.stream_options;
            } else {
                delete optional[field];
            }
        }
    }
}

export async function fetchOpenAiChat(profile, body, options = {}) {
    const { endpoint, explicit, root } = openAiEndpoint(profile.baseUrl);
    const mode = explicit || profile.openAiApiMode || 'auto';
    const credential = createHash('sha256').update(JSON.stringify([endpoint.href, profile.id, profile.apiKey, body.model])).digest('hex');
    const responsesScope = credential + ':responses';
    const modernGpt = /^(?:openai\/)?(?:gpt-(?:[5-9]|[1-9]\d+)|o[1-9]\d*)(?:[.-]|$)/i.test(body.model);
    if (mode === 'responses' || (mode === 'auto' && modernGpt && canUseResponses(body) && !featureWasRejected(responsesScope, 'endpoint'))) {
        endpoint.pathname = (root || (explicit ? '' : '/v1')) + '/responses';
        const response = await postOpenAi(endpoint, buildResponsesBody(body, options), profile, options, responsesScope, true);
        if (response.ok) return recordOpenAiRequest(await asChatResponse(response), 'responses');
        if (mode !== 'auto' || ![400, 404, 405, 422].includes(response.status)) return recordOpenAiRequest(response, 'responses');
        const errorText = await response.clone().text().catch(() => '');
        if (!responsesRouteUnsupported(response.status, errorText)) return recordOpenAiRequest(response, 'responses');
        await response.body?.cancel().catch(() => {});
        rememberRejectedFeature(responsesScope, 'endpoint');
    }
    endpoint.pathname = root + '/chat/completions';
    // 私有的无状态 Responses 回放帧只能发回同一原生协议。
    const messages = body.messages.map(({ responsesReplay, ...message }) => message);
    return recordOpenAiRequest(await postOpenAi(endpoint, { ...body, messages }, profile, options, credential + ':chat', false), 'chat/completions');
}

export async function pipeSseStream(readable, relayEvent) {
    if (!readable) throw new Error('上游响应没有可读取的内容');
    const reader = readable.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
        while (true) {
            const { done, value } = await reader.read();
            buffer += done ? decoder.decode() + '\n' : decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || '';
            for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line.startsWith('data:')) continue;
                const payload = line.slice(5).trim();
                if (payload === '[DONE]' || (payload && relayEvent(JSON.parse(payload)))) return true;
            }
            if (done) return false;
        }
    } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}

/** 收集完整的 Chat Completions 步骤，供工具循环和需要完整 JSON 的视觉编译复用。 */
export async function readOpenAiChat(response, { onDelta } = {}) {
    const responses = isConvertedResponse(response);
    if (!response.headers.get('content-type')?.includes('text/event-stream')) {
        const data = await response.json();
        if (!responses) for (const choice of data?.choices || []) if (choice.message) delete choice.message.responsesReplay;
        return data;
    }

    const message = { content: '', reasoning_content: '' };
    const toolCalls = new Map();
    let finishReason;
    let usage;
    let id;
    const done = await pipeSseStream(response.body, chunk => {
        if (chunk.error) throw new Error(chunk.error.message || (typeof chunk.error === 'string' && chunk.error) || '上游返回错误');
        id ||= chunk.id;
        usage = mergeLlmUsageFields(usage, chunk.usage);
        const choice = chunk.choices?.[0];
        if (!choice) return;
        finishReason = choice.finish_reason || finishReason;
        const delta = choice.delta || choice.message;
        if (!delta) return;
        if (responses && delta.responsesReplay) message.responsesReplay = delta.responsesReplay;
        const content = Array.isArray(delta.content) ? delta.content.map(part => part.text || '').join('') : delta.content || '';
        message.content += content;
        if (content) onDelta?.(content);
        if (typeof delta.reasoning_content === 'string') message.reasoning_content += delta.reasoning_content;
        for (const [fallbackIndex, call] of (delta.tool_calls || []).entries()) {
            const index = call.index ?? fallbackIndex;
            const current = toolCalls.get(index) || { type: 'function', function: { name: '', arguments: '' } };
            if (call.id) current.id = call.id;
            if (call.function?.name) current.function.name += call.function.name;
            if (typeof call.function?.arguments === 'string') current.function.arguments += call.function.arguments;
            else if (call.function?.arguments) current.function.arguments = JSON.stringify(call.function.arguments);
            toolCalls.set(index, current);
        }
    });
    if (!done && !finishReason) throw new Error('上游连接已结束，未收到流结束标记或模型结束原因');
    if (toolCalls.size) {
        message.tool_calls = [...toolCalls.entries()].sort(([left], [right]) => left - right).map(([, call]) => call);
        for (const call of message.tool_calls) {
            if (!call.function.name) throw new Error('上游返回不完整的工具调用');
            if (call.function.arguments) JSON.parse(call.function.arguments);
        }
    }
    return { id, usage, choices: [{ message, finish_reason: finishReason }] };
}

function anthropicEndpoint(baseUrl, action) {
    const endpoint = providerUrl(baseUrl, ANTHROPIC_ORIGIN);
    const { root, resource } = apiPath(endpoint);
    dropGeminiQuery(endpoint, resource);
    endpoint.pathname = `${root.replace(/\/v1(?:beta)?$/, '')}/v1/${action}`;
    return endpoint;
}

function anthropicHeaders(profile) {
    const key = String(profile.apiKey || '').trim();
    if (!key) throw Object.assign(new Error('缺少 Anthropic API Key'), { statusCode: 400 });
    return { 'x-api-key': key, 'anthropic-version': '2023-06-01' };
}

export async function fetchAnthropicModels(profile) {
    const endpoint = anthropicEndpoint(profile.baseUrl, 'models');
    const headers = anthropicHeaders(profile);
    const models = [];
    const seen = new Set();
    const signal = AbortSignal.timeout(15_000);
    while (true) {
        const response = await fetchUpstream(endpoint, { headers, signal });
        if (!response.ok) {
            const detail = redactDiagnostic(await response.text(), [headers['x-api-key']]).slice(0, 1000);
            throw Object.assign(new Error(`拉取 Anthropic 模型失败（HTTP ${response.status}）：${detail}`), { statusCode: response.status });
        }
        const data = await response.json();
        models.push(...(data.data || []).map(model => model?.id).filter(id => typeof id === 'string'));
        if (!data.has_more || typeof data.last_id !== 'string' || !data.last_id || seen.has(data.last_id)) return models;
        seen.add(data.last_id);
        endpoint.searchParams.set('after_id', data.last_id);
    }
}

function anthropicBlocks(content) {
    if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
    if (!Array.isArray(content)) return [];
    return content.map(({ cache_control, ...block }) => block);
}

export function buildAnthropicMessagesBody(profile, body, { sessionKey, stableHistoryLength, stableHistoryBlockCount, historyAnchorRole } = {}) {
    const cacheControl = { type: 'ephemeral' };
    if ((profile.anthropicCacheTtl ?? profile.cacheTtl) === '1h') cacheControl.ttl = '1h';

    const { tools: rawTools, system: rawSystem, messages: rawMessages, cache_control, ...base } = body;
    const tools = rawTools?.map(({ cache_control, ...tool }) => tool);
    if (tools?.length) tools.at(-1).cache_control = cacheControl;

    const system = anthropicBlocks(rawSystem);
    if (system.length) system.at(-1).cache_control = cacheControl;

    const messages = rawMessages.map(message => ({ role: message.role, content: anthropicBlocks(message.content) }));
    const stableCount = Number.isSafeInteger(stableHistoryLength) ? Math.max(0, stableHistoryLength) : Math.max(0, messages.length - 1);
    const useStableBlockCount = Number.isSafeInteger(stableHistoryBlockCount);
    let remaining = useStableBlockCount ? Math.max(0, stableHistoryBlockCount) : Infinity;
    const candidates = [];
    for (const [index, message] of messages.entries()) {
        if ((!useStableBlockCount && index >= stableCount) || remaining === 0) break;
        const stableBlocks = message.content.slice(0, remaining);
        remaining -= stableBlocks.length;
        if (historyAnchorRole && message.role !== historyAnchorRole) continue;
        const anchor = stableBlocks.findLast(block =>
            !['thinking', 'redacted_thinking'].includes(block.type) && (block.type !== 'text' || block.text));
        if (anchor) candidates.push(anchor);
    }
    for (const anchor of candidates.slice(-2)) anchor.cache_control = cacheControl;

    if (sessionKey) base.metadata = { ...base.metadata, user_id: sessionKey };
    return {
        ...base,
        ...(tools?.length ? { tools } : {}),
        ...(system.length ? { system } : {}),
        messages,
    };
}

export function fetchAnthropicMessages(profile, body, { sessionKey, signal, limits, stableHistoryLength, stableHistoryBlockCount, historyAnchorRole } = {}) {
    const endpoint = anthropicEndpoint(profile.baseUrl, 'messages');
    const headers = anthropicHeaders(profile);
    if (profile.anthropicSessionHeader === true && sessionKey && endpoint.origin !== ANTHROPIC_ORIGIN) {
        headers['X-Session-ID'] = sessionKey;
    }
    return sendJson(endpoint, buildAnthropicMessagesBody(profile, body, {
        sessionKey, stableHistoryLength, stableHistoryBlockCount, historyAnchorRole,
    }), headers, signal, limits);
}

export function decodeAnthropicMessage(data, { showReasoning = false } = {}) {
    if (!Array.isArray(data?.content)) throw new Error('Anthropic 返回格式异常，缺少内容块');
    const blocks = data.content;
    return {
        content: blocks.filter(block => block.type === 'text').map(block => block.text || '').join(''),
        toolCalls: blocks.filter(block => block.type === 'tool_use').map(block => ({
            id: block.id, name: block.name, args: block.input || {},
        })),
        raw: { anthropicBlocks: blocks },
        reasoning: showReasoning ? blocks.filter(block => block.type === 'thinking').map(block => block.thinking || '').join('') : '',
        usage: normalizeLlmUsage('anthropic', data.usage),
        finishReason: data.stop_reason,
    };
}

export async function readAnthropicMessage(response, { onDelta } = {}) {
    if (!response.headers.get('content-type')?.includes('text/event-stream')) return response.json();

    const message = {};
    const blocks = new Map();
    let complete = false;
    await pipeSseStream(response.body, event => {
        switch (event.type) {
            case 'message_start':
                Object.assign(message, event.message);
                break;
            case 'content_block_start': {
                const block = { ...event.content_block };
                blocks.set(event.index, { block, json: '', closed: false });
                if (block.type === 'text' && block.text) onDelta?.(block.text);
                break;
            }
            case 'content_block_delta': {
                const state = blocks.get(event.index);
                if (!state || state.closed) throw new Error('Anthropic 内容块顺序异常');
                const { delta } = event;
                const { block } = state;
                if (delta.type === 'text_delta' && block.type === 'text') {
                    block.text = (block.text || '') + delta.text;
                    if (delta.text) onDelta?.(delta.text);
                } else if (delta.type === 'thinking_delta' && block.type === 'thinking') {
                    block.thinking = (block.thinking || '') + delta.thinking;
                } else if (delta.type === 'signature_delta' && block.type === 'thinking') {
                    block.signature = (block.signature || '') + delta.signature;
                } else if (delta.type === 'input_json_delta' && block.type === 'tool_use') {
                    state.json += delta.partial_json;
                } else if (delta.type === 'citations_delta' && block.type === 'text') {
                    (block.citations ||= []).push(delta.citation);
                }
                break;
            }
            case 'content_block_stop': {
                const state = blocks.get(event.index);
                if (!state || state.closed) throw new Error('Anthropic 内容块顺序异常');
                if (state.json) state.block.input = JSON.parse(state.json);
                state.closed = true;
                break;
            }
            case 'message_delta':
                Object.assign(message, event.delta);
                message.usage = mergeLlmUsageFields(message.usage, event.usage);
                break;
            case 'message_stop':
                complete = true;
                return true;
            case 'error':
                throw new Error(event.error?.message || 'Anthropic 上游流异常');
        }
        return false;
    });
    if (!complete || [...blocks.values()].some(state => !state.closed)) throw new Error('Anthropic 连接已结束，未收到完整消息');
    if (blocks.size) message.content = [...blocks.entries()].sort(([left], [right]) => left - right).map(([, state]) => state.block);
    return message;
}

export function fetchGeminiContent(profile, body, { stream = false, signal, limits } = {}) {
    const action = stream ? 'streamGenerateContent' : 'generateContent';
    const endpoint = geminiEndpoint(profile.baseUrl, `models/${encodeURIComponent(profile.model)}:${action}`, profile.apiKey);
    if (stream) endpoint.searchParams.set('alt', 'sse');
    const { contents, ...staticFields } = body;
    return sendJson(endpoint, { ...staticFields, contents }, {}, signal, limits);
}

export async function readGeminiContent(response, { onDelta } = {}) {
    if (!response.headers.get('content-type')?.includes('text/event-stream')) return response.json();

    const parts = [];
    let finishReason;
    let usageMetadata;
    let promptFeedback;
    const done = await pipeSseStream(response.body, event => {
        if (event.error) throw new Error(event.error.message || 'Gemini 上游流异常');
        const candidate = event.candidates?.[0];
        if (candidate?.finishReason && candidate.finishReason !== 'FINISH_REASON_UNSPECIFIED') finishReason = candidate.finishReason;
        usageMetadata = mergeLlmUsageFields(usageMetadata, event.usageMetadata);
        promptFeedback = event.promptFeedback || promptFeedback;
        // 保留签名所在的原始 Part，后续原样回传给模型。
        for (const part of candidate?.content?.parts || []) {
            parts.push(part);
            if (part.text && !part.thought) onDelta?.(part.text);
        }
    });
    if (!done && !finishReason && !promptFeedback?.blockReason) throw new Error('Gemini 连接已结束，未收到模型结束原因');
    return { candidates: [{ content: { parts }, finishReason }], usageMetadata, promptFeedback };
}
