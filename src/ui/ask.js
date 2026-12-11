/*
 * Putting a question to the person at the keyboard: the network approval menu.
 *
 * Under pi this went through pi's select box, whose answer was the same `undefined`
 * for Esc and for running out of time, and tin had to guess which from the clock.
 * Here tin owns the countdown, so it knows: a number is a choice, Esc is "no", the
 * clock running out is "nobody there", and stopping the turn is neither.
 */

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

            term.newline()
            term.write("\x07") // the terminal bell: someone may be in another window
            const [headline, ...detail] = title.split("\n")
            term.line(`${term.style("yellow", "bold")("?")} ${bold(headline)}`)
            for (const line of detail) term.line(dim(line))
            options.forEach((option, i) => term.line(`  ${term.style("cyan")(`${i + 1})`)} ${option}`))

            const deadline = Date.now() + timeoutMs
            const countdown = () => {
                const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
                term.out.write(`\r\x1b[2K  ${dim(`press 1-${options.length}, or Esc to deny · ${left}s`)}`)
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
                term.out.write("\r\x1b[2K")
                term.atLineStart = true
                term.line(dim(`  → ${label}`))
                resolve(answer)
            }
            const timer = setTimeout(() => finish({ kind: "timeout" }, "no answer"), timeoutMs)
            const onSignal = () => finish({ kind: "aborted" }, "cancelled")
            signal?.addEventListener("abort", onSignal, { once: true })

            release = keyboard.modal((data) => {
                if (data === "\x1b") finish({ kind: "dismissed" }, "denied")
                else if (data === "\x03") {
                    finish({ kind: "aborted" }, "cancelled")
                    onAbort?.()
                } else {
                    const index = Number.parseInt(data, 10) - 1
                    if (index >= 0 && index < options.length) finish({ kind: "chose", index }, options[index])
                }
            })
        })
}
