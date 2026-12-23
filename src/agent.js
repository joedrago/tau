import { ArgumentError, checkArguments } from "./args.js"
import { compact, estimateTokens, reserveTokens } from "./compact.js"
import { ModelError, streamChat } from "./llm.js"
import { PolicyDenied } from "./run.js"

/*
 * The agent loop: send the conversation, stream the answer, run the tools it asks
 * for one at a time, and go round again until it answers without asking for any.
 *
 * Tools always run in order, never side by side. There is one model on one GPU, so
 * nothing is gained by overlapping them, and it means two network approvals are
 * never asked at once and two edits to one file never race.
 *
 * Everything the person sees goes out through `emit`, as events; the agent knows
 * nothing about terminals. That is what lets the same loop drive the REPL, a
 * one-shot `tau -p`, and the tests.
 */

const CANCELLED = "(cancelled by the user before it ran)"

export class Agent {
    /**
     * `systemPrompt` is a function, called at the start of every turn: the commands
     * linked in binDir can change while tau is running, and the model should see
     * the list as it is now.
     */
    constructor({ model, tools, policy, cwd, gate, ask, session, systemPrompt, emit = () => {}, fetchImpl }) {
        this.model = model
        this.setTools(tools)
        this.policy = policy
        this.cwd = cwd
        this.gate = gate
        this.ask = ask ?? (async () => ({ kind: "unavailable" }))
        // Asked after each round of tool calls for anything the person has said since.
        // Returns the text, or undefined.
        this.takeQueued = () => undefined

        this.session = session
        this.systemPrompt = systemPrompt
        this.emit = emit
        this.fetchImpl = fetchImpl
        this.messages = []

        // What the server last said the context held, and how many messages that
        // count covered; anything after is estimated.
        this.usage = undefined
        this.usageCovers = 0

        // Extra context handed to every tool. `commands` is kept current by run().
        this.toolContext = {}
    }

    /** Replace the history, for a resumed session. */
    load(messages) {
        this.messages = messages
        this.usage = undefined
        this.usageCovers = 0
    }

    /** Start over with an empty history and a new session file. */
    reset(session) {
        this.messages = []
        this.session = session
        this.usage = undefined
        this.usageCovers = 0
    }

    push(message) {
        this.messages.push(message)
        this.session?.appendMessage(message)
    }

    /** How full the context is, in tokens: reported where possible, estimated past that. */
    contextTokens() {
        const reported = this.usage ? this.usage.promptTokens + this.usage.completionTokens : 0
        const since = this.messages.slice(this.usage ? this.usageCovers : 0)
        return reported + estimateTokens(since) + (this.usage ? 0 : estimateTokens([{ content: this.system ?? "" }]))
    }

    /** Compact now, whatever the size. Resolves to true when something was compacted. */
    async compact(signal) {
        const before = this.contextTokens()
        this.emit({ type: "compaction_start", tokens: before })
        const result = await compact({ model: this.model, messages: this.messages, signal, fetchImpl: this.fetchImpl })
        if (!result) {
            this.emit({ type: "compaction_end", compacted: false })
            return false
        }
        this.messages = result.messages
        this.session?.appendCompaction(result.summary, result.keep)
        this.usage = undefined
        this.usageCovers = 0
        this.emit({ type: "compaction_end", compacted: true, before, after: this.contextTokens() })
        return true
    }

    /**
     * Run one user turn to completion. Resolves to `{ aborted, error }`; it never
     * rejects for anything the model or a tool did, since a failed turn is still a
     * turn and the transcript has to stay well-formed for the next one.
     */
    async prompt(text, signal) {
        const started = Date.now()
        let toolCalls = 0
        this.system = this.systemPrompt()
        this.push({ role: "user", content: text })

        let outcome = { aborted: false, error: undefined }
        try {
            for (;;) {
                if (this.contextTokens() > this.model.contextLength - reserveTokens(this.model)) {
                    try {
                        await this.compact(signal)
                    } catch (error) {
                        if (signal?.aborted) throw error
                        this.emit({ type: "error", message: `compaction failed: ${error.message}` })
                    }
                }

                const result = await this.request(signal)
                if (result.aborted || result.error) {
                    outcome = result
                    break
                }
                if (result.toolCalls.length === 0) break

                for (const call of result.toolCalls) {
                    if (signal?.aborted) {
                        this.push({ role: "tool", tool_call_id: call.id, content: CANCELLED })
                        continue
                    }
                    toolCalls++
                    this.push({ role: "tool", tool_call_id: call.id, content: await this.runTool(call, signal) })
                }
                if (signal?.aborted) {
                    outcome = { aborted: true }
                    break
                }
                const queued = this.takeQueued()
                if (queued !== undefined) {
                    this.emit({ type: "user_message", text: queued })
                    this.push({ role: "user", content: queued })
                }
            }
        } catch (error) {
            outcome = signal?.aborted ? { aborted: true } : { aborted: false, error: error.message }
            if (outcome.error) this.emit({ type: "error", message: outcome.error })
        }

        this.emit({
            type: "turn_end",
            aborted: outcome.aborted,
            toolCalls,
            ms: Date.now() - started,
            contextTokens: this.contextTokens(),
            contextLength: this.model.contextLength
        })
        return outcome
    }

    /** One request: stream it, record what came back. */
    async request(signal) {
        this.emit({ type: "request" })
        const messages = [{ role: "system", content: this.system }, ...this.messages]
        let result
        try {
            result = await streamChat({
                model: this.model,
                messages,
                tools: this.tools,
                signal,
                fetchImpl: this.fetchImpl,
                onEvent: (event) => this.emit(event)
            })
        } catch (error) {
            // Keep whatever text made it out, so the transcript matches the screen.
            // Tool calls that were still arriving are dropped: they were never run.
            const partial = error?.partial
            if (partial && (partial.content || partial.reasoning)) {
                this.push({ role: "assistant", content: partial.content, reasoning: partial.reasoning || undefined })
            }
            this.emit({ type: "assistant_end", interrupted: true })
            if (signal?.aborted) return { aborted: true }
            const message = error instanceof ModelError ? error.message : `request failed: ${error.message}`
            this.emit({ type: "error", message })
            return { error: message }
        }

        const message = { role: "assistant", content: result.content }
        if (result.reasoning) message.reasoning = result.reasoning
        if (result.toolCalls.length > 0) {
            message.tool_calls = result.toolCalls.map((call) => ({
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: call.arguments }
            }))
        }
        this.push(message)
        if (result.usage) {
            this.usage = result.usage
            this.usageCovers = this.messages.length
        }
        this.emit({ type: "assistant_end", finishReason: result.finishReason })
        if (result.finishReason === "length" && result.toolCalls.length === 0) {
            this.emit({ type: "notice", message: "the response was cut off at the output token limit" })
        }
        return { toolCalls: result.toolCalls }
    }

    /** Change the tools on offer, from the next request on. */
    setTools(tools) {
        this.tools = tools
        this.toolsByName = new Map(tools.map((tool) => [tool.name, tool]))
    }

    /** Run one tool call and return the text the model gets back. */
    async runTool(call, signal) {
        const tool = this.toolsByName.get(call.name)
        if (!tool) {
            const content = `Error: there is no tool named "${call.name}". The tools are: ${this.tools.map((t) => t.name).join(", ")}.`
            this.emit({ type: "tool_start", name: call.name, summary: "", unknown: true })
            this.emit({ type: "tool_end", name: call.name, ok: false, content })
            return content
        }

        let args
        try {
            args = checkArguments(tool, call.arguments)
        } catch (error) {
            const content =
                error instanceof ArgumentError
                    ? `Error: ${call.name} was called with bad arguments: ${error.message}`
                    : `Error: ${error.message}`
            this.emit({ type: "tool_start", name: call.name, summary: call.arguments.slice(0, 200) })
            this.emit({ type: "tool_end", name: call.name, ok: false, content })
            return content
        }

        this.emit({ type: "tool_start", name: call.name, summary: safeSummary(tool, args), spinner: tool.spinner })
        const ctx = {
            ...this.toolContext,
            cwd: this.cwd,
            policy: this.policy,
            gate: this.gate,
            signal,
            ask: (title, options) => this.ask(title, options, signal)
        }
        try {
            const raw = await tool.execute(args, ctx)
            const result = typeof raw === "string" ? { content: raw } : raw
            this.emit({
                type: "tool_end",
                name: call.name,
                ok: !result.failed,
                content: result.content,
                display: result.display,
                diff: result.diff
            })
            return result.content
        } catch (error) {
            const content = signal?.aborted
                ? "(cancelled by the user while it was running)"
                : error instanceof PolicyDenied
                  ? error.message
                  : `Error: ${error.message}`
            this.emit({ type: "tool_end", name: call.name, ok: false, denied: error instanceof PolicyDenied, content })
            return content
        }
    }
}

function safeSummary(tool, args) {
    try {
        return tool.summarize(args)
    } catch {
        return ""
    }
}
