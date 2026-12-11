#!/usr/bin/env node
// tin — a small coding agent for local models.
//
//     tin [-r | -c] [DIR...]          talk to the model in this directory
//     tin -p "prompt" [DIR...]        one turn, no questions, answer on stdout
//     tin --setup                     make ~/tinbin and link what is worth linking
//
// The model may write only in the working directory, plus any DIR named here for
// this one session. It may run only what is linked into ~/tinbin. It reads anything.
// The model it talks to is the `model` block of ~/.tin/config.json.

import { parseArgs } from "node:util"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { main, USAGE } from "../src/main.js"
import { runSetup } from "../src/setup.js"

function fail(message) {
    process.stderr.write(`tin: ${message}\n`)
    process.exit(2)
}

let parsed
try {
    parsed = parseArgs({
        allowPositionals: true,
        strict: true,
        options: {
            help: { type: "boolean", short: "h" },
            setup: { type: "boolean" },
            resume: { type: "boolean", short: "r" },
            continue: { type: "boolean", short: "c" },
            print: { type: "string", short: "p" },
            model: { type: "string" },
            endpoint: { type: "string" },
            context: { type: "string" }
        }
    })
} catch (error) {
    fail(`${error.message}\n\n${USAGE}`)
}

const { values, positionals } = parsed
if (values.help) {
    process.stdout.write(USAGE)
    process.exit(0)
}
if (values.setup) {
    runSetup()
    process.exit(0)
}
if (values.resume && values.continue) fail("-r and -c cannot be used together")

// Resolved here so a typo is a message from the shell you are still looking at, not
// a warning inside a session you have already started. buildPolicy canonicalizes
// these again, symlinks and all, before it trusts them.
const extraWriteRoots = []
for (const dir of positionals) {
    const expanded = dir === "~" ? os.homedir() : dir.startsWith("~/") ? path.join(os.homedir(), dir.slice(2)) : dir
    const resolved = path.resolve(expanded)
    let stats
    try {
        stats = fs.statSync(resolved)
    } catch {
        fail(`${dir}: no such directory`)
    }
    if (!stats.isDirectory()) fail(`${dir}: not a directory`)
    if (!extraWriteRoots.includes(resolved)) extraWriteRoots.push(resolved)
}

let contextLength
if (values.context !== undefined) {
    contextLength = Number(values.context.replace(/k$/i, "000"))
    if (!Number.isFinite(contextLength) || contextLength <= 0) fail(`--context wants a number of tokens, not ${values.context}`)
}

const code = await main({
    extraWriteRoots,
    resume: values.resume,
    continueLast: values.continue,
    print: values.print,
    overrides: { name: values.model, endpoint: values.endpoint, contextLength }
})
process.exit(code)
