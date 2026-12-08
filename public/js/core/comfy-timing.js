function intervalMs(start, end) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0;
    return Math.max(1, Math.round(end - start));
}

/** ComfyUI history 的服务端执行时间优先，排队及下载均不计入。 */
export function extractExecutionDurationMs(historyEntry, fallbackStartMs = null, fallbackEndMs = null) {
    const messages = historyEntry?.status?.messages;
    let start = null;
    let end = null;
    for (const item of Array.isArray(messages) ? messages : []) {
        if (!Array.isArray(item) || item.length < 2) continue;
        const [type, payload] = item;
        const timestamp = Number(payload?.timestamp);
        if (!Number.isFinite(timestamp) || timestamp <= 0) continue;
        if (type === 'execution_start' && start === null) start = timestamp;
        else if (['execution_success', 'execution_error', 'execution_interrupted'].includes(type)) end = timestamp;
    }
    return intervalMs(start, end) || intervalMs(fallbackStartMs, fallbackEndMs);
}

/** 浏览器直连和服务端代理共用的生成计时。缺少 history 时间戳时记录实际观测值。 */
export function createComfyExecutionTiming() {
    const observed = new Map();
    let submittedAt = null;
    return {
        markSubmitted() {
            submittedAt = performance.now();
        },
        observe(message) {
            const promptId = message?.data?.prompt_id;
            if (!promptId) return;
            if (message.type === 'execution_start') {
                if (!observed.has(promptId)) observed.set(promptId, { start: performance.now(), end: null });
            } else if (message.type === 'execution_success' || (message.type === 'executing' && message.data.node === null)) {
                const span = observed.get(promptId);
                if (span && span.end === null) span.end = performance.now();
            }
        },
        finish(historyEntry, promptId) {
            const historyDurationMs = extractExecutionDurationMs(historyEntry);
            if (historyDurationMs > 0) return { durationMs: historyDurationMs, durationSource: 'comfy-history' };
            const span = observed.get(promptId);
            const observedDurationMs = intervalMs(span?.start, span?.end);
            if (observedDurationMs > 0) return { durationMs: observedDurationMs, durationSource: 'comfy-observed' };
            return { durationMs: intervalMs(submittedAt, performance.now()), durationSource: 'end-to-end' };
        },
    };
}
