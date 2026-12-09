import { randomUUID } from 'node:crypto';
import { telaError } from './tela-protocol.mjs';

export const privateMediaMaxBytes = 512 * 1024 * 1024;
export const privateMediaGlobalMaxBytes = 1024 * 1024 * 1024;
export const privateResultMaxBytes = 256 * 1024 * 1024;
export const privateLimits = Object.freeze({ min: 1, max: 25, default: 10 });

export function createPrivateMediaCache(onVideoEvicted, globalBytes) {
    const assets = new Map();
    const videos = new Map();
    const pinned = new Set();
    let retainedBytes = 0;
    let pendingBytes = 0;

    function removeAsset(id) {
        const entry = assets.get(id);
        if (!entry || pinned.has(id)) return false;
        assets.delete(id);
        retainedBytes -= entry.buffer.length;
        return true;
    }

    function removeVideo(id) {
        const entry = videos.get(id);
        if (!entry) return false;
        videos.delete(id);
        retainedBytes -= entry.buffer.length;
        onVideoEvicted(id);
        return true;
    }

    function evictOldestAsset() {
        for (const id of assets.keys()) if (removeAsset(id)) return true;
        return false;
    }

    function evictOldestVideo() {
        const id = videos.keys().next().value;
        return id !== undefined && removeVideo(id);
    }

    function trim(limit) {
        while (videos.size > limit) evictOldestVideo();
        const maxAssets = Math.max(7, Math.min(64, limit * 7));
        while (assets.size > maxAssets && evictOldestAsset()) { /* 保留正在执行的素材。 */ }
    }

    // 进行中的上传、下载也占用预算，避免多个并发请求临时突破内存上限。
    function reservation(preferVideos = false) {
        let size = 0;
        let released = false;
        return {
            add(bytes) {
                if (released) throw new Error('内存预留已释放');
                const exceedsBudget = () => retainedBytes + pendingBytes + bytes > privateMediaMaxBytes ||
                    globalBytes() + bytes > privateMediaGlobalMaxBytes;
                while (exceedsBudget()) {
                    const evicted = preferVideos
                        ? evictOldestVideo() || evictOldestAsset()
                        : evictOldestAsset() || evictOldestVideo();
                    if (!evicted) throw telaError('隐私内存容量不足，请减少素材大小或等待当前任务完成', 413);
                }
                pendingBytes += bytes;
                size += bytes;
            },
            commit(buffer) {
                if (released || buffer.length !== size) throw new Error('内存预留大小不一致');
                retainedBytes += size;
                pendingBytes -= size;
                released = true;
            },
            release() {
                if (released) return;
                pendingBytes -= size;
                released = true;
            },
        };
    }

    return {
        assets, videos, reservation, trim, removeVideo,
        get bytes() { return retainedBytes + pendingBytes; },
        pin(ids) { for (const id of ids) if (assets.has(id)) pinned.add(id); },
        unpin(ids) { for (const id of ids) pinned.delete(id); },
        saveAsset(info, buffer, reserved, limit) {
            reserved.commit(buffer);
            assets.set(info.id, { info, buffer });
            trim(limit);
            return info;
        },
        saveVideo(meta, buffer, reserved, limit) {
            const id = randomUUID();
            const item = {
                ...meta, id, filename: `tela_private_${id}.mp4`,
                url: `/api/studio/tela/private-media/${id}.mp4`, sizeBytes: buffer.length,
                createdAt: Date.now(), ephemeral: true,
            };
            reserved.commit(buffer);
            videos.set(id, { item, buffer });
            trim(limit);
            return item;
        },
        clear() {
            for (const id of videos.keys()) removeVideo(id);
            for (const id of assets.keys()) removeAsset(id);
        },
        close() {
            assets.clear();
            videos.clear();
            pinned.clear();
            retainedBytes = 0;
        },
    };
}

export function sendPrivateMedia(req, res, buffer, contentType) {
    const size = buffer.length;
    const headers = {
        'Content-Type': contentType, 'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff', 'Accept-Ranges': 'bytes',
    };
    const range = req.headers.range;
    if (range && size) {
        const match = /^bytes=(\d*)-(\d*)$/i.exec(String(range).trim());
        if (match && (match[1] || match[2])) {
            const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
            const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) {
                res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` });
                return res.end();
            }
            res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
            return res.end(req.method === 'HEAD' ? undefined : buffer.subarray(start, end + 1));
        }
    }
    res.writeHead(200, { ...headers, 'Content-Length': size });
    res.end(req.method === 'HEAD' ? undefined : buffer);
}
