// 所有生成引擎使用毫秒数记录耗时；0 表示历史或未获得可靠的计时。
export function normalizeGenerationDurationMs(value) {
    const milliseconds = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
    return Number.isFinite(milliseconds) && milliseconds > 0 && milliseconds <= Number.MAX_SAFE_INTEGER
        ? Math.max(1, Math.round(milliseconds)) : 0;
}

export function normalizeDurationSource(value) {
    return typeof value === 'string' && /^[a-z0-9-]{1,64}$/.test(value) ? value : '';
}
