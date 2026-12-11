import { closeSync, constants, mkdirSync, openSync, writeSync } from "node:fs"
import path from "node:path"
import { checkWritePath } from "../policy.js"
import { TinDenied } from "../run.js"
import { formatSize } from "../text.js"

// O_NOFOLLOW where the platform has it: the final component is opened as itself, so
// a symlink put there after the check is refused rather than followed. Windows has
// no such flag, and no way for anything tin allows to make a symlink there either.
const NOFOLLOW = constants.O_NOFOLLOW ?? 0

/**
 * The write gate and the write, in one place.
 *
 * Under pi the gate was a hook that ran before pi's own write tool, and between the
 * two there was a window where a symlink could be swapped in. Here the path is
 * checked, its directory created, checked again — so a directory that turned into
 * a link while it was being made is caught — and the file is opened without
 * following a link at its last step. What is left of the race needs an allowed
 * command that makes symlinks, and something running alongside the write.
 *
 * Returns the canonical path written. Throws TinDenied, with the reason written for
 * the model, when the gate says no.
 */
export function writeChecked(input, content, ctx) {
    const first = checkWritePath(input, ctx.policy, ctx.cwd)
    if (!first.allow) throw new TinDenied(first.reason)

    mkdirSync(path.dirname(first.target), { recursive: true })

    const second = checkWritePath(input, ctx.policy, ctx.cwd)
    if (!second.allow) throw new TinDenied(second.reason)
    if (second.target !== first.target) {
        throw new TinDenied(`tin: ${input} resolved to a different place while it was being written; nothing was written.`)
    }

    const fd = openSync(second.target, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | NOFOLLOW, 0o666)
    try {
        const buffer = Buffer.from(content, "utf8")
        let offset = 0
        while (offset < buffer.length) offset += writeSync(fd, buffer, offset)
    } finally {
        closeSync(fd)
    }
    return second.target
}

export const write = {
    name: "write",
    snippet: "Create or overwrite files",
    guidelines: ["Use write only for new files or complete rewrites."],
    description:
        "Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories.",
    parameters: {
        type: "object",
        properties: {
            path: { type: "string", description: "Path to the file to write (relative or absolute)" },
            content: { type: "string", description: "Content to write to the file" }
        },
        required: ["path", "content"]
    },

    summarize(args) {
        return args.path
    },

    async execute(args, ctx) {
        writeChecked(args.path, args.content, ctx)
        const bytes = Buffer.byteLength(args.content, "utf8")
        return { content: `Successfully wrote ${bytes} bytes to ${args.path}`, display: `wrote ${formatSize(bytes)}` }
    }
}
