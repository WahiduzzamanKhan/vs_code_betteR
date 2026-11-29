import * as assert from 'assert';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { HtmlServer, isLocalUrl } from '../../htmlServer';

/** GETs a raw request target, so `..` and `%2e%2e` reach the server unnormalised. */
function get(port: number, target: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: target, method: 'GET' }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (d) => (body += d));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        });
        req.on('error', reject);
        req.end();
    });
}

suite('Local HTML server: what it serves', () => {
    let tmp: string;
    let server: HtmlServer;
    let url: string;

    suiteSetup(async () => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'better-htmlserver-'));
        fs.mkdirSync(path.join(tmp, 'site', 'lib'), { recursive: true });
        // A sibling directory whose name starts like the root's, and a secret above it.
        fs.mkdirSync(path.join(tmp, 'site-secret'));
        fs.writeFileSync(path.join(tmp, 'site', 'index.html'), '<p>page</p>');
        fs.writeFileSync(path.join(tmp, 'site', 'lib', 'dep.js'), 'dep');
        fs.writeFileSync(path.join(tmp, 'site-secret', 'x.txt'), 'secret');
        fs.writeFileSync(path.join(tmp, 'secret.txt'), 'secret');
        server = await HtmlServer.start();
        url = server.register(path.join(tmp, 'site', 'index.html'));
    });

    suiteTeardown(() => {
        server.dispose();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    test('the registered page and its dependencies are served', async () => {
        const { pathname } = new URL(url);
        assert.deepStrictEqual(await get(server.port, pathname), { status: 200, body: '<p>page</p>' });
        const token = pathname.split('/')[1];
        assert.strictEqual((await get(server.port, `/${token}/lib/dep.js`)).body, 'dep');
    });

    test('a wrong or missing token is refused', async () => {
        const file = new URL(url).pathname.split('/')[2];
        assert.strictEqual((await get(server.port, `/${'0'.repeat(24)}/${file}`)).status, 404);
        assert.strictEqual((await get(server.port, `/${file}`)).status, 404);
        assert.strictEqual((await get(server.port, '/')).status, 404);
    });

    test('paths cannot leave the registered directory', async () => {
        const token = new URL(url).pathname.split('/')[1];
        for (const escape of [
            '../secret.txt',
            '%2e%2e/secret.txt',
            '%2e%2e%2fsecret.txt',
            '..%2fsecret.txt',
            '../site-secret/x.txt', // shares the root's name as a prefix
            '%2e%2e/site-secret/x.txt',
            '..%5csecret.txt',
        ]) {
            const res = await get(server.port, `/${token}/${escape}`);
            assert.notStrictEqual(res.body, 'secret', escape);
            assert.strictEqual(res.status, 404, escape);
        }
    });

    test('a directory is 404', async () => {
        const token = new URL(url).pathname.split('/')[1];
        assert.strictEqual((await get(server.port, `/${token}/lib`)).status, 404);
    });
});

suite('isLocalUrl', () => {
    test('this machine only', () => {
        for (const u of ['http://127.0.0.1:3000/', 'http://localhost:8080/x', 'http://[::1]:1/', 'https://localhost/']) {
            assert.strictEqual(isLocalUrl(u), true, u);
        }
        for (const u of [
            'https://example.com/',
            'http://localhost.evil.com/',
            'http://127.0.0.1.evil.com/',
            'http://evil.com/?u=http://localhost/',
            'http://user@evil.com/localhost',
            'http://0.0.0.0:80/',
            'not a url',
            '',
        ]) {
            assert.strictEqual(isLocalUrl(u), false, u);
        }
    });
});
