import * as fs from 'fs';

/**
 * Finding why the kernel stopped, in ark's log, so the extension can say so
 * instead of only "The R session ended" (for example "Unsupported R version
 * 4.1.2. Ark requires R >= 4.2.0").
 *
 * The console does the same in `src/arklog.rs` of betteR; keep the two alike.
 * Both are tested against the sample logs in `test-fixtures/ark-log/`, which
 * betteR holds an identical copy of (`reasons.json` says what each gives).
 */

/** Longest reason shown; longer ones are cut with an ellipsis. */
const MAX_CHARS = 400;

/**
 * The message of `line` if it's an `ERROR` line of the log, else `undefined`.
 *
 * A log line is `<timestamp> <LEVEL>  <message>`, so `ERROR` has to be its
 * second word, after a timestamp: an `INFO` line that mentions `ERROR`, or a
 * continuation line of an earlier message, isn't one.
 */
function errorMessage(line: string): string | undefined {
    const match = /^\s*(\S+)\s+ERROR(?=\s|$)(.*)$/.exec(line);
    return match && /^[0-9]/.test(match[1]) ? match[2] : undefined;
}

/** Whether `line` is the one ark logs when it panics. */
function isPanic(line: string): boolean {
    return errorMessage(line)?.trimStart().startsWith("Panic! In file '") ?? false;
}

/**
 * Where the code quoted in `Error evaluating '<code>': <R error>` ends in
 * `message`, whose `Error evaluating '` is at `start`: the index of the `'` of
 * the `': ` that closes it. It's the first one outside the code's strings and
 * brackets, so an R error that has `': ` in it keeps its text.
 */
function endOfQuotedCode(message: string, start: number): number | undefined {
    let depth = 0;
    let quote: string | undefined;
    for (let i = start + "Error evaluating '".length; i < message.length; i++) {
        const c = message[i];
        if (quote !== undefined) {
            if (c === '\\' && quote === '"') {
                i++;
            } else if (c === quote) {
                quote = undefined;
            }
        } else if (c === '"' || c === '`') {
            quote = c;
        } else if (c === '(' || c === '[' || c === '{') {
            depth++;
        } else if (c === ')' || c === ']' || c === '}') {
            depth = Math.max(0, depth - 1);
        } else if (c === "'" && depth === 0 && message.startsWith(': ', i + 1)) {
            return i;
        }
    }
    return undefined;
}

/**
 * The reason in ark's log `log`: the message of its first panic, else of its
 * last `ERROR` line, on one line.
 *
 * A panic looks like `<time> ERROR  Panic! In file '…' at line N: <message>`,
 * and the message can go on over the following lines until a blank line or a
 * backtrace. When R code failed, the message quotes all of that code
 * (`Error evaluating '<code>': <R error>`); the code is left out.
 */
export function failureReason(log: string): string | undefined {
    const lines = log.split(/\r?\n/);
    const start = lines.findIndex(isPanic);
    let reason: string;
    if (start >= 0) {
        const first = errorMessage(lines[start])!.trimStart();
        const at = first.indexOf("' at line ");
        const colon = at >= 0 ? first.indexOf(': ', at) : -1;
        const parts = [colon >= 0 ? first.slice(colon + 2) : first];
        for (const line of lines.slice(start + 1)) {
            const t = line.trim();
            if (t === '' || t === 'Backtrace:' || t === 'R backtrace:') {
                break;
            }
            parts.push(line);
        }
        reason = parts.join('\n');
    } else {
        const message = [...lines].reverse().map(errorMessage).find((m) => m !== undefined);
        if (message === undefined) {
            return undefined;
        }
        reason = message;
    }
    const evaluating = reason.indexOf("Error evaluating '");
    if (evaluating >= 0) {
        // Code that never closes falls back to the last `': `.
        let end = endOfQuotedCode(reason, evaluating);
        if (end === undefined) {
            const last = reason.lastIndexOf("': ");
            end = last > evaluating ? last : undefined;
        }
        if (end !== undefined) {
            reason = reason.slice(0, evaluating) + reason.slice(end + 3);
        }
    }
    reason = reason.split(/\s+/).filter(Boolean).join(' ');
    if (!reason) {
        return undefined;
    }
    const chars = [...reason];
    return chars.length > MAX_CHARS ? chars.slice(0, MAX_CHARS).join('') + '…' : reason;
}

/** `failureReason` of the log file at `file`, if it can be read. */
export function failureReasonIn(file: string): string | undefined {
    try {
        return failureReason(fs.readFileSync(file, 'utf8'));
    } catch {
        return undefined;
    }
}
