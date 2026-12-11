import { readdir, stat } from "node:fs/promises"
import path from "node:path"
import { formatSize, MAX_BYTES } from "../text.js"
import { resolvePath } from "./common.js"

const DEFAULT_LIMIT = 500

export const ls = {
    name: "ls",
    snippet: "List directory contents",
    guidelines: [],
    description: `List directory contents. Returns entries sorted alphabetically, with '/' suffix for directories. Includes dotfiles. Output is truncated to ${DEFAULT_LIMIT} entries or ${MAX_BYTES / 1024}KB (whichever is hit first).`,
    parameters: {
        type: "object",
        properties: {
            path: { type: "string", description: "Directory to list (default: current directory)" },
            limit: { type: "integer", description: `Maximum number of entries to return (default: ${DEFAULT_LIMIT})` }
        }
    },

    summarize(args) {
        return args.path ?? "."
    },

    async execute(args, ctx) {
        const dir = resolvePath(args.path ?? ".", ctx.cwd)
        let entries
        try {
            entries = await readdir(dir, { withFileTypes: true })
        } catch (error) {
            if (error.code === "ENOENT") throw new Error(`${args.path ?? "."} does not exist.`)
            if (error.code === "ENOTDIR") throw new Error(`${args.path} is not a directory. Use read to read it.`)
            throw new Error(`cannot list ${args.path ?? "."}: ${error.message}`)
        }

        const names = []
        for (const entry of entries) {
            let isDirectory = entry.isDirectory()
            if (entry.isSymbolicLink()) {
                try {
                    isDirectory = (await stat(path.join(dir, entry.name))).isDirectory()
                } catch {
                    // A broken link is listed as what it is: a name.
                }
            }
            names.push(isDirectory ? `${entry.name}/` : entry.name)
        }
        names.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
        if (names.length === 0) return "(empty directory)"

        const limit = Math.max(1, args.limit ?? DEFAULT_LIMIT)
        const shown = []
        let bytes = 0
        let stoppedBy
        for (const name of names) {
            if (shown.length >= limit) {
                stoppedBy = `${limit} entries limit reached`
                break
            }
            bytes += Buffer.byteLength(name, "utf8") + 1
            if (bytes > MAX_BYTES) {
                stoppedBy = `${formatSize(MAX_BYTES)} limit reached`
                break
            }
            shown.push(name)
        }
        const text = shown.join("\n")
        return stoppedBy ? `${text}\n\n[${stoppedBy}; ${names.length - shown.length} more entries not shown]` : text
    }
}
