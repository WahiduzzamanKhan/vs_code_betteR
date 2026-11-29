import * as assert from 'assert';
import * as path from 'path';
import {
    findRigVersion,
    parseRVersionOutput,
    parseRigList,
    pickRHome,
    rEnvironment,
    rHomeCandidates,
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
        assert.strictEqual(pickRHome(rHomeCandidates(mac.path, mac.binary), has([`${mac.path}/Resources/bin/R`])), `${mac.path}/Resources`);
        const [, linux] = parseRigList(LINUX);
        assert.strictEqual(pickRHome(rHomeCandidates(linux.path, linux.binary), has(['/opt/R/4.4.1/lib/R/bin/R'])), '/opt/R/4.4.1/lib/R');
        const [win] = parseRigList(WINDOWS);
        const winHome = win.path;
        assert.strictEqual(pickRHome(rHomeCandidates(win.path, win.binary), (p) => p.endsWith('bin\\R.exe') || p.endsWith('bin/R.exe')), winHome);
        assert.strictEqual(pickRHome(['/gone'], () => false), undefined);
    });

    test('puts R_HOME and its bin first on PATH', () => {
        const posix = rEnvironment('/opt/R/4.4.1/lib/R', { PATH: '/usr/bin', HOME: '/h' }, 'linux');
        assert.strictEqual(posix.R_HOME, '/opt/R/4.4.1/lib/R');
        assert.strictEqual(posix.PATH, `/opt/R/4.4.1/lib/R/bin${path.delimiter}/usr/bin`);
        assert.strictEqual(posix.HOME, '/h');
        const win = rEnvironment('C:\\Program Files\\R\\R-4.4.1', { Path: 'C:\\Windows' }, 'win32', (p) => p.endsWith('x64'));
        assert.strictEqual(win.Path, 'C:\\Program Files\\R\\R-4.4.1\\bin\\x64;C:\\Program Files\\R\\R-4.4.1\\bin;C:\\Windows');
        assert.strictEqual(win.PATH, undefined);
    });

    test('reads the version from R --version', () => {
        assert.strictEqual(parseRVersionOutput('R version 4.4.1 (2024-06-14) -- "Race for Your Life"'), '4.4.1');
        assert.strictEqual(parseRVersionOutput('nope'), undefined);
    });

    test('resolveRVersion: empty means no change; unknown names fail with a reason', async () => {
        assert.strictEqual(await resolveRVersion('  ', async () => assert.fail('rig must not run')), undefined);
        await assert.rejects(resolveRVersion('release', async () => undefined), /rig isn't installed/);
        await assert.rejects(resolveRVersion('9.9', async () => parseRigList(LINUX)), /matches no R/);
        await assert.rejects(resolveRVersion('/definitely/not/an/R', async () => assert.fail('no rig for paths')), /no R found/);
    });
});
