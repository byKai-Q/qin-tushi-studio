/**
 * 内置 AI 技能包（只读，可在技能管理中复制为自定义后修改 / 导出分享）
 * 技能 = 一段注入给 AI 伙伴的专业知识（instructions）+ 若干可直接加载的 ComfyUI 工作流模板（templates）。
 * 模板中的 "{{变量}}" 由 AI 调用 workflow_load_template 时填入；整串等于 "{{var}}" 时按原类型替换。
 */

import { buildH3EditWorkflow, buildMossRefineWorkflow, DEFAULT_MOSS_NEG } from '../public/js/core/director-workflows.js';

const ts = 1796313600000;

function h3Template(withMask, maskPreprocessed = false) {
    const { graph } = buildH3EditWorkflow({
        baseFilename: '{{base_image}}',
        refFilenames: [],
        maskFilename: withMask ? '{{mask_image}}' : null,
        prompt: '{{prompt}}',
        seed: 1,
        lockOutsideMask: withMask,
        maskPreprocessed,
    });
    graph['30'].inputs.noise_seed = '{{seed}}';
    return graph;
}

function mossTemplate(withMask, maskPreprocessed = false) {
    const { graph } = buildMossRefineWorkflow({
        sourceFilename: '{{base_image}}',
        refFilenames: [],
        maskFilename: withMask ? '{{mask_image}}' : null,
        prompt: '{{prompt}}',
        negativePrompt: DEFAULT_MOSS_NEG,
        loraPreset: 'clean_edit',
        denoise: 0.34,
        speedMode: 'fast_8steps',
        seed: 1,
        lockOutsideMask: withMask,
        maskPreprocessed,
        sourceWidth: 1024,
        sourceHeight: 1024,
    });
    graph['60'].inputs.seed = '{{seed}}';
    graph['60'].inputs.denoise = '{{denoise}}';
    graph['21'].inputs.width = '{{width}}';
    graph['21'].inputs.height = '{{height}}';
    if (graph['51']) {
        graph['51'].inputs.width = '{{width}}';
        graph['51'].inputs.height = '{{height}}';
    }
    return graph;
}

const SDXL_TXT2IMG = {
    '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: '{{ckpt_name}}' }, _meta: { title: '加载 Checkpoint' } },
    '5': { class_type: 'EmptyLatentImage', inputs: { width: '{{width}}', height: '{{height}}', batch_size: 1 }, _meta: { title: '空 Latent' } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt}}', clip: ['4', 1] }, _meta: { title: '正向提示词' } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: '{{negative}}', clip: ['4', 1] }, _meta: { title: '负向提示词' } },
    '3': {
        class_type: 'KSampler',
        inputs: { seed: '{{seed}}', steps: 28, cfg: 6, sampler_name: 'euler_ancestral', scheduler: 'normal', denoise: 1, model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] },
        _meta: { title: 'K 采样器' },
    },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] }, _meta: { title: 'VAE 解码' } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'QinStudio', images: ['8', 0] }, _meta: { title: '保存图像' } },
};

const SDXL_IMG2IMG = {
    '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: '{{ckpt_name}}' }, _meta: { title: '加载 Checkpoint' } },
    '10': { class_type: 'LoadImage', inputs: { image: '{{base_image}}' }, _meta: { title: '底图' } },
    '11': { class_type: 'VAEEncode', inputs: { pixels: ['10', 0], vae: ['4', 2] }, _meta: { title: 'VAE 编码' } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt}}', clip: ['4', 1] }, _meta: { title: '正向提示词' } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: '{{negative}}', clip: ['4', 1] }, _meta: { title: '负向提示词' } },
    '3': {
        class_type: 'KSampler',
        inputs: { seed: '{{seed}}', steps: 28, cfg: 6, sampler_name: 'euler_ancestral', scheduler: 'normal', denoise: '{{denoise}}', model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['11', 0] },
        _meta: { title: 'K 采样器' },
    },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] }, _meta: { title: 'VAE 解码' } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'QinStudio', images: ['8', 0] }, _meta: { title: '保存图像' } },
};

export function createBuiltinSkills() {
    return [
        {
            format: 'qin-agent-skill',
            version: 1,
            id: 'builtin_comfy_core',
            name: 'ComfyUI 通用工作流专家',
            description: '理解 API 工作流结构、节点连线规则、排错方法论。建议始终启用。',
            tags: ['ComfyUI', '排错', '通用'],
            scope: 'any',
            builtin: true,
            createdAt: ts,
            updatedAt: ts,
            instructions: [
                '【ComfyUI API 工作流要点】',
                '- 工作流是 {节点ID: {class_type, inputs}}；连线写作 [源节点ID, 输出槽位序号]，槽位从 0 开始，以 comfy_node_info 返回的 outputs 序号为准。',
                '- 只有输出节点（SaveImage / PreviewImage / SaveVideo / VHS_VideoCombine / SaveAnimatedWEBP 等）会被执行；没有输出节点会报 prompt_no_outputs。',
                '- COMBO 下拉值（模型名、采样器、调度器）必须与 ComfyUI 返回的列表逐字一致；模型文件名一律先用 comfy_list_models 或 comfy_node_info 查询，绝不凭记忆编造。',
                '- 常见报错对照：value_not_in_list → 下拉值写错/模型不存在；required_input_missing → 必填端口未连；return_type_mismatch → 连线类型不对（如把 LATENT 接到 IMAGE）；exception_during_validation / 执行期 OOM → 分辨率或批量过大、换小模型或降分辨率；Class type not found → 缺自定义节点，告诉用户需要安装哪个插件。',
                '- 修复原则：先 workflow_validate 定位问题，最小改动修复，再次校验，确认无误后运行；保留用户没要求改的部分。',
                '- 分辨率通常需为 8 的倍数（SD/SDXL），视频模型多为 16 或 32 的倍数；Wan / LTX 等视频的帧数常需满足 4k+1 或 8k+1。',
            ].join('\n'),
            templates: [
                { id: 'sdxl_txt2img', name: 'SDXL / SD1.5 基础文生图', description: '单 Checkpoint 文生图骨架。vars: ckpt_name, prompt, negative, width, height, seed', vars: { ckpt_name: '', prompt: '', negative: 'worst quality, lowres, blurry', width: 1024, height: 1024, seed: 1 }, graph: SDXL_TXT2IMG },
                { id: 'sdxl_img2img', name: 'SDXL / SD1.5 基础图生图', description: '对已上传底图重绘。vars: ckpt_name, base_image, prompt, negative, denoise, seed', vars: { ckpt_name: '', base_image: '', prompt: '', negative: 'worst quality, lowres, blurry', denoise: 0.55, seed: 1 }, graph: SDXL_IMG2IMG },
            ],
        },
        {
            format: 'qin-agent-skill',
            version: 1,
            id: 'builtin_h3_edit',
            name: 'MiniMax-H3 6 步极速改图',
            description: '原「H3 6步极速」管线：听懂复杂动作/服装/构图编辑，多参考图 <Picture 1..N>，可选羽化蒙版锁死圈外像素。',
            tags: ['局部精修', 'H3', '改图'],
            scope: 'edit',
            builtin: true,
            createdAt: ts,
            updatedAt: ts,
            instructions: [
                '【H3 改图流程】',
                '1. 用 comfy_upload_image 依次上传底图（必为第一张，即 <Picture 1>）、参考图（<Picture 2..N>）、如需锁圈外再上传蒙版。',
                '2. 已处理的自定义蒙版用 h3_edit_custom_mask；圈选蒙版且用户希望圈外不变用 h3_edit_masked；其余用 h3_edit。vars: base_image, mask_image, prompt, seed（随机整数）。',
                '3. 每多一张参考图：add_node LoadImage(image=上传名)，再 connect 到 #20 MiniMaxH3ImageConditioning 的 images.image_1 / images.image_2 …（第 N 张参考图对应 images.image_{N-1}）。',
                '4. prompt 用英文编写，引用 <Picture 1>/<Picture 2>；结合标注的九宫格位置与圈选编号说明改哪里、改成什么；必须附带质量约束：crisp details, natural matte skin texture, zero plastic sheen, accurate five-finger anatomy, keep all unedited regions strictly consistent with <Picture 1>。',
                '5. 模型文件名默认 minimax_h3_image_pruned_int8_convrot / qwen3vl_32b_minimax_h3_nvfp4_awq / minimax_h3_image_vae_fp16，若 ComfyUI 报 value_not_in_list，用 comfy_list_models 查实际文件名后替换。',
            ].join('\n'),
            templates: [
                { id: 'h3_edit', name: 'H3 6步改图（无蒙版）', description: 'vars: base_image, prompt, seed', vars: { base_image: '', prompt: '', seed: 1 }, graph: h3Template(false) },
                { id: 'h3_edit_masked', name: 'H3 6步改图 + 羽化蒙版锁圈外', description: 'vars: base_image, mask_image, prompt, seed', vars: { base_image: '', mask_image: '', prompt: '', seed: 1 }, graph: h3Template(true) },
                { id: 'h3_edit_custom_mask', name: 'H3 6步改图（已处理的自定义蒙版）', description: 'vars: base_image, mask_image, prompt, seed', vars: { base_image: '', mask_image: '', prompt: '', seed: 1 }, graph: h3Template(true, true) },
            ],
        },
        {
            format: 'qin-agent-skill',
            version: 1,
            id: 'builtin_moss_refine',
            name: 'MOSS V3 局部质感精修',
            description: '原「MOSS 局部直修」管线：SetLatentNoiseMask + DifferentialDiffusion 低重绘洗塑料感、注入皮肤/番剧质感 LoRA。',
            tags: ['局部精修', 'MOSS', '质感'],
            scope: 'edit',
            builtin: true,
            createdAt: ts,
            updatedAt: ts,
            instructions: [
                '【MOSS 精修流程】',
                '1. 上传底图与蒙版（白色重绘、灰色羽化）。已处理的自定义蒙版用 moss_refine_custom_mask，圈选蒙版用 moss_refine_masked，全图用 moss_refine。',
                '2. vars: base_image, mask_image, prompt（英文，描述想要的质感与细节）, seed, denoise（0.2~0.45 洗质感；0.5~0.75 改内容）, width/height（底图尺寸按 16 对齐，长边不超过 1536）。',
                '3. 画风 LoRA 可插在 UNETLoader(#3) 与编辑 LoRA 之间：番剧感 moss番剧截屏in_sakuga_screencap_style(0.9)；真实皮肤 moss真实皮肤纹理(0.72)；手机实拍 moss手机拍照质感(0.75)。先用 comfy_list_models loras 确认文件存在。',
                '4. 两段式「H3→MOSS」：先跑 H3 技能得到成品，再用 comfy_upload_image 把该成品（gallery:<id>）上传，作为 MOSS 的 base_image，denoise 约 0.3。',
            ].join('\n'),
            templates: [
                { id: 'moss_refine', name: 'MOSS V3 8步精修（全图）', description: 'vars: base_image, prompt, seed, denoise, width, height', vars: { base_image: '', prompt: '', seed: 1, denoise: 0.34, width: 1024, height: 1024 }, graph: mossTemplate(false) },
                { id: 'moss_refine_masked', name: 'MOSS V3 8步局部精修（蒙版）', description: 'vars: base_image, mask_image, prompt, seed, denoise, width, height', vars: { base_image: '', mask_image: '', prompt: '', seed: 1, denoise: 0.34, width: 1024, height: 1024 }, graph: mossTemplate(true) },
                { id: 'moss_refine_custom_mask', name: 'MOSS V3 8步局部精修（已处理的自定义蒙版）', description: 'vars: base_image, mask_image, prompt, seed, denoise, width, height', vars: { base_image: '', mask_image: '', prompt: '', seed: 1, denoise: 0.34, width: 1024, height: 1024 }, graph: mossTemplate(true, true) },
            ],
        },
        {
            format: 'qin-agent-skill',
            version: 1,
            id: 'builtin_video_debug',
            name: '视频工作流排错助手',
            description: 'Wan / LTX / Hunyuan / H3 视频工作流常见坑位知识（帧数、分辨率倍数、显存）。',
            tags: ['视频', '排错'],
            scope: 'workshop',
            builtin: true,
            createdAt: ts,
            updatedAt: ts,
            instructions: [
                '【视频工作流排错】',
                '- 首帧图通过 LoadImage 输入；分辨率与首帧比例保持一致，按模型要求对齐 16/32 倍数。',
                '- 帧数：Wan2.x 常用 4k+1（如 81）；LTX 常用 8k+1（如 97/121）；H3 Ref2VA 常用 17k+5（如 90）。不满足会报张量形状错误。',
                '- 显存不足（CUDA out of memory / allocation）：降分辨率、减帧数、启用 tiled VAE decode、换 fp8 / gguf 量化模型、或 /free 释放显存后重试。',
                '- 输出节点：VHS_VideoCombine（需 Video Helper Suite）或原生 SaveVideo / CreateVideo；缺失时提示用户安装或换原生节点。',
                '- 修改前先 comfy_node_info 确认节点真实端口名，视频节点版本差异大，切勿凭记忆。',
            ].join('\n'),
            templates: [],
        },
    ];
}
