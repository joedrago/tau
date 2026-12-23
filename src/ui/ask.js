import { isEscape } from "./keyboard.js"

/*
 * Putting a question to the person at the keyboard: the network approval menu.
 *
 * tau owns the countdown, so every way a question can end is told apart: a number is
 * a choice, Esc is "no", the clock running out is "nobody there", and stopping the
 * turn is neither.
 *
 * A question can open while the person is in the middle of typing a message, so a
 * number only counts as an answer after a moment without typing. Any other key, and
 * a number that comes too soon, goes on to the message being typed.
 */

const QUIET_MS = 700

/**
 * Make the `ask(title, options, signal)` function the network gate uses, drawing on
 * `term` and reading keys through `keyboard`. `timeoutMs` is how long a question
 * waits before it counts as unanswered.
 */
export function makeAsk({ term, keyboard, timeoutMs, onAbort }) {
    return (title, options, signal) =>
        new Promise((resolve) => {
            if (!term.tty || !keyboard.active) {
                resolve({ kind: "unavailable" })
                return
            }
            if (signal?.aborted) {
                resolve({ kind: "aborted" })
                return
            }
            const bold = term.style("bold")
            const dim = term.style("dim")

            term.out.write("\x07") // the terminal bell: someone may be in another window
            term.gap()
            const [headline, ...detail] = title.split("\n")
            term.line(`${term.style("yellow", "bold")("?")} ${bold(headline)}`)
            for (const line of detail) term.line(dim(line))
            options.forEach((option, i) => term.line(`  ${term.style("cyan")(`${i + 1})`)} ${option}`))

            const opened = Date.now()
            const deadline = Date.now() + timeoutMs
            const countdown = () => {
                const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
                term.ask(`press 1-${options.length}, or Esc to deny · ${left}s`)
            }
            countdown()
            const ticker = setInterval(countdown, 1000)

            let settled = false
            let release = () => {}
            const finish = (answer, label) => {
                if (settled) return
                settled = true
                clearInterval(ticker)
                clearTimeout(timer)
                signal?.removeEventListener("abort", onSignal)
                release()
                term.ask(undefined)
                term.line(dim(`  → ${label}`))
                resolve(answer)
            }
            const timer = setTimeout(() => finish({ kind: "timeout" }, "no answer"), timeoutMs)
            const onSignal = () => finish({ kind: "aborted" }, "cancelled")
            signal?.addEventListener("abort", onSignal, { once: true })

            release = keyboard.modal((data) => {
                const now = Date.now()
                if (data === "\x03") {
                    finish({ kind: "aborted" }, "cancelled")
                    onAbort?.()
                    return true
                }
                // An Esc pressed as the question appeared was meant for the turn.
                if (now - opened < QUIET_MS) return false
                if (isEscape(data)) {
                    finish({ kind: "dismissed" }, "denied")
                    return true
                }
                if (!/^[1-9]$/.test(data) || now - keyboard.lastKeyAt < QUIET_MS) return false
                const index = Number(data) - 1
                if (index >= options.length) return false
                finish({ kind: "chose", index }, options[index])
                return true
            })
        })
}
