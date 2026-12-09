import { BlockList, isIP } from 'node:net';
import {
    expandCloudMediaProtocolPath, expandCloudMediaTemplate, normalizeCloudMediaProtocol, readProtocolPath,
} from './cloud-media-protocol.mjs';
import { fetchUpstream } from './outbound-policy.mjs';
import { createPollRetry, describePollRetry, parseRetryAfter } from './poll-retry.mjs';
import { downloadPublicMedia } from './public-image-download.mjs';
import { CLOUD_VIDEO_INLINE_LIMIT } from '../public/js/core/cloud-media-inputs.js';

export const CUSTOM_CLOUD_MEDIA_PROTOCOL = 'custom-protocol';

const privateIpv4 = new BlockList();
for (const [address, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) {
    privateIpv4.addSubnet(address, bits);
}

export function getCustomChannelConfig(profile, kind) {
    if (!profile?.protocolConfig) throw Object.assign(new Error('此档案缺少渠道协议配置，请重新导入。'), { statusCode: 400 });
    const config = normalizeCloudMediaProtocol({ ...profile.protocolConfig, name: profile.name || profile.protocolConfig.name,
        baseUrl: profile.baseUrl || profile.protocolConfig.baseUrl, model: profile.model || profile.protocolConfig.model });
    if (config.kind !== kind) throw Object.assign(new Error('导入协议的图视类型与档案不一致。'), { statusCode: 400 });
    return config;
}

function authHeaders(config, apiKey) {
    if (config.auth.type === 'none') return {};
    const key = String(apiKey || '').trim();
    if (!key) throw new Error('请在当前云端渠道档案填写并保存 API Key。');
    return config.auth.type === 'bearer' ? { Authorization: `Bearer ${key}` } : { [config.auth.header]: key };
}

function endpoint(config, path, values = {}) {
    const base = new URL(config.baseUrl);
    const suffix = expandCloudMediaProtocolPath(path, values);
    const url = new URL(`${config.baseUrl.replace(/\/+$/, '')}/${suffix.replace(/^\/+/, '')}`);
    if (url.origin !== base.origin) throw new Error('协议端点必须与 Base URL 同源。');
    return url;
}

function ratioNumber(value) {
    const [w, h] = String(value || '').split(':').map(Number);
    return w > 0 && h > 0 && Number.isFinite(w / h) ? w / h : 0;
}

function positiveNumber(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function base64Payload(value) {
    return value.slice(value.indexOf(',') + 1);
}

function resolutionNumber(value) {
    const match = /^(\d+(?:\.\d+)?)([kp])$/i.exec(String(value));
    return match ? Number(match[1]) * (match[2].toLowerCase() === 'k' ? 1024 : 1) : 0;
}

function reduceRatio(width, height) {
    let a = width;
    let b = height;
    while (b) [a, b] = [b, a % b];
    return `${width / a}:${height / a}`;
}

export function computeCustomMediaSizing(params, config) {
    const { sizing = {}, kind } = config;
    const [, sizeWidth, sizeHeight] = /^(\d+)\s*[x×*]\s*(\d+)$/i.exec(String(params.size || '')) || [];
    const dimension = value => Math.min(32768, Math.round(positiveNumber(value) || 0)) || undefined;
    const requestedWidth = dimension(params.width ?? sizeWidth);
    const requestedHeight = dimension(params.height ?? sizeHeight);
    const sourceWidth = dimension(params.sourceWidth);
    const sourceHeight = dimension(params.sourceHeight);
    const explicitRatio = ratioNumber(params.aspectRatio) ? String(params.aspectRatio) : '';
    const ownRatio = requestedWidth && requestedHeight ? reduceRatio(requestedWidth, requestedHeight) : '';
    const sourceRatio = sourceWidth && sourceHeight ? reduceRatio(sourceWidth, sourceHeight) : '';
    const targetRatio = explicitRatio || ownRatio || sourceRatio || (kind === 'image' ? '1:1' : '16:9');
    const ratioMap = sizing.ratioMap || {};
    const requestedRatio = ratioNumber(targetRatio);
    const supportedRatios = sizing.ratios?.length ? sizing.ratios : Object.keys(ratioMap);
    const closestRatio = supportedRatios.reduce((closest, ratio) => !closest || Math.abs(Math.log(ratioNumber(ratio) / requestedRatio)) <
        Math.abs(Math.log(ratioNumber(closest) / requestedRatio)) ? ratio : closest, '') || targetRatio;
    const values = {};
    if (!sizing.mode || sizing.mode === 'none') return { values };
    values.aspect_ratio = ratioMap[closestRatio] ?? closestRatio;

    const choices = sizing.resolutions || [];
    const requestedResolution = String(params.resolution || params.profile?.resolution || '');
    const matched = choices.find(value => String(value).toLowerCase() === requestedResolution.toLowerCase());
    const targetResolution = resolutionNumber(requestedResolution);
    values.resolution = matched || (targetResolution && choices.some(resolutionNumber)
        ? choices.filter(resolutionNumber).reduce((best, value) => Math.abs(resolutionNumber(value) - targetResolution) < Math.abs(resolutionNumber(best) - targetResolution) ? value : best)
        : sizing.defaultResolution || choices[0]);
    if (sizing.mode === 'pixels') {
        const ratio = ratioNumber(closestRatio);
        const shortEdge = Math.min(16384, resolutionNumber(values.resolution || requestedResolution) || (kind === 'image' ? 1024 : 720));
        const roundedEven = value => Math.min(32768, Math.max(2, Math.round(value / 2) * 2));
        values.width = requestedWidth || (kind === 'image' && !requestedHeight ? 1024 : roundedEven(shortEdge * Math.max(1, ratio)));
        values.height = requestedHeight || (requestedWidth ? roundedEven(requestedWidth / ratio) : roundedEven(shortEdge * Math.max(1, 1 / ratio)));
        values.size = sizing.sizeTemplate ? expandCloudMediaTemplate(sizing.sizeTemplate, values) : `${values.width}x${values.height}`;
    }
    return { values, requestedSize: values.width ? `${values.width}x${values.height}` : undefined,
        appliedSizing: { aspectRatio: values.width ? reduceRatio(values.width, values.height) : closestRatio, resolution: values.resolution,
            ...(values.width ? { width: values.width, height: values.height } : {}) } };
}

export function referenceUrl(value) {
    let url;
    if (typeof value !== 'string' || value.length > 2048 || /\s/.test(value)) throw new Error('参考素材需要可公开访问的 HTTP(S) URL。');
    try { url = new URL(value); } catch { throw new Error('参考素材需要可公开访问的 HTTP(S) URL。'); }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const family = isIP(host);
    const privateHost = family === 4 ? privateIpv4.check(host) : family === 6 ? !/^[23][\da-f]{3}:/i.test(host) :
        !host.includes('.') || /\.(local|localhost|internal|lan|home|test|invalid)\.?$/i.test(host);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || privateHost) {
        throw new Error('参考素材需要可公开访问的 HTTP(S) URL。');
    }
    return url.href;
}

function imageDataUrl(value) {
    if (typeof value !== 'string' || !/^data:image\/(?:png|jpe?g|webp|gif|avif|bmp|heic|heif);base64,[A-Za-z\d+/=\r\n]+$/i.test(value)) {
        throw new Error('参考素材须为有效的图片数据。');
    }
    return value;
}

export function videoReferenceDataSize(value) {
    const match = typeof value === 'string' && /^data:video\/[\w.+-]+;base64,([A-Za-z\d+/=]+)$/i.exec(value);
    if (!match) throw new Error('参考视频须为有效的视频数据。');
    return Buffer.byteLength(match[1], 'base64');
}

async function referenceData(value, signal, kind = 'image') {
    const validate = kind === 'video' ? input => { videoReferenceDataSize(input); return input; } : imageDataUrl;
    if (/^data:/i.test(value)) return validate(value);
    const { buffer, contentType } = await downloadPublicMedia(referenceUrl(value), { signal, kind });
    const mime = String(contentType || '').split(';')[0].trim();
    if (buffer.length > (kind === 'video' ? CLOUD_VIDEO_INLINE_LIMIT : 20 * 1024 * 1024)) {
        throw new Error(kind === 'video' ? '参考视频超过 64 MiB。' : '单张参考素材超过 20 MiB。');
    }
    return validate(`data:${mime};base64,${buffer.toString('base64')}`);
}

function referenceList(urls = [], dataUrls = []) {
    if (!Array.isArray(urls) || !Array.isArray(dataUrls)) throw new Error('参考素材须为数组。');
    return [...urls, ...dataUrls].filter(Boolean);
}

async function listValues(values, refs, { mode, max, prefix, kind, label }, signal) {
    if (!refs.length) return;
    if (!mode || mode === 'none') throw new Error(`当前渠道协议没有声明${label}支持。`);
    if (refs.length > max) throw new Error(`当前渠道最多接收 ${max} 个${label}。`);
    if (mode === 'url') {
        values[`${prefix}_urls`] = refs.map(referenceUrl);
        values[`${prefix}_url`] = values[`${prefix}_urls`][0];
        return;
    }
    const inline = [];
    let total = 0;
    for (const ref of refs) {
        const data = await referenceData(ref, signal, kind);
        if (kind === 'video') {
            total += videoReferenceDataSize(data);
            if (total > CLOUD_VIDEO_INLINE_LIMIT) throw new Error('本地参考视频合计超过 64 MiB。');
        }
        inline.push(data);
    }
    values[`${prefix}_data_urls`] = inline;
    values[`${prefix}_data_url`] = inline[0];
    values[`${prefix}_base64s`] = inline.map(base64Payload);
    values[`${prefix}_base64`] = values[`${prefix}_base64s`][0];
}

async function mediaInputs(params, config, signal) {
    const caps = config.references || {};
    const images = referenceList(params.referenceUrls, params.referenceDataUrls);
    const videos = referenceList(params.referenceVideoUrls, params.referenceVideoDataUrls);
    const first = params.firstFrameUrl || params.firstFrameDataUrl || params.sourceImageDataUrl;
    const last = params.lastFrameUrl || params.lastFrameDataUrl;
    if (last && !first && caps.lastFrameNeedsFirst) throw new Error('这个渠道需要同时提供首帧和尾帧。');
    if ((first || last) && (images.length || videos.length) && caps.exclusiveFrameReferences) {
        throw new Error('这个渠道的首尾帧与参考素材为两种独立模式，请任选一种。');
    }
    const values = {};
    await listValues(values, images, { mode: caps.images, max: caps.maxImages ?? 10, prefix: 'reference', label: '参考图', kind: 'image' }, signal);
    await listValues(values, videos, { mode: caps.videos, max: caps.maxVideos ?? 1, prefix: 'reference_video', label: '参考视频', kind: 'video' }, signal);
    for (const [label, field, variable, input] of [
        ['首帧', 'firstFrame', 'first_frame', first],
        ['尾帧', 'lastFrame', 'last_frame', last],
    ]) {
        if (!input) continue;
        if (!caps[field] || caps[field] === 'none') throw new Error(`当前渠道协议没有声明${label}支持。`);
        if (caps[field] === 'url' && /^data:/i.test(input)) throw new Error(`此渠道仅接收公网${label}链接。`);
        if (caps[field] === 'url') values[`${variable}_url`] = referenceUrl(input);
        else {
            values[`${variable}_data_url`] = await referenceData(input, signal);
            values[`${variable}_base64`] = base64Payload(values[`${variable}_data_url`]);
        }
    }
    return values;
}

function statusMatches(value, statuses) {
    return value != null && statuses?.some(status => String(status).toLowerCase() === String(value).toLowerCase());
}

function readStatus(json, spec) {
    const status = readProtocolPath(json, spec.statusPath);
    if (statusMatches(status, spec.failedStatuses)) {
        const detail = readProtocolPath(json, spec.errorPath);
        throw Object.assign(new Error(typeof detail === 'string' && detail.trim() ? detail.slice(0, 500) : `远端任务失败（${status}）`), { remoteTaskTerminal: true });
    }
    return status;
}

function configuredResult(json, spec, config, requestUrl, values) {
    if (!spec) return null;
    const status = readStatus(json, spec);
    if (spec.successStatuses?.length && !statusMatches(status, spec.successStatuses)) return null;
    const dataUrl = readProtocolPath(json, spec.dataUrlPath);
    const base64 = readProtocolPath(json, spec.base64Path);
    const mimeType = readProtocolPath(json, spec.mimeTypePath) || spec.mimeType;
    if (typeof dataUrl === 'string' && dataUrl) return { dataUrl };
    if (typeof base64 === 'string' && base64) return base64.startsWith('data:') ? { dataUrl: base64 } : { b64: base64, mimeType };
    const url = readProtocolPath(json, spec.urlPath);
    if (typeof url === 'string' && url.trim()) {
        if (url.startsWith('data:')) return { dataUrl: url };
        return { url: new URL(url, requestUrl).href };
    }
    const fileId = readProtocolPath(json, spec.fileIdPath);
    if (spec.downloadPath && (!spec.fileIdPath || fileId != null)) {
        return { downloadUrl: endpoint(config, spec.downloadPath, { ...values, file_id: fileId }) };
    }
    return null;
}

async function requestProtocol(url, { method = 'GET', body, encoding, headers, signal, fetcher, binary }) {
    const opts = { method, headers: { ...headers }, signal };
    if (body !== undefined) {
        if (encoding === 'form' || encoding === 'multipart') {
            const form = encoding === 'multipart' ? new FormData() : new URLSearchParams();
            for (const [key, raw] of Object.entries(body)) {
                for (const value of Array.isArray(raw) ? raw : [raw]) {
                    if (encoding === 'multipart' && typeof value === 'string' && /^data:(?:image|video)\/[^;,]+;base64,/i.test(value)) {
                        const comma = value.indexOf(',');
                        const mime = value.slice(5, value.indexOf(';'));
                        const extension = mime === 'video/quicktime' ? 'mov' : mime.split('/')[1].replace(/^x-/, '');
                        form.append(key, new Blob([Buffer.from(value.slice(comma + 1), 'base64')], { type: mime }), `reference.${extension}`);
                    } else form.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
                }
            }
            opts.body = form;
        } else {
            opts.headers['Content-Type'] = 'application/json';
            opts.body = JSON.stringify(body);
        }
    }
    const response = await fetcher(url, opts, { timeoutMs: 180_000, maxBytes: 96 * 1024 * 1024 });
    const type = String(response.headers.get('content-type') || '').split(';')[0].trim();
    if (response.ok && (/^(?:image|video)\//i.test(type) || (binary && !/(?:json|text|html)/i.test(type)))) {
        return { binary: Buffer.from(await response.arrayBuffer()), mimeType: type };
    }
    const raw = await response.text();
    let json;
    try { json = JSON.parse(raw); } catch { /* 状态码及响应格式交给下方统一报错。 */ }
    if (!response.ok) {
        const detail = json?.error?.message || json?.message || json?.error || raw;
        // 状态码与 Retry-After 随错误带出，供轮询判断是暂时性故障还是明确失败。
        throw Object.assign(new Error(`渠道请求失败（HTTP ${response.status}）${typeof detail === 'string' && detail ? `：${detail.slice(0, 400)}` : ''}`), {
            httpStatus: response.status, retryAfterMs: parseRetryAfter(response.headers.get('retry-after')),
        });
    }
    if (json === undefined) throw new Error('渠道响应与协议不符，预期 JSON 或直接返回的图片、视频文件。');
    return { json };
}

function remoteId(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return '';
    const text = String(value).trim();
    return text && text.length <= 512 && !/[\x00-\x1f\x7f]/.test(text) && !['.', '..'].includes(text) ? text : '';
}

export async function runCustomCloudMedia(params, { kind, onProgress, onTaskReceipt, signal, download, sleep, fetcher = fetchUpstream }) {
    const config = getCustomChannelConfig(params.profile, kind);
    const headers = authHeaders(config, params.profile.apiKey);
    const configPoll = config.poll;
    const resuming = params.remoteTaskId != null;
    let taskId = resuming ? remoteId(params.remoteTaskId) : '';
    if (resuming && (!configPoll || !taskId)) throw new Error('当前档案无法续取该原始任务，请核对任务 ID 和轮询协议。');
    const prompt = String(params.prompt || '').trim();
    const sizing = computeCustomMediaSizing(params, config);
    const variables = { model: config.model, prompt, ...sizing.values,
        duration: positiveNumber(params.duration ?? params.profile.duration), fps: positiveNumber(params.fps),
        seed: Number.isSafeInteger(params.seed) ? params.seed : undefined };
    const request = (url, options) => requestProtocol(url, { headers, signal, fetcher, ...options });
    let phase = 'accepted';
    try {
        let found;
        if (!resuming) {
            if (!config.model && (config.submit.path.includes('{{model}}') || JSON.stringify(config.submit.body).includes('{{model}}'))) {
                throw new Error('当前协议的提交需要模型 ID，请先在渠道档案填写。');
            }
            Object.assign(variables, await mediaInputs(params, config, signal));
            if ((kind === 'image' && !prompt) || (kind === 'video' && !prompt && !variables.first_frame_url && !variables.first_frame_data_url &&
                !variables.last_frame_url && !variables.last_frame_data_url && !variables.reference_urls?.length && !variables.reference_data_urls?.length &&
                !variables.reference_video_urls?.length && !variables.reference_video_data_urls?.length)) {
                throw new Error('请输入提示词或提供协议支持的视频素材。');
            }
            const submitUrl = endpoint(config, config.submit.path, variables);
            const applied = sizing.appliedSizing;
            const sizeLabel = [applied?.width ? sizing.requestedSize : applied?.aspectRatio, applied?.resolution].filter(Boolean).join(' · ');
            onProgress?.(14, `正在提交 ${config.name}${sizeLabel ? `（${sizeLabel}）` : ''}…`);
            const response = await request(submitUrl, { method: 'POST', encoding: config.submit.encoding, binary: (config.submit.result || config.result).binary,
                body: expandCloudMediaTemplate(config.submit.body, variables) });
            found = response.binary ? { buffer: response.binary, mimeType: response.mimeType } :
                configuredResult(response.json, config.submit.result || config.result, config, submitUrl, variables);
            if (configPoll) taskId = remoteId(readProtocolPath(response.json, configPoll.taskIdPath));
            if (!found && !taskId) throw new Error('渠道提交已响应，协议未读到成品或任务 ID。请核对渠道订单记录与响应字段。');
        }

        if (!found) {
            const progress = (percent, detail) => onProgress?.(percent, detail, { remoteTaskId: taskId, remoteTaskPhase: phase });
            try { await onTaskReceipt?.(taskId, phase); } finally { progress(18, `${resuming ? '正在续查' : '渠道已受理'}任务 ${taskId}`); }
            const pollValues = { ...variables, task_id: taskId };
            const pollUrl = endpoint(config, configPoll.path, pollValues);
            const timeout = Math.max(1_000, Math.min(configPoll.timeoutMs || 600_000, positiveNumber(params.timeoutMs) || Infinity));
            const deadline = Date.now() + timeout;
            const pollSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
            const interval = configPoll.intervalMs || 2500;
            // 暂时性故障（网络、429、5xx）退避重试，连续失败 5 次才报错；400/401 等明确失败立即抛出。
            let attemptNow = 0;
            const queryWithRetry = createPollRetry({
                signal: pollSignal, sleep,
                onRetry: info => progress(Math.min(88, 18 + attemptNow * 4), describePollRetry(info)),
            });
            for (let attempt = 1; !found; attempt += 1) {
                if (Date.now() >= deadline) throw new Error('等待渠道出片超时，可用原任务 ID 继续取回。');
                try {
                    if (!resuming || attempt > 1) await sleep(interval, pollSignal);
                    attemptNow = attempt;
                    const response = await queryWithRetry(() => request(pollUrl, { method: configPoll.method || 'GET', signal: pollSignal, binary: config.result.binary,
                        ...(configPoll.body ? { body: expandCloudMediaTemplate(configPoll.body, pollValues) } : {}) }));
                    if (response.binary) {
                        found = { buffer: response.binary, mimeType: response.mimeType };
                        break;
                    }
                    const state = readStatus(response.json, configPoll);
                    if (state == null) throw new Error(`渠道轮询响应缺少状态字段 ${configPoll.statusPath}，请核对协议。`);
                    progress(Math.min(88, 18 + attempt * 4), `渠道任务状态 ${String(state).slice(0, 80)} · 第 ${attempt} 次查询`);
                    if (statusMatches(state, configPoll.successStatuses)) {
                        phase = 'result_ready';
                        found = configuredResult(response.json, config.result, config, pollUrl, pollValues);
                        if (!found) throw new Error('渠道任务已完成，协议未读到成品。请核对返回字段后续取原任务。');
                    }
                } catch (error) {
                    if (!signal?.aborted && pollSignal.aborted) throw new Error('等待渠道出片超时，可用原任务 ID 继续取回。', { cause: error });
                    throw error;
                }
            }
            phase = 'result_ready';
            await onTaskReceipt?.(taskId, phase);
        } else if (taskId) {
            await onTaskReceipt?.(taskId, phase);
            phase = 'result_ready';
            await onTaskReceipt?.(taskId, phase);
        }

        onProgress?.(92, '正在取回渠道成品…', { remoteTaskId: taskId || undefined, remoteTaskPhase: taskId ? phase : undefined });
        let result;
        if (found.downloadUrl) {
            const response = await fetcher(found.downloadUrl, { headers, signal }, { timeoutMs: 300_000, maxBytes: 128 * 1024 * 1024 });
            if (!response.ok) throw new Error(`渠道取件失败（HTTP ${response.status}）。`);
            result = { buffer: Buffer.from(await response.arrayBuffer()), mimeType: response.headers.get('content-type') };
        } else result = found.buffer ? found : await download(found, { authHeaders: headers, baseUrl: config.baseUrl, kind, signal, publicOnly: true });
        return { ...result, model: config.model, requestedSize: sizing.requestedSize, appliedSizing: sizing.appliedSizing, remoteTaskId: taskId || undefined };
    } catch (error) {
        if (taskId) {
            const receiptPhase = error.remoteTaskTerminal ? 'failed' : phase;
            try { await onTaskReceipt?.(taskId, receiptPhase); } catch { /* 回执写入失败时保留原始错误和任务 ID。 */ }
            throw Object.assign(error, { remoteTaskId: taskId, remoteTaskPhase: receiptPhase });
        }
        throw error;
    }
}

export async function getCustomChannelModels(profile, kind) {
    const config = getCustomChannelConfig(profile, kind);
    if (!config.models) return { models: config.model ? [config.model] : [], configuredOnly: true };
    const response = await requestProtocol(endpoint(config, config.models.path, { model: config.model }), {
        headers: authHeaders(config, profile.apiKey), fetcher: fetchUpstream,
    });
    const list = readProtocolPath(response.json, config.models.listPath);
    if (!Array.isArray(list)) throw new Error('渠道模型列表响应与协议不符。');
    const options = new Map();
    for (const entry of list) {
        const id = typeof entry === 'string' ? entry : readProtocolPath(entry, config.models.idPath || 'id');
        if (typeof id !== 'string' || !id) continue;
        const label = readProtocolPath(entry, config.models.labelPath || 'name');
        options.set(id, typeof label === 'string' && label.trim() ? label : id);
    }
    return { models: [...options.keys()].sort(), modelLabels: Object.fromEntries(options) };
}
