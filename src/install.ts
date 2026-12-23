import * as vscode from 'vscode';
import { parseVersion } from './compat';

/**
 * Helping users install or update the console (`better`), which is installed
 * separately from this extension. Nothing is downloaded or run unless the
 * user clicks a button.
 */

/** betteR's install scripts, attached to every GitHub Release. */
const REPO = 'WahiduzzamanKhan/betteR';
const RELEASES = `https://github.com/${REPO}/releases`;
export const INSTALL_DOCS = 'https://github.com/WahiduzzamanKhan/betteR#installation';

/**
 * The command that installs (or updates) `better` on `platform`: from the
 * release tagged `tag` (`v0.2.1`), else from the latest release. It works in
 * the shells VS Code's terminal opens: on Windows both PowerShell and cmd.
 */
export function installCommand(platform: NodeJS.Platform = process.platform, tag?: string): string {
    const release = tag ? `${RELEASES}/download/${tag}` : `${RELEASES}/latest/download`;
    return platform === 'win32'
        ? `powershell -ExecutionPolicy Bypass -c "irm ${release}/better-installer.ps1 | iex"`
        : `curl --proto '=https' --tlsv1.2 -LsSf ${release}/better-installer.sh | sh`;
}

/** `X.Y.Z-…`: a pre-release such as `0.3.0-rc.1`, as opposed to a release (`0.3.0`). */
export function isPrerelease(version: string): boolean {
    return /^v?\d+\.\d+\.\d+-/.test(version);
}

/** Semantic-version order of two pre-release suffixes (`rc.2` > `rc.1`); `undefined` is a release, after all of them. */
function comparePrerelease(a: string | undefined, b: string | undefined): number {
    if (a === undefined || b === undefined) {
        return a === b ? 0 : a === undefined ? 1 : -1;
    }
    const x = a.split('.');
    const y = b.split('.');
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
        const xn = /^\d+$/.test(x[i]);
        const yn = /^\d+$/.test(y[i]);
        const c = xn && yn ? Number(x[i]) - Number(y[i]) : xn !== yn ? (xn ? -1 : 1) : x[i] < y[i] ? -1 : x[i] > y[i] ? 1 : 0;
        if (c !== 0) {
            return c;
        }
    }
    return x.length - y.length;
}

/**
 * The newest of `tags` (`v0.2.1`, ...) with the same major and minor version
 * as `extensionVersion`, or `undefined` if there is none. Consoles of one
 * minor line work with the extension (see compat.ts); the latest release
 * might be a newer line that this extension refuses.
 *
 * Pre-release tags (`v0.3.0-rc.1`) count only when the extension is itself a
 * pre-release: a release candidate of the extension can install the matching
 * console candidate, a released extension only ever installs released
 * consoles. A release still beats its own candidates (`v0.3.0` > `v0.3.0-rc.2`).
 */
export function newestInMinorLine(tags: readonly string[], extensionVersion: string): string | undefined {
    const line = parseVersion(extensionVersion);
    const allowPrerelease = isPrerelease(extensionVersion);
    let best: { tag: string; patch: number; pre: string | undefined } | undefined;
    for (const tag of tags) {
        const m = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(tag);
        if (!line || !m || Number(m[1]) !== line[0] || Number(m[2]) !== line[1] || (m[4] !== undefined && !allowPrerelease)) {
            continue;
        }
        const patch = Number(m[3]);
        const pre = m[4];
        if (!best || patch > best.patch || (patch === best.patch && comparePrerelease(pre, best.pre) > 0)) {
            best = { tag, patch, pre };
        }
    }
    return best?.tag;
}

/**
 * The release to install for this extension: the newest console in the
 * extension's minor line, a pre-release only for a pre-release extension
 * (`newestInMinorLine`). `undefined` (install the latest release) for a
 * development build, one with no such release, or if GitHub can't be reached.
 */
export async function resolveInstallTag(): Promise<string | undefined> {
    const version: unknown = vscode.extensions.getExtension('better.better-vscode')?.packageJSON?.version;
    if (typeof version !== 'string') {
        return undefined;
    }
    try {
        const response = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=100`, {
            headers: { Accept: 'application/vnd.github+json' },
            signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) {
            return undefined;
        }
        const releases = (await response.json()) as { tag_name?: string; draft?: boolean; prerelease?: boolean }[];
        const allowPrerelease = isPrerelease(version);
        const tags = releases.filter((r) => !r.draft && (allowPrerelease || !r.prerelease)).map((r) => r.tag_name ?? '');
        return newestInMinorLine(tags, version);
    } catch {
        return undefined;
    }
}

/**
 * Shows `message` with buttons to install (or update) the console: run the
 * install command in a terminal the user can watch, copy it, or open the
 * instructions. After installing, "Start R" starts a session without
 * restarting VS Code (the console is then found in its install directory).
 * `beforeRun` runs first when the user chooses to install here (not to copy):
 * on Windows the installer can't replace a `better.exe` that is running.
 */
export async function offerInstall(
    message: string,
    kind: 'install' | 'update',
    resolveTag: () => Promise<string | undefined> = resolveInstallTag,
    beforeRun?: () => Promise<void>,
): Promise<void> {
    const run = kind === 'install' ? 'Install' : 'Update';
    const choice = await vscode.window.showErrorMessage(`betteR: ${message}`, run, 'Copy Command', 'Instructions');
    if (choice !== run && choice !== 'Copy Command') {
        if (choice === 'Instructions') {
            void vscode.env.openExternal(vscode.Uri.parse(INSTALL_DOCS));
        }
        return;
    }
    const command = installCommand(process.platform, await resolveTag());
    let next: string;
    if (choice === run) {
        await beforeRun?.();
        const terminal = vscode.window.createTerminal({ name: `${run} betteR console` });
        terminal.show();
        terminal.sendText(command);
        next = 'When the install in the terminal has finished, start R.';
    } else {
        await vscode.env.clipboard.writeText(command);
        next = 'Install command copied. Run it in a terminal, then start R.';
    }
    if ((await vscode.window.showInformationMessage(next, 'Start R')) === 'Start R') {
        await vscode.commands.executeCommand('betteR.restart');
    }
}
