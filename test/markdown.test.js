/* eslint-disable no-control-regex -- these tests are about terminal escape codes */
import assert from "node:assert/strict"
import { test } from "node:test"
import { MarkdownStream, visibleWidth } from "../src/ui/markdown.js"
import { Term } from "../src/ui/term.js"

const ANSI = /\x1b\[[0-9;]*m/g

// A Term that colours, so the escape codes are really there to be checked for.
const term = new Term({ isTTY: true, columns: 80, write() {} })
term.color = true
const style = (...names) => term.style(...names)

function render(text, chunk = text.length, width = 80) {
    const md = new MarkdownStream({ style, width: () => width })
    let out = ""
    for (let i = 0; i < text.length; i += chunk) out += md.push(text.slice(i, i + chunk))
    return out + md.end()
}

const plain = (text, chunk, width) => render(text, chunk, width).replace(ANSI, "")

const SAMPLE = `

# lui — repo summary

**lui** (pronounced "Louie," short for *llm ui*) wraps [llama.cpp](https://github.com/ggml-org/llama.cpp)'s \`llama-server\`.

## Core workflow
- \`lui add NAME\` registers a model; snake_case_names stay put, and 5 * 3 is 15.
  - nested item
1. first
2. second

> a quote

| Engine | Where | Notes |
|---|:---:|---:|
| llama-server | \`src/engine\` | the default |
| mlx_lm | Apple | **fast** |

\`\`\`js
const x = a * b

// **not bold**
\`\`\`

---
Done.


`

test("a document renders the same streamed a character at a time as all at once", () => {
    const whole = render(SAMPLE)
    for (const chunk of [1, 2, 3, 7]) assert.equal(plain(SAMPLE, chunk), whole.replace(ANSI, ""), `chunk ${chunk}`)
})

test("block markup becomes layout, and blank lines are kept to one, none at the ends", () => {
    assert.equal(
        plain(SAMPLE),
        [
            "lui — repo summary",
            "",
            'lui (pronounced "Louie," short for llm ui) wraps llama.cpp (https://github.com/ggml-org/llama.cpp)\'s llama-server.',
            "",
            "Core workflow",
            "• lui add NAME registers a model; snake_case_names stay put, and 5 * 3 is 15.",
            "  ◦ nested item",
            "1. first",
            "2. second",
            "",
            "│ a quote",
            "",
            " Engine       │   Where    │       Notes",
            "──────────────┼────────────┼─────────────",
            " llama-server │ src/engine │ the default",
            " mlx_lm       │   Apple    │        fast",
            "",
            "```js",
            "const x = a * b",
            "",
            "// **not bold**",
            "```",
            "",
            "────────────────────────────────────────",
            "Done.",
            ""
        ].join("\n")
    )
})

test("inline markup is styled, and code is left alone", () => {
    const out = render("**bold** *it* `code` [x](http://y)\n")
    assert.match(out, /\x1b\[1mbold\x1b\[22m/)
    assert.match(out, /\x1b\[3mit\x1b\[23m/)
    assert.match(out, /\x1b\[36mcode\x1b\[39m/)
    assert.match(out, /\x1b\[4mx\x1b\[24m/)
    assert.equal(plain("```\n**x** `y`\n```\n"), "```\n**x** `y`\n```\n")
})

test("newlines are never inside a colour, so the terminal can tell a blank line", () => {
    const out = render(SAMPLE)
    for (const line of out.split("\n").slice(0, -1)) {
        const opens = (line.match(/\x1b\[(1|2|3|4|3[1-6]|90)m/g) ?? []).length
        const closes = (line.match(/\x1b\[(22|23|24|39)m/g) ?? []).length
        assert.equal(opens, closes, JSON.stringify(line))
    }
})

test("a table wider than the terminal is cut to fit", () => {
    const table = "| a | b |\n|---|---|\n| short | " + "x".repeat(100) + " |\n"
    const lines = plain(table, table.length, 40).trimEnd().split("\n")
    for (const line of lines) assert.ok(visibleWidth(line) <= 39, line)
    assert.match(lines[2], /x…$/)
})

test("lines with pipes but no header rule are not a table", () => {
    assert.equal(plain("| just | pipes |\nafter\n"), "| just | pipes |\nafter\n")
})

test("unfinished markup at the end of the answer is shown as written", () => {
    assert.equal(plain("see [the docs"), "see [the docs\n")
    assert.equal(plain("trailing *"), "trailing *\n")
})

test("visibleWidth counts wide characters twice and escape codes not at all", () => {
    assert.equal(visibleWidth("abc"), 3)
    assert.equal(visibleWidth("\x1b[1mabc\x1b[22m"), 3)
    assert.equal(visibleWidth("日本"), 4)
})
