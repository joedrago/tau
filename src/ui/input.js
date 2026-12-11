import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import path from "node:path"
import readline from "node:readline"

/*
 * Reading what the person types at the prompt.
 *
 * Plain readline, so line editing, history and Ctrl-R behave the way a shell does,
 * with two additions for messages longer than a line:
 *
 *   - Bracketed paste: a pasted block arrives as one message, newlines and all,
 *     instead of being sent a line at a time.
 *   - A line ending in a backslash continues on the next.
 *
 * /edit, for anything longer, is the REPL's: it opens $EDITOR.
 */

const HISTORY_SIZE = 500
const DOUBLE_PRESS_MS = 1500

export class Input {
    constructor({ term, historyFile }) {
        this.term = term
        this.historyFile = historyFile
        this.history = loadHistory(historyFile)
        this.lastCtrlC = 0
    }

    /**
     * Read one message. Resolves to the text, or null when the person is done
     * (Ctrl-D, or Ctrl-C twice). `prefill` is put on the line to start from.
     */
    read({ prompt, prefill = "" }) {
        return new Promise((resolve) => {
            const rl = readline.createInterface({
                input: process.stdin,
                output: process.stdout,
                terminal: true,
                history: this.history,
                historySize: HISTORY_SIZE,
                removeHistoryDuplicates: true,
                prompt
            })
            const pending = []
            let pasting = false
            let done = false

            const onKeypress = (_str, key) => {
                if (key?.name === "paste-start") pasting = true
                else if (key?.name === "paste-end") pasting = false
            }
            process.stdin.on("keypress", onKeypress)
            process.stdout.write("\x1b[?2004h")

            const finish = (value) => {
                if (done) return
                done = true
                process.stdin.off("keypress", onKeypress)
                process.stdout.write("\x1b[?2004l")
                this.history = rl.history
                rl.close()
                resolve(value)
            }

            rl.on("line", (line) => {
                if (pasting) {
                    pending.push(line)
                    return
                }
                if (line.endsWith("\\")) {
                    pending.push(line.slice(0, -1))
                    rl.setPrompt(this.term.style("dim")("… "))
                    rl.prompt()
                    return
                }
                pending.push(line)
                const text = pending.join("\n")
                if (text.trim() !== "") this.remember(text)
                finish(text)
            })
            rl.on("SIGINT", () => {
                if (rl.line !== "" || pending.length > 0) {
                    pending.length = 0
                    rl.write(null, { ctrl: true, name: "u" })
                    process.stdout.write("\n")
                    rl.setPrompt(prompt)
                    rl.prompt()
                    return
                }
                const now = Date.now()
                if (now - this.lastCtrlC < DOUBLE_PRESS_MS) {
                    process.stdout.write("\n")
                    finish(null)
                    return
                }
                this.lastCtrlC = now
                process.stdout.write(this.term.style("dim")("\n(Ctrl-C again to quit, or /exit)\n"))
                rl.prompt()
            })
            rl.on("close", () => finish(null))

            rl.prompt()
            if (prefill) rl.write(prefill)
        })
    }

    remember(text) {
        if (!this.historyFile || text.includes("\n")) return
        try {
            mkdirSync(path.dirname(this.historyFile), { recursive: true, mode: 0o700 })
            appendFileSync(this.historyFile, `${text}\n`, { mode: 0o600 })
        } catch {
            // History is a convenience; failing to save it is not worth a word.
        }
    }
}

/** The saved history, newest first, as readline wants it. */
function loadHistory(file) {
    if (!file) return []
    try {
        const lines = readFileSync(file, "utf8")
            .split("\n")
            .filter((line) => line.trim() !== "")
        return [...new Set(lines.slice(-HISTORY_SIZE).reverse())]
    } catch {
        return []
    }
}
