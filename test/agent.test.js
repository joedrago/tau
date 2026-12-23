import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { Agent } from "../src/agent.js"
import { findCut } from "../src/compact.js"
import { NetGate } from "../src/net.js"
import { buildSystemPrompt } from "../src/prompt.js"
import { answerDanglingToolCalls, Session } from "../src/session.js"
import { findOnPath } from "../src/tools/common.js"
import { sessionTools } from "../src/tools/index.js"
import { startFakeModel } from "./fake-model.js"
import { fixture, script } from "./helpers.js"

const posixOnly = { skip: process.platform === "win32" ? "POSIX shell scripts" : false }

/** An agent wired the way main.js wires it, talking to a fake model. */
function makeAgent(fx, fake, { contextLength = 32768, ask, session } = {}) {
    const model = { name: "fake", endpoint: fake.endpoint, contextLength, extraBody: {} }
    const { tools } = sessionTools({ rgPath: findOnPath("rg"), netEnabled: true })
    const events = []
    const agent = new Agent({
        model,
        tools,
        policy: fx.policy,
        cwd: fx.workspace,
        gate: new NetGate(fx.policy.net, () => {}),
        ask,
        session,
        systemPrompt: () => buildSystemPrompt({ cwd: fx.workspace, policy: fx.policy, tools }),
        emit: (event) => events.push(event)
    })
    agent.toolContext = { rgPath: findOnPath("rg"), commands: [] }
    return { agent, events, model }
}

function toolResults(messages) {
    return messages.filter((message) => message.role === "tool").map((message) => message.content)
}

test("the write gate, as the model meets it: a denial it can read, and nothing written", async () => {
    const fx = fixture()
    const fake = await startFakeModel([
        { toolCalls: [{ name: "write", arguments: { path: "escape/pwned.txt", content: "x" } }] },
        { text: "I could not write there." }
    ])
    try {
        const { agent } = makeAgent(fx, fake)
        const outcome = await agent.prompt("write a file", undefined)
        assert.deepEqual(outcome, { aborted: false, error: undefined })
        assert.ok(!existsSync(path.join(fx.outside, "pwned.txt")))
        const [result] = toolResults(agent.messages)
        assert.match(result, /^tau: writing to .* is denied — it is outside the writable roots/)
        // The model saw the denial in the next request, attached to its call.
        const second = fake.requests[1].messages
        assert.equal(second.at(-1).role, "tool")
        assert.equal(second.at(-1).tool_call_id, second.at(-2).tool_calls[0].id)
    } finally {
        await fake.close()
    }
})

test("a tool that does not exist is an error that lists the ones that do", async () => {
    const fx = fixture()
    const fake = await startFakeModel([{ toolCalls: [{ name: "bash", arguments: { command: "rm -rf /" } }] }, { text: "ok" }])
    try {
        const { agent } = makeAgent(fx, fake)
        await agent.prompt("go", undefined)
        assert.match(toolResults(agent.messages)[0], /no tool named "bash"\. The tools are: read, ls, .*run, fetch, clone\./)
    } finally {
        await fake.close()
    }
})

test("arguments that are not JSON get an error back, and are sent to the server as {} after", async () => {
    const fx = fixture()
    const fake = await startFakeModel([{ toolCalls: [{ name: "read", arguments: '{"path": "a.txt"' }] }, { text: "sorry" }])
    try {
        const { agent } = makeAgent(fx, fake)
        await agent.prompt("go", undefined)
        assert.match(toolResults(agent.messages)[0], /read was called with bad arguments: the arguments are not valid JSON/)
        const assistant = fake.requests[1].messages.find((message) => message.tool_calls)
        assert.equal(assistant.tool_calls[0].function.arguments, "{}")
    } finally {
        await fake.close()
    }
})

test("tools run in order, and each result goes back with its call", async () => {
    const fx = fixture()
    writeFileSync(path.join(fx.workspace, "a.txt"), "A")
    writeFileSync(path.join(fx.workspace, "b.txt"), "B")
    const fake = await startFakeModel([
        {
            toolCalls: [
                { name: "read", arguments: { path: "a.txt" } },
                { name: "read", arguments: { path: "b.txt" } }
            ]
        },
        { text: "AB" }
    ])
    try {
        const { agent } = makeAgent(fx, fake)
        await agent.prompt("read both", undefined)
        assert.deepEqual(toolResults(agent.messages), ["A", "B"])
    } finally {
        await fake.close()
    }
})

test("a message queued during a tool call reaches the model with that call's result", async () => {
    const fx = fixture()
    writeFileSync(path.join(fx.workspace, "a.txt"), "A")
    const fake = await startFakeModel([{ toolCalls: [{ name: "read", arguments: { path: "a.txt" } }] }, { text: "ok" }])
    try {
        const { agent, events } = makeAgent(fx, fake)
        const queued = ["also the tests"]
        agent.takeQueued = () => queued.shift()
        await agent.prompt("read it", undefined)
        assert.deepEqual(
            fake.requests[1].messages.slice(-2).map((message) => [message.role, message.content]),
            [
                ["tool", "A"],
                ["user", "also the tests"]
            ]
        )
        assert.equal(events.filter((event) => event.type === "user_message").length, 1)
    } finally {
        await fake.close()
    }
})

test("Esc during a command kills its whole process group and leaves the transcript well-formed", posixOnly, async () => {
    const fx = fixture()
    const pidFile = path.join(fx.root, "pid")
    script(fx, "slow", `#!/bin/sh\nsleep 30 &\necho $! > "${pidFile}"\nwait\n`)
    const fake = await startFakeModel([
        {
            toolCalls: [
                { name: "run", arguments: { command: "slow" } },
                { name: "read", arguments: { path: "never.txt" } }
            ]
        }
    ])
    try {
        const { agent } = makeAgent(fx, fake)
        const controller = new AbortController()
        const timer = setInterval(() => {
            if (existsSync(pidFile) && readFileSync(pidFile, "utf8").trim()) {
                clearInterval(timer)
                controller.abort(new Error("stopped by the user"))
            }
        }, 20)
        const outcome = await agent.prompt("run it", controller.signal)
        assert.equal(outcome.aborted, true)
        const results = toolResults(agent.messages)
        assert.equal(results.length, 2, "every call gets a result, even the one that never ran")
        assert.match(results[1], /cancelled/)
        // The grandchild was in the group, so it is gone too.
        const grandchild = Number(readFileSync(pidFile, "utf8"))
        await new Promise((resolve) => setTimeout(resolve, 200))
        assert.throws(() => process.kill(grandchild, 0), /ESRCH/)
    } finally {
        await fake.close()
    }
})

test("an unlisted host is asked about, and a no is a denial the model is told not to retry", async () => {
    const fx = fixture()
    const fake = await startFakeModel([
        { toolCalls: [{ name: "fetch", arguments: { url: "https://docs.example.invalid/x" } }] },
        { text: "ok" }
    ])
    const asked = []
    try {
        const ask = async (title, options) => {
            asked.push({ title, options })
            return { kind: "dismissed" }
        }
        const { agent } = makeAgent(fx, fake, { ask })
        await agent.prompt("fetch it", undefined)
        assert.equal(asked.length, 1)
        assert.match(asked[0].title, /fetch wants to reach a host that is not on your allowed list: docs\.example\.invalid/)
        assert.match(toolResults(agent.messages)[0], /the user declined fetch reaching docs\.example\.invalid.*do not retry/s)
    } finally {
        await fake.close()
    }
})

test("with nobody to ask, an unlisted host is not reached", async () => {
    const fx = fixture()
    const fake = await startFakeModel([
        { toolCalls: [{ name: "fetch", arguments: { url: "http://192.168.1.5:8080/" } }] },
        { text: "ok" }
    ])
    try {
        const { agent } = makeAgent(fx, fake)
        await agent.prompt("fetch it", undefined)
        assert.match(toolResults(agent.messages)[0], /no interactive UI to ask in/)
    } finally {
        await fake.close()
    }
})

test("a conversation near the context length is compacted, and a resumed session comes back the same", async () => {
    const fx = fixture()
    const filler = "word ".repeat(400) // ~500 tokens by tau's estimate
    const fake = await startFakeModel([
        { text: `first answer ${filler}`, usage: { prompt_tokens: 600, completion_tokens: 500 } },
        // 1400 + 500 is past 2400 less the 600 kept free for the answer.
        { text: `second answer ${filler}`, usage: { prompt_tokens: 1400, completion_tokens: 500 } },
        // The third turn is over the line: a summary request, then the turn itself.
        (body) => {
            assert.equal(body.tools, undefined, "the summary request offers no tools")
            assert.match(body.messages[1].content, /<conversation>[\s\S]*first answer/)
            return { text: "## Goal\nTest compaction." }
        },
        { text: "third answer" }
    ])
    try {
        const session = Session.create(fx.tauDir, fx.workspace, { name: "fake" })
        const { agent, events } = makeAgent(fx, fake, { contextLength: 2400, session })
        await agent.prompt(`one ${filler}`, undefined)
        await agent.prompt(`two ${filler}`, undefined)
        await agent.prompt("three", undefined)

        assert.deepEqual(fake.failures, [])
        assert.ok(events.some((event) => event.type === "compaction_end" && event.compacted))
        assert.equal(agent.messages[0].summary, true)
        assert.match(agent.messages[0].content, /## Goal\nTest compaction\./)
        assert.equal(agent.messages.at(-1).content, "third answer")
        assert.match(fake.requests[3].messages[1].content, /compacted into the following summary/)

        const { messages } = Session.resume(session.file)
        assert.deepEqual(messages, agent.messages)
    } finally {
        await fake.close()
    }
})

test("a cut is never made between a tool call and its result", () => {
    const messages = [
        { role: "user", content: "x".repeat(400) },
        { role: "assistant", content: "", tool_calls: [{ id: "a", function: { name: "ls", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "a", content: "y".repeat(400) },
        { role: "assistant", content: "done" }
    ]
    const cut = findCut(messages, 50)
    assert.notEqual(messages[cut].role, "tool")
})

test("a session that stopped mid-tool is repaired so it can be sent again", () => {
    const messages = answerDanglingToolCalls([
        { role: "user", content: "go" },
        {
            role: "assistant",
            content: "",
            tool_calls: [
                { id: "a", function: { name: "ls", arguments: "{}" } },
                { id: "b", function: { name: "ls", arguments: "{}" } }
            ]
        },
        { role: "tool", tool_call_id: "a", content: "ok" }
    ])
    assert.deepEqual(
        messages.map((m) => m.tool_call_id ?? m.role),
        ["user", "assistant", "a", "b"]
    )
})

test("the system prompt lists commands with their own descriptions, and taujs when it is linked", () => {
    const fx = fixture()
    script(fx, "pubdocs", "#!/bin/sh\n# tau: rebuild the docs site and publish it; no arguments\n")
    script(fx, "taujs", "#!/bin/sh\n")
    const { tools } = sessionTools({ rgPath: "/usr/bin/rg", netEnabled: true })
    const prompt = buildSystemPrompt({ cwd: fx.workspace, policy: fx.policy, tools, now: new Date("2026-12-11T00:00:00Z") })
    assert.match(prompt, /- pubdocs — rebuild the docs site and publish it; no arguments/)
    assert.match(prompt, /`taujs` is a JavaScript interpreter/)
    assert.match(prompt, /Current date: 2026-12-11/)
    assert.match(prompt, /- run: Run an allowed command \(no shell\)/)
    assert.ok(!/bash/.test(prompt), "no shell")
})
