import ja from './locales/ja.js';
import ko from './locales/ko.js';
import es from './locales/es.js';
import ru from './locales/ru.js';
import de from './locales/de.js';
import fr from './locales/fr.js';

/** 界面语言偏好在当前浏览器保存，登录前后均可使用。 */
export const LANGUAGE_STORAGE_KEY = 'qin_studio_language';
export const LANGUAGES = Object.freeze([
    Object.freeze({ id: 'zh-CN', label: '简体中文' }),
    Object.freeze({ id: 'en', label: 'English' }),
    Object.freeze({ id: 'ja', label: '日本語' }),
    Object.freeze({ id: 'ko', label: '한국어' }),
    Object.freeze({ id: 'es', label: 'Español' }),
    Object.freeze({ id: 'ru', label: 'Русский' }),
    Object.freeze({ id: 'de', label: 'Deutsch' }),
    Object.freeze({ id: 'fr', label: 'Français' }),
]);

const catalogs = { ja, ko, es, ru, de, fr };
const templateMarker = Symbol('i18nTemplate');

let language = 'zh-CN';
try {
    const saved = globalThis.localStorage?.getItem(LANGUAGE_STORAGE_KEY);
    if (LANGUAGES.some(item => item.id === saved)) language = saved;
} catch {
    // 隐私模式下仍然允许在当前页面切换语言。
}

export function getLanguage() {
    return language;
}

export function setLanguage(value) {
    if (!LANGUAGES.some(item => item.id === value)) return false;
    language = value;
    try {
        globalThis.localStorage?.setItem(LANGUAGE_STORAGE_KEY, language);
    } catch {
        // 本地存储不可用时保留本次会话的语言。
    }
    applyDocumentLanguage();
    return true;
}

export function t(chinese, english = chinese) {
    if (language === 'zh-CN') return chinese;
    const catalog = catalogs[language];
    if (english?.[templateMarker]) {
        const { key, fallback, values } = english;
        const translated = catalog && Object.hasOwn(catalog, key) ? catalog[key] : null;
        if (typeof translated !== 'string') return fallback;
        const seen = new Set();
        let valid = true;
        const rendered = translated.replace(/\{\{(\d+)\}\}/g, (token, index) => {
            const i = Number(index);
            if (i >= values.length || seen.has(i)) {
                valid = false;
                return token;
            }
            seen.add(i);
            return values[i];
        });
        return valid && seen.size === values.length ? rendered : fallback;
    }
    return typeof english === 'string' && catalog && Object.hasOwn(catalog, english) ? catalog[english] : english;
}

/** 标记英文动态文案，使语言资源可调整语序，同时保留调用方的实际插值。 */
t.format = (strings, ...substitutions) => {
    const values = substitutions.map(value => `${value}`);
    let key = '';
    let fallback = '';
    for (let i = 0; i < strings.length; i++) {
        key += strings[i];
        fallback += strings[i];
        if (i < values.length) {
            key += `{{${i}}}`;
            fallback += values[i];
        }
    }
    return { [templateMarker]: true, key, fallback, values };
};

export function applyDocumentLanguage() {
    if (typeof document === 'undefined') return;
    document.documentElement.lang = language;
    document.title = t('Qin 图视工作室', 'Qin Vision Studio');
}

export function languageOptionsHtml() {
    return LANGUAGES.map(item => `<option value="${item.id}" lang="${item.id}" ${item.id === language ? 'selected' : ''}>${item.label}</option>`).join('');
}
