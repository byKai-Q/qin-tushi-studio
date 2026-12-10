import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteJson } from './private-files.mjs';

export const ACTION_INSTRUCTIONS = '权限由工作室用户切换。1 全手动：每项操作先逐条放行。2 半自动（默认）：查询、图内调参与隔离试跑可直接执行；下载、安装、文件写改删、启动参数与重启先放行。3 一切放行：在已有算力权限内自主执行。4 一切放行＋风控：只有命中高危规则才由独立模型判断通行或暂停。收到 approval_required 时向用户展示原因和确认入口。用 action_status 查询后台任务。对可能重试的调用设置唯一 request_key，重连重试时沿用该值。';

const DEFAULT = { mode: 2, version: 0, sentinelProfileId: '', sentinelModel: '' };
const APPROVAL_MS = 15 * 60_000;
const RETAIN_MS = 60 * 60_000;
const MAX_HISTORY = 200;
const PREVIEW_BYTES = 48 * 1024 * 1024;
const FINISHED = new Set(['completed', 'failed', 'cancelled', 'rejected', 'expired', 'stale', 'risk_paused']);

export function actionRevision(ctx, name) {
    const graphTools = /^(workflow_|comfy_resolve_dependencies)/;
    const graph = graphTools.test(name) ? ctx.session?.graph || {} : null;
    return crypto.createHash('sha256').update(JSON.stringify([ctx.comfyBase, ctx.session?.id, graph])).digest('hex');
}

const redactArgument = /(?:token|secret|password|api[_-]?key|authorization|graph_json)/i;
export function summarizeActionArgs(args) {
    const safe = (value, depth = 0) => {
        if (depth > 5) return '…';
        if (typeof value === 'string') return value.slice(0, 320).replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1');
        if (Array.isArray(value)) return value.slice(0, 16).map(item => safe(item, depth + 1));
        if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 24).map(([key, item]) => [key, redactArgument.test(key) ? '…' : safe(item, depth + 1)]));
        return value;
    };
    return safe(args);
}

function resultFor(action) {
    const { action_id, status, mode, session_id, name, label, target, effect, reason, changes, impact, verification, matched_rules, risk, progress, created_at, updated_at, detached, review_status, review_message, review_reply_id, media } = action;
    const result = { action_id, status, mode, session_id, name, label, target, effect, reason, changes, impact, verification, matched_rules, risk, progress, created_at, updated_at, background: detached || undefined, review_status, review_message, review_reply_id, media };
    if (status === 'approval_required') result.approval_path = `/?agentAction=${encodeURIComponent(action_id)}`;
    if (action.result) result.result = action.result;
    if (action.message) result.message = action.message;
    return result;
}

export function createAgentActions(storage, { review } = {}) {
    const workspaces = new Map();

    function workspace(uid) {
        if (!workspaces.has(uid)) {
            const file = path.join(storage.userPaths(uid).root, 'agent', 'permissions.json');
            const initial = fs.readFile(file, 'utf8').then(JSON.parse).catch(error => {
                if (error.code !== 'ENOENT') throw error;
                return DEFAULT;
            });
            workspaces.set(uid, { file, settings: initial, actions: new Map(), previews: new Map() });
        }
        return workspaces.get(uid);
    }

    function prune(state) {
        const cutoff = Date.now() - RETAIN_MS;
        for (const [id, action] of state.actions) {
            if (FINISHED.has(action.status) && !['queued', 'running'].includes(action.review_status) && (action.updated_at < cutoff || state.actions.size > MAX_HISTORY)) state.actions.delete(id);
        }
        for (const [id, preview] of state.previews) {
            if (preview.createdAt < cutoff) state.previews.delete(id);
        }
    }

    function publish(action, status, extras = {}) {
        Object.assign(action, { status, updated_at: Math.max(Date.now(), (action.updated_at || 0) + 1), ...extras });
        const event = resultFor(action);
        action.emit?.({ type: 'action', action: event });
        return event;
    }

    async function requestApproval(action) {
        const choice = new Promise(resolve => {
            action.resolveDecision = resolve;
        });
        const onAbort = () => action.resolveDecision?.({ decision: 'cancelled' });
        const timer = setTimeout(() => action.resolveDecision?.({ decision: 'expired' }), APPROVAL_MS);
        timer.unref();
        action.signal.addEventListener('abort', onAbort, { once: true });
        publish(action, 'approval_required');
        if (action.signal.aborted) onAbort();
        try {
            return await choice;
        } finally {
            clearTimeout(timer);
            action.signal.removeEventListener('abort', onAbort);
            delete action.resolveDecision;
        }
    }

    async function adjudicate(state, action) {
        let consent;
        let reviewed;
        for (;;) {
            action.signal.throwIfAborted();
            const settings = await state.settings;
            action.mode = settings.mode;
            const requiresApproval = settings.mode === 1 || (settings.mode === 2 && action.requireSemiApproval);
            if (requiresApproval && consent?.version !== settings.version) {
                consent = await requestApproval(action);
                if (consent.decision === 'policy_changed') continue;
                if (consent.decision !== 'approve') return consent.decision;
                continue;
            }
            if (settings.mode === 4 && action.matched_rules.length && reviewed !== settings.version) {
                let risk;
                try {
                    risk = review && await review(action.uid, settings, { ...resultFor(action), user_intent: action.userIntent }, action.signal);
                } catch (error) {
                    if (action.signal.aborted) throw error;
                    risk = { decision: 'pause', reason: '独立决策模型未能完成复核，请检查哨兵模型配置后重试。' };
                }
                if (!risk || !['allow', 'pause'].includes(risk.decision)) risk = { decision: 'pause', reason: '请配置独立的风控哨兵模型后重试。' };
                if ((await state.settings).version !== settings.version) continue;
                action.risk = risk;
                reviewed = settings.version;
                if (risk.decision === 'pause') return 'risk_paused';
                continue;
            }
            action.policyVersion = settings.version;
            return 'ready';
        }
    }

    async function perform(state, action, ctx, execute, deferred) {
        try {
            let outcome = await adjudicate(state, action);
            if (outcome !== 'ready') return publish(action, outcome);
            if (deferred) publish(action, 'queued');
            const start = async () => {
                // 排队期间用户可能切档，或者更换工作流与算力端。
                while ((await state.settings).version !== action.policyVersion) {
                    outcome = await adjudicate(state, action);
                    if (outcome !== 'ready') return publish(action, outcome);
                }
                if (action.revision !== actionRevision(ctx, action.name)) return publish(action, 'stale', { message: '工作流或算力端已变化，请重新发起该操作。' });
                action.signal.throwIfAborted();
                publish(action, 'running');
                const result = await execute({ signal: action.signal, context: ctx, report: event => {
                    if (event.type === 'media' && action.detached) {
                        const media = action.media || [];
                        if (!media.some(item => item.id === event.item?.id)) publish(action, action.status, { media: [...media, event.item] });
                    } else if (action.status === 'running') {
                        publish(action, 'running', { progress: event });
                    }
                } });
                if (deferred) await ctx.recordDeferredResult?.(result);
                if (ctx.actionDelivery === 'mcp' && ctx.pendingImages?.length) {
                    action.images = (ctx.pendingImages || []).slice(0, 1).map(img => ({ type: 'image', data: img.base64, mimeType: img.mime }));
                    const recentImages = [...state.actions.values()].filter(item => item.images?.length).reverse();
                    let retained = 0;
                    for (const entry of recentImages) {
                        retained += entry.images[0].data.length;
                        if (retained > PREVIEW_BYTES) delete entry.images;
                    }
                }
                const status = result.status === 'cancelled' ? 'cancelled' : result.ok ? 'completed' : 'failed';
                return publish(action, status, { result, ...(result.message ? { message: result.message } : {}) });
            };
            return deferred && ctx.withDeferredAction ? await ctx.withDeferredAction(start, action.background) : await start();
        } catch (error) {
            return publish(action, action.signal.aborted ? 'cancelled' : 'failed', { message: action.signal.aborted ? '操作已停止。' : String(error?.message || error) });
        } finally {
            delete action.resolveDecision;
            delete action.emit;
            if (action.detached) {
                if (['cancelled', 'rejected'].includes(action.status)) publish(action, action.status, { review_status: 'skipped' });
                else ctx.onActionFinished?.(resultFor(action));
            }
        }
    }

    return {
        settings: uid => workspace(uid).settings,
        async changeSettings(uid, input) {
            const state = workspace(uid);
            const next = state.settings.then(async previous => {
                const mode = input.mode ?? previous.mode;
                if (![1, 2, 3, 4].includes(mode)) throw new Error('请选择有效的权限档位。');
                if (previous.mode < 3 && mode >= 3 && input.confirmHigh !== true) throw new Error('进入一切放行档位需要用户二次确认。');
                const sentinelProfileId = typeof input.sentinelProfileId === 'string' ? input.sentinelProfileId.trim().slice(0, 128) : previous.sentinelProfileId;
                const sentinelModel = typeof input.sentinelModel === 'string' ? input.sentinelModel.trim().slice(0, 180) : previous.sentinelModel;
                if (mode === previous.mode && sentinelProfileId === previous.sentinelProfileId && sentinelModel === previous.sentinelModel) return previous;
                const updated = { mode, version: previous.version + 1, sentinelProfileId, sentinelModel };
                await atomicWriteJson(state.file, updated);
                for (const action of state.actions.values()) {
                    if (action.status !== 'approval_required' || !action.resolveDecision) continue;
                    const resolve = action.resolveDecision;
                    delete action.resolveDecision;
                    resolve({ decision: 'policy_changed' });
                }
                return updated;
            });
            const fallback = state.settings;
            state.settings = next.catch(() => fallback);
            return next;
        },
        list(uid) {
            const state = workspace(uid);
            prune(state);
            return Array.from(state.actions.values(), resultFor).reverse();
        },
        forSession(uid, sid) {
            const state = workspace(uid);
            prune(state);
            return Array.from(state.actions.values()).filter(action => action.session_id === sid && action.detached).map(resultFor).reverse();
        },
        setReview(uid, id, status, message, replyId) {
            const action = workspace(uid).actions.get(id);
            if (action?.detached) return publish(action, action.status, { review_status: status, review_message: message, review_reply_id: replyId });
            return null;
        },
        get(uid, id) {
            const action = workspace(uid).actions.get(id);
            return action ? resultFor(action) : null;
        },
        deliveryImages(uid, id) {
            return workspace(uid).actions.get(id)?.images || [];
        },
        async decide(uid, id, decision) {
            const state = workspace(uid);
            const action = state.actions.get(id);
            if (!action || action.status !== 'approval_required' || !action.resolveDecision) return null;
            const { version } = await state.settings;
            const resolve = action.resolveDecision;
            if (!resolve) return null;
            delete action.resolveDecision;
            publish(action, decision === 'approve' ? 'queued' : 'rejected');
            resolve({ decision, version });
            return resultFor(action);
        },
        cancel(uid, id) {
            const action = workspace(uid).actions.get(id);
            if (!action || FINISHED.has(action.status)) return null;
            action.controller.abort();
            return publish(action, 'cancelling');
        },
        cancelSession(uid, sid) {
            for (const action of workspace(uid).actions.values()) {
                if (action.session_id !== sid || !action.detached || FINISHED.has(action.status)) continue;
                action.controller.abort();
                publish(action, 'cancelling');
            }
        },
        async run(ctx, detail, execute) {
            const state = workspace(ctx.uid);
            prune(state);
            const controller = new AbortController();
            const settings = await state.settings;
            if (ctx.actionRequestKey) {
                const previous = [...state.actions.values()].find(entry => entry.requestKey === ctx.actionRequestKey && entry.session_id === ctx.session?.id);
                if (previous) {
                    if (previous.requestFingerprint !== ctx.actionRequestFingerprint) {
                        return { status: 'request_conflict', message: '这个 request_key 已用于另一项操作，请换用新的请求键。' };
                    }
                    return { ...resultFor(previous), reused: true };
                }
            }
            const detached = ctx.actionDelivery === 'chat' && settings.mode >= 3 && detail.background === true;
            const revision = actionRevision(ctx, detail.name);
            const action = {
                ...detail, uid: ctx.uid, action_id: crypto.randomUUID(), controller,
                signal: ctx.signal && !detached ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal,
                emit: ctx.emit, session_id: ctx.session?.id, target: ctx.comfyBase,
                revision, created_at: Date.now(), mode: settings.mode,
                status: 'queued', userIntent: typeof ctx.actionIntent === 'string' ? ctx.actionIntent.slice(0, 1600) : '',
                requestKey: ctx.actionRequestKey, requestFingerprint: ctx.actionRequestFingerprint,
                detached,
            };
            state.actions.set(action.action_id, action);
            if (detached) {
                const { id, kind, graph, comfyUrl, workflowId, attachments, uploadCache } = ctx.session;
                const job = {
                    uid: ctx.uid, storage: ctx.storage, ws: ctx.ws, comfyBase: ctx.comfyBase, actions: ctx.actions,
                    session: structuredClone({ id, kind, graph, comfyUrl, workflowId, attachments, uploadCache }),
                    pendingImages: [], emit: () => {}, signal: action.signal, detachedAction: true,
                    onActionFinished: ctx.onActionFinished,
                };
                const queued = publish(action, 'queued', { review_status: 'waiting' });
                delete action.emit;
                void perform(state, action, job, execute, true);
                return queued;
            }
            const needsPrompt = settings.mode === 1 || (settings.mode === 2 && detail.requireSemiApproval);
            if (ctx.actionDelivery !== 'mcp' || (!needsPrompt && !detail.background)) return perform(state, action, ctx, execute, false);
            // 先回操作 ID。审批、下载等长任务由工作室继续处理，客户端可查进度。
            const first = new Promise(resolve => {
                action.emit = event => {
                    ctx.emit?.(event);
                    if (['approval_required', 'queued', 'running'].includes(event.action.status) || FINISHED.has(event.action.status)) resolve(event.action);
                };
            });
            if (!needsPrompt) {
                void perform(state, action, ctx, execute, true);
                return resultFor(action);
            }
            void perform(state, action, ctx, execute, true);
            return first;
        },
        savePreview(uid, file) {
            if (file.buffer.length > PREVIEW_BYTES) return null;
            const state = workspace(uid);
            prune(state);
            const bytes = [...state.previews.values()].reduce((sum, entry) => sum + entry.buffer.length, 0);
            let total = bytes;
            for (const [old, entry] of state.previews) {
                if (total + file.buffer.length <= PREVIEW_BYTES) break;
                state.previews.delete(old);
                total -= entry.buffer.length;
            }
            const id = crypto.randomUUID();
            state.previews.set(id, { ...file, createdAt: Date.now() });
            return id;
        },
        getPreview(uid, id) {
            const state = workspace(uid);
            prune(state);
            return state.previews.get(id);
        },
    };
}
