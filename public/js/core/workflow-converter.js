/**
 * ComfyUI 工作流接口查询对齐与格式转换器
 * 负责识别工作流格式（UI 画布 JSON / API Prompt JSON），
 * 并结合 ComfyUI `/object_info` 节点接口定义将 UI 格式精准对齐转换为可执行的 API Prompt 格式。
 */

const UI_ONLY_NODE_TYPES = new Set([
    'Note',
    'MarkdownNote',
    'Reroute',
    'PrimitiveNode',
    'Label (rgthree)',
    'Bookmark (rgthree)',
]);

const CONTROL_AFTER_GENERATE_VALUES = new Set([
    'fixed',
    'increment',
    'decrement',
    'randomize',
]);

const WIDGET_PRIMITIVE_TYPES = new Set(['INT', 'FLOAT', 'STRING', 'BOOLEAN', 'COMBO', 'COMFY_DYNAMICCOMBO_V3']);

// 纯连线端口类型（绝不会作为前端 Widget 消耗 widgets_values）
const PURE_SOCKET_TYPES = new Set([
    'MODEL',
    'CLIP',
    'VAE',
    'CONDITIONING',
    'LATENT',
    'IMAGE',
    'MASK',
    'CONTROL_NET',
    'STYLE_MODEL',
    'CLIP_VISION',
    'CLIP_VISION_OUTPUT',
    'GLIGEN',
    'UPSCALE_MODEL',
    'SIGMAS',
    'SAMPLER',
    'NOISE',
    'GUIDER',
    'AUDIO',
    'VIDEO',
]);

/**
 * 从 ComfyUI 生成的 PNG 图片元数据中提取内嵌工作流 JSON（tEXt 中的 prompt / workflow 块）
 * @param {ArrayBuffer|Uint8Array} buffer
 * @returns {{ prompt: any | null, workflow: any | null }}
 */
export function extractComfyMetadataFromPng(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer || 0);
    const pngSig = [137, 80, 78, 71, 13, 10, 26, 10];
    if (bytes.length < 16 || !pngSig.every((b, i) => bytes[i] === b)) {
        throw new Error('不是有效的 PNG 图片文件');
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const decoder = new TextDecoder('utf-8');
    let offset = 8;
    let promptJson = null;
    let workflowJson = null;

    while (offset + 12 <= bytes.length) {
        const length = view.getUint32(offset, false);
        const type = String.fromCharCode(
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        );
        const dataStart = offset + 8;
        const dataEnd = dataStart + length;
        if (dataEnd > bytes.length) break;

        if (type === 'tEXt' || type === 'iTXt') {
            const chunk = bytes.subarray(dataStart, dataEnd);
            const nulIdx = chunk.indexOf(0);
            if (nulIdx > 0) {
                const keyword = decoder.decode(chunk.subarray(0, nulIdx)).trim();
                let textBytes = chunk.subarray(nulIdx + 1);
                if (type === 'iTXt' && textBytes.length >= 4) {
                    // iTXt: compressionFlag(1) compressionMethod(1) languageTag(\0) translatedKeyword(\0) text
                    const compFlag = textBytes[0];
                    if (compFlag === 0) {
                        const langEnd = textBytes.indexOf(0, 2);
                        const transEnd = langEnd >= 0 ? textBytes.indexOf(0, langEnd + 1) : -1;
                        if (transEnd >= 0) {
                            textBytes = textBytes.subarray(transEnd + 1);
                        }
                    } else {
                        textBytes = null;
                    }
                }
                if (textBytes && (keyword === 'prompt' || keyword === 'workflow')) {
                    const text = decoder.decode(textBytes);
                    try {
                        const parsed = JSON.parse(text);
                        if (keyword === 'prompt' && !promptJson) promptJson = parsed;
                        if (keyword === 'workflow' && !workflowJson) workflowJson = parsed;
                    } catch {
                        // 忽略损坏的非 JSON 文本块
                    }
                }
            }
        }

        if (type === 'IEND') break;
        offset = dataEnd + 4; // 跳过 4 字节 CRC
    }

    return { prompt: promptJson, workflow: workflowJson };
}

/**
 * 判断工作流 JSON 的格式类型
 * @param {any} raw
 * @returns {'ui' | 'api' | 'unknown'}
 */
export function detectWorkflowFormat(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return 'unknown';
    }

    if (Array.isArray(raw.nodes)) {
        return 'ui';
    }

    const entries = Object.entries(raw);
    if (entries.length === 0) return 'unknown';

    const looksLikeApi = entries.some(
        ([, val]) => val && typeof val === 'object' && typeof val.class_type === 'string' && val.inputs && typeof val.inputs === 'object',
    );
    return looksLikeApi ? 'api' : 'unknown';
}

/**
 * 判断某个 /object_info 输入规格是否对应前端 Widget（控件）
 * @param {any} spec
 * @returns {boolean}
 */
function isWidgetInputSpec(spec) {
    if (!Array.isArray(spec) || spec.length === 0) return false;
    const [typeOrChoices, options] = spec;
    if (options && typeof options === 'object' && options.forceInput === true) {
        return false;
    }
    if (Array.isArray(typeOrChoices)) return true;
    return WIDGET_PRIMITIVE_TYPES.has(typeOrChoices);
}

/**
 * 判断该参数是否会附带 ComfyUI 隐式 `control_after_generate` 控件
 * @param {string} paramName
 * @param {any} spec
 * @returns {boolean}
 */
function hasImplicitControlAfterGenerate(paramName, spec) {
    if (!Array.isArray(spec)) return false;
    const [typeOrChoices, options] = spec;
    if (typeOrChoices !== 'INT') return false;
    if (options && typeof options === 'object') {
        if (options.control_after_generate === false) return false;
        if (options.control_after_generate === true) return true;
    }
    return paramName === 'seed' || paramName === 'noise_seed';
}

/**
 * 判断节点是否为 Muted（静音跳过，mode === 2）
 * @param {object} node
 * @returns {boolean}
 */
function isNodeMuted(node) {
    return node?.mode === 2;
}

/**
 * 判断节点是否为 Bypass（绕过穿透，mode === 4）
 * @param {object} node
 * @returns {boolean}
 */
function isNodeBypassed(node) {
    return node?.mode === 4;
}

/**
 * 递归穿透 Reroute / Bypass / PrimitiveNode，解析输入连线的最终源头
 * @param {number|string} linkId
 * @param {Map<number|string, any>} linksMap
 * @param {Map<number|string, object>} nodesMap
 * @param {string} [expectedType]
 * @param {Set<string>} [visited]
 * @returns {{ kind: 'link', nodeId: string, slotIndex: number } | { kind: 'value', value: any } | null}
 */
function resolveLinkSource(linkId, linksMap, nodesMap, expectedType = null, visited = new Set()) {
    if (linkId == null) return null;
    const link = linksMap.get(linkId);
    if (!link) return null;

    // LiteGraph link tuple: [id, origin_id, origin_slot, target_id, target_slot, type]
    const originId = Array.isArray(link) ? link[1] : link.origin_id;
    const originSlot = Array.isArray(link) ? link[2] : link.origin_slot;
    const linkType = Array.isArray(link) ? link[5] : link.type;

    const visitKey = `${originId}:${originSlot}`;
    if (visited.has(visitKey)) return null;
    visited.add(visitKey);

    const originNode = nodesMap.get(originId);
    if (!originNode) return null;

    if (originNode.type === 'PrimitiveNode') {
        if (Array.isArray(originNode.widgets_values) && originNode.widgets_values.length > 0) {
            return { kind: 'value', value: originNode.widgets_values[0] };
        }
        return null;
    }

    if (originNode.type === 'Reroute') {
        const rerouteInput = Array.isArray(originNode.inputs) ? originNode.inputs[0] : null;
        if (!rerouteInput || rerouteInput.link == null) return null;
        return resolveLinkSource(rerouteInput.link, linksMap, nodesMap, expectedType || linkType, visited);
    }

    if (isNodeMuted(originNode)) {
        return null;
    }

    if (isNodeBypassed(originNode)) {
        const inputs = Array.isArray(originNode.inputs) ? originNode.inputs : [];
        const matchedInput =
            inputs.find(inp => inp.link != null && expectedType && inp.type === expectedType) ||
            inputs.find(inp => inp.link != null && linkType && inp.type === linkType) ||
            inputs.find(inp => inp.link != null);
        if (!matchedInput) return null;
        return resolveLinkSource(matchedInput.link, linksMap, nodesMap, expectedType || linkType, visited);
    }

    return {
        kind: 'link',
        nodeId: String(originId),
        slotIndex: Number(originSlot) || 0,
    };
}

/**
 * 获取节点按 /object_info 定义排好序的输入参数列表（required 在前，optional 在后）
 * @param {object} nodeDef
 * @returns {Array<[string, any]>}
 */
function getOrderedInputParams(nodeDef) {
    const result = [];
    const required = nodeDef?.input?.required;
    const optional = nodeDef?.input?.optional;

    if (required && typeof required === 'object') {
        for (const [name, spec] of Object.entries(required)) {
            result.push([name, spec]);
        }
    }
    if (optional && typeof optional === 'object') {
        for (const [name, spec] of Object.entries(optional)) {
            result.push([name, spec]);
        }
    }
    return result;
}

/**
 * 规范化已是 API 格式的工作流（补全基础结构，深拷贝）
 * @param {Record<string, any>} apiJson
 * @param {Record<string, any>} [objectInfo={}]
 * @returns {{ apiPrompt: Record<string, any>, warnings: string[], nodeCount: number, sourceFormat: 'api' }}
 */
export function normalizeApiWorkflow(apiJson, objectInfo = {}) {
    const apiPrompt = {};
    const warnings = [];

    for (const [nodeId, node] of Object.entries(apiJson)) {
        if (!node || typeof node !== 'object' || typeof node.class_type !== 'string') continue;

        const clonedInputs = {};
        if (node.inputs && typeof node.inputs === 'object') {
            for (const [k, v] of Object.entries(node.inputs)) {
                clonedInputs[k] = Array.isArray(v) ? [...v] : v;
            }
        }

        const displayName = node._meta?.title || objectInfo?.[node.class_type]?.display_name || node.class_type;
        apiPrompt[String(nodeId)] = {
            class_type: node.class_type,
            inputs: clonedInputs,
            _meta: {
                ...(node._meta && typeof node._meta === 'object' ? node._meta : {}),
                title: displayName,
            },
        };
    }

    return {
        apiPrompt,
        warnings,
        bypassedLoraNodes: [],
        nodeCount: Object.keys(apiPrompt).length,
        sourceFormat: 'api',
    };
}

/**
 * 将 UI 画布工作流（nodes + links）结合 ComfyUI `/object_info` 接口定义对齐转换为 API Prompt 格式
 * @param {object} uiWorkflow ComfyUI UI 工作流 JSON
 * @param {Record<string, any>} [objectInfo={}] ComfyUI `/object_info` 返回的节点接口定义
 * @returns {{ apiPrompt: Record<string, any>, warnings: string[], nodeCount: number, sourceFormat: 'ui' }}
 */
export function convertUiWorkflowToApi(uiWorkflow, objectInfo = {}) {
    const nodes = Array.isArray(uiWorkflow?.nodes) ? uiWorkflow.nodes : [];
    const links = Array.isArray(uiWorkflow?.links) ? uiWorkflow.links : [];

    const nodesMap = new Map();
    for (const node of nodes) {
        if (node && node.id != null) {
            nodesMap.set(node.id, node);
        }
    }

    const linksMap = new Map();
    for (const link of links) {
        const linkId = Array.isArray(link) ? link[0] : link?.id;
        if (linkId != null) {
            linksMap.set(linkId, link);
        }
    }

    const apiPrompt = {};
    const warnings = [];
    const bypassedLoraNodes = [];

    for (const node of nodes) {
        if (!node || node.id == null || !node.type) continue;
        if (UI_ONLY_NODE_TYPES.has(node.type)) continue;
        if (isNodeMuted(node) || isNodeBypassed(node)) {
            if (/lora/i.test(String(node.type || ''))) {
                bypassedLoraNodes.push({
                    nodeId: String(node.id),
                    classType: node.type,
                    title: node.title || node.type,
                    mode: node.mode,
                });
                warnings.push(
                    `节点 #${node.id} (${node.type}) 在 JSON 中处于${isNodeBypassed(node) ? ' Bypass(绕过)' : ' Muted(静音)'} 状态，已跳过；如需在插件里选择 LoRA，请在 ComfyUI 取消绕过 (Ctrl+B) 后重新导出。`,
                );
            }
            continue;
        }

        const nodeIdStr = String(node.id);
        const nodeDef = objectInfo?.[node.type];
        const inputsArr = Array.isArray(node.inputs) ? node.inputs : [];
        const inputSlotByName = new Map();
        for (const slot of inputsArr) {
            if (slot && typeof slot.name === 'string') {
                inputSlotByName.set(slot.name, slot);
            }
        }

        const apiInputs = {};

        // 第一步：解析所有显式连线输入（含 Reroute / Bypass / PrimitiveNode）
        for (const slot of inputsArr) {
            if (!slot || typeof slot.name !== 'string' || slot.link == null) continue;
            const resolved = resolveLinkSource(slot.link, linksMap, nodesMap, slot.type || null);
            if (resolved?.kind === 'link') {
                apiInputs[slot.name] = [resolved.nodeId, resolved.slotIndex];
            } else if (resolved?.kind === 'value') {
                apiInputs[slot.name] = resolved.value;
            }
        }

        // 第二步：优先使用 ComfyUI 新版工作流自带的 widgets_values_named（精确按参数名对齐），再结合 /object_info 与 widgets_values 补全
        const widgetsValues = node.widgets_values;
        const widgetsNamed =
            node.widgets_values_named && !Array.isArray(node.widgets_values_named) && typeof node.widgets_values_named === 'object'
                ? node.widgets_values_named
                : null;

        if (nodeDef) {
            const orderedParams = getOrderedInputParams(nodeDef);
            const knownParamNames = new Set(orderedParams.map(([name]) => name));

            const hasNamedEntries = widgetsNamed && Object.keys(widgetsNamed).length > 0;

            // 2a. 若新版工作流自带 widgets_values_named，则以精确参数名映射为准（同时保留 COMFY_DYNAMICCOMBO_V3 带点子参数如 method.tau / format.codec）
            if (hasNamedEntries) {
                for (const [paramName, paramVal] of Object.entries(widgetsNamed)) {
                    const isControlField =
                        paramName === 'control_after_generate' || paramName.endsWith('.control_after_generate');
                    if (isControlField && !knownParamNames.has(paramName)) continue;

                    const isKnownTop = knownParamNames.has(paramName);
                    const rootName = paramName.includes('.') ? paramName.split('.')[0] : '';
                    const isKnownNested = Boolean(rootName && knownParamNames.has(rootName));
                    if (!isKnownTop && !isKnownNested) continue;

                    if (!(paramName in apiInputs) && paramVal !== undefined) {
                        apiInputs[paramName] = paramVal;
                    }
                }
            } else if (Array.isArray(widgetsValues)) {
                // 2b. 无 widgets_values_named 时，按 /object_info 顺序递归对齐 widgets_values 数组（支持动态下拉子参数）
                let wi = 0;

                const consumeParams = (paramEntries, prefix = '', isTopLevel = true) => {
                    for (let pi = 0; pi < paramEntries.length; pi++) {
                        const [paramName, paramSpec] = paramEntries[pi];
                        const fullName = prefix ? `${prefix}${paramName}` : paramName;
                        const slot = isTopLevel ? inputSlotByName.get(paramName) : null;
                        const specTypeName = getInputSpecTypeName(paramSpec);
                        const hasSocketlessOrDefault =
                            Array.isArray(paramSpec) &&
                            paramSpec[1] &&
                            typeof paramSpec[1] === 'object' &&
                            (paramSpec[1].socketless === true || 'default' in paramSpec[1]);
                        const isCustomWidget =
                            isTopLevel &&
                            !slot &&
                            (Boolean(nodeDef?.input?.required && paramName in nodeDef.input.required) || hasSocketlessOrDefault) &&
                            !PURE_SOCKET_TYPES.has(specTypeName);
                        const isWidget = isWidgetInputSpec(paramSpec) || isCustomWidget;

                        if (!isWidget && !slot?.widget) {
                            continue;
                        }
                        if (slot && !slot.widget && slot.link != null) {
                            continue;
                        }
                        if (wi >= widgetsValues.length) break;

                        const val = widgetsValues[wi];
                        wi += 1;

                        if (!(fullName in apiInputs) && val !== undefined) {
                            apiInputs[fullName] = val;
                        }

                        if (hasImplicitControlAfterGenerate(paramName, paramSpec) && wi < widgetsValues.length) {
                            const nextVal = widgetsValues[wi];
                            const nextParam = paramEntries[pi + 1];
                            const nextIsExplicitControlCombo =
                                nextParam &&
                                ((Array.isArray(nextParam[1]?.[0]) &&
                                    nextParam[1][0].some(c => CONTROL_AFTER_GENERATE_VALUES.has(c))) ||
                                    (nextParam[1]?.[0] === 'COMBO' &&
                                        Array.isArray(nextParam[1]?.[1]?.options) &&
                                        nextParam[1][1].options.some(c => CONTROL_AFTER_GENERATE_VALUES.has(c))));

                            if (typeof nextVal === 'string' && CONTROL_AFTER_GENERATE_VALUES.has(nextVal) && !nextIsExplicitControlCombo) {
                                wi += 1;
                            }
                        }

                        // 若为 COMFY_DYNAMICCOMBO_V3，紧接着按选中选项的 inputs 顺序消费其嵌套子控件
                        if (Array.isArray(paramSpec) && paramSpec[0] === 'COMFY_DYNAMICCOMBO_V3') {
                            const selectedKey = apiInputs[fullName] ?? val ?? getWidgetDefaultValue(paramSpec);
                            const subParams = getDynamicComboOptionParams(paramSpec, selectedKey);
                            if (subParams.length > 0) {
                                consumeParams(
                                    subParams.map(sp => [sp.name, sp.spec]),
                                    `${fullName}.`,
                                    false,
                                );
                            }
                        }
                    }
                };

                consumeParams(orderedParams, '', true);
            } else if (widgetsValues && typeof widgetsValues === 'object') {
                // 部分自定义节点使用字典格式存储 widgets_values
                for (const [paramName] of orderedParams) {
                    if (!(paramName in apiInputs) && paramName in widgetsValues && widgetsValues[paramName] !== undefined) {
                        apiInputs[paramName] = widgetsValues[paramName];
                    }
                }
            }

            // 2c. 对 /object_info 中声明为 required（含 COMFY_DYNAMICCOMBO_V3 已选选项内部）的缺失控件按默认值兜底
            const fillMissingRequired = (reqDefs, optDefs = null, prefix = '', checkSlots = true) => {
                if (reqDefs && typeof reqDefs === 'object') {
                    for (const [paramName, paramSpec] of Object.entries(reqDefs)) {
                        const fullName = prefix ? `${prefix}${paramName}` : paramName;
                        if (!(fullName in apiInputs)) {
                            const slot = checkSlots ? inputSlotByName.get(paramName) : null;
                            const specTypeName = getInputSpecTypeName(paramSpec);
                            const hasExplicitDefault =
                                Array.isArray(paramSpec) && paramSpec[1] && typeof paramSpec[1] === 'object' && 'default' in paramSpec[1];
                            const isCustomWidget = checkSlots && !slot && !PURE_SOCKET_TYPES.has(specTypeName);
                            if (isWidgetInputSpec(paramSpec) || hasExplicitDefault || isCustomWidget) {
                                apiInputs[fullName] = getWidgetDefaultValue(paramSpec);
                            }
                        }
                        if (Array.isArray(paramSpec) && paramSpec[0] === 'COMFY_DYNAMICCOMBO_V3') {
                            const matchedOpt = findDynamicComboOption(paramSpec, apiInputs[fullName]);
                            if (matchedOpt?.inputs) {
                                fillMissingRequired(matchedOpt.inputs.required, matchedOpt.inputs.optional, `${fullName}.`, false);
                            }
                        }
                    }
                }
                if (optDefs && typeof optDefs === 'object') {
                    for (const [paramName, paramSpec] of Object.entries(optDefs)) {
                        const fullName = prefix ? `${prefix}${paramName}` : paramName;
                        if (Array.isArray(paramSpec) && paramSpec[0] === 'COMFY_DYNAMICCOMBO_V3' && fullName in apiInputs) {
                            const matchedOpt = findDynamicComboOption(paramSpec, apiInputs[fullName]);
                            if (matchedOpt?.inputs) {
                                fillMissingRequired(matchedOpt.inputs.required, matchedOpt.inputs.optional, `${fullName}.`, false);
                            }
                        }
                    }
                }
            };
            fillMissingRequired(nodeDef?.input?.required, nodeDef?.input?.optional, '', true);
        } else {
            if (widgetsNamed) {
                for (const [k, v] of Object.entries(widgetsNamed)) {
                    if (k === 'control_after_generate') continue;
                    if (!(k in apiInputs) && v !== undefined) {
                        apiInputs[k] = v;
                    }
                }
            } else {
                warnings.push(`节点 #${nodeIdStr} (${node.type}) 未在 ComfyUI /object_info 中找到接口定义，仅保留连线或字典控件值。`);
            }
            if (widgetsValues && !Array.isArray(widgetsValues) && typeof widgetsValues === 'object') {
                for (const [k, v] of Object.entries(widgetsValues)) {
                    if (!(k in apiInputs) && v !== undefined) {
                        apiInputs[k] = v;
                    }
                }
            }
        }

        const title = node.title || nodeDef?.display_name || node.type;
        apiPrompt[nodeIdStr] = {
            class_type: node.type,
            inputs: apiInputs,
            _meta: {
                title,
            },
        };
    }

    return {
        apiPrompt,
        warnings,
        bypassedLoraNodes,
        nodeCount: Object.keys(apiPrompt).length,
        sourceFormat: 'ui',
    };
}

/**
 * 统一入口：自动识别格式并在需要时调用 /object_info 接口对齐转换
 * @param {any} rawWorkflow
 * @param {Record<string, any>} [objectInfo={}]
 * @returns {{ apiPrompt: Record<string, any>, warnings: string[], nodeCount: number, sourceFormat: 'ui' | 'api' }}
 */
export function ensureApiWorkflow(rawWorkflow, objectInfo = {}) {
    let candidate = rawWorkflow;
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate) && !Array.isArray(candidate.nodes)) {
        if (candidate.output && typeof candidate.output === 'object') {
            candidate = candidate.output;
        } else if (candidate.prompt && typeof candidate.prompt === 'object') {
            candidate = candidate.prompt;
        } else if (candidate.workflow && typeof candidate.workflow === 'object') {
            candidate = candidate.workflow;
        }
    }

    const format = detectWorkflowFormat(candidate);
    if (format === 'api') {
        return normalizeApiWorkflow(candidate, objectInfo);
    }
    if (format === 'ui') {
        return convertUiWorkflowToApi(candidate, objectInfo);
    }
    throw new Error('无法识别该工作流 JSON 格式：既不是 ComfyUI API 格式，也不是包含 nodes 数组的画布工作流格式。');
}

/**
 * 提取 /object_info 输入规格的端口类型名称
 * @param {any} spec
 * @returns {string}
 */
function getInputSpecTypeName(spec) {
    if (!Array.isArray(spec) || spec.length === 0) return '*';
    const [typeOrChoices] = spec;
    if (Array.isArray(typeOrChoices)) return 'COMBO';
    return typeof typeOrChoices === 'string' && typeOrChoices ? typeOrChoices : '*';
}

/**
 * 查找 COMFY_DYNAMICCOMBO_V3 中匹配指定 key 的子选项对象（未命中时回退第 1 项）
 */
function findDynamicComboOption(spec, selectedKey) {
    if (!Array.isArray(spec) || spec[0] !== 'COMFY_DYNAMICCOMBO_V3') return null;
    const options = Array.isArray(spec[1]?.options) ? spec[1].options : [];
    if (options.length === 0) return null;
    if (selectedKey !== undefined && selectedKey !== null && selectedKey !== '') {
        const hit = options.find(opt => opt && typeof opt === 'object' && String(opt.key) === String(selectedKey));
        if (hit) return hit;
    }
    return options.find(opt => opt && typeof opt === 'object') || null;
}

/**
 * 提取 COMFY_DYNAMICCOMBO_V3 指定选项内部的有序子参数列表（required 在前、optional 在后）
 * @param {any} spec
 * @param {any} selectedKey
 * @returns {Array<{ name: string, spec: any, required: boolean }>}
 */
export function getDynamicComboOptionParams(spec, selectedKey) {
    const opt = findDynamicComboOption(spec, selectedKey);
    if (!opt?.inputs || typeof opt.inputs !== 'object') return [];
    const list = [];
    if (opt.inputs.required && typeof opt.inputs.required === 'object') {
        for (const [name, subSpec] of Object.entries(opt.inputs.required)) {
            list.push({ name, spec: subSpec, required: true });
        }
    }
    if (opt.inputs.optional && typeof opt.inputs.optional === 'object') {
        for (const [name, subSpec] of Object.entries(opt.inputs.optional)) {
            list.push({ name, spec: subSpec, required: false });
        }
    }
    return list;
}

/**
 * 提取 /object_info Widget 输入规格的默认值
 * @param {any} spec
 * @returns {any}
 */
function getWidgetDefaultValue(spec) {
    if (!Array.isArray(spec) || spec.length === 0) return '';
    const [typeOrChoices, options] = spec;
    if (options && typeof options === 'object' && 'default' in options) {
        return options.default;
    }
    if (Array.isArray(typeOrChoices)) {
        return typeOrChoices.length > 0 ? typeOrChoices[0] : '';
    }
    if (typeOrChoices === 'COMFY_DYNAMICCOMBO_V3') {
        const list = Array.isArray(options?.options) ? options.options : [];
        const first = list[0];
        return first && typeof first === 'object' ? (first.key ?? '') : (first ?? '');
    }
    if (typeOrChoices === 'INT' || typeOrChoices === 'FLOAT') return 0;
    if (typeOrChoices === 'BOOLEAN') return false;
    if (typeOrChoices === 'BOUNDING_BOXES' || typeOrChoices === 'ARRAY') return [];
    return '';
}

/**
 * 计算每个 API 节点的拓扑层级（用于自动排版避免节点重叠）
 * @param {Record<string, any>} apiPrompt
 * @param {string[]} nodeIds
 * @returns {Map<string, number>}
 */
function computeApiNodeDepths(apiPrompt, nodeIds) {
    const memo = new Map();
    const visiting = new Set();

    const getDepth = nodeId => {
        if (memo.has(nodeId)) return memo.get(nodeId);
        if (visiting.has(nodeId)) return 0;
        visiting.add(nodeId);

        const node = apiPrompt[nodeId];
        let maxParentDepth = -1;
        if (node?.inputs && typeof node.inputs === 'object') {
            for (const val of Object.values(node.inputs)) {
                if (Array.isArray(val) && val.length >= 2) {
                    const parentId = String(val[0]);
                    if (parentId in apiPrompt && parentId !== nodeId) {
                        maxParentDepth = Math.max(maxParentDepth, getDepth(parentId));
                    }
                }
            }
        }

        visiting.delete(nodeId);
        const depth = maxParentDepth + 1;
        memo.set(nodeId, depth);
        return depth;
    };

    for (const id of nodeIds) {
        getDepth(id);
    }
    return memo;
}

/**
 * 将 ComfyUI API Prompt 格式工作流还原/转换为 ComfyUI 网页画布（UI LiteGraph）格式 JSON
 * 结合 `/object_info` 节点接口定义精确还原连线端口、Widget 顺序与隐式 `control_after_generate`，并按拓扑自动排版。
 *
 * @param {Record<string, any>} apiPrompt
 * @param {Record<string, any>} [objectInfo={}]
 * @returns {{ uiWorkflow: object, warnings: string[], nodeCount: number, linkCount: number }}
 */
export function convertApiWorkflowToUi(apiPrompt, objectInfo = {}) {
    if (!apiPrompt || typeof apiPrompt !== 'object' || Array.isArray(apiPrompt)) {
        throw new Error('工作流内容为空或格式无效，无法导出为画布格式。');
    }

    const rawEntries = Object.entries(apiPrompt).filter(
        ([, node]) => node && typeof node === 'object' && typeof node.class_type === 'string',
    );
    if (rawEntries.length === 0) {
        throw new Error('当前工作流中不包含有效节点，无法导出。');
    }

    // 按原始 ID 升序排列并分配稳定的 LiteGraph 正整数 ID
    rawEntries.sort(([a], [b]) => {
        const na = Number(a);
        const nb = Number(b);
        if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
        return String(a).localeCompare(String(b));
    });

    const usedUiIds = new Set();
    const idMap = new Map();
    let fallbackIdCursor = 1;
    let maxUiId = 0;

    for (const [origId] of rawEntries) {
        const parsedNum = Number(origId);
        if (Number.isInteger(parsedNum) && parsedNum > 0 && !usedUiIds.has(parsedNum)) {
            usedUiIds.add(parsedNum);
            idMap.set(origId, parsedNum);
            maxUiId = Math.max(maxUiId, parsedNum);
        }
    }
    for (const [origId] of rawEntries) {
        if (idMap.has(origId)) continue;
        while (usedUiIds.has(fallbackIdCursor)) {
            fallbackIdCursor += 1;
        }
        usedUiIds.add(fallbackIdCursor);
        idMap.set(origId, fallbackIdCursor);
        maxUiId = Math.max(maxUiId, fallbackIdCursor);
    }

    // 预扫描所有下游引用到的最大输出槽位索引，确保无 schema 或扩展输出也能生成对应 output 端口
    const maxReferencedOutSlot = new Map();
    for (const [, node] of rawEntries) {
        if (!node.inputs || typeof node.inputs !== 'object') continue;
        for (const val of Object.values(node.inputs)) {
            if (Array.isArray(val) && val.length >= 2) {
                const srcId = String(val[0]);
                const srcSlot = Math.max(0, Number(val[1]) || 0);
                maxReferencedOutSlot.set(srcId, Math.max(maxReferencedOutSlot.get(srcId) ?? -1, srcSlot));
            }
        }
    }

    // 初始化节点输出端口映射
    const uiNodesMap = new Map();
    const warnings = [];
    const nodeIds = rawEntries.map(([id]) => id);
    const depthMap = computeApiNodeDepths(apiPrompt, nodeIds);
    const columnCursors = new Map();

    for (const [origId, node] of rawEntries) {
        const uiId = idMap.get(origId);
        const nodeDef = objectInfo?.[node.class_type] || null;
        const outputTypes = Array.isArray(nodeDef?.output) ? nodeDef.output : [];
        const outputNames = Array.isArray(nodeDef?.output_name) ? nodeDef.output_name : [];
        const neededMaxSlot = maxReferencedOutSlot.get(origId) ?? -1;
        const totalOutputs = Math.max(outputTypes.length, neededMaxSlot + 1);

        const outputs = [];
        for (let i = 0; i < totalOutputs; i++) {
            const outType = i < outputTypes.length ? String(outputTypes[i] || '*') : '*';
            const outName = i < outputNames.length && outputNames[i] ? String(outputNames[i]) : outType === '*' ? `OUT_${i}` : outType;
            outputs.push({
                name: outName,
                type: outType,
                links: [],
                slot_index: i,
            });
        }

        uiNodesMap.set(origId, {
            id: uiId,
            type: node.class_type,
            pos: [0, 0],
            size: [300, 140],
            flags: {},
            order: 0,
            mode: 0,
            inputs: [],
            outputs,
            title: node._meta?.title || nodeDef?.display_name || node.class_type,
            properties: {
                'Node name for S&R': node.class_type,
            },
            widgets_values: [],
            widgets_values_named: {},
        });
    }

    // 填充每个节点的 inputs、widgets_values 与全局 links
    const links = [];
    let nextLinkId = 1;
    let orderCursor = 0;

    for (const [origId, node] of rawEntries) {
        const uiNode = uiNodesMap.get(origId);
        const nodeDef = objectInfo?.[node.class_type] || null;
        const nodeInputs = node.inputs && typeof node.inputs === 'object' ? node.inputs : {};

        const attachLink = (slotName, slotType, srcRef, widgetMeta = null) => {
            const srcId = String(srcRef[0]);
            const srcSlot = Math.max(0, Number(srcRef[1]) || 0);
            const srcUiNode = uiNodesMap.get(srcId);
            if (!srcUiNode) {
                warnings.push(`节点 #${origId} (${node.class_type}) 的输入 "${slotName}" 引用了不存在的上游节点 #${srcId}，已跳过该连线。`);
                return;
            }

            const linkId = nextLinkId++;
            const targetSlotIdx = uiNode.inputs.length;
            const resolvedType =
                slotType && slotType !== '*'
                    ? slotType
                    : srcUiNode.outputs[srcSlot]?.type && srcUiNode.outputs[srcSlot].type !== '*'
                      ? srcUiNode.outputs[srcSlot].type
                      : '*';

            const inputEntry = {
                name: slotName,
                type: resolvedType,
                link: linkId,
            };
            if (widgetMeta) {
                inputEntry.widget = widgetMeta;
            }
            uiNode.inputs.push(inputEntry);

            if (srcUiNode.outputs[srcSlot]) {
                srcUiNode.outputs[srcSlot].links.push(linkId);
            }
            links.push([linkId, srcUiNode.id, srcSlot, uiNode.id, targetSlotIdx, resolvedType]);
        };

        if (nodeDef) {
            const orderedParams = getOrderedInputParams(nodeDef);
            const handledKeys = new Set();

            const emitUiParams = (paramEntries, prefix = '', isTopLevel = true) => {
                for (let pi = 0; pi < paramEntries.length; pi++) {
                    const [paramName, paramSpec] = paramEntries[pi];
                    const fullName = prefix ? `${prefix}${paramName}` : paramName;
                    handledKeys.add(fullName);

                    const val = nodeInputs[fullName];
                    const isLinked = Array.isArray(val) && val.length >= 2;
                    const isWidget = isWidgetInputSpec(paramSpec);
                    const specType = getInputSpecTypeName(paramSpec);

                    if (!isWidget) {
                        if (isTopLevel) {
                            if (isLinked) {
                                attachLink(paramName, specType, val);
                            } else {
                                uiNode.inputs.push({
                                    name: paramName,
                                    type: specType,
                                    link: null,
                                });
                            }
                        }
                        continue;
                    }

                    // Widget 参数：同步写入 widgets_values（位置顺序）与 widgets_values_named（精确键名）
                    const rawWidgetVal =
                        val && typeof val === 'object' && !Array.isArray(val) && '__value__' in val ? val.__value__ : val;
                    const widgetVal = !isLinked && rawWidgetVal !== undefined ? rawWidgetVal : getWidgetDefaultValue(paramSpec);
                    uiNode.widgets_values.push(widgetVal);
                    uiNode.widgets_values_named[fullName] = widgetVal;

                    if (isLinked && isTopLevel) {
                        attachLink(paramName, specType, val, { name: paramName });
                    }

                    // 补齐 seed / noise_seed 后的隐式 control_after_generate 占位
                    if (hasImplicitControlAfterGenerate(paramName, paramSpec)) {
                        const nextParam = paramEntries[pi + 1];
                        const nextIsExplicitControlCombo =
                            nextParam &&
                            ((Array.isArray(nextParam[1]?.[0]) &&
                                nextParam[1][0].some(c => CONTROL_AFTER_GENERATE_VALUES.has(c))) ||
                                (nextParam[1]?.[0] === 'COMBO' &&
                                    Array.isArray(nextParam[1]?.[1]?.options) &&
                                    nextParam[1][1].options.some(c => CONTROL_AFTER_GENERATE_VALUES.has(c))));

                        if (!nextIsExplicitControlCombo) {
                            uiNode.widgets_values.push('fixed');
                            uiNode.widgets_values_named[prefix ? `${fullName}.control_after_generate` : 'control_after_generate'] = 'fixed';
                        }
                    }

                    // 同步输出 COMFY_DYNAMICCOMBO_V3 当前选中选项的嵌套子控件（如 method.tau、format.codec）
                    if (Array.isArray(paramSpec) && paramSpec[0] === 'COMFY_DYNAMICCOMBO_V3') {
                        const subParams = getDynamicComboOptionParams(paramSpec, widgetVal);
                        if (subParams.length > 0) {
                            emitUiParams(
                                subParams.map(sp => [sp.name, sp.spec]),
                                `${fullName}.`,
                                false,
                            );
                        }
                    }
                }
            };

            emitUiParams(orderedParams, '', true);

            // 补充未在 schema 中列出的动态连线输入，以及尚未处理的带点嵌套字面量输入（如旧 schema 缺失动态子项时兜底保留）
            for (const [extraKey, val] of Object.entries(nodeInputs)) {
                if (handledKeys.has(extraKey)) continue;
                if (Array.isArray(val) && val.length >= 2) {
                    attachLink(extraKey, '*', val);
                } else if (val !== undefined && extraKey.includes('.')) {
                    const unwrapped = val && typeof val === 'object' && '__value__' in val ? val.__value__ : val;
                    uiNode.widgets_values_named[extraKey] = unwrapped;
                    uiNode.widgets_values.push(unwrapped);
                }
            }
        } else {
            warnings.push(`节点 #${origId} (${node.class_type}) 缺少 /object_info 定义，已按通用格式推断连线与控件值。`);
            for (const [paramName, val] of Object.entries(nodeInputs)) {
                if (Array.isArray(val) && val.length >= 2) {
                    attachLink(paramName, '*', val);
                } else if (val !== undefined) {
                    const unwrapped = val && typeof val === 'object' && '__value__' in val ? val.__value__ : val;
                    uiNode.widgets_values.push(unwrapped);
                    uiNode.widgets_values_named[paramName] = unwrapped;
                }
            }
        }

        // 计算节点排版位置与宽高估算
        const depth = depthMap.get(origId) || 0;
        const curY = columnCursors.get(depth) ?? 80;
        const hasLongText = uiNode.widgets_values.some(v => typeof v === 'string' && v.length > 40);
        const estHeight = Math.max(
            90,
            60 + Math.max(uiNode.inputs.length, uiNode.outputs.length) * 22 + uiNode.widgets_values.length * 26 + (hasLongText ? 70 : 0),
        );
        const estWidth = hasLongText ? 360 : 310;

        uiNode.pos = [80 + depth * 400, curY];
        uiNode.size = [estWidth, estHeight];
        uiNode.order = orderCursor++;
        columnCursors.set(depth, curY + estHeight + 50);
    }

    const nodes = rawEntries.map(([origId]) => uiNodesMap.get(origId));

    return {
        uiWorkflow: {
            last_node_id: maxUiId,
            last_link_id: nextLinkId - 1,
            nodes,
            links,
            groups: [],
            config: {},
            extra: {
                ds: {
                    scale: 0.85,
                    offset: [0, 0],
                },
            },
            version: 0.4,
        },
        warnings,
        nodeCount: nodes.length,
        linkCount: links.length,
    };
}
