/**
 * Qin图视工作室 —— 中央状态管理与默认配置工厂
 * 管理全部状态模型（生图工作流、双轨预设、角色参考图、替换规则、
 * 标签捕捉、NovelAI V5/V4.5/V4/V3、独立视频工作流/端口/32倍数倍率、独立超时），
 * 并扩展多 ComfyUI 算力节点管理、创作台草稿、剧本分镜状态与服务端自动防抖落盘。
 */

import { bindWorkspaceUser, studioApi } from './api.js';
import { DEFAULT_NOVELAI_NEGATIVE } from './core/novelai-client.js';
import { createDefaultCloudConfig } from './core/cloud-presets.js';
import { LLM_PROTOCOLS, withLlmProtocol } from './core/llm-profile.js';

export function createDefaultConfig() {
    return {
        version: 2,
        theme: 'light', // 'light' | 'dark'
        uiTheme: null, // 完整 ST 级自定义主题配置（colors + layout + customCss）
        imageEngine: 'comfyui', // 'comfyui' | 'novelai' | 'cloud_api'
        videoEngine: 'comfyui', // 'comfyui' | 'cloud_api'
        comfyUrl: 'http://127.0.0.1:8188',
        endpoints: [
            { id: 'local_default', name: '本机 ComfyUI (8188)', url: 'http://127.0.0.1:8188', role: 'both' },
            { id: 'director_tunnel', name: '局部精修云端隧道 (8288)', url: 'http://127.0.0.1:8288', role: 'director' },
            { id: 'video_alt', name: '独立视频端 (8189)', url: 'http://127.0.0.1:8189', role: 'video' },
        ],
        sourceKey: 'auto',

        // 超时配置（秒，0 = 不限时）
        imageTimeoutSec: 600,

        // 生图工作流状态
        workflowApiPrompt: null,
        workflowSourceLabel: '',
        workflowKey: '',
        workflowNodeSchemas: {},
        bypassedLoraNodes: [],
        textSlotsMeta: [],
        sizeTargetsMeta: [],
        positiveSlotId: '',
        extraPositiveSlotIds: [],
        customTextValues: {},
        paramOverrides: {},
        positivePrefix: '',
        positiveSuffix: '',
        width: 832,
        height: 1216,
        align64: true,
        overrideSize: true,
        randomizeSeed: true,
        fixedSeed: 42,

        // 双轨预设 + 工作流独立记忆
        presets: {},
        activePreset: '',
        promptPresets: {},
        activePromptPreset: '',
        promptMismatchState: null,
        workflowMemory: {},

        // 标签解析与替换规则
        tagPreset: 'xml_image',
        tagMode: 'tag_pair',
        startTag: '<image>',
        endTag: '</image>',
        regexPattern: '<image>([\\s\\S]*?)<\\/image>',
        promptReplacements: [],

        // 角色参考图（支持 Picture 1~N 动态多图接节点）
        refDefaultImage: '',
        refImageRules: [],
        refAutoDynamicWiring: true,
        refSubfolder: 'st_refs',

        // NovelAI V5 / V4.5 / V4 / V3 独立配置
        novelai: {
            apiKey: '',
            apiUrl: '',
            subscriptionUrl: '',
            model: 'nai-diffusion-5-full',
            customModel: '',
            sampler: 'k_euler_ancestral',
            noiseSchedule: 'karras',
            steps: 28,
            scale: 5.5,
            cfgRescale: 0,
            ucPreset: 0,
            qualityToggle: true,
            varietyPlus: false,
            smea: false,
            smeaDyn: false,
            anlasGuard: true,
            useGlobalAffixes: true,
            positivePrefix: '',
            positiveSuffix: '',
            negativePrompt: DEFAULT_NOVELAI_NEGATIVE,
        },

        // 独立视频（I2V）配置子树
        video: {
            enabled: true,
            mediaStartTag: '<media>',
            mediaEndTag: '</media>',
            videoStartTag: '[video]',
            videoEndTag: '[/video]',
            comfyUrl: '', // 留空自动沿用主 comfyUrl
            timeoutSec: 1800,
            sizeMode: 'scale', // 'scale' | 'fixed'
            resolutionScale: 0.5,
            width: 480,
            height: 832,
            align32: true,
            resizeInputFrame: true,
            overrideSize: true,
            overrideLength: false,
            frameCount: 81,
            overrideFps: false,
            fps: 16,
            randomizeSeed: true,
            fixedSeed: 42,
            workflowApiPrompt: null,
            workflowSourceLabel: '',
            workflowKey: '',
            workflowNodeSchemas: {},
            bypassedLoraNodes: [],
            textSlotsMeta: [],
            inputImageNodesMeta: [],
            inputImageNodeId: '',
            mediaBindings: {},
            positiveSlotId: '',
            extraPositiveSlotIds: [],
            positivePrefix: '',
            positiveSuffix: '',
            promptReplacements: [],
            customTextValues: {},
            paramOverrides: {},
            presets: {},
            activePreset: '',
            promptPresets: {},
            activePromptPreset: '',
            workflowMemory: {},
        },

        // Qin视觉导演台（Director Canvas）配置子树
        director: {
            comfyUrl: '', // 留空沿用主 comfyUrl，可单独填写如 http://127.0.0.1:8288
            pipelineMode: 'h3_fast', // 'h3_fast' | 'h3_to_moss' | 'moss_direct'
            loraPreset: 'clean_edit', // 'clean_edit' | 'anime_sakuga' | 'realism_skin' | 'phone_photo'
            lockOutsideMask: false,
            mossDenoise: 0.34,
            mossSpeedMode: 'fast_8steps', // 'fast_8steps' | 'quality_50steps'
            refineEngine: 'comfyui', // 经典管线的精修引擎：'comfyui'（本地，默认） | 'cloud'（云端改图档案）
            cloudEditProfileId: '', // 云端改图使用的已保存生图档案 ID，留空则自动选第一个已配置完整的
            cloudAttachOverlay: false, // 云端改图时是否把带编号标记的示意图作为附加参考图一并发送
            useVisionApi: false,
            visionProfileId: '',
            visionProfileModel: '',
            visionProfileProvider: '',
            visionProvider: 'gemini', // 'gemini' | 'openai_compat' | 'anthropic'
            visionBaseUrl: '',
            visionApiKey: '',
            visionModel: 'gemini-2.5-flash',
        },

        // 大语言模型（RP / 剧本分镜引擎）配置
        llm: {
            activeProfileId: 'llm_default',
            editorProfileId: '',
            modelSelections: {},
            profiles: [
                {
                    id: 'llm_default',
                    name: '默认 OpenAI 兼容端点',
                    provider: 'openai_compat', // 'openai_compat' | 'gemini' | 'anthropic'
                    baseUrl: 'https://api.openai.com/v1',
                    apiKey: '',
                    model: 'gpt-4o-mini',
                },
                {
                    id: 'llm_gemini',
                    name: 'Google Gemini 原生',
                    provider: 'gemini',
                    baseUrl: 'https://generativelanguage.googleapis.com',
                    apiKey: '',
                    model: 'gemini-2.5-flash',
                },
            ],
            userName: '导演',
            userPersona: '',
        },

        // 剧本分镜 RP 剧场偏好（左右面板默认浮动按需唤出，绝不挤压中央沉浸阅读流）
        rp: {
            mode: 'rp', // 'rp' | 'freeform'
            activePresetId: '',
            activeCharId: '',
            activeChatId: '',
            autoGenerateOnReply: false,
            imageReferenceMode: 'auto',
            imageReferenceItems: [],
            videoReferenceMode: 'auto',
            videoReferenceItems: [],
            videoUseStoryboardFrame: true,
            showReasoning: false,
            collapseRawTags: true,
            injectCharVisualPrompt: false,
            immersiveFullscreen: false,
            showLeftDrawer: false,
            showRightDrawer: false,
        },

        // AI 伙伴（局部精修 AI + 节点工坊 AI 共用）
        agent: {
            llmProfileId: '', // 留空沿用 llm.activeProfileId
            comfyTarget: 'main', // 'main' | 'video' | 'director' | 'custom'
            customComfyUrl: '',
            maxSteps: 16,
            sendImages: true,
            editSkillIds: ['builtin_comfy_core', 'builtin_h3_edit', 'builtin_moss_refine'],
            workshopSkillIds: ['builtin_comfy_core', 'builtin_video_debug'],
            editSessionId: '',
            workshopSessionId: '',
        },

        // 第三方云端图视中转站（GPT-Image / Seedream / 即梦 / 海螺 H3 / Gemini / Sora / Veo / 可灵）
        cloud: createDefaultCloudConfig(),

        // 工作室 UI 草稿记忆
        studioDraft: {
            prompt: '',
            batchCount: 1,
            lockSeed: false,
            pinnedRefImages: [],
            videoPrompt: '',
            storyboardText: '',
        },
    };
}

function deepMergeConfig(base, incoming) {
    if (!incoming || typeof incoming !== 'object') return base;
    const out = { ...base };
    for (const [k, v] of Object.entries(incoming)) {
        if (v === undefined) continue;
        if (
            v !== null &&
            typeof v === 'object' &&
            !Array.isArray(v) &&
            base[k] !== null &&
            typeof base[k] === 'object' &&
            !Array.isArray(base[k]) &&
            ['novelai', 'video', 'studioDraft', 'director', 'llm', 'rp', 'cloud', 'agent'].includes(k)
        ) {
            out[k] = deepMergeConfig(base[k], v);
        } else {
            out[k] = v;
        }
    }
    // 兼容旧版 STLP video.align16 -> align32
    if (out.video && out.video.align32 === undefined && out.video.align16 !== undefined) {
        out.video.align32 = Boolean(out.video.align16);
    }
    return out;
}

function mergeWorkspaceConfig(base, incoming) {
    const merged = deepMergeConfig(base, incoming);
    // 旧版生图和视频共用根词典。复制一份旧规则，以后两个词典各自维护。
    if (merged.video && !Array.isArray(incoming?.video?.promptReplacements)) {
        merged.video = {
            ...merged.video,
            promptReplacements: Array.isArray(incoming?.promptReplacements)
                ? structuredClone(incoming.promptReplacements)
                : base.video?.promptReplacements || [],
        };
    }
    if (merged.llm) {
        const selections = { ...merged.llm.modelSelections };
        for (const scope of ['storyboard', 'director', 'workshop']) {
            if (selections[scope]) continue;
            const profile = resolveLlmProfileFor(merged, scope);
            if (profile?.model) selections[scope] = { profileId: profile.id, model: profile.model };
        }
        merged.llm = { ...merged.llm, modelSelections: selections };
    }
    return merged;
}

const LLM_SCOPES = ['storyboard', 'director', 'workshop', 'vision'];

function savedLlmProtocol(config, scope) {
    const provider = scope === 'vision' ? config.director?.visionProfileProvider : config.llm?.modelSelections?.[scope]?.provider;
    return LLM_PROTOCOLS.includes(provider) ? provider : '';
}

export function resolveLlmProfileFor(config, scope) {
    const profiles = config.llm?.profiles || [];
    const provider = savedLlmProtocol(config, scope);
    if (scope === 'vision') {
        const vision = config.director || {};
        const linked = profiles.find(profile => profile.id === vision.visionProfileId);
        if (!linked) return null;
        const profile = vision.visionProfileModel ? { ...linked, model: vision.visionProfileModel } : linked;
        return withLlmProtocol(profile, provider);
    }
    const selection = config.llm?.modelSelections?.[scope];
    const savedProfile = profiles.find(profile => profile.id === selection?.profileId);
    if (savedProfile) return withLlmProtocol({ ...savedProfile, model: selection.model || savedProfile.model }, provider);
    const defaultProfileId = (scope !== 'storyboard' && config.agent?.llmProfileId) || config.llm?.activeProfileId;
    return profiles.find(profile => profile.id === defaultProfileId) || profiles[0] || null;
}

export function resolveDirectorVisionProfile(config) {
    const vision = config.director || {};
    const linked = resolveLlmProfileFor(config, 'vision');
    if (linked) return linked;
    return {
        provider: vision.visionProvider || 'gemini',
        baseUrl: vision.visionBaseUrl || '',
        apiKey: vision.visionApiKey || '',
        model: vision.visionModel || '',
        promptCacheKey: vision.visionPromptCacheKey,
        openAiApiMode: vision.visionOpenAiApiMode,
        streamUsage: vision.visionStreamUsage,
        anthropicCacheTtl: vision.visionAnthropicCacheTtl,
        anthropicSessionHeader: vision.visionAnthropicSessionHeader,
    };
}

class StudioStore {
    constructor() {
        this.config = createDefaultConfig();
        this.gallery = [];
        this.diskUsage = { fileCount: 0, totalBytes: 0 };
        this.health = null;
        this.comfyStats = {
            image: { ok: false, checkedAt: 0, error: '未检测' },
            video: { ok: false, checkedAt: 0, error: '未检测' },
        };
        this.activeView = 'storyboard';
        this.activeStageItem = null; // 创作台当前大舞台展示作品
        this.prevStageItem = null; // 用于 A/B 卷帘对比
        this.videoStageSource = null; // 图生视频当前选中的首帧
        this.activeVideoItem = null; // 图生视频当前展示成品

        // 多账号与 RP 剧场运行态
        this.auth = {
            authenticated: false,
            user: null,
            system: { authMode: 'local_single', allowRegistration: true, accountCount: 1 },
            accounts: [],
        };
        this.rpPresets = [];
        this.rpCharacters = [];
        this.worldBooks = [];
        this.rpChatList = [];
        this.activeRpChat = null;
        this.rpChatSelectionVersion = 0;
        this.customThemes = [];
        this.cloudRefImages = []; // 视觉创作台云端改图参考图（运行态，不撑大 config.json）

        this.listeners = new Set();
        this._saveTimer = null;
        this._saveChain = Promise.resolve();
        this._pendingSave = null;
        this._savedCloudConfig = null;
    }

    getLlmEditorProfile() {
        const list = this.config.llm?.profiles || [];
        const { editorProfileId, activeProfileId } = this.config.llm || {};
        return list.find(p => p.id === editorProfileId) || list.find(p => p.id === activeProfileId) || list[0] || null;
    }

    getLlmProfileFor(scope) {
        return resolveLlmProfileFor(this.config, scope);
    }

    getLlmProtocol(scope) {
        return savedLlmProtocol(this.config, scope);
    }

    setLlmSelection(scope, profileId, model = '') {
        if (!LLM_SCOPES.includes(scope)) return;
        if ((scope !== 'vision' || profileId) &&
            !(this.config.llm?.profiles || []).some(profile => profile.id === profileId)) return;
        const modelId = String(model || '').trim();
        this.updateConfig(config => {
            if (scope === 'vision') {
                if (config.director.visionProfileId !== profileId) config.director.visionProfileProvider = '';
                config.director.visionProfileId = profileId;
                config.director.visionProfileModel = profileId ? modelId : '';
            } else {
                const previous = config.llm.modelSelections?.[scope];
                const provider = previous?.profileId === profileId ? savedLlmProtocol(config, scope) : '';
                config.llm.modelSelections = {
                    ...config.llm.modelSelections,
                    [scope]: { profileId, model: modelId, ...(provider ? { provider } : {}) },
                };
            }
        }, { immediate: true, topic: 'agent_silent' });
    }

    setLlmProtocol(scope, provider) {
        if (!LLM_SCOPES.includes(scope) || (provider !== '' && !LLM_PROTOCOLS.includes(provider))) return;
        const profile = this.getLlmProfileFor(scope);
        if (!profile) return;
        this.updateConfig(config => {
            if (scope === 'vision') {
                config.director.visionProfileProvider = provider;
            } else {
                const saved = config.llm.modelSelections?.[scope];
                config.llm.modelSelections = {
                    ...config.llm.modelSelections,
                    [scope]: {
                        profileId: profile.id,
                        model: saved?.profileId === profile.id ? saved.model || '' : '',
                        ...(provider ? { provider } : {}),
                    },
                };
            }
        }, { immediate: true, topic: 'agent_silent' });
    }

    getActiveCloudImageProfile() {
        const list = this.config.cloud?.imageProfiles || [];
        return list.find(p => p.id === this.config.cloud?.activeImageProfileId) || list[0] || null;
    }

    getActiveCloudVideoProfile() {
        const list = this.config.cloud?.videoProfiles || [];
        return list.find(p => p.id === this.config.cloud?.activeVideoProfileId) || list[0] || null;
    }

    hasUnsavedCloudProfile(kind, profile) {
        const saved = this._savedCloudConfig;
        if (!saved || saved.workspaceId !== this.auth.user?.userId) return false;
        const previous = saved.cloud?.[`${kind}Profiles`]?.find(p => p.id === profile.id);
        return JSON.stringify(previous) !== JSON.stringify(profile);
    }

    subscribe(fn) {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    }

    emit(topic = 'all', payload = null) {
        for (const fn of this.listeners) {
            try {
                fn(topic, payload);
            } catch (err) {
                console.error('[StudioStore listener error]', err);
            }
        }
    }

    getEffectiveVideoComfyUrl() {
        const custom = String(this.config.video?.comfyUrl || '').trim();
        return custom || String(this.config.comfyUrl || 'http://127.0.0.1:8188').trim();
    }

    /** AI 伙伴 / 节点工坊默认操作的 ComfyUI 地址 */
    getAgentComfyUrl() {
        const a = this.config.agent || {};
        if (a.comfyTarget === 'custom' && String(a.customComfyUrl || '').trim()) return String(a.customComfyUrl).trim();
        if (a.comfyTarget === 'video') return this.getEffectiveVideoComfyUrl();
        if (a.comfyTarget === 'director') return this.getEffectiveDirectorComfyUrl();
        return String(this.config.comfyUrl || 'http://127.0.0.1:8188').trim();
    }

    getAgentLlmProfile() {
        const list = this.config.llm?.profiles || [];
        const id = this.config.agent?.llmProfileId || this.config.llm?.activeProfileId;
        return list.find(p => p.id === id) || list[0] || null;
    }

    getEffectiveDirectorComfyUrl() {
        const custom = String(this.config.director?.comfyUrl || '').trim();
        return custom || String(this.config.comfyUrl || 'http://127.0.0.1:8188').trim();
    }

    async init() {
        const authRes = await studioApi.getAuthMe().catch(() => null);
        if (!authRes) return false;
        this.auth = {
            authenticated: Boolean(authRes.authenticated),
            user: authRes.user || null,
            system: authRes.system || { authMode: 'local_single', allowRegistration: true, accountCount: 1 },
            accounts: Array.isArray(authRes.accounts) ? authRes.accounts : [],
        };

        bindWorkspaceUser(this.auth.user?.userId);
        if (!this.auth.authenticated) {
            this.emit('auth');
            return false;
        }

        await this.loadUserWorkspaceData();
        return true;
    }

    async loadUserWorkspaceData() {
        if (this._savedCloudConfig?.workspaceId !== this.auth.user?.userId) this.videoStageSource = null;
        const [cfgRes, galRes, healthRes, presetsRes, charsRes, themesRes] = await Promise.all([
            studioApi.getConfig().catch(() => ({ config: null })),
            studioApi.getGallery().catch(() => ({ items: [], disk: { fileCount: 0, totalBytes: 0 } })),
            studioApi.getHealth().catch(() => null),
            studioApi.listRpPresets().catch(() => ({ presets: [] })),
            studioApi.listRpCharacters().catch(() => ({ characters: [] })),
            studioApi.listThemes().catch(() => ({ themes: [] })),
        ]);

        this.config = cfgRes?.config ? mergeWorkspaceConfig(createDefaultConfig(), cfgRes.config) : createDefaultConfig();
        this._savedCloudConfig = { workspaceId: this.auth.user?.userId, cloud: structuredClone(this.config.cloud) };
        this.gallery = Array.isArray(galRes?.items) ? galRes.items : [];
        this.diskUsage = galRes?.disk || { fileCount: 0, totalBytes: 0 };
        this.health = healthRes;
        // 版本号以服务端 package.json 为唯一来源，侧栏页脚随之显示。
        if (typeof document !== 'undefined' && healthRes?.version) {
            const badge = document.getElementById('qin_app_version');
            if (badge) badge.textContent = `v${healthRes.version}`;
        }
        this.rpPresets = Array.isArray(presetsRes?.presets) ? presetsRes.presets : [];
        this.rpCharacters = Array.isArray(charsRes?.characters) ? charsRes.characters : [];
        this.worldBooks = (await studioApi.listWorldBooks().catch(() => ({ books: [] }))).books || [];
        this.customThemes = Array.isArray(themesRes?.themes) ? themesRes.themes : [];
        this.rpChatList = [];
        this.activeRpChat = null;

        // 默认选中首个预设和首个角色及其最近对话
        if (!this.config.rp.activePresetId && this.rpPresets.length > 0) {
            this.config.rp.activePresetId = this.rpPresets[0].id;
        }
        if (!this.config.rp.activeCharId && this.rpCharacters.length > 0) {
            this.config.rp.activeCharId = this.rpCharacters[0].id;
        }
        if (this.config.rp.activeCharId) {
            await this.selectRpCharacter(this.config.rp.activeCharId, { silent: true });
        }

        const firstImage = this.gallery.find(x => x.mediaType !== 'video') || null;
        const secondImage = this.gallery.filter(x => x.mediaType !== 'video')[1] || null;
        const firstVideo = this.gallery.find(x => x.mediaType === 'video') || null;
        this.activeStageItem = firstImage;
        this.prevStageItem = secondImage;
        this.activeVideoItem = firstVideo;

        this.emit('init');
    }

    async refreshRpPresets() {
        const res = await studioApi.listRpPresets();
        this.rpPresets = Array.isArray(res?.presets) ? res.presets : [];
        if (!this.rpPresets.some(p => p.id === this.config.rp.activePresetId)) {
            this.config.rp.activePresetId = this.rpPresets[0]?.id || '';
        }
        this.emit('rp');
    }

    async refreshWorldBooks() {
        const res = await studioApi.listWorldBooks();
        this.worldBooks = Array.isArray(res?.books) ? res.books : [];
        this.emit('rp');
    }

    async refreshCustomThemes() {
        const res = await studioApi.listThemes().catch(() => ({ themes: [] }));
        this.customThemes = Array.isArray(res?.themes) ? res.themes : [];
        this.emit('theme');
    }

    async refreshRpCharacters() {
        const res = await studioApi.listRpCharacters();
        this.rpCharacters = Array.isArray(res?.characters) ? res.characters : [];
        if (!this.rpCharacters.some(c => c.id === this.config.rp.activeCharId)) {
            this.config.rp.activeCharId = this.rpCharacters[0]?.id || '';
        }
        this.emit('rp');
    }

    async selectRpCharacter(charId, { silent = false } = {}) {
        const selection = ++this.rpChatSelectionVersion;
        const workspaceId = this.auth.user?.userId;
        const isCurrent = () => selection === this.rpChatSelectionVersion && workspaceId === this.auth.user?.userId;
        this.config.rp.activeCharId = charId || '';
        this.rpChatList = [];
        this.activeRpChat = null;
        if (charId) {
            const res = await studioApi.listRpChats(charId).catch(() => ({ chats: [] }));
            if (!isCurrent()) return;
            this.rpChatList = Array.isArray(res?.chats) ? res.chats : [];
            const targetChatId =
                this.rpChatList.some(x => x.id === this.config.rp.activeChatId)
                    ? this.config.rp.activeChatId
                    : this.rpChatList[0]?.id || '';
            if (targetChatId) {
                const detail = await studioApi.getRpChat(charId, targetChatId).catch(() => null);
                if (!isCurrent()) return;
                if (detail?.chat) {
                    this.activeRpChat = detail.chat;
                    this.config.rp.activeChatId = detail.chat.id;
                }
            }
        }
        if (!silent) {
            this.scheduleSave(false);
            this.emit('rp');
        }
    }

    async selectRpChat(charId, chatId) {
        if (this.config.rp.activeCharId !== charId) return;
        const selection = ++this.rpChatSelectionVersion;
        const workspaceId = this.auth.user?.userId;
        const detail = await studioApi.getRpChat(charId, chatId);
        if (detail?.chat && selection === this.rpChatSelectionVersion && workspaceId === this.auth.user?.userId && this.config.rp.activeCharId === charId) {
            this.activeRpChat = detail.chat;
            this.config.rp.activeChatId = detail.chat.id;
            this.scheduleSave(false);
            this.emit('rp');
        }
    }

    upsertRpChatSummary(chat) {
        const lastMsg = chat.messages?.at(-1);
        const summary = {
            id: chat.id,
            characterId: chat.characterId,
            title: chat.title,
            messageCount: chat.messages?.length || 0,
            preview: lastMsg ? String(lastMsg.content || '').slice(0, 72) : '',
            createdAt: chat.createdAt,
            updatedAt: chat.updatedAt,
            ...(chat.branchFrom ? { branchFrom: chat.branchFrom } : {}),
        };
        const index = this.rpChatList.findIndex(item => item.id === chat.id);
        if (index >= 0) this.rpChatList[index] = summary;
        else this.rpChatList.unshift(summary);
    }

    registerRpChatBranch(source, branch, workspaceId, selection) {
        // 请求期间用户可能切换角色或会话，此时不抢夺其当前阅读位置。
        if (this.auth.user?.userId !== workspaceId || this.config.rp.activeCharId !== branch.characterId) return false;
        this.upsertRpChatSummary(branch);
        const selectBranch = this.activeRpChat === source && this.rpChatSelectionVersion === selection;
        if (selectBranch) {
            this.activeRpChat = branch;
            this.config.rp.activeChatId = branch.id;
            this.scheduleSave(false);
        }
        this.emit('rp');
        return selectBranch;
    }

    updateConfig(mutator, { immediate = false, topic = 'config' } = {}) {
        if (typeof mutator === 'function') {
            mutator(this.config);
        } else if (mutator && typeof mutator === 'object') {
            Object.assign(this.config, mutator);
        }
        this.emit(topic);
        this.scheduleSave(immediate);
    }

    scheduleSave(immediate = false) {
        const workspaceId = this.auth.user?.userId;
        if (!workspaceId) return;
        this._pendingSave = { config: this.config, workspaceId };
        clearTimeout(this._saveTimer);
        const save = () => this.flushConfigSave().catch(err => console.error('[保存配置失败]', err));
        if (immediate) save();
        else this._saveTimer = setTimeout(save, 350);
    }

    async flushConfigSave() {
        clearTimeout(this._saveTimer);
        this._saveTimer = null;
        const pending = this._pendingSave;
        if (pending) {
            this._pendingSave = null;
            const snapshot = structuredClone(pending.config);
            const currentSave = this._saveChain.catch(() => { }).then(async () => {
                const result = await studioApi.saveConfig(snapshot, pending.workspaceId);
                if (this.auth.user?.userId === pending.workspaceId) {
                    this._savedCloudConfig = { workspaceId: pending.workspaceId, cloud: snapshot.cloud };
                }
                return result;
            });
            this._saveChain = currentSave;
            currentSave.catch(() => {
                if (!this._pendingSave && this._saveChain === currentSave && this.auth.user?.userId === pending.workspaceId) {
                    this._pendingSave = pending;
                }
            });
        }
        await this._saveChain;
    }

    async refreshGallery() {
        const res = await studioApi.getGallery();
        this.gallery = Array.isArray(res?.items) ? res.items : [];
        this.diskUsage = res?.disk || { fileCount: 0, totalBytes: 0 };
        this.emit('gallery');
        return this.gallery;
    }

    prependGalleryItem(item) {
        if (!item) return;
        this.gallery.unshift(item);
        this.diskUsage.fileCount = (this.diskUsage.fileCount || 0) + 1;
        this.diskUsage.totalBytes = (this.diskUsage.totalBytes || 0) + (Number(item.sizeBytes) || 0);
        if (item.mediaType === 'video') {
            this.activeVideoItem = item;
        } else {
            if (this.activeStageItem && this.activeStageItem.id !== item.id) {
                this.prevStageItem = this.activeStageItem;
            }
            this.activeStageItem = item;
        }
        this.emit('gallery', item);
    }

    async refreshComfyStats({ background = false } = {}) {
        const imgUrl = this.config.comfyUrl || 'http://127.0.0.1:8188';
        const vidUrl = this.getEffectiveVideoComfyUrl();
        const same = imgUrl.replace(/\/+$/, '') === vidUrl.replace(/\/+$/, '');

        const imgRes = await studioApi.fetchComfyStats(imgUrl, background).catch(e => ({ ok: false, error: e.message }));
        this.comfyStats.image = { ...imgRes, url: imgUrl, checkedAt: Date.now() };
        if (same) {
            this.comfyStats.video = { ...imgRes, url: vidUrl, checkedAt: Date.now(), shared: true };
        } else {
            const vidRes = await studioApi.fetchComfyStats(vidUrl, background).catch(e => ({ ok: false, error: e.message }));
            this.comfyStats.video = { ...vidRes, url: vidUrl, checkedAt: Date.now(), shared: false };
        }
        this.emit('stats');
        return this.comfyStats;
    }

    /**
     * 兼容导入 SillyTavern extensionSettings.st_comfy_auto JSON（方便老用户无缝迁移）
     */
    importLegacyStlpSettings(raw) {
        const src = raw?.st_comfy_auto || raw?.config || raw;
        if (!src || typeof src !== 'object') {
            throw new Error('无效的配置 JSON');
        }
        this.config = mergeWorkspaceConfig(this.config, src);
        this.emit('config');
        this.scheduleSave(true);
    }
}

export const store = new StudioStore();
