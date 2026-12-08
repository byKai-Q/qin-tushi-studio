import assert from 'node:assert/strict';
import test from 'node:test';

test('界面语言即时切换、持久化、刷新恢复及非法值回退', async () => {
    const values = new Map();
    const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
    const doc = { documentElement: { lang: 'zh-CN' }, title: '' };
    const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
    Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
    try {
        const i18n = await import('../public/js/i18n.js?initial');
        assert.equal(i18n.getLanguage(), 'zh-CN');
        assert.equal(i18n.t('生成', 'Generate'), '生成');
        assert.equal(i18n.setLanguage('en'), true);
        assert.equal(i18n.t('生成', 'Generate'), 'Generate');
        assert.equal(i18n.t('未翻译'), '未翻译');
        assert.equal(doc.documentElement.lang, 'en');
        assert.equal(doc.title, 'Qin Vision Studio');
        assert.equal(values.get(i18n.LANGUAGE_STORAGE_KEY), 'en');
        assert.deepEqual(i18n.LANGUAGES.map(item => item.id), ['zh-CN', 'en', 'ja', 'ko', 'es', 'ru', 'de', 'fr']);
        const input = '用户原文 {{0}} ${seed} <Picture 1>';
        for (const locale of ['ja', 'ko', 'es', 'ru', 'de', 'fr']) {
            assert.equal(i18n.setLanguage(locale), true);
            assert.equal(doc.documentElement.lang, locale);
            assert.notEqual(i18n.t('语言设置', 'Language settings'), 'Language settings');
            assert.notEqual(i18n.t('语言设置', 'Language settings'), '语言设置');
            assert.equal(values.get(i18n.LANGUAGE_STORAGE_KEY), locale);
            const text = i18n.t(`创建分支失败：${input}`, i18n.t.format`Failed to create branch: ${input}`);
            assert.ok(text.includes(input));
            assert.equal(text.split(input).length, 2, '插值只出现一次，且不会被二次解析');
            assert.notEqual(text, `Failed to create branch: ${input}`);
            const missing = i18n.t(`测试 ${input}`, i18n.t.format`Not in catalog: ${input}`);
            assert.equal(missing, `Not in catalog: ${input}`);
            assert.match(i18n.languageOptionsHtml(), new RegExp(`value="${locale}"[^>]*selected`));
        }
        assert.equal(i18n.setLanguage('en'), true);
        assert.equal(i18n.setLanguage('invalid'), false);
        assert.equal(i18n.getLanguage(), 'en');
        const reloaded = await import('../public/js/i18n.js?reloaded');
        assert.equal(reloaded.getLanguage(), 'en');
        assert.match(reloaded.languageOptionsHtml(), /value="en"[^>]*selected/);
        values.set(i18n.LANGUAGE_STORAGE_KEY, 'invalid');
        const invalid = await import('../public/js/i18n.js?invalid');
        assert.equal(invalid.getLanguage(), 'zh-CN');
        Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('blocked'); } });
        const blocked = await import('../public/js/i18n.js?blocked');
        assert.equal(blocked.setLanguage('en'), true);
        assert.equal(blocked.getLanguage(), 'en');
        assert.equal(blocked.setLanguage('zh-CN'), true);
        assert.equal(doc.documentElement.lang, 'zh-CN');
    } finally {
        if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
        else delete globalThis.localStorage;
        if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
        else delete globalThis.document;
    }
});

// 语言资源可能包含 HTML 标签和表单属性片段。机器翻译可以调整可读文案，
// 但不能改变事件绑定、数据属性、插值或 HTML 引号。
const interpolationTokens = text => (text.match(/\{\{\d+\}\}|\$\d+/g) || []).sort();
const htmlTags = text => text.match(/<\/?[A-Za-z][^<>]*>/g) || [];
const editableAttribute = /\b(title|aria-label|placeholder)=("[^"]*"|'[^']*')/g;
const maskVisibleAttributes = text => text.replace(editableAttribute, '$1="__TEXT__"');

test('六种语言资源保留动态插值、HTML 标签和表单属性结构', async () => {
    const locales = ['ja', 'ko', 'es', 'ru', 'de', 'fr'];
    let sourceKeys;
    for (const locale of locales) {
        const { default: catalog } = await import(`../public/js/locales/${locale}.js`);
        const keys = Object.keys(catalog).sort();
        assert.ok(keys.length > 2000, `语言资源 ${locale} 完整性不足`);
        if (sourceKeys) assert.deepEqual(keys, sourceKeys);
        else sourceKeys = keys;
        for (const key of keys) {
            const text = catalog[key];
            assert.equal(typeof text, 'string');
            assert.deepEqual(interpolationTokens(text), interpolationTokens(key), `${locale}: ${key}`);
            if (/^\s*[\w-]+\s*=\s*["']/.test(key)) {
                assert.equal(maskVisibleAttributes(text), maskVisibleAttributes(key), `${locale}: ${key}`);
            }
            assert.deepEqual(htmlTags(text).map(maskVisibleAttributes), htmlTags(key).map(maskVisibleAttributes), `${locale}: ${key}`);
        }
    }
});
