import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createStudioServer } from '../server.mjs';
import { getNodeSpec } from '../public/js/core/graph-ops.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const dataUrl = buffer => `data:image/png;base64,${buffer.toString('base64')}`;

async function listen(t, server) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    return `http://127.0.0.1:${server.address().port}`;
}

test('工坊图片输入使用当前算力端、互不覆盖，并只读当前账号素材', async t => {
    const received = [];
    const files = [];
    const comfyUrl = await listen(t, http.createServer(async (req, res) => {
        const send = body => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); };
        if (req.url === '/object_info') return send({ CustomImageLoader: { input: { required: { file: [[...files], { image_upload: true }] } } } });
        assert.equal(req.url, '/upload/image');
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const form = await new Response(Buffer.concat(chunks), { headers: req.headers }).formData();
        const file = form.get('image');
        received.push({ name: file.name, mimeType: file.type, data: Buffer.from(await file.arrayBuffer()), type: form.get('type'), overwrite: form.get('overwrite') });
        const subfolder = form.get('subfolder');
        const name = `up${received.length}.png`;
        files.push(`${subfolder}/${name}`);
        send({ type: 'input', name, subfolder });
    }));

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-workshop-upload-'));
    const studio = createStudioServer({ dataDir: dir, upstreamOrigins: [comfyUrl] });
    await studio.studioReady;
    const base = await listen(t, studio);
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const post = (route, body, headers = {}) => fetch(`${base}${route}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    const upload = (body, headers) => post('/api/studio/comfy/upload-image', { comfyUrl, ...body }, headers);
    const getInfo = async () => (await (await fetch(`${base}/api/studio/comfy/object-info?url=${encodeURIComponent(comfyUrl)}`)).json()).objectInfo;
    const initial = getNodeSpec(await getInfo(), 'CustomImageLoader');
    assert.equal(initial.inputs[0].imageUpload, true);
    assert.deepEqual(initial.inputs[0].options, []);

    const local = await upload({ filename: '../本地输入.png', dataUrl: dataUrl(PNG) });
    assert.equal(local.status, 200);
    assert.equal((await local.json()).inputPath, 'qin_workshop/up1.png');
    assert.deepEqual(received[0], { name: '本地输入.png', mimeType: 'image/png', data: PNG, type: 'input', overwrite: 'false' });
    assert.deepEqual(getNodeSpec(await getInfo(), 'CustomImageLoader').inputs[0].options, ['qin_workshop/up1.png']);

    const galleryImage = Buffer.concat([PNG, Buffer.from('gallery fixture')]);
    const { item } = await (await post('/api/studio/media', { dataUrl: dataUrl(galleryImage) })).json();
    const fromGallery = await upload({ galleryId: item.id });
    assert.equal(fromGallery.status, 200);
    assert.equal((await fromGallery.json()).inputPath, 'qin_workshop/up2.png');
    assert.deepEqual(received[1].data, galleryImage);
    assert.equal(received[1].name, item.filename);

    const fakeImage = await upload({ filename: 'wrong.png', dataUrl: dataUrl(Buffer.from('not an image')) });
    assert.equal(fakeImage.status, 400);
    const unsafe = await upload({ filename: 'test.png', dataUrl: dataUrl(PNG), comfyUrl: 'https://untrusted.example.test' });
    assert.equal(unsafe.status, 403);
    const created = await post('/api/auth/register', { username: 'other-workspace', password: 'test-password', asAdminCreate: true });
    assert.equal(created.status, 200);
    const { user } = await created.json();
    const switched = await post('/api/auth/switch-local', { userId: user.userId });
    assert.equal(switched.status, 200);
    const cookie = switched.headers.get('set-cookie').split(';', 1)[0];
    const notOwned = await upload({ galleryId: item.id }, { Cookie: cookie, 'X-Studio-Workspace': user.userId });
    assert.equal(notOwned.status, 404);
    assert.equal(received.length, 2);
});
