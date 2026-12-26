import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import path from "node:path"
import readline from "node:readline"
import { PassThrough } from "node:stream"
import { USER_STYLE } from "./term.js"

/*
 * Reading what the person types at the prompt.
 *
 * Plain readline, so line editing, history and Ctrl-R behave the way a shell does,
 * with three additions for messages longer than a line:
 *
 *   - Bracketed paste: a pasted block arrives as one message, newlines and all,
 *     instead of being sent a line at a time.
 *   - Enter with Shift, Ctrl or Alt starts a new line. It arrives as \n; see keys.js.
 *   - A line ending in a backslash continues on the next.
 *
 * The prompt turns the person's colour on and leaves it on, so readline's echo of
 * what they type is in it too; finishing the message turns it off.
 *
 * /edit, for anything longer, is the REPL's: it opens $EDITOR.
 */

const HISTORY_SIZE = 500
const DOUBLE_PRESS_MS = 1500

export class Input {
    constructor({ term, keyboard, historyFile }) {
        this.term = term
        this.keyboard = keyboard
        this.historyFile = historyFile
        this.history = loadHistory(historyFile)
        this.lastCtrlC = 0
    }

    /**
     * Read one message. Resolves to the text, or null when the person is done
     * (Ctrl-D, or Ctrl-C twice). `prefill` is what the message starts out as; of
     * several lines, the last is the one that can be edited.
     */
    read({ prefill = "" } = {}) {
        return new Promise((resolve) => {
            const color = this.term.open(...USER_STYLE)
            const reset = color && "\x1b[0m"
            const prompt = `${color}› `
            const more = `${color}… `
            // Not stdin itself, which readline would take in and out of raw mode.
            const stream = new PassThrough()
            const rl = readline.createInterface({
                input: stream,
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
            // What was right of the cursor when a new line was asked for.
            let carried

            const onKeypress = (_str, key) => {
                if (key?.name === "paste-start") pasting = true
                else if (key?.name === "paste-end") pasting = false
                else if (key?.name === "enter" && !pasting) {
                    carried = rl.line.slice(rl.cursor)
                    if (carried !== "") rl.write(null, { ctrl: true, name: "k" })
                }
            }
            // Ahead of readline's own listener, which acts on the key.
            stream.prependListener("keypress", onKeypress)
            const detach = this.keyboard.attach((data) => stream.write(data))
            process.stdout.write("\x1b[?2004h")

            const finish = (value) => {
                if (done) return
                done = true
                detach()
                stream.off("keypress", onKeypress)
                process.stdout.write(`${reset}\x1b[?2004l`)
                this.history = rl.history
                rl.close()
                resolve(value)
            }

            rl.on("line", (line) => {
                if (pasting) {
                    pending.push(line)
                    return
                }
                if (carried !== undefined) {
                    const rest = carried
                    carried = undefined
                    pending.push(line)
                    rl.setPrompt(more)
                    rl.prompt()
                    if (rest !== "") {
                        rl.write(rest)
                        rl.write(null, { ctrl: true, name: "a" })
                    }
                    return
                }
                if (line.endsWith("\\")) {
                    pending.push(line.slice(0, -1))
                    rl.setPrompt(more)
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
                process.stdout.write(`${reset}\n${this.term.style("dim")("(Ctrl-C again to quit, or /exit)")}\n`)
                rl.prompt()
            })
            rl.on("close", () => finish(null))

            const lines = prefill.split("\n")
            const last = lines.pop()
            for (const line of lines) {
                process.stdout.write(`${pending.length === 0 ? prompt : more}${line}\n`)
                pending.push(line)
            }
            if (pending.length > 0) rl.setPrompt(more)
            rl.prompt()
            if (last) rl.write(last)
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
