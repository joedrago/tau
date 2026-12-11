import assert from "node:assert/strict"
import { test } from "node:test"
import { streamChat, ThinkSplitter, toWireMessages } from "../src/llm.js"
import { startFakeModel } from "./fake-model.js"

function modelAt(endpoint, extra = {}) {
    return { name: "fake", endpoint, contextLength: 32768, extraBody: {}, ...extra }
}

test("text, reasoning and usage stream in and come back assembled", async () => {
    const fake = await startFakeModel([
        { reasoning: "hmm, let me see", text: "The answer is 42.", usage: { prompt_tokens: 50, completion_tokens: 7 } }
    ])
    try {
        const events = []
        const result = await streamChat({
            model: modelAt(fake.endpoint),
            messages: [{ role: "user", content: "q" }],
            onEvent: (event) => events.push(event)
        })
        assert.equal(result.content, "The answer is 42.")
        assert.equal(result.reasoning, "hmm, let me see")
        assert.deepEqual(result.usage, { promptTokens: 50, completionTokens: 7 })
        assert.equal(result.finishReason, "stop")
        assert.ok(events.filter((e) => e.type === "text").length > 1, "text should arrive in pieces")
        assert.equal(fake.requests[0].stream, true)
        assert.equal(fake.requests[0].model, "fake")
    } finally {
        await fake.close()
    }
})

test("tool call arguments split across chunks are put back together", async () => {
    const args = { path: "src/a very long file name.js", edits: [{ oldText: "x", newText: "y" }] }
    const fake = await startFakeModel([
        {
            toolCalls: [
                { name: "edit", arguments: args },
                { name: "ls", arguments: {} }
            ],
            chunkSize: 3
        }
    ])
    try {
        const result = await streamChat({
            model: modelAt(fake.endpoint),
            messages: [{ role: "user", content: "q" }],
            retryDelaysMs: [1, 1]
        })
        assert.equal(result.toolCalls.length, 2)
        assert.equal(result.toolCalls[0].name, "edit")
        assert.deepEqual(JSON.parse(result.toolCalls[0].arguments), args)
        assert.equal(result.toolCalls[1].name, "ls")
        assert.ok(result.toolCalls.every((call) => call.id))
    } finally {
        await fake.close()
    }
})

test("tools, max_tokens and extraBody go into the request", async () => {
    const fake = await startFakeModel([{ text: "ok" }])
    try {
        await streamChat({
            model: modelAt(fake.endpoint, { maxTokens: 1234, extraBody: { chat_template_kwargs: { enable_thinking: false } } }),
            messages: [{ role: "user", content: "q" }],
            tools: [{ name: "ls", description: "list", parameters: { type: "object", properties: {} } }]
        })
        const body = fake.requests[0]
        assert.equal(body.max_tokens, 1234)
        assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false })
        assert.equal(body.tools[0].function.name, "ls")
    } finally {
        await fake.close()
    }
})

test("a server error that will not go away is reported, after retrying", async () => {
    const fake = await startFakeModel([
        { status: 503, error: "loading model" },
        { status: 503 },
        { status: 503, error: "loading model" }
    ])
    try {
        await assert.rejects(
            streamChat({ model: modelAt(fake.endpoint), messages: [{ role: "user", content: "q" }], retryDelaysMs: [1, 1] }),
            /HTTP 503: loading model/
        )
        assert.equal(fake.requests.length, 3)
    } finally {
        await fake.close()
    }
})

test("a transient server error is retried and then succeeds", async () => {
    const fake = await startFakeModel([{ status: 503 }, { text: "fine now" }])
    try {
        const result = await streamChat({
            model: modelAt(fake.endpoint),
            messages: [{ role: "user", content: "q" }],
            retryDelaysMs: [1, 1]
        })
        assert.equal(result.content, "fine now")
    } finally {
        await fake.close()
    }
})

test("a client error is not retried", async () => {
    const fake = await startFakeModel([{ status: 400, error: "bad request" }, { text: "should not be reached" }])
    try {
        await assert.rejects(
            streamChat({ model: modelAt(fake.endpoint), messages: [{ role: "user", content: "q" }], retryDelaysMs: [1, 1] }),
            /HTTP 400/
        )
        assert.equal(fake.requests.length, 1)
    } finally {
        await fake.close()
    }
})

test("a server that reports no usage still works", async () => {
    const raw = `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`
    const fake = await startFakeModel([{ raw }])
    try {
        const result = await streamChat({
            model: modelAt(fake.endpoint),
            messages: [{ role: "user", content: "q" }],
            retryDelaysMs: [1, 1]
        })
        assert.equal(result.content, "hi")
        assert.equal(result.usage, undefined)
    } finally {
        await fake.close()
    }
})

test("an abort mid-stream rejects and carries what had arrived", async () => {
    const fake = await startFakeModel([{ text: "partial answer", hang: true }])
    const controller = new AbortController()
    try {
        const promise = streamChat({
            model: modelAt(fake.endpoint),
            messages: [{ role: "user", content: "q" }],
            signal: controller.signal,
            onEvent: (event) => {
                if (event.type === "text") setTimeout(() => controller.abort(new Error("stopped")), 50)
            }
        })
        const error = await promise.then(
            () => assert.fail("should have rejected"),
            (e) => e
        )
        assert.match(error.message, /stopped/)
        assert.equal(error.partial.content, "partial answer")
    } finally {
        await fake.close()
    }
})

test("inline <think> blocks are split out of the content, even across chunks", () => {
    const splitter = new ThinkSplitter()
    const out = { text: "", reasoning: "" }
    for (const piece of ["<thi", "nk>plan", "ning</th", "ink>\n\nAnswer", " here"]) {
        const { text, reasoning } = splitter.push(piece)
        out.text += text
        out.reasoning += reasoning
    }
    const rest = splitter.flush()
    out.text += rest.text
    assert.equal(out.reasoning, "planning")
    assert.equal(out.text, "Answer here")
})

test("a <think> that is not at the start is just text", () => {
    const splitter = new ThinkSplitter()
    const { text, reasoning } = splitter.push("Use the <think> tag like this")
    assert.equal(reasoning, "")
    assert.equal(text + splitter.flush().text, "Use the <think> tag like this")
})

test("reasoning is never sent back, and broken tool arguments are sent as {}", () => {
    const wire = toWireMessages([
        { role: "user", content: "q" },
        {
            role: "assistant",
            content: "",
            reasoning: "secret thoughts",
            tool_calls: [{ id: "a", type: "function", function: { name: "ls", arguments: "{not json" } }]
        },
        { role: "tool", tool_call_id: "a", content: "Error: bad arguments" }
    ])
    assert.equal(wire[1].reasoning, undefined)
    assert.equal(wire[1].tool_calls[0].function.arguments, "{}")
    assert.deepEqual(wire[2], { role: "tool", tool_call_id: "a", content: "Error: bad arguments" })
})
