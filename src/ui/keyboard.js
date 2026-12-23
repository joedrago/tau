import { StringDecoder } from "node:string_decoder"

/*
 * The keyboard while tau is working.
 *
 * readline owns the keyboard at the prompt. While the model works, tau reads raw
 * input itself, because readline's key decoder holds a lone Esc back until another
 * key arrives — and Esc is the key that has to work instantly. What it listens for:
 *
 *   Esc        stop the turn; anything queued is then sent
 *   Ctrl-C     stop the turn; a second within a moment quits tau
 *   typing     kept as a draft, and put back at the prompt when the turn ends
 *   Enter      queue the draft
 *   Up         with an empty draft, take back the last message queued
 *
 * The draft and the queue outlive any one turn: they stay here until the REPL or the
 * agent takes them.
 *
 * A question (the network approval menu) sees each key first for as long as it is
 * open, through `modal`.
 */

const DOUBLE_PRESS_MS = 1500
const PASTE_START = "\x1b[200~"
const PASTE_END = "\x1b[201~"

// An arrow key and the like: CSI, SS3, or Alt with a key.
// eslint-disable-next-line no-control-regex
const SEQUENCE = /^\x1b(?:\[[0-?]*[ -/]*[@-~]|O.|[^])/

/** Whether a message is for tau rather than the model. */
export function isCommand(text) {
    return text.trim().startsWith("/")
}

export class Keyboard {
    constructor(stdin = process.stdin) {
        this.stdin = stdin
        this.active = false
        this.draft = ""
        this.queued = []
        this.modalHandler = undefined
        this.lastCtrlC = 0
        this.lastKeyAt = 0
        this.pasting = false
        this.partial = ""
        this.decoder = new StringDecoder("utf8")
        this.onData = (data) => this.handle(this.decoder.write(data))
    }

    /**
     * Take the keyboard. `onAbort` stops the work, `onQuit` leaves tau, and `onChange`
     * is called when the draft or the queue changes.
     */
    start({ onAbort, onQuit, onChange }) {
        this.onAbort = onAbort
        this.onQuit = onQuit
        this.onChange = onChange
        if (!this.stdin.isTTY) return
        this.active = true
        this.stdin.setRawMode(true)
        this.stdin.on("data", this.onData)
        this.stdin.resume()
    }

    /** Give the keyboard back. */
    stop() {
        if (!this.active) return
        this.stdin.off("data", this.onData)
        this.stdin.setRawMode(false)
        this.stdin.pause()
        this.active = false
        this.pasting = false
        this.partial = ""
    }

    /**
     * Take the messages at the front of the queue, as one, or undefined if there are
     * none. A command ends them: it is for the REPL, and what was queued after it
     * waits until it has run.
     */
    takeMessages() {
        const end = this.queued.findIndex(isCommand)
        const taken = this.queued.splice(0, end === -1 ? this.queued.length : end)
        if (taken.length === 0) return undefined
        this.onChange?.()
        return taken.join("\n\n")
    }

    takeDraft() {
        const draft = this.draft
        this.draft = ""
        return draft
    }

    /**
     * Offer all input to `handler` until the returned function is called. It returns
     * true for what it has dealt with; the rest is handled as usual.
     */
    modal(handler) {
        this.modalHandler = handler
        return () => {
            if (this.modalHandler === handler) this.modalHandler = undefined
        }
    }

    handle(data) {
        const handled = !this.pasting && this.modalHandler?.(data)
        this.lastKeyAt = Date.now()
        if (handled) return

        const before = this.draft
        const waiting = this.queued.length
        this.type(this.partial + data)
        if (this.draft !== before || this.queued.length !== waiting) this.onChange?.()
    }

    type(data) {
        let rest = data
        this.partial = ""
        while (rest.length > 0) {
            // A paste arrives wrapped in markers; its newlines are text, not Enter.
            if (this.pasting) {
                if (rest.startsWith(PASTE_END)) {
                    this.pasting = false
                    rest = rest.slice(PASTE_END.length)
                    continue
                }
                // The end marker can be split between two reads.
                if (PASTE_END.startsWith(rest)) {
                    this.partial = rest
                    return
                }
                if (rest.startsWith("\r\n")) rest = rest.slice(1)
                const ch = rest[0]
                if (ch === "\r" || ch === "\n") this.draft += "\n"
                else if (ch === "\t" || (ch >= " " && ch !== "\x7f")) this.draft += ch
                rest = rest.slice(1)
                continue
            }
            if (rest.startsWith(PASTE_START)) {
                this.pasting = true
                rest = rest.slice(PASTE_START.length)
                continue
            }
            const ch = rest[0]
            if (ch === "\x1b") {
                const sequence = SEQUENCE.exec(rest)?.[0]
                if (sequence === undefined) {
                    this.onAbort?.()
                    return
                }
                if ((sequence === "\x1b[A" || sequence === "\x1bOA") && this.draft === "") this.draft = this.queued.pop() ?? ""
                rest = rest.slice(sequence.length)
                continue
            }
            if (ch === "\x03") {
                const now = Date.now()
                if (now - this.lastCtrlC < DOUBLE_PRESS_MS) this.onQuit?.()
                else this.onAbort?.()
                this.lastCtrlC = now
            } else if (ch === "\r" || ch === "\n") {
                if (this.draft.endsWith("\\")) {
                    this.draft = `${this.draft.slice(0, -1)}\n`
                } else {
                    if (this.draft.trim() !== "") this.queued.push(this.draft)
                    this.draft = ""
                }
            } else if (ch === "\x7f" || ch === "\b") {
                this.draft = [...this.draft].slice(0, -1).join("")
            } else if (ch === "\x15") {
                this.draft = "" // Ctrl-U
            } else if (ch === "\x17") {
                this.draft = this.draft.replace(/\S*\s*$/, "") // Ctrl-W
            } else if (ch >= " ") {
                this.draft += ch
            }
            rest = rest.slice(1)
        }
    }
}
