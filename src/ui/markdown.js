/*
 * A small streaming markdown renderer for the terminal: enough to make a model's
 * answer read like a document rather than its source, and no more.
 *
 * Text is shown as it arrives. A line is held back only until its first word says
 * what kind of line it is (a heading, a list item, a fence, a table row), and inline
 * markup only until it is clear whether a `*` is one of a pair or a `[` starts a
 * link. Tables are the exception: a column cannot be aligned until every row is in,
 * so a table is collected whole and drawn when it ends.
 *
 * Newlines are always written outside any colour, so the terminal's record of
 * whether the output ends in a blank line stays true.
 */

// Matching terminal escape codes is the point here, so the control character is meant.
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g

const WIDE = /\p{Emoji_Presentation}|[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/u

/**
 * How many terminal columns `text` takes: escape codes take none, wide characters
 * two. A pictograph that is text by default (⚠) takes one, or two when a variation
 * selector asks for its emoji form, and emoji joined into one count once.
 */
export function visibleWidth(text) {
    let width = 0
    let last = 0
    let joined = false
    for (const char of text.replace(ANSI, "")) {
        if (char === "\u200d") {
            joined = true
        } else if (char === "\ufe0f") {
            if (last === 1) width++
            last = 2
        } else if (!/\p{M}|[\ufe00-\ufe0e]/u.test(char)) {
            last = joined ? 0 : WIDE.test(char) ? 2 : 1
            width += last
            joined = false
        }
    }
    return width
}

/** `text` cut to `width` columns, with an ellipsis if anything was cut. Plain text only. */
export function clipPlain(text, width) {
    if (visibleWidth(text) <= width) return text
    let out = ""
    for (const char of text) {
        if (visibleWidth(out + char) > width - 1) break
        out += char
    }
    return `${out}…`
}

const BULLETS = ["•", "◦", "▪"]
const HEADINGS = [
    ["bold", "magenta"],
    ["bold", "cyan"]
]

/**
 * Inline markup within one line: **bold**, *italic*, `code`, [links](url) and
 * backslash escapes. `_` is left alone, because snake_case names are far more common
 * in a coding agent's answers than underscores meant as emphasis.
 */
class Inline {
    constructor(style, base = []) {
        this.style = style
        this.base = base
        this.hold = ""
        this.bold = false
        this.italic = false
        this.code = false
        this.prev = " "
        this.out = ""
        this.run = ""
        this.runKey = undefined
    }

    styles() {
        if (this.code) return [...this.base, "cyan"]
        const names = [...this.base]
        if (this.bold) names.push("bold")
        if (this.italic) names.push("italic")
        return names
    }

    emit(text, names = this.styles()) {
        const key = names.join(" ")
        if (key !== this.runKey) this.flushRun()
        this.runKey = key
        this.runNames = names
        this.run += text
        this.prev = text.at(-1) ?? this.prev
    }

    flushRun() {
        if (this.run) this.out += this.style(...this.runNames)(this.run)
        this.run = ""
        this.runKey = undefined
    }

    /** Render more of the line. `text` has no newline in it. */
    push(text) {
        const buf = this.hold + text
        this.hold = ""
        let i = 0
        while (i < buf.length) {
            const c = buf[i]
            if (this.code) {
                if (c === "`") this.code = false
                else this.emit(c)
                i++
                continue
            }
            if (c === "\\") {
                if (i + 1 >= buf.length) {
                    this.hold = buf.slice(i)
                    break
                }
                if (/[\\`*_{}[\]()#+\-.!|>~]/.test(buf[i + 1])) {
                    this.emit(buf[i + 1])
                    i += 2
                } else {
                    this.emit(c)
                    i++
                }
                continue
            }
            if (c === "`") {
                this.code = true
                i++
                continue
            }
            if (c === "*") {
                if (i + 1 >= buf.length) {
                    this.hold = buf.slice(i)
                    break
                }
                if (buf[i + 1] === "*") {
                    this.bold = !this.bold
                    i += 2
                    continue
                }
                const opens = !this.italic && /\S/.test(buf[i + 1])
                const closes = this.italic && /\S/.test(this.prev)
                if (opens || closes) this.italic = !this.italic
                else this.emit(c)
                i++
                continue
            }
            if (c === "[") {
                const rest = buf.slice(i)
                const link = rest.match(/^\[([^\]]*)\]\(([^)\s]*)\)/)
                if (link) {
                    const [whole, label, url] = link
                    const shown = new Inline(this.style, [...this.styles(), "underline"]).render(label || url)
                    this.flushRun()
                    this.out += shown
                    if (label && url && label !== url) this.out += this.style(...this.base, "dim")(` (${url})`)
                    this.prev = ")"
                    i += whole.length
                    continue
                }
                // Not a link yet, but it could still turn into one: wait for more.
                if (/^\[[^\]]*(\](\([^)\s]*)?)?$/.test(rest)) {
                    this.hold = rest
                    break
                }
            }
            this.emit(c)
            i++
        }
        this.flushRun()
        const out = this.out
        this.out = ""
        return out
    }

    /** The end of the line: anything held back is shown as it was written. */
    end() {
        const held = this.hold
        this.hold = ""
        this.bold = this.italic = this.code = false
        if (held) this.emit(held)
        this.flushRun()
        const out = this.out
        this.out = ""
        return out
    }

    /** All of `text` at once, for table cells and link labels. */
    render(text) {
        return this.push(text) + this.end()
    }
}

export class MarkdownStream {
    /**
     * `style` is Term.style (so NO_COLOR is honoured) and `width` a function giving
     * the terminal's width, read when a table is drawn.
     */
    constructor({ style, width = () => 100 }) {
        this.style = style
        this.width = width
        this.line = ""
        this.kind = undefined
        this.inline = undefined
        this.fence = undefined
        this.table = undefined
        this.started = false
        this.pendingBlank = false
    }

    /** True while a table is being collected and nothing new can be shown. */
    get collectingTable() {
        return this.table !== undefined
    }

    /** Render more of the answer. Returns what to write now. */
    push(delta) {
        let out = ""
        const parts = delta.split("\n")
        parts.forEach((part, index) => {
            if (index > 0) out += this.finishLine()
            if (part) out += this.feed(part)
        })
        return out
    }

    /** The answer is over: show whatever is still held. */
    end() {
        let out = ""
        if (this.line || this.kind) out += this.finishLine()
        out += this.flushTable()
        this.fence = undefined
        this.started = false
        this.pendingBlank = false
        return out
    }

    /** Anything held for the blank line before content, plus the content's start. */
    begin() {
        let out = ""
        if (this.pendingBlank && this.started) out += "\n"
        this.pendingBlank = false
        this.started = true
        return out
    }

    feed(text) {
        this.line += text
        if (this.kind === undefined) return this.decide(false)
        if (this.kind === "inline") return this.inline.push(text)
        if (this.kind === "code") return text
        return ""
    }

    /**
     * Work out what kind of line this is, once enough of it is in. With `final` the
     * whole line is here and a decision must be made.
     */
    decide(final) {
        const line = this.line
        if (this.fence !== undefined) {
            const closing = line.match(/^\s*(`{3,}|~{3,})\s*$/)
            if (final && closing && closing[1][0] === this.fence[0] && closing[1].length >= this.fence.length) {
                this.kind = "fence-close"
                return ""
            }
            if (!final && /^\s*([`~]+\s*)?$/.test(line)) return ""
            this.kind = "code"
            return this.begin() + line
        }

        if (/^\s*\|/.test(line)) {
            this.kind = "table"
            return ""
        }
        let out = this.flushTable()
        if (!final && !/^\s*\S+\s/.test(line)) return out
        if (final && /^\s*$/.test(line)) {
            this.kind = "blank"
            return out
        }

        const fence = line.match(/^\s*(`{3,}|~{3,})(.*)$/)
        if (fence) {
            if (!final) return out
            this.kind = "fence-open"
            this.fence = fence[1]
            return out
        }
        if (final && /^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
            this.kind = "rule"
            return out
        }

        out += this.begin()
        this.kind = "inline"
        const dim = this.style("dim")
        let match
        if ((match = line.match(/^(#{1,6})\s+/))) {
            this.inline = new Inline(this.style, HEADINGS[match[1].length - 1] ?? ["bold"])
        } else if ((match = line.match(/^(\s*)([-*+])\s+/))) {
            const depth = Math.floor(match[1].length / 2)
            this.inline = new Inline(this.style)
            out += `${match[1]}${this.style("cyan")(BULLETS[depth % BULLETS.length])} `
        } else if ((match = line.match(/^(\s*)(\d{1,9}[.)])\s+/))) {
            this.inline = new Inline(this.style)
            out += `${match[1]}${this.style("cyan")(match[2])} `
        } else if ((match = line.match(/^(\s*)>\s?/))) {
            this.inline = new Inline(this.style, ["italic"])
            out += `${match[1]}${dim("│")} `
        } else {
            match = [""]
            this.inline = new Inline(this.style)
        }
        return out + this.inline.push(line.slice(match[0].length))
    }

    finishLine() {
        let out = ""
        if (this.kind === undefined) out += this.decide(true)
        const dim = this.style("dim")
        switch (this.kind) {
            case "inline":
                out += `${this.inline.end()}\n`
                break
            case "code":
                out += "\n"
                break
            case "fence-open":
            case "fence-close":
                out += `${this.begin()}${dim(this.line.trim())}\n`
                if (this.kind === "fence-close") this.fence = undefined
                break
            case "rule":
                out += `${this.begin()}${dim("─".repeat(Math.min(40, this.width())))}\n`
                break
            case "table":
                this.table ??= []
                this.table.push(this.line)
                break
            case "blank":
                this.pendingBlank = true
                break
        }
        this.line = ""
        this.kind = undefined
        this.inline = undefined
        return out
    }

    /** Draw the table collected so far, if there is one. */
    flushTable() {
        if (!this.table) return ""
        const rows = this.table
        this.table = undefined
        return this.begin() + renderTable(rows, this.style, this.width())
    }
}

/** Split a table row into cells: outer pipes dropped, `\|` and pipes inside `code` kept. */
function splitRow(line) {
    let text = line.trim()
    if (text.startsWith("|")) text = text.slice(1)
    if (text.endsWith("|") && !text.endsWith("\\|")) text = text.slice(0, -1)
    const cells = []
    let cell = ""
    let code = false
    for (let i = 0; i < text.length; i++) {
        const c = text[i]
        if (c === "\\" && text[i + 1] === "|") {
            cell += "|"
            i++
        } else if (c === "`") {
            code = !code
            cell += c
        } else if (c === "|" && !code) {
            cells.push(cell.trim())
            cell = ""
        } else {
            cell += c
        }
    }
    cells.push(cell.trim())
    return cells
}

function renderTable(lines, style, termWidth) {
    const rows = lines.map(splitRow)
    const isRule = (cells) => cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell))
    // Without the |---| row under a header it is not a table, just lines with pipes.
    if (rows.length < 2 || !isRule(rows[1])) {
        return lines.map((line) => `${new Inline(style).render(line)}\n`).join("")
    }
    const align = rows[1].map((cell) => (cell.endsWith(":") ? (cell.startsWith(":") ? "center" : "right") : "left"))
    const body = [rows[0], ...rows.slice(2)]
    const columns = Math.max(...body.map((cells) => cells.length))
    const rendered = body.map((cells, r) =>
        Array.from({ length: columns }, (_, c) => {
            const text = new Inline(style, r === 0 ? ["bold"] : []).render(cells[c] ?? "")
            return { text, plain: text.replace(ANSI, ""), width: visibleWidth(text) }
        })
    )
    const widths = Array.from({ length: columns }, (_, c) => Math.max(1, ...rendered.map((cells) => cells[c].width)))

    // Too wide for the terminal: take a column at a time off the widest one.
    const total = () => widths.reduce((sum, w) => sum + w + 3, -1)
    while (total() > termWidth - 1) {
        const widest = widths.indexOf(Math.max(...widths))
        if (widths[widest] <= 3) break
        widths[widest]--
    }

    const dim = style("dim")
    const pad = (cell, c) => {
        const width = widths[c]
        const text = cell.width > width ? clipPlain(cell.plain, width) : cell.text
        const room = width - visibleWidth(text)
        const where = align[c] ?? "left"
        if (where === "right") return " ".repeat(room) + text
        if (where === "center") return " ".repeat(Math.floor(room / 2)) + text + " ".repeat(Math.ceil(room / 2))
        return text + " ".repeat(room)
    }
    const row = (cells) => ` ${cells.map(pad).join(` ${dim("│")} `)}`.replace(/ +$/, "")
    const rule = dim(widths.map((w) => "─".repeat(w + 2)).join("┼"))
    return [row(rendered[0]), rule, ...rendered.slice(1).map(row)].map((line) => `${line}\n`).join("")
}
