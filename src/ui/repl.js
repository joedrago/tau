import { spawnSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { exportSession } from "../export.js"
import { describeWriteRoots } from "../policy.js"
import { describeCommands } from "../prompt.js"
import { openInBrowser, writeSetupPage } from "../search.js"
import { Session } from "../session.js"
import { isCommand } from "./keyboard.js"
import { formatTokens } from "./term.js"

/*
 * The interactive loop: read a message, run the turn, show the footer, repeat.
 *
 * Output goes to the terminal's own scrollback rather than a redrawn screen, so
 * scrolling, copying, searching and resizing all just work, and there is no screen
 * to keep in step with anything.
 */

const HELP = [
    ["/tau", "show the policy in force: write roots, commands, network"],
    ["/new", "start a new session"],
    ["/compact", "summarise the conversation so far to free up context"],
    ["/export", "save the conversation as Markdown: /export [path]"],
    ["/think", "show or hide the model's reasoning"],
    ["/search", "web search through your browser: /search enable, disable or setup"],
    ["/edit", "write the next message in $EDITOR"],
    ["/help", "this list"],
    ["/exit", "leave tau (Ctrl-D does too)"]
]

export class Repl {
    constructor({ agent, term, renderer, keyboard, input, policy, model, gate, tauDir, cwd, options, setSearch }) {
        this.agent = agent
        this.term = term
        this.renderer = renderer
        this.keyboard = keyboard
        this.input = input
        this.policy = policy
        this.model = model
        this.gate = gate
        this.tauDir = tauDir
        this.cwd = cwd
        this.options = options
        this.setSearch = setSearch
        this.controller = undefined
    }

    banner({ warnings, resumed }) {
        const t = this.term
        const dim = t.style("dim")
        t.line(
            `${t.style("bold")("tau")} ${dim("·")} ${this.model.name} ${dim(`at ${this.model.endpoint} · ${formatTokens(this.model.contextLength)} context`)}`
        )
        t.line(dim(describeWriteRoots(this.policy)))
        const commands = describeCommands(this.policy).map((line) => line.split(" — ")[0])
        t.line(dim(`tau: commands ${commands.length > 0 ? commands.join(", ") : "(none)"}`))
        for (const warning of warnings) t.line(t.style("yellow")(`tau: ${warning}`))
        if (resumed) t.line(dim(`tau: resumed ${resumed} messages from ${this.agent.session.file}`))
        t.line(dim("Shift-Enter for a new line · Esc stops a turn · /help for commands · Ctrl-D to quit"))
    }

    async run() {
        for (;;) {
            let text = this.keyboard.takeMessages() ?? this.keyboard.queued.shift()
            if (text !== undefined) {
                this.renderer.handle({ type: "user_message", text })
            } else {
                this.term.gap()
                text = await this.input.read({ prefill: this.keyboard.takeDraft() })
                this.term.afterInput()
            }
            if (text === null) break
            if (text.trim() === "") continue

            if (isCommand(text)) {
                if ((await this.command(text.trim())) === "exit") break
                continue
            }
            await this.busy((signal) => this.agent.prompt(text, signal))
        }
        this.goodbye()
    }

    /** Do some work with the live area up and the keyboard watching for Esc. */
    async busy(work) {
        const controller = new AbortController()
        const stop = () => controller.abort(new Error("stopped by the user"))
        const release = () => {
            this.keyboard.stop()
            this.term.stopLive()
        }
        const showDraft = () => this.term.setDraft(this.keyboard.draft, this.keyboard.queued.length)
        this.controller = controller
        showDraft()
        this.term.startLive()
        this.keyboard.start({
            onAbort: stop,
            onQuit: () => {
                stop()
                release()
                this.goodbye()
                process.exit(130)
            },
            onChange: showDraft
        })
        try {
            await work(controller.signal)
        } finally {
            this.controller = undefined
            release()
        }
    }

    /** Handle a slash command. Returns "exit" to leave, or nothing. */
    async command(line) {
        const [name, ...rest] = line.split(/\s+/)
        const t = this.term
        switch (name) {
            case "/exit":
            case "/quit":
                return "exit"
            case "/help":
                for (const [command, what] of HELP) t.line(`  ${t.style("cyan")(command.padEnd(10))} ${what}`)
                return undefined
            case "/tau":
                t.line(this.report())
                return undefined
            case "/new":
                this.agent.reset(Session.create(this.tauDir, this.cwd, this.model))
                t.line(t.style("dim")("tau: new session"))
                return undefined
            case "/export":
                this.exportCommand(line.slice(name.length).trim())
                return undefined
            case "/think":
                this.options.showThinking = !this.options.showThinking
                t.line(t.style("dim")(`tau: reasoning is now ${this.options.showThinking ? "shown" : "hidden"}`))
                return undefined
            case "/search":
                this.searchCommand(rest[0])
                return undefined
            case "/compact": {
                try {
                    await this.busy((signal) => this.agent.compact(signal))
                } catch (error) {
                    t.line(t.style("red")(`✗ compaction failed: ${error.message}`))
                }
                return undefined
            }
            case "/edit": {
                const text = await this.keyboard.lend(() => this.editor())
                if (text === undefined) return undefined
                if (text.trim() === "") {
                    t.line(t.style("dim")("tau: nothing written, nothing sent"))
                    return undefined
                }
                this.keyboard.queued.unshift(text)
                return undefined
            }
            default:
                t.line(t.style("yellow")(`tau: unknown command ${name} — /help lists them`))
                return undefined
        }
    }

    /** /export [path]. The path is the rest of the line, so it may have spaces in it. */
    exportCommand(target) {
        const t = this.term
        const { session } = this.agent
        if (!session?.started) {
            t.line(t.style("dim")("tau: nothing to export yet"))
            return
        }
        try {
            const file = exportSession(session.file, { target, cwd: this.cwd, reasoning: this.options.showThinking })
            t.line(t.style("dim")(`tau: exported to ${file}`))
        } catch (error) {
            t.line(t.style("red")(`✗ could not export: ${error.message}`))
        }
    }

    /** /search, /search enable, /search disable and /search setup. */
    searchCommand(action) {
        const t = this.term
        const dim = t.style("dim")
        const { enabled, port } = this.policy.search
        // Returns whether the config changed, or undefined if it could not be written.
        const save = (on) => {
            try {
                const changed = this.setSearch(on)
                const state = on ? "on" : "off"
                t.line(dim(`tau: search is ${state}${changed ? `, saved in ${this.policy.configPath}` : " (it already was)"}`))
                return changed
            } catch (error) {
                t.line(t.style("red")(`✗ could not update ${this.policy.configPath}: ${error.message}`))
                return undefined
            }
        }
        switch (action) {
            case undefined:
                t.line(
                    dim(
                        enabled
                            ? `tau: search is on, results come back on port ${port}. /search setup shows how to install tau-grab.`
                            : "tau: search is off. /search enable turns it on."
                    )
                )
                return
            case "enable": {
                const changed = save(true)
                if (changed) this.searchSetup()
                else if (changed === false) t.line(dim("tau: /search setup shows how to install tau-grab again."))
                return
            }
            case "disable":
                save(false)
                return
            case "setup":
                this.searchSetup()
                return
            default:
                t.line(t.style("yellow")(`tau: /search ${action}? It takes enable, disable or setup.`))
        }
    }

    /** Write the bookmarklet page, open it, and say what to do with it. */
    searchSetup() {
        const t = this.term
        const dim = t.style("dim")
        let file
        try {
            file = writeSetupPage(this.tauDir, this.policy.search.port)
        } catch (error) {
            t.line(t.style("red")(`✗ could not write the setup page: ${error.message}`))
            return
        }
        openInBrowser(pathToFileURL(file).href)
        t.line("Search needs the tau-grab bookmarklet in your browser, installed once:")
        t.line(`  1. Open ${t.style("cyan")(file)} (tau has just opened it in your browser).`)
        t.line("  2. Drag the tau-grab button onto your bookmarks bar.")
        t.line(dim("When the model searches, a Google tab opens. Look it over and click tau-grab to send the results to tau,"))
        t.line(dim("or ignore the tab (or press Esc here) and the model gets nothing."))
        if (!this.policy.search.enabled) t.line(dim("Search is off at the moment: /search enable turns it on."))
    }

    /** Open $VISUAL or $EDITOR on a scratch file and return what was written there. */
    editor() {
        const editor = process.env.VISUAL || process.env.EDITOR || "vi"
        const dir = mkdtempSync(path.join(os.tmpdir(), "tau-edit-"))
        const file = path.join(dir, "message.md")
        writeFileSync(file, "")
        try {
            const result = spawnSync(editor, [file], { stdio: "inherit", shell: process.platform === "win32" })
            this.term.afterInput()
            if (result.error) {
                this.term.line(this.term.style("red")(`✗ could not start ${editor}: ${result.error.message}`))
                return undefined
            }
            return readFileSync(file, "utf8").replace(/\s+$/, "")
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    }

    /** The /tau report: everything that decides what the model can do. */
    report() {
        const p = this.policy
        const commands = describeCommands(p)
        const lines = [
            `model       ${this.model.name} at ${this.model.endpoint}, ${formatTokens(this.model.contextLength)} context`,
            `config      ${p.configPath}`,
            `workspace   ${p.workspace}`,
            `write roots ${p.writeRoots.join(", ") || "(none)"}`,
            ...(p.extraWriteRoots.length > 0 ? [`  of which ${p.extraWriteRoots.join(", ")} for this session only`] : []),
            `protected   ${p.denySegments.join(", ")} + ${p.denyPaths.join(", ")}`,
            `captures    ${captureState(p.captureDir)}`,
            `commands    ${p.execEnabled ? p.binDir : "(execution disabled)"}`,
            ...(commands.length > 0 ? commands.map((line) => `            ${line}`) : ["            (none linked)"]),
            `environment ${describeChildEnv(p)}`,
            ...describeNetState(p, this.gate),
            `search      ${p.search.enabled ? `on, through your browser; tau-grab sends results to port ${p.search.port}` : "off (/search enable)"}`,
            `session     ${this.agent.session?.file ?? "(none)"}`,
            ...p.warnings.map((warning) => `warning     ${warning}`)
        ]
        return lines.join("\n")
    }

    goodbye() {
        const file = this.agent.session?.started ? this.agent.session.file : undefined
        if (file) this.term.line(this.term.style("dim")(`tau: session saved; continue it with tau -c`))
    }
}

/** The network lines in /tau. */
function describeNetState(policy, gate) {
    if (!policy.net.enabled) return ["network     off (net.enabled is false)"]
    const lines = [
        `network     GET and shallow clone; asks about unlisted hosts, waiting ${Math.round(policy.net.askTimeoutMs / 1000)}s`,
        `            allowed: ${policy.net.allowHosts.join(", ") || "(none)"}`,
        `            denied:  ${policy.net.denyHosts.join(", ") || "(none)"}`
    ]
    const session = gate?.sessionAllowed ?? []
    if (session.length > 0) lines.push(`            this session only: ${session.join(", ")}`)
    const history = gate?.history ?? []
    if (history.length > 0) {
        lines.push(`            ${history.length} request${history.length === 1 ? "" : "s"} this session:`)
        lines.push(...history.map((request) => `              ${request}`))
    }
    return lines
}

/**
 * What an allowed command's environment looks like. Worth a line of its own because
 * it is the one policy here whose default is the permissive one, so "inherited"
 * should be something you saw rather than assumed.
 */
function describeChildEnv(policy) {
    const pinned = Object.keys(policy.exec.env)
    const overrides = pinned.length > 0 ? `, then exec.env pins ${pinned.join(", ")}` : ""
    return policy.exec.inheritEnv
        ? `inherited from tau, PATH and all${overrides}`
        : `built from scratch, PATH is ${policy.binDir}, carrying ${policy.exec.passEnv.join(", ") || "nothing"}${overrides}`
}

/**
 * The capture directory, for /tau. Whether it exists is the useful part: tau never
 * removes a capture file, on the grounds that a path handed out two days ago should
 * still work, so this is also where to look when you want the disk back.
 */
function captureState(dir) {
    try {
        const names = readdirSync(dir)
        return `${dir} (${names.length} file${names.length === 1 ? "" : "s"}; tau never removes them)`
    } catch {
        return `${dir} (nothing captured yet)`
    }
}
