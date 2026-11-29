import * as assert from 'assert';
import * as path from 'path';
import * as vscode from 'vscode';
import type { Session } from '../../session';
import { EXTENSION_ID, activateSession, consoleText, waitFor, workspace } from './helpers';

type Keybinding = { command: string; key: string; args?: { text: string }; when: string };

/** The extension's binding of `key` that sends `text` to the console. */
function binding(key: string, text: string): Keybinding {
    const all = vscode.extensions.getExtension(EXTENSION_ID)!.packageJSON.contributes.keybindings as Keybinding[];
    return all.find((b) => b.key === key && b.args?.text === text)!;
}

// The extension binds the newline key itself (betteR.console.editing.newline,
// Shift+Enter by default) to ESC CR, and the other newline key to Enter.
suite('betteR console: the newline key', () => {
    let session: Session;
    let openedOnStart: vscode.Terminal | undefined;

    suiteSetup(async () => {
        const doc = await vscode.workspace.openTextDocument(path.join(workspace(), 'analysis.R'));
        await vscode.window.showTextDocument(doc);
        session = await activateSession();
        // This is the first suite to start R, so nothing has opened the
        // console yet but the extension itself (betteR.openConsoleOnStart).
        openedOnStart = session.terminal;
        session.openConsole();
    });

    test('the console opens on start, attached to the session', () => {
        assert.ok(openedOnStart, 'console terminal should open on start');
        assert.strictEqual(openedOnStart, session.terminal);
        assert.ok(session.isRunning);
    });

    test('the console banner offers Shift+Enter', async () => {
        const text = await waitFor('the console banner', () => consoleText(session), (t) => t.includes('Ctrl-D quits'));
        assert.match(text, /Shift[-+]Enter/);
    });

    test("Shift+Enter's binding inserts a newline", async () => {
        const b = binding('shift+enter', '\u001b\r');
        assert.ok(b, 'no Shift+Enter newline binding');
        session.terminal!.show(false);
        session.terminal!.sendText('40000 + 1', false);
        await vscode.commands.executeCommand(b.command, b.args);
        // The continuation prompt shows the newline was taken; only then does
        // "the line didn't run" mean something.
        const text = await waitFor('the continuation prompt', () => consoleText(session), (t) => /^\+ /m.test(t));
        assert.doesNotMatch(text, /\[1\] 40001/, 'the line ran instead of continuing');
        session.terminal!.sendText('50000 + 2\r', false);
        const done = await waitFor('both lines to run', () => consoleText(session), (t) => t.includes('[1] 50002'));
        assert.match(done, /\[1\] 40001[\s\S]*\[1\] 50002/);
    });

    test("Alt+Enter's binding (when Shift+Enter is the newline key) runs the line", async () => {
        const b = binding('alt+enter', '\r');
        assert.ok(b, 'no Alt+Enter binding that runs the line');
        session.terminal!.show(false);
        session.terminal!.sendText('60000 + 3', false);
        await vscode.commands.executeCommand(b.command, b.args);
        await waitFor('the line to run', () => consoleText(session), (t) => t.includes('[1] 60003'));
    });
});
