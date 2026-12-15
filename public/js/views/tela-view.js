import { getLanguage, t as tr } from '../i18n.js';
import { copyTextToClipboard, escapeHtml, formatGenerationDuration, inspectAndResizeImage, mountVideoThumbnails, renderVideoThumbnail } from '../canvas-utils.js';
import { icon } from '../icons.js';
import { store } from '../state.js';
import { studioApi } from '../api.js';
import { showToast } from '../ui-kit.js';
import { bindTrustHints } from './trust-dialog.js';
import { removeAfterExit } from '../motion.js';
import { requestTela, telaWorkspaceMediaPath, uploadTelaAsset } from '../core/tela-client.js';
import { computeTelaFrameSize, normalizeTelaFrameScale, telaStoryboardSizeSettings } from '../core/tela-frame-size.js';
import {
    TELA_CUSTOM_PARAM_MAX, TELA_OPTIONAL_PARAMS, hasTelaRefMod, parseTelaCustomParamKey, parseTelaCustomRowValue,
    parseTelaOptionalParamValue, telaParamAvailable,
} from '../core/tela-optional-params.js';

const DEFAULT_FRONTEND_PORT = 8289;
const DEFAULT_SERVE_PORT = 8765;
const DEFAULT_COMFY_URL = 'http://127.0.0.1:8188';
const MODEL_MANUAL = '__tela_manual__';
const MEDIA_KINDS = {
    image: { prefix: 'Picture', get label() { return tr('图片', "Image"); }, extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'], max: 5, icon: 'images' },
    video: { prefix: 'Video', get label() { return tr('视频', "Video"); }, extensions: ['mp4', 'mov', 'mkv', 'webm', 'avi'], max: 16, icon: 'film' },
    audio: { prefix: 'Audio', get label() { return tr('音频', "Audio"); }, extensions: ['wav', 'mp3', 'flac', 'ogg', 'm4a'], max: 1, icon: 'play' },
};
const ACTIVE_STATUSES = new Set(['queued', 'running']);
const JOB_STATUS = {
    get queued() { return tr('排队中', "Queued"); },
    get running() { return tr('生成中', "Generating"); },
    get completed() { return tr('生成完成', "Completed"); },
    get failed() { return tr('生成失败', "Failed"); },
    get cancelled() { return tr('已取消', "Canceled"); },
    get expired() { return tr('内存成片已清理', "In-memory output cleared"); },
};
const GALLERY_BATCH_SIZE = 30;
const MAX_TELA_ASSET_BYTES = 256 * 1024 * 1024;
const NUMERIC_RENDER_FIELDS = ['width', 'height', 'frames', 'seed', 'cfg', 'windowFrames', 'crf'];
// Remake、局部重绘的专属字段只随各自模式提交，不写进分镜参数预设。
const MODE_VALUE_FIELDS = ['remakeKind', 'pins', 'keyframeUntil', 'denoise', 'diffDiffusion', 'maskGrow', 'maskFeather'];
const MODE_CHECK_FIELDS = ['autoSize', 'samplingOverride', 'facefix', 'maskInvert'];
const MODE_ONLY_FIELDS = [...MODE_VALUE_FIELDS, ...MODE_CHECK_FIELDS];
const RENDER_FIELDS = [...NUMERIC_RENDER_FIELDS, 'audio', 'sampler', 'steps', 'shift', 'spark', 'quant', 'attentionQuant', 'refCache', ...MODE_VALUE_FIELDS];
const RENDER_DEFAULTS = {
    width: 768, height: 448, frames: 73, seed: -1, cfg: 1, windowFrames: 0, crf: 16,
    audio: 'generate', sampler: 'lcm', steps: '', shift: '', spark: 'auto', quant: 'auto',
    attentionQuant: 'auto', refCache: 'off', checkpoint: '', loras: [], extraParams: [], customParams: [],
    remakeKind: 'swap', pins: '', keyframeUntil: '', denoise: 1, diffDiffusion: 'auto', maskGrow: 0, maskFeather: 0,
    autoSize: true, samplingOverride: false, facefix: false, maskInvert: false,
};
// 各模式的默认值：Remake 预设自带 Euler 与沿用音频，局部重绘与 Remake 默认沿用输入素材的尺寸和帧数。
const MODE_DEFAULTS = {
    remake: { frames: 0, audio: 'forced', sampler: 'euler' },
    inpaint: { frames: 0 },
    image: { width: 1024, height: 1024 },
};
// 参考素材槽按模式限制的种类与数量，0 表示该模式不能用。fl2va 使用 first/last 两个单图槽。
const MODE_MEDIA = {
    ref2va: { image: 5, video: 16, audio: 1 },
    remake: { image: 5, video: 1, audio: 0 },
    inpaint: { image: 5, video: 0, audio: 1 },
    image: { image: 5, video: 0, audio: 0 },
};
const SINGLE_SLOT_KINDS = { first: ['image'], last: ['image'], canvas: ['image', 'video'], mask: ['image', 'video'] };
const MAX_REFMOD_ASSETS = 8;
const MODE_LABEL = { fl2va: 'FL2VA', ref2va: 'Ref2VA', remake: 'Viggle Remake', get inpaint() { return tr('局部重绘', "Inpaint"); }, get image() { return tr('H3 图像', "H3 image"); } };
// 可选参数的技术定义与后端共用，这里只为界面补充英文标签、帮助和示例。
const EXTRA_PARAM_EN = {
    'prompt-neg': ['Negative prompt', 'Applies when CFG is greater than 1. Describe content or features to exclude.', 'Enter a negative prompt'],
    knots: ['Custom sampling schedule', 'Enter a strictly decreasing sequence from 0 to 1, ending with 0 recommended. Overrides steps.'],
    'step-cache': ['Sampling step cache', 'Reuse intermediate sampling computations to accelerate inference. Results depend on the sampling schedule.'],
    'step-cache-thresh': ['Sampling cache threshold', 'Reuse threshold, greater than 0. Larger values may increase both speed and output deviation.'],
    'step-cache-alpha': ['Taylor cache coefficient', 'Prediction coefficient for Taylor cache mode.'],
    'ref-tokens': ['Reference token pruning', 'full keeps all reference tokens. codec or pcrg can prune guidance video tokens. Non-uniform reference pruning is incompatible with actual sliding-window generation.', 'full, codec:0.7 or pcrg:0.7:0.4'],
    'ref-vlm-drop': ['Visual encoder reference token pruning', 'Control whether visual language model tokens are pruned along with codec reference pruning.'],
    'spark-topk': ['Spark attention retention ratio', 'Attention retained, greater than 0 and less than 1. Lower values are usually faster but may affect fidelity.'],
    'spark-warmup': ['Spark warmup ratio', 'Fraction of initial sampling steps using full attention for warmup.'],
    'spark-min-rows': ['Spark minimum attention rows', 'Enable Spark only at this attention row threshold. Smaller values allow sparse attention on short videos.'],
    'cuda-graph': ['CUDA Graph acceleration', 'Capture and reuse fixed-shape DiT CUDA graphs. Auto mode applies to inputs with up to 16384 tokens.'],
    'vram-budget': ['VRAM budget', 'Limit Tela VRAM budget with auto or a positive amount and unit.', 'auto, 16gb or 24576mb'],
    'qkv-chunk': ['QKV chunk size', 'Use auto, off, or a positive multiple of 64 to reduce memory pressure on long sequences.', 'auto, off or 4096'],
    'window-overlap': ['Sliding-window overlap frames', 'Overlap frames between adjacent temporal windows. 0 selects automatically.'],
    'window-blend': ['Sliding-window blending', 'Controls overlap blending between adjacent windows. Auto chooses by generation type. Warmup with joint refinement (Tela v0.4.33+) warms each window separately then blends globally for smoother transitions.'],
    'window-rope': ['Sliding-window RoPE position encoding', 'Compute position encoding locally per window or globally across time.'],
    'quant-attn-dense': ['Dense attention quantization', 'Override the dense attention setting above. FP4 requires a Blackwell GPU.'],
    'quant-attn-sparse': ['Sparse attention quantization', 'Override the sparse attention setting above. FP4 requires a Blackwell GPU.'],
    'quant-vae-video-enc': ['Video VAE encoder quantization', 'Control encoding precision for video references.'],
    'quant-vae-video-dec': ['Video VAE decoder quantization', 'Control video decoding precision. INT8:BF16 retains BF16 for key layers; INT4 requires an sm_86/89 GPU. TileShare is unsupported as of Tela v0.5.'],
    'quant-text': ['Text encoder quantization', 'On Blackwell, Auto prefers NVFP4-AWQ, then W4A8 INT4, then INT8. Lower precision uses less memory. NVFP4 requires sm_120/121.'],
    refmod: ['RefMod reference modules', 'Reuse pre-encoded reference modules. Separate multiple modules with commas, in the format name[:strength[:copies]]. Strength is 0–1, copies 1–10; use none to clear preset modules.', 'dama:1.0:1 or hero,scene:0.8'],
    'gpu-limit': ['GPU usage limit', 'Limit GPU duty cycle as a percentage for sharing with ComfyUI or other programs. 100 is unlimited. Available since Tela v0.4.35.'],
    'pix-fmt': ['MP4 pixel format', 'yuv420p has broader compatibility; yuv444p retains more chroma information.'],
    guidance: ['Composable guidance', 'Active when CFG > 1. Comma-separated stages: linear, zero-star[:zero-init], apg, tcfg, norm=<val>[:pre|:post]. Tela v0.5.21+.', 'zero-star,tcfg,norm=1.0 or apg'],
    slg: ['Skip-layer guidance (SLG)', 'Skip DiT blocks (0..49) with optional :scale=<v>, :range=<a..b>, :rescale=<0..1>. Use off to disable. Tela v0.5.21+.', '7,8,9:scale=3.0:range=0.01..0.15'],
    dial: ['Steering vectors (Dial)', 'Training-free steering vectors separated by commas: name[:strength[:hold]]. Use none to clear. Names only, no paths. Tela v0.5.20+.', 'cinematic:0.8 or style_a:1.0:hold'],
    'latent-upscaler': ['Latent upscaler / SelfLift', 'Native two-stage latent upscaler for H3 (off, on, split, refine). split cannot combine with sliding windows. Tela v0.5.20+.', 'off, on, split or refine'],
    upscaler: ['Video/image upscaler', 'Built-in post upscaler such as relayvsr, relayvsr:x4, or seedvr2. Use off to disable. Tela v0.5.19+.', 'off, relayvsr, relayvsr:x4 or seedvr2'],
    'spark-reblock-reuse': ['Spark block-order reuse', 'Reuse previous sparse step block ordering. Turn off on 4-step distilled windowed runs to avoid losing the subject. Tela v0.5.20+.'],
    'swiglu-quant': ['Fused SwiGLU quantization', 'Turn off to keep SwiGLU activations in BF16 before quantizing for finer INT8 texture detail. Tela v0.5.19+.'],
    'refiner-residency': ['Text refiner residency', 'Set to host to keep the text refiner in ~1.5 GiB system RAM and free VRAM for :branch LoRAs. Tela v0.5.21+.'],
    'ram-budget': ['Host RAM budget (CLI)', 'Host RAM ceiling for residency planning (auto, 16gb, 24576mb). Applies to CLI/private runs; skipped on serve HTTP requests. Tela v0.5.21+.', 'auto, 16gb or 24576mb'],
    'plato-key': ['Plato Key projection file', 'Linear projection filename inside plato_keys/ for smaller Qwen3-VL encoders (filename only, no path). Tela v0.5.19+.', 'qwen3vl_4b_to_h3_32b.safetensors'],
    metadata: ['Output metadata mode', 'embed writes replayable spec into output, sidecar writes a .json file alongside output, none writes clean media. Tela v0.5.21+.'],
    snapback: ['Background pixel lock (Snapback)', 'Locks unchanged background pixels on Ideogram 4.6 single-ref edits. Turn off for full restyles. Tela v0.5.21+.'],
    preset: ['Tela preset name', 'Built-in Tela preset name (e.g. anyflow2-ref2va, anyflow2-t2va, ideogram4.6), without paths.', 'anyflow2-ref2va or ideogram4.6'],
};
const EXTRA_CHOICE_EN = {
    '关闭': 'Off', '开启': 'On', '自动': 'Auto', '平均融合': 'Average blend', '固定衔接帧': 'Pin join frames',
    '预热 + 联合修整': 'Warmup + joint refinement', '预热 4 步，携带 5 帧': 'Warm up 4 steps, carry 5 frames',
    '局部': 'Local', '全局': 'Global', 'FP4（Blackwell）': 'FP4 (Blackwell)',
    'INT8 + BF16 关键层': 'INT8 + BF16 key layers', 'INT4（sm_86/89）': 'INT4 (sm_86/89)',
    'W4A8（INT4 权重）': 'W4A8 (INT4 weights)', 'NVFP4（Blackwell）': 'NVFP4 (Blackwell)', 'NVFP4 A8（Blackwell）': 'NVFP4 A8 (Blackwell)',
    '驻留系统内存': 'Host RAM', '内嵌文件': 'Embed in file', '旁写 JSON': 'Sidecar JSON', '不写入': 'None',
};

function localizedExtraParam(param) {
    if (getLanguage() === 'zh-CN') return param;
    const [label, description, placeholder] = EXTRA_PARAM_EN[param.key] || [];
    return {
        ...param,
        label: tr(param.label, label || param.label),
        description: tr(param.description, description || param.description),
        placeholder: tr(param.placeholder, placeholder || param.placeholder),
        choices: param.choices?.map(([value, name]) => [value, tr(name, EXTRA_CHOICE_EN[name] || name)]),
    };
}

let mountedView;
let mountedWorkspace;
let pendingDirectorInpaint;

export function stageDirectorInpaint(draft) {
    pendingDirectorInpaint = { ...draft, workspaceId: store.auth.user?.userId };
}
let viewSequence = 0;
let privacyRefreshTimer;

function loadStyles() {
    if (document.getElementById('qin_tela_styles')) return;
    const styleSheet = document.createElement('link');
    styleSheet.id = 'qin_tela_styles';
    styleSheet.rel = 'stylesheet';
    styleSheet.href = '/css/tela.css';
    document.head.append(styleSheet);
}

function supportedExtensions(...kinds) {
    return kinds.flatMap(kind => MEDIA_KINDS[kind].extensions).map(extension => `.${extension}`).join(',');
}

function fileKind(file) {
    const extension = file.name.toLowerCase().split('.').pop();
    return Object.keys(MEDIA_KINDS).find(kind => MEDIA_KINDS[kind].extensions.includes(extension));
}

function safeMediaUrl(value) {
    try {
        const url = new URL(value, location.origin);
        return value && url.origin === location.origin ? url.href : '';
    } catch {
        return '';
    }
}

function galleryAsset(item, workspaceId) {
    try {
        const path = telaWorkspaceMediaPath(item.url, workspaceId);
        if (!path) return null;
        const name = decodeURIComponent(path.split('/').at(-1));
        const kind = fileKind({ name });
        if (!kind || (Object.hasOwn(MEDIA_KINDS, item.mediaType) && item.mediaType !== kind) || !matchesMediaMime(item.mimeType || item.contentType, kind)) return null;
        return { id: item.id || path, name, url: path, kind, sizeBytes: Number(item.sizeBytes) || 0 };
    } catch { return null; }
}

function matchesMediaMime(value, kind) {
    const mime = String(value || '').split(';')[0].trim().toLowerCase();
    return !mime || ['application/octet-stream', 'binary/octet-stream'].includes(mime) || mime.startsWith(`${kind}/`);
}

function field(label, control, extraClass = '') {
    return `<label class="qin-field ${extraClass}"><span>${label}</span>${control}</label>`;
}

function textInput(name, options = '') {
    return `<input class="qin-input mono" type="text" name="${name}" ${options} />`;
}

function numberInput(name, value, options = '') {
    return `<input class="qin-input mono" type="number" name="${name}" value="${value}" ${options} />`;
}

function choiceInput(name, options) {
    return `<select class="qin-select" name="${name}">${options.map(([value, label]) => `<option value="${value}">${label}</option>`).join('')}</select>`;
}

function action(name, label, iconName, className = 'qin-btn-xs', attributes = '') {
    return `<button type="button" class="${className}" data-action="${name}" ${attributes}>${icon(iconName, 13)} ${label}</button>`;
}

function codePanel(title, key, copy = false) {
    return `<section class="qin-tela-code">
        <div class="qin-tela-heading"><h3>${title}</h3>${copy ? action('copy', tr('复制', "Copy"), 'copy') : ''}</div>
        ${copy ? ('<p class="qin-tela-note">' + tr("按当前运行参数生成。命令中的暂存路径仅用于当次任务。", "Generate using the current settings. Staging paths are for this task only.") + '</p>') : ''}
        <pre data-el="${key}"${copy ? '' : tr(' tabindex="0" aria-label="运行日志"', " tabindex=\"0\" aria-label=\"Run log\"")}></pre>
    </section>`;
}

function viewMarkup() {
    return `
        <header class="qin-tela-bar">
            <div class="qin-tela-actions">
                ${icon('clapper', 20)}<h2>${tr("Tela 视频画布", "Tela video canvas")}</h2>
            </div>
            <div class="qin-tela-actions">
                <div class="qin-seg-ctrl" role="group" aria-label="${tr("生成模式", "Generation mode")}">
                    <button type="button" data-mode="fl2va">${tr("FL2VA · 首尾帧", "FL2VA · First/last frame")}</button>
                    <button type="button" data-mode="ref2va">${tr("Ref2VA · 多参考", "Ref2VA · Multi-reference")}</button>
                    <button type="button" data-mode="remake">${tr("Remake · 动作迁移", "Remake · Motion transfer")}</button>
                    <button type="button" data-mode="inpaint">${tr("局部重绘", "Inpaint")}</button>
                    <button type="button" data-mode="image">${tr("H3 图像", "H3 image")}</button>
                </div>
                <a class="qin-btn-xs" data-el="frontend-link" hidden target="_blank" rel="noopener">${tr("打开独立页面", "Open standalone page")} ${icon('arrowRight', 12)}</a>
            </div>
        </header>

        <details class="qin-panel qin-tela-connection" data-el="connection-settings">
            <summary>${icon('plug', 14)}<strong>${tr("连接与端口", "Connection and ports")}</strong><span class="qin-tela-status" data-el="connection" role="status">${tr("正在读取配置…", "Loading configuration…")}</span></summary>
            <div class="qin-tela-panel">
                <form class="qin-tela-panel" data-el="connection-form" autocomplete="off">
                    <div class="qin-tela-fields">
                        ${field(tr('算力位置', "Compute location"), choiceInput('mode', [['local', tr('本机部署', "Local deployment")], ['ssh', tr('SSH 云算力', "SSH remote compute")]]))}
                        ${field(tr('Tela serve 端口', "Tela serve port"), numberInput('servePort', DEFAULT_SERVE_PORT, 'min="1" max="65535" required'))}
                        ${field(tr('Tela 可执行文件', "Tela executable"), textInput('executable', tr('placeholder="tela 或完整路径"', "placeholder=\"tela or full path\"")), 'qin-tela-span-2')}
                        ${field(tr('ComfyUI 模型目录', "ComfyUI models directory"), textInput('modelsDir', tr('placeholder="ComfyUI/models 的实际路径"', "placeholder=\"Actual ComfyUI/models path\"")), 'qin-tela-span-2')}
                        ${field(tr('环境激活脚本', "Environment activation script"), textInput('environment', tr('placeholder="可选，激活脚本的完整路径"', "placeholder=\"Optional, full path to activation script\"")), 'qin-tela-span-2')}
                        ${field(tr('ComfyUI 请求地址', "ComfyUI request URL"), textInput('comfyUrl', tr('placeholder="沿用工作室的视频 ComfyUI 地址" spellcheck="false"', "placeholder=\"Use studio video ComfyUI URL\" spellcheck=\"false\"")), 'qin-tela-span-2')}
                        <div class="qin-tela-gpu-sharing qin-tela-span-2">
                            ${field(tr('ComfyUI 与 Tela 的部署关系', "ComfyUI and Tela deployment"), choiceInput('shareGpu', [['true', tr('同一台算力机', "Same compute server")], ['false', tr('不同算力机', "Separate compute servers")]]))}
                            <p class="qin-tela-note" data-el="gpu-sharing-note"></p>
                            <span class="qin-tela-status" data-el="gpu-sharing-status" role="status" hidden></span>
                        </div>
                    </div>
                    <div class="qin-tela-fields" data-el="ssh-fields" hidden>
                        ${field(tr('SSH 主机', "SSH host"), textInput('sshHost', tr('placeholder="主机名、IP 或 OpenSSH Host 别名" spellcheck="false"', "placeholder=\"Hostname, IP or OpenSSH Host alias\" spellcheck=\"false\"")))}
                        ${field(tr('SSH 端口', "SSH port"), numberInput('sshPort', '', tr('min="1" max="65535" placeholder="按 SSH 配置"', "min=\"1\" max=\"65535\" placeholder=\"Use SSH config\"")))}
                        ${field(tr('SSH 用户', "SSH user"), textInput('sshUser', tr('placeholder="可沿用 SSH 配置"', "placeholder=\"Use SSH config if omitted\"")))}
                        ${field(tr('SSH 密码', "SSH password"), ('<input class="qin-input" type="password" name="password" autocomplete="new-password" placeholder="' + tr("密钥认证时留空", "Leave blank for key authentication") + '" />'))}
                        ${field(tr('SSH 私钥路径', "SSH private key path"), textInput('identityFile', tr('placeholder="可选，留空使用现有密钥或 SSH agent"', "placeholder=\"Optional, use existing keys or SSH agent\"")), 'qin-tela-span-2')}
                        ${field(tr('主机指纹', "Host fingerprint"), textInput('hostFingerprint', tr('placeholder="已记录在 known_hosts 时可留空" spellcheck="false"', "placeholder=\"Leave blank if recorded in known_hosts\" spellcheck=\"false\"")), 'qin-tela-span-2')}
                    </div>
                    <p class="qin-tela-note">${tr("ComfyUI 地址填工作室实际连接的入口，例如映射到本机的", "Enter the actual ComfyUI endpoint used by the studio, e.g. a local forwarded address")} <code>http://127.0.0.1:8288</code>${tr("。Tela 和 ComfyUI 使用独立端口。", ". Tela and ComfyUI use separate ports.")}</p>
                    <p class="qin-tela-status" data-el="connection-details" role="status" hidden></p>
                    <div class="qin-tela-actions">
                        ${action('connect', tr('连接并扫描模型', "Connect and scan models"), 'plug', 'qin-btn qin-btn-soft')}
                        ${action('restart', tr('重启 Tela', "Restart Tela"), 'refresh')}
                        ${action('free', tr('释放 Tela 显存', "Free Tela VRAM"), 'cpu')}
                    </div>
                </form>
                <form class="qin-tela-actions" data-el="port-form" hidden>
                    ${field(tr('独立页面端口', "Standalone page port"), numberInput('port', DEFAULT_FRONTEND_PORT, 'min="1" max="65535" required'))}
                    ${action('frontend', tr('应用端口', "Apply port"), 'save')}
                    <span class="qin-tela-status" data-el="frontend-status" role="status"></span>
                </form>
            </div>
        </details>

        <section class="qin-panel qin-tela-panel qin-tela-privacy">
            <div class="qin-tela-heading"><h3>${tr("隐私运行", "Private execution")}</h3><span class="qin-tela-status" data-el="privacy-status" role="status">${tr("读取设置中…", "Loading settings…")}</span></div>
            <div class="qin-tela-actions">
                <label class="qin-inline-row qin-tela-privacy-toggle"><input type="checkbox" data-el="privacy-enabled" /> ${tr("算力端内存运行", "Use RAM on the compute host")}</label>
                <label class="qin-inline-row" data-el="privacy-legacy-limit" hidden>${tr("旧临时成片保留", "Retain legacy temporary outputs")} <input class="qin-input mono" type="number" min="1" max="25" step="1" value="10" data-el="privacy-limit" aria-label="${tr("旧临时成片保留数量", "Legacy temporary output retention")}" /> ${tr("条", "outputs")}</label>
                ${action('save-privacy', tr('应用上限', "Apply limit"), 'save', 'qin-btn-xs', 'hidden')}
                ${action('clear-privacy', tr('清空内存素材', "Clear in-memory assets"), 'trash', 'qin-btn-xs is-danger')}
            </div>
            <p class="qin-tela-note" data-el="privacy-note">${tr("SSH 算力端在内存盘处理，成品回传后保存到工作室素材库。", "SSH compute uses a RAM disk. Finished media is saved to the studio library.")}</p>
        </section>

        <div class="qin-tela-layout">
            <div class="qin-tela-settings">
            <form class="qin-tela-settings" data-el="generation-form">
                <section class="qin-panel qin-tela-panel">
                    <div class="qin-tela-heading">
                        <h3 data-el="asset-title">${tr("首尾帧", "First/last frame")}</h3>
                        <span class="qin-tela-note" data-el="asset-summary"></span>
                    </div>
                    <div class="qin-tela-assets" data-el="assets"></div>
                    <div class="qin-tela-actions" data-el="gallery-actions"></div>
                    <div class="qin-tela-actions" data-el="library" hidden></div>
                    <p class="qin-tela-status" data-el="asset-status" role="status" hidden></p>
                    <input type="file" data-el="input-files" hidden />
                    ${field(tr('提示词', "Prompt"), ('<textarea class="qin-textarea" name="prompt" rows="4" placeholder="' + tr("写下画面、动作、运镜和声音", "Describe visuals, action, camera motion, and sound") + '" required></textarea>'))}
                    <label class="qin-inline-row" data-el="auto-size-row" hidden><input type="checkbox" name="autoSize" checked /> ${tr("沿用输入素材的尺寸与帧数（帧数填 0）", "Reuse input dimensions and frame count (set frames to 0)")}</label>
                    <div class="qin-tela-fields" data-el="frame-size-settings">
                        ${field(tr('视频分辨率', "Video resolution"), choiceInput('frameSizeMode', [['scale', tr('按首帧比例和倍率', "Scale to first frame")], ['fixed', tr('固定宽高', "Fixed dimensions")]]))}
                        ${field(tr('倍率', "Scale"), numberInput('frameResolutionScale', 0.5, 'min="0.1" max="4" step="any" required'))}
                    </div>
                    <p class="qin-tela-note" data-el="frame-size-preview" role="status" hidden></p>
                    <div class="qin-tela-measure">
                        ${field(tr('宽度', "Width"), numberInput('width', 768, 'min="32" max="8192" step="32" required'))}
                        ${field(tr('高度', "Height"), numberInput('height', 448, 'min="32" max="8192" step="32" required'))}
                        ${field(tr('帧数', "Frames"), numberInput('frames', 73, 'min="0" max="100000" required'), 'qin-tela-video-only')}
                        ${field(tr('音频', "Audio"), choiceInput('audio', [['generate', tr('生成音频', "Generate audio")], ['none', tr('关闭', "Off")], ['forced', tr('沿用参考音频', "Reuse reference audio")]]), 'qin-tela-video-only')}
                    </div>
                    <p class="qin-tela-note" data-el="duration"></p>
                    <div class="qin-tela-panel" data-el="remake-settings" hidden>
                        <div class="qin-tela-fields qin-tela-fields-wide">
                            ${field(tr('Remake 类型', "Remake type"), choiceInput('remakeKind', [['swap', tr('角色替换（swap）', "Character replacement (swap)")], ['edit', tr('外观编辑（edit）', "Appearance editing (edit)")]]))}
                            ${field(tr('定位帧', "Anchor frames"), textInput('pins', tr('placeholder="如 0 或 0,45，留空不定位"', "placeholder=\"e.g. 0 or 0,45. Blank for no anchors\"")))}
                            ${field(tr('关键帧范围', "Keyframe range"), numberInput('keyframeUntil', '', tr('min="0" max="1" step="any" placeholder="预设 0.9"', "min=\"0\" max=\"1\" step=\"any\" placeholder=\"Preset: 0.9\"")))}
                        </div>
                        <label class="qin-inline-row"><input type="checkbox" name="samplingOverride" /> ${tr("覆盖预设的采样器、CFG 与步数", "Override preset sampler, CFG, and steps")}</label>
                        <p class="qin-tela-note">${tr("需要一段动作引导视频和至少一张角色图（或在进阶参数里用 RefMod 代替角色图）。预设已选好 Euler、CFG 1.0 和沿用引导视频音频，一般不必改。定位帧把对应序号的角色图固定在该帧。需要 Remake 主模型，没有时请先到算力机下载。", "Requires a motion reference video and at least one character image (or a RefMod in advanced parameters). The preset uses Euler, CFG 1.0, and the reference video audio. Anchor frames fix matching character images to specified frames. Download the Remake base model on the compute server if needed.")}</p>
                    </div>
                    <div class="qin-tela-panel" data-el="inpaint-settings" hidden>
                        <div class="qin-tela-fields qin-tela-fields-wide">
                            ${field(tr('去噪强度', "Denoise strength"), numberInput('denoise', 1, 'min="0.01" max="1" step="any"'))}
                            ${field(tr('差分扩散', "Differential diffusion"), choiceInput('diffDiffusion', [['auto', tr('自动', "Auto")], ['on', tr('开启', "On")], ['off', tr('关闭', "Off")]]))}
                            ${field(tr('蒙版扩张 px', "Mask expansion (px)"), numberInput('maskGrow', 0, 'min="0" max="512" step="1"'))}
                            ${field(tr('蒙版羽化 px', "Mask feather (px)"), numberInput('maskFeather', 0, 'min="0" max="512" step="1"'))}
                        </div>
                        <div class="qin-tela-actions">
                            <label class="qin-inline-row"><input type="checkbox" name="facefix" /> ${tr("FaceFix 面部修复", "FaceFix")}</label>
                            <label class="qin-inline-row"><input type="checkbox" name="maskInvert" /> ${tr("反转蒙版", "Invert mask")}</label>
                        </div>
                        <p class="qin-tela-note">${tr("蒙版里白色重绘、黑色保留、灰色按比例羽化。去噪强度小于 1 时只在原画面基础上轻度修改。画布为图片时输出单张图片，画布为视频时输出视频。局部重绘无法沿用画布视频自带的音频，音频请选择生成、关闭或用参考音频。", "White areas are redrawn, black areas preserved, and gray areas blended proportionally. Denoise below 1 makes subtle edits. An image canvas outputs an image, a video canvas outputs a video. Inpainting cannot reuse canvas video audio. Choose generated, muted, or reference audio.")}</p>
                    </div>
                </section>

                <section class="qin-panel qin-tela-panel">
                    <div class="qin-tela-heading"><h3>${tr("模型与采样", "Model and sampling")}</h3>${action('connect-settings', tr('算力设置', "Compute settings"), 'sliders')}</div>
                    ${field(tr('主模型', "Base model"), '<select class="qin-select" name="checkpointSelect"></select>')}
                    <div data-el="checkpoint-manual" hidden>${field(tr('主模型路径', "Base model path"), textInput('checkpoint', tr('placeholder="相对于模型目录的 .safetensors 路径"', "placeholder=\"Relative .safetensors path in models directory\"")))}</div>
                    <div class="qin-tela-fields qin-tela-fields-wide">
                        ${field(tr('采样器', "Sampler"), choiceInput('sampler', [
                            ['lcm', 'LCM'], ['euler', 'Euler'], ['piflow', 'PiFlow'],
                            ['res_2s', 'RES-2S'], ['euler_ancestral', 'Euler Ancestral'],
                            ['res_multistep', 'RES Multistep'], ['dpmpp_2m', 'DPM++ 2M'],
                            ['dpmpp_2m_sde', 'DPM++ 2M SDE'], ['er_sde', 'ER-SDE'], ['dpmpp_3m_sde', 'DPM++ 3M SDE'],
                        ]))}
                        ${field(tr('步数', "Steps"), numberInput('steps', '', tr('min="1" max="10000" placeholder="自动"', "min=\"1\" max=\"10000\" placeholder=\"Auto\"")))}
                        ${field('CFG', numberInput('cfg', 1, 'min="0" max="100" step="any" required'))}
                        ${field('Shift', textInput('shift', tr('placeholder="自动，可填 12/3"', "placeholder=\"Auto, e.g. 12/3\"")))}
                    </div>
                    <div class="qin-tela-actions">
                        ${field(tr('随机种子', "Random seed"), numberInput('seed', -1, 'min="-1" max="9007199254740991" required'))}
                    </div>
                    <div class="qin-tela-heading"><h3>LoRA</h3>${action('lora', tr('添加 LoRA', "Add LoRA"), 'plus')}</div>
                    <div class="qin-tela-settings" data-el="loras"></div>
                    <datalist data-el="lora-options"></datalist>

                    <details>
                        <summary><strong>${tr("进阶参数", "Advanced parameters")}</strong></summary>
                        <div class="qin-tela-panel">
                            <div class="qin-tela-fields qin-tela-fields-wide">
                                ${field(tr('Spark 稀疏注意力', "Spark sparse attention"), choiceInput('spark', [['auto', tr('自动', "Auto")], ['on', tr('开启', "On")], ['off', tr('关闭', "Off")]]))}
                                ${field(tr('滑窗帧数', "Sliding window frames"), numberInput('windowFrames', 0, 'min="0" max="100000" required'), 'qin-tela-video-only')}
                                ${field('MP4 CRF', numberInput('crf', 16, 'min="0" max="51" required'), 'qin-tela-video-only')}
                                ${field(tr('量化', "Quantization"), choiceInput('quant', [['auto', tr('自动', "Auto")], ['bf16', 'BF16'], ['int8', 'INT8'], ['w4a4', 'W4A4'], ['w4a8', 'W4A8'], ['nvfp4', 'NVFP4'], ['nvfp4a8', 'NVFP4A8']]))}
                                ${field(tr('注意力量化', "Attention quantization"), choiceInput('attentionQuant', [['auto', tr('自动', "Auto")], ['fp4', 'FP4（Blackwell）']]))}
                            </div>
                            <p class="qin-tela-note qin-tela-video-only">${tr("滑窗填 0 时关闭。CRF 越低，压缩越轻、文件通常越大。", "Set sliding window to 0 to disable it. Lower CRF means less compression and usually larger files.")}</p>
                            <p class="qin-tela-note">${tr("FP4 注意力需 Tela v0.4.11 及以上版本，并需要支持 sm_120/121 的 Blackwell GPU（如 RTX 5090），可与 Spark 搭配。", "FP4 attention requires Tela v0.4.11 or later and a Blackwell GPU supporting sm_120/121 (e.g. RTX 5090). Compatible with Spark.")}</p>
                            <div class="qin-tela-panel" data-el="ref-cache-settings" hidden>
                                ${field(tr('参考素材缓存', "Reference asset cache"), choiceInput('refCache', [['off', tr('关闭（默认）', "Off (default)")], ['auto', tr('自动', "Auto")], ['dna', tr('启用 DnA', "Enable DnA")]]))}
                                <p class="qin-tela-note">${tr("Tela v0.4.9 起支持。自动模式按可复用参考 token 比例决定是否启用，DnA 模式主动复用采样过程中的参考 KV，可与 Spark 搭配。", "Supported since Tela v0.4.9. Auto mode uses the share of reusable reference tokens; DnA reuses reference KV during sampling. Compatible with Spark.")}</p>
                            </div>
                            <div class="qin-tela-settings" data-el="extra-params"></div>
                            <div class="qin-tela-extra-add">
                                ${field(tr('可选参数', "Optional parameter"), '<select class="qin-select" data-el="extra-param-picker"></select>')}
                                ${action('add-extra-param', tr('添加参数', "Add parameter"), 'plus', 'qin-btn-xs', 'disabled')}
                            </div>
                            <div class="qin-tela-custom-section">
                                <div class="qin-tela-heading">
                                    <h3>${tr("自定义参数", "Custom parameters")}</h3>
                                    ${action('add-custom-param', tr('添加自定义参数', "Add custom parameter"), 'plus')}
                                </div>
                                <p class="qin-tela-note">${tr("例如参数名填 --preload-codecs，值填 on。无值开关留空。新采样器可填 --sampler，优先于上方选择。请使用当前 Tela 版本支持的参数，路径、端口和鉴权设置不可覆盖。", "Enter --preload-codecs and set its value to on, for example. Leave the value blank for switches. Use --sampler to override the selected sampler. Use flags supported by your Tela version. Path, port and authentication settings are protected.")}</p>
                                <div class="qin-tela-settings" data-el="custom-params"></div>
                            </div>
                        </div>
                    </details>
                    <div class="qin-tela-actions" data-el="render-preset-row">
                        ${action('save-render-preset', tr('保存为分镜参数', "Save as storyboard settings"), 'save')}
                        <span class="qin-tela-status" data-el="render-preset-status" role="status"></span>
                    </div>
                </section>
            </form>

            <section class="qin-panel qin-tela-panel" data-el="refmod-panel">
                <div class="qin-tela-heading"><h3>${tr("RefMod 参考模块", "RefMod reference modules")}</h3><span class="qin-tela-note" data-el="refmod-count"></span></div>
                <p class="qin-tela-note">${tr("把常用的角色图、场景图或声音预先编码成可复用的模块，之后出片只需在进阶参数里填名称，省去每次重复编码。", "Pre-encode frequently used character, scene, or audio references as reusable modules. Enter the module name in advanced parameters to avoid re-encoding on each run.")}</p>
                <div class="qin-tela-extra-add">
                    ${field(tr('已有模块', "Available modules"), '<select class="qin-select" data-el="refmod-picker"></select>')}
                    ${action('use-refmod', tr('加入进阶参数', "Add to advanced parameters"), 'plus', 'qin-btn-xs', 'disabled')}
                </div>
                <details>
                    <summary><strong>${tr("构建新的 RefMod", "Build new RefMod")}</strong></summary>
                    <div class="qin-tela-panel">
                        <div class="qin-tela-fields">
                            ${field(tr('名称', "Name"), ('<input class="qin-input mono" type="text" data-refmod-field="name" maxlength="128" placeholder="' + tr("如 dama，字母数字开头", "e.g. dama, starts with a letter or digit") + '" autocomplete="off" />'))}
                            ${field(tr('概念类型', "Concept type"), ('<input class="qin-input mono" type="text" data-refmod-field="concept" maxlength="40" placeholder="' + tr("如 character，可留空", "e.g. character, optional") + '" autocomplete="off" />'))}
                            ${field(tr('保留强度', "Retention strength"), choiceInput('refmodRetention', [['', tr('默认', "Default")], ['fully_preserved', tr('完全保留', "Fully preserved")], ['partially_preserved', tr('部分保留', "Partially preserved")], ['attribute_transfer', tr('属性迁移', "Attribute transfer")], ['weak_reference', tr('弱参考', "Weak reference")]]).replace('name="refmodRetention"', 'data-refmod-field="retention"'))}
                            ${field(tr('数据精度', "Data precision"), choiceInput('refmodDtype', [['', tr('默认（f32）', "Default (f32)")], ['bf16', 'bf16'], ['f16', 'f16']]).replace('name="refmodDtype"', 'data-refmod-field="dtype"'))}
                            ${field(tr('描述', "Description"), ('<input class="qin-input" type="text" data-refmod-field="description" maxlength="500" placeholder="' + tr("可选，写给自己看的备注", "Optional note for yourself") + '" autocomplete="off" />'), 'qin-tela-span-2')}
                        </div>
                        <div class="qin-tela-private-history" data-el="refmod-assets"></div>
                        <div class="qin-tela-actions" data-el="refmod-actions"></div>
                        <div class="qin-tela-actions" data-el="refmod-library" hidden></div>
                        <div class="qin-tela-actions">
                            ${action('build-refmod', tr('构建 RefMod', "Build RefMod"), 'play', 'qin-btn qin-btn-soft')}
                            <span class="qin-tela-status" data-el="refmod-status" role="status"></span>
                        </div>
                        <p class="qin-tela-note">${tr("构建会占用显卡并先释放 Tela 与 ComfyUI 的显存，素材越多耗时越长。隐私运行下不能构建。", "Building uses the GPU and first frees Tela and ComfyUI VRAM. More assets take longer. Unavailable in private mode.")}</p>
                    </div>
                </details>
            </section>
            </div>

            <section class="qin-panel qin-tela-panel" aria-label="${tr("预览和执行结果", "Preview and results")}">
                <div class="qin-tela-heading">
                    <h3 data-el="stage-title">${tr("视频预览", "Video preview")}</h3>
                    <span class="qin-tela-status" data-el="run-status" role="status">${tr("等待生成", "Waiting for generation")}</span>
                </div>
                <span class="qin-tela-status mono" data-el="render-time" hidden></span>
                <div class="qin-tela-stage" data-el="stage">
                    <div class="qin-tela-stage-blank" data-el="blank">${icon('film', 27)}<span>${tr("生成完成后在这里播放", "Outputs play here once generated")}</span></div>
                    <video data-el="video" controls playsinline preload="metadata" aria-label="${tr("Tela 生成视频", "Generate Tela video")}" hidden></video>
                    <img data-el="image" alt="${tr("Tela 生成图片", "Generate Tela image")}" hidden />
                </div>
                <div class="qin-tela-actions">
                    <button type="button" class="qin-btn qin-btn-primary" data-action="generate">${icon('play', 13)} <span data-el="generate-label">${tr("生成视频", "Generate video")}</span></button>
                    ${action('preview', tr('预览命令', "Preview command"), 'eye', 'qin-btn')}
                    <a class="qin-btn-xs" data-el="download" download hidden>${icon('download', 13)} ${tr("下载成品", "Download output")}</a>
                </div>
                <section class="qin-tela-panel" data-el="private-history" hidden>
                    <div class="qin-tela-heading"><h3>${tr("旧临时成片", "Legacy temporary outputs")}</h3><span class="qin-tela-note" data-el="private-count"></span></div>
                    <div class="qin-tela-private-history" data-el="private-list"></div>
                </section>
                ${codePanel(tr('等效 Tela 命令', "Equivalent Tela command"), 'command', true)}
                ${codePanel(tr('运行日志', "Run log"), 'log')}
            </section>
        </div>`;
}

function renderMedia(asset, label, slot, token = '') {
    const url = escapeHtml(safeMediaUrl(asset.url));
    const name = escapeHtml(asset.name);
    let preview = icon(MEDIA_KINDS[asset.kind]?.icon, 22);
    if (url && asset.kind === 'image') preview = `<img src="${url}" alt="${name}" loading="lazy" />`;
    if (url && asset.kind === 'video') preview = `<video src="${url}" muted playsinline preload="metadata" aria-label="${name}"></video>`;
    return `<div class="qin-tela-card"${token ? '' : ` data-drop-slot="${slot}"`}>
        ${preview}
        <div class="qin-tela-name" title="${name}">${name}${asset.ephemeral ? tr(' · 内存', " · In memory") : ''}</div>
        <div class="qin-tela-card-meta">
            ${token ? action('insert', escapeHtml(token), 'plus', 'qin-btn-xs', tr(`data-token="${escapeHtml(token)}" title="插入提示词"`, tr.format`data-token="${escapeHtml(token)}" title="Insert into prompt"`)) : `<span class="qin-tela-card-label">${label}</span>`}
            ${action('remove-asset', '', 'x', 'qin-btn-xs', tr(`data-slot="${slot}" aria-label="移除${escapeHtml(token || label)}"`, tr.format`data-slot="${slot}" aria-label="Remove ${escapeHtml(token || label)}"`))}
        </div>
    </div>`;
}

function uploadButton(slot, label, disabled) {
    return action('choose-file', label, 'upload', 'qin-tela-drop', `data-slot="${slot}"${disabled ? ' disabled' : ''}`);
}

export function createTelaView({ workspaceId = '', comfyUrl = '', renderPresets = {}, onResult } = {}) {
    loadStyles();
    const view = document.createElement('section');
    view.className = 'qin-tela';
    view.innerHTML = viewMarkup();
    const el = name => view.querySelector(`[data-el="${name}"]`);
    const button = name => view.querySelector(`[data-action="${name}"]`);
    const refmodField = name => view.querySelector(`[data-refmod-field="${name}"]`);
    const connectionForm = el('connection-form');
    const portForm = el('port-form');
    const form = el('generation-form');
    const fieldFor = name => form.elements.namedItem(name);
    const setting = name => connectionForm.elements.namedItem(name);
    // 记录初始静态模板节点。语言改变时仅更新这一批原有文案，保留表单、播放器和运行状态。
    function staticUiNodes(root) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
        const nodes = [];
        while (walker.nextNode()) nodes.push(walker.currentNode);
        return nodes;
    }
    const originalNodes = staticUiNodes(view);
    const localizedAttributes = ['title', 'placeholder', 'aria-label'];
    const snapshot = nodes => nodes.map(node => ({
        text: node.nodeType === Node.TEXT_NODE ? node.nodeValue : null,
        attrs: node.nodeType === Node.ELEMENT_NODE ? localizedAttributes.map(name => node.getAttribute(name)) : [],
    }));
    let staticCopy = snapshot(originalNodes);
    let viewLanguage = getLanguage();
    const loraListId = `tela_loras_${++viewSequence}`;
    el('lora-options').id = loraListId;
    el('gpu-sharing-note').id = `tela_gpu_sharing_note_${viewSequence}`;
    setting('shareGpu').setAttribute('aria-describedby', el('gpu-sharing-note').id);

    let mode = 'fl2va';
    let frontendPort = DEFAULT_FRONTEND_PORT;
    let frontendEnabled = false;
    let connected = false;
    let connectionSummary = [];
    let loading = true;
    let savedShareGpu = true;
    let savingShareGpu = false;
    let privacy = { enabled: false, limit: 10, supported: false, retainedVideos: 0, retainedAssets: 0 };
    let privateJobs = [];
    let savingPrivacy = false;
    const selectedFiles = { first: null, last: null, canvas: null, mask: null, refs: [] };
    let directorInpaint = null;
    const directorJobs = new Map();
    const frameDimensions = new WeakMap();
    let frameSizeRevision = 0;
    let refmodRefs = [];
    let refmodJob = null;
    let refmodTimer;
    let knownRefMods = [];
    const importedGalleryAssets = new Map();
    const renderDrafts = new Map();
    let library = [];
    let slotForUpload = '';
    let uploading = false;
    let starting = false;
    let previewing = false;
    let connecting = false;
    let settingPort = false;
    let freeing = false;
    let savingRenderPreset = false;
    let job = null;
    let command = '';
    let previewCommand = false;
    let draftRevision = 0;
    let displayedOutput = '';
    let pollTimer;

    const api = (path, options) => requestTela(path, { ...options, workspaceId });

    function setStatus(name, text, level = '') {
        const status = el(name);
        status.textContent = text;
        status.dataset.level = level;
        if (name === 'asset-status' || name === 'gpu-sharing-status') status.hidden = !text;
    }

    function updateButtons() {
        const refmodActive = ACTIVE_STATUSES.has(refmodJob?.status);
        const active = ACTIVE_STATUSES.has(job?.status) || refmodActive;
        const engineBusy = connecting || starting || active || freeing || savingShareGpu || savingPrivacy;
        for (const name of ['connect', 'restart']) button(name).disabled = loading || engineBusy;
        button('free').disabled = !connected || connecting || starting || active || freeing;
        button('generate').disabled = !connected || engineBusy || uploading || previewing;
        button('preview').disabled = uploading || previewing || starting || active;
        button('frontend').disabled = loading || settingPort || !frontendEnabled;
        button('copy').disabled = !command;
        button('build-refmod').disabled = !connected || engineBusy || uploading || privacy.enabled;
        button('use-refmod').disabled = !el('refmod-picker').value;
        button('save-render-preset').disabled = !workspaceId || savingRenderPreset;
        setting('shareGpu').disabled = loading || engineBusy;
        const privacyBusy = loading || engineBusy || uploading || previewing;
        el('privacy-enabled').disabled = privacyBusy || (!privacy.supported && !privacy.enabled);
        el('privacy-limit').disabled = privacyBusy;
        button('save-privacy').disabled = privacyBusy || (!privacy.supported && !privacy.enabled);
        button('clear-privacy').disabled = privacyBusy || !privacy.retainedVideos && !privacy.retainedAssets;
        el('private-list').querySelectorAll('button').forEach(control => { control.disabled = active || starting; });
    }

    function syncConnectionMode() {
        const ssh = setting('mode').value === 'ssh';
        el('ssh-fields').hidden = !ssh;
        setting('sshHost').required = ssh;
    }

    function setFrontendPort(port, enabled = frontendEnabled) {
        frontendEnabled = enabled;
        frontendPort = Number(port) || DEFAULT_FRONTEND_PORT;
        const field = portForm.elements.namedItem('port');
        field.value = frontendPort;
        field.disabled = !enabled;
        portForm.hidden = !enabled;
        const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
        const link = el('frontend-link');
        link.hidden = !enabled || !loopback || location.port === String(frontendPort);
        if (!link.hidden) {
            const url = new URL('/tela', location.href);
            url.port = frontendPort;
            link.href = url.href;
        }
    }

    function applyModels(models = {}) {
        const modelSelect = fieldFor('checkpointSelect');
        const current = modelSelect.value === MODEL_MANUAL ? fieldFor('checkpoint').value.trim() : modelSelect.value;
        const checkpoints = Array.isArray(models.checkpoints) ? models.checkpoints : [];
        const loras = Array.isArray(models.loras) ? models.loras : [];
        modelSelect.replaceChildren(
            new Option(tr('使用 Tela 默认模型', "Use Tela default model"), ''),
            ...checkpoints.map(model => new Option(model, model)),
            new Option(tr('手动填写路径', "Enter path manually"), MODEL_MANUAL),
        );
        modelSelect.value = current && !checkpoints.includes(current) ? MODEL_MANUAL : current;
        updateManualCheckpoint();
        if (current && modelSelect.value === MODEL_MANUAL) fieldFor('checkpoint').value = current;
        el('lora-options').replaceChildren(...loras.map(model => new Option(model, model)));
        knownRefMods = Array.isArray(models.refmods) ? models.refmods : [];
        const picker = el('refmod-picker');
        const chosen = picker.value;
        picker.replaceChildren(new Option(knownRefMods.length ? tr('选择已有 RefMod', "Select existing RefMod") : tr('算力机上还没有 RefMod', "No RefMods on compute server yet"), ''),
            ...knownRefMods.map(name => new Option(name, name)));
        picker.value = knownRefMods.includes(chosen) ? chosen : '';
        el('refmod-count').textContent = knownRefMods.length ? tr(`${knownRefMods.length} 个`, tr.format`${knownRefMods.length} modules`) : '';
    }

    function updateManualCheckpoint() {
        const manual = fieldFor('checkpointSelect').value === MODEL_MANUAL;
        el('checkpoint-manual').hidden = !manual;
        fieldFor('checkpoint').required = manual;
        fieldFor('checkpoint').disabled = !manual;
    }

    function renderPrivacy() {
        el('privacy-enabled').checked = privacy.enabled;
        el('privacy-limit').value = privacy.limit;
        const hasLegacy = Boolean(privacy.retainedVideos);
        el('privacy-legacy-limit').hidden = !hasLegacy;
        button('save-privacy').hidden = !hasLegacy;
        setStatus('privacy-status', privacy.enabled ? tr('算力端内存模式已开启', "Compute RAM mode enabled") : tr('普通模式', "Standard mode"), privacy.enabled ? 'ok' : '');
        el('privacy-note').textContent = !privacy.supported
            ? tr('内存模式需要 SSH 云算力和远端内存文件系统。请先连接 SSH 云算力。', "RAM mode requires SSH compute and a remote RAM disk. Connect to SSH compute first.")
            : privacy.outputStorage === 'library'
                ? tr('算力端在内存盘处理素材和成品。生成的图片和视频回传后保存到工作室素材库，清空内存素材不会删除已入库的作品。', "The compute host processes assets and outputs on a RAM disk. Generated images and videos are saved to the studio library. Clearing memory leaves library items available.")
                : tr('工作室服务需要重启才能启用成品本地保存。旧临时成片可先下载。', "Restart the studio service to save generated media to the library. Download any legacy temporary outputs first.");
    }

    function renderPrivateHistory() {
        el('private-history').hidden = !privateJobs.length;
        el('private-count').textContent = tr(`${privateJobs.length}/${privacy.limit} 条`, tr.format`${privateJobs.length}/${privacy.limit} outputs`);
        const list = el('private-list');
        const signature = getLanguage() + ':' + privateJobs.map(item => item.id).join(',');
        if (list.dataset.signature === signature) return;
        list.dataset.signature = signature;
        list.innerHTML = privateJobs.map(item => {
            return `<button type="button" class="qin-tela-private-item ${job?.id === item.id ? 'is-active' : ''}" data-private-job="${escapeHtml(item.id)}">
                ${renderVideoThumbnail(item.result, icon('film', 20))}
                <span>${escapeHtml(formatGenerationDuration(item.result?.durationMs ?? item.durationMs))}</span>
            </button>`;
        }).join('') || ('<span class="qin-tela-note">' + tr("暂无内存成片", "No in-memory outputs") + '</span>');
        if (view.isConnected) mountVideoThumbnails(list);
    }

    function applyMemoryState(state) {
        if (state.privacy) privacy = { ...privacy, ...state.privacy };
        if (Array.isArray(state.assets)) {
            const ids = new Set(state.assets.map(asset => asset.id));
            library = state.assets;
            for (const slot of Object.keys(SINGLE_SLOT_KINDS)) {
                if (selectedFiles[slot]?.ephemeral && !ids.has(selectedFiles[slot].id)) selectedFiles[slot] = null;
            }
            selectedFiles.refs = selectedFiles.refs.filter(asset => !asset.ephemeral || ids.has(asset.id));
            refmodRefs = refmodRefs.filter(asset => !asset.ephemeral || ids.has(asset.id));
            for (const [id, asset] of importedGalleryAssets) {
                if (asset.ephemeral && !ids.has(asset.id)) importedGalleryAssets.delete(id);
            }
        }
        if (Array.isArray(state.jobs)) {
            privateJobs = state.jobs.filter(item => item.status === 'completed' && item.result?.ephemeral);
            if (job?.result?.ephemeral && !privateJobs.some(item => item.id === job.id)) {
                showJob({ id: job.id, status: 'expired', createdAt: job.createdAt, logs: [] });
            }
        }
        renderPrivacy();
        renderPrivateHistory();
        renderAssets();
        renderRefMod();
        updateButtons();
    }

    async function refreshMemoryState() {
        try { applyMemoryState(await api('/state')); }
        catch (error) { setStatus('privacy-status', error.message, 'error'); }
    }

    async function savePrivacy(clear = false, toggle = false) {
        const limit = toggle ? privacy.limit : Number(el('privacy-limit').value);
        if (!clear && (!Number.isInteger(limit) || limit < 1 || limit > 25)) {
            el('privacy-limit').reportValidity();
            return;
        }
        if (clear && !window.confirm(tr('清空当前账号的内存素材和旧临时成片？已入库的作品会保留。', "Clear in-memory assets and legacy temporary outputs? Library items will be kept."))) return;
        savingPrivacy = true;
        updateButtons();
        setStatus('privacy-status', clear ? tr('正在清理内存…', "Clearing memory…") : tr('正在保存设置…', "Saving settings…"));
        try {
            const state = await api(clear ? '/privacy/clear' : '/privacy', {
                method: clear ? 'POST' : 'PUT',
                payload: clear ? {} : { enabled: el('privacy-enabled').checked, limit },
            });
            applyMemoryState(state);
        } catch (error) {
            renderPrivacy();
            setStatus('privacy-status', error.message, 'error');
        } finally {
            savingPrivacy = false;
            updateButtons();
        }
    }

    function applyState(state, initial = false) {
        const currentConfig = state.config || {};
        connected = Boolean(state.connected);
        applyMemoryState(state);
        for (const name of ['mode', 'executable', 'modelsDir', 'environment', 'sshHost', 'sshPort', 'sshUser', 'identityFile', 'hostFingerprint', 'servePort', 'comfyUrl']) {
            if (currentConfig[name] !== undefined) setting(name).value = currentConfig[name];
        }
        if (!setting('comfyUrl').value) setting('comfyUrl').value = comfyUrl || DEFAULT_COMFY_URL;
        savedShareGpu = currentConfig.shareGpu !== false;
        renderGpuSharing(savedShareGpu);
        setFrontendPort(state.frontendPort, state.frontendEnabled !== false);
        syncConnectionMode();
        applyModels(state.models);
        const warning = typeof state.warning === 'string' ? state.warning : '';
        const gpu = state.health?.gpu?.name || state.health?.gpuName || '';
        connectionSummary = [state.version, gpu].filter(Boolean);
        setStatus('connection', connected ? [tr('已连接', "Connected"), ...connectionSummary].join(' · ') : tr('尚未连接', "Disconnected"), connected ? 'ok' : '');
        setStatus('connection-details', warning, warning ? 'error' : '');
        el('connection-details').hidden = !warning;
        if (initial) {
            el('connection-settings').open = !connected || Boolean(warning);
            const jobs = Array.isArray(state.jobs) ? state.jobs.filter(item => item.kind !== 'refmod') : [];
            const building = Array.isArray(state.jobs) ? state.jobs.find(item => item.kind === 'refmod' && ACTIVE_STATUSES.has(item.status)) : null;
            if (building) {
                refmodJob = building;
                void pollRefMod();
            }
            const latest = jobs.find(item => ACTIVE_STATUSES.has(item.status)) || jobs[0];
            if (latest) {
                showJob(latest);
                schedulePoll();
            }
        }
        renderAssets();
        updateButtons();
    }

    function renderGpuSharing(shareGpu) {
        setting('shareGpu').value = String(shareGpu);
        refreshTrustHints();
        el('gpu-sharing-note').textContent = shareGpu
            ? tr('生成 Tela 视频前释放 ComfyUI 显存，提交 ComfyUI 任务前释放 Tela 显存。', "Free ComfyUI VRAM before generating Tela video and free Tela VRAM before submitting ComfyUI tasks.")
            : tr('两个方向的自动显存释放均关闭。连接后仍可手动释放 Tela 显存。', "Automatic VRAM release is disabled in both directions. You can still free Tela VRAM manually once connected.");
    }

    async function saveGpuSharing() {
        const control = setting('shareGpu');
        const shareGpu = control.value === 'true';
        if (control.disabled) {
            renderGpuSharing(savedShareGpu);
            return;
        }
        if (shareGpu === savedShareGpu) return;
        savingShareGpu = true;
        updateButtons();
        renderGpuSharing(shareGpu);
        setStatus('gpu-sharing-status', tr('正在保存部署关系…', "Saving deployment arrangement…"));
        try {
            const state = await api('/gpu-sharing', { method: 'PUT', payload: { shareGpu } });
            if (typeof state.shareGpu !== 'boolean') throw new Error(tr('工作室未确认保存结果', "The studio did not confirm the save"));
            savedShareGpu = state.shareGpu;
            setStatus('gpu-sharing-status', tr('已保存', "Saved"), 'ok');
        } catch (error) {
            setStatus('gpu-sharing-status', tr(`保存失败，已恢复原设置。${error.message}`, tr.format`Save failed. Previous settings restored. ${error.message}`), 'error');
        } finally {
            renderGpuSharing(savedShareGpu);
            savingShareGpu = false;
            updateButtons();
        }
    }

    // 本次渲染输出图片还是视频：H3 图像模式，或画布为图片的局部重绘。
    function outputKind() {
        return mode === 'image' || (mode === 'inpaint' && selectedFiles.canvas?.kind === 'image') ? 'image' : 'video';
    }

    function updateDuration() {
        const input = fieldFor('frames');
        const frames = Number(input.value);
        input.setCustomValidity(frames > 0 && frames < 5 ? tr('帧数请填 0 或至少 5 帧。', "Enter 0 or at least 5 frames.") : '');
        if (outputKind() === 'image') {
            el('duration').textContent = tr('输出单张图片。', "Outputs a single image.");
            return;
        }
        if (!input.value || !input.validity.valid) {
            el('duration').textContent = tr('填 0 自动选择时长，或填至少 5 帧。', "Enter 0 for automatic duration, or at least 5 frames.");
            return;
        }
        if (frames === 0) {
            const guided = (mode === 'ref2va' || mode === 'remake') && selectedFiles.refs.some(asset => asset.kind === 'video');
            el('duration').textContent = guided ? tr('按引导视频时长生成 · 24 fps', "Match motion reference duration · 24 fps")
                : mode === 'inpaint' && selectedFiles.canvas?.kind === 'video' ? tr('按画布视频时长生成 · 24 fps', "Match canvas video duration · 24 fps")
                    : tr('使用 Tela 默认帧数 · 24 fps', "Use Tela default frames · 24 fps");
            return;
        }
        const rounded = frames > 1 ? 17 * Math.max(0, Math.ceil((frames - 5) / 17)) + 5 : 1;
        const duration = tr(`${(rounded / 24).toFixed(2)} 秒 · 24 fps`, tr.format`${(rounded / 24).toFixed(2)} seconds · 24 fps`);
        el('duration').textContent = rounded === frames ? duration : tr(`Tela 将对齐至 ${rounded} 帧 · ${duration}`, tr.format`Tela will align to ${rounded} frames · ${duration}`);
    }

    // ---- 素材槽：单图槽（首帧、尾帧、画布、蒙版）、参考素材槽、RefMod 素材槽 ----
    const isMultiSlot = slot => slot === 'refs' || slot === 'refmod';
    const kindLimit = kind => MODE_MEDIA[mode]?.[kind] ?? 0;
    function slotKinds(slot) {
        if (slot === 'refs') return Object.keys(MEDIA_KINDS).filter(kind => kindLimit(kind) > 0);
        if (slot === 'refmod') return Object.keys(MEDIA_KINDS);
        return SINGLE_SLOT_KINDS[slot] || [];
    }
    function slotFull(slot, kind) {
        if (slot === 'refs') return selectedFiles.refs.filter(asset => asset.kind === kind).length >= kindLimit(kind);
        if (slot === 'refmod') return refmodRefs.length >= MAX_REFMOD_ASSETS;
        return false;
    }
    function slotSelected(slot, id) {
        if (slot === 'refs') return selectedFiles.refs.some(asset => asset.id === id);
        if (slot === 'refmod') return refmodRefs.some(asset => asset.id === id);
        return selectedFiles[slot]?.id === id;
    }

    const SLOT_LABELS = {
        get first() { return tr('首帧', "First frame"); },
        get last() { return tr('尾帧', "Last frame"); },
        get canvas() { return tr('画布', "Canvas"); },
        get mask() { return tr('蒙版', "Mask"); },
    };

    function libraryOptions(slot) {
        const eligible = library.filter(asset => slotKinds(slot).includes(asset.kind) && !slotSelected(slot, asset.id) && !slotFull(slot, asset.kind));
        if (!eligible.length) return '';
        const label = isMultiSlot(slot) ? tr('添加已上传的素材', "Add uploaded asset") : tr(`选已有${SLOT_LABELS[slot]}`, tr.format`Select existing ${SLOT_LABELS[slot]}`);
        const options = eligible.map(asset => `<option value="${escapeHtml(asset.id)}">${escapeHtml(asset.name)}</option>`).join('');
        return `<select class="qin-select" data-library-slot="${slot}" aria-label="${label}"><option value="">${label}</option>${options}</select>`;
    }

    function slotCard(slot) {
        return selectedFiles[slot] ? renderMedia(selectedFiles[slot], SLOT_LABELS[slot], slot)
            : uploadButton(slot, tr(`上传${SLOT_LABELS[slot]}`, tr.format`Upload ${SLOT_LABELS[slot]}`), uploading);
    }

    const MODE_ASSET_TEXT = {
        get fl2va() { return [tr('首尾帧', "First/last frame"), tr('首帧和尾帧可独立选择', "Select first and last frames independently")]; },
        get ref2va() { return [tr('参考素材', "Reference assets"), tr('最多 5 张图片、16 段视频、1 段音频', "Up to 5 images, 16 videos, and 1 audio clip")]; },
        get remake() { return [tr('动作引导与角色图', "Motion reference and character images"), tr('1 段动作引导视频，最多 5 张角色图（也可只用 RefMod）', "1 motion reference video and up to 5 character images (or RefMod alone)")]; },
        get inpaint() { return [tr('画布、蒙版与参考', "Canvas, mask and references"), tr('画布和蒙版可选图片或视频，另可加最多 5 张参考图、1 条音频', "Canvas and mask accept images or videos, with up to 5 reference images and 1 audio clip")]; },
        get image() { return [tr('参考图（可选）', "Reference images (optional)"), tr('不选则为文生图；选图后在提示词里用 <Picture 1> 引用，最多 5 张', "Leave empty for text-to-image. Otherwise reference images as <Picture 1> in the prompt (up to 5).")]; },
    };

    // 参考素材卡：按种类编号，生成提示词里可引用的 <Picture n> / <Video n> / <Audio n>。
    function refCards() {
        const counts = { image: 0, video: 0, audio: 0 };
        const cards = selectedFiles.refs.map((asset, index) => {
            const token = `<${MEDIA_KINDS[asset.kind].prefix} ${++counts[asset.kind]}>`;
            return renderMedia(asset, token, String(index), token);
        });
        const hasSpace = Object.keys(MEDIA_KINDS).some(kind => counts[kind] < kindLimit(kind));
        return { cards, hasSpace };
    }

    function renderAssets() {
        for (const item of view.querySelectorAll('[data-mode]')) {
            item.classList.toggle('is-active', item.dataset.mode === mode);
            item.setAttribute('aria-pressed', String(item.dataset.mode === mode));
        }
        const canvas = el('assets');
        const galleryActions = el('gallery-actions');
        const libraryBox = el('library');
        canvas.classList.toggle('is-refs', mode !== 'fl2va');
        [el('asset-title').textContent, el('asset-summary').textContent] = MODE_ASSET_TEXT[mode];
        const pick = (slot, label) => action('pick-gallery', label, 'images', 'qin-btn-xs', `data-slot="${slot}"${uploading ? ' disabled' : ''}`);
        if (mode === 'fl2va') {
            canvas.innerHTML = slotCard('first') + slotCard('last');
            galleryActions.innerHTML = pick('first', tr('素材库选首帧', "First frame from library")) + pick('last', tr('素材库选尾帧', "Last frame from library"));
            libraryBox.innerHTML = libraryOptions('first') + libraryOptions('last');
        } else {
            const { cards, hasSpace } = refCards();
            const heads = mode === 'inpaint' ? [slotCard('canvas'), slotCard('mask')] : [];
            if (hasSpace) cards.push(uploadButton('refs', mode === 'remake' ? tr('添加引导视频或角色图', "Add motion reference or character image") : tr('添加素材', "Add assets"), uploading));
            canvas.innerHTML = [...heads, ...cards].join('');
            galleryActions.innerHTML = (mode === 'inpaint' ? pick('canvas', tr('素材库选画布', "Canvas from library")) + pick('mask', tr('素材库选蒙版', "Mask from library")) : '') +
                (hasSpace ? pick('refs', tr('从素材库添加', "Add from library")) : '');
            libraryBox.innerHTML = (mode === 'inpaint' ? libraryOptions('canvas') + libraryOptions('mask') : '') + libraryOptions('refs');
        }
        galleryActions.hidden = !galleryActions.childElementCount;
        libraryBox.hidden = !libraryBox.childElementCount;
        applyModeUi();
        updateDuration();
    }

    // 显示与当前模式相关的设置，隐藏的区域同时禁用控件，避免不可见的必填项挡住提交。
    function toggleSection(node, visible) {
        node.hidden = !visible;
        for (const control of [node, ...node.querySelectorAll('input, select, textarea')]) {
            if ('disabled' in control && control !== node) control.disabled = !visible;
        }
    }

    function frameSizeReference() {
        if (mode !== 'fl2va' || fieldFor('frameSizeMode').value === 'fixed') return null;
        return selectedFiles.first || selectedFiles.last;
    }

    function readFrameDimensions(asset) {
        if (!frameDimensions.has(asset)) {
            const measured = (async () => {
                const response = await fetch(`/api/studio/tela/assets/${encodeURIComponent(asset.id)}`, {
                    credentials: 'same-origin',
                    headers: { 'X-Studio-Workspace': workspaceId },
                });
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const { naturalWidth, naturalHeight } = await inspectAndResizeImage(await response.blob(), { shouldResize: false });
                return { width: naturalWidth, height: naturalHeight };
            })().catch(cause => {
                frameDimensions.delete(asset);
                throw new Error(tr('无法读取帧图片尺寸，请重新选择图片或切换到固定宽高。', "Could not read frame dimensions. Select the image again or choose fixed dimensions."), { cause });
            });
            frameDimensions.set(asset, measured);
        }
        return frameDimensions.get(asset);
    }

    function updateFrameSizePreview() {
        const revision = ++frameSizeRevision;
        const preview = el('frame-size-preview');
        const scaleMode = mode === 'fl2va' && fieldFor('frameSizeMode').value === 'scale';
        const asset = frameSizeReference();
        preview.hidden = !scaleMode;
        if (!scaleMode) return;
        if (!asset) {
            preview.textContent = tr('添加首帧后自动计算宽高。仅有尾帧时按尾帧计算，两帧都空时使用下方的宽高。', "Dimensions follow the first frame, or the last frame if it is the only image. With no frames, use the fields below.");
            return;
        }
        const scale = normalizeTelaFrameScale(fieldFor('frameResolutionScale').value);
        const frameLabel = asset === selectedFiles.first ? tr('首帧', "First frame") : tr('尾帧', "Last frame");
        preview.textContent = tr('正在读取图片尺寸…', "Reading image dimensions…");
        void readFrameDimensions(asset).then(source => {
            if (revision !== frameSizeRevision) return;
            const target = computeTelaFrameSize(source.width, source.height, scale);
            preview.textContent = tr(`${frameLabel} ${source.width}×${source.height} · 输出 ${target.width}×${target.height}`, tr.format`${frameLabel} ${source.width}×${source.height} · Output ${target.width}×${target.height}`);
        }).catch(error => {
            if (revision === frameSizeRevision) preview.textContent = error.message;
        });
    }

    function applyModeUi() {
        const image = outputKind() === 'image';
        const adaptive = mode === 'remake' || mode === 'inpaint';
        toggleSection(el('remake-settings'), mode === 'remake');
        toggleSection(el('inpaint-settings'), mode === 'inpaint');
        el('auto-size-row').hidden = !adaptive;
        const autoSize = fieldFor('autoSize');
        autoSize.disabled = !adaptive;
        toggleSection(el('frame-size-settings'), mode === 'fl2va');
        fieldFor('frameResolutionScale').closest('label').hidden = mode !== 'fl2va' || fieldFor('frameSizeMode').value === 'fixed';
        fieldFor('frameResolutionScale').disabled = fieldFor('frameResolutionScale').closest('label').hidden;
        const useFrameSize = Boolean(frameSizeReference());
        for (const name of ['width', 'height']) {
            const field = fieldFor(name);
            field.closest('label').hidden = useFrameSize;
            field.disabled = useFrameSize || (adaptive && autoSize.checked);
        }
        updateFrameSizePreview();
        for (const node of view.querySelectorAll('.qin-tela-video-only')) toggleSection(node, !image);
        const audio = fieldFor('audio');
        const forcedAudio = [...audio.options].find(option => option.value === 'forced');
        forcedAudio.disabled = !['ref2va', 'remake', 'inpaint'].includes(mode);
        if (forcedAudio.disabled && audio.value === 'forced') audio.value = 'generate';
        const refCache = fieldFor('refCache');
        refCache.disabled = mode !== 'ref2va';
        el('ref-cache-settings').hidden = refCache.disabled;
        if (refCache.disabled) refCache.value = 'off';
        const lockSampling = mode === 'remake' && !fieldFor('samplingOverride').checked;
        for (const name of ['sampler', 'steps', 'cfg']) fieldFor(name).disabled = lockSampling;
        el('render-preset-row').hidden = !['fl2va', 'ref2va'].includes(mode);
        el('stage-title').textContent = image ? tr('图片预览', "Image preview") : tr('视频预览', "Video preview");
        el('generate-label').textContent = image ? tr('生成图片', "Generate image") : tr('生成视频', "Generate video");
        for (const row of [...el('extra-params').children]) {
            const param = TELA_OPTIONAL_PARAMS.find(item => item.key === row.dataset.extraParamKey);
            if (param && !telaParamAvailable(param, mode, image)) row.remove();
        }
        updateExtraParamPicker();
    }

    function selectAsset(slot, asset) {
        if (slot === 'refs') selectedFiles.refs.push(asset);
        else if (slot === 'refmod') refmodRefs.push(asset);
        else selectedFiles[slot] = asset;
        clearPreview();
        if (slot === 'refmod') renderRefMod();
    }

    async function postTelaAsset(file, kind, signal) {
        const asset = await uploadTelaAsset(file, file.name, { workspaceId, signal, ephemeral: privacy.enabled || el('privacy-enabled').checked });
        if (asset.kind !== kind) throw new Error(tr('服务未返回可用的素材', "Service did not return a usable asset"));
        if (!library.some(item => item.id === asset.id)) library = [...library, asset];
        return asset;
    }

    function canPickGalleryAsset(slot, item) {
        if (!slotKinds(slot).includes(item.kind)) return false;
        if (!isMultiSlot(slot)) return true;
        const imported = importedGalleryAssets.get(item.id);
        return !slotFull(slot, item.kind) && !slotSelected(slot, imported?.id);
    }

    async function pickGalleryAsset(slot, item, signal) {
        if (store.auth.user?.userId !== workspaceId) throw new Error(tr('工作区已切换，请重新打开素材库。', "Workspace changed. Reopen the asset library."));
        if (!canPickGalleryAsset(slot, item)) throw new Error(tr('该素材已选中、类型不适用，或同类素材已达上限。', "The asset is already selected, incompatible, or the limit for this type has been reached."));
        const existing = importedGalleryAssets.get(item.id);
        if (existing) {
            selectAsset(slot, existing);
            return;
        }
        if (item.sizeBytes > MAX_TELA_ASSET_BYTES) throw new Error(tr('单个素材不能超过 256 MiB。', "Each asset must be 256 MiB or smaller."));
        const response = await fetch(item.url, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal });
        if (!response.ok) throw new Error(tr(`无法读取素材（${response.status}）`, tr.format`Unable to read asset (${response.status})`));
        if (!matchesMediaMime(response.headers.get('Content-Type'), item.kind)) throw new Error(tr('素材内容类型与所选类型不一致。', "Asset content type differs from the selected type."));
        if (Number(response.headers.get('Content-Length')) > MAX_TELA_ASSET_BYTES) throw new Error(tr('单个素材不能超过 256 MiB。', "Each asset must be 256 MiB or smaller."));
        const blob = await response.blob();
        if (!blob.size) throw new Error(tr('素材文件为空。', "The asset file is empty."));
        if (blob.size > MAX_TELA_ASSET_BYTES) throw new Error(tr('单个素材不能超过 256 MiB。', "Each asset must be 256 MiB or smaller."));
        if (store.auth.user?.userId !== workspaceId) throw new Error(tr('工作区已切换，请重新打开素材库。', "Workspace changed. Reopen the asset library."));
        const file = new File([blob], item.name, { type: blob.type });
        const asset = await postTelaAsset(file, item.kind, signal);
        signal.throwIfAborted();
        importedGalleryAssets.set(item.id, asset);
        selectAsset(slot, asset);
    }

    async function openGalleryPicker(slot) {
        if (uploading) return;
        const controller = new AbortController();
        const title = { first: tr('从素材库选择首帧', "Select first frame from library"), last: tr('从素材库选择尾帧', "Select last frame from library"), canvas: tr('从素材库选择画布', "Select canvas from library"), mask: tr('从素材库选择蒙版', "Select mask from library"), refs: tr('从素材库添加参考素材', "Add reference assets from library"), refmod: tr('从素材库添加 RefMod 素材', "Add RefMod assets from library") }[slot];
        const dialog = document.createElement('dialog');
        dialog.className = 'qin-tela-gallery-dialog';
        dialog.setAttribute('aria-label', title);
        dialog.innerHTML = `<div class="qin-tela-heading"><h3>${title}</h3>
            <button type="button" class="qin-icon-btn" data-gallery-close aria-label="${tr("关闭", "Close")}">${icon('x', 15)}</button></div>
            <div class="qin-tela-gallery-tools">
                <input type="search" class="qin-input" placeholder="${tr("搜索文件名", "Search filenames")}" aria-label="${tr("搜索文件名", "Search filenames")}" data-gallery-search />
                ${slotKinds(slot).length > 1 ? `<select class="qin-select" aria-label="${tr("素材类型", "Asset type")}" data-gallery-kind><option value="">${tr("全部类型", "All types")}</option>
                    ${slotKinds(slot).map(kind => `<option value="${kind}">${MEDIA_KINDS[kind].label}</option>`).join('')}</select>` : ''}
            </div>
            <p class="qin-tela-status" data-gallery-status role="status">${tr("正在读取素材库…", "Loading asset library…")}</p>
            <div class="qin-tela-gallery-grid" data-gallery-grid></div>
            <button type="button" class="qin-btn-xs" data-gallery-more hidden>${tr("显示更多", "Show more")}</button>`;
        const search = dialog.querySelector('[data-gallery-search]');
        const type = dialog.querySelector('[data-gallery-kind]');
        const status = dialog.querySelector('[data-gallery-status]');
        const grid = dialog.querySelector('[data-gallery-grid]');
        const more = dialog.querySelector('[data-gallery-more]');
        let items = [];
        let limit = GALLERY_BATCH_SIZE;
        function render() {
            const query = search.value.trim().toLowerCase();
            const visible = items.filter(item => (!type?.value || item.kind === type.value) && item.name.toLowerCase().includes(query));
            grid.innerHTML = visible.slice(0, limit).map(item => {
                const label = MEDIA_KINDS[item.kind].label;
                const preview = item.kind === 'image' ? `<img src="${escapeHtml(item.url)}" alt="" loading="lazy" />` : icon(MEDIA_KINDS[item.kind].icon, 27);
                return `<button type="button" class="qin-tela-gallery-item" data-gallery-item="${escapeHtml(item.id)}" title="${escapeHtml(item.name)}">${preview}
                    <strong>${escapeHtml(item.name)}</strong><span>${label}</span></button>`;
            }).join('');
            more.hidden = visible.length <= limit;
            status.textContent = visible.length ? tr(`${visible.length} 个可用素材`, tr.format`${visible.length} available assets`) : tr('暂无符合条件的素材，可上传本地文件。', "No matching assets. Upload local files.");
        }
        dialog.querySelector('[data-gallery-close]').addEventListener('click', () => dialog.close());
        dialog.addEventListener('close', () => { controller.abort(); removeAfterExit(dialog); }, { once: true });
        for (const control of [search, type].filter(Boolean)) control.addEventListener('input', () => { limit = GALLERY_BATCH_SIZE; render(); });
        more.addEventListener('click', () => { limit += GALLERY_BATCH_SIZE; render(); });
        grid.addEventListener('click', async event => {
            const target = event.target.closest('[data-gallery-item]');
            const item = target && items.find(candidate => String(candidate.id) === target.dataset.galleryItem);
            if (!item || uploading) return;
            uploading = true;
            updateButtons();
            renderAssets();
            status.textContent = tr('正在导入素材…', "Importing assets…");
            try {
                await pickGalleryAsset(slot, item, controller.signal);
                setStatus('asset-status', tr('已从工作室素材库添加。', "Added from the studio asset library."), 'ok');
                dialog.close();
            } catch (error) {
                if (!controller.signal.aborted) status.textContent = error.message;
            } finally {
                uploading = false;
                renderAssets();
                updateButtons();
                void refreshMemoryState();
            }
        });
        document.body.append(dialog);
        dialog.showModal();
        try {
            const gallery = await studioApi.getGallery();
            if (!dialog.open) return;
            if (store.auth.user?.userId !== workspaceId) { dialog.close(); return; }
            items = (Array.isArray(gallery.items) ? gallery.items : []).map(item => galleryAsset(item, workspaceId))
                .filter(item => item && canPickGalleryAsset(slot, item));
            render();
        } catch (error) {
            if (dialog.open) status.textContent = tr(`素材库读取失败。${error.message}`, tr.format`Failed to load asset library. ${error.message}`);
        }
    }

    async function uploadFiles(slot, files) {
        if (uploading || !files.length) return;
        const batch = isMultiSlot(slot) ? files : files.slice(0, 1);
        const errors = [];
        uploading = true;
        updateButtons();
        renderAssets();
        setStatus('asset-status', tr('正在保存素材到工作室…', "Saving assets to studio…"));
        try {
            for (const file of batch) {
                const kind = fileKind(file);
                if (!kind || !slotKinds(slot).includes(kind)) {
                    errors.push(tr(`${file.name} 的文件格式不适用于此位置`, tr.format`${file.name} has an unsupported file type for this slot`));
                    continue;
                }
                if (slotFull(slot, kind)) {
                    errors.push(tr(`${MEDIA_KINDS[kind].label}已达到添加上限`, tr.format`${MEDIA_KINDS[kind].label} reached the asset limit`));
                    continue;
                }
                try {
                    const asset = await postTelaAsset(file, kind);
                    selectAsset(slot, asset);
                } catch (error) {
                    errors.push(`${file.name} · ${error.message}`);
                }
            }
        } finally {
            uploading = false;
            renderAssets();
            updateButtons();
            setStatus('asset-status', [...new Set(errors)].join('；'), errors.length ? 'error' : '');
            void refreshMemoryState();
        }
    }

    function addLora(existing = null) {
        const row = document.createElement('div');
        row.className = 'qin-tela-lora-row';
        row.innerHTML = `
            ${field(tr('LoRA 文件', "LoRA file"), textInput('loraPath', tr(`list="${loraListId}" placeholder="选择或填写路径"`, tr.format`list="${loraListId}" placeholder="Select or enter path"`)))}
            ${field(tr('权重', "Weight"), numberInput('loraWeight', 1, 'min="-100" max="100" step="any" required'))}
            ${field(tr('模式', "Mode"), choiceInput('loraMode', [['branch', 'Branch'], ['fold', 'Fold']]))}
            ${action('remove-lora', '', 'x', 'qin-btn-xs', tr('aria-label="删除 LoRA"', "aria-label=\"Remove LoRA\""))}`;
        el('loras').append(row);
        if (existing) {
            row.querySelector('[name="loraPath"]').value = existing.path || '';
            row.querySelector('[name="loraWeight"]').value = existing.weight ?? 1;
            row.querySelector('[name="loraMode"]').value = existing.mode === 'fold' ? 'fold' : 'branch';
        } else {
            clearPreview();
            row.querySelector('input').focus();
        }
    }

    function availableExtraParams() {
        const used = new Set([...el('extra-params').children].map(row => row.dataset.extraParamKey));
        return TELA_OPTIONAL_PARAMS.filter(param => telaParamAvailable(param, mode, outputKind() === 'image') && !used.has(param.key)).map(localizedExtraParam);
    }

    function updateExtraParamPicker() {
        const picker = el('extra-param-picker');
        const available = availableExtraParams();
        picker.replaceChildren(
            new Option(available.length ? tr('选择需要添加的参数', "Select a parameter to add") : tr('已添加全部可选参数', "All optional parameters added"), ''),
            ...available.map(param => new Option(param.label, param.key)),
        );
        picker.disabled = !available.length;
        button('add-extra-param').disabled = true;
    }

    function addExtraParam(key, value, focus = false) {
        const param = availableExtraParams().find(option => option.key === key);
        if (!param) return;
        const row = document.createElement('div');
        row.className = 'qin-tela-extra-row';
        row.dataset.extraParamKey = key;

        const control = document.createElement(param.type === 'select' ? 'select' : param.type === 'textarea' ? 'textarea' : 'input');
        control.className = param.type === 'select' ? 'qin-select' : param.type === 'textarea' ? 'qin-textarea' : 'qin-input mono';
        control.dataset.extraParamValue = '';
        control.required = true;
        if (param.type === 'select') {
            control.replaceChildren(...param.choices.map(([optionValue, label]) => new Option(label, optionValue)));
        } else if (param.type === 'number') {
            control.type = 'number';
            if (param.min != null) control.min = param.min;
            if (param.max != null) control.max = param.max;
            if (param.step != null) control.step = param.step;
        } else if (param.type === 'textarea') {
            control.rows = 3;
        } else {
            control.type = 'text';
        }
        if (param.placeholder) control.placeholder = param.placeholder;
        control.value = value ?? param.defaultValue ?? '';

        const label = document.createElement('label');
        label.className = 'qin-field';
        const title = document.createElement('span');
        title.textContent = param.label;
        label.append(title, control);
        row.append(label);
        row.insertAdjacentHTML('beforeend', action('remove-extra-param', '', 'x', 'qin-btn-xs', tr(`aria-label="移除 ${escapeHtml(param.label)}"`, tr.format`aria-label="Remove ${escapeHtml(param.label)}"`)));
        if (param.description) {
            const note = document.createElement('p');
            note.className = 'qin-tela-note';
            note.id = `${loraListId}_extra_${param.key}`;
            note.textContent = param.description;
            control.setAttribute('aria-describedby', note.id);
            row.append(note);
        }
        el('extra-params').append(row);
        if (focus) {
            clearPreview();
            control.focus();
        }
    }

    function addCustomParam(existing = null, focus = false) {
        if (el('custom-params').children.length >= TELA_CUSTOM_PARAM_MAX) {
            showToast(tr(`自定义参数最多添加 ${TELA_CUSTOM_PARAM_MAX} 项。`, tr.format`Up to ${TELA_CUSTOM_PARAM_MAX} custom parameters are allowed.`), 'warn');
            return;
        }
        const row = document.createElement('div');
        row.className = 'qin-tela-custom-row';
        row.innerHTML = `
            ${field(tr('参数名', "Flag name"), textInput('customParamKey', tr('placeholder="如 --preload-codecs" spellcheck="false"', 'placeholder="e.g. --preload-codecs" spellcheck="false"')))}
            ${field(tr('参数值', "Value"), textInput('customParamValue', tr('placeholder="留空则按开关传递" spellcheck="false"', 'placeholder="Leave blank for switch flag" spellcheck="false"')))}
            ${action('remove-custom-param', '', 'x', 'qin-btn-xs', tr('aria-label="删除自定义参数"', 'aria-label="Remove custom parameter"'))}`;
        el('custom-params').append(row);
        if (existing) {
            row.querySelector('[name="customParamKey"]').value = existing.key || '';
            row.querySelector('[name="customParamValue"]').value = existing.value ?? '';
        } else if (focus) {
            clearPreview();
            row.querySelector('[name="customParamKey"]').focus();
        }
    }

    function captureRenderDraft() {
        const draft = Object.fromEntries(RENDER_FIELDS.map(name => [name, fieldFor(name).value.trim()]));
        for (const name of MODE_CHECK_FIELDS) draft[name] = fieldFor(name).checked;
        const checkpoint = fieldFor('checkpointSelect').value;
        draft.checkpoint = checkpoint === MODEL_MANUAL ? fieldFor('checkpoint').value.trim() : checkpoint;
        draft.loras = [...el('loras').children].map(row => ({
            path: row.querySelector('[name="loraPath"]').value.trim(),
            weight: row.querySelector('[name="loraWeight"]').value,
            mode: row.querySelector('[name="loraMode"]').value,
        }));
        draft.extraParams = [...el('extra-params').children].map(row => ({
            key: row.dataset.extraParamKey,
            value: row.querySelector('[data-extra-param-value]').value.trim(),
        }));
        draft.customParams = [...el('custom-params').children].map(row => ({
            key: row.querySelector('[name="customParamKey"]').value.trim(),
            value: row.querySelector('[name="customParamValue"]').value.trim(),
        }));
        return draft;
    }

    function restoreRenderDraft(draft = {}) {
        const values = { ...RENDER_DEFAULTS, ...MODE_DEFAULTS[mode], ...draft };
        for (const name of MODE_CHECK_FIELDS) fieldFor(name).checked = values[name] === true;
        for (const name of RENDER_FIELDS) {
            const input = fieldFor(name);
            input.value = values[name] ?? '';
            input.setCustomValidity('');
            if (input.options && !input.value) input.value = RENDER_DEFAULTS[name];
        }
        const select = fieldFor('checkpointSelect');
        const checkpoint = typeof values.checkpoint === 'string' ? values.checkpoint : '';
        select.value = [...select.options].some(option => option.value === checkpoint) ? checkpoint : MODEL_MANUAL;
        fieldFor('checkpoint').value = checkpoint;
        fieldFor('checkpoint').setCustomValidity('');
        updateManualCheckpoint();
        el('loras').replaceChildren();
        if (Array.isArray(values.loras)) values.loras.slice(0, 64).filter(lora => lora && typeof lora === 'object').forEach(addLora);
        el('extra-params').replaceChildren();
        if (Array.isArray(values.extraParams)) {
            for (const param of values.extraParams) {
                if (param && typeof param === 'object') addExtraParam(param.key, param.value);
            }
        }
        el('custom-params').replaceChildren();
        if (Array.isArray(values.customParams)) {
            for (const param of values.customParams.slice(0, TELA_CUSTOM_PARAM_MAX)) {
                if (param && typeof param === 'object') addCustomParam(param);
            }
        }
        updateExtraParamPicker();
        updateDuration();
        applyModeUi();
    }

    function readRenderParams() {
        const shift = fieldFor('shift');
        const shiftValue = shift.value.trim();
        const validShift = !shiftValue || (/^\d+(?:\.\d+)?\/\d+(?:\.\d+)?$/.test(shiftValue) && shiftValue.split('/').every(value => Number(value) > 0));
        shift.setCustomValidity(validShift ? '' : tr('Shift 请填写用斜杠隔开的视频和音频正数，例如 12/3。', "Enter positive video and audio Shift values separated by a slash, e.g. 12/3."));
        for (const input of form.querySelectorAll('[name="checkpoint"], [name="loraPath"]')) {
            const path = input.value.trim().replaceAll('\\', '/');
            const valid = !path || (/\.safetensors$/i.test(path) && !/[:@]/.test(path) &&
                path.split('/').every(piece => piece && piece !== '.' && piece !== '..'));
            input.setCustomValidity(valid ? '' : tr('请输入模型目录内的 .safetensors 相对路径。', "Enter a relative .safetensors path in the models directory."));
        }
        const extraParams = [];
        for (const row of el('extra-params').children) {
            const key = row.dataset.extraParamKey;
            const input = row.querySelector('[data-extra-param-value]');
            input.setCustomValidity('');
            if (!input.value.trim()) {
                input.setCustomValidity(tr('请填写可选参数的值，或移除该参数。', "Enter a value for the optional parameter or remove it."));
                continue;
            }
            try {
                extraParams.push({ key, value: parseTelaOptionalParamValue(key, input.value.trim()) });
            } catch (error) {
                input.setCustomValidity(error.message);
            }
        }
        const customParams = [];
        for (const row of el('custom-params').children) {
            const keyInput = row.querySelector('[name="customParamKey"]');
            const valueInput = row.querySelector('[name="customParamValue"]');
            keyInput.setCustomValidity('');
            valueInput.setCustomValidity('');
            const rawKey = keyInput.value.trim();
            const rawValue = valueInput.value.trim();
            if (!rawKey && !rawValue) continue;
            let key = '';
            try {
                key = parseTelaCustomParamKey(rawKey);
            } catch (error) {
                keyInput.setCustomValidity(error.message);
                continue;
            }
            try {
                const value = parseTelaCustomRowValue(key, rawValue, {
                    mode, imageOutput: outputKind() === 'image', extraParams, customParams, refCache: fieldFor('refCache').value,
                });
                customParams.push({ key, value });
            } catch (error) {
                valueInput.setCustomValidity(error.message);
            }
        }
        for (const control of form.elements) {
            if (control.name === 'prompt' || !control.willValidate || control.validity.valid) continue;
            const details = control.closest('details');
            if (details) details.open = true;
            control.reportValidity();
            return null;
        }
        const draft = captureRenderDraft();
        const loras = draft.loras.filter(lora => lora.path).map(lora => ({ ...lora, weight: Number(lora.weight) }));
        if (loras.length > 64) {
            showToast(tr('Tela 最多接受 64 项 LoRA。', "Tela accepts up to 64 LoRAs."), 'warn');
            return null;
        }
        const common = Object.fromEntries(Object.entries(draft).filter(([name]) => !MODE_ONLY_FIELDS.includes(name)));
        return { ...common, ...Object.fromEntries(NUMERIC_RENDER_FIELDS.map(name => [name, Number(draft[name])])),
            loras, extraParams, customParams, steps: draft.steps ? Number(draft.steps) : null };
    }

    async function saveRenderPreset() {
        if (savingRenderPreset || !workspaceId || workspaceId !== store.auth.user?.userId) return;
        const params = readRenderParams();
        if (!params) return;
        const saveMode = mode;
        const frameSizeMode = fieldFor('frameSizeMode').value;
        const frameScale = normalizeTelaFrameScale(fieldFor('frameResolutionScale').value);
        if (saveMode === 'fl2va' && frameSizeReference()) {
            for (const name of ['width', 'height']) {
                if (!Number.isInteger(params[name]) || params[name] < 32 || params[name] > 8192 || params[name] % 32) params[name] = RENDER_DEFAULTS[name];
            }
        }
        savingRenderPreset = true;
        updateButtons();
        setStatus('render-preset-status', tr('正在保存分镜参数…', "Saving storyboard settings…"));
        try {
            store.updateConfig(config => {
                config.telaRenderPresets = { ...config.telaRenderPresets, [saveMode]: params };
                if (saveMode === 'fl2va') Object.assign(config.rp, { telaSizeMode: frameSizeMode, telaResolutionScale: frameScale });
            }, { immediate: true });
            await store.flushConfigSave();
            if (mode === saveMode) setStatus('render-preset-status', tr(`已保存 ${saveMode.toUpperCase()} 分镜参数`, tr.format`Saved ${saveMode.toUpperCase()} storyboard settings`), 'ok');
        } catch (error) {
            if (mode === saveMode) setStatus('render-preset-status', tr(`分镜参数保存失败。${error.message}`, tr.format`Failed to save storyboard settings. ${error.message}`), 'error');
        } finally {
            savingRenderPreset = false;
            updateButtons();
        }
    }

    function generationPayload() {
        if (!fieldFor('prompt').reportValidity()) return null;
        const params = readRenderParams();
        if (!params) return null;
        const fail = message => { setStatus('asset-status', message, 'error'); return null; };
        const refs = mode === 'fl2va' ? [] : selectedFiles.refs;
        if (mode === 'ref2va' && !refs.length) return fail(tr('Ref2VA 需要至少一个参考素材。', "Ref2VA requires at least one reference asset."));
        if (mode === 'remake') {
            if (refs.filter(asset => asset.kind === 'video').length !== 1) return fail(tr('Remake 需要恰好 1 段动作引导视频。', "Remake requires exactly one motion reference video."));
            if (!refs.some(asset => asset.kind === 'image') && !hasTelaRefMod(params)) return fail(tr('Remake 需要至少一张角色图，或在进阶参数里添加 RefMod。', "Remake requires at least one character image or a RefMod in advanced parameters."));
        }
        if (mode === 'inpaint' && (!selectedFiles.canvas || !selectedFiles.mask)) return fail(tr('局部重绘需要先选择画布和蒙版。', "Inpainting requires a canvas and mask."));
        if (params.audio === 'forced' && !refs.some(asset => asset.kind === 'video' || asset.kind === 'audio')) {
            return fail(tr('沿用参考音频需要引导视频或参考音频。', "Reusing reference audio requires a motion reference video or reference audio."));
        }
        const slotAssets = mode === 'fl2va' ? [selectedFiles.first, selectedFiles.last] : [...refs, ...(mode === 'inpaint' ? [selectedFiles.canvas, selectedFiles.mask] : [])];
        const privateExecution = privacy.enabled || el('privacy-enabled').checked || slotAssets.some(asset => asset?.ephemeral);
        if (privateExecution && privacy.outputStorage !== 'library') return fail(tr('请重启工作室服务，以启用隐私成品本地保存。', "Restart the studio service to save private render outputs to the library."));
        const payload = {
            ...params,
            mode,
            ...(privateExecution ? { privateExecution: true } : {}),
            prompt: fieldFor('prompt').value.trim(),
            firstFrame: mode === 'fl2va' ? selectedFiles.first?.id || '' : '',
            lastFrame: mode === 'fl2va' ? selectedFiles.last?.id || '' : '',
            refs: refs.map(asset => asset.id),
        };
        if (mode === 'remake' || mode === 'inpaint') payload.autoSize = fieldFor('autoSize').checked;
        if (mode === 'remake') {
            Object.assign(payload, { remakeKind: fieldFor('remakeKind').value, samplingOverride: fieldFor('samplingOverride').checked,
                pins: fieldFor('pins').value.trim() });
            if (fieldFor('keyframeUntil').value.trim()) payload.keyframeUntil = Number(fieldFor('keyframeUntil').value);
        }
        if (mode === 'inpaint') {
            Object.assign(payload, {
                canvas: selectedFiles.canvas.id, mask: selectedFiles.mask.id,
                denoise: Number(fieldFor('denoise').value), diffDiffusion: fieldFor('diffDiffusion').value,
                facefix: fieldFor('facefix').checked, maskInvert: fieldFor('maskInvert').checked,
                maskGrow: Number(fieldFor('maskGrow').value), maskFeather: Number(fieldFor('maskFeather').value),
            });
        }
        return payload;
    }

    async function connect(restart = false) {
        if (!connectionForm.reportValidity()) return;
        connecting = true;
        updateButtons();
        setStatus('connection', restart ? tr('正在重启 Tela…', "Restarting Tela…") : tr('正在连接并扫描模型…', "Connecting and scanning models…"));
        const payload = Object.fromEntries(new FormData(connectionForm));
        for (const [key, value] of Object.entries(payload)) {
            if (key !== 'password') payload[key] = value.trim();
        }
        if (payload.mode === 'local') {
            for (const key of ['sshHost', 'sshPort', 'sshUser', 'identityFile', 'password', 'hostFingerprint']) delete payload[key];
        } else {
            payload.sshPort = payload.sshPort ? Number(payload.sshPort) : '';
        }
        payload.servePort = Number(payload.servePort);
        payload.shareGpu = setting('shareGpu').value === 'true';
        payload.comfyUrl ||= comfyUrl || DEFAULT_COMFY_URL;
        payload.restart = restart;
        try {
            const state = await api('/connect', { method: 'POST', payload });
            applyState(state);
            el('connection-settings').open = !state.connected || Boolean(state.warning);
            setting('password').value = '';
        } catch (error) {
            setStatus('connection', error.message, 'error');
        } finally {
            connecting = false;
            updateButtons();
        }
    }

    async function changeFrontendPort() {
        if (!portForm.reportValidity()) return;
        const previousPort = frontendPort;
        settingPort = true;
        updateButtons();
        try {
            const port = Number(portForm.elements.namedItem('port').value);
            const state = await api('/frontend', { method: 'POST', payload: { port } });
            setFrontendPort(state.frontendPort);
            setStatus('frontend-status', tr(`已切换到 ${frontendPort}`, tr.format`Switched to ${frontendPort}`), 'ok');
            if (frontendPort !== previousPort && location.port === String(previousPort) && /^\/tela\/?$/.test(location.pathname)) {
                const url = new URL(location.href);
                url.port = frontendPort;
                window.setTimeout(() => location.assign(url.href), 850);
            }
        } catch (error) {
            setStatus('frontend-status', error.message, 'error');
        } finally {
            settingPort = false;
            updateButtons();
        }
    }

    async function freeMemory() {
        freeing = true;
        updateButtons();
        try {
            await api('/free', { method: 'POST', payload: {} });
            showToast(tr('Tela 显存已释放', "Tela VRAM released"), 'success');
        } catch (error) {
            setStatus('connection', error.message, 'error');
        } finally {
            freeing = false;
            updateButtons();
        }
    }

    function showCommand(value) {
        command = value || '';
        el('command').textContent = command || tr('预览或开始生成后显示', "Shown after previewing or starting generation");
        updateButtons();
    }

    function clearPreview() {
        draftRevision += 1;
        if (!previewCommand) return;
        previewCommand = false;
        if (job) showJob(job);
        else {
            showCommand('');
            setStatus('run-status', tr('等待生成', "Waiting for generation"));
        }
    }

    function showJob(data) {
        const justCompleted = data.status === 'completed' &&
            (starting || (job?.id === data.id && ACTIVE_STATUSES.has(job.status)));
        previewCommand = false;
        job = data;
        showCommand(job.command);
        const output = safeMediaUrl(job.result?.url);
        const isImage = job.result?.mediaType === 'image';
        if (output !== displayedOutput) {
            const video = el('video');
            const image = el('image');
            if (displayedOutput) {
                video.removeAttribute('src');
                video.load();
                image.removeAttribute('src');
            }
            if (output) (isImage ? image : video).src = output;
            displayedOutput = output;
        }
        el('blank').hidden = Boolean(output);
        el('video').hidden = !output || isImage;
        el('image').hidden = !output || !isImage;
        // 出片中：舞台呼吸微光 + 流光，空白提示文字也带流光
        const rendering = ACTIVE_STATUSES.has(job.status);
        el('stage').classList.toggle('is-rendering', rendering);
        el('stage').setAttribute('aria-busy', String(rendering));
        el('blank').querySelector('span')?.classList.toggle('qin-shimmer-text', rendering);
        const download = el('download');
        download.hidden = !output;
        if (output) {
            download.href = output;
            download.download = job.result.filename || (isImage ? 'tela.png' : 'tela.mp4');
        }
        const log = el('log');
        const atEnd = log.scrollHeight - log.clientHeight - log.scrollTop < 30;
        const logText = Array.isArray(job.logs) ? job.logs.map(entry => typeof entry === 'string' ? entry : entry?.message || entry?.text || '').join('\n') : job.logs;
        if (log.textContent !== (logText || tr('等待运行日志', "Waiting for run log"))) log.textContent = logText || tr('等待运行日志', "Waiting for run log");
        if (atEnd) log.scrollTop = log.scrollHeight;
        const status = JOB_STATUS[job.status] || tr('等待状态更新', "Waiting for status update");
        setStatus('run-status', job.error ? `${status} · ${job.error}` : status, job.error ? 'error' : output ? 'ok' : '');
        const timing = el('render-time');
        timing.hidden = !job.result;
        const outputStatus = job.result?.ephemeral ? tr(' · 旧临时成片', " · Legacy temporary output")
            : job.result && job.privateExecution ? tr(' · 已保存到素材库', " · Saved to library") : '';
        timing.textContent = `${formatGenerationDuration(job.result?.durationMs ?? job.durationMs)}${outputStatus}`;
        el('private-list').querySelectorAll('[data-private-job]').forEach(control => control.classList.toggle('is-active', control.dataset.privateJob === job.id));
        updateButtons();
        if (justCompleted && data.result?.id) {
            if (!data.result.ephemeral) onResult?.(data.result);
            void refreshMemoryState();
        }
        const callback = directorJobs.get(data.id);
        if (callback && !ACTIVE_STATUSES.has(data.status)) {
            directorJobs.delete(data.id);
            if (data.status === 'completed' && data.result?.id) callback(data.result);
        }
    }

    function schedulePoll(delay = 850) {
        window.clearTimeout(pollTimer);
        if (!ACTIVE_STATUSES.has(job?.status)) return;
        pollTimer = window.setTimeout(async () => {
            try {
                const data = await api(`/jobs/${encodeURIComponent(job.id)}`);
                showJob(data.job);
                schedulePoll();
            } catch (error) {
                if ([401, 403, 404, 409].includes(error.status)) {
                    showJob({ ...job, status: 'failed', error: error.message });
                    return;
                }
                setStatus('run-status', tr(`正在重新连接日志 · ${error.message}`, tr.format`Reconnecting log · ${error.message}`), 'error');
                schedulePoll(2500);
            }
        }, delay);
    }

    // 切换模式后，把超出新模式限额或种类不适用的参考素材移除，返回移除数量。
    function pruneRefs() {
        if (mode === 'fl2va') return 0;
        const counts = {};
        const kept = selectedFiles.refs.filter(asset => (counts[asset.kind] = (counts[asset.kind] || 0) + 1) <= kindLimit(asset.kind));
        const removed = selectedFiles.refs.length - kept.length;
        selectedFiles.refs = kept;
        return removed;
    }

    function renderRefMod() {
        const full = refmodRefs.length >= MAX_REFMOD_ASSETS;
        el('refmod-assets').innerHTML = refmodRefs.map((asset, index) => `<span class="qin-tela-card-label" title="${escapeHtml(asset.name)}">
            ${icon(MEDIA_KINDS[asset.kind].icon, 13)} ${escapeHtml(asset.name)}${asset.ephemeral ? tr(' · 内存', " · In memory") : ''}
            ${action('remove-refmod-asset', '', 'x', 'qin-btn-xs', tr(`data-index="${index}" aria-label="移除 ${escapeHtml(asset.name)}"`, tr.format`data-index="${index}" aria-label="Remove ${escapeHtml(asset.name)}"`))}</span>`).join('') ||
            ('<span class="qin-tela-note">' + tr("还没有选择素材，可上传图片、视频或音频。", "No assets selected. Upload an image, video, or audio file.") + '</span>');
        el('refmod-actions').innerHTML = full ? '' : action('choose-file', tr('上传素材', "Upload asset"), 'upload', 'qin-btn-xs', `data-slot="refmod"${uploading ? ' disabled' : ''}`) +
            action('pick-gallery', tr('从素材库添加', "Add from library"), 'images', 'qin-btn-xs', `data-slot="refmod"${uploading ? ' disabled' : ''}`);
        const libraryBox = el('refmod-library');
        libraryBox.innerHTML = full ? '' : libraryOptions('refmod');
        libraryBox.hidden = !libraryBox.childElementCount;
    }

    function useRefMod() {
        const name = el('refmod-picker').value;
        if (!name) return;
        const row = [...el('extra-params').children].find(item => item.dataset.extraParamKey === 'refmod');
        if (row) {
            const input = row.querySelector('[data-extra-param-value]');
            const items = input.value.split(',').map(item => item.trim()).filter(Boolean);
            if (!items.some(item => item.split(':')[0] === name)) input.value = [...items, name].join(',');
        } else addExtraParam('refmod', name);
        updateExtraParamPicker();
        clearPreview();
        const details = el('extra-params').closest('details');
        if (details) details.open = true;
    }

    async function buildRefMod() {
        const name = refmodField('name').value.trim();
        if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,127}$/u.test(name) || ['none', 'off'].includes(name.toLowerCase())) {
            setStatus('refmod-status', tr('名称需以字母或数字开头，只含字母、数字、点、下划线和连字符。', "Name must start with a letter or digit and contain only letters, digits, dots, underscores, and hyphens."), 'error');
            return;
        }
        if (!refmodRefs.length) {
            setStatus('refmod-status', tr('请先添加至少一个参考素材。', "Add at least one reference asset first."), 'error');
            return;
        }
        const overwrite = knownRefMods.includes(name);
        if (overwrite && !window.confirm(tr(`RefMod「${name}」已存在，是否覆盖？`, tr.format`RefMod “${name}” already exists. Overwrite it?`))) return;
        const payload = { name, overwrite, refs: refmodRefs.map(asset => asset.id) };
        for (const key of ['concept', 'description', 'retention', 'dtype']) payload[key] = refmodField(key).value.trim();
        setStatus('refmod-status', tr('正在提交…', "Submitting…"));
        try {
            refmodJob = (await api('/refmods', { method: 'POST', payload })).job;
            updateButtons();
            void pollRefMod();
        } catch (error) {
            setStatus('refmod-status', error.message, 'error');
        }
    }

    async function pollRefMod() {
        window.clearTimeout(refmodTimer);
        if (!ACTIVE_STATUSES.has(refmodJob?.status)) return;
        try {
            refmodJob = (await api(`/jobs/${encodeURIComponent(refmodJob.id)}`)).job;
        } catch (error) {
            if (![401, 403, 404, 409].includes(error.status)) {
                setStatus('refmod-status', tr(`正在重新连接 · ${error.message}`, tr.format`Reconnecting · ${error.message}`), 'error');
                refmodTimer = window.setTimeout(pollRefMod, 2500);
                return;
            }
            refmodJob = { ...refmodJob, status: 'failed', error: error.message };
        }
        if (ACTIVE_STATUSES.has(refmodJob.status)) {
            const last = Array.isArray(refmodJob.logs) ? refmodJob.logs.at(-1) : '';
            setStatus('refmod-status', tr(`构建中${last ? ` · ${String(last).slice(0, 120)}` : ''}`, tr.format`Building${last ? ` · ${String(last).slice(0, 120)}` : ''}`));
            refmodTimer = window.setTimeout(pollRefMod, 1500);
        } else if (refmodJob.status === 'completed') {
            setStatus('refmod-status', tr(`已生成「${refmodJob.result?.name}」，可在上方选择使用。`, tr.format`Created “${refmodJob.result?.name}”. Select it above to use it.`), 'ok');
            try { applyModels((await api('/state')).models); } catch { /* 列表下次连接时刷新 */ }
        } else {
            setStatus('refmod-status', refmodJob.error || tr('构建失败', "Build failed"), 'error');
        }
        updateButtons();
    }

    async function submit(generate) {
        const payload = generationPayload();
        if (!payload) return;
        const directorCallback = generate && payload.mode === 'inpaint' &&
            payload.canvas === directorInpaint?.canvasAsset.id && payload.mask === directorInpaint?.maskAsset.id
            ? directorInpaint.onResult : null;
        const frameAsset = frameSizeReference();
        const frameScale = normalizeTelaFrameScale(fieldFor('frameResolutionScale').value);
        const requestedRevision = draftRevision;
        if (generate) starting = true;
        else previewing = true;
        updateButtons();
        setStatus('run-status', generate ? tr('正在提交任务…', "Submitting task…") : tr('正在预览命令…', "Previewing command…"));
        try {
            if (frameAsset) {
                const source = await readFrameDimensions(frameAsset);
                Object.assign(payload, computeTelaFrameSize(source.width, source.height, frameScale));
            }
            const response = await api(generate ? '/jobs' : '/preview', { method: 'POST', payload });
            if (generate) {
                if (directorCallback) directorJobs.set(response.job.id, directorCallback);
                showJob(response.job);
                schedulePoll();
            } else if (requestedRevision === draftRevision) {
                showCommand(response.command);
                previewCommand = true;
                setStatus('run-status', response.transport === 'serve' ? tr('预计使用常驻服务', "Expected to use persistent server") : tr('命令已就绪', "Command ready"));
            } else {
                if (job) showJob(job);
                else setStatus('run-status', tr('参数已更新，可重新预览命令', "Parameters updated. You can preview the command again."));
            }
        } catch (error) {
            setStatus('run-status', error.message, 'error');
        } finally {
            if (generate) starting = false;
            else previewing = false;
            updateButtons();
        }
    }

    for (const item of [form, connectionForm, portForm]) {
        item.addEventListener('submit', event => event.preventDefault());
    }
    view.addEventListener('change', event => {
        if (event.target === el('privacy-enabled')) void savePrivacy(false, true);
        if (event.target === setting('mode')) syncConnectionMode();
        if (event.target === setting('shareGpu')) void saveGpuSharing();
        if (event.target === fieldFor('checkpointSelect')) updateManualCheckpoint();
        if (event.target === el('extra-param-picker')) button('add-extra-param').disabled = !event.target.value;
        if (event.target === el('refmod-picker')) updateButtons();
        if (event.target === fieldFor('autoSize') || event.target === fieldFor('samplingOverride')) applyModeUi();
        if (event.target === fieldFor('frameSizeMode')) {
            clearPreview();
            applyModeUi();
        }
        if (event.target === el('input-files')) {
            const files = Array.from(event.target.files);
            event.target.value = '';
            void uploadFiles(slotForUpload, files);
        }
        if (event.target.matches('[data-library-slot]') && event.target.value && !uploading) {
            const asset = library.find(item => item.id === event.target.value);
            if (asset) selectAsset(event.target.dataset.librarySlot, asset);
            renderAssets();
            renderRefMod();
        }
    });
    fieldFor('frames').addEventListener('input', updateDuration);
    fieldFor('frameResolutionScale').addEventListener('input', updateFrameSizePreview);
    form.addEventListener('input', event => {
        if (event.target !== el('extra-param-picker')) clearPreview();
    });

    function switchRenderMode(nextMode) {
        if (mode !== nextMode) {
            renderDrafts.set(mode, captureRenderDraft());
            mode = nextMode;
            const removed = pruneRefs();
            restoreRenderDraft(renderDrafts.get(mode) || renderPresets[mode]);
            clearPreview();
            setStatus('asset-status', removed ? tr(`已移除 ${removed} 个不适用于${MODE_LABEL[mode]}的参考素材`, tr.format`Removed ${removed} reference assets incompatible with ${MODE_LABEL[mode]}`) : '');
            setStatus('render-preset-status', '');
            renderAssets();
        }
    }

    view.addEventListener('click', event => {
        const modeButton = event.target.closest('[data-mode]');
        if (modeButton) {
            switchRenderMode(modeButton.dataset.mode);
            return;
        }
        const target = event.target.closest('[data-action]');
        const privateResult = event.target.closest('[data-private-job]');
        if (privateResult && !privateResult.disabled) {
            const item = privateJobs.find(entry => entry.id === privateResult.dataset.privateJob);
            if (item) showJob(item);
            return;
        }
        if (!target || target.disabled) return;
        const slot = target.dataset.slot;
        switch (target.dataset.action) {
            case 'pick-gallery': void openGalleryPicker(slot); break;
            case 'choose-file': {
                slotForUpload = slot;
                const input = el('input-files');
                input.accept = supportedExtensions(...slotKinds(slot));
                input.multiple = isMultiSlot(slot);
                input.click();
                break;
            }
            case 'remove-asset':
                if (Object.hasOwn(SINGLE_SLOT_KINDS, slot)) selectedFiles[slot] = null;
                else selectedFiles.refs.splice(Number(slot), 1);
                clearPreview();
                renderAssets();
                break;
            case 'insert': {
                const prompt = fieldFor('prompt');
                const start = prompt.selectionStart ?? prompt.value.length;
                const end = prompt.selectionEnd ?? start;
                const space = start > 0 && !/\s/.test(prompt.value[start - 1]) ? ' ' : '';
                prompt.setRangeText(`${space}${target.dataset.token} `, start, end, 'end');
                clearPreview();
                prompt.focus();
                break;
            }
            case 'remove-refmod-asset':
                refmodRefs.splice(Number(target.dataset.index), 1);
                renderRefMod();
                updateButtons();
                break;
            case 'use-refmod': useRefMod(); break;
            case 'build-refmod': void buildRefMod(); break;
            case 'lora': addLora(); break;
            case 'remove-lora': target.closest('.qin-tela-lora-row').remove(); clearPreview(); break;
            case 'add-extra-param':
                addExtraParam(el('extra-param-picker').value, undefined, true);
                updateExtraParamPicker();
                break;
            case 'remove-extra-param':
                target.closest('.qin-tela-extra-row').remove();
                updateExtraParamPicker();
                clearPreview();
                el('extra-param-picker').focus();
                break;
            case 'add-custom-param':
                addCustomParam(null, true);
                break;
            case 'remove-custom-param':
                target.closest('.qin-tela-custom-row').remove();
                clearPreview();
                break;
            case 'connect-settings':
                el('connection-settings').open = true;
                el('connection-settings').scrollIntoView({ block: 'nearest' });
                break;
            case 'connect': void connect(); break;
            case 'restart': void connect(true); break;
            case 'frontend': void changeFrontendPort(); break;
            case 'free': void freeMemory(); break;
            case 'save-privacy': void savePrivacy(); break;
            case 'clear-privacy': void savePrivacy(true); break;
            case 'save-render-preset': void saveRenderPreset(); break;
            case 'generate': void submit(true); break;
            case 'preview': void submit(false); break;
            case 'copy':
                void copyTextToClipboard(command).then(ok => showToast(ok ? tr('已复制 Tela 命令', "Tela command copied") : tr('复制失败', "Copy failed"), ok ? 'success' : 'error'));
                break;
        }
    });

    function dropTarget(event) {
        return event.target.closest('.qin-tela-drop, [data-drop-slot]');
    }

    view.addEventListener('dragover', event => {
        const target = dropTarget(event);
        if (!target || uploading || target.disabled || !event.dataTransfer?.types.includes('Files')) return;
        event.preventDefault();
        target.classList.add('is-dragging');
    });
    view.addEventListener('dragleave', event => {
        const target = dropTarget(event);
        if (target && !target.contains(event.relatedTarget)) target.classList.remove('is-dragging');
    });
    view.addEventListener('drop', event => {
        const target = dropTarget(event);
        if (!target) return;
        event.preventDefault();
        event.stopPropagation();
        target.classList.remove('is-dragging');
        if (!target.disabled) void uploadFiles(target.dataset.dropSlot || target.dataset.slot, Array.from(event.dataTransfer?.files || []));
    });

    const refreshTrustHints = bindTrustHints(connectionForm, () => setting('shareGpu').value === 'true');
    setting('comfyUrl').value = comfyUrl || DEFAULT_COMFY_URL;
    const frameSizing = telaStoryboardSizeSettings(store.config);
    fieldFor('frameSizeMode').value = frameSizing.mode;
    fieldFor('frameResolutionScale').value = frameSizing.scale;
    syncConnectionMode();
    renderGpuSharing(savedShareGpu);
    applyModels();
    restoreRenderDraft(renderPresets[mode]);
    renderAssets();
    renderRefMod();
    showCommand('');
    el('log').textContent = tr('等待运行日志', "Waiting for run log");
    void api('/state').then(state => applyState(state, true)).catch(error => {
        el('connection-settings').open = true;
        setStatus('connection', error.message, 'error');
    }).finally(() => {
        loading = false;
        updateButtons();
    });
    view.refreshMemoryState = () => {
        if (loading || savingPrivacy || connecting || uploading || starting || previewing || ACTIVE_STATUSES.has(job?.status) ||
            el('privacy-enabled').checked !== privacy.enabled || Number(el('privacy-limit').value) !== privacy.limit) return;
        return refreshMemoryState();
    };
    view.hasPrivateMedia = () => privacy.enabled || Boolean(privacy.retainedVideos || privacy.retainedAssets);
    view.loadDirectorInpaint = draft => {
        switchRenderMode('inpaint');
        directorInpaint = draft;
        selectAsset('canvas', draft.canvasAsset);
        selectAsset('mask', draft.maskAsset);
        selectedFiles.refs = draft.audioAsset ? [draft.audioAsset] : [];
        for (const asset of [draft.canvasAsset, draft.maskAsset, draft.audioAsset].filter(Boolean)) {
            if (!library.some(item => item.id === asset.id)) library = [...library, asset];
        }
        fieldFor('frames').value = draft.frames;
        fieldFor('prompt').value = draft.prompt;
        fieldFor('audio').value = draft.audioAsset ? 'forced' : 'none';
        fieldFor('autoSize').checked = true;
        renderAssets();
        updateDuration();
        setStatus('asset-status', tr('已载入视频精修素材。确认模型和参数后，可预览命令或生成。', 'Video retouch assets are loaded. Review the model and settings before previewing or running.'));
    };
    view.refreshLanguage = () => {
        if (viewLanguage === getLanguage()) return;
        viewLanguage = getLanguage();
        const template = document.createElement('template');
        template.innerHTML = viewMarkup();
        const nextCopy = snapshot(staticUiNodes(template.content));
        originalNodes.forEach((node, index) => {
            const before = staticCopy[index];
            const after = nextCopy[index];
            if (!after || !view.contains(node)) return;
            if (node.nodeType === Node.TEXT_NODE && before.text !== after.text && node.nodeValue === before.text) node.nodeValue = after.text;
            if (node.nodeType === Node.ELEMENT_NODE) localizedAttributes.forEach((name, attr) => {
                if (before.attrs[attr] !== after.attrs[attr] && node.getAttribute(name) === before.attrs[attr]) {
                    if (after.attrs[attr] == null) node.removeAttribute(name);
                    else node.setAttribute(name, after.attrs[attr]);
                }
            });
        });
        staticCopy = nextCopy;
        // 下列控件由运行时状态填充，按原有渲染路径刷新文案。
        const privacyEnabled = el('privacy-enabled').checked;
        const privacyLimit = el('privacy-limit').value;
        renderPrivacy();
        el('privacy-enabled').checked = privacyEnabled;
        el('privacy-limit').value = privacyLimit;
        renderPrivateHistory();
        renderGpuSharing(setting('shareGpu').value === 'true');
        const extraChoice = el('extra-param-picker').value;
        renderAssets();
        renderRefMod();
        const checkpointOptions = fieldFor('checkpointSelect').options;
        for (const option of checkpointOptions) {
            if (option.value === '') option.textContent = tr('使用 Tela 默认模型', "Use Tela default model");
            if (option.value === MODEL_MANUAL) option.textContent = tr('手动填写路径', "Enter path manually");
        }
        const refmodPlaceholder = el('refmod-picker').querySelector('option[value=""]');
        if (refmodPlaceholder) refmodPlaceholder.textContent = knownRefMods.length ? tr('选择已有 RefMod', "Select existing RefMod") : tr('算力机上还没有 RefMod', "No RefMods on compute server yet");
        el('refmod-count').textContent = knownRefMods.length ? tr(`${knownRefMods.length} 个`, tr.format`${knownRefMods.length} modules`) : '';
        if (extraChoice) {
            el('extra-param-picker').value = extraChoice;
            button('add-extra-param').disabled = !el('extra-param-picker').value;
        }
        view.querySelectorAll('.qin-tela-lora-row').forEach(row => {
            const labels = row.querySelectorAll('label > span');
            const translated = [tr('LoRA 文件', "LoRA file"), tr('权重', "Weight"), tr('模式', "Mode")];
            labels.forEach((label, index) => { label.textContent = translated[index]; });
            row.querySelector('[name="loraPath"]').placeholder = tr('选择或填写路径', "Select or enter path");
            row.querySelector('[data-action="remove-lora"]').setAttribute('aria-label', tr('删除 LoRA', "Remove LoRA"));
        });
        view.querySelectorAll('[data-extra-param-key]').forEach(row => {
            const source = TELA_OPTIONAL_PARAMS.find(param => param.key === row.dataset.extraParamKey);
            if (!source) return;
            const param = localizedExtraParam(source);
            row.querySelector('label > span').textContent = param.label;
            const control = row.querySelector('[data-extra-param-value]');
            if (param.placeholder) control.placeholder = param.placeholder;
            if (param.choices) {
                const labels = new Map(param.choices);
                for (const option of control.options) option.textContent = labels.get(option.value) || option.textContent;
            }
            const note = row.querySelector('.qin-tela-note');
            if (note) note.textContent = param.description;
            row.querySelector('[data-action="remove-extra-param"]').setAttribute('aria-label', tr(`移除 ${param.label}`, tr.format`Remove ${param.label}`));
        });
        view.querySelectorAll('.qin-tela-custom-row').forEach(row => {
            const labels = row.querySelectorAll('label > span');
            const translated = [tr('参数名', "Flag name"), tr('参数值', "Value")];
            labels.forEach((label, index) => { label.textContent = translated[index]; });
            row.querySelector('[name="customParamKey"]').placeholder = tr('如 --preload-codecs', 'e.g. --preload-codecs');
            row.querySelector('[name="customParamValue"]').placeholder = tr('留空则按开关传递', 'Leave blank for switch flag');
            row.querySelector('[data-action="remove-custom-param"]').setAttribute('aria-label', tr('删除自定义参数', 'Remove custom parameter'));
        });
        if (!connecting && !loading && el('connection').dataset.level !== 'error') {
            setStatus('connection', connected ? [tr('已连接', "Connected"), ...connectionSummary].join(' · ') : tr('尚未连接', "Disconnected"), connected ? 'ok' : '');
        }
        if (job && !previewCommand && !starting) showJob(job);
        else if (!job && !previewCommand && !starting && !previewing) {
            showCommand('');
            setStatus('run-status', tr('等待生成', "Waiting for generation"));
            el('log').textContent = tr('等待运行日志', "Waiting for run log");
        }
        updateButtons();
    };
    return view;
}

export function renderTelaView(root) {
    const workspaceId = store.auth.user?.userId || '';
    const existingView = mountedView && workspaceId === mountedWorkspace;
    if (!mountedView || workspaceId !== mountedWorkspace) {
        mountedWorkspace = workspaceId;
        mountedView = createTelaView({
            workspaceId,
            comfyUrl: store.getEffectiveVideoComfyUrl(),
            renderPresets: store.config.telaRenderPresets || {},
            onResult(item) {
                if (!item.ephemeral && store.auth.user?.userId === workspaceId && !store.gallery.some(existing => existing.id === item.id)) {
                    store.prependGalleryItem(item);
                }
            },
        });
    }
    if (!root.contains(mountedView)) {
        root.replaceChildren(mountedView);
        if (existingView) void mountedView.refreshMemoryState?.();
    }
    mountedView.refreshLanguage?.();
    if (pendingDirectorInpaint) {
        const draft = pendingDirectorInpaint;
        pendingDirectorInpaint = null;
        if (draft.workspaceId === workspaceId) mountedView.loadDirectorInpaint?.(draft);
    }
    if (!privacyRefreshTimer) {
        privacyRefreshTimer = window.setInterval(() => {
            if (mountedView?.isConnected && mountedView.hasPrivateMedia?.() && !document.hidden) void mountedView.refreshMemoryState?.();
        }, 15_000);
        window.addEventListener('focus', () => {
            if (mountedView?.isConnected) void mountedView.refreshMemoryState?.();
        });
    }
}
