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
    assert.equal(await studioApi.streamLlmChat(payload), '部分正文');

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
