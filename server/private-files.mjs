import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export function mkdirPrivate(dir) {
    return fs.mkdir(dir, { recursive: true, mode: 0o700 });
}

export async function restrictExistingPermissions(filePath) {
    if (process.platform === 'win32') return;

    try {
        const stat = await fs.lstat(filePath);
        if (!stat.isDirectory() && !stat.isFile()) return;
        const mode = stat.isDirectory() ? 0o700 : 0o600;
        if ((stat.mode & 0o777) !== mode) await fs.chmod(filePath, mode);
    } catch (error) {
        if (!['ENOENT', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
    }
}

export async function atomicWriteFile(filePath, data) {
    await mkdirPrivate(path.dirname(filePath));
    const tmp = `${filePath}.${randomUUID()}.tmp`;
    const handle = await fs.open(tmp, 'wx', 0o600);
    try {
        try {
            await handle.writeFile(data);
        } finally {
            await handle.close();
        }
        for (let attempt = 0; ; attempt++) {
            try {
                await fs.rename(tmp, filePath);
                return;
            } catch (error) {
                if (process.platform !== 'win32' || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code) || attempt >= 4) throw error;
                await delay(10 * (2 ** attempt));
            }
        }
    } catch (error) {
        await fs.unlink(tmp).catch(() => {});
        throw error;
    }
}

export function atomicWriteJson(filePath, data) {
    return atomicWriteFile(filePath, JSON.stringify(data, null, 2));
}
