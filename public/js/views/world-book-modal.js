import { t as tr } from '../i18n.js';
/**
 * 世界书（Lorebook）管理弹窗：列表 / 新建 / 导入导出 / 条目编辑 / 角色启用 / 全局启用 / 触发测试。
 * 世界书按账号隔离保存；条目在聊天里按关键词触发，注入规则见 core/world-info.js。
 */
import { store } from '../state.js';
import { studioApi } from '../api.js';
import { escapeHtml, downloadTextFile } from '../canvas-utils.js';
import { icon } from '../icons.js';
import { showToast } from '../ui-kit.js';
import { dismissElement } from '../motion.js';
import {
    WORLD_INFO_POSITIONS, activateWorldInfo, normalizeWorldBook, resolveActiveWorldBooks,
} from '../core/world-info.js';

const clone = value => JSON.parse(JSON.stringify(value));
const blankBook = () => ({ ...normalizeWorldBook({ name: '新世界书', entries: [] }), id: '' });
const blankEntry = book => {
    const uid = book.entries.reduce((max, entry) => Math.max(max, Number(entry.uid) || 0), -1) + 1;
    return normalizeWorldBook({ entries: [{ uid, id: `e${uid}`, enabled: true }] }).entries[0];
};
const splitList = value => String(value || '').replace(/，/g, ',').split(',').map(item => item.trim()).filter(Boolean);
const options = (items, current) => items.map(([value, label]) => `<option value="${escapeHtml(value)}" ${String(value) === String(current) ? 'selected' : ''}>${escapeHtml(label)}</option>`).join('');
const controlValue = input => input.type === 'checkbox' ? input.checked : input.value;

function readEntryKeys(value, current) {
    const keys = splitList(value);
    return keys.length === current.length && keys.every((key, index) => key === current[index]) ? current : keys;
}

export function openWorldBookManager({ character } = {}) {
    const POSITION_LABELS = {
        before_char: tr('角色设定之前', "Before character"), after_char: tr('角色设定之后', "After character"), an_top: tr('作者注（顶，按深度 4 注入）', "Author note (top, depth 4)"),
        an_bottom: tr('作者注（底，按深度 4 注入）', "Author note (bottom, depth 4)"), depth: tr('按深度插入聊天', "Insert in chat by depth"), em_top: tr('示例消息上（按角色设定之前）', "Above example messages (before character)"), em_bottom: tr('示例消息下（按角色设定之后）', "Below example messages (after character)"),
    };
    const LOGIC_LABELS = [tr('含任意次关键词', "Contains any secondary keyword"), tr('不含全部次关键词', "Does not contain all secondary keywords"), tr('不含任何次关键词', "Contains no secondary keywords"), tr('含全部次关键词', "Contains all secondary keywords")];
    const ROLE_LABELS = { system: tr('系统', "System"), user: tr('用户', "User"), assistant: tr('角色', "Character") };
    document.getElementById('qin_wb_modal')?.remove();
    const characterId = character?.id || '';
    const state = { selectedId: null, draft: null, original: '', openEntries: new Set(), testText: '', busy: false };
    let renderedBook;
    let renderedValues;

    const modal = document.createElement('div');
    modal.id = 'qin_wb_modal';
    modal.className = 'qin-modal-backdrop';

    const currentCharacter = () => store.rpCharacters.find(item => item.id === characterId) || null;
    const isDirty = () => Boolean(state.draft) && JSON.stringify(state.draft) !== state.original;

    function select(book) {
        state.selectedId = book ? (book.id || '__new__') : null;
        state.draft = book ? clone(book) : null;
        state.original = book ? JSON.stringify(state.draft) : '';
        state.openEntries = new Set();
        state.testText = '';
    }

    function syncDraft() {
        const draft = state.draft;
        if (!draft) return;
        const read = (input, original, parse = value => value) => {
            const value = controlValue(input);
            return value === renderedValues.get(input) ? original : parse(value);
        };
        const bookField = (selector, key, parse) => read(modal.querySelector(selector), renderedBook[key], parse);
        draft.name = bookField('#wb_name', 'name', value => value.trim() || renderedBook.name);
        draft.description = bookField('#wb_desc', 'description');
        draft.scanDepth = bookField('#wb_scan', 'scanDepth', value => Math.max(0, Math.min(100, Math.trunc(Number(value) || 0))));
        draft.budgetChars = bookField('#wb_budget', 'budgetChars', value => Math.max(0, Math.trunc(Number(value) || 0)));
        draft.caseSensitive = bookField('#wb_case', 'caseSensitive');
        draft.matchWholeWords = bookField('#wb_whole', 'matchWholeWords');
        modal.querySelectorAll('[data-wb-entry]').forEach(box => {
            const index = Number(box.dataset.wbEntry);
            const entry = draft.entries[index];
            if (!entry) return;
            const original = renderedBook.entries[index];
            const field = (key, parse) => read(box.querySelector(`[data-f="${key}"]`), original[key], parse);
            entry.name = field('name');
            entry.keys = field('keys', value => readEntryKeys(value, original.keys));
            entry.secondaryKeys = field('secondaryKeys', value => readEntryKeys(value, original.secondaryKeys));
            entry.selective = entry.secondaryKeys === original.secondaryKeys ? original.selective : entry.secondaryKeys.length > 0;
            entry.content = field('content');
            entry.enabled = field('enabled');
            entry.constant = field('constant');
            entry.selectiveLogic = field('selectiveLogic', value => Number(value) || 0);
            entry.order = field('order', value => Math.trunc(Number(value)) || 0);
            entry.position = field('position');
            entry.depth = field('depth', value => Math.max(0, Math.trunc(Number(value) || 0)));
            entry.role = field('role');
            entry.probability = field('probability', value => {
                const number = Math.trunc(Number(value));
                return Number.isNaN(number) ? 100 : Math.max(0, Math.min(100, number));
            });
            entry.useProbability = entry.probability === original.probability ? original.useProbability : true;
        });
        state.testText = modal.querySelector('#wb_test_text')?.value ?? state.testText;
    }

    function entryHtml(entry, index) {
        const open = state.openEntries.has(index) ? 'open' : '';
        const keysLabel = entry.constant ? tr('常驻', "Always active") : (entry.keys.slice(0, 3).join('、') || tr('（无关键词）', "(No keywords)"));
        return `<details class="qin-wb-entry" data-wb-entry="${index}" ${open}>
            <summary>
                <span class="qin-wb-entry-title">${escapeHtml(entry.name || keysLabel)}</span>
                <span class="qin-meta-dim">${escapeHtml(keysLabel)} · ${escapeHtml(POSITION_LABELS[entry.position] || entry.position)}${entry.enabled ? '' : tr(' · 已停用', " · Disabled")}</span>
            </summary>
            <div class="qin-wb-entry-body">
                <label class="qin-field"><span>${tr("条目名（备注，不发给模型）", "Entry name (note, not sent to model)")}</span>
                    <input class="qin-input" data-f="name" value="${escapeHtml(entry.name)}" /></label>
                <div class="qin-two-col">
                    <label class="qin-field"><span>${tr("触发关键词（逗号分隔；/正则/i 也可以）", "Trigger keywords (comma-separated; /regex/i supported)")}</span>
                        <input class="qin-input mono" data-f="keys" value="${escapeHtml(entry.keys.join(', '))}" /></label>
                    <label class="qin-field"><span>${tr("次关键词（可选，配合下面的条件）", "Secondary keywords (optional, used with condition below)")}</span>
                        <input class="qin-input mono" data-f="secondaryKeys" value="${escapeHtml(entry.secondaryKeys.join(', '))}" /></label>
                </div>
                <label class="qin-field"><span>${tr('注入内容（支持 {{char}} {{user}} 宏）', 'Injected content (supports {{char}} and {{user}} macros)')}</span>
                    <textarea class="qin-textarea" rows="4" data-f="content">${escapeHtml(entry.content)}</textarea></label>
                <div class="qin-two-col">
                    <label class="qin-field"><span>${tr("次关键词条件", "Secondary keyword condition")}</span>
                        <select class="qin-select" data-f="selectiveLogic">${options(LOGIC_LABELS.map((label, i) => [i, label]), entry.selectiveLogic)}</select></label>
                    <label class="qin-field"><span>${tr("注入位置", "Injection position")}</span>
                        <select class="qin-select" data-f="position">${options(WORLD_INFO_POSITIONS.map(p => [p, POSITION_LABELS[p]]), entry.position)}</select></label>
                </div>
                <div class="qin-two-col">
                    <label class="qin-field"><span>${tr("优先级 order（越大越优先，越靠近对话）", "Priority order (higher means prioritized and closer to chat)")}</span>
                        <input class="qin-input" type="number" data-f="order" value="${entry.order}" /></label>
                    <label class="qin-field"><span>${tr("触发概率 %", "Trigger probability %")}</span>
                        <input class="qin-input" type="number" min="0" max="100" data-f="probability" value="${entry.probability}" /></label>
                </div>
                <div class="qin-two-col">
                    <label class="qin-field"><span>${tr("深度（仅「按深度插入」生效）", "Depth (for Insert by depth only)")}</span>
                        <input class="qin-input" type="number" min="0" data-f="depth" value="${entry.depth}" /></label>
                    <label class="qin-field"><span>${tr("深度插入的消息角色", "Message role for depth insertion")}</span>
                        <select class="qin-select" data-f="role">${options(Object.entries(ROLE_LABELS), entry.role)}</select></label>
                </div>
                <div class="qin-inline-row" style="gap:16px;flex-wrap:wrap;">
                    <label class="qin-inline-row"><input type="checkbox" data-f="enabled" ${entry.enabled ? 'checked' : ''} /> ${tr("启用", "Enabled")}</label>
                    <label class="qin-inline-row"><input type="checkbox" data-f="constant" ${entry.constant ? 'checked' : ''} /> ${tr("常驻（无需关键词，每次都注入）", "Always active (inject without keywords)")}</label>
                    <button type="button" class="qin-btn-xs is-danger" data-wb-del-entry="${index}">${icon('trash', 11)} ${tr("删除条目", "Delete entry")}</button>
                </div>
            </div>
        </details>`;
    }

    function testHtml() {
        if (!state.draft) return '';
        let rows = '';
        if (state.testText.trim()) {
            const result = activateWorldInfo({ books: [normalizeWorldBook(state.draft)], messages: [state.testText], random: () => 0 });
            rows = result.activated.length
                ? result.activated.map(item => `<li><strong>${escapeHtml(item.name)}</strong>
                    <span class="qin-meta-dim">${item.reason === 'constant' ? tr('常驻', "Always active") : tr('关键词命中', "Keyword match")} · ${escapeHtml(POSITION_LABELS[item.position] || item.position)} · ${item.chars} ${tr("字", "characters")}</span></li>`).join('')
                : ('<li class="qin-meta-dim">' + tr("没有条目被触发", "No entries triggered") + '</li>');
            if (result.overflow) rows += `<li class="qin-meta-dim">${tr("另有", "Another")} ${result.overflow} ${tr("条因超出字符预算被舍弃", "entries omitted due to character budget")}</li>`;
        }
        return `<div class="qin-box" style="margin-top:10px;">
            <div class="qin-field-bar"><span>${tr("触发测试（粘贴一段对话，看哪些条目会被注入；概率条目按必中计算）", "Trigger test (paste dialogue to see which entries are injected; probability is treated as guaranteed)")}</span></div>
            <textarea class="qin-textarea" id="wb_test_text" rows="2" placeholder="${tr("例如：我们走进了雨夜的旧书店……", "e.g. We entered the old bookstore on a rainy night…")}">${escapeHtml(state.testText)}</textarea>
            ${rows ? `<ul class="qin-wb-test-result">${rows}</ul>` : ''}
        </div>`;
    }

    function listHtml() {
        const books = store.worldBooks;
        const active = new Set(resolveActiveWorldBooks(books, currentCharacter()).map(book => book.id));
        const attached = new Set(currentCharacter()?.worldBookIds || []);
        if (!books.length) return ('<p class="qin-meta-dim">' + tr("还没有世界书。可以新建，或导入酒馆（SillyTavern）的 World Info JSON。", "No world books. Create one or import a SillyTavern World Info JSON.") + '</p>');
        return books.map(book => `<div class="qin-wb-row ${state.selectedId === book.id ? 'is-active' : ''}" data-wb-open="${escapeHtml(book.id)}">
            <div class="qin-wb-row-main"><strong>${escapeHtml(book.name)}</strong>
                <span class="qin-meta-dim">${book.entries.length} ${tr('条', 'entries')}${active.has(book.id) ? tr(' · 生效中', " · Active") : ''}</span></div>
            <div class="qin-wb-row-toggles">
                ${characterId ? `<label class="qin-inline-row" title="${tr("仅对当前角色启用", "Enabled for current character only")}"><input type="checkbox" data-wb-attach="${escapeHtml(book.id)}" ${attached.has(book.id) ? 'checked' : ''} /> ${tr("本角色", "This character")}</label>` : ''}
                <label class="qin-inline-row" title="${tr("对所有角色启用", "Enabled for all characters")}"><input type="checkbox" data-wb-global="${escapeHtml(book.id)}" ${book.global ? 'checked' : ''} /> ${tr("全局", "Global")}</label>
            </div></div>`).join('');
    }

    function editorHtml() {
        const draft = state.draft;
        if (!draft) return ('<p class="qin-meta-dim" style="padding:20px;">' + tr("从左侧选择一本世界书，或点「新建」。", "Select a world book from the left or click New.") + '</p>');
        return `<div class="qin-wb-editor">
            <div class="qin-two-col">
                <label class="qin-field"><span>${tr("世界书名称", "World book name")}</span><input class="qin-input" id="wb_name" value="${escapeHtml(draft.name)}" /></label>
                <label class="qin-field"><span>${tr("扫描最近几条消息", "Number of recent messages to scan")}</span><input class="qin-input" type="number" min="0" max="100" id="wb_scan" value="${draft.scanDepth}" /></label>
            </div>
            <div class="qin-two-col">
                <label class="qin-field"><span>${tr("注入字符预算（0 = 不限，超出后舍弃低优先级条目）", "Injection character budget (0 = unlimited; drops lower-priority entries when exceeded)")}</span><input class="qin-input" type="number" min="0" id="wb_budget" value="${draft.budgetChars}" /></label>
                <div class="qin-field"><span>${tr("匹配方式", "Matching options")}</span>
                    <div class="qin-inline-row qin-wb-match-options">
                        <label class="qin-inline-row"><input type="checkbox" id="wb_case" ${draft.caseSensitive ? 'checked' : ''} /> ${tr("区分大小写", "Case sensitive")}</label>
                        <label class="qin-inline-row"><input type="checkbox" id="wb_whole" ${draft.matchWholeWords ? 'checked' : ''} /> ${tr("整词匹配（英文）", "Whole words (English)")}</label>
                    </div></div>
            </div>
            <label class="qin-field"><span>${tr("说明（仅自己看）", "Description (private note)")}</span><input class="qin-input" id="wb_desc" value="${escapeHtml(draft.description)}" /></label>
            <div class="qin-field-bar" style="margin-top:10px;"><span>${tr("条目（", "Entries (")}${draft.entries.length}）</span>
                <button type="button" class="qin-btn-xs" id="wb_add_entry">${icon('plus', 11)} ${tr("添加条目", "Add entry")}</button></div>
            <div class="qin-wb-entries">${draft.entries.map(entryHtml).join('') || ('<p class="qin-meta-dim">' + tr("还没有条目。", "No entries yet.") + '</p>')}</div>
            ${testHtml()}
            <div class="qin-inline-row" style="justify-content:space-between;flex-wrap:wrap;margin-top:12px;gap:8px;">
                <div class="qin-btn-group">
                    <button type="button" class="qin-btn" id="wb_export_st" ${draft.id ? '' : 'disabled'} title="${tr("导出为酒馆可导入的 World Info JSON（需先保存）", "Export as SillyTavern-compatible World Info JSON (save first)")}">${icon('download', 14)} ${tr("导出酒馆格式", "Export SillyTavern format")}</button>
                    <button type="button" class="qin-btn" id="wb_export_qin" ${draft.id ? '' : 'disabled'}>${icon('download', 14)} ${tr("导出 Qin 格式", "Export Qin format")}</button>
                    ${draft.id ? `<button type="button" class="qin-btn is-danger" id="wb_delete">${icon('trash', 14)} ${tr("删除", "Delete")}</button>` : ''}
                </div>
                <button type="button" class="qin-btn qin-btn-primary" id="wb_save">${icon('save', 14)} ${tr("保存世界书", "Save world book")}</button>
            </div>
        </div>`;
    }

    function draw() {
        const scroll = modal.querySelector('.qin-dialog-card')?.scrollTop || 0;
        modal.innerHTML = `<div class="qin-dialog-card is-wide qin-wb-card" style="max-height:92dvh;overflow-y:auto;">
            <div class="qin-modal-header">
                <div><h3>${icon('layers', 16)} ${tr("世界书", "World books")}</h3>
                    <span class="qin-meta-dim">${tr("聊天里出现关键词时，自动把对应设定注入给模型。", "Keyword matches in chat automatically inject corresponding lore into model context.")}${character ? tr(`当前角色：${escapeHtml(character.name)}`, tr.format`Current character: ${escapeHtml(character.name)}`) : tr('未选择角色，只能设置全局世界书', "No character selected. Only global world books can be configured.")}</span></div>
                <button type="button" class="qin-icon-btn" data-close="1">${icon('x', 15)}</button>
            </div>
            <div class="qin-wb-layout">
                <aside class="qin-wb-side">
                    <div class="qin-btn-group" style="margin-bottom:8px;">
                        <button type="button" class="qin-btn-xs qin-btn-accent" id="wb_new">${icon('plus', 11)} ${tr("新建", "New")}</button>
                        <button type="button" class="qin-btn-xs" id="wb_import">${icon('upload', 11)} ${tr("导入", "Import")}</button>
                        <input type="file" id="wb_import_file" accept=".json,application/json" hidden />
                    </div>
                    <div class="qin-wb-list">${listHtml()}</div>
                </aside>
                <section class="qin-wb-main">${editorHtml()}</section>
            </div>
        </div>`;
        modal.querySelector('.qin-dialog-card').scrollTop = scroll;
        // 浏览器可能规范表单中的换行和数字。用首次渲染值判断是否编辑，保留原始导入内容。
        renderedBook = state.draft && { ...state.draft, entries: state.draft.entries.map(entry => ({ ...entry })) };
        renderedValues = new WeakMap(Array.from(modal.querySelectorAll('.qin-wb-editor :is(input, textarea, select)'),
            input => [input, controlValue(input)]));
    }

    async function guarded(task, failure) {
        if (state.busy) return;
        state.busy = true;
        try { await task(); } catch (error) { showToast(error?.message || failure, 'error', 5000); } finally { state.busy = false; }
    }

    async function saveCharacterBooks(ids) {
        const owner = currentCharacter();
        if (!owner) return;
        await studioApi.saveRpCharacter({ ...owner, worldBookIds: ids });
        await store.refreshRpCharacters();
    }

    modal.addEventListener('click', event => {
        const target = event.target;
        if (target === modal || target.closest('[data-close]')) {
            syncDraft();
            if (isDirty() && !confirm(tr('有未保存的修改，确定关闭吗？', "Unsaved changes. Close anyway?"))) return;
            dismissElement(modal);
            store.emit('rp');
            return;
        }
        if (target.closest('[data-wb-attach],[data-wb-global]')) return; // 交给 change 事件处理
        const row = target.closest('[data-wb-open]');
        if (row) {
            syncDraft();
            if (isDirty() && !confirm(tr('有未保存的修改，切换会丢弃它们，继续吗？', "Unsaved changes will be discarded when switching. Continue?"))) return;
            const book = store.worldBooks.find(item => item.id === row.dataset.wbOpen);
            if (book) { select(book); draw(); }
            return;
        }
        if (target.closest('#wb_new')) {
            syncDraft();
            if (isDirty() && !confirm(tr('有未保存的修改，继续新建会丢弃它们，确定吗？', "Creating a new world book will discard unsaved changes. Continue?"))) return;
            select(blankBook());
            draw();
            return;
        }
        if (target.closest('#wb_import')) return modal.querySelector('#wb_import_file').click();
        if (target.closest('#wb_add_entry')) {
            syncDraft();
            state.draft.entries.push(blankEntry(state.draft));
            state.openEntries.add(state.draft.entries.length - 1);
            draw();
            return;
        }
        const delEntry = target.closest('[data-wb-del-entry]');
        if (delEntry) {
            syncDraft();
            state.draft.entries.splice(Number(delEntry.dataset.wbDelEntry), 1);
            state.openEntries = new Set();
            draw();
            return;
        }
        if (target.closest('#wb_save')) {
            syncDraft();
            return guarded(async () => {
                const saved = (await studioApi.saveWorldBook(state.draft)).book;
                await store.refreshWorldBooks();
                select(store.worldBooks.find(item => item.id === saved.id) || saved);
                draw();
                showToast(tr(`世界书「${saved.name}」已保存`, tr.format`World book “${saved.name}” saved`), 'success');
            }, tr('保存失败', "Save failed"));
        }
        if (target.closest('#wb_delete')) {
            if (!confirm(tr(`确定删除世界书「${state.draft.name}」吗？`, tr.format`Delete world book “${state.draft.name}”?`))) return;
            return guarded(async () => {
                await studioApi.deleteWorldBook(state.draft.id);
                await store.refreshWorldBooks();
                select(null);
                draw();
                showToast(tr('世界书已删除', "World book deleted"), 'success');
            }, tr('删除失败', "Delete failed"));
        }
        const exportButton = target.closest('#wb_export_st, #wb_export_qin');
        if (exportButton) {
            const format = exportButton.id === 'wb_export_st' ? 'st' : 'qin';
            return guarded(async () => {
                const text = await studioApi.exportWorldBook(state.draft.id, format);
                downloadTextFile(`${state.draft.name.replace(/[^\w一-龥-]/g, '_')}.${format === 'st' ? 'st' : 'qin-worldbook'}.json`, text);
                showToast(format === 'st' ? tr('已导出酒馆格式世界书', "Exported world book in SillyTavern format") : tr('已导出 Qin 格式世界书', "Exported world book in Qin format"), 'success');
            }, tr('导出失败', "Export failed"));
        }
    });

    modal.addEventListener('change', async event => {
        const input = event.target;
        if (input.id === 'wb_import_file') {
            const file = input.files?.[0];
            input.value = '';
            if (!file) return;
            return guarded(async () => {
                let data;
                try { data = JSON.parse(await file.text()); } catch { throw new Error(tr('这不是有效的 JSON 文件', "This is not a valid JSON file")); }
                const imported = (await studioApi.importWorldBook(data, file.name.replace(/\.json$/i, ''))).book;
                await store.refreshWorldBooks();
                select(store.worldBooks.find(item => item.id === imported.id) || imported);
                draw();
                showToast(tr(`已导入「${imported.name}」，共 ${imported.entries.length} 条`, tr.format`Imported “${imported.name}” with ${imported.entries.length} entries`), 'success');
            }, tr('导入失败', "Import failed"));
        }
        if (input.dataset.wbAttach !== undefined) {
            const ids = new Set(currentCharacter()?.worldBookIds || []);
            if (input.checked) ids.add(input.dataset.wbAttach); else ids.delete(input.dataset.wbAttach);
            return guarded(async () => { await saveCharacterBooks([...ids]); syncDraft(); draw(); }, tr('保存角色设置失败', "Failed to save character settings"));
        }
        if (input.dataset.wbGlobal !== undefined) {
            const book = store.worldBooks.find(item => item.id === input.dataset.wbGlobal);
            if (!book) return;
            return guarded(async () => {
                await studioApi.saveWorldBook({ ...book, global: input.checked });
                await store.refreshWorldBooks();
                if (state.draft?.id === book.id) { state.draft.global = input.checked; state.original = JSON.stringify(state.draft); }
                draw();
            }, tr('保存失败', "Save failed"));
        }
    });

    modal.addEventListener('input', event => {
        if (event.target.id !== 'wb_test_text') return;
        syncDraft();
        const results = modal.querySelector('.qin-wb-test-result');
        const holder = event.target.parentElement;
        const html = testHtml();
        const probe = document.createElement('div');
        probe.innerHTML = html;
        const next = probe.querySelector('.qin-wb-test-result');
        if (results) results.remove();
        if (next) holder.appendChild(next);
    });

    select(store.worldBooks[0] || null);
    draw();
    document.body.appendChild(modal);
}
