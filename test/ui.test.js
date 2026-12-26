/* eslint-disable no-control-regex -- these tests are about terminal escape codes */
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { test } from "node:test"
import { makeAsk } from "../src/ui/ask.js"
import { Input } from "../src/ui/input.js"
import { Keyboard } from "../src/ui/keyboard.js"
import { KeyDecoder } from "../src/ui/keys.js"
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
    const keyboard = new Keyboard(stdin, { write() {} })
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

test("Enter with a modifier adds a line to the draft, however the terminal reports it", () => {
    const reports = {
        "ctrl, unasked": "\n",
        "alt, unasked": "\x1b\r",
        "kitty shift": "\x1b[13;2u",
        "kitty ctrl with num lock": "\x1b[13;133u",
        "xterm shift": "\x1b[27;2;13~",
        "windows shift": "\x1b[13;28;13;1;16;1_\x1b[13;28;13;0;16;1_",
        "windows ctrl with num lock": "\x1b[13;28;10;1;40;1_\x1b[13;28;10;0;40;1_"
    }
    for (const [name, report] of Object.entries(reports)) {
        const { keyboard, calls, press } = keys()
        press("a")
        press(report)
        press("b")
        assert.equal(keyboard.draft, "a\nb", name)
        press("\r")
        assert.deepEqual(keyboard.queued, ["a\nb"], name)
        assert.equal(calls.aborts, 0, name)
    }
})

test("other keys come out of the terminal's reports as they ordinarily are", () => {
    const decode = (...reads) => {
        const decoder = new KeyDecoder()
        return reads.map((read) => decoder.write(read)).join("")
    }
    const cases = [
        ["\x1b[27u\x1b[99;5u\x1b[97;3u\x1b[1;129A\x1b[9;2u", "\x1b\x03\x1ba\x1b[A\x1b[Z"],
        ["\x1b[27;5;119~\x1b[1;5C\x1b[3~", "\x17\x1b[1;5C\x1b[3~"],
        ["\x1b[13;28;13;1;32;1_\x1b[27;1;27;1;0;1_\x1b[27;1;27;0;0;1_", "\r\x1b"],
        ["\x1b[67;46;3;1;8;1_\x1b[38;72;0;1;288;1_\x1b[8;14;8;1;0;1_", "\x03\x1b[A\x7f"],
        // Shift alone, AltGr-Q on a German keyboard, and a key held down.
        ["\x1b[16;42;0;1;16;1_\x1b[81;16;64;1;9;1_\x1b[65;30;97;1;0;3_", "@aaa"]
    ]
    for (const [sent, expected] of cases) assert.equal(decode(sent), expected)
    assert.equal(decode("\x1b[13", ";2u"), "\n")
    assert.equal(decode("\x1b"), "\x1b")
    // An emoji is two events, and here the second is split between reads.
    assert.equal(decode("\x1b[0;0;55357;1;0;1_", "\x1b", "[0;0;56832;1;0;1_"), "😀")
})

test("at the prompt, Enter with a modifier splits the line at the cursor", async (t) => {
    const { keyboard, press } = keys()
    keyboard.stop()
    t.mock.method(process.stdout, "write", () => true)
    const read = new Input({ term: new Term(new Screen()), keyboard }).read()
    press("one")
    press("\x1b[13;2u")
    press("twothree\x1b[D\x1b[D\x1b[D\x1b[D\x1b[D")
    press("\x1b[13;5u")
    press("\x1b[13;2u")
    press("> ")
    press("\r")
    const text = await read
    t.mock.restoreAll()
    assert.equal(text, "one\ntwo\n\n> three")
})

test("resuming shows the last message and the last answer, in the order they came", () => {
    const show = (messages) => {
        const screen = new Screen()
        new Renderer(new Term(screen), { showThinking: false }).replay(messages)
        return screen.text().trim()
    }
    const user = (content) => ({ role: "user", content })
    const model = (content, more) => ({ role: "assistant", content, ...more })
    const call = { tool_calls: [{ id: "1", type: "function", function: { name: "ls", arguments: "{}" } }] }
    const tool = { role: "tool", tool_call_id: "1", content: "files" }
    const past = [user("old"), model("older"), user("do it"), model("**done**")]
    assert.equal(show(past), "› do it\n\ndone")
    assert.equal(show([...past, user("and this")]), "done\n\n› and this")
    assert.equal(show([user("look"), model("looking", call), tool, model("", call), tool]), "› look\n\nlooking")
    assert.equal(show([{ ...user("the summary"), summary: true }]), "")
    assert.equal(show([]), "")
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
