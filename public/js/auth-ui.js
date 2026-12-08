/**
 * Qin图视工作室 —— 多账号登录门禁页 & 账号空间管理弹窗
 * 支持本地单账号免密多空间切换 & 局域网/公网多账号密码隔离模式
 */

import { store } from './state.js';
import { studioApi } from './api.js';
import { escapeHtml } from './canvas-utils.js';
import { icon } from './icons.js';
import { showToast } from './ui-kit.js';
import { EASE_OUT, dismissElement, prefersReducedMotion } from './motion.js';
import { queueEngine } from './queue-engine.js';
import { languageOptionsHtml, setLanguage, t } from './i18n.js';

const LAST_USER_KEY = 'qin_last_username';
const USERNAME_RE = /^[A-Za-z0-9_-]{2,32}$/;
let gateThemeObserver = null;
const AUTH_COPY = {
    login: {
        get sub() { return t('登录后进入你的独立创作空间', 'Sign in to your private creative workspace'); },
        get submit() { return t('登录', 'Sign in'); },
        get busy() { return t('正在验证…', 'Signing in…'); },
        get done() { return t('欢迎回来', 'Welcome back'); },
        get placeholder() { return t('输入密码', 'Enter password'); },
        autocomplete: 'current-password',
    },
    register: {
        get sub() { return t('创建账号后会得到一份独立的数据目录', 'Create an account for your own private workspace'); },
        get submit() { return t('创建账号', 'Create account'); },
        get busy() { return t('正在创建…', 'Creating…'); },
        get done() { return t('空间已建好', 'Workspace ready'); },
        get placeholder() { return t('至少 4 位', 'At least 4 characters'); },
        autocomplete: 'new-password',
    },
};

// 取景框四角 + 对焦点：四角从外向内收拢「对焦」，对焦点随后弹出，之后周期性泛起一圈涟漪
const AUTH_MARK_SVG = `<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path class="is-corner is-tl" d="M6 16V6h10" />
    <path class="is-corner is-tr" d="M32 6h10v10" />
    <path class="is-corner is-br" d="M42 32v10H32" />
    <path class="is-corner is-bl" d="M16 42H6V32" />
    <circle class="is-halo" cx="24" cy="24" r="4.5" />
    <circle class="is-dot" cx="24" cy="24" r="4.5" stroke="none" />
</svg>`;

function readLastUsername() {
    try {
        return localStorage.getItem(LAST_USER_KEY) || '';
    } catch {
        return '';
    }
}

function rememberUsername(name) {
    try {
        localStorage.setItem(LAST_USER_KEY, name);
    } catch {
        // 隐私模式写不进去就算了，只是下次要重新输入用户名
    }
}
/**
 * 把服务端 / 网络错误翻译成「哪里错了、接下来怎么办」，同时指出要标红的输入框
 * @returns {{ message: string, fields: string[] }}
 */
export function describeAuthError(err) {
    const msg = String(err?.message || '').trim();
    if (!err?.status) return { message: t('连不上工作室服务。请确认工作室还在运行，网络正常后再试。', 'Cannot reach the studio. Check that the server is running and your network is connected.'), fields: [] };
    if (err.status === 401) {
        return { message: t('用户名或密码不对。密码区分大小写，可以点右侧的眼睛看看输入的内容。', 'Incorrect username or password. Passwords are case-sensitive. Use the eye button to check your entry.'), fields: ['username', 'password'] };
    }
    if (err.status === 409) return { message: t(`${msg || '这个用户名已被占用'}，换一个用户名试试。`, 'That username is already taken. Try another.'), fields: ['username'] };
    if (err.status === 403) return { message: msg || t('没有权限执行这个操作。', 'Permission denied.'), fields: [] };
    if (err.status === 400) {
        if (/用户名/.test(msg)) return { message: msg, fields: ['username'] };
        if (/密码/.test(msg)) return { message: msg, fields: ['password'] };
    }
    if (err.status >= 500) return { message: t(`工作室服务出错了（${msg || err.status}）。稍后再试，或查看服务端日志。`, t.format`Studio server error (${msg || err.status}). Try again later or check the server logs.`), fields: [] };
    return { message: msg || t('登录失败，请稍后再试。', 'Sign-in failed. Please try again later.'), fields: [] };
}

function authFieldMarkup({ name, label, iconName, input, extraLabel = '', eye = false }) {
    return `
        <div class="qin-auth-field" data-field="${name}">
            <div class="qin-auth-label"><label for="auth_${name}">${label}</label>${extraLabel}</div>
            <div class="qin-auth-control ${eye ? 'has-eye' : ''}">
                ${icon(iconName, 16)}
                ${input}
                ${eye ? `<button type="button" class="qin-auth-eye" data-auth-eye aria-label="${t('显示密码', 'Show password')}" aria-pressed="false">${icon('eye', 16)}</button>` : ''}
            </div>
        </div>`;
}

function authGateMarkup({ sceneKind, allowRegistration, lastUsername }) {
    const copy = AUTH_COPY.login;
    const blobs = ['a', 'b', 'c', 'd'].map(k => `<i class="qin-scene-blob is-${k}"></i>`).join('');
    return `
        <div class="qin-scene" data-kind="${sceneKind}" aria-hidden="true">${blobs}<i class="qin-scene-grain"></i></div>
        <section class="qin-auth-card" role="dialog" aria-modal="true" aria-labelledby="qin_auth_title">
            <span class="qin-auth-ring" aria-hidden="true"></span>
            <header class="qin-auth-brand">
                <div class="qin-auth-mark">${AUTH_MARK_SVG}</div>
                <h1 id="qin_auth_title">${t('Qin 图视工作室', 'Qin Vision Studio')}</h1>
                <p data-auth-sub>${copy.sub}</p>
            </header>
            ${allowRegistration ? `
            <div class="qin-auth-seg" role="group" aria-label="${t('登录或注册', 'Sign in or register')}">
                <button type="button" data-auth-mode="login" aria-pressed="true">${t('登录', 'Sign in')}</button>
                <button type="button" data-auth-mode="register" aria-pressed="false">${t('注册新账号', 'Register')}</button>
            </div>` : ''}
            <form class="qin-auth-form" id="qin_auth_form" novalidate>
                ${authFieldMarkup({
                    name: 'username',
                    label: t('用户名', 'Username'),
                    iconName: 'user',
                    input: `<input id="auth_username" name="username" type="text" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" maxlength="32" enterkeyhint="next" placeholder="${t('字母、数字、下划线', 'Letters, numbers, underscores')}" value="${escapeHtml(lastUsername)}" aria-describedby="qin_auth_error" />`,
                })}
                <div class="qin-auth-collapse" data-collapse="display">
                    <div>
                        ${authFieldMarkup({
                            name: 'display',
                            label: t('显示昵称', 'Display name'),
                            iconName: 'sparkles',
                            extraLabel: `<span>${t('可选', 'Optional')}</span>`,
                            input: `<input id="auth_display" name="display" type="text" autocomplete="nickname" maxlength="40" enterkeyhint="next" placeholder="${t('例如：导演阿清', 'e.g. Director Qin')}" />`,
                        })}
                    </div>
                </div>
                ${authFieldMarkup({
                    name: 'password',
                    label: t('密码', 'Password'),
                    iconName: 'key',
                    eye: true,
                    extraLabel: `<span class="qin-auth-caps" role="status">${icon('capsLock', 12)} ${t('大写锁定已开启', 'Caps Lock is on')}</span>`,
                    input: `<input id="auth_password" name="password" type="password" autocomplete="${copy.autocomplete}" enterkeyhint="go" placeholder="${copy.placeholder}" aria-describedby="qin_auth_error" />`,
                })}
                <div class="qin-auth-error" id="qin_auth_error" role="alert">
                    <div><p>${icon('alert', 14)}<span data-auth-error-text></span></p></div>
                </div>
                <button type="submit" class="qin-auth-submit" aria-busy="false">
                    <span class="qin-auth-spinner" aria-hidden="true"></span>
                    <span data-auth-submit-label>${copy.submit}</span>
                    <span class="qin-auth-arrow" aria-hidden="true">${icon('arrowRight', 16)}</span>
                    <span class="qin-auth-done" aria-hidden="true">${icon('check', 16)}</span>
                </button>
            </form>
            <p class="qin-auth-foot">${t('每个账号的数据独立存放，互不可见', 'Each account has its own private data.')}</p>
            <div class="qin-inline-row" style="justify-content:center;margin-top:12px;">
                <label for="qin_auth_language">${icon('globe', 14)} <span data-auth-language-label>${t('语言', 'Language')}</span></label>
                <select id="qin_auth_language" class="qin-select" style="width:auto;">${languageOptionsHtml()}</select>
            </div>
        </section>`;
}

/**
 * 多账号保护模式下未登录：全屏登录 / 注册页。
 * 错误就地显示在表单里（哪一栏错了就标红那一栏）并轻晃卡片；登录成功后先在背后载入工作室，再淡出登录页。
 */
export function renderAuthGateOverlay(onSuccess) {
    document.getElementById('qin_auth_gate')?.remove();
    const sys = store.auth.system || {};
    const lastUsername = readLastUsername();
    const gate = document.createElement('div');
    gate.id = 'qin_auth_gate';
    gate.className = 'qin-auth-gate';
    gate.dataset.mode = 'login';
    const kindForTheme = () => (document.documentElement.dataset.theme === 'light' ? 'mist' : 'aurora');
    gate.innerHTML = authGateMarkup({ sceneKind: kindForTheme(), allowRegistration: Boolean(sys.allowRegistration), lastUsername });
    document.body.appendChild(gate);
    // 卡片配色跟着 <html data-theme> 走，背景也要跟着换：主题在登录页显示期间切换（首次访问时套用默认主题）不会出现「暗色极光 + 浅色卡片」
    const scene = gate.querySelector('.qin-scene');
    gateThemeObserver?.disconnect();
    gateThemeObserver = new MutationObserver(() => {
        if (!gate.isConnected) return gateThemeObserver?.disconnect();
        scene.dataset.kind = kindForTheme();
    });
    gateThemeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    const card = gate.querySelector('.qin-auth-card');
    const form = gate.querySelector('#qin_auth_form');
    const userInput = gate.querySelector('#auth_username');
    const displayInput = gate.querySelector('#auth_display');
    const passInput = gate.querySelector('#auth_password');
    const collapse = gate.querySelector('[data-collapse="display"]');
    const errorBox = gate.querySelector('#qin_auth_error');
    const errorText = gate.querySelector('[data-auth-error-text]');
    const submit = gate.querySelector('.qin-auth-submit');
    const submitLabel = gate.querySelector('[data-auth-submit-label]');
    const sub = gate.querySelector('[data-auth-sub]');
    const caps = gate.querySelector('.qin-auth-caps');
    const eye = gate.querySelector('[data-auth-eye]');
    let mode = 'login';
    let busy = false;
    let errorFields = [];
    // 登录模式下昵称栏收起：inert 让 Tab 键跳过它
    collapse.inert = true;

    function clearError() {
        errorFields = [];
        errorBox.classList.remove('is-shown');
        for (const field of gate.querySelectorAll('.qin-auth-field.is-invalid')) {
            field.classList.remove('is-invalid');
            field.querySelector('input')?.removeAttribute('aria-invalid');
        }
    }

    function showError({ message, fields = [] }) {
        errorFields = fields;
        errorText.textContent = message;
        errorBox.classList.add('is-shown');
        for (const field of gate.querySelectorAll('.qin-auth-field')) {
            const bad = fields.includes(field.dataset.field);
            field.classList.toggle('is-invalid', bad);
            const input = field.querySelector('input');
            if (bad) input?.setAttribute('aria-invalid', 'true');
            else input?.removeAttribute('aria-invalid');
        }
        if (!prefersReducedMotion() && typeof card.animate === 'function') {
            card.animate(
                ['0 0', '-10px 0', '9px 0', '-6px 0', '4px 0', '-2px 0', '0 0'].map(translate => ({ translate })),
                { duration: 460, easing: 'cubic-bezier(0.36, 0.07, 0.19, 0.97)' },
            );
        }
        // 密码错了直接全选密码框，重新输入会覆盖掉旧内容
        const target = fields.includes('password') ? passInput : fields[0] === 'username' ? userInput : null;
        if (target) {
            target.focus({ preventScroll: true });
            target.select();
        }
    }

    function setMode(next) {
        if (busy || next === mode || !AUTH_COPY[next]) return;
        mode = next;
        const copy = AUTH_COPY[mode];
        gate.dataset.mode = mode;
        for (const btn of gate.querySelectorAll('[data-auth-mode]')) btn.setAttribute('aria-pressed', String(btn.dataset.authMode === mode));
        sub.textContent = copy.sub;
        if (!prefersReducedMotion()) sub.animate?.([{ opacity: 0.15 }, { opacity: 1 }], { duration: 280, easing: EASE_OUT });
        submitLabel.textContent = copy.submit;
        passInput.placeholder = copy.placeholder;
        passInput.autocomplete = copy.autocomplete;
        collapse.inert = mode !== 'register';
        clearError();
    }

    function setBusy(on) {
        busy = on;
        gate.querySelector('#qin_auth_language').disabled = on;
        submit.setAttribute('aria-busy', String(on));
        submitLabel.textContent = on ? AUTH_COPY[mode].busy : AUTH_COPY[mode].submit;
    }

    // 登录成功：卡片轻轻放大淡出，整页淡出露出背后已经载入好的工作室
    function leaveGate() {
        gateThemeObserver?.disconnect();
        gateThemeObserver = null;
        if (prefersReducedMotion() || typeof gate.animate !== 'function') {
            gate.remove();
            return;
        }
        gate.inert = true;
        card.animate([{ opacity: 0, scale: '1.04' }], { duration: 420, easing: EASE_OUT, fill: 'forwards' });
        const fade = gate.animate([{ opacity: 0 }], { duration: 480, easing: EASE_OUT, fill: 'forwards' });
        const remove = () => gate.remove();
        fade.finished.then(remove, remove);
    }

    gate.querySelector('.qin-auth-seg')?.addEventListener('click', e => {
        const btn = e.target.closest('[data-auth-mode]');
        if (btn) setMode(btn.dataset.authMode);
    });

    gate.querySelector('#qin_auth_language').addEventListener('change', e => {
        if (busy || !setLanguage(e.target.value)) return;
        const copy = AUTH_COPY[mode];
        gate.querySelector('#qin_auth_title').textContent = t('Qin 图视工作室', 'Qin Vision Studio');
        sub.textContent = copy.sub;
        submitLabel.textContent = copy.submit;
        const seg = gate.querySelector('.qin-auth-seg');
        if (seg) {
            seg.setAttribute('aria-label', t('登录或注册', 'Sign in or register'));
            seg.querySelector('[data-auth-mode="login"]').textContent = t('登录', 'Sign in');
            seg.querySelector('[data-auth-mode="register"]').textContent = t('注册新账号', 'Register');
        }
        gate.querySelector('label[for="auth_username"]').textContent = t('用户名', 'Username');
        gate.querySelector('label[for="auth_display"]').textContent = t('显示昵称', 'Display name');
        collapse.querySelector('.qin-auth-label span').textContent = t('可选', 'Optional');
        gate.querySelector('label[for="auth_password"]').textContent = t('密码', 'Password');
        userInput.placeholder = t('字母、数字、下划线', 'Letters, numbers, underscores');
        displayInput.placeholder = t('例如：导演阿清', 'e.g. Director Qin');
        passInput.placeholder = copy.placeholder;
        caps.innerHTML = `${icon('capsLock', 12)} ${t('大写锁定已开启', 'Caps Lock is on')}`;
        eye.setAttribute('aria-label', passInput.type === 'password' ? t('显示密码', 'Show password') : t('隐藏密码', 'Hide password'));
        gate.querySelector('.qin-auth-foot').textContent = t('每个账号的数据独立存放，互不可见', 'Each account has its own private data.');
        gate.querySelector('[data-auth-language-label]').textContent = t('语言', 'Language');
        clearError();
        store.emit('language');
    });

    // 改动了标红的那一栏 = 正在修正，整条错误提示收起
    form.addEventListener('input', e => {
        const name = e.target.closest('.qin-auth-field')?.dataset.field;
        if (name && errorFields.includes(name)) clearError();
    });

    const syncCaps = e => caps.classList.toggle('is-on', Boolean(e.getModifierState?.('CapsLock')));
    passInput.addEventListener('keydown', syncCaps);
    passInput.addEventListener('keyup', syncCaps);
    passInput.addEventListener('blur', () => caps.classList.remove('is-on'));

    // 按下眼睛按钮不抢输入框焦点，切换后光标留在原处
    eye.addEventListener('pointerdown', e => e.preventDefault());
    eye.addEventListener('click', () => {
        const show = passInput.type === 'password';
        const { selectionStart, selectionEnd } = passInput;
        passInput.type = show ? 'text' : 'password';
        eye.setAttribute('aria-pressed', String(show));
        eye.setAttribute('aria-label', show ? t('隐藏密码', 'Hide password') : t('显示密码', 'Show password'));
        eye.innerHTML = icon(show ? 'eyeOff' : 'eye', 16);
        if (document.activeElement === passInput && selectionStart !== null) passInput.setSelectionRange(selectionStart, selectionEnd);
    });

    form.addEventListener('submit', async e => {
        e.preventDefault();
        if (busy) return;
        const username = userInput.value.trim();
        const password = passInput.value;
        const displayName = displayInput.value.trim();
        clearError();
        // 先在本地把能查的查掉，不必等服务端返回
        if (!username) return showError({ message: t('先填写用户名。', 'Enter a username.'), fields: ['username'] });
        if (mode === 'register' && !USERNAME_RE.test(username)) {
            return showError({ message: t('用户名需为 2~32 位字母、数字、下划线或连字符。', 'Use 2–32 letters, numbers, underscores or hyphens.'), fields: ['username'] });
        }
        if (!password) return showError({ message: t('还没有输入密码。', 'Enter a password.'), fields: ['password'] });
        if (mode === 'register' && password.length < 4) return showError({ message: t('密码至少需要 4 位。', 'Use at least 4 characters.'), fields: ['password'] });

        setBusy(true);
        try {
            if (mode === 'login') await studioApi.login({ username, password });
            else await studioApi.register({ username, password, displayName: displayName || username });
        } catch (err) {
            setBusy(false);
            showError(describeAuthError(err));
            return;
        }
        rememberUsername(username);
        submit.setAttribute('aria-busy', 'false');
        submit.classList.add('is-success');
        submitLabel.textContent = AUTH_COPY[mode].done;
        try {
            await onSuccess?.();
        } catch (err) {
            submit.classList.remove('is-success');
            setBusy(false);
            showError({ message: t(`已登录，但载入工作室失败：${err?.message || err}。刷新页面重试。`, t.format`Signed in, but the workspace could not load: ${err?.message || err}. Refresh and try again.`), fields: [] });
            return;
        }
        leaveGate();
    });

    // 指针跟随的柔光和描边高光（只在有鼠标悬停的设备上；每帧最多算一次位置）
    if (matchMedia('(hover: hover)').matches) {
        let frame = 0;
        let px = 0;
        let py = 0;
        gate.addEventListener('pointermove', e => {
            px = e.clientX;
            py = e.clientY;
            if (frame) return;
            frame = requestAnimationFrame(() => {
                frame = 0;
                const r = card.getBoundingClientRect();
                card.style.setProperty('--mx', `${Math.round(px - r.left)}px`);
                card.style.setProperty('--my', `${Math.round(py - r.top)}px`);
            });
        });
    }

    // 有实体键盘时直接聚焦；手机上不自动弹软键盘，先让人看清页面
    if (matchMedia('(pointer: fine)').matches) (lastUsername ? passInput : userInput).focus({ preventScroll: true });
}

/**
 * 打开账号与多端隔离管理弹窗（支持本地多工作空间秒切 & 开启局域网/公网多账号保护）
 */
export function openAccountModal() {
    const old = document.getElementById('qin_account_modal');
    if (old) old.remove();

    const modal = document.createElement('div');
    modal.id = 'qin_account_modal';
    modal.className = 'qin-modal-backdrop';

    let switchingWorkspace = false;
    const changeWorkspace = async changeSession => {
        if (switchingWorkspace) return;
        if (queueEngine.getSnapshot().activeCount > 0) {
            showToast(t('请先完成或取消正在运行及排队的任务，再切换账号。', 'Finish or cancel running and queued tasks before switching accounts.'), 'warn');
            return;
        }
        switchingWorkspace = true;
        modal.inert = true;
        try {
            await store.flushConfigSave();
            await changeSession();
            // 新页面重新建立所有运行态，不复用前一个账号的队列、参考图或对话。
            window.location.reload();
        } catch (err) {
            showToast(t(`未切换账号：${err.message || err}`, t.format`Account switch failed: ${err.message || err}`), 'error');
            switchingWorkspace = false;
            modal.inert = false;
        }
    };

    const draw = () => {
        const { user, system, accounts } = store.auth;
        const isMulti = system?.authMode === 'multi_account';
        const isAdmin = user?.role === 'admin';

        modal.innerHTML = `
            <div class="qin-dialog-card is-wide">
                <div class="qin-modal-header">
                    <div>
                        <h3>${icon('shield', 16)} ${t('账号与多端隔离空间管理', 'Accounts and private workspaces')}</h3>
                        <span class="qin-meta-dim">${t('每个账号拥有完全独立的物理存储目录', 'Each account has its own storage directory')} <code>data/users/${escapeHtml(user?.userId || '')}/</code>${t('，预设、角色卡、聊天记录与图库互不可见', ' with private presets, character cards, chats and gallery.')}</span>
                    </div>
                    <button type="button" class="qin-icon-btn" data-close="1">${icon('x', 15)}</button>
                </div>

                <div class="qin-box" style="margin-top:0;">
                    <div class="qin-field-bar">
                        <div class="qin-inline-row" style="gap:8px;">
                            <strong>${escapeHtml(user?.displayName || user?.username || t('本地账号', 'Local account'))}</strong>
                            <span class="qin-badge is-accent">${user?.role === 'admin' ? t('管理员', 'Admin') : t('成员', 'Member')}</span>
                            <code class="qin-meta-dim">@${escapeHtml(user?.username || '')}</code>
                        </div>
                        <div class="qin-btn-group">
                            <button type="button" class="qin-btn-xs" id="acc_change_pwd">${icon('key', 11)} ${t('修改密码', 'Change password')}</button>
                            ${isMulti ? `<button type="button" class="qin-btn-xs is-danger" id="acc_logout">${icon('logout', 11)} ${t('退出登录', 'Sign out')}</button>` : ''}
                        </div>
                    </div>
                </div>

                ${isAdmin
                ? `<div class="qin-box">
                            <div class="qin-field-bar">
                                <span>${t('运行模式（支持本机单账号 / 局域网与公网多账号密码隔离）', 'Access mode (local or multi-account with password protection)')}</span>
                                <span class="qin-badge ${isMulti ? 'is-ok' : ''}">${isMulti ? t('多账号登录保护已开启', 'Multi-account protection on') : t('本地单账号免密模式', 'Local password-free mode')}</span>
                            </div>
                            <div class="qin-inline-row" style="margin-top:10px;justify-content:space-between;flex-wrap:wrap;">
                                <label class="qin-check-mini">
                                    <input type="checkbox" id="acc_allow_reg" ${system?.allowRegistration ? 'checked' : ''} />
                                    <span>${t('允许局域网/公网访客自主注册新账号', 'Allow visitors to register accounts')}</span>
                                </label>
                                <button type="button" class="qin-btn ${isMulti ? '' : 'qin-btn-primary'}" id="acc_toggle_mode">
                                    ${isMulti ? t('切回本地单账号免密模式', 'Switch to local mode') : t('开启局域网/公网多账号保护模式', 'Enable multi-account protection')}
                                </button>
                            </div>
                        </div>`
                : ''
            }

                ${(!isMulti || isAdmin)
                ? `<div class="qin-box">
                            <div class="qin-field-bar">
                                <span>${isMulti ? t('系统全部隔离账号', 'All private accounts') : t('本地多工作空间账号（可免密一键切换隔离空间）', 'Local workspaces (quick switching)')} (${accounts.length})</span>
                                <button type="button" class="qin-btn-xs qin-btn-accent" id="acc_create_sub">${icon('plus', 11)} ${t('新建隔离账号', 'Create account')}</button>
                            </div>
                            <div class="qin-endpoints-list" id="acc_list">
                                ${accounts
                    .map(
                        a => `
                                    <div class="qin-ep-chip">
                                        <span class="qin-ep-name">${escapeHtml(a.displayName)}</span>
                                        <code class="qin-meta-dim">@${escapeHtml(a.username)}</code>
                                        <span class="qin-badge">${a.role === 'admin' ? t('管理员', 'Admin') : t('成员', 'Member')}</span>
                                        <div class="qin-ep-actions">
                                            ${a.userId === user?.userId
                                ? `<span class="qin-badge is-ok">${t('当前使用中', 'Active')}</span>`
                                : !isMulti
                                    ? `<button type="button" class="qin-btn-xs" data-acc-switch="${escapeHtml(a.userId)}">${t('切换空间', 'Switch workspace')}</button>`
                                    : ''
                            }
                                        </div>
                                    </div>
                                `,
                    )
                    .join('')}
                            </div>
                        </div>`
                : ''
            }
            </div>
        `;

        modal.querySelector('#acc_change_pwd')?.addEventListener('click', async () => {
            const pwd = prompt(t('请输入新密码（至少 4 位）：', 'Enter a new password (at least 4 characters):'));
            if (!pwd) return;
            try {
                await studioApi.updatePassword({ newPassword: pwd });
                showToast(t('密码已更新', 'Password updated'), 'success');
            } catch (err) {
                showToast(err?.message || t('修改失败', 'Update failed'), 'error');
            }
        });

        modal.querySelector('#acc_logout')?.addEventListener('click', () => changeWorkspace(() => studioApi.logout()));

        modal.querySelector('#acc_allow_reg')?.addEventListener('change', async e => {
            try {
                await studioApi.updateSystemMode({ allowRegistration: e.target.checked });
                await store.init();
                draw();
                showToast(t('注册策略已更新', 'Registration policy updated'), 'success');
            } catch (err) {
                showToast(err?.message || t('更新失败', 'Update failed'), 'error');
            }
        });

        modal.querySelector('#acc_toggle_mode')?.addEventListener('click', async () => {
            try {
                if (!isMulti) {
                    let adminPassword = '';
                    if (!user?.hasPassword) {
                        adminPassword = prompt(t('首次开启多账号登录保护，请为当前管理员账号设置登录密码（至少 4 位）：', 'Set a password for the current admin account (at least 4 characters):')) || '';
                        if (adminPassword.length < 4) return showToast(t('已取消：密码至少 4 位', 'Cancelled: password must have at least 4 characters'), 'warn');
                    }
                    await studioApi.updateSystemMode({ authMode: 'multi_account', adminPassword });
                    showToast(t('已开启局域网/公网多账号保护模式！其他设备需账号密码登录', 'Multi-account protection enabled. Other devices must sign in.'), 'success');
                } else {
                    if (!confirm(t('确认切回本地单账号免密模式吗？', 'Switch back to local password-free mode?'))) return;
                    await studioApi.updateSystemMode({ authMode: 'local_single' });
                    showToast(t('已切回本地单账号模式', 'Switched to local mode'), 'info');
                }
                await store.init();
                draw();
            } catch (err) {
                showToast(err?.message || t('切换失败', 'Switch failed'), 'error');
            }
        });

        modal.querySelector('#acc_create_sub')?.addEventListener('click', async () => {
            const username = prompt(t('新账号用户名（字母/数字/下划线，例如 studio2）：', 'Username for the new account (letters, numbers and underscores, e.g. studio2):'));
            if (!username?.trim()) return;
            const displayName = prompt(t('显示名称（例如：私密分镜空间）：', 'Display name (e.g. Private Storyboard):'), username.trim()) || username.trim();
            const password = isMulti ? prompt(t('为该账号设置初始密码（至少 4 位）：', 'Set an initial password (at least 4 characters):')) || '' : '';
            if (isMulti && password.length < 4) return showToast(t('密码至少 4 位', 'Password must have at least 4 characters'), 'warn');
            try {
                await studioApi.register({ username: username.trim(), displayName: displayName.trim(), password, asAdminCreate: true });
                await store.init();
                draw();
                showToast(t(`已创建隔离账号「${displayName}」`, t.format`Created private account “${displayName}”`), 'success');
            } catch (err) {
                showToast(err?.message || t('创建失败', 'Creation failed'), 'error');
            }
        });

        modal.querySelector('#acc_list')?.addEventListener('click', e => {
            const btn = e.target.closest('[data-acc-switch]');
            if (btn) return changeWorkspace(() => studioApi.switchLocalAccount(btn.dataset.accSwitch));
        });
    };

    const close = () => dismissElement(modal);
    modal.addEventListener('click', e => {
        if (e.target === modal || e.target.closest('[data-close]')) close();
    });

    draw();
    document.body.appendChild(modal);
}
