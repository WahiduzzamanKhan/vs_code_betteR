# Changelog

All notable changes to this project will be documented in this file.

## [0.3.0] - 2026-12-23

Requires console 0.3.0 or newer (`--set`, betteR#8); older consoles get an update prompt (#6).

### Features

- Filter the Environment view by object name (#2)
- Find in page, copy and paste, and a context menu in R Help (#3)
- Console settings in VS Code's Settings UI (#5)
- Choose the R version with rig (#62)
- Show when the explorer is waiting for a busy R

### Bug Fixes

- Scroll to the last row of tables taller than 1.5M rows (#37)
- One start or restart at a time, retry after a failed start, clean up failed starts (#36)
- Cap the cells one copy sends to R; no Copy for an empty table (#38)
- List the right objects for repeated search entries, re-created objects, unreadable hidden ones and long objects (#39)
- Search by displayed values, schema posted once, filter form fixes (#41)
- Viewer no longer reloads on Show; plot history index and save format fixes (#43)
- Don't drop refreshes requested during one, don't stick after Restart R, redraw only what changed (#47)
- Retry failed fetches, cap fetches while scrolling, apply filter and sort changes in order (#49)
- Match ark log ERROR lines by level, find the end of quoted R code, share sample logs with betteR (#51)
- Keep percent-escapes in help and viewer URLs, match the iframe CSP, answer 400 for a bad path (#42)
- Explain F5 on R files, log DAP bridge errors, drop unused test tracker (#44)
- Ignore stale variable lists, escape tooltip names, multi-select Remove, Clear in a debug frame (#48)
- F1 off a word says no symbol, not the whole file (#40)
- Open in Browser opens ark's page, external links open in the browser, and relay fixes (#52)
- Replace an exited console terminal, mark it transient, keep it open after a crash (#53)
- Reopen the console for a console setting change instead of restarting R (#54)
- Install the console of the extension's minor line, ask the console for its config path, check settings and the oldest console in tests (#56)
- Report failed completion requests and don't cache a failed version check (#57)
- Accept comm_close and a comm_open without target from the console, log failed help lookups (#58)
- Show the kernel's stderr in the output channel and use it to explain an early exit (#60)
- Handle workspace folders, remote windows and settings scope (#61)
- Treat a clean kernel exit as a normal end; distinct ports; same ark check as the console (#63)
- Messages sent right after a console reopens wait for the new console instead of the closing one (#64)
- Give the console a deadline and a withdraw option so a request reported as failed never runs later (#65)
- TypeScript consistency: command errors, log levels, lint and types (#67)
- Remove dead code and test-only instrumentation (#68)
- Require console 0.3.0, the first with --set
- A pre-release extension can install a pre-release console

## [0.2.0] - 2026-11-22

### Features

- Add VS Code extension sharing one ark session with the console
- Debug R in VS Code's debugger
- Add R Plots pane
- Show htmlwidgets, viewer output and web apps
- Add Clear to remove all plots
- Add R Help panel and F1 help
- [**breaking**] Run the session with the kernel built into better
- Add an R environment explorer in the secondary side bar
- Follow the VS Code theme in help pages
- Add a data explorer for data frames
- Relay signature help and completion help to the console
- [**breaking**] Talk to the console over loopback TCP with a token
- Make Shift-Enter insert a newline where the terminal can't report it
- Check that the console's version and protocol fit this extension
- Say why the R session ended, from the kernel's log
- Help install or update the console when it's missing or too old

### Bug Fixes

- Keep focus in the console when stepping from it
- Never leave the kernel running when VS Code closes
- Find the console and ark from the standalone repo layout
- Find better.exe on Windows
- Shut R down cleanly instead of killing it
- Report the pane size without waiting for throttled timers
- Refuse SVG renders when R can't open an SVG device

