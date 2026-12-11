import assert from "node:assert/strict"
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { checkArguments } from "../src/args.js"
import { describeCommand } from "../src/run.js"
import { findOnPath } from "../src/tools/common.js"
import { edit } from "../src/tools/edit.js"
import { find } from "../src/tools/find.js"
import { grep } from "../src/tools/grep.js"
import { ls } from "../src/tools/ls.js"
import { read } from "../src/tools/read.js"
import { write } from "../src/tools/write.js"
import { fixture, script } from "./helpers.js"

const rgPath = findOnPath("rg")
const needsRg = { skip: rgPath ? false : "rg is not on PATH" }
const posixOnly = { skip: process.platform === "win32" ? "POSIX symlink semantics" : false }

function ctxFor(fx, extra = {}) {
    return { cwd: fx.workspace, policy: fx.policy, rgPath, commands: [], ...extra }
}

async function call(tool, fx, args, extra) {
    const result = await tool.execute(checkArguments(tool, JSON.stringify(args)), ctxFor(fx, extra))
    return typeof result === "string" ? result : result.content
}

// ---------------------------------------------------------------------- read

test("read returns a file's text, and pages through it with offset and limit", async () => {
    const fx = fixture()
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`)
    writeFileSync(path.join(fx.workspace, "f.txt"), lines.join("\n"))
    assert.equal(await call(read, fx, { path: "f.txt" }), lines.join("\n"))
    assert.equal(
        await call(read, fx, { path: "f.txt", offset: 3, limit: 2 }),
        "line 3\nline 4\n\n[6 more lines in file. Use offset=5 to continue.]"
    )
    await assert.rejects(call(read, fx, { path: "f.txt", offset: 50 }), /beyond end of file \(10 lines total\)/)
})

test("read stops at 2000 lines and says where to continue", async () => {
    const fx = fixture()
    writeFileSync(path.join(fx.workspace, "big.txt"), Array.from({ length: 2500 }, (_, i) => `${i + 1}`).join("\n"))
    const text = await call(read, fx, { path: "big.txt" })
    assert.match(text, /\[Showing lines 1-2000 of 2500\. Use offset=2001 to continue\.\]$/)
})

test("read stops at 50KB, and says a single huge line is too big rather than sending it", async () => {
    const fx = fixture()
    writeFileSync(path.join(fx.workspace, "wide.txt"), Array.from({ length: 100 }, () => "x".repeat(1000)).join("\n"))
    assert.match(await call(read, fx, { path: "wide.txt" }), /\(50\.0 KB limit\)\. Use offset=\d+ to continue/)
    writeFileSync(path.join(fx.workspace, "one.txt"), "y".repeat(200_000))
    assert.match(await call(read, fx, { path: "one.txt" }), /Line 1 is 195\.3 KB, which exceeds/)
})

test("read says what a binary, empty or missing file is, and points directories at ls", async () => {
    const fx = fixture()
    writeFileSync(path.join(fx.workspace, "bin.dat"), Buffer.from([1, 2, 0, 3]))
    writeFileSync(path.join(fx.workspace, "empty.txt"), "")
    assert.match(await call(read, fx, { path: "bin.dat" }, { commands: ["taujs"] }), /binary file.*taujs's readBytes/)
    assert.equal(await call(read, fx, { path: "empty.txt" }), "(empty file)")
    await assert.rejects(call(read, fx, { path: "nope.txt" }), /does not exist/)
    await assert.rejects(call(read, fx, { path: "." }), /is a directory\. Use ls/)
})

test("read reaches outside the workspace, because reads are unrestricted", async () => {
    const fx = fixture()
    assert.equal(await call(read, fx, { path: path.join(fx.outside, "secret.txt") }), "secret\n")
})

// ---------------------------------------------------------------------- ls

test("ls lists entries sorted, marks directories, and follows links to say what they are", async () => {
    const fx = fixture()
    writeFileSync(path.join(fx.workspace, "b.txt"), "")
    writeFileSync(path.join(fx.workspace, "A.txt"), "")
    mkdirSync(path.join(fx.workspace, "src"))
    const listing = (await call(ls, fx, {})).split("\n")
    assert.deepEqual(listing, [".git/", "A.txt", "b.txt", "escape/", "src/"])
})

// ---------------------------------------------------------------------- write

test("write creates files and their directories inside the workspace", async () => {
    const fx = fixture()
    assert.match(await call(write, fx, { path: "deep/new/file.txt", content: "hello" }), /wrote 5 bytes/)
    assert.equal(readFileSync(path.join(fx.workspace, "deep/new/file.txt"), "utf8"), "hello")
})

test("write is refused outside the roots, through a symlink, in a protected segment, and into tau's own directory", async () => {
    const fx = fixture({ writeRoots: ["~"] })
    const workspaceOnly = fixture()
    await assert.rejects(call(write, workspaceOnly, { path: "escape/new.txt", content: "x" }), /outside the writable roots/)
    await assert.rejects(call(write, workspaceOnly, { path: "/etc/tau-test", content: "x" }), /outside the writable roots/)
    await assert.rejects(call(write, workspaceOnly, { path: ".git/hooks/pre-commit", content: "x" }), /protected/)
    await assert.rejects(call(write, fx, { path: path.join(fx.tauDir, "config.json"), content: "{}" }), /never writable/)
})

test("~ in a write means your home, exactly as it does for reads", async () => {
    // Under pi the gate judged `~/x` as `<cwd>/~/x`, inside the workspace, while pi's
    // own write tool expanded it to the real home. The gate and the write are one
    // function now, and `~` means the same thing to both.
    const fx = fixture()
    await assert.rejects(call(write, fx, { path: "~/.bashrc", content: "x" }), /outside the writable roots/)
})

test("a symlink that is the file itself is judged by where it points", posixOnly, async () => {
    const fx = fixture()
    symlinkSync(path.join(fx.outside, "secret.txt"), path.join(fx.workspace, "link.txt"))
    await assert.rejects(call(write, fx, { path: "link.txt", content: "pwned" }), /outside the writable roots/)
    assert.equal(readFileSync(path.join(fx.outside, "secret.txt"), "utf8"), "secret\n")
})

// ---------------------------------------------------------------------- edit

test("edit replaces exact text and reports a diff", async () => {
    const fx = fixture()
    const file = path.join(fx.workspace, "a.js")
    writeFileSync(file, "const a = 1\nconst b = 2\nconst c = 3\n")
    const result = await edit.execute(
        checkArguments(edit, JSON.stringify({ path: "a.js", edits: [{ oldText: "const b = 2", newText: "const b = 20" }] })),
        ctxFor(fx)
    )
    assert.match(result.content, /Successfully replaced 1 block/)
    assert.equal(readFileSync(file, "utf8"), "const a = 1\nconst b = 20\nconst c = 3\n")
    assert.deepEqual(
        result.diff.map((d) => d.kind),
        ["hunk", "removed", "added"]
    )
})

test("edit matches past trailing whitespace and smart quotes, and keeps CRLF and a BOM", async () => {
    const fx = fixture()
    const file = path.join(fx.workspace, "w.txt")
    writeFileSync(file, "﻿say “hello”   \r\nnext line\r\n")
    await call(edit, fx, { path: "w.txt", edits: [{ oldText: 'say "hello"', newText: 'say "goodbye"' }] })
    assert.equal(readFileSync(file, "utf8"), '﻿say "goodbye"\r\nnext line\r\n')
})

test("edit refuses ambiguous, missing, overlapping and no-op edits", async () => {
    const fx = fixture()
    writeFileSync(path.join(fx.workspace, "d.txt"), "x\nx\ny\n")
    await assert.rejects(call(edit, fx, { path: "d.txt", edits: [{ oldText: "x", newText: "z" }] }), /Found 2 occurrences/)
    await assert.rejects(call(edit, fx, { path: "d.txt", edits: [{ oldText: "nope", newText: "z" }] }), /Could not find/)
    await assert.rejects(
        call(edit, fx, {
            path: "d.txt",
            edits: [
                { oldText: "x\ny", newText: "a" },
                { oldText: "y\n", newText: "b" }
            ]
        }),
        /overlap/
    )
    await assert.rejects(call(edit, fx, { path: "d.txt", edits: [{ oldText: "y", newText: "y" }] }), /No changes made/)
})

test("edit accepts the shapes models send instead of an edits array", async () => {
    const fx = fixture()
    const file = path.join(fx.workspace, "s.txt")
    writeFileSync(file, "one two three")
    await call(edit, fx, { path: "s.txt", oldText: "one", newText: "1" })
    await call(edit, fx, { path: "s.txt", edits: JSON.stringify([{ oldText: "two", newText: "2" }]) })
    await call(edit, fx, { path: "s.txt", edits: { oldText: "three", newText: "3" } })
    assert.equal(readFileSync(file, "utf8"), "1 2 3")
})

test("edit outside the write roots is refused before the file is even read", async () => {
    const fx = fixture()
    await assert.rejects(
        call(edit, fx, { path: path.join(fx.outside, "secret.txt"), edits: [{ oldText: "secret", newText: "x" }] }),
        /outside the writable roots/
    )
})

// ---------------------------------------------------------------------- arguments

test("arguments are checked, and the harmless mistakes repaired", () => {
    assert.deepEqual(checkArguments(read, '{"path":"a","offset":"5","limit":3.7}'), { path: "a", offset: 5, limit: 3 })
    assert.deepEqual(checkArguments(grep, '{"pattern":"x","ignoreCase":"true"}'), { pattern: "x", ignoreCase: true })
    assert.throws(() => checkArguments(read, "{nope"), /not valid JSON/)
    assert.throws(() => checkArguments(read, "{}"), /path is required/)
    assert.throws(() => checkArguments(read, '{"path":["a"]}'), /path should be a string, not an array/)
    assert.throws(() => checkArguments(edit, '{"path":"a","edits":[{"oldText":"x"}]}'), /edits\[0\]\.newText is required/)
})

// ---------------------------------------------------------------------- grep and find

test("grep finds matches with paths and line numbers, respecting .gitignore", needsRg, async () => {
    const fx = fixture()
    mkdirSync(path.join(fx.workspace, "src"))
    writeFileSync(path.join(fx.workspace, "src", "a.js"), "alpha\nTODO: one\nbeta\n")
    // An ignored directory, as node_modules is: rg's --glob would override the
    // ignore for a file it matches directly, but never descends into an ignored
    // directory, which is where the bulk of ignored files live.
    mkdirSync(path.join(fx.workspace, "vendor"))
    writeFileSync(path.join(fx.workspace, "vendor", "ignored.js"), "TODO: hidden\n")
    writeFileSync(path.join(fx.workspace, ".gitignore"), "vendor/\n")
    assert.equal(await call(grep, fx, { pattern: "TODO" }), "src/a.js:2: TODO: one")
    assert.equal(await call(grep, fx, { pattern: "todo", ignoreCase: true, path: "src" }), "a.js:2: TODO: one")
    assert.equal(
        await call(grep, fx, { pattern: "TODO", context: 1, glob: "*.js" }),
        "src/a.js-1- alpha\nsrc/a.js:2: TODO: one\nsrc/a.js-3- beta"
    )
    assert.equal(await call(grep, fx, { pattern: "nothing-matches-this" }), "No matches found")
})

test("grep treats a pattern that looks like a flag as a pattern", needsRg, async () => {
    const fx = fixture()
    writeFileSync(path.join(fx.workspace, "f.txt"), "--pre=evil\n")
    assert.equal(await call(grep, fx, { pattern: "--pre=evil", literal: true }), "f.txt:1: --pre=evil")
})

test("grep stops at the match limit and says so", needsRg, async () => {
    const fx = fixture()
    writeFileSync(path.join(fx.workspace, "many.txt"), Array.from({ length: 50 }, () => "hit").join("\n"))
    const text = await call(grep, fx, { pattern: "hit", limit: 5 })
    assert.equal(text.split("\n").filter((line) => line.startsWith("many.txt:")).length, 5)
    assert.match(text, /5 matches limit reached/)
})

test("find lists files by glob, with smart case and dotfiles", needsRg, async () => {
    const fx = fixture()
    mkdirSync(path.join(fx.workspace, "src", "deep"), { recursive: true })
    writeFileSync(path.join(fx.workspace, "src", "a.js"), "")
    writeFileSync(path.join(fx.workspace, "src", "deep", "B.JS"), "")
    writeFileSync(path.join(fx.workspace, ".eslintrc.js"), "")
    writeFileSync(path.join(fx.workspace, "readme.md"), "")
    assert.equal(await call(find, fx, { pattern: "*.js" }), ".eslintrc.js\nsrc/a.js\nsrc/deep/B.JS")
    assert.equal(await call(find, fx, { pattern: "*.JS" }), "src/deep/B.JS")
    assert.equal(await call(find, fx, { pattern: "src/**/*.js" }), "src/a.js\nsrc/deep/B.JS")
    assert.equal(await call(find, fx, { pattern: "*.rs" }), "No files found matching pattern")
})

// ---------------------------------------------------------------------- command descriptions

test("an allowlist entry can describe itself in a `# tau:` line", () => {
    const fx = fixture()
    script(fx, "search", "#!/bin/sh\n# tau: search the web; one argument, the query\nexec true\n")
    script(fx, "plain", "#!/bin/sh\nexec true\n")
    writeFileSync(path.join(fx.binDir, "binary"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0]), { mode: 0o755 })
    assert.equal(describeCommand(fx.policy, "search"), "search the web; one argument, the query")
    assert.equal(describeCommand(fx.policy, "plain"), undefined)
    assert.equal(describeCommand(fx.policy, "binary"), undefined)
})
