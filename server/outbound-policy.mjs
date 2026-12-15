import { AsyncLocalStorage } from 'node:async_hooks';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { resolvePublicHost } from './public-image-download.mjs';

const policies = new AsyncLocalStorage();
const cloudProfiles = new AsyncLocalStorage();
const MiB = 1024 * 1024;
const defaultOrigins = [
    'http://127.0.0.1:8188', 'http://localhost:8188', 'http://[::1]:8188',
    'http://127.0.0.1:8189', 'http://127.0.0.1:8288',
    'https://api.openai.com', 'https://api.deepseek.com', 'https://api.anthropic.com',
    'https://generativelanguage.googleapis.com',
    'https://image.novelai.net', 'https://api.novelai.net',
    'https://api.minimaxi.com', 'https://ark.cn-beijing.volces.com', 'https://mupixart.com',
];

function parseHttpUrl(input) {
    let url;
    try {
        url = new URL(input);
    } catch {
        throw Object.assign(new Error('上游 URL 无效'), { statusCode: 400 });
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw Object.assign(new Error('上游仅支持不带内嵌凭据的 HTTP(S) URL'), { statusCode: 400 });
    }
    return url;
}

export function createOutboundPolicy(origins = process.env.STUDIO_UPSTREAM_ORIGINS || '') {
    const allowed = new Set(defaultOrigins);
    const entries = Array.isArray(origins) ? origins : String(origins).split(',');
    for (const entry of entries) {
        if (!entry.trim()) continue;
        const url = parseHttpUrl(entry.trim());
        if (url.pathname !== '/' || url.search || url.hash) {
            throw new Error('STUDIO_UPSTREAM_ORIGINS 只接受完整来源（协议、主机和端口），不接受路径或通配符');
        }
        allowed.add(url.origin);
    }
    const runner = (callback, onBlocked) => policies.run({ allowed, onBlocked }, callback);
    // 暴露内置来源与可变集合，供管理员在运行时追加持久化授权来源
    runner.allowed = allowed;
    runner.defaultOrigins = new Set(allowed);
    return runner;
}

/** 将任意 URL 规范化为 origin（协议+主机+端口），非法时抛出 400 */
export function normalizeOrigin(input) {
    const url = parseHttpUrl(String(input || '').trim());
    return url.origin;
}

/** 已保存档案只为当前云端请求开放指定来源。 */
export function withCloudProfile(profile, callback, { publicOnly = false } = {}) {
    const inputs = [profile.baseUrl, profile.submitPath, profile.pollPath, profile.editPath]
        .filter(value => typeof value === 'string' && /^https?:\/\//i.test(value.trim()));
    const origins = new Set((publicOnly ? inputs.slice(0, 1) : inputs).map(normalizeOrigin));
    return cloudProfiles.run({ origins, publicOnly }, callback);
}

async function fetchPublicProfile(url, options, signal) {
    const requestSignal = signal || AbortSignal.timeout(300_000);
    const { address, family } = await resolvePublicHost(url.hostname, undefined, requestSignal);
    const outgoing = new Request(url, { ...options, signal: requestSignal, redirect: 'manual' });
    const headers = Object.fromEntries(outgoing.headers);
    headers['accept-encoding'] = 'identity';
    if (typeof options.body === 'string') headers['content-length'] = String(Buffer.byteLength(options.body));
    const connect = url.protocol === 'https:' ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
        const req = connect(url, {
            method: outgoing.method, headers, signal: requestSignal, agent: false, family, autoSelectFamily: false,
            lookup: (_host, lookupOptions, callback) => lookupOptions.all
                ? callback(null, [{ address, family }]) : callback(null, address, family),
        }, upstream => {
            const status = upstream.statusCode;
            const responseHeaders = new Headers();
            for (const [name, value] of Object.entries(upstream.headers)) {
                if (value === undefined) continue;
                for (const item of Array.isArray(value) ? value : [value]) responseHeaders.append(name, item);
            }
            if (outgoing.method === 'HEAD' || [204, 205, 304].includes(status)) {
                upstream.resume();
                resolve(new Response(null, { status, headers: responseHeaders }));
                return;
            }
            const decoder = { gzip: createGunzip, deflate: createInflate, br: createBrotliDecompress }[
                responseHeaders.get('content-encoding')?.toLowerCase()];
            let stream = upstream;
            if (decoder) {
                stream = decoder();
                void pipeline(upstream, stream).catch(() => {});
                responseHeaders.delete('content-encoding');
                responseHeaders.delete('content-length');
            }
            resolve(new Response(Readable.toWeb(stream), { status, headers: responseHeaders }));
        });
        req.once('error', reject);
        if (outgoing.body) void pipeline(Readable.fromWeb(outgoing.body), req).catch(reject);
        else req.end();
    });
}

function blockedOrigin(url) {
    // 由工作室策略层发出可信信号，不能根据第三方的 403 文本引导用户授信。
    policies.getStore()?.onBlocked?.(url.origin);
    return Object.assign(new Error(`未授权的上游来源：${url.origin}；请在「连接 → AI 伙伴 → 信任来源」中添加`),
        { statusCode: 403, blockedOrigin: url.origin });
}

// 下载公网媒体时只查询信任状态，普通公网 HTTPS 地址不需要额外授信。
export function isOriginAllowed(origin) {
    const allowed = policies.getStore()?.allowed || new Set(defaultOrigins);
    return allowed.has(origin);
}

/** 校验目标是否在当前请求上下文的授权来源内（用于 WebSocket 等不走 fetchUpstream 的连接） */
export function assertOriginAllowed(input) {
    const url = parseHttpUrl(input);
    if (!isOriginAllowed(url.origin)) throw blockedOrigin(url);
    return url;
}

export async function fetchUpstream(input, options = {}, { timeoutMs = 120_000, maxBytes = 16 * MiB, followDownloadRedirects = false } = {}) {
    let url = parseHttpUrl(input);
    const timeout = timeoutMs === 0 ? null : AbortSignal.timeout(timeoutMs);
    const signal = options.signal && timeout ? AbortSignal.any([options.signal, timeout]) : options.signal || timeout;
    const plainDownload = followDownloadRedirects && (options.method || 'GET') === 'GET' &&
        !options.body && [...new Headers(options.headers)].length === 0;
    let response;
    for (let hop = 0; ; hop++) {
        const cloud = cloudProfiles.getStore();
        const authorized = !cloud?.publicOnly && isOriginAllowed(url.origin);
        const savedCloudOrigin = cloud?.origins.has(url.origin);
        if (!authorized && !savedCloudOrigin) {
            if (cloud?.publicOnly) throw Object.assign(new Error('云端请求超出已保存档案的来源范围，请检查档案地址。'), { statusCode: 403 });
            throw blockedOrigin(url);
        }
        try {
            response = authorized ? await fetch(url, { ...options, redirect: 'manual', signal })
                : await fetchPublicProfile(url, options, signal);
        } catch (err) {
            if (signal?.aborted) throw signal.reason;
            if (!authorized) {
                throw Object.assign(new Error(`无法连接已保存的云端档案 ${url.origin}：${err.message}`, { cause: err }), { code: 'UPSTREAM_CONNECT_FAILED' });
            }
            const code = err?.cause?.code || err?.cause?.errors?.[0]?.code || err?.code;
            const reason = typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? `（${code}）` : '';
            throw Object.assign(new Error(`无法连接已授权的上游 ${url.origin}${reason}`, { cause: err }), { code: 'UPSTREAM_CONNECT_FAILED' });
        }
        if (![301, 302, 303, 307, 308].includes(response.status)) break;
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => { });
        if (!plainDownload || !location || hop >= 3) {
            throw new Error('上游发生重定向，请配置最终服务地址');
        }
        const nextUrl = parseHttpUrl(new URL(location, url));
        if (url.protocol === 'https:' && nextUrl.protocol !== 'https:') {
            throw new Error('不允许上游下载降级为 HTTP');
        }
        url = nextUrl;
    }
    const tooLarge = () => new Error(`上游响应超过大小限制（${Math.ceil(maxBytes / MiB)} MiB）`);
    if (response.body && Number(response.headers.get('content-length')) > maxBytes) {
        await response.body.cancel().catch(() => { });
        throw tooLarge();
    }
    if (!response.body) return response;
    const reader = response.body.getReader();
    let received = 0;
    const limitedBody = new ReadableStream({
        async pull(controller) {
            try {
                const { done, value } = await reader.read();
                if (done) {
                    controller.close();
                    return;
                }
                received += value.byteLength;
                if (received > maxBytes) {
                    controller.error(tooLarge());
                    await reader.cancel().catch(() => { });
                    return;
                }
                controller.enqueue(value);
            } catch (err) {
                controller.error(signal?.aborted ? signal.reason : err);
            }
        },
        cancel(reason) {
            return reader.cancel(reason);
        },
    });
    return new Response(limitedBody, { status: response.status, statusText: response.statusText, headers: response.headers });
}
