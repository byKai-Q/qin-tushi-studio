/** 采样参数接受数值与数字字符串，显式的 0 与缺省值分别处理。 */
export function normalizeSamplingValue(value, fallback) {
    const numeric = typeof value === 'string' && value.trim() ? Number(value) : value;
    return Number.isFinite(numeric) ? numeric : fallback;
}
