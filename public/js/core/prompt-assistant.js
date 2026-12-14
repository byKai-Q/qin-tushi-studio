/**
 * 分镜「微调词」内置 AI 提示词修改小助手 —— 纯逻辑核心模块
 * 职责：
 * 1. 构造专业图片/视频提示词诊断与逻辑修复的系统提示词与多轮消息（可选附带当前成图视觉诊断）
 * 2. 解析模型流式/完整返回的 <diagnosis>、<changes>、<image_prompt>、<video_prompt> 标签结果
 */

export const PROMPT_ASSISTANT_TARGETS = Object.freeze(['image', 'video', 'both']);

export const PROMPT_ASSISTANT_CHIPS = Object.freeze([
    { id: 'hands', zh: '手部/肢体异常', en: 'Hand/limb anatomy', textZh: '人物手部或肢体出现畸形、多指或关节扭曲', textEn: 'Hands or limbs have deformed anatomy or extra fingers' },
    { id: 'face', zh: '人物/五官走样', en: 'Face/identity drift', textZh: '人物五官崩坏、表情僵硬或与设定不一致', textEn: 'Character face or identity drifted from the description' },
    { id: 'framing', zh: '构图/景别不对', en: 'Framing/composition', textZh: '景别过远/过近、主体被裁切或画面构图重心偏了', textEn: 'Shot framing, camera distance, or subject composition is off' },
    { id: 'style', zh: '画风塑料/光影怪', en: 'Plastic look/lighting', textZh: '画面显得塑料油腻、过曝或光影方向不自然', textEn: 'Lighting looks unnatural or surface texture feels overly plastic' },
    { id: 'motion', zh: '动作僵硬/方向反了', en: 'Stiff/wrong motion', textZh: '视频动作僵硬、运动方向反了、速度太快发糊或镜头乱晃', textEn: 'Video motion is stiff, reversed, blurry, or camera movement is unstable' },
    { id: 'logic', zh: '逻辑矛盾/缺细节', en: 'Logic conflict/missing detail', textZh: '画面元素出现物理悬空、穿模、前后矛盾或缺少关键交互细节', textEn: 'Elements float, clip, contradict each other, or lack key physical contact details' },
]);

export function normalizePromptAssistantTarget(target, { hasVideo = false } = {}) {
    if (!hasVideo) return 'image';
    return PROMPT_ASSISTANT_TARGETS.includes(target) ? target : 'image';
}

export function buildPromptAssistantSystemPrompt({
    target = 'image',
    imageEngine = '',
    videoEngine = '',
    hasImage = false,
} = {}) {
    const scopeText = target === 'both'
        ? '同时诊断并修改「画面提示词」和「视频动态提示词」，保证两者在起始姿态、空间位置、光影与动作衔接上完全一致。'
        : target === 'video'
            ? '聚焦诊断并修改「视频动态提示词」（结合画面提示词作为首帧基准，不改动画面提示词）。'
            : '聚焦诊断并修改「画面提示词」。';

    const engineHints = [
        imageEngine && `当前生图引擎：${imageEngine}`,
        videoEngine && `当前视频引擎：${videoEngine}`,
    ].filter(Boolean).join('；');

    const outputTags = [
        '<diagnosis>2-4 句简明中文：指出原提示词里导致该问题的具体冲突词、错误写法或缺失的物理/空间/镜头逻辑。</diagnosis>',
        '<changes>2-4 条简明中文要点（每行以 - 开头）：说明删改了哪些冲突词、补上了哪些逻辑锚点。</changes>',
        ...(target === 'image' || target === 'both'
            ? ['<image_prompt>修改后的完整画面提示词（纯文本，不要包裹 Markdown 代码块）</image_prompt>']
            : []),
        ...(target === 'video' || target === 'both'
            ? ['<video_prompt>修改后的完整视频动态提示词（纯文本，不要包裹 Markdown 代码块）</video_prompt>']
            : []),
    ].join('\n');

    return [
        '你是专业 AI 图像与视频提示词诊断专家（Prompt Doctor），擅长精准定位成图/成片翻车在原提示词中的根因并做外科手术式修复。',
        `本次任务范围：${scopeText}`,
        engineHints ? `目标运行环境：${engineHints}。` : '',
        hasImage ? '用户同时附带了当前成图，请结合成图实际缺陷与原提示词交叉定位病因。' : '',
        '',
        '核心原则：',
        '1. 找真因：优先排查原提示词中的自相矛盾（如同时出现互相打架的景别/视角/光线/动作词）、缺少物理接触与空间锚点（导致悬空/穿模/左右不分）、解剖/构图约束不足、或视频词缺少动作起止顺序与镜头稳定描述。',
        '2. 最小外科修改：只改出问题的部分并补全缺失逻辑；保留原提示词未出问题的主体、服装、角色特征、氛围与镜头意图。',
        '3. 严格保格式：完全沿用原提示词的语言与语法风格（例如 `{STYLE MODULE: ...}` 分块结构、Danbooru 英文 tag 逗号列表、NovelAI/ComfyUI 权重语法、或 MiniMax H3 / Tela 的 `<Picture 1>` 多模态分段结构），绝不擅自换风格或输出解释性废话混进提示词标签里。',
        '4. 视频提示词规范：修改视频词时明确主体的起始状态→过程动作→结束落点、物理受力与镜头运镜轨迹，避免塞入无法在短片内完成的过多事件。',
        '',
        '严格按以下 XML 标签输出（不要在标签外加寒暄，不要把提示词放进 ``` 代码块）：',
        outputTags,
    ].filter(Boolean).join('\n');
}

function stripStoryboardTags(text) {
    return String(text || '')
        .replace(/<media\b[^>]*>[\s\S]*?<\/media>/gi, '')
        .replace(/<image\b[^>]*>[\s\S]*?<\/image>/gi, '')
        .replace(/<video\b[^>]*>[\s\S]*?<\/video>/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
}

export function buildPromptAssistantMessages({
    target = 'image',
    issue = '',
    imagePrompt = '',
    videoPrompt = '',
    storyExcerpt = '',
    imageEngine = '',
    videoEngine = '',
    imageDataUrl = '',
    history = [],
} = {}) {
    const cleanIssue = String(issue || '').trim();
    const cleanImg = String(imagePrompt || '').trim();
    const cleanVid = String(videoPrompt || '').trim();
    const cleanStory = stripStoryboardTags(storyExcerpt).slice(0, 800);
    const hasImage = typeof imageDataUrl === 'string' && /^data:image\/[^;,]+;base64,/i.test(imageDataUrl);

    const system = buildPromptAssistantSystemPrompt({ target, imageEngine, videoEngine, hasImage });
    const messages = [{ role: 'system', content: system }];

    const safeHistory = Array.isArray(history) ? history.slice(-6) : [];
    for (const turn of safeHistory) {
        if (!turn || !['user', 'assistant'].includes(turn.role)) continue;
        const text = String(turn.content || '').trim();
        if (text) messages.push({ role: turn.role, content: text });
    }

    const sections = [
        cleanStory && !safeHistory.length ? `【分镜剧情上下文】\n${cleanStory}` : '',
        `【当前画面提示词】\n${cleanImg || '（空）'}`,
        (target !== 'image' || cleanVid) ? `【当前视频动态提示词】\n${cleanVid || '（空）'}` : '',
        `【用户反馈的问题 / 修改需求】\n${cleanIssue}`,
    ].filter(Boolean).join('\n\n');

    if (hasImage) {
        messages.push({
            role: 'user',
            content: [
                { type: 'text', text: sections },
                { type: 'image_url', image_url: { url: imageDataUrl } },
            ],
        });
    } else {
        messages.push({ role: 'user', content: sections });
    }

    return messages;
}

function unwrapCodeFence(text) {
    const trimmed = String(text || '').trim();
    const fenced = /^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```$/.exec(trimmed);
    return fenced ? fenced[1].trim() : trimmed;
}

function extractTag(text, tagName) {
    const fullRe = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i');
    const fullMatch = fullRe.exec(text);
    if (fullMatch) return { value: unwrapCodeFence(fullMatch[1]), closed: true };
    const openRe = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*)$`, 'i');
    const openMatch = openRe.exec(text);
    if (openMatch) {
        // 截掉后面可能开始的其它已知标签，避免流式解析串段
        const partial = openMatch[1].replace(/<(?:diagnosis|changes|image_prompt|video_prompt)\b[\s\S]*$/i, '');
        return { value: unwrapCodeFence(partial), closed: false };
    }
    return { value: '', closed: false };
}

export function parsePromptAssistantReply(rawText, {
    target = 'image',
    originalImagePrompt = '',
    originalVideoPrompt = '',
} = {}) {
    const text = String(rawText || '').trim();
    const diag = extractTag(text, 'diagnosis');
    const changes = extractTag(text, 'changes');
    const img = extractTag(text, 'image_prompt');
    const vid = extractTag(text, 'video_prompt');

    const wantsImage = target === 'image' || target === 'both';
    const wantsVideo = target === 'video' || target === 'both';

    const imagePrompt = wantsImage ? img.value : '';
    const videoPrompt = wantsVideo ? vid.value : '';
    const hasStructured = Boolean(diag.value || changes.value || imagePrompt || videoPrompt);

    return {
        diagnosis: diag.value || (!hasStructured ? text : ''),
        changes: changes.value,
        imagePrompt,
        videoPrompt,
        hasImageUpdate: Boolean(wantsImage && imagePrompt),
        hasVideoUpdate: Boolean(wantsVideo && videoPrompt),
        imageChanged: Boolean(wantsImage && imagePrompt && imagePrompt !== String(originalImagePrompt || '').trim()),
        videoChanged: Boolean(wantsVideo && videoPrompt && videoPrompt !== String(originalVideoPrompt || '').trim()),
        complete: Boolean(
            (!wantsImage || img.closed) &&
            (!wantsVideo || vid.closed) &&
            (img.closed || vid.closed || diag.closed)
        ),
        rawText: text,
    };
}
