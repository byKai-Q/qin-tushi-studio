import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const pendingWrites = new Map();
const nextPhases = {
    accepted: ['result_ready', 'saved', 'failed'],
    result_ready: ['saved'],
    saved: [],
    failed: [],
};

function optionalText(value) {
    return typeof value === 'string' && value.trim() ? value : undefined;
}

function optionalTimestamp(value) {
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function readReceipt({ taskId, profileId, phase, createdAt, itemId, startedAt, readyAt }, now) {
    if (!optionalText(taskId) || typeof phase !== 'string' || !Object.hasOwn(nextPhases, phase)) {
        throw new Error('Mupixart 任务回执无效');
    }
    const timestamp = typeof createdAt === 'string' ? Date.parse(createdAt) : createdAt;
    profileId = optionalText(profileId);
    itemId = phase === 'saved' ? optionalText(itemId) : undefined;
    startedAt = optionalTimestamp(startedAt);
    readyAt = ['result_ready', 'saved'].includes(phase) ? optionalTimestamp(readyAt) : undefined;
    return {
        taskId,
        phase,
        createdAt: Number.isFinite(timestamp) && timestamp >= 0 ? timestamp : now,
        ...(profileId ? { profileId } : {}),
        ...(itemId ? { itemId } : {}),
        ...(startedAt ? { startedAt } : {}),
        ...(readyAt ? { readyAt } : {}),
    };
}

async function readLedger(file) {
    let raw;
    try { raw = await fs.readFile(file, 'utf8'); }
    catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
    }
    const receipts = JSON.parse(raw);
    if (!Array.isArray(receipts)) throw new Error('Mupixart 任务回执文件格式无效');
    return receipts.map(receipt => readReceipt(receipt, 0));
}

async function writeLedger(file, receipts) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
        await fs.writeFile(temporary, JSON.stringify(receipts), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        await fs.rename(temporary, file);
    } finally {
        await fs.unlink(temporary).catch(() => {});
    }
}

async function writeSequentially(file, operation) {
    const pending = (pendingWrites.get(file) || Promise.resolve()).catch(() => {}).then(operation);
    pendingWrites.set(file, pending);
    try { return await pending; }
    finally {
        if (pendingWrites.get(file) === pending) pendingWrites.delete(file);
    }
}

export function createMupixartReceiptStore(dataDir, kind) {
    const users = path.resolve(dataDir, 'users');
    function fileFor(uid) {
        if (typeof uid !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(uid)) throw new Error('工作区 ID 无效');
        return path.join(users, uid, kind ? `cloud-${kind}-receipts.json` : 'mupixart-receipts.json');
    }

    return {
        async remember(uid, input) {
            const receipt = readReceipt(input, Date.now());
            const file = fileFor(uid);
            return writeSequentially(file, async () => {
                const receipts = await readLedger(file);
                const index = receipts.findIndex(item => item.taskId === receipt.taskId && (!kind || item.profileId === receipt.profileId));
                const previous = receipts[index];
                if (!previous) {
                    receipts.unshift(receipt);
                    await writeLedger(file, receipts);
                    return receipt;
                }

                // 两类终态不回退，重新续查时收到受理提示也保留已知状态。
                const phase = nextPhases[previous.phase].includes(receipt.phase) ? receipt.phase : previous.phase;
                const profileId = previous.profileId ?? receipt.profileId;
                const itemId = phase === 'saved' ? (receipt.itemId ?? previous.itemId) : undefined;
                // 续取沿用第一次开始和第一次观察到成品的时间，旧回执没有起点时仍保持未知。
                const startedAt = previous.startedAt ?? receipt.startedAt;
                const readyAt = previous.readyAt ?? receipt.readyAt;
                if (phase === previous.phase && profileId === previous.profileId && itemId === previous.itemId &&
                    startedAt === previous.startedAt && readyAt === previous.readyAt) return previous;
                const updated = { ...previous, phase, ...(profileId ? { profileId } : {}), ...(itemId ? { itemId } : {}),
                    ...(startedAt ? { startedAt } : {}), ...(readyAt ? { readyAt } : {}) };
                receipts[index] = updated;
                await writeLedger(file, receipts);
                return updated;
            });
        },
        async list(uid, profileId) {
            const file = fileFor(uid);
            await pendingWrites.get(file)?.catch(() => {});
            const receipts = await readLedger(file);
            return receipts.filter(receipt => !profileId || receipt.profileId === profileId)
                .sort((left, right) => right.createdAt - left.createdAt).slice(0, 30);
        },
    };
}
