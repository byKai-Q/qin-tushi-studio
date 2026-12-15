import path from 'node:path';
import {
    TELA_OPTIONAL_PARAMS, TELA_SAMPLERS, hasTelaRefMod, parseTelaCustomParams, parseTelaOptionalParamValue, telaParamAvailable,
} from '../public/js/core/tela-optional-params.js';

export function parseTelaVersion(text) {
    const match = /\bv?(\d+)\.(\d+)\.(\d+)\b/i.exec(String(text || ''));
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function telaVersionAtLeast(text, major, minor = 0, patch = 0) {
    const parsed = parseTelaVersion(text);
    if (!parsed) return false;
    const [a, b, c] = parsed;
    if (a !== major) return a > major;
    if (b !== minor) return b > minor;
    return c >= patch;
}

export function telaError(message, statusCode = 400) {
    return Object.assign(new Error(message), { statusCode });
}

export const shellQuote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";

export function telaPathExpression(value) {
    return value === '~' ? '"$HOME"' : value.startsWith('~/') ? '"$HOME"/' + shellQuote(value.slice(2)) : shellQuote(value);
}

function choose(value, allowed, fallback, label) {
    const actual = value === '' || value == null ? fallback : value;
    if (!allowed.includes(actual)) throw telaError(`${label}不在支持范围内`);
    return actual;
}

function number(value, fallback, min, max, label, whole = true) {
    const actual = value === '' || value == null ? fallback : Number(value);
    if (!Number.isFinite(actual) || (whole && !Number.isInteger(actual)) || actual < min || actual > max) {
        throw telaError(`${label}须在 ${min} 到 ${max} 之间`);
    }
    return actual;
}

export function textField(value, max = 4096, label = '路径') {
    if (value == null) return '';
    if (typeof value !== 'string' || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw telaError(`${label}格式无效`);
    return value.trim();
}

export function comfyTarget(input) {
    if (!input) return '';
    let url;
    try { url = new URL(input); } catch { throw telaError('ComfyUI 地址无效'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw telaError('ComfyUI 地址须为不含凭据的 HTTP(S) 地址');
    }
    return url.href.replace(/\/+$/, '');
}

export function parseTelaConfig(body, fallbackComfy = '') {
    const mode = choose(body.mode, ['local', 'ssh'], 'local', '连接方式');
    const config = {
        mode,
        executable: textField(body.executable, 4096, 'Tela 可执行文件') || 'tela',
        modelsDir: textField(body.modelsDir, 4096, '模型目录'),
        environment: textField(body.environment, 4096, '环境激活脚本'),
        servePort: number(body.servePort, 8765, 1, 65535, 'Tela 服务端口'),
        comfyUrl: comfyTarget(body.comfyUrl ?? fallbackComfy),
        shareGpu: body.shareGpu !== false,
    };
    if (mode === 'ssh') Object.assign(config, {
        sshHost: textField(body.sshHost, 255, 'SSH 主机或别名'),
        sshUser: textField(body.sshUser, 100, 'SSH 用户'),
        sshPort: number(body.sshPort, 0, 0, 65535, 'SSH 端口') || '',
        identityFile: textField(body.identityFile, 4096, 'SSH 私钥路径'),
        hostFingerprint: textField(body.hostFingerprint, 100, 'SSH 主机指纹'),
    });
    if (mode === 'ssh' && !/^[\w.:[\]%-]+$/.test(config.sshHost)) throw telaError('请填写 SSH 主机或 OpenSSH Host 别名');
    if (config.sshUser && !/^[\w.@-]+$/.test(config.sshUser)) throw telaError('SSH 用户名格式无效');
    if (config.hostFingerprint && !/^SHA256:[A-Za-z0-9+/]{43}=?$/.test(config.hostFingerprint)) throw telaError('SSH 主机指纹须为 SHA256 格式');
    return config;
}

export const assetTypes = Object.freeze({
    '.png': ['image', 'image/png'], '.jpg': ['image', 'image/jpeg'], '.jpeg': ['image', 'image/jpeg'],
    '.webp': ['image', 'image/webp'], '.bmp': ['image', 'image/bmp'],
    '.mp4': ['video', 'video/mp4'], '.mov': ['video', 'video/quicktime'], '.mkv': ['video', 'video/x-matroska'],
    '.webm': ['video', 'video/webm'], '.avi': ['video', 'video/x-msvideo'],
    '.wav': ['audio', 'audio/wav'], '.mp3': ['audio', 'audio/mpeg'], '.flac': ['audio', 'audio/flac'],
    '.ogg': ['audio', 'audio/ogg'], '.m4a': ['audio', 'audio/mp4'],
});

export const assetIdPattern = /^[a-f0-9-]{36}\.[a-z0-9]+$/;

function modelFile(value, label) {
    const file = textField(value, 4096, label).replaceAll('\\', '/');
    if (file && (!/\.safetensors$/i.test(file) || /[:@]/.test(file) || file.startsWith('/') ||
        file.split('/').some(piece => !piece || piece === '.' || piece === '..'))) {
        throw telaError(`${label}须为模型目录内的 .safetensors 路径`);
    }
    return file;
}

const MAX_PROMPT_BYTES = 120_000;
// Tela v0.4.36 起单次 Ref2VA 渲染最多接收 16 段参考视频（引擎 k_max_guides），图片 5 张、音频 1 条沿用既有限制。
const MAX_REF_VIDEOS = 16;
const MAX_REF_ASSETS = 5 + MAX_REF_VIDEOS + 1;
// 这些选项由 Tela serve 在常驻进程层面管理，v0.5 / v0.5.21 起请求里携带会被拒绝（HTTP 400）。
const SERVE_STARTUP_ONLY_OPTIONS = Object.freeze(['reset', 'device', 'models', 'spill_dir', 'ram_budget']);

function parseCustomParams(raw, options) {
    try { return parseTelaCustomParams(raw, options); }
    catch (error) { throw telaError(error.message); }
}

function parseOptionalParams(raw, mode, imageOutput) {
    if (raw == null) return [];
    if (!Array.isArray(raw) || raw.length > TELA_OPTIONAL_PARAMS.length) throw telaError('可选参数列表无效');
    const params = [];
    const used = new Set();
    for (const entry of raw) {
        const param = entry && TELA_OPTIONAL_PARAMS.find(item => item.key === entry.key);
        if (!param || used.has(param.key)) throw telaError('可选参数不受支持或重复');
        if (!telaParamAvailable(param, mode, imageOutput)) throw telaError(`${param.label}不适用于当前模式`);
        used.add(param.key);
        let value;
        try { value = parseTelaOptionalParamValue(param.key, entry.value); }
        catch (error) { throw telaError(error.message); }
        if (param.key !== 'prompt-neg' || value) params.push({ key: param.key, value });
    }
    return params;
}

export const TELA_MODES = Object.freeze(['fl2va', 'ref2va', 'remake', 'inpaint', 'image']);
const kindOfAsset = id => assetTypes[path.extname(id)]?.[0];

/** 渲染结果是图片还是视频：H3 图像模式、以及画布为图片的局部重绘输出图片。 */
export function telaOutputKind(form) {
    return form.mode === 'image' || (form.mode === 'inpaint' && kindOfAsset(form.canvas) === 'image') ? 'image' : 'video';
}

function parsePins(value) {
    if (value == null || value === '' || (Array.isArray(value) && !value.length)) return '';
    const items = Array.isArray(value) ? value.map(String) : String(value).split(',').map(item => item.trim());
    const indexes = items.map(item => /^\d{1,6}$/.test(item) ? Number(item) : NaN);
    if (items.length > 5 || indexes.some(Number.isNaN) || new Set(indexes).size !== indexes.length) {
        throw telaError('定位帧请填写不重复的帧序号，用英文逗号分隔，最多 5 个');
    }
    return indexes.join(',');
}

export function parseTelaRender(body) {
    const mode = choose(body.mode, TELA_MODES, 'fl2va', '生成模式');
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt || prompt.includes('\0') || Buffer.byteLength(prompt) > MAX_PROMPT_BYTES) throw telaError('请填写有效的提示词（至多 120 KB）');
    // Remake 与局部重绘默认沿用输入素材的尺寸与帧数，其余模式必须给出具体尺寸。
    const autoSize = ['remake', 'inpaint'].includes(mode) && body.autoSize !== false;
    const width = autoSize ? 0 : number(body.width, 736, 32, 8192, '宽度');
    const height = autoSize ? 0 : number(body.height, 1024, 32, 8192, '高度');
    if (width % 32 || height % 32) throw telaError('宽高必须为 32 的倍数');
    const audio = choose(body.audio, ['generate', 'none', 'forced'], mode === 'remake' ? 'forced' : 'generate', '音频模式');
    const firstFrame = body.firstFrame || '';
    const lastFrame = body.lastFrame || '';
    const canvas = body.canvas || '';
    const mask = body.mask || '';
    const refs = body.refs ?? [];
    if (!Array.isArray(refs) || refs.length > MAX_REF_ASSETS ||
        [...refs, firstFrame, lastFrame, canvas, mask].filter(Boolean).some(id => typeof id !== 'string' || !assetIdPattern.test(id))) {
        throw telaError('参考素材无效');
    }
    const kinds = refs.map(kindOfAsset);
    const count = kind => kinds.filter(item => item === kind).length;
    if (kinds.includes(undefined) || count('image') > 5 || count('video') > MAX_REF_VIDEOS || count('audio') > 1 ||
        [firstFrame, lastFrame].filter(Boolean).some(id => kindOfAsset(id) !== 'image')) {
        throw telaError(`首尾帧须为图片，多参考模式最多 5 张图、${MAX_REF_VIDEOS} 段参考视频和 1 条音频`);
    }
    if (mode !== 'inpaint' && (canvas || mask)) throw telaError('画布与蒙版仅用于局部重绘模式');
    if (['fl2va', 'ref2va'].includes(mode) === false && (firstFrame || lastFrame)) throw telaError('首尾帧仅用于 FL2VA 模式');
    if (mode === 'fl2va' && refs.length || mode === 'ref2va' && (firstFrame || lastFrame || !refs.length)) {
        throw telaError('首尾帧和多参考素材属于不同模式，多参考模式至少需要一项素材');
    }
    if (mode === 'remake' && (count('video') !== 1 || count('audio'))) {
        throw telaError('Viggle Remake 需要恰好 1 段动作引导视频，不使用参考音频');
    }
    if (mode === 'inpaint') {
        if (!['image', 'video'].includes(kindOfAsset(canvas)) || !['image', 'video'].includes(kindOfAsset(mask))) {
            throw telaError('局部重绘需要选择画布（图片或视频）和蒙版（图片或视频）');
        }
        if (count('video')) throw telaError('局部重绘的参考素材只能是图片和音频');
    }
    if (mode === 'image' && (count('video') || count('audio'))) throw telaError('H3 图像模式的参考素材只能是图片');
    if (audio === 'forced' && !kinds.includes('video') && !kinds.includes('audio')) throw telaError('沿用音频需要引导视频或参考音频');
    const loras = body.loras ?? [];
    if (!Array.isArray(loras) || loras.length > 64 || loras.some(lora => !lora || typeof lora !== 'object')) throw telaError('LoRA 列表无效');
    const shift = textField(String(body.shift ?? ''), 40, 'Shift');
    if (shift && (!/^\d+(?:\.\d+)?\/\d+(?:\.\d+)?$/.test(shift) || shift.split('/').some(value => Number(value) <= 0))) {
        throw telaError('Shift 请输入视频/音频两项正数，例如 12/3');
    }
    const sparkInput = typeof body.spark === 'boolean' ? (body.spark ? 'on' : 'off') : body.spark;
    const refCache = choose(body.refCache, ['off', 'auto', 'dna'], 'off', '参考素材缓存');
    if (mode !== 'ref2va' && refCache !== 'off') throw telaError('参考素材缓存仅用于 Ref2VA 模式');
    const imageOutput = mode === 'image' || (mode === 'inpaint' && kindOfAsset(canvas) === 'image');
    const frames = imageOutput ? 1 : number(body.frames, ['remake', 'inpaint'].includes(mode) ? 0 : 73, 0, 100000, '帧数');
    if (!imageOutput && frames > 0 && frames < 5) throw telaError('帧数须为 0（自动）或至少 5 帧');
    const extraParams = parseOptionalParams(body.extraParams, mode, imageOutput);
    const customParams = parseCustomParams(body.customParams, { mode, imageOutput, extraParams, refCache });
    if (mode === 'remake' && !count('image') && !hasTelaRefMod({ extraParams, customParams })) {
        throw telaError('Viggle Remake 需要至少一张角色图，或在进阶参数里填写 RefMod');
    }
    const pins = parsePins(body.pins);
    if (pins && mode !== 'remake') throw telaError('定位帧仅用于 Viggle Remake 模式');
    if (pins && pins.split(',').length > count('image')) throw telaError('定位帧数量不能超过角色图数量');
    const keyframeUntil = body.keyframeUntil === '' || body.keyframeUntil == null ? null : number(body.keyframeUntil, 0.9, 0, 1, '关键帧范围', false);
    if (keyframeUntil !== null && mode !== 'remake') throw telaError('关键帧范围仅用于 Viggle Remake 模式');
    const denoise = body.denoise === '' || body.denoise == null ? 1 : number(body.denoise, 1, 0.01, 1, '去噪强度', false);
    if (denoise !== 1 && mode !== 'inpaint') throw telaError('去噪强度仅用于局部重绘模式');
    const form = {
        mode, prompt, width, height, autoSize, audio, firstFrame, lastFrame, refs, canvas, mask,
        frames,
        seed: number(body.seed, -1, -1, Number.MAX_SAFE_INTEGER, '种子'),
        sampler: choose(body.sampler, TELA_SAMPLERS, mode === 'remake' ? 'euler' : 'lcm', '采样器'),
        cfg: number(body.cfg, 1, 0, 100, 'CFG', false),
        steps: body.steps === '' || body.steps == null ? null : number(body.steps, 6, 1, 10000, '步数'),
        // Remake 预设自带采样器与 CFG，只有明确勾选覆盖才会下发。
        samplingOverride: mode !== 'remake' || body.samplingOverride === true,
        shift,
        spark: choose(sparkInput, ['on', 'off', 'auto'], 'auto', 'Spark 设置'),
        windowFrames: number(body.windowFrames, 0, 0, 100000, '滑窗帧数'),
        crf: number(body.crf, 16, 0, 51, 'CRF'),
        quant: choose(body.quant, ['auto', 'bf16', 'int8', 'w4a4', 'w4a8', 'nvfp4', 'nvfp4a8'], 'auto', 'DiT 量化'),
        attentionQuant: choose(body.attentionQuant, ['auto', 'fp4'], 'auto', '注意力量化'),
        refCache,
        remakeKind: choose(body.remakeKind, ['swap', 'edit'], 'swap', 'Remake 类型'),
        pins, keyframeUntil, denoise,
        diffDiffusion: choose(body.diffDiffusion, ['auto', 'on', 'off'], 'auto', '差分扩散'),
        facefix: body.facefix === true,
        maskInvert: body.maskInvert === true,
        maskGrow: number(body.maskGrow, 0, 0, 512, '蒙版扩张'),
        maskFeather: number(body.maskFeather, 0, 0, 512, '蒙版羽化'),
        extraParams,
        customParams,
        checkpoint: modelFile(body.checkpoint, '主模型'),
        loras: loras.map(lora => ({
            path: modelFile(lora.path, 'LoRA'),
            weight: number(lora.weight, 1, -100, 100, 'LoRA 权重', false),
            mode: choose(lora.mode, ['fold', 'branch'], 'branch', 'LoRA 模式'),
        })).filter(lora => lora.path),
    };
    if ((form.facefix || form.diffDiffusion !== 'auto' || form.maskInvert || form.maskGrow || form.maskFeather) && mode !== 'inpaint') {
        throw telaError('FaceFix、差分扩散和蒙版调整仅用于局部重绘模式');
    }
    return form;
}

// 各模式的默认主模型文件名与兜底匹配规则。remake 按 swap / edit 区分。
function checkpointRule(form) {
    const kind = form.remakeKind;
    return {
        fl2va: ['minimax-h3-fl2va-int4.safetensors', /fl2v/i],
        ref2va: ['minimax-h3-ref2va-int4.safetensors', /ref2v/i],
        inpaint: ['minimax-h3-ref2va-int4.safetensors', /ref2v/i],
        remake: [`viggle-remake-${kind}-int4.safetensors`, new RegExp(`viggle[-_]remake[-_]${kind}`, 'i')],
        image: ['minimax-h3-image-int4.safetensors', /h3[-_]image|image[-_]h3/i],
    }[form.mode];
}

function chooseCheckpoint(form, models) {
    if (form.checkpoint) return form.checkpoint;
    const [name, pattern] = checkpointRule(form);
    const files = models.checkpoints ?? [];
    return files.find(file => path.posix.basename(file).toLowerCase() === name) || files.find(file => pattern.test(file)) || name;
}

// 蒙版规格：路径之后按需追加 :invert、:grow=N、:feather=N。
function maskSpec(form, file) {
    return [file, form.maskInvert && 'invert', form.maskGrow && `grow=${form.maskGrow}`, form.maskFeather && `feather=${form.maskFeather}`]
        .filter(Boolean).join(':');
}

export function buildTelaRender(form, config, paths, models = {}) {
    const checkpoint = chooseCheckpoint(form, models);
    const resolveWeight = file => paths.models && file.includes('/') ? paths.join(paths.models, file) : file;
    const checkpointPath = resolveWeight(checkpoint);
    const loras = ['none', ...form.loras.map(lora => `${resolveWeight(lora.path)}:${lora.weight}:${lora.mode}`)];
    const output = telaOutputKind(form);
    const isImage = output === 'image';
    const out = isImage ? paths.out.replace(/\.mp4$/i, '.png') : paths.out;
    const first = form.firstFrame ? paths.asset(form.firstFrame) : '';
    const last = form.lastFrame ? paths.asset(form.lastFrame) : '';
    let refs = form.refs.map(paths.asset);
    if (form.mode === 'remake') {
        // Remake 的参考顺序固定为 [动作引导视频, 角色图…]，不依赖界面里的添加顺序。
        const kindAt = index => kindOfAsset(form.refs[index]);
        const order = [...form.refs.keys()].sort((a, b) => (kindAt(a) === 'video' ? 0 : 1) - (kindAt(b) === 'video' ? 0 : 1));
        refs = order.map(index => refs[index]);
    }
    // 模型目录只通过命令行 --models 和 serve 启动参数传递。Tela v0.5 起，请求里的 options 带 models 会被拒绝。
    const options = [`checkpoint=${checkpointPath}`, ...loras.map(lora => `lora=${lora}`)];
    const params = [...(form.extraParams ?? []), ...(form.customParams ?? [])];
    const args = ['render'];
    if (paths.models) args.push('--models', paths.models);
    args.push('--checkpoint', checkpointPath);
    for (const lora of loras) args.push('--lora', lora);
    if (form.mode === 'remake' && !params.some(item => item.key === 'preset')) args.push('--preset', 'viggle-remake');
    if (form.quant !== 'auto') {
        options.push(`quant=dit=${form.quant}`);
        args.push('--quant', `dit=${form.quant}`);
    }
    if (form.attentionQuant === 'fp4') {
        options.push('quant=attn=fp4');
        args.push('--quant', 'attn=fp4');
    }
    if (form.shift) options.push(`shift=${form.shift}`), args.push('--shift', form.shift);
    if (form.spark !== 'auto') options.push(`spark=${form.spark}`), args.push('--spark', form.spark);
    const data = { prompt: form.prompt, seed: form.seed, options };
    if (form.mode === 'remake') data.preset = 'viggle-remake';
    if (!isImage) Object.assign(data, { out, frames: form.frames, audio: form.audio, crf: form.crf, window_frames: form.windowFrames });
    if (form.width && form.height) data.width = form.width, data.height = form.height;
    args.push(...(form.width && form.height ? ['--width', form.width, '--height', form.height] : []),
        '--frames', isImage ? 1 : form.frames, '--seed', form.seed);
    if (!isImage) args.push('--audio', form.audio, '--crf', form.crf);
    const sampler = params.find(item => item.key === 'sampler')?.value;
    if (form.samplingOverride) {
        data.cfg = form.cfg;
        args.push('--cfg', form.cfg);
        if (form.steps !== null) data.steps = form.steps, args.push('--steps', form.steps);
    }
    // 用户手填新版采样器时只发送一次，不连带覆盖 Remake 预设的 CFG 和步数。
    if (form.samplingOverride || sampler) {
        data.sampler = sampler || form.sampler;
        args.push('--sampler', data.sampler);
    }
    if (!isImage && form.windowFrames) args.push('--window-frames', form.windowFrames);
    if (form.mode === 'ref2va' && ['auto', 'dna'].includes(form.refCache)) {
        data.ref_cache = form.refCache;
        args.push('--ref-cache', form.refCache);
    }
    if (form.mode === 'remake') {
        if (form.pins) data.pins = form.pins, args.push('--pins', form.pins);
        if (form.keyframeUntil !== null) data.keyframe_until = form.keyframeUntil, args.push('--keyframe-until', form.keyframeUntil);
    }
    if (form.mode === 'inpaint') {
        const canvasPath = paths.asset(form.canvas);
        const mask = maskSpec(form, paths.asset(form.mask));
        const extras = [['canvas', canvasPath], ['mask', mask]];
        if (form.denoise !== 1) extras.push(['denoise', form.denoise]);
        if (form.diffDiffusion !== 'auto') extras.push(['diff-diffusion', form.diffDiffusion]);
        if (form.facefix) extras.push(['facefix', 'on']);
        for (const [key, value] of extras) options.push(`${key}=${value}`), args.push(`--${key}`, value);
    }
    // 自定义行和下拉框共享已知参数的协议映射，未收录的选项仍按填写顺序转发。
    for (const { key, value } of params) {
        if (key === 'sampler') continue;
        if (key === 'prompt-neg') {
            data.prompt_neg = value;
            args.push('--prompt-neg', '@' + paths.negativePrompt);
        } else if (key.startsWith('quant-') && TELA_OPTIONAL_PARAMS.some(item => item.key === key)) {
            const quant = `${key.slice('quant-'.length)}=${value}`;
            options.push(`quant=${quant}`);
            args.push('--quant', quant);
        } else if (key === 'refmod' || key === 'dial') {
            // RefMod 与 Dial 均可重复传入，逐项转发。none 表示清除预设里的模块。
            for (const item of value.split(',')) {
                options.push(`${key}=${item}`);
                args.push(`--${key}`, item);
            }
        } else if (key === 'preset') {
            data.preset = value;
            args.push('--preset', value);
        } else if (value === '') {
            options.push(`${key}=on`);
            args.push(`--${key}`);
        } else {
            if (['vram-budget', 'window-overlap', 'window-rope', 'window-blend', 'pix-fmt', 'gpu-limit', 'ref-cache'].includes(key)) {
                data[key.replaceAll('-', '_')] = value;
            } else {
                options.push(`${key}=${value}`);
            }
            args.push(`--${key}`, value);
        }
    }
    if (first) data.first_frame = first, args.push('--first-frame', first);
    if (last) data.last_frame = last, args.push('--last-frame', last);
    if (refs.length) data.refs = refs;
    for (const ref of refs) args.push('--ref', ref);
    if (isImage) data.response_format = 'b64_json';
    args.push('--prompt', '@' + paths.prompt, '-o', out);
    // 保险：任何启动期专属选项都不允许进入 HTTP 请求。
    data.options = options.filter(option =>
        !SERVE_STARTUP_ONLY_OPTIONS.includes(option.split('=')[0].trim().toLowerCase().replaceAll('-', '_')));
    const quote = config.mode === 'local' && process.platform === 'win32'
        ? value => "'" + String(value).replaceAll("'", "''") + "'"
        : shellQuote;
    const command = (config.mode === 'local' && process.platform === 'win32' ? '& ' : '') +
        [config.executable, ...args].map(quote).join(' ');
    // endpoint：serve 的 HTTP 路径。视频走异步 /v1/videos，图片是同步接口，带参考图时使用 edits。
    const endpoint = isImage ? (form.mode === 'image' && refs.length ? '/v1/images/edits' : '/v1/images/generations') : '/v1/videos';
    return { data, args, command, checkpoint, startupArgs: ['--checkpoint', checkpointPath, '--lora', 'none'], endpoint, output, out };
}

// ---- RefMod 预编码：tela refmod --ref … -o <名称> ----
const REFMOD_NAME = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,127}$/u;
const MAX_REFMOD_REFS = 8;

export function parseRefModBuild(body) {
    const name = textField(body.name, 128, 'RefMod 名称');
    if (!REFMOD_NAME.test(name) || ['none', 'off'].includes(name.toLowerCase())) {
        throw telaError('RefMod 名称须以字母或数字开头，只含字母、数字、点、下划线和连字符');
    }
    const refs = body.refs;
    if (!Array.isArray(refs) || !refs.length || refs.length > MAX_REFMOD_REFS ||
        refs.some(id => typeof id !== 'string' || !assetIdPattern.test(id) || !kindOfAsset(id)) || new Set(refs).size !== refs.length) {
        throw telaError(`请选择 1 到 ${MAX_REFMOD_REFS} 个不重复的图片、视频或音频素材`);
    }
    const mask = body.mask || '';
    if (mask && (typeof mask !== 'string' || !assetIdPattern.test(mask) || kindOfAsset(mask) !== 'image')) throw telaError('蒙版须为图片素材');
    // 文本值以 - 开头会被命令行误当成选项，这里统一拒绝。
    const safeText = (value, max, label) => {
        const text = textField(value, max, label);
        if (text.startsWith('-')) throw telaError(`${label}不能以 - 开头`);
        return text;
    };
    const concept = safeText(body.concept, 40, '概念类型');
    if (concept && !/^[\w -]+$/u.test(concept)) throw telaError('概念类型只能包含字母、数字、空格、下划线和连字符');
    const retention = textField(String(body.retention ?? ''), 40, '保留强度');
    if (retention && !/^(?:0(?:\.\d+)?|1(?:\.0+)?|fully_preserved|partially_preserved|attribute_transfer|weak_reference)$/.test(retention)) {
        throw telaError('保留强度须为 0 到 1 的数值，或 fully_preserved、partially_preserved、attribute_transfer、weak_reference');
    }
    const size = textField(String(body.size ?? ''), 20, '编码尺寸');
    if (size && !/^(?:\d{2,5}x\d{2,5}|\d+(?:\.\d+)?mp)$/i.test(size)) throw telaError('编码尺寸请填写 宽x高（如 736x1024）或像素量（如 0.57mp）');
    return {
        name, refs, mask, concept, retention, size,
        label: safeText(body.label, 100, '显示名称'),
        description: safeText(body.description, 500, '描述'),
        dtype: choose(body.dtype, ['', 'f32', 'f16', 'bf16'], '', '数据精度'),
        frames: body.frames === '' || body.frames == null ? 0 : number(body.frames, 0, 1, 1000, '视频帧数上限'),
        maxSeconds: body.maxSeconds === '' || body.maxSeconds == null ? 0 : number(body.maxSeconds, 0, 0.1, 600, '音频时长上限', false),
        overwrite: body.overwrite === true,
    };
}

export function buildRefModArgs(form, modelsDir, asset) {
    const args = ['refmod'];
    if (modelsDir) args.push('--models', modelsDir);
    for (const id of form.refs) args.push('--ref', asset(id));
    args.push('-o', form.name);
    if (form.label) args.push('--name', form.label);
    if (form.concept) args.push('--concept', form.concept);
    if (form.description) args.push('--description', form.description);
    if (form.mask) args.push('--mask', asset(form.mask));
    if (form.retention) args.push('--retention', form.retention);
    if (form.maxSeconds) args.push('--max-seconds', form.maxSeconds);
    if (form.frames) args.push('--frames', form.frames);
    if (form.dtype) args.push('--dtype', form.dtype);
    if (form.size) args.push('--size', form.size);
    return args;
}
