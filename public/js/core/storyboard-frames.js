import { parseMediaAndPromptTags } from './tag-parser.js';

export function getStoryboardCards(text, capture) {
    const cards = parseMediaAndPromptTags(text, capture).map((card, index) => ({ ...card, number: index + 1 }));
    const bySlot = new Map(cards.map(card => [card.index, card]));
    const videoCounts = new Map();
    for (const card of cards) {
        if (card.mediaGroup != null && card.hasVideo && !card.videoIncomplete) {
            videoCounts.set(card.mediaGroup, (videoCounts.get(card.mediaGroup) || 0) + 1);
        }
    }
    for (const card of cards) {
        if (card.lastFrameSlot != null) {
            const tail = bySlot.get(card.lastFrameSlot);
            if (tail) {
                card.tailFrameNumber = tail.number;
                tail.isTailFrame = true;
            }
        }
        if (card.mediaGroup === card.index) card.sequenceVideoCount = videoCounts.get(card.index) || 0;
    }
    return cards;
}

// 卡片 ID 与显示顺序独立。相邻段指向同一个尾帧槽，因此共用一份成图或排队任务。
export function resolveStoryboardFrames(card, resolveFrame, { useFirst = false } = {}) {
    if (!useFirst && card.mediaGroup == null && card.lastFrameSlot == null) return {};
    const first = resolveFrame(card.index);
    if (!first) return null;
    const last = card.lastFrameSlot == null ? null : resolveFrame(card.lastFrameSlot);
    if (card.lastFrameSlot != null && !last) return null;
    return {
        ...(first.task ? { sourceFrameTask: first.task } : {
            sourceImageUrl: first.image.url, sourceItemId: first.image.id,
            sourceWidth: first.image.width, sourceHeight: first.image.height,
        }),
        ...(last?.task ? { lastFrameTask: last.task } : last ? {
            lastFrameUrl: last.image.url, lastFrameItemId: last.image.id,
        } : {}),
        storyboardWithoutFrame: false,
    };
}
