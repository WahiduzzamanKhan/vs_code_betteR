import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { failureReason } from '../../arkLog';

// The sample logs are trimmed from real ones of `better` 0.2.0-rc.1
// (2026-11-21) or made up in their format. betteR's `src/arklog.rs` tests read
// an identical copy of them and of `reasons.json`, so the two parsers give the
// same reasons. Change them in both repositories together.
const FIXTURES = path.resolve(__dirname, '../../../test-fixtures/ark-log');

const read = (name: string): string => fs.readFileSync(path.join(FIXTURES, name), 'utf8');

suite('Why the kernel stopped (ark log)', () => {
    test('every sample log gives its reason', () => {
        const reasons = JSON.parse(read('reasons.json')) as Record<string, string | null>;
        const files = fs.readdirSync(FIXTURES).filter((n) => n.endsWith('.log')).sort();
        assert.deepStrictEqual(files, Object.keys(reasons).sort(), 'every sample log has an expected reason and vice versa');
        assert.ok(files.length >= 10);
        for (const [name, reason] of Object.entries(reasons)) {
            assert.strictEqual(failureReason(read(name)), reason ?? undefined, name);
        }
    });

    test('a log with Windows line endings is read', () => {
        assert.strictEqual(
            failureReason(read('unsupported-r.log').replace(/\r\n/g, '\n').replace(/\n/g, '\r\n')),
            'Unsupported R version 4.1.2. Ark requires R >= 4.2.0',
        );
    });

    test('the end of quoted code is found in the message around it', () => {
        const reason = (code: string, error: string) =>
            failureReason(`2026-11-27T10:00:00Z ERROR  Panic! In file 'x' at line 1: Error evaluating '${code}': ${error}\n`);
        // The code's own `': ` (in a string or in a backtick name) isn't its end.
        assert.strictEqual(reason('f("a\': b")', "bad 'x': y"), "bad 'x': y");
        assert.strictEqual(reason("`a': b`(1)", 'bad'), 'bad');
        assert.strictEqual(reason('f("a\\"\')\': b")', 'bad'), 'bad');
        // Code that never balances falls back to the last `': `.
        assert.strictEqual(reason('f(', "bad 'x': y"), 'y');
    });

    test('long reasons are cut', () => {
        const reason = failureReason(`2026-11-27T10:00:00Z ERROR  Panic! In file 'x' at line 1: ${'é'.repeat(1000)}\n`)!;
        assert.strictEqual([...reason].length, 401);
        assert.ok(reason.endsWith('…'));
    });
});
