import { lookup } from 'node:dns/promises';
import { request as requestHttp } from 'node:http';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';

const blocked = new BlockList();
for (const [address, prefix] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
    ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
    ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
    ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
    blocked.addSubnet(address, prefix, 'ipv6');
}
const globalIPv6 = new BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');

function publicAddress({ address, family }) {
    if (family === 4 && isIP(address) === 4) return !blocked.check(address, 'ipv4');
    return family === 6 && isIP(address) === 6 && globalIPv6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

function parseMediaUrl(value, base) {
    let url;
    try { url = new URL(value, base); } catch { throw new Error('供应商返回的成品链接无效。'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('供应商返回的成品链接须为不含内嵌凭据的 HTTP(S) 地址。');
    }
    return url;
}

async function resolveMediaHost(hostname, resolve, signal, trusted) {
    signal.throwIfAborted();
    const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    const family = isIP(host);
    if (!trusted && !family && (!host.includes('.') || /\.(localhost|local|internal|lan|home|test|invalid)$/i.test(host))) {
        throw new Error('供应商的成品链接指向本地或私有网络。');
    }
    let addresses;
    let canceled;
    const onAbort = () => canceled(signal.reason);
    try {
        addresses = family ? [{ address: host, family }] : await Promise.race([
            new Promise((_, reject) => { canceled = reject; signal.addEventListener('abort', onAbort, { once: true }); }),
            Promise.resolve().then(() => resolve(host, { all: true })),
        ]);
    } catch (cause) {
        if (signal.aborted) throw signal.reason;
        throw new Error(`无法解析成品下载域名 ${hostname}`, { cause });
    } finally {
        signal.removeEventListener('abort', onAbort);
    }
    if (!addresses.length || !addresses.every(trusted ? ({ address, family }) => [4, 6].includes(family) && isIP(address) === family : publicAddress)) {
        throw new Error(`成品下载域名 ${hostname} 指向本地、私有或保留网络。`);
    }
    return addresses.find(address => address.family === 4) || addresses[0];
}

export function resolvePublicHost(hostname, resolve = lookup, signal = AbortSignal.timeout(300_000)) {
    return resolveMediaHost(hostname, resolve, signal, false);
}

function openMediaResponse(url, address, connect, signal, headers) {
    return new Promise((resolve, reject) => {
        // 在已校验的 IP 上连接。Host 和 TLS 证书仍按原域名核验。
        const req = connect(url, {
            method: 'GET', headers,
            signal, agent: false, autoSelectFamily: false, family: address.family,
            lookup: (_host, options, cb) => {
                if (options.all) cb(null, [address]);
                else cb(null, address.address, address.family);
            },
        }, resolve);
        req.once('error', reject);
        req.end();
    });
}

/** 获取适配器识别出的成品，公网地址逐跳校验并使用固定解析结果。 */
export async function downloadPublicMedia(input, {
    kind = 'image', signal, isTrustedOrigin = () => false, authOrigin, authHeaders = {},
    resolve = lookup, connect = request, connectHttp = requestHttp, publicOnly = false,
} = {}) {
    const deadline = AbortSignal.timeout(300_000);
    const downloadSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let url = parseMediaUrl(input);
    const maxBytes = 128 * 1024 * 1024;
    const accept = { accept: `${kind === 'video' ? 'video' : 'image'}/*, application/octet-stream` };
    for (let hop = 0; hop <= 3; hop++) {
        const trusted = !publicOnly && isTrustedOrigin(url.origin);
        if (!trusted && !(publicOnly && url.origin === authOrigin) && (url.protocol !== 'https:' || url.port)) {
            throw new Error('供应商返回的成品须通过公网 HTTPS 默认端口下载。');
        }
        const address = await resolveMediaHost(url.hostname, resolve, downloadSignal, trusted);
        const open = headers => openMediaResponse(url, address, url.protocol === 'https:' ? connect : connectHttp, downloadSignal, headers)
            .catch(cause => {
                if (downloadSignal.aborted) throw downloadSignal.reason;
                throw new Error(`无法连接成品下载域名 ${url.hostname}`, { cause });
            });
        let res = await open(accept);
        if ((res.statusCode === 401 || res.statusCode === 403) && url.origin === authOrigin && Object.keys(authHeaders).length) {
            res.destroy();
            res = await open({ ...accept, ...authHeaders });
        }
        if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
            const location = res.headers.location;
            res.destroy();
            if (!location || hop === 3) throw new Error('成品下载重定向次数过多或缺少目标地址。');
            const next = parseMediaUrl(location, url);
            if (url.protocol === 'https:' && next.protocol !== 'https:') {
                throw new Error('成品下载不得从 HTTPS 降级为 HTTP，公网成品须通过 HTTPS 默认端口下载。');
            }
            url = next;
            continue;
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
            res.destroy();
            throw new Error(`成品下载失败（HTTP ${res.statusCode}）：${url.hostname}`);
        }
        if (Number(res.headers['content-length']) > maxBytes) {
            res.destroy();
            throw new Error('成品媒体超过 128 MiB 下载上限。');
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of res) {
            size += chunk.length;
            if (size > maxBytes) throw new Error('成品媒体超过 128 MiB 下载上限。');
            chunks.push(chunk);
        }
        return { buffer: Buffer.concat(chunks, size), contentType: res.headers['content-type'], url };
    }
}

export async function downloadPublicImage(input, options) {
    return (await downloadPublicMedia(input, options)).buffer;
}
