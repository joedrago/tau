import { StringDecoder } from "node:string_decoder"
import { KeyDecoder, KEYS_OFF, KEYS_ON } from "./keys.js"

/*
 * The keyboard: the one reader of stdin, and what keys do while tau is working.
 *
 * At the prompt, input is passed on to readline. While the model works, tau decodes
 * it itself, because readline's key decoder holds a lone Esc back until another
 * key arrives — and Esc is the key that has to work instantly. What it listens for:
 *
 *   Esc        stop the turn; anything queued is then sent
 *   Ctrl-C     stop the turn; a second within a moment quits tau
 *   typing     kept as a draft, and put back at the prompt when the turn ends
 *   Enter      queue the draft; with Shift, Ctrl or Alt, start a new line in it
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

/** Whether input is the Esc key alone. Presses in quick succession arrive together. */
export function isEscape(data) {
    // eslint-disable-next-line no-control-regex
    return /^\x1b+$/.test(data)
}

// An arrow key and the like: CSI, SS3, or Alt with a key.
// eslint-disable-next-line no-control-regex
const SEQUENCE = /^\x1b+(?:\[[0-?]*[ -/]*[@-~]|O.|[^])/

/** Whether a message is for tau rather than the model. */
export function isCommand(text) {
    return text.trim().startsWith("/")
}

export class Keyboard {
    constructor(stdin = process.stdin, stdout = process.stdout) {
        this.stdin = stdin
        this.stdout = stdout
        this.reading = false
        this.active = false
        this.sink = undefined
        this.held = ""
        this.draft = ""
        this.queued = []
        this.modalHandler = undefined
        this.lastCtrlC = 0
        this.lastKeyAt = 0
        this.pasting = false
        this.partial = ""
        this.decoder = new StringDecoder("utf8")
        this.keys = new KeyDecoder()
        this.onData = (data) => {
            const text = this.keys.write(this.decoder.write(data))
            if (text === "") return
            if (this.sink) this.sink(text)
            else this.held += text
        }
    }

    /**
     * Start reading. The terminal stays in raw mode from here to close(): on Windows,
     * leaving raw mode with a read pending restarts it as a read of a whole line,
     * which swallows every key, Esc included, until the next Enter.
     */
    open() {
        if (!this.stdin.isTTY || this.reading) return
        this.reading = true
        this.keys = new KeyDecoder()
        this.stdin.setRawMode(true)
        this.stdout.write(KEYS_ON)
        this.stdin.on("data", this.onData)
        this.stdin.resume()
    }

    /** Stop reading, and leave the terminal as it was found. */
    close() {
        if (!this.reading) return
        this.reading = false
        this.stdin.off("data", this.onData)
        this.stdin.pause()
        this.stdout.write(KEYS_OFF)
        this.stdin.setRawMode(false)
    }

    /** Let another program have the terminal while `work` runs. */
    async lend(work) {
        this.stdin.pause()
        // The pending read is only stopped a tick after pause().
        await new Promise((resolve) => setImmediate(resolve))
        this.close()
        try {
            return work()
        } finally {
            this.open()
        }
    }

    /**
     * Send input to `sink` until the returned function is called. What arrives while
     * nobody is listening is kept for whoever is next.
     */
    attach(sink) {
        this.sink = sink
        const held = this.held
        this.held = ""
        if (held !== "") sink(held)
        return () => {
            if (this.sink === sink) this.sink = undefined
        }
    }

    /**
     * Listen for a turn. `onAbort` stops the work, `onQuit` leaves tau, and `onChange`
     * is called when the draft or the queue changes.
     */
    start({ onAbort, onQuit, onChange }) {
        this.onAbort = onAbort
        this.onQuit = onQuit
        this.onChange = onChange
        this.active = true
        this.detach = this.attach((data) => this.handle(data))
    }

    /** Stop listening. */
    stop() {
        if (!this.active) return
        this.active = false
        this.detach()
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
                const sequence = isEscape(rest) ? undefined : SEQUENCE.exec(rest)?.[0]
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
            } else if (ch === "\n") {
                this.draft += "\n"
            } else if (ch === "\r") {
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
