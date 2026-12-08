/**
 * 「连接 → ComfyUI」页里的 SSH 隐私实例面板。
 * 通过 SSH 在云算力机的内存盘（/dev/shm）里启动专用 ComfyUI，成品、参考图、临时文件都不写远端硬盘。
 * 面板自己管理渲染与状态，宿主页面重绘时重新挂载即可，输入中的内容保存在 draft 里不会丢。
 */
import { t } from '../i18n.js';
import { store } from '../state.js';
import { studioApi } from '../api.js';
import { escapeHtml } from '../canvas-utils.js';
import { icon } from '../icons.js';
import { showToast } from '../ui-kit.js';
import { syncClientUrls } from '../queue-engine.js';

const PREV_KEY = 'qin_comfy_private_prev_urls';
const URL_SLOTS = {
    image: { get label() { return t('生图端', 'Image endpoint'); }, get: c => c.comfyUrl, set: (c, v) => { c.comfyUrl = v; } },
    video: { get label() { return t('视频端', 'Video endpoint'); }, get: c => c.video?.comfyUrl, set: (c, v) => { c.video.comfyUrl = v; } },
    director: { get label() { return t('精修端', 'Refinement endpoint'); }, get: c => c.director?.comfyUrl, set: (c, v) => { c.director.comfyUrl = v; } },
};

let view = null; // 最近一次服务端状态
let denied = '';
let draft = {};
let busy = '';
let logText = '';

export function renderComfyPrivatePanel() {
    return '<section class="qin-box" id="eng_cp_panel" aria-live="polite"></section>';
}

function field(label, name, value, { type = 'text', placeholder = '', wide = false, hint = '' } = {}) {
    return `<label class="qin-field" ${wide ? 'style="grid-column: 1 / -1;"' : ''}>
        <span>${escapeHtml(label)}</span>
        <input class="qin-input mono" data-cp="${name}" type="${type}" value="${escapeHtml(value ?? '')}" placeholder="${escapeHtml(placeholder)}"
            ${type === 'password' ? 'autocomplete="new-password"' : 'spellcheck="false" autocomplete="off"'} />
        ${hint ? `<small class="qin-meta-dim">${escapeHtml(hint)}</small>` : ''}
    </label>`;
}

const STATUS_TEXT = {
    get stopped() { return [t('未运行', 'Stopped'), '']; },
    get starting() { return [t('启动中…', 'Starting…'), 'warn']; },
    get running() { return [t('运行中', 'Running'), 'ok']; },
    get stopping() { return [t('清理中…', 'Cleaning up…'), 'warn']; },
    get error() { return [t('出错', 'Error'), 'bad']; },
};

function formValue(name) {
    if (draft[name] !== undefined) return draft[name];
    const saved = view?.config || {};
    if (name === 'extraArgs') return (saved.extraArgs || []).join(' ');
    return saved[name] ?? '';
}

function paint(host) {
    if (denied) {
        host.innerHTML = `<div class="qin-field-bar"><span>${t("ComfyUI 隐私实例（SSH 内存盘）", "Private ComfyUI instance (SSH RAM disk)")}</span></div>
            <p class="qin-meta-dim">${escapeHtml(denied)}</p>`;
        return;
    }
    const status = view?.status || 'stopped';
    const [statusLabel] = STATUS_TEXT[status] || STATUS_TEXT.stopped;
    const running = status === 'running';
    const orphan = Boolean(view?.orphan);
    const locked = running || status === 'starting' || status === 'stopping' || orphan || Boolean(busy);
    const disabled = locked ? 'disabled' : '';
    host.innerHTML = `
        <div class="qin-field-bar">
            <span>${t("ComfyUI 隐私实例（SSH · 内存盘 · 不落盘）", "Private ComfyUI instance (SSH · RAM disk · no disk writes)")}</span>
            <span class="qin-meta-dim" data-cp-status>${escapeHtml(busy || statusLabel)}</span>
        </div>
        <p class="qin-meta-dim" style="margin:6px 0 10px;">
            ${t("与上面的「普通模式」二选一：普通模式直接填端口；这里通过 SSH 在云机的内存盘（/dev/shm）里启动一个专用 ComfyUI，\n            参考图、成品、临时文件和用户设置都只存在内存里，停止或云机重启后消失，并且不在 PNG 里写入提示词与工作流。\n            原有的 ComfyUI 不受影响（默认用 8199 端口，不与 8188 冲突）。", "Choose normal mode above or private mode here. Private mode starts dedicated ComfyUI over SSH on the cloud machine RAM disk (/dev/shm). References, outputs, temporary files and settings live in memory and disappear after stopping or rebooting. PNGs omit prompts and workflows. Original ComfyUI is unaffected (default port 8199 avoids 8188).")}
        </p>
        ${orphan ? `<p class="qin-meta-dim" style="color:var(--warn,#d8a03a);">${t("上次的隐私实例没有确认清理干净（", "Cleanup of the previous private instance is unconfirmed (")}${escapeHtml(view.dir || '')}${t("）。\n            请在下方填好 SSH 信息后点「停止并清除」，工作室会重新连接并删除它。", "). Fill SSH details below and choose Stop & clear to reconnect and remove it.")}</p>` : ''}
        ${view?.lastError ? `<pre class="qin-meta-dim" style="white-space:pre-wrap;color:var(--danger,#e06c75);margin:6px 0;">${escapeHtml(view.lastError)}</pre>` : ''}
        <div class="qin-three-col">
            ${field(t('SSH 主机', "SSH host"), 'sshHost', formValue('sshHost'), { placeholder: t('主机名、IP 或 OpenSSH Host 别名', "Hostname, IP address or OpenSSH Host alias") })}
            ${field(t('SSH 端口', "SSH port"), 'sshPort', formValue('sshPort'), { type: 'number', placeholder: t('按 SSH 配置', "Use SSH config") })}
            ${field(t('SSH 用户', "SSH user"), 'sshUser', formValue('sshUser'), { placeholder: t('可沿用 SSH 配置', "Use SSH config") })}
            ${field(t('SSH 密码（不会保存）', "SSH password (not saved)"), 'password', draft.password ?? '', { type: 'password', placeholder: t('密钥认证时留空', "Leave blank for key authentication") })}
            ${field(t('SSH 私钥路径', "SSH private key path"), 'identityFile', formValue('identityFile'), { placeholder: t('可选', "Optional") })}
            ${field(t('主机指纹（SHA256:…）', "Host fingerprint (SHA256:…)"), 'hostFingerprint', formValue('hostFingerprint'), { placeholder: t('已在 known_hosts 时可留空', "Leave blank if already in known_hosts") })}
            ${field(t('远端 ComfyUI 目录（含 main.py）', "Remote ComfyUI directory (containing main.py)"), 'comfyDir', formValue('comfyDir'), { placeholder: t('例如 /root/ComfyUI 或 ~/ComfyUI', "e.g. /root/ComfyUI or ~/ComfyUI") })}
            ${field(t('环境激活脚本', "Environment activation script"), 'environment', formValue('environment'), { placeholder: t('可选，例如 ~/venv/bin/activate', "Optional, e.g. ~/venv/bin/activate") })}
            ${field(t('Python 命令', "Python command"), 'python', formValue('python') || 'python3', { placeholder: 'python3', hint: t('云机用 conda 时请填完整路径，例如 /root/miniconda3/bin/python', "Enter the full path when using conda, e.g. /root/miniconda3/bin/python") })}
            ${field(t('远端 ComfyUI 端口', "Remote ComfyUI port"), 'remotePort', formValue('remotePort') || 8199, { type: 'number', hint: t('避开原有 ComfyUI 的 8188', "Avoid original ComfyUI port 8188") })}
            ${field(t('本机转发端口', "Local forwarding port"), 'localPort', formValue('localPort') || 8290, { type: 'number', hint: t('工作室访问 http://127.0.0.1:此端口', "Studio connects to http://127.0.0.1:this-port") })}
            ${field(t('内存盘最小剩余（MiB）', "Minimum free RAM disk space (MiB)"), 'minFreeMiB', formValue('minFreeMiB') || 512, { type: 'number', hint: t('不够则拒绝启动', "Startup refused if space is insufficient") })}
            ${field(t('额外启动参数（可选）', "Extra startup parameters (optional)"), 'extraArgs', formValue('extraArgs'), { wide: true, placeholder: t('例如 --fp16-vae --lowvram（目录、端口、监听由隐私模式自动管理）', "e.g. --fp16-vae --lowvram (directory, port and listening are managed by private mode)") })}
        </div>
        <div class="qin-ep-actions" style="margin-top:10px;display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
            <button type="button" class="qin-btn qin-btn-primary" data-cp-act="start" ${disabled}>${icon('play', 14)} ${t("启动隐私实例", "Start private instance")}</button>
            <button type="button" class="qin-btn is-danger" data-cp-act="stop" ${busy || (!running && !orphan) ? 'disabled' : ''}>${icon('trash', 14)} ${t("停止并清除", "Stop & clear")}</button>
            <button type="button" class="qin-btn" data-cp-act="refresh" ${busy ? 'disabled' : ''}>${icon('refresh', 14)} ${t("检查状态", "Check status")}</button>
            <button type="button" class="qin-btn" data-cp-act="log" ${running && !busy ? '' : 'disabled'}>${t("查看远端日志", "View remote logs")}</button>
        </div>
        ${running ? `
        <div class="qin-box" style="margin-top:10px;">
            <div class="qin-meta-dim">${t("内存目录：", "RAM directory: ")}<code>${escapeHtml(view.dir)}</code> ${t("· 本机地址：", "· Local URL: ")}<code>${escapeHtml(view.url)}</code>
                ${t("· 启动于", "· Started at")} ${escapeHtml(new Date(view.startedAt).toLocaleString())}${view.freeBytes != null ? t(` · 启动时内存盘剩余 ${Math.floor(view.freeBytes / 1048576)} MiB`, t.format` · RAM disk free at startup: ${Math.floor(view.freeBytes / 1048576)} MiB`) : ''}</div>
            ${view.remoteAlive === false ? t('<div class="qin-meta-dim" style="color:var(--danger,#e06c75);">远端进程未响应或 SSH 连接已断开，请点「停止并清除」。</div>', "<div class=\"qin-meta-dim\" style=\"color:var(--danger,#e06c75);\">Remote process is unresponsive or SSH disconnected. Choose Stop &amp; clear.</div>") : ''}
            <div class="qin-ep-actions" style="margin-top:8px;display:flex;flex-wrap:wrap;gap:8px;">
                ${Object.entries(URL_SLOTS).map(([key, slot]) => `<button type="button" class="qin-btn-xs" data-cp-use="${key}">${t(`设为${slot.label}地址`, t.format`Set ${slot.label.toLowerCase()} URL`)}</button>`).join('')}
            </div>
        </div>` : ''}
        ${logText ? `<pre class="qin-meta-dim mono" style="max-height:200px;overflow:auto;white-space:pre-wrap;margin-top:8px;">${escapeHtml(logText)}</pre>` : ''}
        <p class="qin-meta-dim" style="margin-top:10px;">
            ${t("说明：模型文件仍在云机硬盘上（只读资源）；工作室本机的素材库仍会保存成品；云厂商宿主机理论上仍可读内存，\n            这里保证的是「数据不留在硬盘上」。内存盘较小的云容器请先调大共享内存。关闭工作室不会自动清理远端，下次打开这里点「停止并清除」即可。", "Model files remain on cloud machine disk as read-only resources. Outputs are saved to the local Studio media library. The cloud host may still read memory. This mode keeps data off remote disk. Increase shared memory size on small containers. Closing Studio does not automatically clean up remote instances. Open this panel and choose Stop & clear.")}
        </p>`;
}

function readPayload(host) {
    const payload = {};
    host.querySelectorAll('[data-cp]').forEach(input => { payload[input.dataset.cp] = input.value.trim(); });
    return payload;
}

function rememberAndApply(slotKey) {
    const slot = URL_SLOTS[slotKey];
    const prev = JSON.parse(sessionStorage.getItem(PREV_KEY) || '{}');
    if (!(slotKey in prev)) prev[slotKey] = slot.get(store.config) || '';
    sessionStorage.setItem(PREV_KEY, JSON.stringify(prev));
    store.updateConfig(c => slot.set(c, view.url), { immediate: true });
    syncClientUrls();
    showToast(t(`${slot.label}已指向隐私实例；停止后会自动改回原地址`, t.format`${slot.label} now points to the private instance. Its original URL will be restored on stop.`), 'success');
}

function restoreUrls(privateUrl) {
    const prev = JSON.parse(sessionStorage.getItem(PREV_KEY) || '{}');
    const restored = [];
    for (const [key, original] of Object.entries(prev)) {
        const slot = URL_SLOTS[key];
        if (slot && slot.get(store.config) === privateUrl) {
            store.updateConfig(c => slot.set(c, original), { immediate: true });
            restored.push(slot.label);
        }
    }
    sessionStorage.removeItem(PREV_KEY);
    if (restored.length) { syncClientUrls(); showToast(t(`${restored.join('、')}地址已改回原来的值`, t.format`Original URLs restored for ${restored.join(', ')}`), 'info'); }
}

async function refresh(host, { probe = false } = {}) {
    try {
        view = await studioApi.comfyPrivateState(probe);
        denied = '';
    } catch (error) {
        if (error.status === 403) denied = t('此功能需要从工作室主机直连并使用管理员账号。容器桥接部署需要配置主机地址授权。', "This feature requires a direct connection from Studio host and an administrator account. Bridge deployments require host address authorization.");
        else if (error.status !== 401) showToast(t(`读取隐私实例状态失败：${error.message}`, t.format`Failed to read private instance status: ${error.message}`), 'error');
    }
    if (host.isConnected) paint(host);
}

async function run(host, label, task, successMessage) {
    busy = label;
    paint(host);
    try {
        view = await task();
        if (successMessage) showToast(successMessage, 'success');
    } catch (error) {
        showToast(error.message.split('\n')[0], 'error');
        await refresh(host);
        if (!view?.lastError) view = { ...(view || {}), lastError: error.message };
    } finally {
        busy = '';
        if (host.isConnected) paint(host);
    }
}

export function bindComfyPrivatePanel(root) {
    const host = root.querySelector('#eng_cp_panel');
    if (!host) return;
    paint(host);
    refresh(host);
    host.addEventListener('input', event => {
        const name = event.target?.dataset?.cp;
        if (name) draft[name] = event.target.value;
    });
    host.addEventListener('click', async event => {
        const use = event.target.closest('[data-cp-use]');
        if (use && view?.url) return rememberAndApply(use.dataset.cpUse);
        const act = event.target.closest('[data-cp-act]')?.dataset.cpAct;
        if (!act || busy) return;
        if (act === 'refresh') return refresh(host, { probe: true });
        if (act === 'log') {
            try { logText = (await studioApi.comfyPrivateLog()).log || t('（暂无日志）', "(No logs yet)"); } catch (error) { showToast(error.message, 'error'); }
            return paint(host);
        }
        const payload = readPayload(host);
        if (act === 'start') {
            if (!payload.sshHost || !payload.comfyDir) return showToast(t('请先填写 SSH 主机和远端 ComfyUI 目录', "Enter the SSH host and remote ComfyUI directory first"), 'warn');
            logText = '';
            await run(host, t('启动中，最长约 2.5 分钟…', "Starting, up to about 2.5 minutes…"), () => studioApi.comfyPrivateStart(payload), t('隐私实例已就绪', "Private instance ready"));
            draft.password = '';
        } else if (act === 'stop') {
            if (!confirm(t('将终止远端隐私 ComfyUI 并删除内存盘中的全部数据（参考图、成品、临时文件），确定吗？', "Stop remote private ComfyUI and delete all RAM disk data (references, outputs and temporary files)?"))) return;
            const privateUrl = view?.url;
            await run(host, t('清理中…', "Cleaning up…"), () => studioApi.comfyPrivateStop({ password: payload.password }), t('已停止并清除远端内存数据', "Remote RAM data cleared and instance stopped"));
            draft.password = '';
            logText = '';
            if (privateUrl) restoreUrls(privateUrl);
        }
    });
}
