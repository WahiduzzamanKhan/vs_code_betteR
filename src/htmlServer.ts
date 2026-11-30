import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import * as vscode from 'vscode';

const MIME: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.wasm': 'application/wasm',
};

/**
 * Serves the HTML files R hands us (htmlwidgets, `viewer` output) over
 * localhost so webviews can show them live, with their sibling `lib/` or
 * `*_files/` dependencies. Only directories explicitly registered are served,
 * each under an unguessable token.
 */
export class HtmlServer implements vscode.Disposable {
    private readonly roots = new Map<string, string>();
    private readonly served = new vscode.EventEmitter<string>();
    /** The path of each request, as it arrives (tests use this to see that pages really ran). */
    readonly onDidServe = this.served.event;

    private constructor(
        private readonly server: http.Server,
        readonly port: number,
    ) {}

    static start(): Promise<HtmlServer> {
        return new Promise((resolve, reject) => {
            const server = http.createServer();
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => {
                const html = new HtmlServer(server, (server.address() as { port: number }).port);
                server.on('request', (req, res) => html.serve(req, res));
                resolve(html);
            });
        });
    }

    /**
     * Returns a local URL that serves `file`, and the files next to it, until
     * `unregister` is called with that URL.
     */
    register(file: string): string {
        const resolved = path.resolve(file);
        const token = crypto.randomBytes(12).toString('hex');
        this.roots.set(token, path.dirname(resolved));
        return `http://127.0.0.1:${this.port}/${token}/${encodeURIComponent(path.basename(resolved))}`;
    }

    /** Stops serving the folder `register` returned `url` for. */
    unregister(url: string): void {
        this.roots.delete(new URL(url).pathname.split('/')[1]);
    }

    private serve(req: http.IncomingMessage, res: http.ServerResponse): void {
        const url = new URL(req.url ?? '/', 'http://localhost');
        this.served.fire(url.pathname);
        const [, token, ...rest] = url.pathname.split('/');
        const root = this.roots.get(token);
        let relative: string;
        try {
            // A literal `%` (or an escaped NUL) in a request path is the client's mistake.
            relative = decodeURIComponent(rest.join('/'));
        } catch {
            res.writeHead(400).end();
            return;
        }
        if (relative.includes('\0')) {
            res.writeHead(400).end();
            return;
        }
        const file = root && path.resolve(root, relative);
        if (!root || !file || (file !== root && !file.startsWith(root + path.sep))) {
            res.writeHead(404).end();
            return;
        }
        fs.readFile(file, (err, data) => {
            if (err) {
                res.writeHead(404).end();
                return;
            }
            res.writeHead(200, {
                'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
                'Cache-Control': 'no-store',
            });
            res.end(data);
        });
    }

    dispose(): void {
        this.server.close();
        this.served.dispose();
    }
}

/** True for http(s) URLs served from this machine (Shiny, plumber, our own server). */
export function isLocalUrl(url: string): boolean {
    try {
        const { protocol, hostname } = new URL(url);
        // `URL.hostname` keeps the brackets of an IPv6 literal.
        return (protocol === 'http:' || protocol === 'https:') && (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]');
    } catch {
        return false;
    }
}

/** What `iframeCsp` allows without being told: plain-http loopback servers on any port. */
const LOCAL_FRAMES = ['http://127.0.0.1:*', 'http://localhost:*', 'http://[::1]:*'];

/**
 * The origins a panel's iframe may load beyond the loopback ones: what
 * `asExternalUri` returned, e.g. an https tunnel on a browser-based remote.
 */
export class FrameOrigins {
    private readonly origins = new Set<string>();

    /** Allows the origin of `url`. True if it's new, so the panel's page must be rebuilt with the new policy. */
    add(url: string): boolean {
        let origin: string;
        try {
            const u = new URL(url);
            if ((u.protocol !== 'http:' && u.protocol !== 'https:') || (u.protocol === 'http:' && isLocalUrl(url))) {
                return false;
            }
            origin = u.origin;
        } catch {
            return false;
        }
        const size = this.origins.size;
        this.origins.add(origin);
        return this.origins.size > size;
    }

    /** The `frame-src` sources. */
    sources(): string[] {
        return [...LOCAL_FRAMES, ...this.origins];
    }
}

/** The Content-Security-Policy of a webview page whose main area is an iframe for web content. */
export function iframeCsp(nonce: string, frames: FrameOrigins = new FrameOrigins()): string {
    return (
        `default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; ` +
        `frame-src ${frames.sources().join(' ')};`
    );
}

/**
 * Swaps the origin of `url` for `external`, as `asExternalUri` returned it for
 * that origin, and keeps the path, query and fragment exactly as they are.
 * (Going through `Uri.parse(...).toString(true)` would decode `%25` and the
 * like, which changes what the URL means.)
 */
export function withExternalOrigin(external: string, url: string): string {
    const base = new URL(external);
    const u = new URL(url);
    return new URL(`${base.origin}${base.pathname.replace(/\/$/, '')}${u.pathname}${u.search}${u.hash}`).href;
}

/** A URL on a local server, as the webview (which may be on another machine) reaches it. */
export async function externalUrl(url: string): Promise<string> {
    const external = await vscode.env.asExternalUri(vscode.Uri.parse(new URL(url).origin));
    return withExternalOrigin(external.toString(), url);
}

/** Tells the embedding panel which page is showing (for history and title). */
const NAV_SCRIPT =
    '<script>parent.postMessage({ type: "betteR-nav", url: location.href, title: document.title }, "*");</script>';

/** Inserts `extra` at the start of the page's `<head>` (or of the page, if it has none). */
function injectHead(html: string, extra: string): string {
    if (!extra) {
        return html;
    }
    const head = /<head[^>]*>/i.exec(html);
    return head ? html.slice(0, head.index + head[0].length) + extra + html.slice(head.index + head[0].length) : extra + html;
}

/** A stand-in page for a request that failed, so the panel still hears which page the frame is on. */
function errorPage(message: string, head: string): string {
    return `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Page not available</title>${head}</head><body><h1>Page not available</h1><p>${message}</p></body></html>`;
}

/**
 * A localhost relay in front of another local server (ark's help proxy). It
 * keeps paths unchanged, so absolute links like `/doc/html/R.css` still work,
 * and adds one script to HTML pages that reports navigations to the panel:
 * the page is a cross-origin iframe, so the panel can't observe them itself.
 * `head` supplies extra markup (e.g. theme styles) for the top of each page.
 */
export class NavProxy implements vscode.Disposable {
    private constructor(
        private readonly server: http.Server,
        readonly target: URL,
        readonly port: number,
    ) {}

    static start(target: string, head: () => string = () => ''): Promise<NavProxy> {
        const origin = new URL(target);
        return new Promise((resolve, reject) => {
            const server = http.createServer((req, res) => {
                // A page the frame is loading, as opposed to a stylesheet or image on it.
                const isPage = ['iframe', 'document'].includes(String(req.headers['sec-fetch-dest']));
                const failed = (status: number, message: string) => {
                    if (res.headersSent) {
                        res.destroy();
                    } else if (isPage) {
                        // ark answers failures with an empty page that reports nothing: show one that does.
                        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
                        res.end(errorPage(message, head()) + NAV_SCRIPT);
                    } else {
                        res.writeHead(status).end();
                    }
                };
                const upstream = http.request(
                    { host: origin.hostname, port: origin.port, path: req.url, method: req.method, headers: { ...req.headers, host: origin.host } },
                    (up) => {
                        // An upstream that dies mid-body would leave the frame waiting forever.
                        up.on('close', () => {
                            if (!up.complete) {
                                res.destroy();
                            }
                        });
                        const status = up.statusCode ?? 502;
                        const isHtml = /text\/html/i.test(String(up.headers['content-type'] ?? ''));
                        if (!isHtml && status >= 400 && isPage) {
                            up.resume();
                            failed(status, `The help server answered ${status}.`);
                            return;
                        }
                        if (!isHtml) {
                            res.writeHead(status, up.headers);
                            up.pipe(res);
                            return;
                        }
                        const chunks: Buffer[] = [];
                        up.on('data', (c: Buffer) => chunks.push(c));
                        up.on('end', () => {
                            const headers = { ...up.headers };
                            delete headers['content-length'];
                            delete headers['content-encoding'];
                            res.writeHead(up.statusCode ?? 200, headers);
                            res.end(injectHead(Buffer.concat(chunks).toString('utf8'), head()) + NAV_SCRIPT);
                        });
                    },
                );
                upstream.on('error', () => failed(502, "Couldn't reach the help server."));
                res.on('close', () => upstream.destroy());
                req.pipe(upstream);
            });
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () =>
                resolve(new NavProxy(server, origin, (server.address() as { port: number }).port)),
            );
        });
    }

    /** The target server's own address for a URL the relay (or its external form) serves. */
    unmap(url: string): string {
        const u = new URL(url);
        return `${this.target.origin}${u.pathname}${u.search}${u.hash}`;
    }

    /** The relay's address for a URL on the target server. */
    map(url: string): string {
        const u = new URL(url);
        return `http://127.0.0.1:${this.port}${u.pathname}${u.search}${u.hash}`;
    }

    dispose(): void {
        this.server.close();
    }
}
