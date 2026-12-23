import { clipPlain, visibleWidth } from "./markdown.js"
import { wrapText } from "./wrap.js"

/*
 * The terminal, kept simple: colour when it is a terminal and NO_COLOR is unset, a
 * record of whether the cursor is at the start of a line so output never lands
 * mid-sentence, and a live area under the output while tau is working.
 *
 * It also knows whether the last line out was blank, which is what gap() needs to
 * put exactly one blank line between blocks: asked twice, or after output that
 * already ended in one, it adds nothing.
 *
 * The live area is a status row and the message being typed. Output still goes to
 * the terminal's own scrollback: each write erases the live area, prints, and draws
 * the area again below. Between writes the real cursor is hidden and rests where the
 * output left off, never in the area, so erasing is always "clear everything below"
 * and stays right after a resize has rewrapped the screen.
 */

const CODES = {
    bold: [1, 22],
    dim: [2, 22],
    italic: [3, 23],
    underline: [4, 24],
    red: [31, 39],
    green: [32, 39],
    yellow: [33, 39],
    blue: [34, 39],
    magenta: [35, 39],
    cyan: [36, 39],
    gray: [90, 39],
    brightYellow: [93, 39],
    inverse: [7, 27]
}

/** What the person typed, wherever it is shown. Nothing else uses this colour. */
export const USER_STYLE = ["bold", "brightYellow"]

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
const DRAFT_ROWS = 6

// Everything between these two is shown by the terminal as a single update.
const SYNC_START = "\x1b[?2026h"
const SYNC_END = "\x1b[?2026l"
const CLEAR_BELOW = "\x1b[J"
const CLEAR_RIGHT = "\x1b[K"

export class Term {
    constructor(out = process.stdout) {
        this.out = out
        this.tty = !!out.isTTY
        this.color = this.tty && !process.env.NO_COLOR
        this.atLineStart = true
        this.blank = true

        // The logical line the output is on, and the last screen row of it as it wraps
        // at `rowWidth`: its text with colours, and the columns it fills.
        this.lineText = ""
        this.row = ""
        this.col = 0
        this.rowWidth = this.width

        this.live = undefined
        this.status = "working"
        this.question = undefined
        this.draft = ""
        this.queued = 0
    }

    /** Wrap text in one or more styles: `term.style("red", "bold")("text")`. */
    style(...names) {
        return (text) => {
            if (!this.color) return text
            let open = ""
            let close = ""
            for (const name of names) {
                open += `\x1b[${CODES[name][0]}m`
                close = `\x1b[${CODES[name][1]}m` + close
            }
            return `${open}${text}${close}`
        }
    }

    /** The codes that turn styles on, for text that something else will write. */
    open(...names) {
        return this.color ? names.map((name) => `\x1b[${CODES[name][0]}m`).join("") : ""
    }

    get width() {
        return this.out.columns || 100
    }

    write(text) {
        if (text === "") return
        const before = this.live ? SYNC_START + this.erase() : ""
        const trailing = text.length - text.replace(/\n+$/, "").length
        if (trailing === text.length) this.blank ||= this.atLineStart || trailing >= 2
        else this.blank = trailing >= 2
        this.atLineStart = trailing > 0
        this.track(text)
        this.out.write(this.live ? before + text + this.paint() + SYNC_END : text)
    }

    /** Follow where `text` leaves the cursor. Colours are closed within each write. */
    track(text) {
        const newline = text.lastIndexOf("\n")
        if (newline >= 0) {
            this.lineText = ""
            this.row = ""
            this.col = 0
        }
        const tail = text.slice(newline + 1)
        this.lineText += tail
        this.advance(tail)
    }

    advance(text) {
        let open = ""
        // eslint-disable-next-line no-control-regex -- colour codes take no columns
        for (const [part] of text.matchAll(/\x1b\[[0-9;]*m|[^]/gu)) {
            if (part.length > 1 && part[0] === "\x1b") {
                open += part
                this.row += part
                continue
            }
            let col
            if (part === "\t") col = Math.min(this.rowWidth - 1, this.col + 8 - (this.col % 8))
            else if (part >= " " && part <= "~") col = this.col + 1
            else col = visibleWidth(this.row + part)
            // A mark or an emoji selector stays with the character it belongs to.
            if (visibleWidth(part) === 0) col = Math.min(col, this.rowWidth)
            if (col > this.rowWidth) {
                this.row = open
                col = visibleWidth(part)
            }
            this.row += part
            this.col = col
        }
    }

    /**
     * Catch up with a change of the terminal's width. Returns what to print first.
     *
     * Plain text rewraps predictably, so its last row is worked out again. Terminals
     * differ on where a line with wide characters breaks, and printing a row over the
     * wrong place would destroy output, so such a line is left alone and what follows
     * starts on a fresh row.
     */
    refit() {
        // The resize signal can still be on its way, so ask for the size itself.
        this.out._refreshSize?.()
        if (this.rowWidth === this.width) return ""
        this.rowWidth = this.width
        this.row = ""
        this.col = 0
        // eslint-disable-next-line no-control-regex
        if (/^[\x1b -~]*$/.test(this.lineText)) {
            this.advance(this.lineText)
            return ""
        }
        this.lineText = ""
        this.atLineStart = true
        this.blank = false
        return "\n"
    }

    /**
     * Put the cursor back at the end of the output by printing the current row again.
     * That lands where the terminal itself put it, even just past the last column,
     * where moving there would lose the pending wrap.
     */
    park() {
        return `\r${this.row}`
    }

    erase() {
        return this.refit() + CLEAR_BELOW + this.park()
    }

    /** Draw the live area below the output and come back. */
    paint() {
        const fresh = this.refit()
        // One blank row between the output and the area, using what is already blank.
        const offset = this.col > 0 ? 2 : this.blank ? 0 : 1
        const rows = this.liveRows()
        const up = offset + rows.length - 1
        return (
            fresh +
            `\n${CLEAR_RIGHT}`.repeat(offset) +
            rows.join(`${CLEAR_RIGHT}\n`) +
            CLEAR_BELOW +
            (up > 0 ? `\x1b[${up}A` : "") +
            this.park()
        )
    }

    liveRows() {
        const width = Math.max(10, this.width - 1)
        const dim = this.style("dim")
        const user = this.style(...USER_STYLE)
        let status
        if (this.question !== undefined) {
            status = `  ${dim(clipPlain(this.question, width - 2))}`
        } else {
            const hint = this.queued > 0 ? `${this.queued} queued · Esc to send now · ↑ to edit` : "Esc to stop"
            const frame = FRAMES[this.live.frame % FRAMES.length]
            status = `${this.style("cyan")(frame)} ${dim(clipPlain(`${this.status} · ${hint}`, width - 2))}`
        }

        // The end of a long draft is the part being typed, so that is what shows.
        const room = Math.max(1, Math.min(DRAFT_ROWS, (this.out.rows || 24) - 5))
        const all = wrapText(this.draft, width - 3)
        const shown = all.slice(-room)
        const cursor = this.question === undefined ? this.style("inverse")(" ") : ""
        const draft = shown.map((line, i) => {
            const mark = i > 0 ? "  " : all.length > room ? "… " : "› "
            return user(mark + line) + (i === shown.length - 1 ? cursor : "")
        })
        return [status, ...draft]
    }

    redraw() {
        if (this.live) this.out.write(SYNC_START + this.paint() + SYNC_END)
    }

    /** Show the live area until stopLive(). Pastes arrive marked as such meanwhile. */
    startLive() {
        if (!this.tty || this.live) return
        this.live = { frame: 0, timer: undefined }
        this.live.timer = setInterval(() => {
            this.live.frame++
            this.redraw()
        }, 80)
        this.out.write("\x1b[?25l\x1b[?2004h")
        this.redraw()
    }

    stopLive() {
        if (!this.live) return
        clearInterval(this.live.timer)
        this.live = undefined
        this.status = "working"
        this.question = undefined
        this.out.write(`${this.erase()}\x1b[?2004l\x1b[?25h`)
    }

    /** What tau is doing, for the live area. */
    spin(text) {
        if (this.status === text) return
        this.status = text
        this.redraw()
    }

    /** Replace the status with a question's instructions; undefined takes them away. */
    ask(text) {
        this.question = text
        this.redraw()
    }

    /** What is being typed, and how many messages are waiting to be sent. */
    setDraft(draft, queued) {
        this.draft = draft
        this.queued = queued
        this.redraw()
    }

    /** One blank line before the next block, unless the output already ends in one. */
    gap() {
        this.newline()
        if (!this.blank) this.write("\n")
    }

    /**
     * Note that something other than this class moved the cursor to a fresh line:
     * readline echoing the Enter that finished a message, or an editor exiting.
     */
    afterInput() {
        this.atLineStart = true
        this.blank = false
        this.track("\n")
    }

    /** Move to the start of a fresh line if output left the cursor mid-line. */
    newline() {
        if (!this.atLineStart) this.write("\n")
    }

    line(text = "") {
        this.newline()
        this.write(`${text}\n`)
    }
}

/** A token count the way the footer says it: 812, 41.2k, 1.0M. */
export function formatTokens(n) {
    if (n < 1000) return String(n)
    if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`
    return `${(n / 1_000_000).toFixed(1)}M`
}

/** A duration the way the footer says it. */
export function formatDuration(ms) {
    if (ms < 1000) return `${ms}ms`
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
    const minutes = Math.floor(ms / 60_000)
    return `${minutes}m${Math.round((ms % 60_000) / 1000)}s`
}
