import * as assert from 'assert';
import * as path from 'path';
import * as vscode from 'vscode';
import { matchesFilter, rExpression } from '../../environment';
import type { EnvironmentExplorer, EnvNode } from '../../environment';
import type { Session } from '../../session';
import { extensionApi, waitFor, workspace } from './helpers';

const varNamed = (nodes: EnvNode[], name: string) =>
    nodes.find((n) => n.type === 'var' && n.variable.display_name === name) as Extract<EnvNode, { type: 'var' }> | undefined;

suite('betteR environment explorer: the live session in the side bar', () => {
    let session: Session;
    let explorer: EnvironmentExplorer;
    const envRoots = () => explorer.environment.getChildren() as EnvNode[];

    suiteSetup(async () => {
        const doc = await vscode.workspace.openTextDocument(path.join(workspace(), 'analysis.R'));
        await vscode.window.showTextDocument(doc);
        const api = await extensionApi();
        session = await api.ready();
        explorer = api.environment;
    });

    test('objects created in the console appear live, and expand into their parts', async () => {
        session.terminal!.sendText('env_df <- data.frame(a = 1:3, b = c("x", "y", "z"))\r', false);
        const node = await waitFor('env_df in the explorer', () => varNamed(envRoots(), 'env_df'), (n) => !!n);
        assert.strictEqual(node!.variable.kind, 'table');
        assert.ok(node!.variable.has_children);
        const columns = await explorer.environment.getChildren(node);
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
            assert.strictEqual((await explorer.environment.getChildren(beta)).length, 1);
            // New objects are filtered as they arrive. One top-level
            // expression, so both come in the same update from ark: the
            // console runs `a; b` as two requests, each with its own update.
            session.execute('{ flt_gamma <- 3; other_new <- 4 }');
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
        const objects = await explorer.searchPath.getChildren(stats);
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
                (await explorer.searchPath.getChildren(node)).flatMap((o) => (o.type === 'object' ? [o.name] : []));
            assert.deepStrictEqual(await objects(newer), ['dup_second']);
            assert.deepStrictEqual(await objects(older), ['dup_first']);
            // Code that refers to an object reaches the right entry too.
            const [second] = (await explorer.searchPath.getChildren(newer));
            const [first] = (await explorer.searchPath.getChildren(older));
            assert.strictEqual(await session.evaluate(rExpression(second)!), 2);
            assert.strictEqual(await session.evaluate(rExpression(first)!), 1);
        } finally {
            session.execute('detach("dup_env"); detach("dup_env")');
        }
    });

    test('a request R is too busy to take in time fails, and never runs later', async () => {
        session.execute('Sys.sleep(4)');
        // Let the console hand the sleep to R first.
        await new Promise((resolve) => setTimeout(resolve, 500));
        const started = Date.now();
        await assert.rejects(
            session.commRpc('ui', 'evaluate_code', { code: 'assign("late_request", TRUE, envir = globalenv())' }, 1_000),
            // The console's own answer, not the extension's backstop ("may still run"),
            // and marked as R being busy, which the explorer waits out.
            (err: Error) => err.name === 'RBusyError' && /stayed busy, so `evaluate_code` was not run/.test(err.message),
        );
        assert.ok(Date.now() - started < 3_000, `answered at the deadline, not when R was idle (${Date.now() - started} ms)`);
        // Answered once the sleep is over, after anything still queued.
        assert.strictEqual(await session.evaluate('exists("late_request")'), false);
    });

    test('the views show R is busy while their request waits for it, and stop once it answers', async () => {
        await explorer.refreshState();
        assert.ok(!explorer.busy, 'idle before');
        session.execute('Sys.sleep(3)');
        // Let the console hand the sleep to R first.
        await new Promise((resolve) => setTimeout(resolve, 500));
        const refreshed = explorer.refreshState(true);
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.ok(explorer.busy, 'busy while R sleeps');
        await refreshed;
        assert.ok(!explorer.busy, 'not busy once R answered');
        assert.ok(explorer.state, 'the state was read');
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

    test('removing several selected objects removes them all', async function () {
        if (process.env.BETTER_TEST_EXTENSION) {
            this.skip();
        }
        session.execute('env_m1 <- 1; env_m2 <- 2; env_m3 <- 3');
        const [a, b] = await waitFor(
            'env_m1..3 listed',
            () => [varNamed(envRoots(), 'env_m1'), varNamed(envRoots(), 'env_m2'), varNamed(envRoots(), 'env_m3')],
            (n) => n.every(Boolean),
        );
        const confirm = vscode.window.showWarningMessage;
        let prompt = '';
        (vscode.window as { showWarningMessage: unknown }).showWarningMessage = async (m: string) => ((prompt = m), 'Remove');
        try {
            await vscode.commands.executeCommand('betteR.env.remove', a, [a, b]);
        } finally {
            (vscode.window as { showWarningMessage: unknown }).showWarningMessage = confirm;
        }
        assert.match(prompt, /2 objects/);
        assert.ok(!varNamed(envRoots(), 'env_m1') && !varNamed(envRoots(), 'env_m2'), 'both gone');
        assert.ok(varNamed(envRoots(), 'env_m3'), 'the unselected one stays');
        session.execute('rm(env_m3)');
    });

    test('a stale variables list is dropped', async () => {
        session.execute('env_ver <- 1');
        await waitFor('env_ver listed', () => varNamed(envRoots(), 'env_ver'), (n) => !!n);
        const apply = (explorer as unknown as { onVariablesEvent(m: string, p: unknown, fromArk: boolean): void }).onVariablesEvent.bind(explorer);
        const current = (explorer as unknown as { variablesVersion: number }).variablesVersion;
        apply('refresh', { variables: [], length: 0, version: current - 1 }, true);
        assert.ok(varNamed(envRoots(), 'env_ver'), 'an older list was ignored');
        session.execute('rm(env_ver)');
    });

    test('a variable tooltip shows R names literally', async () => {
        session.execute('`env *tip_` <- 1');
        const node = await waitFor('env *tip_ listed', () => varNamed(envRoots(), 'env *tip_'), (n) => !!n);
        const item = explorer.environment.getTreeItem(node!);
        const text = (item.tooltip as vscode.MarkdownString).value;
        assert.ok(text.includes('\\*tip\\_'), `name escaped: ${text}`);
        session.execute('rm(`env *tip_`)');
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
        assert.strictEqual((await explorer.environment.getChildren(hidden)).length, 2);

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
        const children = await explorer.environment.getChildren(big);
        assert.strictEqual(children.length, 1001);
        const more = children[1000];
        assert.deepStrictEqual(more, { type: 'more', count: 500 });
        assert.strictEqual(explorer.environment.getTreeItem(more).label, '… 500 more');

        // Exactly 1000 parts are all shown, with no marker.
        const edge = await waitFor('env_edge listed', () => varNamed(envRoots(), 'env_edge'), (n) => !!n);
        const all = await explorer.environment.getChildren(edge);
        assert.strictEqual(all.length, 1000);
        assert.ok(all.every((n) => n.type === 'var'));
        session.execute('rm(env_big, env_edge)');
    });

    test('a refresh requested while one is running is not dropped', async () => {
        assert.ok(!(await session.evaluate<string[]>('search()')).includes('package:splines'), 'splines starts detached');
        await explorer.refreshState();
        // Holds the first state read until released, as when R takes a while to answer.
        const original = session.evaluate.bind(session);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        let held = false;
        session.evaluate = async function <T>(this: Session, code: string): Promise<T> {
            const result = await original.call(this, code);
            if (!held && code.includes('search_versions')) {
                held = true;
                await gate;
            }
            return result as T;
        };
        try {
            const first = explorer.refreshState();
            await waitFor('the first read to be held', () => held, (h) => h);
            // library() after the first read: only a second read sees it.
            await original.call(session, 'library(splines)');
            const second = explorer.refreshState();
            release();
            await Promise.all([first, second]);
            assert.ok(explorer.state!.search.includes('package:splines'), 'the later request was run');
            const attached = explorer.searchPath.getChildren() as EnvNode[];
            assert.ok(attached.some((n) => n.type === 'search' && n.name === 'package:splines'));
        } finally {
            session.evaluate = original;
            release();
            session.execute('detach("package:splines")');
        }
    });

    test('a refresh only redraws the views whose data changed', async () => {
        // Settled: nothing from earlier tests still on its way.
        await waitFor(
            'the state to settle',
            async () => (await explorer.refreshState(), explorer.state!.search),
            (search) => !search.includes('package:splines'),
        );
        await explorer.refreshState();
        const fired: string[] = [];
        const listeners = (['environment', 'searchPath', 'namespaces', 'info'] as const).map((name) =>
            explorer[name].onDidChangeTreeData(() => fired.push(name)),
        );
        try {
            await explorer.refreshState();
            assert.deepStrictEqual(fired, [], 'nothing changed, nothing redrawn');
            await session.evaluate('library(splines)');
            await explorer.refreshState();
            assert.deepStrictEqual(fired.sort(), ['info', 'namespaces', 'searchPath']);
            fired.length = 0;
            await explorer.refreshState(true);
            assert.deepStrictEqual(fired.sort(), ['environment', 'info', 'namespaces', 'searchPath'], 'forced: all four');
        } finally {
            listeners.forEach((l) => l.dispose());
            session.execute('detach("package:splines")');
        }
    });
});

// Restarts R, so it runs after the other suites (see index.ts).
suite('betteR environment explorer: after Restart R', () => {
    test('a refresh left over from the old session does not block the new one', async function () {
        const api = await extensionApi();
        const old = await api.ready();
        const explorer = api.environment;
        await explorer.refreshState();
        assert.ok(explorer.state, 'the old session is read');

        // R stops answering: the state read and another request wait for an answer that never comes.
        const send = old.ide.send.bind(old.ide);
        old.ide.send = (msg, deadline) => (msg.type === 'comm_rpc' ? { withdraw: () => false } : send(msg, deadline));
        const stuck = explorer.refreshState();
        const pending = old.evaluate('1').then(
            () => 'answered',
            (err: Error) => err.message,
        );
        await new Promise((resolve) => setTimeout(resolve, 500));

        await vscode.commands.executeCommand('betteR.restart');
        const fresh = await api.ready();
        assert.notStrictEqual(fresh, old);

        // Ending the session rejects what it still had pending, instead of leaving it for the 15 s timeout.
        assert.match(await pending, /ended/);
        await stuck;
        const started = Date.now();
        await explorer.refreshState();
        assert.ok(Date.now() - started < 10_000, 'the new session was read without waiting for the old one');
        assert.ok(explorer.state && (explorer.searchPath.getChildren() as EnvNode[]).length > 0, 'the Session views are filled');
        fresh.openConsole(true);
    });
});
