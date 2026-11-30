import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as vscode from 'vscode';
import type { BetteRApi } from '../../extension';
import { rLauncherCandidates, rVersionOf, sameRHome } from '../../rig';
import { extensionApi, waitFor } from './helpers';

/** The R home of the R on PATH, or undefined if there is none (then the suite skips). */
function installedRHome(): string | undefined {
    try {
        return cp.execFileSync('R', ['RHOME'], { encoding: 'utf8', timeout: 30_000 }).trim() || undefined;
    } catch {
        return undefined;
    }
}

// Restarts R, so it runs late (see index.ts).
suite('betteR: R version (betteR.rVersion)', () => {
    let api: BetteRApi;
    const rHome = installedRHome();
    const prompts: string[] = [];
    const showInformationMessage = vscode.window.showInformationMessage;
    const config = () => vscode.workspace.getConfiguration('betteR');

    suiteSetup(async function () {
        // Replaces a vscode.window function, which only reaches an extension
        // loaded from this repo (see BETTER_TEST_EXTENSION in runTest.ts).
        if (process.env.BETTER_TEST_EXTENSION || !rHome) {
            this.skip();
        }
        api = await extensionApi();
        await api.ready();
        (vscode.window as { showInformationMessage: unknown }).showInformationMessage = (message: string) => {
            prompts.push(message);
            return Promise.resolve('Restart R');
        };
    });

    suiteTeardown(async () => {
        if (process.env.BETTER_TEST_EXTENSION || !rHome) {
            return;
        }
        (vscode.window as { showInformationMessage: unknown }).showInformationMessage = showInformationMessage;
        await config().update('rVersion', undefined, vscode.ConfigurationTarget.Workspace);
        await vscode.commands.executeCommand('betteR.restart');
        await api.ready();
    });

    test('a path in betteR.rVersion offers a restart, and the new session runs that R', async () => {
        prompts.length = 0;
        // Workspace scope: the test workspace is a temporary copy (runTest.ts).
        await config().update('rVersion', rHome, vscode.ConfigurationTarget.Workspace);
        await waitFor('the restart prompt', () => prompts.length, (n) => n > 0);
        assert.match(prompts[0], /Restart R/);
        const session = await waitFor('the session on that R', () => api.ready(), (s) => !!s.selection && sameRHome(s.selection.rHome, rHome!));
        assert.ok(session.kernel.spawnargs.includes(`startup.r_home=${rHome}`), session.kernel.spawnargs.join(' '));
        const reported = await waitFor('R_HOME in R', () => session.evaluate<string[]>('Sys.getenv("R_HOME")'), (v) => !!v);
        // R reports forward slashes on Windows.
        assert.ok(sameRHome([reported].flat()[0], rHome!), `${String(reported)} vs ${rHome}`);
        const version = await session.rVersion;
        const seen = rLauncherCandidates(rHome!).map((f) => `${f}: ${fs.existsSync(f) ? 'exists' : 'missing'}`);
        assert.ok(version, `the status bar needs the version; detection saw R_HOME ${rHome}, ${seen.join(', ')}, direct: ${await rVersionOf(rHome!)}`);
    });

    test('a name that no R matches fails the start with a reason instead of picking another R', async () => {
        await config().update('rVersion', 'no-such-r-0.0', vscode.ConfigurationTarget.Workspace);
        await assert.rejects(
            async () => {
                await vscode.commands.executeCommand('betteR.restart');
                await api.ready();
            },
            /betteR\.rVersion|rig/,
        );
    });
});
