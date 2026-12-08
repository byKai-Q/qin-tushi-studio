import { copyTextToClipboard, escapeHtml, formatBytes, formatGenerationDuration, mountVideoThumbnails, renderVideoThumbnail } from '../canvas-utils.js';
import { icon } from '../icons.js';
import { store } from '../state.js';
import { studioApi } from '../api.js';
import { showToast } from '../ui-kit.js';
import { removeAfterExit } from '../motion.js';
import { requestTela, telaWorkspaceMediaPath, uploadTelaAsset } from '../core/tela-client.js';
import { TELA_OPTIONAL_PARAMS, parseTelaOptionalParamValue, telaParamAvailable } from '../core/tela-optional-params.js';

const DEFAULT_FRONTEND_PORT = 8289;
const DEFAULT_SERVE_PORT = 8765;
const DEFAULT_COMFY_URL = 'http://127.0.0.1:8188';
const MODEL_MANUAL = '__tela_manual__';
const MEDIA_KINDS = {
    image: { prefix: 'Picture', label: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'], max: 5, icon: 'images' },
    video: { prefix: 'Video', label: '视频', extensions: ['mp4', 'mov', 'mkv', 'webm', 'avi'], max: 16, icon: 'film' },
    audio: { prefix: 'Audio', label: '音频', extensions: ['wav', 'mp3', 'flac', 'ogg', 'm4a'], max: 1, icon: 'play' },
};
const ACTIVE_STATUSES = new Set(['queued', 'running']);
const JOB_STATUS = { queued: '排队中', running: '生成中', completed: '生成完成', failed: '生成失败', cancelled: '已取消', expired: '内存成片已清理' };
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
    attentionQuant: 'auto', refCache: 'off', checkpoint: '', loras: [], extraParams: [],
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
const MODE_LABEL = { fl2va: 'FL2VA', ref2va: 'Ref2VA', remake: 'Viggle Remake', inpaint: '局部重绘', image: 'H3 图像' };

let mountedView;
let mountedWorkspace;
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
        <div class="qin-tela-heading"><h3>${title}</h3>${copy ? action('copy', '复制', 'copy') : ''}</div>
        ${copy ? '<p class="qin-tela-note">按当前运行参数生成。命令中的暂存路径仅用于当次任务。</p>' : ''}
        <pre data-el="${key}"${copy ? '' : ' tabindex="0" aria-label="运行日志"'}></pre>
    </section>`;
}

function viewMarkup() {
    return `
        <header class="qin-tela-bar">
            <div class="qin-tela-actions">
                ${icon('clapper', 20)}<h2>Tela 视频画布</h2>
            </div>
            <div class="qin-tela-actions">
                <div class="qin-seg-ctrl" role="group" aria-label="生成模式">
                    <button type="button" data-mode="fl2va">FL2VA · 首尾帧</button>
                    <button type="button" data-mode="ref2va">Ref2VA · 多参考</button>
                    <button type="button" data-mode="remake">Remake · 动作迁移</button>
                    <button type="button" data-mode="inpaint">局部重绘</button>
                    <button type="button" data-mode="image">H3 图像</button>
                </div>
                <a class="qin-btn-xs" data-el="frontend-link" hidden target="_blank" rel="noopener">打开独立页面 ${icon('arrowRight', 12)}</a>
            </div>
        </header>

        <details class="qin-panel qin-tela-connection" data-el="connection-settings">
            <summary>${icon('plug', 14)}<strong>连接与端口</strong><span class="qin-tela-status" data-el="connection" role="status">正在读取配置…</span></summary>
            <div class="qin-tela-panel">
                <form class="qin-tela-panel" data-el="connection-form" autocomplete="off">
                    <div class="qin-tela-fields">
                        ${field('算力位置', choiceInput('mode', [['local', '本机部署'], ['ssh', 'SSH 云算力']]))}
                        ${field('Tela serve 端口', numberInput('servePort', DEFAULT_SERVE_PORT, 'min="1" max="65535" required'))}
                        ${field('Tela 可执行文件', textInput('executable', 'placeholder="tela 或完整路径"'), 'qin-tela-span-2')}
                        ${field('ComfyUI 模型目录', textInput('modelsDir', 'placeholder="ComfyUI/models 的实际路径"'), 'qin-tela-span-2')}
                        ${field('环境激活脚本', textInput('environment', 'placeholder="可选，激活脚本的完整路径"'), 'qin-tela-span-2')}
                        ${field('ComfyUI 请求地址', textInput('comfyUrl', 'placeholder="沿用工作室的视频 ComfyUI 地址" spellcheck="false"'), 'qin-tela-span-2')}
                        <div class="qin-tela-gpu-sharing qin-tela-span-2">
                            ${field('ComfyUI 与 Tela 的部署关系', choiceInput('shareGpu', [['true', '同一台算力机'], ['false', '不同算力机']]))}
                            <p class="qin-tela-note" data-el="gpu-sharing-note"></p>
                            <span class="qin-tela-status" data-el="gpu-sharing-status" role="status" hidden></span>
                        </div>
                    </div>
                    <div class="qin-tela-fields" data-el="ssh-fields" hidden>
                        ${field('SSH 主机', textInput('sshHost', 'placeholder="主机名、IP 或 OpenSSH Host 别名" spellcheck="false"'))}
                        ${field('SSH 端口', numberInput('sshPort', '', 'min="1" max="65535" placeholder="按 SSH 配置"'))}
                        ${field('SSH 用户', textInput('sshUser', 'placeholder="可沿用 SSH 配置"'))}
                        ${field('SSH 密码', '<input class="qin-input" type="password" name="password" autocomplete="new-password" placeholder="密钥认证时留空" />')}
                        ${field('SSH 私钥路径', textInput('identityFile', 'placeholder="可选，留空使用现有密钥或 SSH agent"'), 'qin-tela-span-2')}
                        ${field('主机指纹', textInput('hostFingerprint', 'placeholder="已记录在 known_hosts 时可留空" spellcheck="false"'), 'qin-tela-span-2')}
                    </div>
                    <p class="qin-tela-note">ComfyUI 地址填工作室实际连接的入口，例如映射到本机的 <code>http://127.0.0.1:8288</code>。Tela 和 ComfyUI 使用独立端口。</p>
                    <p class="qin-tela-status" data-el="connection-details" role="status" hidden></p>
                    <div class="qin-tela-actions">
                        ${action('connect', '连接并扫描模型', 'plug', 'qin-btn qin-btn-soft')}
                        ${action('restart', '重启 Tela', 'refresh')}
                        ${action('free', '释放 Tela 显存', 'cpu')}
                    </div>
                </form>
                <form class="qin-tela-actions" data-el="port-form" hidden>
                    ${field('独立页面端口', numberInput('port', DEFAULT_FRONTEND_PORT, 'min="1" max="65535" required'))}
                    ${action('frontend', '应用端口', 'save')}
                    <span class="qin-tela-status" data-el="frontend-status" role="status"></span>
                </form>
            </div>
        </details>

        <section class="qin-panel qin-tela-panel qin-tela-privacy">
            <div class="qin-tela-heading"><h3>隐私运行</h3><span class="qin-tela-status" data-el="privacy-status" role="status">读取设置中…</span></div>
            <div class="qin-tela-actions">
                <label class="qin-inline-row qin-tela-privacy-toggle"><input type="checkbox" data-el="privacy-enabled" /> 内存模式</label>
                <label class="qin-inline-row">保留最近 <input class="qin-input mono" type="number" min="1" max="25" step="1" value="10" data-el="privacy-limit" aria-label="内存成片保留数量" /> 条成片</label>
                ${action('save-privacy', '应用上限', 'save')}
                ${action('clear-privacy', '清空内存素材', 'trash', 'qin-btn-xs is-danger')}
            </div>
            <p class="qin-tela-note" data-el="privacy-note">内存模式用于 SSH 云算力，新上传素材及新成片保存在内存，达到上限自动清理最早的成片。</p>
        </section>

        <div class="qin-tela-layout">
            <div class="qin-tela-settings">
            <form class="qin-tela-settings" data-el="generation-form">
                <section class="qin-panel qin-tela-panel">
                    <div class="qin-tela-heading">
                        <h3 data-el="asset-title">首尾帧</h3>
                        <span class="qin-tela-note" data-el="asset-summary"></span>
                    </div>
                    <div class="qin-tela-assets" data-el="assets"></div>
                    <div class="qin-tela-actions" data-el="gallery-actions"></div>
                    <div class="qin-tela-actions" data-el="library" hidden></div>
                    <p class="qin-tela-status" data-el="asset-status" role="status" hidden></p>
                    <input type="file" data-el="input-files" hidden />
                    ${field('提示词', '<textarea class="qin-textarea" name="prompt" rows="4" placeholder="写下画面、动作、运镜和声音" required></textarea>')}
                    <label class="qin-inline-row" data-el="auto-size-row" hidden><input type="checkbox" name="autoSize" checked /> 沿用输入素材的尺寸与帧数（帧数填 0）</label>
                    <div class="qin-tela-measure">
                        ${field('宽度', numberInput('width', 768, 'min="32" max="8192" step="32" required'))}
                        ${field('高度', numberInput('height', 448, 'min="32" max="8192" step="32" required'))}
                        ${field('帧数', numberInput('frames', 73, 'min="0" max="100000" required'), 'qin-tela-video-only')}
                        ${field('音频', choiceInput('audio', [['generate', '生成音频'], ['none', '关闭'], ['forced', '沿用参考音频']]), 'qin-tela-video-only')}
                    </div>
                    <p class="qin-tela-note" data-el="duration"></p>
                    <div class="qin-tela-panel" data-el="remake-settings" hidden>
                        <div class="qin-tela-fields qin-tela-fields-wide">
                            ${field('Remake 类型', choiceInput('remakeKind', [['swap', '角色替换（swap）'], ['edit', '外观编辑（edit）']]))}
                            ${field('定位帧', textInput('pins', 'placeholder="如 0 或 0,45，留空不定位"'))}
                            ${field('关键帧范围', numberInput('keyframeUntil', '', 'min="0" max="1" step="any" placeholder="预设 0.9"'))}
                        </div>
                        <label class="qin-inline-row"><input type="checkbox" name="samplingOverride" /> 覆盖预设的采样器、CFG 与步数</label>
                        <p class="qin-tela-note">需要一段动作引导视频和至少一张角色图（或在进阶参数里用 RefMod 代替角色图）。预设已选好 Euler、CFG 1.0 和沿用引导视频音频，一般不必改。定位帧把对应序号的角色图固定在该帧。需要 Remake 主模型，没有时请先到算力机下载。</p>
                    </div>
                    <div class="qin-tela-panel" data-el="inpaint-settings" hidden>
                        <div class="qin-tela-fields qin-tela-fields-wide">
                            ${field('去噪强度', numberInput('denoise', 1, 'min="0.01" max="1" step="any"'))}
                            ${field('差分扩散', choiceInput('diffDiffusion', [['auto', '自动'], ['on', '开启'], ['off', '关闭']]))}
                            ${field('蒙版扩张 px', numberInput('maskGrow', 0, 'min="0" max="512" step="1"'))}
                            ${field('蒙版羽化 px', numberInput('maskFeather', 0, 'min="0" max="512" step="1"'))}
                        </div>
                        <div class="qin-tela-actions">
                            <label class="qin-inline-row"><input type="checkbox" name="facefix" /> FaceFix 面部修复</label>
                            <label class="qin-inline-row"><input type="checkbox" name="maskInvert" /> 反转蒙版</label>
                        </div>
                        <p class="qin-tela-note">蒙版里白色重绘、黑色保留、灰色按比例羽化。去噪强度小于 1 时只在原画面基础上轻度修改。画布为图片时输出单张图片，画布为视频时输出视频。局部重绘无法沿用画布视频自带的音频，音频请选择生成、关闭或用参考音频。</p>
                    </div>
                </section>

                <section class="qin-panel qin-tela-panel">
                    <div class="qin-tela-heading"><h3>模型与采样</h3>${action('connect-settings', '算力设置', 'sliders')}</div>
                    ${field('主模型', '<select class="qin-select" name="checkpointSelect"></select>')}
                    <div data-el="checkpoint-manual" hidden>${field('主模型路径', textInput('checkpoint', 'placeholder="相对于模型目录的 .safetensors 路径"'))}</div>
                    <div class="qin-tela-fields qin-tela-fields-wide">
                        ${field('采样器', choiceInput('sampler', [['lcm', 'LCM'], ['euler', 'Euler'], ['piflow', 'PiFlow']]))}
                        ${field('步数', numberInput('steps', '', 'min="1" max="10000" placeholder="自动"'))}
                        ${field('CFG', numberInput('cfg', 1, 'min="0" max="100" step="any" required'))}
                        ${field('Shift', textInput('shift', 'placeholder="自动，可填 12/3"'))}
                    </div>
                    <div class="qin-tela-actions">
                        ${field('随机种子', numberInput('seed', -1, 'min="-1" max="9007199254740991" required'))}
                    </div>
                    <div class="qin-tela-heading"><h3>LoRA</h3>${action('lora', '添加 LoRA', 'plus')}</div>
                    <div class="qin-tela-settings" data-el="loras"></div>
                    <datalist data-el="lora-options"></datalist>

                    <details>
                        <summary><strong>进阶参数</strong></summary>
                        <div class="qin-tela-panel">
                            <div class="qin-tela-fields qin-tela-fields-wide">
                                ${field('Spark 稀疏注意力', choiceInput('spark', [['auto', '自动'], ['on', '开启'], ['off', '关闭']]))}
                                ${field('滑窗帧数', numberInput('windowFrames', 0, 'min="0" max="100000" required'), 'qin-tela-video-only')}
                                ${field('MP4 CRF', numberInput('crf', 16, 'min="0" max="51" required'), 'qin-tela-video-only')}
                                ${field('量化', choiceInput('quant', [['auto', '自动'], ['bf16', 'BF16'], ['int8', 'INT8'], ['w4a4', 'W4A4'], ['w4a8', 'W4A8'], ['nvfp4', 'NVFP4'], ['nvfp4a8', 'NVFP4A8']]))}
                                ${field('注意力量化', choiceInput('attentionQuant', [['auto', '自动'], ['fp4', 'FP4（Blackwell）']]))}
                            </div>
                            <p class="qin-tela-note qin-tela-video-only">滑窗填 0 时关闭。CRF 越低，压缩越轻、文件通常越大。</p>
                            <p class="qin-tela-note">FP4 注意力需 Tela v0.4.11 及以上版本，并需要支持 sm_120/121 的 Blackwell GPU（如 RTX 5090），可与 Spark 搭配。</p>
                            <div class="qin-tela-panel" data-el="ref-cache-settings" hidden>
                                ${field('参考素材缓存', choiceInput('refCache', [['off', '关闭（默认）'], ['auto', '自动'], ['dna', '启用 DnA']]))}
                                <p class="qin-tela-note">Tela v0.4.9 起支持。自动模式按可复用参考 token 比例决定是否启用，DnA 模式主动复用采样过程中的参考 KV，可与 Spark 搭配。</p>
                            </div>
                            <div class="qin-tela-settings" data-el="extra-params"></div>
                            <div class="qin-tela-extra-add">
                                ${field('可选参数', '<select class="qin-select" data-el="extra-param-picker"></select>')}
                                ${action('add-extra-param', '添加参数', 'plus', 'qin-btn-xs', 'disabled')}
                            </div>
                        </div>
                    </details>
                    <div class="qin-tela-actions" data-el="render-preset-row">
                        ${action('save-render-preset', '保存为分镜参数', 'save')}
                        <span class="qin-tela-status" data-el="render-preset-status" role="status"></span>
                    </div>
                </section>
            </form>

            <section class="qin-panel qin-tela-panel" data-el="refmod-panel">
                <div class="qin-tela-heading"><h3>RefMod 参考模块</h3><span class="qin-tela-note" data-el="refmod-count"></span></div>
                <p class="qin-tela-note">把常用的角色图、场景图或声音预先编码成可复用的模块，之后出片只需在进阶参数里填名称，省去每次重复编码。</p>
                <div class="qin-tela-extra-add">
                    ${field('已有模块', '<select class="qin-select" data-el="refmod-picker"></select>')}
                    ${action('use-refmod', '加入进阶参数', 'plus', 'qin-btn-xs', 'disabled')}
                </div>
                <details>
                    <summary><strong>构建新的 RefMod</strong></summary>
                    <div class="qin-tela-panel">
                        <div class="qin-tela-fields">
                            ${field('名称', '<input class="qin-input mono" type="text" data-refmod-field="name" maxlength="128" placeholder="如 dama，字母数字开头" autocomplete="off" />')}
                            ${field('概念类型', '<input class="qin-input mono" type="text" data-refmod-field="concept" maxlength="40" placeholder="如 character，可留空" autocomplete="off" />')}
                            ${field('保留强度', choiceInput('refmodRetention', [['', '默认'], ['fully_preserved', '完全保留'], ['partially_preserved', '部分保留'], ['attribute_transfer', '属性迁移'], ['weak_reference', '弱参考']]).replace('name="refmodRetention"', 'data-refmod-field="retention"'))}
                            ${field('数据精度', choiceInput('refmodDtype', [['', '默认（f32）'], ['bf16', 'bf16'], ['f16', 'f16']]).replace('name="refmodDtype"', 'data-refmod-field="dtype"'))}
                            ${field('描述', '<input class="qin-input" type="text" data-refmod-field="description" maxlength="500" placeholder="可选，写给自己看的备注" autocomplete="off" />', 'qin-tela-span-2')}
                        </div>
                        <div class="qin-tela-private-history" data-el="refmod-assets"></div>
                        <div class="qin-tela-actions" data-el="refmod-actions"></div>
                        <div class="qin-tela-actions" data-el="refmod-library" hidden></div>
                        <div class="qin-tela-actions">
                            ${action('build-refmod', '构建 RefMod', 'play', 'qin-btn qin-btn-soft')}
                            <span class="qin-tela-status" data-el="refmod-status" role="status"></span>
                        </div>
                        <p class="qin-tela-note">构建会占用显卡并先释放 Tela 与 ComfyUI 的显存，素材越多耗时越长。隐私运行下不能构建。</p>
                    </div>
                </details>
            </section>
            </div>

            <section class="qin-panel qin-tela-panel" aria-label="预览和执行结果">
                <div class="qin-tela-heading">
                    <h3 data-el="stage-title">视频预览</h3>
                    <span class="qin-tela-status" data-el="run-status" role="status">等待生成</span>
                </div>
                <span class="qin-tela-status mono" data-el="render-time" hidden></span>
                <div class="qin-tela-stage" data-el="stage">
                    <div class="qin-tela-stage-blank" data-el="blank">${icon('film', 27)}<span>生成完成后在这里播放</span></div>
                    <video data-el="video" controls playsinline preload="metadata" aria-label="Tela 生成视频" hidden></video>
                    <img data-el="image" alt="Tela 生成图片" hidden />
                </div>
                <div class="qin-tela-actions">
                    <button type="button" class="qin-btn qin-btn-primary" data-action="generate">${icon('play', 13)} <span data-el="generate-label">生成视频</span></button>
                    ${action('preview', '预览命令', 'eye', 'qin-btn')}
                    <a class="qin-btn-xs" data-el="download" download hidden>${icon('download', 13)} 下载成品</a>
                </div>
                <section class="qin-tela-panel" data-el="private-history" hidden>
                    <div class="qin-tela-heading"><h3>内存成片</h3><span class="qin-tela-note" data-el="private-count"></span></div>
                    <div class="qin-tela-private-history" data-el="private-list"></div>
                </section>
                ${codePanel('等效 Tela 命令', 'command', true)}
                ${codePanel('运行日志', 'log')}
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
        <div class="qin-tela-name" title="${name}">${name}${asset.ephemeral ? ' · 内存' : ''}</div>
        <div class="qin-tela-card-meta">
            ${token ? action('insert', escapeHtml(token), 'plus', 'qin-btn-xs', `data-token="${escapeHtml(token)}" title="插入提示词"`) : `<span class="qin-tela-card-label">${label}</span>`}
            ${action('remove-asset', '', 'x', 'qin-btn-xs', `data-slot="${slot}" aria-label="移除${escapeHtml(token || label)}"`)}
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
    const loraListId = `tela_loras_${++viewSequence}`;
    el('lora-options').id = loraListId;
    el('gpu-sharing-note').id = `tela_gpu_sharing_note_${viewSequence}`;
    setting('shareGpu').setAttribute('aria-describedby', el('gpu-sharing-note').id);

    let mode = 'fl2va';
    let frontendPort = DEFAULT_FRONTEND_PORT;
    let frontendEnabled = false;
    let connected = false;
    let loading = true;
    let savedShareGpu = true;
    let savingShareGpu = false;
    let privacy = { enabled: false, limit: 10, supported: false, retainedVideos: 0, retainedAssets: 0 };
    let privateJobs = [];
    let savingPrivacy = false;
    const selectedFiles = { first: null, last: null, canvas: null, mask: null, refs: [] };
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
            new Option('使用 Tela 默认模型', ''),
            ...checkpoints.map(model => new Option(model, model)),
            new Option('手动填写路径', MODEL_MANUAL),
        );
        modelSelect.value = current && !checkpoints.includes(current) ? MODEL_MANUAL : current;
        updateManualCheckpoint();
        if (current && modelSelect.value === MODEL_MANUAL) fieldFor('checkpoint').value = current;
        el('lora-options').replaceChildren(...loras.map(model => new Option(model, model)));
        knownRefMods = Array.isArray(models.refmods) ? models.refmods : [];
        const picker = el('refmod-picker');
        const chosen = picker.value;
        picker.replaceChildren(new Option(knownRefMods.length ? '选择已有 RefMod' : '算力机上还没有 RefMod', ''),
            ...knownRefMods.map(name => new Option(name, name)));
        picker.value = knownRefMods.includes(chosen) ? chosen : '';
        el('refmod-count').textContent = knownRefMods.length ? `${knownRefMods.length} 个` : '';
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
        const retained = privacy.retainedVideos || privacy.retainedAssets || privacy.enabled;
        const usage = retained ? ` · ${privacy.retainedVideos || 0}/${privacy.limit} 条成片 · ${privacy.retainedAssets || 0} 个素材 · ${formatBytes(privacy.bytes || 0)}` : '';
        setStatus('privacy-status', `${privacy.enabled ? '内存模式已开启' : '普通保存模式'}${usage}`, privacy.enabled ? 'ok' : '');
        el('privacy-note').textContent = privacy.supported
            ? '开启后，Tela 新上传素材与新成片只保存在内存。达到上限或内存预算时自动清理，已有落盘素材仍可从素材库读取。'
            : '内存模式需要 SSH 云算力和远端内存文件系统。请先连接 SSH 云算力。';
    }

    function renderPrivateHistory() {
        el('private-history').hidden = !privacy.enabled && !privateJobs.length;
        el('private-count').textContent = `${privateJobs.length}/${privacy.limit} 条`;
        const list = el('private-list');
        const signature = privateJobs.map(item => item.id).join(',');
        if (list.dataset.signature === signature) return;
        list.dataset.signature = signature;
        list.innerHTML = privateJobs.map(item => {
            return `<button type="button" class="qin-tela-private-item ${job?.id === item.id ? 'is-active' : ''}" data-private-job="${escapeHtml(item.id)}">
                ${renderVideoThumbnail(item.result, icon('film', 20))}
                <span>${escapeHtml(formatGenerationDuration(item.result?.durationMs ?? item.durationMs))}</span>
            </button>`;
        }).join('') || '<span class="qin-tela-note">暂无内存成片</span>';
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
        if (clear && !window.confirm('清空当前账号的所有内存素材和成片？')) return;
        savingPrivacy = true;
        updateButtons();
        setStatus('privacy-status', clear ? '正在清理内存…' : '正在保存设置…');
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
        setStatus('connection', connected ? ['已连接', state.version, gpu].filter(Boolean).join(' · ') : '尚未连接', connected ? 'ok' : '');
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
        el('gpu-sharing-note').textContent = shareGpu
            ? '生成 Tela 视频前释放 ComfyUI 显存，提交 ComfyUI 任务前释放 Tela 显存。'
            : '两个方向的自动显存释放均关闭。连接后仍可手动释放 Tela 显存。';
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
        setStatus('gpu-sharing-status', '正在保存部署关系…');
        try {
            const state = await api('/gpu-sharing', { method: 'PUT', payload: { shareGpu } });
            if (typeof state.shareGpu !== 'boolean') throw new Error('工作室未确认保存结果');
            savedShareGpu = state.shareGpu;
            setStatus('gpu-sharing-status', '已保存', 'ok');
        } catch (error) {
            setStatus('gpu-sharing-status', `保存失败，已恢复原设置。${error.message}`, 'error');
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
        input.setCustomValidity(frames > 0 && frames < 5 ? '帧数请填 0 或至少 5 帧。' : '');
        if (outputKind() === 'image') {
            el('duration').textContent = '输出单张图片。';
            return;
        }
        if (!input.value || !input.validity.valid) {
            el('duration').textContent = '填 0 自动选择时长，或填至少 5 帧。';
            return;
        }
        if (frames === 0) {
            const guided = (mode === 'ref2va' || mode === 'remake') && selectedFiles.refs.some(asset => asset.kind === 'video');
            el('duration').textContent = guided ? '按引导视频时长生成 · 24 fps'
                : mode === 'inpaint' && selectedFiles.canvas?.kind === 'video' ? '按画布视频时长生成 · 24 fps'
                    : '使用 Tela 默认帧数 · 24 fps';
            return;
        }
        const rounded = frames > 1 ? 17 * Math.max(0, Math.ceil((frames - 5) / 17)) + 5 : 1;
        const duration = `${(rounded / 24).toFixed(2)} 秒 · 24 fps`;
        el('duration').textContent = rounded === frames ? duration : `Tela 将对齐至 ${rounded} 帧 · ${duration}`;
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

    const SLOT_LABELS = { first: '首帧', last: '尾帧', canvas: '画布', mask: '蒙版' };

    function libraryOptions(slot) {
        const eligible = library.filter(asset => slotKinds(slot).includes(asset.kind) && !slotSelected(slot, asset.id) && !slotFull(slot, asset.kind));
        if (!eligible.length) return '';
        const label = isMultiSlot(slot) ? '添加已上传的素材' : `选已有${SLOT_LABELS[slot]}`;
        const options = eligible.map(asset => `<option value="${escapeHtml(asset.id)}">${escapeHtml(asset.name)}</option>`).join('');
        return `<select class="qin-select" data-library-slot="${slot}" aria-label="${label}"><option value="">${label}</option>${options}</select>`;
    }

    function slotCard(slot) {
        return selectedFiles[slot] ? renderMedia(selectedFiles[slot], SLOT_LABELS[slot], slot)
            : uploadButton(slot, `上传${SLOT_LABELS[slot]}`, uploading);
    }

    const MODE_ASSET_TEXT = {
        fl2va: ['首尾帧', '首帧和尾帧可独立选择'],
        ref2va: ['参考素材', '最多 5 张图片、16 段视频、1 段音频'],
        remake: ['动作引导与角色图', '1 段动作引导视频，最多 5 张角色图（也可只用 RefMod）'],
        inpaint: ['画布、蒙版与参考', '画布和蒙版可选图片或视频，另可加最多 5 张参考图、1 条音频'],
        image: ['参考图（可选）', '不选则为文生图；选图后在提示词里用 <Picture 1> 引用，最多 5 张'],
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
            galleryActions.innerHTML = pick('first', '素材库选首帧') + pick('last', '素材库选尾帧');
            libraryBox.innerHTML = libraryOptions('first') + libraryOptions('last');
        } else {
            const { cards, hasSpace } = refCards();
            const heads = mode === 'inpaint' ? [slotCard('canvas'), slotCard('mask')] : [];
            if (hasSpace) cards.push(uploadButton('refs', mode === 'remake' ? '添加引导视频或角色图' : '添加素材', uploading));
            canvas.innerHTML = [...heads, ...cards].join('');
            galleryActions.innerHTML = (mode === 'inpaint' ? pick('canvas', '素材库选画布') + pick('mask', '素材库选蒙版') : '') +
                (hasSpace ? pick('refs', '从素材库添加') : '');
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

    function applyModeUi() {
        const image = outputKind() === 'image';
        const adaptive = mode === 'remake' || mode === 'inpaint';
        toggleSection(el('remake-settings'), mode === 'remake');
        toggleSection(el('inpaint-settings'), mode === 'inpaint');
        el('auto-size-row').hidden = !adaptive;
        const autoSize = fieldFor('autoSize');
        autoSize.disabled = !adaptive;
        for (const name of ['width', 'height']) fieldFor(name).disabled = adaptive && autoSize.checked;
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
        el('stage-title').textContent = image ? '图片预览' : '视频预览';
        el('generate-label').textContent = image ? '生成图片' : '生成视频';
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
        if (asset.kind !== kind) throw new Error('服务未返回可用的素材');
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
        if (store.auth.user?.userId !== workspaceId) throw new Error('工作区已切换，请重新打开素材库。');
        if (!canPickGalleryAsset(slot, item)) throw new Error('该素材已选中、类型不适用，或同类素材已达上限。');
        const existing = importedGalleryAssets.get(item.id);
        if (existing) {
            selectAsset(slot, existing);
            return;
        }
        if (item.sizeBytes > MAX_TELA_ASSET_BYTES) throw new Error('单个素材不能超过 256 MiB。');
        const response = await fetch(item.url, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal });
        if (!response.ok) throw new Error(`无法读取素材（${response.status}）`);
        if (!matchesMediaMime(response.headers.get('Content-Type'), item.kind)) throw new Error('素材内容类型与所选类型不一致。');
        if (Number(response.headers.get('Content-Length')) > MAX_TELA_ASSET_BYTES) throw new Error('单个素材不能超过 256 MiB。');
        const blob = await response.blob();
        if (!blob.size) throw new Error('素材文件为空。');
        if (blob.size > MAX_TELA_ASSET_BYTES) throw new Error('单个素材不能超过 256 MiB。');
        if (store.auth.user?.userId !== workspaceId) throw new Error('工作区已切换，请重新打开素材库。');
        const file = new File([blob], item.name, { type: blob.type });
        const asset = await postTelaAsset(file, item.kind, signal);
        signal.throwIfAborted();
        importedGalleryAssets.set(item.id, asset);
        selectAsset(slot, asset);
    }

    async function openGalleryPicker(slot) {
        if (uploading) return;
        const controller = new AbortController();
        const title = { first: '从素材库选择首帧', last: '从素材库选择尾帧', canvas: '从素材库选择画布', mask: '从素材库选择蒙版', refs: '从素材库添加参考素材', refmod: '从素材库添加 RefMod 素材' }[slot];
        const dialog = document.createElement('dialog');
        dialog.className = 'qin-tela-gallery-dialog';
        dialog.setAttribute('aria-label', title);
        dialog.innerHTML = `<div class="qin-tela-heading"><h3>${title}</h3>
            <button type="button" class="qin-icon-btn" data-gallery-close aria-label="关闭">${icon('x', 15)}</button></div>
            <div class="qin-tela-gallery-tools">
                <input type="search" class="qin-input" placeholder="搜索文件名" aria-label="搜索文件名" data-gallery-search />
                ${slotKinds(slot).length > 1 ? `<select class="qin-select" aria-label="素材类型" data-gallery-kind><option value="">全部类型</option>
                    ${slotKinds(slot).map(kind => `<option value="${kind}">${MEDIA_KINDS[kind].label}</option>`).join('')}</select>` : ''}
            </div>
            <p class="qin-tela-status" data-gallery-status role="status">正在读取素材库…</p>
            <div class="qin-tela-gallery-grid" data-gallery-grid></div>
            <button type="button" class="qin-btn-xs" data-gallery-more hidden>显示更多</button>`;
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
            status.textContent = visible.length ? `${visible.length} 个可用素材` : '暂无符合条件的素材，可上传本地文件。';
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
            status.textContent = '正在导入素材…';
            try {
                await pickGalleryAsset(slot, item, controller.signal);
                setStatus('asset-status', '已从工作室素材库添加。', 'ok');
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
            if (dialog.open) status.textContent = `素材库读取失败。${error.message}`;
        }
    }

    async function uploadFiles(slot, files) {
        if (uploading || !files.length) return;
        const batch = isMultiSlot(slot) ? files : files.slice(0, 1);
        const errors = [];
        uploading = true;
        updateButtons();
        renderAssets();
        setStatus('asset-status', '正在保存素材到工作室…');
        try {
            for (const file of batch) {
                const kind = fileKind(file);
                if (!kind || !slotKinds(slot).includes(kind)) {
                    errors.push(`${file.name} 的文件格式不适用于此位置`);
                    continue;
                }
                if (slotFull(slot, kind)) {
                    errors.push(`${MEDIA_KINDS[kind].label}已达到添加上限`);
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
            ${field('LoRA 文件', textInput('loraPath', `list="${loraListId}" placeholder="选择或填写路径"`))}
            ${field('权重', numberInput('loraWeight', 1, 'min="-100" max="100" step="any" required'))}
            ${field('模式', choiceInput('loraMode', [['branch', 'Branch'], ['fold', 'Fold']]))}
            ${action('remove-lora', '', 'x', 'qin-btn-xs', 'aria-label="删除 LoRA"')}`;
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
        return TELA_OPTIONAL_PARAMS.filter(param => telaParamAvailable(param, mode, outputKind() === 'image') && !used.has(param.key));
    }

    function updateExtraParamPicker() {
        const picker = el('extra-param-picker');
        const available = availableExtraParams();
        picker.replaceChildren(
            new Option(available.length ? '选择需要添加的参数' : '已添加全部可选参数', ''),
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
        row.insertAdjacentHTML('beforeend', action('remove-extra-param', '', 'x', 'qin-btn-xs', `aria-label="移除 ${escapeHtml(param.label)}"`));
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
        updateExtraParamPicker();
        updateDuration();
        applyModeUi();
    }

    function readRenderParams() {
        const shift = fieldFor('shift');
        const shiftValue = shift.value.trim();
        const validShift = !shiftValue || (/^\d+(?:\.\d+)?\/\d+(?:\.\d+)?$/.test(shiftValue) && shiftValue.split('/').every(value => Number(value) > 0));
        shift.setCustomValidity(validShift ? '' : 'Shift 请填写用斜杠隔开的视频和音频正数，例如 12/3。');
        for (const input of form.querySelectorAll('[name="checkpoint"], [name="loraPath"]')) {
            const path = input.value.trim().replaceAll('\\', '/');
            const valid = !path || (/\.safetensors$/i.test(path) && !/[:@]/.test(path) &&
                path.split('/').every(piece => piece && piece !== '.' && piece !== '..'));
            input.setCustomValidity(valid ? '' : '请输入模型目录内的 .safetensors 相对路径。');
        }
        const extraParams = [];
        for (const row of el('extra-params').children) {
            const key = row.dataset.extraParamKey;
            const input = row.querySelector('[data-extra-param-value]');
            input.setCustomValidity('');
            if (!input.value.trim()) {
                input.setCustomValidity('请填写可选参数的值，或移除该参数。');
                continue;
            }
            try {
                extraParams.push({ key, value: parseTelaOptionalParamValue(key, input.value.trim()) });
            } catch (error) {
                input.setCustomValidity(error.message);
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
            showToast('Tela 最多接受 64 项 LoRA。', 'warn');
            return null;
        }
        const common = Object.fromEntries(Object.entries(draft).filter(([name]) => !MODE_ONLY_FIELDS.includes(name)));
        return { ...common, ...Object.fromEntries(NUMERIC_RENDER_FIELDS.map(name => [name, Number(draft[name])])),
            loras, extraParams, steps: draft.steps ? Number(draft.steps) : null };
    }

    async function saveRenderPreset() {
        if (savingRenderPreset || !workspaceId || workspaceId !== store.auth.user?.userId) return;
        const params = readRenderParams();
        if (!params) return;
        const saveMode = mode;
        savingRenderPreset = true;
        updateButtons();
        setStatus('render-preset-status', '正在保存分镜参数…');
        try {
            store.updateConfig(config => {
                config.telaRenderPresets = { ...config.telaRenderPresets, [saveMode]: params };
            }, { immediate: true });
            await store.flushConfigSave();
            if (mode === saveMode) setStatus('render-preset-status', `已保存 ${saveMode.toUpperCase()} 分镜参数`, 'ok');
        } catch (error) {
            if (mode === saveMode) setStatus('render-preset-status', `分镜参数保存失败。${error.message}`, 'error');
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
        const hasRefMod = [...el('extra-params').children].some(row => row.dataset.extraParamKey === 'refmod' &&
            row.querySelector('[data-extra-param-value]').value.trim().toLowerCase() !== 'none');
        if (mode === 'ref2va' && !refs.length) return fail('Ref2VA 需要至少一个参考素材。');
        if (mode === 'remake') {
            if (refs.filter(asset => asset.kind === 'video').length !== 1) return fail('Remake 需要恰好 1 段动作引导视频。');
            if (!refs.some(asset => asset.kind === 'image') && !hasRefMod) return fail('Remake 需要至少一张角色图，或在进阶参数里添加 RefMod。');
        }
        if (mode === 'inpaint' && (!selectedFiles.canvas || !selectedFiles.mask)) return fail('局部重绘需要先选择画布和蒙版。');
        if (params.audio === 'forced' && !refs.some(asset => asset.kind === 'video' || asset.kind === 'audio')) {
            return fail('沿用参考音频需要引导视频或参考音频。');
        }
        const slotAssets = mode === 'fl2va' ? [selectedFiles.first, selectedFiles.last] : [...refs, ...(mode === 'inpaint' ? [selectedFiles.canvas, selectedFiles.mask] : [])];
        const ephemeral = privacy.enabled || el('privacy-enabled').checked || slotAssets.some(asset => asset?.ephemeral);
        if (ephemeral && outputKind() === 'image') return fail('隐私运行暂不支持图片输出，请先关闭隐私运行。');
        const payload = {
            ...params,
            mode,
            ...(ephemeral ? { ephemeral: true } : {}),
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
        setStatus('connection', restart ? '正在重启 Tela…' : '正在连接并扫描模型…');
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
            setStatus('frontend-status', `已切换到 ${frontendPort}`, 'ok');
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
            showToast('Tela 显存已释放', 'success');
        } catch (error) {
            setStatus('connection', error.message, 'error');
        } finally {
            freeing = false;
            updateButtons();
        }
    }

    function showCommand(value) {
        command = value || '';
        el('command').textContent = command || '预览或开始生成后显示';
        updateButtons();
    }

    function clearPreview() {
        draftRevision += 1;
        if (!previewCommand) return;
        previewCommand = false;
        if (job) showJob(job);
        else {
            showCommand('');
            setStatus('run-status', '等待生成');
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
        if (log.textContent !== (logText || '等待运行日志')) log.textContent = logText || '等待运行日志';
        if (atEnd) log.scrollTop = log.scrollHeight;
        const status = JOB_STATUS[job.status] || '等待状态更新';
        setStatus('run-status', job.error ? `${status} · ${job.error}` : status, job.error ? 'error' : output ? 'ok' : '');
        const timing = el('render-time');
        timing.hidden = !job.result;
        timing.textContent = `${formatGenerationDuration(job.result?.durationMs ?? job.durationMs)}${job.result?.ephemeral ? ' · 内存成片' : ''}`;
        el('private-list').querySelectorAll('[data-private-job]').forEach(control => control.classList.toggle('is-active', control.dataset.privateJob === job.id));
        updateButtons();
        if (justCompleted && data.result?.id) {
            if (!data.result.ephemeral) onResult?.(data.result);
            void refreshMemoryState();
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
                setStatus('run-status', `正在重新连接日志 · ${error.message}`, 'error');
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
            ${icon(MEDIA_KINDS[asset.kind].icon, 13)} ${escapeHtml(asset.name)}${asset.ephemeral ? ' · 内存' : ''}
            ${action('remove-refmod-asset', '', 'x', 'qin-btn-xs', `data-index="${index}" aria-label="移除 ${escapeHtml(asset.name)}"`)}</span>`).join('') ||
            '<span class="qin-tela-note">还没有选择素材，可上传图片、视频或音频。</span>';
        el('refmod-actions').innerHTML = full ? '' : action('choose-file', '上传素材', 'upload', 'qin-btn-xs', `data-slot="refmod"${uploading ? ' disabled' : ''}`) +
            action('pick-gallery', '从素材库添加', 'images', 'qin-btn-xs', `data-slot="refmod"${uploading ? ' disabled' : ''}`);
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
            setStatus('refmod-status', '名称需以字母或数字开头，只含字母、数字、点、下划线和连字符。', 'error');
            return;
        }
        if (!refmodRefs.length) {
            setStatus('refmod-status', '请先添加至少一个参考素材。', 'error');
            return;
        }
        const overwrite = knownRefMods.includes(name);
        if (overwrite && !window.confirm(`RefMod「${name}」已存在，是否覆盖？`)) return;
        const payload = { name, overwrite, refs: refmodRefs.map(asset => asset.id) };
        for (const key of ['concept', 'description', 'retention', 'dtype']) payload[key] = refmodField(key).value.trim();
        setStatus('refmod-status', '正在提交…');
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
                setStatus('refmod-status', `正在重新连接 · ${error.message}`, 'error');
                refmodTimer = window.setTimeout(pollRefMod, 2500);
                return;
            }
            refmodJob = { ...refmodJob, status: 'failed', error: error.message };
        }
        if (ACTIVE_STATUSES.has(refmodJob.status)) {
            const last = Array.isArray(refmodJob.logs) ? refmodJob.logs.at(-1) : '';
            setStatus('refmod-status', `构建中${last ? ` · ${String(last).slice(0, 120)}` : ''}`);
            refmodTimer = window.setTimeout(pollRefMod, 1500);
        } else if (refmodJob.status === 'completed') {
            setStatus('refmod-status', `已生成「${refmodJob.result?.name}」，可在上方选择使用。`, 'ok');
            try { applyModels((await api('/state')).models); } catch { /* 列表下次连接时刷新 */ }
        } else {
            setStatus('refmod-status', refmodJob.error || '构建失败', 'error');
        }
        updateButtons();
    }

    async function submit(generate) {
        const payload = generationPayload();
        if (!payload) return;
        const requestedRevision = draftRevision;
        if (generate) starting = true;
        else previewing = true;
        updateButtons();
        setStatus('run-status', generate ? '正在提交任务…' : '正在预览命令…');
        try {
            const response = await api(generate ? '/jobs' : '/preview', { method: 'POST', payload });
            if (generate) {
                showJob(response.job);
                schedulePoll();
            } else if (requestedRevision === draftRevision) {
                showCommand(response.command);
                previewCommand = true;
                setStatus('run-status', response.transport === 'serve' ? '预计使用常驻服务' : '命令已就绪');
            } else {
                if (job) showJob(job);
                else setStatus('run-status', '参数已更新，可重新预览命令');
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
    form.addEventListener('input', event => {
        if (event.target !== el('extra-param-picker')) clearPreview();
    });

    view.addEventListener('click', event => {
        const modeButton = event.target.closest('[data-mode]');
        if (modeButton) {
            if (mode === modeButton.dataset.mode) return;
            renderDrafts.set(mode, captureRenderDraft());
            mode = modeButton.dataset.mode;
            const removed = pruneRefs();
            restoreRenderDraft(renderDrafts.get(mode) || renderPresets[mode]);
            clearPreview();
            setStatus('asset-status', removed ? `已移除 ${removed} 个不适用于${MODE_LABEL[mode]}的参考素材` : '');
            setStatus('render-preset-status', '');
            renderAssets();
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
                void copyTextToClipboard(command).then(ok => showToast(ok ? '已复制 Tela 命令' : '复制失败', ok ? 'success' : 'error'));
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

    setting('comfyUrl').value = comfyUrl || DEFAULT_COMFY_URL;
    syncConnectionMode();
    renderGpuSharing(savedShareGpu);
    applyModels();
    restoreRenderDraft(renderPresets[mode]);
    renderAssets();
    renderRefMod();
    showCommand('');
    el('log').textContent = '等待运行日志';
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
    if (!privacyRefreshTimer) {
        privacyRefreshTimer = window.setInterval(() => {
            if (mountedView?.isConnected && mountedView.hasPrivateMedia?.() && !document.hidden) void mountedView.refreshMemoryState?.();
        }, 15_000);
        window.addEventListener('focus', () => {
            if (mountedView?.isConnected) void mountedView.refreshMemoryState?.();
        });
    }
}
