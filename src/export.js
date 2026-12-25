import { statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { expandTilde } from "./paths.js"
import { readEntries } from "./session.js"
import { clipLine } from "./text.js"
import { sessionTools } from "./tools/index.js"

/*
 * A session as Markdown, for reading outside tau.
 *
 * It is rendered from the session file rather than the live history, because the
 * file still has everything a compaction replaced: the export is the whole
 * conversation, with a note where each compaction happened.
 *
 * Tool calls are HTML <details> boxes, which Markdown viewers show collapsed. The
 * Markdown inside one is only rendered as such when blank lines set it apart from
 * the tags.
 */

// Every tool, whatever this session has enabled: the one being exported may have had more.
const TOOLS = new Map(
    sessionTools({ rgPath: "rg", netEnabled: true, searchEnabled: true }).tools.map((tool) => [tool.name, tool])
)

// The most characters of a call's arguments to show on its closed box.
const MAX_SUMMARY = 120

/**
 * Write the session in `file` out as Markdown and return the path written.
 *
 * `target` is relative to `cwd` and may start with `~`. Left out, or naming a
 * directory, it gets a name made from the time. An existing file is never replaced.
 */
export function exportSession(file, { target, cwd, home, reasoning = false, now = new Date() }) {
    const name = `tau-${now.toISOString().slice(0, 19).replace(/:/g, "-")}.md`
    let out = target ? path.resolve(cwd, expandTilde(target, home)) : path.join(cwd, name)
    if (statSync(out, { throwIfNoEntry: false })?.isDirectory()) out = path.join(out, name)
    const text = sessionMarkdown(readEntries(file), { reasoning })
    try {
        writeFileSync(out, text, { flag: "wx" })
    } catch (error) {
        if (error.code === "EEXIST") throw new Error(`${out} already exists`, { cause: error })
        throw error
    }
    return out
}

/** Render session file entries as Markdown. */
export function sessionMarkdown(entries, { reasoning = false } = {}) {
    const blocks = ["# tau session"]
    const header = entries.find((entry) => entry.type === "session")
    if (header) blocks.push(`- Model: ${header.model}\n- Directory: ${header.cwd}\n- Started: ${header.started}`)

    entries.forEach((entry, i) => {
        if (entry.type === "compaction") {
            blocks.push(
                "---",
                "*The conversation before this point was compacted into this summary:*",
                quote(entry.summary),
                "---"
            )
        } else if (entry.type === "message" && entry.message.role === "user") {
            blocks.push("## User", entry.message.content)
        } else if (entry.type === "message" && entry.message.role === "assistant") {
            const { content, reasoning: thoughts, tool_calls: calls = [] } = entry.message
            blocks.push("## Assistant")
            if (reasoning && thoughts) blocks.push("*Reasoning:*", quote(thoughts))
            if (content) blocks.push(content)
            const results = resultsAfter(entries, i)
            for (const call of calls) blocks.push(...toolCall(call, results.get(call.id)))
        }
    })
    return `${blocks.map((block) => String(block).trimEnd()).join("\n\n")}\n`
}

/**
 * The tool results that directly follow the message at `index`, by call id. Only
 * those: a server may use the same ids again in a later turn.
 */
function resultsAfter(entries, index) {
    const results = new Map()
    for (const { type, message } of entries.slice(index + 1)) {
        if (type !== "message" || message.role !== "tool") break
        results.set(message.tool_call_id, message.content)
    }
    return results
}

/** One tool call and its result, in a collapsed box. Multi-line arguments get blocks of their own, so code stays readable. */
function toolCall(call, result) {
    const { name, arguments: raw } = call.function
    const blocks = []
    let args
    try {
        args = JSON.parse(raw)
    } catch {
        // Not JSON; shown as the model wrote it.
    }
    if (args && typeof args === "object" && !Array.isArray(args)) {
        const isLong = ([, value]) => typeof value === "string" && value.includes("\n")
        const all = Object.entries(args)
        const short = all.filter((arg) => !isLong(arg))
        if (short.length > 0) blocks.push(fence(JSON.stringify(Object.fromEntries(short), null, 2), "json"))
        for (const [key, value] of all.filter(isLong)) blocks.push(`\`${key}\`:`, fence(value))
    } else if (raw) {
        blocks.push(fence(raw))
    }
    blocks.push(...(result === undefined ? ["*No result was recorded.*"] : ["Result:", fence(result)]))
    const about = summarize(name, args)
    const title = `Tool: <b>${escapeHtml(name)}</b>${about && ` <code>${escapeHtml(about)}</code>`}`
    return [`<details>\n<summary>${title}</summary>`, ...blocks, "</details>"]
}

/** What a call was about, on one line, or "" when its tool or its arguments make no sense. */
function summarize(name, args) {
    try {
        return clipLine(TOOLS.get(name).summarize(args).replace(/\s+/g, " ").trim(), MAX_SUMMARY)
    } catch {
        return ""
    }
}

function escapeHtml(text) {
    return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

/** A code block whose fence is longer than any run of backticks inside it. */
function fence(text, language = "") {
    const body = String(text).replace(/\n$/, "")
    const longest = Math.max(0, ...(body.match(/`+/g) ?? []).map((run) => run.length))
    const marks = "`".repeat(Math.max(3, longest + 1))
    return `${marks}${language}\n${body}\n${marks}`
}

function quote(text) {
    return String(text)
        .trimEnd()
        .split("\n")
        .map((line) => `> ${line}`.trimEnd())
        .join("\n")
}
