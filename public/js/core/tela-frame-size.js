const TELA_SIZE_STEP = 32;
const TELA_MAX_SIZE = 8192;

export function normalizeTelaFrameScale(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? Math.min(4, Math.max(0.1, number)) : 0.5;
}

export function telaStoryboardSizeSettings(config = {}) {
    return {
        mode: config.rp?.telaSizeMode === 'fixed' ? 'fixed' : 'scale',
        scale: normalizeTelaFrameScale(config.rp?.telaResolutionScale ?? config.video?.resolutionScale),
    };
}

function greatestCommonDivisor(a, b) {
    while (b) [a, b] = [b, a % b];
    return a;
}

export function computeTelaFrameSize(width, height, scale) {
    if (![width, height].every(value => Number.isSafeInteger(value) && value > 0)) {
        throw new Error('无法读取分镜图片的实际尺寸，请重新选择图片。');
    }
    const step = TELA_SIZE_STEP;
    const maxSize = TELA_MAX_SIZE;
    const longEdge = Math.max(width, height);
    const factor = Math.min(normalizeTelaFrameScale(scale), maxSize / longEdge);
    const targetW = width * factor;
    const targetH = height * factor;
    const targetLong = longEdge * factor;
    const gcd = greatestCommonDivisor(width, height);
    const exactUnit = longEdge / gcd * step;
    const exactUnits = Math.min(Math.floor(maxSize / exactUnit), Math.max(1, Math.round(targetLong / exactUnit)));
    // 遇到常见画幅，尽量选能严格等比的合法尺寸。非标准比例时保留接近目标的倍率。
    if (exactUnits && Math.abs(exactUnits * exactUnit - targetLong) <= Math.max(step, targetLong * 0.08)) {
        return { width: width / gcd * step * exactUnits, height: height / gcd * step * exactUnits };
    }

    const nearby = target => [...new Set([Math.floor(target / step), Math.ceil(target / step)]
        .map(units => Math.min(maxSize, Math.max(step, units * step))))];
    let best;
    let bestAspect = Infinity;
    let bestDistance = Infinity;
    for (const w of nearby(targetW)) {
        for (const h of nearby(targetH)) {
            const aspect = Math.abs(Math.log((w * height) / (h * width)));
            const distance = Math.hypot(w - targetW, h - targetH);
            if (aspect < bestAspect || (aspect === bestAspect && distance < bestDistance)) {
                bestAspect = aspect;
                bestDistance = distance;
                best = { width: w, height: h };
            }
        }
    }
    return best;
}
