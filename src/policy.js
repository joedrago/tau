import os from "node:os"
import path from "node:path"
import { canonicalize, expandTilde, isInside, segmentsWithin } from "./paths.js"

/*
 * The write gate, and the words tau uses to describe its policy.
 *
 * There is no tool gate here any more. Under pi this module decided which of pi's
 * tools the model could call, and denied anything it did not recognise; now that tau
 * is the harness, the tools that exist are exactly the ones in src/tools/, so there
 * is nothing to allow or deny by name.
 */

const allow = { allow: true }
const deny = (reason) => ({ allow: false, reason })

function formatRoots(roots) {
    return roots.length > 0 ? roots.join(", ") : "(none)"
}

/**
 * Decide whether a path may be written to. Returns `{ allow: true }` or
 * `{ allow: false, reason }`, and `target`, the canonical path that was judged.
 *
 * `input` is canonicalized first, so symlinks and `..` are already resolved by the
 * time containment is checked. A leading `~` is your home, exactly as it is for the
 * reading tools, and the write tools act on `target` itself: the path that was
 * judged is the path that is written. Under pi those were two different functions,
 * and `~/.bashrc` was judged as `<cwd>/~/.bashrc` — inside the workspace — while
 * pi's write tool expanded it to your real home.
 */
export function checkWritePath(input, policy, cwd) {
    if (typeof input !== "string" || input.trim() === "") {
        return deny("tau: no path given")
    }
    const target = canonicalize(expandTilde(input, policy.home ?? os.homedir()), cwd)

    for (const denied of policy.denyPaths) {
        if (isInside(denied, target)) {
            return { ...deny(`tau: ${target} is part of tau's own configuration and is never writable`), target }
        }
    }

    const root = policy.writeRoots.find((candidate) => isInside(candidate, target))
    if (!root) {
        return {
            ...deny(
                `tau: writing to ${target} is denied — it is outside the writable roots (${formatRoots(policy.writeRoots)}). ` +
                    `Note that symlinks are resolved first, so the real destination is what counts.`
            ),
            target
        }
    }

    const segments = segmentsWithin(root, target) ?? []
    const blocked = segments.find((segment) => policy.denySegments.includes(segment))
    if (blocked) {
        return {
            ...deny(`tau: writing to ${target} is denied — paths containing "${blocked}" are protected inside ${root}`),
            target
        }
    }

    return { ...allow, target }
}

/** The allowlist entry that is taujs. Windows needs the extension to be runnable. */
const TAUJS_ENTRY = /^taujs(\.exe)?$/i

/**
 * What to tell the model about taujs, when the user has linked it.
 *
 * These lines cost tokens in every session that has it, and they earn them back
 * on the first use: a model that does not know taujs is there reaches for a shell
 * and finds none, and a model that knows only its name reaches for
 * require("fs") and spends a turn learning it is not that kind of interpreter.
 * So the blurb states both halves — everything needed to write a working script
 * on the first attempt, and everything that is pointless to attempt at all.
 */
export function describeTaujs(commands) {
    const name = commands.find((command) => TAUJS_ENTRY.test(command))
    if (!name) return []
    return [
        `- \`${name}\` is a JavaScript interpreter, for the throwaway scripts that would otherwise want a shell: parsing, reshaping, aggregating and summarising data you have read. Call it as \`run { command: "${name}", args: ["-e", "<code>"] }\`, or \`args: ["script.js", ...]\` for anything longer than a line or two.`,
        `  - Standard JavaScript is all present — RegExp (named groups, lookbehind, unicode), JSON, Map, Set, typed arrays, Date, Math, BigInt, classes, generators, async/await.`,
        `  - Added to it: \`read(path)\` and \`readBytes(path)\` for any path on this machine, \`readBytes(path, offset, length)\` for a slice of a large or binary file without reading the rest, \`stat(path)\` for \`{ size, mtime, isDirectory, isFile, isSymlink }\` before deciding how to read something, \`readdir(path)\` for a sorted \`[{ name, isDirectory, isFile, isSymlink }]\`, \`walk(path)\` to iterate every entry below a directory as \`{ path, ... }\`, \`readlink(path)\`, \`lines(path)\`, \`print(...)\`, \`console.log/error\`, \`inspect(value)\`, \`args\` for the arguments after the script, and \`exit(code)\`.`,
        `  - \`lines(path)\` walks a file one line at a time — \`for (const line of lines(f))\` — holding only one line, so it reads a log of any size where \`read\` would run out of memory. Use it for anything large, including a file written by run's \`capture\`. A .gz or .xz file reads the same way.`,
        `  - Bytes and strings: \`gzip\`/\`gunzip\`, \`deflate\`/\`inflate\` (zlib), \`deflateRaw\`/\`inflateRaw\`, \`unxz\`, \`md5\`/\`sha1\`/\`sha256\` (hex), \`crc32\`/\`adler32\`, \`TextEncoder\` and \`TextDecoder\` (utf-8, utf-16le/be, latin1) — each takes a string or a Uint8Array. They return a Uint8Array, not a string: get text with \`new TextDecoder().decode(bytes)\` (\`.toString()\` gives comma-separated numbers), and read compressed files with \`readBytes\`, not \`read\`. There are no callbacks or Sync variants; the result is returned.`,
        `  - It cannot write a file, reach the network, run a program, read the environment, import a module or sleep — there is no API for any of it, so do not look for one. stdout is the only way a result comes back: print it, and use the write tool if it has to land on disk.`
    ]
}

/** One-line summary of the policy, for the startup banner and /tau. */
export function describePolicy(policy) {
    const roots = policy.writeRoots.map((root) => path.basename(root)).join(", ") || "none"
    return `tau: write ${roots} · exec ${policy.execEnabled ? policy.binDir : "off"}`
}

/**
 * The write roots as a session-start banner, marking the ones granted for this
 * session alone. Write roots are the whole of what tau is protecting, so they are
 * worth stating outright at the top of a session: an extra root is a thing you
 * asked for once and then have to remember.
 */
export function describeWriteRoots(policy) {
    if (policy.writeRoots.length === 0) {
        return "tau: nothing is writable in this session"
    }
    const lines = policy.writeRoots.map((root) =>
        policy.extraWriteRoots.includes(root) ? `  ${root}  (this session only)` : `  ${root}`
    )
    return [`tau: writable ${lines.length === 1 ? "directory" : "directories"}`, ...lines].join("\n")
}
