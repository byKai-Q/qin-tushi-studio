import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStudioServer } from '../server.mjs';
import { createOutboundPolicy, fetchUpstream, isOriginAllowed, assertOriginAllowed, withCloudProfile } from '../server/outbound-policy.mjs';
import { checkStudioTrust, notifyBlockedOrigin, setTrustNoticeHandler } from '../public/js/core/trust-notice.js';
import { generationState, trackGeneration } from '../public/js/views/generation-status.js';
import { studioApi } from '../public/js/api.js';

test('一帧内失败也保留本次生成的状态和重试对象，工作区和分镜互相隔离', () => {
    const config = {};
    const task = { id: 'a', sourceTag: 'studio', kind: 'image', workspaceId: 'alice', status: 'queued' };
    const second = { ...task, id: 'b' };
    const snapshot = { paused: true, tasks: [task, second, { ...task, sourceTag: 'storyboard' }, { ...task, workspaceId: 'bob' }] };
    trackGeneration(config, [task, second]);
    const state = () => generationState(config, snapshot, 'alice');
    assert.equal(state().queued, 2);
    assert.equal(state().paused, true);
    task.status = 'error';
    task.error = '缺少 API Key';
    second.status = 'running';
    assert.equal(state().running, second);
    assert.deepEqual(state().failed, [task]);
    second.status = 'done';
    assert.equal(state().done, 1);
    assert.equal(state().failed[0].error, '缺少 API Key');
    assert.deepEqual(generationState({}, snapshot, 'alice').tasks, []);
    trackGeneration(config, [], '请检查图片链接');
    assert.equal(state().error, '请检查图片链接');
    assert.deepEqual(state().failed, []);
});

test('普通 403、响应正文、非来源字符串和内嵌凭据不能触发授信', t => {
    const notices = [];
    setTrustNoticeHandler(origin => notices.push(origin));
    t.after(() => setTrustNoticeHandler(null));
    const spoofed = new Error('未授权的上游来源：https://fake.example');
    assert.equal(checkStudioTrust(new Response(spoofed.message, { status: 403 }), spoofed), spoofed);
    for (const value of ['ftp://wrong', 'https://u:p@host.test', 'http://host.test/path', 'https://host.test?key=abc', 'https://host.test#hash']) {
        notifyBlockedOrigin(value);
    }
    assert.deepEqual(notices, []);
    const origin = 'http://[::1]:8300';
    const blocked = new Response('', { headers: { 'X-Studio-Blocked-Origin': origin } });
    assert.equal(checkStudioTrust(blocked, new Error()).blockedOrigin, origin);
    assert.deepEqual(notices, [origin]);
});

test('来源策略按请求隔离。公网成品可用性查询和自定义档案越界不会引导用户添加全局信任', async () => {
    const policy = createOutboundPolicy([]);
    const first = [], second = [];
    const one = 'https://one.example';
    const two = 'https://two.example:8443';
    await Promise.all([
        policy(async () => {
            assert.equal(isOriginAllowed(two), false);
            await assert.rejects(withCloudProfile({ baseUrl: one }, () => fetchUpstream(two), { publicOnly: true }), /档案/);
            assert.deepEqual(first, []);
            await assert.rejects(fetchUpstream(one + '/api?key=private'), { statusCode: 403, blockedOrigin: one });
        }, value => first.push(value)),
        policy(async () => {
            await Promise.resolve();
            assert.throws(() => assertOriginAllowed(two + '/ws'), { statusCode: 403, blockedOrigin: two });
        }, value => second.push(value)),
    ]);
    assert.deepEqual(first, [one]);
    assert.deepEqual(second, [two]);
});

test('真实工作室代理的 NovelAI、ComfyUI、模型列表、对话及云端流均返回可信拦截信号，后台心跳静默', async t => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'qin-feedback-'));
    const studio = createStudioServer({ dataDir, upstreamOrigins: [] });
    await new Promise(resolve => studio.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + studio.address().port;
    const origin = 'https://untrusted.example:8443';
    const notices = [];
    setTrustNoticeHandler(value => notices.push(value));
    t.after(async () => {
        setTrustNoticeHandler(null);
        studio.closeAllConnections();
        await new Promise(resolve => studio.close(resolve));
        await rm(dataDir, { recursive: true, force: true });
    });
    const original = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (url, options) => {
        const dest = new URL(url, base);
        assert.equal(dest.origin, base);
        return original(dest, options);
    });
    const payload = { baseUrl: origin + '/v1', model: 'test', apiKey: 'private', messages: [{ role: 'user', content: 'test' }] };
    const nai = await fetch('/api/plugins/st-comfy-auto/novelai/generate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiUrl: origin + '/generate?key=private', apiKey: 'private', payload: {} }),
    });
    assert.equal(nai.status, 403);
    assert.equal(nai.headers.get('X-Studio-Blocked-Origin'), origin);
    assert.doesNotMatch(await nai.text(), /private/);
    assert.equal((await studioApi.fetchComfyStats(origin, true)).ok, false);
    assert.deepEqual(notices, []);
    assert.equal((await studioApi.fetchComfyStats(origin)).ok, false);
    await assert.rejects(studioApi.fetchLlmModels(payload), { blockedOrigin: origin });
    await assert.rejects(studioApi.streamLlmChat(payload), { blockedOrigin: origin });
    await assert.rejects(studioApi.runCloudMediaTask('image', { profile: payload, prompt: 'test' }), { blockedOrigin: origin });
    assert.deepEqual(notices, Array(4).fill(origin));
    assert.deepEqual((await studioApi.agentTrustedOrigins()).custom, []);
});
