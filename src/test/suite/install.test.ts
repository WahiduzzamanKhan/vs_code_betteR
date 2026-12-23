import * as assert from 'assert';
import * as vscode from 'vscode';
import { INSTALL_DOCS, installCommand, isPrerelease, newestInMinorLine, offerInstall } from '../../install';
import { stub } from './helpers';

suite('betteR: installing the console', () => {
    test('the install command runs the release install script for the OS', () => {
        const unix = installCommand('linux');
        assert.strictEqual(installCommand('darwin'), unix);
        assert.match(unix, /^curl --proto '=https' --tlsv1\.2 -LsSf \S+\/releases\/latest\/download\/better-installer\.sh \| sh$/);
        assert.match(
            installCommand('win32'),
            /^powershell -ExecutionPolicy Bypass -c "irm \S+\/releases\/latest\/download\/better-installer\.ps1 \| iex"$/,
        );
    });

    /**
     * Runs `offerInstall` with the user clicking `click` on the error and
     * dismissing the follow-up; records what it did instead of doing it.
     */
    async function offer(click: string | undefined, kind: 'install' | 'update' = 'install', tag?: string, beforeRun?: () => Promise<void>) {
        const shown: { error?: string[]; info?: string; terminal?: string; sent?: string; opened?: string } = {};
        const fakeTerminal = { show: () => undefined, sendText: (t: string) => (shown.sent = t) };
        await stub(vscode.window, 'showErrorMessage', (m: string, ...items: string[]) => {
            shown.error = [m, ...items];
            return Promise.resolve(click);
        }, () =>
            stub(vscode.window, 'showInformationMessage', (m: string) => {
                shown.info = m;
                return Promise.resolve(undefined);
            }, () =>
                stub(vscode.window, 'createTerminal', (o: { name: string }) => {
                    shown.terminal = o.name;
                    return fakeTerminal;
                }, () =>
                    stub(vscode.env, 'openExternal', (uri: vscode.Uri) => {
                        shown.opened = uri.toString(true);
                        return Promise.resolve(true);
                    }, () => offerInstall('not installed', kind, () => Promise.resolve(tag), beforeRun)),
                ),
            ),
        );
        return shown;
    }

    test('nothing runs or downloads until the user clicks', async () => {
        const shown = await offer(undefined);
        assert.deepStrictEqual(shown.error, ['betteR: not installed', 'Install', 'Copy Command', 'Instructions']);
        assert.strictEqual(shown.terminal, undefined);
        assert.strictEqual(shown.info, undefined);
        assert.deepStrictEqual((await offer(undefined, 'update')).error?.slice(1), ['Update', 'Copy Command', 'Instructions']);
    });

    test('Install runs the command in a terminal the user can see, then offers to start R', async () => {
        const shown = await offer('Install');
        assert.strictEqual(shown.terminal, 'Install betteR console');
        assert.strictEqual(shown.sent, installCommand());
        assert.match(shown.info ?? '', /start R/);
    });

    test('the command installs the newest console of the extension\'s minor line', () => {
        assert.match(installCommand('linux', 'v0.2.3'), /\/releases\/download\/v0\.2\.3\/better-installer\.sh \| sh$/);
        assert.match(installCommand('win32', 'v0.2.3'), /\/releases\/download\/v0\.2\.3\/better-installer\.ps1 /);
        const tags = ['v0.3.0', 'v0.2.10', 'v0.2.9', 'v0.2.0', 'v0.1.7', 'v1.2.0', 'v0.2.11-rc.1', 'nightly'];
        assert.strictEqual(newestInMinorLine(tags, '0.2.0'), 'v0.2.10');
        assert.strictEqual(newestInMinorLine(tags, '0.3.1'), 'v0.3.0');
        assert.strictEqual(newestInMinorLine(tags, '0.4.0'), undefined);
        assert.strictEqual(newestInMinorLine(tags, 'dev'), undefined);
    });

    test('a released extension never installs a pre-release console', () => {
        assert.strictEqual(isPrerelease('0.3.0'), false);
        assert.strictEqual(isPrerelease('0.3.0-rc.1'), true);
        assert.strictEqual(isPrerelease('v0.3.0-rc.1'), true);
        assert.strictEqual(newestInMinorLine(['v0.3.0-rc.1', 'v0.3.0-rc.2'], '0.3.0'), undefined);
        assert.strictEqual(newestInMinorLine(['v0.3.0-rc.1', 'v0.3.0', 'v0.3.1-rc.1'], '0.3.0'), 'v0.3.0');
    });

    test('a pre-release extension installs the newest console of its line, release candidates included', () => {
        // No release in the line yet: the newest candidate.
        assert.strictEqual(newestInMinorLine(['v0.2.0', 'v0.3.0-rc.1'], '0.3.0-rc.1'), 'v0.3.0-rc.1');
        assert.strictEqual(newestInMinorLine(['v0.3.0-rc.2', 'v0.3.0-rc.10', 'v0.3.0-rc.1'], '0.3.0-rc.1'), 'v0.3.0-rc.10');
        // A release beats its own candidates; a newer patch's candidate beats an older release.
        assert.strictEqual(newestInMinorLine(['v0.3.0-rc.2', 'v0.3.0'], '0.3.0-rc.1'), 'v0.3.0');
        assert.strictEqual(newestInMinorLine(['v0.3.0', 'v0.3.1-rc.1'], '0.3.0-rc.1'), 'v0.3.1-rc.1');
        // Still only its own minor line.
        assert.strictEqual(newestInMinorLine(['v0.2.9', 'v0.4.0-rc.1'], '0.3.0-rc.1'), undefined);
    });

    test('Install uses the release in the extension\'s minor line when there is one', async () => {
        const shown = await offer('Update', 'update', 'v0.2.4');
        assert.strictEqual(shown.sent, installCommand(process.platform, 'v0.2.4'));
    });

    test('Copy Command copies it and runs nothing', async () => {
        await vscode.env.clipboard.writeText('');
        const shown = await offer('Copy Command');
        assert.strictEqual(await vscode.env.clipboard.readText(), installCommand());
        assert.strictEqual(shown.terminal, undefined);
        assert.match(shown.info ?? '', /copied/);
    });

    test('Instructions opens the install instructions', async () => {
        const shown = await offer('Instructions');
        assert.strictEqual(shown.opened, INSTALL_DOCS);
        assert.strictEqual(shown.terminal, undefined);
    });

    test('the running console is stopped before the installer runs, and only then', async () => {
        const events: string[] = [];
        const stop = () => {
            events.push('stopped');
            return Promise.resolve();
        };
        const shown = await offer('Update', 'update', undefined, stop);
        assert.deepStrictEqual(events, ['stopped']);
        assert.strictEqual(shown.sent, installCommand());
        await offer('Copy Command', 'update', undefined, stop);
        await offer(undefined, 'update', undefined, stop);
        assert.deepStrictEqual(events, ['stopped'], 'copying the command or dismissing must not stop R');
    });
});
