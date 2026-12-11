import { accessSync, constants, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { expandTilde } from "../paths.js"

/**
 * Resolve a path the model gave the way every tool does: `~` is your home, a leading
 * `@` (left over from a file mention) is dropped, and anything relative is relative
 * to the session's working directory.
 */
export function resolvePath(input, cwd) {
    const cleaned = input.startsWith("@") ? input.slice(1) : input
    return path.resolve(cwd, expandTilde(cleaned, os.homedir()))
}

/**
 * Find a program on PATH the way a shell would, without starting one. Used for the
 * tools tin runs itself (rg, git), never for the model's commands, which come only
 * from binDir.
 */
export function findOnPath(name, env = process.env) {
    const dirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean)
    const exts = process.platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";") : [""]
    for (const dir of dirs) {
        for (const ext of exts) {
            const candidate = path.join(dir, name + ext)
            try {
                const stats = statSync(candidate)
                if (!stats.isFile()) continue
                if (process.platform !== "win32") accessSync(candidate, constants.X_OK)
                return candidate
            } catch {
                // Not here; keep looking.
            }
        }
    }
    return null
}
