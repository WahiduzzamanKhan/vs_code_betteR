import * as assert from 'assert';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ArkDapBridge } from '../../dap';
import type { Session } from '../../session';
import { activateSession, stub, waitFor, workspace } from './helpers';

/**
 * A debugger path in VS Code's own form, to compare with `uri.fsPath`: on
 * Windows that lowercases the drive letter and uses `\\`, whatever ark sends.
 */
const fsPath = (p: string | undefined) => (p ? vscode.Uri.file(p).fsPath : p);

type Frame = { id: number; name: string; line: number; source?: { path?: string } };

async function topFrame(debug: vscode.DebugSession): Promise<Frame | undefined> {
    const { threads } = await debug.customRequest('threads');
    const { stackFrames } = await debug.customRequest('stackTrace', { threadId: threads[0].id });
    return stackFrames[0];
}

async function locals(debug: vscode.DebugSession, frameId: number): Promise<Record<string, string>> {
    const { scopes } = await debug.customRequest('scopes', { frameId });
    const { variables } = await debug.customRequest('variables', {
        variablesReference: scopes[0].variablesReference,
    });
    return Object.fromEntries(variables.map((v: { name: string; value: string }) => [v.name, v.value]));
}

/** Reads an R value by having the console write it to a temp file. */
async function rValue(session: Session, expr: string): Promise<string> {
    const file = path.join(os.tmpdir(), `better-value-${Date.now()}.txt`);
    session.execute(`writeLines(format(${expr}), ${JSON.stringify(file)})`);
    const value = await waitFor('R value', () => fs.readFileSync(file, 'utf8').trim(), (v) => v.length > 0);
    fs.rmSync(file, { force: true });
    return value;
}

const arkSession = () => (vscode.debug.activeDebugSession?.type === 'ark' ? vscode.debug.activeDebugSession : undefined);

suite('betteR debugger: browser() and breakpoints in VS Code', () => {
    let session: Session;
    let doc: vscode.TextDocument;
    let editor: vscode.TextEditor;

    suiteSetup(async () => {
        doc = await vscode.workspace.openTextDocument(path.join(workspace(), 'debug.R'));
        editor = await vscode.window.showTextDocument(doc);
        session = await activateSession();
        await waitFor('console to report its debugger port', () => session.dapPort, (p) => p !== undefined);
    });

    teardown(async () => {
        vscode.debug.removeBreakpoints(vscode.debug.breakpoints);
        if (session.paused) {
            session.execute('Q');
        }
        await waitFor('debug session to end', () => arkSession(), (s) => s === undefined, 20_000);
    });

    test('browser() in a function run from the editor stops VS Code on the real file line', async () => {
        editor.selection = new vscode.Selection(0, 0, 0, 0);
        await vscode.commands.executeCommand('betteR.runSelection');
        assert.strictEqual(editor.selection.active.line, 5, 'Cmd+Enter runs the whole function and moves past it');

        session.execute('res_add_one <- add_one(1)');
        const debug = await waitFor('debug session', () => arkSession(), (s) => s !== undefined);
        const frame = await waitFor('stop at browser()', () => topFrame(debug!), (f) => f?.line === 3);
        assert.strictEqual(fsPath(frame!.source?.path), doc.uri.fsPath, 'frame points at the real file, not a copy');

        // VS Code itself is stopped (so it highlights the line), not just the adapter.
        await waitFor('VS Code focused stack frame', () => vscode.debug.activeStackItem, (i) => i instanceof vscode.DebugStackFrame);

        const vars = await locals(debug!, frame!.id);
        assert.strictEqual(vars.x, '1');
        assert.strictEqual(vars.y, '2');

        await vscode.commands.executeCommand('workbench.action.debug.stepOver');
        await waitFor('step to next line', () => topFrame(debug!), (f) => f?.line === 4);

        await vscode.commands.executeCommand('workbench.action.debug.continue');
        await waitFor('debug session to end after continue', () => arkSession(), (s) => s === undefined, 20_000);
        assert.strictEqual(await rValue(session, 'res_add_one'), '4');
    });

    test('a gutter breakpoint stops a function sent with Cmd+Enter', async () => {
        // ark's answers to setBreakpoints: once one arrives, ark knows the breakpoint.
        let synced = 0;
        const tracker = vscode.debug.registerDebugAdapterTrackerFactory('ark', {
            createDebugAdapterTracker: () => ({
                onDidSendMessage: (m: { type?: string; command?: string; success?: boolean }) => {
                    if (m.type === 'response' && m.command === 'setBreakpoints' && m.success) {
                        synced++;
                    }
                },
            }),
        });
        let debug: vscode.DebugSession | undefined;
        try {
            vscode.debug.addBreakpoints([
                new vscode.SourceBreakpoint(new vscode.Location(doc.uri, new vscode.Position(7, 0))),
            ]);
            // Breakpoints alone attach the debugger, so ark knows about them.
            debug = await waitFor('debug session for breakpoints', () => arkSession(), (s) => s !== undefined);
            await waitFor('ark to take the breakpoint', () => synced, (n) => n > 0);
        } finally {
            tracker.dispose();
        }

        editor.selection = new vscode.Selection(6, 0, 6, 0);
        await vscode.commands.executeCommand('betteR.runSelection');
        session.execute('res_times <- times_two(5)');

        const frame = await waitFor('stop at breakpoint', () => topFrame(debug!), (f) => f?.line === 8);
        assert.strictEqual(fsPath(frame!.source?.path), doc.uri.fsPath);
        assert.strictEqual((await locals(debug!, frame!.id)).v, '5');

        await vscode.commands.executeCommand('workbench.action.debug.continue');
        assert.strictEqual(await rValue(session, 'res_times'), '10');
    });

    test('a function typed at the console is shown from an ark: virtual document', async () => {
        session.terminal!.sendText('f_console <- function() { a <- 1; browser(); a }\r', false);
        session.terminal!.sendText('f_console()\r', false);
        const debug = await waitFor('debug session', () => arkSession(), (s) => s !== undefined);
        const frame = await waitFor('stop in console function', () => topFrame(debug!), (f) => !!f?.source?.path);
        assert.match(frame!.source!.path!, /^ark:/);
        const vdoc = await vscode.workspace.openTextDocument(vscode.Uri.parse(frame!.source!.path!));
        assert.match(vdoc.getText(), /browser\(\)/);

        // Stepping by typing in the console keeps the line highlighted in the
        // editor but hands keyboard focus back to the console.
        const terminal = session.terminal!;
        const show = terminal.show.bind(terminal);
        let refocused = 0;
        const stackItem = vscode.debug.activeStackItem;
        await stub(
            terminal,
            'show',
            (preserveFocus?: boolean) => {
                refocused += preserveFocus ? 0 : 1;
                show(preserveFocus);
            },
            async () => {
                terminal.sendText('n\r', false);
                await waitFor('frame refocused after console step', () => vscode.debug.activeStackItem, (i) => !!i && i !== stackItem);
                await waitFor('focus handed back to the console', () => refocused, (n) => n > 0, 5_000);
            },
        );

        await vscode.commands.executeCommand('workbench.action.debug.continue');
    });
});

suite('betteR debugger: launching and bridge errors', () => {
    test('F5 (a launch request) is declined with an explanation, not a debug session', async () => {
        const started = await vscode.debug.startDebugging(undefined, { type: 'ark', request: 'launch', name: 'Launch' });
        assert.strictEqual(started, false);
        assert.strictEqual(arkSession(), undefined);
    });

    test('the DAP bridge logs a failed connection and survives a malformed frame', async () => {
        const errors: string[] = [];
        const log = { error: (m: string) => errors.push(m) } as unknown as vscode.LogOutputChannel;

        // Nothing listens on the port: the failure must be logged.
        const probe = net.createServer();
        await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
        const closedPort = (probe.address() as net.AddressInfo).port;
        await new Promise((r) => probe.close(r));
        const refused = new ArkDapBridge(closedPort, () => false, log);
        await waitFor('connection error to be logged', () => errors.length, (n) => n > 0, 10_000);
        assert.match(errors[0], /connection/);
        refused.dispose();

        // A bad frame is logged and dropped; a good one after it still arrives.
        errors.length = 0;
        const server = net.createServer((c) => {
            const bad = 'not json';
            const good = JSON.stringify({ type: 'event', event: 'output', body: {} });
            c.write(`Content-Length: ${bad.length}\r\n\r\n${bad}Content-Length: ${good.length}\r\n\r\n${good}`);
        });
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        const bridge = new ArkDapBridge((server.address() as net.AddressInfo).port, () => false, log);
        const received: { event?: string }[] = [];
        bridge.onDidSendMessage((m) => received.push(m as { event?: string }));
        await waitFor('the good frame', () => received.length, (n) => n > 0, 10_000);
        assert.strictEqual(received[0].event, 'output');
        assert.strictEqual(errors.length, 1);
        assert.match(errors[0], /bad frame/);
        bridge.dispose();
        await new Promise((r) => server.close(r));
    });
});
