/**
 * 视图：提示词与替换词典（Prompts & Replacement Rules）—— 全矢量 SVG + 极简克制排版
 */

import { applyPromptReplacements, assembleFullImagePrompts, composePositivePrompt } from '../core/tag-parser.js';
import { createPromptPresetSnapshot, isVideoOnlyWorkflow } from '../core/workflow-analyzer.js';
import { store } from '../state.js';
import { buildPreviewPrompts, buildVideoPrompt } from '../queue-engine.js';
import { escapeHtml, copyTextToClipboard } from '../canvas-utils.js';
import { icon } from '../icons.js';
import { showToast } from '../ui-kit.js';

let activeKind = 'image';
const sandboxText = { image: '', video: '' };

export function renderPromptsView(root, ctx) {
    if (store._preferredPromptsKind) {
        activeKind = store._preferredPromptsKind;
        store._preferredPromptsKind = '';
    }
    const kind = activeKind;
    const isVideo = kind === 'video';
    const mediaLabel = isVideo ? '视频' : '图片';
    const scope = config => isVideo ? config.video : config;
    const cfg = scope(store.config);
    const engine = isVideo ? store.config.videoEngine : store.config.imageEngine;
    const usesComfy = engine !== 'cloud_api' && engine !== 'novelai';
    const wrongWorkflow = !isVideo && isVideoOnlyWorkflow(cfg.workflowApiPrompt, cfg.workflowNodeSchemas);
    const slots = !wrongWorkflow && Array.isArray(cfg.textSlotsMeta) ? cfg.textSlotsMeta : [];
    const otherSlots = slots.filter(s => s.slotId !== cfg.positiveSlotId);
    const promptPresetNames = Object.keys(cfg.promptPresets || {});
    const rules = Array.isArray(cfg.promptReplacements) ? cfg.promptReplacements : [];
    const mismatch = cfg.promptMismatchState;
    const sandboxInputText = sandboxText[kind];
    const sandboxOut = sandboxInputText ? applyPromptReplacements(sandboxInputText, rules) : null;
    const update = (mutator, options) => store.updateConfig(c => mutator(scope(c)), options);
    const updateText = (mutator) => {
        mutator(scope(store.config));
        store.scheduleSave();
    };

    root.innerHTML = `
        <div class="qin-stack-layout">
            <section class="qin-panel">
                <div class="qin-subtabs" role="group" aria-label="提示词类型">
                    <button type="button" class="qin-subtab ${!isVideo ? 'is-active' : ''}" data-prompt-kind="image" aria-pressed="${!isVideo}">${icon('aperture', 14)} 图片</button>
                    <button type="button" class="qin-subtab ${isVideo ? 'is-active' : ''}" data-prompt-kind="video" aria-pressed="${isVideo}">${icon('film', 14)} 视频</button>
                </div>
                <div class="qin-panel-head">
                    <div>
                        <h2>${mediaLabel}固定前后缀</h2>
                        <span class="qin-meta-dim">套装保存${mediaLabel}前后缀与工作流文本框。模型和分辨率可在生成设置里调整。</span>
                    </div>
                    <div class="qin-btn-group">
                        <button type="button" class="qin-btn-xs" id="pr_copy_pos">${icon('copy', 12)} 复制完整正面</button>
                        ${engine !== 'cloud_api' && !wrongWorkflow ? `<button type="button" class="qin-btn-xs" id="pr_copy_neg">${icon('copy', 12)} 复制完整负面</button>` : ''}
                    </div>
                </div>

                <div class="qin-inline-row" style="flex-wrap:wrap;gap:8px;margin-bottom:12px;">
                    <select class="qin-select" id="pr_preset_select" aria-label="${mediaLabel}提示词套装" style="flex:1;min-width:min(220px,100%);">
                        <option value="">选择${mediaLabel}提示词套装 (${promptPresetNames.length})</option>
                        ${promptPresetNames.map(name => `<option value="${escapeHtml(name)}" ${cfg.activePromptPreset === name ? 'selected' : ''}>${escapeHtml(name)}</option>`).join('')}
                    </select>
                    <button type="button" class="qin-btn qin-btn-primary" id="pr_preset_save_new">${icon('plus', 14)} 保存为套装</button>
                    <button type="button" class="qin-btn" id="pr_preset_update" ${cfg.activePromptPreset ? '' : 'disabled'}>${icon('save', 14)} 更新当前</button>
                    <button type="button" class="qin-btn is-danger" id="pr_preset_del" ${cfg.activePromptPreset ? '' : 'disabled'}>${icon('trash', 14)} 删除</button>
                </div>

                <div class="qin-two-col">
                    <label class="qin-field">
                        <span>${mediaLabel}正向前缀（自动拼接在最前）</span>
                        <textarea id="pr_pos_prefix" class="qin-textarea" rows="3" placeholder="${isVideo ? '例如：稳定镜头，保持首帧人物一致' : '例如：细腻线条，自然光影'}">${escapeHtml(cfg.positivePrefix || '')}</textarea>
                    </label>
                    <label class="qin-field">
                        <span>${mediaLabel}正向后缀（自动拼接在最后）</span>
                        <textarea id="pr_pos_suffix" class="qin-textarea" rows="3" placeholder="${isVideo ? '例如：保持动作连贯，镜头缓慢收住' : '例如：保留材质细节，避免过度锐化'}">${escapeHtml(cfg.positiveSuffix || '')}</textarea>
                    </label>
                </div>
            </section>

            ${usesComfy ? `<section class="qin-panel">
                <div class="qin-panel-head">
                    <div>
                        <h2>${mediaLabel}工作流文本框</h2>
                        ${!wrongWorkflow ? `<span class="qin-meta-dim">${escapeHtml(cfg.workflowSourceLabel || '从当前 ComfyUI 工作流读取文本框')}</span>` : ''}
                    </div>
                </div>

                ${
                    mismatch && !wrongWorkflow
                        ? `<div class="qin-banner is-warn" style="flex-direction:column;align-items:stretch;">
                            <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;">
                                <span>${icon('alert', 14)} <strong>防覆盖保护：</strong>${escapeHtml(mismatch.reason)}</span>
                                <button type="button" class="qin-btn-xs" id="pr_dismiss_mismatch">已备份并清除旧快照</button>
                            </div>
                            <div class="qin-mismatch-list">
                                ${Object.entries(mismatch.savedCustomValues || {})
                                    .map(([sid, val]) => `<div class="qin-mismatch-item"><code>${escapeHtml(sid)}</code><pre class="qin-prompt-pre">${escapeHtml(val)}</pre></div>`)
                                    .join('')}
                            </div>
                        </div>`
                        : ''
                }

                ${
                    slots.length > 0
                        ? `
                            <label class="qin-field" style="margin-bottom:14px;">
                                <span>主正向提示词注入槽位</span>
                                <select class="qin-select" id="pr_main_slot">
                                    ${slots
                                        .map(
                                            s => `<option value="${escapeHtml(s.slotId)}" ${cfg.positiveSlotId === s.slotId ? 'selected' : ''}>#${escapeHtml(s.nodeId)} ${escapeHtml(s.nodeTitle)} (${escapeHtml(s.inputKey)}) · ${escapeHtml(s.roleLabel)}${s.flowTarget ? ` → ${escapeHtml(s.flowTarget)}` : ''}</option>`,
                                        )
                                        .join('')}
                                </select>
                            </label>
                            <div class="qin-slots-list" id="pr_other_slots">
                                ${
                                    otherSlots.length > 0
                                        ? otherSlots
                                              .map(s => {
                                                  const liveVal = Object.prototype.hasOwnProperty.call(cfg.customTextValues || {}, s.slotId)
                                                      ? cfg.customTextValues[s.slotId]
                                                      : s.defaultValue || '';
                                                  const badgeCls = s.roleHint === 'negative' ? 'is-danger' : s.roleHint === 'positive' ? 'is-accent' : '';
                                                  return `
                                                    <div class="qin-box">
                                                        <div class="qin-field-bar">
                                                            <div class="qin-inline-row" style="gap:6px;">
                                                                <span class="qin-badge ${badgeCls}">${escapeHtml(s.roleLabel)}</span>
                                                                <strong>#${escapeHtml(s.nodeId)} ${escapeHtml(s.nodeTitle)}</strong>
                                                                <code>${escapeHtml(s.inputKey)}</code>
                                                                ${s.flowTarget ? `<span class="qin-meta-dim">→ ${escapeHtml(s.flowTarget)}</span>` : ''}
                                                            </div>
                                                            <button type="button" class="qin-btn-xs" data-slot-reset="${escapeHtml(s.slotId)}">${icon('undo', 11)} 还原默认</button>
                                                        </div>
                                                        <textarea class="qin-textarea" rows="3" data-slot-input="${escapeHtml(s.slotId)}" style="margin-top:8px;">${escapeHtml(liveVal)}</textarea>
                                                    </div>
                                                  `;
                                              })
                                              .join('')
                                        : `<div class="qin-empty-mini">该工作流仅包含 1 个主正向文本框。</div>`
                                }
                            </div>
                        `
                        : `<div class="qin-empty-mini">${wrongWorkflow ? '图片工作区载入了视频工作流，请换成生图工作流。' : `当前没有可编辑的${mediaLabel}文本框。`}
                            <button type="button" class="qin-btn-xs" id="pr_open_workflow">前往${isVideo ? '视频' : '工作流'}</button>
                        </div>`
                }
            </section>` : ''}

            <section class="qin-panel">
                <div class="qin-panel-head">
                    <div>
                        <h2>${mediaLabel}替换词典</h2>
                        <span class="qin-meta-dim">生成${mediaLabel}前按顺序执行。替换内容留空时会删除匹配词。</span>
                    </div>
                    <button type="button" class="qin-btn qin-btn-primary" id="pr_add_rule">${icon('plus', 14)} 新增规则</button>
                </div>

                <div class="qin-rules-list" id="pr_rules_list">
                    ${
                        rules.length > 0
                            ? rules
                                  .map(
                                      (r, idx) => `
                                <div class="qin-rule-row" data-rule-idx="${idx}">
                                    <input type="checkbox" data-rule-field="enabled" ${r.enabled !== false ? 'checked' : ''} />
                                    <input type="text" class="qin-input mono" data-rule-field="find" value="${escapeHtml(r.find || '')}" placeholder="匹配词或正则" />
                                    <span class="qin-meta-dim">${icon('arrowRight', 13)}</span>
                                    <input type="text" class="qin-input" data-rule-field="replace" value="${escapeHtml(r.replace || '')}" placeholder="替换为（留空即过滤删除）" />
                                    <label class="qin-check-mini"><input type="checkbox" data-rule-field="isRegex" ${r.isRegex ? 'checked' : ''} /><span>正则</span></label>
                                    <label class="qin-check-mini"><input type="checkbox" data-rule-field="matchCase" ${r.matchCase ? 'checked' : ''} /><span>大小写</span></label>
                                    <button type="button" class="qin-btn-xs is-danger" data-rule-del="${idx}">${icon('x', 12)}</button>
                                </div>
                            `,
                                  )
                                  .join('')
                            : `<div class="qin-empty-mini">暂无替换规则，点击「新增规则」创建你的自动化词典。</div>`
                    }
                </div>

                <div class="qin-box" style="margin-top:12px;">
                    <div class="qin-field-bar"><span>替换规则实时沙盒</span></div>
                    <div class="qin-two-col" style="margin-top:8px;">
                        <textarea class="qin-textarea" id="pr_sandbox_in" rows="3" placeholder="输入一句测试提示词，实时观察替换结果...">${escapeHtml(sandboxInputText)}</textarea>
                        <pre class="qin-prompt-pre" id="pr_sandbox_out" style="min-height:76px;">${escapeHtml(sandboxOut ? `${sandboxOut.text}\n\n（命中替换 ${sandboxOut.appliedCount || 0} 次）` : '替换结果将实时显示于此')}</pre>
                    </div>
                </div>
            </section>
        </div>
    `;

    root.querySelectorAll('[data-prompt-kind]').forEach(button => {
        button.addEventListener('click', () => {
            if (activeKind === button.dataset.promptKind) return;
            activeKind = button.dataset.promptKind;
            renderPromptsView(root, ctx);
            root.querySelector(`[data-prompt-kind="${activeKind}"]`)?.focus();
        });
    });
    root.querySelector('#pr_open_workflow')?.addEventListener('click', () => ctx.navigate(isVideo ? 'video' : 'workflow'));

    const previewPrompts = () => {
        const config = store.config;
        const current = scope(config);
        const raw = config.studioDraft?.[isVideo ? 'videoPrompt' : 'prompt'] || '';
        if (isVideo) {
            const main = buildVideoPrompt(raw, current);
            if (!usesComfy) return { finalPositive: main, finalNegative: '' };
            const { positive, negative } = assembleFullImagePrompts({
                corePrompt: main,
                workflowApiPrompt: current.workflowApiPrompt,
                textSlotsMeta: current.textSlotsMeta?.filter(slot => !current.extraPositiveSlotIds?.includes(slot.slotId)),
                positiveSlotId: current.positiveSlotId,
                customTextValues: current.customTextValues,
            });
            return { finalPositive: positive, finalNegative: negative };
        }
        if (engine === 'cloud_api' || (usesComfy && wrongWorkflow)) {
            const { text } = applyPromptReplacements(raw, current.promptReplacements);
            return { finalPositive: composePositivePrompt(text, current.positivePrefix, current.positiveSuffix), finalNegative: '' };
        }
        return buildPreviewPrompts(raw);
    };
    root.querySelector('#pr_copy_pos')?.addEventListener('click', async () => {
        const live = previewPrompts();
        const ok = await copyTextToClipboard(live.finalPositive);
        showToast(ok ? '已复制完整合并正面提示词' : '正面为空', ok ? 'success' : 'warn');
    });
    root.querySelector('#pr_copy_neg')?.addEventListener('click', async () => {
        const live = previewPrompts();
        const ok = await copyTextToClipboard(live.finalNegative);
        showToast(ok ? '已复制完整合并负面提示词' : '负面为空', ok ? 'success' : 'warn');
    });
    root.querySelector('#pr_pos_prefix')?.addEventListener('input', e => updateText(c => (c.positivePrefix = e.target.value)));
    root.querySelector('#pr_pos_suffix')?.addEventListener('input', e => updateText(c => (c.positiveSuffix = e.target.value)));
    root.querySelector('#pr_main_slot')?.addEventListener('change', e => update(c => (c.positiveSlotId = e.target.value), { immediate: true }));
    root.querySelector('#pr_dismiss_mismatch')?.addEventListener('click', () => {
        if (confirm(`确认清除旧${mediaLabel}工作流提示词快照吗？`)) update(c => (c.promptMismatchState = null), { immediate: true });
    });

    const otherList = root.querySelector('#pr_other_slots');
    otherList?.addEventListener('input', e => {
        const ta = e.target.closest('[data-slot-input]');
        if (ta) updateText(c => (c.customTextValues[ta.dataset.slotInput] = ta.value));
    });
    otherList?.addEventListener('click', e => {
        const btn = e.target.closest('[data-slot-reset]');
        if (btn) {
            update(c => delete c.customTextValues[btn.dataset.slotReset], { immediate: true });
            showToast('已还原工作流默认词', 'success');
        }
    });

    root.querySelector('#pr_preset_select')?.addEventListener('change', e => { if (e.target.value) ctx.applyPromptPreset(e.target.value, kind); });
    const savePromptPreset = name => {
        const current = scope(store.config);
        const snap = wrongWorkflow
            ? { ...current.promptPresets?.[name], positivePrefix: current.positivePrefix, positiveSuffix: current.positiveSuffix, updatedAt: Date.now() }
            : createPromptPresetSnapshot(current);
        update(c => {
            c.promptPresets = { ...c.promptPresets, [name]: snap };
            c.activePromptPreset = name;
        }, { immediate: true });
        showToast(`已保存${mediaLabel}提示词套装「${name}」`, 'success');
    };
    root.querySelector('#pr_preset_save_new')?.addEventListener('click', () => {
        const name = prompt(`请输入${mediaLabel}提示词套装名称`, `${mediaLabel}套装_${promptPresetNames.length + 1}`);
        if (name?.trim()) savePromptPreset(name.trim());
    });
    root.querySelector('#pr_preset_update')?.addEventListener('click', () => {
        const name = scope(store.config).activePromptPreset;
        if (name) savePromptPreset(name);
    });
    root.querySelector('#pr_preset_del')?.addEventListener('click', () => {
        const cur = scope(store.config).activePromptPreset;
        if (!cur || !confirm(`确定删除${mediaLabel}提示词套装「${cur}」吗？`)) return;
        update(c => { delete c.promptPresets[cur]; c.activePromptPreset = ''; }, { immediate: true });
        showToast(`已删除${mediaLabel}提示词套装`, 'success');
    });

    root.querySelector('#pr_add_rule')?.addEventListener('click', () => {
        update(c => {
            c.promptReplacements = [...(c.promptReplacements || []), { enabled: true, find: '', replace: '', isRegex: false, matchCase: false }];
        });
    });
    const rulesEl = root.querySelector('#pr_rules_list');
    rulesEl?.addEventListener('change', e => {
        const row = e.target.closest('[data-rule-idx]');
        const field = e.target.dataset.ruleField;
        if (!row || !field) return;
        const idx = Number(row.dataset.ruleIdx);
        const val = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
        update(c => { if (c.promptReplacements?.[idx]) c.promptReplacements[idx][field] = val; });
    });
    rulesEl?.addEventListener('click', e => {
        const del = e.target.closest('[data-rule-del]');
        if (del) update(c => c.promptReplacements?.splice(Number(del.dataset.ruleDel), 1));
    });

    root.querySelector('#pr_sandbox_in')?.addEventListener('input', e => {
        const sandboxInputText = e.target.value;
        sandboxText[kind] = sandboxInputText;
        const outEl = root.querySelector('#pr_sandbox_out');
        if (!outEl) return;
        if (!sandboxInputText) { outEl.textContent = '替换结果将实时显示于此'; return; }
        const res = applyPromptReplacements(sandboxInputText, scope(store.config).promptReplacements || []);
        outEl.textContent = `${res.text}\n\n（命中替换 ${res.appliedCount || 0} 次）`;
    });
}
