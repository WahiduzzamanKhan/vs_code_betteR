import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runTests } from '@vscode/test-electron';

/**
 * The processes a betteR window starts: the kernel (`better --kernel` or a
 * separate `ark`) and the console (`better`), each with a connection file in a
 * `better-vscode-*` temp directory. Paths may use `/` or `\\`, end in `.exe`
 * and be quoted (Windows command lines).
 */
const BETTER_PROCESS = /(?:^|[\\/"])(?:better|ark)(?:\.exe)?"?\s.*better-vscode-/i;

/** PIDs of running betteR kernels and consoles, with their command lines. */
function betterProcesses(): Map<number, string> {
    let processes: { pid: number; command: string }[];
    if (process.platform === 'win32') {
        const json = cp.execFileSync(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command',
             'Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress'],
            { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true },
        );
        const list = ([] as { ProcessId: number; CommandLine: string | null }[]).concat(JSON.parse(json));
        processes = list.map((p) => ({ pid: p.ProcessId, command: p.CommandLine ?? '' }));
    } else {
        processes = cp
            .execFileSync('ps', ['-ax', '-o', 'pid=,command='], { encoding: 'utf8' })
            .split('\n')
            .map((line) => line.trim().match(/^(\d+)\s+(.*)$/))
            .filter((m): m is RegExpMatchArray => m !== null)
            .map((m) => ({ pid: Number(m[1]), command: m[2] }));
    }
    return new Map(processes.filter((p) => BETTER_PROCESS.test(p.command)).map((p) => [p.pid, p.command]));
}

/** R's per-session temp directories (`Rtmp*`), which R removes when it quits cleanly. */
function rTempDirs(): Set<string> {
    return new Set(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('Rtmp')));
}

/**
 * The console the tests use: `betteR.consolePath` from the test VS Code's user
 * settings (as CI writes it), else the sibling checkout's debug build, which
 * is also where the extension looks.
 */
function consoleBinary(repo: string): string | undefined {
    const exe = process.platform === 'win32' ? 'better.exe' : 'better';
    const candidates: string[] = [];
    try {
        const settings = JSON.parse(fs.readFileSync(path.join(repo, '.vscode-test/user-data/User/settings.json'), 'utf8'));
        if (typeof settings['betteR.consolePath'] === 'string' && settings['betteR.consolePath']) {
            candidates.push(settings['betteR.consolePath']);
        }
    } catch {
        // No settings file: fall back to the sibling build.
    }
    candidates.push(path.resolve(repo, '../betteR/target/debug', exe));
    return candidates.find((c) => fs.existsSync(c));
}

/** Set when the console has no `--print-config`: it may not write a config template either. */
let legacyConsole = false;

/** `userConfigFile` for consoles without `--print-config`: the console's rules, copied. */
function legacyConfigFile(): string {
    const named = process.env.BETTER_CONFIG;
    if (named) {
        return named;
    }
    const xdg = process.platform === 'win32' ? process.env.APPDATA : process.env.XDG_CONFIG_HOME;
    const base = xdg && path.isAbsolute(xdg) ? xdg : process.platform === 'win32'
        ? path.join(os.homedir(), 'AppData', 'Roaming')
        : path.join(os.homedir(), '.config');
    return path.join(base, 'better', 'config.toml');
}

/**
 * Where the console keeps its config.toml for this user, asked of the console
 * itself (`--print-config` names the file in its first line), so `BETTER_CONFIG`
 * and the platform's rules are the console's, not a copy of them here.
 */
function userConfigFile(repo: string): string {
    const better = consoleBinary(repo);
    if (!better) {
        throw new Error('No console found to ask for its config file: set betteR.consolePath in the test VS Code\'s settings.');
    }
    let out: string;
    try {
        out = cp.execFileSync(better, ['--print-config'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
        // Consoles before 0.3 (the oldest supported one, in CI) have no --print-config.
        legacyConsole = true;
        return legacyConfigFile();
    }
    const m = /^# (.+?)(?: \(not found\))?\r?$/m.exec(out.split('\n')[0]);
    if (!m) {
        throw new Error(`Unexpected first line of ${better} --print-config: ${out.split('\n')[0]}`);
    }
    return m[1];
}

/** Size and modification time, or `missing`. */
function fileState(file: string): string {
    try {
        const st = fs.statSync(file);
        return `${st.size} ${st.mtimeMs}`;
    } catch {
        return 'missing';
    }
}

/** Processes not in `before` that are still running: VS Code is closing, so they get up to 5 s to exit. */
async function orphanedProcesses(before: Map<number, string>): Promise<string[]> {
    const deadline = Date.now() + 5000;
    for (;;) {
        const orphans = [...betterProcesses()].filter(([pid]) => !before.has(pid)).map(([pid, command]) => `${pid} ${command}`);
        if (!orphans.length || Date.now() >= deadline) {
            return orphans;
        }
        await new Promise((r) => setTimeout(r, 250));
    }
}

async function main(): Promise<void> {
    const repo = path.resolve(__dirname, '../../');
    // BETTER_TEST_EXTENSION: run the tests against another copy of the
    // extension, e.g. the `extension/` folder of an unpacked VSIX, to check
    // what is shipped. The tests and the workspace still come from the repo;
    // tests that replace `vscode.window` functions skip themselves, since VS
    // Code gives each extension its own copy of the API.
    const extensionDevelopmentPath = process.env.BETTER_TEST_EXTENSION
        ? path.resolve(process.env.BETTER_TEST_EXTENSION)
        : repo;
    const extensionTestsPath = path.resolve(__dirname, './suite/index');

    // Processes of betteR windows already open (e.g. the developer's own) aren't ours.
    const before = betterProcesses();
    const rtmpBefore = rTempDirs();

    // Work on a copy so anything R writes can't touch the repo fixture.
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'better-ws-'));
    fs.cpSync(path.join(repo, 'test-fixtures/workspace'), workspace, { recursive: true });

    // The console writes its config.toml on first start: keep it, and any
    // settings in it, away from the developer's own (and read none of theirs).
    const configHome = fs.mkdtempSync(path.join(os.tmpdir(), 'better-config-'));
    const realConfig = userConfigFile(repo);
    const realBefore = fileState(realConfig);
    // Likewise the history: the tests type code into the console, and a history
    // file of the user's would collect it.
    const history = path.join(configHome, 'history.txt');

    let failed = true;
    try {
        await runTests({
            // 'stable' by default; CI also runs the oldest supported VS Code
            // (engines.vscode in package.json), e.g. VSCODE_TEST_VERSION=1.106.0.
            version: process.env.VSCODE_TEST_VERSION || undefined,
            extensionDevelopmentPath,
            extensionTestsPath,
            // Other R extensions (e.g. REditorSupport) would register competing language servers.
            launchArgs: [workspace, '--disable-extensions', '--disable-workspace-trust'],
            // Passed to VS Code itself, so the terminals and the kernel get them too.
            extensionTestsEnv: {
                // Empty counts as unset: the console then uses its default location under
                // XDG_CONFIG_HOME (APPDATA on Windows), where it writes the template. A
                // named file isn't created when missing.
                BETTER_CONFIG: '',
                BETTER_HISTORY: history,
                XDG_CONFIG_HOME: configHome,
                APPDATA: configHome,
                // The Data Explorer reports what it drew, for the tests to wait on.
                BETTER_TEST_RENDER_REPORTS: '1',
            },
        });
        // The console wrote its template there, so it read that file, not the user's.
        if (!legacyConsole && !fs.existsSync(path.join(configHome, 'better', 'config.toml'))) {
            throw new Error(`The console didn't use the test config in ${configHome}`);
        }
        if (!fs.existsSync(history)) {
            throw new Error(`The console didn't use the test history ${history}: its input went to the user's history`);
        }
        failed = false;
    } finally {
        fs.rmSync(workspace, { recursive: true, force: true });
        fs.rmSync(configHome, { recursive: true, force: true });
        // Closing VS Code must not leave an R session or console behind, even
        // when the tests failed. A failure is reported as it is, not replaced.
        const orphans = await orphanedProcesses(before);
        if (orphans.length) {
            const message = `better or ark still running after VS Code exited:\n${orphans.join('\n')}`;
            if (!failed) {
                throw new Error(message);
            }
            console.error(message);
        } else if (!failed) {
            console.log('No orphaned better or ark processes.');
        }
    }

    if (fileState(realConfig) !== realBefore) {
        throw new Error(`The tests changed the user's console config ${realConfig}`);
    }

    // R quitting cleanly removes its temp directory; a killed R leaves it behind.
    const leaked = [...rTempDirs()].filter((name) => !rtmpBefore.has(name));
    if (leaked.length) {
        throw new Error(
            `R temp directories left behind in ${os.tmpdir()} (R killed instead of shut down? ` +
                `Or another R started during the run): ${leaked.join(', ')}`,
        );
    }
    console.log('No R temp directories left behind.');
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
