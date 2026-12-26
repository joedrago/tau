import { clipPlain, MarkdownStream } from "./markdown.js"
import { formatDuration, formatTokens, USER_STYLE } from "./term.js"
import { WordWrap } from "./wrap.js"

/*
 * Turning the agent's events into terminal output. One line per tool call, a few
 * dim lines of what it returned, the answer as it streams, and a footer per turn.
 *
 * The left edge belongs to the conversation: what the person said, in a colour of
 * its own, and what the model answered. Everything else is indented under it.
 */

const PREVIEW_LINES = 4
const ERROR_LINES = 8

// Columns in from the left: for tools, thinking and notices, and for tool output.
const ASIDE = 4
const OUTPUT = 6

function preview(text, max) {
    const lines = text.replace(/\s+$/, "").split("\n")
    if (lines.length <= max) return lines
    return [...lines.slice(0, max), `… ${lines.length - max} more lines`]
}

/** Text from a tool with nothing left in it that could move the cursor. */
function printable(text) {
    return (
        text
            // eslint-disable-next-line no-control-regex
            .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[^[\]])/g, "")
            .replaceAll("\t", "    ")
            // eslint-disable-next-line no-control-regex
            .replace(/[\x00-\x1f\x7f-\x9f]/g, "")
    )
}

export class Renderer {
    /** `options.showThinking` is read on every event, so /think takes effect at once. */
    constructor(term, options) {
        this.term = term
        this.options = options
        this.inText = false
        this.markdown = undefined
        this.thinking = undefined
    }

    /** One row of `text`, indented, cut to fit, and only then coloured. */
    row(indent, text, style) {
        const room = Math.max(20, this.term.width - indent - 1)
        this.term.line(" ".repeat(indent) + style(clipPlain(printable(text), room)))
    }

    /** A message from tau itself, wrapped so that all of it can be read. */
    aside(text, style) {
        const wrap = new WordWrap({ indent: ASIDE, width: () => this.term.width - 1, style })
        this.term.line(wrap.push(text) + wrap.end())
    }

    endThinking() {
        if (!this.thinking) return
        this.term.write(this.thinking.end())
        this.term.newline()
        this.thinking = undefined
    }

    /**
     * Where a resumed conversation stands: the last thing the person said and the last
     * answer, in the order they came, so a message that was never answered shows last.
     */
    replay(messages) {
        const said = messages.findLastIndex((message) => message.role === "user" && !message.summary)
        const answered = messages.findLastIndex((message) => message.role === "assistant" && message.content?.trim())
        for (const index of [said, answered].sort((a, b) => a - b)) {
            if (index === -1) continue
            const text = messages[index].content
            if (index === said) this.handle({ type: "user_message", text })
            else {
                this.handle({ type: "text", delta: text })
                this.handle({ type: "assistant_end" })
            }
        }
    }

    handle(event) {
        const t = this.term
        const dim = t.style("dim")
        switch (event.type) {
            case "user_message": {
                const [first, ...rest] = event.text.split("\n")
                const user = t.style(...USER_STYLE)
                t.gap()
                t.line(user(`› ${first}`))
                for (const line of rest) t.line(user(`  ${line}`))
                break
            }
            case "request":
                t.spin("waiting for the model")
                break
            case "reasoning":
                if (!this.inText) t.spin("thinking")
                if (this.options.showThinking) {
                    if (!this.thinking) {
                        t.gap()
                        this.thinking = new WordWrap({
                            indent: ASIDE,
                            width: () => t.width - 1,
                            style: t.style("dim", "italic")
                        })
                    }
                    t.write(this.thinking.push(event.delta))
                }
                break
            case "text":
                this.endThinking()
                if (!this.inText) {
                    t.gap()
                    this.inText = true
                    this.markdown = new MarkdownStream({ style: (...names) => t.style(...names), width: () => t.width })
                }
                t.write(this.markdown.push(event.delta))
                t.spin(this.markdown.collectingTable ? "writing a table" : "answering")
                break
            case "toolcall":
                t.spin(`preparing ${event.name}`)
                break
            case "assistant_end": {
                const partial = this.inText || this.thinking
                this.endThinking()
                if (this.markdown) t.write(this.markdown.end())
                this.markdown = undefined
                this.inText = false
                t.newline()
                if (event.interrupted && partial) this.aside("[interrupted]", dim)
                break
            }
            case "tool_start": {
                const room = Math.max(20, t.width - ASIDE - 1)
                const plain = clipPlain(printable(`▸ ${event.name} ${event.summary}`), room)
                const args = plain.slice(2 + event.name.length)
                t.gap()
                t.line(`${" ".repeat(ASIDE)}${dim("▸")} ${plain.slice(2, 2 + event.name.length)}${dim(args)}`)
                t.spin(event.spinner ?? `running ${event.name}`)
                break
            }
            case "tool_end":
                if (!event.ok) {
                    const color = t.style(event.denied ? "yellow" : "red")
                    for (const line of preview(event.content, ERROR_LINES)) this.row(OUTPUT, line, color)
                } else if (event.diff) {
                    for (const entry of event.diff) {
                        const added = entry.kind === "added"
                        const removed = entry.kind === "removed"
                        const style = added ? t.style("dim", "green") : removed ? t.style("dim", "red") : dim
                        this.row(OUTPUT, `${added ? "+ " : removed ? "- " : ""}${entry.text}`, style)
                    }
                } else if (event.display) {
                    this.row(OUTPUT, event.display, dim)
                } else {
                    for (const line of preview(event.content, PREVIEW_LINES)) this.row(OUTPUT, line, dim)
                }
                break
            case "compaction_start":
                t.spin(`compacting the conversation (${formatTokens(event.tokens)} tokens)`)
                break
            case "compaction_end":
                t.gap()
                this.aside(
                    event.compacted
                        ? `compacted the conversation: ${formatTokens(event.before)} → ${formatTokens(event.after)} tokens`
                        : "nothing to compact yet",
                    dim
                )
                break
            case "notice":
                this.aside(event.message, t.style("yellow"))
                break
            case "error":
                t.gap()
                this.aside(`✗ ${event.message}`, t.style("red"))
                break
            case "turn_end": {
                const parts = [`ctx ${formatTokens(event.contextTokens)}/${formatTokens(event.contextLength)}`]
                if (event.toolCalls > 0) parts.push(`${event.toolCalls} tool call${event.toolCalls === 1 ? "" : "s"}`)
                parts.push(formatDuration(event.ms))
                if (event.aborted) parts.push("interrupted")
                this.aside(parts.join(" · "), dim)
                break
            }
        }
    }
}

/**
 * The quiet renderer for `tau -p`: the answer on stdout, and on stderr a line per
 * tool call and anything that went wrong, so a script reading stdout gets only the
 * answer.
 */
export class PrintRenderer {
    constructor(out = process.stdout, err = process.stderr) {
        this.out = out
        this.err = err
        this.text = ""
    }

    handle(event) {
        switch (event.type) {
            case "text":
                this.text += event.delta
                break
            case "assistant_end":
                // Only the final answer is printed; text before a tool call was
                // narration, and goes to stderr with the tool lines.
                break
            case "tool_start":
                if (this.text.trim()) this.err.write(`${this.text.trim()}\n`)
                this.text = ""
                this.err.write(`▸ ${event.name} ${event.summary}\n`)
                break
            case "tool_end":
                if (!event.ok) this.err.write(`  ${preview(event.content, ERROR_LINES).join("\n  ")}\n`)
                break
            case "error":
                this.err.write(`tau: ${event.message}\n`)
                break
            case "notice":
                this.err.write(`tau: ${event.message}\n`)
                break
            case "turn_end":
                if (this.text.trim()) this.out.write(`${this.text.trim()}\n`)
                this.text = ""
                break
        }
    }
}
