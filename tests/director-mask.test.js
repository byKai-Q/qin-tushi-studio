import assert from 'node:assert/strict';
import test from 'node:test';
import { buildH3EditWorkflow, buildMossRefineWorkflow } from '../public/js/core/director-workflows.js';
import { createBuiltinSkills } from '../server/builtin-skills.mjs';
import { maskCenter, videoMaskPlacements } from '../public/js/core/video-mask.js';

test('精修工作流直接使用自定义蒙版，普通圈选继续使用默认羽化和扩张', () => {
    const options = { baseFilename: 'source.png', sourceFilename: 'source.png', sourceWidth: 512, sourceHeight: 512, maskFilename: 'mask.png', lockOutsideMask: true };
    const standard = buildH3EditWorkflow(options).graph;
    const h3 = buildH3EditWorkflow({ ...options, maskPreprocessed: true }).graph;
    const moss = buildMossRefineWorkflow({ ...options, maskPreprocessed: true }).graph;
    assert.equal(standard['51'].class_type, 'ImageBlur');
    assert.equal(standard['53'].class_type, 'GrowMask');
    assert.deepEqual(h3['52'].inputs.image, ['50', 0]);
    assert.deepEqual(h3['54'].inputs.mask, ['52', 0]);
    assert.deepEqual(moss['53'].inputs.image, ['51', 0]);
    assert.deepEqual(moss['55'].inputs.mask, ['53', 0]);
    assert.deepEqual(moss['62'].inputs.mask, ['53', 0]);
    for (const graph of [h3, moss]) {
        assert.ok(!Object.values(graph).some(node => ['ImageBlur', 'GrowMask'].includes(node.class_type)));
    }
});

test('AI 伙伴从内置技能加载无需二次羽化的蒙版工作流', () => {
    const templates = createBuiltinSkills().flatMap(skill => skill.templates);
    for (const id of ['h3_edit_custom_mask', 'moss_refine_custom_mask']) {
        const template = templates.find(item => item.id === id);
        assert.ok(template);
        assert.equal(template.graph['50'].inputs.image, '{{mask_image}}');
        assert.ok(!Object.values(template.graph).some(node => ['ImageBlur', 'GrowMask'].includes(node.class_type)));
    }
});

test('视频蒙版在两个关键帧之间随中心移动，两端保持原始蒙版', () => {
    const left = new Uint8ClampedArray(100 * 4);
    const right = new Uint8ClampedArray(100 * 4);
    left[(2 * 10 + 1) * 4] = 255;
    right[(6 * 10 + 7) * 4] = 255;
    const keyframes = [
        { time: 1, center: maskCenter(left, 10, 10) },
        { time: 3, center: maskCenter(right, 10, 10) },
    ];
    const centerAtTwo = videoMaskPlacements(keyframes, 2);
    const centers = centerAtTwo.map(({ frame, x, y }) => [frame.center.x + x, frame.center.y + y]);
    assert.deepEqual(centers, [[4, 4], [4, 4]]);
    assert.deepEqual(centerAtTwo.map(({ opacity }) => opacity), [0.5, 0.5]);
    assert.equal(videoMaskPlacements(keyframes, 0)[0].frame, keyframes[0]);
    assert.equal(videoMaskPlacements(keyframes, 4)[0].frame, keyframes[1]);
});
