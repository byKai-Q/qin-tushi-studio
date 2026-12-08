/**
 * 从前端 t()/tr() 中收集离线语言资源键。
 * node scripts/i18n-keys.mjs --output <path> [--migrate-templates]
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const sourceRoot = path.join(projectRoot, 'public', 'js');
const migrate = process.argv.includes('--migrate-templates');
const outputIndex = process.argv.indexOf('--output');
const output = outputIndex >= 0 ? process.argv[outputIndex + 1] : undefined;
const keys = new Set();

function walk(node, visit) {
    if (!node || typeof node.type !== 'string') return;
    visit(node);
    for (const value of Object.values(node)) {
        if (Array.isArray(value)) {
            for (const item of value) walk(item, visit);
        } else if (value && typeof value === 'object') {
            walk(value, visit);
        }
    }
}

function addKey(value) {
    if (typeof value === 'string' && /[a-z]/i.test(value)) keys.add(value);
}

function templateKey(node) {
    return node.quasis.map((part, i) => `${part.value.cooked ?? part.value.raw}${i < node.expressions.length ? `{{${i}}}` : ''}`).join('');
}

function collectMessage(node, alias = '', edits = null) {
    if (!node) return;
    if (node.type === 'Literal') addKey(node.value);
    else if (node.type === 'TemplateLiteral') {
        addKey(templateKey(node));
        if (migrate && edits && alias && node.expressions.length) edits.push({ start: node.start, text: `${alias}.format` });
    } else if (node.type === 'TaggedTemplateExpression' && node.tag.type === 'MemberExpression' && node.tag.property.name === 'format') {
        addKey(templateKey(node.quasi));
    } else if (node.type === 'ConditionalExpression') {
        collectMessage(node.consequent, alias, edits);
        collectMessage(node.alternate, alias, edits);
    } else if (node.type === 'LogicalExpression') {
        collectMessage(node.left);
        collectMessage(node.right, alias, edits);
    }
}

function collectDisplayMap(node) {
    if (!node) return;
    if (node.type === 'ObjectExpression') {
        for (const property of node.properties) collectDisplayMap(property.value);
    } else if (node.type === 'ArrayExpression') {
        for (const element of node.elements) collectDisplayMap(element);
    } else if (node.type === 'NewExpression' && node.callee.name === 'Map') {
        for (const pair of node.arguments[0]?.elements || []) collectDisplayMap(pair?.elements?.[1]);
    } else if (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression') {
        collectMessage(node.body);
    } else if (node.type === 'Literal' && typeof node.value === 'string' && !/\p{Script=Han}/u.test(node.value)) {
        addKey(node.value);
    } else if (node.type === 'TemplateLiteral') collectMessage(node);
}

async function scan(filePath) {
    const source = await fs.readFile(filePath, 'utf8');
    const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
    const aliases = new Set(filePath.endsWith(`${path.sep}i18n.js`) ? ['t'] : []);
    for (const node of ast.body) {
        if (node.type !== 'ImportDeclaration' || !String(node.source.value).endsWith('/i18n.js')) continue;
        for (const specifier of node.specifiers) {
            if (specifier.imported?.name === 't') aliases.add(specifier.local.name);
        }
    }
    const edits = [];
    walk(ast, node => {
        if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && aliases.has(node.callee.name)) {
            const [chinese, english] = node.arguments;
            // 中文回退值保持原样，英文参数作为翻译 key。
            if (chinese && english) collectMessage(english, node.callee.name, edits);
        }
        if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && (node.id.name.endsWith('_EN') || ['QUEUE_TITLE_LABELS', 'shotLabels', 'names'].includes(node.id.name) && filePath.endsWith(`${path.sep}queue-engine.js`) || node.id.name === 'enTable' && filePath.endsWith(`${path.sep}director-workflows.js`))) {
            collectDisplayMap(node.init);
        }
        if (node.type === 'VariableDeclarator' && node.id.name === 'english' && filePath.endsWith(`${path.sep}theme-engine.js`) && node.init?.type === 'MemberExpression') collectDisplayMap(node.init.object);
        if (node.type === 'Property' && node.key.name === 'name' && filePath.endsWith(`${path.sep}theme-engine.js`) && node.value.type === 'Literal') addKey(/\(([^()]*)\)$/.exec(node.value.value)?.[1]);
        if (node.type === 'Property' && ['labelEn', 'en'].includes(node.key.name ?? node.key.value)) collectMessage(node.value);
    });
    if (edits.length) {
        let updated = source;
        for (const edit of edits.sort((a, b) => b.start - a.start)) updated = `${updated.slice(0, edit.start)}${edit.text}${updated.slice(edit.start)}`;
        await fs.writeFile(filePath, updated, 'utf8');
    }
}

async function scanFolder(folder) {
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name !== 'locales') await scanFolder(path.join(folder, entry.name));
        else if (entry.isFile() && entry.name.endsWith('.js')) await scan(path.join(folder, entry.name));
    }
}

await scanFolder(sourceRoot);
const json = `${JSON.stringify([...keys].sort(), null, 2)}\n`;
if (output) await fs.writeFile(path.resolve(output), json, 'utf8');
else process.stdout.write(json);
if (output) console.error(`${keys.size} keys written to ${output}`);
