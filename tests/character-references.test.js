import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStorageManager } from '../server/storage.mjs';
import { buildRpMessages, buildStoryboardContextPreview, normalizeImportedCharacterJson } from '../public/js/core/rp-engine.js';
import { buildPromptAssistantMessages } from '../public/js/core/prompt-assistant.js';
import { planStoryboardImage, storyboardImageOptions } from '../public/js/core/storyboard-references.js';

const ref = {
    number: 3, kind: 'character', description: '小丽',
    imageUrl: '/media/alice/rp_ref_qin_100_ab12.png',
    publicUrl: 'https://cdn.example.org/photo.png?signature=ABC%3D',
};
const scene = { number: 11, kind: 'background', description: '书房，画面左侧摆着书桌', imageUrl: '', publicUrl: '' };

test('只重排完整标识，跳号、重复、两位数和多种参考图都按本地编号排序', () => {
    const entries = [ref, { ...ref, number: 7, kind: 'object', publicUrl: 'https://cdn.example.org/table.png' },
        { ...scene, publicUrl: 'https://cdn.example.org/room.png' }];
    const options = { engine: 'cloud_api', profile: { protocol: 'mupixart_sd55' }, workspaceId: 'alice' };
    const input = '#11<picture>background，＃3 &lt;picture&gt;Character 看向 #7\\<picture>object，#3<picture>character。镜头 #3 <Picture 3> #7<picture>objects';
    const result = planStoryboardImage(input, entries, options);
    assert.deepEqual(result.cloudRefUrls, entries.map(item => item.publicUrl));
    assert.deepEqual(result.storyboardReferences, []);
    assert.equal(result.storyboardPositive, '#3<picture>background，#1<picture>character 看向 #2<picture>object，#1<picture>character。镜头 #3 <Picture 3> #7<picture>objects');
    const solo = planStoryboardImage('#3<picture>character 从左侧进门', entries, options);
    assert.deepEqual(solo.cloudRefUrls, [ref.publicUrl]);
    assert.equal(solo.storyboardPositive, '#1<picture>character 从左侧进门');
    assert.equal(entries[0].number, 3);
});

test('替换与前后缀保留本镜引用，不能自行增删编号', () => {
    const result = storyboardImageOptions('#3<picture>character和男孩，镜头 #3', { imageReferences: [ref, scene] }, {
        imageEngine: 'comfyui', promptReplacements: [{ find: '男孩', replace: '小张' }],
        positiveSuffix: '柔光',
    }, null, 'alice');
    assert.deepEqual(result, {
        storyboardPositive: '#1<picture>character和小张，镜头 #3, 柔光',
        storyboardReferences: [ref.imageUrl], cloudRefUrls: [],
    });
    const options = (text, overrides) => storyboardImageOptions(text, { imageReferences: [ref] },
        { imageEngine: 'comfyui', ...overrides }, null, 'alice');
    assert.throws(() => options('书房', { positivePrefix: '#3<picture>character' }), /改变了本镜参考/);
    assert.throws(() => options('书房', { promptReplacements: [{ find: '书房', replace: '#3<picture>character' }] }), /改变了本镜参考/);
    assert.throws(() => options('#3<picture>character', { promptReplacements: [{ find: '#3', replace: '#7' }] }), /改变了本镜参考/);
});

test('缺少编号、类型不符、缺少对应来源、档案不支持时明确拦截', () => {
    const refs = [ref, scene];
    const plan = (text, protocol, engine = 'cloud_api') => planStoryboardImage(text, refs, {
        engine, workspaceId: 'alice', profile: { protocol, refField: 'image' },
    });
    assert.throws(() => plan('#4<picture>character'), /没有参考 #4/);
    assert.throws(() => plan('#3<picture>object'), /类型不一致/);
    assert.throws(() => plan('#11<picture>background', 'mupixart_sd55'), /#11 的 URL/);
    assert.throws(() => plan('#11<picture>background', 'openai_images'), /#11 的本地图片/);
    assert.throws(() => plan('#3<picture>character #11<picture>background', 'async_image_task'), /最多接受 1 张/);
    assert.throws(() => plan('#3<picture>character', '', 'novelai'), /不支持参考图/);
});

test('角色卡导入保留同编号双来源和跳号，跨账号导入仅清除原账号图片路径', () => {
    const exported = { name: '画室', imageReferences: [scene, ref] };
    const local = normalizeImportedCharacterJson(exported, '导入角色', 'alice');
    assert.deepEqual(local.imageReferences, [ref, scene]);
    const remote = normalizeImportedCharacterJson({ data: exported }, '导入角色', 'bob');
    assert.deepEqual(remote.imageReferences, [{ ...ref, imageUrl: '' }, scene]);
    assert.deepEqual(normalizeImportedCharacterJson({ name: '旧角色' }).imageReferences, []);
    assert.deepEqual(exported.imageReferences, [scene, ref]);
});

test('分镜预览、对话和微调助手仅向模型传编号说明，明确视频用自然代称', () => {
    const character = { name: '画室', imageReferences: [ref, scene] };
    const messages = buildRpMessages({ character });
    const preview = buildStoryboardContextPreview({ character }).sections.find(row => row.kind === 'character');
    assert.equal(preview.content, messages[0].content);
    const assistant = buildPromptAssistantMessages({ target: 'both', issue: '人物方向不对', imageReferences: character.imageReferences });
    for (const input of [messages, assistant]) {
        assert.match(input[0].content, /#3<picture>character 小丽/);
        assert.match(input[0].content, /#11<picture>background 书房/);
        assert.match(input[0].content, /视频.*boy.*girl/);
        assert.doesNotMatch(JSON.stringify(input), /\/media\/|cdn\.example|signature|image_url/);
    }
    assert.deepEqual(buildRpMessages({ character: { name: '旧角色', imageReferences: [] } }),
        buildRpMessages({ character: { name: '旧角色' } }));
});

test('角色卡独立持久化双来源，阻止跨账号绑定，孤立清理只回收解除绑定的图片', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-character-refs-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const storage = createStorageManager(dir);
    const asset = await storage.saveMedia('alice', { buffer: Buffer.from('local fixture'), ext: 'png', meta: { isStoryboardReference: true } });
    const bound = { ...ref, imageUrl: asset.url };
    const saved = await storage.saveCharacter('alice', { name: '画室', imageReferences: [scene, bound] });
    const second = await storage.saveCharacter('alice', { name: '另一个故事', imageReferences: [scene] });
    const read = async id => (await storage.listCharacters('alice')).find(item => item.id === id);
    assert.deepEqual((await read(saved.id)).imageReferences, [bound, scene]);
    assert.deepEqual((await read(second.id)).imageReferences, [scene]);
    assert.deepEqual((await storage.saveCharacter('alice', { name: '旧页面保存', id: saved.id })).imageReferences, [bound, scene]);
    await assert.rejects(storage.saveCharacter('bob', { name: '越权引用', imageReferences: [bound] }), { statusCode: 400 });
    for (const invalid of [[bound, bound], [{ ...bound, publicUrl: 'file:///bad.png' }]]) {
        await assert.rejects(storage.saveCharacter('alice', { ...saved, imageReferences: invalid }), { statusCode: 400 });
    }
    assert.equal((await storage.cleanupOrphans('alice')).removedFiles, 0);
    await fs.access(storage.resolveMediaFile('alice', asset.filename));
    await storage.saveCharacter('alice', { ...saved, imageReferences: [] });
    assert.equal((await storage.cleanupOrphans('alice')).removedFiles, 1);
    assert.deepEqual((await read(saved.id)).imageReferences, []);
});
