/**
 * ComfyUI 工作流静态校验 + ComfyUI 报错结构化解析（前后端共享）
 * 在提交 /prompt 之前就能发现：未知节点、缺失必填项、悬空连线、类型不匹配、下拉值不在列表、数值越界、缺少输出节点。
 * 提交后 ComfyUI 返回的 node_errors / execution_error 也统一解析为同一种 issue 结构，方便画布高亮与 AI 修复。
 */

import { getNodeSpec, isLinkValue } from './graph-ops.js';

/**
 * @typedef {{ nodeId: string, input?: string, level: 'error'|'warn', message: string }} GraphIssue
 */

function typesCompatible(outType, inType) {
    if (!outType || !inType || outType === '*' || inType === '*') return true;
    const outs = String(outType).split(',').map(s => s.trim());
    const ins = String(inType).split(',').map(s => s.trim());
    return outs.some(o => ins.includes(o));
}

/**
 * @param {Record<string, any>} graph
 * @param {Record<string, any>} objectInfo
 * @returns {GraphIssue[]}
 */
export function validateGraph(graph, objectInfo = {}) {
    const issues = [];
    const hasInfo = objectInfo && Object.keys(objectInfo).length > 0;
    const entries = Object.entries(graph || {});
    if (entries.length === 0) {
        return [{ nodeId: '', level: 'error', message: '工作流为空，请先添加节点' }];
    }
    let hasOutputNode = false;

    for (const [id, node] of entries) {
        if (!node || typeof node.class_type !== 'string') {
            issues.push({ nodeId: id, level: 'error', message: '节点缺少 class_type' });
            continue;
        }
        const inputs = node.inputs || {};
        // 先检查连线有效性（不依赖 objectInfo）
        for (const [name, v] of Object.entries(inputs)) {
            if (!isLinkValue(v)) continue;
            const src = graph[String(v[0])];
            if (!src) {
                issues.push({ nodeId: id, input: name, level: 'error', message: `输入 ${name} 连接到不存在的节点 #${v[0]}` });
            }
        }
        if (!hasInfo) continue;
        const spec = getNodeSpec(objectInfo, node.class_type);
        if (!spec) {
            issues.push({ nodeId: id, level: 'error', message: `ComfyUI 中未安装节点类型 ${node.class_type}（缺少自定义节点或名称错误）` });
            continue;
        }
        if (spec.outputNode) hasOutputNode = true;

        for (const inp of spec.inputs) {
            const v = inputs[inp.name];
            if (v === undefined || v === null || v === '') {
                if (inp.required && !(inp.type === 'STRING' && v === '')) {
                    issues.push({ nodeId: id, input: inp.name, level: 'error', message: `缺少必填输入 ${inp.name}（${inp.type}）` });
                }
                continue;
            }
            if (isLinkValue(v)) {
                const src = graph[String(v[0])];
                if (!src) continue;
                const srcSpec = getNodeSpec(objectInfo, src.class_type);
                if (!srcSpec) continue;
                const out = srcSpec.outputs[v[1]];
                if (!out) {
                    issues.push({ nodeId: id, input: inp.name, level: 'error', message: `#${v[0]} ${src.class_type} 没有第 ${v[1]} 个输出槽位` });
                } else if (inp.type !== 'COMBO' && !typesCompatible(out.type, inp.type)) {
                    issues.push({ nodeId: id, input: inp.name, level: 'error', message: `类型不匹配：${inp.name} 需要 ${inp.type}，却连接了 #${v[0]} 的 ${out.type}` });
                }
                continue;
            }
            if (inp.type === 'COMBO' && Array.isArray(inp.options) && inp.options.length > 0 && !inp.options.includes(String(v))) {
                issues.push({ nodeId: id, input: inp.name, level: 'error', message: `${inp.name} 的值「${String(v).slice(0, 80)}」不在 ComfyUI 可选列表中（共 ${inp.options.length} 项）` });
            }
            if ((inp.type === 'INT' || inp.type === 'FLOAT') && typeof v === 'number') {
                if (inp.min !== undefined && v < inp.min) issues.push({ nodeId: id, input: inp.name, level: 'error', message: `${inp.name}=${v} 小于最小值 ${inp.min}` });
                if (inp.max !== undefined && v > inp.max) issues.push({ nodeId: id, input: inp.name, level: 'error', message: `${inp.name}=${v} 大于最大值 ${inp.max}` });
            }
            if ((inp.type === 'INT' || inp.type === 'FLOAT') && typeof v !== 'number' && !Number.isFinite(Number(v))) {
                issues.push({ nodeId: id, input: inp.name, level: 'error', message: `${inp.name} 需要数字，当前为「${String(v).slice(0, 40)}」` });
            }
        }
    }
    if (hasInfo && !hasOutputNode && !issues.some(i => i.message.includes('未安装节点类型'))) {
        issues.push({ nodeId: '', level: 'error', message: '工作流没有任何输出节点（需要 SaveImage / PreviewImage / SaveVideo / VHS_VideoCombine 等）' });
    }
    return issues;
}

/**
 * 将 ComfyUI 返回的报错（POST /prompt 400 的 {error,node_errors}，或执行期 execution_error）转换为 issue 列表
 * @param {any} payload
 * @returns {GraphIssue[]}
 */
export function issuesFromComfyError(payload) {
    const issues = [];
    if (!payload || typeof payload !== 'object') return issues;
    const nodeErrors = payload.node_errors && typeof payload.node_errors === 'object' ? payload.node_errors : null;
    if (nodeErrors) {
        for (const [nodeId, info] of Object.entries(nodeErrors)) {
            for (const e of Array.isArray(info?.errors) ? info.errors : []) {
                issues.push({
                    nodeId: String(nodeId),
                    input: e?.extra_info?.input_name || undefined,
                    level: 'error',
                    message: `${e?.message || e?.type || '校验失败'}${e?.details ? `：${e.details}` : ''}`,
                });
            }
        }
    }
    const exec = payload.execution_error || (payload.exception_message ? payload : null);
    if (exec) {
        issues.push({
            nodeId: String(exec.node_id ?? ''),
            level: 'error',
            message: `${exec.node_type ? `${exec.node_type} ` : ''}执行异常：${String(exec.exception_message || '').trim().split('\n')[0]}`,
        });
    }
    if (issues.length === 0 && payload.error) {
        const e = payload.error;
        issues.push({ nodeId: '', level: 'error', message: typeof e === 'string' ? e : `${e.message || e.type || '提交失败'}${e.details ? `：${e.details}` : ''}` });
    }
    return issues;
}
