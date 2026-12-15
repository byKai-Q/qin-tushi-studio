// 仅工作室自己的响应头或流事件可以触发授信提示。上游正文、图片 URL 和普通 403 不参与。
let onBlocked;

export function setTrustNoticeHandler(handler) {
    onBlocked = handler;
}

export function notifyBlockedOrigin(origin) {
    if (typeof origin !== 'string' || !/^https?:\/\//.test(origin)) return '';
    try {
        if (new URL(origin).origin !== origin) return '';
    } catch { return ''; }
    onBlocked?.(origin);
    return origin;
}

export function checkStudioTrust(response, error) {
    const origin = notifyBlockedOrigin(response.headers?.get?.('X-Studio-Blocked-Origin'));
    if (error && origin) error.blockedOrigin = origin;
    return error;
}
