import assert from 'node:assert/strict';
import test from 'node:test';
import { StudioQueueEngine } from '../public/js/queue-engine.js';
import { store } from '../public/js/state.js';
import { buildTelaRender, parseTelaRender } from '../server/tela-protocol.mjs';
import { hasTelaRefMod, parseTelaCustomParams, parseTelaOptionalParamValue } from '../public/js/core/tela-optional-params.js';

test('Tela 量化与参考缓存参数兼容旧版请求并传递到 HTTP 和 CLI', () => {
    const paths = {
        models: '/models', out: '/tmp/output.mp4', prompt: '/tmp/prompt.txt',
        join: (dir, file) => `${dir}/${file}`, asset: id => `/tmp/${id}`,
    };
    const config = { mode: 'ssh', executable: 'tela' };
    const refs = ['11111111-1111-1111-1111-111111111111.png'];
    const legacy = buildTelaRender(parseTelaRender({ prompt: '测试' }), config, paths);
    assert.equal(legacy.data.ref_cache, undefined);
    assert.ok(!legacy.data.options.some(option => option.startsWith('quant=attn=')));
    assert.ok(!legacy.args.includes('--ref-cache'));

    const form = { prompt: '测试', mode: 'ref2va', refs, quant: 'nvfp4', attentionQuant: 'fp4', refCache: 'auto' };
    const current = buildTelaRender(parseTelaRender(form), config, paths);
    assert.equal(current.data.ref_cache, 'auto');
    assert.ok(current.data.options.includes('quant=dit=nvfp4'));
    assert.ok(current.data.options.includes('quant=attn=fp4'));
    assert.deepEqual(current.args.filter((value, index, args) => args[index - 1] === '--quant'), ['dit=nvfp4', 'attn=fp4']);
    assert.ok(current.args.includes('--ref-cache'));
    assert.equal(current.args[current.args.indexOf('--ref-cache') + 1], 'auto');

    const disabled = buildTelaRender(parseTelaRender({ ...form, attentionQuant: 'auto', refCache: 'off' }), config, paths);
    assert.equal(disabled.data.ref_cache, undefined);
    assert.ok(!disabled.data.options.includes('quant=attn=fp4'));
    assert.ok(!disabled.args.includes('--ref-cache'));
    assert.throws(() => parseTelaRender({ ...form, attentionQuant: 'invalid' }), /注意力量化/);
    assert.throws(() => parseTelaRender({ ...form, refCache: 'invalid' }), /参考素材缓存/);
    assert.throws(() => parseTelaRender({ prompt: '测试', refCache: 'dna' }), /Ref2VA/);
});

test('Tela 可选参数逐项映射到 HTTP 和 CLI，移除后恢复引擎默认值', () => {
    const paths = {
        models: '/models', out: '/tmp/output.mp4', prompt: '/tmp/prompt.txt', negativePrompt: '/tmp/prompt-neg.txt',
        join: (dir, file) => `${dir}/${file}`, asset: id => `/tmp/${id}`,
    };
    const config = { mode: 'ssh', executable: 'tela' };
    const base = { prompt: '测试', mode: 'ref2va', refs: ['11111111-1111-1111-1111-111111111111.png'], cfg: 2, steps: 8, attentionQuant: 'fp4' };
    const extraParams = [
        { key: 'prompt-neg', value: '模糊画面\n不自然动作' },
        { key: 'knots', value: '1,0.5,0' },
        { key: 'step-cache', value: 'tea' },
        { key: 'step-cache-thresh', value: 0.3 },
        { key: 'step-cache-alpha', value: -0.15 },
        { key: 'ref-tokens', value: 'codec:0.7' },
        { key: 'ref-vlm-drop', value: 'off' },
        { key: 'spark-topk', value: 0.15 },
        { key: 'spark-warmup', value: 0.2 },
        { key: 'spark-min-rows', value: 2048 },
        { key: 'cuda-graph', value: 'auto' },
        { key: 'vram-budget', value: '16gb' },
        { key: 'qkv-chunk', value: '4096' },
        { key: 'window-overlap', value: 39 },
        { key: 'window-blend', value: 'warmup:4:5' },
        { key: 'window-rope', value: 'global' },
        { key: 'quant-attn-dense', value: 'fp8' },
        { key: 'quant-attn-sparse', value: 'fp4' },
        { key: 'quant-vae-video-enc', value: 'fp16' },
        { key: 'quant-vae-video-dec', value: 'int8:bf16' },
        { key: 'quant-text', value: 'w4a8' },
        { key: 'gpu-limit', value: 60 },
        { key: 'pix-fmt', value: 'yuv444p' },
    ];
    const render = buildTelaRender(parseTelaRender({ ...base, extraParams }), config, paths);
    assert.equal(render.data.prompt_neg, extraParams[0].value);
    assert.equal(render.args[render.args.indexOf('--prompt-neg') + 1], `@${paths.negativePrompt}`);
    assert.equal(render.data.pix_fmt, 'yuv444p');
    assert.equal(render.data.vram_budget, '16gb');
    assert.equal(render.data.window_overlap, 39);
    assert.equal(render.data.window_blend, 'warmup:4:5');
    assert.equal(render.data.window_rope, 'global');
    assert.equal(render.data.gpu_limit, 60);
    assert.ok(render.args.indexOf('--knots') > render.args.indexOf('--steps'));
    for (const { key, value } of extraParams.filter(({ key }) => key !== 'prompt-neg')) {
        if (key.startsWith('quant-')) {
            const option = `${key.slice(6)}=${value}`;
            assert.ok(render.data.options.includes(`quant=${option}`), key);
            assert.ok(render.args.some((arg, index) => arg === '--quant' && render.args[index + 1] === option), key);
        } else {
            assert.equal(String(render.args[render.args.indexOf(`--${key}`) + 1]), String(value), key);
            if (!['pix-fmt', 'vram-budget', 'window-overlap', 'window-blend', 'window-rope', 'gpu-limit'].includes(key)) {
                assert.ok(render.data.options.includes(`${key}=${value}`), key);
            }
        }
    }
    assert.ok(render.data.options.indexOf('quant=attn=fp4') < render.data.options.indexOf('quant=attn-dense=fp8'));

    const removed = buildTelaRender(parseTelaRender({ ...base, extraParams: [] }), config, paths);
    for (const key of ['prompt_neg', 'pix_fmt', 'vram_budget', 'window_overlap', 'window_blend', 'window_rope', 'gpu_limit']) assert.equal(removed.data[key], undefined);
    assert.ok(!removed.args.includes('--knots'));
    assert.ok(!removed.data.options.some(option => option.startsWith('step-cache=')));
    assert.throws(() => parseTelaRender({ ...base, extraParams: [{ key: 'device', value: '0' }] }));
    assert.throws(() => parseTelaRender({ ...base, extraParams: [{ key: 'pix-fmt', value: 'unknown' }] }));
    assert.throws(() => parseTelaRender({ ...base, extraParams: [{ key: 'qkv-chunk', value: '63' }] }));
    assert.throws(() => parseTelaRender({ ...base, extraParams: [{ key: 'prompt-neg', value: '@untrusted.txt' }] }));
    assert.throws(() => parseTelaRender({ ...base, extraParams: [extraParams[2], extraParams[2]] }));
    assert.throws(() => parseTelaRender({ prompt: '测试', extraParams: [{ key: 'ref-tokens', value: 'full' }] }));
});

const v05Paths = {
    models: '/models', out: '/tmp/output.mp4', prompt: '/tmp/prompt.txt', negativePrompt: '/tmp/prompt-neg.txt',
    join: (dir, file) => `${dir}/${file}`, asset: id => `/tmp/${id}`,
};
const v05Config = { mode: 'ssh', executable: 'tela' };

test('Tela 手填已收录参数沿用 CLI、HTTP 与专用字段映射，支持下拉列表外的组合', () => {
    const body = { prompt: '测试', mode: 'ref2va', refs: ['11111111-1111-1111-1111-111111111111.png'] };
    const extras = [
        { key: 'dial', value: 'film:0.5,soft:0.2' },
        { key: 'refmod', value: 'hero,room:0.3' },
        { key: 'window-overlap', value: 0 },
        { key: 'quant-vae-video-dec', value: 'int8:tile' },
        { key: 'preset', value: 'anyflow2-ref2va' },
        { key: 'prompt-neg', value: '不要眨眼' },
    ];
    const render = opts => buildTelaRender(parseTelaRender({ ...body, ...opts }), v05Config, v05Paths);
    assert.deepEqual(render({ customParams: extras }), render({ extraParams: extras }));
    const { data, args, command } = render({ customParams: [
        ...extras,
        { key: '--window_blend', value: 'warmup:6:9' },
        { key: 'ref_cache', value: 'dna:8' },
        { key: 'gpu-limit', value: '60%' },
    ] });
    assert.equal(data.window_blend, 'warmup:6:9');
    assert.equal(data.ref_cache, 'dna:8');
    assert.equal(data.gpu_limit, 60);
    assert.ok(args.includes('@' + v05Paths.negativePrompt));
    assert.ok(!command.includes('不要眨眼'));
    for (const value of ['warmup:6', 'pin:9']) {
        assert.equal(render({ customParams: [{ key: 'window-blend', value }] }).data.window_blend, value);
    }
    for (const value of ['auto', 'off']) {
        assert.equal(render({ customParams: [{ key: 'gpu-limit', value }] }).data.gpu_limit, value);
    }
    assert.throws(() => render({ refCache: 'auto', customParams: [{ key: 'ref-cache', value: 'dna:8' }] }), /已在画布/);
});

test('Tela 未收录参数保留输入顺序、重复键、开关和零值，固定字段与受保护选项不可覆盖', () => {
    const parse = (customParams, overrides) => parseTelaRender({ prompt: '测试', customParams, ...overrides });
    const { args, data } = buildTelaRender(parse([
        { key: '--preload_codecs', value: 'on' },
        { key: 'future', value: 0 },
        { key: '--switch', value: '' },
        { key: 'future', value: '-0.15' },
        { key: 'quant-new-part', value: 'int4' },
    ]), v05Config, v05Paths);
    assert.deepEqual(data.options.slice(-5), ['preload-codecs=on', 'future=0', 'switch=on', 'future=-0.15', 'quant-new-part=int4']);
    assert.deepEqual(args.slice(args.indexOf('--preload-codecs'), args.indexOf('--prompt')), [
        '--preload-codecs', 'on', '--future', '0', '--switch', '--future', '-0.15', '--quant-new-part', 'int4',
    ]);
    const sampler = { key: '--sampler', value: 'next_sampler_v2' };
    const override = buildTelaRender(parse([sampler], { sampler: 'euler' }), v05Config, v05Paths);
    assert.equal(override.data.sampler, sampler.value);
    assert.equal(override.args.filter(arg => arg === '--sampler').length, 1);
    assert.equal(override.args[override.args.indexOf('--sampler') + 1], sampler.value);
    assert.ok(!override.data.options.some(item => item.startsWith('sampler=')));
    assert.throws(() => parse([sampler, sampler]), /重复/);
    assert.throws(() => parse([{ key: 'sampler', value: '--reset' }]), /采样器/);
    for (const key of ['--input', 'checkpoint', 'lora', 'audio', 'width', 'size', '--first_frame', '--api_key']) {
        assert.throws(() => parse([{ key, value: 'copy' }]), /受保护|独立控件/);
    }
    for (const [key, value] of [
        ['--refmod', 'dir/hero'], ['dial', 'folder/name'], ['prompt_neg', '@other.txt'],
        ['gpu-limit', '101%'], ['qkv-chunk', 63], ['window-blend', 'pin:1:2'], ['future', '--reset'],
    ]) assert.throws(() => parse([{ key, value }]), { statusCode: 400 });
    const blend = { key: 'window-blend', value: 'pin' };
    assert.throws(() => parse([blend], { mode: 'image' }), /不适用/);
    assert.throws(() => parse([blend], { extraParams: [blend] }), /重复/);
    assert.throws(() => parse([blend, { ...blend, key: '--window_blend' }]), /重复/);
});

test('Remake 自定义 RefMod 与画布校验一致，关闭后仍须提供角色图', () => {
    const body = { prompt: '测试', mode: 'remake', refs: ['11111111-1111-1111-1111-111111111111.mp4'] };
    const rows = (...values) => values.map(value => ({ key: '--refmod', value }));
    for (const customParams of [rows('off'), rows('NONE'), rows('hero', 'none')]) {
        assert.equal(hasTelaRefMod({ customParams: parseTelaCustomParams(customParams) }), false);
        assert.throws(() => parseTelaRender({ ...body, customParams }), /角色图/);
    }
    const form = parseTelaRender({ ...body, customParams: [
        ...rows('hero', 'scene'), { key: 'preset', value: 'viggle-remake' },
    ] });
    assert.equal(hasTelaRefMod(form), true);
    const { args } = buildTelaRender(form, v05Config, v05Paths);
    assert.equal(args.filter(arg => arg === '--preset').length, 1);
    assert.equal(args.filter(arg => arg === '--refmod').length, 2);
});

test('Tela v0.5 请求里不再携带 models 选项，模型目录只走命令行和启动参数', () => {
    // v0.5 的 serve 会以 HTTP 400 拒绝 options 里的 models、device、reset。
    const render = buildTelaRender(parseTelaRender({ prompt: '测试' }), v05Config, v05Paths);
    for (const forbidden of ['models', 'device', 'reset']) {
        assert.ok(!render.data.options.some(option => option.split('=')[0].toLowerCase() === forbidden), forbidden);
    }
    assert.ok(render.data.options.some(option => option.startsWith('checkpoint=')));
    assert.equal(render.args[render.args.indexOf('--models') + 1], '/models');
});

test('旧版预设里的 TileShare 解码取值自动改写为同精度的普通解码', () => {
    const parse = (key, value) => parseTelaOptionalParamValue(key, value);
    assert.equal(parse('quant-vae-video-dec', 'int8:tile'), 'int8');
    assert.equal(parse('quant-vae-video-dec', 'int4:tile'), 'int4');
    assert.equal(parse('quant-vae-video-dec', 'int8:bf16'), 'int8:bf16');
    assert.throws(() => parse('quant-vae-video-dec', 'int4:bogus'), /不在支持范围/);
    for (const value of ['auto', 'int8', 'int4', 'w4a8', 'nvfp4', 'nvfp4a8']) assert.equal(parse('quant-text', value), value);
    assert.throws(() => parse('quant-text', 'fp16'), /不在支持范围/);
    for (const value of ['auto', 'average', 'pin', 'warmup', 'warmup:4:5']) assert.equal(parse('window-blend', value), value);
    const legacy = buildTelaRender(parseTelaRender({ prompt: '测试', extraParams: [{ key: 'quant-vae-video-dec', value: 'int8:tile' }] }), v05Config, v05Paths);
    assert.ok(legacy.data.options.includes('quant=vae-video-dec=int8'));
    assert.ok(!legacy.args.some(arg => String(arg).includes(':tile')));
});

test('RefMod 与 GPU 占用上限逐项校验并转发，路径与越界值被拒绝', () => {
    const parse = (key, value) => parseTelaOptionalParamValue(key, value);
    assert.equal(parse('refmod', 'dama'), 'dama');
    assert.equal(parse('refmod', ' dama:1.0:2 , scene:0.5 '), 'dama:1.0:2,scene:0.5');
    assert.equal(parse('refmod', 'NONE'), 'none');
    for (const bad of ['../secret', '/abs/hero', 'C:\\hero', 'hero:1.5', 'hero:0.5:0', 'hero:0.5:11', 'none:1', 'a,,b', '']) {
        assert.throws(() => parse('refmod', bad), undefined, bad);
    }
    assert.equal(parse('gpu-limit', 60), 60);
    for (const bad of [9, 101, 50.5, 'x']) assert.throws(() => parse('gpu-limit', bad), undefined, String(bad));

    const render = buildTelaRender(parseTelaRender({ prompt: '测试', extraParams: [
        { key: 'refmod', value: 'dama:1.0:1,scene' }, { key: 'gpu-limit', value: 70 },
    ] }), v05Config, v05Paths);
    assert.ok(render.data.options.includes('refmod=dama:1.0:1'));
    assert.ok(render.data.options.includes('refmod=scene'));
    assert.deepEqual(render.args.filter((arg, index, args) => args[index - 1] === '--refmod'), ['dama:1.0:1', 'scene']);
    assert.equal(render.data.gpu_limit, 70);
    assert.equal(String(render.args[render.args.indexOf('--gpu-limit') + 1]), '70');
    assert.throws(() => parseTelaRender({ prompt: '测试', extraParams: [{ key: 'refmod', value: 'a' }, { key: 'refmod', value: 'b' }] }));
});

test('Ref2VA 支持多段参考视频，图片、音频和总量仍有上限', () => {
    const id = (n, ext) => `${String(n).padStart(8, '0')}-1111-1111-1111-111111111111.${ext}`;
    const videos = count => Array.from({ length: count }, (_, index) => id(index, 'mp4'));
    const images = count => Array.from({ length: count }, (_, index) => id(100 + index, 'png'));
    const form = refs => ({ prompt: '测试', mode: 'ref2va', refs });
    const render = buildTelaRender(parseTelaRender(form([id(900, 'png'), ...videos(2)])), v05Config, v05Paths);
    assert.deepEqual(render.data.refs, [id(900, 'png'), ...videos(2)].map(file => `/tmp/${file}`));
    assert.equal(parseTelaRender(form([...images(5), ...videos(16), id(500, 'wav')])).refs.length, 22);
    assert.throws(() => parseTelaRender(form(videos(17))), /16 段参考视频/);
    assert.throws(() => parseTelaRender(form(images(6))), /5 张图/);
    assert.throws(() => parseTelaRender(form([id(1, 'wav'), id(2, 'mp3')])));
    assert.throws(() => parseTelaRender(form([...images(5), ...videos(16), id(500, 'wav'), id(501, 'wav')])));
});

test('分镜 Tela 队列区分首帧和多参考图，复用已保存参数并将成品交回原卡', { timeout: 8_000 }, async t => {
    const original = { auth: store.auth, config: store.config, gallery: store.gallery, location: globalThis.location };
    t.after(() => {
        Object.assign(store, { auth: original.auth, config: original.config, gallery: original.gallery });
        if (original.location) globalThis.location = original.location;
        else delete globalThis.location;
    });
    const workspaceId = 'local_test';
    const base = `/media/${workspaceId}/`;
    const uploadIds = ['11111111-1111-1111-1111-111111111111.png', '22222222-2222-2222-2222-222222222222.png', '33333333-3333-3333-3333-333333333333.png', '44444444-4444-4444-4444-444444444444.png', '55555555-5555-5555-5555-555555555555.png'];
    globalThis.location = new URL('http://127.0.0.1:3888/');
    store.auth = { ...original.auth, user: { userId: workspaceId } };
    const extraParams = [{ key: 'step-cache', value: 'tea' }, { key: 'pix-fmt', value: 'yuv444p' }];
    const customParams = [{ key: 'preload-codecs', value: 'on' }, { key: 'window-blend', value: 'warmup:6:9' }];
    store.config = { ...original.config, video: {}, telaRenderPresets: { fl2va: { width: 640, height: 384 }, ref2va: { checkpoint: 'ref2va.safetensors', attentionQuant: 'fp4', refCache: 'auto', extraParams, customParams } } };
    store.gallery = [];

    const submissions = [];
    const readPaths = [];
    const uploadRequests = [];
    const finalized = new Map();
    let uploads = 0;
    let privacyEnabled = false;
    let outputStorage = 'library';
    t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
        if (url.startsWith(base)) {
            readPaths.push(url);
            return new Response(new Blob(['test image'], { type: 'image/png' }));
        }
        assert.equal(options.headers['X-Studio-Workspace'], workspaceId);
        if (url.endsWith('/state')) return Response.json({ connected: true, jobs: [], privacy: { enabled: privacyEnabled, outputStorage } });
        if (url.includes('/assets?name=')) {
            assert.equal(options.method, 'POST');
            assert.ok(options.body instanceof Blob);
            uploadRequests.push(url);
            return Response.json({ id: uploadIds[uploads++] });
        }
        if (url.endsWith('/jobs') && options.method === 'POST') {
            const payload = JSON.parse(options.body);
            const id = `test_job_${submissions.push(payload)}`;
            const result = { id: `video_${id}`, engine: 'tela', mediaType: 'video', url: `${base}${id}.mp4` };
            finalized.set(id, result);
            return Response.json({ job: { id, status: payload.mode === 'ref2va' ? 'running' : 'completed', result } }, { status: 202 });
        }
        const id = url.split('/').at(-1);
        assert.ok(finalized.has(id));
        return Response.json({ job: { id, status: 'completed', result: finalized.get(id) } });
    });

    const queue = new StudioQueueEngine();
    const run = params => new Promise((resolve, reject) => queue.enqueueVideo({
        engine: 'tela', cardId: 'card-1', prompt: '镜头缓慢前移', ...params,
        onComplete: (item, task) => resolve({ item, task }), onError: reject,
    }));
    const fl = await run({ telaMode: 'fl2va', telaSizeMode: 'fixed', sourceItemId: 'image-1', sourceImageUrl: `${base}first.png` });
    assert.equal(fl.task.sourceItemId, 'image-1');
    assert.equal(fl.task.cardId, 'card-1');
    assert.deepEqual(submissions[0], {
        mode: 'fl2va', prompt: '镜头缓慢前移', width: 640, height: 384, frames: 73, firstFrame: uploadIds[0], lastFrame: '', refs: [],
    });
    const ref = await run({ telaMode: 'ref2va', sourceItemId: 'image-1', sourceImageUrl: `${base}first.png`, storyboardReferences: [`${base}second.png`] });
    assert.equal(submissions[1].checkpoint, 'ref2va.safetensors');
    assert.equal(submissions[1].attentionQuant, 'fp4');
    assert.equal(submissions[1].refCache, 'auto');
    assert.deepEqual(submissions[1].extraParams, extraParams);
    assert.deepEqual(submissions[1].customParams, customParams);
    assert.equal(submissions[1].firstFrame, '');
    assert.deepEqual(submissions[1].refs, uploadIds.slice(1, 3));
    assert.deepEqual(readPaths, [`${base}first.png`, `${base}first.png`, `${base}second.png`]);
    assert.equal(store.gallery[0].id, ref.item.id);

    await assert.rejects(run({ telaMode: 'fl2va', sourceImageUrl: '/media/another_user/other.png' }), /当前工作室/);
    assert.equal(submissions.length, 2);
    privacyEnabled = true;
    outputStorage = undefined;
    await assert.rejects(run({ telaMode: 'fl2va', sourceImageBlob: new Blob(['private frame'], { type: 'image/png' }) }), /重启工作室/);
    assert.equal(submissions.length, 2);
    assert.equal(uploadRequests.length, 3);
    outputStorage = 'library';
    const retainedGallery = store.gallery.map(item => item.id);
    const privateVideo = await run({ telaMode: 'fl2va', telaSizeMode: 'fixed', sourceImageBlob: new Blob(['private frame'], { type: 'image/png' }) });
    assert.equal(privateVideo.task.telaPrivacy, true);
    assert.equal(privateVideo.item.ephemeral, undefined);
    assert.equal(submissions[2].privateExecution, true);
    assert.ok(uploadRequests[3].includes('ephemeral=1'));
    assert.deepEqual(store.gallery.map(item => item.id), [privateVideo.item.id, ...retainedGallery]);

    const originalImage = globalThis.Image;
    globalThis.Image = class {
        set src(_url) {
            this.naturalWidth = 2336;
            this.naturalHeight = 1752;
            this.onload();
        }
    };
    t.after(() => {
        if (originalImage) globalThis.Image = originalImage;
        else delete globalThis.Image;
    });
    const scaled = await run({ telaMode: 'fl2va', sourceWidth: 1440, sourceHeight: 768, sourceImageUrl: `${base}actual.png` });
    assert.deepEqual([scaled.task.width, scaled.task.height], [1152, 864]);
    const render = parseTelaRender(submissions[3]);
    assert.deepEqual([render.width, render.height], [1152, 864]);
    assert.equal(render.firstFrame, uploadIds[4]);
});
