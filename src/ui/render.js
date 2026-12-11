import { MarkdownStream } from "./markdown.js"
import { formatDuration, formatTokens } from "./term.js"

/*
 * Turning the agent's events into terminal output. One line per tool call, a few
 * dim lines of what it returned, the answer as it streams, and a footer per turn.
 */

const PREVIEW_LINES = 4
const ERROR_LINES = 8

function preview(text, max) {
    const lines = text.replace(/\s+$/, "").split("\n")
    if (lines.length <= max) return lines
    return [...lines.slice(0, max), `… ${lines.length - max} more lines`]
}

export class Renderer {
    /** `options.showThinking` is read on every event, so /think takes effect at once. */
    constructor(term, options) {
        this.term = term
        this.options = options
        this.inText = false
        this.inReasoning = false
        this.markdown = undefined
    }

    clip(line) {
        const width = Math.max(20, this.term.width - 4)
        return line.length > width ? `${line.slice(0, width - 1)}…` : line
    }

    handle(event) {
        const t = this.term
        const dim = t.style("dim")
        switch (event.type) {
            case "request":
                // The gap goes in before the spinner, so the answer or tool line that
                // replaces it lands where the spinner was instead of a line lower.
                t.gap()
                t.spin("waiting for the model")
                break
            case "reasoning":
                if (this.options.showThinking) {
                    if (!this.inReasoning) {
                        t.gap()
                        this.inReasoning = true
                    }
                    t.write(t.style("dim", "italic")(event.delta))
                } else if (!this.inText) {
                    t.spin("thinking")
                }
                break
            case "text":
                if (this.inReasoning) {
                    t.newline()
                    this.inReasoning = false
                }
                if (!this.inText) {
                    t.gap()
                    this.inText = true
                    this.markdown = new MarkdownStream({ style: (...names) => t.style(...names), width: () => t.width })
                }
                t.write(this.markdown.push(event.delta))
                if (this.markdown.collectingTable) t.spin("writing a table")
                break
            case "toolcall":
                if (!this.inText) t.spin(`preparing ${event.name}`)
                break
            case "assistant_end":
                t.stopSpinner()
                if (this.markdown) t.write(this.markdown.end())
                this.markdown = undefined
                if (this.inText || this.inReasoning) t.newline()
                if (event.interrupted && (this.inText || this.inReasoning)) t.line(dim("[interrupted]"))
                this.inText = false
                this.inReasoning = false
                break
            case "tool_start": {
                // Clipped as plain text, so the width is measured without escape codes,
                // and only then coloured.
                const plain = this.clip(`▸ ${event.name} ${event.summary}`)
                const rest = plain.slice(2 + event.name.length)
                t.gap()
                t.line(`${t.style("cyan")("▸")} ${t.style("bold", "cyan")(event.name)}${rest}`)
                t.spin(event.spinner ?? `running ${event.name}`)
                break
            }
            case "tool_end":
                t.stopSpinner()
                if (!event.ok) {
                    const color = t.style(event.denied ? "yellow" : "red")
                    for (const line of preview(event.content, ERROR_LINES)) t.line(color(`  ${this.clip(line)}`))
                } else if (event.diff) {
                    for (const entry of event.diff) {
                        const style = entry.kind === "added" ? t.style("green") : entry.kind === "removed" ? t.style("red") : dim
                        const mark = entry.kind === "added" ? "+ " : entry.kind === "removed" ? "- " : ""
                        t.line(style(this.clip(`  ${mark}${entry.text}`)))
                    }
                } else if (event.display) {
                    t.line(dim(`  ${event.display}`))
                } else {
                    for (const line of preview(event.content, PREVIEW_LINES)) t.line(dim(`  ${this.clip(line)}`))
                }
                break
            case "compaction_start":
                t.gap()
                t.spin(`compacting the conversation (${formatTokens(event.tokens)} tokens)`)
                break
            case "compaction_end":
                t.stopSpinner()
                t.line(
                    dim(
                        event.compacted
                            ? `compacted the conversation: ${formatTokens(event.before)} → ${formatTokens(event.after)} tokens`
                            : "nothing to compact yet"
                    )
                )
                break
            case "notice":
                t.line(t.style("yellow")(event.message))
                break
            case "error":
                t.stopSpinner()
                t.gap()
                t.line(t.style("red")(`✗ ${event.message}`))
                break
            case "turn_end": {
                t.stopSpinner()
                const parts = [`ctx ${formatTokens(event.contextTokens)}/${formatTokens(event.contextLength)}`]
                if (event.toolCalls > 0) parts.push(`${event.toolCalls} tool call${event.toolCalls === 1 ? "" : "s"}`)
                parts.push(formatDuration(event.ms))
                if (event.aborted) parts.push("interrupted")
                t.line(dim(parts.join(" · ")))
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
