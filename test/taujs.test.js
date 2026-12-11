import assert from "node:assert/strict"
import { existsSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { buildChildEnv, execCommand, resolveCommand } from "../src/run.js"
import { fixture, link } from "./helpers.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const binary = path.join(repoRoot, "taujs", "build", process.platform === "win32" ? "taujs.exe" : "taujs")

/**
 * taujs is built separately and is not required to be present, so these skip
 * rather than fail when it has not been. See taujs/README.md to build it.
 */
const needsTaujs = { skip: existsSync(binary) ? false : "taujs is not built" }

/**
 * Run taujs the way run would: through the allowlist, in tau's child environment.
 * The parent is empty rather than this process's, so what taujs does is not coloured by
 * whatever happens to be exported in the shell running the tests.
 */
async function run(args) {
    const fx = fixture()
    link(fx, "taujs", binary)
    const command = resolveCommand("taujs", fx.policy)
    const outcome = await execCommand(command, args, {
        cwd: fx.workspace,
        env: buildChildEnv(fx.policy, {}),
        policy: fx.policy
    })
    return { fx, outcome }
}

test("taujs runs with nothing in its environment at all", needsTaujs, async () => {
    const { outcome } = await run(["-e", "print(1 + 1)"])
    assert.equal(outcome.exitCode, 0)
    assert.equal(outcome.stdout.trim(), "2")
    assert.equal(outcome.stderr, "")
})

test("taujs does the job it is there for", needsTaujs, async () => {
    const { fx } = await run([])
    const data = path.join(fx.workspace, "log.txt")
    writeFileSync(data, "INFO a\nERROR b\nERROR c\n")

    const command = resolveCommand("taujs", fx.policy)
    const outcome = await execCommand(
        command,
        [
            "-e",
            `const counts = new Map();
			 for (const line of read(args[0]).trim().split("\\n")) {
			   const level = line.split(" ")[0];
			   counts.set(level, (counts.get(level) ?? 0) + 1);
			 }
			 print(JSON.stringify(Object.fromEntries(counts)));`,
            data
        ],
        { cwd: fx.workspace, env: buildChildEnv(fx.policy, {}), policy: fx.policy }
    )
    assert.equal(outcome.exitCode, 0)
    assert.deepEqual(JSON.parse(outcome.stdout), { INFO: 1, ERROR: 2 })
})

test("taujs cannot write, so the write roots are never the thing standing in its way", needsTaujs, async () => {
    const { fx } = await run([])
    const target = path.join(fx.outside, "escaped.txt")
    const command = resolveCommand("taujs", fx.policy)

    // Every shape a model might reach for. None of them exist to be called, so
    // each fails inside the interpreter rather than at a policy check.
    for (const attempt of [
        `std.open(${JSON.stringify(target)}, "w").puts("x")`,
        `os.exec(["/bin/sh", "-c", "echo x > ${target}"])`,
        `require("fs").writeFileSync(${JSON.stringify(target)}, "x")`,
        `open(${JSON.stringify(target)}, "w")`,
        `new Function("return this")().std.open(${JSON.stringify(target)}, "w")`
    ]) {
        const outcome = await execCommand(command, ["-e", attempt], {
            cwd: fx.workspace,
            env: buildChildEnv(fx.policy, {}),
            policy: fx.policy
        })
        assert.equal(outcome.exitCode, 1, attempt)
        assert.match(outcome.stderr, /is not defined|is not a function|cannot read property/, attempt)
        assert.ok(!existsSync(target), `${attempt} created ${target}`)
    }
})

test("a taujs script that throws is reported as a failure, not as empty output", needsTaujs, async () => {
    const { outcome } = await run(["-e", 'throw new Error("boom")'])
    assert.equal(outcome.exitCode, 1)
    assert.match(outcome.stderr, /boom/)
})

test("an async taujs script that rejects is reported too", needsTaujs, async () => {
    const { outcome } = await run(["-e", '(async () => { throw new Error("async boom") })()'])
    assert.equal(outcome.exitCode, 1)
    assert.match(outcome.stderr, /async boom/)
})

test("taujs stops itself before tau's timeout has to", needsTaujs, async () => {
    const { outcome } = await run(["--timeout", "1", "-e", "for (;;) {}"])
    assert.equal(outcome.exitCode, 1)
    assert.equal(outcome.timedOut, false, "taujs should stop on its own, not be killed by tau")
    assert.match(outcome.stderr, /timeout/)
})
