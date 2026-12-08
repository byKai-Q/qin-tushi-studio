/** Gemini 将系统消息汇总，并将相邻同角色的对话合为同一个内容段。 */
export function groupGeminiMessages(messages) {
    const system = [];
    const conversation = [];
    for (const message of messages) {
        if (!String(message?.content || '')) continue;
        if (message.role === 'system') {
            system.push(message);
            continue;
        }
        const role = message.role === 'assistant' ? 'model' : 'user';
        const previous = conversation.at(-1);
        if (previous?.role === role) previous.messages.push(message);
        else conversation.push({ role, messages: [message] });
    }
    return { system, conversation };
}

export const GEMINI_EMPTY_CONVERSATION = '请继续。';
