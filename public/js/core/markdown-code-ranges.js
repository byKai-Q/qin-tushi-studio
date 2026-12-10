import markdownIt from '../vendor/markdown-it-15.0.3.mjs';

const parser = markdownIt({ html: false });
// 块 token 提供行号。包装当前固定版本的反引号规则，补上行内代码的源码列号。
const backticks = parser.inline.ruler.__rules__.find(rule => rule.name === 'backticks').fn;
parser.inline.ruler.at('backticks', (state, silent) => {
    const start = state.pos;
    const count = state.tokens.length;
    const handled = backticks(state, silent);
    const token = state.tokens.at(-1);
    if (!silent && state.tokens.length > count && token.type === 'code_inline') {
        token.meta = { start, end: state.pos };
    }
    return handled;
});

function sourceLine(text, start, inTable) {
    // GFM 表格解析会去掉字面竖线前的反斜线，记录它们以还原原列号。
    const removed = inTable ? [...text.matchAll(/\\(?=\|)/g)].map(match => match.index) : [];
    return {
        text: removed.length ? text.replace(/\\(?=\|)/g, '') : text,
        offset(column) {
            for (const slash of removed) {
                if (slash > column) break;
                column++;
            }
            return start + column;
        },
    };
}

export function maskMarkdownCode(text) {
    if (!/[`~]|(?:^|[\r\n])[ \t>]/.test(text)) return text;
    const starts = [0, ...Array.from(text.matchAll(/\r\n?|\n/g), match => match.index + match[0].length)];
    const lines = text.replace(/\0/g, '\uFFFD').split(/\r\n?|\n/);
    const ranges = [];
    let tableRow;
    let tableColumn = 0;
    for (const token of parser.parse(text, {})) {
        if (token.type === 'fence' || token.type === 'code_block') {
            const start = starts[token.map?.[0]];
            if (start !== undefined) ranges.push([start, starts[token.map[1]] ?? text.length]);
            continue;
        }
        if (token.type === 'tr_open') {
            tableRow = token.map?.[0];
            tableColumn = 0;
        }
        if (token.type === 'tr_close') tableRow = undefined;
        if (token.type !== 'inline') continue;

        const inlineCodes = token.children.filter(child => child.type === 'code_inline' && child.meta);
        const firstLine = token.map?.[0] ?? tableRow;
        const inTable = !token.map && tableRow !== undefined;
        if (firstLine === undefined || (!inlineCodes.length && !inTable)) continue;
        const segments = [];
        let inlineStart = 0;
        token.content.split('\n').forEach((part, index) => {
            const lineNumber = firstLine + index;
            const partStart = inlineStart;
            inlineStart += part.length + 1;
            if (lines[lineNumber] === undefined) return;
            const line = sourceLine(lines[lineNumber], starts[lineNumber], inTable);
            const content = part.trimStart();
            const column = line.text.indexOf(content, inTable ? tableColumn : 0);
            if (column >= 0) {
                segments.push({ start: partStart, end: partStart + part.length, line, column: column - (part.length - content.length) });
                if (inTable) tableColumn = column + content.length;
            }
        });
        function offset(position) {
            const segment = segments.find(item => position >= item.start && position <= item.end);
            return segment?.line.offset(segment.column + position - segment.start);
        }
        for (const code of inlineCodes) {
            const start = offset(code.meta.start);
            const end = offset(code.meta.end);
            if (start !== undefined && end !== undefined) ranges.push([start, end]);
        }
    }

    if (!ranges.length) return text;
    // 保留换行和 UTF-16 长度，标签正则的偏移仍可用于原文、播放器和历史卡槽。
    let cursor = 0;
    let masked = '';
    for (const [start, end] of ranges) {
        masked += text.slice(cursor, start) + text.slice(start, end).replace(/[^\r\n]/g, '\0');
        cursor = end;
    }
    return masked + text.slice(cursor);
}
