import { edit } from "./edit.js"
import { find } from "./find.js"
import { grep } from "./grep.js"
import { ls } from "./ls.js"
import { clone, fetch } from "./net.js"
import { read } from "./read.js"
import { run } from "./run.js"
import { search } from "./search.js"
import { write } from "./write.js"

/*
 * The whole of what the model can do. There is no registration, no extension point
 * and no way for a tool to arrive from anywhere else: a tool exists because it is in
 * this list, and a name the model invents is answered with an error that lists these.
 */

/**
 * The tools for this session. grep and find need rg, and are left out (with the
 * reason in `missing`) when there is none; fetch and clone are left out when the
 * network is turned off, and search unless it has been turned on.
 */
export function sessionTools({ rgPath, netEnabled, searchEnabled = false }) {
    const tools = [read, ls]
    const missing = []
    if (rgPath) tools.push(grep, find)
    else missing.push("grep and find are unavailable: rg (ripgrep) is not on PATH")
    tools.push(write, edit, run)
    if (netEnabled) tools.push(fetch, clone)
    if (searchEnabled) tools.push(search)
    return { tools, missing }
}
