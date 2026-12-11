/*
 * The terminal, kept simple: colour when it is a terminal and NO_COLOR is unset, a
 * spinner on its own line while something is being waited for, and a record of
 * whether the cursor is at the start of a line so output never lands mid-sentence.
 *
 * It also knows whether the last line out was blank, which is what gap() needs to
 * put exactly one blank line between blocks: asked twice, or after output that
 * already ended in one, it adds nothing.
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
    gray: [90, 39]
}

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

export class Term {
    constructor(out = process.stdout) {
        this.out = out
        this.tty = !!out.isTTY
        this.color = this.tty && !process.env.NO_COLOR
        this.atLineStart = true
        this.blank = true
        this.spinner = undefined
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

    get width() {
        return this.out.columns || 100
    }

    write(text) {
        if (text === "") return
        this.stopSpinner()
        this.out.write(text)
        const trailing = text.length - text.replace(/\n+$/, "").length
        if (trailing === text.length) this.blank ||= this.atLineStart || trailing >= 2
        else this.blank = trailing >= 2
        this.atLineStart = trailing > 0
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
    }

    /** Move to the start of a fresh line if output left the cursor mid-line. */
    newline() {
        if (!this.atLineStart) this.write("\n")
    }

    line(text = "") {
        this.newline()
        this.write(`${text}\n`)
    }

    /** Show a spinner with `text` on its own line until the next write. */
    spin(text) {
        if (!this.tty) return
        this.newline()
        if (this.spinner) {
            this.spinner.text = text
            return
        }
        const spinner = { text, frame: 0, timer: undefined }
        const draw = () => {
            const frame = FRAMES[spinner.frame++ % FRAMES.length]
            this.out.write(`\r\x1b[2K${this.style("cyan")(frame)} ${this.style("dim")(spinner.text)}`)
        }
        spinner.timer = setInterval(draw, 80)
        this.spinner = spinner
        draw()
    }

    stopSpinner() {
        if (!this.spinner) return
        clearInterval(this.spinner.timer)
        this.spinner = undefined
        this.out.write("\r\x1b[2K")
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
