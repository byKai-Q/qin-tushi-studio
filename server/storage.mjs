/**
 * Qin图视工作室 —— 多租户物理隔离文件系统引擎
 * 目录结构严格隔离在 data/users/<safeUserId>/ 下，防路径穿越、每类实体拆分子目录独立存储、原子写入防损坏：
 *   data/users/<userId>/
 *     ├── config.json
 *     ├── gallery.json
 *     ├── media/<filename>
 *     ├── presets/<presetId>.json
 *     └── characters/<charId>/
 *           ├── character.json
 *           └── chats/<chatId>.json
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { DEFAULT_LOCAL_USER_ID } from './auth.mjs';
import { atomicWriteFile, atomicWriteJson, mkdirPrivate, restrictExistingPermissions } from './private-files.mjs';
import { redactDiagnostic } from '../public/js/core/error-diagnostics.js';
import { normalizeDurationSource, normalizeGenerationDurationMs } from '../public/js/core/generation-timing.js';
import { MAX_RP_ENTRY_DEPTH, normalizeHistoryPromptLimit, normalizeRpHistoryWindow } from '../public/js/core/rp-engine.js';
import { normalizeCharacterReferences } from '../public/js/core/storyboard-references.js';
import { normalizeSamplingValue } from '../public/js/core/llm-sampling.js';
import { normalizeMediaCapture, parseMediaAndPromptTags } from '../public/js/core/tag-parser.js';
import { normalizeWorldBook } from '../public/js/core/world-info.js';
import { hasLegacyCardHistory, legacyCardSlot, migrateMessageCardHistory, pickStoryboardVersion, hydrateStoryboardVersions } from './storyboard-media.mjs';

const userInitializations = new Map();

function safeId(raw, prefix = 'id') {
    const clean = String(raw || '')
        .trim()
        .replace(/[^a-zA-Z0-9_-]/g, '');
    if (clean && clean.length <= 80) return clean;
    return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function mergeChatHistoryWindow(currentValue, incomingValue, messages) {
    const current = normalizeRpHistoryWindow(currentValue);
    const incoming = normalizeRpHistoryWindow(incomingValue);
    let result = incoming || current;
    if (!result) return null;

    const floorById = new Map();
    for (const [index, message] of messages.entries()) {
        if (message?.id) floorById.set(message.id, index + 1);
    }
    const currentStart = floorById.get(current?.start.id);
    const incomingStart = floorById.get(incoming?.start.id);
    if (currentStart && incomingStart) {
        if (currentStart > incomingStart) result = current;
        if (currentStart === incomingStart && floorById.get(current.mediaThrough.id) > floorById.get(incoming.mediaThrough.id)) {
            result = { ...incoming, mediaThrough: current.mediaThrough };
        }
    }
    const rebase = boundary => ({ ...boundary, floor: floorById.get(boundary.id) ?? boundary.floor });
    return { start: rebase(result.start), mediaThrough: rebase(result.mediaThrough) };
}

const WORLD_BOOK_ID = /^[A-Za-z0-9_-]{1,80}$/;
function requireWorldBookId(raw) {
    const id = String(raw ?? '');
    if (!WORLD_BOOK_ID.test(id)) throw Object.assign(new Error('世界书 ID 无效'), { statusCode: 400 });
    return id;
}

function assertInside(rootDir, targetPath) {
    const resolvedRoot = path.resolve(rootDir);
    const resolvedTarget = path.resolve(targetPath);
    if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
        const err = new Error('非法路径访问');
        err.statusCode = 403;
        throw err;
    }
    return resolvedTarget;
}

async function readJsonSafe(filePath, fallback) {
    try {
        return JSON.parse(await fs.readFile(filePath, 'utf8'));
    } catch {
        return fallback;
    }
}

const CINEMA_RP_PRESET_ID = 'preset_cinema_media_rp';
const ANIME_RP_PRESET_ID = 'preset_anime_image_rp';

function presetCachePreference(id, preference) {
    if (typeof preference === 'boolean') return preference;
    if (id === CINEMA_RP_PRESET_ID || id === ANIME_RP_PRESET_ID) return true;
    return undefined;
}

const LEGACY_CINEMA_OUTPUT_RULE =
    '在每轮回复的剧情段落之后，附带 1 个精准的画面与动态分镜标签，严格遵循如下格式（标签内使用高质量英文提示词）：\n{{media_start}}\n{{image_start}}\n(主体外貌与服装细节), (动作神态), (构图景别与镜头视角), (光影氛围与环境背景), highly detailed, cinematic lighting\n{{image_end}}\n{{video_start}}\n(镜头运镜方式，如 slow dolly in / gentle pan), (人物细微动作、发丝衣摆与环境动态), smooth motion\n{{video_end}}\n{{media_end}}\n注意：正文保持优美中文叙事，仅在标签内输出英文视觉提示词；严禁破坏标签闭合结构。';
const CINEMA_OUTPUT_RULE = LEGACY_CINEMA_OUTPUT_RULE +
    '\n默认可只给首帧和一段视频。需要首尾帧时，在同一个媒体块中紧接视频标签追加完整的尾帧画面提示词（{{image_start}}…{{image_end}}），视频词描述首帧到尾帧如何过渡。需要连续多段时，直接在这张尾帧后追加下一段视频及其尾帧，按「图 → 视频 → 图 → 视频 → 图」继续，复用中间画面作为下一段首帧。最后再闭合外层媒体标签。';

export function createBuiltinPresets() {
    const now = Date.now();
    return [
        {
            id: CINEMA_RP_PRESET_ID,
            format: 'qin-rp-preset',
            version: 1,
            name: '电影感 RP 分镜预设（图文+视频复合）',
            description: '沉浸式角色扮演与电影感分镜，支持首帧视频、首尾帧视频和连续多段分镜。',
            params: {
                temperature: 0.85,
                top_p: 0.92,
                max_tokens: 2048,
                max_history_messages: 30,
                cache_friendly: true,
                stream: true,
            },
            entries: [
                {
                    id: 'e_sys_core',
                    name: '核心叙事与导演视角规范',
                    role: 'system',
                    enabled: true,
                    position: 'top',
                    depth: 0,
                    content:
                        '你正在扮演 {{char}} 与 {{user}} 进行沉浸式电影感互动故事创作。保持角色性格鲜明、对话自然生动、环境细节富有画面感，切忌替 {{user}} 做决定或说台词。',
                },
                {
                    id: 'e_visual_format',
                    name: '图文视频复合分镜输出条例',
                    role: 'system',
                    enabled: true,
                    position: 'after_char',
                    depth: 0,
                    content: CINEMA_OUTPUT_RULE,
                },
                {
                    id: 'e_depth_remind',
                    name: '文末格式防遗忘锚点',
                    role: 'system',
                    enabled: true,
                    position: 'depth',
                    depth: 1,
                    content: '[导演提醒：请务必保持 {{char}} 视觉外貌一致，并在本轮回复末尾正确闭合 {{media_start}}...{{media_end}} 画面与视频标签。]',
                },
            ],
            createdAt: now,
            updatedAt: now,
        },
        {
            id: ANIME_RP_PRESET_ID,
            format: 'qin-rp-preset',
            version: 1,
            name: '轻小说插画 RP 预设（纯图分镜）',
            description: '适合轻小说与二次元视觉小说节奏，每轮自动输出 <image>...</image> 精炼画面词。',
            params: {
                temperature: 0.82,
                top_p: 0.9,
                max_tokens: 1800,
                max_history_messages: 26,
                cache_friendly: true,
                stream: true,
            },
            entries: [
                {
                    id: 'e_ln_core',
                    name: '轻小说对话风格',
                    role: 'system',
                    enabled: true,
                    position: 'top',
                    depth: 0,
                    content:
                        '以细腻动人的日系轻小说笔触扮演 {{char}} 与 {{user}} 互动，注重微表情、动作停顿与场景氛围描写。',
                },
                {
                    id: 'e_ln_img',
                    name: '单图分镜输出条例',
                    role: 'system',
                    enabled: true,
                    position: 'after_char',
                    depth: 0,
                    content:
                        '每次回复末尾必须输出一个 {{image_start}}...{{image_end}} 英文画面标签，准确描绘本轮最具代表性的瞬间（包含角色特征、表情、服装、视角与光影）。',
                },
            ],
            createdAt: now,
            updatedAt: now,
        },
    ];
}

export function createBuiltinCharacters() {
    const now = Date.now();
    return [
        {
            id: 'char_shiori_rain',
            format: 'qin-character',
            version: 1,
            name: '汐里 · 雨巷摄影师',
            tagline: '带着老式胶片机穿行在霓虹夜雨中的独立视觉导演',
            avatarUrl: '',
            description:
                '汐里是一名二十三岁的自由影像创作者，留着及肩深海蓝短发，常穿一件微微宽大的米白色防风长风衣，脖子上挂着一台略显磨损的银黑胶片相机。她说话轻快略带几分促狭，总能敏锐捕捉到夜色里转瞬即逝的电影构图。',
            personality: '敏锐、温柔、偶尔爱开玩笑吐槽、对光影和画面构图有着近乎偏执的热爱',
            scenario: '初冬微雨的深夜，霓虹灯光倒映在潮湿的石板街角，屋檐下刚躲进来的两人因为同一抹雨幕光晕搭上了话。',
            visualPrompt:
                '1girl, short dark-blue hair, warm expressive amber eyes, oversized off-white trench coat over dark knit sweater, vintage film camera strap around neck',
            firstMessage:
                '“嘘——先别动。”\n\n屋檐下的暖黄灯箱刚好斜切过雨帘，汐里单手抬起胶片相机，食指搭在快门上，眼睛弯成一道狡黠的弧度，朝你轻轻扬了扬下巴。\n\n“你身后那块蓝色霓虹牌正好在积水里拉出一道反光，这构图简直像电影开场镜头。怎么，大晚上的不打伞，是专门来给我当今晚的头号主角的吗？”\n\n<media>\n<image>\ncinematic anime key visual, 1girl with short dark-blue hair and warm amber eyes wearing an oversized off-white trench coat, holding a vintage film camera under a glowing street awning at night, neon reflections shimmering on wet rainy alley asphalt, medium close-up shot, soft rim lighting, rain droplets, highly detailed\n</image>\n[video]\nslow dolly in toward the girl lowering her vintage camera with a gentle playful smile, light rain falling past glowing neon signs in the background, subtle hair movement in night breeze, cinematic depth of field\n[/video]\n</media>',
            customFields: [
                { key: '口头禅', value: '这束光不拍下来简直暴殄天物。' },
                { key: '默认画风偏好', value: '电影级宽银幕构图，冷暖对比光影' },
            ],
            createdAt: now,
            updatedAt: now,
        },
    ];
}

export function createStorageManager(baseDataDir) {
    const dataRoot = path.resolve(baseDataDir);
    const usersRoot = path.join(dataRoot, 'users');
    const locks = new Map();

    async function migrateChatMedia(paths, ...chats) {
        const messages = chats.flatMap(chat => chat?.messages || []).filter(message => Object.keys(message?.mediaHistory || {}).length);
        if (!messages.length) return;
        const [items, config] = await Promise.all([readJsonSafe(paths.galleryFile, []),
            messages.some(hasLegacyCardHistory) ? readJsonSafe(paths.configFile, {}) : {}]);
        const gallery = new Map((items || []).map(item => [item.id, item]));
        for (const message of messages) {
            if (hasLegacyCardHistory(message)) migrateMessageCardHistory(message, gallery, config || {});
            hydrateStoryboardVersions(message, gallery);
        }
    }

    const withUserLock = (userId, fn) => {
        const key = safeId(userId, 'u');
        const prev = locks.get(key) || Promise.resolve();
        const next = prev.then(fn, fn);
        locks.set(key, next.catch(() => {}));
        return next;
    };

    const userPaths = userId => {
        const uid = safeId(userId, 'u');
        const root = assertInside(usersRoot, path.join(usersRoot, uid));
        return {
            uid,
            root,
            configFile: path.join(root, 'config.json'),
            galleryFile: path.join(root, 'gallery.json'),
            mediaDir: path.join(root, 'media'),
            presetsDir: path.join(root, 'presets'),
            charactersDir: path.join(root, 'characters'),
            themesDir: path.join(root, 'themes'),
            worldBooksDir: path.join(root, 'worldbooks'),
        };
    };

    /**
     * 无损迁移旧版单租户平铺数据 (data/config.json, data/gallery.json, data/media/*) 至 data/users/local_owner/
     */
    const migrateLegacyIfNeeded = async () => {
        const p = userPaths(DEFAULT_LOCAL_USER_ID);
        await mkdirPrivate(p.mediaDir);

        const legacyConfig = path.join(dataRoot, 'config.json');
        const legacyGallery = path.join(dataRoot, 'gallery.json');
        const legacyMedia = path.join(dataRoot, 'media');

        await restrictExistingPermissions(legacyConfig);
        try {
            await fs.access(legacyConfig);
            const hasNew = await fs.access(p.configFile).then(() => true).catch(() => false);
            if (!hasNew) {
                await fs.rename(legacyConfig, p.configFile);
            }
        } catch {
            // no legacy config
        }

        try {
            await fs.access(legacyGallery);
            const hasNew = await fs.access(p.galleryFile).then(() => true).catch(() => false);
            if (!hasNew) {
                const rawList = await readJsonSafe(legacyGallery, []);
                const patched = (Array.isArray(rawList) ? rawList : []).map(it => ({
                    ...it,
                    url: it.filename ? `/media/${DEFAULT_LOCAL_USER_ID}/${path.basename(it.filename)}` : it.url,
                }));
                await atomicWriteJson(p.galleryFile, patched);
                await fs.unlink(legacyGallery).catch(() => {});
            }
        } catch {
            // no legacy gallery
        }

        try {
            const files = await fs.readdir(legacyMedia);
            for (const name of files) {
                const src = path.join(legacyMedia, name);
                const dst = path.join(p.mediaDir, name);
                await fs.rename(src, dst).catch(async () => {
                    await fs.copyFile(src, dst);
                    await restrictExistingPermissions(dst);
                    await fs.unlink(src).catch(() => {});
                });
                await restrictExistingPermissions(dst);
            }
            await fs.rmdir(legacyMedia).catch(() => {});
        } catch {
            // no legacy media dir
        }
    };

    /**
     * 确保某个账号拥有完整隔离目录结构；首次初始化时自动种入官方示例预设与示例角色（不覆盖已有文件）
     */
    const initializeUser = async p => {
        await mkdirPrivate(p.mediaDir);
        await mkdirPrivate(p.presetsDir);
        await mkdirPrivate(p.charactersDir);
        await mkdirPrivate(p.themesDir);
        await mkdirPrivate(p.worldBooksDir);

        const presetFiles = await fs.readdir(p.presetsDir).catch(() => []);
        if (presetFiles.filter(f => f.endsWith('.json')).length === 0) {
            for (const preset of createBuiltinPresets()) {
                await atomicWriteJson(path.join(p.presetsDir, `${preset.id}.json`), preset);
            }
        }

        const charDirs = await fs.readdir(p.charactersDir).catch(() => []);
        if (charDirs.length === 0) {
            for (const ch of createBuiltinCharacters()) {
                const cDir = path.join(p.charactersDir, ch.id);
                await mkdirPrivate(path.join(cDir, 'chats'));
                await atomicWriteJson(path.join(cDir, 'character.json'), ch);
                // 自动创建一个带开场白的初始会话
                const chatId = `chat_intro_${ch.id}`;
                await atomicWriteJson(path.join(cDir, 'chats', `${chatId}.json`), {
                    id: chatId,
                    characterId: ch.id,
                    title: '雨夜初遇 · 默认剧场',
                    createdAt: ch.createdAt,
                    updatedAt: ch.createdAt,
                    messages: [
                        {
                            id: `msg_first_${ch.createdAt}`,
                            role: 'assistant',
                            content: ch.firstMessage,
                            swipes: [ch.firstMessage],
                            activeSwipe: 0,
                            createdAt: ch.createdAt,
                            mediaHistory: {},
                        },
                    ],
                });
            }
        }
        return p;
    };

    const ensureUserInitialized = userId => {
        const paths = userPaths(userId);
        const existing = userInitializations.get(paths.root);
        if (existing) return existing;
        const initializing = initializeUser(paths).finally(() => userInitializations.delete(paths.root));
        userInitializations.set(paths.root, initializing);
        return initializing;
    };

    return {
        userPaths,

        async init() {
            await mkdirPrivate(usersRoot);
            await restrictExistingPermissions(dataRoot);
            await restrictExistingPermissions(usersRoot);
            if (process.platform !== 'win32') {
                for (const entry of await fs.readdir(usersRoot, { withFileTypes: true })) {
                    if (!entry.isDirectory()) continue;
                    const root = path.join(usersRoot, entry.name);
                    await restrictExistingPermissions(root);
                    await restrictExistingPermissions(path.join(root, 'config.json'));
                }
            }
            await migrateLegacyIfNeeded();
            await ensureUserInitialized(DEFAULT_LOCAL_USER_ID);
        },

        async ensureUser(userId) {
            return ensureUserInitialized(userId);
        },

        // ---------- Config ----------
        async getConfig(userId) {
            const p = await ensureUserInitialized(userId);
            return readJsonSafe(p.configFile, null);
        },

        async saveConfig(userId, cfg) {
            return withUserLock(userId, async () => {
                const p = await ensureUserInitialized(userId);
                await atomicWriteJson(p.configFile, cfg);
                return Date.now();
            });
        },

        // ---------- Gallery & Media ----------
        async getGallery(userId) {
            const p = await ensureUserInitialized(userId);
            const list = await readJsonSafe(p.galleryFile, []);
            return Array.isArray(list) ? list : [];
        },

        async getDiskUsage(userId) {
            const p = await ensureUserInitialized(userId);
            const files = await fs.readdir(p.mediaDir).catch(() => []);
            let totalBytes = 0;
            let fileCount = 0;
            for (const name of files) {
                const st = await fs.stat(path.join(p.mediaDir, name)).catch(() => null);
                if (st?.isFile()) {
                    fileCount += 1;
                    totalBytes += st.size;
                }
            }
            return { fileCount, totalBytes };
        },

        async saveMedia(userId, { buffer, sourcePath, ext, meta }) {
            return withUserLock(userId, async () => {
                const p = await ensureUserInitialized(userId);
                const existingGallery = meta.remoteProvider && meta.remoteTaskId ? await this.getGallery(userId) : null;
                const prior = existingGallery?.find(item => item.remoteProvider === meta.remoteProvider &&
                    item.remoteTaskId === meta.remoteTaskId && (item.remoteTaskProfileId || '') === (meta.remoteTaskProfileId || ''));
                if (prior && (await fs.stat(this.resolveMediaFile(userId, prior.filename)).catch(() => null))?.isFile()) return prior;
                const id = `qin_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
                const prefix = meta.isStoryboardReference ? 'rp_ref' : meta.mediaType === 'video' ? 'vid' : meta.isAvatar ? 'avatar' : 'img';
                const filename = `${prefix}_${id}.${ext}`;
                const fullPath = assertInside(p.mediaDir, path.join(p.mediaDir, filename));
                let sizeBytes;
                if (sourcePath) {
                    sizeBytes = (await fs.stat(sourcePath)).size;
                    await fs.copyFile(sourcePath, fullPath, fs.constants.COPYFILE_EXCL);
                    try {
                        await restrictExistingPermissions(fullPath);
                    } catch (error) {
                        await fs.unlink(fullPath).catch(() => {});
                        throw error;
                    }
                } else {
                    await atomicWriteFile(fullPath, buffer);
                    sizeBytes = buffer.length;
                }

                const url = `/media/${p.uid}/${filename}`;
                if (meta.isAvatar || meta.isStoryboardReference) {
                    return { id, filename, url, sizeBytes };
                }

                const durationMs = normalizeGenerationDurationMs(meta.durationMs);
                const item = {
                    ...meta,
                    durationMs,
                    durationSource: durationMs ? normalizeDurationSource(meta.durationSource) || undefined : undefined,
                    id,
                    filename,
                    url,
                    sizeBytes,
                    createdAt: Date.now(),
                };
                try {
                    const list = (existingGallery || await this.getGallery(userId)).filter(entry => entry !== prior);
                    list.unshift(item);
                    await atomicWriteJson(p.galleryFile, list);
                } catch (err) {
                    await fs.unlink(fullPath).catch(() => {});
                    throw err;
                }
                return item;
            });
        },

        async patchMedia(userId, id, patch) {
            return withUserLock(userId, async () => {
                const p = await ensureUserInitialized(userId);
                const list = await this.getGallery(userId);
                const idx = list.findIndex(x => x.id === id);
                if (idx < 0) return null;
                const target = list[idx];
                if (typeof patch.favorite === 'boolean') target.favorite = patch.favorite;
                if (typeof patch.note === 'string') target.note = patch.note;
                if (Array.isArray(patch.tags)) target.tags = patch.tags.map(String).filter(Boolean);
                await atomicWriteJson(p.galleryFile, list);
                return target;
            });
        },

        // 视频封面：浏览器取到的一帧 JPEG，存成 poster_<id>.jpg 挂在作品上，手机打开图库直接读小图。
        // 只收图库里的普通视频；隐私（ephemeral）成片不落盘
        async saveMediaPoster(userId, id, buffer) {
            return withUserLock(userId, async () => {
                const p = await ensureUserInitialized(userId);
                const list = await this.getGallery(userId);
                const target = list.find(x => x.id === id);
                if (!target) return null;
                if (target.mediaType !== 'video' || target.ephemeral === true || !target.filename) {
                    const error = new Error('只有图库里的视频可以保存封面');
                    error.statusCode = 409;
                    throw error;
                }
                const posterFilename = `poster_${String(id).replace(/[^A-Za-z0-9_-]/g, '_')}.jpg`;
                const fullPath = assertInside(p.mediaDir, path.join(p.mediaDir, posterFilename));
                await atomicWriteFile(fullPath, buffer);
                target.posterFilename = posterFilename;
                target.posterUrl = `/media/${p.uid}/${posterFilename}`;
                await atomicWriteJson(p.galleryFile, list);
                return target;
            });
        },

        async deleteMedia(userId, id) {
            return withUserLock(userId, async () => {
                const p = await ensureUserInitialized(userId);
                const list = await this.getGallery(userId);
                const idx = list.findIndex(x => x.id === id);
                if (idx < 0) return null;
                const [removed] = list.splice(idx, 1);
                await atomicWriteJson(p.galleryFile, list);
                for (const name of [removed.filename, removed.posterFilename]) {
                    if (name) await fs.unlink(assertInside(p.mediaDir, path.join(p.mediaDir, path.basename(name)))).catch(() => {});
                }
                return removed;
            });
        },

        async batchDeleteMedia(userId, { ids = [], mode = 'ids', keepFavorites = true, olderThanDays = 0 }) {
            return withUserLock(userId, async () => {
                const p = await ensureUserInitialized(userId);
                const list = await this.getGallery(userId);
                const idSet = new Set(Array.isArray(ids) ? ids.map(String) : []);
                const cutoffMs = olderThanDays > 0 ? Date.now() - Number(olderThanDays) * 86400 * 1000 : 0;
                const kept = [];
                const removed = [];
                for (const item of list) {
                    let del = false;
                    if (mode === 'ids') del = idSet.has(item.id);
                    else if (mode === 'older') del = item.createdAt < cutoffMs && (!keepFavorites || !item.favorite);
                    else if (mode === 'all') del = !keepFavorites || !item.favorite;
                    if (del) removed.push(item);
                    else kept.push(item);
                }
                await atomicWriteJson(p.galleryFile, kept);
                for (const item of removed) {
                    for (const name of [item.filename, item.posterFilename]) {
                        if (name) await fs.unlink(assertInside(p.mediaDir, path.join(p.mediaDir, path.basename(name)))).catch(() => {});
                    }
                }
                return removed.length;
            });
        },

        async cleanupOrphans(userId) {
            return withUserLock(userId, async () => {
                const p = await ensureUserInitialized(userId);
                const list = await this.getGallery(userId);
                const chars = await this.listCharacters(userId);
                const cfg = await this.getConfig(userId);
                const themes = await this.listThemes(userId);
                const valid = new Set(list.flatMap(x => [x.filename, x.posterFilename].filter(Boolean).map(name => path.basename(String(name)))));
                const protectUrl = u => {
                    if (typeof u === 'string' && u.includes('/media/')) {
                        valid.add(path.basename(u.split('?')[0]));
                    }
                };
                for (const c of chars) {
                    protectUrl(c.avatarUrl);
                    for (const ref of Array.isArray(c.imageReferences) ? c.imageReferences : []) protectUrl(ref?.imageUrl);
                }
                for (const key of ['imageReferenceItems', 'videoReferenceItems']) {
                    for (const item of Array.isArray(cfg?.rp?.[key]) ? cfg.rp[key] : []) protectUrl(item?.url);
                }
                protectUrl(cfg?.uiTheme?.layout?.bgImageUrl);
                for (const t of themes) protectUrl(t?.layout?.bgImageUrl);
                const files = await fs.readdir(p.mediaDir).catch(() => []);
                let removedFiles = 0;
                let freedBytes = 0;
                for (const name of files) {
                    if (!valid.has(name)) {
                        const full = path.join(p.mediaDir, name);
                        const st = await fs.stat(full).catch(() => null);
                        if (st?.isFile()) {
                            freedBytes += st.size;
                            await fs.unlink(full).catch(() => {});
                            removedFiles += 1;
                        }
                    }
                }
                return { removedFiles, freedBytes };
            });
        },

        resolveMediaFile(userId, filename) {
            const p = userPaths(userId);
            const clean = path.basename(String(filename || ''));
            return assertInside(p.mediaDir, path.join(p.mediaDir, clean));
        },

        // ---------- RP Presets (独立 JSON 文件目录 presets/<id>.json) ----------
        async listPresets(userId) {
            const p = await ensureUserInitialized(userId);
            const files = await fs.readdir(p.presetsDir).catch(() => []);
            const out = [];
            for (const f of files) {
                if (!f.endsWith('.json')) continue;
                const data = await readJsonSafe(path.join(p.presetsDir, f), null);
                if (!data?.id) continue;
                const preference = presetCachePreference(data.id, data.params?.cache_friendly);
                if (preference !== undefined && preference !== data.params?.cache_friendly) {
                    data.params = { ...data.params, cache_friendly: preference };
                }
                if (data.id === CINEMA_RP_PRESET_ID && Array.isArray(data.entries)) {
                    const outputRule = data.entries.find(entry => entry?.id === 'e_visual_format');
                    if (outputRule?.content === LEGACY_CINEMA_OUTPUT_RULE) outputRule.content = CINEMA_OUTPUT_RULE;
                }
                out.push(data);
            }
            out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
            return out;
        },

        async savePreset(userId, preset) {
            return withUserLock(userId, async () => {
                const p = await ensureUserInitialized(userId);
                const id = safeId(preset.id || '', 'preset');
                const cachePreference = presetCachePreference(id, preset.params?.cache_friendly);
                const now = Date.now();
                const normalized = {
                    id,
                    format: 'qin-rp-preset',
                    version: 1,
                    name: String(preset.name || '未命名分镜预设').trim(),
                    description: String(preset.description || '').trim(),
                    mediaCapture: normalizeMediaCapture(preset.mediaCapture),
                    params: {
                        temperature: normalizeSamplingValue(preset.params?.temperature, 0.85),
                        top_p: normalizeSamplingValue(preset.params?.top_p, 0.92),
                        max_tokens: Number(preset.params?.max_tokens ?? 2048),
                        max_history_messages: Number(preset.params?.max_history_messages ?? 30),
                        max_history_image_prompts: normalizeHistoryPromptLimit(preset.params?.max_history_image_prompts),
                        max_history_video_prompts: normalizeHistoryPromptLimit(preset.params?.max_history_video_prompts),
                        ...(cachePreference === undefined ? {} : { cache_friendly: cachePreference }),
                        stream: preset.params?.stream !== false,
                    },
                    entries: Array.isArray(preset.entries)
                        ? preset.entries.map((e, idx) => ({
                              id: safeId(e.id || `entry_${idx}`, 'e'),
                              name: String(e.name || `条例 #${idx + 1}`).trim(),
                              role: ['system', 'user', 'assistant'].includes(e.role) ? e.role : 'system',
                              enabled: e.enabled !== false,
                              position: ['top', 'after_char', 'depth'].includes(e.position) ? e.position : 'top',
                              depth: Math.max(0, Math.min(MAX_RP_ENTRY_DEPTH, Number(e.depth) || 0)),
                              content: String(e.content || ''),
                          }))
                        : [],
                    createdAt: preset.createdAt || now,
                    updatedAt: now,
                };
                const target = assertInside(p.presetsDir, path.join(p.presetsDir, `${id}.json`));
                await atomicWriteJson(target, normalized);
                return normalized;
            });
        },

        async deletePreset(userId, presetId) {
            return withUserLock(userId, async () => {
                const p = await ensureUserInitialized(userId);
                const id = safeId(presetId, 'preset');
                const target = assertInside(p.presetsDir, path.join(p.presetsDir, `${id}.json`));
                await fs.unlink(target);
                return id;
            });
        },

        // ---------- World Books (worldbooks/<bookId>.json，按账号物理隔离) ----------
        async listWorldBooks(userId) {
            const p = await ensureUserInitialized(userId);
            const files = await fs.readdir(p.worldBooksDir).catch(() => []);
            const out = [];
            for (const f of files) {
                if (!f.endsWith('.json')) continue;
                const data = await readJsonSafe(path.join(p.worldBooksDir, f), null);
                if (data && WORLD_BOOK_ID.test(String(data.id || ''))) out.push(data);
            }
            out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
            return out;
        },

        async getWorldBook(userId, bookId) {
            const p = await ensureUserInitialized(userId);
            const id = requireWorldBookId(bookId);
            const target = assertInside(p.worldBooksDir, path.join(p.worldBooksDir, `${id}.json`));
            const data = await readJsonSafe(target, null);
            return data && data.id === id ? data : null;
        },

        /** 新建或更新。传入 id 必须符合 [A-Za-z0-9_-]{1,80}，否则 400（不会悄悄改名）；不传则生成新 id。 */
        async saveWorldBook(userId, input) {
            return withUserLock(userId, async () => {
                const p = await ensureUserInitialized(userId);
                const wantedId = input?.id ? requireWorldBookId(input.id) : `wb_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
                const target = assertInside(p.worldBooksDir, path.join(p.worldBooksDir, `${wantedId}.json`));
                const previous = await readJsonSafe(target, null);
                const normalized = normalizeWorldBook(input || {}, '未命名世界书');
                const now = Date.now();
                const book = { ...normalized, id: wantedId, createdAt: previous?.createdAt || now, updatedAt: now };
                await atomicWriteJson(target, book);
                return book;
            });
        },

        async deleteWorldBook(userId, bookId) {
            return withUserLock(userId, async () => {
                const p = await ensureUserInitialized(userId);
                const id = requireWorldBookId(bookId);
                const target = assertInside(p.worldBooksDir, path.join(p.worldBooksDir, `${id}.json`));
                try { await fs.unlink(target); }
                catch (error) {
                    if (error.code === 'ENOENT') throw Object.assign(new Error('世界书不存在'), { statusCode: 404 });
                    throw error;
                }
                return id;
            });
        },

        // ---------- Characters (characters/<charId>/character.json) ----------
        async listCharacters(userId) {
            const p = await ensureUserInitialized(userId);
            const dirs = await fs.readdir(p.charactersDir).catch(() => []);
            const out = [];
            for (const dirName of dirs) {
                const charFile = path.join(p.charactersDir, dirName, 'character.json');
                const data = await readJsonSafe(charFile, null);
                if (data && data.id) {
                    const chatsDir = path.join(p.charactersDir, dirName, 'chats');
                    const chatFiles = await fs.readdir(chatsDir).catch(() => []);
                    out.push({
                        ...data,
                        chatCount: chatFiles.filter(f => f.endsWith('.json')).length,
                    });
                }
            }
            out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
            return out;
        },

        async saveCharacter(userId, character) {
            return withUserLock(userId, async () => {
                const p = await ensureUserInitialized(userId);
                const id = safeId(character.id || '', 'char');
                const cDir = assertInside(p.charactersDir, path.join(p.charactersDir, id));
                const target = path.join(cDir, 'character.json');
                // 兼容旧页面保存角色时未携带参考列表，只有显式传空数组才清空绑定。
                const refs = character.id && character.imageReferences === undefined
                    ? (await readJsonSafe(target, null))?.imageReferences : character.imageReferences;
                let imageReferences;
                try { imageReferences = normalizeCharacterReferences(refs, p.uid); }
                catch (error) { throw Object.assign(error, { statusCode: 400 }); }
                await mkdirPrivate(path.join(cDir, 'chats'));
                const now = Date.now();
                const normalized = {
                    id,
                    format: 'qin-character',
                    version: 1,
                    name: String(character.name || '未命名角色').trim(),
                    tagline: String(character.tagline || '').trim(),
                    avatarUrl: String(character.avatarUrl || '').trim(),
                    description: String(character.description || ''),
                    personality: String(character.personality || ''),
                    scenario: String(character.scenario || ''),
                    visualPrompt: String(character.visualPrompt || ''),
                    imageReferences,
                    firstMessage: String(character.firstMessage || ''),
                    customFields: Array.isArray(character.customFields)
                        ? character.customFields
                              .filter(f => f && (f.key || f.value))
                              .map(f => ({ key: String(f.key || '').trim(), value: String(f.value || '').trim() }))
                        : [],
                    // 角色挂接的世界书（本账号内的世界书 id；不存在的 id 在引擎里自动忽略）
                    worldBookIds: Array.isArray(character.worldBookIds)
                        ? [...new Set(character.worldBookIds.map(String).filter(id => WORLD_BOOK_ID.test(id)))].slice(0, 50)
                        : [],
                    createdAt: character.createdAt || now,
                    updatedAt: now,
                };
                await atomicWriteJson(target, normalized);
                return normalized;
            });
        },

        async deleteCharacter(userId, charId) {
            return withUserLock(userId, async () => {
                const p = await ensureUserInitialized(userId);
                const id = safeId(charId, 'char');
                const cDir = assertInside(p.charactersDir, path.join(p.charactersDir, id));
                await fs.rm(cDir, { recursive: true, force: true });
                return id;
            });
        },

        // ---------- Character Chats (characters/<charId>/chats/<chatId>.json) ----------
        async listChats(userId, charId) {
            const p = await ensureUserInitialized(userId);
            const cid = safeId(charId, 'char');
            const chatsDir = assertInside(p.charactersDir, path.join(p.charactersDir, cid, 'chats'));
            const files = await fs.readdir(chatsDir).catch(() => []);
            const out = [];
            for (const f of files) {
                if (!f.endsWith('.json')) continue;
                const data = await readJsonSafe(path.join(chatsDir, f), null);
                if (data && data.id) {
                    const lastMsg = Array.isArray(data.messages) ? data.messages[data.messages.length - 1] : null;
                    out.push({
                        id: data.id,
                        characterId: cid,
                        title: data.title || '未命名剧本',
                        messageCount: Array.isArray(data.messages) ? data.messages.length : 0,
                        preview: lastMsg ? String(lastMsg.content || '').slice(0, 72) : '',
                        createdAt: data.createdAt || 0,
                        updatedAt: data.updatedAt || 0,
                        ...(data.branchFrom ? { branchFrom: data.branchFrom } : {}),
                    });
                }
            }
            out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
            return out;
        },

        async getChat(userId, charId, chatId) {
            const p = await ensureUserInitialized(userId);
            const cid = safeId(charId, 'char');
            const chid = safeId(chatId, 'chat');
            const target = assertInside(p.charactersDir, path.join(p.charactersDir, cid, 'chats', `${chid}.json`));
            const chat = await readJsonSafe(target, null);
            await migrateChatMedia(p, chat);
            return chat;
        },

        async branchChat(userId, charId, chatId, { messageId, title }) {
            return withUserLock(userId, async () => {
                const p = await ensureUserInitialized(userId);
                const cid = safeId(charId, 'char');
                const chid = safeId(chatId, 'chat');
                const chatsDir = assertInside(p.charactersDir, path.join(p.charactersDir, cid, 'chats'));
                const source = await readJsonSafe(assertInside(chatsDir, path.join(chatsDir, `${chid}.json`)), null);
                const floor = Array.isArray(source?.messages) ? source.messages.findIndex(msg => msg?.id === messageId) : -1;
                if (floor < 0) return null;

                const now = Date.now();
                const branch = {
                    id: `chat_${crypto.randomUUID()}`,
                    characterId: cid,
                    title: title?.trim() || `${source.title || '剧本对话'} · 分支 #${floor + 1}`,
                    createdAt: now,
                    updatedAt: now,
                    branchFrom: { chatId: chid, messageId, messageCount: floor + 1 },
                    messages: structuredClone(source.messages.slice(0, floor + 1)),
                };
                await migrateChatMedia(p, branch);
                for (const message of branch.messages) {
                    for (const history of Object.values(message?.mediaHistory || {})) {
                        if (!history || typeof history !== 'object') continue;
                        // 分支沿用已完成素材和编辑记录，任务回调及待取回凭据仍属于源会话。
                        for (const kind of ['Image', 'Video']) {
                            delete history[`pending${kind}Task`];
                            delete history[`pending${kind}TaskAt`];
                            delete history[`closed${kind}TaskIds`];
                        }
                    }
                }
                await atomicWriteJson(assertInside(chatsDir, path.join(chatsDir, `${branch.id}.json`)), branch);
                return branch;
            });
        },

        async saveChat(userId, charId, chat) {
            return withUserLock(userId, async () => {
                const p = await ensureUserInitialized(userId);
                const cid = safeId(charId, 'char');
                const chid = safeId(chat.id || '', 'chat');
                const chatsDir = assertInside(p.charactersDir, path.join(p.charactersDir, cid, 'chats'));
                const target = assertInside(chatsDir, path.join(chatsDir, `${chid}.json`));
                const existing = await readJsonSafe(target, null);
                const now = Date.now();
                const messages = Array.isArray(chat.messages) ? chat.messages : [];
                const historyWindow = mergeChatHistoryWindow(existing?.historyWindow, chat.historyWindow, messages);
                const normalized = {
                    id: chid,
                    characterId: cid,
                    title: String(chat.title || '新剧本对话').trim(),
                    createdAt: chat.createdAt || now,
                    updatedAt: now,
                    messages,
                    ...(historyWindow ? { historyWindow } : {}),
                    ...(existing?.branchFrom ? { branchFrom: existing.branchFrom } : {}),
                };
                await migrateChatMedia(p, existing, normalized);
                // 一张分镜可能在另一个页面完成精修，保存旧快照时仍保留这些版本。
                const existingMessages = new Map((Array.isArray(existing?.messages) ? existing.messages : []).map(msg => [msg?.id, msg]));
                for (const msg of normalized.messages) {
                    const previous = existingMessages.get(msg?.id);
                    if (Array.isArray(previous?.swipeTagConfigs)) {
                        for (const [index, capture] of previous.swipeTagConfigs.entries()) {
                            if (!capture || index >= (msg.swipes?.length || 1) || msg.swipeTagConfigs?.[index]) continue;
                            msg.swipeTagConfigs ??= [];
                            msg.swipeTagConfigs[index] = capture;
                        }
                    }
                    if (Array.isArray(previous?.swipeUsages)) {
                        for (const [index, usage] of previous.swipeUsages.entries()) {
                            if (!usage || index >= (msg.swipes?.length || 1) || msg.swipeUsages?.[index]) continue;
                            msg.swipeUsages ??= [];
                            msg.swipeUsages[index] = usage;
                        }
                    }
                    // 任务可在另一页面、另一段对话中结束；旧页面保存快照时保留较新的诊断记录。
                    for (const [key, saved] of Object.entries(previous?.mediaHistory || {})) {
                        if (saved?.revision > (msg.mediaHistory?.[key]?.revision || 0)) {
                            msg.mediaHistory ??= {};
                            msg.mediaHistory[key] = saved;
                            continue;
                        }
                        for (const kind of ['Image', 'Video']) {
                            const pendingKey = `pending${kind}Task`;
                            const stampKey = `${pendingKey}At`;
                            if (saved?.[stampKey] > (msg.mediaHistory?.[key]?.[stampKey] || 0)) {
                                msg.mediaHistory ??= {};
                                const history = msg.mediaHistory[key] ??= { images: [], videos: [] };
                                history[pendingKey] = saved[pendingKey];
                                history[stampKey] = saved[stampKey];
                                history[`closed${kind}TaskIds`] = saved[`closed${kind}TaskIds`];
                            }
                        }
                        if (!saved?.lastErrorAt || (msg.mediaHistory?.[key]?.lastErrorAt || 0) >= saved.lastErrorAt) continue;
                        msg.mediaHistory ??= {};
                        const history = msg.mediaHistory[key] ??= { images: [], videos: [] };
                        history.lastError = saved.lastError;
                        history.lastErrorAt = saved.lastErrorAt;
                    }
                    for (const [cardKey, history] of Object.entries(msg?.mediaHistory || {})) {
                        const before = previous?.mediaHistory?.[cardKey];
                        if (!Array.isArray(history?.images) || !Array.isArray(before?.images)) continue;
                        const activeResult = before.images[before.activeImgIdx]?.id;
                        const ids = new Set(history.images.map(image => image?.id));
                        for (const image of before.images) {
                            if (!image?.refinedFromItemId || ids.has(image.id) || !ids.has(image.refinedFromItemId)) continue;
                            history.images.push(image);
                            ids.add(image.id);
                            if (image.id === activeResult) history.activeImgIdx = history.images.length - 1;
                        }
                    }
                }
                await atomicWriteJson(target, normalized);
                return normalized;
            });
        },

        async patchChatMediaHistory(userId, charId, chatId, { messageId, cardKey, kind, itemId, sourceItemId, lastFrameItemId, lastFrameCardKey, prompts, editedAt }) {
            return withUserLock(userId, async () => {
                const p = await ensureUserInitialized(userId);
                const target = assertInside(p.charactersDir, path.join(p.charactersDir, safeId(charId, 'char'), 'chats', `${safeId(chatId, 'chat')}.json`));
                const chat = await readJsonSafe(target, null);
                const message = chat?.messages?.find(m => m.id === messageId && m.role === 'assistant');
                if (!message) return null;
                const [swipeIndex, slot] = cardKey.slice(messageId.length + 1).split(':').map(Number);
                if (swipeIndex >= (message.swipes?.length || 1)) return null;
                await migrateChatMedia(p, chat);
                message.mediaHistory ??= {};
                const history = message.mediaHistory[cardKey] ??= { images: [], activeImgIdx: 0, videos: [], activeVidIdx: 0 };
                const result = () => ({ history, updatedAt: chat.updatedAt });

                if (kind === 'prompts') {
                    history.promptTimes ??= {};
                    const changes = Object.entries(prompts).filter(([field]) => editedAt > (history.promptTimes[field] || 0));
                    if (!changes.length) return result();
                    for (const [field, value] of changes) {
                        history[field] = value;
                        history.promptTimes[field] = editedAt;
                    }
                } else if (kind === 'select-image' || kind === 'select-video') {
                    const video = kind === 'select-video';
                    const indexKey = video ? 'activeVidIdx' : 'activeImgIdx';
                    const idx = history[video ? 'videos' : 'images']?.findIndex(item => item.id === itemId) ?? -1;
                    if (idx < 0) return null;
                    if (history[indexKey] === idx) return result();
                    history[indexKey] = idx;
                } else {
                    const video = kind === 'video';
                    const source = video && history.images?.find(item => item.id === sourceItemId);
                    if (video && sourceItemId && !source) return null;
                    if (video && lastFrameItemId) {
                        if (!message.mediaHistory[lastFrameCardKey]?.images?.some(item => item.id === lastFrameItemId)) return null;
                        let capture = message.swipeTagConfigs?.[swipeIndex];
                        if (!capture) {
                            const config = await readJsonSafe(p.configFile, {});
                            capture = {
                                mode: config?.tagMode, startTag: config?.startTag, endTag: config?.endTag,
                                regexPattern: config?.regexPattern, regexFlags: config?.regexFlags,
                                ...config?.video, videoEnabled: true, legacyCardSlots: true,
                            };
                        }
                        const reply = message.swipes?.[swipeIndex] ?? message.content;
                        const card = parseMediaAndPromptTags(reply, capture).find(match => match.index === slot);
                        if (!Number.isSafeInteger(card?.lastFrameSlot) || lastFrameCardKey !== `${messageId}:${swipeIndex}:${card.lastFrameSlot}`) return null;
                    }
                    const versions = video ? (history.videos ??= []) : (history.images ??= []);
                    const existing = versions.find(item => item.id === itemId);
                    if (existing) {
                        if (video && existing.sourceItemId && existing.sourceItemId !== sourceItemId) return null;
                        if (video && lastFrameItemId && (existing.lastFrameItemId !== lastFrameItemId || existing.lastFrameCardKey !== lastFrameCardKey)) return null;
                        return result();
                    }
                    const gallery = await this.getGallery(userId);
                    const asset = gallery.find(item => item.id === itemId && (item.mediaType === 'video') === video);
                    if (!asset || asset.ephemeral === true || (video && asset.sourceItemId && asset.sourceItemId !== sourceItemId)) return null;
                    if (video && !asset.sourceItemId && asset.sourceImageUrl && asset.sourceImageUrl !== source?.url) return null;
                    if (video && lastFrameItemId && !gallery.some(item => item.id === lastFrameItemId && item.mediaType !== 'video' && item.ephemeral !== true)) return null;
                    const item = pickStoryboardVersion(asset);
                    if (source) {
                        item.sourceItemId = sourceItemId;
                        item.sourceImageUrl = source.url;
                    }
                    if (video && lastFrameItemId) Object.assign(item, { lastFrameItemId, lastFrameCardKey });
                    versions.push(item);
                    if (video) history.activeVidIdx = versions.length - 1;
                    else history.activeImgIdx = versions.length - 1;
                }
                history.revision = (history.revision || 0) + 1;
                chat.updatedAt = Date.now();
                await atomicWriteJson(target, chat);
                return result();
            });
        },

        async setChatMediaError(userId, charId, chatId, { messageId, cardKey, failure, finishedAt, completedRemoteTaskId, completedRemoteTaskKind }) {
            return withUserLock(userId, async () => {
                const p = await ensureUserInitialized(userId);
                const target = assertInside(p.charactersDir, path.join(p.charactersDir, safeId(charId, 'char'), 'chats', `${safeId(chatId, 'chat')}.json`));
                const chat = await readJsonSafe(target, null);
                await migrateChatMedia(p, chat);
                const msg = chat?.messages?.find(m => m.id === messageId);
                if (!msg) return false;
                const legacySlot = legacyCardSlot(messageId, cardKey);
                if (legacySlot !== null && !(msg.swipes?.length > 1)) cardKey = `${messageId}:0:${legacySlot}`;
                const saved = msg.mediaHistory?.[cardKey];
                const diagnostic = failure && {
                    id: String(failure.id || '').slice(0, 100), kind: failure.kind, finishedAt,
                    engine: redactDiagnostic(failure.engine), error: redactDiagnostic(failure.error),
                    failureStage: redactDiagnostic(failure.failureStage), errorDetails: redactDiagnostic(failure.errorDetails),
                };
                const isVideo = (completedRemoteTaskId ? completedRemoteTaskKind : failure?.kind) === 'video';
                const kind = isVideo ? 'Video' : 'Image';
                const profileKey = `cloud${kind}ProfileId`;
                const pendingKey = `pending${kind}Task`;
                const stampKey = `${pendingKey}At`;
                const closedKey = `closed${kind}TaskIds`;
                const tailId = isVideo && failure?.lastFrameItemId;
                const tailCard = isVideo && failure?.lastFrameCardKey;
                const cardPrefix = cardKey.slice(0, cardKey.lastIndexOf(':') + 1);
                const tail = typeof tailId === 'string' && typeof tailCard === 'string' && tailCard !== cardKey &&
                    tailCard.startsWith(cardPrefix) && /^\d+$/.test(tailCard.slice(cardPrefix.length)) &&
                    msg.mediaHistory?.[tailCard]?.images?.some(item => item.id === tailId)
                    ? { lastFrameItemId: tailId, lastFrameCardKey: tailCard } : {};
                const remote = failure?.remoteTaskId && typeof failure[profileKey] === 'string' && failure[profileKey] ? {
                    ...diagnostic, remoteTaskId: failure.remoteTaskId, [profileKey]: failure[profileKey],
                    remoteTaskPhase: failure.remoteTaskPhase === 'result_ready' ? 'result_ready' : 'accepted',
                    ...(isVideo && typeof failure.sourceItemId === 'string' && failure.sourceItemId ? { sourceItemId: failure.sourceItemId } : {}),
                    ...tail,
                } : null;
                const pending = saved?.[pendingKey];
                const closedIds = Array.isArray(saved?.[closedKey]) ? saved[closedKey] : [];
                const isNewerPending = finishedAt >= (saved?.[stampKey] || 0);
                const recordClosed = Boolean(completedRemoteTaskId && !closedIds.includes(completedRemoteTaskId));
                const clearPending = Boolean(completedRemoteTaskId && (!pending || pending.remoteTaskId === completedRemoteTaskId) && isNewerPending);
                const updatePending = Boolean(remote && !closedIds.includes(remote.remoteTaskId) && isNewerPending &&
                    (!pending || pending.remoteTaskId === remote.remoteTaskId));
                const updateError = !remote && finishedAt > (saved?.lastErrorAt || 0);
                if (!clearPending && !updatePending && !updateError && !recordClosed) return { history: saved || null, updatedAt: chat.updatedAt };
                msg.mediaHistory ??= {};
                const history = msg.mediaHistory[cardKey] ??= { images: [], videos: [] };
                if (recordClosed) history[closedKey] = [...closedIds.slice(-19), completedRemoteTaskId];
                if (clearPending || updatePending) {
                    history[stampKey] = finishedAt;
                    history[pendingKey] = clearPending ? null : remote;
                    if (!clearPending) {
                        if (pending?.remoteTaskPhase === 'result_ready') history[pendingKey].remoteTaskPhase = 'result_ready';
                        if (!remote.lastFrameItemId && pending?.lastFrameItemId) {
                            history[pendingKey].lastFrameItemId = pending.lastFrameItemId;
                            history[pendingKey].lastFrameCardKey = pending.lastFrameCardKey;
                        }
                        if (!remote.error && pending?.error) {
                            history[pendingKey].error = pending.error;
                            history[pendingKey].errorDetails = pending.errorDetails;
                        }
                    }
                }
                if (updateError) {
                    history.lastErrorAt = finishedAt;
                    history.lastError = diagnostic;
                }
                history.revision = (history.revision || 0) + 1;
                chat.updatedAt = Date.now();
                await atomicWriteJson(target, chat);
                return { history, updatedAt: chat.updatedAt };
            });
        },

        async attachChatRefinement(userId, charId, chatId, { messageId, cardKey, sourceItemId, itemId }, { select = true } = {}) {
            return withUserLock(userId, async () => {
                const p = await ensureUserInitialized(userId);
                const cid = safeId(charId, 'char');
                const chid = safeId(chatId, 'chat');
                const target = assertInside(p.charactersDir, path.join(p.charactersDir, cid, 'chats', `${chid}.json`));
                const chat = await readJsonSafe(target, null);
                await migrateChatMedia(p, chat);
                const message = Array.isArray(chat?.messages) && chat.messages.find(msg => msg?.id === messageId);
                let history = message?.mediaHistory?.[cardKey];
                const slot = legacyCardSlot(messageId, cardKey);
                if (slot !== null && !history?.images?.some(image => image.id === sourceItemId)) {
                    const matches = Object.entries(message?.mediaHistory || {}).filter(([key, h]) => key.startsWith(`${messageId}:`) && /^\d+:\d+$/.test(key.slice(messageId.length + 1)) && key.endsWith(`:${slot}`) && h.images?.some(image => image.id === sourceItemId));
                    if (matches.length === 1) [cardKey, history] = matches[0];
                }
                if (!Array.isArray(history?.images) || !history.images.some(image => image?.id === sourceItemId)) return null;

                const existing = history.images.find(image => image?.id === itemId);
                if (existing) return { image: existing, added: false, cardKey, history, updatedAt: chat.updatedAt };
                const gallery = await this.getGallery(userId);
                const asset = gallery.find(item => item.id === itemId && item.mediaType !== 'video');
                if (!asset) return null;

                const image = { ...pickStoryboardVersion(asset), refinedFromItemId: sourceItemId };
                history.images.push(image);
                if (select) history.activeImgIdx = history.images.length - 1;
                history.revision = (history.revision || 0) + 1;
                chat.updatedAt = Date.now();
                await atomicWriteJson(target, chat);
                return { image, added: true, cardKey, history, updatedAt: chat.updatedAt };
            });
        },

        async deleteChat(userId, charId, chatId) {
            return withUserLock(userId, async () => {
                const p = await ensureUserInitialized(userId);
                const cid = safeId(charId, 'char');
                const chid = safeId(chatId, 'chat');
                const target = assertInside(p.charactersDir, path.join(p.charactersDir, cid, 'chats', `${chid}.json`));
                await fs.unlink(target);
                return chid;
            });
        },

        // ---------- Custom UI Themes (themes/<themeId>.json) ----------
        async listThemes(userId) {
            const p = await ensureUserInitialized(userId);
            const files = await fs.readdir(p.themesDir).catch(() => []);
            const out = [];
            for (const f of files) {
                if (!f.endsWith('.json')) continue;
                const data = await readJsonSafe(path.join(p.themesDir, f), null);
                if (data && data.id) out.push(data);
            }
            out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
            return out;
        },

        async saveTheme(userId, theme) {
            return withUserLock(userId, async () => {
                const p = await ensureUserInitialized(userId);
                const id = safeId(theme.id || '', 'theme');
                const now = Date.now();
                const normalized = {
                    ...theme,
                    id,
                    format: 'qin-ui-theme',
                    version: 1,
                    name: String(theme.name || '自定义主题').trim(),
                    createdAt: theme.createdAt || now,
                    updatedAt: now,
                };
                const target = assertInside(p.themesDir, path.join(p.themesDir, `${id}.json`));
                await atomicWriteJson(target, normalized);
                return normalized;
            });
        },

        async deleteTheme(userId, themeId) {
            return withUserLock(userId, async () => {
                const p = await ensureUserInitialized(userId);
                const id = safeId(themeId, 'theme');
                const target = assertInside(p.themesDir, path.join(p.themesDir, `${id}.json`));
                await fs.unlink(target);
                return id;
            });
        },
    };
}
