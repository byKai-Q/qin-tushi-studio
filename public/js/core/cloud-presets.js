/**
 * 云端图视中转站 / 第三方平台（GPT-Image / Seedream / 即梦 / 海螺 H3 / Gemini Nano Banana / Sora / Veo / 可灵）
 * 协议元数据与一键开箱模板库（前后端共用）
 */

export const MUPIXART_SD55_PROTOCOL = 'mupixart_sd55';
export const MUPIXART_SD55_BASE_URL = 'https://mupixart.com/api/v1';
export const MUPIXART_SD55_RESOLUTIONS = [
    { value: '1k', label: '1K', credits: 5 },
    { value: '2k', label: '2K', credits: 10 },
];
export const MUPIXART_SD55_ASPECT_RATIOS = ['1:1', '2:3', '3:4', '4:5', '9:16', '3:2', '4:3', '5:4', '16:9', '21:9'];

export const CLOUD_IMAGE_PROTOCOLS = [
    {
        id: 'openai_images',
        label: 'OpenAI 标准生图 (/images/generations · Seedream/GPT-Image)',
        hint: '主流 New-API / One-API / 火山方舟 Seedream / OpenAI 官方通用协议，支持同步返回或自动转异步轮询',
    },
    {
        id: 'openai_chat_image',
        label: '中转对话流生图 (/chat/completions · gpt-image/nano-banana)',
        hint: '专治国内中转站将画图模型挂在 chat/completions 的渠道，自动流式解析 Markdown 图片链接或 Base64',
    },
    {
        id: 'gemini_native_image',
        label: 'Google Gemini 原生生图 (Nano Banana / generateContent)',
        hint: '直接调用 /v1beta/models/{model}:generateContent 携带 responseModalities: ["TEXT","IMAGE"]，原生支持多图参考',
    },
    {
        id: 'async_image_task',
        label: '通用异步任务轮询生图 (自定义路径 · 即梦/H3/APIMart)',
        hint: '适合返回 task_id 需要轮询的高清 2K/4K 渠道或自定义路径的第三方生图 API',
    },
    {
        id: MUPIXART_SD55_PROTOCOL,
        label: 'Mupixart · Seedream 5.5',
        hint: '使用 Mupixart API Key，支持 1K、2K 及最多 10 张公网参考图。',
    },
];

export const CLOUD_VIDEO_PROTOCOLS = [
    {
        id: 'openai_videos',
        label: 'New-API / OpenAI 统一视频 (/video/generations 或 /videos · Sora2/Veo/即梦/可灵/H3)',
        hint: '兼容 New-API 聚合视频接口与 OpenAI Sora /v1/videos（支持 /content 二进制取流），自动轮询至完成',
    },
    {
        id: 'minimax_hailuo',
        label: 'MiniMax 海螺旧版 (/v1/video_generation · 含取件)',
        hint: '海螺 2.3 支持首帧，海螺 02 支持首尾帧。使用 H3 官方多模态接口时选择 H3 V2。',
    },
    {
        id: 'minimax_h3_v2',
        label: 'MiniMax 海螺 H3 V2 原生 (/v2/video_generation)',
        hint: '支持首帧、尾帧，以及参考图和参考视频。关键帧与参考模式分别提交。',
    },
    {
        id: 'volcengine_seedance',
        label: '火山方舟 · 即梦 Seedance (/contents/generations/tasks)',
        hint: 'Seedance 2.5 / 2.0 支持首尾帧及参考图、参考视频。关键帧与参考模式分别提交。',
    },
    {
        id: 'openai_chat_video',
        label: '中转对话流视频 (/chat/completions · 兼容 sora_video / veo / 即梦)',
        hint: '通过多模态对话接口传首帧与运镜词，自动流式跟踪进度并捕捉返回的 MP4 下载链接',
    },
    {
        id: 'custom_async_video',
        label: '通用异步视频中转 (自定义提交、查询与媒体字段)',
        hint: '路径与首帧、尾帧、参考素材字段由供应商决定，按照中转站文档填写。',
    },
];

// 独立的展示译文，避免影响共享协议声明、配置序列化及默认档案名称。
export const CLOUD_PROTOCOLS_EN = {
    openai_images: {
        label: 'OpenAI standard image generation (/images/generations · Seedream/GPT-Image)',
        hint: 'Standard New-API, One-API, Volcengine Seedream and OpenAI protocol. Supports synchronous results or asynchronous polling.',
    },
    openai_chat_image: {
        label: 'Chat-stream image generation (/chat/completions · GPT-Image/Nano Banana)',
        hint: 'For relay providers that expose image models through chat/completions. Parses Markdown image links or Base64 data from streams.',
    },
    gemini_native_image: {
        label: 'Native Google Gemini image generation (Nano Banana / generateContent)',
        hint: 'Calls /v1beta/models/{model}:generateContent with responseModalities: ["TEXT","IMAGE"]. Supports multiple reference images.',
    },
    async_image_task: {
        label: 'Generic asynchronous image generation (custom paths · Jimeng/H3/APIMart)',
        hint: 'For high-resolution 2K/4K providers returning a task_id for polling or third-party image APIs with custom paths.',
    },
    [MUPIXART_SD55_PROTOCOL]: {
        label: 'Mupixart · Seedream 5.5',
        hint: 'Use a Mupixart API key. Supports 1K, 2K and up to 10 public reference images.',
    },
    openai_videos: {
        label: 'New-API / OpenAI unified video (/video/generations or /videos · Sora2/Veo/Jimeng/Kling/H3)',
        hint: 'Compatible with New-API aggregated video and OpenAI Sora /v1/videos, including binary /content retrieval. Polls until completion.',
    },
    minimax_hailuo: {
        label: 'MiniMax Hailuo legacy API (/v1/video_generation · includes retrieval)',
        hint: 'Hailuo 2.3 accepts a first frame. Hailuo 02 accepts both keyframes. Choose H3 V2 for the current H3 API.',
    },
    minimax_h3_v2: {
        label: 'Native MiniMax Hailuo H3 V2 (/v2/video_generation)',
        hint: 'Create from keyframes or use image and video references in a separate reference-to-video request.',
    },
    volcengine_seedance: {
        label: 'Volcengine Ark · Jimeng Seedance (/contents/generations/tasks)',
        hint: 'Seedance 2.5 / 2.0 supports keyframes and separate image/video reference generation.',
    },
    openai_chat_video: {
        label: 'Chat-stream video relay (/chat/completions · sora_video / veo / Jimeng)',
        hint: 'Passes first frames and camera prompts through a multimodal chat API, tracks streamed progress and extracts MP4 download links.',
    },
    custom_async_video: {
        label: 'Custom asynchronous video relay (submit/poll paths and media fields)',
        hint: 'Use the submit/poll paths and keyframe or reference fields documented by your gateway.',
    },
};

/**
 * 一键开箱中转模板：填入标准协议与路径，用户只需贴自己的中转 Base URL 与 Key 即可
 */
export const CLOUD_IMAGE_TEMPLATES = [
    {
        key: 'relay_openai_img',
        name: '通用中转生图 (GPT-Image / Flux / Seedream)',
        protocol: 'openai_images',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-image-1',
        submitPath: '/images/generations',
        editPath: '/images/edits',
        editMode: 'multipart_edits',
        refField: 'image',
        sizeMode: 'wxh', // 'wxh' | 'ratio' | 'preset_2k'
        quality: '',
        extraBodyText: '{}',
    },
    {
        key: 'relay_chat_img',
        name: '中转对话生图 (gpt-image-2.6 / nano-banana / 即梦)',
        protocol: 'openai_chat_image',
        baseUrl: 'https://your-relay.com/v1',
        model: 'gpt-4o-image',
        submitPath: '/chat/completions',
        editMode: 'json_image',
        refField: 'image_url',
        sizeMode: 'ratio',
        quality: '',
        extraBodyText: '{}',
    },
    {
        key: 'ark_seedream',
        name: '火山方舟 · 即梦 Seedream',
        protocol: 'openai_images',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        model: 'doubao-seedream-5-0-lite-260128',
        submitPath: '/images/generations',
        editPath: '/images/generations',
        editMode: 'json_image',
        refField: 'image',
        sizeMode: 'wxh',
        quality: '',
        extraBodyText: '{\n  "watermark": false\n}',
    },
    {
        key: 'gemini_nano_banana',
        name: 'Google Gemini 原生生图 (Nano Banana)',
        protocol: 'gemini_native_image',
        baseUrl: 'https://generativelanguage.googleapis.com',
        model: 'gemini-2.5-flash-image',
        submitPath: '',
        editMode: 'inline_data',
        refField: 'inlineData',
        sizeMode: 'ratio',
        quality: '',
        extraBodyText: '{}',
    },
    {
        key: 'async_relay_img',
        name: '第三方异步生图 (H3 / 即梦 / APIMart 任务轮询)',
        protocol: 'async_image_task',
        baseUrl: 'https://your-relay.com/v1',
        model: 'minimax-h3-image',
        submitPath: '/images/tasks',
        pollPath: '/tasks/{task_id}',
        editMode: 'json_image',
        refField: 'image_urls',
        sizeMode: 'wxh',
        quality: '',
        extraBodyText: '{}',
    },
    {
        key: MUPIXART_SD55_PROTOCOL,
        name: 'Mupixart · Seedream 5.5',
        protocol: MUPIXART_SD55_PROTOCOL,
        baseUrl: MUPIXART_SD55_BASE_URL,
        model: 'seedream-5.5',
        resolution: '2k',
        referenceUrlsText: '',
        sizeMode: 'ratio',
    },
];

export const CLOUD_VIDEO_TEMPLATES = [
    {
        key: 'newapi_video',
        name: 'New-API / 通用中转视频 (Sora2 / Veo / 即梦 / 可灵 / H3)',
        protocol: 'openai_videos',
        baseUrl: 'https://your-relay.com/v1',
        model: 'veo3-fast',
        submitPath: '/video/generations',
        pollPath: '/video/generations/{task_id}',
        submitMode: 'json',
        firstFrameField: 'image',
        duration: 5,
        resolution: '720p',
        aspectRatio: 'auto',
        extraBodyText: '{}',
    },
    {
        key: 'minimax_h3',
        name: 'MiniMax 海螺 2.3 / 02 旧版视频',
        protocol: 'minimax_hailuo',
        baseUrl: 'https://api.minimaxi.com',
        model: 'MiniMax-Hailuo-2.3',
        submitPath: '/v1/video_generation',
        pollPath: '/v1/query/video_generation?task_id={task_id}',
        retrievePath: '/v1/files/retrieve?file_id={file_id}',
        submitMode: 'json',
        firstFrameField: 'first_frame_image',
        duration: 6,
        resolution: '1080P',
        aspectRatio: 'auto',
        extraBodyText: '{\n  "prompt_optimizer": true\n}',
    },
    {
        key: 'ark_seedance',
        name: '火山方舟 · 即梦 Seedance 2.5 视频',
        protocol: 'volcengine_seedance',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        model: 'doubao-seedance-2-5-260628',
        submitPath: '/contents/generations/tasks',
        pollPath: '/contents/generations/tasks/{task_id}',
        submitMode: 'json',
        firstFrameField: 'image_url',
        duration: 5,
        resolution: '720p',
        aspectRatio: 'auto',
        extraBodyText: '{}',
    },
    {
        key: 'openai_sora_v1',
        name: 'OpenAI /v1/videos 标准协议 (Sora 2)',
        protocol: 'openai_videos',
        baseUrl: 'https://api.openai.com/v1',
        model: 'sora-2',
        submitPath: '/videos',
        pollPath: '/videos/{task_id}',
        submitMode: 'multipart',
        firstFrameField: 'input_reference',
        duration: 5,
        resolution: '720p',
        aspectRatio: 'auto',
        extraBodyText: '{}',
    },
    {
        key: 'relay_chat_video',
        name: '中转对话流视频 (/chat/completions · sora_video / veo / 即梦)',
        protocol: 'openai_chat_video',
        baseUrl: 'https://your-relay.com/v1',
        model: 'sora_video2',
        submitPath: '/chat/completions',
        pollPath: '',
        submitMode: 'json',
        firstFrameField: 'image_url',
        duration: 5,
        resolution: '720p',
        aspectRatio: 'auto',
        extraBodyText: '{}',
    },
    {
        key: 'custom_async_vid',
        name: '万能自定义异步视频中转 (可灵 / Vidu / 第三方 H3)',
        protocol: 'custom_async_video',
        baseUrl: 'https://your-relay.com',
        model: 'kling-v2-1',
        submitPath: '/v2/videos/generations',
        pollPath: '/v2/videos/generations/{task_id}',
        submitMode: 'json',
        firstFrameField: 'images',
        duration: 5,
        resolution: '720p',
        aspectRatio: 'auto',
        extraBodyText: '{}',
    },
    {
        key: 'minimax_h3_v2',
        name: 'MiniMax 海螺 H3 V2 · 关键帧 / 多模态参考',
        protocol: 'minimax_h3_v2',
        baseUrl: 'https://api.minimax.io',
        model: 'MiniMax-H3',
        submitPath: '/v2/video_generation',
        pollPath: '/v2/query/video_generation/{task_id}',
        submitMode: 'json',
        duration: 6,
        resolution: '768P',
        aspectRatio: 'auto',
        extraBodyText: '{}',
    },
];

export const CLOUD_TEMPLATE_NAMES_EN = {
    relay_openai_img: 'General image relay (GPT-Image / Flux / Seedream)',
    relay_chat_img: 'Chat image relay (GPT-Image 2.6 / Nano Banana / Jimeng)',
    ark_seedream: 'Volcengine Ark · Jimeng Seedream',
    gemini_nano_banana: 'Native Google Gemini image generation (Nano Banana)',
    async_relay_img: 'Async image generation (H3 / Jimeng / APIMart task polling)',
    [MUPIXART_SD55_PROTOCOL]: 'Mupixart · Seedream 5.5',
    newapi_video: 'New-API / General video relay (Sora2 / Veo / Jimeng / Kling / H3)',
    minimax_h3: 'Legacy MiniMax Hailuo 2.3 / 02 video',
    minimax_h3_v2: 'MiniMax Hailuo H3 V2 · keyframes or multimodal references',
    ark_seedance: 'Volcengine Ark · Jimeng Seedance 2.5 video',
    openai_sora_v1: 'OpenAI /v1/videos standard protocol (Sora 2)',
    relay_chat_video: 'Chat video relay (/chat/completions · sora_video / veo / Jimeng)',
    custom_async_vid: 'Custom asynchronous video relay (Kling / Vidu / third-party H3)',
};

/**
 * 将宽高像素映射到最接近的标准纵横比（供 Gemini / Seedance / 中转站 aspect_ratio 使用）
 */
export function computeAspectRatioString(width, height, aspectRatios = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9']) {
    const w = Number(width) || 1024;
    const h = Number(height) || 1024;
    const r = w / h;
    let best = '1:1';
    let minDiff = Infinity;
    for (const label of aspectRatios) {
        const [x, y] = label.split(':').map(Number);
        const d = Math.abs(r - x / y);
        if (d < minDiff) {
            minDiff = d;
            best = label;
        }
    }
    return best;
}

function isPublicReferenceHost(rawHost) {
    const host = rawHost.toLowerCase().replace(/\.$/, '');
    if (host.startsWith('[')) {
        return /^\[[23][0-9a-f]{3}:/.test(host);
    }
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
        const [a, b] = host.split('.').map(Number);
        return a < 224 && ![0, 10, 127].includes(a) &&
            !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) &&
            !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && b === 168) &&
            !(a === 198 && (b === 18 || b === 19));
    }
    return host.includes('.') && !/\.(localhost|local|internal|lan|home|test|invalid)$/.test(host);
}

export function parseMupixartReferenceUrls(value) {
    if (value == null || value === '') return [];
    const list = typeof value === 'string' ? value.split(/\r?\n/) : value;
    if (!Array.isArray(list) || list.some(item => typeof item !== 'string')) {
        throw new Error('请填写公网参考图链接，每行一条。');
    }
    const urls = list.map(item => item.trim()).filter(Boolean);
    if (urls.length > 10) throw new Error('Mupixart 每次最多接受 10 张参考图。');
    for (const [index, url] of urls.entries()) {
        let parsed;
        try { parsed = new URL(url); } catch { /* 用统一的行号提示，不回显链接或签名。 */ }
        if (!parsed || url.length > 2048 || /\s/.test(url) || !/^https?:\/\//i.test(url) ||
            parsed.username || parsed.password || !isPublicReferenceHost(parsed.hostname)) {
            throw new Error(`第 ${index + 1} 条参考图须为公网可直接下载的 HTTP(S) 图片链接，最多 2048 字符。`);
        }
    }
    return urls;
}

export function createDefaultCloudConfig() {
    return {
        allowParallel: false,
        activeImageProfileId: 'cimg_relay_default',
        activeVideoProfileId: 'cvid_newapi_default',
        imageProfiles: [
            {
                id: 'cimg_relay_default',
                ...CLOUD_IMAGE_TEMPLATES[0],
                apiKey: '',
            },
            {
                id: 'cimg_chat_relay',
                ...CLOUD_IMAGE_TEMPLATES[1],
                apiKey: '',
            },
            {
                id: 'cimg_ark_seedream',
                ...CLOUD_IMAGE_TEMPLATES[2],
                apiKey: '',
            },
            {
                id: 'cimg_mupixart_sd55',
                ...CLOUD_IMAGE_TEMPLATES.find(template => template.key === MUPIXART_SD55_PROTOCOL),
                apiKey: '',
            },
        ],
        videoProfiles: [
            {
                id: 'cvid_newapi_default',
                ...CLOUD_VIDEO_TEMPLATES[0],
                apiKey: '',
            },
            {
                id: 'cvid_minimax_h3',
                ...CLOUD_VIDEO_TEMPLATES[1],
                apiKey: '',
            },
            {
                id: 'cvid_ark_seedance',
                ...CLOUD_VIDEO_TEMPLATES[2],
                apiKey: '',
            },
        ],
    };
}
