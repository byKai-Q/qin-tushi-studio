export const LLM_PROTOCOLS = ['openai_compat', 'anthropic', 'gemini'];

const defaultUrls = {
    openai_compat: 'https://api.openai.com/v1',
    anthropic: 'https://api.anthropic.com',
    gemini: 'https://generativelanguage.googleapis.com',
};

export function withLlmProtocol(profile, provider) {
    if (!LLM_PROTOCOLS.includes(provider) || profile.provider === provider) return profile;
    // 空地址沿用档案原协议的默认域名，确保切换调用协议时凭据仍发给同一个服务。
    const originalProvider = LLM_PROTOCOLS.includes(profile.provider) ? profile.provider : 'openai_compat';
    return { ...profile, provider, baseUrl: String(profile.baseUrl || '').trim() || defaultUrls[originalProvider] };
}
