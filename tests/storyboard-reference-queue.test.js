import test from 'node:test';
import assert from 'node:assert/strict';
import { StudioQueueEngine, imageComfyClient, novelAiClient } from '../public/js/queue-engine.js';
import { storyboardImageOptions } from '../public/js/core/storyboard-references.js';
import { studioApi } from '../public/js/api.js';
import { store } from '../public/js/state.js';

const userId = 'reference_queue';
const local = n => `/media/${userId}/rp_ref_qin_${n}_a1.png`;
const link = n => `https://images.example.com/${n}.png`;
const inline = n => 'data:image/png;base64,' + Buffer.from(local(n)).toString('base64');
const character = {
    imageReferences: [1, 3, 7, 9, 11].map(number => ({
        number, kind: 'character', imageUrl: local(number), publicUrl: link(number),
    })),
};
const raw = '#9<picture>character 看向 #3<picture>character，#7<picture>character 在中间';
const sent = '前缀, #3<picture>character 望向 #1<picture>character，#2<picture>character 在中间, 后缀';

function setup(t, protocol = 'mupixart_sd55') {
    const { auth, config, gallery } = store;
    const reader = globalThis.FileReader;
    t.after(() => {
        Object.assign(store, { auth, config, gallery });
        if (reader) globalThis.FileReader = reader;
        else delete globalThis.FileReader;
    });
    globalThis.FileReader = class {
        async readAsDataURL(blob) {
            this.result = 'data:image/png;base64,' + Buffer.from(await blob.arrayBuffer()).toString('base64');
            this.onload();
        }
    };
    const profile = {
        id: 'foo', baseUrl: 'https://unused.test', model: 'test', protocol,
        protocolConfig: { references: { images: 'data_url', maxImages: 4 } },
        referenceUrlsText: link(11),
    };
    const imageProfiles = [profile, { ...profile, id: 'bar', protocol: 'openai_images' }];
    store.auth = { ...auth, user: { userId } };
    store.gallery = [];
    store.config = {
        ...config, imageEngine: 'cloud_api', positivePrefix: '前缀', positiveSuffix: '后缀',
        promptReplacements: [{ find: '看向', replace: '望向' }],
        refDefaultImage: 'default.png',
        cloud: { imageProfiles, activeImageProfileId: profile.id },
    };
    const reads = [], submitted = [];
    t.mock.method(globalThis, 'fetch', async url => {
        if (!url.startsWith('data:')) reads.push(url);
        return new Response(new Blob([url], { type: 'image/png' }));
    });
    t.mock.method(store, 'hasUnsavedCloudProfile', () => false);
    t.mock.method(studioApi, 'runCloudMediaTask', async (kind, body) => {
        assert.equal(kind, 'image');
        submitted.push(body);
        return { id: 'fixture' };
    });
    t.mock.method(studioApi, 'saveMedia', async body => {
        submitted.push(body);
        return { item: { id: 'fixture' } };
    });
    const options = (prompt = raw, actor = character) => ({
        sourceTag: 'storyboard', prompt,
        ...storyboardImageOptions(prompt, actor, store.config, profile, userId),
    });
    return { queue: new StudioQueueEngine(), profile, options, reads, submitted };
}

async function complete(queue, task, status = 'done') {
    if (['queued', 'running'].includes(task.status)) await new Promise(resolve => {
        const off = queue.subscribe(() => {
            if (['queued', 'running'].includes(task.status)) return;
            off();
            resolve();
        });
        queue.setPaused(false);
    });
    assert.equal(task.status, status, task.error);
}

test('分镜队列按本地编号排列链接，切换档案和重试保留同一份编号与正面快照', async t => {
    const { queue, options, reads, submitted } = setup(t);
    queue.setPaused(true);
    const params = options();
    const [task] = queue.enqueueImage(params);
    params.cloudRefUrls.pop();
    store.config.cloud.activeImageProfileId = 'bar';
    store.config.positivePrefix = '排队后改的前缀';
    store.config.promptReplacements = [{ find: '望向', replace: '不应再次替换' }];
    await complete(queue, task);
    const [retry] = queue.retryTask(task.id);
    await complete(queue, retry);
    assert.equal(submitted.length, 2);
    for (const request of submitted) {
        assert.equal(request.profile.id, 'foo');
        assert.equal(request.rawPrompt, raw);
        assert.equal(request.prompt, sent);
        assert.deepEqual(request.referenceUrls, [link(3), link(7), link(9)]);
        assert.deepEqual(request.referenceDataUrls, []);
    }
    assert.deepEqual(reads, []);
});

test('未点名时明确禁用默认参考图，普通创作台仍可沿用档案', async t => {
    const { queue, options, submitted, reads } = setup(t);
    await complete(queue, queue.enqueueImage(options('空房间'))[0]);
    await complete(queue, queue.enqueueImage({ prompt: '普通图片' })[0]);
    assert.equal(submitted[0].prompt, '前缀, 空房间, 后缀');
    assert.deepEqual(submitted[0].referenceUrls, []);
    assert.deepEqual(submitted[0].referenceDataUrls, []);
    assert.equal(submitted[1].referenceUrls, undefined);
    assert.deepEqual(reads, []);
});

test('同一链接的不同编号都保留，同一编号重复出场只占一位', async t => {
    const { queue, options, submitted, reads } = setup(t);
    const shared = { imageReferences: character.imageReferences.map(row => ({ ...row, publicUrl: link(3) })) };
    await complete(queue, queue.enqueueImage(options('#11<picture>character #3<picture>character #11<picture>character', shared))[0]);
    assert.deepEqual(submitted[0].referenceUrls, [link(3), link(3)]);
    assert.equal(submitted[0].prompt, '前缀, #2<picture>character #1<picture>character #2<picture>character, 后缀');
    assert.deepEqual(reads, []);
});

test('图片档只读取点名的本地素材，远程任务续取不再读图或提交参考', async t => {
    const { queue, options, submitted, reads } = setup(t, 'custom-protocol');
    const params = options();
    const [task] = queue.enqueueImage(params);
    params.storyboardReferences.splice(1);
    await complete(queue, task);
    assert.deepEqual(submitted[0].referenceUrls, []);
    assert.deepEqual(submitted[0].referenceDataUrls, [inline(3), inline(7), inline(9)]);
    assert.equal(submitted[0].prompt, sent);
    await complete(queue, queue.enqueueImage({ ...options(), cloudRefUrls: [link(3)], remoteTaskId: 'resume' })[0]);
    assert.equal(submitted[1].remoteTaskId, 'resume');
    assert.deepEqual(submitted[1].referenceUrls, []);
    assert.deepEqual(submitted[1].referenceDataUrls, []);
    assert.deepEqual(reads, [local(3), local(7), local(9)]);
});

test('排队时原档案改格式、缩小上限或禁用图片均阻止送图', async t => {
    const { queue, profile, options, reads, submitted } = setup(t, 'custom-protocol');
    const params = options();
    for (const [images, maxImages, error] of [['url', 5, /格式不一致/], ['data_url', 2, /最多接受 2 张/], ['none', 0, /不支持参考图/]]) {
        queue.setPaused(true);
        const [task] = queue.enqueueImage(params);
        profile.protocolConfig.references = { images, maxImages };
        await complete(queue, task, 'error');
        assert.match(task.error, error);
    }
    assert.deepEqual(reads, []);
    assert.deepEqual(submitted, []);
});

test('准备图片期间原档案切换为链接模式时不提交错误素材', async t => {
    const { queue, profile, options, submitted } = setup(t, 'custom-protocol');
    t.mock.method(queue, '_prepareStoryboardReferences', async () => {
        profile.protocolConfig.references.images = 'url';
        return [inline(3)];
    });
    const [task] = queue.enqueueImage(options('#3<picture>character'));
    await complete(queue, task, 'error');
    assert.match(task.error, /格式不一致/);
    assert.deepEqual(submitted, []);
});

test('ComfyUI 分镜两编号绑定同一张图片仍接入两槽，未点名时保留静态工作流', async t => {
    const { queue, options, reads, submitted } = setup(t);
    Object.assign(store.config, {
        imageEngine: 'comfyui', positiveSlotId: '1.text',
        workflowApiPrompt: {
            1: { class_type: 'CLIPTextEncode', inputs: { text: '' } },
            2: { class_type: 'LoadImage', inputs: { image: 'a.png' } },
            3: { class_type: 'LoadImage', inputs: { image: 'b.png' } },
        },
    });
    const requests = [];
    t.mock.method(imageComfyClient, 'uploadImage', async () => ({ comfyPath: 'shared.png' }));
    t.mock.method(imageComfyClient, 'executePrompt', async prompt => {
        requests.push(prompt);
        return { images: [{ dataUrl: inline(1) }] };
    });
    const shared = { imageReferences: character.imageReferences.map(row => ({ ...row, imageUrl: local(3) })) };
    const source = '#3<picture>character 看向 #9<picture>character';
    await complete(queue, queue.enqueueImage(options(source, shared))[0]);
    await complete(queue, queue.enqueueImage(options('空房间'))[0]);
    assert.deepEqual(reads, [local(3), local(3)]);
    assert.equal(requests[0][1].inputs.text, '前缀, #1<picture>character 望向 #2<picture>character, 后缀');
    assert.equal(submitted[0].prompt, source);
    assert.equal(submitted[0].fullPositivePrompt, requests[0][1].inputs.text);
    assert.deepEqual(requests.map(p => [p[2].inputs.image, p[3].inputs.image]), [['shared.png', 'shared.png'], ['a.png', 'b.png']]);
});

test('NovelAI 分镜只使用入队时编译好的纯文字，不能混入参考图', async t => {
    const { queue, options, submitted, reads } = setup(t);
    Object.assign(store.config, {
        imageEngine: 'novelai', novelai: { apiKey: 'mock-key', positivePrefix: 'NAI', positiveSuffix: '清晨' },
    });
    const requests = [];
    t.mock.method(novelAiClient, 'generateImage', async body => {
        requests.push(body);
        return { images: [{ dataUrl: inline(1) }] };
    });
    const params = options('看向窗外');
    await complete(queue, queue.enqueueImage(params)[0]);
    await complete(queue, queue.enqueueImage({ ...params, storyboardReferences: [local(1)] })[0], 'error');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].input, 'NAI, 望向窗外, 清晨');
    assert.equal(submitted[0].prompt, '看向窗外');
    assert.equal(submitted[0].fullPositivePrompt, requests[0].input);
    assert.deepEqual(reads, []);
});
