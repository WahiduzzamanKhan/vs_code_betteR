import * as cp from 'child_process';
import * as fs from 'fs';
import * as pathModule from 'path';
const path = pathModule;
import { findOnPath } from './binary';

/** Where rig's install instructions live; offered when rig isn't installed. */
export const RIG_INSTALL_URL = 'https://github.com/r-lib/rig#installation';

/** One installed R, as `rig list --json` reports it. */
export interface RigVersion {
    /** rig's name for it: `4.4`, `4.3-arm64`, `4.4.1`. */
    name: string;
    /** Whether rig's default (`rig default`) is this one. */
    default: boolean;
    /** The full R version, e.g. `4.4.1`; empty if rig didn't say. */
    version: string;
    aliases: string[];
    /** rig's installation directory. Not always R's home: see `rHomeCandidates`. */
    path: string;
    /** The `R` launcher (`R.exe` on Windows); empty if rig didn't say. */
    binary: string;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/**
 * Parses the output of `rig list --json`. Lenient on purpose: older rig
 * versions leave out `aliases`, `binary` or `version`, and rig may print log
 * lines before the JSON. Entries without a name and a path are dropped.
 * Throws if there is no JSON array at all.
 */
export function parseRigList(stdout: string): RigVersion[] {
    // The array starts at a `[` that opens an object or closes at once; a log
    // line such as `[INFO] ...` before it must not count.
    const start = stdout.search(/\[\s*[{\]]/);
    if (start < 0) {
        throw new Error('rig list printed no JSON');
    }
    // Log lines after the array may hold a `]` too: try each from the last back.
    let parsed: unknown;
    let failure: unknown;
    for (let end = stdout.lastIndexOf(']'); end > start; end = stdout.lastIndexOf(']', end - 1)) {
        try {
            parsed = JSON.parse(stdout.slice(start, end + 1));
            break;
        } catch (err) {
            failure ??= err;
        }
    }
    if (parsed === undefined) {
        throw failure instanceof Error ? failure : new Error('rig list printed no JSON');
    }
    if (!Array.isArray(parsed)) {
        throw new Error('rig list did not print a JSON array');
    }
    const versions: RigVersion[] = [];
    for (const raw of parsed) {
        if (typeof raw !== 'object' || raw === null) {
            continue;
        }
        const o = raw as Record<string, unknown>;
        const name = str(o.name);
        const p = str(o.path);
        if (!name || !p) {
            continue;
        }
        versions.push({
            name,
            default: o.default === true,
            version: str(o.version),
            aliases: Array.isArray(o.aliases) ? o.aliases.filter((a): a is string => typeof a === 'string') : [],
            path: p,
            binary: str(o.binary),
        });
    }
    return versions;
}

/**
 * The entry a `betteR.rVersion` value names: by name (`4.4`, `4.3-arm64`), by
 * alias (`release`, `oldrel`), by full version (`4.4.1`), or by a version prefix
 * (`4.4` for a `4.4.1` installed under another name; the newest wins). Names are
 * compared ignoring case. `undefined` if none matches.
 */
export function findRigVersion(versions: readonly RigVersion[], spec: string): RigVersion | undefined {
    const want = spec.trim().toLowerCase();
    if (!want) {
        return undefined;
    }
    return (
        versions.find((v) => v.name.toLowerCase() === want) ??
        versions.find((v) => v.aliases.some((a) => a.toLowerCase() === want)) ??
        versions.find((v) => v.version === want) ??
        versions
            .filter((v) => v.version.startsWith(`${want}.`))
            .sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }))[0]
    );
}

/**
 * Directories that may be an R home, best first. rig's `path` is the install
 * directory, which differs by platform: on Windows it is `R_HOME`; on macOS it
 * is `.../Versions/4.4`, with `R_HOME` in `Resources`; on Linux it is
 * `/opt/R/4.4.1`, with `R_HOME` in `lib/R`. The R launcher's location tells
 * which: `<home>/bin/R`.
 */
export function rHomeCandidates(dir: string, binary = '', platform: NodeJS.Platform = process.platform): string[] {
    // The target platform's path rules, whatever the host: a Windows path means nothing to `path.posix`.
    const path = platform === 'win32' ? pathModule.win32 : pathModule.posix;
    const out: string[] = [];
    if (binary) {
        // `<home>/bin/R` (or `<home>/bin/x64/R.exe`).
        let bin = path.dirname(binary);
        if (/^(x64|i386)$/i.test(path.basename(bin))) {
            bin = path.dirname(bin);
        }
        if (/^bin$/i.test(path.basename(bin))) {
            out.push(path.dirname(bin));
        }
    }
    out.push(dir, path.join(dir, 'Resources'), path.join(dir, 'lib', 'R'));
    return [...new Set(out)];
}

/**
 * The first candidate that holds an R (`bin/R`, `bin/R.exe`), or `undefined`.
 * `isFile` is injected so this can be tested without installing anything.
 */
export function pickRHome(
    candidates: readonly string[],
    isFile: (p: string) => boolean,
    platform: NodeJS.Platform = process.platform,
): string | undefined {
    const path = platform === 'win32' ? pathModule.win32 : pathModule.posix;
    return candidates.find((c) => isFile(path.join(c, 'bin', 'R')) || isFile(path.join(c, 'bin', 'R.exe')));
}

const isFileOnDisk = (p: string) => fs.statSync(p, { throwIfNoEntry: false })?.isFile() ?? false;

/** The R home of a rig entry, or `undefined` if the installation is gone. */
export function rHomeOf(v: RigVersion, isFile = isFileOnDisk): string | undefined {
    return pickRHome(rHomeCandidates(v.path, v.binary), isFile);
}

/** The R home a folder the user picked stands for: the folder itself, or the R home inside it. */
export function rHomeOfFolder(dir: string, isFile = isFileOnDisk): string | undefined {
    return pickRHome(rHomeCandidates(dir), isFile);
}

/**
 * Whether two R homes are the same folder. R reports `C:/R/R-4.4.1` where rig
 * says `C:\\R\\R-4.4.1`; Windows paths also ignore case and a trailing separator.
 */
export function sameRHome(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
    const norm = (p: string) => {
        const api = platform === 'win32' ? pathModule.win32 : pathModule.posix;
        const n = api.resolve(p);
        return platform === 'win32' ? n.toLowerCase() : n;
    };
    return norm(a) === norm(b);
}

/**
 * The environment to start R in: `R_HOME`, and its `bin` first on `PATH`
 * (R's own helpers, `Rscript` and friends, and packages that shell out to R
 * then find this R). Windows names the variable `Path` and R's DLLs live in
 * `bin/x64`; both are respected.
 */
export function rEnvironment(
    rHome: string,
    base: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform,
    isDir: (p: string) => boolean = (p) => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false,
): NodeJS.ProcessEnv {
    const pathApi = platform === 'win32' ? path.win32 : path.posix;
    const key = Object.keys(base).find((k) => (platform === 'win32' ? k.toLowerCase() === 'path' : k === 'PATH')) ?? 'PATH';
    const dirs = [pathApi.join(rHome, 'bin')];
    if (platform === 'win32' && isDir(pathApi.join(rHome, 'bin', 'x64'))) {
        dirs.unshift(pathApi.join(rHome, 'bin', 'x64'));
    }
    const rest = base[key];
    return { ...base, R_HOME: rHome, [key]: [...dirs, ...(rest ? [rest] : [])].join(pathApi.delimiter) };
}

/** The version from the first line of `R --version`: `R version 4.4.1 (2024-06-14) -- ...`. */
export function parseRVersionOutput(text: string): string | undefined {
    return /R version (\d+\.\d+\.\d+)/.exec(text)?.[1];
}

/** What a session runs on. */
export interface RSelection {
    /** `R_HOME` for the kernel and the console. */
    rHome: string;
    /** For the status bar, e.g. `4.4.1`, when known. */
    version?: string;
    /** rig's name for it, when it came from rig. */
    name?: string;
}

/** Runs rig; resolves `undefined` if it isn't installed or fails. Never throws. */
export function rigList(): Promise<RigVersion[] | undefined> {
    const rig = findOnPath('rig');
    if (!rig) {
        return Promise.resolve(undefined);
    }
    return new Promise((resolve) => {
        // `list` only reads. Never `rig default`: that changes R for the whole machine.
        cp.execFile(rig, ['list', '--json'], { timeout: 15_000, windowsHide: true, maxBuffer: 4 << 20 }, (err, stdout) => {
            if (err) {
                resolve(undefined);
                return;
            }
            try {
                resolve(parseRigList(stdout));
            } catch {
                resolve(undefined);
            }
        });
    });
}

/**
 * The R launchers inside an R home to try, best first. On Windows `bin/R.exe`
 * comes first: a `bin/R` shell script may sit beside it, and Node can't run that.
 */
export function rLauncherCandidates(rHome: string, platform: NodeJS.Platform = process.platform): string[] {
    const api = platform === 'win32' ? pathModule.win32 : pathModule.posix;
    return platform === 'win32'
        ? [api.join(rHome, 'bin', 'R.exe'), api.join(rHome, 'bin', 'x64', 'R.exe'), api.join(rHome, 'bin', 'R')]
        : [api.join(rHome, 'bin', 'R')];
}

/** The version from `include/Rversion.h` (`#define R_MAJOR "4"`, `#define R_MINOR "4.1"`), which every R install has. */
export function parseRVersionHeader(text: string): string | undefined {
    const major = /#\s*define\s+R_MAJOR\s+"(\d+)"/.exec(text)?.[1];
    const minor = /#\s*define\s+R_MINOR\s+"(\d+\.\d+)"/.exec(text)?.[1];
    return major && minor ? `${major}.${minor}` : undefined;
}

/** Runs `R --version`; the text it printed on stdout and stderr (R may use either), whatever the exit code. */
function runRVersion(exe: string, env?: NodeJS.ProcessEnv): Promise<string> {
    return new Promise((resolve) => {
        cp.execFile(exe, ['--version'], { timeout: 30_000, windowsHide: true, ...(env && { env }) }, (_err, stdout, stderr) =>
            resolve(`${stdout ?? ''}\n${stderr ?? ''}`),
        );
    });
}

/**
 * The version of the R in `rHome`: from `R --version` (stdout or stderr, CRLF
 * or not), else from the home's `include/Rversion.h`. `undefined` if neither
 * tells. Never throws.
 */
export async function rVersionOf(rHome: string): Promise<string | undefined> {
    for (const exe of rLauncherCandidates(rHome).filter(isFileOnDisk)) {
        const version = parseRVersionOutput(await runRVersion(exe, rEnvironment(rHome)));
        if (version) {
            return version;
        }
    }
    try {
        return parseRVersionHeader(fs.readFileSync(path.join(rHome, 'include', 'Rversion.h'), 'utf8'));
    } catch {
        return undefined;
    }
}

/**
 * What `betteR.rVersion` selects. Empty: nothing (`undefined`: R comes from
 * `R_HOME`, else PATH, as before). Otherwise a rig name or alias, else a path
 * to an R home. Throws, with a message fit to show, if it matches neither: a
 * version the user asked for must not silently become another one.
 */
export async function resolveRVersion(spec: string, list: () => Promise<RigVersion[] | undefined> = rigList): Promise<RSelection | undefined> {
    spec = spec.trim();
    if (!spec) {
        return undefined;
    }
    const looksLikePath = /[\\/]/.test(spec) || /^[A-Za-z]:/.test(spec);
    if (!looksLikePath) {
        const versions = await list();
        if (!versions) {
            throw new Error(
                `betteR.rVersion is "${spec}", but rig isn't installed, so that name can't be resolved. ` +
                    `Install rig (${RIG_INSTALL_URL}) or set betteR.rVersion to the path of an R installation.`,
            );
        }
        const v = findRigVersion(versions, spec);
        if (!v) {
            const known = versions.map((x) => x.name).join(', ') || 'none';
            throw new Error(`betteR.rVersion "${spec}" matches no R that rig lists (installed: ${known}).`);
        }
        const rHome = rHomeOf(v);
        if (!rHome) {
            throw new Error(`rig lists R ${v.name}, but no R was found in ${v.path}.`);
        }
        return { rHome, name: v.name, ...(v.version && { version: v.version }) };
    }
    const rHome = rHomeOfFolder(spec);
    if (!rHome) {
        throw new Error(`betteR.rVersion: no R found at ${spec} (expected bin/R or bin/R.exe inside it).`);
    }
    const version = await rVersionOf(rHome);
    return { rHome, ...(version && { version }) };
}

/**
 * The version of the R a session without `betteR.rVersion` runs, as the
 * console finds it: the configured R home (`startup.r_home`), else `$R_HOME`,
 * else the `R` on PATH. `undefined` if it can't be told.
 */
export function detectRVersion(configuredHome?: string): Promise<string | undefined> {
    const home = configuredHome || process.env.R_HOME;
    if (home) {
        return rVersionOf(home);
    }
    const r = findOnPath('R');
    if (!r) {
        return Promise.resolve(undefined);
    }
    return runRVersion(r).then(parseRVersionOutput);
}
