import { complete } from "./llm.js"
import { summaryMessage, summaryText } from "./session.js"

/*
 * Compaction: when the conversation nears the model's context length, everything
 * but the most recent stretch is replaced with a structured summary the model wrote
 * itself. The prompts are pi's, which have been tuned for exactly this; the
 * mechanics are simpler, since tau's history is a plain list.
 */

const SYSTEM = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI coding assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`

const FORMAT = `## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`

const INITIAL = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

${FORMAT}`

const UPDATE = `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- If something is no longer relevant, you may remove it

Use this EXACT format:

${FORMAT}`

/** Rough token count: four characters to a token, which is close enough to plan by. */
export function estimateTokens(messages) {
    let chars = 0
    for (const message of messages) {
        chars += (message.content ?? "").length
        for (const call of message.tool_calls ?? []) chars += call.function.name.length + call.function.arguments.length
    }
    return Math.ceil(chars / 4)
}

/**
 * How much room to leave free before compacting: the model's answer has to fit too.
 * pi's 16k, or a quarter of a small context, and never less than the answer cap.
 */
export function reserveTokens(model) {
    return Math.max(model.maxTokens ?? 0, Math.min(16_384, Math.floor(model.contextLength / 4)))
}

/** How much recent conversation to keep word for word. */
export function keepTokens(model) {
    return Math.min(20_000, Math.floor(model.contextLength / 4))
}

/**
 * Where to cut: the index of the first message kept. Walks back from the end until
 * about `keep` tokens are behind it, then moves to the nearest place a cut is safe —
 * the start of a user or assistant message, so a tool call is never separated from
 * its result. Returns 0 when there is nothing worth summarising.
 */
export function findCut(messages, keep) {
    let tokens = 0
    let cut = messages.length
    for (let i = messages.length - 1; i >= 0; i--) {
        tokens += estimateTokens([messages[i]])
        if (tokens >= keep) {
            cut = i
            break
        }
        cut = i
    }
    while (cut < messages.length && messages[cut].role === "tool") cut++
    // The summary replaces everything before the cut; a lone earlier summary is not
    // worth summarising again.
    const summarised = messages.slice(0, cut).filter((message) => !message.summary)
    return summarised.length === 0 ? 0 : cut
}

// Tool output is what fills a context, and the summary needs its gist, not all of it.
const TOOL_RESULT_CHARS = 2_000

/** The conversation as plain text for the summariser to read. */
export function serialize(messages) {
    const parts = []
    for (const message of messages) {
        if (message.summary) continue
        if (message.role === "user") parts.push(`[User]: ${message.content}`)
        else if (message.role === "assistant") {
            if (message.content) parts.push(`[Assistant]: ${message.content}`)
            for (const call of message.tool_calls ?? []) {
                parts.push(`[Assistant tool call]: ${call.function.name}(${call.function.arguments})`)
            }
        } else if (message.role === "tool") {
            const text =
                message.content.length > TOOL_RESULT_CHARS
                    ? `${message.content.slice(0, TOOL_RESULT_CHARS)}… [truncated]`
                    : message.content
            parts.push(`[Tool result]: ${text}`)
        }
    }
    return parts.join("\n\n")
}

/**
 * Compact `messages`. Resolves to `{ messages, summary, keep }` with the new history,
 * or to undefined when there was nothing to compact.
 */
export async function compact({ model, messages, signal, fetchImpl, keep = keepTokens(model) }) {
    const cut = findCut(messages, keep)
    if (cut === 0) return undefined

    const previous = messages
        .slice(0, cut)
        .map(summaryText)
        .find((text) => text !== undefined)
    let conversation = serialize(messages.slice(0, cut))

    // The summary request has to fit in the context itself; the oldest part of the
    // conversation is what gives way, since the previous summary already covers it.
    const budget = (model.contextLength - reserveTokens(model)) * 3
    if (conversation.length > budget) conversation = `… [earlier messages omitted]\n\n${conversation.slice(-budget)}`

    let prompt = `<conversation>\n${conversation}\n</conversation>\n\n`
    if (previous) prompt += `<previous-summary>\n${previous}\n</previous-summary>\n\n`
    prompt += previous ? UPDATE : INITIAL

    const summary = (
        await complete({
            model,
            messages: [
                { role: "system", content: SYSTEM },
                { role: "user", content: prompt }
            ],
            signal,
            fetchImpl
        })
    ).trim()
    if (summary === "") throw new Error("the model returned an empty summary; nothing was compacted")

    const kept = messages.slice(cut)
    return { messages: [summaryMessage(summary), ...kept], summary, keep: kept.length }
}
