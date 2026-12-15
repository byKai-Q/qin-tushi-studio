import { studioApi } from '../api.js';
import { t } from '../i18n.js';
import { setTrustNoticeHandler, notifyBlockedOrigin } from '../core/trust-notice.js';
import { showToast } from '../ui-kit.js';

const pending = new Set();
let active = '';
let trusted = null;

function loadOrigins() {
    return trusted ??= studioApi.agentTrustedOrigins().catch(error => {
        trusted = null;
        throw error;
    });
}

export function invalidateOrigins() {
    trusted = null;
}

export function installTrustDialogs() {
    function next() {
        if (active || !pending.size) return;
        const origin = active = pending.values().next().value;
        pending.delete(origin);
        const dialog = document.createElement('dialog');
        dialog.id = 'qin_trust_dialog';
        dialog.setAttribute('aria-labelledby', 'qin_trust_title');
        dialog.innerHTML = `
            <h2 id="qin_trust_title">${t('此地址尚未授信', 'Untrusted service address')}</h2>
            <code></code>
            <p>${t('工作室会拦截发往此地址的请求。请核对协议、域名和端口。', 'Studio blocks requests to this address. Verify the protocol, host and port.')}</p>
            <p>${t('信任后，整个工作室都能连接这个来源，后续请求可能包含密钥、提示词或素材。请只信任你确认可靠的服务。', 'Trust applies to the entire studio. Future requests may include keys, prompts or media. Trust only services you know.')}</p>
            <p>${t('可在「连接 → AI 伙伴 → 信任来源」管理。不会自动重试。', 'Manage under Connections → AI assistant → Trusted sources. No automatic retry.')}</p>
            <div role="status">${t('正在检查管理权限…', 'Checking permissions…')}</div>
            <footer>
                <button type="button" class="qin-btn" data-trust-close autofocus>${t('关闭', 'Close')}</button>
                <button type="button" class="qin-btn qin-btn-primary" data-trust-confirm disabled>${t('信任此来源', 'Trust this origin')}</button>
            </footer>`;
        dialog.querySelector('code').textContent = origin;
        const notice = dialog.querySelector('[role=status]');
        const confirm = dialog.querySelector('[data-trust-confirm]');
        const close = dialog.querySelector('[data-trust-close]');
        close.onclick = () => dialog.close();
        dialog.oncancel = event => { if (close.disabled) event.preventDefault(); };
        dialog.onclose = () => {
            dialog.remove();
            active = '';
            next();
        };
        document.body.append(dialog);
        dialog.showModal();
        invalidateOrigins();
        loadOrigins().then(({ builtin, custom, canEdit }) => {
            if ([...builtin, ...custom].includes(origin)) {
                dialog.querySelector('h2').textContent = t('此来源已授信', 'Already trusted');
                notice.textContent = t('请关闭窗口后手动重试。', 'Close and retry manually.');
            } else if (canEdit) {
                notice.textContent = '';
                confirm.disabled = false;
            } else {
                confirm.hidden = true;
                notice.textContent = t('只有管理员可以授信，请将上面的地址发给管理员。', 'Only an administrator can grant trust. Share this address with them.');
            }
        }).catch(error => { notice.textContent = error.message; });
        confirm.onclick = async () => {
            confirm.disabled = close.disabled = true;
            notice.textContent = t('正在保存…', 'Saving…');
            try {
                await studioApi.agentAddTrustedOrigin(origin);
                invalidateOrigins();
                document.querySelectorAll('[data-trust-origin]').forEach(hint => {
                    if (hint.dataset.trustOrigin === origin) hint.hidden = true;
                });
                window.dispatchEvent(new CustomEvent('studio-origin-trusted', { detail: origin }));
                dialog.close();
                showToast(t('来源已授信，请手动重试原操作。', 'Origin trusted. Retry manually.'), 'success');
            } catch (error) {
                notice.textContent = error.message;
                confirm.disabled = close.disabled = false;
            }
        };
    }
    setTrustNoticeHandler(origin => {
        if (active === origin) return;
        pending.add(origin);
        next();
    });
}

// 在填写服务地址时就提示。普通参考图片链接及按已保存档案授权的中转不需要全局授信。
export function bindTrustHints(root, enabled = () => true) {
    const fields = root.querySelectorAll('#llm_p_url, #eng_img_url, #eng_vid_url, #eng_dir_url, #nai_api_url, #dir_cfg_baseurl, #agent_cfg_custom_url, #vid_comfy_url, input[name="comfyUrl"]');
    const refreshers = [];
    for (const input of fields) {
        const hint = document.createElement('button');
        hint.type = 'button';
        hint.className = 'qin-trust-hint';
        hint.hidden = true;
        input.after(hint);
        async function refresh() {
            hint.hidden = true;
            const text = input.value.trim();
            if (!text || !enabled()) return;
            let url;
            try {
                const prefix = input.id === 'nai_api_url' ? 'https://' : 'http://';
                if (['llm_p_url', 'dir_cfg_baseurl'].includes(input.id) && !/^https?:\/\//i.test(text)) return;
                url = new URL(/^https?:\/\//i.test(text) ? text : prefix + text);
                if (url.username || url.password) return;
            } catch { return; }
            const list = await loadOrigins().catch(() => null);
            if (!input.isConnected || !enabled() || text !== input.value.trim() || !list || [...list.builtin, ...list.custom].includes(url.origin)) return;
            hint.textContent = t('未授信，点击查看并处理', 'Untrusted. Review address') + ' · ' + url.origin;
            hint.dataset.trustOrigin = url.origin;
            hint.onclick = () => notifyBlockedOrigin(url.origin);
            hint.hidden = false;
        }
        input.addEventListener('input', refresh);
        refreshers.push(refresh);
        refresh();
    }
    return () => refreshers.forEach(refresh => refresh());
}
