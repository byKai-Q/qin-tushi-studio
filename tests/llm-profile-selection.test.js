import assert from 'node:assert/strict';
import test from 'node:test';

import { renderModelPicker, saveLlmModelCatalog } from '../public/js/model-picker.js';
import { resolveDirectorVisionProfile, resolveLlmProfileFor, store } from '../public/js/state.js';
import { withLlmProtocol } from '../public/js/core/llm-profile.js';
import { resolveAgentLlmProfile } from '../server/agent-runtime.mjs';

const profiles = [
    { id: 'openai', name: 'GPT connection', provider: 'openai_compat', model: 'shared-model', openAiApiMode: 'responses' },
    { id: 'claude', name: 'Claude connection', provider: 'anthropic', model: 'shared-model', anthropicCacheTtl: '1h' },
    { id: 'google', name: 'Gemini connection', provider: 'gemini', model: '' },
];

test('四个用途独立保存档案和模型，浏览器与 Agent 路由读取同一配置', () => {
    const original = store.config;
    store.config = { llm: { activeProfileId: 'openai', profiles }, director: { visionProvider: 'gemini', visionModel: 'legacy-vision' } };
    try {
        store.setLlmSelection('director', 'claude', 'shared-model');
        store.setLlmSelection('workshop', 'openai', 'shared-model');
        store.setLlmSelection('storyboard', 'google');
        assert.equal(store.getLlmProfileFor('storyboard').id, 'google');
        assert.equal(store.getLlmProfileFor('storyboard').model, '');
        store.setLlmSelection('storyboard', 'google', 'storyboard-model');
        store.setLlmSelection('vision', 'claude', 'vision-model');
        store.config.llm.editorProfileId = 'google';

        const persisted = JSON.parse(JSON.stringify(store.config));
        const workshop = resolveAgentLlmProfile(persisted, '', '', 'workshop');
        const director = resolveAgentLlmProfile(persisted, '', '', 'edit');
        const storyboard = resolveLlmProfileFor(persisted, 'storyboard');
        const vision = resolveDirectorVisionProfile(persisted);
        assert.equal(director.provider, 'anthropic');
        assert.equal(director.model, 'shared-model');
        assert.equal(director.anthropicCacheTtl, '1h');
        assert.equal(workshop.provider, 'openai_compat');
        assert.equal(workshop.model, 'shared-model');
        assert.equal(workshop.openAiApiMode, 'responses');
        assert.equal(storyboard.provider, 'gemini');
        assert.equal(storyboard.model, 'storyboard-model');
        assert.equal(vision.provider, 'anthropic');
        assert.equal(vision.model, 'vision-model');
        assert.equal(store.getLlmEditorProfile().id, 'google');

        store.setLlmSelection('vision', '');
        assert.equal(resolveDirectorVisionProfile(store.config).model, 'legacy-vision');
        assert.equal(store.getLlmProfileFor('director').model, 'shared-model');
    } finally {
        store.config = original;
    }
});

test('选择器能用同一档案独立切换协议，保留所选档案的模型', t => {
    t.mock.method(store, 'scheduleSave', () => {});
    const original = store.config;
    const originalUser = store.auth.user;
    store.config = { llm: { activeProfileId: 'openai', profiles }, director: {} };
    try {
        store.setLlmSelection('director', 'claude');
        store.auth.user = { userId: 'profile-picker-test' };
        saveLlmModelCatalog(profiles[0], ['gpt-only']);
        saveLlmModelCatalog(profiles[1], ['claude-only']);
        const html = renderModelPicker('director');
        assert.match(html, /data-model-profile/);
        assert.match(html, /value="claude" selected>Claude connection/);
        assert.match(html, /value="google"\s*>Gemini connection/);
        assert.match(html, /data-model-protocol/);
        assert.match(html, /value="" selected>沿用档案 · Anthropic 原生/);
        assert.match(html, /value="openai_compat"\s*>OpenAI 兼容/);
        assert.match(html, /value="anthropic"\s*>Anthropic 原生/);
        assert.match(html, /value="gemini"\s*>Gemini 原生/);
        assert.match(html, /data-model-choice/);
        assert.match(html, /claude-only/);
        assert.doesNotMatch(html, /gpt-only/);
        store.setLlmProtocol('director', 'openai_compat');
        const overridden = renderModelPicker('director');
        assert.match(overridden, /value="openai_compat" selected>OpenAI 兼容/);
        assert.match(overridden, /claude-only/);
        assert.doesNotMatch(overridden, /gpt-only/);
        assert.doesNotMatch(renderModelPicker('vision'), /data-model-choice/);
    } finally {
        store.config = original;
        store.auth.user = originalUser;
    }
});

test('只有 OpenAI 与 Gemini 档案时，同一中转仍可让 Claude 精修走 Anthropic、GPT 工坊走 OpenAI', () => {
    const original = store.config;
    const shared = { id: 'relay', name: '同一个中转', provider: 'openai_compat', model: 'gpt-6.2-sol', baseUrl: 'https://example.com/v1/responses', apiKey: 'fixture-key' };
    const claude = '[示例渠道]claude-sonnet-5-5';
    store.config = { llm: { activeProfileId: shared.id, profiles: [shared, profiles[2]] }, director: { visionProvider: 'gemini' } };
    try {
        store.setLlmSelection('director', shared.id, claude);
        store.setLlmProtocol('director', 'anthropic');
        store.setLlmSelection('workshop', shared.id, 'gpt-6.2-sol');
        store.setLlmProtocol('workshop', 'openai_compat');
        store.setLlmSelection('storyboard', profiles[2].id, 'storyboard-model');
        store.setLlmSelection('vision', shared.id, 'vision-model');
        store.setLlmProtocol('vision', 'anthropic');

        const persisted = JSON.parse(JSON.stringify(store.config));
        const director = resolveLlmProfileFor(persisted, 'director');
        assert.equal(director.provider, 'anthropic');
        assert.equal(director.model, claude);
        assert.equal(director.baseUrl, shared.baseUrl);
        assert.equal(director.apiKey, shared.apiKey);
        assert.equal(resolveAgentLlmProfile(persisted, shared.id, claude, 'edit').provider, 'anthropic');
        assert.equal(resolveAgentLlmProfile(persisted, shared.id, 'gpt-6.2-sol', 'workshop').provider, 'openai_compat');
        assert.equal(resolveLlmProfileFor(persisted, 'storyboard').provider, 'gemini');
        assert.equal(resolveDirectorVisionProfile(persisted).provider, 'anthropic');
        assert.equal(persisted.llm.profiles[0].provider, 'openai_compat');

        store.setLlmSelection('director', shared.id, claude);
        assert.equal(store.getLlmProtocol('director'), 'anthropic');
        store.setLlmProtocol('director', '');
        assert.equal(store.getLlmProfileFor('director').provider, 'openai_compat');
        store.setLlmProtocol('director', 'anthropic');
        store.setLlmSelection('director', profiles[2].id, 'other-model');
        assert.equal(store.getLlmProfileFor('director').provider, 'gemini');
        assert.equal(store.getLlmProtocol('director'), '');
        store.setLlmSelection('vision', '');
        assert.equal(resolveDirectorVisionProfile(store.config).provider, 'gemini');
        assert.equal(store.getLlmProtocol('vision'), '');
    } finally {
        store.config = original;
    }
});

test('省略地址的档案切换协议时保留原档案的默认域名', () => {
    const settings = { id: 'openai', provider: 'openai_compat', baseUrl: '', apiKey: 'fixture-key' };
    const chosen = withLlmProtocol(settings, 'anthropic');
    assert.equal(chosen.provider, 'anthropic');
    assert.equal(chosen.baseUrl, 'https://api.openai.com/v1');
    assert.equal(chosen.apiKey, settings.apiKey);
    assert.equal(withLlmProtocol(settings, ''), settings);
    const config = { llm: { profiles: [settings], modelSelections: { director: { profileId: settings.id, provider: 'anthropic' } } } };
    assert.equal(resolveAgentLlmProfile(config, settings.id, 'claude-fixture', 'edit').baseUrl, chosen.baseUrl);
    assert.equal(resolveLlmProfileFor(config, 'director').baseUrl, chosen.baseUrl);
});
