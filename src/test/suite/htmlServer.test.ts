import * as assert from 'assert';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { externalUrl, FrameOrigins, HtmlServer, iframeCsp, isLocalUrl, withExternalOrigin } from '../../htmlServer';
import { HelpPanel } from '../../help';

function get(url: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        http.get(url, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        }).on('error', reject);
    });
}

suite('betteR URLs: escapes survive the trip to the webview', () => {
    const tunnel = 'https://abc-1234.app.github.dev';

    test('withExternalOrigin swaps the origin and keeps the rest byte for byte', () => {
        const paths = [
            '/library/NULL/help/%25%3E%25', // ?"%>%" matching in several attached packages
            '/t/a%20b.html', // an escaped space
            '/t/50%25.html', // an escaped percent sign
            '/t/%25252F', // escapes that look like escapes
            '/t/%E6%97%A5%E6%9C%AC%E8%AA%9E.html', // non-ASCII
            '/doc/html/Search?pattern=100%25%20sure#top',
        ];
        for (const p of paths) {
            assert.strictEqual(withExternalOrigin(tunnel, `http://127.0.0.1:5000${p}`), tunnel + p);
            assert.strictEqual(withExternalOrigin('http://127.0.0.1:6000', `http://127.0.0.1:5000${p}`), `http://127.0.0.1:6000${p}`);
        }
    });

    test('withExternalOrigin leaves a literal % and non-ASCII characters as the URL parser writes them', () => {
        // `new URL` keeps a stray % and encodes non-ASCII as UTF-8, as a browser does.
        assert.strictEqual(withExternalOrigin(tunnel, 'http://127.0.0.1:5000/t/50%.html'), `${tunnel}/t/50%.html`);
        assert.strictEqual(withExternalOrigin(tunnel, 'http://127.0.0.1:5000/t/日本.html'), `${tunnel}/t/%E6%97%A5%E6%9C%AC.html`);
        // A path that starts with // stays a path.
        assert.strictEqual(withExternalOrigin(tunnel, 'http://127.0.0.1:5000//x'), `${tunnel}//x`);
    });

    test('withExternalOrigin keeps a path prefix on the external address', () => {
        assert.strictEqual(withExternalOrigin('https://host.example/proxy/', 'http://127.0.0.1:5000/a%25b'), 'https://host.example/proxy/a%25b');
    });

    test('externalUrl round-trips escapes through asExternalUri', async () => {
        for (const p of ['/library/NULL/help/%25%3E%25', '/t/a%20b', '/t/50%25', '/t/50%', '/t/%E6%97%A5']) {
            assert.strictEqual(await externalUrl(`http://127.0.0.1:5000${p}`), `http://127.0.0.1:5000${p}`);
        }
    });

    test('an already-normalized URL is reported the way the browser reports it', () => {
        // The help panel's history compares these with `location.href`.
        const href = withExternalOrigin('http://127.0.0.1:6000', 'http://127.0.0.1:5000/library/NULL/help/%25%3E%25');
        assert.strictEqual(new URL(href).href, href);
    });
});

suite('betteR URLs: the iframe CSP matches isLocalUrl', () => {
    test('isLocalUrl accepts loopback http(s) URLs, [::1] included', () => {
        for (const url of ['http://127.0.0.1:8080/', 'http://localhost:3838/app', 'http://[::1]:8080/', 'https://localhost:8443/']) {
            assert.ok(isLocalUrl(url), url);
        }
        for (const url of ['http://example.com/', 'http://127.0.0.2:1/', 'file://localhost/etc/hosts', 'ftp://localhost/', 'not a url', 'http://[::2]:1/']) {
            assert.ok(!isLocalUrl(url), url);
        }
    });

    test('frame-src covers every plain-http local URL isLocalUrl accepts', () => {
        const csp = iframeCsp('n');
        for (const source of ['http://127.0.0.1:*', 'http://localhost:*', 'http://[::1]:*']) {
            assert.ok(csp.includes(source), `${source} in ${csp}`);
        }
        assert.match(csp, /script-src 'nonce-n'/);
    });

    test('frame-src also lists the origins asExternalUri returned, once', () => {
        const frames = new FrameOrigins();
        assert.ok(!frames.add('http://127.0.0.1:9/x'), 'loopback http needs nothing extra');
        assert.ok(!frames.add('http://[::1]:9/x'));
        assert.ok(!frames.add('file:///etc/hosts'), 'only web origins');
        assert.ok(!frames.add('not a url'));
        assert.ok(frames.add('https://abc-1234.app.github.dev/library/x'));
        assert.ok(!frames.add('https://abc-1234.app.github.dev/other'), 'same origin again');
        assert.ok(frames.add('https://localhost:8443/'), 'https loopback is not covered by the defaults');
        const csp = iframeCsp('n', frames);
        assert.ok(csp.includes('https://abc-1234.app.github.dev;') || csp.includes('https://abc-1234.app.github.dev '));
        assert.ok(csp.includes('https://localhost:8443'));
        assert.ok(csp.includes('http://[::1]:*'));
    });
});

suite('betteR HtmlServer: file names with escapes and non-ASCII characters', () => {
    let dir: string;
    let server: HtmlServer;

    suiteSetup(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'better-html-'));
        server = await HtmlServer.start();
    });

    suiteTeardown(() => {
        server.dispose();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    // `?` can't be in a Windows file name; `#` still exercises the fragment escape there.
    const names = ['plain.html', 'with space.html', '50%.html', '%41.html', '100%25.html', '日本語 ü.html', 'a#b.html'];
    if (process.platform !== 'win32') {
        names.push('a#b?c.html');
    }

    for (const name of names) {
        test(`serves ${JSON.stringify(name)} through its registered URL and its external form`, async () => {
            const file = path.join(dir, name);
            fs.writeFileSync(file, `<p>${name}</p>`);
            const url = server.register(file);
            assert.deepStrictEqual(await get(url), { status: 200, body: `<p>${name}</p>` });
            const external = await externalUrl(url);
            assert.strictEqual(external, new URL(url).href, 'asExternalUri leaves the escapes alone');
            assert.deepStrictEqual(await get(external), { status: 200, body: `<p>${name}</p>` });
        });
    }

    test('a literal % in a request path answers 400 and the server keeps going', async () => {
        const file = path.join(dir, 'ok.html');
        fs.writeFileSync(file, 'ok');
        const url = server.register(file);
        const token = new URL(url).pathname.split('/')[1];
        for (const bad of ['%', '%zz', '50%', '%E0%A4%A']) {
            const res = await get(`http://127.0.0.1:${server.port}/${token}/${bad}`);
            assert.strictEqual(res.status, 400, bad);
        }
        assert.strictEqual((await get(`http://127.0.0.1:${server.port}/${token}/%00`)).status, 400, 'escaped NUL');
        assert.deepStrictEqual(await get(url), { status: 200, body: 'ok' });
    });

    test('paths outside the registered folder stay out of reach', async () => {
        const file = path.join(dir, 'ok2.html');
        fs.writeFileSync(file, 'ok');
        const token = new URL(server.register(file)).pathname.split('/')[1];
        assert.strictEqual((await get(`http://127.0.0.1:${server.port}/${token}/..%2F..%2Fetc%2Fhosts`)).status, 404);
        assert.strictEqual((await get(`http://127.0.0.1:${server.port}/nope/ok2.html`)).status, 404);
    });
});

suite('betteR help panel: reserved characters in a topic URL', () => {
    test('the request and the history entry keep %25%3E%25 intact', async () => {
        const seen: string[] = [];
        const upstream = http.createServer((req, res) => {
            seen.push(req.url ?? '');
            res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html><head><title>pipe</title></head><body>x</body></html>');
        });
        await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
        const port = (upstream.address() as { port: number }).port;
        const help = new HelpPanel();
        try {
            // R's page for a topic found in several attached packages: URLencode(topic, reserved = TRUE).
            const topic = `http://127.0.0.1:${port}/library/NULL/help/%25%3E%25`;
            await help.show(topic);
            assert.ok(help.current);
            assert.ok(help.current!.endsWith('/library/NULL/help/%25%3E%25'), help.current);
            // The page loads through the relay, with the same path upstream.
            const deadline = Date.now() + 20_000;
            while (!seen.length && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 100));
            }
            assert.ok(seen.includes('/library/NULL/help/%25%3E%25'), `upstream saw ${JSON.stringify(seen)}`);
            // The browser reports the same address back: no second entry.
            const again = help.current!;
            await help.show(topic);
            assert.strictEqual(help.history.length, 1);
            assert.strictEqual(help.current, again);
        } finally {
            help.dispose();
            upstream.close();
        }
    });
});
