import * as assert from 'assert';
import { rExpression, rName } from '../../environment';

suite('R names and expressions (environment pane)', () => {
    test('rName backticks anything that is not a syntactic name', () => {
        for (const name of ['x', 'my.var', '.hidden', '.', 'x_1', '.a1', 'T']) {
            assert.strictEqual(rName(name), name, name);
        }
        assert.strictEqual(rName('my var'), '`my var`');
        assert.strictEqual(rName('1x'), '`1x`');
        assert.strictEqual(rName('.1x'), '`.1x`', 'a dot cannot be followed by a digit');
        assert.strictEqual(rName('_x'), '`_x`');
        assert.strictEqual(rName(''), '``');
        assert.strictEqual(rName('%>%'), '`%>%`');
    });

    test('rName backticks reserved words', () => {
        for (const name of ['if', 'else', 'function', 'TRUE', 'NULL', 'NA_integer_', 'in']) {
            assert.strictEqual(rName(name), '`' + name + '`', name);
        }
    });

    test('rName escapes backslashes and backticks', () => {
        assert.strictEqual(rName('a`b'), '`a\\`b`');
        assert.strictEqual(rName('a\\b'), '`a\\\\b`');
    });

    test('rExpression of a variable is its name, only at the top level', () => {
        const variable = (display_name: string) => ({ display_name }) as never;
        assert.strictEqual(rExpression({ type: 'var', variable: variable('x'), path: ['k'], hidden: false }), 'x');
        assert.strictEqual(rExpression({ type: 'var', variable: variable('a b'), path: ['k'], hidden: false }), '`a b`');
        assert.strictEqual(
            rExpression({ type: 'var', variable: variable('child'), path: ['k', 'c'], hidden: false }),
            undefined,
            'children have no simple expression',
        );
    });

    test('rExpression of a search-path object', () => {
        assert.strictEqual(rExpression({ type: 'object', env: 'package:stats', pos: 2, name: 'sd' }), 'stats::sd');
        assert.strictEqual(rExpression({ type: 'object', env: 'package:magrittr', pos: 3, name: '%>%' }), 'magrittr::`%>%`');
        assert.strictEqual(
            rExpression({ type: 'object', env: 'tools:rstudio', pos: 4, name: 'f' }),
            'get("f", envir = as.environment(4))',
        );
    });

    test('other nodes have no expression', () => {
        assert.strictEqual(rExpression({ type: 'info', label: 'a', value: 'b' }), undefined);
        assert.strictEqual(rExpression({ type: 'more', count: 3 }), undefined);
    });
});
