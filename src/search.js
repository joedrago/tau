import { spawn } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import http from "node:http"
import path from "node:path"

/*
 * Web search through the user's own browser.
 *
 * tau opens a Google search in a browser tab, the user clicks the tau-grab
 * bookmarklet on it, and the bookmarklet POSTs the results it can see back to tau on
 * a fixed local port. Nothing searches on the model's behalf without a person
 * looking at the page and choosing to hand it over, and no API key is involved.
 *
 * The port is fixed because the bookmarklet has it baked in, and that is the one
 * thing two open tau sessions cannot share. So there is no daemon: whichever tau has a search
 * waiting holds the port, and gives it up when it has nothing left waiting. A tau
 * that finds the port taken hands its search to the holder as an ordinary request,
 * and the holder treats it like one of its own; the search id carried through the
 * Google URL is what routes each result back to the search that asked for it. If the
 * holder goes away mid-search, the other tau's request fails, and it takes the port
 * itself and asks again.
 */

export const DEFAULT_SEARCH_PORT = 27183
export const SEARCH_TIMEOUT_MS = 120_000

const MAX_BODY_BYTES = 4 * 1024 ** 2

// The header a tau sends with a handed-over search, and the one the holder answers
// with so the sender knows it reached a tau. A browser will not put a custom header
// on a request to another origin unless the server agrees to it in a preflight, and
// this one never does, so a web page cannot use the port to open search tabs.
const TAU_HEADER = "x-tau-search"

// What the bookmarklet needs to POST from a Google page to this port. The private
// network line is for browsers that ask before a public page reaches localhost.
const CORS = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "Content-Type",
    "access-control-allow-private-network": "true"
}

let sequence = 0
function nextId() {
    sequence += 1
    return `${process.pid.toString(36)}-${Date.now().toString(36)}-${sequence.toString(36)}`
}

/** Open `url` in the user's browser. */
export function openInBrowser(url) {
    const options = { stdio: "ignore", detached: true }
    const child =
        process.platform === "darwin"
            ? spawn("open", [url], options)
            : process.platform === "win32"
              ? // Not cmd's start: cmd would read the & in a query string as a command separator.
                spawn("rundll32", ["url.dll,FileProtocolHandler", url], options)
              : spawn("xdg-open", [url], options)
    child.on("error", () => {})
    child.unref()
}

export function googleUrl(query, id) {
    return `https://www.google.com/search?q=${encodeURIComponent(query)}&tau=${encodeURIComponent(id)}`
}

class SearchError extends Error {}

function timeoutError(timeoutMs) {
    return new SearchError(
        `nobody clicked tau-grab within ${Math.round(timeoutMs / 1000)}s. If the bookmarklet is not installed yet, ` +
            "the user can run /search setup to install it."
    )
}

/**
 * The port, held by this tau while it has searches waiting: its own, and any that
 * other tau sessions handed over.
 */
class Holder {
    constructor({ port, openUrl, timeoutMs, onEmpty }) {
        this.port = port
        this.openUrl = openUrl
        this.timeoutMs = timeoutMs
        this.onEmpty = onEmpty
        this.pending = new Map()
        this.server = http.createServer((req, res) => this.handle(req, res))
    }

    /** Listen on the port. Resolves false if something else already is. */
    listen() {
        return new Promise((resolve, reject) => {
            const failed = (error) => (error.code === "EADDRINUSE" ? resolve(false) : reject(error))
            this.server.once("error", failed)
            this.server.listen(this.port, "127.0.0.1", () => {
                this.server.off("error", failed)
                resolve(true)
            })
        })
    }

    /** Open the search tab and wait for the bookmarklet to send back what it found. */
    search(query, signal) {
        return new Promise((resolve, reject) => {
            const id = nextId()
            const settle = (error, payload) => {
                if (!this.pending.has(id)) return
                this.pending.delete(id)
                clearTimeout(timer)
                signal?.removeEventListener("abort", aborted)
                if (error) reject(error)
                else resolve(payload)
                if (this.pending.size === 0) this.onEmpty(this)
            }
            const aborted = () => settle(signal.reason ?? new Error("aborted"))
            const timer = setTimeout(() => settle(timeoutError(this.timeoutMs)), this.timeoutMs)
            this.pending.set(id, { query, settle })
            signal?.addEventListener("abort", aborted, { once: true })
            if (signal?.aborted) return aborted()
            try {
                this.openUrl(googleUrl(query, id))
            } catch (error) {
                settle(new SearchError(`could not open the browser: ${error.message}`))
            }
        })
    }

    handle(req, res) {
        const url = new URL(req.url, "http://127.0.0.1")
        const reply = (status, body, headers = {}) => {
            res.writeHead(status, { ...CORS, "content-type": "text/plain; charset=utf-8", [TAU_HEADER]: "1", ...headers })
            res.end(body)
        }
        if (req.method === "OPTIONS") return reply(204, "")
        if (url.pathname === "/results" && req.method === "POST") return this.receive(req, url, reply)
        if (url.pathname === "/bsearch" && req.method === "GET") {
            if (req.headers[TAU_HEADER] !== "1") return reply(403, "searches are handed over by tau only")
            return this.handOver(req, res, url, reply)
        }
        reply(404, "tau search: nothing here")
    }

    /** Another tau's search, run as one of ours. Its connection closing cancels it. */
    handOver(req, res, url, reply) {
        const query = (url.searchParams.get("q") ?? "").trim()
        if (!query) return reply(400, "missing q")
        const controller = new AbortController()
        res.on("close", () => controller.abort(new Error("the tau that asked has gone")))
        this.search(query, controller.signal).then(
            (payload) => reply(200, JSON.stringify(payload), { "content-type": "application/json" }),
            (error) => {
                if (!res.writableEnded && !controller.signal.aborted) reply(504, error.message)
            }
        )
    }

    /**
     * The bookmarklet's POST. The id is the reliable way to find the search, but it
     * travels as a parameter on a Google URL, which a consent redirect or an extension
     * can strip; `q` is Google's own and survives, so it is the fallback, and with only
     * one search waiting there is nothing else it could be for.
     */
    receive(req, url, reply) {
        const id = url.searchParams.get("id")
        const q = (url.searchParams.get("q") ?? "").trim()
        let entry = id ? this.pending.get(id) : undefined
        if (!entry && q) entry = [...this.pending.values()].find((candidate) => candidate.query === q)
        if (!entry && this.pending.size === 1) entry = [...this.pending.values()][0]
        if (!entry) return reply(404, "no search is waiting for these results (it timed out or was cancelled)")

        let body = ""
        let size = 0
        req.setEncoding("utf8")
        req.on("data", (chunk) => {
            size += Buffer.byteLength(chunk)
            if (size > MAX_BODY_BYTES) req.destroy()
            else body += chunk
        })
        req.on("end", () => {
            let payload
            try {
                payload = JSON.parse(body)
            } catch {
                payload = { results: [], warnings: ["tau: the bookmarklet sent something that is not JSON"] }
            }
            reply(200, "ok")
            entry.settle(undefined, payload)
        })
    }

    /**
     * Stop listening. Searches still waiting fail, which sends handed-over ones
     * elsewhere. `abrupt` also cuts open connections, as a tau exiting would; without
     * it, a reply still being written finishes first.
     */
    close(abrupt = false) {
        for (const entry of this.pending.values()) entry.settle(new SearchError("tau is closing"))
        this.server.close()
        if (abrupt) this.server.closeAllConnections()
        else this.server.closeIdleConnections()
    }
}

/** Hand a search to whichever tau holds the port. */
async function handOff({ port, query, signal, timeoutMs }) {
    // The holder enforces its own timeout; this one only covers a holder that hangs.
    const guard = AbortSignal.timeout(timeoutMs + 15_000)
    const combined = signal ? AbortSignal.any([signal, guard]) : guard
    let response
    try {
        response = await fetch(`http://127.0.0.1:${port}/bsearch?q=${encodeURIComponent(query)}`, {
            headers: { [TAU_HEADER]: "1" },
            signal: combined
        })
    } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error
        if (guard.aborted) throw timeoutError(timeoutMs)
        return { gone: true }
    }
    let body
    try {
        body = await response.text()
    } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error
        return { gone: true }
    }
    if (response.headers.get(TAU_HEADER) !== "1") {
        throw new SearchError(`port ${port} is in use by something other than tau; set search.port in the config to a free one`)
    }
    if (response.status === 200) return { payload: JSON.parse(body) }
    throw new SearchError(body || `the tau holding the search port answered ${response.status}`)
}

/**
 * A searcher for one port. A tau process has one; tests make two to play two sessions.
 * `openUrl` opens the Google tab, and is a parameter so tests can play the browser.
 */
export function createSearcher({ port = DEFAULT_SEARCH_PORT, openUrl = openInBrowser, timeoutMs = SEARCH_TIMEOUT_MS } = {}) {
    let holder

    const release = (which, abrupt = false) => {
        if (holder !== which) return
        holder = undefined
        which.close(abrupt)
    }

    // Let go of the port when nothing is waiting, a tick later: that lets the reply
    // that answered the last search go out first, and a search that starts in the
    // meantime keeps the port instead.
    const idle = (which) =>
        setImmediate(() => {
            if (which.pending.size === 0) release(which)
        })

    return {
        /** Search for `query`. Resolves to `{ results, warnings }` from the bookmarklet. */
        async search(query, signal) {
            for (let attempt = 0; attempt < 5; attempt++) {
                if (!holder) {
                    const candidate = new Holder({ port, openUrl, timeoutMs, onEmpty: idle })
                    if (await candidate.listen()) holder = candidate
                }
                if (holder) return holder.search(query, signal)
                const outcome = await handOff({ port, query, signal, timeoutMs })
                if (!outcome.gone) return outcome.payload
                // The holder went away between our try and theirs: try for the port again.
                await new Promise((resolve) => setTimeout(resolve, 50 + attempt * 100))
            }
            throw new SearchError(`could neither take port ${port} nor reach the tau holding it`)
        },

        /** Whether this tau holds the port right now. */
        get holding() {
            return holder !== undefined
        },

        /** Let go of the port at once, failing anything still waiting, as exiting would. */
        close() {
            if (holder) release(holder, true)
        }
    }
}

/** The bookmarklet's results as text for the model. */
export function formatResults(query, payload) {
    const results = Array.isArray(payload?.results) ? payload.results : []
    const warnings = Array.isArray(payload?.warnings) ? payload.warnings.filter((w) => typeof w === "string") : []
    const lines = []
    if (results.length === 0) {
        lines.push(`No results came back for "${query}".`)
    } else {
        lines.push(`Search results for "${query}":`, "")
        results.slice(0, 20).forEach((result, i) => {
            lines.push(`${i + 1}. ${String(result?.title ?? "").trim() || "(untitled)"}`)
            lines.push(`   ${String(result?.url ?? "")}`)
            const snippet = String(result?.snippet ?? "")
                .replace(/\s+/g, " ")
                .trim()
            if (snippet) lines.push(`   ${snippet.slice(0, 500)}`)
            lines.push("")
        })
    }
    if (warnings.length > 0) {
        lines.push(
            "Note from tau-grab (pass these on to the user verbatim at the end of your answer):",
            ...warnings.map((w) => `- ${w}`)
        )
    }
    return lines.join("\n").trimEnd()
}

/** The bookmarklet. It runs on a Google results page, so it is plain old browser JS. */
export function bookmarkletJs(port) {
    return `(function(){
try {
var params = new URL(location.href).searchParams;
var id = params.get('tau') || '';
var q = params.get('q') || '';
var results = [];
var warnings = [];
var seen = {};
var SNIPPET = 'div.VwiC3b, span.aCOpRe, div[data-sncf]';
function add(h3, a, container) {
if (!h3 || !a) return;
var url = a.href;
if (!url || seen[url]) return;
seen[url] = 1;
var scope = container || a.parentElement || document;
var snip = scope.querySelector(SNIPPET);
results.push({ title: (h3.innerText || '').trim(), url: url, snippet: snip && !snip.contains(h3) ? (snip.innerText || '').trim() : '' });
}
document.querySelectorAll('div.g, div.tF2Cxc, div.MjjYud').forEach(function(node) {
add(node.querySelector('h3'), node.querySelector('a[href^="http"]'), node);
});
var fast = results.length;
if (fast < 3) {
document.querySelectorAll('h3').forEach(function(h3) {
var a = h3.closest('a[href^="http"]');
if (!a) return;
var container = null;
var n = a.parentElement;
for (var i = 0; i < 5 && n; i++) {
if (n.querySelector(SNIPPET)) { container = n; break; }
n = n.parentElement;
}
add(h3, a, container);
});
var added = results.length - fast;
if (fast === 0 && added > 0) warnings.push('tau-grab: Google\\'s result selectors (div.g, div.tF2Cxc, div.MjjYud) matched nothing and the structural fallback found ' + added + ' results; the selectors in tau\\'s src/search.js probably need updating.');
else if (added > 0) warnings.push('tau-grab: the result selectors matched only ' + fast + ' of ' + results.length + ' results; the structural fallback found the rest.');
}
if (results.length === 0) { alert('tau-grab: no results found on this page. Is it a Google results page?'); return; }
var payload = { results: results, warnings: warnings };
fetch('http://127.0.0.1:${port}/results?id=' + encodeURIComponent(id) + '&q=' + encodeURIComponent(q), {
method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
}).then(function(r) {
if (r.ok) { document.title = '\\u2713 tau-grab: ' + results.length + ' results sent'; try { window.close(); } catch (e) {} }
else { r.text().then(function(t) { alert('tau-grab: tau answered ' + r.status + ': ' + t); }); }
}).catch(function(err) {
alert('tau-grab: could not reach tau on port ${port} (' + err + '). Is a tau waiting on a search?');
});
} catch (e) { alert('tau-grab error: ' + e); }
})();`
}

/**
 * Write the setup page into tau's directory and return its path. It lives there
 * because the bookmarklet is code the user installs into their browser, and tau's
 * directory is somewhere the model can never write.
 */
export function writeSetupPage(tauDir, port) {
    const file = path.join(tauDir, "search-setup.html")
    mkdirSync(tauDir, { recursive: true })
    writeFileSync(file, setupPageHtml(port))
    return file
}

/** The page that installs the bookmarklet: a button to drag to the bookmarks bar. */
export function setupPageHtml(port) {
    const href = `javascript:${encodeURIComponent(bookmarkletJs(port))}`.replace(/"/g, "&quot;")
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>tau — install tau-grab</title>
<style>
  body { font-family: -apple-system, system-ui, sans-serif; max-width: 640px; margin: 2em auto; padding: 0 1em; color: #222; line-height: 1.5; }
  h1 { font-size: 1.4em; }
  .grab { display: inline-block; padding: 0.6em 1em; background: #2563eb; color: white !important; text-decoration: none; border-radius: 6px; font-weight: 600; margin: 1em 0; }
  code { background: #f3f4f6; padding: 0.1em 0.3em; border-radius: 3px; font-size: 0.9em; }
  li { margin-bottom: 0.5em; }
</style>
</head>
<body>
<h1>Install <code>tau-grab</code></h1>
<p>Drag this button onto your <strong>bookmarks bar</strong>:</p>
<p><a class="grab" href="${href}">tau-grab</a></p>
<h2>How it works</h2>
<ol>
  <li>When the model searches, tau opens a Google search in a tab here.</li>
  <li>Look at the results, and if you are happy to share them, click <code>tau-grab</code>.</li>
  <li>The bookmarklet sends the titles, links and snippets on the page to tau at <code>http://127.0.0.1:${port}/results</code>, and the tab closes.</li>
  <li>The model carries on with the results. Ignore the tab, or press Esc in tau, and it gets nothing.</li>
</ol>
<p>If the bookmarks bar is hidden: in Chrome, Brave or Edge press <code>Cmd/Ctrl+Shift+B</code>; in Firefox right-click the toolbar and choose <em>Bookmarks Toolbar → Always Show</em>.</p>
<p>The first time you click it, your browser may ask whether google.com may connect to apps on this device. That is tau-grab reaching tau; allow it.</p>
</body>
</html>
`
}
