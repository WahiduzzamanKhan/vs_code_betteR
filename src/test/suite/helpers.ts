import * as assert from 'assert';
import * as vscode from 'vscode';
import type { BetteRApi } from '../../extension';
import type { Session } from '../../session';

// Shared by the suites. index.ts loads only `*.test.js`, so this isn't run as one.

export const EXTENSION_ID = 'better.better-vscode';

/** The test workspace folder (a temporary copy of the fixture, see runTest.ts). */
export const workspace = () => vscode.workspace.workspaceFolders![0].uri.fsPath;

/** The extension's API, activating it first. */
export const extensionApi = () => vscode.extensions.getExtension<BetteRApi>(EXTENSION_ID)!.activate();

/** The running R session once it's ready. */
export async function activateSession(): Promise<Session> {
    return (await extensionApi()).ready();
}

/**
 * Polls `probe` until `ok` accepts its value. A probe that throws counts as
 * "not ready yet" and is retried; on timeout the failure names the last value
 * and the last error.
 */
export async function waitFor<T>(what: string, probe: () => T | Promise<T>, ok: (v: T) => boolean, ms = 60_000): Promise<T> {
    const deadline = Date.now() + ms;
    let last: T | undefined;
    let lastError: unknown;
    while (Date.now() < deadline) {
        try {
            last = await probe();
            if (ok(last)) {
                return last;
            }
        } catch (err) {
            lastError = err;
        }
        await new Promise((r) => setTimeout(r, 250));
    }
    const shown = typeof last === 'string' ? last : JSON.stringify(last);
    assert.fail(
        `timed out waiting for ${what}; last value: ${shown?.slice(-600)}` +
            (lastError ? `; last error: ${lastError instanceof Error ? lastError.message : JSON.stringify(lastError)}` : ''),
    );
}

/**
 * Everything the console terminal shows, including scrollback. Fails if the
 * console has exited, e.g. a `better` without `--set` ("unknown argument").
 * Goes through the clipboard, which it puts back afterwards.
 */
export async function consoleText(session: Session, terminal = session.terminal): Promise<string> {
    if (!terminal || terminal.exitStatus || terminal !== session.terminal) {
        assert.fail(`the console exited (code ${terminal?.exitStatus?.code}); does this better support --set?`);
    }
    const saved = await vscode.env.clipboard.readText();
    try {
        // Copying an empty terminal leaves the clipboard as it was, and text
        // from an earlier call (the banner) must not pass for this one's.
        await vscode.env.clipboard.writeText('');
        terminal.show(false);
        await vscode.commands.executeCommand('workbench.action.terminal.selectAll');
        await vscode.commands.executeCommand('workbench.action.terminal.copySelection');
        await vscode.commands.executeCommand('workbench.action.terminal.clearSelection');
        return await vscode.env.clipboard.readText();
    } finally {
        await vscode.env.clipboard.writeText(saved);
    }
}

/** Replaces `obj[name]` with `fake` while `fn` runs, and puts it back even if `fn` fails. */
export async function stub<T>(obj: object, name: string, fake: unknown, fn: () => Promise<T>): Promise<T> {
    const real = (obj as Record<string, unknown>)[name];
    (obj as Record<string, unknown>)[name] = fake;
    try {
        return await fn();
    } finally {
        (obj as Record<string, unknown>)[name] = real;
    }
}
