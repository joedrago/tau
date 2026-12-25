import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"

/*
 * Session transcripts: one JSON object per line, appended as things happen, so a
 * crash or a closed terminal loses nothing that was already on screen.
 *
 *   { type: "session", version, cwd, model, started }   the first line
 *   { type: "message", message }                        one transcript message
 *   { type: "compaction", summary, keep }               the history before the last
 *                                                       `keep` messages was replaced
 *                                                       by `summary`
 *
 * They live under ~/.tau/sessions/<working directory, flattened>/, which is inside
 * tau's own directory and so never writable by the model: a transcript it could edit
 * would be a way to rewrite what it had been told.
 *
 * History is a line, not a tree: there is no branching. `tau -r` and `tau -c` pick a
 * file up again where it stopped, and `/export` renders one as Markdown.
 */

const VERSION = 1

/** The directory a working directory's sessions live in: its path, flattened into one name. */
export function sessionDir(tauDir, cwd) {
    const flat = path
        .resolve(cwd)
        .replace(/^[A-Za-z]:/, (drive) => drive[0])
        .replace(/[^A-Za-z0-9]+/g, "-")
    return path.join(tauDir, "sessions", `-${flat}-`)
}

/** The message that stands in for everything a compaction summarised. */
export function summaryMessage(summary) {
    return {
        role: "user",
        summary: true,
        content: `The conversation before this point was compacted into the following summary:\n\n<summary>\n${summary}\n</summary>`
    }
}

/** The summary text inside a summary message, for the next compaction to build on. */
export function summaryText(message) {
    if (!message?.summary) return undefined
    const match = /<summary>\n([\s\S]*)\n<\/summary>$/.exec(message.content)
    return match ? match[1] : undefined
}

/** Every entry in a session file, in order. */
export function readEntries(file) {
    const entries = []
    for (const line of readFileSync(file, "utf8").split("\n")) {
        if (line.trim() === "") continue
        try {
            entries.push(JSON.parse(line))
        } catch {
            // A line cut short by a crash; the others stand.
        }
    }
    return entries
}

export class Session {
    /**
     * A session writing to `file`. Nothing is created until the first message, so
     * starting tau and quitting leaves nothing behind.
     */
    constructor(file, header) {
        this.file = file
        this.header = header
        this.started = false
    }

    static create(tauDir, cwd, model) {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-")
        const file = path.join(sessionDir(tauDir, cwd), `${stamp}.jsonl`)
        return new Session(file, { type: "session", version: VERSION, cwd, model: model.name, started: new Date().toISOString() })
    }

    /** Pick up an existing file: its messages, rebuilt, and a Session that appends to it. */
    static resume(file) {
        let header
        let messages = []
        for (const entry of readEntries(file)) {
            if (entry.type === "session") header = entry
            else if (entry.type === "message") messages.push(entry.message)
            else if (entry.type === "compaction")
                messages = [summaryMessage(entry.summary), ...messages.slice(-entry.keep || messages.length)]
        }
        const session = new Session(file, header)
        session.started = true
        return { session, messages: answerDanglingToolCalls(messages) }
    }

    write(entry) {
        if (!this.started) {
            mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
            appendFileSync(this.file, `${JSON.stringify(this.header)}\n`, { mode: 0o600 })
            this.started = true
        }
        appendFileSync(this.file, `${JSON.stringify(entry)}\n`)
    }

    appendMessage(message) {
        this.write({ type: "message", message })
    }

    appendCompaction(summary, keep) {
        this.write({ type: "compaction", summary, keep })
    }
}

/**
 * A transcript that stopped between a tool call and its result — tau was killed
 * mid-tool — cannot be sent as it is, since every call needs an answer. Any call
 * left without one gets a result saying so.
 */
export function answerDanglingToolCalls(messages) {
    const out = []
    let pending = []
    const answerPending = () => {
        for (const id of pending) out.push({ role: "tool", tool_call_id: id, content: "(tau stopped before this call finished)" })
        pending = []
    }
    for (const message of messages) {
        if (message.role === "tool") {
            pending = pending.filter((id) => id !== message.tool_call_id)
        } else {
            answerPending()
            if (message.role === "assistant") pending = (message.tool_calls ?? []).map((call) => call.id)
        }
        out.push(message)
    }
    answerPending()
    return out
}

/** This directory's sessions, newest first, with enough to recognise each by. */
export function listSessions(tauDir, cwd) {
    const dir = sessionDir(tauDir, cwd)
    let names
    try {
        names = readdirSync(dir).filter((name) => name.endsWith(".jsonl"))
    } catch {
        return []
    }
    const sessions = []
    for (const name of names) {
        const file = path.join(dir, name)
        try {
            const stats = statSync(file)
            const text = readFileSync(file, "utf8")
            let firstPrompt = ""
            let count = 0
            for (const line of text.split("\n")) {
                if (!line.startsWith('{"type":"message"')) continue
                count++
                if (firstPrompt === "") {
                    try {
                        const { message } = JSON.parse(line)
                        if (message.role === "user" && !message.summary) firstPrompt = String(message.content)
                    } catch {
                        // A damaged line; the rest of the file still counts.
                    }
                }
            }
            sessions.push({ file, modified: stats.mtime, messages: count, firstPrompt })
        } catch {
            // Unreadable; not offered.
        }
    }
    return sessions.sort((a, b) => b.modified - a.modified)
}
