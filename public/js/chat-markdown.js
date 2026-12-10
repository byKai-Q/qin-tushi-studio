import markdownIt from './vendor/markdown-it-15.0.3.mjs';
import highlighter from './vendor/highlight-11.12.0.js';
import powershell from './vendor/highlight-powershell-11.12.0.js';
import { copyTextToClipboard, escapeHtml } from './canvas-utils.js';
import { t } from './i18n.js';
import { showToast } from './ui-kit.js';

highlighter.registerLanguage('powershell', powershell);
const markdown = markdownIt({ html: false, breaks: true, linkify: true });
const copyTimers = new WeakMap();

// 聊天中的任务清单只显示模型给出的状态。
markdown.core.ruler.after('inline', 'chat_task_list', ({ tokens }) => {
    tokens.forEach((token, index) => {
        if (token.type !== 'inline' || tokens[index - 2]?.type !== 'list_item_open') return;
        const first = token.children?.[0];
        const marker = first?.type === 'text' && first.content.match(/^\[([ xX])\][ \t]+/);
        if (!marker) return;
        first.content = first.content.slice(marker[0].length);
        tokens[index - 2].attrJoin('class', 'qin-md-task');
        const checkbox = new first.constructor('chat_checkbox', 'input', 0);
        checkbox.attrSet('type', 'checkbox');
        checkbox.attrSet('disabled', '');
        checkbox.attrSet('aria-label', t('任务状态', 'Task status'));
        if (marker[1] !== ' ') checkbox.attrSet('checked', '');
        token.children.unshift(checkbox);
    });
});

markdown.renderer.rules.table_open = () =>
    `<div class="qin-md-table-wrap" tabindex="0" role="region" aria-label="${escapeHtml(t('表格', 'Table'))}"><table>\n`;
markdown.renderer.rules.table_close = () => '</table></div>\n';

function renderCodeBlock(token) {
    const label = markdown.utils.unescapeAll(token.info).trim().split(/\s+/, 1)[0];
    const language = label.toLowerCase();
    const source = token.content;
    const content = language && highlighter.getLanguage(language)
        ? highlighter.highlight(source, { language, ignoreIllegals: true }).value
        : escapeHtml(source);
    return `<div class="qin-md-code">
<div class="qin-md-code-head"><span class="qin-md-code-label">${escapeHtml(label || t('纯文本', 'Plain text'))}</span>
<button type="button" data-md-copy aria-live="polite"${source ? '' : ' disabled'}>${t('复制', 'Copy')}</button></div>
<pre tabindex="0"><code>${content}</code></pre>
</div>\n`;
}

markdown.renderer.rules.fence = (tokens, index) => renderCodeBlock(tokens[index]);
markdown.renderer.rules.code_block = markdown.renderer.rules.fence;

markdown.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
    const token = tokens[index];
    token.attrSet('target', '_blank');
    token.attrSet('rel', 'noopener noreferrer');
    return renderer.renderToken(tokens, index, options);
};

const renderImage = markdown.renderer.rules.image;
markdown.renderer.rules.image = (tokens, index, ...args) => {
    tokens[index].attrSet('loading', 'lazy');
    tokens[index].attrSet('referrerpolicy', 'no-referrer');
    return renderImage(tokens, index, ...args);
};

// 分镜对白只对普通文字着色，代码、链接属性和媒体卡片保留各自的格式。
const renderText = markdown.renderer.rules.text;
markdown.renderer.rules.text = (tokens, index, options, env, renderer) => {
    const text = renderText(tokens, index, options, env, renderer);
    return env.narrative
        ? text.replace(/(“[^”\n]+”|「[^」\n]+」|&quot;(?:(?!&quot;)[^\n])+?&quot;)/g, '<span class="qin-rp-quote">$1</span>')
        : text;
};
markdown.renderer.rules.em_open = (tokens, index, options, env, renderer) => {
    if (env.narrative) tokens[index].attrJoin('class', 'qin-rp-italic');
    return renderer.renderToken(tokens, index, options);
};

export function renderChatMarkdown(text, { narrative = false } = {}) {
    return markdown.render(String(text ?? ''), { narrative });
}

async function copyCodeBlock(event) {
    const button = event.target.closest?.('[data-md-copy]');
    const code = button?.closest('.qin-md-code')?.querySelector('pre > code');
    if (!code) return;
    const copied = await copyTextToClipboard(code.textContent);
    if (!copied) return showToast(t('复制失败', 'Copy failed'), 'warn');
    if (!button.isConnected) return showToast(t('已复制', 'Copied'), 'success');
    clearTimeout(copyTimers.get(button));
    button.textContent = t('已复制', 'Copied');
    copyTimers.set(button, setTimeout(() => {
        button.textContent = t('复制', 'Copy');
        copyTimers.delete(button);
    }, 1800));
}

export function bindChatMarkdownCopy(root) {
    root?.addEventListener('click', copyCodeBlock);
}

export function preserveChatMarkdownScroll(root, update) {
    const selector = '.qin-md-table-wrap, .qin-md-code pre';
    const positions = Array.from(root.querySelectorAll(selector), block => block.scrollLeft);
    update();
    if (positions.some(Boolean)) {
        root.querySelectorAll(selector).forEach((block, index) => {
            if (positions[index]) block.scrollLeft = positions[index];
        });
    }
}
