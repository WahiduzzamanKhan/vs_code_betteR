import * as vscode from 'vscode';
import { ArkDapBridge } from './dap';
import { ConsoleNeeded, SettingProblem } from './compat';
import { offerInstall } from './install';
import { EnvironmentExplorer, EnvNode, rExpression } from './environment';
import { endedCleanly, Session, trackConsoleFocus } from './session';
import { settingChange } from './consoleSettings';
import { RIG_INSTALL_URL, RigVersion, rHomeOfFolder, rHomeOf, rigList, sameRHome } from './rig';

/** Returned from `activate`; used by the integration tests. */
export interface BetteRApi {
    ready(): Promise<Session>;
    environment: EnvironmentExplorer;
}

/**
 * The latest start, or restart (stop, then start). Only ever replaced by the
 * next one, which awaits it first, so starts never overlap and no session is
 * left running unseen.
 */
let current: Promise<Session> | undefined;
/** The started session, for synchronous callers (debug adapter, documents). */
let active: Session | undefined;

export function activate(context: vscode.ExtensionContext): BetteRApi {
    const output = vscode.window.createOutputChannel('betteR', { log: true });
    const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    status.command = 'betteR.selectRVersion';
    const explorer = new EnvironmentExplorer(output);
    context.subscriptions.push(output, status, explorer, trackConsoleFocus());

    const setStatus = (text: string, tooltip: string) => {
        status.text = text;
        status.tooltip = tooltip;
        status.show();
    };

    /**
     * Registers a command. Every failure is logged and shown as `betteR: …`.
     * A session that failed to start was already reported, so `withSession`
     * doesn't pass that failure on.
     */
    const command = <A extends unknown[]>(id: string, run: (...args: A) => unknown): vscode.Disposable =>
        vscode.commands.registerCommand(id, async (...args: unknown[]) => {
            try {
                await run(...(args as A));
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                output.error(`${id}: ${message}`);
                void vscode.window.showErrorMessage(`betteR: ${message}`);
            }
        });

    const onUnexpectedExit = (session: Session, code: number | null, signal: NodeJS.Signals | null) => {
        if (active === session) {
            active = undefined;
        }
        if (endedCleanly(code, signal)) {
            // R quit (`q()`): not a crash, so no reason, warning or kept log.
            setStatus('$(debug-disconnect) R', 'R session ended');
            explorer.attach(undefined);
            output.info('R session ended.');
            void vscode.window
                .showInformationMessage('The R session ended.', 'Restart R')
                .then((choice) => choice && vscode.commands.executeCommand('betteR.restart'));
            void session.dispose();
            return;
        }
        const reason = session.exitReason();
        setStatus('$(debug-disconnect) R', reason ? `R session ended: ${reason}` : 'R session ended');
        explorer.attach(undefined);
        if (reason) {
            output.error(`R session ended: ${reason}`);
        }
        void vscode.window
            .showWarningMessage(reason ? `The R session ended: ${reason}` : 'The R session ended.', 'Restart R')
            .then((choice) => choice && vscode.commands.executeCommand('betteR.restart'));
        // Keep the console terminal: it holds the crash's last output. Restart closes it.
        void session.dispose(true);
    };

    /** Starts a session, showing how it went; the promise rejects if it failed. */
    const start = (): Promise<Session> => {
        setStatus('$(loading~spin) R', 'Starting R session…');
        const starting = Session.start(context, output, onUnexpectedExit);
        starting.then(
            (session) => {
                active = session;
                // Before the console opens, so the explorer gets ark's first variable list.
                explorer.attach(session);
                setStatus('$(terminal) R', `R session (ark) — ${session.connectionFile}\nClick to select the R version.`);
                // The version is known a moment later (it asks R); the status keeps `R` till then.
                void session.rVersion.then((version) => {
                    if (version && active === session) {
                        setStatus(`$(terminal) R ${version}`, `R ${version} (ark) — ${session.connectionFile}\nClick to select the R version.`);
                    }
                });
                if (vscode.workspace.getConfiguration('betteR').get<boolean>('openConsoleOnStart')) {
                    session.openConsole(true);
                }
            },
            (err: Error) => {
                setStatus('$(error) R', err.message);
                output.error(`Failed to start R session: ${err.message}`);
                if (err instanceof ConsoleNeeded) {
                    void offerInstall(err.message, err.kind);
                } else if (err instanceof SettingProblem) {
                    void vscode.window.showErrorMessage(err.message, 'Open Settings').then((choice) => {
                        if (choice) {
                            void vscode.commands.executeCommand('workbench.action.openSettings', `betteR.${err.setting}`);
                        }
                    });
                } else {
                    void vscode.window.showErrorMessage(`betteR: ${err.message}`);
                }
            },
        );
        return starting;
    };

    /** Stops the session, if any, then starts a new one. */
    const restart = (): Promise<Session> => {
        const previous = current;
        active = undefined;
        explorer.attach(undefined);
        current = (async () => {
            const old = await previous?.catch(() => undefined);
            await old?.dispose();
            old?.closeTerminal();
            return start();
        })();
        return current;
    };

    /**
     * The running session. Starts one if the last start failed or R has
     * died, unless another caller already has: then that start is this one's.
     */
    const session = async (): Promise<Session> => {
        const latest = current;
        const s = await latest?.catch(() => undefined);
        if (s?.isRunning) {
            return s;
        }
        return current === latest ? restart() : current!;
    };

    /**
     * A command that needs the session. A failed start was already shown
     * (status bar, notification), so it isn't reported again as the command
     * failing.
     */
    const withSession =
        <A extends unknown[]>(run: (s: Session, ...args: A) => unknown) =>
        async (...args: A) => {
            const s = await session().catch(() => undefined);
            return s && run(s, ...args);
        };

    // Set while the picker applies a choice itself, so the setting-change prompt doesn't ask again.
    let applyingVersion = false;

    /** Saves `betteR.rVersion` (per workspace when a folder is open) and restarts R with it. */
    const applyRVersion = async (value: string) => {
        const config = vscode.workspace.getConfiguration('betteR');
        const target = vscode.workspace.workspaceFolders?.length
            ? vscode.ConfigurationTarget.Workspace
            : vscode.ConfigurationTarget.Global;
        applyingVersion = true;
        try {
            await config.update('rVersion', value, target);
        } finally {
            applyingVersion = false;
        }
        const hadConsole = active?.terminal !== undefined && active.terminal.exitStatus === undefined;
        // A failed start was already shown.
        const restarted = await restart().catch(() => undefined);
        if (hadConsole) {
            restarted?.openConsole();
        }
    };

    const selectRVersion = async () => {
        const versions: RigVersion[] | undefined = await rigList();
        const inUse = active?.selection?.rHome;
        const configured = vscode.workspace.getConfiguration('betteR').get<string>('rVersion') ?? '';
        type Item = vscode.QuickPickItem & { action: 'rig' | 'browse' | 'install' | 'default'; value?: string };
        const items: Item[] = [];
        for (const v of versions ?? []) {
            const home = rHomeOf(v);
            const using = inUse !== undefined && home !== undefined && sameRHome(home, inUse);
            items.push({
                label: `${using ? '$(check) ' : ''}R ${v.version || v.name}`,
                description: [v.name, v.default ? 'rig default' : '', using ? 'in use' : ''].filter(Boolean).join(', '),
                detail: home ?? `${v.path} (R not found)`,
                action: 'rig',
                value: v.name,
            });
        }
        if (configured) {
            items.push({ label: '$(discard) Use the default R', description: 'clears betteR.rVersion', action: 'default' });
        }
        items.push({ label: '$(folder-opened) Browse for an R installation…', action: 'browse' });
        if (!versions) {
            items.push({ label: '$(link-external) Install rig to list R versions…', description: RIG_INSTALL_URL, action: 'install' });
        }
        const pick = await vscode.window.showQuickPick(items, {
            title: 'betteR: Select R Version',
            placeHolder: versions ? 'The R the session runs (from rig)' : 'rig was not found; browse for an R installation',
        });
        if (!pick) {
            return;
        }
        if (pick.action === 'install') {
            await vscode.env.openExternal(vscode.Uri.parse(RIG_INSTALL_URL));
        } else if (pick.action === 'default') {
            await applyRVersion('');
        } else if (pick.action === 'rig' && pick.value) {
            await applyRVersion(pick.value);
        } else if (pick.action === 'browse') {
            const folder = await vscode.window.showOpenDialog({
                canSelectFolders: true,
                canSelectFiles: false,
                canSelectMany: false,
                title: 'Select an R installation folder (R_HOME)',
            });
            if (!folder?.[0]) {
                return;
            }
            const home = rHomeOfFolder(folder[0].fsPath);
            if (!home) {
                void vscode.window.showErrorMessage(`betteR: no R found in ${folder[0].fsPath} (expected bin/R or bin/R.exe inside it).`);
                return;
            }
            await applyRVersion(folder[0].fsPath);
        }
    };

    context.subscriptions.push(
        command('betteR.openConsole', withSession((s) => s.openConsole())),
        command('betteR.showPlots', withSession((s) => s.plots.show())),
        command(
            'betteR.helpAtCursor',
            withSession(async (s) => {
                const editor = vscode.window.activeTextEditor;
                if (!editor) {
                    return;
                }
                // No word under the cursor (whitespace, an operator): getText(undefined) would be the whole file.
                const range = editor.document.getWordRangeAtPosition(editor.selection.active, /[\w.:]+/);
                if (!range) {
                    void vscode.window.showInformationMessage('No R symbol at the cursor.');
                    return;
                }
                const topic = await s.helpAt(editor.document, editor.selection.active);
                if (!topic) {
                    void vscode.window.showInformationMessage(`No R help found for '${editor.document.getText(range)}'.`);
                }
            }),
        ),
        command('betteR.clearPlots', withSession((s) => s.plots.confirmClear())),
        command(
            'betteR.showViewer',
            withSession((s) => {
                if (s.viewer.url) {
                    s.viewer.reveal();
                } else {
                    void vscode.window.showInformationMessage(
                        'Nothing to view yet. htmlwidgets and Shiny apps from R appear here.',
                    );
                }
            }),
        ),
        // A failed start was already shown; it isn't the command failing.
        command('betteR.restart', async () => {
            await restart().catch(() => undefined);
        }),
        command('betteR.selectRVersion', selectRVersion),
        command('betteR.env.refresh', () => explorer.refresh()),
        command('betteR.env.clear', () => explorer.clear()),
        command('betteR.env.filter', () => explorer.promptFilter()),
        command('betteR.env.clearFilter', () => explorer.setFilter('')),
        command('betteR.env.showHidden', () => explorer.setShowHidden(true)),
        command('betteR.env.hideHidden', () => explorer.setShowHidden(false)),
        command('betteR.env.remove', (node: EnvNode, selected?: EnvNode[]) =>
            node && explorer.remove(selected?.includes(node) ? selected : [node])),
        command('betteR.env.viewData', (node: EnvNode) => explorer.view(node)),
        command(
            'betteR.env.print',
            withSession((s, node: EnvNode) => {
                const expr = node && rExpression(node);
                if (expr) {
                    s.execute(expr);
                }
            }),
        ),
        command(
            'betteR.env.str',
            withSession((s, node: EnvNode) => {
                const expr = node && rExpression(node);
                if (expr) {
                    s.execute(`str(${expr})`);
                }
            }),
        ),
        command('betteR.env.copy', async (node: EnvNode) => {
            const text = node && EnvironmentExplorer.copyText(node);
            if (text) {
                await vscode.env.clipboard.writeText(text);
            }
        }),
        command(
            'betteR.runSelection',
            withSession(async (s) => {
                const editor = vscode.window.activeTextEditor;
                if (editor) {
                    await s.runSelection(editor);
                }
            }),
        ),
        // The extension attaches the debugger itself (browser() or a gutter
        // breakpoint). Anything else, such as F5 on an R file, has nothing to
        // launch, so say so instead of failing with a missing configuration.
        vscode.debug.registerDebugConfigurationProvider('ark', {
            resolveDebugConfiguration: (_folder, config) => {
                if (config.request === 'attach') {
                    return config;
                }
                void vscode.window.showInformationMessage(
                    'betteR attaches the debugger by itself: set a breakpoint in the gutter or call browser() in the R console, then run your code.',
                );
                return null;
            },
        }),
        vscode.debug.registerDebugAdapterDescriptorFactory('ark', {
            createDebugAdapterDescriptor: () => {
                const s = active;
                if (!s?.dapPort) {
                    throw new Error('The R console is not connected to the debugger yet.');
                }
                return new vscode.DebugAdapterInlineImplementation(
                    new ArkDapBridge(s.dapPort, () => s.paused, output),
                );
            },
        }),
        vscode.workspace.registerTextDocumentContentProvider('ark', {
            provideTextDocumentContent: async (uri) => (active ? active.virtualDocument(uri) : ''),
        }),
    );

    // R keeps running across a console change: the console's settings are its
    // arguments, read when its terminal opens. Only the kernel's own (the R
    // home, the binary paths) need a new R session, which loses the variables.
    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(async (e) => {
            const s = active;
            if (!s?.isRunning || applyingVersion) {
                return;
            }
            const arkOverride = !!vscode.workspace.getConfiguration('betteR').get<string>('arkPath');
            const change = settingChange((k) => e.affectsConfiguration(k), arkOverride);
            if (change === 'console') {
                // Only a console that is open; a closed one reads them when it opens.
                if (s.terminal !== undefined && s.terminal.exitStatus === undefined) {
                    await s.reopenConsole();
                }
            } else if (change === 'session') {
                const choice = await vscode.window.showInformationMessage(
                    'Restart R to apply this setting. The restart ends the current R session and its variables.',
                    'Restart R',
                );
                if (choice === 'Restart R') {
                    const hadConsole = s.terminal !== undefined && s.terminal.exitStatus === undefined;
                    // A failed start was already shown.
                    const restarted = await restart().catch(() => undefined);
                    if (hadConsole) {
                        restarted?.openConsole();
                    }
                }
            }
        }),
    );

    current = start();
    return { ready: () => session(), environment: explorer };
}

export async function deactivate(): Promise<void> {
    const s = await current?.catch(() => undefined);
    await s?.dispose();
    s?.closeTerminal();
}
