import { checkStudioTrust } from './trust-notice.js';
const API_PATH = '/api/studio/tela';
const privacyByWorkspace = new Map();

export function telaPrivacyEnabled(workspaceId) {
    return privacyByWorkspace.get(workspaceId) === true;
}

export async function requestTela(path, { workspaceId, payload, body, headers, ...options } = {}) {
    // 开启隐私模式的请求尚在传输时，后续队列任务也应按内存模式提交。
    if (workspaceId && path === '/privacy' && payload?.enabled === true) privacyByWorkspace.set(workspaceId, true);
    const response = await fetch(`${API_PATH}${path}`, {
        credentials: 'same-origin', cache: 'no-store', ...options,
        body: payload === undefined ? body : JSON.stringify(payload),
        headers: {
            ...(workspaceId ? { 'X-Studio-Workspace': workspaceId } : {}),
            ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }),
            ...headers,
        },
    });
    const data = await response.json().catch(() => null);
    options.signal?.throwIfAborted();
    if (!response.ok) throw checkStudioTrust(response, Object.assign(new Error(data?.error || `Tela 请求失败（${response.status}）`), { status: response.status }));
    if (!data || typeof data !== 'object') throw new Error('工作室未返回 Tela 接口数据，请检查后台是否已加载 Tela。');
    if (workspaceId && typeof data.privacy?.enabled === 'boolean') privacyByWorkspace.set(workspaceId, data.privacy.enabled);
    return data;
}

export function telaWorkspaceMediaPath(value, workspaceId) {
    if (!value || !workspaceId) return '';
    try {
        const url = new URL(value, location.origin);
        if (url.origin !== location.origin || url.username || url.password) return '';
        const parts = url.pathname.split('/').slice(1).map(decodeURIComponent);
        const file = parts.at(-1);
        if (parts[0] !== 'media' || !file || /[/\\\x00-\x1f\x7f]/.test(file) || file === '.' || file === '..') return '';
        if (parts.length === 2 || (parts.length === 3 && parts[1] === workspaceId)) return url.pathname;
    } catch { /* 非同源素材由调用方提示。 */ }
    return '';
}

export async function uploadTelaAsset(file, name, { workspaceId, signal, ephemeral = false } = {}) {
    const query = new URLSearchParams({ name });
    if (ephemeral) query.set('ephemeral', '1');
    const asset = await requestTela(`/assets?${query}`, { method: 'POST', body: file, workspaceId, signal });
    if (!/^[a-f0-9-]{36}\.[a-z0-9]+$/.test(asset.id || '')) throw new Error('Tela 素材上传未返回有效 ID。');
    return asset;
}

export function waitForTelaPoll(ms, signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        function onAbort() {
            clearTimeout(timer);
            reject(signal.reason);
        }
        signal.addEventListener('abort', onAbort, { once: true });
    });
}
