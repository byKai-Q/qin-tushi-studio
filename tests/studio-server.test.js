import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createStudioServer } from '../server.mjs';
import {
    joinEndpointUrl,
    extractMediaFromText,
    probeImageDimensions,
} from '../server/cloud-media-proxy.mjs';
import {
    compileLocalDirectorPrompt,
    buildH3EditWorkflow,
    buildMossRefineWorkflow,
} from '../public/js/core/director-workflows.js';
import {
    buildRpMessages,
    normalizeImportedPresetJson,
    normalizeImportedCharacterJson,
} from '../public/js/core/rp-engine.js';
import { normalizeImportedThemeJson } from '../public/js/theme-engine.js';

test('Qin视觉导演台核心编译器：九宫格几何定位、@图N映射及 H3/MOSS 动态节点图构建', () => {
    const compiled = compileLocalDirectorPrompt({
        annotations: [
            { id: 'a1', index: 1, kind: 'box', x: 0.1, y: 0.1, w: 0.25, h: 0.25, comment: '把外套换成 @图2 的机能夹克', visible: true },
        ],
        globalNote: '保持人物神态不变',
        references: [{ role: 'outfit', note: '黑色机能夹克' }],
    });
    assert.match(compiled.compiledPrompt, /upper-left region/);
    assert.match(compiled.compiledPrompt, /<Picture 2>/);
    assert.equal(compiled.spatialAnchors.length, 1);

    const h3 = buildH3EditWorkflow({
        baseFilename: 'qdc_base.png',
        refFilenames: ['qdc_ref2.png'],
        maskFilename: 'qdc_mask.png',
        prompt: compiled.compiledPrompt,
        lockOutsideMask: true,
    });
    assert.equal(h3.graph['20'].class_type, 'MiniMaxH3ImageConditioning');
    assert.equal(h3.graph['54'].class_type, 'ImageCompositeMasked');

    const moss = buildMossRefineWorkflow({
        sourceFilename: 'qdc_base.png',
        refFilenames: ['qdc_ref2.png'],
        maskFilename: 'qdc_mask.png',
        prompt: compiled.compiledPrompt,
        loraPreset: 'anime_sakuga',
        denoise: 0.35,
        speedMode: 'fast_8steps',
        lockOutsideMask: true,
        sourceWidth: 832,
        sourceHeight: 1216,
    });
    assert.equal(moss.graph['40'].class_type, 'TextEncodeMOSSImageEdit');
    assert.equal(moss.graph['56'].class_type, 'DifferentialDiffusion');
    assert.equal(moss.graph['62'].class_type, 'ImageCompositeMasked');
});

test('RP 引擎：宏替换、深度条例注入、兼容 SillyTavern 预设与 V2 角色卡导入', () => {
    const stPreset = normalizeImportedPresetJson({
        name: '酒馆导入测试',
        temperature: 0.9,
        openai_max_tokens: 1500,
        prompts: [
            { identifier: 'main', name: '主规则', role: 'system', content: '扮演 {{char}} 与 {{user}} 互动。' },
            { identifier: 'fmt', name: '格式提醒', role: 'system', injection_position: 1, injection_depth: 1, content: '请输出 {{image_start}}...{{image_end}}' },
        ],
    });
    assert.equal(stPreset.entries.length, 2);
    assert.equal(stPreset.entries[1].position, 'depth');

    const stChar = normalizeImportedCharacterJson({
        spec: 'chara_card_v2',
        data: { name: '汐里', description: '摄影师', first_mes: '你好 {{user}}' },
    });
    assert.equal(stChar.name, '汐里');
    assert.equal(stChar.firstMessage, '你好 {{user}}');

    const msgs = buildRpMessages({
        preset: stPreset,
        character: stChar,
        userName: '阿清',
        chatMessages: [
            { role: 'assistant', content: '开场白' },
            { role: 'user', content: '拍一张吧' },
        ],
    });
    assert.match(msgs[0].content, /扮演 汐里 与 阿清/);
    // depth=1 插入在最后一条 user 消息之前
    assert.equal(msgs[msgs.length - 2].role, 'system');
    assert.match(msgs[msgs.length - 2].content, /<image>\.\.\.<\/image>/);
    assert.equal(msgs[msgs.length - 1].content, '拍一张吧');
});

test('多账号物理隔离 + 预设/角色/对话独立文件落盘 + 跨账号 403 越权拦截', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-studio-v2-test-'));
    const server = createStudioServer({ dataDir: tmpDir });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    try {
        const malformed = await fetch(`${base}/%ZZ`);
        assert.equal(malformed.status, 400);
        const crossOrigin = await fetch(`${base}/api/studio/config`, { headers: { Origin: 'https://untrusted.example.test' } });
        assert.equal(crossOrigin.status, 403);
        assert.equal(crossOrigin.headers.has('Access-Control-Allow-Origin'), false);
        const deniedPreflight = await fetch(`${base}/api/studio/config`, {
            method: 'OPTIONS', headers: { Origin: 'https://untrusted.example.test', 'Access-Control-Request-Method': 'PUT' },
        });
        assert.equal(deniedPreflight.status, 403);

        // 1. 默认单账号模式下可直接初始化官方预设与示范角色，并可读写配置与媒体
        const me1 = await (await fetch(`${base}/api/auth/me`)).json();
        assert.equal(me1.authenticated, true);
        assert.equal(me1.system.authMode, 'local_single');

        const presetsA = await (await fetch(`${base}/api/studio/rp/presets`)).json();
        assert.ok(presetsA.presets.length >= 2);
        const charsA = await (await fetch(`${base}/api/studio/rp/characters`)).json();
        assert.ok(charsA.characters.length >= 1);

        // 管理员在本地模式下开启多账号保护模式
        const modeResp = await fetch(`${base}/api/auth/system-mode`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ authMode: 'multi_account', adminPassword: 'admin_pass_123', allowRegistration: true }),
        });
        assert.equal(modeResp.status, 200);
        const adminCookie = modeResp.headers.get('set-cookie').split(';')[0];

        // 未携带 Cookie 访问受保护接口应返回 401
        const unauthResp = await fetch(`${base}/api/studio/config`);
        assert.equal(unauthResp.status, 401);

        // 管理员上传一张私有图片 & 创建一个私有角色
        const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
        const savedMediaA = await (
            await fetch(`${base}/api/studio/media`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
                body: JSON.stringify({ dataUrl: `data:image/png;base64,${tinyPngB64}`, prompt: 'secret admin art' }),
            })
        ).json();
        assert.match(savedMediaA.item.url, /^\/media\/local_owner\/img_/);

        // 验证 HTTP Range 206 支持
        const rangeResp = await fetch(`${base}${savedMediaA.item.url}`, {
            headers: { Cookie: adminCookie, Range: 'bytes=0-15' },
        });
        assert.equal(rangeResp.status, 206);
        assert.equal((await rangeResp.arrayBuffer()).byteLength, 16);

        const savedCharA = await (
            await fetch(`${base}/api/studio/rp/characters`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
                body: JSON.stringify({ name: '管理员私密角色', description: '仅管理员可见' }),
            })
        ).json();
        assert.equal(savedCharA.character.name, '管理员私密角色');

        // 管理员保存自定义主题（含上传壁纸）并验证孤立文件清理不会误删壁纸
        const savedBg = await (
            await fetch(`${base}/api/studio/media`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
                body: JSON.stringify({ dataUrl: `data:image/png;base64,${tinyPngB64}`, isAvatar: true }),
            })
        ).json();
        const savedThemeA = await (
            await fetch(`${base}/api/studio/themes`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
                body: JSON.stringify({
                    name: 'Qin_Paper_Yellow_Test',
                    baseMode: 'light',
                    colors: { bgApp: '#e9e2cc' },
                    layout: { chatWidthPx: 880, borderlessChat: true, bgImageUrl: savedBg.item.url },
                    customCss: '.qin-rp-prose { letter-spacing: 0.02em; }',
                }),
            })
        ).json();
        assert.equal(savedThemeA.theme.name, 'Qin_Paper_Yellow_Test');
        const cleanupA = await (
            await fetch(`${base}/api/studio/media/cleanup-orphans`, { method: 'POST', headers: { Cookie: adminCookie } })
        ).json();
        assert.equal(cleanupA.removedFiles, 0);

        // 注册第二个独立账号 user_b
        const regB = await fetch(`${base}/api/auth/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'alice', displayName: '爱丽丝', password: 'alice_pass_456' }),
        });
        assert.equal(regB.status, 200);
        const cookieB = regB.headers.get('set-cookie').split(';')[0];

        // 账号 B 的图库、角色与自定义主题列表中绝不包含管理员的数据！
        const galB = await (await fetch(`${base}/api/studio/gallery`, { headers: { Cookie: cookieB } })).json();
        assert.equal(galB.items.length, 0);
        const charsB = await (await fetch(`${base}/api/studio/rp/characters`, { headers: { Cookie: cookieB } })).json();
        assert.equal(charsB.characters.some(c => c.name === '管理员私密角色'), false);
        const themesB = await (await fetch(`${base}/api/studio/themes`, { headers: { Cookie: cookieB } })).json();
        assert.equal(themesB.themes.length, 0);

        // 验证 ST 主题 JSON 兼容导入解析器
        const importedStTheme = normalizeImportedThemeJson({
            name: 'Qin_Paper_Yellow_V2',
            main_text_color: 'rgba(38, 33, 25, 1)',
            quote_text_color: 'rgba(140, 74, 28, 1)',
            blur_tint_color: 'rgba(233, 226, 204, 1)',
            chat_tint_color: 'rgba(243, 237, 218, 1)',
            font_scale: 1.05,
            chat_width: 70,
            custom_css: 'body { color: #262119; }',
        });
        assert.equal(importedStTheme.name, 'Qin_Paper_Yellow_V2');
        assert.equal(importedStTheme.baseMode, 'light');
        assert.equal(importedStTheme.colors.bgApp, '#e9e2cc');
        assert.equal(importedStTheme.colors.textQuote, '#8c4a1c');
        assert.equal(importedStTheme.layout.chatWidthPx, 868);
        assert.match(importedStTheme.customCss, /#262119/);

        // 旧标签页捕获的工作区与新 Cookie 不一致时，禁止把配置或作品写进新账号。
        for (const [endpoint, method, payload] of [
            ['config', 'PUT', { config: { workspaceMarker: 'old-tab' } }],
            ['media', 'POST', { dataUrl: `data:image/png;base64,${tinyPngB64}` }],
            ['cloud/image', 'POST', {}],
        ]) {
            const stale = await fetch(`${base}/api/studio/${endpoint}`, {
                method,
                headers: { 'Content-Type': 'application/json', Cookie: cookieB, 'X-Studio-Workspace': me1.user.userId },
                body: JSON.stringify(payload),
            });
            assert.equal(stale.status, 409);
        }
        const latestGallery = await (await fetch(`${base}/api/studio/gallery`, { headers: { Cookie: cookieB } })).json();
        assert.equal(latestGallery.items.length, 0);
        const latestConfig = await (await fetch(`${base}/api/studio/config`, { headers: { Cookie: cookieB } })).json();
        assert.equal(latestConfig.ok, true);
        assert.equal(latestConfig.config, null);

        // 账号 B 尝试直访管理员私有媒体 URL 必须被严格拦截返回 403！
        const hijackResp = await fetch(`${base}${savedMediaA.item.url}`, { headers: { Cookie: cookieB } });
        assert.equal(hijackResp.status, 403);

        // 验证物理文件系统确实按 data/users/<uid>/ 分层存储
        const userDirs = await fs.readdir(path.join(tmpDir, 'users'));
        assert.equal(userDirs.length, 2);
    } finally {
        await new Promise(resolve => server.close(resolve));
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});

test('云端图视中转站适配器：GPT-Image / 对话流生图 / Gemini 原生 / 海螺 H3 三段式 / 即梦 Seedance / OpenAI Videos 端到端闭环', async () => {
    // 1. 工具纯函数断言
    assert.equal(joinEndpointUrl('https://relay.example.com/v1', '/v1/images/generations'), 'https://relay.example.com/v1/images/generations');
    assert.equal(joinEndpointUrl('https://relay.example.com/v1', '/v2/videos/generations'), 'https://relay.example.com/v2/videos/generations');
    assert.equal(joinEndpointUrl('https://ark.cn-beijing.volces.com/api/v3', '/contents/generations/tasks'), 'https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks');
    assert.equal(extractMediaFromText('生成完成！![shot](https://cdn.test/a.png)', 'image').url, 'https://cdn.test/a.png');
    assert.equal(extractMediaFromText('视频已就绪：[点击下载](https://cdn.test/v.mp4)', 'video').url, 'https://cdn.test/v.mp4');

    const tinyPngBuf = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
    );
    const fakeMp4Buf = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');
    assert.deepEqual(probeImageDimensions(tinyPngBuf), { width: 1, height: 1 });

    // 2. 启动真实本地 Mock 中转站 HTTP 服务，完整覆盖 6 套主流协议
    let mockOrigin = '';
    const mockRelay = http.createServer((req, res) => {
        const u = new URL(req.url, mockOrigin || 'http://127.0.0.1');
        if (u.pathname === '/cdn/pic.png') {
            res.writeHead(200, { 'Content-Type': 'image/png' });
            return res.end(tinyPngBuf);
        }
        if (u.pathname === '/cdn/clip.mp4' || u.pathname === '/v1/videos/vid_sora_1/content') {
            res.writeHead(200, { 'Content-Type': 'video/mp4' });
            return res.end(fakeMp4Buf);
        }
        if (u.pathname === '/v1/images/generations' && req.method === 'POST') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ data: [{ b64_json: tinyPngBuf.toString('base64') }] }));
        }
        if (u.pathname === '/v1/chat/completions' && req.method === 'POST') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '绘制中 50%... ' } }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `![art](${mockOrigin}/cdn/pic.png)` } }] })}\n\n`);
            res.write('data: [DONE]\n\n');
            return res.end();
        }
        if (u.pathname === '/v1beta/models/gemini-2.5-flash-image:generateContent' && req.method === 'POST') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(
                JSON.stringify({
                    candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: tinyPngBuf.toString('base64') } }] } }],
                }),
            );
        }
        // MiniMax 海螺 / H3 原生三段式
        if (u.pathname === '/v1/video_generation' && req.method === 'POST') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ task_id: 'mm_task_888', base_resp: { status_code: 0, status_msg: 'success' } }));
        }
        if (u.pathname === '/v1/query/video_generation' && u.searchParams.get('task_id') === 'mm_task_888') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ task_id: 'mm_task_888', status: 'Success', file_id: 'mm_file_999', base_resp: { status_code: 0 } }));
        }
        if (u.pathname === '/v1/files/retrieve' && u.searchParams.get('file_id') === 'mm_file_999') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ file: { file_id: 'mm_file_999', download_url: `${mockOrigin}/cdn/clip.mp4` }, base_resp: { status_code: 0 } }));
        }
        // 火山方舟 / 即梦 Seedance
        if (u.pathname === '/api/v3/contents/generations/tasks' && req.method === 'POST') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ id: 'ark_vid_777', status: 'queued' }));
        }
        if (u.pathname === '/api/v3/contents/generations/tasks/ark_vid_777' && req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ id: 'ark_vid_777', status: 'succeeded', content: { video_url: `${mockOrigin}/cdn/clip.mp4` } }));
        }
        // OpenAI Sora /v1/videos + /content 取流
        if (u.pathname === '/v1/videos' && req.method === 'POST') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ id: 'vid_sora_1', status: 'queued' }));
        }
        if (u.pathname === '/v1/videos/vid_sora_1' && req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ id: 'vid_sora_1', status: 'completed', progress: 100 }));
        }
        res.writeHead(404);
        res.end('not found');
    });

    await new Promise(resolve => mockRelay.listen(0, '127.0.0.1', resolve));
    mockOrigin = `http://127.0.0.1:${mockRelay.address().port}`;

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qin-cloud-test-'));
    const studioServer = createStudioServer({ dataDir: tmpDir, upstreamOrigins: [mockOrigin] });
    await new Promise(resolve => studioServer.listen(0, '127.0.0.1', resolve));
    const studioBase = `http://127.0.0.1:${studioServer.address().port}`;

    const readSseDone = async resp => {
        assert.equal(resp.status, 200);
        const raw = await resp.text();
        let doneItem = null;
        for (const line of raw.split(/\r?\n/)) {
            if (!line.startsWith('data:')) continue;
            const obj = JSON.parse(line.slice(5).trim());
            if (obj.type === 'error') throw new Error(obj.error);
            if (obj.type === 'done') doneItem = obj.item;
        }
        assert.ok(doneItem, `SSE 未返回 done 事件: ${raw}`);
        assert.ok(Number.isFinite(doneItem.durationMs) && doneItem.durationMs > 0, '云端成品应有实际测得的正数耗时');
        assert.equal(doneItem.durationSource, 'end-to-end');
        return doneItem;
    };

    try {
        // 生图 1：openai_images (GPT-Image / Seedream)
        const img1 = await readSseDone(
            await fetch(`${studioBase}/api/studio/cloud/image`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    profile: { name: 'GPT-Image', protocol: 'openai_images', baseUrl: `${mockOrigin}/v1`, apiKey: 'sk-test', model: 'gpt-image-2.6' },
                    prompt: 'anime sunset rooftop',
                    width: 1024,
                    height: 1024,
                }),
            }),
        );
        assert.equal(img1.engine, 'cloud_api');
        assert.equal(img1.width, 1);
        assert.equal(img1.height, 1);
        assert.equal(img1.requestedSize, '1024x1024');

        // 生图 2：openai_chat_image (中转对话流画图)
        const img2 = await readSseDone(
            await fetch(`${studioBase}/api/studio/cloud/image`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    profile: { name: '对话生图', protocol: 'openai_chat_image', baseUrl: mockOrigin, apiKey: 'sk-test', model: 'gpt-4o-image' },
                    prompt: 'rainy cyber alley',
                }),
            }),
        );
        assert.equal(img2.mediaType, 'image');

        // 生图 3：gemini_native_image (Nano Banana)
        const img3 = await readSseDone(
            await fetch(`${studioBase}/api/studio/cloud/image`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    profile: { name: 'Nano Banana', protocol: 'gemini_native_image', baseUrl: mockOrigin, apiKey: 'AIzaTest', model: 'gemini-2.5-flash-image' },
                    prompt: 'watercolor cat',
                }),
            }),
        );
        assert.equal(img3.mediaType, 'image');

        // 视频 1：MiniMax 海螺 H3 三段式
        const vid1 = await readSseDone(
            await fetch(`${studioBase}/api/studio/cloud/video`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    profile: { name: '海螺 H3', protocol: 'minimax_hailuo', baseUrl: mockOrigin, apiKey: 'sk-mm', model: 'MiniMax-Hailuo-2.3' },
                    prompt: 'slow dolly in',
                    duration: 6,
                }),
            }),
        );
        assert.equal(vid1.engine, 'cloud_video');
        assert.equal(vid1.mediaType, 'video');

        // 视频 2：火山方舟 / 即梦 Seedance
        const vid2 = await readSseDone(
            await fetch(`${studioBase}/api/studio/cloud/video`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    profile: { name: '即梦 Seedance', protocol: 'volcengine_seedance', baseUrl: `${mockOrigin}/api/v3`, apiKey: 'ark-key', model: 'doubao-seedance-1-0-lite-i2v' },
                    prompt: 'gentle wind blowing hair',
                    duration: 5,
                }),
            }),
        );
        assert.equal(vid2.mediaType, 'video');

        // 视频 3：OpenAI Sora /v1/videos + /content
        const vid3 = await readSseDone(
            await fetch(`${studioBase}/api/studio/cloud/video`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    profile: { name: 'OpenAI Sora', protocol: 'openai_videos', baseUrl: `${mockOrigin}/v1`, apiKey: 'sk-oa', model: 'sora-2', submitPath: '/videos', pollPath: '/videos/{task_id}' },
                    prompt: 'ocean waves',
                }),
            }),
        );
        assert.equal(vid3.mediaType, 'video');

        // 验证 6 件成品全部落盘进图库
        const gal = await (await fetch(`${studioBase}/api/studio/gallery`)).json();
        assert.equal(gal.items.length, 6);
        for (const item of gal.items) {
            assert.ok(item.durationMs > 0);
            assert.equal(item.durationSource, 'end-to-end');
        }
    } finally {
        await new Promise(resolve => studioServer.close(resolve));
        await new Promise(resolve => mockRelay.close(resolve));
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});
