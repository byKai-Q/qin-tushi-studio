// Tela v0.5.1 可选渲染参数，由画布与服务端共同使用。向下兼容 v0.4.x 的参数写法。
// modes：仅在这些模式显示；videoOnly：图像输出（H3 图像、静帧重绘）不使用，视频专属。
// 判断入口见文件末尾的 telaParamAvailable。
export const TELA_OPTIONAL_PARAMS = Object.freeze([
    {
        key: 'prompt-neg', label: '负面提示词', type: 'textarea', defaultValue: '',
        description: 'CFG 大于 1 时生效，填写希望排除的画面内容或特征。', placeholder: '填写负面提示词',
    },
    {
        key: 'knots', label: '自定义采样调度', type: 'text', defaultValue: '1,0.972973,0.923077,0.8,0.571429,0.333333,0',
        description: '填写 0 到 1 的严格递减序列，覆盖步数设置。建议以 0 结尾。', placeholder: '1,0.8,0.5,0',
    },
    {
        key: 'step-cache', label: '采样步缓存', type: 'select', defaultValue: 'off',
        description: '复用采样过程中的中间计算，加速推理。效果取决于采样调度。',
        choices: [['off', '关闭'], ['reuse', 'Reuse'], ['tea', 'TeaCache'], ['taylor', 'Taylor'], ['reuse+tea', 'Reuse + TeaCache'], ['reuse+taylor', 'Reuse + Taylor']],
    },
    {
        key: 'step-cache-thresh', label: '采样缓存阈值', type: 'number', defaultValue: 0.22, min: 0, step: 'any',
        description: '缓存复用的阈值，必须大于 0。提高阈值可能增加加速幅度及结果偏差。',
    },
    {
        key: 'step-cache-alpha', label: 'Taylor 缓存系数', type: 'number', defaultValue: -0.15, min: -1, max: 2, step: 'any',
        description: 'Taylor 缓存模式的预测系数。',
    },
    {
        key: 'ref-tokens', label: '参考素材 Token 剪枝', type: 'text', defaultValue: 'full', modes: ['ref2va'],
        description: 'full 保留全部参考 Token，codec 或 pcrg 可剪枝引导视频 Token。非均匀参考剪枝与实际滑窗生成不兼容。',
        placeholder: 'full、codec:0.7 或 pcrg:0.7:0.4',
    },
    {
        key: 'ref-vlm-drop', label: '视觉编码参考 Token 剪枝', type: 'select', defaultValue: 'on', modes: ['ref2va'],
        description: '使用 codec 参考剪枝时，控制视觉语言模型侧是否同步剪枝。',
        choices: [['on', '开启'], ['off', '关闭']],
    },
    {
        key: 'spark-topk', label: 'Spark 注意力保留比例', type: 'number', defaultValue: 0.2, min: 0, max: 1, step: 'any',
        description: '保留的注意力比例，取值大于 0 且小于 1。更低通常更快，也可能影响保真度。',
    },
    {
        key: 'spark-warmup', label: 'Spark 预热比例', type: 'number', defaultValue: 0.2, min: 0, max: 1, step: 'any',
        description: '前多少比例的采样步使用完整注意力进行预热。',
    },
    {
        key: 'spark-min-rows', label: 'Spark 启用行数阈值', type: 'number', defaultValue: 12288, min: 0, max: 2147483647, step: 1,
        description: '达到指定注意力行数才启用 Spark，较小值可让短视频也使用稀疏注意力。',
    },
    {
        key: 'cuda-graph', label: 'CUDA Graph 加速', type: 'select', defaultValue: 'off',
        description: '捕获并复用固定形状的 DiT CUDA 计算图。自动模式适用于不超过 16384 个 Token 的输入。',
        choices: [['off', '关闭'], ['on', '开启'], ['auto', '自动']],
    },
    {
        key: 'vram-budget', label: '显存预算', type: 'text', defaultValue: 'auto',
        description: '限制 Tela 显存预算，可填写 auto 或带单位的正数。', placeholder: 'auto、16gb 或 24576mb',
    },
    {
        key: 'qkv-chunk', label: 'QKV 分块大小', type: 'text', defaultValue: 'auto',
        description: '自动分块、关闭分块，或填写 64 的正整数倍，可降低较长序列的内存压力。', placeholder: 'auto、off 或 4096',
    },
    {
        videoOnly: true, key: 'window-overlap', label: '滑窗重叠帧数', type: 'number', defaultValue: 0, min: 0, max: 2147483647, step: 1,
        description: '相邻时间窗用于衔接的重叠帧数，0 表示自动处理。',
    },
    {
        videoOnly: true, key: 'window-blend', label: '滑窗融合模式', type: 'select', defaultValue: 'auto',
        description: '控制相邻窗口的重叠帧融合方式。自动模式根据生成类型选择。预热联合修整（Tela v0.4.33 起）先逐窗预热再整体融合，接缝跳变更小。',
        choices: [['auto', '自动'], ['average', '平均融合'], ['pin', '固定衔接帧'],
            ['warmup', '预热 + 联合修整'], ['warmup:4:5', '预热 4 步，携带 5 帧']],
    },
    {
        videoOnly: true, key: 'window-rope', label: '滑窗 RoPE 位置编码', type: 'select', defaultValue: 'local',
        description: '每个窗口独立计算位置编码，或使用全局时间位置编码。',
        choices: [['local', '局部'], ['global', '全局']],
    },
    {
        key: 'quant-attn-dense', label: '完整注意力量化', type: 'select', defaultValue: 'fp8',
        description: '覆盖上方注意力量化中的完整注意力设置，FP4 需要 Blackwell GPU。',
        choices: [['f16', 'FP16'], ['fp8', 'FP8'], ['int8', 'INT8'], ['fp4', 'FP4（Blackwell）']],
    },
    {
        key: 'quant-attn-sparse', label: '稀疏注意力量化', type: 'select', defaultValue: 'fp8',
        description: '覆盖上方注意力量化中的稀疏注意力设置，FP4 需要 Blackwell GPU。',
        choices: [['fp8', 'FP8'], ['int8', 'INT8'], ['fp4', 'FP4（Blackwell）']],
    },
    {
        key: 'quant-vae-video-enc', label: '视频 VAE 编码量化', type: 'select', defaultValue: 'int8',
        description: '控制视频参考素材编码的计算精度。', choices: [['int8', 'INT8'], ['fp16', 'FP16']],
    },
    {
        key: 'quant-vae-video-dec', label: '视频 VAE 解码量化', type: 'select', defaultValue: 'int8',
        description: '控制视频解码计算精度。INT8:BF16 在 INT8 解码中保留 BF16 关键层，INT4 需要 sm_86/89 GPU。Tela v0.5 起不再支持 TileShare。',
        choices: [['int8', 'INT8'], ['int8:bf16', 'INT8 + BF16 关键层'], ['int4', 'INT4（sm_86/89）']],
    },
    {
        key: 'quant-text', label: '文本编码器量化', type: 'select', defaultValue: 'auto',
        description: '自动模式在 Blackwell 上优先 NVFP4-AWQ，其次 W4A8 INT4，最后 INT8。降低精度可减少显存与内存占用，NVFP4 需要 sm_120/121。',
        choices: [['auto', '自动'], ['int8', 'INT8'], ['int4', 'INT4'], ['w4a8', 'W4A8（INT4 权重）'],
            ['nvfp4', 'NVFP4（Blackwell）'], ['nvfp4a8', 'NVFP4 A8（Blackwell）']],
    },
    {
        key: 'refmod', label: 'RefMod 参考模块', type: 'text', defaultValue: '',
        description: '使用 tela refmod 预先编码的可复用参考模块，免去每次重复编码参考图。多个模块用英文逗号分隔，每项为 名称[:强度[:份数]]，强度 0 到 1，份数 1 到 10，填 none 清除预设。',
        placeholder: 'dama:1.0:1 或 hero,scene:0.8',
    },
    {
        key: 'gpu-limit', label: 'GPU 占用上限', type: 'number', defaultValue: 100, min: 10, max: 100, step: 1,
        description: '按闭环方式限制渲染的 GPU 占空比（百分比），与 ComfyUI 或其他程序共用显卡时可降低占用，100 表示不限制。Tela v0.4.35 起支持。',
    },
    {
        videoOnly: true, key: 'pix-fmt', label: 'MP4 像素格式', type: 'select', defaultValue: 'yuv420p',
        description: 'yuv420p 兼容性更好，yuv444p 保留更多色度信息。',
        choices: [['yuv420p', 'YUV 4:2:0'], ['yuv444p', 'YUV 4:4:4']],
    },
]);

const MAX_PROMPT_BYTES = 120_000;
const decimalPattern = /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

function normalizedDecimal(text) {
    const value = decimalPattern.test(text) ? Number(text) : NaN;
    return Number.isFinite(Math.fround(value)) ? value : NaN;
}

function normalizeKnots(value) {
    const values = value.split(',').map(piece => normalizedDecimal(piece.trim()));
    if (values.length < 2 || values.length > 10_001 ||
        values.some((item, index) => !(item >= 0 && item <= 1) ||
            (index > 0 && !(Math.fround(item) < Math.fround(values[index - 1]))))) {
        throw new Error('自定义采样调度须为 0 到 1 的严格递减序列，至少包含两个值');
    }
    return values.join(',');
}

function normalizeRefTokens(value) {
    const [kind, drop, sigma, ...rest] = value.toLowerCase().split(':').map(piece => piece.trim());
    const dropValue = Math.fround(normalizedDecimal(drop));
    const sigmaValue = normalizedDecimal(sigma);
    const validDrop = drop === undefined || drop === '' || (dropValue > 0 && dropValue < 1);
    const validSigma = sigma === undefined || sigma === '' || (sigmaValue >= 0 && sigmaValue <= 1);
    if (['full', 'off'].includes(kind) && drop === undefined) return 'full';
    if (kind === 'codec' && sigma === undefined && (drop === 'threshold' || validDrop)) return drop ? `${kind}:${drop}` : kind;
    if (kind === 'pcrg' && !rest.length && validDrop && validSigma) {
        return sigma ? `${kind}:${drop || ''}:${sigma}` : drop ? `${kind}:${drop}` : kind;
    }
    throw new Error('参考素材 Token 剪枝须为 full、codec[:drop|threshold] 或 pcrg[:drop[:sigma]]，drop 在 0 和 1 之间，sigma 在 0 到 1 之间');
}

function normalizeVramBudget(value) {
    const low = value.toLowerCase();
    if (['auto', '0', 'off', 'none'].includes(low)) return 'auto';
    const match = low.match(/^((?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(gib|gb|mib|mb)$/i);
    if (match) {
        const amount = Number(match[1]);
        const gib = match[2].startsWith('g') ? amount : amount / 1024;
        if (gib > 0 && gib <= 1024) return `${amount}${match[2].startsWith('g') ? 'gb' : 'mb'}`;
    }
    throw new Error('显存预算须为 auto 或不超过 1024 GiB 的正数，例如 16gb、24576mb');
}

function normalizeQkvChunk(value) {
    const low = value.toLowerCase();
    if (low === 'auto') return low;
    if (['0', 'off', 'false'].includes(low)) return 'off';
    const size = /^\d+$/.test(low) ? Number(low) : NaN;
    if (Number.isInteger(size) && size >= 64 && size <= 2_147_483_647 && size % 64 === 0) return String(size);
    throw new Error('QKV 分块大小须为 auto、off 或 64 的正整数倍');
}

// Tela v0.5 起视频 VAE 解码不再支持 TileShare。旧版预设中保存的取值回退到同精度的普通解码。
const LEGACY_SELECT_VALUES = Object.freeze({
    'quant-vae-video-dec': Object.freeze({ 'int8:tile': 'int8', 'int4:tile': 'int4' }),
});

// RefMod 只允许使用 $TELA_MODELS/refmods 里的模块名，不接受路径，避免指向任意文件。
const REFMOD_ITEM = /^([\p{L}\p{N}][\p{L}\p{N}._-]{0,127})(?::([^:]*))?(?::([^:]*))?$/u;

function normalizeRefMod(value) {
    const low = value.toLowerCase();
    if (low === 'none' || low === 'off') return 'none';
    const items = value.split(',').map(piece => piece.trim());
    if (!items.length || items.length > 16) throw new Error('RefMod 最多填写 16 个模块');
    return items.map(item => {
        const match = REFMOD_ITEM.exec(item);
        if (!match || ['none', 'off'].includes(match[1].toLowerCase())) {
            throw new Error('RefMod 须为 名称[:强度[:份数]]，名称只能是 refmods 目录内的模块名，不接受路径');
        }
        const [, name, strength, copies] = match;
        if (strength !== undefined && strength !== '') {
            const parsed = normalizedDecimal(strength);
            if (!(parsed >= 0 && parsed <= 1)) throw new Error('RefMod 强度须在 0 到 1 之间');
        }
        if (copies !== undefined && copies !== '' && !(/^\d+$/.test(copies) && Number(copies) >= 1 && Number(copies) <= 10)) {
            throw new Error('RefMod 份数须为 1 到 10 的整数');
        }
        let text = name;
        if (strength !== undefined) text += `:${strength}`;
        if (copies !== undefined) text += `:${copies}`;
        return text;
    }).join(',');
}

/** 某个可选参数在指定模式下是否可用。imageOutput 为 true 时（H3 图像、静帧重绘）视频专属参数不可用。 */
export function telaParamAvailable(param, mode, imageOutput = false) {
    return (!param.modes || param.modes.includes(mode)) && !(param.videoOnly && imageOutput);
}

export function parseTelaOptionalParamValue(key, rawValue) {
    const param = TELA_OPTIONAL_PARAMS.find(item => item.key === key);
    if (!param) throw new Error('不受支持的可选参数');
    const { type, label } = param;
    if (type === 'select') {
        const value = LEGACY_SELECT_VALUES[key]?.[rawValue] ?? rawValue;
        if (!param.choices.some(([choice]) => choice === value)) throw new Error(`${label}不在支持范围内`);
        return value;
    }
    if (type === 'number') {
        const value = ['string', 'number'].includes(typeof rawValue) && String(rawValue).trim() ? Number(rawValue) : NaN;
        const precise = Math.fround(value);
        if (!Number.isFinite(precise) || (param.step === 1 && !Number.isInteger(value)) ||
            value < (param.min ?? -Infinity) || value > (param.max ?? Infinity) ||
            (key === 'spark-topk' && !(precise > 0 && precise < 1)) ||
            (key === 'step-cache-thresh' && !(precise > 0))) throw new Error(`${label}数值超出有效范围`);
        return value;
    }
    if (key === 'prompt-neg') {
        if (typeof rawValue !== 'string' || rawValue.includes('\0') || new TextEncoder().encode(rawValue).length > MAX_PROMPT_BYTES) {
            throw new Error('请填写有效的负面提示词（至多 120 KB）');
        }
        const value = rawValue.trim();
        if (value.startsWith('@')) throw new Error('负面提示词请直接填写文本');
        return value;
    }
    if (typeof rawValue !== 'string' || rawValue.length > (key === 'knots' ? MAX_PROMPT_BYTES : 4096) || /[\x00-\x1f\x7f]/.test(rawValue)) {
        throw new Error(`${label}格式无效`);
    }
    const value = rawValue.trim();
    if (!value) throw new Error(`${label}不能为空`);
    if (key === 'knots') return normalizeKnots(value);
    if (key === 'ref-tokens') return normalizeRefTokens(value);
    if (key === 'vram-budget') return normalizeVramBudget(value);
    if (key === 'qkv-chunk') return normalizeQkvChunk(value);
    if (key === 'refmod') return normalizeRefMod(value);
    return value;
}
