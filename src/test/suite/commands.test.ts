import * as assert from 'assert';
import * as vscode from 'vscode';
import { EXTENSION_ID } from './helpers';

suite('Contributed commands', () => {
    test('every command in package.json is registered', async () => {
        const ext = vscode.extensions.getExtension(EXTENSION_ID)!;
        await ext.activate();
        const contributed: string[] = ext.packageJSON.contributes.commands.map((c: { command: string }) => c.command);
        assert.ok(contributed.length > 0);
        const registered = new Set(await vscode.commands.getCommands(true));
        const missing = contributed.filter((c) => !registered.has(c));
        assert.deepStrictEqual(missing, [], `contributed but never registered: ${missing.join(', ')}`);
    });
});
