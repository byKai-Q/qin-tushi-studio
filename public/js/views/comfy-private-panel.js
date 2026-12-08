/**
 * 「连接 → ComfyUI」页里的 SSH 隐私实例面板。
 * 通过 SSH 在云算力机的内存盘（/dev/shm）里启动专用 ComfyUI，成品、参考图、临时文件都不写远端硬盘。
 * 面板自己管理渲染与状态，宿主页面重绘时重新挂载即可，输入中的内容保存在 draft 里不会丢。
 */
import { store } from '../state.js';
import { studioApi } from '../api.js';
import { escapeHtml } from '../canvas-utils.js';
import { icon } from '../icons.js';
import { showToast } from '../ui-kit.js';
import { syncClientUrls } from '../queue-engine.js';

const PREV_KEY = 'qin_comfy_private_prev_urls';
const URL_SLOTS = {
    image: { label: '生图端', get: c => c.comfyUrl, set: (c, v) => { c.comfyUrl = v; } },
    video: { label: '视频端', get: c => c.video?.comfyUrl, set: (c, v) => { c.video.comfyUrl = v; } },
    director: { label: '精修端', get: c => c.director?.comfyUrl, set: (c, v) => { c.director.comfyUrl = v; } },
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
    stopped: ['未运行', ''], starting: ['启动中…', 'warn'], running: ['运行中', 'ok'], stopping: ['清理中…', 'warn'], error: ['出错', 'bad'],
};

function formValue(name) {
    if (draft[name] !== undefined) return draft[name];
    const saved = view?.config || {};
    if (name === 'extraArgs') return (saved.extraArgs || []).join(' ');
    return saved[name] ?? '';
}

function paint(host) {
    if (denied) {
        host.innerHTML = `<div class="qin-field-bar"><span>ComfyUI 隐私实例（SSH 内存盘）</span></div>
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
            <span>ComfyUI 隐私实例（SSH · 内存盘 · 不落盘）</span>
            <span class="qin-meta-dim" data-cp-status>${escapeHtml(busy || statusLabel)}</span>
        </div>
        <p class="qin-meta-dim" style="margin:6px 0 10px;">
            与上面的「普通模式」二选一：普通模式直接填端口；这里通过 SSH 在云机的内存盘（/dev/shm）里启动一个专用 ComfyUI，
            参考图、成品、临时文件和用户设置都只存在内存里，停止或云机重启后消失，并且不在 PNG 里写入提示词与工作流。
            原有的 ComfyUI 不受影响（默认用 8199 端口，不与 8188 冲突）。
        </p>
        ${orphan ? `<p class="qin-meta-dim" style="color:var(--warn,#d8a03a);">上次的隐私实例没有确认清理干净（${escapeHtml(view.dir || '')}）。
            请在下方填好 SSH 信息后点「停止并清除」，工作室会重新连接并删除它。</p>` : ''}
        ${view?.lastError ? `<pre class="qin-meta-dim" style="white-space:pre-wrap;color:var(--danger,#e06c75);margin:6px 0;">${escapeHtml(view.lastError)}</pre>` : ''}
        <div class="qin-three-col">
            ${field('SSH 主机', 'sshHost', formValue('sshHost'), { placeholder: '主机名、IP 或 OpenSSH Host 别名' })}
            ${field('SSH 端口', 'sshPort', formValue('sshPort'), { type: 'number', placeholder: '按 SSH 配置' })}
            ${field('SSH 用户', 'sshUser', formValue('sshUser'), { placeholder: '可沿用 SSH 配置' })}
            ${field('SSH 密码（不会保存）', 'password', draft.password ?? '', { type: 'password', placeholder: '密钥认证时留空' })}
            ${field('SSH 私钥路径', 'identityFile', formValue('identityFile'), { placeholder: '可选' })}
            ${field('主机指纹（SHA256:…）', 'hostFingerprint', formValue('hostFingerprint'), { placeholder: '已在 known_hosts 时可留空' })}
            ${field('远端 ComfyUI 目录（含 main.py）', 'comfyDir', formValue('comfyDir'), { placeholder: '例如 /root/ComfyUI 或 ~/ComfyUI' })}
            ${field('环境激活脚本', 'environment', formValue('environment'), { placeholder: '可选，例如 ~/venv/bin/activate' })}
            ${field('Python 命令', 'python', formValue('python') || 'python3', { placeholder: 'python3', hint: '云机用 conda 时请填完整路径，例如 /root/miniconda3/bin/python' })}
            ${field('远端 ComfyUI 端口', 'remotePort', formValue('remotePort') || 8199, { type: 'number', hint: '避开原有 ComfyUI 的 8188' })}
            ${field('本机转发端口', 'localPort', formValue('localPort') || 8290, { type: 'number', hint: '工作室访问 http://127.0.0.1:此端口' })}
            ${field('内存盘最小剩余（MiB）', 'minFreeMiB', formValue('minFreeMiB') || 512, { type: 'number', hint: '不够则拒绝启动' })}
            ${field('额外启动参数（可选）', 'extraArgs', formValue('extraArgs'), { wide: true, placeholder: '例如 --fp16-vae --lowvram（目录、端口、监听由隐私模式自动管理）' })}
        </div>
        <div class="qin-ep-actions" style="margin-top:10px;display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
            <button type="button" class="qin-btn qin-btn-primary" data-cp-act="start" ${disabled}>${icon('play', 14)} 启动隐私实例</button>
            <button type="button" class="qin-btn is-danger" data-cp-act="stop" ${busy || (!running && !orphan) ? 'disabled' : ''}>${icon('trash', 14)} 停止并清除</button>
            <button type="button" class="qin-btn" data-cp-act="refresh" ${busy ? 'disabled' : ''}>${icon('refresh', 14)} 检查状态</button>
            <button type="button" class="qin-btn" data-cp-act="log" ${running && !busy ? '' : 'disabled'}>查看远端日志</button>
        </div>
        ${running ? `
        <div class="qin-box" style="margin-top:10px;">
            <div class="qin-meta-dim">内存目录：<code>${escapeHtml(view.dir)}</code> · 本机地址：<code>${escapeHtml(view.url)}</code>
                · 启动于 ${escapeHtml(new Date(view.startedAt).toLocaleString())}${view.freeBytes != null ? ` · 启动时内存盘剩余 ${Math.floor(view.freeBytes / 1048576)} MiB` : ''}</div>
            ${view.remoteAlive === false ? '<div class="qin-meta-dim" style="color:var(--danger,#e06c75);">远端进程未响应或 SSH 连接已断开，请点「停止并清除」。</div>' : ''}
            <div class="qin-ep-actions" style="margin-top:8px;display:flex;flex-wrap:wrap;gap:8px;">
                ${Object.entries(URL_SLOTS).map(([key, slot]) => `<button type="button" class="qin-btn-xs" data-cp-use="${key}">设为${slot.label}地址</button>`).join('')}
            </div>
        </div>` : ''}
        ${logText ? `<pre class="qin-meta-dim mono" style="max-height:200px;overflow:auto;white-space:pre-wrap;margin-top:8px;">${escapeHtml(logText)}</pre>` : ''}
        <p class="qin-meta-dim" style="margin-top:10px;">
            说明：模型文件仍在云机硬盘上（只读资源）；工作室本机的素材库仍会保存成品；云厂商宿主机理论上仍可读内存，
            这里保证的是「数据不留在硬盘上」。内存盘较小的云容器请先调大共享内存。关闭工作室不会自动清理远端，下次打开这里点「停止并清除」即可。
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
    showToast(`${slot.label}已指向隐私实例；停止后会自动改回原地址`, 'success');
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
    if (restored.length) { syncClientUrls(); showToast(`${restored.join('、')}地址已改回原来的值`, 'info'); }
}

async function refresh(host, { probe = false } = {}) {
    try {
        view = await studioApi.comfyPrivateState(probe);
        denied = '';
    } catch (error) {
        if (error.status === 403) denied = '仅限在工作室所在的电脑上、用管理员账号使用此功能（它等同于授予远端命令执行权限）。';
        else if (error.status !== 401) showToast(`读取隐私实例状态失败：${error.message}`, 'error');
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
            try { logText = (await studioApi.comfyPrivateLog()).log || '（暂无日志）'; } catch (error) { showToast(error.message, 'error'); }
            return paint(host);
        }
        const payload = readPayload(host);
        if (act === 'start') {
            if (!payload.sshHost || !payload.comfyDir) return showToast('请先填写 SSH 主机和远端 ComfyUI 目录', 'warn');
            logText = '';
            await run(host, '启动中，最长约 2.5 分钟…', () => studioApi.comfyPrivateStart(payload), '隐私实例已就绪');
            draft.password = '';
        } else if (act === 'stop') {
            if (!confirm('将终止远端隐私 ComfyUI 并删除内存盘中的全部数据（参考图、成品、临时文件），确定吗？')) return;
            const privateUrl = view?.url;
            await run(host, '清理中…', () => studioApi.comfyPrivateStop({ password: payload.password }), '已停止并清除远端内存数据');
            draft.password = '';
            logText = '';
            if (privateUrl) restoreUrls(privateUrl);
        }
    });
}
