import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { FrameOrigins, iframeCsp } from './htmlServer';

export interface PlotImage {
    data: string;
    mime_type: string;
    settings?: { size: { width: number; height: number }; pixel_ratio: number };
}

export interface PlotHost {
    renderPlot(commId: string, size: { width: number; height: number }, pixelRatio: number, format: 'png' | 'svg'): Promise<PlotImage>;
    setPlotSize(size: { width: number; height: number }, pixelRatio: number): void;
    closePlot(commId: string): void;
}

interface PlotEntry {
    /** ark's plot comm, or a synthetic id for interactive (HTML) plots. */
    commId: string;
    image?: PlotImage;
    /** Interactive plot (htmlwidget) served over localhost. */
    html?: { url: string; title: string };
    /** Stops serving the interactive plot's files, once the plot is removed. */
    release?: () => void;
}

interface Viewport {
    width: number;
    height: number;
    ratio: number;
}

/** The format a save target asks for. Only PNG and SVG are produced, so any other extension gets `.png` appended. */
export function plotTarget(target: vscode.Uri): { uri: vscode.Uri; format: 'png' | 'svg' } {
    const name = target.path.toLowerCase();
    if (name.endsWith('.svg')) {
        return { uri: target, format: 'svg' };
    }
    return { uri: name.endsWith('.png') ? target : target.with({ path: `${target.path}.png` }), format: 'png' };
}

/**
 * The "R Plots" panel: plot history from the live session. Static plots are
 * re-rendered by ark at the panel's exact size and pixel ratio (no httpgd);
 * interactive ones (plotly, leaflet, ... htmlwidgets) run live in an iframe.
 */
export class PlotsPanel implements vscode.Disposable {
    readonly plots: PlotEntry[] = [];
    index = -1;
    private panel: vscode.WebviewPanel | undefined;
    private readonly frames = new FrameOrigins();
    private viewport: Viewport | undefined;
    private renderSeq = 0;
    private htmlSeq = 0;

    constructor(private readonly host: PlotHost) {}

    get current(): PlotEntry | undefined {
        return this.plots[this.index];
    }

    get isVisible(): boolean {
        return !!this.panel?.visible;
    }

    onOpen(commId: string, preRender: PlotImage | undefined): void {
        this.plots.push({ commId, image: preRender ?? undefined });
        this.index = this.plots.length - 1;
        this.show();
        void this.refresh();
    }

    /** An interactive plot: a live page rather than an image. `release` runs when the plot is removed. */
    onHtml(url: string, title: string, release: () => void): void {
        this.plots.push({ commId: `html-${++this.htmlSeq}`, html: { url, title }, release });
        if (this.frames.add(url) && this.panel) {
            // The page reloads under the new policy and reports ready again.
            this.panel.webview.html = this.html();
        }
        this.index = this.plots.length - 1;
        this.show();
        this.post();
    }

    onUpdate(commId: string, preRender: PlotImage | undefined): void {
        const i = this.plots.findIndex((p) => p.commId === commId);
        if (i < 0) {
            return;
        }
        if (preRender) {
            this.plots[i].image = preRender;
        }
        // A plot that changes (e.g. `lines()` after `plot()`) comes to the front.
        this.index = i;
        this.show();
        void this.refresh();
    }

    onClose(commId: string): void {
        const i = this.plots.findIndex((p) => p.commId === commId);
        if (i >= 0) {
            this.plots.splice(i, 1)[0].release?.();
            if (i < this.index) {
                this.index--;
            } else {
                this.index = Math.min(this.index, this.plots.length - 1);
            }
            void this.refresh();
        }
    }

    showIndex(i: number): void {
        if (i >= 0 && i < this.plots.length) {
            this.index = i;
            void this.refresh();
        }
    }

    /** Removes every plot, freeing ark's recordings. */
    clear(): void {
        for (const entry of this.plots.splice(0)) {
            if (!entry.html) {
                this.host.closePlot(entry.commId);
            }
            entry.release?.();
        }
        this.index = -1;
        this.post();
    }

    async confirmClear(): Promise<void> {
        if (!this.plots.length) {
            return;
        }
        const n = this.plots.length;
        const choice = await vscode.window.showWarningMessage(
            `Remove all ${n} plot${n === 1 ? '' : 's'}?`,
            { modal: true },
            'Clear',
        );
        if (choice === 'Clear') {
            this.clear();
        }
    }

    removeCurrent(): void {
        const entry = this.current;
        if (entry) {
            if (!entry.html) {
                this.host.closePlot(entry.commId);
            }
            this.onClose(entry.commId);
        }
    }

    show(): void {
        if (this.panel) {
            if (!this.panel.visible) {
                this.panel.reveal(undefined, true);
            }
            return;
        }
        this.panel = vscode.window.createWebviewPanel(
            'betteR.plots',
            'R Plots',
            { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
            { enableScripts: true, localResourceRoots: [], retainContextWhenHidden: true },
        );
        this.panel.webview.html = this.html();
        this.panel.webview.onDidReceiveMessage((msg) => this.onMessage(msg));
        // A hidden pane may have changed size; ask it, since its own resize
        // reports can be held up while the window is in the background.
        this.panel.onDidChangeViewState(({ webviewPanel }) => {
            if (webviewPanel.visible) {
                void webviewPanel.webview.postMessage({ type: 'measure' });
            }
        });
        this.panel.onDidDispose(() => {
            this.panel = undefined;
            this.viewport = undefined;
        });
    }

    private onMessage(msg: { type: string; width?: number; height?: number; ratio?: number }): void {
        switch (msg.type) {
            case 'ready':
                this.post();
                break;
            case 'resize':
                if (msg.width && msg.height && msg.width > 10 && msg.height > 10) {
                    this.viewport = { width: Math.round(msg.width), height: Math.round(msg.height), ratio: msg.ratio ?? 1 };
                    this.host.setPlotSize({ width: this.viewport.width, height: this.viewport.height }, this.viewport.ratio);
                    void this.refresh();
                }
                break;
            case 'prev':
                this.showIndex(this.index - 1);
                break;
            case 'next':
                this.showIndex(this.index + 1);
                break;
            case 'remove':
                this.removeCurrent();
                break;
            case 'clear':
                void this.confirmClear();
                break;
            case 'save':
                void this.save();
                break;
        }
    }

    /** Shows the current plot now, then swaps in a render at the panel's size. */
    private async refresh(): Promise<void> {
        this.post();
        const entry = this.current;
        const viewport = this.viewport;
        if (!entry || entry.html || !viewport) {
            return;
        }
        const size = entry.image?.settings?.size;
        if (size?.width === viewport.width && size?.height === viewport.height && entry.image?.settings?.pixel_ratio === viewport.ratio) {
            return;
        }
        const seq = ++this.renderSeq;
        try {
            const image = await this.host.renderPlot(entry.commId, viewport, viewport.ratio, 'png');
            entry.image = image;
            if (seq === this.renderSeq && entry === this.current) {
                this.post();
            }
        } catch {
            // Keep the pre-render; e.g. the plot was closed meanwhile.
        }
    }

    private post(): void {
        const entry = this.current;
        void this.panel?.webview.postMessage({
            type: 'plot',
            src: entry?.image ? `data:${entry.image.mime_type};base64,${entry.image.data}` : undefined,
            html: entry?.html?.url,
            index: this.index,
            count: this.plots.length,
        });
    }

    private async save(): Promise<void> {
        const entry = this.current;
        if (!entry) {
            return;
        }
        if (entry.html) {
            // A live page can't be flattened to an image; open it where it can be saved or shared.
            void vscode.env.openExternal(vscode.Uri.parse(entry.html.url));
            return;
        }
        const target = await vscode.window.showSaveDialog({
            filters: { 'PNG image': ['png'], 'SVG image': ['svg'] },
            saveLabel: 'Save Plot',
        });
        if (!target) {
            return;
        }
        const { uri, format } = plotTarget(target);
        const size = this.viewport ?? { width: 800, height: 600, ratio: 1 };
        try {
            const image = await this.host.renderPlot(entry.commId, size, format === 'png' ? 2 : 1, format);
            await vscode.workspace.fs.writeFile(uri, Buffer.from(image.data, 'base64'));
        } catch (err) {
            void vscode.window.showErrorMessage(`betteR: Couldn't save the plot: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    private html(): string {
        const nonce = crypto.randomBytes(16).toString('base64');
        return `<!DOCTYPE html>
<html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${iframeCsp(nonce, this.frames)}">
<style>
  html, body { height: 100%; margin: 0; overflow: hidden; color: var(--vscode-foreground); font-family: var(--vscode-font-family); }
  body { display: flex; flex-direction: column; }
  .bar { display: flex; gap: 4px; align-items: center; padding: 4px 6px; border-bottom: 1px solid var(--vscode-panel-border); }
  button { background: none; color: inherit; border: 1px solid transparent; border-radius: 3px; padding: 2px 8px; cursor: pointer; }
  button:hover:not(:disabled) { background: var(--vscode-toolbar-hoverBackground); }
  button:disabled { opacity: .4; cursor: default; }
  #count { margin: 0 6px; opacity: .8; font-variant-numeric: tabular-nums; }
  .spacer { flex: 1; }
  #view { flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center; }
  #plot { max-width: 100%; max-height: 100%; }
  #frame { width: 100%; height: 100%; border: 0; background: white; }
  #empty { opacity: .6; }
</style></head>
<body>
  <div class="bar">
    <button id="prev" title="Previous plot">&#9664;</button>
    <span id="count">0 / 0</span>
    <button id="next" title="Next plot">&#9654;</button>
    <span class="spacer"></span>
    <button id="save" title="Save as PNG or SVG">Save…</button>
    <button id="remove" title="Remove this plot">Remove</button>
    <button id="clear" title="Remove all plots">Clear</button>
  </div>
  <div id="view"><span id="empty">No plots yet. Plot something in the R console.</span><img id="plot" hidden alt="R plot"><iframe id="frame" hidden></iframe></div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const view = document.getElementById('view'), img = document.getElementById('plot');
  for (const id of ['prev', 'next', 'save', 'remove', 'clear']) {
    document.getElementById(id).onclick = () => vscode.postMessage({ type: id });
  }
  // Reports the pane's size when it changes. Also run on every message from
  // the extension: in a background window, timers and resize observers are
  // throttled almost to a stop, so they alone can report it a minute late.
  let reported = '';
  function report() {
    const width = view.clientWidth, height = view.clientHeight, ratio = window.devicePixelRatio || 1;
    const key = width + 'x' + height + '@' + ratio;
    if (width <= 10 || height <= 10 || key === reported) return;
    reported = key;
    vscode.postMessage({ type: 'resize', width, height, ratio });
  }
  let timer;
  new ResizeObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(report, 150);
  }).observe(view);
  window.addEventListener('message', ({ data }) => {
    report();
    if (data.type !== 'plot') return;
    document.getElementById('count').textContent = data.count ? (data.index + 1) + ' / ' + data.count : '0 / 0';
    document.getElementById('prev').disabled = data.index <= 0;
    document.getElementById('next').disabled = data.index >= data.count - 1;
    const frame = document.getElementById('frame'), save = document.getElementById('save');
    const any = !!(data.src || data.html);
    save.disabled = document.getElementById('remove').disabled = document.getElementById('clear').disabled = !any;
    save.textContent = data.html ? 'Open in Browser' : 'Save…';
    save.title = data.html ? 'Interactive plot: open it in your browser' : 'Save as PNG or SVG';
    document.getElementById('empty').hidden = any;
    img.hidden = !data.src;
    frame.hidden = !data.html;
    if (data.src) img.src = data.src;
    if (data.html && frame.getAttribute('src') !== data.html) frame.src = data.html;
    if (!data.html) frame.removeAttribute('src');
  });
  vscode.postMessage({ type: 'ready' });
  report();
</script>
</body></html>`;
    }

    dispose(): void {
        this.panel?.dispose();
    }
}
