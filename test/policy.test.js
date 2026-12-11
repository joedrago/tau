import assert from "node:assert/strict"
import path from "node:path"
import { test } from "node:test"
import { canonicalize, expandTilde, isInside } from "../src/paths.js"
import { buildPolicy } from "../src/config.js"
import { checkWritePath, describeTaujs, describeWriteRoots } from "../src/policy.js"
import { fixture } from "./helpers.js"

function writable(target, fx = fixture()) {
    return checkWritePath(target, fx.policy, fx.workspace)
}

test("expandTilde only expands the current user's home", () => {
    assert.equal(expandTilde("~/x", "/home/joe"), "/home/joe/x")
    assert.equal(expandTilde("~", "/home/joe"), "/home/joe")
    assert.equal(expandTilde("~root/x", "/home/joe"), "~root/x")
    assert.equal(expandTilde("/abs", "/home/joe"), "/abs")
})

test("canonicalize resolves symlinked ancestors of paths that do not exist yet", () => {
    const fx = fixture()
    const through = canonicalize("escape/new-file.txt", fx.workspace)
    assert.equal(through, path.join(fx.outside, "new-file.txt"))
})

test("canonicalize strips a leading @ and resolves .. against cwd", () => {
    const fx = fixture()
    assert.equal(canonicalize("@notes.md", fx.workspace), path.join(fx.workspace, "notes.md"))
    assert.equal(canonicalize("../outside", fx.workspace), path.join(fx.home, "outside"))
})

test("isInside treats a root as containing itself but not its siblings", () => {
    assert.ok(isInside("/a/b", "/a/b"))
    assert.ok(isInside("/a/b", "/a/b/c"))
    assert.ok(!isInside("/a/b", "/a/bc"))
    assert.ok(!isInside("/a/b", "/a"))
})

test("writes inside the workspace are allowed", () => {
    const fx = fixture()
    for (const target of ["notes.md", "./src/deep/new.js", `${fx.workspace}/abs.txt`]) {
        assert.equal(writable(target, fx).allow, true, target)
    }
})

test("writes outside the workspace are denied", () => {
    const fx = fixture()
    for (const target of ["/etc/passwd", "../outside/x", `${fx.home}/.bashrc`]) {
        assert.equal(writable(target, fx).allow, false, target)
    }
})

test("a symlink out of the workspace is not a way out", () => {
    const fx = fixture()
    const decision = writable("escape/secret.txt", fx)
    assert.equal(decision.allow, false)
    assert.match(decision.allow === false ? decision.reason : "", /outside the writable roots/)
})

test("protected segments are denied at any depth", () => {
    const fx = fixture()
    for (const target of [".git/config", "sub/.git/hooks/pre-commit", ".pi/extensions/evil.js"]) {
        const decision = writable(target, fx)
        assert.equal(decision.allow, false, target)
        assert.match(decision.allow === false ? decision.reason : "", /protected/)
    }
})

test("tau's own directory, config and command directory are never writable", () => {
    const fx = fixture({ writeRoots: ["~"] })
    const sessions = path.join(fx.tauDir, "sessions", "x", "1.jsonl")
    for (const target of [fx.policy.configPath, sessions, path.join(fx.tauDir, "history"), path.join(fx.binDir, "sh")]) {
        const decision = checkWritePath(target, fx.policy, fx.workspace)
        assert.equal(decision.allow, false, target)
        assert.match(decision.allow === false ? decision.reason : "", /never writable/)
    }
})

test("tau's own source is writable when it is where you are working", () => {
    // tau used to protect its own directory unconditionally. It no longer does, and
    // does not need to: the write roots already answer the question, and a session
    // pointed at this repository is one that means to edit it.
    const fx = fixture()
    assert.deepEqual(fx.policy.denyPaths, [fx.tauDir, fx.policy.configPath, fx.binDir, fx.policy.captureDir])
    assert.equal(checkWritePath(path.join(fx.workspace, "src", "policy.js"), fx.policy, fx.workspace).allow, true)
})

test("a directory that is not a write root needs no special case to stay unwritable", () => {
    const fx = fixture()
    const decision = checkWritePath(path.join(fx.outside, "src", "policy.js"), fx.policy, fx.workspace)
    assert.equal(decision.allow, false)
    assert.match(decision.allow === false ? decision.reason : "", /outside the writable roots/)
})

test("an empty path is denied rather than resolving to cwd", () => {
    const fx = fixture()
    assert.equal(writable(undefined, fx).allow, false)
    assert.equal(writable("   ", fx).allow, false)
})

test("the session banner marks the roots that are only there for this session", () => {
    const fx = fixture()
    const policy = buildPolicy({
        cwd: fx.workspace,
        home: fx.home,
        tauDir: fx.tauDir,
        configPath: fx.policy.configPath,
        extraWriteRoots: [fx.outside]
    })
    const banner = describeWriteRoots(policy)
    assert.match(banner, new RegExp(`${fx.workspace}\\s*$`, "m"))
    assert.match(banner, new RegExp(`${fx.outside}\\s+\\(this session only\\)`))
})

test("the session banner says nothing is writable rather than listing an empty set", () => {
    const fx = fixture({ writeRoots: [] })
    assert.match(describeWriteRoots(fx.policy), /nothing is writable/)
})

test("the taujs blurb appears only when taujs is actually linked", () => {
    assert.deepEqual(describeTaujs([]), [])
    assert.deepEqual(describeTaujs(["git", "rg", "jq"]), [])
    // A name that merely starts with taujs is a different command.
    assert.deepEqual(describeTaujs(["taujs-old", "taujsx"]), [])

    const blurb = describeTaujs(["git", "taujs"]).join("\n")
    assert.match(blurb, /`taujs` is a JavaScript interpreter/)
})

test("the taujs blurb calls the command by the name it is linked under", () => {
    // Windows entries carry the extension, and that is the name the model must use.
    const blurb = describeTaujs(["rg.exe", "taujs.exe"]).join("\n")
    assert.match(blurb, /command: "taujs\.exe"/)
    assert.ok(!blurb.includes('command: "taujs"'))
})

test("the taujs blurb states what is not there, so the model does not go looking", () => {
    const blurb = describeTaujs(["taujs"]).join("\n")
    for (const capability of ["write a file", "reach the network", "run a program", "read the environment", "import a module"]) {
        assert.ok(blurb.includes(capability), `blurb should rule out: ${capability}`)
    }
    // And what it does have, since that is what saves the wasted first attempt.
    for (const api of [
        "read(path)",
        "readBytes(path)",
        "readBytes(path, offset, length)",
        "stat(path)",
        "readdir(path)",
        "walk(path)",
        "lines(path)",
        "gunzip",
        "unxz",
        "sha256",
        "TextDecoder",
        "print(...)",
        "exit(code)"
    ]) {
        assert.ok(blurb.includes(api), `blurb should offer: ${api}`)
    }
    // readStdin is gone: tau closes stdin, so a model told about it would get an
    // empty string and no sign that anything had gone wrong.
    assert.ok(!blurb.includes("readStdin"))
})

test("the taujs blurb does not describe limits taujs no longer imposes", () => {
    // The memory and time caps are off by default; a model told about a 60s budget
    // would size its work to a bound that is not there.
    const blurb = describeTaujs(["taujs"]).join("\n")
    assert.doesNotMatch(blurb, /\b60s\b|\b256\s?MB\b|\bLimits are\b/i)
})
