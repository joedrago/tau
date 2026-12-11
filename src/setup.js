import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { findOnPath } from "./tools/common.js"

/*
 * `tin --setup`: make ~/tinbin and link into it what is worth linking — the
 * read-only wrappers, the commands with no flag that writes or runs anything, and
 * tinjs, built here if cmake is around. It never asks anything, never overwrites
 * something it did not create, and prints what it did. Run it again after
 * installing a tool you did not have yet, and it links only what is new.
 *
 * It does not touch any configuration. ~/.tin/config.json is yours to write (or
 * lui's, if you use its tin harness).
 */

/**
 * Read-only commands with no flag that writes a file, runs a program, or reaches
 * the network — see "Allowing commands" in the README for the reasoning behind
 * each. Linked directly, with no wrapper needed.
 */
const INERT_COMMANDS = [
    "jq",
    "grep",
    "wc",
    "cut",
    "tr",
    "uniq",
    "comm",
    "diff",
    "strings",
    "xxd",
    "base64",
    "head",
    "tail",
    "file",
    "stat"
]

/** Commands where the real thing is too dangerous to link, and a read-only wrapper stands in. */
const WRAPPED_COMMANDS = ["git", "rg"]

/**
 * Make `linkPath` a symlink to `target`, reporting what happened rather than asking.
 * Anything already at `linkPath` is left alone, whatever it is.
 */
function ensureSymlink(target, linkPath, label, actions) {
    try {
        const st = fs.lstatSync(linkPath)
        if (st.isSymbolicLink()) {
            const current = path.resolve(path.dirname(linkPath), fs.readlinkSync(linkPath))
            actions.push(current === target ? `${label} already linked` : `${label}: left alone, already links elsewhere`)
        } else {
            actions.push(`${label}: left alone, something else is already there`)
        }
        return
    } catch (err) {
        if (err.code !== "ENOENT") {
            actions.push(`${label}: could not check what is there (${err.message})`)
            return
        }
    }
    try {
        fs.symlinkSync(target, linkPath)
        actions.push(`linked ${label}`)
    } catch (err) {
        actions.push(`${label}: could not link it (${err.message})`)
    }
}

export function runSetup() {
    const isWindows = process.platform === "win32"
    const tinRoot = path.dirname(path.dirname(fs.realpathSync(fileURLToPath(import.meta.url))))
    const tinbin = path.join(os.homedir(), "tinbin")
    const actions = []

    fs.mkdirSync(tinbin, { recursive: true })
    actions.push(`~/tinbin ready at ${tinbin}`)

    for (const name of WRAPPED_COMMANDS) {
        if (!findOnPath(name)) {
            actions.push(`${name}: not on PATH, skipped the read-only wrapper`)
            continue
        }
        const fileName = isWindows ? `${name}.mjs` : name
        ensureSymlink(
            path.join(tinRoot, "wrappers", fileName),
            path.join(tinbin, fileName),
            `${fileName} (read-only ${name})`,
            actions
        )
    }

    for (const name of INERT_COMMANDS) {
        const found = findOnPath(name)
        if (!found) {
            actions.push(`${name}: not on PATH, skipped`)
            continue
        }
        // Windows needs the extension on the link name too, since that is the name the
        // model calls it by.
        const linkName = isWindows ? path.basename(found) : name
        ensureSymlink(found, path.join(tinbin, linkName), linkName, actions)
    }

    if (!findOnPath("cmake")) {
        actions.push("cmake: not on PATH, skipped building tinjs")
    } else {
        const tinjsDir = path.join(tinRoot, "tinjs")
        const buildDir = path.join(tinjsDir, "build")
        try {
            execFileSync("cmake", ["-S", tinjsDir, "-B", buildDir], { stdio: ["ignore", "ignore", "pipe"] })
            actions.push("tinjs build configured")
            execFileSync("cmake", ["--build", buildDir, "--config", "Release"], { stdio: ["ignore", "ignore", "pipe"] })
            actions.push("tinjs built")
            const builtBinary = isWindows ? path.join(buildDir, "Release", "tinjs.exe") : path.join(buildDir, "tinjs")
            if (fs.existsSync(builtBinary)) {
                const linkName = isWindows ? "tinjs.exe" : "tinjs"
                ensureSymlink(builtBinary, path.join(tinbin, linkName), linkName, actions)
            } else {
                actions.push("tinjs: build finished but the binary is missing, not linked")
            }
        } catch (err) {
            const detail = err.stderr ? err.stderr.toString().trim().split("\n").pop() : err.message
            actions.push(`tinjs: build failed (${detail})`)
        }
    }

    process.stdout.write("tin --setup\n")
    for (const action of actions) process.stdout.write(`  • ${action}\n`)
    process.stdout.write("\nDone!\n")
}
