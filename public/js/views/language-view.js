import { icon } from '../icons.js';
import { getLanguage, languageOptionsHtml, setLanguage, t } from '../i18n.js';
import { store } from '../state.js';

export function renderLanguageView(root) {
    root.innerHTML = `
        <div class="qin-stack-layout">
            <section class="qin-panel">
                <div class="qin-panel-head">
                    <h2>${t('语言设置', 'Language settings')}</h2>
                </div>
                <div class="qin-box">
                    <div class="qin-field-bar">
                        <label for="qin_language_select">${icon('globe', 16)} ${t('界面语言', 'Display language')}</label>
                    </div>
                    <select class="qin-select" id="qin_language_select" style="max-width:320px">${languageOptionsHtml()}</select>
                    <p class="qin-meta-dim" style="margin-top:8px">${t('语言即时生效，当前浏览器会记住你的选择。', 'Changes take effect immediately and are remembered in this browser.')}</p>
                </div>
            </section>
        </div>`;
    const select = root.querySelector('#qin_language_select');
    select.addEventListener('change', () => {
        if (select.value === getLanguage() || !setLanguage(select.value)) return;
        store.emit('language');
        requestAnimationFrame(() => root.querySelector('#qin_language_select')?.focus({ preventScroll: true }));
    });
}
