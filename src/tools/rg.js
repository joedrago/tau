import { spawn } from "node:child_process"

/*
 * Running ripgrep for grep and find.
 *
 * This is tau running rg, not the model: it is the real rg off PATH, with an argument
 * list tau builds, and the model's pattern and glob only ever land in the value slot
 * of a flag or after `--`, where they cannot become options. --no-config and an
 * environment without RIPGREP_CONFIG_PATH keep a config file from adding `--pre`,
 * which would turn a search into running a program; tau never passes `--pre` itself.
 */

function rgEnv() {
    const env = { ...process.env }
    delete env.RIPGREP_CONFIG_PATH
    return env
}

/**
 * Run rg and hand each line of its stdout to `onLine`, which returns false to stop
 * early (the process is then killed). Resolves to `{ code, stderr }`.
 */
export function runRg(rgPath, args, { cwd, signal, onLine }) {
    return new Promise((resolve, reject) => {
        const child = spawn(rgPath, ["--no-config", ...args], {
            cwd,
            env: rgEnv(),
            stdio: ["ignore", "pipe", "pipe"]
        })
        let stderr = ""
        let carry = ""
        let stopped = false
        const stop = () => {
            stopped = true
            child.kill()
        }
        const onAbort = () => stop()
        signal?.addEventListener("abort", onAbort, { once: true })

        child.stdout.setEncoding("utf8")
        child.stdout.on("data", (chunk) => {
            if (stopped) return
            carry += chunk
            let newline
            while ((newline = carry.indexOf("\n")) !== -1) {
                const line = carry.slice(0, newline)
                carry = carry.slice(newline + 1)
                if (onLine(line) === false) {
                    stop()
                    return
                }
            }
        })
        child.stderr.setEncoding("utf8")
        child.stderr.on("data", (chunk) => {
            if (stderr.length < 4000) stderr += chunk
        })
        child.on("error", (error) => {
            signal?.removeEventListener("abort", onAbort)
            reject(error)
        })
        child.on("close", (code) => {
            signal?.removeEventListener("abort", onAbort)
            if (!stopped && carry !== "") onLine(carry)
            if (signal?.aborted) reject(new Error("Operation aborted"))
            else resolve({ code: stopped ? 0 : code, stderr, stopped })
        })
    })
}
