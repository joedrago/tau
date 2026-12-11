import { stat } from "node:fs/promises"
import path from "node:path"
import { clipLine, formatSize, MAX_BYTES } from "../text.js"
import { resolvePath } from "./common.js"
import { runRg } from "./rg.js"

const DEFAULT_LIMIT = 100
const MAX_LINE_LENGTH = 500

export const grep = {
    name: "grep",
    snippet: "Search file contents for patterns (respects .gitignore)",
    guidelines: [],
    description: `Search file contents for a pattern. Returns matching lines with file paths and line numbers. Respects .gitignore. Output is truncated to ${DEFAULT_LIMIT} matches or ${MAX_BYTES / 1024}KB (whichever is hit first). Long lines are truncated to ${MAX_LINE_LENGTH} chars.`,
    parameters: {
        type: "object",
        properties: {
            pattern: { type: "string", description: "Search pattern (regex or literal string)" },
            path: { type: "string", description: "Directory or file to search (default: current directory)" },
            glob: { type: "string", description: "Filter files by glob pattern, e.g. '*.ts' or '**/*.spec.ts'" },
            ignoreCase: { type: "boolean", description: "Case-insensitive search (default: false)" },
            literal: { type: "boolean", description: "Treat pattern as literal string instead of regex (default: false)" },
            context: { type: "integer", description: "Number of lines to show before and after each match (default: 0)" },
            limit: { type: "integer", description: `Maximum number of matches to return (default: ${DEFAULT_LIMIT})` }
        },
        required: ["pattern"]
    },

    summarize(args) {
        return `${JSON.stringify(args.pattern)}${args.path ? ` in ${args.path}` : ""}${args.glob ? ` (${args.glob})` : ""}`
    },

    async execute(args, ctx) {
        const target = resolvePath(args.path ?? ".", ctx.cwd)
        let isFile
        try {
            isFile = (await stat(target)).isFile()
        } catch {
            throw new Error(`${args.path ?? "."} does not exist.`)
        }

        const limit = Math.max(1, args.limit ?? DEFAULT_LIMIT)
        const context = Math.max(0, Math.min(args.context ?? 0, 50))
        const rgArgs = ["--json"]
        if (args.ignoreCase) rgArgs.push("--ignore-case")
        if (args.literal) rgArgs.push("--fixed-strings")
        if (context > 0) rgArgs.push("--context", String(context))
        if (args.glob) rgArgs.push("--glob", args.glob.replace(/^(!?)\.\//, "$1"))
        // A directory is searched from inside it, so globs are rooted where the model
        // expects and the paths that come back are relative to what it asked for.
        rgArgs.push("--", args.pattern, isFile ? path.basename(target) : ".")
        const cwd = isFile ? path.dirname(target) : target

        const out = []
        let bytes = 0
        let matches = 0
        let notice
        const add = (line) => {
            const size = Buffer.byteLength(line, "utf8") + 1
            if (bytes + size > MAX_BYTES) {
                notice = `${formatSize(MAX_BYTES)} limit reached`
                return false
            }
            out.push(line)
            bytes += size
            return true
        }

        const { code, stderr } = await runRg(ctx.rgPath, rgArgs, {
            cwd,
            signal: ctx.signal,
            onLine(raw) {
                let event
                try {
                    event = JSON.parse(raw)
                } catch {
                    return true
                }
                if (event.type !== "match" && event.type !== "context") return true
                if (event.type === "match" && matches >= limit) {
                    notice = `${limit} matches limit reached`
                    return false
                }
                const file = (event.data.path.text ?? "").replace(/^\.\//, "")
                const text = clipLine((event.data.lines.text ?? "").replace(/\r?\n$/, ""), MAX_LINE_LENGTH)
                const separator = event.type === "match" ? ":" : "-"
                if (event.type === "match") matches++
                return add(`${file}${separator}${event.data.line_number}${separator} ${text}`)
            }
        })

        if (code === 2 && out.length === 0) throw new Error(`rg failed: ${stderr.trim() || "exit code 2"}`)
        if (out.length === 0) return "No matches found"
        const text = out.join("\n")
        return notice ? `${text}\n\n[${notice}; refine the pattern or use path/glob to narrow it]` : text
    }
}
