import { cloudReferenceSettings, parseCloudMediaUrls } from './cloud-media-inputs.js';
import { applyPromptReplacements, composePositivePrompt } from './tag-parser.js';

const KINDS = ['character', 'background', 'object'];
// 只识别完整的分镜标识。普通 #3、<Picture 3>、镜号和视频素材标签不参与。
const MARKER = /[#＃](\d+)[ \t]*(?:\\?<picture>|&lt;picture&gt;)[ \t]*(character|background|object)(?![a-z0-9_])/gi;

export function pictureMarker(number, kind = 'character') {
    return `#${number}<picture>${kind}`;
}

export function isStoryboardImage(url, workspaceId) {
    const match = /^\/media\/([a-zA-Z0-9_-]+)\/rp_ref_qin_\d+_[a-f0-9]+\.(?:png|jpg|webp)$/.exec(url);
    return Boolean(match && match[1] === workspaceId);
}

// 素材数量限制按本镜命中数计算，角色卡本身可以有大量未出场的参考。
export function normalizeCharacterReferences(rows, workspaceId, { importing = false } = {}) {
    if (rows == null) return [];
    if (!Array.isArray(rows) || rows.length > 9999) throw new Error('角色卡生图参考列表无效');
    const used = new Set();
    return rows.map(row => {
        const number = Number(row?.number);
        if (!Number.isInteger(number) || number < 1 || number > 9999) throw new Error('参考编号须为 1 到 9999 的整数');
        if (used.has(number)) throw new Error(`参考编号 #${number} 重复，请分配不同的编号。`);
        used.add(number);
        const kind = row.kind || 'character';
        if (!KINDS.includes(kind)) throw new Error(`#${number} 的参考类型无效。`);
        const description = String(row.description || '').trim();
        let imageUrl = String(row.imageUrl || '').trim();
        if (imageUrl && !isStoryboardImage(imageUrl, workspaceId)) {
            if (!importing) throw new Error(`#${number} 的图片不属于当前工作区，请重新添加。`);
            imageUrl = '';
        }
        const publicUrl = String(row.publicUrl || '').trim();
        if (publicUrl) {
            try { parseCloudMediaUrls(publicUrl, 1); }
            catch { throw new Error(`#${number} 请填写一个公网 HTTP(S) 图片链接。`); }
        }
        return { number, kind, description, imageUrl, publicUrl };
    }).sort((a, b) => a.number - b.number);
}

export function storyboardReferenceSettings(engine, profile) {
    if (engine === 'novelai') return { images: 'none', maxImages: 0 };
    if (engine === 'cloud_api') {
        const inputs = cloudReferenceSettings(profile);
        if (inputs) return inputs;
        if (profile?.protocol === 'async_image_task' && !(profile.refField || 'image_urls').endsWith('s')) {
            return { images: 'data_url', maxImages: 1 };
        }
    }
    return { images: 'data_url', maxImages: Infinity };
}

// 只给写词模型发送编号、类型和文字说明。两种素材地址都留在工作室内，直到生图时再选择。
export function characterReferenceInstructions(rows) {
    if (!rows?.length) return '';
    return [
        '## 分镜生图参考规则',
        '下列编号固定。只在画面提示词中使用本镜需要的完整标识，逐个写明位置、动作及相互关系。已指定的人物直接用标识称呼，不再写第几个男孩或女孩。背景和物品也按各自标识引用。',
        '不要自行重排编号，不要罗列未出场的参考。视频动作提示词只用 boy、girl 等自然代称和位置区分人物，不使用上述编号标识。',
        ...rows.map(({ number, kind, description }) => `- ${pictureMarker(number, kind)} ${description || '（未命名，仅在用户指明时使用）'}`),
    ].join('\n');
}

export function pictureNumbers(prompt) {
    return [...new Set(Array.from(String(prompt || '').matchAll(MARKER), match => Number(match[1])))].sort((a, b) => a - b);
}

// 按原编号一次性替换，防止 #9→#3 后再次被 #3→#1 误改。两个编号即便指向同一图片也保留两个槽位。
export function planStoryboardImage(prompt, imageReferences, { engine, profile, workspaceId }) {
    const numbers = pictureNumbers(prompt);
    const storyboardReferences = [], cloudRefUrls = [];
    const settings = storyboardReferenceSettings(engine, profile);
    if (numbers.length && settings.images === 'none') throw new Error('当前生图引擎或档案不支持参考图，请更换后再生成。');
    if (numbers.length > settings.maxImages) throw new Error(`本镜点名了 ${numbers.length} 张参考图，当前档案最多接受 ${settings.maxImages} 张。`);
    const byNumber = new Map((imageReferences || []).map(row => [row.number, row]));
    const positions = new Map();
    for (const number of numbers) {
        const item = byNumber.get(number);
        if (!item) throw new Error(`当前角色卡没有参考 #${number}，请先在角色设定中添加。`);
        if (settings.images === 'url') {
            if (!item.publicUrl?.trim()) throw new Error(`当前中转需要公网链接，请在角色设定中补充 #${number} 的 URL。`);
            cloudRefUrls.push(...parseCloudMediaUrls(item.publicUrl, 1));
        } else {
            if (!isStoryboardImage(item.imageUrl, workspaceId)) throw new Error(`当前引擎需要图片，请在角色设定中补充 #${number} 的本地图片。`);
            storyboardReferences.push(item.imageUrl);
        }
        positions.set(number, positions.size + 1);
    }
    const storyboardPositive = prompt.replace(MARKER, (_, id, type) => {
        const number = Number(id);
        const { kind } = byNumber.get(number);
        if (type.toLowerCase() !== kind) throw new Error(`参考 #${number} 类型不一致，请使用 ${pictureMarker(number, kind)}。`);
        return pictureMarker(positions.get(number), kind);
    });
    return { storyboardPositive, storyboardReferences, cloudRefUrls };
}

export function storyboardImageOptions(raw, character, config, profile, workspaceId) {
    const { imageEngine: engine, novelai, promptReplacements } = config;
    const affixes = engine === 'novelai' && !novelai?.useGlobalAffixes ? novelai || {} : config;
    const text = applyPromptReplacements(raw, promptReplacements).text;
    const positive = composePositivePrompt(text, affixes.positivePrefix, affixes.positiveSuffix);
    // 全局前后缀和替换规则可以修改风格，但不能偷偷增加、调换或删除本镜的素材。
    const markers = value => Array.from(String(value).matchAll(MARKER), m => pictureMarker(Number(m[1]), m[2].toLowerCase()));
    if (markers(raw).join() !== markers(positive).join()) {
        throw new Error('全局前后缀或替换词改变了本镜参考标记，请在画面词中直接点名，并检查提示词设置。');
    }
    return planStoryboardImage(positive, character?.imageReferences, { engine, profile, workspaceId });
}
