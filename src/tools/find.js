import { stat } from "node:fs/promises"
import { formatSize, MAX_BYTES } from "../text.js"
import { resolvePath } from "./common.js"
import { runRg } from "./rg.js"

const DEFAULT_LIMIT = 1000

export const find = {
    name: "find",
    snippet: "Find files by glob pattern (respects .gitignore)",
    guidelines: [],
    description: `Search for files by glob pattern. Returns matching file paths relative to the search directory. Respects .gitignore. Output is truncated to ${DEFAULT_LIMIT} results or ${MAX_BYTES / 1024}KB (whichever is hit first).`,
    parameters: {
        type: "object",
        properties: {
            pattern: {
                type: "string",
                description: "Glob pattern to match files, e.g. '*.ts', '**/*.json', or 'src/**/*.spec.ts'"
            },
            path: { type: "string", description: "Directory to search in (default: current directory)" },
            limit: { type: "integer", description: `Maximum number of results (default: ${DEFAULT_LIMIT})` }
        },
        required: ["pattern"]
    },

    summarize(args) {
        return `${args.pattern}${args.path ? ` in ${args.path}` : ""}`
    },

    async execute(args, ctx) {
        const dir = resolvePath(args.path ?? ".", ctx.cwd)
        try {
            if (!(await stat(dir)).isDirectory()) throw new Error("not a directory")
        } catch {
            throw new Error(`${args.path ?? "."} is not a directory.`)
        }

        // `rg --files` with a glob is find: it walks the tree the way grep does,
        // .gitignore included, and lists what matches. Dotfiles are listed (the .git
        // directory itself is not), and, as with fd, a pattern with no capitals
        // matches regardless of case.
        const pattern = args.pattern.replace(/^\.\//, "")
        const globFlag = /[A-Z]/.test(pattern) ? "--glob" : "--iglob"
        const rgArgs = ["--files", "--hidden", "--glob", "!.git", globFlag, pattern]

        const limit = Math.max(1, args.limit ?? DEFAULT_LIMIT)
        const found = []
        let notice
        let bytes = 0
        const { code, stderr } = await runRg(ctx.rgPath, rgArgs, {
            cwd: dir,
            signal: ctx.signal,
            onLine(line) {
                if (line === "") return true
                if (found.length >= limit) {
                    notice = `${limit} results limit reached`
                    return false
                }
                bytes += Buffer.byteLength(line, "utf8") + 1
                if (bytes > MAX_BYTES) {
                    notice = `${formatSize(MAX_BYTES)} limit reached`
                    return false
                }
                found.push(line.replace(/^\.\//, ""))
                return true
            }
        })
        if (code === 2 && found.length === 0) throw new Error(`rg failed: ${stderr.trim() || "exit code 2"}`)
        if (found.length === 0) return "No files found matching pattern"
        found.sort()
        const text = found.join("\n")
        return notice ? `${text}\n\n[${notice}; narrow the pattern to see the rest]` : text
    }
}
