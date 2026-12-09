import { getLanguage, t } from '../i18n.js';

const isTokenCount = value => Number.isFinite(value) && value >= 0;

function formatTokens(value) {
    if (value < 1000) return value.toLocaleString(getLanguage());
    return `${(value / 1000).toLocaleString(getLanguage(), { maximumFractionDigits: 1 })}k`;
}

export function formatPromptCacheUsage(usage, { showInput = false } = {}) {
    const { inputTokens, cacheReadTokens, cacheWriteTokens, partial, inputSteps, readSteps, totalSteps } = usage || {};
    const hasRead = isTokenCount(cacheReadTokens);
    const hasWrite = isTokenCount(cacheWriteTokens);
    const parts = [];
    // 部分步骤缺少缓存计数时，分母仍包括所有已知的输入。旧会话也按此口径显示。
    const confirmedRead = partial ? usage.cacheRateReadTokens : cacheReadTokens;
    if (hasRead && inputTokens > 0 && isTokenCount(confirmedRead)) {
        const rate = (confirmedRead / inputTokens).toLocaleString(getLanguage(), { style: 'percent', maximumFractionDigits: 2 });
        if (!partial) parts.push(t(`缓存命中 ${rate}`, t.format`Cache hit ${rate}`));
        else if (inputSteps === totalSteps && totalSteps) parts.push(t(`已确认命中 ${rate}`, t.format`Confirmed cache hit ${rate}`));
        else parts.push(t(`已报输入中确认命中 ${rate}`, t.format`Confirmed hit on reported input ${rate}`));
    } else if (!hasRead && !hasWrite) {
        parts.push(t('缓存数据未上报', 'Cache usage not reported'));
    }
    if (hasRead) parts.push(t(`读 ${formatTokens(cacheReadTokens)}`, t.format`Read ${formatTokens(cacheReadTokens)}`));
    if (hasWrite) parts.push(t(`写 ${formatTokens(cacheWriteTokens)}`, t.format`Write ${formatTokens(cacheWriteTokens)}`));
    if ((showInput || partial || !hasRead) && isTokenCount(inputTokens)) parts.push(t(`输入 ${formatTokens(inputTokens)}`, t.format`Input ${formatTokens(inputTokens)}`));
    if (partial) parts.push(totalSteps ? t(`${readSteps}/${totalSteps} 步上报缓存读数`, t.format`${readSteps}/${totalSteps} steps reported cache reads`) : t('部分步骤上报', 'Some steps reported'));
    return parts.join(' · ');
}
