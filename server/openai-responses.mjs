// Responses 和 Chat Completions 共用上层调用者，转换仅在发往 Responses 时进行。
export function canUseResponses(body) {
    return (body.tools || []).every(tool => tool.type === 'function' && tool.function?.name) &&
        body.messages.every(message => !message.name &&
            (!Array.isArray(message.content) || message.content.every(block => block.type === 'text' || block.type === 'image_url')));
}

function inputContent(content) {
    if (!Array.isArray(content)) return String(content ?? '');
    return content.map(block => {
        if (block.type === 'text') return { type: 'input_text', text: block.text };
        if (block.type === 'image_url') {
            return { type: 'input_image', image_url: block.image_url.url, ...(block.image_url.detail ? { detail: block.image_url.detail } : {}) };
        }
        throw new Error(`Responses 不支持此输入内容类型：${block.type}`);
    });
}

export function buildResponsesBody(body, { stableUserMessageIndex } = {}) {
    const input = [];
    let explicitBoundary = false;
    const version = /^(?:openai\/)?gpt-(\d+)(?:\.(\d+))?(?:-|$)/i.exec(body.model);
    const supportsBreakpoints = version && (Number(version[1]) > 5 || (Number(version[1]) === 5 && Number(version[2]) >= 6));
    for (const [index, msg] of body.messages.entries()) {
        if (msg.role === 'tool') {
            input.push({ type: 'function_call_output', call_id: msg.tool_call_id, output: inputContent(msg.content) });
        } else if (msg.role === 'assistant') {
            if (msg.responsesReplay?.length) {
                input.push(...msg.responsesReplay);
                continue;
            }
            const text = Array.isArray(msg.content) ? msg.content.map(block => block.text || '').join('') : msg.content;
            if (text) input.push({ role: 'assistant', content: text });
            for (const call of msg.tool_calls || []) {
                input.push({ type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments });
            }
        } else {
            const content = inputContent(msg.content);
            if (supportsBreakpoints && index === stableUserMessageIndex && msg.role === 'user' && content.at(-1)?.type === 'input_image') {
                content.at(-1).prompt_cache_breakpoint = { mode: 'explicit' };
                explicitBoundary = true;
            }
            input.push({ role: msg.role === 'system' ? 'developer' : msg.role, content });
        }
    }
    const result = { model: body.model, store: false, stream: Boolean(body.stream) };
    if (explicitBoundary) result.prompt_cache_options = { mode: 'explicit' };
    if (body.max_tokens != null) result.max_output_tokens = body.max_tokens;
    if (body.temperature != null) result.temperature = body.temperature;
    if (body.top_p != null) result.top_p = body.top_p;
    if (body.tools?.length) {
        result.tools = body.tools.map(({ type, function: fn }) => ({
            type, name: fn.name, description: fn.description, parameters: fn.parameters, strict: fn.strict ?? false,
        }));
        result.include = ['reasoning.encrypted_content'];
    }
    if (body.tool_choice) result.tool_choice = body.tool_choice.function
        ? { type: 'function', name: body.tool_choice.function.name } : body.tool_choice;
    return { ...result, input };
}

function decodeResponse(data) {
    if (data.error || data.status === 'failed') throw new Error(data.error?.message || '上游 Responses 请求失败');
    if (!['completed', 'incomplete'].includes(data.status) || !Array.isArray(data.output)) throw new Error('上游未返回完整的 Responses 结果');
    const message = { content: '' };
    const replay = [];
    let reasoning = '';
    let refused = false;
    for (const item of data.output) {
        if (item.type === 'reasoning') {
            reasoning += (item.summary || []).map(part => part.text || '').join('');
            // 无状态工具跟进只回送密文，摘要仅供本轮按需展示。
            if (item.encrypted_content) replay.push({
                type: 'reasoning', ...(item.id ? { id: item.id } : {}), summary: [], encrypted_content: item.encrypted_content,
            });
        } else if (item.type === 'function_call') {
            if (!item.name || !item.call_id || typeof item.arguments !== 'string') throw new Error('上游 Responses 工具调用不完整');
            if (item.status && item.status !== 'completed' && data.status === 'completed') throw new Error('上游 Responses 工具尚未完成');
            (message.tool_calls ||= []).push({
                id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments },
            });
            replay.push({ type: 'function_call', call_id: item.call_id, name: item.name, arguments: item.arguments });
        } else if (item.type === 'message') {
            const text = (item.content || []).map(block => {
                if (block.type === 'refusal') refused = true;
                return block.text || block.refusal || '';
            }).join('');
            message.content += text;
            const visible = text.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '');
            if (visible) replay.push({ role: 'assistant', content: visible });
        }
    }
    if (reasoning) message.reasoning_content = reasoning;
    if (message.tool_calls?.length) message.responsesReplay = replay;
    const reason = data.status === 'incomplete' ? (data.incomplete_details?.reason === 'content_filter' ? 'content_filter' : 'length')
        : refused ? 'content_filter' : message.tool_calls?.length ? 'tool_calls' : 'stop';
    return { id: data.id, choices: [{ message, finish_reason: reason }], usage: data.usage };
}

// 工具只在收到已完成的响应后交给调用方。半途断流不会触发工具或重新计费。
function chatEventStream(body) {
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    const completedItems = new Map();
    const streamedText = new Map();
    const streamedThought = new Map();
    let pending = '';
    let terminal = false;
    function line(raw, controller) {
        if (terminal || !raw.startsWith('data:')) return;
        const payload = raw.slice(5).trim();
        if (!payload || payload === '[DONE]') return;
        const event = JSON.parse(payload);
        const emit = chunk => controller.enqueue(encoder.encode('data: ' + JSON.stringify(chunk) + '\n\n'));
        const delta = fields => emit({ choices: [{ delta: fields }] });
        const index = event.output_index ?? 0;
        if (event.type === 'error' || event.type === 'response.failed') {
            throw new Error(event.response?.error?.message || event.error?.message || event.message || 'Responses 上游流异常');
        }
        if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') {
            streamedText.set(index, (streamedText.get(index) || '') + event.delta);
            delta({ content: event.delta });
        } else if (event.type === 'response.reasoning_summary_text.delta') {
            streamedThought.set(index, (streamedThought.get(index) || '') + event.delta);
            delta({ reasoning_content: event.delta });
        } else if (event.type === 'response.output_item.done') {
            completedItems.set(index, event.item);
        } else if (event.type === 'response.completed' || event.type === 'response.incomplete') {
            const data = event.response || {};
            const output = data.output?.length ? data.output : [...completedItems].sort(([a], [b]) => a - b).map(([, item]) => item);
            const result = decodeResponse({ ...data, output });
            const choice = result.choices[0];
            const { content, reasoning_content, ...fields } = choice.message;
            // 有些中转只发送终帧，有些同时携带完整快照，避免重复输出。
            const alreadySent = values => [...values.entries()].sort(([a], [b]) => a - b).map(([, part]) => part).join('');
            const unseen = (full, sent) => full?.startsWith(sent) ? full.slice(sent.length) : '';
            emit({ id: result.id, usage: result.usage, choices: [{ finish_reason: choice.finish_reason, delta: {
                content: unseen(content, alreadySent(streamedText)),
                reasoning_content: unseen(reasoning_content, alreadySent(streamedThought)), ...fields,
            } }] });
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            terminal = true;
            controller.terminate();
        }
    }
    function consume(text, controller) {
        const lines = (pending + text).split(/\r?\n/);
        pending = lines.pop();
        for (const raw of lines) line(raw, controller);
    }
    return body.pipeThrough(new TransformStream({
        transform(chunk, controller) { consume(decoder.decode(chunk, { stream: true }), controller); },
        flush(controller) {
            consume(decoder.decode() + '\n', controller);
            if (!terminal) throw new Error('Responses 连接已结束，未收到完成事件');
        },
    }));
}

const convertedResponses = new WeakSet();
export function isConvertedResponse(response) {
    return convertedResponses.has(response);
}

export async function asChatResponse(response) {
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    const stream = headers.get('content-type')?.includes('text/event-stream');
    headers.set('content-type', stream ? 'text/event-stream' : 'application/json');
    const converted = new Response(stream ? chatEventStream(response.body) : JSON.stringify(decodeResponse(await response.json())), { headers });
    convertedResponses.add(converted);
    return converted;
}
