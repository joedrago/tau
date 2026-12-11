import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { buildPolicy, saveSearchEnabled } from "../src/config.js"
import { bookmarkletJs, createSearcher, formatResults, setupPageHtml } from "../src/search.js"

/** A free port, found by asking the OS for one and letting it go. */
async function freePort() {
    const server = http.createServer()
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address()
    await new Promise((resolve) => server.close(resolve))
    return port
}

/**
 * Plays the browser: records each Google URL tau opens, and `click` sends results
 * for one the way the bookmarklet would.
 */
function fakeBrowser(port) {
    const opened = []
    const waiters = []
    return {
        opened,
        openUrl(url) {
            opened.push(new URL(url))
            waiters.splice(0).forEach((resolve) => resolve())
        },
        /** Resolves once `count` tabs have been opened. */
        async tabs(count) {
            while (opened.length < count) await new Promise((resolve) => waiters.push(resolve))
        },
        async click(tab, payload, { dropId = false } = {}) {
            const id = dropId ? "" : tab.searchParams.get("tau")
            const q = tab.searchParams.get("q")
            const response = await fetch(
                `http://127.0.0.1:${port}/results?id=${encodeURIComponent(id)}&q=${encodeURIComponent(q)}`,
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(payload)
                }
            )
            return response.status
        }
    }
}

const result = (title) => ({ results: [{ title, url: `https://example.com/${title}`, snippet: `about ${title}` }], warnings: [] })

/** Wait up to a second for `check` to come true: the port is let go a moment after the last search. */
async function eventually(check) {
    for (let i = 0; i < 100; i++) {
        if (await check()) return true
        await new Promise((resolve) => setTimeout(resolve, 10))
    }
    return false
}

async function portIsFree(port) {
    const server = http.createServer()
    try {
        await new Promise((resolve, reject) => {
            server.once("error", reject)
            server.listen(port, "127.0.0.1", resolve)
        })
        return true
    } catch {
        return false
    } finally {
        server.close()
    }
}

test("a search opens Google with an id, and the bookmarklet's POST answers it", async () => {
    const port = await freePort()
    const browser = fakeBrowser(port)
    const searcher = createSearcher({ port, openUrl: browser.openUrl })
    const pending = searcher.search("rust async traits")
    await browser.tabs(1)
    const tab = browser.opened[0]
    assert.equal(tab.hostname, "www.google.com")
    assert.equal(tab.searchParams.get("q"), "rust async traits")
    assert.ok(tab.searchParams.get("tau"))
    assert.equal(await browser.click(tab, result("one")), 200)
    assert.deepEqual(await pending, result("one"))
    // Nothing left waiting, so the port is let go.
    assert.ok(await eventually(() => !searcher.holding))
    assert.ok(await eventually(() => portIsFree(port)))
})

test("results whose id was stripped on the way are matched by the query", async () => {
    const port = await freePort()
    const browser = fakeBrowser(port)
    const searcher = createSearcher({ port, openUrl: browser.openUrl })
    const first = searcher.search("first")
    const second = searcher.search("second")
    await browser.tabs(2)
    await browser.click(browser.opened[1], result("2"), { dropId: true })
    await browser.click(browser.opened[0], result("1"), { dropId: true })
    assert.deepEqual(await first, result("1"))
    assert.deepEqual(await second, result("2"))
})

test("a second tau hands its search to the one holding the port, and each gets its own results", async () => {
    const port = await freePort()
    const browser = fakeBrowser(port)
    const a = createSearcher({ port, openUrl: browser.openUrl })
    const b = createSearcher({ port, openUrl: () => assert.fail("only the holder opens tabs") })
    const fromA = a.search("from a")
    await browser.tabs(1)
    const fromB = b.search("from b")
    await browser.tabs(2)
    assert.equal(a.holding, true)
    assert.equal(b.holding, false)
    // Answer A's first: the holder must stay up for B's.
    await browser.click(browser.opened[0], result("a"))
    assert.deepEqual(await fromA, result("a"))
    assert.equal(a.holding, true)
    await browser.click(browser.opened[1], result("b"))
    assert.deepEqual(await fromB, result("b"))
    assert.ok(await eventually(() => !a.holding))
})

test("when the holder goes away mid-search, the other tau takes the port and asks again", async () => {
    const port = await freePort()
    const browser = fakeBrowser(port)
    const a = createSearcher({ port, openUrl: browser.openUrl })
    const b = createSearcher({ port, openUrl: browser.openUrl })
    const fromA = a.search("from a").catch((error) => error)
    await browser.tabs(1)
    const fromB = b.search("from b")
    await browser.tabs(2)
    a.close()
    assert.match((await fromA).message, /closing/)
    await browser.tabs(3)
    assert.equal(b.holding, true)
    await browser.click(browser.opened[2], result("b"))
    assert.deepEqual(await fromB, result("b"))
})

test("nobody clicking is a timeout that says how to install the bookmarklet", async () => {
    const port = await freePort()
    const searcher = createSearcher({ port, openUrl: () => {}, timeoutMs: 50 })
    await assert.rejects(searcher.search("ignored"), /nobody clicked tau-grab.*\/search setup/s)
    assert.ok(await eventually(() => portIsFree(port)))
})

test("a handed-over search that times out says so too", async () => {
    const port = await freePort()
    const browser = fakeBrowser(port)
    const a = createSearcher({ port, openUrl: browser.openUrl, timeoutMs: 300 })
    const b = createSearcher({ port, timeoutMs: 50 })
    const fromA = a.search("from a").catch(() => {})
    await browser.tabs(1)
    await assert.rejects(b.search("from b"), /nobody clicked tau-grab/)
    a.close()
    await fromA
})

test("Esc cancels a search and lets the port go", async () => {
    const port = await freePort()
    const searcher = createSearcher({ port, openUrl: () => {} })
    const controller = new AbortController()
    const pending = searcher.search("cancel me", controller.signal)
    controller.abort(new Error("stopped by the user"))
    await assert.rejects(pending, /stopped by the user/)
    assert.ok(await eventually(() => !searcher.holding))
    assert.ok(await eventually(() => portIsFree(port)))
})

test("a web page cannot start a search: handing over needs tau's header", async () => {
    const port = await freePort()
    const searcher = createSearcher({ port, openUrl: () => {} })
    const pending = searcher.search("held").catch(() => {})
    const response = await fetch(`http://127.0.0.1:${port}/bsearch?q=evil`)
    assert.equal(response.status, 403)
    const preflight = await fetch(`http://127.0.0.1:${port}/bsearch`, { method: "OPTIONS" })
    assert.doesNotMatch(preflight.headers.get("access-control-allow-headers"), /x-tau-search/i)
    searcher.close()
    await pending
})

test("a port held by something else is reported as such", async () => {
    const port = await freePort()
    const other = http.createServer((req, res) => res.end("hello"))
    await new Promise((resolve) => other.listen(port, "127.0.0.1", resolve))
    try {
        const searcher = createSearcher({ port, openUrl: () => {} })
        await assert.rejects(searcher.search("x"), /in use by something other than tau.*search\.port/)
    } finally {
        other.close()
    }
})

test("results are formatted for the model, with tau-grab's warnings passed on", () => {
    const text = formatResults("q", {
        results: [{ title: "Title", url: "https://a.example", snippet: "one\n two" }],
        warnings: ["selectors need updating"]
    })
    assert.equal(
        text,
        'Search results for "q":\n\n1. Title\n   https://a.example\n   one two\n\nNote from tau-grab (pass these on to the user verbatim at the end of your answer):\n- selectors need updating'
    )
    assert.equal(formatResults("q", { results: [] }), 'No results came back for "q".')
})

test("the bookmarklet and setup page carry the port, and the bookmarklet parses", () => {
    const js = bookmarkletJs(12345)
    assert.match(js, /127\.0\.0\.1:12345\/results/)
    assert.match(js, /params\.get\('tau'\)/)
    assert.doesNotThrow(() => new Function(js))
    const html = setupPageHtml(12345)
    const href = html.match(/class="grab" href="([^"]+)"/)[1].replace(/&quot;/g, '"')
    assert.ok(href.startsWith("javascript:"))
    assert.equal(decodeURIComponent(href.slice("javascript:".length)), js)
})

test("search is off unless the config turns it on, and /search enable saves it without disturbing the rest", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tau-search-config-"))
    const configPath = path.join(dir, "config.json")
    const policy = (file) => buildPolicy({ cwd: dir, home: dir, tauDir: dir, configPath, file }).search
    assert.deepEqual(policy({}), { enabled: false, port: 27183 })
    assert.deepEqual(policy({ search: { enabled: true, port: 3000 } }), { enabled: true, port: 3000 })
    assert.equal(policy({ search: { port: "x" } }).port, 27183)

    writeFileSync(configPath, '{\n    "model": { "name": "m" },\n    "search": { "port": 4000 }\n}\n')
    assert.equal(saveSearchEnabled(configPath, true), true)
    const saved = readFileSync(configPath, "utf8")
    assert.deepEqual(JSON.parse(saved), { model: { name: "m" }, search: { port: 4000, enabled: true } })
    assert.match(saved, /^ {4}"model"/m)
    // Asking again changes nothing, down to the bytes.
    assert.equal(saveSearchEnabled(configPath, true), false)
    assert.equal(readFileSync(configPath, "utf8"), saved)
    assert.equal(saveSearchEnabled(configPath, false), true)
    assert.equal(JSON.parse(readFileSync(configPath, "utf8")).search.enabled, false)
})
