# betteR for VS Code: design notes

How the extension is put together. For installation and usage, see the [README](../README.md).

## Architecture

One R session (ark, built into `better`) per window; every view connects to it:

```
VS Code extension ── spawns `better --kernel` (ark built in), owns kernel.json, listens on 127.0.0.1:<ide port>
   ├─ language client ── better --lsp-stdio -f kernel.json ──► ark LSP   (completion, hover, statement ranges, virtual docs)
   ├─ debugger        ── in-process bridge ─────────────────► ark DAP   (port reported by the console)
   ├─ R Plots pane    ── render requests ── IDE channel ── console ──► ark graphics device (positron.plot comms)
   ├─ R Viewer        ── localhost file server ◄── show_html_file / show_url ── console ◄── ark UI comm
   ├─ R Help          ── localhost relay ──► ark help proxy ◄── show_help ── console ◄── ark help comm
   ├─ R Session views ◄── variables_event / comm_rpc ── IDE channel ── console ──► ark variables + UI comms
   ├─ Data explorer   ◄── comm_open / comm_event / comm_rpc ── IDE channel ── console ──► ark data explorer comms
   └─ terminal "R"    ── better -f kernel.json --ide <port> (token in env) ──► ark Jupyter (the console; holds ark's debugger comm)
```

## Design notes

- **No ZeroMQ in Node.** The extension never speaks Jupyter itself. `better --lsp-stdio` bridges ark's LSP to stdio for `vscode-languageclient`. The console talks to the extension over JSON lines on loopback TCP (the IDE channel), and the debugger uses a small in-process DAP bridge to ark's TCP port. There are no native modules.
- **The IDE channel is loopback TCP with a token.** The extension listens on `127.0.0.1`, on a port the OS picks, and starts the console with `--ide <port>`. It passes a random token (16 bytes, hex) in the terminal's environment as `BETTER_IDE_TOKEN`, not in argv, where other users could see it. Any local user can connect to a loopback port, so the console's first line must be `{"type":"hello","token":"…"}`. The extension compares tokens with `crypto.timingSafeEqual`, and closes a connection whose first line isn't a matching hello, that sends more than 4 KB without a newline, or that hasn't completed its hello within 10 s. Only an authenticated connection replaces the current console and receives queued messages. Both ends set `TCP_NODELAY`, because completion requests are small and latency-sensitive. TCP rather than a Unix socket because Node on Windows can only listen on named pipes, not file paths.
- **The console is installed separately, and the extension helps.** It looks for `better` in `betteR.consolePath`, then on `PATH`, then in the install scripts' directory (`$CARGO_HOME/bin`, else `~/.cargo/bin`): VS Code keeps the `PATH` it started with, so a console installed since is only found there. A missing or too old console, or one speaking an older protocol, gets an error with *Install*/*Update* (runs the release install script in a visible terminal), *Copy Command* and *Instructions*; after installing, *Start R* starts a session without restarting VS Code (`src/install.ts`). Nothing is downloaded or run without a click, and the VSIX never bundles `better`.
- **The extension and the console check that they fit together.** They are installed separately, so they can come from different releases (`src/compat.ts`). Before starting anything, the extension runs `better --version` and refuses a console older than `MIN_CONSOLE_VERSION`, which would lack flags the extension passes (`--kernel`, `--lsp-stdio`, `--shutdown`); output it can't read is logged and allowed. The result is kept per binary (path, size, modification time). The console's hello also carries `protocol`, the version of the channel's messages. With the right token but another protocol (or none, from consoles before it existed), the extension answers `{"type":"incompatible","message":"…"}`, closes the connection, and shows the same message, which says whether the console or the extension needs updating. The console prints it and keeps working on its own. That message never changes, so every console understands it. Whenever `PROTOCOL` changes, `MIN_CONSOLE_VERSION` rises to the first console that speaks it. Versions follow semantic versioning; while at 0.x, a minor bump marks a breaking change.
- **One LSP client per kernel.** Ark sends live-state updates (console scopes, virtual documents) only to its newest LSP connection. When hosted, the console therefore asks the extension for completions instead of opening its own LSP, so the editor's connection receives everything. This is what makes `ark:` documents openable.
- **The console owns ark's debugger comm**, because ark runs Step and Continue as console input ("as if typed"). When you click Step, ark sends the console `execute n`; the console wakes from line editing, echoes `Browse[1]> n` and runs it. Run Selection works the same way: the code is echoed one expression per prompt, with your half-typed input preserved.
- **Run Selection carries a file location** (`positron.code_location`, UTF-8 columns). Ark attaches srcrefs into that file and injects breakpoints, so the debugger shows the real line.
- **Debug session lifecycle.** VS Code is attached while R is paused or while any R breakpoints exist, which ark needs in order to receive them. Otherwise it is detached, so the debug toolbar only appears when it means something. Detaching is debounced because every step briefly leaves the browser. Ark doesn't replay `stopped` to a client that attaches while R is already paused, so the bridge sends it.
- **Plots come from ark's own graphics device.** The console opens ark's UI comm, so ark announces each plot as a `positron.plot` comm with a PNG pre-render and serves `render` requests at any size and format. The console relays plot events and render requests over the IDE channel from its background thread, without disturbing the prompt. The pane tells ark its size (`did_change_plots_render_settings`), so later pre-renders already fit. The pane's webview reports its size on load, on resize, and whenever the extension sends it a message (also when it becomes visible again), because in an unfocused window its resize timers can be throttled for a minute. Before an SVG render, a silent `evaluate_code` opens and closes the SVG device ark would use. Without Cairo (CRAN's macOS R without XQuartz), `svg()` only warns and opens no device, and ark would then replay the plot onto its own device and close it, which breaks later plot updates. So the render is refused with a message saying SVG needs XQuartz, and PNG keeps working.
- **Interactive output comes from ark's UI comm.** Ark overrides `print.htmlwidget`, `options(viewer)`, `options(browser)` and `shiny.launch.browser`. It writes widgets to R's tempdir and sends `show_html_file {path, title, destination}`, or sends `show_url {url}` for web apps. The console forwards these over the IDE channel, also while you're typing. The extension serves each widget's folder from a localhost server under a random token (only registered folders are reachable) and shows it in an iframe. `asExternalUri` maps the address for remote connections, keeping the path and query as they are, and each panel's CSP allows the origin it returns as well as plain-http loopback addresses (127.0.0.1, localhost, [::1]). Remote windows in a desktop VS Code forward to loopback; browser-based remotes (Codespaces in a browser, vscode.dev) get https tunnel origins instead, and that case has not been tested.
- **Help comes from ark's help comm.** Opening it starts R's help server and ark's help proxy; each request becomes `show_help {url}`. F1 asks ark's LSP for the topic at the cursor (`positron/textDocument/helpTopic`), then asks the help comm to show it (`show_help_topic`). The help page is a cross-origin iframe, so the panel loads it through a small localhost relay. The relay keeps paths unchanged, so R's absolute links work, and appends one script that reports each page's URL and title. That's what makes Back/Forward include links you followed. The relay also themes the pages: the panel reads its `--vscode-*` theme values (the iframe is cross-origin and can't), and the relay puts them, with a stylesheet overriding R.css, at the top of each page's `<head>`, so pages load already themed. When the theme changes, the panel sends the new values to the page's injected listener. Find, clipboard and the context menu are injected the same way, since VS Code's own never reach a cross-origin iframe: the page sends its selection to the panel on Cmd/Ctrl+C (the extension writes the clipboard); on Cmd/Ctrl+V in a field it asks for the clipboard, which the panel passes on only while the page has the focus; it draws its own right-click menu (Cut/Copy/Paste in fields, Copy Link Address on links, Select All, Find in Page; Shift+F10 opens it from the keyboard); and it passes Find shortcuts up to the panel's find bar, and searches itself when the bar asks. It searches the page's text as a whole, so a match can span elements, and marks matches with CSS Custom Highlights rather than changing the DOM.
- **The environment explorer uses ark's variables comm and UI comm.** In hosted mode the console opens `positron.variables`. After each execution ark sends a `refresh` (full list) or `update` (diff) for the global env, or for the debug frame while paused, and serves `inspect` (children of a path of access keys), `delete` and `clear`. The console relays these as `variables_event`, and the extension sends `comm_rpc` requests and gets `comm_rpc_reply` back. Ark's list leaves out hidden objects, the search path and loaded namespaces, so those come from silent `evaluate_code` requests on the UI comm: R code runs in the global env with no console echo, and the value returns as JSON. Those requests run after each `prompt_state` (which the console forwards), and only while one of the views is visible. Ark answers comm requests only when R is idle, so a long computation just delays the refresh. Removing an object doesn't make ark send an update, so the extension re-lists afterwards. The views live in a `viewsContainers.secondarySidebar` container, which needs VS Code 1.106.
- **The data explorer uses ark's data explorer comm**, the backend of Positron's Data Explorer. `View(df)` (ark replaces `utils::View`) and the variables comm's `view` request make ark open a `positron.dataExplorer` comm. The console forwards it as `comm_open`, forwards its `schema_update` / `data_update` events as `comm_event`, and reports its closing (the variable was removed) as `comm_closed`. The extension sends its requests by comm id over `comm_rpc` and closes the comm when the tab closes. Ark keeps the table and applies sorting and filters itself, so the webview's grid stays virtual: it requests values in blocks of 100 rows × 20 columns for what's on screen (`get_data_values`, plus `get_row_labels` for row names), and drops its cache whenever the view changes. R answers requests in order, so fetching is kept short: the grid draws placeholders at once and asks for at most 8 blocks at a time; while the user scrolls, it sends the next round only once the last one is answered (no timers, which an unfocused window barely runs). The extension sends at most 4 to R at a time and drops queued ones for blocks that have scrolled out of view. A failed fetch is retried twice, then its cells read "couldn't load" until they scroll back into view; answers and failures for an older view are ignored. Sort keys, column filters and the search live in the extension: a change applies there at once and reaches ark through one queue, in order, so quick successive clicks build on each other, and a list ark already has isn't sent again. Header clicks are toggled there too. Values arrive formatted; NA, NaN and Inf arrive as special codes. Search across all cells is a `global_search` row filter, and copying uses `export_data_selection`. The grid redraws as soon as data arrives rather than on an animation frame, because an unfocused window throttles frames almost to a stop. Chromium clamps layout sizes at about 33.5M px, so a canvas of rows × row height would stop near row 1.5M: a table taller than 10M px scrolls a canvas of that height instead, maps the scroll position to rows by ratio and places rows relative to the viewport. Keys and the wheel move through such a table by exact rows, not by scroll pixels, each of which spans several rows. Rows are 22px, taller when `editor.fontSize` is above 14.
- **Shift-Enter in the console.** The extension binds the newline key itself: the key `betteR.console.editing.newline` (`editing.newline` in the console's `config.toml`) picks inserts a newline, and the other one (Shift+Enter or Alt/Option+Enter) runs the line like Enter. The binding is scoped by `betteR.consoleFocused` on every OS, with no Windows exclusion. There is no kitty-protocol when-clause, no `BETTER_SHIFT_ENTER` environment variable, and the console banner mentions whichever key it was started with. The console started with `--ide` always reads ESC CR as a newline, so the extension sends one key as ESC CR and the other as plain CR. A new choice takes effect at once; the console's banner names it after a restart.
- **Lifecycle.** The extension owns ark. Closing the console only detaches it. `q()` in the console ends the session, and the extension offers *Restart R*. On window close or *Restart R*, the extension runs `better --shutdown -f kernel.json`, which sends a Jupyter `shutdown_request`: ark interrupts any running code, then R quits as at `q()`, running `.Last` and finalizers and removing its own temp directory. Only if the kernel hasn't exited within about 5 s (2 s client stop + 3 s exit grace) is it killed. Killing R skips all of that, and `SIGTERM` was no better: R ignored it on macOS, and on Windows Node's `kill()` always kills outright. Then the extension removes its own temp dir. A backstop kills the kernel if the extension host exits without deactivating. If ark crashes, its log is kept and its path is written to the *betteR* output channel.

## What the tests cover

The tests open a copy of `test-fixtures/workspace` in a real VS Code with other extensions disabled.

**Shared session:**
1. The console terminal opens attached to the session.
2. `y <- mtcars` typed into the console makes `y$` complete `mpg, cyl, hp, carb` in the editor.
3. Hover on `mean` shows the R help page.
4. The console's signature help request (`signature`) is answered through the editor's language client: `mean(1:10, )` gives `mean(x, ...)` with the second parameter active.
5. The console's request for a completion's help (`resolve`) is answered the same way: `mean` comes back with its help page.
6. A failed language-client request is reported as an error, not an empty answer.
7. The console channel closes connections that send a wrong or partial token, another message first, garbage or an over-long line, without sending them anything.
8. A connection with the right token but no protocol, or a newer one, gets one `incompatible` message saying which side to update, is closed, and is reported to the user; the real console keeps working (the next test runs code through it).
9. *Run Selection* sends editor code to the console session.
10. The installed R package set and all project files, including `renv.lock`, are unchanged.

**Console keys:**
1. The console opens on start, attached to the session.
2. The console's banner offers Shift+Enter.
3. The Shift-Enter binding, run in the R terminal after `40000 + 1`, inserts a newline: nothing runs until the next Enter, which runs both lines.
4. The Alt+Enter binding (when Shift+Enter is the newline key) runs the line at once.

**Console settings (`consoleArgs.test.ts`):** unit tests for the `--set` arguments the extension passes to the console and the kernel: order, every key, default values, values the console has no syntax for, out-of-range values, `editing.newline` only when the user set it, kernel-only keys, scope priority, and the settings' contributed types and ranges. Also tests `settingChange`: what each setting needs from the user (reopen console, restart R, or nothing).

**Console settings across a session (`consoleSettings.test.ts`):** a set value reaches a newly opened console as `--set`; changing it reopens the console and keeps R running; a value that needs a restart does so.

**Console settings parity (`consoleSettingsParity.test.ts`):** every setting the console itself has is contributed in `package.json`, with the same defaults.

**Debugger:**
1. Cmd+Enter on line 1 of `add_one` runs the whole function. Calling it stops VS Code at `browser()` on `debug.R:3`, the real file and not a copy. VS Code focuses that frame, the variables pane shows `x = 1, y = 2`, Step Over moves to line 4, and Continue finishes with the right result (`4`).
2. A gutter breakpoint on `debug.R:8` stops `times_two(5)` there, with `v = 5`, and Continue returns `10`.
3. A function typed straight into the console stops in an `ark:` virtual document whose text VS Code can open.
4. F5 (a launch request) is declined with an explanation, not a debug session.
5. The DAP bridge logs a failed connection and survives a malformed frame.

**Plots:**
1. `plot()` opens the *R Plots* pane. The pane reports its size, and the plot is re-rendered to exactly that size × pixel ratio, replacing the 640×400 pre-render.
2. Plots render on demand at any size as PNG (checked pixel-exact) or SVG. When R can't make SVGs (simulated by replacing `grDevices::svg` in the session), the SVG render fails with a clear message, PNG still renders, and later `lines()` and Clear still work.
3. `lines()` updates the current plot in place instead of adding a history entry.
4. A new plot is added to the history, earlier plots can be shown again, and removing a plot makes ark free it.
5. Clear removes every plot and frees them all.
6. Save picks the format from the extension, defaulting to PNG.

**Help:**
1. `?mean` typed into the console opens *R Help*, and the page itself loads in the panel.
2. Help pages arrive themed: the panel reports the VS Code theme, and each page's `<head>` carries its colors and the R.css overrides.
3. Help pages carry the find, clipboard and context menu script and the match highlight styles.
4. Back and Forward move between `?mean` and `help("lm")`.
5. `??regression` shows search results, and `help(package = "stats")` shows the package index.
6. F1 on `mean(` in the editor shows `mean`'s page; F1 on whitespace says there is no symbol.

**Interactive output:**
1. A plot-like htmlwidget joins the *R Plots* history as a live page, and its JavaScript, including a dependency loaded from its `*_files/` folder, runs inside the pane.
2. `viewer` output runs live in *R Viewer*.
3. `browseURL()` on a local app (how Shiny launches) shows the app in *R Viewer* and loads it.

These tests use a hand-built page laid out like an htmlwidget, so no R packages are needed. Real plotly and DT were checked by hand from a throwaway library: plotly arrives with destination `plot` and DT with `viewer`, each as `index.html` plus a `lib/` folder.

**Environment explorer:**
1. A data frame created in the console appears in *Environment* as a table that expands into its columns, and disappears after `rm()`.
2. While R is paused at `browser()`, *Environment* shows the frame's local variables; after `Q` it's back to the global env.
3. The filter keeps objects whose names match, by substring or wildcard, ignoring case; new matching objects appear, non-matching ones don't; Clear Filter shows everything.
4. *Attached* lists `library()`-attached packages with versions and expands `package:stats` to its objects. *Loaded Namespaces* marks `base` as attached with its version. *Session* shows the R version.
5. A hidden `.name` object shows only with *Show Hidden Objects*, expands into its elements, and *Remove* deletes it.
6. Removing an object updates the view at once, without running anything.
7. An object removed and then re-created with the same value shows again.
8. Several selected objects can be removed at once.
9. A stale variables list is dropped.
10. Expanding an object with more than 1,000 parts ends in a "… N more" node.
11. A refresh requested while one is running is not dropped.
12. A refresh left over from the old session does not block the new one.

**Data explorer:**
1. `View(df)` opens an editor tab named after the data frame, and the webview's grid fetches and draws its first cells.
2. Values arrive a block at a time, including across the 100-row block boundary, with NA as a special value.
3. Sorting reorders rows (and the grid redraws), a column filter and a global search narrow them, and clearing restores all 250.
4. Two filters removed in quick succession (the second while R applies the first) both stay removed, and a search typed while a filter is on its way keeps the filter.
5. A sort requested again while R applies it is sent once, and two quick clicks on a header sort ascending then descending.
6. A block of values and a block of row labels whose first fetch fails are fetched again and drawn.
7. Global search matches numbers as they are displayed.
8. Selected cells export as TSV (with column names) or CSV, and Copy puts them on the clipboard.
9. A copy above the cell limit asks first, copying only the first rows if told to.
10. Changing the data frame updates the tab, and `View()` again reuses it on a new comm.
11. *View Data* in the Environment view opens `head(mtcars)` with its row names.
12. A 2M-row data frame scrolls to its last row with the scrollbar and with Ctrl+End; the arrow keys then move up one row at a time.
13. `rm()` of the variable marks the tab as closed.
14. A data explorer opened without a target and closed with `comm_close` works too.

**The grid's geometry** (`rowsTop`, `scrollTopFor`, `canvasRowsHeight`, `rowHeight` in `src/dataExplorer.ts`): a table that fits the canvas scrolls one to one; for 2M and 1G rows the canvas stays under Chromium's limit, the ends of the scroll range (also a fraction of a pixel short of the end) reach the first and last rows, and the mapping in between is monotonic and its own inverse. Rows are 22px up to a 14px font.

**Compatibility with the console:**
1. Versions are read from `better --version` output (a pre-release counts as its release); a console below `MIN_CONSOLE_VERSION` is refused with a message naming both versions, newer ones and unreadable output are not.
2. A different protocol says which side to update: the console when it's older or has none, the extension when the console's is newer.
3. A failed `--version` is not cached.

**Why the kernel stopped** (`src/arkLog.ts`, like the console's `arklog.rs`, from real logs): a panic gives its message (also with Windows line endings); quoted R code is left out of a multi-line message (`Error evaluating '<code>': …`); without a panic the last `ERROR` line is used; long reasons are cut at 400 characters.

**Installing the console:**
1. The install command runs the release's `better-installer.sh` through `curl … | sh` on macOS and Linux, and `better-installer.ps1` through `powershell … irm … | iex` on Windows.
2. Nothing runs or downloads until the user clicks: dismissing the error opens no terminal. *Install* (or *Update*) runs the command in a terminal named for it, then offers *Start R*; *Copy Command* copies it and runs nothing; *Instructions* opens the betteR README. (VS Code's dialogs, terminal and browser are stubbed.)
3. The release in the extension's own minor line is installed, not the latest release.
4. The running console is stopped before the installer runs on Windows.

**Finding `better`:**
1. On Windows, `better.exe` is found on `PATH` after empty and quoted entries; `better.cmd`, `better.bat` and an extensionless `better` are not used, nor is a directory named `better.exe`. A configured path may leave out `.exe`. Elsewhere the plain name is used. (These run the Windows logic on any OS by setting `process.platform`.)
2. A console in `$CARGO_HOME/bin`, else `~/.cargo/bin` (where the install scripts put it), is found without `PATH`, as `better.exe` on Windows.

**Shutting R down** (runs last, since it restarts R):
1. *Restart R* lets R quit cleanly: a `.Last` defined in the session runs and R's `tempdir()` is removed, and the new session evaluates code.
2. A kernel that dies says why: with `betteR.arkPath` set to a stand-in that writes ark's R-version panic to its log and exits, the warning reads "The R session ended: Unsupported R version 4.1.2. Ark requires R >= 4.2.0"; R then restarts with the real kernel. (Not on Windows: the stand-in is a shell script.)
3. A kernel that quits with code 0 is a normal end: no warning, and its directory is removed.
4. Overlapping restarts leave one R session, not orphans.
5. A kernel that cannot run fails the start cleanly, and R starts once it is fixed.
6. A directory as `betteR.arkPath` is refused like a missing ark, with the console's wording.
7. Windows process memory is parsed from `tasklist` output in English, German and French number formats; "no tasks" gives none.

**Kernel launch** (`kernelLaunch.test.ts`): `freePorts` returns distinct ports; only exit code 0 without a signal is a clean exit.

**Kernel stderr** (`kernelStderr.test.ts`): what a kernel prints to stderr before its log starts explains why it ended.

**Commands** (`commands.test.ts`): every command in `package.json` is registered.

**Workspace** (`workspace.test.ts`): R, the language server and the terminal start in the first `file:` folder; with no usable folder they start in the home directory.

**R names** (`rNames.test.ts`): `rName` backticks non-syntactic names and reserved words, and escapes backslashes and backticks; `rExpression` returns the name of a variable or search-path object.

**R version** (`rVersion.test.ts`): a path in `betteR.rVersion` offers a restart and the new session runs that R; a name that no R matches fails with a reason instead of picking another R.

**HTML server helper** (`htmlServer.test.ts`): `withExternalOrigin` swaps the origin and keeps the path byte-for-byte; `externalUrl` round-trips through `asExternalUri`; `isLocalUrl` accepts loopback http(s) URLs; `frame-src` covers every plain-http local URL and the external origins; files are served through registered URLs and their external form; malformed requests get a 400; paths outside the registered folder are forbidden; concurrent `show` calls share one relay.

**HTML server security** (`htmlServerSecurity.test.ts`): the registered page and its dependencies are served; a wrong or missing token is refused; paths cannot leave the registered directory; a directory is 404; only local addresses are served.

**IDE channel timeout** (`ide.test.ts`): a request given up on while no console is attached is never sent; a request already written to the console cannot be withdrawn.

**After VS Code exits** (`runTest.ts`, on every OS): no betteR kernel started during the run is still running (kernels of other betteR windows, listed before the run, are ignored), no new `Rtmp*` directory is left (which would mean an R was killed rather than shut down), and no test or fixture files are touched in the workspace.
