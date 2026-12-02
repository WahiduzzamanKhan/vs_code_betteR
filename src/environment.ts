import * as cp from 'child_process';
import * as vscode from 'vscode';
import { RBusyError, type Session } from './session';

/**
 * Whether an object named `name` matches the Environment view's filter:
 * case-insensitive, by substring, or by `*` / `?` wildcards when it has any.
 */
export function matchesFilter(name: string, filter: string): boolean {
    const f = filter.trim().toLowerCase();
    if (!f) {
        return true;
    }
    const n = name.toLowerCase();
    if (!/[*?]/.test(f)) {
        return n.includes(f);
    }
    const pattern = f.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    return new RegExp(`^${pattern}$`).test(n);
}

/** A variable as ark's variables comm describes it. */
export interface RVariable {
    access_key: string;
    display_name: string;
    display_value: string;
    display_type: string;
    type_info: string;
    size: number;
    kind: string;
    length: number;
    has_children: boolean;
    is_truncated: boolean;
}

export type EnvNode =
    /** An object in the environment, or a child of one; `path` is its access-key path. */
    | { type: 'var'; variable: RVariable; path: string[]; hidden: boolean }
    /** An entry on the search path (`search()`); `pos` is its 1-based position, as names can repeat. */
    | { type: 'search'; name: string; version: string; pos: number }
    /** An object in the search path entry at position `pos`, named `env`. */
    | { type: 'object'; env: string; pos: number; name: string }
    | { type: 'namespace'; name: string; version: string; attached: boolean }
    | { type: 'info'; label: string; value: string }
    | { type: 'more'; count: number };

interface SessionState {
    search: string[];
    searchVersions: string[];
    namespaces: string[];
    namespaceVersions: string[];
    rVersion: string;
    platform: string;
    wd: string;
}

interface HiddenObject {
    name: string;
    type: string;
    value: string;
    children: boolean;
}

/** R's JSON conversion makes length-1 vectors scalars and empty ones null. */
function arr<T>(v: T | T[] | null | undefined): T[] {
    return v === null || v === undefined ? [] : Array.isArray(v) ? v : [v];
}

const rString = (s: string) => JSON.stringify(s);

const RESERVED = new Set(
    'if else repeat while function for next break TRUE FALSE NULL Inf NaN NA NA_integer_ NA_real_ NA_character_ NA_complex_ in'.split(' '),
);

/** `name` as R code: backticked unless it's a syntactic name. */
export function rName(name: string): string {
    const syntactic = /^((([A-Za-z]|[.][._A-Za-z])[._A-Za-z0-9]*)|[.])$/.test(name) && !RESERVED.has(name);
    return syntactic ? name : '`' + name.replace(/\\/g, '\\\\').replace(/`/g, '\\`') + '`';
}

/** R code that refers to `node`'s object, if it has a simple one. */
export function rExpression(node: EnvNode): string | undefined {
    if (node.type === 'var' && node.path.length === 1) {
        return rName(node.variable.display_name);
    }
    if (node.type === 'object') {
        return node.env.startsWith('package:')
            ? `${node.env.slice('package:'.length)}::${rName(node.name)}`
            : `get(${rString(node.name)}, envir = as.environment(${node.pos}))`;
    }
    return undefined;
}

const STATE_CODE = `local({
  ver <- function(p) tryCatch(as.character(getNamespaceVersion(p)), error = function(e) "")
  s <- search()
  ns <- sort(loadedNamespaces())
  list(
    search = s,
    search_versions = vapply(s, function(x) if (startsWith(x, "package:")) ver(substring(x, 9)) else "", "", USE.NAMES = FALSE),
    namespaces = ns,
    namespace_versions = vapply(ns, ver, "", USE.NAMES = FALSE),
    r_version = R.version.string,
    platform = R.version$platform,
    wd = getwd()
  )
})`;

/** Hidden (dot-named) objects of the global env, which ark's variables comm leaves out. */
const HIDDEN_CODE = `local({
  e <- globalenv()
  n <- ls(e, all.names = TRUE, sorted = TRUE)
  lapply(n[startsWith(n, ".")], function(k) {
    # One object that can't be read (a failing promise, a missing-argument
    # symbol) must not fail the whole list, and an active binding runs code.
    tryCatch({
      if (bindingIsActive(k, e)) {
        list(name = k, type = "active binding", value = "", children = FALSE)
      } else {
        x <- get(k, envir = e)
        v <- tryCatch(paste(trimws(utils::capture.output(utils::str(x, max.level = 0, give.attr = FALSE, give.head = FALSE, vec.len = 3))), collapse = " "), error = function(err) "")
        list(name = k, type = class(x)[[1]], value = substr(v, 1, 200), children = (is.list(x) || is.environment(x) || isS4(x)) && length(x) > 0)
      }
    }, error = function(err) list(name = k, type = "<error>", value = substr(conditionMessage(err), 1, 200), children = FALSE))
  })
})`;

/** The most children ark returns when it inspects an object. */
const INSPECT_LIMIT = 1000;

/** The explorer's views, in the order of `EnvironmentExplorer.views`. */
const VIEW_IDS = ['betteR.environment', 'betteR.searchPath', 'betteR.namespaces', 'betteR.sessionInfo'] as const;

/** How long R has to keep the views waiting before they show it's busy, so a quick refresh doesn't flicker. */
const BUSY_DELAY_MS = 300;

const KIND_ICONS: Record<string, string> = {
    boolean: 'symbol-boolean',
    bytes: 'file-binary',
    class: 'symbol-class',
    collection: 'symbol-array',
    empty: 'circle-slash',
    function: 'symbol-method',
    map: 'symbol-structure',
    number: 'symbol-number',
    string: 'symbol-string',
    table: 'table',
    lazy: 'clock',
    connection: 'plug',
};

const formatMemory = (n: number | undefined) => (n === undefined ? '' : formatBytes(n));

function formatBytes(n: number): string {
    if (n < 1024) {
        return `${n} B`;
    }
    const units = ['KB', 'MB', 'GB', 'TB'];
    let v = n / 1024;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
        v /= 1024;
        i++;
    }
    return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

/**
 * Memory of a process in bytes: resident set size from `ps` on macOS and
 * Linux, working set from `tasklist` on Windows. Undefined if unknown.
 */
function processMemory(pid: number): Promise<number | undefined> {
    const [command, args, parse] =
        process.platform === 'win32'
            ? ['tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], parseTasklistMemory]
            : ['ps', ['-o', 'rss=', '-p', String(pid)], (out: string) => Number(out.trim()) || undefined];
    return new Promise((resolve) =>
        cp.execFile(command, args, { windowsHide: true }, (err, out) => {
            const kb = err ? undefined : parse(out);
            resolve(kb === undefined ? undefined : kb * 1024);
        }),
    );
}

/**
 * The "Mem Usage" column (KB) of `tasklist /FO CSV /NH` output, e.g.
 * `"better.exe","1234","Console","1","123,456 K"`. Its thousands separator
 * and unit depend on the locale (`123.456 K`, `123 456 Ko`), so only digits
 * count. When no process matches, tasklist prints an `INFO:` line instead.
 */
export function parseTasklistMemory(out: string): number | undefined {
    const line = out.split(/\r?\n/).find((l) => l.startsWith('"'));
    const columns = line?.slice(1, -1).split('","');
    const kb = columns && columns.length >= 5 ? Number(columns[columns.length - 1].replace(/\D/g, '')) : NaN;
    return kb > 0 ? kb : undefined;
}

class Provider implements vscode.TreeDataProvider<EnvNode> {
    private readonly changes = new vscode.EventEmitter<EnvNode | undefined>();
    readonly onDidChangeTreeData = this.changes.event;

    constructor(
        private readonly item: (node: EnvNode) => vscode.TreeItem,
        private readonly roots: () => EnvNode[] | Promise<EnvNode[]>,
        /** Without it, nodes have no children. */
        private readonly children: (node: EnvNode) => Promise<EnvNode[]> = async () => [],
    ) {}

    refresh(): void {
        this.changes.fire(undefined);
    }

    getTreeItem(node: EnvNode): vscode.TreeItem {
        return this.item(node);
    }

    getChildren(node?: EnvNode): EnvNode[] | Promise<EnvNode[]> {
        return node ? this.children(node) : this.roots();
    }

    dispose(): void {
        this.changes.dispose();
    }
}

/**
 * The R environment explorer in the secondary side bar: objects in the global
 * env (or the debug frame while R is paused) from ark's variables comm, the
 * search path, loaded namespaces and session info. The last three, and hidden
 * objects, are read with silent `evaluate_code` requests after each prompt.
 */
export class EnvironmentExplorer implements vscode.Disposable {
    /** Objects in the selected environment, sorted by name; undefined until ark first reports. */
    variables: RVariable[] | undefined;
    hidden: HiddenObject[] = [];
    state: SessionState | undefined;
    memory: number | undefined;
    showHidden = false;
    /** Shows only top-level objects whose names match; see `matchesFilter`. */
    filter = '';
    /** R is at a browser prompt, so ark reports the debug frame's objects. */
    browsing = false;
    /** The newest `version` of ark's variables that has been applied. */
    private variablesVersion = -1;
    private session: Session | undefined;
    private sessionListeners: vscode.Disposable[] = [];
    private stateTimer: NodeJS.Timeout | undefined;
    private stale = true;
    /**
     * The state refresh in progress, and what was asked of it meanwhile. A new
     * session replaces it, so a refresh left over from the old one can't block
     * the new session's.
     */
    private refreshing: { session: Session; done: Promise<void> } | undefined;
    private rerun = false;
    private rerunAll = false;
    private memoryRead: Promise<void> | undefined;
    /** Requests to R from these views that haven't been answered. */
    private inFlight = 0;
    /** A request failed because R was busy, and R hasn't been asked again since. */
    private waitingForR = false;
    /** Counts sessions, so requests to an old one don't count towards the new one's busy state. */
    private sessionGeneration = 0;
    private busyTimer: NodeJS.Timeout | undefined;
    /** Ends the views' progress bars; set while they show. */
    private endBusy: (() => void) | undefined;
    /**
     * Names removed with `delete` that ark hasn't reported gone yet. `variables`
     * keeps them, as ark's updates are diffs against its own list; they're only
     * left out of what's shown.
     */
    private readonly deleted = new Set<string>();
    readonly environment: Provider;
    readonly searchPath: Provider;
    readonly namespaces: Provider;
    readonly info: Provider;
    private readonly views: vscode.TreeView<EnvNode>[];
    private readonly disposables: vscode.Disposable[] = [];

    constructor(private readonly output: vscode.LogOutputChannel) {
        const item = (node: EnvNode) => this.treeItem(node);
        this.environment = new Provider(
            item,
            () => this.environmentRoots(),
            (node) => this.inspect(node),
        );
        this.searchPath = new Provider(
            item,
            () =>
                (this.state?.search ?? []).map((name, i) => ({
                    type: 'search',
                    name,
                    version: this.state!.searchVersions[i] ?? '',
                    pos: i + 1,
                })),
            (node) => this.searchChildren(node),
        );
        this.namespaces = new Provider(item, () => {
            const attached = new Set(this.state?.search ?? []);
            return (this.state?.namespaces ?? []).map((name, i) => ({
                type: 'namespace',
                name,
                version: this.state!.namespaceVersions[i] ?? '',
                attached: attached.has(`package:${name}`),
            }));
        });
        this.info = new Provider(item, () => this.infoRoots());
        this.views = [
            vscode.window.createTreeView(VIEW_IDS[0], { treeDataProvider: this.environment, showCollapseAll: true, canSelectMany: true }),
            vscode.window.createTreeView(VIEW_IDS[1], { treeDataProvider: this.searchPath, showCollapseAll: true }),
            vscode.window.createTreeView(VIEW_IDS[2], { treeDataProvider: this.namespaces }),
            vscode.window.createTreeView(VIEW_IDS[3], { treeDataProvider: this.info }),
        ];
        for (const view of this.views) {
            this.disposables.push(
                view,
                view.onDidChangeVisibility(({ visible }) => {
                    if (visible && this.stale) {
                        this.scheduleStateRefresh(0);
                    }
                    if (visible && view === this.views[3]) {
                        void this.updateMemory();
                    }
                }),
            );
        }
        this.disposables.push(this.environment, this.searchPath, this.namespaces, this.info);
        void vscode.commands.executeCommand('setContext', 'betteR.showHidden', false);
        void vscode.commands.executeCommand('setContext', 'betteR.envFiltered', false);
        this.updateMessages();
    }

    /** Follows a (new) session: R was started or restarted. */
    attach(session: Session | undefined): void {
        this.sessionListeners.forEach((d) => d.dispose());
        this.session = session;
        this.sessionGeneration++;
        this.inFlight = 0;
        this.waitingForR = false;
        this.updateBusy();
        // A refresh that was waiting on the old session is of no use to the new one.
        this.refreshing = undefined;
        this.rerun = false;
        this.rerunAll = false;
        this.variables = undefined;
        this.deleted.clear();
        this.hidden = [];
        this.state = undefined;
        this.memory = undefined;
        this.browsing = false;
        this.variablesVersion = -1;
        this.sessionListeners = session
            ? [
                  session.onVariablesEvent((e) => this.onVariablesEvent(e.method, e.params)),
                  session.onPromptState((p) => {
                      this.browsing = /^Browse\[\d+\]>/.test(p.input_prompt);
                      this.updateMessages();
                      this.scheduleStateRefresh();
                  }),
              ]
            : [];
        this.refreshAll();
        if (session) {
            this.scheduleStateRefresh(0);
        }
    }

    /**
     * `fromArk`: pushed by ark after an execution, rather than our own `list`.
     * Ark doesn't rescan after `delete`, and `list` returns its last scan, so
     * deleted names are hidden here until ark's next update reports them gone.
     */
    private onVariablesEvent(method: string, params: unknown, fromArk = true): void {
        // A `list` reply can arrive after a newer event from the same chunk.
        const version = (params as { version?: unknown } | undefined)?.version;
        if (typeof version === 'number') {
            if (version < this.variablesVersion) {
                return;
            }
            this.variablesVersion = version;
        }
        if (fromArk) {
            this.deleted.clear();
            // Ark sends this once R is free again: re-read what a busy R couldn't answer.
            if (this.waitingForR) {
                this.scheduleStateRefresh(0);
            }
        }
        let changed = true;
        if (method === 'refresh') {
            this.variables = arr((params as { variables: RVariable[] }).variables);
        } else if (method === 'update') {
            const { assigned, removed } = params as { assigned: RVariable[]; removed: string[] };
            changed = arr(assigned).length + arr(removed).length > 0;
            const byKey = new Map((this.variables ?? []).map((v) => [v.access_key, v]));
            for (const key of arr(removed)) {
                byKey.delete(key);
            }
            for (const v of arr(assigned)) {
                byKey.set(v.access_key, v);
            }
            this.variables = [...byKey.values()].sort((a, b) => (a.display_name < b.display_name ? -1 : a.display_name > b.display_name ? 1 : 0));
        } else {
            return;
        }
        this.updateMessages();
        this.environment.refresh();
        // The `.GlobalEnv` entry of the search path lists these objects too. Other
        // entries only change with the search path itself, which refreshState sees.
        if (changed) {
            this.searchPath.refresh();
        }
    }

    /**
     * Stops hiding deleted names that R has bound again. Ark only reports a
     * change when a binding's value is a different object, so re-creating an
     * object with the same value (`x <- NULL`) sends nothing, and the name
     * would stay hidden for good.
     */
    private async reconcileDeleted(session: Session): Promise<void> {
        if (!this.deleted.size || this.browsing) {
            return;
        }
        const names = [...this.deleted];
        try {
            const exist = arr(
                await this.track(session.evaluate<boolean[] | boolean>(
                    `vapply(c(${names.map(rString).join(', ')}), exists, NA, envir = globalenv(), inherits = FALSE, USE.NAMES = FALSE)`,
                )),
            );
            if (session === this.session) {
                names.forEach((name, i) => exist[i] && this.deleted.delete(name));
            }
        } catch {
            // The names stay hidden until ark's next update or the next prompt.
        }
    }

    /** The objects ark lists, without those just removed. */
    private get listedVariables(): RVariable[] {
        return (this.variables ?? []).filter((v) => !this.deleted.has(v.access_key));
    }

    private get anyVisible(): boolean {
        return this.views.some((v) => v.visible);
    }

    /** Re-reads the search path, namespaces, session info and hidden objects, once R is back at a prompt. */
    private scheduleStateRefresh(delay = 250): void {
        this.stale = true;
        clearTimeout(this.stateTimer);
        this.stateTimer = setTimeout(() => {
            if (this.anyVisible) {
                void this.refreshState();
            }
        }, delay);
    }

    /**
     * Re-reads the state and redraws the views whose data changed, or all of
     * them with `all`. One request at a time: asking during one makes it read
     * again once it's done, and the returned promise covers that too.
     */
    refreshState(all = false): Promise<void> {
        const session = this.session;
        if (!session) {
            return Promise.resolve();
        }
        if (this.refreshing) {
            this.rerun = true;
            this.rerunAll ||= all;
            return this.refreshing.done;
        }
        this.rerunAll = all;
        const current = { session, done: Promise.resolve() };
        this.refreshing = current;
        current.done = (async () => {
            try {
                do {
                    this.rerun = false;
                    const redrawAll = this.rerunAll;
                    this.rerunAll = false;
                    await this.readState(session, redrawAll);
                } while (this.rerun && session === this.session);
            } finally {
                if (this.refreshing === current) {
                    this.refreshing = undefined;
                }
            }
        })();
        return current.done;
    }

    private async readState(session: Session, redrawAll: boolean): Promise<void> {
        this.stale = false;
        try {
            const raw = await this.track(session.evaluate<Record<string, unknown>>(STATE_CODE));
            // Apart from the state: a hidden object R can't describe mustn't freeze the other views.
            let hidden = this.hidden;
            if (!this.showHidden || this.browsing) {
                hidden = [];
            } else {
                try {
                    hidden = arr(await this.track(session.evaluate<HiddenObject[] | HiddenObject>(HIDDEN_CODE)));
                } catch {
                    this.stale = true;
                }
            }
            if (session !== this.session) {
                return;
            }
            const before = this.state;
            const state: SessionState = {
                search: arr(raw.search as string[]),
                searchVersions: arr(raw.search_versions as string[]),
                namespaces: arr(raw.namespaces as string[]),
                namespaceVersions: arr(raw.namespace_versions as string[]),
                rVersion: typeof raw.r_version === 'string' ? raw.r_version : '',
                platform: typeof raw.platform === 'string' ? raw.platform : '',
                wd: typeof raw.wd === 'string' ? raw.wd : '',
            };
            const hiddenChanged = JSON.stringify(hidden) !== JSON.stringify(this.hidden);
            this.state = state;
            this.hidden = hidden;
            const deletedBefore = this.deleted.size;
            await this.reconcileDeleted(session);
            if (session !== this.session) {
                return;
            }
            // Each tree re-reads what it shows when redrawn (expanded entries run `ls()` or `inspect`),
            // so only the ones whose data changed are.
            const differs = (pick: (s: SessionState) => unknown) => !before || JSON.stringify(pick(before)) !== JSON.stringify(pick(state));
            this.updateMessages();
            if (redrawAll || hiddenChanged || this.deleted.size !== deletedBefore) {
                this.environment.refresh();
            }
            if (redrawAll || differs((s) => [s.search, s.searchVersions])) {
                this.searchPath.refresh();
            }
            if (redrawAll || differs((s) => [s.namespaces, s.namespaceVersions, s.search])) {
                this.namespaces.refresh();
            }
            if (redrawAll || differs((s) => [s.rVersion, s.platform, s.wd, s.namespaces.length, s.search.filter((e) => e.startsWith('package:')).length])) {
                this.info.refresh();
            }
            // Not awaited: reading it mustn't hold up the next refresh.
            void this.updateMemory();
        } catch (err) {
            // R is busy or the console isn't connected yet; the next prompt retries.
            this.output.debug(`Couldn't read the R session's state: ${err instanceof Error ? err.message : String(err)}`);
            if (session === this.session) {
                this.stale = true;
            }
        }
    }

    /** Reads the R process's memory, if the Session view shows it; one `ps` at a time. */
    private updateMemory(): Promise<void> {
        const session = this.session;
        const pid = session?.kernel.pid;
        if (!session || !pid || !this.views[3].visible) {
            return Promise.resolve();
        }
        this.memoryRead ??= processMemory(pid)
            .then((memory) => {
                if (session === this.session && formatMemory(memory) !== formatMemory(this.memory)) {
                    this.memory = memory;
                    this.info.refresh();
                }
            })
            .finally(() => {
                this.memoryRead = undefined;
            });
        return this.memoryRead;
    }

    /** Re-reads everything, including the full variable list. */
    async refresh(): Promise<void> {
        const session = this.session;
        if (!session) {
            return;
        }
        try {
            const list = await this.track(session.commRpc<{ variables: RVariable[] }>('variables', 'list'));
            if (session === this.session) {
                this.onVariablesEvent('refresh', list, false);
            }
        } catch (err) {
            // Shown as stale; the next prompt updates it.
            this.output.warn(`Couldn't refresh the variables: ${err instanceof Error ? err.message : String(err)}`);
        }
        await this.refreshState(true);
    }

    async setShowHidden(show: boolean): Promise<void> {
        this.showHidden = show;
        await vscode.commands.executeCommand('setContext', 'betteR.showHidden', show);
        if (!show) {
            this.hidden = [];
            this.environment.refresh();
        }
        await this.refreshState(true);
    }

    setFilter(filter: string): void {
        this.filter = filter.trim();
        void vscode.commands.executeCommand('setContext', 'betteR.envFiltered', !!this.filter);
        this.updateMessages();
        this.environment.refresh();
    }

    /**
     * Asks for a filter, applying it as it's typed. Escape restores the one
     * there was before; an empty filter shows everything.
     */
    async promptFilter(): Promise<void> {
        const previous = this.filter;
        const input = vscode.window.createInputBox();
        input.title = 'Filter R Environment';
        input.placeholder = 'Object name, or a pattern such as df_* (case-insensitive)';
        input.value = previous;
        let accepted = false;
        await new Promise<void>((resolve) => {
            input.onDidChangeValue((v) => this.setFilter(v));
            input.onDidAccept(() => {
                accepted = true;
                input.hide();
            });
            input.onDidHide(() => resolve());
            input.show();
        });
        input.dispose();
        if (!accepted) {
            this.setFilter(previous);
        }
    }

    /** Opens a data frame (or other table) in the data explorer. */
    async view(node: EnvNode): Promise<void> {
        if (node.type !== 'var' || !this.session) {
            return;
        }
        await this.track(this.session.commRpc('variables', 'view', { path: node.path }));
    }

    async remove(nodes: EnvNode[]): Promise<void> {
        const names = nodes.flatMap((n) => (n.type === 'var' && n.path.length === 1 ? [n.variable.access_key] : []));
        if (!names.length || !this.session) {
            return;
        }
        const what = names.length === 1 ? `'${names[0]}'` : `${names.length} objects`;
        const choice = await vscode.window.showWarningMessage(`Remove ${what} from the R environment?`, { modal: true }, 'Remove');
        if (choice !== 'Remove') {
            return;
        }
        await this.track(this.session.commRpc('variables', 'delete', { names }));
        for (const name of names) {
            this.deleted.add(name);
        }
        await this.refresh();
    }

    async clear(): Promise<void> {
        if (!this.session) {
            return;
        }
        const where = this.browsing ? 'the debug frame' : 'the global environment';
        const includeHidden = this.showHidden && !this.browsing;
        const hidden = includeHidden ? ', including hidden objects' : '';
        const choice = await vscode.window.showWarningMessage(
            `Remove all objects from ${where}${hidden}?`,
            { modal: true },
            'Clear',
        );
        if (choice !== 'Clear') {
            return;
        }
        await this.track(this.session.commRpc('variables', 'clear', { include_hidden_objects: includeHidden }));
        await this.refresh();
    }

    private environmentRoots(): EnvNode[] {
        return this.allEnvironmentRoots().filter((n) => n.type !== 'var' || matchesFilter(n.variable.display_name, this.filter));
    }

    private allEnvironmentRoots(): EnvNode[] {
        const visible: EnvNode[] = this.listedVariables.map((variable) => ({
            type: 'var',
            variable,
            path: [variable.access_key],
            hidden: false,
        }));
        if (!this.showHidden || this.browsing) {
            return visible;
        }
        const hidden: EnvNode[] = this.hidden.map((h) => ({
            type: 'var',
            hidden: true,
            path: [h.name],
            variable: {
                access_key: h.name,
                display_name: h.name,
                display_value: h.value,
                display_type: h.type,
                type_info: h.type,
                size: 0,
                kind: 'other',
                length: 0,
                has_children: h.children,
                is_truncated: false,
            },
        }));
        return [...hidden, ...visible];
    }

    private async inspect(node: EnvNode): Promise<EnvNode[]> {
        if (node.type !== 'var' || !this.session) {
            return [];
        }
        try {
            const reply = await this.track(
                this.session.commRpc<{ children: RVariable[]; length: number }>('variables', 'inspect', { path: node.path }),
            );
            const children = arr(reply.children);
            const nodes: EnvNode[] = children.map((variable) => ({
                type: 'var',
                variable,
                path: [...node.path, variable.access_key],
                hidden: false,
            }));
            // Ark's `length` is only the number of children it returned, so the object's own length says how many there are.
            const total = Math.max(reply.length, node.variable.length);
            if (children.length >= INSPECT_LIMIT && total > children.length) {
                nodes.push({ type: 'more', count: total - children.length });
            }
            return nodes;
        } catch (err) {
            return [{ type: 'info', label: 'Could not inspect', value: (err as Error).message }];
        }
    }

    private async searchChildren(node: EnvNode): Promise<EnvNode[]> {
        if (node.type !== 'search' || !this.session) {
            return [];
        }
        try {
            const names = arr(
                await this.track(this.session.evaluate<string[] | string>(`ls(as.environment(${node.pos}), sorted = TRUE)`)),
            );
            return names.map((name) => ({ type: 'object', env: node.name, pos: node.pos, name }));
        } catch (err) {
            return [{ type: 'info', label: 'Could not list', value: (err as Error).message }];
        }
    }

    private infoRoots(): EnvNode[] {
        const s = this.state;
        if (!s) {
            return [];
        }
        const nodes: EnvNode[] = [
            { type: 'info', label: 'R version', value: s.rVersion },
            { type: 'info', label: 'Platform', value: s.platform },
            { type: 'info', label: 'Working directory', value: s.wd },
        ];
        if (this.memory !== undefined) {
            nodes.push({ type: 'info', label: 'Memory (R process)', value: formatBytes(this.memory) });
        }
        nodes.push(
            { type: 'info', label: 'Attached packages', value: String(s.search.filter((e) => e.startsWith('package:')).length) },
            { type: 'info', label: 'Loaded namespaces', value: String(s.namespaces.length) },
        );
        if (this.session?.kernel.pid) {
            nodes.push({ type: 'info', label: 'Process ID', value: String(this.session.kernel.pid) });
        }
        return nodes;
    }

    private treeItem(node: EnvNode): vscode.TreeItem {
        switch (node.type) {
            case 'var': {
                const v = node.variable;
                const item = new vscode.TreeItem(
                    v.display_name,
                    v.has_children ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
                );
                item.id = `var:${node.hidden ? 'hidden:' : ''}${JSON.stringify(node.path)}`;
                item.description = v.display_value;
                item.iconPath = new vscode.ThemeIcon(KIND_ICONS[v.kind] ?? 'symbol-variable');
                const tooltip = new vscode.MarkdownString();
                tooltip.appendMarkdown('**').appendText(v.display_name).appendMarkdown('** · ').appendText(v.type_info || v.display_type);
                if (v.size) {
                    tooltip.appendMarkdown(`  \nSize: ${formatBytes(v.size)}`);
                }
                if (v.display_value) {
                    tooltip.appendMarkdown('\n\n');
                    tooltip.appendCodeblock(v.display_value + (v.is_truncated ? ' …' : ''), 'r');
                }
                item.tooltip = tooltip;
                item.contextValue = (node.path.length === 1 ? 'rTopVariable' : 'rChildVariable') + (v.kind === 'table' ? 'Table' : '');
                return item;
            }
            case 'search': {
                const item = new vscode.TreeItem(node.name, vscode.TreeItemCollapsibleState.Collapsed);
                item.id = `search:${node.pos}:${node.name}`;
                item.description = node.version;
                item.iconPath = new vscode.ThemeIcon(node.name.startsWith('package:') ? 'package' : 'symbol-namespace');
                item.contextValue = 'rSearchEntry';
                return item;
            }
            case 'object': {
                const item = new vscode.TreeItem(node.name);
                item.id = `object:${node.pos}:${node.env}:${node.name}`;
                item.iconPath = new vscode.ThemeIcon('symbol-field');
                item.tooltip = rExpression(node);
                item.contextValue = 'rSearchObject';
                return item;
            }
            case 'namespace': {
                const item = new vscode.TreeItem(node.name);
                item.id = `ns:${node.name}`;
                item.description = node.attached ? `${node.version} · attached` : node.version;
                item.iconPath = new vscode.ThemeIcon(node.attached ? 'package' : 'library');
                item.contextValue = 'rNamespace';
                return item;
            }
            case 'info': {
                const item = new vscode.TreeItem(node.label);
                item.description = node.value;
                item.tooltip = `${node.label}: ${node.value}`;
                item.contextValue = 'rInfo';
                return item;
            }
            case 'more': {
                const item = new vscode.TreeItem(`… ${node.count} more`);
                item.tooltip = 'Not shown: too many entries';
                return item;
            }
        }
    }

    /** Whether the views are waiting for R: a request is unanswered, or R was too busy for the last one. */
    get busy(): boolean {
        return !!this.session && (this.inFlight > 0 || this.waitingForR);
    }

    /** Counts `request` as one the views wait for until it settles; a busy R's refusal keeps them waiting. */
    private track<T>(request: Promise<T>): Promise<T> {
        const generation = this.sessionGeneration;
        this.inFlight++;
        this.waitingForR = false;
        this.updateBusy();
        const settle = (busyFailure: boolean) => {
            if (generation !== this.sessionGeneration) {
                return;
            }
            this.inFlight--;
            if (busyFailure) {
                this.waitingForR = true;
            }
            this.updateBusy();
        };
        request.then(
            () => settle(false),
            (err: unknown) => settle(err instanceof RBusyError),
        );
        return request;
    }

    /** Shows a progress bar on the views while R keeps them waiting longer than `BUSY_DELAY_MS`. */
    private updateBusy(): void {
        if (!this.busy) {
            clearTimeout(this.busyTimer);
            this.busyTimer = undefined;
            this.endBusy?.();
            this.endBusy = undefined;
            return;
        }
        if (this.endBusy || this.busyTimer) {
            return;
        }
        this.busyTimer = setTimeout(() => {
            this.busyTimer = undefined;
            if (!this.busy) {
                return;
            }
            const done = new Promise<void>((resolve) => (this.endBusy = resolve));
            for (const id of VIEW_IDS) {
                void vscode.window.withProgress({ location: { viewId: id } }, () => done);
            }
        }, BUSY_DELAY_MS);
    }

    private updateMessages(): void {
        const [env, search, ns, info] = this.views;
        const waiting = this.session ? 'Waiting for the R console…' : 'The R session is not running.';
        const any = this.listedVariables.length > 0 || (this.showHidden && !this.browsing && this.hidden.length > 0);
        env.message =
            this.variables === undefined
                ? waiting
                : !any
                  ? 'The environment is empty.'
                  : this.filter && !this.environmentRoots().length
                    ? `No objects match '${this.filter}'.`
                    : undefined;
        const where = this.variables === undefined ? undefined : this.browsing ? 'Debug frame' : 'Global';
        env.description = this.filter ? `${where ? `${where} · ` : ''}filter: ${this.filter}` : where;
        for (const view of [search, ns, info]) {
            view.message = this.state ? undefined : waiting;
        }
    }

    private refreshAll(): void {
        this.updateMessages();
        this.environment.refresh();
        this.searchPath.refresh();
        this.namespaces.refresh();
        this.info.refresh();
    }

    /** Text to copy for `node`: an object's name, or an info row's value. */
    static copyText(node: EnvNode): string | undefined {
        switch (node.type) {
            case 'var':
                return node.path.length === 1 ? rName(node.variable.display_name) : node.variable.display_name;
            case 'object':
                return rExpression(node);
            case 'search':
            case 'namespace':
                return node.name;
            case 'info':
                return node.value;
            default:
                return undefined;
        }
    }

    dispose(): void {
        clearTimeout(this.stateTimer);
        clearTimeout(this.busyTimer);
        this.endBusy?.();
        this.sessionListeners.forEach((d) => d.dispose());
        this.disposables.forEach((d) => d.dispose());
    }
}
