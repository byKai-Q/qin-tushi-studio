import assert from 'node:assert/strict';
import test from 'node:test';
import { getStoryboardCards, resolveStoryboardFrames } from '../public/js/core/storyboard-frames.js';

const image = text => `[image]${text}[/image]`;
const video = text => `[video]${text}[/video]`;

test('连续分镜按原文编号，同时按旧槽保存与复用交接帧', () => {
    const cards = getStoryboardCards(`<media>${image('A')}${video('A→B')}${image('B')}${video('B→C')}${image('C')}</media>
<media>${image('D')}${video('独立镜头')}</media>`);
    assert.deepEqual(cards.map(card => [card.index, card.number, card.tailFrameNumber, Boolean(card.isTailFrame)]), [
        [0, 1, 2, false], [2, 2, 3, true], [3, 3, undefined, true], [1, 4, undefined, false],
    ]);
    assert.equal(cards[0].sequenceVideoCount, 2);
    const task = { id: 'queue-B' };
    const frames = new Map([
        [0, { image: { id: 'A', url: '/A.png', width: 800, height: 600 } }],
        [2, { task }],
        [3, { image: { id: 'C', url: '/C.png' } }],
    ]);
    const first = resolveStoryboardFrames(cards[0], slot => frames.get(slot));
    const second = resolveStoryboardFrames(cards[1], slot => frames.get(slot));
    assert.equal(first.lastFrameTask, task);
    assert.equal(second.sourceFrameTask, task);
    assert.equal(first.sourceWidth, 800);
    assert.equal(second.lastFrameItemId, 'C');
    assert.equal(resolveStoryboardFrames(cards[0], slot => slot === 0 ? frames.get(slot) : null), null);
});

test('原来只有首帧的分镜保持无尾帧，开启首帧模式可补排第一张图', () => {
    const [card] = getStoryboardCards(`<media>${image('首帧')}${video('运镜')}</media>`);
    const task = { id: 'first-frame' };
    const resolve = slot => {
        assert.equal(slot, card.index);
        return { task };
    };
    assert.deepEqual(resolveStoryboardFrames(card, resolve), {});
    assert.deepEqual(resolveStoryboardFrames(card, resolve, { useFirst: true }), { sourceFrameTask: task, storyboardWithoutFrame: false });
});
