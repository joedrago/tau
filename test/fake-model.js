import http from "node:http"

/*
 * A stand-in for an OpenAI-compatible server, for driving tin end to end. Each
 * request is answered by the next entry in `script`, which is either a reply object
 * or a function of the request body that returns one:
 *
 *   { text, reasoning, toolCalls: [{ name, arguments }], usage, finishReason,
 *     status, error, chunkSize, hang, raw }
 *
 * The reply is streamed as SSE in small pieces, so tin's parser sees content and
 * tool-call arguments split the way a real server splits them. Every request body
 * is kept in `requests`, and an exception thrown by a scripted reply in `failures`.
 */
export async function startFakeModel(script) {
    const requests = []
    const failures = []
    let next = 0
    const server = http.createServer((req, res) => {
        let body = ""
        req.on("data", (chunk) => (body += chunk))
        req.on("end", () => {
            const parsed = JSON.parse(body || "{}")
            requests.push(parsed)
            const entry = script[next++]
            let reply
            try {
                reply =
                    typeof entry === "function" ? entry(parsed, requests.length - 1) : (entry ?? { text: "(script exhausted)" })
            } catch (error) {
                // An assertion inside a scripted reply fails the request loudly
                // instead of leaving the client waiting forever.
                failures.push(error)
                reply = { status: 400, error: `fake model script failed: ${error.message}` }
            }
            if (reply.status) {
                res.writeHead(reply.status, { "Content-Type": "application/json" })
                res.end(JSON.stringify({ error: { message: reply.error ?? "fake failure" } }))
                return
            }
            res.writeHead(200, { "Content-Type": "text/event-stream" })
            if (reply.raw) {
                res.end(reply.raw)
                return
            }
            const send = (delta, extra = {}) =>
                res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, ...extra }] })}\n\n`)
            const size = reply.chunkSize ?? 7
            const pieces = (text) => {
                const out = []
                for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size))
                return out
            }
            for (const piece of pieces(reply.reasoning ?? "")) send({ reasoning_content: piece })
            for (const piece of pieces(reply.text ?? "")) send({ content: piece })
            ;(reply.toolCalls ?? []).forEach((call, index) => {
                send({
                    tool_calls: [{ index, id: `call_${index}`, type: "function", function: { name: call.name, arguments: "" } }]
                })
                const args = typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments)
                for (const piece of pieces(args)) send({ tool_calls: [{ index, function: { arguments: piece } }] })
            })
            if (reply.hang) return // never finishes; the test aborts it
            send({}, { finish_reason: reply.finishReason ?? (reply.toolCalls?.length ? "tool_calls" : "stop") })
            const usage = reply.usage ?? { prompt_tokens: 100, completion_tokens: 10 }
            res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`)
            res.end("data: [DONE]\n\n")
        })
    })
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address()
    return {
        requests,
        failures,
        endpoint: `http://127.0.0.1:${port}/v1`,
        close: () => new Promise((resolve) => server.close(resolve))
    }
}
