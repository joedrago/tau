import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { buildPolicy } from "../src/config.js"

/**
 * Build a throwaway home + workspace:
 *
 *   <root>/home/tinbin/        allowlist directory
 *   <root>/home/work/          the workspace (write root)
 *   <root>/home/work/escape -> <root>/outside   a symlink out of the workspace
 *   <root>/outside/            everything the model must not reach
 *   <root>/captures/           where capture would write, deliberately not created
 */
export function fixture(config) {
    // Canonicalized up front: buildPolicy resolves symlinks, and on macOS the temp
    // directory is reached through one (/var -> /private/var), so a fixture that kept
    // the path it was handed would never match the policy it built.
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "tin-test-")))
    const home = path.join(root, "home")
    const tinDir = path.join(home, ".tin")
    const workspace = path.join(home, "work")
    const binDir = path.join(home, "tinbin")
    const outside = path.join(root, "outside")
    // Named but not created: making it on first use is part of what is under test,
    // and a session that captures nothing should leave nothing behind.
    const captureDir = path.join(root, "captures")

    for (const dir of [tinDir, workspace, binDir, outside, path.join(workspace, ".git")]) {
        mkdirSync(dir, { recursive: true })
    }
    symlinkSync(outside, path.join(workspace, "escape"))
    writeFileSync(path.join(outside, "secret.txt"), "secret\n")

    const configPath = path.join(tinDir, "config.json")
    if (config) writeFileSync(configPath, JSON.stringify(config))

    const policy = buildPolicy({ cwd: workspace, home, tinDir, configPath, captureDir })
    return { root, home, tinDir, workspace, binDir, outside, captureDir, policy }
}

/** Link a real executable into the fixture's allowlist directory. */
export function link(fx, name, target) {
    symlinkSync(target, path.join(fx.binDir, name))
}

/** Write an executable script into the fixture's allowlist directory. */
export function script(fx, name, body) {
    writeFileSync(path.join(fx.binDir, name), body, { mode: 0o755 })
}

/** Write a file with no executable bit into the fixture's allowlist directory. */
export function dataFile(fx, name, body) {
    writeFileSync(path.join(fx.binDir, name), body, { mode: 0o644 })
}
