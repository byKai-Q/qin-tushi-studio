import test from 'node:test';
import assert from 'node:assert/strict';
import { renderChatMarkdown } from '../public/js/chat-markdown.js';

test('聊天 Markdown 生成带对齐方式的表格、删除线和只读任务清单', () => {
    const html = renderChatMarkdown([
        '| Name | Status |',
        '| --- | ---: |',
        '| `a\\|b` | ~~done~~ |',
        '',
        '- [x] Finished',
        '- [ ] Pending',
        '',
        'https://example.com/',
    ].join('\n'));
    assert.match(html, /class="qin-md-table-wrap"[^>]*><table>/);
    assert.match(html, /<th style="text-align:right">Status<\/th>/);
    assert.match(html, /<td><code>a\|b<\/code><\/td>/);
    assert.match(html, /<s>done<\/s>/);
    assert.match(html, /<input[^>]*disabled[^>]*checked[^>]*>Finished/);
    assert.match(html, /<input(?=[^>]*disabled)(?![^>]*checked)[^>]*>Pending/);
    assert.match(html, /<a href="https:\/\/example.com\/"[^>]*rel="noopener noreferrer"/);
});

test('流式围栏在闭合前就渲染代码和高亮，未知语言照原文显示', () => {
    const partial = ['```js', 'const value = "<image>";'].join('\n');
    const html = renderChatMarkdown(partial);
    assert.match(html, /qin-md-code-label">js<\/span>/);
    assert.match(html, /<button[^>]*data-md-copy[^>]*>复制<\/button>/);
    assert.match(html, /hljs-keyword">const<\/span>/);
    assert.match(html, /&lt;image&gt;/);
    assert.match(renderChatMarkdown(partial + '\n```\n\nDone'), /<\/pre>\s*<\/div>\s*<p>Done<\/p>/);
    assert.match(renderChatMarkdown('```unknown\n<raw>\n```'), /<code>&lt;raw&gt;\n<\/code>/);
    assert.match(renderChatMarkdown('    indented code'), /<code>indented code\n<\/code>/);
    assert.match(renderChatMarkdown('```powershell\nGet-ChildItem\n```'), /hljs-built_in">Get-ChildItem<\/span>/);
});

test('纯文字对白保留染色，代码和原始 HTML 按文字处理', () => {
    const html = renderChatMarkdown([
        '“你好 & 再见” *低语*',
        '`“示例”`',
        '',
        '<img src=x onerror="bad()">',
        '[链接](javascript:alert%281%29)',
    ].join('\n'), { narrative: true });
    assert.match(html, /<span class="qin-rp-quote">“你好 &amp; 再见”<\/span>/);
    assert.match(html, /<em class="qin-rp-italic">低语<\/em><br>/);
    assert.match(html, /<code>“示例”<\/code>/);
    assert.match(html, /&lt;img src=x onerror=/);
    assert.doesNotMatch(html, /<img|href="javascript:/);
});
