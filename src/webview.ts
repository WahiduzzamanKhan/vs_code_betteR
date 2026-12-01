import * as crypto from 'crypto';
import * as vscode from 'vscode';

/** A fresh nonce for a webview page's `script-src`. */
export function webviewNonce(): string {
    return crypto.randomBytes(16).toString('base64');
}

/**
 * Opens a webview panel the way every betteR panel does: scripts on, no local
 * files (pages come from localhost or inline), kept alive while hidden, and
 * without taking focus from the editor or console.
 */
export function createWebviewPanel(viewType: string, title: string, viewColumn = vscode.ViewColumn.Beside): vscode.WebviewPanel {
    return vscode.window.createWebviewPanel(
        viewType,
        title,
        { viewColumn, preserveFocus: true },
        { enableScripts: true, localResourceRoots: [], retainContextWhenHidden: true },
    );
}

/** The page, toolbar and button styles the iframe panels (Help, Plots, Viewer) share. */
export const TOOLBAR_CSS = `html, body { height: 100%; margin: 0; overflow: hidden; color: var(--vscode-foreground); font-family: var(--vscode-font-family); }
  body { display: flex; flex-direction: column; }
  .bar { display: flex; gap: 4px; align-items: center; padding: 4px 6px; border-bottom: 1px solid var(--vscode-panel-border); }
  button { background: none; color: inherit; border: 1px solid transparent; border-radius: 3px; padding: 2px 8px; cursor: pointer; }
  button:hover:not(:disabled) { background: var(--vscode-toolbar-hoverBackground); }
  button:disabled { opacity: .4; cursor: default; }`;

export interface IframePanelOptions<M> {
    viewType: string;
    title: string;
    /** The page; called again by `reload`. */
    html: () => string;
    onMessage: (msg: M) => void;
    /** The panel became visible again (not when it is created). */
    onDidBecomeVisible?: (panel: vscode.WebviewPanel) => void;
    /** The user closed the panel (or it was disposed). */
    onDidDispose?: () => void;
}

/**
 * A singleton panel that is created when first shown and forgotten when
 * closed; showing it again creates a new one. `M` is what its page posts.
 */
export class IframePanel<M> implements vscode.Disposable {
    private panel: vscode.WebviewPanel | undefined;

    constructor(private readonly options: IframePanelOptions<M>) {}

    get isVisible(): boolean {
        return !!this.panel?.visible;
    }

    /** Brings the panel forward (without focus), creating it if needed; returns false if it had to be created. */
    show(): boolean {
        if (this.panel) {
            if (!this.panel.visible) {
                this.panel.reveal(undefined, true);
            }
            return true;
        }
        const { viewType, title, html, onMessage, onDidBecomeVisible, onDidDispose } = this.options;
        const panel = createWebviewPanel(viewType, title);
        this.panel = panel;
        panel.webview.html = html();
        panel.webview.onDidReceiveMessage(onMessage);
        if (onDidBecomeVisible) {
            panel.onDidChangeViewState(({ webviewPanel }) => {
                if (webviewPanel.visible) {
                    onDidBecomeVisible(webviewPanel);
                }
            });
        }
        panel.onDidDispose(() => {
            this.panel = undefined;
            onDidDispose?.();
        });
        return false;
    }

    /** Rebuilds an open panel's page (e.g. for a new CSP); it reloads and reports ready again. */
    reload(): void {
        if (this.panel) {
            this.panel.webview.html = this.options.html();
        }
    }

    /** Posts to the page, if the panel is open. */
    post(message: unknown): void {
        void this.panel?.webview.postMessage(message);
    }

    dispose(): void {
        this.panel?.dispose();
    }
}
