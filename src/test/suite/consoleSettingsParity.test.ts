import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { CONSOLE_SETTING_KEYS } from '../../consoleSettings';

const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf8'));
const properties: Record<string, { default: unknown }> = pkg.contributes.configuration.properties;

/** The console the tests run against: `betteR.consolePath`, else the sibling checkout's debug build. */
function consoleBinary(): string {
    const configured = vscode.workspace.getConfiguration('betteR').get<string>('consolePath');
    const exe = process.platform === 'win32' ? 'better.exe' : 'better';
    const dev = path.resolve(__dirname, '../../../../betteR/target/debug', exe);
    const found = [configured, dev].find((p) => p && fs.existsSync(p));
    assert.ok(found, 'no console to ask: set betteR.consolePath');
    return found;
}

suite('Console settings: against the console', () => {
    test('the console has the settings package.json contributes, with the same defaults', function () {
        const help = cp.execFileSync(consoleBinary(), ['--help'], { encoding: 'utf8', windowsHide: true });
        if (!help.includes('--print-config')) {
            // The oldest supported console (CI) predates the settings.
            this.skip();
        }
        // An empty config file: every setting is at its default.
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'better-parity-'));
        try {
            const config = path.join(dir, 'config.toml');
            fs.writeFileSync(config, '');
            const out = cp.execFileSync(consoleBinary(), ['--print-config', '--config', config], {
                encoding: 'utf8',
                windowsHide: true,
                env: { ...process.env, BETTER_CONFIG: '' },
            });
            const console_: Record<string, unknown> = {};
            for (const line of out.split(/\r?\n/)) {
                const m = /^([a-z_]+\.[a-z_]+) = (.*?)\s+# default\s*$/.exec(line);
                if (m) {
                    console_[m[1]] = JSON.parse(m[2]);
                }
            }
            // betteR.arkPath decides the kernel in VS Code, so the extension has no startup.ark.
            delete console_['startup.ark'];
            assert.deepStrictEqual(Object.keys(console_), [...CONSOLE_SETTING_KEYS]);
            for (const [key, value] of Object.entries(console_)) {
                const contributed = properties[`betteR.console.${key}`];
                assert.ok(contributed, `betteR.console.${key} is not contributed`);
                assert.deepStrictEqual(contributed.default, value, key);
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
