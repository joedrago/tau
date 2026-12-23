/* eslint-disable no-control-regex -- these tests are about terminal escape codes */
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { test } from "node:test"
import { makeAsk } from "../src/ui/ask.js"
import { Keyboard } from "../src/ui/keyboard.js"
import { visibleWidth } from "../src/ui/markdown.js"
import { Renderer } from "../src/ui/render.js"
import { Term } from "../src/ui/term.js"
import { WordWrap } from "../src/ui/wrap.js"

/** Just enough of a terminal: wrapping with a pending wrap, scrolling, and erasing. */
class Screen {
    constructor(columns = 40, rows = 12) {
        Object.assign(this, { isTTY: true, columns, rows, lines: [[]], y: 0, x: 0, raw: "" })
    }

    write(data) {
        this.raw += data
        for (const [part, up] of data.matchAll(/\x1b\[(\d+)A|\x1b\[[?0-9;]*[a-zA-Z]|[^]/gu)) {
            if (up) this.y = Math.max(0, this.lines.length - this.rows, this.y - Number(up))
            else if (part === "\x1b[J") {
                this.lines.length = this.y + 1
                this.lines[this.y].length = Math.min(this.lines[this.y].length, this.x, this.columns - 1)
            } else if (part === "\x1b[K") {
                this.lines[this.y].length = Math.min(this.lines[this.y].length, this.x, this.columns - 1)
            } else if (part === "\r") this.x = 0
            else if (part === "\n") this.down()
            else if (part[0] !== "\x1b" && part !== "\x07") {
                const width = visibleWidth(part)
                if (this.x + width > this.columns) this.down()
                const line = this.lines[this.y]
                while (line.length < this.x) line.push(" ")
                line[this.x] = part
                if (width === 2) line[this.x + 1] = ""
                this.x += width
            }
        }
    }

    down() {
        this.y++
        this.x = 0
        this.lines[this.y] ??= []
    }

    text() {
        return this.lines
            .map((line) => line.join("").trimEnd())
            .join("\n")
            .trimEnd()
    }
}

function keys() {
    const stdin = Object.assign(new EventEmitter(), {
        isTTY: true,
        modes: [],
        setRawMode(on) {
            this.modes.push(on)
        },
        resume() {},
        pause() {}
    })
    const keyboard = new Keyboard(stdin)
    keyboard.open()
    const calls = { aborts: 0, quits: 0 }
    keyboard.start({ onAbort: () => calls.aborts++, onQuit: () => calls.quits++ })
    return { keyboard, calls, stdin, press: (text) => stdin.emit("data", Buffer.from(text)) }
}

const EVENTS = [
    { type: "user_message", text: "do it" },
    { type: "request" },
    { type: "reasoning", delta: "I should think about this for rather longer than one row of the screen." },
    { type: "text", delta: "Let me look at that file, which takes more than one row to say. 日本語も少し。" },
    { type: "assistant_end" },
    { type: "tool_start", name: "read", summary: "src/a/very/long/path/that/will/not/fit.js" },
    { type: "tool_end", ok: true, content: "one\ttab\n\x1b[2Jtwo\nthree\nfour\nfive" },
    { type: "request" },
    { type: "text", delta: `${"x".repeat(40)}\n\n${"y".repeat(83)}\n\n- done **now**` },
    { type: "assistant_end" },
    { type: "turn_end", contextTokens: 10, contextLength: 1000, toolCalls: 1, ms: 5 }
]

function play(live, size) {
    const screen = new Screen()
    const term = new Term(screen)
    const renderer = new Renderer(term, { showThinking: true })
    if (live) term.startLive()
    let n = 0
    for (const event of EVENTS) {
        const text = event.delta ?? ""
        const step = size ?? (text.length || 1)
        for (let i = 0; i < Math.max(1, text.length); i += step) {
            renderer.handle(event.delta ? { ...event, delta: text.slice(i, i + step) } : event)
            if (live) term.setDraft("draft ".repeat(n++ % 20), n % 3)
        }
    }
    term.stopLive()
    return screen
}

test("the live area leaves no trace: the scrollback is what it would be without it", () => {
    const expected = play(false).text()
    for (const size of [1, 2, 5, 40]) assert.equal(play(true, size).text(), expected, `chunks of ${size}`)
})

test("only the person and the model use the left edge", () => {
    const left = play(false)
        .text()
        .split("\n")
        .filter((line) => /^\S/.test(line))
        .join("\n")
    assert.match(left, /^› do it\nLet me look/)
    assert.doesNotMatch(left, /think|read|tab|two|ctx/)
})

test("the live area shows the status, the draft and what is queued", () => {
    const screen = new Screen(60)
    const term = new Term(screen)
    term.write("partial answer")
    term.startLive()
    term.spin("running rg")
    term.setDraft("also the tests", 1)
    try {
        assert.match(screen.text(), /^partial answer\n\n⠋ running rg · 1 queued · Esc to send now · ↑ to edit\n› also the tests/)
    } finally {
        term.stopLive()
    }
    assert.equal(screen.text(), "partial answer")
})

test("output continues in the right place after the terminal changes width", () => {
    const screen = new Screen(40)
    const term = new Term(screen)
    term.write("a".repeat(50))
    screen.columns = 60
    term.refit()
    assert.equal(term.col, 50)
    assert.equal(term.park(), `\r${"a".repeat(50)}`)

    // Where a line with wide characters breaks is not known, so it is not printed over.
    term.write("\n日本")
    screen.columns = 50
    assert.ok(term.erase().startsWith("\n"))
    assert.equal(term.col, 0)
})

test("an emoji selector past the last column stays on its character's row", () => {
    const term = new Term(new Screen(10))
    term.write("123456789⚠\ufe0f")
    assert.equal(term.park(), "\r123456789⚠\ufe0f")
})

test("wrapped text keeps its indent on every row, however it arrives", () => {
    const text = "\n\nalpha beta gamma delta\n\n\n  indented epsilon\n\n"
    const expected = "    alpha beta\n    gamma delta\n\n      indented\n    epsilon"
    for (const size of [1, 3, 100]) {
        const wrap = new WordWrap({ indent: 4, width: () => 16 })
        let out = ""
        for (let i = 0; i < text.length; i += size) out += wrap.push(text.slice(i, i + size))
        assert.equal(out + wrap.end(), expected)
    }
})

test("Enter queues, and a draft survives the end of a turn alongside the queue", () => {
    const { keyboard, press } = keys()
    press("first\r")
    press("half a thou")
    keyboard.stop()
    assert.deepEqual(keyboard.queued, ["first"])
    assert.equal(keyboard.takeMessages(), "first")
    assert.equal(keyboard.takeMessages(), undefined)
    assert.equal(keyboard.takeDraft(), "half a thou")
})

test("Up takes back the last queued message, but never over a draft", () => {
    const { keyboard, press } = keys()
    press("one\rtwo\r")
    press("\x1b[A")
    assert.equal(keyboard.draft, "two")
    press("\x1b[A!")
    assert.equal(keyboard.draft, "two!")
    assert.deepEqual(keyboard.queued, ["one"])
})

test("a paste is one draft, newlines and all, even with its end marker split", () => {
    const { keyboard, calls, press } = keys()
    press("\x1b[200~a\r\nb\rc\x1b[20")
    press("1~ d")
    assert.equal(keyboard.draft, "a\nb\nc d")
    assert.deepEqual(keyboard.queued, [])
    assert.equal(calls.aborts, 0)
    press("\x1b")
    assert.equal(calls.aborts, 1)
})

test("Esc pressed twice in one read still stops the turn, and Alt with an arrow does not", () => {
    const { calls, keyboard, press } = keys()
    press("\x1b\x1b")
    assert.equal(calls.aborts, 1)
    press("\x1b\x1b[C")
    assert.equal(calls.aborts, 1)
    assert.equal(keyboard.draft, "")
})

test("raw mode is held from open to close, and keys between turns are not lost", () => {
    const { keyboard, stdin, press } = keys()
    keyboard.stop()
    press("early")
    let got = ""
    keyboard.attach((data) => (got += data))()
    assert.equal(got, "early")
    keyboard.start({})
    keyboard.stop()
    assert.deepEqual(stdin.modes, [true])
    keyboard.close()
    assert.deepEqual(stdin.modes, [true, false])
})

test("a queued command is kept from the model, and so is what follows it", () => {
    const { keyboard, press } = keys()
    press("a\rb\r/new\rc\r")
    assert.equal(keyboard.takeMessages(), "a\n\nb")
    assert.equal(keyboard.takeMessages(), undefined)
    assert.deepEqual(keyboard.queued, ["/new", "c"])
})

test("typing under way when a question opens cannot answer it", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"] })
    const { keyboard, press } = keys()
    const term = new Term(new Screen())
    const ask = makeAsk({ term, keyboard, timeoutMs: 60_000 })
    press("there is ")
    const answer = ask("Fetch it?", ["Once", "Always"])
    press("1")
    t.mock.timers.tick(800)
    press("x")
    t.mock.timers.tick(100)
    press("1")
    assert.equal(keyboard.draft, "there is 1x1")
    t.mock.timers.tick(800)
    press("2")
    assert.deepEqual(await answer, { kind: "chose", index: 1 })
    assert.equal(keyboard.draft, "there is 1x1")
})
