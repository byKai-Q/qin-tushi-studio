import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStudioServer } from '../server.mjs';
import { studioApi } from '../public/js/api.js';

test('分镜对话错误经 HTTP、SSE 传到客户端，保留部分正文与脱敏详情', async t => {
    const key = 'private-test-credential';
    let reply;
    let lastRequest;
    const upstream = http.createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        lastRequest = { url: req.url, body: JSON.parse(raw) };
        reply(res);
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${upstream.address().port}`;
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'qin-llm-errors-'));
    const studio = createStudioServer({ dataDir, upstreamOrigins: [baseUrl] });
    await new Promise(resolve => studio.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        for (const server of [studio, upstream]) {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
        await rm(dataDir, { recursive: true, force: true });
    });
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (url, opts) => realFetch(
        String(url).startsWith('/') ? new URL(url, `http://127.0.0.1:${studio.address().port}`) : url, opts,
    ));
    const payload = { model: 'test', baseUrl, apiKey: key, messages: [{ role: 'user', content: 'test' }] };
    const sse = (...events) => res => {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'req-stream' });
        res.end(events.map(e => 'data: ' + (typeof e === 'string' ? e : JSON.stringify(e))).join('\n\n'));
    };

    reply = res => {
        res.writeHead(429, { 'x-request-id': 'req-limit' });
        res.end(JSON.stringify({ error: { message: 'rate limited ' + key } }));
    };
    await assert.rejects(studioApi.streamLlmChat(payload), err => {
        assert.match(err.message, /429/);
        assert.match(err.detail, /req-limit/);
        assert.match(err.detail, /rate limited/);
        assert.ok(!err.detail.includes(key));
        return true;
    });

    const text = { choices: [{ delta: { content: '部分正文' } }] };
    reply = sse(text);
    let partial = '';
    await assert.rejects(studioApi.streamLlmChat(payload, { onDelta: (_chunk, acc) => partial = acc }), /未收到流结束标记/);
    assert.equal(partial, '部分正文');

    reply = sse({ choices: [{ delta: { reasoning_content: 'private thinking' }, finish_reason: 'length' }] }, '[DONE]');
    await assert.rejects(studioApi.streamLlmChat(payload), err => {
        assert.match(err.message, /没有返回可显示的正文/);
        assert.match(err.detail, /length/);
        assert.match(err.detail, /已收到模型思考片段/);
        assert.ok(!err.detail.includes('private thinking'));
        return true;
    });
    reply = sse(text, { error: { message: 'upstream reset ' + key } });
    await assert.rejects(studioApi.streamLlmChat(payload), err => {
        assert.match(err.detail, /upstream reset/);
        assert.ok(!(err.message + err.detail).includes(key));
        return true;
    });
    reply = sse(text, '[DONE]');
    assert.equal(await studioApi.streamLlmChat({ ...payload, temperature: '0', top_p: 0 }), '部分正文');
    assert.equal(lastRequest.body.temperature, 0);
    assert.equal(lastRequest.body.top_p, 0);

    for (const provider of ['openai_compat', 'gemini']) {
        for (const stream of [true, false]) {
            const content = { content: '正文', reasoning_content: '<模型返回的摘要>' };
            const result = provider === 'gemini'
                ? { candidates: [{ content: { parts: [{ thought: true, text: '<模型返回的摘要>' }, { thoughtSignature: 'signature' }, { text: '正文' }] }, finishReason: 'STOP' }] }
                : { choices: [{ [stream ? 'delta' : 'message']: content, finish_reason: 'stop' }] };
            reply = stream ? sse(result, '[DONE]') : res => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(result));
            };
            for (const showReasoning of [true, false]) {
                let reasoning = '';
                const body = await studioApi.streamLlmChat({ ...payload, provider, stream, showReasoning }, { onReasoning: s => reasoning += s });
                assert.equal(body, '正文');
                assert.equal(reasoning, showReasoning ? '<模型返回的摘要>' : '');
                if (provider === 'gemini') {
                    assert.equal(lastRequest.url.includes('streamGenerateContent'), stream);
                    assert.equal(Boolean(lastRequest.body.generationConfig.thinkingConfig?.includeThoughts), showReasoning);
                } else {
                    assert.equal(lastRequest.body.stream, stream);
                }
            }
        }
    }
});

test('上传与视觉编译返回策略拒绝状态，视觉错误保留诊断并隐藏凭据', async t => {
    const upstream = 'https://vision.example.test';
    const credential = 'fixture-credential/+';
    const encodedCredential = encodeURIComponent(credential);
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'qin-vision-errors-'));
    const studio = createStudioServer({ dataDir, upstreamOrigins: [upstream] });
    await new Promise(resolve => studio.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        studio.closeAllConnections();
        await new Promise(resolve => studio.close(resolve));
        await rm(dataDir, { recursive: true, force: true });
    });
    const origin = `http://127.0.0.1:${studio.address().port}`;
    const post = (route, payload) => fetch(origin + route, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (url, opts) => {
        if (new URL(url).origin !== upstream) return realFetch(url, opts);
        if (String(url).includes('invalid-json')) return new Response(credential);
        return Response.json({ error: `请求受限 ${credential} ${encodedCredential}` }, { status: 429 });
    });

    const visualRoute = '/api/studio/director/vision-compile';
    const denied = 'https://unregistered.example.test';
    const upload = await post('/api/plugins/st-comfy-auto/upload-image', {
        targetUrl: denied, base64: 'aW1hZ2U=', filename: 'example.png',
    });
    assert.equal(upload.status, 403);
    assert.match((await upload.json()).error, /未授权的上游来源/);
    const visual = await post(visualRoute, { baseUrl: denied, apiKey: credential });
    assert.equal(visual.status, 403);
    assert.match((await visual.json()).error, /未授权的上游来源/);

    for (const provider of ['gemini', 'openai_compat', 'anthropic']) {
        const response = await post(visualRoute, { provider, baseUrl: upstream, apiKey: credential, model: 'fixture' });
        assert.equal(response.status, 429);
        const { error } = await response.json();
        assert.match(error, /请求受限/);
        assert.ok(!error.includes(credential));
        assert.ok(!error.includes(encodedCredential));
    }
    const malformed = await post(visualRoute, {
        provider: 'gemini', model: 'invalid-json', baseUrl: upstream, apiKey: credential,
    });
    assert.equal(malformed.status, 502);
    const { error } = await malformed.json();
    assert.match(error, /视觉导演异常/);
    assert.ok(!error.includes(credential));
});
