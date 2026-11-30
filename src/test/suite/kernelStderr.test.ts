import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { BetteRApi } from '../../extension';

suite('kernel stderr', () => {
    test('what a kernel prints to stderr before its log starts explains why it ended', async function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        this.timeout(120_000);
        const api = await vscode.extensions.getExtension<BetteRApi>('better.better-vscode')!.activate();
        // Dies at once, writing only to stderr: no ark log entry to read.
        const fake = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'better-stderr-')), 'fake-ark');
        fs.writeFileSync(fake, '#!/bin/sh\nsleep 1\necho "dyld: Library not loaded: libR.dylib" >&2\nexit 1\n', { mode: 0o755 });
        const config = vscode.workspace.getConfiguration('betteR');
        const warnings: string[] = [];
        const showWarningMessage = vscode.window.showWarningMessage;
        (vscode.window as { showWarningMessage: unknown }).showWarningMessage = (message: string) => {
            warnings.push(message);
            return Promise.resolve(undefined);
        };
        try {
            await config.update('arkPath', fake, vscode.ConfigurationTarget.Global);
            void vscode.commands.executeCommand('betteR.restart').then(undefined, () => undefined);
            const deadline = Date.now() + 60_000;
            while (!warnings.length && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 200));
            }
            assert.deepStrictEqual(warnings, ['The R session ended: dyld: Library not loaded: libR.dylib']);
        } finally {
            (vscode.window as { showWarningMessage: unknown }).showWarningMessage = showWarningMessage;
            await config.update('arkPath', undefined, vscode.ConfigurationTarget.Global);
            fs.rmSync(path.dirname(fake), { recursive: true, force: true });
        }
        await vscode.commands.executeCommand('betteR.restart');
        assert.strictEqual(await (await api.ready()).evaluate<number>('1 + 1'), 2, 'R starts again with the real kernel');
    });
});
