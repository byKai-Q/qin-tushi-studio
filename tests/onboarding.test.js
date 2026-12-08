import assert from 'node:assert/strict';
import test from 'node:test';
import { computeSetupStatus, hasSeenOnboarding, markOnboardingSeen, shouldAutoShow } from '../public/js/onboarding.js';
import { createDefaultConfig } from '../public/js/state.js';

const memoryStorage = () => {
    const data = new Map();
    return { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, String(value)), data };
};

test('全新安装的真实默认配置被识别为空白，才会触发自动引导', () => {
    const blank = computeSetupStatus(createDefaultConfig());
    assert.equal(blank.blank, true, '默认配置自带的算力节点书签不应算用户配置');
    assert.equal(computeSetupStatus({ comfyUrl: 'http://127.0.0.1:8188', llm: { profiles: [{ apiKey: '' }] }, cloud: { imageProfiles: [{ apiKey: '' }] }, endpoints: [] }).blank, true);
    assert.equal(shouldAutoShow(blank, false), true);
    assert.equal(shouldAutoShow(blank, true), false, '看过之后不再自动弹出');
});

test('任何一项已配置都不算空白：对话 Key、云端 Key、NovelAI Key、改过的 ComfyUI 地址、算力节点书签', () => {
    const cases = {
        llm: { llm: { profiles: [{ apiKey: 'sk-x' }] } },
        cloud: { cloud: { videoProfiles: [{ apiKey: 'k' }] } },
        novelai: { novelai: { apiKey: 'pst-x' } },
        comfyCustomized: { comfyUrl: 'http://10.0.0.5:8188' },
        endpoint: { endpoints: [...createDefaultConfig().endpoints, { id: 'ep_1', name: 'cloud', url: 'http://x' }] },
    };
    for (const [name, config] of Object.entries(cases)) {
        const status = computeSetupStatus(config);
        assert.equal(status.blank, false, name);
        assert.equal(shouldAutoShow(status, false), false, `${name}：老用户不应被打扰`);
    }
    assert.equal(computeSetupStatus(cases.llm).llm, true);
    assert.equal(computeSetupStatus(cases.cloud).cloud, true);
});

test('只有空白字符的 Key 不算已配置；ComfyUI 就绪取决于运行时探测', () => {
    assert.equal(computeSetupStatus({ llm: { profiles: [{ apiKey: '   ' }] } }).llm, false);
    assert.equal(computeSetupStatus({}, true).comfy, true);
    assert.equal(computeSetupStatus({}, false).comfy, false);
    assert.doesNotThrow(() => computeSetupStatus(undefined));
});

test('「已看过」按账号分别记录，存储不可用时安全降级为不再打扰', () => {
    const storage = memoryStorage();
    assert.equal(hasSeenOnboarding('alice', storage), false);
    markOnboardingSeen('alice', storage);
    assert.equal(hasSeenOnboarding('alice', storage), true);
    assert.equal(hasSeenOnboarding('bob', storage), false, '其他账号不受影响');
    const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
    assert.equal(hasSeenOnboarding('alice', broken), true, '读不到状态时宁可不弹');
    assert.doesNotThrow(() => markOnboardingSeen('alice', broken));
});
