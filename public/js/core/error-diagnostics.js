/** 保留可排错的响应文本，遮住凭据和内嵌媒体，避免大日志撑大会话文件。 */
export function redactDiagnostic(value, secrets = []) {
    let text = String(value ?? '');
    for (const secret of secrets) {
        if (typeof secret !== 'string' || !secret.trim()) continue;
        text = text.replaceAll(secret, '[已隐藏]');
    }
    text = text
        .replace(/\b(Bearer|Basic)\s+[\w.+/=~-]+/gi, '$1 [已隐藏]')
        .replace(/(\/\/)[^\s/@]+:[^\s/@]+@/g, '$1[已隐藏]@')
        .replace(/(["']?(?:authorization|proxy-authorization|api[_-]?key|x-api-key|x-goog-api-key|access[_-]?token|refresh[_-]?token|token|password|client[_-]?secret)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&}\]]+)/gi, '$1[已隐藏]')
        .replace(/([?&](?:key|sig|signature|x-amz-signature|x-goog-signature)=)[^\s&"'#]+/gi, '$1[已隐藏]')
        .replace(/\bsk-[A-Za-z0-9_-]{10,}/g, '[已隐藏]')
        .replace(/data:[^\s,;]+(?:;[^\s,]+)*;base64,[A-Za-z0-9+/=]+/gi, '[内嵌媒体已省略]');
    const limit = 16_384;
    return text.length > limit ? text.slice(0, limit) + '\n…（日志已截断）' : text;
}
