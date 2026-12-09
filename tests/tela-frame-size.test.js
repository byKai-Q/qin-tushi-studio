import test from 'node:test';
import assert from 'node:assert/strict';
import { computeTelaFrameSize, telaStoryboardSizeSettings } from '../public/js/core/tela-frame-size.js';

test('Tela 从真实画幅推导尺寸，在合法尺寸内优先精确等比', () => {
    assert.deepEqual(computeTelaFrameSize(2336, 1752, 0.5), { width: 1152, height: 864 });
    assert.deepEqual(computeTelaFrameSize(1752, 2336, 0.5), { width: 864, height: 1152 });
    assert.deepEqual(computeTelaFrameSize(1920, 1080, 0.5), { width: 1024, height: 576 });
    assert.deepEqual(computeTelaFrameSize(1536, 1536, 0.75), { width: 1152, height: 1152 });
});

test('非标准画幅接近目标倍率，尺寸越界时整体缩放', () => {
    const irregular = computeTelaFrameSize(1001, 613, 0.5);
    assert.equal(irregular.width % 32, 0);
    assert.equal(irregular.height % 32, 0);
    assert.ok(Math.abs(irregular.width - 1001 * 0.5) < 32);
    assert.ok(Math.abs(irregular.height - 613 * 0.5) < 32);
    assert.deepEqual(computeTelaFrameSize(25000, 20000, 1), { width: 8160, height: 6528 });
    assert.deepEqual(computeTelaFrameSize(8, 5, 0.1), { width: 32, height: 32 });
    assert.throws(() => computeTelaFrameSize(0, 640, 0.5), /实际尺寸/);
});

test('分镜 Tela 默认继承现有视频倍率，独立倍率及固定模式优先', () => {
    assert.deepEqual(telaStoryboardSizeSettings(), { mode: 'scale', scale: 0.5 });
    assert.deepEqual(telaStoryboardSizeSettings({ video: { resolutionScale: 0.6 } }), { mode: 'scale', scale: 0.6 });
    assert.deepEqual(telaStoryboardSizeSettings({
        rp: { telaSizeMode: 'fixed', telaResolutionScale: 0.75 }, video: { resolutionScale: 0.6 },
    }), { mode: 'fixed', scale: 0.75 });
});
