import { formatFetch, runClone, runFetch } from "../net.js"

export const fetch = {
    name: "fetch",
    snippet: "GET one URL into a file and return its path",
    guidelines: [
        "fetch returns a path rather than the content: read it with read, or pass it to a command. Prefer raw URLs (raw.githubusercontent.com rather than a github.com/blob page) so the file is the document and not the page around it."
    ],
    description:
        "Download one URL with a plain GET — no cookies, no credentials, no custom headers — to a file tin " +
        "chooses outside the workspace, and return its path. Hosts not on the user's allowed list, and URLs " +
        "that look like they carry data, wait for the user to approve them.",
    parameters: {
        type: "object",
        properties: {
            url: { type: "string", description: "The http or https URL to GET." }
        },
        required: ["url"]
    },

    summarize(args) {
        return args.url
    },

    async execute(args, ctx) {
        const result = await runFetch(ctx.gate, ctx.policy, args.url, ctx.ask, ctx.signal)
        return formatFetch(result)
    }
}

export const clone = {
    name: "clone",
    snippet: "Shallow-clone a git repository and return its path",
    guidelines: [
        "clone returns the path of a read-only reference copy: read, ls, grep and find work in it, and so does git if it is an allowed command, as `git -C <path> log` (it is a depth-1 clone, so there is one commit). It is not writable and is not a place to build or run anything."
    ],
    description:
        "Make a shallow (depth 1) clone of a git repository over http or https into a directory tin chooses " +
        "outside the workspace, and return its path. Anonymous: none of the user's git credentials or " +
        "configuration are used. Hosts not on the user's allowed list wait for the user to approve them.",
    parameters: {
        type: "object",
        properties: {
            url: { type: "string", description: "The http or https URL of a git repository." },
            branch: { type: "string", description: "Branch or tag to check out. The remote's default branch if omitted." }
        },
        required: ["url"]
    },

    summarize(args) {
        return `${args.url}${args.branch ? ` (${args.branch})` : ""}`
    },

    async execute(args, ctx) {
        return runClone(ctx.gate, ctx.policy, args.url, args.branch, ctx.ask, ctx.signal)
    }
}
