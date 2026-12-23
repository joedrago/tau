import { visibleWidth } from "./markdown.js"

/*
 * Word wrapping for text that is indented, where the terminal's own wrapping would
 * put every row after the first back at the left edge.
 */

/**
 * Wraps text as it streams. A word is held back until it ends, since only then is it
 * known which row it fits on. Blank lines are kept to one, with none at the ends.
 */
export class WordWrap {
    /** `width` is a function giving the columns there are, indent included. */
    constructor({ indent = 0, width, style = (text) => text }) {
        this.pad = " ".repeat(indent)
        this.room = () => Math.max(10, width() - indent)
        this.style = style
        this.started = false
        this.newlines = 0
        this.col = 0
        this.space = ""
        this.word = ""
    }

    push(text) {
        let out = ""
        for (const char of text) {
            if (char === "\n") {
                out += this.flush()
                this.space = ""
                this.newlines++
            } else if (char === " " || char === "\t") {
                out += this.flush()
                this.space += char === "\t" ? "    " : char
            } else if (char >= " ") {
                if (visibleWidth(this.word + char) > this.room()) out += this.flush()
                this.word += char
            }
        }
        return out
    }

    /** Whatever is held back. */
    end() {
        return this.flush()
    }

    flush() {
        if (this.word === "") return ""
        let out = ""
        const width = visibleWidth(this.word)
        if (this.newlines > 0) {
            if (this.started) out += "\n".repeat(Math.min(2, this.newlines))
            this.newlines = 0
            this.col = 0
        }
        if (this.col + this.space.length + width > this.room()) {
            if (this.col > 0) out += "\n"
            this.col = 0
            this.space = ""
        }
        out += this.style((this.col === 0 ? this.pad : "") + this.space + this.word)
        this.col += this.space.length + width
        this.started = true
        this.space = ""
        this.word = ""
        return out
    }
}

/** `text` as rows of at most `width` columns, broken anywhere, every character kept. */
export function wrapText(text, width) {
    const rows = []
    for (const line of text.replaceAll("\t", "    ").split("\n")) {
        let row = ""
        for (const char of line) {
            if (visibleWidth(row + char) > width) {
                rows.push(row)
                row = ""
            }
            row += char
        }
        rows.push(row)
    }
    return rows
}
