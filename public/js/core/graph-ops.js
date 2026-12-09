/**
 * ComfyUI API 工作流图操作内核（前后端共享，纯函数、零 DOM 依赖）
 * 图格式：{ [nodeId]: { class_type, inputs: { name: value | [srcId, slot] }, _meta: { title } } }
 * 被「节点工坊」画布与服务端 AI Agent 工具（workflow_edit）共同使用，保证两边改图语义完全一致。
 */

/** 判断输入值是否为连线引用 [源节点ID, 输出槽位] */
export function isLinkValue(v) {
    return Array.isArray(v) && v.length === 2 && (typeof v[0] === 'string' || typeof v[0] === 'number') && Number.isInteger(v[1]);
}

export function cloneGraph(graph) {
    return JSON.parse(JSON.stringify(graph && typeof graph === 'object' ? graph : {}));
}

export function nextNodeId(graph) {
    let max = 0;
    for (const id of Object.keys(graph || {})) {
        const n = Number(id);
        if (Number.isFinite(n) && n > max) max = n;
    }
    return String(max + 1);
}

const WIDGET_TYPES = new Set(['INT', 'FLOAT', 'STRING', 'BOOLEAN', 'COMBO']);

/**
 * 将 /object_info 单个输入规格解析为统一结构
 * spec 形如 ["INT", {default, min, max}] / [["a","b"], {default}] / ["COMBO", {options:[...]}] / ["MODEL"]
 */
function parseInputSpec(name, spec, required) {
    const [typeOrList, opts = {}] = Array.isArray(spec) ? spec : [spec, {}];
    const o = opts && typeof opts === 'object' ? opts : {};
    let type = '*';
    let options = null;
    if (Array.isArray(typeOrList)) {
        type = 'COMBO';
        options = typeOrList.map(v => (typeof v === 'object' && v !== null ? String(v.key ?? v.name ?? JSON.stringify(v)) : String(v)));
    } else if (typeOrList === 'COMBO' || typeOrList === 'COMFY_DYNAMICCOMBO_V3') {
        type = 'COMBO';
        const raw = Array.isArray(o.options) ? o.options : [];
        options = raw.map(v => (typeof v === 'object' && v !== null ? String(v.key ?? v.name ?? '') : String(v))).filter(Boolean);
    } else if (typeof typeOrList === 'string' && typeOrList) {
        type = typeOrList;
    }
    const isWidget = WIDGET_TYPES.has(type) && !o.forceInput;
    return {
        name,
        type,
        required,
        isWidget,
        options,
        default: o.default,
        min: typeof o.min === 'number' ? o.min : undefined,
        max: typeof o.max === 'number' ? o.max : undefined,
        step: typeof o.step === 'number' ? o.step : undefined,
        multiline: Boolean(o.multiline),
        imageUpload: o.image_upload === true,
        tooltip: o.tooltip ? String(o.tooltip) : '',
    };
}

/**
 * 读取节点接口定义（输入 / 输出 / 是否输出节点）
 * @returns {null | { classType, displayName, category, description, outputNode, inputs: Array, outputs: Array<{name,type}> }}
 */
export function getNodeSpec(objectInfo, classType) {
    const info = objectInfo?.[classType];
    if (!info) return null;
    const inputs = [];
    const seen = new Set();
    const order = info.input_order || {};
    for (const group of ['required', 'optional']) {
        const defs = info.input?.[group] || {};
        const names = Array.isArray(order[group]) ? [...order[group], ...Object.keys(defs).filter(k => !order[group].includes(k))] : Object.keys(defs);
        for (const name of names) {
            if (!defs[name] || seen.has(name)) continue;
            seen.add(name);
            inputs.push(parseInputSpec(name, defs[name], group === 'required'));
        }
    }
    const outTypes = Array.isArray(info.output) ? info.output : [];
    const outNames = Array.isArray(info.output_name) ? info.output_name : [];
    return {
        classType,
        displayName: info.display_name || classType,
        category: info.category || '',
        description: info.description || '',
        outputNode: Boolean(info.output_node),
        inputs,
        outputs: outTypes.map((t, i) => ({ name: outNames[i] || (Array.isArray(t) ? 'COMBO' : String(t)), type: Array.isArray(t) ? 'COMBO' : String(t) })),
    };
}

/** 为某类节点生成带默认值的 inputs（仅控件型必填项，连线端口留空等待连接） */
export function defaultInputsFor(objectInfo, classType) {
    const spec = getNodeSpec(objectInfo, classType);
    const inputs = {};
    if (!spec) return inputs;
    for (const inp of spec.inputs) {
        if (!inp.isWidget || !inp.required) continue;
        if (inp.default !== undefined) inputs[inp.name] = inp.default;
        else if (inp.type === 'COMBO') inputs[inp.name] = inp.options?.[0] ?? '';
        else if (inp.type === 'INT' || inp.type === 'FLOAT') inputs[inp.name] = inp.min ?? 0;
        else if (inp.type === 'BOOLEAN') inputs[inp.name] = false;
        else inputs[inp.name] = '';
    }
    return inputs;
}

/**
 * 批量应用改图操作（返回新图，不修改入参）
 * 支持：add_node / remove_node / set_input / connect / disconnect / set_title / replace_graph
 */
export function applyGraphOps(graph, ops = [], objectInfo = {}) {
    let g = cloneGraph(graph);
    const applied = [];
    const errors = [];
    const createdIds = [];
    const list = Array.isArray(ops) ? ops : [ops];
    for (const raw of list) {
        const op = raw && typeof raw === 'object' ? raw : {};
        try {
            switch (op.op) {
                case 'add_node': {
                    const cls = String(op.class_type || '').trim();
                    if (!cls) throw new Error('add_node 缺少 class_type');
                    if (objectInfo && Object.keys(objectInfo).length && !objectInfo[cls]) {
                        throw new Error(`ComfyUI 中不存在节点类型 ${cls}（请先用 comfy_search_nodes 搜索正确名称）`);
                    }
                    const id = op.id != null && String(op.id).trim() ? String(op.id).trim() : nextNodeId(g);
                    if (g[id]) throw new Error(`节点 ID ${id} 已存在`);
                    g[id] = {
                        class_type: cls,
                        inputs: { ...defaultInputsFor(objectInfo, cls), ...(op.inputs && typeof op.inputs === 'object' ? op.inputs : {}) },
                        _meta: { title: String(op.title || objectInfo?.[cls]?.display_name || cls) },
                    };
                    createdIds.push(id);
                    applied.push(`新增节点 #${id} ${cls}`);
                    break;
                }
                case 'remove_node': {
                    const id = String(op.id ?? '');
                    if (!g[id]) throw new Error(`节点 #${id} 不存在`);
                    delete g[id];
                    for (const node of Object.values(g)) {
                        for (const [k, v] of Object.entries(node.inputs || {})) {
                            if (isLinkValue(v) && String(v[0]) === id) delete node.inputs[k];
                        }
                    }
                    applied.push(`删除节点 #${id}（并断开其所有下游连线）`);
                    break;
                }
                case 'set_input': {
                    const id = String(op.id ?? '');
                    if (!g[id]) throw new Error(`节点 #${id} 不存在`);
                    if (!op.name) throw new Error('set_input 缺少 name');
                    g[id].inputs = g[id].inputs || {};
                    g[id].inputs[op.name] = op.value;
                    applied.push(`设置 #${id}.${op.name} = ${JSON.stringify(op.value).slice(0, 80)}`);
                    break;
                }
                case 'connect': {
                    const [srcId, slot] = Array.isArray(op.from) ? op.from : [op.from_id, op.from_slot];
                    const [dstId, name] = Array.isArray(op.to) ? op.to : [op.to_id, op.to_input];
                    if (!g[String(srcId)]) throw new Error(`源节点 #${srcId} 不存在`);
                    if (!g[String(dstId)]) throw new Error(`目标节点 #${dstId} 不存在`);
                    if (!name) throw new Error('connect 缺少目标输入名');
                    const s = Number(slot) || 0;
                    g[String(dstId)].inputs = g[String(dstId)].inputs || {};
                    g[String(dstId)].inputs[name] = [String(srcId), s];
                    applied.push(`连线 #${srcId}[${s}] → #${dstId}.${name}`);
                    break;
                }
                case 'disconnect': {
                    const id = String(op.id ?? '');
                    if (!g[id]) throw new Error(`节点 #${id} 不存在`);
                    delete g[id].inputs?.[op.name];
                    applied.push(`断开 #${id}.${op.name}`);
                    break;
                }
                case 'set_title': {
                    const id = String(op.id ?? '');
                    if (!g[id]) throw new Error(`节点 #${id} 不存在`);
                    g[id]._meta = { ...(g[id]._meta || {}), title: String(op.title || '') };
                    applied.push(`重命名 #${id} → ${op.title}`);
                    break;
                }
                case 'replace_graph': {
                    if (!op.graph || typeof op.graph !== 'object') throw new Error('replace_graph 缺少 graph');
                    g = cloneGraph(op.graph);
                    applied.push(`整体替换工作流（${Object.keys(g).length} 个节点）`);
                    break;
                }
                default:
                    throw new Error(`未知操作 ${op.op}`);
            }
        } catch (err) {
            errors.push(String(err?.message || err));
        }
    }
    return { graph: g, applied, errors, createdIds };
}

/**
 * 按依赖深度自动排版（保留已有坐标，只为新节点计算位置）
 * @returns {Record<string, {x:number,y:number}>}
 */
export function autoLayout(graph, existing = {}) {
    const ids = Object.keys(graph || {});
    const depth = {};
    const visiting = new Set();
    const calc = id => {
        if (depth[id] !== undefined) return depth[id];
        if (visiting.has(id)) return 0;
        visiting.add(id);
        let d = 0;
        for (const v of Object.values(graph[id]?.inputs || {})) {
            if (isLinkValue(v) && graph[String(v[0])]) d = Math.max(d, calc(String(v[0])) + 1);
        }
        visiting.delete(id);
        depth[id] = d;
        return d;
    };
    ids.forEach(calc);
    const cols = {};
    const layout = {};
    for (const id of ids.sort((a, b) => depth[a] - depth[b] || Number(a) - Number(b))) {
        if (existing[id]) {
            layout[id] = { ...existing[id] };
            continue;
        }
        const c = depth[id];
        cols[c] = (cols[c] || 0) + 1;
        layout[id] = { x: 40 + c * 320, y: 40 + (cols[c] - 1) * 230 };
    }
    return layout;
}

/** 生成给 LLM 阅读的精简工作流文本（控制 token 体积） */
export function summarizeGraphForLlm(graph, maxStrLen = 240) {
    const out = {};
    for (const [id, node] of Object.entries(graph || {})) {
        const inputs = {};
        for (const [k, v] of Object.entries(node.inputs || {})) {
            inputs[k] = typeof v === 'string' && v.length > maxStrLen ? `${v.slice(0, maxStrLen)}…(${v.length}字)` : v;
        }
        out[id] = { class_type: node.class_type, title: node._meta?.title || undefined, inputs };
    }
    return out;
}
