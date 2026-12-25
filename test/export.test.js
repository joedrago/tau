import assert from "node:assert/strict"
import { mkdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { exportSession, sessionMarkdown } from "../src/export.js"
import { Session } from "../src/session.js"
import { Repl } from "../src/ui/repl.js"
import { fixture } from "./helpers.js"

const call = (id, name, args) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } })
const message = (role, content, extra) => ({ type: "message", message: { role, content, ...extra } })

test("each tool call is exported with its own result, even when ids are reused", () => {
    const text = sessionMarkdown([
        message("assistant", "", { tool_calls: [call("0", "ls", { path: "a" }), call("1", "ls", { path: "b" })] }),
        message("tool", "in a", { tool_call_id: "0" }),
        message("tool", "in b", { tool_call_id: "1" }),
        message("assistant", "", { tool_calls: [call("0", "ls", { path: "c" })] }),
        message("tool", "in c", { tool_call_id: "0" }),
        message("assistant", "", { tool_calls: [call("0", "ls", { path: "d" })] })
    ])
    assert.match(text, /"a"[^#]*in a[^#]*<b>ls<[^#]*"b"[^#]*in b[^#]*## Assistant[^#]*<b>ls<[^#]*"c"[^#]*in c/)
    assert.match(text, /"d"[^#]*No result was recorded/)
})

test("a tool call is a collapsed box titled with what it was about", () => {
    const text = sessionMarkdown([
        message("assistant", "", { tool_calls: [call("0", "ls", { path: "a<b>&c" }), call("1", "nonesuch", {})] }),
        message("tool", "in it", { tool_call_id: "0" })
    ])
    assert.match(
        text,
        /\n\n<details>\n<summary>Tool: <b>ls<\/b> <code>a&lt;b&gt;&amp;c<\/code><\/summary>\n\n```json\n[\s\S]*in it\n```\n\n<\/details>\n\n/
    )
    assert.ok(text.includes("<summary>Tool: <b>nonesuch</b></summary>\n\n"))
})

test("multi-line arguments are exported as text, in a fence their backticks cannot close", () => {
    const content = "# Doc\n```js\nx\n```\n"
    const text = sessionMarkdown([message("assistant", "", { tool_calls: [call("0", "write", { path: "a.md", content })] })])
    assert.ok(text.includes("`content`:\n\n````\n# Doc\n```js\nx\n```\n````\n"), text)
})

test("arguments that are not JSON are exported as they were written", () => {
    const bad = { id: "0", function: { name: "ls", arguments: '{"path": ' } }
    assert.ok(sessionMarkdown([message("assistant", "", { tool_calls: [bad] })]).includes('```\n{"path": \n```'))
})

test("reasoning is exported only when asked for", () => {
    const entries = [message("assistant", "answer", { reasoning: "hmm\n\nwell" })]
    assert.ok(!sessionMarkdown(entries).includes("hmm"))
    assert.ok(sessionMarkdown(entries, { reasoning: true }).includes("> hmm\n>\n> well\n\nanswer"))
})

test("/export writes the whole conversation, across a compaction, and never replaces a file", async () => {
    const fx = fixture()
    const session = Session.create(fx.tauDir, fx.workspace, { name: "fake" })
    const lines = []
    const repl = new Repl({
        agent: { session },
        term: { line: (text) => lines.push(text), style: () => (text) => text },
        cwd: fx.workspace,
        options: { showThinking: false }
    })
    await repl.command("/export")
    assert.match(lines.at(-1), /nothing to export/)

    session.appendMessage({ role: "user", content: "the first question" })
    session.appendCompaction("a summary", 0)
    session.appendMessage({ role: "assistant", content: "the last answer" })

    await repl.command("/export my notes.md")
    const file = path.join(fx.workspace, "my notes.md")
    assert.equal(lines.at(-1), `tau: exported to ${file}`)
    const text = readFileSync(file, "utf8")
    assert.match(
        text,
        /- Model: fake\n[\s\S]*## User\n\nthe first question[\s\S]*> a summary[\s\S]*## Assistant\n\nthe last answer\n$/
    )

    session.appendMessage({ role: "user", content: "more" })
    await repl.command("/export my notes.md")
    assert.match(lines.at(-1), /could not export: .*my notes\.md already exists/)
    assert.equal(readFileSync(file, "utf8"), text)
})

test("the file is named for the time when no path or a directory is given", () => {
    const fx = fixture()
    const session = Session.create(fx.tauDir, fx.workspace, { name: "fake" })
    session.appendMessage({ role: "user", content: "hi" })
    const options = { cwd: fx.workspace, home: fx.home, now: new Date("2026-01-02T03:04:05Z") }
    mkdirSync(path.join(fx.home, "notes"))
    assert.equal(exportSession(session.file, options), path.join(fx.workspace, "tau-2026-01-02T03-04-05.md"))
    assert.equal(
        exportSession(session.file, { ...options, target: "~/notes" }),
        path.join(fx.home, "notes", "tau-2026-01-02T03-04-05.md")
    )
})
