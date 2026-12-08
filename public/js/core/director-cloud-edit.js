/**
 * 导演画布精修 · 云端改图档案接力（纯函数，前端队列与测试共用）
 *
 * 不新增任何协议：云端「改图」就是把画布底图作为第一张参考图、连同改图指令交给已保存的云端生图档案，
 * 服务端 generateCloudImage 对参考图的处理（multipart /images/edits、JSON 带图、Gemini inlineData、
 * 对话流 data URL、自定义渠道 data_url）全部原样复用。
 */
import { MUPIXART_SD55_PROTOCOL } from './cloud-presets.js';
import { CUSTOM_MEDIA_PROTOCOL, cloudReferenceSettings } from './cloud-media-inputs.js';
import { buildSpatialAnchors } from './director-workflows.js';

/** 标准协议里支持带参考图的几种（档案里 editMode / refField 决定具体带图方式）。 */
export const CLOUD_EDIT_PROTOCOLS = ['openai_images', 'openai_chat_image', 'gemini_native_image', 'async_image_task'];
const STANDARD_MAX_IMAGES = 4;
const CUSTOM_MAX_IMAGES = 8;

/** 判断一个已保存的云端生图档案能不能用来「带图改图」。 */
export function cloudEditCapability(profile) {
    if (!profile || typeof profile !== 'object') return { ok: false, maxImages: 0, reason: '档案不存在' };
    const protocol = profile.protocol || 'openai_images';
    if (protocol === MUPIXART_SD55_PROTOCOL) {
        return { ok: false, maxImages: 0, reason: 'Mupixart 只接收公网图片链接，无法直接传入画布底图' };
    }
    if (protocol === CUSTOM_MEDIA_PROTOCOL) {
        const refs = cloudReferenceSettings(profile);
        if (!refs || refs.images === 'none' || refs.maxImages < 1) {
            return { ok: false, maxImages: 0, reason: '该渠道协议没有声明参考图支持' };
        }
        if (refs.images === 'url') return { ok: false, maxImages: 0, reason: '该渠道只接收公网图片链接，无法直接传入画布底图' };
        return { ok: true, maxImages: Math.min(refs.maxImages, CUSTOM_MAX_IMAGES), needsKey: false };
    }
    if (!CLOUD_EDIT_PROTOCOLS.includes(protocol)) return { ok: false, maxImages: 0, reason: `协议 ${protocol} 暂不支持带图改图` };
    // 异步任务协议的单图字段（不以 s 结尾）只能带一张图。
    const singleField = protocol === 'async_image_task' && !String(profile.refField || 'image_urls').endsWith('s');
    return { ok: true, maxImages: singleField ? 1 : STANDARD_MAX_IMAGES, needsKey: true };
}

/** 档案是否已配置到可以提交（不涉及能力判断）。返回空串表示可用。 */
export function cloudEditProblem(profile) {
    const capability = cloudEditCapability(profile);
    if (!capability.ok) return capability.reason;
    if (!String(profile.baseUrl || '').trim()) return '尚未填写 Base URL';
    if (profile.protocol !== CUSTOM_MEDIA_PROTOCOL && !String(profile.model || '').trim()) return '尚未填写模型 ID';
    if (capability.needsKey && !String(profile.apiKey || '').trim()) return '尚未填写 API Key';
    return '';
}

/** 列出可用于改图的已保存档案（按配置里的顺序），附带是否已配置完整。 */
export function listCloudEditProfiles(config) {
    const profiles = Array.isArray(config?.cloud?.imageProfiles) ? config.cloud.imageProfiles : [];
    return profiles
        .map(profile => ({ profile, capability: cloudEditCapability(profile), problem: cloudEditProblem(profile) }))
        .filter(entry => entry.capability.ok);
}

/** 选中的档案；选中项不存在或已不可用时回退到第一个已配置完整的，再回退到第一个可用的。 */
export function resolveCloudEditProfile(config, selectedId) {
    const entries = listCloudEditProfiles(config);
    return entries.find(entry => entry.profile.id === selectedId)
        || entries.find(entry => !entry.problem)
        || entries[0]
        || null;
}

function snap(value, step = 64, min = 256, max = 4096) {
    return Math.max(min, Math.min(max, Math.round(value / step) * step));
}

/**
 * 保持底图画幅比例，像素总量参考用户在生图页设定的宽高（已适配各档案的最小尺寸要求），宽高取 64 的倍数。
 */
export function cloudEditSize(baseWidth, baseHeight, budgetWidth = 1024, budgetHeight = 1024) {
    const bw = Number(baseWidth) > 0 ? Number(baseWidth) : 1024;
    const bh = Number(baseHeight) > 0 ? Number(baseHeight) : 1024;
    const area = Math.max(256 * 256, (Number(budgetWidth) || 1024) * (Number(budgetHeight) || 1024));
    const ratio = bw / bh;
    const height = Math.sqrt(area / ratio);
    return { width: snap(height * ratio), height: snap(height) };
}

const ORDINAL = n => `第${n}张图`;

/**
 * 决定随请求发送哪些图、顺序如何：
 * 第 1 张永远是要修改的原图；有余量时依次放标注示意图、用户参考图。
 */
export function planCloudEditImages({ references = [], attachOverlay = false, maxImages = 1 } = {}) {
    const slots = [{ role: 'base' }];
    if (attachOverlay && maxImages >= 2) slots.push({ role: 'overlay' });
    const room = Math.max(0, maxImages - slots.length);
    const sent = references.slice(0, room);
    sent.forEach((_ref, refIndex) => slots.push({ role: 'reference', refIndex }));
    const dropped = references.slice(room).map((_ref, offset) => room + offset + 2); // 对应界面里的 @图N
    return { slots, dropped };
}

function positionOf(slots, role, refIndex) {
    const index = slots.findIndex(slot => slot.role === role && (role !== 'reference' || slot.refIndex === refIndex));
    return index >= 0 ? index + 1 : 0;
}

/** 把用户写的 @图N（界面约定：@图2 是第一张参考图）换成云端请求里实际的「第M张图」。 */
function translateRefTags(text, slots) {
    return String(text || '').replace(/@图\s*(\d+)/g, (_match, raw) => {
        const n = Number(raw);
        if (n === 1) return ORDINAL(1);
        const position = positionOf(slots, 'reference', n - 2);
        return position ? ORDINAL(position) : `参考图${n}（本次未发送）`;
    });
}

const pct = value => `${value}%`;

/**
 * 把圈选批注编译成给云端改图模型的中文指令（国内中转的 GPT-Image / Seedream / Nano Banana 均可直接理解）。
 */
export function compileCloudEditPrompt({ annotations = [], globalNote = '', references = [], slots = [{ role: 'base' }] } = {}) {
    const anchors = buildSpatialAnchors(annotations);
    const lines = [`请编辑${ORDINAL(1)}（原图）。只修改下面指定的内容，其余部分保持不变。`];
    for (const anchor of anchors) {
        const where = `${anchor.regionLabelZh}（约横向 ${pct(anchor.bboxPct[0])}–${pct(anchor.bboxPct[2])}，纵向 ${pct(anchor.bboxPct[1])}–${pct(anchor.bboxPct[3])}）`;
        const text = translateRefTags(anchor.comment, slots).trim();
        lines.push(`区域 #${anchor.index}，${where}：${text || '自然优化该区域的细节与质感'}`);
    }
    const note = translateRefTags(globalNote, slots).trim();
    if (note) lines.push(`整体要求：${note}`);
    if (!anchors.length && !note) lines.push('整体要求：在不改变构图和内容的前提下，提升画面细节与质感。');

    const overlayPos = positionOf(slots, 'overlay');
    if (overlayPos) lines.push(`${ORDINAL(overlayPos)}是带彩色编号圈选标记的位置示意图，只用来指明修改位置，不要把圈选框、编号或标记画进成品。`);
    references.forEach((ref, index) => {
        const position = positionOf(slots, 'reference', index);
        if (position && ref?.note) lines.push(`${ORDINAL(position)}作为${ref.role || '参考'}：${String(ref.note).trim()}`);
    });
    lines.push(`原图中没有提到的区域、人物身份与五官、构图、画风、光影和色调保持完全一致；输出与${ORDINAL(1)}相同的画面比例；细节清晰、质感自然。`);
    return lines.join('\n');
}

/**
 * 汇总一次云端改图请求：图序、指令、尺寸。纯函数，便于测试请求体的装配。
 */
export function planCloudEdit({
    baseDataUrl, baseWidth, baseHeight, overlayDataUrl = '', references = [], annotations = [], globalNote = '',
    manualPrompt = '', capability, attachOverlay = false, budgetWidth, budgetHeight,
}) {
    if (!baseDataUrl) throw new Error('缺少干净底图，请先在局部精修页载入底图');
    if (!capability?.ok) throw new Error(capability?.reason || '该档案不能用于改图');
    const usable = references.filter(ref => ref?.dataUrl);
    const { slots, dropped } = planCloudEditImages({ references: usable, attachOverlay: attachOverlay && Boolean(overlayDataUrl), maxImages: capability.maxImages });
    const referenceDataUrls = slots.map(slot => slot.role === 'base' ? baseDataUrl
        : slot.role === 'overlay' ? overlayDataUrl : usable[slot.refIndex].dataUrl);
    const typed = String(manualPrompt || '').trim();
    const prompt = typed ? translateRefTags(typed, slots)
        : compileCloudEditPrompt({ annotations, globalNote, references: usable, slots });
    return {
        prompt,
        referenceDataUrls,
        slots,
        dropped,
        ...cloudEditSize(baseWidth, baseHeight, budgetWidth, budgetHeight),
    };
}
