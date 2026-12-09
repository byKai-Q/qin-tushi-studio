import { CLOUD_IMAGE_PROTOCOLS, CLOUD_VIDEO_PROTOCOLS } from '../public/js/core/cloud-presets.js';
import { CLOUD_MEDIA_PROTOCOL_FORMAT, CLOUD_MEDIA_TEMPLATE_VARIABLES, CLOUD_MEDIA_PROTOCOL_CONVERSION_PROMPT } from '../public/js/core/cloud-channel-format.js';

export { CLOUD_MEDIA_PROTOCOL_FORMAT };
export const CLOUD_MEDIA_PROFILE_FORMAT = 'qin-cloud-media-profile';
export const CUSTOM_CLOUD_MEDIA_PROTOCOL = 'custom-protocol';
const sharePrefix = 'qin-cloud-media://import#';
const maxConfigBytes = 96 * 1024;
const variables = new Set(CLOUD_MEDIA_TEMPLATE_VARIABLES);
const imageMappingSources = ['reference_urls', 'reference_data_urls', 'reference_base64s'];
const videoMappingSources = ['reference_video_urls', 'reference_video_data_urls', 'reference_video_base64s'];
const mappingSources = new Set([...imageMappingSources, ...videoMappingSources]);
const queryVariables = new Set([...variables, 'task_id']);
const downloadVariables = new Set(['model', 'task_id', 'file_id']);
const sizeVariables = new Set(['width', 'height']);
const templateToken = /\{\{([a-z][a-z0-9_]*)\}\}/g;
const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype']);
const credentials = /^(?:key|(?:x)?(?:api|auth|access|secret|private|client|account|subscription)(?:key|token|secret|password|idsecret)|xgoogapikey|authorization|proxyauthorization|authentication|token|bearer|cookie|setcookie|password|passphrase|credentials|secret|signature|sig|xamzsignature|xgoogsignature|refresh(?:token|key))$/i;
const isCredential = key => credentials.test(key.replace(/[^a-z0-9]/gi, ''));
const invalid = label => Object.assign(new Error(`云端渠道配置无效：${label}`), { statusCode: 400 });

function text(value, label, max = 512) {
    if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw invalid(label);
    return value.trim();
}

function object(value, label, keys) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
        throw invalid(label);
    }
    if (keys && Object.keys(value).some(key => !keys.includes(key))) throw invalid(`${label}含未知字段`);
    return value;
}

function choice(value, allowed, label) {
    if (!allowed.includes(value)) throw invalid(label);
    return value;
}

function integer(value, min, max, label) {
    if (!Number.isInteger(value) || value < min || value > max) throw invalid(label);
    return value;
}

function baseAddress(value) {
    let url;
    try { url = new URL(text(value, 'Base URL', 2048)); } catch { throw invalid('Base URL 须为 HTTP(S) 服务地址'); }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw invalid('Base URL 不能含凭据、查询参数或片段');
    }
    return url.href.replace(/\/+$/, '');
}

function validateTemplateString(value, allowed, label) {
    const stripped = value.replace(templateToken, (token, name) => {
        if (!allowed.has(name)) throw invalid(`${label}含未知模板变量`);
        return '_';
    });
    if (/\{\{|\}\}/.test(stripped)) throw invalid(`${label}的模板语法无效`);
    return stripped;
}

function endpoint(value, label, allowed = new Set(['model'])) {
    const input = text(value, label, 2048);
    const plain = validateTemplateString(input, allowed, label);
    if (!plain.startsWith('/') || plain.startsWith('//') || /[\\#\s]/.test(plain)) throw invalid(`${label}须为同源相对路径`);
    const [pathname, search] = plain.split(/\?(.*)/s);
    for (const segment of pathname.split('/')) {
        let decoded;
        try { decoded = decodeURIComponent(segment); } catch { throw invalid(label); }
        if (decoded === '.' || decoded === '..' || /[/\\\x00-\x1f\x7f]/.test(decoded)) throw invalid(`${label}含无效路径段`);
    }
    if ([...new URLSearchParams(search).keys()].some(isCredential)) throw invalid(`${label}不能在查询参数中包含凭据`);
    return input;
}

function normalizedPath(raw, label = '响应字段路径') {
    const path = text(raw, label, 256);
    if (path === '$') return path;
    const value = path.replace(/^\$\.?/, '').replace(/\[(\d+)\]/g, '.$1').replace(/^\./, '');
    const parts = value.split('.');
    if (!value || parts.length > 20 || parts.some(part => !/^[\w-]+$/.test(part) || forbiddenKeys.has(part))) throw invalid(label);
    return parts.join('.');
}

/** 从标准 JSON 路径读取自有属性，找不到时返回 undefined。 */
export function readProtocolPath(value, rawPath) {
    if (!rawPath) return undefined;
    const path = normalizedPath(rawPath);
    if (path === '$') return value;
    for (const part of path.split('.')) {
        if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) return undefined;
        value = value[part];
    }
    return value;
}

function jsonValue(value, allowed, label, depth = 0) {
    if (depth > 16) throw invalid(`${label}嵌套太深`);
    if (typeof value === 'string') {
        if (value.length > maxConfigBytes || /\bfile:\/\/|(?:https?:\/\/)[^\s/@]*:[^\s/@]*@|[?&](?:api[_-]?key|access[_-]?token|token|secret|password|signature|sig|x-amz-signature|x-goog-signature)=|\bBearer\s+[\w.+/=~-]{8,}/i.test(value)) {
            throw invalid(`${label}不能包含凭据或带签名的链接`);
        }
        validateTemplateString(value, allowed, label);
        return value;
    }
    if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return value;
    if (Array.isArray(value)) {
        if (value.length > 200) throw invalid(`${label}数组过长`);
        return value.map(item => jsonValue(item, allowed, label, depth + 1));
    }
    const json = object(value, label);
    const fields = Object.entries(json);
    if (Object.hasOwn(json, '$map') || Object.hasOwn(json, '$item')) {
        if (depth === 0 || fields.length !== 2 || !Object.hasOwn(json, '$item') || !mappingSources.has(json.$map) || !allowed.has(json.$map) || allowed.has('item')) {
            throw invalid(`${label}的参考素材数组映射无效`);
        }
        return { $map: json.$map, $item: jsonValue(json.$item, new Set([...allowed, 'item']), label, depth + 1) };
    }
    if (fields.length > 200 || fields.some(([key]) => forbiddenKeys.has(key) || isCredential(key) || /\{\{|\}\}/.test(key))) {
        throw invalid(`${label}不能包含凭据或动态字段名`);
    }
    return Object.fromEntries(fields.map(([key, item]) => [key, jsonValue(item, allowed, label, depth + 1)]));
}

/** 替换已校验的 JSON 模板。完整占位保留数字、数组等数据类型。 */
export function expandCloudMediaTemplate(template, values = {}) {
    if (typeof template === 'string') {
        const exact = /^\{\{([a-z][a-z0-9_]*)\}\}$/.exec(template);
        if (exact) return Object.hasOwn(values, exact[1]) ? values[exact[1]] : undefined;
        return template.replace(templateToken, (_, name) => {
            const value = Object.hasOwn(values, name) ? values[name] : undefined;
            if (!['string', 'number', 'boolean'].includes(typeof value)) throw invalid(`缺少可拼接的 ${name} 模板值`);
            return String(value);
        });
    }
    if (Array.isArray(template)) return template.flatMap(item => {
        const value = expandCloudMediaTemplate(item, values);
        return value === undefined ? [] : (item && Object.hasOwn(item, '$map') ? value : [value]);
    });
    if (template && typeof template === 'object') {
        if (Object.hasOwn(template, '$map')) {
            const source = Object.hasOwn(values, template.$map) ? values[template.$map] : undefined;
            if (source === undefined) return undefined;
            if (!mappingSources.has(template.$map) || !Array.isArray(source)) throw invalid('参考素材数组映射无效');
            return source.map(item => expandCloudMediaTemplate(template.$item, { ...values, item })).filter(item => item !== undefined);
        }
        return Object.fromEntries(Object.entries(template).flatMap(([key, item]) => {
            if (forbiddenKeys.has(key)) throw invalid('请求模板含保留字段');
            const value = expandCloudMediaTemplate(item, values);
            return value === undefined ? [] : [[key, value]];
        }));
    }
    return template;
}

export function expandCloudMediaProtocolPath(input, values = {}) {
    return input.replace(templateToken, (_, name) => {
        const value = Object.hasOwn(values, name) ? values[name] : undefined;
        if (!['number', 'string'].includes(typeof value) || !String(value).trim() || /^[.]{1,2}$/.test(String(value))) {
            throw invalid(`路径缺少有效的 ${name} 模板值`);
        }
        return encodeURIComponent(String(value));
    });
}

function authConfig(value = { type: 'none' }) {
    const auth = object(value, '鉴权', ['type', 'header']);
    const type = choice(auth.type, ['none', 'bearer', 'header'], '鉴权方式');
    if (type !== 'header') {
        if (auth.header !== undefined) throw invalid('当前鉴权方式不接受请求头名称');
        return { type };
    }
    const header = text(auth.header, '鉴权头名称', 80);
    if (!/^[a-z][a-z0-9-]*$/i.test(header) || !/^(authorization|(?:(?:x-)?[a-z0-9-]*-)?(?:key|token)|apikey)$/i.test(header) ||
        /^(?:proxy-|x-forwarded-|x-original-|x-real-)/i.test(header)) throw invalid('自定义鉴权头名称');
    return { type, header };
}

function statuses(value, label, required = false) {
    if (value === undefined && !required) return [];
    if (!Array.isArray(value) || value.length > 30 || (required && !value.length)) throw invalid(label);
    return value.map(item => typeof item === 'number' && Number.isFinite(item) ? item : text(item, label, 80));
}

function resultConfig(value, label) {
    const fields = ['urlPath', 'base64Path', 'dataUrlPath', 'mimeTypePath', 'statusPath', 'errorPath', 'fileIdPath',
        'downloadPath', 'mimeType', 'successStatuses', 'failedStatuses', 'binary'];
    const input = object(value, label, fields);
    const result = {};
    for (const key of fields.filter(key => key.endsWith('Path') && key !== 'downloadPath')) {
        if (input[key] !== undefined) result[key] = normalizedPath(input[key], `${label}.${key}`);
    }
    if (input.downloadPath !== undefined) result.downloadPath = endpoint(input.downloadPath, '成品取件路径', downloadVariables);
    if (result.downloadPath?.includes('{{file_id}}') && !result.fileIdPath) throw invalid('取件路径缺少 fileIdPath');
    if (input.mimeType !== undefined) {
        result.mimeType = text(input.mimeType, '成品 MIME 类型', 120);
        if (!/^(?:image|video)\/[a-z0-9.+-]+$/i.test(result.mimeType)) throw invalid('成品 MIME 类型');
    }
    if (input.binary !== undefined) result.binary = choice(input.binary, [true, false], '直接二进制响应设置');
    for (const key of ['successStatuses', 'failedStatuses']) {
        if (input[key] !== undefined) {
            if (!result.statusPath) throw invalid(`${label}设置状态值时须填写 statusPath`);
            result[key] = statuses(input[key], `${label}.${key}`);
        }
    }
    return result;
}

function pollConfig(value) {
    const poll = object(value, '查询', ['path', 'method', 'body', 'taskIdPath', 'statusPath', 'successStatuses', 'failedStatuses', 'errorPath', 'intervalMs', 'timeoutMs']);
    const method = choice(poll.method ?? 'GET', ['GET', 'POST'], '查询方法');
    const path = endpoint(poll.path, '查询路径', new Set(['model', 'task_id']));
    if (method === 'GET' && poll.body !== undefined) throw invalid('GET 查询不能发送 JSON 请求体');
    const body = method === 'POST' ? jsonValue(object(poll.body ?? {}, '查询请求体'), queryVariables, '查询请求体') : undefined;
    if (!path.includes('{{task_id}}') && !JSON.stringify(body || {}).includes('{{task_id}}')) throw invalid('查询须包含 {{task_id}}');
    const result = {
        path, method, ...(body !== undefined ? { body } : {}),
        taskIdPath: normalizedPath(poll.taskIdPath, '提交响应任务 ID 路径'),
        statusPath: normalizedPath(poll.statusPath, '查询响应状态路径'),
        successStatuses: statuses(poll.successStatuses, '成功状态值', true),
        failedStatuses: statuses(poll.failedStatuses, '失败状态值'),
        intervalMs: integer(poll.intervalMs ?? 5_000, 1_000, 120_000, '轮询间隔（毫秒）'),
        timeoutMs: integer(poll.timeoutMs ?? 900_000, 1_000, 10_800_000, '轮询总超时（毫秒）'),
    };
    if (poll.errorPath !== undefined) result.errorPath = normalizedPath(poll.errorPath, '查询响应错误路径');
    if (result.timeoutMs < result.intervalMs || result.successStatuses.some(state =>
        result.failedStatuses.some(failure => String(state).toLowerCase() === String(failure).toLowerCase()))) throw invalid('轮询时间或状态值冲突');
    return result;
}

function sizingConfig(value = { mode: 'none' }) {
    const raw = object(value, '尺寸能力', ['mode', 'ratios', 'resolutions', 'defaultResolution', 'ratioMap', 'sizeTemplate']);
    const mode = choice(raw.mode, ['none', 'ratio', 'pixels', 'resolution'], '尺寸模式');
    const sizing = { mode };
    if (raw.ratios !== undefined) {
        if (!Array.isArray(raw.ratios) || raw.ratios.length > 40 || raw.ratios.some(item => !/^[1-9]\d{0,4}:[1-9]\d{0,4}$/.test(item))) throw invalid('画面比例列表');
        sizing.ratios = [...new Set(raw.ratios)];
    }
    if (raw.ratioMap !== undefined) {
        const pairs = Object.entries(object(raw.ratioMap, '比例映射'));
        if (pairs.length > 40 || pairs.some(([ratio]) => !/^[1-9]\d{0,4}:[1-9]\d{0,4}$/.test(ratio) || (sizing.ratios?.length && !sizing.ratios.includes(ratio)))) throw invalid('比例映射');
        sizing.ratioMap = Object.fromEntries(pairs.map(([ratio, mapped]) => [ratio, text(mapped, '比例映射值', 80)]));
    }
    if (raw.resolutions !== undefined) {
        if (!Array.isArray(raw.resolutions) || !raw.resolutions.length || raw.resolutions.length > 30) throw invalid('清晰度档位');
        sizing.resolutions = [...new Set(raw.resolutions.map(item => text(item, '清晰度档位', 80)))];
    }
    if (raw.defaultResolution !== undefined || sizing.resolutions) {
        sizing.defaultResolution = choice(raw.defaultResolution ?? sizing.resolutions?.[0], sizing.resolutions || [], '默认清晰度档位');
    }
    if (mode === 'resolution' && !sizing.resolutions) throw invalid('清晰度模式须填写可用档位');
    if (raw.sizeTemplate !== undefined || mode === 'pixels') {
        sizing.sizeTemplate = text(raw.sizeTemplate ?? '{{width}}x{{height}}', '像素尺寸格式', 80);
        validateTemplateString(sizing.sizeTemplate, sizeVariables, '像素尺寸格式');
    }
    return sizing;
}

function referenceConfig(value = {}) {
    const refs = object(value, '参考素材', ['images', 'maxImages', 'firstFrame', 'lastFrame', 'videos', 'maxVideos',
        'lastFrameNeedsFirst', 'exclusiveFrameReferences']);
    const modes = ['none', 'url', 'data_url'];
    const images = choice(refs.images ?? 'none', modes, '参考图类型');
    const videos = choice(refs.videos ?? 'none', modes, '参考视频类型');
    return {
        images, maxImages: integer(refs.maxImages ?? (images === 'none' ? 0 : 1), images === 'none' ? 0 : 1, images === 'none' ? 0 : 50, '参考图数量上限'),
        firstFrame: choice(refs.firstFrame ?? 'none', modes, '首帧类型'),
        lastFrame: choice(refs.lastFrame ?? 'none', modes, '尾帧类型'),
        ...(videos !== 'none' || refs.maxVideos !== undefined ? { videos,
            maxVideos: integer(refs.maxVideos ?? (videos === 'none' ? 0 : 1), videos === 'none' ? 0 : 1,
                videos === 'none' ? 0 : 16, '参考视频数量上限') } : {}),
        ...(refs.lastFrameNeedsFirst !== undefined ? {
            lastFrameNeedsFirst: choice(refs.lastFrameNeedsFirst, [true, false], '尾帧需首帧设置'),
        } : {}),
        ...(refs.exclusiveFrameReferences !== undefined ? {
            exclusiveFrameReferences: choice(refs.exclusiveFrameReferences, [true, false], '首尾帧与参考素材互斥设置'),
        } : {}),
    };
}

function checkReferenceTemplate(refs, body) {
    const encoded = JSON.stringify(body);
    const used = new Set([
        ...[...encoded.matchAll(templateToken)].map(([, name]) => name),
        ...[...encoded.matchAll(/"\$map":"([a-z][a-z0-9_]*)"/g)].map(([, name]) => name),
    ]);
    const has = list => list.some(name => used.has(name));
    for (const [label, mode, urlKeys, dataKeys] of [
        ['参考图', refs.images, ['reference_url', 'reference_urls'], ['reference_data_url', 'reference_data_urls', 'reference_base64', 'reference_base64s']],
        ['首帧', refs.firstFrame, ['first_frame_url'], ['first_frame_data_url', 'first_frame_base64']],
        ['尾帧', refs.lastFrame, ['last_frame_url'], ['last_frame_data_url', 'last_frame_base64']],
        ['参考视频', refs.videos, ['reference_video_url', 'reference_video_urls'],
            ['reference_video_data_url', 'reference_video_data_urls', 'reference_video_base64', 'reference_video_base64s']],
    ]) {
        if (has(urlKeys) !== (mode === 'url') || has(dataKeys) !== (mode === 'data_url')) {
            throw invalid(`${label}能力与提交模板引用的变量不一致`);
        }
    }
    if (refs.maxImages > 1 && !has(imageMappingSources)) throw invalid('多参考图须使用数组变量');
    if (refs.maxVideos > 1 && !has(videoMappingSources)) throw invalid('多参考视频须使用数组变量');
}

function modelsConfig(value) {
    const models = object(value, '模型列表', ['path', 'listPath', 'idPath', 'labelPath']);
    const result = { path: endpoint(models.path, '模型列表路径'), listPath: normalizedPath(models.listPath, '模型列表字段路径') };
    for (const key of ['idPath', 'labelPath']) if (models[key] !== undefined) result[key] = normalizedPath(models[key], `模型列表.${key}`);
    return result;
}

function boundedConfig(value) {
    let encoded;
    try { encoded = JSON.stringify(value); } catch { throw invalid('配置必须是普通 JSON 数据'); }
    if (!encoded || Buffer.byteLength(encoded) > maxConfigBytes) throw invalid('配置文件超过 96 KiB');
    return encoded;
}

export function normalizeCloudMediaProtocol(value) {
    const raw = object(value, '协议配置', ['format', 'version', 'name', 'kind', 'baseUrl', 'auth', 'submit', 'result', 'poll', 'sizing', 'references', 'model', 'models', 'sources']);
    if (raw.format !== CLOUD_MEDIA_PROTOCOL_FORMAT || raw.version !== 1) throw invalid('协议格式或版本');
    boundedConfig(raw);
    const submit = object(raw.submit, '提交', ['path', 'method', 'encoding', 'body', 'result']);
    const result = raw.result !== undefined ? resultConfig(raw.result, '成品响应') : undefined;
    const submitResult = submit.result !== undefined ? resultConfig(submit.result, '提交响应') : undefined;
    const finalResult = raw.poll ? result : (submitResult || result);
    if (!finalResult || !['urlPath', 'base64Path', 'dataUrlPath', 'downloadPath', 'binary'].some(key => finalResult[key])) throw invalid('缺少成品结果字段');
    if (raw.poll && result?.binary) throw invalid('轮询需要 JSON 状态，异步二进制成品请填写同源取件路径');
    const config = {
        format: CLOUD_MEDIA_PROTOCOL_FORMAT, version: 1,
        name: text(raw.name, '渠道名称', 180), kind: choice(raw.kind, ['image', 'video'], '媒体类型'), baseUrl: baseAddress(raw.baseUrl), auth: authConfig(raw.auth),
        submit: {
            path: endpoint(submit.path, '提交路径'), method: choice(submit.method ?? 'POST', ['POST'], '提交方法'),
            encoding: choice(submit.encoding ?? 'json', ['json', 'form', 'multipart'], '提交编码'),
            body: jsonValue(object(submit.body, '提交请求体'), variables, '提交请求体'),
            ...(submitResult ? { result: submitResult } : {}),
        },
        result: result || submitResult,
        sizing: sizingConfig(raw.sizing), references: referenceConfig(raw.references),
    };
    checkReferenceTemplate(config.references, config.submit.body);
    if (config.kind !== 'video' && config.references.videos && config.references.videos !== 'none') {
        throw invalid('参考视频只能为视频渠道声明');
    }
    if (raw.poll !== undefined) config.poll = pollConfig(raw.poll);
    if (raw.model !== undefined) config.model = text(raw.model, '固定模型 ID', 250);
    if (raw.models !== undefined) config.models = modelsConfig(raw.models);
    if (raw.sources !== undefined) {
        if (!Array.isArray(raw.sources) || raw.sources.length > 30) throw invalid('文档依据');
        config.sources = raw.sources.map(item => jsonValue(text(item, '文档依据', 2048), new Set(), '文档依据'));
    }
    return config;
}

const profileKeys = ['name', 'baseUrl', 'model', 'submitPath', 'pollPath', 'retrievePath', 'editPath', 'editMode', 'refField',
    'sizeMode', 'quality', 'submitMode', 'firstFrameField', 'lastFrameField', 'referenceImageField', 'referenceVideoField',
    'referenceVideoMode', 'seedanceMediaModel', 'aspectRatio', 'resolution'];

/** 导出可分享的档案字段。鉴权密钥和参考素材签名不进入分享配置。 */
export function exportCloudMediaProfile(kind, profile) {
    choice(kind, ['image', 'video'], '媒体类型');
    const raw = object(profile, '渠道档案');
    const supported = kind === 'image' ? CLOUD_IMAGE_PROTOCOLS : CLOUD_VIDEO_PROTOCOLS;
    const protocol = choice(raw.protocol, [...supported.map(item => item.id), CUSTOM_CLOUD_MEDIA_PROTOCOL], '档案协议');
    const copy = { protocol };
    if (protocol === CUSTOM_CLOUD_MEDIA_PROTOCOL) {
        copy.protocolConfig = normalizeCloudMediaProtocol(raw.protocolConfig);
        if (copy.protocolConfig.kind !== kind) throw invalid('档案与自定义协议的媒体类型不一致');
        copy.baseUrl = copy.protocolConfig.baseUrl;
        copy.name = copy.protocolConfig.name;
        if (copy.protocolConfig.model) copy.model = copy.protocolConfig.model;
    }
    for (const key of profileKeys) {
        if (raw[key] === undefined || raw[key] === '') continue;
        if (key === 'baseUrl') copy.baseUrl = baseAddress(raw.baseUrl);
        else if (key.endsWith('Path')) {
            copy[key] = jsonValue(text(raw[key], key, 2048), new Set(), key);
            const local = copy[key].replace(/\{(task_id|file_id)\}/g, 'entry');
            if (/^https?:\/\//i.test(local)) {
                const target = new URL(local);
                if (!copy.baseUrl || target.origin !== new URL(copy.baseUrl).origin) throw invalid('旧档案路径必须与 Base URL 同源');
                endpoint(target.pathname + target.search, key, new Set());
            } else endpoint(local, key, new Set());
        } else copy[key] = jsonValue(text(raw[key], key, 512), new Set(), key);
    }
    if (raw.duration !== undefined && Number.isFinite(raw.duration)) copy.duration = raw.duration;
    for (const [key, max] of [['maxReferenceImages', 50], ['maxReferenceVideos', 16]]) {
        if (raw[key] !== undefined) copy[key] = integer(raw[key], 1, max, key);
    }
    for (const key of ['width', 'height']) {
        if (Number.isSafeInteger(raw[key]) && raw[key] > 0) copy[key] = Math.min(32768, raw[key]);
    }
    if (raw.extraBodyText !== undefined && raw.extraBodyText !== '') {
        let extra;
        try { extra = typeof raw.extraBodyText === 'string' ? JSON.parse(raw.extraBodyText) : raw.extraBodyText; }
        catch { throw invalid('额外请求参数必须是 JSON'); }
        copy.extraBodyText = JSON.stringify(jsonValue(object(extra, '额外请求参数'), new Set(), '额外请求参数'));
    }
    return { format: CLOUD_MEDIA_PROFILE_FORMAT, version: 1, kind, profile: copy };
}

/** 接受配置对象、文件文本或自包含配置链接。此操作不会联网。 */
export function importCloudMediaProtocol(input) {
    let value = input;
    if (typeof value === 'string') {
        let raw = value.trim();
        if (raw.startsWith(sharePrefix)) {
            const encoded = raw.slice(sharePrefix.length);
            if (!encoded || encoded.length > Math.ceil(maxConfigBytes * 4 / 3) || !/^[a-z0-9_-]+$/i.test(encoded)) throw invalid('配置链接');
            const bytes = Buffer.from(encoded, 'base64url');
            if (bytes.toString('base64url') !== encoded) throw invalid('配置链接');
            raw = bytes.toString('utf8');
        }
        if (Buffer.byteLength(raw) > maxConfigBytes) throw invalid('配置文件超过 96 KiB');
        try { value = JSON.parse(raw); } catch { throw invalid('请粘贴协议 JSON 或自包含的 Qin 配置链接'); }
    }
    if (value?.format === CLOUD_MEDIA_PROFILE_FORMAT) {
        if (value.version !== 1) throw invalid('档案版本');
        return exportCloudMediaProfile(value.kind, value.profile);
    }
    return normalizeCloudMediaProtocol(value);
}

export function exportCloudMediaProtocolUrl(input) {
    const normalized = importCloudMediaProtocol(input);
    return sharePrefix + Buffer.from(boundedConfig(normalized), 'utf8').toString('base64url');
}

export function createCloudMediaProtocolConversionPrompt() {
    return CLOUD_MEDIA_PROTOCOL_CONVERSION_PROMPT;
}
