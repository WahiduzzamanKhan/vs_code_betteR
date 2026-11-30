import * as assert from 'assert';
import { endedCleanly, freePorts } from '../../session';

suite('betteR: kernel launch helpers', () => {
    test('freePorts returns distinct ports', async () => {
        for (let i = 0; i < 20; i++) {
            const ports = await freePorts(5);
            assert.strictEqual(ports.length, 5);
            assert.strictEqual(new Set(ports).size, 5, `duplicate in ${ports.join(', ')}`);
            assert.ok(ports.every((p) => p > 0 && p < 65536));
        }
    });

    test('only exit code 0 without a signal is a clean exit', () => {
        assert.ok(endedCleanly(0, null));
        assert.ok(!endedCleanly(1, null));
        assert.ok(!endedCleanly(null, 'SIGSEGV'));
        assert.ok(!endedCleanly(null, null));
    });
});
