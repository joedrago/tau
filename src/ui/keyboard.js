/*
 * The keyboard while a turn is running.
 *
 * readline owns the keyboard at the prompt. While the model works, tau reads raw
 * input itself, because readline's key decoder holds a lone Esc back until another
 * key arrives — and Esc is the key that has to work instantly. What it listens for:
 *
 *   Esc        stop the turn
 *   Ctrl-C     stop the turn; a second within a moment quits tau
 *   typing     kept as type-ahead, and put back at the prompt when the turn ends
 *   Enter      queue what was typed; it is sent when the turn ends
 *
 * A question (the network approval menu) takes the keyboard over for as long as it
 * is open, through `modal`.
 */

const DOUBLE_PRESS_MS = 1500

export class Keyboard {
    constructor(stdin = process.stdin) {
        this.stdin = stdin
        this.active = false
        this.typeahead = ""
        this.queued = []
        this.modalHandler = undefined
        this.lastCtrlC = 0
        this.pasting = false
        this.onData = (data) => this.handle(data.toString("utf8"))
    }

    /** Take the keyboard for a turn. `onAbort` stops it; `onQuit` leaves tau. */
    start({ onAbort, onQuit, onQueued }) {
        this.onAbort = onAbort
        this.onQuit = onQuit
        this.onQueued = onQueued
        if (!this.stdin.isTTY) return
        this.active = true
        this.stdin.setRawMode(true)
        this.stdin.on("data", this.onData)
        this.stdin.resume()
    }

    /** Give the keyboard back. Returns the type-ahead and the queued messages. */
    stop() {
        if (this.active) {
            this.stdin.off("data", this.onData)
            this.stdin.setRawMode(false)
            this.stdin.pause()
            this.active = false
        }
        const result = { typeahead: this.typeahead, queued: this.queued }
        this.typeahead = ""
        this.queued = []
        return result
    }

    /** Route every keypress to `handler` until the returned function is called. */
    modal(handler) {
        this.modalHandler = handler
        return () => {
            if (this.modalHandler === handler) this.modalHandler = undefined
        }
    }

    handle(data) {
        if (this.modalHandler) {
            this.modalHandler(data)
            return
        }
        // A paste arrives wrapped in markers; its newlines are text, not Enter.
        let rest = data
        while (rest.length > 0) {
            if (rest.startsWith("\x1b[200~")) {
                this.pasting = true
                rest = rest.slice(6)
                continue
            }
            if (rest.startsWith("\x1b[201~")) {
                this.pasting = false
                rest = rest.slice(6)
                continue
            }
            const ch = rest[0]
            if (this.pasting) {
                this.typeahead += ch === "\r" ? "\n" : ch
                rest = rest.slice(1)
                continue
            }
            if (ch === "\x1b") {
                // A lone Esc is a key; Esc followed by more is an escape sequence
                // (an arrow key and the like), which type-ahead has no use for.
                if (rest.length === 1) this.onAbort?.()
                return
            }
            if (ch === "\x03") {
                const now = Date.now()
                if (now - this.lastCtrlC < DOUBLE_PRESS_MS) this.onQuit?.()
                else this.onAbort?.()
                this.lastCtrlC = now
            } else if (ch === "\r" || ch === "\n") {
                if (this.typeahead.trim() !== "") {
                    this.queued.push(this.typeahead)
                    this.onQueued?.(this.typeahead)
                }
                this.typeahead = ""
            } else if (ch === "\x7f" || ch === "\b") {
                this.typeahead = [...this.typeahead].slice(0, -1).join("")
            } else if (ch === "\x15") {
                this.typeahead = "" // Ctrl-U
            } else if (ch >= " ") {
                this.typeahead += ch
            }
            rest = rest.slice(1)
        }
    }
}
