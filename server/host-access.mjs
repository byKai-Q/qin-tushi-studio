import { BlockList, isIP } from 'node:net';
import { isLoopbackAddress } from './auth.mjs';

export function isLoopbackHost(host) {
    const name = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
    return name === 'localhost' || isLoopbackAddress(name);
}

export function createHostAccess({ publicOrigin, hostAdminCidrs }) {
    const trustedPeers = new BlockList();
    for (const entry of String(hostAdminCidrs || '').split(',').map(value => value.trim()).filter(Boolean)) {
        const [address, prefix, extra] = entry.split('/');
        const version = isIP(address);
        const type = version === 6 ? 'ipv6' : 'ipv4';
        if (!version || extra !== undefined || (prefix !== undefined && !/^\d{1,3}$/.test(prefix))) {
            throw new Error(`STUDIO_HOST_ADMIN_CIDRS 包含无效地址：${entry}`);
        }
        if (prefix === undefined) {
            trustedPeers.addAddress(address, type);
        } else {
            if (Number(prefix) > (version === 6 ? 128 : 32)) {
                throw new Error(`STUDIO_HOST_ADMIN_CIDRS 包含无效前缀：${entry}`);
            }
            trustedPeers.addSubnet(address, Number(prefix), type);
        }
    }

    return (req, hostname) => {
        const proxied = Object.keys(req.headers).some(name => name.startsWith('x-forwarded-') ||
            ['forwarded', 'cf-connecting-ip', 'true-client-ip', 'x-real-ip'].includes(name));
        if (publicOrigin || proxied || !isLoopbackHost(hostname)) return { local: false, trustedPeer: false };

        // 转发头只能降低权限。容器网桥的授权以 TCP 对端地址为准。
        const address = req.socket.remoteAddress;
        const version = isIP(address);
        return {
            local: isLoopbackAddress(address),
            trustedPeer: Boolean(version && trustedPeers.check(address, version === 6 ? 'ipv6' : 'ipv4')),
        };
    };
}
