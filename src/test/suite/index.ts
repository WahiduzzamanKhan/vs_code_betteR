import * as fs from 'fs';
import * as path from 'path';
import Mocha from 'mocha';

export function run(): Promise<void> {
    const mocha = new Mocha({
        ui: 'tdd',
        color: true,
        timeout: 180_000,
        // Run part of the suite: MOCHA_GREP='data explorer' npm test
        grep: process.env.MOCHA_GREP || undefined,
    });
    // Sorted, since readdir order differs between file systems, with the
    // suites that restart R last, which would disturb later suites.
    const last = ['environment.test.js', 'consoleSettings.test.js', 'kernelStderr.test.js', 'shutdown.test.js'];
    const files = fs
        .readdirSync(__dirname)
        .filter((file) => file.endsWith('.test.js'))
        .sort((a, b) => last.indexOf(a) - last.indexOf(b) || a.localeCompare(b));
    for (const file of files) {
        mocha.addFile(path.join(__dirname, file));
    }
    return new Promise((resolve, reject) => {
        mocha.run((failures) => (failures ? reject(new Error(`${failures} test(s) failed`)) : resolve()));
    });
}
