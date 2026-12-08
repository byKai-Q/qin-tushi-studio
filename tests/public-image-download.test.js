import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import test from 'node:test';
import { downloadPublicImage } from '../server/public-image-download.mjs';

function mockConnection(responses, seen) {
    return (url, options, callback) => {
        const req = new EventEmitter();
        req.end = () => {
            options.lookup(url.hostname, { all: false }, (err, address, family) => {
                assert.ifError(err);
                seen.push({ url: url.href, address, family, headers: options.headers });
            });
            const { data, statusCode, headers } = responses.shift();
            callback(Object.assign(Readable.from(data ? [Buffer.from(data)] : []), { statusCode, headers }));
        };
        return req;
    };
}

test('供应商成品下载只使用已检查的地址，保留签名且每次跳转重新验证', async () => {
    const seen = [];
    const resolved = [];
    const resolve = async host => {
        resolved.push(host);
        return [{ address: host === 'cdn.example.com' ? '8.8.8.8' : '1.1.1.1', family: 4 }];
    };
    const connect = mockConnection([
        { statusCode: 302, headers: { location: 'https://files.example.com/result?sig=one%2Btwo' } },
        { statusCode: 200, headers: {}, data: 'image bytes' },
    ], seen);
    const result = await downloadPublicImage('https://cdn.example.com/start', { resolve, connect });
    assert.equal(result.toString(), 'image bytes');
    assert.deepEqual(resolved, ['cdn.example.com', 'files.example.com']);
    assert.equal(seen[1].url, 'https://files.example.com/result?sig=one%2Btwo');
    assert.deepEqual(seen.map(request => request.address), ['8.8.8.8', '1.1.1.1']);
    assert.ok(seen.every(item => Object.keys(item.headers).join(',') === 'accept'));
});

test('供应商成品下载拦截私网、混合 DNS 结果和 HTTPS 降级跳转', async () => {
    const seen = [];
    const connect = mockConnection([{ statusCode: 302, headers: { location: 'https://files.example.com/internal' } }], seen);
    const resolve = async host => host === 'cdn.example.com' ? [{ address: '8.8.8.8', family: 4 }] :
        [{ address: '1.1.1.1', family: 4 }, { address: '::ffff:127.0.0.1', family: 6 }];
    await assert.rejects(downloadPublicImage('https://cdn.example.com/start', { resolve, connect }), /私有或保留网络/);
    assert.equal(seen.length, 1);
    await assert.rejects(downloadPublicImage('https://127.1/secret', { resolve, connect }), /私有或保留网络/);
    await assert.rejects(downloadPublicImage('https://cdn.example.com:444/start', { resolve, connect }), /HTTPS 默认端口/);
    const redirect = mockConnection([{ statusCode: 301, headers: { location: 'http://cdn.example.com/image' } }], seen);
    await assert.rejects(downloadPublicImage('https://cdn.example.com/start', { resolve, connect: redirect }), /HTTPS 默认端口/);
    assert.equal(seen.length, 2);
});
