import * as crypto from 'crypto';
import * as net from 'net';
import * as vscode from 'vscode';
import type { CompletionItem } from 'vscode-languageclient/node';
import { ProtocolProblem, protocolProblem } from './compat';
import { listenLoopback } from './loopback';
import type { PlotImage } from './plots';

/** A message on the console channel (JSON lines over loopback TCP). */
export type IdeMessage = { type: string; [key: string]: unknown };

/** How the console reports a request that failed. */
type ReplyError = { message?: string } | null;

/**
 * What the console sends. Its fields are as the console writes them, not
 * checked: a console of another version may leave some out.
 */
export type ConsoleMessage =
    | { type: 'dap_port'; port: number }
    | { type: 'debug'; state: string; origin?: string }
    | { type: 'complete' | 'signature'; id: number; text: string; offset: number }
    | { type: 'resolve'; id: number; item: CompletionItem }
    | { type: 'plot_open' | 'plot_update'; comm_id: string; pre_render?: PlotImage }
    | { type: 'plot_close'; comm_id: string }
    | { type: 'show_html_file'; params: { path: string; title: string; destination: string } }
    | { type: 'show_url'; params: { url: string } }
    | { type: 'show_help'; params: { content: string; kind: string } }
    // Consoles before the `error` field just answer `found: false`.
    | { type: 'help_topic_reply'; id: number; found?: boolean; error?: ReplyError }
    | { type: 'comm_open'; comm_id: string; target?: string; data?: { title?: string } | null }
    | { type: 'comm_event'; comm_id: string; method: string }
    | { type: 'comm_closed' | 'comm_close'; comm_id: string }
    | { type: 'variables_event'; method: string; params: unknown }
    | { type: 'prompt_state'; params: { input_prompt: string; continuation_prompt: string } }
    | { type: 'comm_rpc_reply'; id: number; result?: unknown; error?: ReplyError }
    | { type: 'open_with_system'; params: { path: string } }
    | { type: 'plot_render_reply'; id: number; result: PlotImage | null; error?: ReplyError };

/** The console's answers to requests the extension sent (`Session.request`). */
export type ReplyMessage = Extract<ConsoleMessage, { id: number; type: `${string}_reply` }>;

type QueuedMessage = { message: IdeMessage; deadline?: number };

/** What `IdeChannel.send` returns. */
export interface SentMessage {
    /** Takes the message back if it is still queued; true if it was (it will never be sent). */
    withdraw(): boolean;
}

/** A connection that hasn't sent a valid `hello` by then is dropped. */
const HELLO_TIMEOUT_MS = 10_000;
/** Longest `hello` line accepted; anything longer is not the console. */
const HELLO_MAX_CHARS = 4096;

/**
 * Server end of the channel to the terminal console (`better --ide <port>`).
 *
 * Any local user can connect to a loopback port, so the console proves itself
 * with a token it gets in `BETTER_IDE_TOKEN`: its first line must be
 * `{"type":"hello","token":"…","protocol":N}`. Other connections are closed
 * without ever becoming the console. A console with the right token but
 * another protocol (`compat.ts`) is told why with `incompatible`, closed, and
 * reported through `onIncompatible`.
 *
 * Messages sent while no console is connected are queued and delivered when
 * one connects, so Run Selection works while the console is still starting.
 * A request sent with a deadline carries what is left of it as `timeout_ms`,
 * counted when it is written; the console drops it, unrun, once that is up.
 * One still queued can be withdrawn, and one queued past its deadline is
 * never written: a request the extension gave up on must not run later.
 */
export class IdeChannel implements vscode.Disposable {
    private socket: net.Socket | undefined;
    private readonly outbox: QueuedMessage[] = [];
    private readonly messages = new vscode.EventEmitter<ConsoleMessage>();
    readonly onMessage = this.messages.event;
    private readonly incompatible = new vscode.EventEmitter<ProtocolProblem>();
    /** A console with the right token but another protocol. */
    readonly onIncompatible = this.incompatible.event;
    /** Pass to the console as `BETTER_IDE_TOKEN`, never on its command line. */
    readonly token = crypto.randomBytes(16).toString('hex');

    private constructor(
        private readonly server: net.Server,
        /** Pass to the console as `--ide <port>`. */
        readonly port: number,
    ) {}

    static async listen(): Promise<IdeChannel> {
        const server = net.createServer();
        const channel = new IdeChannel(server, await listenLoopback(server));
        server.on('connection', (socket) => channel.handshake(socket));
        return channel;
    }

    /** Waits for the connection's `hello`; only a matching token makes it the console. */
    private handshake(socket: net.Socket): void {
        socket.setNoDelay(true);
        socket.setEncoding('utf8');
        socket.on('error', () => socket.destroy());
        const timer = setTimeout(() => socket.destroy(), HELLO_TIMEOUT_MS);
        socket.once('close', () => clearTimeout(timer));
        let pending = '';
        const onData = (chunk: string) => {
            pending += chunk;
            const newline = pending.indexOf('\n');
            if (newline < 0) {
                if (pending.length > HELLO_MAX_CHARS) {
                    socket.destroy();
                }
                return;
            }
            socket.off('data', onData);
            clearTimeout(timer);
            const hello = this.validHello(pending.slice(0, newline));
            if (!hello) {
                socket.destroy();
                return;
            }
            const problem = protocolProblem(hello.protocol);
            if (problem) {
                // Authenticated, so it's our console: tell it why (this message
                // never changes, so every console understands it), then let go.
                socket.end(JSON.stringify({ type: 'incompatible', message: problem.message }) + '\n');
                this.incompatible.fire(problem);
                return;
            }
            this.attach(socket, pending.slice(newline + 1));
        };
        socket.on('data', onData);
    }

    /** The `hello` on `line` if its token matches, else `undefined`. */
    private validHello(line: string): { protocol?: unknown } | undefined {
        let msg: { type?: unknown; token?: unknown; protocol?: unknown } | null;
        try {
            msg = JSON.parse(line);
        } catch {
            return undefined;
        }
        const token = msg?.token;
        if (msg?.type !== 'hello' || typeof token !== 'string') {
            return undefined;
        }
        const given = Buffer.from(token, 'utf8');
        const expected = Buffer.from(this.token, 'utf8');
        return given.length === expected.length && crypto.timingSafeEqual(given, expected) ? msg : undefined;
    }

    /** Makes an authenticated socket the console. `pending` is what followed its `hello`. */
    private attach(socket: net.Socket, pending: string): void {
        // One console at a time; a reopened console replaces the old one.
        this.socket?.destroy();
        this.socket = socket;
        const onData = (chunk: string) => {
            pending += chunk;
            let newline: number;
            while ((newline = pending.indexOf('\n')) >= 0) {
                const line = pending.slice(0, newline).trim();
                pending = pending.slice(newline + 1);
                if (line) {
                    try {
                        this.messages.fire(JSON.parse(line));
                    } catch {
                        // Ignore malformed lines.
                    }
                }
            }
        };
        socket.on('data', onData);
        socket.on('close', () => {
            if (this.socket === socket) {
                this.socket = undefined;
            }
        });
        onData('');
        for (const queued of this.outbox.splice(0)) {
            this.write(socket, queued);
        }
    }

    /**
     * Drops the console's connection. For a console that was closed: its
     * socket stays open until the console process is gone, and a message
     * written then is lost. After this, messages wait for the next console.
     */
    detachConsole(): void {
        this.socket?.destroy();
        this.socket = undefined;
    }

    /**
     * Sends `message` now, or when a console connects. With a `deadline`
     * (`Date.now()` milliseconds), the console gets the time left as
     * `timeout_ms`, and the message is dropped if that is up before it can be
     * written. The result withdraws it while it is still queued here.
     */
    send(message: IdeMessage, deadline?: number): SentMessage {
        const queued: QueuedMessage = { message, deadline };
        if (this.socket) {
            this.write(this.socket, queued);
            return { withdraw: () => false };
        }
        this.outbox.push(queued);
        return {
            withdraw: () => {
                const i = this.outbox.indexOf(queued);
                if (i >= 0) {
                    this.outbox.splice(i, 1);
                }
                return i >= 0;
            },
        };
    }

    private write(socket: net.Socket, { message, deadline }: QueuedMessage): void {
        if (deadline !== undefined) {
            const left = deadline - Date.now();
            if (left <= 0) {
                return;
            }
            message = { ...message, timeout_ms: left };
        }
        socket.write(JSON.stringify(message) + '\n');
    }

    dispose(): void {
        this.socket?.destroy();
        this.server.close();
        this.messages.dispose();
        this.incompatible.dispose();
    }
}
