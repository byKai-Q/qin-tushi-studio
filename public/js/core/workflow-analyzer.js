/**
 * ComfyUI 工作流节点分析与参数注入器
 * 负责：
 * 1. 结合 /object_info 识别工作流中所有“文本输入框”节点（排除模型下拉框与文件名字段）
 * 2. 通过工作流有向图拓扑溯源（KSampler / CFGGuider 等），智能推断“正向提示词”与“负向提示词”
 * 3. 自动识别工作流中的分辨率节点（含 width / height 的潜空间或尺寸节点）
 * 4. 在提交生图时，将 AI 输出写入主正向框、将用户保存的文本写入剩余文本框，并按需注入分辨率与随机种子
 */

import { t } from '../i18n.js';

/** 常用 64 倍率分辨率预设 */
export const RESOLUTION_PRESETS = {
    portrait_2_3: { get label() { return t('竖图 2:3 (832 × 1216 · 13×19)', 'Portrait 2:3 (832 × 1216 · 13×19)'); }, width: 832, height: 1216, group: '竖图' },
    portrait_3_4: { get label() { return t('竖图 3:4 (768 × 1024 · 12×16)', 'Portrait 3:4 (768 × 1024 · 12×16)'); }, width: 768, height: 1024, group: '竖图' },
    portrait_9_16: { get label() { return t('竖图 9:16 (768 × 1344 · 12×21)', 'Portrait 9:16 (768 × 1344 · 12×21)'); }, width: 768, height: 1344, group: '竖图' },
    square_1024: { get label() { return t('正方形 1:1 (1024 × 1024 · 16×16)', 'Square 1:1 (1024 × 1024 · 16×16)'); }, width: 1024, height: 1024, group: '正方形' },
    square_768: { get label() { return t('正方形 1:1 (768 × 768 · 12×12)', 'Square 1:1 (768 × 768 · 12×12)'); }, width: 768, height: 768, group: '正方形' },
    square_512: { get label() { return t('正方形 1:1 (512 × 512 · 8×8 · SD1.5)', 'Square 1:1 (512 × 512 · 8×8 · SD1.5)'); }, width: 512, height: 512, group: '正方形' },
    landscape_3_2: { get label() { return t('横图 3:2 (1216 × 832 · 19×13)', 'Landscape 3:2 (1216 × 832 · 19×13)'); }, width: 1216, height: 832, group: '横图' },
    landscape_4_3: { get label() { return t('横图 4:3 (1024 × 768 · 16×12)', 'Landscape 4:3 (1024 × 768 · 16×12)'); }, width: 1024, height: 768, group: '横图' },
    landscape_16_9: { get label() { return t('横图 16:9 (1344 × 768 · 21×12)', 'Landscape 16:9 (1344 × 768 · 21×12)'); }, width: 1344, height: 768, group: '横图' },
};

/** 常用 32 倍率视频分辨率预设（严格对齐 32 倍数，适配 Wan2.1 / Wan2.2 / Hunyuan / LTX / CogVideoX 等时空 VAE 模型） */
export const VIDEO_RESOLUTION_PRESETS = {
    video_portrait_480: { get label() { return t('竖屏 480×832（15×26 · 32倍率推荐）', 'Portrait 480×832 (15×26 · recommended)'); }, width: 480, height: 832, group: '竖屏' },
    video_portrait_544: { get label() { return t('竖屏 544×960（17×30 · 高清）', 'Portrait 544×960 (17×30 · HD)'); }, width: 544, height: 960, group: '竖屏' },
    video_portrait_704: { get label() { return t('竖屏 704×1280（22×40 · 720P级）', 'Portrait 704×1280 (22×40 · 720p)'); }, width: 704, height: 1280, group: '竖屏' },
    video_square_640: { get label() { return t('方图 640×640（20×20）', 'Square 640×640 (20×20)'); }, width: 640, height: 640, group: '正方形' },
    video_landscape_480: { get label() { return t('横屏 832×480（26×15 · 32倍率推荐）', 'Landscape 832×480 (26×15 · recommended)'); }, width: 832, height: 480, group: '横屏' },
    video_landscape_544: { get label() { return t('横屏 960×544（30×17 · 高清）', 'Landscape 960×544 (30×17 · HD)'); }, width: 960, height: 544, group: '横屏' },
    video_landscape_704: { get label() { return t('横屏 1280×704（40×22 · 720P级）', 'Landscape 1280×704 (40×22 · 720p)'); }, width: 1280, height: 704, group: '横屏' },
};

/**
 * 将任意尺寸数值对齐到指定倍率（默认 32，适配视频时空潜空间模型）
 * @param {number|string} val
 * @param {number} [step=32]
 * @param {number} [fallback=480]
 * @returns {number}
 */
export function snapToMultiple(val, step = 32, fallback = 480) {
    const safeStep = Math.max(1, Math.round(Number(step) || 32));
    const num = Number(val);
    if (!Number.isFinite(num) || num <= 0) return fallback;
    const minVal = Math.max(safeStep, 64);
    const snapped = Math.round(num / safeStep) * safeStep;
    return Math.min(4096, Math.max(minVal, snapped));
}

/**
 * 按首帧原图宽高和目标倍率计算视频分辨率，并对齐到 32 的整数倍，天然保持原图宽高比
 * @param {number} sourceWidth
 * @param {number} sourceHeight
 * @param {object} [options={}]
 * @param {number} [options.scale=0.5]
 * @param {boolean} [options.align32=true]
 * @param {boolean} [options.align16]
 * @param {number} [options.alignStep=32]
 * @param {number} [options.fallbackWidth=480]
 * @param {number} [options.fallbackHeight=832]
 * @returns {{ width: number, height: number, scale: number, sourceWidth: number, sourceHeight: number }}
 */
export function computeScaledVideoSize(sourceWidth, sourceHeight, options = {}) {
    const rawScale = Number(options.scale);
    const safeScale = Number.isFinite(rawScale) && rawScale > 0
        ? Math.min(4.0, Math.max(0.1, rawScale))
        : 0.5;
    const step = Math.max(1, Math.round(Number(options.alignStep) || 32));
    const shouldAlign =
        options.align32 !== undefined
            ? options.align32 !== false
            : options.align16 !== undefined
              ? options.align16 !== false
              : true;
    const fallbackW = Number(options.fallbackWidth) || 480;
    const fallbackH = Number(options.fallbackHeight) || 832;

    const srcW = Number(sourceWidth);
    const srcH = Number(sourceHeight);
    if (!Number.isFinite(srcW) || srcW <= 0 || !Number.isFinite(srcH) || srcH <= 0) {
        return {
            width: shouldAlign ? snapToMultiple(fallbackW, step, 480) : fallbackW,
            height: shouldAlign ? snapToMultiple(fallbackH, step, 832) : fallbackH,
            scale: safeScale,
            sourceWidth: 0,
            sourceHeight: 0,
        };
    }

    const rawW = srcW * safeScale;
    const rawH = srcH * safeScale;
    const width = shouldAlign
        ? snapToMultiple(rawW, step, fallbackW)
        : Math.min(4096, Math.max(64, Math.round(rawW)));
    const height = shouldAlign
        ? snapToMultiple(rawH, step, fallbackH)
        : Math.min(4096, Math.max(64, Math.round(rawH)));

    return {
        width,
        height,
        scale: safeScale,
        sourceWidth: Math.round(srcW),
        sourceHeight: Math.round(srcH),
    };
}

/**
 * 将任意尺寸数值对齐到 64 的整数倍（最低 64，最高 4096）
 * @param {number|string} val
 * @param {number} [fallback=1024]
 * @returns {number}
 */
export function snapToMultipleOf64(val, fallback = 1024) {
    return snapToMultiple(val, 64, fallback);
}

const EXCLUDED_STRING_KEYS = new Set([
    'filename_prefix',
    'file_path',
    'output_path',
    'save_path',
    'folder_path',
    'ckpt_name',
    'vae_name',
    'lora_name',
    'model_name',
    'clip_name',
    'clip_name1',
    'clip_name2',
    'unet_name',
    'control_net_name',
    'upscale_model',
    'sampler_name',
    'scheduler',
    'image',
    'mask',
    'delimiter',
    'weight_dtype',
    'device',
    'character_boxes',
    'bboxes',
    'boxes',
    'editor_state',
    'last_incoming',
    'layout_json',
    'edit_format',
]);

const EXCLUDED_STRING_KEY_PATTERN = /(_boxes|_bboxes|_coords|_state|_json)$/i;

const KNOWN_TEXT_KEYS = new Set([
    'text',
    'text_g',
    'text_l',
    'clip_l',
    'clip_g',
    't5xxl',
    'positive',
    'negative',
    'prompt',
    'string',
    'value',
    'wildcards_text',
    'populated_text',
    'text_positive',
    'text_negative',
]);

const KNOWN_TEXT_NODE_PATTERNS = [
    /CLIPTextEncode/i,
    /Text/i,
    /Prompt/i,
    /String/i,
    /Wildcard/i,
    /ShowText/i,
    /easy\s*(positive|negative|prompt)/i,
];

const NEGATIVE_HINTS = /(negative|neg\b|负向|负面|反向|消极)/i;
const POSITIVE_HINTS = /(positive|pos\b|正向|正面|积极|主提示)/i;

/**
 * 从 slotId 解析出 nodeId 与 inputKey（如 "6.text" -> { nodeId: "6", inputKey: "text" }）
 * @param {string} slotId
 * @returns {{ nodeId: string, inputKey: string } | null}
 */
export function parseSlotId(slotId) {
    if (typeof slotId !== 'string' || !slotId.includes('.')) return null;
    const dotIdx = slotId.indexOf('.');
    const nodeId = slotId.slice(0, dotIdx);
    const inputKey = slotId.slice(dotIdx + 1);
    if (!nodeId || !inputKey) return null;
    return { nodeId, inputKey };
}

/**
 * 向上游 BFS 追踪某个输入端点的所有祖先节点 ID
 * @param {Record<string, any>} apiPrompt
 * @param {Array<string|number>} startRef 形如 ["6", 0]
 * @returns {Set<string>}
 */
function traceUpstreamNodes(apiPrompt, startRef) {
    const visited = new Set();
    if (!Array.isArray(startRef) || startRef.length === 0) return visited;

    const queue = [String(startRef[0])];
    while (queue.length > 0) {
        const curId = queue.shift();
        if (visited.has(curId)) continue;
        visited.add(curId);

        const node = apiPrompt[curId];
        if (!node || !node.inputs) continue;

        for (const val of Object.values(node.inputs)) {
            if (Array.isArray(val) && val.length >= 1 && (typeof val[0] === 'string' || typeof val[0] === 'number')) {
                const upstreamId = String(val[0]);
                if (!visited.has(upstreamId)) {
                    queue.push(upstreamId);
                }
            }
        }
    }

    return visited;
}

/**
 * 通过工作流拓扑追踪所有直接或间接流入 positive / negative 端口的节点
 * @param {Record<string, any>} apiPrompt
 * @returns {{ positiveChain: Set<string>, negativeChain: Set<string> }}
 */
function buildConditioningChains(apiPrompt, objectInfo = {}) {
    const positiveChain = new Set();
    const negativeChain = new Set();
    const slotFlowMap = new Map();

    const addFlowTag = (nodeId, tag) => {
        if (!slotFlowMap.has(nodeId)) slotFlowMap.set(nodeId, new Set());
        slotFlowMap.get(nodeId).add(tag);
    };

    for (const [consumerId, node] of Object.entries(apiPrompt)) {
        if (!node || !node.inputs) continue;
        const cType = node.class_type || '';
        const cTitle = node._meta?.title || objectInfo?.[cType]?.display_name || cType || '采样器';

        if (Array.isArray(node.inputs.positive)) {
            for (const id of traceUpstreamNodes(apiPrompt, node.inputs.positive)) {
                positiveChain.add(id);
                addFlowTag(id, `${cTitle} #${consumerId} 正向`);
            }
        }
        if (Array.isArray(node.inputs.negative)) {
            for (const id of traceUpstreamNodes(apiPrompt, node.inputs.negative)) {
                negativeChain.add(id);
                addFlowTag(id, `${cTitle} #${consumerId} 负向`);
            }
        }
    }

    return { positiveChain, negativeChain, slotFlowMap };
}

/**
 * 判断某个节点的某输入字段是否为有效的“可编辑文本框”
 * @param {string} classType
 * @param {string} inputKey
 * @param {any} inputVal
 * @param {object|null} nodeDef 来自 /object_info 的节点定义
 * @returns {{ isTextBox: boolean, multiline: boolean }}
 */
function classifyTextInput(classType, inputKey, inputVal, nodeDef) {
    // 已连线输入（["6", 0]）不是可编辑文本框
    if (Array.isArray(inputVal) || typeof inputVal !== 'string') {
        return { isTextBox: false, multiline: false };
    }

    if (EXCLUDED_STRING_KEYS.has(inputKey) || EXCLUDED_STRING_KEY_PATTERN.test(inputKey)) {
        return { isTextBox: false, multiline: false };
    }

    const spec = nodeDef?.input?.required?.[inputKey] || nodeDef?.input?.optional?.[inputKey];
    if (Array.isArray(spec)) {
        const [typeOrChoices, options] = spec;
        // 下拉选择框（COMBO 或选项数组）绝不当作文本框
        if (Array.isArray(typeOrChoices) || typeOrChoices === 'COMBO') {
            return { isTextBox: false, multiline: false };
        }
        if (typeOrChoices !== 'STRING') {
            return { isTextBox: false, multiline: false };
        }
        const multiline = Boolean(options && typeof options === 'object' && options.multiline);
        if (multiline || KNOWN_TEXT_KEYS.has(inputKey)) {
            return { isTextBox: true, multiline };
        }
        // 对于未知单行 STRING，只在节点明确属于文本/提示词节点时纳入
        const isTextNode = KNOWN_TEXT_NODE_PATTERNS.some(re => re.test(classType));
        return { isTextBox: isTextNode, multiline };
    }

    // 离线无 /object_info 时的启发式兜底
    if (KNOWN_TEXT_KEYS.has(inputKey)) {
        return { isTextBox: true, multiline: true };
    }
    const isTextNode = KNOWN_TEXT_NODE_PATTERNS.some(re => re.test(classType));
    return { isTextBox: isTextNode && !inputKey.endsWith('_name'), multiline: isTextNode };
}

/**
 * 分析 API 工作流中的所有文本框与正/负向推荐归属
 * @param {Record<string, any>} apiPrompt
 * @param {Record<string, any>} [objectInfo={}]
 * @returns {{
 *   textSlots: Array<{
 *     slotId: string,
 *     nodeId: string,
 *     classType: string,
 *     nodeTitle: string,
 *     inputKey: string,
 *     defaultValue: string,
 *     multiline: boolean,
 *     roleHint: 'positive' | 'negative' | 'other',
 *     roleLabel: string,
 *     score: number,
 *   }>,
 *   recommendedPositiveSlotId: string | null,
 *   seedTargets: Array<{ nodeId: string, inputKey: string, classType: string, currentValue: number }>
 * }}
 */
export function analyzeWorkflow(apiPrompt, objectInfo = {}) {
    if (!apiPrompt || typeof apiPrompt !== 'object') {
        return { textSlots: [], recommendedPositiveSlotId: null, seedTargets: [], sizeTargets: [] };
    }

    const { positiveChain, negativeChain, slotFlowMap } = buildConditioningChains(apiPrompt, objectInfo);
    const textSlots = [];
    const seedTargets = [];
    const sizeTargets = [];

    for (const [nodeId, node] of Object.entries(apiPrompt)) {
        if (!node || typeof node !== 'object' || !node.inputs) continue;

        const classType = node.class_type || 'Unknown';
        const nodeDef = objectInfo?.[classType] || null;
        const nodeTitle = node._meta?.title || nodeDef?.display_name || classType;

        // 识别分辨率节点（如 EmptyLatentImage / EmptySD3LatentImage / EmptyFlux2LatentImage 等）
        if (
            typeof node.inputs.width === 'number' &&
            typeof node.inputs.height === 'number' &&
            node.inputs.width >= 64 &&
            node.inputs.height >= 64
        ) {
            sizeTargets.push({
                nodeId: String(nodeId),
                classType,
                nodeTitle,
                defaultWidth: node.inputs.width,
                defaultHeight: node.inputs.height,
            });
        }

        for (const [inputKey, inputVal] of Object.entries(node.inputs)) {
            // 顺便记录可随机化的种子字段
            if ((inputKey === 'seed' || inputKey === 'noise_seed') && typeof inputVal === 'number') {
                seedTargets.push({
                    nodeId: String(nodeId),
                    inputKey,
                    classType,
                    currentValue: inputVal,
                });
            }

            const { isTextBox, multiline } = classifyTextInput(classType, inputKey, inputVal, nodeDef);
            if (!isTextBox) continue;

            const inPosChain = positiveChain.has(String(nodeId));
            const inNegChain = negativeChain.has(String(nodeId));
            const combinedLabel = `${nodeTitle} ${classType} ${inputKey}`;

            let roleHint = 'other';
            let score = 0;

            if (NEGATIVE_HINTS.test(combinedLabel)) {
                roleHint = 'negative';
                score -= 50;
            } else if (inNegChain && !inPosChain) {
                roleHint = 'negative';
                score -= 40;
            } else if (inPosChain && !inNegChain) {
                roleHint = 'positive';
                score += 60;
            }

            if (POSITIVE_HINTS.test(combinedLabel)) {
                if (roleHint === 'other') roleHint = 'positive';
                score += 30;
            }

            // Flux / SDXL / MOSS 场景：优先推荐主提示词框（如 t5xxl / text_g / text / prompt）
            if (inputKey === 't5xxl' || inputKey === 'text' || inputKey === 'text_g' || inputKey === 'positive' || inputKey === 'prompt') {
                score += 15;
            }
            if (/(主提示|主正面|main\s*prompt|layout\s*prompt)/i.test(combinedLabel)) {
                score += 20;
            }
            if (/(副正面|副提示|细节质感|精修|secondary)/i.test(combinedLabel)) {
                score -= 20;
            }
            if (multiline) score += 10;

            const roleLabel =
                roleHint === 'positive'
                    ? '疑似正向提示词'
                    : roleHint === 'negative'
                        ? '疑似负向提示词'
                        : '其他文本框';

            const flowTags = slotFlowMap.get(String(nodeId));
            const flowTarget = flowTags && flowTags.size > 0 ? Array.from(flowTags).slice(0, 2).join(' / ') : '';

            textSlots.push({
                slotId: `${nodeId}.${inputKey}`,
                nodeId: String(nodeId),
                classType,
                nodeTitle,
                inputKey,
                defaultValue: inputVal,
                multiline,
                roleHint,
                roleLabel,
                flowTarget,
                score,
            });
        }
    }

    // 排序：正向候选优先，其次负向，其次其他，最后按节点数字 ID 排
    textSlots.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return Number(a.nodeId) - Number(b.nodeId);
    });

    const recommendedPositiveSlotId = textSlots.length > 0 ? textSlots[0].slotId : null;

    return {
        textSlots,
        recommendedPositiveSlotId,
        seedTargets,
        sizeTargets,
    };
}

/**
 * 常用节点参数的直观中文说明映射
 */
const PARAM_LABELS_ZH = {
    ckpt_name: '主模型 (Checkpoint)',
    unet_name: '扩散主模型 (UNET)',
    diffusion_name: '扩散主模型',
    model_name: '模型文件',
    weight_dtype: '模型精度 (Dtype)',
    vae_name: 'VAE 解码器',
    clip_name: 'CLIP 文本编码器',
    clip_name1: 'CLIP 编码器 1',
    clip_name2: 'CLIP 编码器 2',
    clip_name3: 'CLIP 编码器 3',
    clip_name4: 'CLIP 编码器 4',
    type: '编码器架构类型',
    device: '运行设备',
    lora_name: 'LoRA 模型',
    strength_model: 'LoRA 模型权重',
    strength_clip: 'LoRA CLIP 权重',
    sampler_name: '采样器 (Sampler)',
    scheduler: '调度器 (Scheduler)',
    steps: '采样步数 (Steps)',
    cfg: 'CFG 引导强度',
    guidance: 'Flux Guidance 引导',
    denoise: '去噪幅度 (Denoise)',
    shift: '采样偏移 (Shift)',
    seed: '随机种子 (Seed)',
    noise_seed: '噪声种子 (Noise Seed)',
    start_at_step: '起始步数',
    end_at_step: '结束步数',
    add_noise: '添加噪声',
    return_with_leftover_noise: '保留余噪',
    stop_at_clip_layer: 'CLIP 终止层 (Clip Skip)',
    batch_size: '单批出图数量 (Batch)',
    filename_prefix: '输出文件名前缀',
};

const SAMPLER_NODE_RE = /sampler|guider|scheduler|guidance|modelsampling/i;
const SAMPLER_KEYS = new Set([
    'sampler_name',
    'scheduler',
    'steps',
    'cfg',
    'guidance',
    'denoise',
    'shift',
    'start_at_step',
    'end_at_step',
    'add_noise',
    'return_with_leftover_noise',
    'seed',
    'noise_seed',
]);

const MODEL_NODE_RE = /checkpoint|unet|diffusion.*loader|dit.*loader/i;
const MODEL_KEYS = new Set(['ckpt_name', 'unet_name', 'diffusion_name', 'weight_dtype']);

const CLIP_VAE_NODE_RE = /clip|vae|textencoder/i;
const CLIP_VAE_KEYS = new Set(['vae_name', 'clip_name', 'clip_name1', 'clip_name2', 'clip_name3', 'clip_name4', 'type', 'device']);

const LORA_NODE_RE = /lora/i;
const LORA_KEYS = new Set(['lora_name', 'strength_model', 'strength_clip', 'stop_at_clip_layer', 'upscale_model']);

/**
 * 仅提取当前工作流实际使用到的节点 /object_info 定义，避免设置文件膨胀
 * @param {Record<string, any>} apiPrompt
 * @param {Record<string, any>} [objectInfo={}]
 * @returns {Record<string, any>}
 */
export function pickWorkflowNodeSchemas(apiPrompt, objectInfo = {}) {
    if (!apiPrompt || typeof apiPrompt !== 'object' || !objectInfo || typeof objectInfo !== 'object') {
        return {};
    }
    const picked = {};
    for (const node of Object.values(apiPrompt)) {
        const classType = node?.class_type;
        if (!classType || picked[classType] || !objectInfo[classType]) continue;
        const def = objectInfo[classType];
        picked[classType] = {
            display_name: def.display_name || classType,
            category: def.category || '',
            ...(typeof def.output_node === 'boolean' ? { output_node: def.output_node } : {}),
            input: {
                required: def.input?.required || {},
                optional: def.input?.optional || {},
            },
        };
    }
    return picked;
}

/**
 * 解析单个 /object_info 输入规格，统一兼容传统数组下拉与 ComfyUI v0.3+ COMBO 格式
 */
function parseInputSpec(spec, fallbackValue) {
    if (Array.isArray(spec) && spec.length > 0) {
        const [typeOrChoices, opts] = spec;
        const options = opts && typeof opts === 'object' ? opts : {};
        if (Array.isArray(typeOrChoices)) {
            return {
                widgetType: 'combo',
                choices: typeOrChoices.map(v => String(v)),
                min: null,
                max: null,
                step: null,
            };
        }
        if (typeOrChoices === 'COMBO') {
            const list = Array.isArray(options.options) ? options.options : [];
            return {
                widgetType: 'combo',
                choices: list.map(v => String(v)),
                min: null,
                max: null,
                step: null,
            };
        }
        if (typeOrChoices === 'COMFY_DYNAMICCOMBO_V3') {
            const list = Array.isArray(options.options) ? options.options : [];
            return {
                widgetType: 'combo',
                choices: list.map(v => String(v && typeof v === 'object' ? (v.key ?? '') : v)).filter(Boolean),
                min: null,
                max: null,
                step: null,
            };
        }
        if (typeOrChoices === 'INT' || typeOrChoices === 'FLOAT') {
            return {
                widgetType: typeOrChoices === 'INT' ? 'int' : 'float',
                choices: null,
                min: typeof options.min === 'number' ? options.min : null,
                max: typeof options.max === 'number' ? options.max : null,
                step: typeof options.step === 'number' ? options.step : typeOrChoices === 'INT' ? 1 : 0.05,
            };
        }
        if (typeOrChoices === 'BOOLEAN') {
            return { widgetType: 'boolean', choices: null, min: null, max: null, step: null };
        }
        if (typeOrChoices === 'STRING') {
            return { widgetType: 'string', choices: null, min: null, max: null, step: null };
        }
    }

    if (typeof fallbackValue === 'boolean') {
        return { widgetType: 'boolean', choices: null, min: null, max: null, step: null };
    }
    if (typeof fallbackValue === 'number') {
        return {
            widgetType: Number.isInteger(fallbackValue) ? 'int' : 'float',
            choices: null,
            min: null,
            max: null,
            step: Number.isInteger(fallbackValue) ? 1 : 0.05,
        };
    }
    return { widgetType: 'string', choices: null, min: null, max: null, step: null };
}

/**
 * 从当前工作流与 /object_info 中提取“K采样/模型/编码器/VAE/LoRA/其他参数”分组及可视化拓扑链路
 * @param {Record<string, any>} apiPrompt
 * @param {Record<string, any>} [objectInfo={}]
 * @param {Iterable<string>} [textSlotIds=[]]
 * @returns {{
 *   params: Array<object>,
 *   groups: { sampler: Array<object>, model: Array<object>, clip_vae: Array<object>, lora_other: Array<object>, advanced: Array<object> },
 *   pipelineStages: Array<{ stage: string, title: string, nodes: Array<{ nodeId: string, nodeTitle: string, classType: string, highlights: string[] }> }>
 * }}
 */
export function extractParamSpecsAndPipeline(apiPrompt, objectInfo = {}, textSlotIds = []) {
    const empty = {
        params: [],
        groups: { sampler: [], model: [], clip_vae: [], lora_other: [], advanced: [] },
        pipelineStages: [],
    };
    if (!apiPrompt || typeof apiPrompt !== 'object') return empty;

    const textSlotSet = new Set(textSlotIds);
    const params = [];
    const groups = { sampler: [], model: [], clip_vae: [], lora_other: [], advanced: [] };

    const stageBuckets = {
        loader: [],
        conditioning: [],
        latent: [],
        sampler: [],
        output: [],
    };

    for (const [nodeId, node] of Object.entries(apiPrompt)) {
        if (!node || typeof node !== 'object' || !node.inputs) continue;
        const classType = node.class_type || 'Unknown';
        const nodeDef = objectInfo?.[classType] || null;
        const nodeTitle = node._meta?.title || nodeDef?.display_name || classType;

        // 归类可视化链路阶段
        const lowerType = `${classType} ${nodeTitle}`.toLowerCase();
        const highlights = [];
        if (/checkpoint|unet|diffusion.*loader|clip.*loader|vaeloader|lora/.test(lowerType)) {
            if (node.inputs.ckpt_name) highlights.push(String(node.inputs.ckpt_name).split(/[\\/]/).pop());
            if (node.inputs.unet_name) highlights.push(String(node.inputs.unet_name).split(/[\\/]/).pop());
            if (node.inputs.vae_name) highlights.push(`VAE:${String(node.inputs.vae_name).split(/[\\/]/).pop()}`);
            if (node.inputs.clip_name1 || node.inputs.clip_name) {
                highlights.push(String(node.inputs.clip_name1 || node.inputs.clip_name).split(/[\\/]/).pop());
            }
            if (node.inputs.lora_name) highlights.push(`LoRA:${String(node.inputs.lora_name).split(/[\\/]/).pop()}`);
            stageBuckets.loader.push({ nodeId: String(nodeId), nodeTitle, classType, highlights });
        } else if (/cliptextencode|prompt|conditioning|fluxguidance/.test(lowerType)) {
            if (typeof node.inputs.guidance === 'number') highlights.push(`guidance=${node.inputs.guidance}`);
            stageBuckets.conditioning.push({ nodeId: String(nodeId), nodeTitle, classType, highlights });
        } else if (/emptylatent|emptysd3|emptyflux|latentimage/.test(lowerType)) {
            if (typeof node.inputs.width === 'number' && typeof node.inputs.height === 'number') {
                highlights.push(`${node.inputs.width}×${node.inputs.height}`);
            }
            stageBuckets.latent.push({ nodeId: String(nodeId), nodeTitle, classType, highlights });
        } else if (/sampler|guider|scheduler/.test(lowerType)) {
            if (node.inputs.sampler_name) highlights.push(String(node.inputs.sampler_name));
            if (node.inputs.scheduler) highlights.push(String(node.inputs.scheduler));
            if (typeof node.inputs.steps === 'number') highlights.push(`${node.inputs.steps}步`);
            if (typeof node.inputs.cfg === 'number') highlights.push(`CFG ${node.inputs.cfg}`);
            stageBuckets.sampler.push({ nodeId: String(nodeId), nodeTitle, classType, highlights });
        } else if (/vaedecode|saveimage|previewimage|upscale/.test(lowerType)) {
            stageBuckets.output.push({ nodeId: String(nodeId), nodeTitle, classType, highlights });
        }

        for (const [inputKey, inputVal] of Object.entries(node.inputs)) {
            // 跳过连线端口，只保留可直接调整的标量/下拉参数
            if (Array.isArray(inputVal)) continue;
            if (inputVal !== null && typeof inputVal === 'object') continue;

            const slotId = `${nodeId}.${inputKey}`;
            if (textSlotSet.has(slotId)) continue;

            const spec = nodeDef?.input?.required?.[inputKey] || nodeDef?.input?.optional?.[inputKey];
            const parsed = parseInputSpec(spec, inputVal);

            // 忽略未归属已知参数的多余文本字段（例如已由文本框编辑器管理的提示词）
            const isExplicitText = classifyTextInput(classType, inputKey, inputVal, nodeDef).isTextBox;
            if (isExplicitText) continue;

            let category = 'advanced';
            if (SAMPLER_KEYS.has(inputKey) || (SAMPLER_NODE_RE.test(classType) && parsed.widgetType !== 'string')) {
                category = 'sampler';
            } else if (MODEL_KEYS.has(inputKey) || (MODEL_NODE_RE.test(classType) && inputKey.includes('name'))) {
                category = 'model';
            } else if (CLIP_VAE_KEYS.has(inputKey) || (CLIP_VAE_NODE_RE.test(classType) && parsed.widgetType === 'combo')) {
                category = 'clip_vae';
            } else if (LORA_KEYS.has(inputKey) || LORA_NODE_RE.test(classType)) {
                category = 'lora_other';
            }

            // 分辨率 width/height 由尺寸面板统一管理，除非在特殊节点中才放进 advanced
            if ((inputKey === 'width' || inputKey === 'height') && typeof inputVal === 'number' && inputVal >= 64) {
                category = 'advanced';
            }

            const item = {
                slotId,
                nodeId: String(nodeId),
                classType,
                nodeTitle,
                inputKey,
                category,
                labelZh: PARAM_LABELS_ZH[inputKey] || inputKey,
                widgetType: parsed.widgetType,
                choices: parsed.choices,
                min: parsed.min,
                max: parsed.max,
                step: parsed.step,
                defaultValue: inputVal,
            };

            params.push(item);
            groups[category].push(item);
        }
    }

    const sortByNode = (a, b) => Number(a.nodeId) - Number(b.nodeId);
    for (const arr of Object.values(groups)) {
        arr.sort(sortByNode);
    }

    const stageMeta = [
        ['loader', '1. 模型与编码器加载'],
        ['conditioning', '2. 提示词与条件编码'],
        ['latent', '3. 潜空间画布'],
        ['sampler', '4. K 采样推理'],
        ['output', '5. VAE 解码与出图'],
    ];
    const pipelineStages = stageMeta
        .filter(([k]) => stageBuckets[k].length > 0)
        .map(([stage, title]) => ({
            stage,
            title,
            nodes: stageBuckets[stage].sort((a, b) => Number(a.nodeId) - Number(b.nodeId)),
        }));

    return { params, groups, pipelineStages };
}

/**
 * 为工作流生成稳定的记忆键（不受 runtime 运行编号 #0 / #1 变化影响）
 * @param {object} options
 * @param {string} [options.sourceKey]
 * @param {string} [options.workflowSourceLabel]
 * @param {Record<string, any>} [options.apiPrompt]
 * @returns {string}
 */
export function computeWorkflowKey({ sourceKey = '', workflowSourceLabel = '', apiPrompt = null } = {}) {
    if (typeof sourceKey === 'string' && sourceKey.startsWith('saved:') && sourceKey.length > 6) {
        return sourceKey;
    }
    const sigParts = [];
    if (apiPrompt && typeof apiPrompt === 'object') {
        const ids = Object.keys(apiPrompt).sort((a, b) => Number(a) - Number(b));
        for (const id of ids) {
            sigParts.push(`${id}:${apiPrompt[id]?.class_type || ''}`);
        }
    }
    const sig = sigParts.join('|');
    let hash = 0x811c9dc5;
    for (let i = 0; i < sig.length; i++) {
        hash ^= sig.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    const prefix = sourceKey === 'runtime' ? 'runtime' : sourceKey || 'workflow';
    if (sigParts.length > 0) {
        return `${prefix}:${(hash >>> 0).toString(16)}`;
    }
    return `${prefix}:${String(workflowSourceLabel || 'default').replace(/#\d+/g, '#')}`;
}

/**
 * 切换工作流时智能保留与恢复用户编写的文本框内容（不再因为切工作流清空手写提示词）
 */
export function resolveTextValuesOnWorkflowSwitch({
    analysis,
    prevWorkflowKey = '',
    nextWorkflowKey = '',
    prevTextSlotsMeta = [],
    prevCustomTextValues = {},
    workflowMemory = {},
} = {}) {
    const nextSlots = Array.isArray(analysis?.textSlots) ? analysis.textSlots : [];
    const savedMemory = workflowMemory?.[nextWorkflowKey] || null;
    const savedCustom = savedMemory?.customTextValues || {};

    // 检测前一个工作流中“用户手动改写过的负向/其他提示词”，以便首次切换到全新工作流时智能沿用
    const prevEditedNegatives = [];
    for (const oldSlot of prevTextSlotsMeta || []) {
        if (!oldSlot?.slotId) continue;
        const val = prevCustomTextValues?.[oldSlot.slotId];
        if (typeof val === 'string' && val.trim() && val !== (oldSlot.defaultValue || '')) {
            if (oldSlot.roleHint === 'negative') {
                prevEditedNegatives.push(val);
            }
        }
    }

    const nextCustomValues = {};
    let negIdx = 0;
    for (const slot of nextSlots) {
        if (nextWorkflowKey && prevWorkflowKey && nextWorkflowKey === prevWorkflowKey && slot.slotId in (prevCustomTextValues || {})) {
            nextCustomValues[slot.slotId] = prevCustomTextValues[slot.slotId];
        } else if (slot.slotId in savedCustom) {
            nextCustomValues[slot.slotId] = savedCustom[slot.slotId];
        } else if (slot.roleHint === 'negative') {
            if (!savedMemory && negIdx < prevEditedNegatives.length) {
                nextCustomValues[slot.slotId] = prevEditedNegatives[negIdx];
            } else {
                nextCustomValues[slot.slotId] = slot.defaultValue || '';
            }
            negIdx += 1;
        } else {
            nextCustomValues[slot.slotId] = slot.defaultValue || '';
        }
    }

    const prevPosSlotId = savedMemory?.positiveSlotId || '';
    const validPosFromMemory = nextSlots.find(s => s.slotId === prevPosSlotId && s.roleHint !== 'negative');
    const recommendedPositiveSlotId = validPosFromMemory
        ? validPosFromMemory.slotId
        : analysis?.recommendedPositiveSlotId || '';

    const nextParamOverrides = { ...(savedMemory?.paramOverrides || {}) };

    return {
        customTextValues: nextCustomValues,
        positiveSlotId: recommendedPositiveSlotId,
        paramOverrides: nextParamOverrides,
    };
}

/**
 * 根据 /object_info 节点 Schema 自动补齐已有工作流中缺失的 required 默认输入
 * （例如旧版导入缓存的 CreateBoundingBoxes 缺失 editor_state: [] 时，无需重新导入也能原地自愈）
 * @param {Record<string, any>} apiPrompt
 * @param {Record<string, any>} [nodeSchemas={}]
 * @returns {string[]} 被补齐的 slotId 列表
 */
export function healMissingRequiredDefaults(apiPrompt, nodeSchemas = {}) {
    const healed = [];
    if (!apiPrompt || typeof apiPrompt !== 'object' || !nodeSchemas || typeof nodeSchemas !== 'object') {
        return healed;
    }

    const resolveDynamicOpt = (paramSpec, selectedVal) => {
        if (!Array.isArray(paramSpec) || paramSpec[0] !== 'COMFY_DYNAMICCOMBO_V3') return null;
        const opts = Array.isArray(paramSpec[1]?.options) ? paramSpec[1].options : [];
        if (opts.length === 0) return null;
        if (selectedVal !== undefined && selectedVal !== null && selectedVal !== '') {
            const hit = opts.find(o => o && typeof o === 'object' && String(o.key) === String(selectedVal));
            if (hit) return hit;
        }
        return opts.find(o => o && typeof o === 'object') || null;
    };

    const healRequiredMap = (nodeId, nodeInputs, reqDefs, optDefs = null, prefix = '') => {
        if (reqDefs && typeof reqDefs === 'object') {
            for (const [paramName, paramSpec] of Object.entries(reqDefs)) {
                const fullName = prefix ? `${prefix}${paramName}` : paramName;
                if (!Array.isArray(paramSpec) || paramSpec.length === 0) continue;
                const [typeOrChoices, opts] = paramSpec;

                if (!(fullName in nodeInputs)) {
                    if (opts && typeof opts === 'object' && 'default' in opts) {
                        const defVal = opts.default;
                        nodeInputs[fullName] = defVal && typeof defVal === 'object' ? JSON.parse(JSON.stringify(defVal)) : defVal;
                        healed.push(`${nodeId}.${fullName}`);
                    } else if (typeOrChoices === 'BOUNDING_BOXES' || typeOrChoices === 'ARRAY') {
                        nodeInputs[fullName] = [];
                        healed.push(`${nodeId}.${fullName}`);
                    } else if (typeOrChoices === 'COMFY_DYNAMICCOMBO_V3') {
                        const firstOpt = resolveDynamicOpt(paramSpec, null);
                        if (firstOpt && 'key' in firstOpt) {
                            nodeInputs[fullName] = firstOpt.key;
                            healed.push(`${nodeId}.${fullName}`);
                        }
                    } else if (Array.isArray(typeOrChoices) && typeOrChoices.length > 0) {
                        nodeInputs[fullName] = typeOrChoices[0];
                        healed.push(`${nodeId}.${fullName}`);
                    } else if (typeOrChoices === 'COMBO' && Array.isArray(opts?.options) && opts.options.length > 0) {
                        nodeInputs[fullName] = opts.options[0];
                        healed.push(`${nodeId}.${fullName}`);
                    }
                }

                if (typeOrChoices === 'COMFY_DYNAMICCOMBO_V3' && fullName in nodeInputs) {
                    const matchedOpt = resolveDynamicOpt(paramSpec, nodeInputs[fullName]);
                    if (matchedOpt?.inputs) {
                        healRequiredMap(nodeId, nodeInputs, matchedOpt.inputs.required, matchedOpt.inputs.optional, `${fullName}.`);
                    }
                }
            }
        }
        if (optDefs && typeof optDefs === 'object') {
            for (const [paramName, paramSpec] of Object.entries(optDefs)) {
                const fullName = prefix ? `${prefix}${paramName}` : paramName;
                if (Array.isArray(paramSpec) && paramSpec[0] === 'COMFY_DYNAMICCOMBO_V3' && fullName in nodeInputs) {
                    const matchedOpt = resolveDynamicOpt(paramSpec, nodeInputs[fullName]);
                    if (matchedOpt?.inputs) {
                        healRequiredMap(nodeId, nodeInputs, matchedOpt.inputs.required, matchedOpt.inputs.optional, `${fullName}.`);
                    }
                }
            }
        }
    };

    for (const [nodeId, node] of Object.entries(apiPrompt)) {
        if (!node || typeof node !== 'object' || !node.inputs || typeof node.inputs !== 'object') continue;
        const schema = nodeSchemas?.[node.class_type];
        if (!schema?.input) continue;
        healRequiredMap(nodeId, node.inputs, schema.input.required, schema.input.optional, '');
    }

    return healed;
}

/**
 * 判断 API 输入值是否为合法连线引用 [node_id, slot_index]
 * @param {any} val
 * @param {Record<string, any>} prompt
 * @returns {boolean}
 */
function isApiLinkRef(val, prompt) {
    return (
        Array.isArray(val) &&
        val.length === 2 &&
        (typeof val[0] === 'string' || typeof val[0] === 'number') &&
        Number.isInteger(val[1]) &&
        String(val[0]) in prompt
    );
}

/**
 * ComfyUI 后端把 inputs 里所有数组都当作连线 [node_id, slot_index]。
 * 官方前端在提交时会把数组类型的控件值（如 CreateBoundingBoxes.editor_state = []）包装成 { "__value__": [...] }。
 * 这里对齐官方行为：非连线的数组值统一包装，避免 "Bad linked input" 校验失败。
 * @param {Record<string, any>} prompt
 * @returns {string[]} 被包装的 slotId 列表
 */
export function wrapArrayWidgetValues(prompt) {
    const wrapped = [];
    if (!prompt || typeof prompt !== 'object') return wrapped;
    for (const [nodeId, node] of Object.entries(prompt)) {
        if (!node?.inputs || typeof node.inputs !== 'object') continue;
        for (const [key, val] of Object.entries(node.inputs)) {
            if (Array.isArray(val) && !isApiLinkRef(val, prompt)) {
                node.inputs[key] = { __value__: val };
                wrapped.push(`${nodeId}.${key}`);
            }
        }
    }
    return wrapped;
}

/**
 * 生成本次实际提交给 ComfyUI /prompt 的可执行工作流副本
 * @param {Record<string, any>} baseApiPrompt 工作流模板
 * @param {object} options
 * @param {string} options.positiveSlotId 由 AI 输出填充的主正向槽位（如 "6.text"）
 * @param {string} options.positivePrompt 拼接词缀后的最终正向提示词
 * @param {string[]} [options.extraPositiveSlotIds=[]] 可选：额外同步写入正向提示词的槽位
 * @param {Record<string, string>} [options.customTextValues={}] 用户对剩余文本框编写并保存的内容
 * @param {Record<string, any>} [options.paramOverrides={}] 用户在“参数与模型”页修改的非文本节点参数
 * @param {Record<string, any>} [options.nodeSchemas={}] 可选：节点 /object_info Schema，用于自动补全缺失的必填默认值
 * @param {boolean} [options.randomizeSeed=true] 是否随机化工作流种子
 * @param {number|null} [options.fixedSeed=null] 测试或固定指定种子
 * @param {boolean} [options.overrideSize=false] 是否覆盖工作流分辨率
 * @param {number|null} [options.width=null] 目标宽度
 * @param {number|null} [options.height=null] 目标高度
 * @param {boolean} [options.align64=true] 是否强制 64 倍率对齐
 * @returns {{ prompt: Record<string, any>, appliedSeed: number | null, appliedSize: { width: number, height: number } | null, injectedSlots: string[], appliedOverrides: string[] }}
 */
export function buildExecutablePrompt(baseApiPrompt, options = {}) {
    const prompt = JSON.parse(JSON.stringify(baseApiPrompt));
    const injectedSlots = [];
    const appliedOverrides = [];

    const {
        positiveSlotId,
        positivePrompt = '',
        extraPositiveSlotIds = [],
        customTextValues = {},
        paramOverrides = {},
        nodeSchemas = {},
        referenceImages = null,
        randomizeSeed = true,
        fixedSeed = null,
        overrideSize = false,
        width = null,
        height = null,
        align64 = true,
    } = options;

    // 预自愈：按 /object_info Schema 补齐旧缓存工作流中缺失的 required 默认参数（如 CreateBoundingBoxes.editor_state）
    healMissingRequiredDefaults(prompt, nodeSchemas);

    // 若传入了动态/静态参考图列表，在参数与提示词注入前完成节点克隆、删减与连线装配
    let refResult = null;
    if (Array.isArray(referenceImages) && referenceImages.length > 0) {
        refResult = applyReferenceImagesToPrompt(prompt, {
            selectedImages: referenceImages,
            nodeSchemas,
        });
    }

    // 0. 先应用“参数与模型”页覆盖（采样器、步数、CFG、VAE、CLIP、Checkpoint、LoRA 权重等）
    if (paramOverrides && typeof paramOverrides === 'object') {
        for (const [slotId, overrideVal] of Object.entries(paramOverrides)) {
            if (overrideVal === undefined || slotId === positiveSlotId) continue;
            const parsed = parseSlotId(slotId);
            if (!parsed) continue;
            const targetNode = prompt[parsed.nodeId];
            if (!targetNode?.inputs || !(parsed.inputKey in targetNode.inputs)) continue;
            const curVal = targetNode.inputs[parsed.inputKey];
            if (Array.isArray(curVal)) continue;

            if (typeof curVal === 'number') {
                const num = Number(overrideVal);
                if (Number.isFinite(num)) {
                    targetNode.inputs[parsed.inputKey] = num;
                    appliedOverrides.push(slotId);
                }
            } else if (typeof curVal === 'boolean') {
                targetNode.inputs[parsed.inputKey] = Boolean(overrideVal);
                appliedOverrides.push(slotId);
            } else {
                targetNode.inputs[parsed.inputKey] = overrideVal;
                appliedOverrides.push(slotId);
            }
        }
    }

    // 1. 先注入用户编写并保存的其余文本框内容
    for (const [slotId, textValue] of Object.entries(customTextValues)) {
        if (slotId === positiveSlotId) continue;
        if (typeof textValue !== 'string') continue;
        const parsed = parseSlotId(slotId);
        if (!parsed) continue;
        const targetNode = prompt[parsed.nodeId];
        if (targetNode?.inputs && typeof targetNode.inputs[parsed.inputKey] === 'string') {
            targetNode.inputs[parsed.inputKey] = textValue;
            injectedSlots.push(slotId);
        }
    }

    // 2. 注入主正向提示词及可选同步槽位
    const positiveTargets = [positiveSlotId, ...(Array.isArray(extraPositiveSlotIds) ? extraPositiveSlotIds : [])].filter(Boolean);
    for (const slotId of new Set(positiveTargets)) {
        const parsed = parseSlotId(slotId);
        if (!parsed) continue;
        const targetNode = prompt[parsed.nodeId];
        if (targetNode?.inputs && parsed.inputKey in targetNode.inputs) {
            targetNode.inputs[parsed.inputKey] = positivePrompt;
            injectedSlots.push(slotId);
        }
    }

    // 3. 按需随机化种子
    let appliedSeed = null;
    if (randomizeSeed) {
        appliedSeed = typeof fixedSeed === 'number' ? fixedSeed : Math.floor(Math.random() * 2147483646) + 1;
        for (const node of Object.values(prompt)) {
            if (!node?.inputs) continue;
            if (typeof node.inputs.seed === 'number') {
                node.inputs.seed = appliedSeed;
            }
            if (typeof node.inputs.noise_seed === 'number') {
                node.inputs.noise_seed = appliedSeed;
            }
        }
    }

    // 4. 按需覆盖分辨率（注入到含 width/height >= 64 的潜空间/尺寸节点）
    let appliedSize = null;
    if (overrideSize && Number(width) > 0 && Number(height) > 0) {
        const finalW = align64 ? snapToMultipleOf64(width) : Math.max(64, Math.round(Number(width)));
        const finalH = align64 ? snapToMultipleOf64(height) : Math.max(64, Math.round(Number(height)));
        for (const node of Object.values(prompt)) {
            if (!node?.inputs) continue;
            if (
                typeof node.inputs.width === 'number' &&
                typeof node.inputs.height === 'number' &&
                node.inputs.width >= 64 &&
                node.inputs.height >= 64
            ) {
                node.inputs.width = finalW;
                node.inputs.height = finalH;
                appliedSize = { width: finalW, height: finalH };
            }
        }
    }

    // 5. 对齐 ComfyUI 官方前端：数组型控件值包装为 { __value__: [...] }，防止被后端误判为连线
    wrapArrayWidgetValues(prompt);

    return {
        prompt,
        appliedSeed,
        appliedSize,
        injectedSlots,
        appliedOverrides,
        appliedReferenceImages: refResult?.appliedImages || [],
    };
}

/**
 * 构建用于导出的 ComfyUI API 工作流 JSON（可选是否合并用户在插件内的参数、提示词与分辨率微调）
 * @param {object} settings
 * @param {object} [options]
 * @param {boolean} [options.applyEdits=true] 是否合并参数覆写、自定义文本框及分辨率设置
 * @param {string} [options.positivePrompt] 显式指定主正向槽位写入的文本（不传时自动读取预设前后缀或原槽位默认文本）
 * @returns {Record<string, any>}
 */
export function buildExportedApiPrompt(settings, options = {}) {
    if (!settings?.workflowApiPrompt || typeof settings.workflowApiPrompt !== 'object') {
        throw new Error('当前尚未加载工作流，无法导出。');
    }

    const applyEdits = options.applyEdits !== false;
    if (!applyEdits) {
        const raw = JSON.parse(JSON.stringify(settings.workflowApiPrompt));
        healMissingRequiredDefaults(raw, settings.workflowNodeSchemas || {});
        wrapArrayWidgetValues(raw);
        return raw;
    }

    const posSlotId = settings.positiveSlotId || '';
    let positivePrompt = typeof options.positivePrompt === 'string' ? options.positivePrompt : null;

    if (positivePrompt === null) {
        const posMeta = (settings.textSlotsMeta || []).find(s => s.slotId === posSlotId);
        let basePos = '';
        if (posSlotId && typeof settings.customTextValues?.[posSlotId] === 'string') {
            basePos = settings.customTextValues[posSlotId];
        } else if (typeof posMeta?.defaultValue === 'string') {
            basePos = posMeta.defaultValue;
        } else if (posSlotId) {
            const parsed = parseSlotId(posSlotId);
            const rawVal = parsed ? settings.workflowApiPrompt?.[parsed.nodeId]?.inputs?.[parsed.inputKey] : '';
            if (typeof rawVal === 'string') basePos = rawVal;
        }

        const parts = [settings.positivePrefix, basePos, settings.positiveSuffix]
            .map(v => String(v || '').trim())
            .filter(Boolean);
        positivePrompt = parts.join(', ');
    }

    const built = buildExecutablePrompt(settings.workflowApiPrompt, {
        positiveSlotId: posSlotId,
        positivePrompt,
        customTextValues: settings.customTextValues || {},
        paramOverrides: settings.paramOverrides || {},
        nodeSchemas: settings.workflowNodeSchemas || {},
        randomizeSeed: false,
        overrideSize: settings.overrideSize !== false,
        width: settings.width,
        height: settings.height,
        align64: settings.align64 !== false,
    });

    return built.prompt;
}

/**
 * 构建插件完整预设配置包（支持导出分享并在其他设备一键导入还原）
 * @param {object} settings
 * @param {object} [options]
 * @param {string} [options.presetName]
 * @returns {object}
 */
export function buildWorkflowPresetBundle(settings, options = {}) {
    if (!settings?.workflowApiPrompt || typeof settings.workflowApiPrompt !== 'object') {
        throw new Error('当前尚未加载工作流，无法导出配置包。');
    }

    const rawName =
        String(options.presetName || settings.activePreset || settings.workflowSourceLabel || 'ComfyUI工作流预设').trim() ||
        'ComfyUI工作流预设';

    return {
        format: 'st-comfy-auto-preset',
        version: 1,
        exportedAt: new Date().toISOString(),
        name: rawName,
        preset: {
            workflowApiPrompt: JSON.parse(JSON.stringify(settings.workflowApiPrompt)),
            workflowSourceLabel: settings.workflowSourceLabel || rawName,
            workflowKey: settings.workflowKey || '',
            workflowNodeSchemas: JSON.parse(JSON.stringify(settings.workflowNodeSchemas || {})),
            textSlotsMeta: JSON.parse(JSON.stringify(settings.textSlotsMeta || [])),
            sizeTargetsMeta: JSON.parse(JSON.stringify(settings.sizeTargetsMeta || [])),
            positiveSlotId: settings.positiveSlotId || '',
            positivePrefix: settings.positivePrefix || '',
            positiveSuffix: settings.positiveSuffix || '',
            customTextValues: JSON.parse(JSON.stringify(settings.customTextValues || {})),
            paramOverrides: JSON.parse(JSON.stringify(settings.paramOverrides || {})),
            randomizeSeed: settings.randomizeSeed !== false,
            overrideSize: settings.overrideSize !== false,
            width: Number(settings.width) || 832,
            height: Number(settings.height) || 1216,
            align64: settings.align64 !== false,
        },
    };
}

/**
 * 识别并校验是否为本插件导出的完整预设配置包 JSON
 * @param {any} rawJson
 * @returns {{ name: string, preset: object } | null}
 */
export function parseWorkflowPresetBundle(rawJson) {
    if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
        return null;
    }
    if (rawJson.format !== 'st-comfy-auto-preset') {
        return null;
    }
    const p = rawJson.preset;
    if (!p || typeof p !== 'object' || !p.workflowApiPrompt || typeof p.workflowApiPrompt !== 'object') {
        throw new Error('配置包缺少有效的 workflowApiPrompt 工作流数据。');
    }

    const name = String(rawJson.name || p.workflowSourceLabel || `导入预设_${Date.now()}`).trim();
    return {
        name,
        preset: {
            workflowApiPrompt: JSON.parse(JSON.stringify(p.workflowApiPrompt)),
            workflowSourceLabel: String(p.workflowSourceLabel || `导入预设：${name}`),
            workflowKey: String(p.workflowKey || ''),
            workflowNodeSchemas: p.workflowNodeSchemas && typeof p.workflowNodeSchemas === 'object' ? JSON.parse(JSON.stringify(p.workflowNodeSchemas)) : {},
            textSlotsMeta: Array.isArray(p.textSlotsMeta) ? JSON.parse(JSON.stringify(p.textSlotsMeta)) : [],
            sizeTargetsMeta: Array.isArray(p.sizeTargetsMeta) ? JSON.parse(JSON.stringify(p.sizeTargetsMeta)) : [],
            positiveSlotId: String(p.positiveSlotId || ''),
            positivePrefix: String(p.positivePrefix || ''),
            positiveSuffix: String(p.positiveSuffix || ''),
            customTextValues: p.customTextValues && typeof p.customTextValues === 'object' ? JSON.parse(JSON.stringify(p.customTextValues)) : {},
            paramOverrides: p.paramOverrides && typeof p.paramOverrides === 'object' ? JSON.parse(JSON.stringify(p.paramOverrides)) : {},
            randomizeSeed: p.randomizeSeed !== false,
            overrideSize: p.overrideSize !== false,
            width: Number(p.width) > 0 ? Number(p.width) : 832,
            height: Number(p.height) > 0 ? Number(p.height) : 1216,
            align64: p.align64 !== false,
        },
    };
}

/**
 * 从当前状态生成可独立保存的“固定提示词套装”快照
 * 仅保存固定正向前/后缀、其余文本框内容，以及按顺序提取的负向提示词兜底列表（跨工作流可自动映射）。
 * @param {object} options
 * @param {string} [options.positivePrefix='']
 * @param {string} [options.positiveSuffix='']
 * @param {Record<string, string>} [options.customTextValues={}]
 * @param {Array<{ slotId: string, roleHint?: string, defaultValue?: string }>} [options.textSlotsMeta=[]]
 * @param {string} [options.positiveSlotId='']
 * @returns {{ positivePrefix: string, positiveSuffix: string, customTextValues: Record<string, string>, negativeTexts: string[], updatedAt: number }}
 */
export function createPromptPresetSnapshot({
    positivePrefix = '',
    positiveSuffix = '',
    customTextValues = {},
    textSlotsMeta = [],
    positiveSlotId = '',
} = {}) {
    const savedCustomValues = {};
    const negativeTexts = [];
    const slotMetaSnapshot = [];

    if (Array.isArray(textSlotsMeta) && textSlotsMeta.length > 0) {
        for (const slot of textSlotsMeta) {
            if (!slot?.slotId || slot.slotId === positiveSlotId) continue;
            const val =
                slot.slotId in (customTextValues || {})
                    ? String(customTextValues[slot.slotId] ?? '')
                    : String(slot.defaultValue ?? '');
            savedCustomValues[slot.slotId] = val;
            slotMetaSnapshot.push({
                slotId: slot.slotId,
                nodeId: String(slot.nodeId ?? ''),
                nodeTitle: String(slot.nodeTitle || slot.classType || slot.slotId),
                inputKey: String(slot.inputKey || 'text'),
                roleHint: slot.roleHint || 'other',
                roleLabel: slot.roleLabel || '其他文本框',
                flowTarget: slot.flowTarget || '',
                defaultValue: String(slot.defaultValue ?? ''),
            });
            if (slot.roleHint === 'negative') {
                negativeTexts.push(val);
            }
        }
    }

    // 保留 customTextValues 中尚未在 textSlotsMeta 出现但非主正向槽位的键，防止丢失记忆
    for (const [slotId, val] of Object.entries(customTextValues || {})) {
        if (slotId === positiveSlotId) continue;
        if (!(slotId in savedCustomValues) && typeof val === 'string') {
            savedCustomValues[slotId] = val;
            const parsed = parseSlotId(slotId);
            slotMetaSnapshot.push({
                slotId,
                nodeId: parsed?.nodeId || '',
                nodeTitle: parsed ? `节点 #${parsed.nodeId}` : slotId,
                inputKey: parsed?.inputKey || 'text',
                roleHint: 'other',
                roleLabel: '旧节点文本框',
                flowTarget: '',
                defaultValue: val,
            });
        }
    }

    return {
        positivePrefix: String(positivePrefix ?? ''),
        positiveSuffix: String(positiveSuffix ?? ''),
        customTextValues: savedCustomValues,
        slotMetaSnapshot,
        negativeTexts,
        updatedAt: Date.now(),
    };
}

/**
 * 检查一组已保存的提示词槽位与当前工作流的非主正向槽位是否结构一致
 * @param {Array<{ slotId: string }>} currentTextSlotsMeta
 * @param {string} positiveSlotId
 * @param {Record<string, string>} savedCustomValues
 * @param {Array<{ slotId: string }>} [savedSlotMetaSnapshot=[]]
 * @returns {{ isCompatible: boolean, currentSlotIds: string[], savedSlotIds: string[], missingInCurrent: string[], extraInCurrent: string[] }}
 */
export function checkPromptSlotsCompatibility(
    currentTextSlotsMeta = [],
    positiveSlotId = '',
    savedCustomValues = {},
    savedSlotMetaSnapshot = [],
) {
    const currentSlotIds = (Array.isArray(currentTextSlotsMeta) ? currentTextSlotsMeta : [])
        .filter(s => s?.slotId && s.slotId !== positiveSlotId)
        .map(s => s.slotId);
    const savedIdSet = new Set();
    for (const m of Array.isArray(savedSlotMetaSnapshot) ? savedSlotMetaSnapshot : []) {
        if (m?.slotId) savedIdSet.add(m.slotId);
    }
    for (const k of Object.keys(savedCustomValues || {})) {
        if (k) savedIdSet.add(k);
    }
    const savedSlotIds = Array.from(savedIdSet);
    const currentSet = new Set(currentSlotIds);
    const missingInCurrent = savedSlotIds.filter(id => !currentSet.has(id));
    const extraInCurrent = currentSlotIds.filter(id => !savedIdSet.has(id));

    // 若两端均无非主正向槽位视为兼容；否则需节点槽位完全一致（或全部已保存槽位都在当前工作流中存在且无多余未覆盖槽位）
    const isCompatible =
        (savedSlotIds.length === 0 && currentSlotIds.length === 0) ||
        (missingInCurrent.length === 0 && extraInCurrent.length === 0);

    return {
        isCompatible,
        currentSlotIds,
        savedSlotIds,
        missingInCurrent,
        extraInCurrent,
    };
}

/**
 * 将已保存的“固定提示词套装”应用到当前工作流文本槽位状态
 * 优先按精确 slotId 匹配回填；若套装节点与当前工作流节点不符，返回 isCompatible=false 及旧节点元数据供界面保留展示。
 */
export function applyPromptPresetToState({
    preset,
    textSlotsMeta = [],
    positiveSlotId = '',
    currentCustomTextValues = {},
} = {}) {
    if (!preset || typeof preset !== 'object') {
        throw new Error('提示词套装数据无效');
    }

    const nextCustomValues = { ...(currentCustomTextValues || {}) };
    const presetCustom = preset.customTextValues && typeof preset.customTextValues === 'object' ? preset.customTextValues : {};
    const negFallback = Array.isArray(preset.negativeTexts) ? preset.negativeTexts : [];

    const savedSlotMetaSnapshot =
        Array.isArray(preset.slotMetaSnapshot) && preset.slotMetaSnapshot.length > 0
            ? JSON.parse(JSON.stringify(preset.slotMetaSnapshot))
            : Object.entries(presetCustom).map(([slotId, val]) => {
                  const parsed = parseSlotId(slotId);
                  return {
                      slotId,
                      nodeId: parsed?.nodeId || '',
                      nodeTitle: parsed ? `旧节点 #${parsed.nodeId}` : slotId,
                      inputKey: parsed?.inputKey || 'text',
                      roleHint: negFallback.includes(val) ? 'negative' : 'other',
                      roleLabel: negFallback.includes(val) ? '旧负向提示词' : '旧节点文本框',
                      flowTarget: '',
                      defaultValue: String(val ?? ''),
                  };
              });

    const compat = checkPromptSlotsCompatibility(textSlotsMeta, positiveSlotId, presetCustom, savedSlotMetaSnapshot);

    let matchedBySlot = 0;
    let matchedByNegativeRole = 0;
    let negIdx = 0;

    if (Array.isArray(textSlotsMeta) && textSlotsMeta.length > 0) {
        for (const slot of textSlotsMeta) {
            if (!slot?.slotId || slot.slotId === positiveSlotId) continue;

            if (slot.slotId in presetCustom && typeof presetCustom[slot.slotId] === 'string') {
                nextCustomValues[slot.slotId] = presetCustom[slot.slotId];
                matchedBySlot += 1;
                if (slot.roleHint === 'negative') {
                    negIdx += 1;
                }
            } else if (slot.roleHint === 'negative' && negIdx < negFallback.length) {
                nextCustomValues[slot.slotId] = String(negFallback[negIdx] ?? '');
                negIdx += 1;
                matchedByNegativeRole += 1;
            }
        }
    } else {
        for (const [slotId, val] of Object.entries(presetCustom)) {
            if (slotId !== positiveSlotId && typeof val === 'string') {
                nextCustomValues[slotId] = val;
                matchedBySlot += 1;
            }
        }
    }

    return {
        positivePrefix: String(preset.positivePrefix ?? ''),
        positiveSuffix: String(preset.positiveSuffix ?? ''),
        customTextValues: nextCustomValues,
        savedCustomValues: { ...presetCustom },
        savedSlotMetaSnapshot,
        isCompatible: compat.isCompatible,
        missingInCurrent: compat.missingInCurrent,
        extraInCurrent: compat.extraInCurrent,
        matchedBySlot,
        matchedByNegativeRole,
    };
}

// ====== 角色参考图工作流识别、触发词匹配与动态多图节点装配 ======

const DYNAMIC_IMAGE_INPUT_REGEX = /^(images\.image_|image_)(\d+)$/;

/**
 * 向上游追踪某个 IMAGE 连线，寻找其源头 LoadImage 节点与中间缩放节点（如 ImageScaleToTotalPixels）
 */
function traceReferenceImageChain(apiPrompt, ref) {
    if (!Array.isArray(ref) || ref.length < 2) return null;
    const directId = String(ref[0]);
    const directNode = apiPrompt[directId];
    if (!directNode) return null;

    if (directNode.class_type === 'LoadImage') {
        return {
            loadNodeId: directId,
            scalerNodeId: null,
            outputNodeId: directId,
            outputSlot: Number(ref[1]) || 0,
            defaultImage: typeof directNode.inputs?.image === 'string' ? directNode.inputs.image : '',
        };
    }

    // 常见一层缩放/预处理节点（ImageScaleToTotalPixels / ImageScale / ImageScaleBy）
    const upstreamImgRef = directNode.inputs?.image;
    if (Array.isArray(upstreamImgRef) && upstreamImgRef.length >= 2) {
        const upId = String(upstreamImgRef[0]);
        const upNode = apiPrompt[upId];
        if (upNode?.class_type === 'LoadImage') {
            return {
                loadNodeId: upId,
                scalerNodeId: directId,
                outputNodeId: directId,
                outputSlot: Number(ref[1]) || 0,
                defaultImage: typeof upNode.inputs?.image === 'string' ? upNode.inputs.image : '',
            };
        }
    }
    return null;
}

/**
 * 检测当前工作流是否包含角色参考图（LoadImage / TextEncodeMOSSImageEdit 等动态多图编码节点）
 * @param {Record<string, any>} apiPrompt
 * @returns {{
 *   hasReferenceNodes: boolean,
 *   isDynamicMultiRef: boolean,
 *   loadImageNodes: Array<{ nodeId: string, nodeTitle: string, defaultImage: string }>,
 *   dynamicTargets: Array<{ nodeId: string, classType: string, prefix: string, startIndex: number, slots: Array<object> }>,
 *   templateSlotCount: number,
 * }}
 */
export function detectReferenceImageWorkflow(apiPrompt) {
    const empty = {
        hasReferenceNodes: false,
        isDynamicMultiRef: false,
        loadImageNodes: [],
        dynamicTargets: [],
        templateSlotCount: 0,
    };
    if (!apiPrompt || typeof apiPrompt !== 'object') return empty;

    const loadImageNodes = [];
    const dynamicTargets = [];

    const sortedEntries = Object.entries(apiPrompt).sort(([a], [b]) => {
        const na = Number(a);
        const nb = Number(b);
        if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
        return String(a).localeCompare(String(b));
    });

    for (const [nodeId, node] of sortedEntries) {
        if (!node || typeof node !== 'object' || !node.inputs) continue;
        if (node.class_type === 'LoadImage') {
            loadImageNodes.push({
                nodeId: String(nodeId),
                nodeTitle: node._meta?.title || `LoadImage #${nodeId}`,
                defaultImage: typeof node.inputs.image === 'string' ? node.inputs.image : '',
            });
        }

        const matchedSlots = [];
        let detectedPrefix = '';
        for (const [inputKey, val] of Object.entries(node.inputs)) {
            const m = DYNAMIC_IMAGE_INPUT_REGEX.exec(inputKey);
            if (!m) continue;
            detectedPrefix = m[1];
            const idx = Number(m[2]);
            const chain = traceReferenceImageChain(apiPrompt, val);
            matchedSlots.push({
                inputKey,
                index: idx,
                link: Array.isArray(val) ? [...val] : null,
                chain,
            });
        }

        if (matchedSlots.length > 0 || node.class_type === 'TextEncodeMOSSImageEdit') {
            matchedSlots.sort((a, b) => a.index - b.index);
            dynamicTargets.push({
                nodeId: String(nodeId),
                classType: node.class_type || '',
                prefix: detectedPrefix || 'images.image_',
                startIndex: matchedSlots.length > 0 ? matchedSlots[0].index : 0,
                slots: matchedSlots,
            });
        }
    }

    const isDynamicMultiRef = dynamicTargets.length > 0;
    const templateSlotCount = isDynamicMultiRef
        ? Math.max(...dynamicTargets.map(t => t.slots.length), loadImageNodes.length)
        : loadImageNodes.length;

    return {
        hasReferenceNodes: loadImageNodes.length > 0 || dynamicTargets.length > 0,
        isDynamicMultiRef,
        loadImageNodes,
        dynamicTargets,
        templateSlotCount,
    };
}

/**
 * 根据提示词文本与用户配置的参考图触发规则（如 Picture 1 / Picture 2 / 角色名 / 自定义正则），
 * 解析出本次生图需要挂载的参考图列表，并在出现跳号（如只写了 Picture 2 和 Picture 3）时自动将提示词重映射为连续的 Picture 1 / Picture 2。
 *
 * @param {string} promptText
 * @param {Array<{ id?: string, enabled?: boolean, trigger: string, isRegex?: boolean, matchCase?: boolean, comfyImage: string, label?: string }>} [refImageRules=[]]
 * @param {object} [options]
 * @param {string} [options.defaultImage=''] 当未命中任何触发词时的兜底参考图
 * @param {boolean} [options.remapPictureNumbers=true] 当出现跳号 Picture N 时是否自动压缩重映射为连续 Picture 1..K
 * @returns {{
 *   selectedImages: string[],
 *   matchedRules: Array<{ slotOrder: number, trigger: string, originalPictureNum: number|null, comfyImage: string, label: string }>,
 *   remappedPromptText: string,
 *   usedFallback: boolean,
 * }}
 */
export function resolveMatchedReferenceImages(promptText, refImageRules = [], options = {}) {
    const text = typeof promptText === 'string' ? promptText : String(promptText ?? '');
    const defaultImage = String(options.defaultImage || '').trim();
    const remapPictureNumbers = options.remapPictureNumbers !== false;

    const rules = Array.isArray(refImageRules) ? refImageRules : [];
    const hits = [];

    for (let idx = 0; idx < rules.length; idx++) {
        const rule = rules[idx];
        if (!rule || rule.enabled === false) continue;
        const trigger = String(rule.trigger || '').trim();
        const comfyImage = String(rule.comfyImage || '').trim();
        if (!trigger || !comfyImage) continue;

        let re;
        try {
            const flags = rule.matchCase ? 'g' : 'gi';
            if (rule.isRegex) {
                re = new RegExp(trigger, flags);
            } else {
                const escaped = trigger.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const startsWord = /^[a-zA-Z0-9_]/.test(trigger);
                const endsWord = /[a-zA-Z0-9_]$/.test(trigger);
                // 对 "Picture 1" 这类带数字结尾的词自动加词边界，防止 "Picture 1" 误匹配 "Picture 10"
                if (startsWord && endsWord) {
                    re = new RegExp(`(?<![a-zA-Z0-9_])${escaped}(?![a-zA-Z0-9_])`, flags);
                } else {
                    re = new RegExp(escaped, flags);
                }
            }
        } catch {
            continue;
        }

        const m = re.exec(text);
        if (!m) continue;

        // 检查触发词本身是否包含 Picture N 编号（如 "Picture 2" -> 2）
        const picMatch = /\bpicture\s*(\d+)\b/i.exec(trigger) || /\bpicture\s*(\d+)\b/i.exec(m[0]);
        const originalPictureNum = picMatch ? Number(picMatch[1]) : null;

        hits.push({
            ruleOrder: idx,
            firstPos: m.index,
            trigger,
            originalPictureNum,
            comfyImage,
            label: String(rule.label || trigger),
        });
    }

    // 排序：有 Picture N 编号的按编号升序优先，其余按在提示词中出现顺序排列
    hits.sort((a, b) => {
        const aHasNum = Number.isInteger(a.originalPictureNum);
        const bHasNum = Number.isInteger(b.originalPictureNum);
        if (aHasNum && bHasNum) return a.originalPictureNum - b.originalPictureNum;
        if (aHasNum) return -1;
        if (bHasNum) return 1;
        if (a.firstPos !== b.firstPos) return a.firstPos - b.firstPos;
        return a.ruleOrder - b.ruleOrder;
    });

    // 去重（避免同一 Picture 编号或同一张图被重复挂载两次）
    const matchedRules = [];
    const seenPicNums = new Set();
    const seenImages = new Set();
    for (const h of hits) {
        if (Number.isInteger(h.originalPictureNum) && seenPicNums.has(h.originalPictureNum)) continue;
        if (!Number.isInteger(h.originalPictureNum) && seenImages.has(h.comfyImage)) continue;
        if (Number.isInteger(h.originalPictureNum)) seenPicNums.add(h.originalPictureNum);
        seenImages.add(h.comfyImage);
        matchedRules.push({
            slotOrder: matchedRules.length + 1,
            trigger: h.trigger,
            originalPictureNum: h.originalPictureNum,
            comfyImage: h.comfyImage,
            label: h.label,
        });
    }

    // 若命中了跳号的 Picture（如仅出现 Picture 2 和 Picture 3），自动将其压缩重映射为 Picture 1 / Picture 2 以对齐 images.image_0 / image_1
    let remappedPromptText = text;
    if (remapPictureNumbers && matchedRules.length > 0) {
        const needsRemap = matchedRules.some(
            r => Number.isInteger(r.originalPictureNum) && r.originalPictureNum !== r.slotOrder,
        );
        if (needsRemap) {
            const tokenPrefix = `__ST_PIC_SLOT_${Date.now()}_`;
            for (const r of matchedRules) {
                if (!Number.isInteger(r.originalPictureNum)) continue;
                const reNum = new RegExp(`\\b(Picture\\s*)${r.originalPictureNum}\\b`, 'gi');
                remappedPromptText = remappedPromptText.replace(reNum, `${tokenPrefix}${r.slotOrder}__`);
            }
            for (const r of matchedRules) {
                const tokenRe = new RegExp(`${tokenPrefix}${r.slotOrder}__`, 'g');
                remappedPromptText = remappedPromptText.replace(tokenRe, `Picture ${r.slotOrder}`);
            }
        }
    }

    if (matchedRules.length > 0) {
        return {
            selectedImages: matchedRules.map(r => r.comfyImage),
            matchedRules,
            remappedPromptText,
            usedFallback: false,
        };
    }

    if (defaultImage) {
        return {
            selectedImages: [defaultImage],
            matchedRules: [],
            remappedPromptText: text,
            usedFallback: true,
        };
    }

    return {
        selectedImages: [],
        matchedRules: [],
        remappedPromptText: text,
        usedFallback: false,
    };
}

/**
 * 动态修改工作流 API Prompt 的参考图节点与连线：
 * - 对于支持多图动态槽位（如 TextEncodeMOSSImageEdit 的 images.image_0..N）的工作流，
 *   按 selectedImages 数量 N 自动扩增（克隆 LoadImage + 缩放节点并同步接入所有编码节点）或缩减（拔除多余槽位并清理孤立加载节点）！
 * - 对于普通静态 LoadImage 工作流，按序替换 LoadImage.inputs.image。
 *
 * @param {Record<string, any>} apiPrompt （就地修改传入的克隆副本）
 * @param {object} options
 * @param {string[]} options.selectedImages
 * @returns {{ prompt: Record<string, any>, appliedImages: string[], addedNodes: string[], removedNodes: string[] }}
 */
export function applyReferenceImagesToPrompt(apiPrompt, options = {}) {
    const selectedImages = Array.isArray(options.selectedImages)
        ? options.selectedImages.map(v => String(v || '').trim()).filter(Boolean)
        : [];
    const addedNodes = [];
    const removedNodes = [];

    if (!apiPrompt || typeof apiPrompt !== 'object' || (selectedImages.length === 0 && !options.allowEmptySelection)) {
        return { prompt: apiPrompt, appliedImages: [], addedNodes, removedNodes };
    }

    const refInfo = detectReferenceImageWorkflow(apiPrompt);
    if (!refInfo.hasReferenceNodes) {
        return { prompt: apiPrompt, appliedImages: [], addedNodes, removedNodes };
    }
    const protectedNodeIds = new Set([options.protectedLoadImageNodeId, ...(options.protectedLoadImageNodeIds || [])].filter(Boolean).map(String));
    const loadImageNodes = refInfo.loadImageNodes.filter(node => !protectedNodeIds.has(node.nodeId));

    // 分配不冲突的新节点 ID
    let maxNumericId = 0;
    for (const id of Object.keys(apiPrompt)) {
        const n = Number(id);
        if (Number.isFinite(n) && n > maxNumericId) maxNumericId = n;
    }
    const allocNodeId = () => {
        maxNumericId += 1;
        while (String(maxNumericId) in apiPrompt) maxNumericId += 1;
        return String(maxNumericId);
    };

    if (refInfo.isDynamicMultiRef) {
        // 从主动态编码节点中收集现有槽位链路模板
        const primaryTarget = refInfo.dynamicTargets[0];
        const prefix = primaryTarget.prefix || 'images.image_';
        const startIndex = primaryTarget.startIndex ?? 0;
        const existingChains = primaryTarget.slots.map(s => s.chain).filter(chain => chain && !protectedNodeIds.has(chain.loadNodeId));

        // 找到第一个可用的 LoadImage + 可选 Scaler 模板，用于超过模板槽位数时动态克隆
        const templateChain =
            existingChains[0] ||
            (loadImageNodes[0]
                ? {
                      loadNodeId: loadImageNodes[0].nodeId,
                      scalerNodeId: null,
                      outputNodeId: loadImageNodes[0].nodeId,
                      outputSlot: 0,
                  }
                : null);

        const finalOutputRefs = [];
        const usedNodeIds = new Set();

        for (let i = 0; i < selectedImages.length; i++) {
            const imgPath = selectedImages[i];
            const existingChain = existingChains[i];

            if (existingChain && apiPrompt[existingChain.loadNodeId]) {
                apiPrompt[existingChain.loadNodeId].inputs.image = imgPath;
                usedNodeIds.add(existingChain.loadNodeId);
                if (existingChain.scalerNodeId) usedNodeIds.add(existingChain.scalerNodeId);
                finalOutputRefs.push([existingChain.outputNodeId, existingChain.outputSlot]);
            } else {
                // 超出原工作流自带的参考图数量：自动克隆新的 LoadImage (+ 可选缩放节点)
                const newLoadId = allocNodeId();
                const loadTemplate = templateChain && apiPrompt[templateChain.loadNodeId]
                    ? JSON.parse(JSON.stringify(apiPrompt[templateChain.loadNodeId]))
                    : { class_type: 'LoadImage', inputs: { image: imgPath, upload: 'image' }, _meta: { title: '' } };
                loadTemplate.inputs = { ...(loadTemplate.inputs || {}), image: imgPath };
                loadTemplate._meta = { ...(loadTemplate._meta || {}), title: `动态参考图 ${i + 1} (Picture ${i + 1})` };
                apiPrompt[newLoadId] = loadTemplate;
                addedNodes.push(newLoadId);
                usedNodeIds.add(newLoadId);

                if (templateChain?.scalerNodeId && apiPrompt[templateChain.scalerNodeId]) {
                    const newScalerId = allocNodeId();
                    const scalerTemplate = JSON.parse(JSON.stringify(apiPrompt[templateChain.scalerNodeId]));
                    scalerTemplate.inputs = { ...(scalerTemplate.inputs || {}), image: [newLoadId, 0] };
                    scalerTemplate._meta = { ...(scalerTemplate._meta || {}), title: `动态参考图 ${i + 1} 缩放` };
                    apiPrompt[newScalerId] = scalerTemplate;
                    addedNodes.push(newScalerId);
                    usedNodeIds.add(newScalerId);
                    finalOutputRefs.push([newScalerId, templateChain.outputSlot || 0]);
                } else {
                    finalOutputRefs.push([newLoadId, 0]);
                }
            }
        }

        // 将所有动态参考编码节点（如主正面 #30 和负面 #31）同步重新接线为 0 .. selectedImages.length-1
        for (const target of refInfo.dynamicTargets) {
            const targetNode = apiPrompt[target.nodeId];
            if (!targetNode?.inputs) continue;

            // 先移除原有全部动态 image 槽位
            const protectedSlots = new Set(target.slots.filter(slot => protectedNodeIds.has(slot.chain?.loadNodeId)).map(slot => slot.inputKey));
            for (const key of Object.keys(targetNode.inputs)) {
                if (DYNAMIC_IMAGE_INPUT_REGEX.test(key) && !protectedSlots.has(key)) {
                    delete targetNode.inputs[key];
                }
            }
            // 再按精确数量接上新的槽位
            const tPrefix = target.prefix || prefix;
            let nextIndex = target.startIndex ?? startIndex;
            for (const outputRef of finalOutputRefs) {
                while (protectedSlots.has(`${tPrefix}${nextIndex}`)) nextIndex++;
                targetNode.inputs[`${tPrefix}${nextIndex++}`] = [...outputRef];
            }
        }

        // 清理多余且不再被任何节点引用的旧参考图 LoadImage / Scaler 节点，避免 ComfyUI 加载无用参考图报错或占显存
        const allReferencedIds = new Set();
        for (const node of Object.values(apiPrompt)) {
            if (!node?.inputs) continue;
            for (const val of Object.values(node.inputs)) {
                if (Array.isArray(val) && val.length >= 2) {
                    allReferencedIds.add(String(val[0]));
                }
            }
        }
        for (const chain of existingChains) {
            if (chain.scalerNodeId && !usedNodeIds.has(chain.scalerNodeId) && !allReferencedIds.has(chain.scalerNodeId)) {
                delete apiPrompt[chain.scalerNodeId];
                removedNodes.push(chain.scalerNodeId);
            }
            if (chain.loadNodeId && !usedNodeIds.has(chain.loadNodeId)) {
                // 在移除多余 scaler 后，实时确认是否仍有其他节点引用该 LoadImage
                let stillUsed = false;
                for (const node of Object.values(apiPrompt)) {
                    if (!node?.inputs) continue;
                    for (const val of Object.values(node.inputs)) {
                        if (Array.isArray(val) && String(val[0]) === chain.loadNodeId) {
                            stillUsed = true;
                            break;
                        }
                    }
                    if (stillUsed) break;
                }
                if (!stillUsed) {
                    delete apiPrompt[chain.loadNodeId];
                    removedNodes.push(chain.loadNodeId);
                }
            }
        }

        return {
            prompt: apiPrompt,
            appliedImages: [...selectedImages],
            addedNodes,
            removedNodes,
        };
    }

    // 普通静态 LoadImage 工作流：按序替换每个 LoadImage 节点的 image 文件名
    const applied = [];
    for (let i = 0; i < loadImageNodes.length && i < selectedImages.length; i++) {
        const loadId = loadImageNodes[i].nodeId;
        if (apiPrompt[loadId]?.inputs) {
            apiPrompt[loadId].inputs.image = selectedImages[i];
            applied.push(selectedImages[i]);
        }
    }

    return {
        prompt: apiPrompt,
        appliedImages: applied,
        addedNodes,
        removedNodes,
    };
}

/** 只把已知的视频输出且没有图片或其他未知输出的 API 工作流识别为纯视频。 */
export function isVideoOnlyWorkflow(apiPrompt, objectInfo = {}) {
    const videoOutput = /^(?:SaveVideo|VHS_VideoCombine)$/i;
    const imageOutput = /save.*image|preview.*image|image.*save|image.*preview|^saveanimated/i;
    const nodeTypes = Object.values(apiPrompt || {}).map(node => String(node?.class_type || ''));
    return nodeTypes.some(type => videoOutput.test(type))
        && !nodeTypes.some(type => !videoOutput.test(type) && (imageOutput.test(type) || objectInfo?.[type]?.output_node === true));
}

/**
 * 探测视频工作流中的关键控制目标：
 * - 首帧参考图输入节点（LoadImage / LoadImageMask / VHS_LoadImagePath 等）
 * - 帧数控制节点（length / num_frames / frame_count）
 * - 帧率控制节点（frame_rate / fps）
 * - 视频分辨率尺寸节点（width >= 64 & height >= 64）
 * @param {Record<string, any>} apiPrompt
 */
export function detectVideoWorkflowTargets(apiPrompt) {
    const imageInputNodes = [];
    const frameTargets = [];
    const fpsTargets = [];
    const sizeTargets = [];

    if (!apiPrompt || typeof apiPrompt !== 'object') {
        return { imageInputNodes, frameTargets, fpsTargets, sizeTargets };
    }

    const sortedIds = Object.keys(apiPrompt).sort((a, b) => Number(a) - Number(b));
    for (const nodeId of sortedIds) {
        const node = apiPrompt[nodeId];
        if (!node || typeof node !== 'object' || !node.inputs) continue;
        const classType = String(node.class_type || '');
        const title = String(node._meta?.title || classType || `节点 #${nodeId}`);

        if (/LoadImage/i.test(classType) && typeof node.inputs.image === 'string') {
            imageInputNodes.push({
                nodeId: String(nodeId),
                classType,
                title,
                defaultImage: node.inputs.image,
            });
        }

        if (
            typeof node.inputs.width === 'number' &&
            typeof node.inputs.height === 'number' &&
            node.inputs.width >= 64 &&
            node.inputs.height >= 64
        ) {
            sizeTargets.push({
                nodeId: String(nodeId),
                classType,
                title,
                defaultWidth: node.inputs.width,
                defaultHeight: node.inputs.height,
            });
        }

        for (const frameKey of ['length', 'num_frames', 'frame_count']) {
            if (typeof node.inputs[frameKey] === 'number' && node.inputs[frameKey] >= 1) {
                frameTargets.push({
                    slotId: `${nodeId}.${frameKey}`,
                    nodeId: String(nodeId),
                    inputKey: frameKey,
                    classType,
                    title,
                    defaultValue: node.inputs[frameKey],
                });
            }
        }

        for (const fpsKey of ['frame_rate', 'fps']) {
            if (typeof node.inputs[fpsKey] === 'number' && node.inputs[fpsKey] > 0) {
                fpsTargets.push({
                    slotId: `${nodeId}.${fpsKey}`,
                    nodeId: String(nodeId),
                    inputKey: fpsKey,
                    classType,
                    title,
                    defaultValue: node.inputs[fpsKey],
                });
            }
        }
    }

    return { imageInputNodes, frameTargets, fpsTargets, sizeTargets };
}

/**
 * 构建可提交给 ComfyUI 的图生视频（I2V）工作流：
 * 1. 先复用 buildExecutablePrompt 完成正向/其余文本槽位注入、参数覆盖、随机种子与节点 Schema 自愈；
 * 2. 注入首帧图片路径（inputImagePath -> inputImageNodeId 或首个 LoadImage 节点）；
 * 3. 按需按 16 倍数覆盖视频宽高、帧数（length/num_frames/frame_count）与帧率（frame_rate/fps）；
 * 4. 重新包装数组型控件，避免触发 ComfyUI 校验误判。
 *
 * @param {Record<string, any>} baseApiPrompt
 * @param {object} [options={}]
 */
export function buildExecutableVideoPrompt(baseApiPrompt, options = {}) {
    const {
        positiveSlotId = '',
        positivePrompt = '',
        extraPositiveSlotIds = [],
        customTextValues = {},
        paramOverrides = {},
        nodeSchemas = {},
        inputImagePath = '',
        inputImageNodeId = '',
        referenceImages = null,
        mediaAssignments = [],
        protectedFrameNodeIds = [],
        randomizeSeed = true,
        fixedSeed = null,
        overrideSize = false,
        width = null,
        height = null,
        align32,
        align16,
        alignStep = 32,
        overrideLength = false,
        frameCount = null,
        overrideFps = false,
        fps = null,
    } = options;

    const shouldAlign =
        align32 !== undefined
            ? align32 !== false
            : align16 !== undefined
              ? align16 !== false
              : true;

    const baseResult = buildExecutablePrompt(baseApiPrompt, {
        positiveSlotId,
        positivePrompt,
        extraPositiveSlotIds,
        customTextValues,
        paramOverrides,
        nodeSchemas,
        randomizeSeed,
        fixedSeed,
        overrideSize: false,
    });

    const prompt = baseResult.prompt;
    const targets = detectVideoWorkflowTargets(prompt);

    // 1. 注入首帧输入图片
    let appliedInputNodeId = '';
    if (inputImagePath) {
        let targetNodeId = inputImageNodeId && prompt[inputImageNodeId]?.inputs ? String(inputImageNodeId) : '';
        if (!targetNodeId && targets.imageInputNodes.length > 0) {
            targetNodeId = targets.imageInputNodes[0].nodeId;
        }
        if (targetNodeId && prompt[targetNodeId]?.inputs) {
            prompt[targetNodeId].inputs.image = inputImagePath;
            appliedInputNodeId = targetNodeId;
        }
    }
    const appliedReferenceImages = Array.isArray(referenceImages)
        ? applyReferenceImagesToPrompt(prompt, {
            selectedImages: referenceImages,
            allowEmptySelection: true,
            protectedLoadImageNodeId: appliedInputNodeId,
            protectedLoadImageNodeIds: protectedFrameNodeIds,
        }).appliedImages
        : [];
    for (const { nodeId, inputKey, path } of mediaAssignments) {
        const node = prompt[nodeId];
        if (!node?.inputs) throw new Error(`工作流的文件输入节点 #${nodeId} 已不存在。`);
        node.inputs[inputKey] = path;
    }

    // 2. 覆盖视频分辨率（默认按 32 倍数对齐，兼容 Wan/Hunyuan/LTX/CogVideoX）
    let appliedSize = null;
    if (overrideSize && Number(width) > 0 && Number(height) > 0) {
        const step = Math.max(1, Number(alignStep) || 32);
        const finalW = shouldAlign ? snapToMultiple(width, step, 480) : Math.max(64, Math.round(Number(width)));
        const finalH = shouldAlign ? snapToMultiple(height, step, 832) : Math.max(64, Math.round(Number(height)));
        for (const t of targets.sizeTargets) {
            const node = prompt[t.nodeId];
            if (!node?.inputs) continue;
            node.inputs.width = finalW;
            node.inputs.height = finalH;
            appliedSize = { width: finalW, height: finalH };
        }
    }

    // 3. 按需覆盖视频帧数
    let appliedLength = null;
    if (overrideLength && Number(frameCount) > 0) {
        const lenVal = Math.max(1, Math.round(Number(frameCount)));
        for (const ft of targets.frameTargets) {
            const node = prompt[ft.nodeId];
            if (node?.inputs && typeof node.inputs[ft.inputKey] === 'number') {
                node.inputs[ft.inputKey] = lenVal;
                appliedLength = lenVal;
            }
        }
    }

    // 4. 按需覆盖视频帧率
    let appliedFps = null;
    if (overrideFps && Number(fps) > 0) {
        const fpsVal = Math.max(1, Math.round(Number(fps) * 100) / 100);
        for (const ft of targets.fpsTargets) {
            const node = prompt[ft.nodeId];
            if (node?.inputs && typeof node.inputs[ft.inputKey] === 'number') {
                node.inputs[ft.inputKey] = fpsVal;
                appliedFps = fpsVal;
            }
        }
    }

    wrapArrayWidgetValues(prompt);

    return {
        prompt,
        appliedSeed: baseResult.appliedSeed,
        appliedSize,
        appliedInputNodeId,
        appliedReferenceImages,
        appliedLength,
        appliedFps,
        injectedSlots: baseResult.injectedSlots,
        appliedOverrides: baseResult.appliedOverrides,
    };
}
