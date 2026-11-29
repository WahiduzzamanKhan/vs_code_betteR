import * as assert from 'assert';
import * as path from 'path';
import * as vscode from 'vscode';
import type { BetteRApi } from '../../extension';
import { matchesFilter, rExpression } from '../../environment';
import type { EnvironmentExplorer, EnvNode } from '../../environment';
import type { Session } from '../../session';

const workspace = () => vscode.workspace.workspaceFolders![0].uri.fsPath;

async function waitFor<T>(what: string, probe: () => T | Promise<T>, ok: (v: T) => boolean, ms = 30_000): Promise<T> {
    const deadline = Date.now() + ms;
    let last: T | undefined;
    while (Date.now() < deadline) {
        try {
            last = await probe();
            if (ok(last)) {
                return last;
            }
        } catch {
            // Not ready yet.
        }
        await new Promise((r) => setTimeout(r, 200));
    }
    assert.fail(`timed out waiting for ${what}; last value: ${JSON.stringify(last)?.slice(0, 500)}`);
}

const varNamed = (nodes: EnvNode[], name: string) =>
    nodes.find((n) => n.type === 'var' && n.variable.display_name === name) as Extract<EnvNode, { type: 'var' }> | undefined;

suite('betteR environment explorer: the live session in the side bar', () => {
    let session: Session;
    let explorer: EnvironmentExplorer;
    const envRoots = () => explorer.environment.getChildren() as EnvNode[];

    suiteSetup(async () => {
        const doc = await vscode.workspace.openTextDocument(path.join(workspace(), 'analysis.R'));
        await vscode.window.showTextDocument(doc);
        const api = await vscode.extensions.getExtension<BetteRApi>('better.better-vscode')!.activate();
        session = await api.ready();
        explorer = api.environment;
    });

    test('objects created in the console appear live, and expand into their parts', async () => {
        session.terminal!.sendText('env_df <- data.frame(a = 1:3, b = c("x", "y", "z"))\r', false);
        const node = await waitFor('env_df in the explorer', () => varNamed(envRoots(), 'env_df'), (n) => !!n);
        assert.strictEqual(node!.variable.kind, 'table');
        assert.ok(node!.variable.has_children);
        const columns = (await explorer.environment.getChildren(node)) as EnvNode[];
        assert.deepStrictEqual(
            columns.map((c) => c.type === 'var' && c.variable.display_name),
            ['a', 'b'],
        );

        session.terminal!.sendText('rm(env_df)\r', false);
        await waitFor('env_df to disappear', () => varNamed(envRoots(), 'env_df'), (n) => !n);
    });

    test('while R is paused, the explorer shows the debug frame', async () => {
        session.execute('env_f <- function() { frame_local <- 42; browser(); invisible() }');
        session.execute('env_f()');
        try {
            await waitFor('frame_local in the debug frame', () => varNamed(envRoots(), 'frame_local'), (n) => !!n);
            assert.ok(explorer.browsing);
        } finally {
            session.execute('Q');
        }
        await waitFor('back to the global env', () => varNamed(envRoots(), 'env_f'), (n) => !!n);
        assert.ok(!explorer.browsing);
    });

    test('the filter keeps objects whose names match, by substring or wildcard, ignoring case', async () => {
        assert.ok(matchesFilter('my_Data', 'data'));
        assert.ok(!matchesFilter('my_data', 'model'));
        assert.ok(matchesFilter('df_sales', 'DF_*'));
        assert.ok(!matchesFilter('my_df_sales', 'df_*'));
        assert.ok(matchesFilter('x1', 'x?'));
        assert.ok(matchesFilter('a.b', 'a.b') && !matchesFilter('axb', 'a.b'), 'regex characters are literal');
        assert.ok(matchesFilter('anything', '  '));

        session.execute('flt_alpha <- 1; flt_beta <- list(x = 1); other_obj <- 2');
        await waitFor('objects listed', () => envRoots(), (n) => !!varNamed(n, 'flt_beta') && !!varNamed(n, 'other_obj'));
        try {
            explorer.setFilter('FLT_');
            const names = envRoots().flatMap((n) => (n.type === 'var' ? [n.variable.display_name] : []));
            assert.deepStrictEqual(names.sort(), ['flt_alpha', 'flt_beta']);
            // Matching objects still expand in full.
            const beta = varNamed(envRoots(), 'flt_beta')!;
            assert.strictEqual(((await explorer.environment.getChildren(beta)) as EnvNode[]).length, 1);
            // New objects are filtered as they arrive.
            session.execute('flt_gamma <- 3; other_new <- 4');
            await waitFor('flt_gamma listed', () => varNamed(envRoots(), 'flt_gamma'), (n) => !!n);
            assert.ok(!varNamed(envRoots(), 'other_new'));
        } finally {
            await vscode.commands.executeCommand('betteR.env.clearFilter');
        }
        assert.strictEqual(explorer.filter, '');
        assert.ok(varNamed(envRoots(), 'other_new'));
        session.execute('rm(flt_alpha, flt_beta, flt_gamma, other_obj, other_new)');
    });

    test('search path, loaded namespaces and session info come from the live session', async () => {
        session.execute('library(tools)');
        await explorer.refresh();
        const search = await waitFor(
            'tools on the search path',
            async () => (await explorer.refresh(), explorer.searchPath.getChildren() as EnvNode[]),
            (nodes) => nodes.some((n) => n.type === 'search' && n.name === 'package:tools'),
        );
        const stats = search.find((n) => n.type === 'search' && n.name === 'package:stats')!;
        assert.match((stats as { version: string }).version, /^\d+\.\d+\.\d+$/);
        const objects = (await explorer.searchPath.getChildren(stats)) as EnvNode[];
        assert.ok(objects.some((o) => o.type === 'object' && o.name === 'sd'), 'stats exports sd');

        const namespaces = explorer.namespaces.getChildren() as EnvNode[];
        const base = namespaces.find((n) => n.type === 'namespace' && n.name === 'base');
        assert.ok(base && base.type === 'namespace' && base.attached && base.version);

        const info = explorer.info.getChildren() as EnvNode[];
        const version = info.find((n) => n.type === 'info' && n.label === 'R version');
        assert.match(version && version.type === 'info' ? version.value : '', /^R version \d/);
        session.execute('detach("package:tools")');
    });

    test('search path entries with the same name get their own ids and list their own objects', async () => {
        session.execute('attach(list(dup_first = 1), name = "dup_env"); attach(list(dup_second = 2), name = "dup_env")');
        try {
            const entries = await waitFor(
                'both dup_env entries on the search path',
                async () => (await explorer.refresh(), explorer.searchPath.getChildren() as EnvNode[]),
                (nodes) => nodes.filter((n) => n.type === 'search' && n.name === 'dup_env').length === 2,
            );
            const ids = entries.map((n) => explorer.searchPath.getTreeItem(n).id);
            assert.strictEqual(new Set(ids).size, ids.length, `tree ids are unique: ${ids.join(', ')}`);
            // The most recent attach comes first on the search path.
            const [newer, older] = entries.filter((n) => n.type === 'search' && n.name === 'dup_env');
            const objects = async (node: EnvNode) =>
                ((await explorer.searchPath.getChildren(node)) as EnvNode[]).flatMap((o) => (o.type === 'object' ? [o.name] : []));
            assert.deepStrictEqual(await objects(newer), ['dup_second']);
            assert.deepStrictEqual(await objects(older), ['dup_first']);
            // Code that refers to an object reaches the right entry too.
            const [second] = (await explorer.searchPath.getChildren(newer)) as EnvNode[];
            const [first] = (await explorer.searchPath.getChildren(older)) as EnvNode[];
            assert.strictEqual(await session.evaluate(rExpression(second)!), 2);
            assert.strictEqual(await session.evaluate(rExpression(first)!), 1);
        } finally {
            session.execute('detach("dup_env"); detach("dup_env")');
        }
    });

    test('removing an object updates the view at once, without running anything', async function () {
        // Replaces a vscode.window function, which only reaches an extension
        // loaded from this repo (see BETTER_TEST_EXTENSION in runTest.ts).
        if (process.env.BETTER_TEST_EXTENSION) {
            this.skip();
        }
        session.execute('env_gone <- 1');
        const node = await waitFor('env_gone listed', () => varNamed(envRoots(), 'env_gone'), (n) => !!n);
        const confirm = vscode.window.showWarningMessage;
        (vscode.window as { showWarningMessage: unknown }).showWarningMessage = async () => 'Remove';
        try {
            await vscode.commands.executeCommand('betteR.env.remove', node);
        } finally {
            (vscode.window as { showWarningMessage: unknown }).showWarningMessage = confirm;
        }
        assert.ok(!varNamed(envRoots(), 'env_gone'), 'gone right after Remove');
        // Refresh lists ark's last scan, which still has it until the next prompt.
        await explorer.refresh();
        assert.ok(!varNamed(envRoots(), 'env_gone'), 'still gone after Refresh');

        // Recreating it later shows it again.
        session.execute('env_gone <- 2');
        await waitFor('env_gone back', () => varNamed(envRoots(), 'env_gone'), (n) => !!n);
        session.execute('rm(env_gone)');
    });

    test('an object removed and then re-created with the same value shows again', async function () {
        if (process.env.BETTER_TEST_EXTENSION) {
            this.skip();
        }
        // NULL is one object, so ark sees no change when it's bound again.
        session.execute('env_same <- NULL');
        const node = await waitFor('env_same listed', () => varNamed(envRoots(), 'env_same'), (n) => !!n);
        const confirm = vscode.window.showWarningMessage;
        (vscode.window as { showWarningMessage: unknown }).showWarningMessage = async () => 'Remove';
        try {
            await vscode.commands.executeCommand('betteR.env.remove', node);
        } finally {
            (vscode.window as { showWarningMessage: unknown }).showWarningMessage = confirm;
        }
        assert.ok(!varNamed(envRoots(), 'env_same'), 'gone right after Remove');

        // Refresh, as the view does after each prompt while it's visible.
        session.execute('env_same <- NULL');
        await waitFor('env_same back', async () => (await explorer.refresh(), varNamed(envRoots(), 'env_same')), (n) => !!n);
        session.execute('rm(env_same)');
        await waitFor('env_same gone', () => varNamed(envRoots(), 'env_same'), (n) => !n);
    });

    test('hidden objects show on request and can be removed', async function () {
        // Replaces a vscode.window function, which only reaches an extension
        // loaded from this repo (see BETTER_TEST_EXTENSION in runTest.ts).
        if (process.env.BETTER_TEST_EXTENSION) {
            this.skip();
        }
        session.execute('.env_hidden <- list(1, 2)');
        await explorer.setShowHidden(true);
        const hidden = await waitFor(
            '.env_hidden listed',
            async () => (await explorer.refresh(), varNamed(envRoots(), '.env_hidden')),
            (n) => !!n,
        );
        assert.strictEqual(((await explorer.environment.getChildren(hidden)) as EnvNode[]).length, 2);

        const confirm = vscode.window.showWarningMessage;
        (vscode.window as { showWarningMessage: unknown }).showWarningMessage = async () => 'Remove';
        try {
            await vscode.commands.executeCommand('betteR.env.remove', hidden);
        } finally {
            (vscode.window as { showWarningMessage: unknown }).showWarningMessage = confirm;
        }
        await waitFor('.env_hidden removed', async () => (await explorer.refresh(), varNamed(envRoots(), '.env_hidden')), (n) => !n);
        await explorer.setShowHidden(false);
    });

    test('hidden objects R cannot read are listed as errors, and nothing is forced or run', async () => {
        session.execute(
            [
                '.env_flag <- 0',
                'delayedAssign(".env_bad", stop("boom"))',
                'makeActiveBinding(".env_active", function() { .env_flag <<- .env_flag + 1; 1 }, globalenv())',
                '.env_miss <- quote(expr = )',
                '.env_ok <- 1',
            ].join('; '),
        );
        try {
            await explorer.setShowHidden(true);
            const nodes = await waitFor(
                'hidden objects listed',
                async () => (await explorer.refresh(), envRoots()),
                (n) => !!varNamed(n, '.env_ok') && !!varNamed(n, '.env_bad') && !!varNamed(n, '.env_miss') && !!varNamed(n, '.env_active'),
            );
            assert.strictEqual(varNamed(nodes, '.env_bad')!.variable.display_type, '<error>');
            assert.match(varNamed(nodes, '.env_bad')!.variable.display_value, /boom/);
            assert.strictEqual(varNamed(nodes, '.env_miss')!.variable.display_type, '<error>');
            assert.strictEqual(varNamed(nodes, '.env_active')!.variable.display_type, 'active binding');
            assert.strictEqual(varNamed(nodes, '.env_ok')!.variable.display_type, 'numeric');
            // The other views still update while a hidden object is unreadable.
            assert.ok(explorer.state && explorer.searchPath.getChildren());
            assert.ok((explorer.searchPath.getChildren() as EnvNode[]).length > 0);
            assert.ok((explorer.info.getChildren() as EnvNode[]).length > 0);
            assert.strictEqual(await session.evaluate('.env_flag'), 0, 'the active binding was never read');
        } finally {
            await explorer.setShowHidden(false);
            session.execute('rm(list = c(".env_flag", ".env_bad", ".env_active", ".env_miss", ".env_ok"), envir = globalenv())');
        }
    });

    test('expanding an object with more than 1000 parts ends in a "… N more" node', async () => {
        session.execute('env_big <- as.numeric(1:1500); env_edge <- as.numeric(1:1000)');
        const big = await waitFor('env_big listed', () => varNamed(envRoots(), 'env_big'), (n) => !!n);
        const children = (await explorer.environment.getChildren(big)) as EnvNode[];
        assert.strictEqual(children.length, 1001);
        const more = children[1000];
        assert.deepStrictEqual(more, { type: 'more', count: 500 });
        assert.strictEqual(explorer.environment.getTreeItem(more).label, '… 500 more');

        // Exactly 1000 parts are all shown, with no marker.
        const edge = await waitFor('env_edge listed', () => varNamed(envRoots(), 'env_edge'), (n) => !!n);
        const all = (await explorer.environment.getChildren(edge)) as EnvNode[];
        assert.strictEqual(all.length, 1000);
        assert.ok(all.every((n) => n.type === 'var'));
        session.execute('rm(env_big, env_edge)');
    });
});
