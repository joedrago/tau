import { buildChildEnv, execCommand, formatOutcome, nextCapturePath, resolveCommand, resolveWorkingDirectory } from "../run.js"

export const run = {
    name: "run",
    snippet: "Run an allowed command (no shell)",
    guidelines: [
        "There is no shell. run takes a bare command name plus an args array; shell syntax such as |, >, && and $(...) is not interpreted and is passed through as literal arguments.",
        "There is no pipe, but capture: true is how output reaches another command: it writes stdout to a file and gives you the path, which you then pass as an argument to the next one. Reach for it when output is large or is the input to a later step, rather than pulling it all back through the conversation."
    ],
    description:
        "Run one of the commands the user has explicitly allowed. The command is executed directly " +
        "with the given argument array — there is no shell, so pipes, redirection, globs, environment " +
        "expansion and command substitution do not work. Pass each argument as its own array element.",
    parameters: {
        type: "object",
        properties: {
            command: {
                type: "string",
                description: "Name of an allowed command, exactly as it is linked in the command directory"
            },
            args: {
                type: "array",
                items: { type: "string" },
                description:
                    "Arguments passed verbatim to the command. No shell is used: globs, pipes, redirection and $(...) are not expanded."
            },
            cwd: { type: "string", description: "Working directory. Must be inside a writable root." },
            capture: {
                type: "boolean",
                description:
                    "Write this command's stdout to a file instead of returning all of it. The result gives you the file's path, size and first lines; pass that path to another command (taujs reads a large file with lines()) to work on the whole thing. Use it when the output is large or is meant as input to the next step. stderr comes back either way."
            }
        },
        required: ["command"]
    },

    summarize(args) {
        return [args.command, ...(args.args ?? [])].join(" ") + (args.capture ? "  (capture)" : "")
    },

    async execute(params, ctx) {
        const args = params.args ?? []
        // PolicyDenied carries a message written for the model; it becomes an error
        // result, so the model sees the rule and can adapt.
        const command = resolveCommand(params.command, ctx.policy)
        const cwd = resolveWorkingDirectory(params.cwd, ctx.policy, ctx.cwd)
        const capturePath = params.capture ? nextCapturePath(ctx.policy, params.command) : undefined

        const outcome = await execCommand(command, args, {
            cwd,
            env: buildChildEnv(ctx.policy),
            policy: ctx.policy,
            signal: ctx.signal,
            capturePath
        })
        const failed = outcome.timedOut || outcome.signal !== null || outcome.exitCode !== 0
        return { content: formatOutcome(params.command, args, outcome), failed }
    }
}
