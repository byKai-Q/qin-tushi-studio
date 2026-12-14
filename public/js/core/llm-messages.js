export function isTopLevelSystemMessage(message, { cacheFriendly = false } = {}) {
    return message.role === 'system' && (!cacheFriendly || message.promptPlacement !== 'conversation');
}

const SYSTEM_NOTE_START = '[系统注释]';
const SYSTEM_NOTE_END = '[/系统注释]';

export function formatConversationSystemNote(content) {
    return `${SYSTEM_NOTE_START}\n${content}\n${SYSTEM_NOTE_END}`;
}

export function mapOpenAiConversationMessage(message, { cacheFriendly = false } = {}) {
    if (cacheFriendly !== true || message.role !== 'system' || message.promptPlacement !== 'conversation') return message;
    const content = Array.isArray(message.content) ? [
        { type: 'text', text: SYSTEM_NOTE_START }, ...message.content, { type: 'text', text: SYSTEM_NOTE_END },
    ] : formatConversationSystemNote(message.content ?? '');
    return { ...message, role: 'user', content };
}

/** Gemini 汇总顶层系统消息，并将相邻同角色的对话合为同一个内容段。 */
export function groupGeminiMessages(messages, options) {
    const system = [];
    const conversation = [];
    for (const message of messages) {
        const hasContent = Array.isArray(message?.content) ? message.content.length > 0 : Boolean(String(message?.content || ''));
        if (!hasContent) continue;
        if (isTopLevelSystemMessage(message, options)) {
            system.push(message);
            continue;
        }
        const role = message.role === 'assistant' ? 'model' : 'user';
        const previous = conversation.at(-1);
        const row = message.role === 'system'
            ? { ...message, content: formatConversationSystemNote(message.content), sourceMessage: message }
            : message;
        if (previous?.role === role) previous.messages.push(row);
        else conversation.push({ role, messages: [row] });
    }
    return { system, conversation };
}

export const GEMINI_EMPTY_CONVERSATION = '请继续。';
