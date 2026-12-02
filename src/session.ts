import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    CompletionItem,
    CompletionRequest,
    CompletionResolveRequest,
    DidChangeTextDocumentNotification,
    DidOpenTextDocumentNotification,
    LanguageClient,
    LanguageClientOptions,
    Position as LspPosition,
    Range as LspRange,
    RequestType,
    ServerOptions,
    SignatureHelpRequest,
    State,
    VersionedTextDocumentIdentifier,
} from 'vscode-languageclient/node';
import { executableName, existingFile, findInstalled, findOnPath } from './binary';
import { failureReasonIn } from './arkLog';
import { ConsoleNeeded, SettingProblem, checkConsoleVersion } from './compat';
import { ConsoleSettingValues, consoleArgs, kernelArgs, userConsoleSettings } from './consoleSettings';
import { ConsoleMessage, IdeChannel, IdeMessage, ReplyMessage } from './ide';
import { listenLoopback } from './loopback';
import { offerInstall } from './install';
import { DataExplorers } from './dataExplorer';
import { HelpPanel } from './help';
import { externalUrl, HtmlServer, isLocalUrl } from './htmlServer';
import { PlotImage, PlotsPanel } from './plots';
import { RSelection, detectRVersion, rEnvironment, resolveRVersion } from './rig';
import { ViewerPanel } from './viewer';

const CONSOLE_NAME = 'R';

/** Just the R-related variables of an environment (`R_HOME` and PATH, whatever its case: `Path` on Windows). */
function rVariables(env: NodeJS.ProcessEnv | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(env ?? {})) {
        if (v !== undefined && (k === 'R_HOME' || k.toLowerCase() === 'path')) {
            out[k] = v;
        }
    }
    return out;
}

/**
 * `count` distinct free ports. All the listeners are open at once and closed
 * together, so no two of them can be the same port (as jupyter_client does).
 */
export async function freePorts(count: number): Promise<number[]> {
    const servers: net.Server[] = [];
    try {
        const ports: number[] = [];
        for (let i = 0; i < count; i++) {
            const server = net.createServer();
            server.unref();
            servers.push(server);
            ports.push(await listenLoopback(server));
        }
        return ports;
    } finally {
        await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
    }
}

/** Whether a kernel exit is a normal one (`q()`, end of input): code 0, not a signal. */
export function endedCleanly(code: number | null, signal: NodeJS.Signals | null): boolean {
    return code === 0 && signal === null;
}

/**
 * `betteR.consolePath`, then PATH, then the install scripts' directory (not on
 * VS Code's PATH right after installing), then a development build in a
 * sibling checkout.
 */
function resolveConsole(devPath: string): string {
    const configured = vscode.workspace.getConfiguration('betteR').get<string>('consolePath');
    if (configured) {
        const file = existingFile(configured);
        if (!file) {
            throw new SettingProblem(`betteR.consolePath points to ${configured}, which doesn't exist.`, 'consolePath');
        }
        return file;
    }
    const found = findOnPath('better') ?? findInstalled('better') ?? existingFile(devPath);
    if (!found) {
        throw new ConsoleNeeded(
            "The betteR console (`better`) isn't installed, or isn't on PATH. Install it, or set betteR.consolePath.",
            'install',
        );
    }
    return found;
}

/**
 * The directory R, its language server and the console all start in: the first
 * workspace folder on the local (or remote-host) file system, else `home`. A
 * virtual folder (`vscode-vfs:`, ...) has no path to run a process in. With
 * several folders open, the first `file:` one wins.
 */
export function sessionCwd(folders: readonly { uri: { scheme: string; fsPath: string } }[] | undefined, home = os.homedir()): string {
    return folders?.find((f) => f.uri.scheme === 'file')?.uri.fsPath ?? home;
}

/** The console terminals of every session, including restarted ones. */
const consoleTerminals = new WeakSet<vscode.Terminal>();

/**
 * Keeps the `betteR.consoleFocused` context key, which scopes the console's
 * newline keybindings (package.json) to its terminal, up to date. VS Code's
 * terminal can't always pass Shift+Enter or Option+Enter through as keys of
 * their own, so the extension binds the key `betteR.console.editing.newline`
 * picks to the Alt+Enter sequence (ESC CR), which the console started with
 * `--ide` takes as a newline, and the other newline keys to Enter.
 */
export function trackConsoleFocus(): vscode.Disposable {
    const update = (t: vscode.Terminal | undefined) =>
        void vscode.commands.executeCommand(
            'setContext',
            'betteR.consoleFocused',
            t !== undefined && consoleTerminals.has(t),
        );
    update(vscode.window.activeTerminal);
    return vscode.window.onDidChangeActiveTerminal(update);
}

/** A position in a document at a given version (the params of ark's Positron requests). */
type VersionedPositionParams = { textDocument: VersionedTextDocumentIdentifier; position: LspPosition };

/** ark's own LSP requests (Positron's), on top of the standard ones. */
const HelpTopicRequest = new RequestType<VersionedPositionParams, { topic: string } | null, void>('positron/textDocument/helpTopic');
const StatementRangeRequest = new RequestType<VersionedPositionParams, { kind: string; range?: LspRange } | null, void>(
    'positron/textDocument/statementRange',
);
const VirtualDocumentRequest = new RequestType<{ path: string }, string, void>('ark/internal/virtualDocument');

/** Console input is mirrored into this LSP document for completion. */
const CONSOLE_DOC_URI = 'untitled:better-console';

/** Location of `range` in `doc` with columns as UTF-8 byte offsets, as ark expects. */
function codeLocation(doc: vscode.TextDocument, range: vscode.Range) {
    const bytes = (pos: vscode.Position) =>
        Buffer.byteLength(doc.lineAt(pos.line).text.slice(0, pos.character), 'utf8');
    return {
        uri: doc.uri.toString(),
        range: {
            start: { line: range.start.line, character: bytes(range.start) },
            end: { line: range.end.line, character: bytes(range.end) },
        },
    };
}

function hasRBreakpoints(): boolean {
    return vscode.debug.breakpoints.some(
        (b) => b.enabled && b instanceof vscode.SourceBreakpoint && /\.r$/i.test(b.location.uri.fsPath),
    );
}

/**
 * R code that opens and closes the SVG device ark renders with (svglite if ark
 * uses it, else `grDevices::svg()`) and returns "" if it works, or why not.
 *
 * Without Cairo (CRAN's macOS R without XQuartz) `svg()` only warns and opens
 * no device. ark doesn't check for that: it replays the plot onto its own
 * device and closes it, which breaks later plots. So SVG renders are checked
 * first. Writes only a temp file.
 */
const SVG_DEVICE_PROBE = `local({
    open_svg <- tryCatch(
        get("device_svg", envir = environment(get(".ps.graphics.render_plot_from_recording")), inherits = FALSE),
        error = function(e) function(filename, width, height) grDevices::svg(filename, width, height)
    )
    old <- grDevices::dev.cur()
    file <- tempfile(fileext = ".svg")
    on.exit(unlink(file))
    problem <- ""
    withCallingHandlers(
        tryCatch(open_svg(file, 1, 1), error = function(e) problem <<- conditionMessage(e)),
        warning = function(w) {
            problem <<- conditionMessage(w)
            invokeRestart("muffleWarning")
        }
    )
    if (grDevices::dev.cur() == old) {
        if (nzchar(problem)) problem else "the SVG device did not open"
    } else {
        utils::capture.output({
            grDevices::dev.off()
            if (old > 1) grDevices::dev.set(old)
        })
        ""
    }
})`;

/** How much of the kernel's stderr is kept to explain an early exit. */
const STDERR_TAIL_CHARS = 4000;

/**
 * How long a request sent to the console is waited for after its deadline:
 * the console answers one it dropped at the deadline, and that answer has to
 * get here. Only an older console (which ignores deadlines) or a request
 * already handed to R before its deadline takes longer.
 */
const REQUEST_GRACE_MS = 3_000;

/**
 * A request that failed because R was busy: the console dropped it at its
 * deadline, or never answered in time. It may succeed once R is idle.
 */
export class RBusyError extends Error {
    override name = 'RBusyError';
}

/** A request sent to the console, waiting for its reply. */
type Pending = { replyType: ReplyMessage['type']; settle: (reply: ReplyMessage) => void; reject: (e: Error) => void };

/**
 * One ark kernel shared by every view: the extension owns the process and its
 * connection file; the editor's language client and the terminal console both
 * attach to it. The console holds ark's debugger comm and reports to us over
 * the IDE channel; VS Code's debugger attaches to ark's DAP through a bridge.
 */
export class Session implements vscode.Disposable {
    terminal: vscode.Terminal | undefined;
    /** R is stopped at a browser prompt. */
    paused = false;
    dapPort: number | undefined;
    debugSession: vscode.DebugSession | undefined;
    private startingDebug = false;
    private detachTimer: NodeJS.Timeout | undefined;
    /** The current stop came from input typed in the console. */
    private keepConsoleFocus = false;
    readonly plots: PlotsPanel;
    readonly viewer = new ViewerPanel();
    readonly help = new HelpPanel();
    readonly dataExplorers: DataExplorers;
    private nextRequestId = 1;
    /** Requests sent to the console, by id, until they are answered, time out or the session ends. */
    private readonly pending = new Map<number, Pending>();
    private readonly killOnHostExit = () => {
        if (this.isRunning) {
            this.kernel.kill('SIGKILL');
        }
    };
    private readonly variablesEvents = new vscode.EventEmitter<{ method: string; params: unknown }>();
    /** ark's variables comm: `refresh` (full list) or `update` (diff) after each execution. */
    readonly onVariablesEvent = this.variablesEvents.event;
    private readonly promptStates = new vscode.EventEmitter<{ input_prompt: string; continuation_prompt: string }>();
    /** R returned to a prompt (sent after every execution). */
    readonly onPromptState = this.promptStates.event;
    private consoleDocVersion = 0;
    private disposed = false;
    /** The end of what the kernel wrote to stderr. */
    stderrTail: () => string = () => '';
    private readonly disposables: vscode.Disposable[] = [];

    /** The R version running, e.g. `4.4.1`, once known; resolves `undefined` if it can't be told. */
    readonly rVersion: Promise<string | undefined>;

    private constructor(
        readonly kernel: cp.ChildProcess,
        readonly connectionFile: string,
        readonly logFile: string,
        private readonly dir: string,
        readonly consolePath: string,
        readonly cwd: string,
        readonly client: LanguageClient,
        readonly ide: IdeChannel,
        readonly htmlServer: HtmlServer,
        private readonly output: vscode.LogOutputChannel,
        /** The R chosen with `betteR.rVersion`; `undefined` when R comes from `R_HOME` or PATH. */
        readonly selection?: RSelection,
        /** The `betteR.console.*` values this session started with (its R home included). */
        startSettings: ConsoleSettingValues = {},
        /** The environment of the kernel, which the console gets too. */
        private readonly rEnv?: NodeJS.ProcessEnv,
    ) {
        this.rVersion = selection?.version ? Promise.resolve(selection.version) : detectRVersion(selection?.rHome ?? (typeof startSettings['startup.r_home'] === 'string' ? startSettings['startup.r_home'] : undefined));
        // Backstop for an extension host that exits without deactivating us:
        // never leave an orphaned R process behind.
        process.on('exit', this.killOnHostExit);
        this.plots = new PlotsPanel({
            renderPlot: (commId, size, pixelRatio, format) => this.renderPlot(commId, size, pixelRatio, format),
            setPlotSize: (size, pixelRatio) => ide.send({ type: 'plot_settings', size, pixel_ratio: pixelRatio }),
            closePlot: (commId) => ide.send({ type: 'plot_close', comm_id: commId }),
        });
        this.dataExplorers = new DataExplorers({
            rpc: (commId, method, params) => this.commRpc({ id: commId }, method, params, 60_000),
            close: (commId) => ide.send({ type: 'comm_close', comm_id: commId }),
        });
        this.disposables.push(
            ide,
            htmlServer,
            this.plots,
            this.viewer,
            this.help,
            this.dataExplorers,
            this.variablesEvents,
            this.promptStates,
            ide.onMessage((msg) => this.onIdeMessage(msg)),
            // A (re)started server has never seen the console document: open it again.
            client.onDidChangeState((e) => {
                if (e.newState === State.Running) {
                    this.consoleDocVersion = 0;
                }
            }),
            ide.onIncompatible((problem) => {
                output.error(problem.message);
                if (problem.update === 'console') {
                    // The running console (`better.exe`) can't be replaced on Windows: stop R first.
                    void offerInstall(problem.message, 'update', undefined, () => this.dispose());
                } else {
                    void vscode.window.showErrorMessage(`betteR: ${problem.message}`);
                }
            }),
            vscode.window.onDidCloseTerminal((t) => {
                if (t === this.terminal) {
                    this.terminal = undefined;
                }
            }),
            vscode.debug.onDidStartDebugSession((s) => {
                if (s.type === 'ark') {
                    this.debugSession = s;
                }
            }),
            vscode.debug.onDidTerminateDebugSession((s) => {
                if (s === this.debugSession) {
                    this.debugSession = undefined;
                }
            }),
            vscode.debug.onDidChangeBreakpoints(() => this.syncDebugSession()),
            vscode.debug.onDidChangeActiveStackItem((item) => {
                if (item && this.keepConsoleFocus) {
                    this.keepConsoleFocus = false;
                    this.returnFocusToConsole();
                }
            }),
        );
    }

    static async start(
        context: vscode.ExtensionContext,
        output: vscode.LogOutputChannel,
        onUnexpectedExit: (session: Session, code: number | null, signal: NodeJS.Signals | null) => void,
    ): Promise<Session> {
        // `better` is the console and, in `--kernel` mode, the R kernel (ark is
        // built in). Dev layout: the betteR repo next to this one.
        const consolePath = resolveConsole(
            path.join(path.resolve(context.extensionPath, '..'), 'betteR', 'target', 'debug', executableName('better')),
        );
        // Optional: a separate ark build instead of the built-in kernel.
        const arkOverride = vscode.workspace.getConfiguration('betteR').get<string>('arkPath');
        if (arkOverride && !existingFile(arkOverride)) {
            throw new SettingProblem(`betteR.arkPath points to ${arkOverride}, which doesn't exist.`, 'arkPath');
        }
        const [kernelCommand, modeArgs] = arkOverride ? [arkOverride, []] : [consolePath, ['--kernel']];
        // Installed separately, so it may be from an older release.
        await checkConsoleVersion(consolePath, (line) => output.info(line));

        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'better-vscode-'));
        // What a failed start has to undo, until a Session owns it.
        let ide: IdeChannel | undefined;
        let htmlServer: HtmlServer | undefined;
        let session: Session | undefined;
        try {
            const connectionFile = path.join(dir, 'kernel.json');
            const logFile = path.join(dir, 'ark.log');
            const [shell_port, iopub_port, stdin_port, control_port, hb_port] = await freePorts(5);
            const info = {
                shell_port,
                iopub_port,
                stdin_port,
                control_port,
                hb_port,
                ip: '127.0.0.1',
                key: crypto.randomBytes(16).toString('hex'),
                transport: 'tcp',
                signature_scheme: 'hmac-sha256',
                kernel_name: 'ark',
            };
            // The connection file holds the HMAC key: owner-only.
            fs.writeFileSync(connectionFile, JSON.stringify(info, null, 2), { mode: 0o600 });
            ide = await IdeChannel.listen();
            htmlServer = await HtmlServer.start();

            const cwd = sessionCwd(vscode.workspace.workspaceFolders);
            // The R chosen with `betteR.rVersion` (a rig name or a path), if any. It
            // takes over `startup.r_home`: the one setting that says which R to run.
            const selection = await resolveRVersion(vscode.workspace.getConfiguration('betteR').get<string>('rVersion') ?? '');
            const settings = userConsoleSettings();
            if (selection) {
                settings['startup.r_home'] = selection.rHome;
            }
            const env = selection ? rEnvironment(selection.rHome) : undefined;
            // The kernel's half of the `betteR.console.*` settings (startup.r_home).
            const kernelSettings = kernelArgs(settings, Boolean(arkOverride));
            if (selection) {
                output.info(`R: ${selection.name ?? selection.rHome}${selection.version ? ` (${selection.version})` : ''}, R_HOME=${selection.rHome}`);
            }
            output.info(`Starting R kernel: ${[kernelCommand, ...modeArgs, ...kernelSettings].join(' ')}`);
            output.info(`Connection file: ${connectionFile}`);
            const kernel = cp.spawn(
                kernelCommand,
                // `--set` last: `--kernel` has to come first, and the tests find
                // kernels by `--kernel --connection_file` (runTest.ts). The
                // underscore spelling is ark's, which a separate ark build
                // (`betteR.arkPath`) only understands.
                [
                    ...modeArgs,
                    '--connection_file',
                    connectionFile,
                    '--session-mode',
                    'console',
                    '--log',
                    logFile,
                    ...kernelSettings,
                ],
                { cwd, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, ...(env && { env }) },
            );

            let stderrTail = '';
            // What the kernel prints to stderr (a loader error, a startup panic)
            // never reaches its log when ark's logger hasn't started.
            kernel.stderr?.setEncoding('utf8');
            kernel.stderr?.on('data', (chunk: string) => {
                for (const line of chunk.split(/\r?\n/).filter((l) => l.trim())) {
                    output.warn(`ark stderr: ${line}`);
                }
                stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
            });

            // `windowsHide` isn't in ExecutableOptions' type, but the client passes these options on to child_process.spawn.
            const serverExecOptions = { cwd, windowsHide: true, ...(env && { env }) };
            const serverOptions: ServerOptions = {
                command: consolePath,
                args: ['--lsp-stdio', '--connection-file', connectionFile],
                options: serverExecOptions,
            };
            const clientOptions: LanguageClientOptions = {
                documentSelector: [
                    { scheme: 'file', language: 'r' },
                    { scheme: 'untitled', language: 'r' },
                ],
                outputChannel: output,
                middleware: {
                    // Half-typed console input isn't worth a Problems entry.
                    handleDiagnostics: (uri, diagnostics, next) =>
                        next(uri, uri.toString() === CONSOLE_DOC_URI ? [] : diagnostics),
                },
            };
            const client = new LanguageClient('betteR', 'betteR (ark)', serverOptions, clientOptions);
            session = new Session(kernel, connectionFile, logFile, dir, consolePath, cwd, client, ide, htmlServer, output, selection, settings, env);
            session.stderrTail = () => stderrTail;
            const started = session;

            kernel.on('exit', (code, signal) => {
                const message = `ark exited (code ${code}, signal ${signal})`;
                if (endedCleanly(code, signal)) {
                    output.info(message);
                } else {
                    output.warn(message);
                }
                if (!started.disposed) {
                    onUnexpectedExit(started, code, signal);
                }
            });
            // A kernel that can't be run (missing, not executable, a
            // directory) emits `error`, not `exit`.
            await new Promise<void>((resolve, reject) => {
                kernel.once('spawn', resolve);
                kernel.once('error', (err) => reject(new Error(`Couldn't start the R kernel ${kernelCommand}: ${err.message}`)));
            });
            kernel.on('error', (err) => output.error(`ark: ${err.message}`));

            await client.start();
            output.info('Language client connected to ark.');
            return session;
        } catch (err) {
            if (session) {
                await session.dispose();
            } else {
                ide?.dispose();
                htmlServer?.dispose();
                fs.rmSync(dir, { recursive: true, force: true });
            }
            throw err;
        }
    }

    /** Why the kernel stopped, from its log, if it says. */
    exitReason(): string | undefined {
        if (this.kernel.exitCode === 0 && this.kernel.signalCode === null) {
            // A normal quit: whatever ERROR the log holds isn't why R ended.
            return undefined;
        }
        // Without a log entry (ark died before its logger started), the last
        // thing it said on stderr is the best hint.
        return failureReasonIn(this.logFile) ?? this.stderrTail().split(/\r?\n/).filter((l) => l.trim()).pop()?.trim();
    }

    get isRunning(): boolean {
        // A kernel that failed to spawn has no pid and never exits.
        return this.kernel.pid !== undefined && this.kernel.exitCode === null && this.kernel.signalCode === null;
    }

    /** Writes a failed background task to the betteR channel, not the extension host's unhandled rejections. */
    private logFailure(what: string, task: Promise<unknown>): void {
        task.catch((err) => this.output.error(`${what} failed: ${(err as Error)?.message ?? err}`));
    }

    private onIdeMessage(msg: ConsoleMessage): void {
        switch (msg.type) {
            case 'dap_port':
                this.dapPort = msg.port;
                this.syncDebugSession();
                break;
            case 'debug':
                this.paused = msg.state === 'start';
                this.keepConsoleFocus = this.paused && msg.origin === 'console';
                this.syncDebugSession();
                break;
            case 'complete':
                void this.completeForConsole(msg.id, msg.text, msg.offset);
                break;
            case 'signature':
                void this.signatureForConsole(msg.id, msg.text, msg.offset);
                break;
            case 'resolve':
                void this.resolveForConsole(msg.id, msg.item);
                break;
            case 'plot_open':
                this.plots.onOpen(msg.comm_id, msg.pre_render);
                break;
            case 'plot_update':
                this.plots.onUpdate(msg.comm_id, msg.pre_render);
                break;
            case 'plot_close':
                this.plots.onClose(msg.comm_id);
                break;
            case 'show_html_file':
                this.logFailure('Showing HTML', this.showHtmlFile(msg.params));
                break;
            case 'show_url':
                this.logFailure('Showing URL', this.showUrl(msg.params.url));
                break;
            case 'show_help':
                if (msg.params.kind === 'url') {
                    this.logFailure('Showing help', this.help.show(msg.params.content));
                }
                break;
            case 'help_topic_reply':
            case 'comm_rpc_reply':
            case 'plot_render_reply': {
                const pending = this.pending.get(msg.id);
                if (pending?.replyType === msg.type) {
                    pending.settle(msg);
                }
                break;
            }
            // Only data explorers are forwarded; protocol-1 consoles still name
            // the target, a later console may leave it out.
            case 'comm_open':
                if (msg.target === undefined || msg.target === 'positron.dataExplorer') {
                    this.dataExplorers.open(msg.comm_id, msg.data?.title || 'Data');
                }
                break;
            case 'comm_event':
                this.dataExplorers.onEvent(msg.comm_id, msg.method);
                break;
            // Protocol-1 consoles send `comm_closed`; `comm_close` (the verb the
            // extension uses, and plots use both ways) is accepted for a later one.
            case 'comm_closed':
            case 'comm_close':
                this.dataExplorers.onClosed(msg.comm_id);
                break;
            case 'variables_event':
                this.variablesEvents.fire({ method: msg.method, params: msg.params });
                break;
            case 'prompt_state':
                this.promptStates.fire(msg.params);
                break;
            case 'open_with_system': {
                // In a remote window the path is on the remote host: `openExternal`
                // would hand it to the local OS, where it doesn't exist.
                const uri = vscode.Uri.file(msg.params.path);
                void (vscode.env.remoteName ? vscode.commands.executeCommand('vscode.open', uri) : vscode.env.openExternal(uri));
                break;
            }
        }
    }

    /**
     * An HTML file from R: an htmlwidget (plotly, leaflet, DT, ...) or `viewer`
     * output. Plot-like widgets join the plot history; the rest go to the Viewer.
     */
    private async showHtmlFile(params: { path: string; title: string; destination: string }): Promise<void> {
        const local = this.htmlServer.register(params.path);
        const url = await externalUrl(local);
        if (params.destination === 'plot') {
            this.plots.onHtml(url, params.title, () => this.htmlServer.unregister(local));
        } else {
            this.viewer.show(url, params.title);
        }
    }

    /** A URL from R (`browseURL()`, Shiny): local apps in the Viewer, the rest in the browser. */
    private async showUrl(url: string): Promise<void> {
        if (isLocalUrl(url)) {
            const external = await externalUrl(url);
            this.viewer.show(external, new URL(url).host);
        } else {
            await vscode.env.openExternal(vscode.Uri.parse(url));
        }
    }

    /**
     * Help for the symbol at `position` (F1), like RStudio: ark's LSP picks the
     * topic (e.g. `dplyr::filter`), ark's help shows it. Returns the topic, or
     * undefined if there's no help for it.
     */
    async helpAt(doc: vscode.TextDocument, position: vscode.Position): Promise<string | undefined> {
        const result = await this.client.sendRequest(HelpTopicRequest, {
            textDocument: { uri: doc.uri.toString(), version: doc.version },
            position: { line: position.line, character: position.character },
        });
        const topic = result?.topic;
        if (!topic) {
            return undefined;
        }
        const found = await this.request(
            { type: 'help_topic', topic },
            'help_topic_reply',
            10_000,
            () => new Error(),
            (reply) => {
                if (reply.error) {
                    this.output.warn(`Help lookup failed: ${reply.error.message ?? 'unknown error'}`);
                }
                return reply.found === true;
            },
        ).catch(() => false);
        return found ? topic : undefined;
    }

    /** Asks ark (via the console) to render a plot at a given size and format. */
    async renderPlot(
        commId: string,
        size: { width: number; height: number },
        pixelRatio: number,
        format: 'png' | 'svg',
    ): Promise<PlotImage> {
        if (format === 'svg') {
            const problem = await this.evaluate<string>(SVG_DEVICE_PROBE);
            if (problem) {
                throw new Error(
                    process.platform === 'darwin'
                        ? `SVG export needs XQuartz on macOS: R's svg() device can't start without it (${problem}). ` +
                              'Save as PNG instead, or install XQuartz from https://www.xquartz.org and restart R.'
                        : `R can't make SVG files here (${problem}). Save as PNG instead.`,
                );
            }
        }
        const message = {
            type: 'plot_render',
            comm_id: commId,
            size: { width: size.width, height: size.height },
            pixel_ratio: pixelRatio,
            format,
        };
        return this.request(message, 'plot_render_reply', 15_000, () => new Error('Plot render timed out'), (reply) => {
            if (!reply.result?.data) {
                throw new Error(reply.error?.message ?? 'Plot render failed');
            }
            return reply.result;
        });
    }

    /**
     * Sends `message` as a request with a fresh `id`, and settles with
     * `result` of the console's `replyType` answer with that id (or with what
     * `result` throws), so that one reported as failed never runs later. It goes with a deadline
     * `timeoutMs` away, which the console honours (from 0.3.0; older ones
     * ignore it): it drops a request it couldn't hand to R in time, unrun, and
     * answers with an error saying so. At the deadline, a request still queued
     * here (no console attached) is withdrawn and fails with `timedOut(true)`.
     * One the console has is given `REQUEST_GRACE_MS` more for that answer;
     * after that it fails with `timedOut(false)`, as one that may still run.
     */
    private request<K extends ReplyMessage['type'], T>(
        message: IdeMessage,
        replyType: K,
        timeoutMs: number,
        timedOut: (neverSent: boolean) => Error,
        result: (reply: Extract<ReplyMessage, { type: K }>) => T,
    ): Promise<T> {
        const id = this.nextRequestId++;
        return new Promise<T>((resolve, reject) => {
            let timer: NodeJS.Timeout | undefined;
            const done = () => (clearTimeout(timer), this.pending.delete(id));
            this.pending.set(id, {
                replyType,
                settle: (reply) => {
                    done();
                    try {
                        resolve(result(reply as Extract<ReplyMessage, { type: K }>));
                    } catch (err) {
                        reject(err instanceof Error ? err : new Error(String(err)));
                    }
                },
                reject: (err) => (done(), reject(err)),
            });
            const sent = this.ide.send({ ...message, id }, Date.now() + timeoutMs);
            timer = setTimeout(() => {
                if (sent.withdraw()) {
                    this.pending.get(id)?.reject(timedOut(true));
                } else {
                    timer = setTimeout(() => this.pending.get(id)?.reject(timedOut(false)), REQUEST_GRACE_MS);
                }
            }, timeoutMs);
        });
    }

    /**
     * A JSON-RPC request on one of ark's comms held by the console: the
     * variables comm (`list`, `inspect`, `delete`, `clear`, `view`), the UI
     * comm (`evaluate_code`) or a data explorer (`{ id }`). Answered once R is idle.
     */
    commRpc<T = unknown>(
        comm: 'variables' | 'ui' | { id: string },
        method: string,
        params?: object,
        timeoutMs = 15_000,
    ): Promise<T> {
        const target = typeof comm === 'string' ? { comm } : { comm_id: comm.id };
        return this.request(
            { type: 'comm_rpc', ...target, method, params },
            'comm_rpc_reply',
            timeoutMs,
            (neverSent) =>
                neverSent
                    ? new Error(`The R console isn't open, so \`${method}\` was not run`)
                    : new RBusyError(`R did not answer \`${method}\` in time (busy?). It may still run when R is idle.`),
            (reply) => {
                if (reply.error) {
                    const message = reply.error.message ?? 'R request failed';
                    // The console's answer to a request it dropped at the deadline (plots.rs, `expired_reply`).
                    throw message.startsWith('R stayed busy') ? new RBusyError(message) : new Error(message);
                }
                return reply.result as T;
            },
        );
    }

    /** Evaluates R code silently in the global env (no console echo) and returns its value as JSON. */
    async evaluate<T = unknown>(code: string): Promise<T> {
        const reply = await this.commRpc<{ result: T }>('ui', 'evaluate_code', { code });
        return reply.result;
    }

    /**
     * VS Code's debugger is attached while R is paused or while R files have
     * breakpoints (ark needs a connected client to receive them), and detached
     * otherwise so the debug toolbar only shows when it means something.
     *
     * Detaching is debounced: every step briefly leaves the browser
     * (`stop_debug` then `start_debug`), and disconnecting mid-step would make
     * ark quit the browser.
     */
    syncDebugSession(): void {
        clearTimeout(this.detachTimer);
        const wanted = () => this.dapPort !== undefined && (this.paused || hasRBreakpoints());
        if (wanted() && !this.debugSession && !this.startingDebug) {
            this.startingDebug = true;
            void vscode.debug
                .startDebugging(
                    vscode.workspace.workspaceFolders?.find((f) => f.uri.fsPath === this.cwd),
                    // The R terminal is the debug console; keep VS Code's from replacing it.
                    { type: 'ark', request: 'attach', name: 'R', internalConsoleOptions: 'neverOpen' },
                    { suppressSaveBeforeStart: true },
                )
                .then(
                    () => (this.startingDebug = false),
                    () => (this.startingDebug = false),
                );
        } else if (!wanted() && this.debugSession) {
            this.detachTimer = setTimeout(() => {
                if (!wanted() && this.debugSession) {
                    void vscode.debug.stopDebugging(this.debugSession);
                }
            }, 750);
        }
    }

    /**
     * VS Code focuses the editor when it shows a stopped frame. That's right
     * for steps clicked in the toolbar, but when you're stepping by typing in
     * the console, focus should stay there. The frame is selected (line
     * highlighted) first, then the editor opens, so hand focus back once it has.
     */
    private returnFocusToConsole(): void {
        const done = () => {
            clearTimeout(fallback);
            listener.dispose();
            setTimeout(() => this.terminal?.show(false), 50);
        };
        const listener = vscode.window.onDidChangeTextEditorSelection(done);
        const fallback = setTimeout(done, 500);
    }

    /**
     * Console completion and signature help run through this (the kernel's
     * only) LSP client, against a document mirroring the console's input.
     * Returns the LSP position of byte `offset` in `text`.
     */
    private async syncConsoleDoc(text: string, offset: number): Promise<{ line: number; character: number }> {
        this.consoleDocVersion += 1;
        if (this.consoleDocVersion === 1) {
            try {
                await this.client.sendNotification(DidOpenTextDocumentNotification.type, {
                    textDocument: { uri: CONSOLE_DOC_URI, languageId: 'r', version: 1, text },
                });
            } catch (err) {
                // Not opened: the next call has to open it, not change it.
                this.consoleDocVersion = 0;
                throw err;
            }
        } else {
            await this.client.sendNotification(DidChangeTextDocumentNotification.type, {
                textDocument: { uri: CONSOLE_DOC_URI, version: this.consoleDocVersion },
                contentChanges: [{ text }],
            });
        }
        const before = Buffer.from(text, 'utf8').subarray(0, offset).toString('utf8');
        return { line: before.split('\n').length - 1, character: before.length - (before.lastIndexOf('\n') + 1) };
    }

    private async completeForConsole(id: number, text: string, offset: number): Promise<void> {
        let items: unknown = [];
        let error: string | undefined;
        try {
            const position = await this.syncConsoleDoc(text, offset);
            items = (await this.client.sendRequest(CompletionRequest.type, { textDocument: { uri: CONSOLE_DOC_URI }, position })) ?? [];
        } catch (err) {
            this.output.warn(`Console completion failed: ${String(err)}`);
            error = String(err);
        }
        // An `error` tells the console this wasn't an answer, so it won't cache it.
        this.ide.send({ type: 'complete_reply', id, items, ...(error !== undefined && { error }) });
    }

    /** Help for the completion the console has selected (`completionItem/resolve`), shown beside its menu. */
    private async resolveForConsole(id: number, item: CompletionItem): Promise<void> {
        let resolved = item;
        let error: string | undefined;
        try {
            resolved = (await this.client.sendRequest(CompletionResolveRequest.type, item)) ?? item;
        } catch (err) {
            this.output.warn(`Console completion help failed: ${String(err)}`);
            error = String(err);
        }
        this.ide.send({ type: 'resolve_reply', id, item: resolved, ...(error !== undefined && { error }) });
    }

    /** The signature of the call around the console's cursor, shown under its input. */
    private async signatureForConsole(id: number, text: string, offset: number): Promise<void> {
        let help: unknown = null;
        let error: string | undefined;
        try {
            const position = await this.syncConsoleDoc(text, offset);
            help = (await this.client.sendRequest(SignatureHelpRequest.type, { textDocument: { uri: CONSOLE_DOC_URI }, position })) ?? null;
        } catch (err) {
            this.output.warn(`Console signature help failed: ${String(err)}`);
            error = String(err);
        }
        this.ide.send({ type: 'signature_reply', id, help, ...(error !== undefined && { error }) });
    }

    /** Shows the console terminal, creating it (attached to this session) if needed. */
    openConsole(preserveFocus = false): vscode.Terminal {
        if (this.terminal?.exitStatus) {
            // The console process exited (a crash, a rejected setting); VS Code
            // keeps the dead terminal, and code sent to it would never run.
            this.terminal.dispose();
            this.terminal = undefined;
        }
        if (!this.terminal) {
            this.terminal = vscode.window.createTerminal({
                name: CONSOLE_NAME,
                shellPath: this.consolePath,
                shellArgs: [
                    '--connection-file',
                    this.connectionFile,
                    '--ide',
                    String(this.ide.port),
                    // Read now, so a console reopened after a settings change gets them.
                    ...consoleArgs({ ...userConsoleSettings(), ...(this.selection && { 'startup.r_home': this.selection.rHome }) }),
                ],
                // In the environment, not argv: other users can see process arguments.
                env: { ...rVariables(this.rEnv), BETTER_IDE_TOKEN: this.ide.token },
                cwd: this.cwd,
                iconPath: new vscode.ThemeIcon('terminal'),
                // Its connection file, port and token are good for this session only.
                isTransient: true,
            });
            consoleTerminals.add(this.terminal);
        }
        this.terminal.show(preserveFocus);
        return this.terminal;
    }

    /**
     * Runs code in the console as if typed there. With a `location`, R gets
     * srcrefs into that file, so the debugger shows the real file and
     * breakpoints set in it apply.
     */
    execute(code: string, location?: ReturnType<typeof codeLocation>): void {
        this.openConsole(true);
        this.ide.send({ type: 'execute', code, location });
    }

    /** RStudio-style Cmd+Enter: the selection, or the whole statement at the cursor. */
    async runSelection(editor: vscode.TextEditor): Promise<void> {
        const { document, selection } = editor;
        const range = selection.isEmpty
            ? ((await this.statementRange(document, selection.active)) ?? document.lineAt(selection.active.line).range)
            : new vscode.Range(selection.start, selection.end);
        const code = document.getText(range);
        if (code.trim()) {
            this.execute(code, document.uri.scheme === 'file' ? codeLocation(document, range) : undefined);
        }
        if (selection.isEmpty && range.end.line + 1 < document.lineCount) {
            const next = new vscode.Position(range.end.line + 1, 0);
            editor.selection = new vscode.Selection(next, next);
            editor.revealRange(new vscode.Range(next, next));
        }
    }

    private async statementRange(doc: vscode.TextDocument, position: vscode.Position): Promise<vscode.Range | undefined> {
        try {
            const result = await this.client.sendRequest(StatementRangeRequest, {
                textDocument: { uri: doc.uri.toString(), version: doc.version },
                position: { line: position.line, character: position.character },
            });
            if (result?.kind === 'success' && result.range) {
                return this.client.protocol2CodeConverter.asRange(result.range);
            }
        } catch {
            // Fall back to the current line.
        }
        return undefined;
    }

    /** Text of an `ark:` virtual document (e.g. a function defined at the console). */
    virtualDocument(uri: vscode.Uri): Promise<string> {
        return this.client.sendRequest(VirtualDocumentRequest, {
            path: uri.path.replace(/^\//, ''),
        });
    }

    /**
     * Asks ark to end the session (`better --shutdown`, a Jupyter
     * `shutdown_request`), so R quits as it would at `q()`: it runs `.Last`
     * and finalizers and removes its temp directory. Killing the process skips
     * all that, and on Windows `kill()` always kills, whatever the signal; on
     * macOS, R ignored SIGTERM altogether. Not awaited: `dispose` waits for the
     * kernel's exit instead, and kills it if it doesn't come.
     */
    private requestShutdown(): void {
        try {
            const helper = cp.spawn(this.consolePath, ['--shutdown', '--connection-file', this.connectionFile], {
                stdio: 'ignore',
                windowsHide: true,
            });
            helper.on('error', (err) => this.output.warn(`Shutdown request failed: ${err.message}`));
            helper.unref();
        } catch (err) {
            this.output.warn(`Shutdown request failed: ${(err as Error).message}`);
        }
    }

    /**
     * Replaces the console terminal with a new one, which reads the settings
     * again. R keeps running, so no variable is lost. Waits for the old one
     * to close first.
     */
    async reopenConsole(): Promise<void> {
        const old = this.terminal;
        if (old) {
            const closed = new Promise<void>((resolve) => {
                const sub = vscode.window.onDidCloseTerminal((t) => {
                    if (t === old) {
                        sub.dispose();
                        resolve();
                    }
                });
            });
            this.closeTerminal();
            await closed;
            // The old console's socket lingers until its process is gone; a
            // message sent to it (a Run Selection, an evaluate) would be lost.
            // Queue messages for the new console instead.
            this.ide.detachConsole();
        }
        if (!this.disposed) {
            this.openConsole();
        }
    }

    /** Closes the console terminal; a crashed session leaves it open until then. */
    closeTerminal(): void {
        this.terminal?.dispose();
        this.terminal = undefined;
    }

    /**
     * Stops the session. With `keepTerminal`, the console terminal stays open
     * (for a crash, so its last output can be read); `closeTerminal` ends it.
     */
    async dispose(keepTerminal = false): Promise<void> {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        clearTimeout(this.detachTimer);
        // Stop R first: VS Code allows deactivation very little time, and
        // nothing else here may get to run before the extension host exits.
        const wasRunning = this.isRunning;
        // A kernel that ended on its own with code 0 quit normally (`q()`): not a crash.
        const crashed = !wasRunning && !endedCleanly(this.kernel.exitCode, this.kernel.signalCode);
        const exited = !wasRunning ? Promise.resolve() : new Promise((resolve) => this.kernel.once('exit', resolve));
        if (wasRunning) {
            this.requestShutdown();
        }
        if (this.debugSession) {
            void vscode.debug.stopDebugging(this.debugSession);
        }
        // Nothing will answer these now; don't leave them waiting for their timeouts.
        const gone = new Error('The R session ended');
        for (const pending of [...this.pending.values()]) {
            pending.reject(gone);
        }
        this.disposables.forEach((d) => d.dispose());
        if (!keepTerminal) {
            this.closeTerminal();
        }
        try {
            await this.client.stop(2000);
        } catch {
            // The server goes away with the kernel.
        }
        await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
        if (this.isRunning) {
            this.output.warn('R did not shut down in time; killing it.');
            this.kernel.kill('SIGKILL');
        }
        process.off('exit', this.killOnHostExit);
        try {
            if (crashed && fs.existsSync(this.logFile)) {
                // Kernel died on its own: keep its log for diagnosis.
                fs.rmSync(this.connectionFile, { force: true });
                fs.rmSync(this.connectionFile.replace(/\.json$/, '.startup.jsonl'), { force: true });
                this.output.info(`ark log kept at ${this.logFile}`);
            } else {
                fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 3 });
            }
        } catch (err) {
            // Restart goes on: the next session uses a new directory.
            this.output.warn(`Couldn't remove ${this.dir}: ${(err as Error).message}`);
        }
    }
}
