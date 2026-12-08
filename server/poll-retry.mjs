/**
 * 云端异步任务轮询的容错。
 *
 * 云端任务已经提交成功后，轮询只是"问一下做完没有"。网络抖一下、中转站偶尔返回 429 或 5xx，
 * 都不代表任务失败，直接报错会白白丢掉一个仍在云端运行的任务。
 *
 * 规则：
 * - 网络错误、请求超时、HTTP 408 / 425 / 429 / 5xx：退避后重试；
 * - 连续失败达到 POLL_MAX_CONSECUTIVE_FAILURES 次才报错，任何一次成功都会清零；
 * - 429 等响应带 Retry-After 时按它等待（设上限，避免被要求等很久而卡住）；
 * - 400 / 401 / 403 / 404 等明确的失败，以及用户手动取消，立刻报错，不重试；
 * - 只用于"查询"类请求。提交任务不是幂等的，绝不在这里重试。
 */

export const POLL_MAX_CONSECUTIVE_FAILURES = 5;
const BASE_DELAY_MS = 2_000;
const MAX_DELAY_MS = 30_000;
const RETRY_AFTER_MIN_MS = 1_000;
const RETRY_AFTER_CAP_MS = 60_000;

const RETRYABLE_STATUS = new Set([408, 425, 429]);
// 501、505 表示服务端永久不支持，重试没有意义。
const PERMANENT_5XX = new Set([501, 505]);
const NETWORK_CODES = new Set([
    'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH',
    'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);

/** 解析 Retry-After：整数秒，或 HTTP 日期。无法解析时返回 undefined。 */
export function parseRetryAfter(value, now = Date.now()) {
    if (value == null) return undefined;
    const text = String(value).trim();
    if (!text) return undefined;
    if (/^\d+(?:\.\d+)?$/.test(text)) return Math.round(Number(text) * 1000);
    // HTTP 日期（如 "Wed, 21 Oct 2026 07:28:00 GMT"）一定含字母；纯符号或数字串不当作日期，避免 "-5" 被误解析。
    if (!/[A-Za-z]/.test(text)) return undefined;
    const at = Date.parse(text);
    return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** 这个错误是否属于"稍后再问一次就可能好"的暂时性故障。 */
export function isRetryablePollError(error) {
    const status = error?.httpStatus;
    if (Number.isInteger(status)) return RETRYABLE_STATUS.has(status) || (status >= 500 && !PERMANENT_5XX.has(status));
    if (error?.name === 'TimeoutError' || error?.cause?.name === 'TimeoutError') return true;
    // outbound-policy 把连接层失败统一包装成「无法连接…」。
    if (/^无法连接/.test(String(error?.message || ''))) return true;
    const code = error?.code || error?.cause?.code || error?.cause?.errors?.[0]?.code;
    if (NETWORK_CODES.has(code)) return true;
    return error instanceof TypeError && /fetch failed|terminated/i.test(error.message);
}

/** 第 failures 次连续失败后的等待时长。带 Retry-After 时遵守它，否则指数退避并加抖动。 */
export function pollBackoffMs(failures, retryAfterMs, { random = Math.random } = {}) {
    if (Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
        return Math.min(RETRY_AFTER_CAP_MS, Math.max(RETRY_AFTER_MIN_MS, retryAfterMs));
    }
    const exponential = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.max(0, failures - 1));
    return Math.round(exponential * (0.8 + 0.4 * random()));
}

function abortableSleep(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason ?? Object.assign(new Error('已手动中止'), { name: 'AbortError' }));
        const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
        const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? Object.assign(new Error('已手动中止'), { name: 'AbortError' })); };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/**
 * 返回 run(request)：执行一次查询请求，遇到暂时性故障时退避重试，直到成功或连续失败次数用尽。
 * signal 被中止时立即停止（既不重试，也不吞掉中止错误）。
 */
export function createPollRetry({
    signal, sleep = abortableSleep, maxFailures = POLL_MAX_CONSECUTIVE_FAILURES, onRetry, random = Math.random,
} = {}) {
    return async function run(request) {
        let failures = 0;
        for (;;) {
            try {
                return await request();
            } catch (error) {
                if (signal?.aborted || !isRetryablePollError(error)) throw error;
                failures += 1;
                if (failures >= maxFailures) {
                    throw Object.assign(
                        new Error(`${error.message}\n（查询已连续失败 ${failures} 次，已停止重试；云端任务可能仍在运行，可稍后凭任务 ID 继续取回）`, { cause: error }),
                        { pollRetryExhausted: true, httpStatus: error.httpStatus },
                    );
                }
                const delayMs = pollBackoffMs(failures, error.retryAfterMs, { random });
                onRetry?.({ failures, maxFailures, delayMs, error });
                await sleep(delayMs, signal);
            }
        }
    };
}

/** 给用户看的重试提示，例如「云端暂时无响应（HTTP 429），3 秒后重试（第 1/5 次）」。 */
export function describePollRetry({ failures, maxFailures, delayMs, error }) {
    const reason = Number.isInteger(error?.httpStatus) ? `HTTP ${error.httpStatus}` : '网络异常';
    return `云端暂时无响应（${reason}），${Math.max(1, Math.round(delayMs / 1000))} 秒后重试（第 ${failures}/${maxFailures - 1} 次）`;
}
