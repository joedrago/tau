import { createReadStream } from "node:fs"
import { open, stat } from "node:fs/promises"
import { StringDecoder } from "node:string_decoder"
import { formatSize, MAX_BYTES, MAX_LINES } from "../text.js"
import { resolvePath } from "./common.js"

// A line longer than this stops being kept in memory and is only measured, so one
// enormous line in a minified file cannot take the process down with it.
const HUGE_LINE = 1024 * 1024

/**
 * Read lines `start` (0-based) up to `start + limit` from a file, one chunk at a
 * time, keeping only what the output limits will let through and counting the
 * rest. Lines are counted the way `text.split("\n")` counts them, which is what the
 * continuation notices promise.
 */
async function selectLines(file, start, limit, signal) {
    const end = limit === undefined ? Infinity : start + limit
    const kept = []
    let keptBytes = 0
    let truncatedBy
    let firstLineBytes = 0
    let lineNo = 0
    let carry = ""
    let carryBytes = 0
    let huge = false

    const finishLine = (text, bytes) => {
        if (lineNo >= start && lineNo < end) {
            if (lineNo === start) firstLineBytes = bytes
            if (truncatedBy === undefined) {
                const size = bytes + (kept.length > 0 ? 1 : 0)
                if (kept.length >= MAX_LINES) truncatedBy = "lines"
                else if (keptBytes + size > MAX_BYTES || text === undefined) truncatedBy = "bytes"
                else {
                    kept.push(text)
                    keptBytes += size
                }
            }
        }
        lineNo++
    }

    const decoder = new StringDecoder("utf8")
    for await (const chunk of createReadStream(file)) {
        if (signal?.aborted) throw new Error("Operation aborted")
        let piece = decoder.write(chunk)
        let newline
        while ((newline = piece.indexOf("\n")) !== -1) {
            const tail = piece.slice(0, newline)
            const bytes = carryBytes + Buffer.byteLength(tail, "utf8")
            finishLine(huge ? undefined : carry + tail, bytes)
            carry = ""
            carryBytes = 0
            huge = false
            piece = piece.slice(newline + 1)
        }
        carryBytes += Buffer.byteLength(piece, "utf8")
        if (!huge) carry += piece
        if (carryBytes > HUGE_LINE) {
            huge = true
            carry = ""
        }
    }
    const rest = decoder.end()
    carryBytes += Buffer.byteLength(rest, "utf8")
    finishLine(huge ? undefined : carry + rest, carryBytes)

    return { kept, truncatedBy, totalLines: lineNo, firstLineBytes }
}

/** Whether the start of a file looks like something other than text. */
async function looksBinary(file) {
    const handle = await open(file, "r")
    try {
        const buffer = Buffer.alloc(8192)
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
        return buffer.subarray(0, bytesRead).includes(0)
    } finally {
        await handle.close()
    }
}

export const read = {
    name: "read",
    snippet: "Read file contents",
    guidelines: ["Use read to examine files instead of running a command to print them."],
    description: `Read the contents of a text file. Output is truncated to ${MAX_LINES} lines or ${MAX_BYTES / 1024}KB (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete.`,
    parameters: {
        type: "object",
        properties: {
            path: { type: "string", description: "Path to the file to read (relative or absolute)" },
            offset: { type: "integer", description: "Line number to start reading from (1-indexed)" },
            limit: { type: "integer", description: "Maximum number of lines to read" }
        },
        required: ["path"]
    },

    summarize(args) {
        const range =
            args.offset || args.limit ? ` (from line ${args.offset ?? 1}${args.limit ? `, ${args.limit} lines` : ""})` : ""
        return `${args.path}${range}`
    },

    async execute(args, ctx) {
        const file = resolvePath(args.path, ctx.cwd)
        let stats
        try {
            stats = await stat(file)
        } catch (error) {
            throw new Error(
                error.code === "ENOENT" ? `${args.path} does not exist.` : `cannot read ${args.path}: ${error.message}`
            )
        }
        if (stats.isDirectory()) throw new Error(`${args.path} is a directory. Use ls to list it.`)
        if (!stats.isFile()) throw new Error(`${args.path} is not a regular file.`)

        if (await looksBinary(file)) {
            const tinjs = ctx.commands?.find((name) => /^tinjs(\.exe)?$/i.test(name))
            const hint = tinjs ? ` To look inside it, use ${tinjs}'s readBytes(path, offset, length).` : ""
            return `${args.path} is a binary file (${formatSize(stats.size)}); read only shows text.${hint}`
        }

        const start = args.offset ? Math.max(0, args.offset - 1) : 0
        const limit = args.limit !== undefined ? Math.max(0, args.limit) : undefined
        const { kept, truncatedBy, totalLines, firstLineBytes } = await selectLines(file, start, limit, ctx.signal)

        if (totalLines === 1 && kept.length === 1 && kept[0] === "" && start === 0) return "(empty file)"
        if (start > 0 && start >= totalLines) {
            throw new Error(`Offset ${args.offset} is beyond end of file (${totalLines} lines total)`)
        }
        const first = start + 1
        if (kept.length === 0 && truncatedBy === "bytes") {
            return `[Line ${first} is ${formatSize(firstLineBytes)}, which exceeds the ${formatSize(MAX_BYTES)} limit. It cannot be read with read.]`
        }
        const text = kept.join("\n")
        if (truncatedBy) {
            const last = first + kept.length - 1
            const limitNote = truncatedBy === "bytes" ? ` (${formatSize(MAX_BYTES)} limit)` : ""
            return `${text}\n\n[Showing lines ${first}-${last} of ${totalLines}${limitNote}. Use offset=${last + 1} to continue.]`
        }
        if (limit !== undefined && start + limit < totalLines) {
            const remaining = totalLines - (start + limit)
            return `${text}\n\n[${remaining} more lines in file. Use offset=${start + limit + 1} to continue.]`
        }
        return text
    }
}
