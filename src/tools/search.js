import { createSearcher, formatResults } from "../search.js"

// One searcher per port for the life of the process, so this tau holds the port at
// most once however many searches it makes.
const searchers = new Map()

function searcherFor(port) {
    if (!searchers.has(port)) searchers.set(port, createSearcher({ port }))
    return searchers.get(port)
}

export const search = {
    name: "search",
    snippet: "Search the web through the user's browser",
    guidelines: [
        "search opens a Google search in the user's browser and waits, for up to two minutes, for them to click the tau-grab bookmarklet that sends the results back. It needs a person each time, so search one query at a time, choose the best query first rather than trying small variations, and do not search for what you already know.",
        "search gives titles, links and snippets. To read a page, fetch its URL. Answer in prose with markdown links rather than pasting the results back."
    ],
    description:
        "Search the web. Opens a Google search for the query in the user's browser; the user clicks the tau-grab " +
        "bookmarklet on it, and the results (title, URL, snippet) come back. Use it for anything recent, for " +
        "versions and releases, for canonical documentation URLs, or to check a claim. If nobody clicks within two " +
        "minutes the search fails: tell the user, and do not retry until they say they are ready.",
    parameters: {
        type: "object",
        properties: {
            query: { type: "string", description: "What to search for, as you would type it into Google." }
        },
        required: ["query"]
    },
    spinner: "waiting for tau-grab: click it on the Google tab in your browser (Esc cancels)",

    summarize(args) {
        return args.query
    },

    async execute(args, ctx) {
        const query = args.query.trim()
        if (!query) return { content: "Error: the query is empty.", failed: true }
        const payload = await searcherFor(ctx.policy.search.port).search(query, ctx.signal)
        const count = Array.isArray(payload?.results) ? payload.results.length : 0
        return { content: formatResults(query, payload), display: `${count} result${count === 1 ? "" : "s"}` }
    }
}
