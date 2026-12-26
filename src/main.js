import os from "node:os"
import path from "node:path"
import readline from "node:readline/promises"
import { Agent } from "./agent.js"
import { buildModel, buildPolicy, defaultTauDir, readConfigFile, saveHostEntry, saveSearchEnabled } from "./config.js"
import { NetGate } from "./net.js"
import { buildSystemPrompt, loadContextFiles } from "./prompt.js"
import { listCommands, resetCaptureSequence } from "./run.js"
import { listSessions, Session } from "./session.js"
import { findOnPath } from "./tools/common.js"
import { sessionTools } from "./tools/index.js"
import { makeAsk } from "./ui/ask.js"
import { Input } from "./ui/input.js"
import { Keyboard } from "./ui/keyboard.js"
import { PrintRenderer, Renderer } from "./ui/render.js"
import { Repl } from "./ui/repl.js"
import { Term } from "./ui/term.js"

export const USAGE = `usage: tau [-r | -c] [DIR...]
       tau -p PROMPT [DIR...]
       tau --setup

  DIR             a directory the model may also write in, for this session only
  -r, --resume    pick one of this directory's sessions to pick up again
  -c, --continue  pick up this directory's most recent session
  -p, --print     run one turn with PROMPT, print the answer, and exit
  --model NAME    use this model name instead of the config's
  --endpoint URL  use this endpoint instead of the config's
  --context N     use this context length instead of the config's
  --setup         make ~/taubin and link the wrappers, inert commands and taujs

The model is the "model" block of ~/.tau/config.json.
`

const EXAMPLE_CONFIG = `{
  "model": {
    "name": "qwen",
    "endpoint": "http://localhost:8080/v1",
    "contextLength": 131072
  }
}`

/** Run tau. Resolves to the process exit code. */
export async function main({ extraWriteRoots = [], resume, continueLast, print, overrides = {} }) {
    const cwd = process.cwd()
    const home = os.homedir()
    const tauDir = defaultTauDir(home)
    const configPath = path.join(tauDir, "config.json")

    const warnings = []
    const file = readConfigFile(configPath, undefined, warnings)
    const { model, problems } = buildModel(file, overrides)
    if (!model) {
        process.stderr.write(
            `tau: no usable model in ${configPath}:\n${problems.map((p) => `  - ${p}`).join("\n")}\n\n` +
                `A minimal config looks like this:\n\n${EXAMPLE_CONFIG}\n\n` +
                `If lui runs your model, run \`lui set harness.tau.enabled true\` and lui will write the model block once the model is Ready.\n`
        )
        return 1
    }

    const policy = buildPolicy({ cwd, home, tauDir, configPath, file, extraWriteRoots })
    warnings.push(...policy.warnings)
    const rgPath = findOnPath("rg")
    // search needs someone at the browser, so a -p run never has it.
    const toolsNow = () =>
        sessionTools({ rgPath, netEnabled: policy.net.enabled, searchEnabled: policy.search.enabled && print === undefined })
    const { tools, missing } = toolsNow()
    warnings.push(...missing)
    resetCaptureSequence()

    let session
    let messages = []
    if (resume || continueLast) {
        const sessions = listSessions(tauDir, cwd)
        if (sessions.length === 0) {
            process.stderr.write(`tau: there are no sessions for ${cwd} to pick up\n`)
            return 1
        }
        const chosen = continueLast ? sessions[0] : await pickSession(sessions)
        if (!chosen) return 0
        ;({ session, messages } = Session.resume(chosen.file))
    } else {
        session = Session.create(tauDir, cwd, model)
    }

    // Context files and the date are fixed for the session, so the system prompt
    // only changes when the linked commands do.
    const contextFiles = loadContextFiles(cwd, tauDir)
    const started = new Date()

    const term = new Term(print === undefined ? process.stdout : process.stderr)
    const options = { showThinking: false }
    const renderer = print === undefined ? new Renderer(term, options) : new PrintRenderer()

    const gate = new NetGate(policy.net, (list, entry) => {
        // "Always allow" or "Always deny". The gate has already applied the answer for
        // this session, so a file that cannot be written costs the permanence and
        // nothing else — worth saying, not worth failing the call over.
        try {
            saveHostEntry(configPath, list, entry, policy.net[list])
            policy.net[list].push(entry)
            renderer.handle({ type: "notice", message: `tau: added ${entry} to net.${list} in ${configPath}` })
        } catch (error) {
            renderer.handle({
                type: "notice",
                message: `tau: could not save ${entry} to net.${list} in ${configPath} (${error.message}); it holds for this session only`
            })
        }
    })

    const agent = new Agent({
        model,
        tools,
        policy,
        cwd,
        gate,
        session,
        systemPrompt: () => buildSystemPrompt({ cwd, policy, tools: agent.tools, contextFiles, now: started }),
        emit: (event) => renderer.handle(event)
    })
    agent.load(messages)
    agent.toolContext = {
        rgPath,
        get commands() {
            return listCommands(policy)
        }
    }

    if (print !== undefined) {
        // Nobody to ask: an unlisted host is simply not reached, and the model is told so.
        const controller = new AbortController()
        process.on("SIGINT", () => controller.abort(new Error("interrupted")))
        for (const warning of warnings) process.stderr.write(`tau: ${warning}\n`)
        const outcome = await agent.prompt(print, controller.signal)
        return outcome.error || outcome.aborted ? 1 : 0
    }

    if (!process.stdin.isTTY || !process.stdout.isTTY) {
        process.stderr.write("tau: the interactive mode needs a terminal; use -p for a single non-interactive turn\n")
        return 2
    }

    const keyboard = new Keyboard()
    const input = new Input({ term, keyboard, historyFile: path.join(tauDir, "history") })
    const setSearch = (enabled) => {
        const changed = saveSearchEnabled(configPath, enabled)
        policy.search.enabled = enabled
        agent.setTools(toolsNow().tools)
        return changed
    }
    const repl = new Repl({ agent, term, renderer, keyboard, input, policy, model, gate, tauDir, cwd, options, setSearch })
    process.once("exit", () => {
        term.stopLive()
        keyboard.close()
    })
    agent.takeQueued = () => keyboard.takeMessages()
    agent.ask = makeAsk({
        term,
        keyboard,
        timeoutMs: policy.net.askTimeoutMs,
        onAbort: () => repl.controller?.abort(new Error("stopped by the user"))
    })

    repl.banner({ warnings, resumed: messages.length > 0 ? messages.length : undefined })
    renderer.replay(messages)
    keyboard.open()
    try {
        await repl.run()
    } finally {
        keyboard.close()
    }
    return 0
}

/** Show this directory's sessions as a numbered list and read a choice. */
async function pickSession(sessions) {
    const shown = sessions.slice(0, 20)
    process.stdout.write("Sessions in this directory, newest first:\n\n")
    shown.forEach((session, i) => {
        const when = session.modified.toLocaleString()
        const first = session.firstPrompt.split("\n")[0].slice(0, 60) || "(no prompt)"
        process.stdout.write(`  ${String(i + 1).padStart(2)})  ${when}  ${String(session.messages).padStart(4)} msgs  ${first}\n`)
    })
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    try {
        const answer = (await rl.question("\nWhich one? (Enter to cancel) ")).trim()
        const index = Number.parseInt(answer, 10) - 1
        return Number.isInteger(index) && index >= 0 && index < shown.length ? shown[index] : undefined
    } finally {
        rl.close()
    }
}
