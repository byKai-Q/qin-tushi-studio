/**
 * Qin视觉导演台核心动态工作流编译器
 * 包含三大经实机验证的高精度改图管线：
 * 1. h3_fast     : MiniMax-H3-Image 6步极速改图（支持多参考图 <Picture 1..N> 与羽化 Mask 锁死圈外像素）
 * 2. h3_to_moss  : H3 6步改图 → MOSS V3 低重绘精修（先听懂复杂动作编辑，再洗去塑料感注质感）
 * 3. moss_direct : MOSS V3 局部重绘/质感直修（SetLatentNoiseMask + DifferentialDiffusion + 多款画风 LoRA）
 * 以及九宫格空间语义锚点与零 Key 本地空间英文 Prompt 编译器。
 */

export function alignMultiple(val, multiple = 32, minVal = 512) {
    return Math.max(minVal, Math.round((Number(val) || minVal) / multiple) * multiple);
}

export function randomSeed() {
    return Math.floor(Math.random() * 900000000000) + 100000;
}

export const DEFAULT_MOSS_NEG =
    'plastic skin, oily skin, greasy reflection, waxy texture, airbrushed blur, oversharpened, hdr, bad anatomy, deformed face, extra fingers, missing limbs, watermark, text, speech bubbles, comic panels';

export const DIRECTOR_LORA_PRESETS = [
    { id: 'clean_edit', label: '纯净修图（仅锁图 Edit LoRA）' },
    { id: 'anime_sakuga', label: '番剧截屏三件套（赛璐璐作画感）' },
    { id: 'realism_skin', label: '真实皮肤纹理 + 超逼真画面' },
    { id: 'phone_photo', label: '手机实拍自然质感' },
];

export function resolveGridRegion(cx, cy) {
    const row = cy < 0.33 ? 0 : cy < 0.67 ? 1 : 2;
    const col = cx < 0.33 ? 0 : cx < 0.67 ? 1 : 2;
    const enTable = [
        ['upper-left', 'upper-center', 'upper-right'],
        ['middle-left', 'center', 'middle-right'],
        ['lower-left', 'lower-center', 'lower-right'],
    ];
    const zhTable = [
        ['左上区域', '中上区域', '右上区域'],
        ['左中区域', '画面正中', '右中区域'],
        ['左下区域', '中下区域', '右下区域'],
    ];
    return { en: enTable[row][col], zh: zhTable[row][col] };
}

function clamp01(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(1, n));
}

export function computeAnnotationBounds(item) {
    if (item.kind === 'pin') {
        const r = clamp01(item.pinRadius ?? 0.08);
        return {
            x1: clamp01(item.x - r),
            y1: clamp01(item.y - r),
            x2: clamp01(item.x + r),
            y2: clamp01(item.y + r),
        };
    }
    if (item.kind === 'lasso' && Array.isArray(item.points) && item.points.length > 0) {
        let minX = 1, minY = 1, maxX = 0, maxY = 0;
        for (const p of item.points) {
            minX = Math.min(minX, clamp01(p.x));
            minY = Math.min(minY, clamp01(p.y));
            maxX = Math.max(maxX, clamp01(p.x));
            maxY = Math.max(maxY, clamp01(p.y));
        }
        return { x1: minX, y1: minY, x2: Math.max(minX + 0.01, maxX), y2: Math.max(minY + 0.01, maxY) };
    }
    if (item.kind === 'brush' && Array.isArray(item.strokes) && item.strokes.length > 0) {
        let minX = 1, minY = 1, maxX = 0, maxY = 0;
        for (const s of item.strokes) {
            const pad = s.radiusNorm || 0.025;
            for (const p of s.points || []) {
                minX = Math.min(minX, clamp01(p.x - pad));
                minY = Math.min(minY, clamp01(p.y - pad));
                maxX = Math.max(maxX, clamp01(p.x + pad));
                maxY = Math.max(maxY, clamp01(p.y + pad));
            }
        }
        return { x1: minX, y1: minY, x2: Math.max(minX + 0.01, maxX), y2: Math.max(minY + 0.01, maxY) };
    }
    const x1 = clamp01(item.x);
    const y1 = clamp01(item.y);
    return {
        x1,
        y1,
        x2: clamp01(x1 + Math.max(0.01, item.w || 0.1)),
        y2: clamp01(y1 + Math.max(0.01, item.h || 0.1)),
    };
}

export function buildSpatialAnchors(annotations = []) {
    return (Array.isArray(annotations) ? annotations : [])
        .filter(a => a && a.visible !== false)
        .map((item, idx) => {
            const { x1, y1, x2, y2 } = computeAnnotationBounds(item);
            const region = resolveGridRegion((x1 + x2) / 2, (y1 + y2) / 2);
            const areaPct = Number((((x2 - x1) * (y2 - y1)) * 100).toFixed(1));
            return {
                index: item.index || idx + 1,
                kind: item.kind || 'box',
                comment: String(item.comment || '').trim(),
                bboxPct: [Math.round(x1 * 100), Math.round(y1 * 100), Math.round(x2 * 100), Math.round(y2 * 100)],
                regionLabelEn: region.en,
                regionLabelZh: region.zh,
                areaPct,
            };
        });
}

/**
 * 零外部 Key 的本地空间几何指令编译器（自动替换 @图N -> <Picture N> 并附带九宫格坐标与防塑料质感约束）
 */
export function compileLocalDirectorPrompt({ annotations = [], globalNote = '', references = [] } = {}) {
    const normalizeRefTags = str =>
        String(str || '').replace(/@图\s*(\d+)/g, (_m, n) => `<Picture ${n}>`);

    const anchors = buildSpatialAnchors(annotations);
    const clauses = [];

    for (const a of anchors) {
        const text = normalizeRefTags(a.comment);
        const loc = `${a.regionLabelEn} region (x:${a.bboxPct[0]}%-${a.bboxPct[2]}%, y:${a.bboxPct[1]}%-${a.bboxPct[3]}%)`;
        if (text) {
            clauses.push(`In the ${loc}, ${text}`);
        } else {
            clauses.push(`Refine and naturally enhance the ${loc}`);
        }
    }

    const cleanGlobal = normalizeRefTags(globalNote).trim();
    if (cleanGlobal) {
        clauses.push(cleanGlobal);
    }

    const refHints = (references || [])
        .map((r, i) => (r?.note ? `<Picture ${i + 2}> provides ${r.role || 'reference'}: ${r.note}` : ''))
        .filter(Boolean);

    const parts = [
        'Edit <Picture 1>.',
        clauses.length > 0 ? `${clauses.join('. ')}.` : 'Enhance visual fidelity and natural lighting coherently.',
        refHints.length > 0 ? `${refHints.join('; ')}.` : '',
        'Keep all unedited regions of <Picture 1> — including character identity, facial structure, lighting direction, and composition — strictly consistent. Crisp details, natural matte texture, zero plastic sheen, accurate five-finger anatomy, no motion blur.',
    ].filter(Boolean);

    return {
        compiledPrompt: parts.join(' '),
        spatialAnchors: anchors,
    };
}

/**
 * 档位 1：MiniMax-H3-Image 6 步极速改图工作流
 */
export function buildH3EditWorkflow(params) {
    const seed = params.seed ?? randomSeed();
    const graph = {
        '1': {
            class_type: 'UNETLoader',
            inputs: {
                unet_name: 'minimax_h3_image_pruned_int8_convrot.safetensors',
                weight_dtype: 'default',
            },
        },
        '2': {
            class_type: 'CLIPLoader',
            inputs: {
                clip_name: 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
                type: 'minimax',
                device: 'default',
            },
        },
        '3': {
            class_type: 'VAELoader',
            inputs: {
                vae_name: 'minimax_h3_image_vae_fp16.safetensors',
            },
        },
        '10': {
            class_type: 'LoadImage',
            inputs: { image: params.baseFilename },
        },
    };

    const condInputs = {
        clip: ['2', 0],
        vae: ['3', 0],
        prompt: params.prompt,
        width: params.width && params.width > 0 ? alignMultiple(params.width, 32, 512) : 0,
        height: params.height && params.height > 0 ? alignMultiple(params.height, 32, 512) : 0,
        'images.image_0': ['10', 0],
    };

    (params.refFilenames || []).forEach((fname, idx) => {
        const nodeId = String(11 + idx);
        graph[nodeId] = {
            class_type: 'LoadImage',
            inputs: { image: fname },
        };
        condInputs[`images.image_${idx + 1}`] = [nodeId, 0];
    });

    graph['20'] = { class_type: 'MiniMaxH3ImageConditioning', inputs: condInputs };
    graph['30'] = { class_type: 'RandomNoise', inputs: { noise_seed: seed } };
    graph['31'] = { class_type: 'BasicGuider', inputs: { model: ['1', 0], conditioning: ['20', 0] } };
    graph['32'] = { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } };
    graph['33'] = {
        class_type: 'BasicScheduler',
        inputs: { model: ['1', 0], scheduler: 'simple', steps: 6, denoise: 1.0 },
    };
    graph['34'] = {
        class_type: 'SamplerCustomAdvanced',
        inputs: {
            noise: ['30', 0],
            guider: ['31', 0],
            sampler: ['32', 0],
            sigmas: ['33', 0],
            latent_image: ['20', 1],
        },
    };
    graph['40'] = { class_type: 'VAEDecode', inputs: { samples: ['34', 0], vae: ['3', 0] } };

    let finalImageRef = ['40', 0];
    if (params.lockOutsideMask && params.maskFilename) {
        graph['50'] = { class_type: 'LoadImage', inputs: { image: params.maskFilename } };
        if (!params.maskPreprocessed) {
            graph['51'] = { class_type: 'ImageBlur', inputs: { image: ['50', 0], blur_radius: 19, sigma: 6.5 } };
            graph['53'] = { class_type: 'GrowMask', inputs: { mask: ['52', 0], expand: 10, tapered_corners: true } };
        }
        graph['52'] = { class_type: 'ImageToMask', inputs: { image: [params.maskPreprocessed ? '50' : '51', 0], channel: 'red' } };
        graph['54'] = {
            class_type: 'ImageCompositeMasked',
            inputs: {
                destination: ['10', 0],
                source: ['40', 0],
                x: 0,
                y: 0,
                resize_source: true,
                mask: [params.maskPreprocessed ? '52' : '53', 0],
            },
        };
        finalImageRef = ['54', 0];
    }

    graph['60'] = {
        class_type: 'PreviewImage',
        inputs: { images: finalImageRef },
    };

    return { graph, seed };
}

/**
 * 档位 2 / 3：MOSS V3 低重绘精修 / 局部质感直修工作流
 */
export function buildMossRefineWorkflow(params) {
    const seed = params.seed ?? randomSeed();
    const useFast8 = params.speedMode === 'fast_8steps';
    const unetName = useFast8
        ? 'MOSS-Refine-Realism-bf16-V3-8steps.safetensors'
        : 'MOSS-Refine-Realism-bf16-V3-50steps.safetensors';
    const steps = useFast8 ? 8 : 20;
    const cfg = useFast8 ? 1.5 : 2.8;
    const denoise = Math.max(0.12, Math.min(0.98, Number(params.denoise) || 0.34));
    const alignedW = alignMultiple(params.sourceWidth || 1024, 16, 512);
    const alignedH = alignMultiple(params.sourceHeight || 1024, 16, 512);

    const graph = {
        '1': {
            class_type: 'CLIPLoader',
            inputs: { clip_name: 'qwen3.5_9b_bf16.safetensors', type: 'moss_image', device: 'default' },
        },
        '2': { class_type: 'VAELoader', inputs: { vae_name: 'flux2-vae_small.safetensors' } },
        '3': { class_type: 'UNETLoader', inputs: { unet_name: unetName, weight_dtype: 'fp8_e4m3fn_fast' } },
    };

    let curModel = ['3', 0];
    let curClip = ['1', 0];
    let nextId = 10;

    const pushClipLora = (loraName, strengthModel, strengthClip = 0.0) => {
        const id = String(nextId++);
        graph[id] = {
            class_type: 'LoraLoader',
            inputs: {
                model: curModel,
                clip: curClip,
                lora_name: loraName,
                strength_model: strengthModel,
                strength_clip: strengthClip,
            },
        };
        curModel = [id, 0];
        curClip = [id, 1];
    };

    if (params.loraPreset === 'anime_sakuga') {
        pushClipLora('moss-mixdark_v2_lora_e100.safetensors', 0.35, 0.0);
        pushClipLora('moss番剧截屏in_sakuga_screencap_style.safetensors', 0.9, 0.0);
        pushClipLora('mosstv动漫风格.safetensors', 0.38, 0.0);
    } else if (params.loraPreset === 'realism_skin') {
        pushClipLora('moss真实皮肤纹理.safetensors', 0.72, 0.0);
        pushClipLora('moss超逼真画面.safetensors', 0.4, 0.0);
    } else if (params.loraPreset === 'phone_photo') {
        pushClipLora('moss手机拍照质感.safetensors', 0.75, 0.0);
        pushClipLora('moss真实皮肤纹理.safetensors', 0.5, 0.0);
    }

    const editLoraId = String(nextId++);
    graph[editLoraId] = {
        class_type: 'LoraLoaderModelOnly',
        inputs: {
            model: curModel,
            lora_name: 'moss_image_edit_lora_rank_64_bf16.safetensors',
            strength_model: 0.9,
        },
    };
    curModel = [editLoraId, 0];

    const auraId = String(nextId++);
    graph[auraId] = {
        class_type: 'ModelSamplingAuraFlow',
        inputs: { model: curModel, shift: 4.5, sampling: 'flow' },
    };
    curModel = [auraId, 0];

    if (!useFast8) {
        const lazyId = String(nextId++);
        graph[lazyId] = {
            class_type: 'LazyCache',
            inputs: {
                model: curModel,
                reuse_threshold: 0.25,
                start_percent: 0.2,
                end_percent: 0.95,
                verbose: false,
            },
        };
        curModel = [lazyId, 0];
    }

    graph['20'] = { class_type: 'LoadImage', inputs: { image: params.sourceFilename } };
    graph['21'] = {
        class_type: 'ImageScale',
        inputs: { image: ['20', 0], upscale_method: 'lanczos', width: alignedW, height: alignedH, crop: 'disabled' },
    };
    graph['22'] = {
        class_type: 'ImageScaleToTotalPixels',
        inputs: { image: ['21', 0], upscale_method: 'lanczos', megapixels: 1.0, resolution_steps: 1 },
    };

    const posInputs = {
        clip: curClip,
        vae: ['2', 0],
        prompt: params.prompt,
        edit_format: 'Moss-Image-Edit',
        image_strength: 1.0,
        'images.image_0': ['22', 0],
    };
    const negInputs = {
        clip: curClip,
        vae: ['2', 0],
        prompt: String(params.negativePrompt || '').trim() || DEFAULT_MOSS_NEG,
        edit_format: 'Moss-Image-Edit',
        image_strength: 1.0,
        'images.image_0': ['22', 0],
    };

    (params.refFilenames || []).forEach((fname, idx) => {
        const loadId = String(23 + idx * 2);
        const scaleId = String(24 + idx * 2);
        graph[loadId] = { class_type: 'LoadImage', inputs: { image: fname } };
        graph[scaleId] = {
            class_type: 'ImageScaleToTotalPixels',
            inputs: { image: [loadId, 0], upscale_method: 'lanczos', megapixels: 1.0, resolution_steps: 1 },
        };
        posInputs[`images.image_${idx + 1}`] = [scaleId, 0];
        negInputs[`images.image_${idx + 1}`] = [scaleId, 0];
    });

    graph['40'] = { class_type: 'TextEncodeMOSSImageEdit', inputs: posInputs };
    graph['41'] = { class_type: 'TextEncodeMOSSImageEdit', inputs: negInputs };
    graph['42'] = { class_type: 'VAEEncode', inputs: { pixels: ['21', 0], vae: ['2', 0] } };

    let latentRef = ['42', 0];
    let featheredMaskRef = null;

    if (params.maskFilename && (params.lockOutsideMask || denoise > 0.45)) {
        graph['50'] = { class_type: 'LoadImage', inputs: { image: params.maskFilename } };
        graph['51'] = {
            class_type: 'ImageScale',
            inputs: { image: ['50', 0], upscale_method: 'bilinear', width: alignedW, height: alignedH, crop: 'disabled' },
        };
        if (!params.maskPreprocessed) {
            graph['52'] = { class_type: 'ImageBlur', inputs: { image: ['51', 0], blur_radius: 19, sigma: 6.5 } };
            graph['54'] = { class_type: 'GrowMask', inputs: { mask: ['53', 0], expand: 8, tapered_corners: true } };
        }
        graph['53'] = { class_type: 'ImageToMask', inputs: { image: [params.maskPreprocessed ? '51' : '52', 0], channel: 'red' } };
        featheredMaskRef = [params.maskPreprocessed ? '53' : '54', 0];
        graph['55'] = { class_type: 'SetLatentNoiseMask', inputs: { samples: ['42', 0], mask: featheredMaskRef } };
        graph['56'] = { class_type: 'DifferentialDiffusion', inputs: { model: curModel, strength: 1.0 } };
        curModel = ['56', 0];
        latentRef = ['55', 0];
    }

    graph['60'] = {
        class_type: 'KSampler',
        inputs: {
            model: curModel,
            seed,
            steps,
            cfg,
            sampler_name: 'euler',
            scheduler: 'simple',
            positive: ['40', 0],
            negative: ['41', 0],
            latent_image: latentRef,
            denoise,
        },
    };
    graph['61'] = { class_type: 'VAEDecode', inputs: { samples: ['60', 0], vae: ['2', 0] } };

    let finalImg = ['61', 0];
    if (params.lockOutsideMask && featheredMaskRef) {
        graph['62'] = {
            class_type: 'ImageCompositeMasked',
            inputs: {
                destination: ['21', 0],
                source: ['61', 0],
                x: 0,
                y: 0,
                resize_source: true,
                mask: featheredMaskRef,
            },
        };
        finalImg = ['62', 0];
    }

    graph['70'] = { class_type: 'PreviewImage', inputs: { images: finalImg } };
    return { graph, seed };
}
