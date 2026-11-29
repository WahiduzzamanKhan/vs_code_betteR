import * as assert from 'assert';
import { sessionCwd } from '../../session';

suite('betteR: workspace folders', () => {
    const folder = (scheme: string, fsPath: string) => ({ uri: { scheme, fsPath } });

    test('R, the language server and the terminal start in the first file: folder', () => {
        assert.strictEqual(sessionCwd([folder('file', '/a'), folder('file', '/b')], '/home'), '/a');
        assert.strictEqual(sessionCwd([folder('vscode-vfs', '/v'), folder('file', '/b')], '/home'), '/b');
    });

    test('with no usable folder they start in the home directory', () => {
        assert.strictEqual(sessionCwd(undefined, '/home'), '/home');
        assert.strictEqual(sessionCwd([], '/home'), '/home');
        assert.strictEqual(sessionCwd([folder('vscode-vfs', '/v')], '/home'), '/home');
    });
});
