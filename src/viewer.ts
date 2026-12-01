import * as vscode from 'vscode';
import { FrameOrigins, iframeCsp } from './htmlServer';
import { IframePanel, TOOLBAR_CSS, webviewNonce } from './webview';

/** What the Viewer page posts. */
type ViewerMessage = { type: 'ready' } | { type: 'browser' };

/**
 * The "R Viewer" panel: live web content from the session, e.g. DT tables and
 * other htmlwidgets that aren't plots, `viewer` output, and local web apps
 * such as Shiny. It shows the latest item in an iframe.
 */
export class ViewerPanel implements vscode.Disposable {
    url: string | undefined;
    title = 'R Viewer';
    private readonly frames = new FrameOrigins();
    private readonly panel = new IframePanel<ViewerMessage>({
        viewType: 'betteR.viewer',
        title: 'R Viewer',
        html: () => this.html(),
        onMessage: (msg) => {
            if (msg.type === 'ready') {
                this.post();
            } else if (msg.type === 'browser' && this.url) {
                void vscode.env.openExternal(vscode.Uri.parse(this.url));
            }
        },
    });

    get isVisible(): boolean {
        return this.panel.isVisible;
    }

    show(url: string, title: string): void {
        this.url = url;
        this.title = title || 'R Viewer';
        if (this.frames.add(url)) {
            // The page reloads under the new policy and reports ready again.
            this.panel.reload();
        }
        this.panel.show();
        this.post();
    }

    /** Brings the panel forward with what it already shows; the page isn't reloaded. */
    reveal(): void {
        if (!this.url) {
            return;
        }
        if (!this.panel.show()) {
            // A new page: give it what to show.
            this.post();
        }
    }

    private post(): void {
        this.panel.post({ type: 'show', url: this.url, title: this.title });
    }

    private html(): string {
        const nonce = webviewNonce();
        return `<!DOCTYPE html>
<html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${iframeCsp(nonce, this.frames)}">
<style>
  ${TOOLBAR_CSS}
  #title { flex: 1; opacity: .8; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  iframe { flex: 1; border: 0; width: 100%; background: white; }
</style></head>
<body>
  <div class="bar">
    <span id="title"></span>
    <button id="reload" title="Reload">Reload</button>
    <button id="browser" title="Open in your browser">Open in Browser</button>
  </div>
  <iframe id="frame"></iframe>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const frame = document.getElementById('frame');
  document.getElementById('reload').onclick = () => { frame.src = frame.src; };
  document.getElementById('browser').onclick = () => vscode.postMessage({ type: 'browser' });
  window.addEventListener('message', ({ data }) => {
    if (data.type !== 'show' || !data.url) return;
    document.getElementById('title').textContent = data.title;
    // Re-assigning the same src would reload the page and lose a running app's state.
    if (frame.getAttribute('src') !== data.url) frame.src = data.url;
  });
  vscode.postMessage({ type: 'ready' });
</script>
</body></html>`;
    }

    dispose(): void {
        this.panel.dispose();
    }
}
