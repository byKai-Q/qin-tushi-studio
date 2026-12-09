import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStudioServer } from '../server.mjs';
import { formatPromptCacheUsage } from '../public/js/core/llm-usage.js';
import { resolveDirectorVisionProfile } from '../public/js/state.js';

const upstreamReplies = {
    openai_compat: text => ({
        choices: [{ message: { content: text } }],
        usage: { prompt_tokens: 2000, prompt_tokens_details: { cached_tokens: 1840 } },
    }),
    anthropic: text => ({
        content: [{ type: 'text', text }],
        usage: { input_tokens: 60, cache_read_input_tokens: 1840, cache_creation_input_tokens: 100 },
    }),
    gemini: text => ({
        candidates: [{ content: { parts: [{ text: 'thought', thought: true }, { text }] } }],
        usageMetadata: { promptTokenCount: 2000, cachedContentTokenCount: 1840 },
    }),
};

async function listen(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return `http://127.0.0.1:${server.address().port}`;
}

const fixtureImage = (name, type = 'png') => `data:image/${type};base64,${Buffer.from(name).toString('base64')}`;

test('视觉导演三协议保持底图和参考图前缀稳定，尾部携带本轮标注与指令', async t => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'qin-director-vision-cache-'));
    const requests = [];
    const expectedResult = { directorReply: '已审片', shouldRunEdit: true, compiledPrompt: 'Edit <Picture 1>', mossRefinePrompt: '' };
    const upstream = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks));
        const pathname = new URL(req.url, 'http://mock').pathname;
        const provider = pathname.includes(':generateContent') ? 'gemini' : pathname.endsWith('/messages') ? 'anthropic' : 'openai_compat';
        requests.push({ provider, body, pathname, headers: req.headers });
        if (provider === 'openai_compat' && body.model === 'fixture-vision' && body.stream) {
            const content = JSON.stringify(expectedResult);
            const split = content.indexOf('compiledPrompt');
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            for (const frame of [
                { choices: [{ delta: { content: content.slice(0, split) } }] },
                { choices: [{ delta: { content: content.slice(split) }, finish_reason: 'stop' }] },
                { choices: [], usage: upstreamReplies.openai_compat('').usage },
            ]) res.write(`data: ${JSON.stringify(frame)}\n\n`);
            res.end('data: [DONE]\n\n');
            return;
        }
        if (provider === 'openai_compat' && body.model === 'local-image-model' && body.stream) {
            res.writeHead(422, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { param: 'stream', message: 'Streaming not supported' } }));
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(upstreamReplies[provider](JSON.stringify(expectedResult))));
    });
    const mockOrigin = await listen(upstream);
    const studio = createStudioServer({ dataDir, upstreamOrigins: [mockOrigin] });
    t.after(async () => {
        for (const server of [studio, upstream]) {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
        await rm(dataDir, { recursive: true, force: true });
    });
    const origin = await listen(studio);
    const send = async payload => {
        const response = await fetch(`${origin}/api/studio/director/vision-compile`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
        });
        const json = await response.json();
        assert.equal(response.status, 200, json.error);
        assert.deepEqual(json.result, expectedResult);
        return json.usage;
    };
    const base = fixtureImage('base');
    const refs = [fixtureImage('first ref', 'webp'), fixtureImage('second ref', 'jpeg')];

    for (const provider of Object.keys(upstreamReplies)) {
        const profile = {
            provider, apiKey: 'fixture-key', model: 'fixture-vision', sessionId: 'canvas-a',
            baseUrl: provider === 'gemini' ? `${mockOrigin}/v1beta` : `${mockOrigin}/relay/v1`,
            anthropicCacheTtl: '1h', anthropicSessionHeader: true, baseDataUrl: base, refDataUrls: refs,
        };
        for (const round of [1, 2]) {
            assert.deepEqual(await send({
                ...profile, userText: `第 ${round} 次修图`, spatialAnchors: [{ x: round }], overlayDataUrl: fixtureImage(`ink-${round}`, 'jpeg'),
            }), { inputTokens: 2000, cacheReadTokens: 1840, cacheWriteTokens: provider === 'anthropic' ? 100 : null });
        }
        const [first, second] = requests.slice(-2);
        assert.equal(first.provider, provider);
        const parts = body => provider === 'gemini' ? body.contents[0].parts : body.messages.filter(m => m.role === 'user').flatMap(m => m.content);
        const system = body => provider === 'gemini' ? body.systemInstruction : provider === 'anthropic' ? body.system : body.messages[0];
        assert.match(JSON.stringify(system(first.body)), /clean base/);
        assert.equal(JSON.stringify(system(first.body)), JSON.stringify(system(second.body)));
        assert.equal(JSON.stringify(parts(first.body).slice(0, 6)), JSON.stringify(parts(second.body).slice(0, 6)));
        assert.notEqual(JSON.stringify(parts(first.body).slice(6)), JSON.stringify(parts(second.body).slice(6)));

        const firstParts = parts(first.body);
        const imageAsDataUrl = part => {
            if (provider === 'gemini') return `data:${part.inlineData.mimeType};base64,${part.inlineData.data}`;
            if (provider === 'anthropic') return `data:${part.source.media_type};base64,${part.source.data}`;
            return part.image_url.url;
        };
        assert.deepEqual([1, 3, 5, 7].map(index => imageAsDataUrl(firstParts[index])), [base, ...refs, fixtureImage('ink-1', 'jpeg')]);
        assert.match(firstParts[0].text, /<Picture 1>/);
        assert.match(firstParts[2].text, /<Picture 2>/);
        assert.match(firstParts[4].text, /<Picture 3>/);
        assert.match(firstParts.at(-1).text, /第 1 次修图/);
        assert.match(firstParts.at(-1).text, /"x":1/);

        if (provider === 'anthropic') {
            assert.equal(first.pathname, '/relay/v1/messages');
            assert.equal(first.headers['x-api-key'], profile.apiKey);
            assert.equal(first.body.model, profile.model);
            assert.deepEqual(firstParts[5].cache_control, { type: 'ephemeral', ttl: '1h' });
            assert.ok(parts(first.body).slice(6).every(part => !part.cache_control));
            assert.notEqual(first.body.metadata.user_id, profile.sessionId);
            assert.equal(first.body.metadata.user_id, second.body.metadata.user_id);
            assert.equal(first.headers['x-session-id'], first.body.metadata.user_id);
        } else if (provider === 'openai_compat') {
            assert.equal(first.body.messages.length, 3);
            assert.deepEqual(first.body.messages[1], second.body.messages[1]);
            assert.equal(first.pathname, '/relay/v1/chat/completions');
            assert.equal(first.body.model, profile.model);
            assert.equal(first.body.stream, true);
            assert.deepEqual(first.body.stream_options, { include_usage: true });
            assert.ok(first.body.prompt_cache_key);
            assert.equal(first.body.prompt_cache_key, second.body.prompt_cache_key);
        } else {
            assert.equal(first.pathname, '/v1beta/models/fixture-vision:generateContent');
            assert.equal(first.body.generationConfig.responseMimeType, 'application/json');
        }
    }

    await send({ model: 'local-image-model', baseUrl: mockOrigin, baseDataUrl: base });
    assert.deepEqual(requests.slice(-2).map(request => request.body.stream), [true, false]);
    assert.equal(requests.at(-1).headers.authorization, undefined);
});

test('视觉导演使用选中档案的协议与配置，旧版独立设置仍可读取', () => {
    const existing = { visionProvider: 'gemini', visionModel: 'legacy-vision' };
    const profile = { id: 'claude', provider: 'anthropic', model: 'vision-model', anthropicCacheTtl: '1h' };
    assert.equal(resolveDirectorVisionProfile({ director: existing }).model, 'legacy-vision');
    assert.equal(resolveDirectorVisionProfile({
        director: { ...existing, visionProfileId: 'claude' }, llm: { profiles: [profile] },
    }), profile);
    assert.equal(resolveDirectorVisionProfile({ director: { ...existing, visionProfileId: 'missing' } }).provider, 'gemini');
});

test('界面区分缓存零命中、未上报和仅部分 Agent 步骤上报', () => {
    assert.equal(formatPromptCacheUsage(null), '缓存数据未上报');
    assert.match(formatPromptCacheUsage({ inputTokens: 3000, cacheReadTokens: 0 }), /缓存命中 0% · 读 0/);
    assert.match(formatPromptCacheUsage({ inputTokens: 5000, cacheReadTokens: 1840, cacheWriteTokens: 100,
        partial: true, cacheRateInputTokens: 2000, cacheRateReadTokens: 1840 }), /已报输入中确认命中 36.8%.*写 100.*部分步骤上报/);
    assert.match(formatPromptCacheUsage({ inputTokens: 396231, cacheReadTokens: 44928, cacheRateReadTokens: 44928,
        partial: true, inputSteps: 13, readSteps: 3, totalSteps: 13 }), /已确认命中 11.34%.*3\/13 步上报缓存读数/);
});
