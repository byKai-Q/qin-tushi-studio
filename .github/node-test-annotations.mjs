// node --test 的附加报告器：把失败的测试写成 GitHub Actions 的 ::error 注解。
// 注解会显示在 PR / 提交的检查页上，不用点开完整日志就能看到是哪条测试、为什么挂。
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const escapeData = value => String(value).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
const escapeProperty = value => escapeData(value).replaceAll(':', '%3A').replaceAll(',', '%2C');

function describe(error) {
    const cause = error?.cause ?? error;
    const text = cause?.stack || cause?.message || String(cause);
    return text.split('\n').slice(0, 25).join('\n').slice(0, 3500);
}

export default async function* githubAnnotations(source) {
    for await (const event of source) {
        if (event.type !== 'test:fail') continue;
        const { name, file, line, details } = event.data;
        // 父级只是因为子测试失败而失败，子测试自己会单独报一次
        if (details?.error?.failureType === 'subtestsFailed') continue;
        let location = '';
        if (file) {
            const absolute = file.startsWith('file:') ? fileURLToPath(file) : file;
            location = `file=${escapeProperty(path.relative(process.cwd(), absolute).replaceAll('\\', '/'))}${line ? `,line=${line}` : ''},`;
        }
        yield `::error ${location}title=${escapeProperty(`${process.platform} / Node ${process.versions.node}: ${name}`)}::${escapeData(describe(details?.error))}\n`;
    }
}
