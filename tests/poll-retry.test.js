import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStudioServer } from '../server.mjs';
import { runCustomCloudMedia } from '../server/custom-cloud-media.mjs';
import {
    POLL_MAX_CONSECUTIVE_FAILURES, createPollRetry, describePollRetry, isRetryablePollError, parseRetryAfter, pollBackoffMs,
} from '../server/poll-retry.mjs';

const httpError = (httpStatus, retryAfterMs) => Object.assign(new Error(`HTTP ${httpStatus}`), { httpStatus, retryAfterMs });

// ---- 纯逻辑 ----

test('Retry-After：支持整数秒与 HTTP 日期，无法解析时忽略', () => {
    assert.equal(parseRetryAfter('3'), 3000);
    assert.equal(parseRetryAfter(' 0 '), 0);
    assert.equal(parseRetryAfter('1.5'), 1500);
    assert.equal(parseRetryAfter(new Date(10_000).toUTCString(), 4_000), 6_000);
    assert.equal(parseRetryAfter(new Date(1_000).toUTCString(), 4_000), 0, '过去的日期按 0 处理');
    for (const bad of [null, undefined, '', 'soon', '-5']) assert.equal(parseRetryAfter(bad), undefined);
});

test('可重试判定：网络、超时、408/425/429/5xx 重试；400/401/403/404 与永久性 5xx 不重试', () => {
    for (const status of [408, 425, 429, 500, 502, 503, 504, 522]) assert.equal(isRetryablePollError(httpError(status)), true, String(status));
    for (const status of [400, 401, 402, 403, 404, 409, 422, 501, 505]) assert.equal(isRetryablePollError(httpError(status)), false, String(status));
    assert.equal(isRetryablePollError(Object.assign(new Error('x'), { name: 'TimeoutError' })), true);
    assert.equal(isRetryablePollError(new Error('无法连接已授权的上游 https://a.example（ECONNRESET）', { cause: { code: 'ECONNRESET' } })), true);
    assert.equal(isRetryablePollError(new Error('无法连接已保存的云端档案 https://a.example：fetch failed')), true);
    assert.equal(isRetryablePollError(Object.assign(new Error('boom'), { cause: { code: 'UND_ERR_SOCKET' } })), true);
    assert.equal(isRetryablePollError(new TypeError('terminated')), true);
    for (const error of [
        new Error('平台业务错误 (1002)：参数错误'),
        new Error('未授权的上游来源：https://a.example'),
        new Error('渠道轮询响应缺少状态字段 phase，请核对协议。'),
        Object.assign(new Error('云端任务失败'), { remoteTaskTerminal: true }),
        Object.assign(new Error('已手动中止'), { name: 'AbortError' }),
    ]) assert.equal(isRetryablePollError(error), false, error.message);
});

test('退避：指数增长并封顶，Retry-After 优先且有上下限', () => {
    const mid = () => 0.5;   // 抖动因子为 1
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map(n => pollBackoffMs(n, undefined, { random: mid })), [2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    assert.equal(pollBackoffMs(1, undefined, { random: () => 0 }), 1600);
    assert.equal(pollBackoffMs(1, undefined, { random: () => 1 }), 2400);
    assert.equal(pollBackoffMs(3, 7_000), 7_000, '遵守 Retry-After');
    assert.equal(pollBackoffMs(1, 0), 1_000, 'Retry-After: 0 也至少等 1 秒，避免空转');
    assert.equal(pollBackoffMs(1, 3_600_000), 60_000, '要求等太久时设上限');
});

test('重试：暂时性故障退避后成功；成功后计数清零；连续失败 5 次才报错', async () => {
    const waits = [];
    const notices = [];
    let calls = 0;
    const run = createPollRetry({ sleep: async ms => { waits.push(ms); }, onRetry: info => notices.push(info), random: () => 0.5 });
    assert.equal(POLL_MAX_CONSECUTIVE_FAILURES, 5);

    // 失败 4 次后第 5 次成功：不报错
    assert.equal(await run(async () => { if (++calls <= 4) throw httpError(502); return 'ok'; }), 'ok');
    assert.equal(calls, 5);
    assert.deepEqual(waits, [2000, 4000, 8000, 16000]);
    assert.deepEqual(notices.map(n => [n.failures, n.maxFailures]), [[1, 5], [2, 5], [3, 5], [4, 5]]);

    // 同一个 run 可复用：上一轮成功后计数已清零，再连续失败 4 次仍然能恢复
    calls = 0; waits.length = 0;
    assert.equal(await run(async () => { if (++calls <= 4) throw httpError(503); return 'again'; }), 'again');
    assert.equal(waits.length, 4);

    // 一直失败：第 5 次失败时报错，共 4 次等待
    calls = 0; waits.length = 0;
    await assert.rejects(run(async () => { calls++; throw httpError(500); }), error => {
        assert.equal(error.pollRetryExhausted, true);
        assert.equal(error.httpStatus, 500);
        assert.match(error.message, /HTTP 500/);
        assert.match(error.message, /连续失败 5 次/);
        assert.match(error.message, /云端任务可能仍在运行/);
        return true;
    });
    assert.equal(calls, 5);
    assert.equal(waits.length, 4);
});

test('重试：429 遵守 Retry-After；明确失败立即抛出且不等待', async () => {
    const waits = [];
    const run = createPollRetry({ sleep: async ms => { waits.push(ms); } });
    let calls = 0;
    await run(async () => { if (++calls === 1) throw httpError(429, 7_000); });
    assert.deepEqual(waits, [7_000]);

    for (const status of [400, 401, 403, 404]) {
        waits.length = 0; calls = 0;
        const original = httpError(status);
        await assert.rejects(run(async () => { calls++; throw original; }), error => error === original, `HTTP ${status} 应原样抛出`);
        assert.equal(calls, 1, `HTTP ${status} 不应重试`);
        assert.deepEqual(waits, []);
    }
});

test('重试：用户取消时立即停止，不重试也不吞掉中止错误', async () => {
    const controller = new AbortController();
    let calls = 0;
    const run = createPollRetry({ signal: controller.signal, sleep: async () => {} });
    await assert.rejects(run(async () => { calls++; controller.abort(); throw httpError(502); }), /HTTP 502/);
    assert.equal(calls, 1, '已取消后不再发起新的查询');

    // 退避等待期间被取消：等待立即结束并抛出中止原因
    const second = new AbortController();
    const abortable = createPollRetry({
        signal: second.signal,
        sleep: (ms, signal) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('已手动中止')), { once: true })),
    });
    const pending = abortable(async () => { throw httpError(503); });
    await new Promise(resolve => setImmediate(resolve));
    second.abort();
    await assert.rejects(pending, /已手动中止/);
});

test('重试提示文案：给出原因、等待秒数与进度', () => {
    assert.equal(describePollRetry({ failures: 1, maxFailures: 5, delayMs: 2400, error: httpError(429) }), '云端暂时无响应（HTTP 429），2 秒后重试（第 1/4 次）');
    assert.match(describePollRetry({ failures: 3, maxFailures: 5, delayMs: 8000, error: new Error('无法连接') }), /网络异常.*8 秒后重试（第 3\/4 次）/);
});

// ---- 自定义渠道轮询（注入假 fetcher 与假 sleep） ----

const channel = {
    format: 'qin-cloud-media-protocol', version: 1, kind: 'video', name: '重试渠道', baseUrl: 'https://example.com',
    submit: { path: '/generate', body: { prompt: '{{prompt}}' } },
    poll: { path: '/task/{{task_id}}', taskIdPath: 'job', statusPath: 'phase', successStatuses: [2], failedStatuses: [3] },
    result: { urlPath: 'video' },
};
const channelProfile = { id: 'retry-profile', protocol: 'custom-protocol', baseUrl: channel.baseUrl, apiKey: 'mock-key', protocolConfig: channel };

function customOptions(script, extra = {}) {
    const polls = [];
    const progress = [];
    const waits = [];
    return {
        polls, progress, waits,
        options: {
            kind: 'video', sleep: async ms => { waits.push(ms); },
            onProgress: (percent, detail) => progress.push(detail),
            fetcher: async (url, opts) => {
                if (url.pathname === '/generate') return Response.json({ job: 'task-1' });
                polls.push(url.pathname);
                return script(polls.length);
            },
            download: async () => ({ buffer: Buffer.from('video') }),
            ...extra,
        },
    };
}

test('自定义渠道：轮询遇到 502、429 后恢复，任务正常取回，且遵守 Retry-After', async () => {
    const { options, polls, progress, waits } = customOptions(n => {
        if (n === 1) return new Response('bad gateway', { status: 502 });
        if (n === 2) return new Response('slow down', { status: 429, headers: { 'retry-after': '7' } });
        return Response.json({ phase: 2, video: 'https://cdn.example.net/v.mp4' });
    });
    const result = await runCustomCloudMedia({ profile: channelProfile, prompt: 'x' }, options);
    assert.equal(result.remoteTaskId, 'task-1');
    assert.equal(polls.length, 3);
    assert.ok(waits.includes(7_000), `应按 Retry-After 等待 7 秒：${waits}`);
    assert.ok(progress.some(text => /HTTP 502.*重试（第 1\/4 次）/.test(text)), progress.join('|'));
    assert.ok(progress.some(text => /HTTP 429.*7 秒后重试/.test(text)), progress.join('|'));
});

test('自定义渠道：网络中断后恢复', async () => {
    const { options, polls } = customOptions(n => {
        if (n <= 2) throw new Error('无法连接已授权的上游 https://example.com（ECONNRESET）', { cause: { code: 'ECONNRESET' } });
        return Response.json({ phase: 2, video: 'https://cdn.example.net/v.mp4' });
    });
    assert.equal((await runCustomCloudMedia({ profile: channelProfile, prompt: 'x' }, options)).remoteTaskId, 'task-1');
    assert.equal(polls.length, 3);
});

test('自定义渠道：401 立即报错不重试；连续 5 次 503 才放弃，并保留任务 ID 以便续取', async () => {
    const unauthorized = customOptions(() => new Response(JSON.stringify({ error: { message: 'bad key' } }), { status: 401 }));
    await assert.rejects(runCustomCloudMedia({ profile: channelProfile, prompt: 'x' }, unauthorized.options), /HTTP 401.*bad key/);
    assert.equal(unauthorized.polls.length, 1, '401 不应重试');

    const receipts = [];
    const down = customOptions(() => new Response('unavailable', { status: 503 }), { onTaskReceipt: (id, phase) => receipts.push([id, phase]) });
    await assert.rejects(runCustomCloudMedia({ profile: channelProfile, prompt: 'x' }, down.options), error => {
        assert.match(error.message, /HTTP 503/);
        assert.match(error.message, /连续失败 5 次/);
        assert.equal(error.remoteTaskId, 'task-1', '任务 ID 随错误带出，可凭它继续取回');
        return true;
    });
    assert.equal(down.polls.length, 5);
    assert.ok(receipts.some(([id]) => id === 'task-1'));
});

test('自定义渠道：中转站明确返回任务失败时不被当成暂时故障', async () => {
    const failed = customOptions(() => Response.json({ phase: 3 }));
    await assert.rejects(runCustomCloudMedia({ profile: channelProfile, prompt: 'x' }, failed.options));
    assert.equal(failed.polls.length, 1);
});

// ---- 经工作室接口的异步视频轮询（真实 HTTP，覆盖 cloud-media-proxy） ----

const json = (res, body, status = 200, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
};
const mp4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');

async function proxySetup(t, onPoll) {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-poll-retry-'));
    let origin;
    const polls = [];
    const provider = http.createServer((req, res) => {
        if (req.url === '/v1/videos' && req.method === 'POST') return json(res, { id: 'video-one', status: 'queued' });
        if (req.url === '/v1/videos/video-one') {
            polls.push(Date.now());
            return onPoll(polls.length, res, () => origin);
        }
        if (req.url === '/clip.mp4') { res.writeHead(200, { 'content-type': 'video/mp4' }); return res.end(mp4); }
        json(res, { error: 'not found' }, 404);
    });
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    origin = `http://127.0.0.1:${provider.address().port}`;
    const studio = createStudioServer({ dataDir, upstreamOrigins: [origin] });
    studio.listen(0, '127.0.0.1');
    await once(studio, 'listening');
    t.after(async () => {
        await Promise.all([studio, provider].map(server => new Promise(resolve => server.close(resolve))));
        await fs.rm(dataDir, { recursive: true, force: true });
    });
    const run = async () => {
        const response = await fetch(`http://127.0.0.1:${studio.address().port}/api/studio/cloud/video`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                profile: { protocol: 'openai_videos', baseUrl: `${origin}/v1`, model: 'test-video', apiKey: 'mock', submitPath: '/videos', pollPath: '/videos/{task_id}' },
                prompt: '重试测试', duration: 5,
            }),
        });
        const events = (await response.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
        return { status: response.status, events, last: events.at(-1) };
    };
    return { run, polls };
}

test('云端视频：轮询遇到两次 429（Retry-After: 1）后恢复，间隔遵守 Retry-After，任务完成', { timeout: 30_000 }, async t => {
    const env = await proxySetup(t, (n, res, origin) => {
        if (n <= 2) return json(res, { error: { message: 'rate limited' } }, 429, { 'retry-after': '1' });
        return json(res, { id: 'video-one', status: 'completed', video_url: `${origin()}/clip.mp4` });
    });
    const { last, events } = await env.run();
    assert.equal(last.type, 'done', JSON.stringify(last));
    assert.equal(env.polls.length, 3);
    assert.ok(env.polls[1] - env.polls[0] >= 950, `第二次查询应在 Retry-After 之后：${env.polls[1] - env.polls[0]}ms`);
    assert.ok(env.polls[2] - env.polls[1] >= 950);
    assert.ok(events.some(event => event.type === 'progress' && /HTTP 429.*1 秒后重试/.test(event.detail || '')), '进度里应提示正在重试');
});

test('云端视频：轮询返回 401 立即报错，只查询一次', { timeout: 30_000 }, async t => {
    const env = await proxySetup(t, (n, res) => json(res, { error: { message: 'invalid api key' } }, 401));
    const { last } = await env.run();
    assert.equal(last.type, 'error');
    assert.match(last.error, /401.*invalid api key/);
    assert.equal(env.polls.length, 1, '401 不应重试');
});

test('云端视频：持续 503 连续失败 5 次后才报错', { timeout: 40_000 }, async t => {
    const env = await proxySetup(t, (n, res) => json(res, { error: { message: 'overloaded' } }, 503, { 'retry-after': '1' }));
    const { last } = await env.run();
    assert.equal(last.type, 'error');
    assert.match(last.error, /503.*overloaded/);
    assert.match(last.error, /连续失败 5 次/);
    assert.equal(env.polls.length, 5);
});
