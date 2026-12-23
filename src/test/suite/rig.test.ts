import * as assert from 'assert';
import {
    findRigVersion,
    parseRVersionHeader,
    parseRVersionOutput,
    rLauncherCandidates,
    parseRigList,
    pickRHome,
    rEnvironment,
    rHomeCandidates,
    sameRHome,
    resolveRVersion,
} from '../../rig';

// Sample `rig list --json` output per platform. The macOS one is real (rig 0.10).
const MAC = `[INFO] RIG START [pid:1] rig list --json
[
  {"name":"4.3-arm64","default":false,"version":"4.3.3","aliases":[],"path":"/Library/Frameworks/R.framework/Versions/4.3-arm64","binary":"/Library/Frameworks/R.framework/Versions/4.3-arm64/Resources/bin/R"},
  {"name":"4.6","default":true,"version":"4.6.2","aliases":[],"path":"/Library/Frameworks/R.framework/Versions/4.6","binary":"/Library/Frameworks/R.framework/Versions/4.6/Resources/bin/R"}
]
[INFO] RIG END [pid:1] rig list --json`;
const LINUX = `[
  {"name":"4.3.3","default":false,"version":"4.3.3","aliases":["oldrel"],"path":"/opt/R/4.3.3","binary":"/opt/R/4.3.3/bin/R"},
  {"name":"4.4.1","default":true,"version":"4.4.1","aliases":["release"],"path":"/opt/R/4.4.1","binary":"/opt/R/4.4.1/bin/R"}
]`;
const WINDOWS = `[
  {"name":"4.4.1","default":true,"version":"4.4.1","aliases":["release"],"path":"C:\\\\Program Files\\\\R\\\\R-4.4.1","binary":"C:\\\\Program Files\\\\R\\\\R-4.4.1\\\\bin\\\\R.exe"}
]`;

suite('betteR: rig', () => {
    test('parses rig list output from macOS, Linux and Windows', () => {
        const mac = parseRigList(MAC);
        assert.deepStrictEqual(mac.map((v) => [v.name, v.default, v.version]), [['4.3-arm64', false, '4.3.3'], ['4.6', true, '4.6.2']]);
        const linux = parseRigList(LINUX);
        assert.deepStrictEqual(linux[1].aliases, ['release']);
        assert.strictEqual(parseRigList(WINDOWS)[0].path, 'C:\\Program Files\\R\\R-4.4.1');
    });

    test('tolerates old rig output without aliases, binary or version, and skips bad entries', () => {
        const v = parseRigList('[{"name":"4.0","default":true,"path":"/x"},{"name":"nopath"},42]');
        assert.deepStrictEqual(v, [{ name: '4.0', default: true, version: '', aliases: [], path: '/x', binary: '' }]);
        assert.deepStrictEqual(parseRigList('[]'), []);
        assert.throws(() => parseRigList('no json here'));
    });

    test('finds a version by name, alias, full version or prefix', () => {
        const v = parseRigList(LINUX);
        assert.strictEqual(findRigVersion(v, 'release')?.name, '4.4.1');
        assert.strictEqual(findRigVersion(v, 'OLDREL')?.name, '4.3.3');
        assert.strictEqual(findRigVersion(v, '4.3.3')?.name, '4.3.3');
        assert.strictEqual(findRigVersion(v, '4.4')?.name, '4.4.1');
        assert.strictEqual(findRigVersion(v, '3.6'), undefined);
        assert.strictEqual(findRigVersion(v, ''), undefined);
        assert.strictEqual(findRigVersion(parseRigList(MAC), '4.3-arm64')?.version, '4.3.3');
    });

    test('works out R_HOME from rig paths on each platform', () => {
        const has = (files: string[]) => (p: string) => files.includes(p);
        const [mac] = parseRigList(MAC);
        assert.strictEqual(
            pickRHome(rHomeCandidates(mac.path, mac.binary, 'darwin'), has([`${mac.path}/Resources/bin/R`]), 'darwin'),
            `${mac.path}/Resources`,
        );
        const [, linux] = parseRigList(LINUX);
        assert.strictEqual(
            pickRHome(rHomeCandidates(linux.path, linux.binary, 'linux'), has(['/opt/R/4.4.1/lib/R/bin/R']), 'linux'),
            '/opt/R/4.4.1/lib/R',
        );
        const [win] = parseRigList(WINDOWS);
        assert.strictEqual(
            pickRHome(rHomeCandidates(win.path, win.binary, 'win32'), has(['C:\\Program Files\\R\\R-4.4.1\\bin\\R.exe']), 'win32'),
            'C:\\Program Files\\R\\R-4.4.1',
        );
        assert.strictEqual(pickRHome(['/gone'], () => false, 'linux'), undefined);
    });

    test('compares R homes the way the platform does', () => {
        assert.ok(sameRHome('C:/R/R-4.4.1', 'C:\\R\\R-4.4.1', 'win32'));
        assert.ok(sameRHome('c:\\r\\R-4.4.1\\', 'C:\\R\\R-4.4.1', 'win32'));
        assert.ok(!sameRHome('/opt/R/4.4.1/lib/R', '/opt/R/4.3.3/lib/R', 'linux'));
        assert.ok(!sameRHome('/opt/r', '/opt/R', 'linux'));
    });

    test('puts R_HOME and its bin first on PATH', () => {
        const posix = rEnvironment('/opt/R/4.4.1/lib/R', { PATH: '/usr/bin', HOME: '/h' }, 'linux');
        assert.strictEqual(posix.R_HOME, '/opt/R/4.4.1/lib/R');
        assert.strictEqual(posix.PATH, '/opt/R/4.4.1/lib/R/bin:/usr/bin');
        assert.strictEqual(posix.HOME, '/h');
        const win = rEnvironment('C:\\Program Files\\R\\R-4.4.1', { Path: 'C:\\Windows' }, 'win32', (p) => p.endsWith('x64'));
        assert.strictEqual(win.Path, 'C:\\Program Files\\R\\R-4.4.1\\bin\\x64;C:\\Program Files\\R\\R-4.4.1\\bin;C:\\Windows');
        assert.strictEqual(win.PATH, undefined);
    });

    test('reads the version from R --version', () => {
        assert.strictEqual(parseRVersionOutput('R version 4.4.1 (2024-06-14) -- "Race for Your Life"'), '4.4.1');
        assert.strictEqual(parseRVersionOutput('nope'), undefined);
        // Windows: CRLF line endings, and R may print on stderr (the run joins both streams).
        assert.strictEqual(parseRVersionOutput('\r\nR version 4.4.1 (2024-06-14) -- "Race for Your Life"\r\nCopyright (C) 2024\r\n'), '4.4.1');
        assert.strictEqual(parseRVersionOutput('\n\nR version 4.5.0 (2025-04-11 ucrt) -- "x"\r\n'), '4.5.0');
    });

    test('reads the version from Rversion.h, and picks the launcher per platform', () => {
        assert.strictEqual(parseRVersionHeader('#define R_MAJOR "4"\r\n#define R_MINOR "4.1"\r\n'), '4.4.1');
        assert.strictEqual(parseRVersionHeader('# define R_MAJOR\t"4"\n#  define R_MINOR "6.2"'), '4.6.2');
        assert.strictEqual(parseRVersionHeader('nothing'), undefined);
        assert.deepStrictEqual(rLauncherCandidates('C:\\R\\R-4.4.1', 'win32'), [
            'C:\\R\\R-4.4.1\\bin\\R.exe',
            'C:\\R\\R-4.4.1\\bin\\x64\\R.exe',
            'C:\\R\\R-4.4.1\\bin\\R',
        ]);
        assert.deepStrictEqual(rLauncherCandidates('/opt/R/4.4.1/lib/R', 'linux'), ['/opt/R/4.4.1/lib/R/bin/R']);
    });

    test('resolveRVersion: empty means no change; unknown names fail with a reason', async () => {
        assert.strictEqual(await resolveRVersion('  ', async () => assert.fail('rig must not run')), undefined);
        await assert.rejects(resolveRVersion('release', async () => undefined), /rig isn't installed/);
        await assert.rejects(resolveRVersion('9.9', async () => parseRigList(LINUX)), /matches no R/);
        await assert.rejects(resolveRVersion('/definitely/not/an/R', async () => assert.fail('no rig for paths')), /no R found/);
    });
});
