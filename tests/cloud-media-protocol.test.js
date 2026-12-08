import assert from 'node:assert/strict';
import test from 'node:test';
import {
    createCloudMediaProtocolConversionPrompt, expandCloudMediaProtocolPath, expandCloudMediaTemplate,
    exportCloudMediaProfile, exportCloudMediaProtocolUrl, importCloudMediaProtocol, normalizeCloudMediaProtocol, readProtocolPath,
} from '../server/cloud-media-protocol.mjs';

const image = {
    format: 'qin-cloud-media-protocol', version: 1, kind: 'image', name: '文档中的图片渠道',
    baseUrl: 'https://example.com/api/v1/', auth: { type: 'header', header: 'X-API-Key' },
    submit: { path: '/images/{{model}}:create', body: { description: '{{prompt}}', ratio: '{{aspect_ratio}}', pictures: '{{reference_urls}}' } },
    result: { urlPath: '$.data.images[0].url', dataUrlPath: 'data.images.0.inline' },
    sizing: { mode: 'ratio', ratios: ['1:1', '16:9'], ratioMap: { '16:9': 'landscape' } },
    references: { images: 'url', maxImages: 5 },
    models: { path: '/models', listPath: '$', idPath: 'id', labelPath: 'name' },
    sources: ['供应商生图文档 §3'],
};

test('云端媒体 JSON 协议导入检查字段路径与类型，配置链接自包含且可往返', () => {
    const schema = normalizeCloudMediaProtocol(image);
    assert.equal(schema.baseUrl, 'https://example.com/api/v1');
    assert.equal(schema.submit.method, 'POST');
    assert.equal(schema.submit.encoding, 'json');
    assert.equal(schema.result.urlPath, 'data.images.0.url');
    assert.equal(schema.sizing.ratioMap['16:9'], 'landscape');
    assert.equal(schema.references.maxImages, 5);
    assert.equal(expandCloudMediaProtocolPath(schema.submit.path, { model: '团队/模型' }), '/images/%E5%9B%A2%E9%98%9F%2F%E6%A8%A1%E5%9E%8B:create');
    assert.deepEqual(expandCloudMediaTemplate(schema.submit.body, { prompt: '夕阳下的海滩', aspect_ratio: 'landscape' }), {
        description: '夕阳下的海滩', ratio: 'landscape',
    });
    const refs = ['https://example.com/a.png', 'https://example.com/b.png'];
    assert.deepEqual(expandCloudMediaTemplate(schema.submit.body, { prompt: '海滩', aspect_ratio: 16 / 9, reference_urls: refs }), {
        description: '海滩', ratio: 16 / 9, pictures: refs,
    });
    const models = [{ id: 'a', name: '甲' }];
    assert.equal(readProtocolPath(models, schema.models.listPath), models);
    assert.equal(readProtocolPath({ data: { images: [{ url: '结果' }] } }, schema.result.urlPath), '结果');
    assert.equal(readProtocolPath({ data: {} }, schema.result.urlPath), undefined);
    const url = exportCloudMediaProtocolUrl(image);
    assert.match(url, /^qin-cloud-media:\/\/import#[a-z0-9_-]+$/i);
    assert.deepEqual(importCloudMediaProtocol(url), schema);
    assert.deepEqual(importCloudMediaProtocol(JSON.stringify(image)), schema);
});

test('异步视频协议保留轮询请求、首尾帧、宽高与受控取件路径', () => {
    const schema = normalizeCloudMediaProtocol({
        ...image, kind: 'video', auth: { type: 'bearer' }, models: undefined,
        submit: {
            path: '/video', body: { prompt: '{{prompt}}', width: '{{width}}', height: '{{height}}', dimensions: '{{size}}',
                fps: '{{fps}}', seed: '{{seed}}', start: '{{first_frame_data_url}}', end: '{{last_frame_url}}' },
            result: { statusPath: 'status', failedStatuses: [400], errorPath: 'message' },
        },
        poll: { path: '/task/{{task_id}}', method: 'POST', body: { id: '{{task_id}}' }, taskIdPath: 'job.id', statusPath: 'job.status',
            successStatuses: ['READY'], failedStatuses: ['FAILED'], errorPath: 'job.message' },
        result: { fileIdPath: 'job.file_id', downloadPath: '/files/{{file_id}}/content' },
        sizing: { mode: 'pixels', sizeTemplate: '{{width}}:{{height}}', resolutions: ['720p', '1080p'], defaultResolution: '1080p' },
        references: { firstFrame: 'data_url', lastFrame: 'url' },
    });
    assert.equal(schema.poll.intervalMs, 5000);
    assert.equal(schema.poll.timeoutMs, 900000);
    assert.equal(expandCloudMediaProtocolPath(schema.poll.path, { task_id: 't?m=/1' }), '/task/t%3Fm%3D%2F1');
    assert.equal(expandCloudMediaProtocolPath(schema.result.downloadPath, { file_id: 'a&x' }), '/files/a%26x/content');
    assert.equal(expandCloudMediaTemplate(schema.sizing.sizeTemplate, { width: 960, height: 544 }), '960:544');
    assert.equal(schema.references.lastFrame, 'url');
    assert.equal(schema.references.firstFrame, 'data_url');
    assert.equal(schema.sizing.defaultResolution, '1080p');
    assert.equal(schema.submit.result.failedStatuses[0], 400);
});

test('协议支持表单、直接二进制、单张 Base64 与安全的参考数组包装', () => {
    const binary = normalizeCloudMediaProtocol({
        ...image, submit: { path: '/image', encoding: 'multipart', body: { input: '{{reference_base64}}' } },
        result: { binary: true }, references: { images: 'data_url', maxImages: 1 },
    });
    assert.equal(binary.submit.encoding, 'multipart');
    assert.equal(binary.result.binary, true);
    assert.deepEqual(expandCloudMediaTemplate(binary.submit.body, { reference_base64: 'YWJj' }), { input: 'YWJj' });
    const mapping = normalizeCloudMediaProtocol({
        ...image, submit: { path: '/image', encoding: 'form', body: { parts: [
            { description: '{{prompt}}' }, { $map: 'reference_urls', $item: { type: 'image', url: '{{item}}' } },
        ] } },
    });
    const refs = ['https://example.com/one', 'https://example.com/two'];
    assert.equal(mapping.submit.encoding, 'form');
    assert.deepEqual(expandCloudMediaTemplate(mapping.submit.body, { prompt: '海滩', reference_urls: refs }), {
        parts: [{ description: '海滩' }, ...refs.map(url => ({ type: 'image', url }))],
    });
    assert.deepEqual(expandCloudMediaTemplate(mapping.submit.body, { prompt: '海滩' }), { parts: [{ description: '海滩' }] });
    assert.throws(() => normalizeCloudMediaProtocol({
        ...image, submit: { path: '/image', body: { picture: '{{reference_url}}' } },
    }), /多参考图须使用数组变量/);
    assert.throws(() => normalizeCloudMediaProtocol({ ...image, references: { images: 'data_url' } }), /能力与提交模板引用/);
});

test('配置严格阻止跨域路径、模板表达式、文件访问和凭据字段', () => {
    for (const path of ['//bad.example/submit', 'https://bad.example/submit', '/v1/%2e%2e/private', '/start?x-api-key=value', '/local\\secret']) {
        assert.throws(() => normalizeCloudMediaProtocol({ ...image, submit: { ...image.submit, path } }), { statusCode: 400 });
    }
    for (const body of [{ api_key: 'a credential' }, { x: '{{prompt.toString()}}' }, { x: '{{secrets}}' },
        { image: 'https://example.com/a.png?sig=not-safe' }, JSON.parse('{"__proto__":{"source":"data"}}')]) {
        assert.throws(() => normalizeCloudMediaProtocol({ ...image, submit: { ...image.submit, body } }), { statusCode: 400 });
    }
    assert.throws(() => normalizeCloudMediaProtocol({ ...image, baseUrl: 'file:///tmp/test' }), { statusCode: 400 });
    assert.throws(() => normalizeCloudMediaProtocol({ ...image, auth: { type: 'header', header: 'Host' } }), { statusCode: 400 });
    assert.throws(() => normalizeCloudMediaProtocol({ ...image, result: { urlPath: 'data.constructor' } }), { statusCode: 400 });
    assert.throws(() => expandCloudMediaProtocolPath('/query/{{task_id}}', { task_id: '..' }), { statusCode: 400 });
    assert.throws(() => importCloudMediaProtocol('https://example.com/config.json'), { statusCode: 400 });
    assert.throws(() => importCloudMediaProtocol('qin-cloud-media://import#abs+c'), { statusCode: 400 });
});

test('分享内置或自定义档案时只导出非凭据字段，提示词要求依据供应商文档', () => {
    const profile = exportCloudMediaProfile('image', {
        id: 'existing-id', protocol: 'mupixart_sd55', name: 'Seedream 5.5', baseUrl: 'https://mupixart.com/api/v1',
        apiKey: 'secret', referenceUrlsText: 'https://example.com/result.png?sig=secret', resolution: '2k',
    });
    assert.deepEqual(profile.profile, { protocol: 'mupixart_sd55', name: 'Seedream 5.5', baseUrl: 'https://mupixart.com/api/v1', resolution: '2k' });
    assert.deepEqual(importCloudMediaProtocol(exportCloudMediaProtocolUrl(profile)), profile);

    const legacy = exportCloudMediaProfile('image', {
        protocol: 'async_image_task', name: '旧异步渠道', baseUrl: 'https://example.com/api/v1',
        submitPath: '/images/tasks', pollPath: '/task?task_id={task_id}', extraBodyText: '{"watermark":false}',
    });
    assert.equal(legacy.profile.pollPath, '/task?task_id={task_id}');
    const custom = exportCloudMediaProfile('image', { protocol: 'custom-protocol', protocolConfig: image, apiKey: 'secret' });
    assert.equal(custom.profile.protocolConfig.kind, 'image');
    assert.equal(custom.profile.apiKey, undefined);
    const prompt = createCloudMediaProtocolConversionPrompt();
    assert.match(prompt, /不要编造字段/);
    assert.match(prompt, /\{\{last_frame_url\}\}/);
});
