import { readFileSync } from "node:fs"
import path from "node:path"
import { describeTinjs } from "./policy.js"
import { describeCommand, listCommands } from "./run.js"

/*
 * The system prompt: a short preamble, the tools and how to use them, the rules tin
 * works under, the project's own instructions, and where and when this is.
 */

const CONTEXT_FILES = ["AGENTS.md", "CLAUDE.md"]

/**
 * Instruction files to put in the prompt: ~/.tin/AGENTS.md first, then the first of
 * AGENTS.md or CLAUDE.md in each directory from the filesystem root down to the
 * working directory, so the nearest file is read last and wins on conflicts.
 *
 * These are read every session from places the model may be able to write, which is
 * the same arrangement pi had: a file the model writes into the workspace today is
 * in its prompt tomorrow. That is a reason to read a diff that touches AGENTS.md, not
 * something tin can decide for you.
 */
export function loadContextFiles(cwd, tinDir) {
    const files = []
    const seen = new Set()
    const tryRead = (file) => {
        try {
            const content = readFileSync(file, "utf8")
            if (!seen.has(file) && content.trim() !== "") {
                seen.add(file)
                files.push({ path: file, content })
            }
            return true
        } catch {
            return false
        }
    }

    tryRead(path.join(tinDir, "AGENTS.md"))

    const dirs = []
    for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
        dirs.unshift(dir)
        if (path.dirname(dir) === dir) break
    }
    for (const dir of dirs) {
        for (const name of CONTEXT_FILES) {
            if (tryRead(path.join(dir, name))) break
        }
    }
    return files
}

/** The commands the model may run, each with its own description when it gives one. */
export function describeCommands(policy) {
    return listCommands(policy).map((name) => {
        const description = describeCommand(policy, name)
        return description ? `${name} — ${description}` : name
    })
}

function describeNet(policy) {
    if (!policy.net.enabled) return ["- There is no network access."]
    return [
        `- fetch GETs one URL into a file and returns its path; clone makes a shallow, anonymous clone of a git repository and returns its path. Both write only under tin's own temporary directory, never the workspace.`,
        `  - Reached without asking: ${policy.net.allowHosts.join(", ") || "(no hosts)"}. Any other host, and any URL that looks like it is carrying data, waits for the user to approve it.`,
        `  - A denial that says nobody answered is not a refusal: the user is away. Do not retry it; finish what you can without it and mention that it is waiting on their approval.`
    ]
}

/** The `# tin` block: the rules, stated where the model will read them. */
export function describeRules(policy) {
    const commands = listCommands(policy)
    const described = describeCommands(policy)
    return [
        "# tin",
        "",
        "This session runs under tin, a restricted capability set:",
        "",
        "- Reading is unrestricted: read, ls, grep and find work anywhere on this machine.",
        `- Writing is limited to ${policy.writeRoots.join(", ") || "nowhere"}. Paths are resolved through symlinks before the check, and ${policy.denySegments.join(", ")} are protected.`,
        "- There is no shell.",
        described.length > 0
            ? `- run executes exactly these commands, with an argument array and no shell:\n${described.map((line) => `  - ${line}`).join("\n")}`
            : "- run has no commands available, so nothing can be executed this session.",
        ...describeTinjs(commands),
        ...describeNet(policy),
        "",
        "Denials come back as tool errors explaining the rule. They are policy, not transient failures: do not retry the same call, and do not try to work around the restriction. If a task needs something outside these limits, say so and stop."
    ].join("\n")
}

/**
 * Build the whole system prompt. `now` is passed in so the prompt can be the same
 * from one request to the next — a prompt that changed every turn would throw away
 * the server's prompt cache every turn.
 */
export function buildSystemPrompt({ cwd, policy, tools, contextFiles = [], now = new Date() }) {
    const sections = []
    sections.push(
        "You are a coding assistant running in tin, a small coding agent harness. Help the user by reading files, running the commands they have allowed, and editing code."
    )

    sections.push(["Available tools:", ...tools.map((tool) => `- ${tool.name}: ${tool.snippet}`)].join("\n"))

    const guidelines = []
    for (const tool of tools) guidelines.push(...tool.guidelines)
    guidelines.push("Be concise in your responses.", "Show file paths clearly when working with files.")
    sections.push(["Guidelines:", ...[...new Set(guidelines)].map((line) => `- ${line}`)].join("\n"))

    sections.push(describeRules(policy))

    if (contextFiles.length > 0) {
        sections.push(
            [
                "# Project instructions",
                "",
                ...contextFiles.map(
                    ({ path: file, content }) => `<instructions path="${file}">\n${content.trim()}\n</instructions>`
                )
            ].join("\n\n")
        )
    }

    const date = now.toISOString().slice(0, 10)
    sections.push(`Current date: ${date}\nCurrent working directory: ${cwd.replace(/\\/g, "/")}`)
    return sections.join("\n\n")
}
