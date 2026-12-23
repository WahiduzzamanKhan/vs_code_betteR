import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MIN_CONSOLE_VERSION, PROTOCOL, checkConsoleVersion, consoleVersionProblem, parseVersion, protocolProblem } from '../../compat';

suite('Compatibility with the console', () => {
    test('versions are read from `better --version` output', () => {
        assert.deepStrictEqual(parseVersion('better 0.1.0\n'), [0, 1, 0]);
        assert.deepStrictEqual(parseVersion('better 12.3.45'), [12, 3, 45]);
        assert.deepStrictEqual(parseVersion('better 0.2.0-rc.1'), [0, 2, 0]);
        assert.strictEqual(parseVersion('better'), undefined);
    });

    test('a console older than the minimum is refused, others are not', () => {
        const [major, minor, patch] = parseVersion(MIN_CONSOLE_VERSION)!;
        const older = patch > 0 ? `${major}.${minor}.${patch - 1}` : minor > 0 ? `${major}.${minor - 1}.99` : `${major - 1}.99.99`;
        const problem = consoleVersionProblem(`better ${older}\n`, '/x/better');
        assert.ok(problem, `better ${older} accepted`);
        assert.match(problem, /\/x\/better/);
        assert.ok(problem.includes(older) && problem.includes(MIN_CONSOLE_VERSION), problem);

        for (const ok of [
            MIN_CONSOLE_VERSION,
            `${MIN_CONSOLE_VERSION}-rc.1`,
            `${major}.${minor}.${patch + 1}`,
            `${major}.${minor + 1}.0`,
            `${major + 1}.0.0`,
        ]) {
            assert.strictEqual(consoleVersionProblem(`better ${ok}\n`, 'b'), undefined, ok);
        }
        // Unreadable output isn't a reason to refuse.
        for (const unknown of ['', 'something else', 'better', 'better dev']) {
            assert.strictEqual(consoleVersionProblem(unknown, 'b'), undefined, unknown);
        }
    });

    test('a console without `--set` (0.2.x) is refused', () => {
        // The extension passes `--set` for `betteR.console.*` settings; 0.2.x exits on it.
        for (const old of ['better 0.2.0', 'better 0.2.0-rc.1', 'better 0.1.7']) {
            assert.ok(consoleVersionProblem(`${old}\n`, 'b'), `${old} accepted`);
        }
        assert.strictEqual(consoleVersionProblem('better 0.3.0-rc.1\n', 'b'), undefined);
    });

    test('a failed `--version` is not cached', async function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        // Fails the first time it runs (as a slow first-run scan would), then reports an old version.
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'better-version-'));
        const script = path.join(dir, 'better');
        const marker = path.join(dir, 'ran');
        fs.writeFileSync(script, `#!/bin/sh\nif [ ! -e '${marker}' ]; then touch '${marker}'; exit 1; fi\necho 'better 0.0.1'\n`, {
            mode: 0o755,
        });
        try {
            const log: string[] = [];
            await checkConsoleVersion(script, (line) => log.push(line));
            assert.ok(log.some((l) => /Could not read/.test(l)), log.join('\n'));
            await assert.rejects(checkConsoleVersion(script, () => undefined), /too old/);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('a different protocol says which side to update', () => {
        assert.strictEqual(protocolProblem(PROTOCOL), undefined);
        for (const [protocol, update] of [
            [undefined, 'console'],
            [PROTOCOL - 1, 'console'],
            [PROTOCOL + 1, 'extension'],
            ['1', 'console'],
        ] as const) {
            const problem = protocolProblem(protocol)!;
            assert.strictEqual(problem.update, update, String(protocol));
            assert.match(
                problem.message,
                update === 'console' ? /Update the betteR console/ : /Update the betteR VS Code extension/,
            );
        }
    });
});
