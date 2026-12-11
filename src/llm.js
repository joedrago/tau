/*
 * The model client: one OpenAI-compatible chat-completions endpoint, streamed.
 *
 * This is the whole of what tin needs from pi's provider layer. Every server tin is
 * pointed at — llama-server, mlx_lm.server, vLLM, anything behind lui — speaks this
 * one protocol, so there is no provider table, no per-vendor thinking format and no
 * model catalog: a name, an endpoint and a context length. Anything a particular
 * server wants beyond that goes in model.extraBody, which is merged into every
 * request as written.
 */

/** How many times a request that failed before producing anything is tried again. */
const RETRIES = 2
const RETRY_DELAYS_MS = [1_000, 3_000]

// Fields different servers use for the model's reasoning, in the order they are
// preferred. llama.cpp sends reasoning_content; others use reasoning or
// reasoning_text. Only the first non-empty one in a chunk is taken, since some
// servers send the same text under two names.
const REASONING_FIELDS = ["reasoning_content", "reasoning", "reasoning_text"]

export class ModelError extends Error {}

/**
 * Turn tin's transcript into what goes on the wire.
 *
 * tin keeps a little more on each message than the server should see — the
 * reasoning that came with an answer, and a marker on the compaction summary — and
 * drops it here. Reasoning is never sent back: the chat templates local models use
 * discard it from earlier turns anyway, and the ones that do not would be paying
 * context for it.
 *
 * A tool call whose arguments were not valid JSON is sent back as `{}`. Its result
 * already tells the model what went wrong, and llama.cpp parses the arguments of
 * every earlier tool call when it renders the prompt, so passing the broken text
 * through would turn one bad call into a server error on every request after it.
 */
export function toWireMessages(messages) {
    return messages.map((message) => {
        if (message.role === "assistant") {
            const wire = { role: "assistant", content: message.content ?? "" }
            if (message.tool_calls?.length > 0) {
                wire.tool_calls = message.tool_calls.map((call) => ({
                    id: call.id,
                    type: "function",
                    function: {
                        name: call.function.name,
                        arguments: validJson(call.function.arguments) ? call.function.arguments : "{}"
                    }
                }))
            }
            return wire
        }
        if (message.role === "tool") {
            return { role: "tool", tool_call_id: message.tool_call_id, content: message.content }
        }
        return { role: message.role, content: message.content }
    })
}

function validJson(text) {
    try {
        const value = JSON.parse(text)
        return !!value && typeof value === "object" && !Array.isArray(value)
    } catch {
        return false
    }
}

/**
 * Split `<think>…</think>` out of the content stream, for servers that leave the
 * model's reasoning inline instead of putting it in its own field.
 *
 * Only a block at the very start of a response counts, which is where every model
 * that does this puts it; a `<think>` later on is the model talking about the tag.
 * The tags can arrive split across chunks, so text is held back while it could
 * still turn out to be the start of one.
 */
export class ThinkSplitter {
    state = "start" // start → thinking → text
    pending = ""

    /** Feed a content delta; returns { text, reasoning } to emit now. */
    push(delta) {
        const out = { text: "", reasoning: "" }
        this.pending += delta
        for (;;) {
            if (this.state === "start") {
                const trimmed = this.pending.trimStart()
                if (trimmed.startsWith("<think>")) {
                    this.state = "thinking"
                    this.pending = trimmed.slice("<think>".length)
                    continue
                }
                if ("<think>".startsWith(trimmed)) return out // could still be the tag
                this.state = "text"
                continue
            }
            if (this.state === "thinking") {
                const end = this.pending.indexOf("</think>")
                if (end !== -1) {
                    out.reasoning += this.pending.slice(0, end)
                    this.pending = this.pending.slice(end + "</think>".length).replace(/^\s+/, "")
                    this.state = "text"
                    continue
                }
                // Hold back anything that could be the start of the closing tag.
                const keep = partialSuffix(this.pending, "</think>")
                out.reasoning += this.pending.slice(0, this.pending.length - keep)
                this.pending = this.pending.slice(this.pending.length - keep)
                return out
            }
            out.text += this.pending
            this.pending = ""
            return out
        }
    }

    /** The stream is over: whatever is held back is what it was. */
    flush() {
        const out = { text: "", reasoning: "" }
        if (this.state === "thinking") out.reasoning = this.pending
        else out.text = this.pending
        this.pending = ""
        return out
    }
}

/** Length of the longest suffix of `text` that is a proper prefix of `tag`. */
function partialSuffix(text, tag) {
    for (let n = Math.min(tag.length - 1, text.length); n > 0; n--) {
        if (tag.startsWith(text.slice(text.length - n))) return n
    }
    return 0
}

/**
 * Parse a server-sent-events body into the JSON payload of each `data:` line.
 * `[DONE]` ends it. Comments and other fields are ignored.
 */
export async function* readSse(body) {
    const decoder = new TextDecoder()
    let buffer = ""
    for await (const chunk of body) {
        buffer += decoder.decode(chunk, { stream: true })
        let newline
        while ((newline = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, newline).replace(/\r$/, "")
            buffer = buffer.slice(newline + 1)
            if (!line.startsWith("data:")) continue
            const data = line.slice(5).trim()
            if (data === "") continue
            if (data === "[DONE]") return
            try {
                yield JSON.parse(data)
            } catch {
                throw new ModelError(`the server sent a line that is not JSON: ${data.slice(0, 200)}`)
            }
        }
    }
}

function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, ms)
        signal?.addEventListener(
            "abort",
            () => {
                clearTimeout(timer)
                reject(signal.reason ?? new Error("aborted"))
            },
            { once: true }
        )
    })
}

/**
 * Send one request and stream the answer.
 *
 * `onEvent` sees `{ type: "text" | "reasoning", delta }` as they arrive and
 * `{ type: "toolcall", index, name }` when a tool call first appears. The promise
 * resolves to the finished message:
 *
 *   { content, reasoning, toolCalls: [{ id, name, arguments }], finishReason, usage }
 *
 * where `usage` is `{ promptTokens, completionTokens }` if the server reported it.
 * An abort rejects with the signal's reason; whatever had streamed by then is on
 * `error.partial`, so the caller can keep it.
 *
 * A request that fails before a single byte of answer — the server is down, still
 * loading, or answers 5xx or 429 — is tried again twice. One that fails partway
 * is not: the caller has already shown the start of it.
 */
export async function streamChat({
    model,
    messages,
    tools,
    signal,
    onEvent = () => {},
    fetchImpl = fetch,
    retryDelaysMs = RETRY_DELAYS_MS
}) {
    const body = {
        ...model.extraBody,
        model: model.name,
        messages: toWireMessages(messages),
        stream: true,
        stream_options: { include_usage: true }
    }
    if (tools && tools.length > 0) {
        body.tools = tools.map((tool) => ({
            type: "function",
            function: { name: tool.name, description: tool.description, parameters: tool.parameters }
        }))
    }
    if (model.maxTokens !== undefined) body.max_tokens = model.maxTokens

    const headers = { "Content-Type": "application/json", Accept: "text/event-stream" }
    if (model.apiKey) headers.Authorization = `Bearer ${model.apiKey}`

    let response
    for (let attempt = 0; ; attempt++) {
        let retryable
        try {
            response = await fetchImpl(`${model.endpoint}/chat/completions`, {
                method: "POST",
                headers,
                body: JSON.stringify(body),
                signal
            })
            if (response.ok) break
            const text = await response.text().catch(() => "")
            retryable = response.status >= 500 || response.status === 429
            const error = new ModelError(`${model.endpoint} answered HTTP ${response.status}: ${errorText(text)}`)
            if (!retryable || attempt >= RETRIES) throw error
        } catch (error) {
            if (signal?.aborted) throw signal.reason ?? error
            if (error instanceof ModelError && !retryable) throw error
            if (attempt >= RETRIES) {
                throw error instanceof ModelError
                    ? error
                    : new ModelError(`could not reach ${model.endpoint}: ${error.cause?.message ?? error.message}`)
            }
        }
        await sleep(retryDelaysMs[attempt], signal)
    }

    const result = { content: "", reasoning: "", toolCalls: [], finishReason: undefined, usage: undefined }
    const splitter = new ThinkSplitter()
    const emitSplit = ({ text, reasoning }) => {
        if (reasoning) {
            result.reasoning += reasoning
            onEvent({ type: "reasoning", delta: reasoning })
        }
        if (text) {
            result.content += text
            onEvent({ type: "text", delta: text })
        }
    }

    try {
        for await (const chunk of readSse(response.body)) {
            if (chunk.error) {
                throw new ModelError(`the server reported an error: ${chunk.error.message ?? JSON.stringify(chunk.error)}`)
            }
            const usage = chunk.usage ?? chunk.choices?.[0]?.usage
            if (usage) {
                result.usage = { promptTokens: usage.prompt_tokens ?? 0, completionTokens: usage.completion_tokens ?? 0 }
            }
            const choice = chunk.choices?.[0]
            if (!choice) continue
            if (choice.finish_reason) result.finishReason = choice.finish_reason
            const delta = choice.delta ?? {}

            for (const field of REASONING_FIELDS) {
                if (typeof delta[field] === "string" && delta[field] !== "") {
                    result.reasoning += delta[field]
                    onEvent({ type: "reasoning", delta: delta[field] })
                    break
                }
            }
            if (typeof delta.content === "string" && delta.content !== "") emitSplit(splitter.push(delta.content))

            for (const part of delta.tool_calls ?? []) {
                // Most servers number the calls; one that does not sends each call
                // whole, so a fresh id is a fresh call.
                let index = part.index
                if (index === undefined) {
                    const byId = part.id ? result.toolCalls.findIndex((call) => call.id === part.id) : -1
                    index = byId !== -1 ? byId : result.toolCalls.length
                }
                let call = result.toolCalls[index]
                if (!call) {
                    call = result.toolCalls[index] = { id: "", name: "", arguments: "" }
                }
                if (part.id && !call.id) call.id = part.id
                if (part.function?.name && !call.name) {
                    call.name = part.function.name
                    onEvent({ type: "toolcall", index, name: call.name })
                }
                if (typeof part.function?.arguments === "string") call.arguments += part.function.arguments
            }
        }
        emitSplit(splitter.flush())
    } catch (error) {
        emitSplit(splitter.flush())
        const failure = signal?.aborted
            ? (signal.reason ?? error)
            : error instanceof ModelError
              ? error
              : new ModelError(`the response from ${model.endpoint} broke off: ${error.message}`)
        if (failure && typeof failure === "object") failure.partial = finished(result)
        throw failure
    }

    return finished(result)
}

/** Tidy a streamed result: drop empty slots, give every call an id. */
function finished(result) {
    result.toolCalls = result.toolCalls
        .filter((call) => call && call.name)
        .map((call, i) => ({ ...call, id: call.id || `call_${Date.now().toString(36)}_${i}` }))
    return result
}

/** The useful part of an error body: its message if it is JSON, else the start of it. */
function errorText(text) {
    try {
        const parsed = JSON.parse(text)
        const message = parsed?.error?.message ?? parsed?.message ?? parsed?.error
        if (typeof message === "string") return message
    } catch {
        // Not JSON; fall through to the raw text.
    }
    return text.trim().slice(0, 300) || "(no body)"
}

/**
 * Ask for a plain answer with no tools, and return its text. For compaction, where
 * the model is summarising rather than working.
 */
export async function complete({ model, messages, signal, fetchImpl }) {
    const result = await streamChat({ model, messages, signal, fetchImpl })
    return result.content
}
