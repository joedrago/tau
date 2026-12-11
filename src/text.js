/*
 * Small text helpers shared by the tools: the output limits, and how sizes are said.
 */

// What one tool result may put into the conversation. The same numbers pi uses, so
// a model that learned their shape there finds the same shape here.
export const MAX_LINES = 2000
export const MAX_BYTES = 50 * 1024

/** A byte count the way a person says it. */
export function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * Keep whole lines from the top of `lines` until either limit is reached.
 * Returns `{ kept, truncated, by }` where `by` is "lines" or "bytes".
 */
export function takeHead(lines, maxLines = MAX_LINES, maxBytes = MAX_BYTES) {
    const kept = []
    let bytes = 0
    for (const line of lines) {
        if (kept.length >= maxLines) return { kept, truncated: true, by: "lines" }
        const size = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0)
        if (bytes + size > maxBytes) return { kept, truncated: true, by: "bytes" }
        kept.push(line)
        bytes += size
    }
    return { kept, truncated: false, by: undefined }
}

/** Cut one line to `max` characters, saying so. */
export function clipLine(line, max) {
    return line.length <= max ? line : `${line.slice(0, max)}… [${line.length - max} more characters]`
}

/** Count the lines in a string the way a person does: a last line with no newline counts. */
export function countLines(text) {
    if (text === "") return 0
    const newlines = text.split("\n").length - 1
    return text.endsWith("\n") ? newlines : newlines + 1
}
