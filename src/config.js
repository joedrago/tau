import { randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { canonicalize, expandTilde, isInside } from "./paths.js"
import { DEFAULT_SEARCH_PORT } from "./search.js"

/*
 * ~/.tau/config.json. Every field is optional except the model, and every policy
 * default is the strict one, so a missing, malformed or partially-written config can
 * only ever leave you more restricted than you asked for, never less.
 *
 *   model.name           the model id sent in each request
 *   model.endpoint       an OpenAI-compatible base URL, e.g. http://host:8080/v1
 *   model.contextLength  the model's context window, in tokens
 *   model.maxTokens      cap on one response (optional; the server decides if absent)
 *   model.apiKey         sent as a bearer token (optional)
 *   model.apiKeyEnv      the name of an environment variable holding the key instead
 *   model.extraBody      merged into every request body, for server-specific knobs
 *
 *   binDir               directory of links to the commands `run` may execute (~/taubin)
 *   writeRoots           directories the model may write into (the working directory)
 *   denySegments         path segments that are never writable inside a root
 *   exec.*               limits and environment for `run`
 *   net.*                hosts and limits for `fetch` and `clone`
 *   search.enabled       the `search` tool, through your browser (off; /search enable)
 *   search.port          the local port the tau-grab bookmarklet sends results to
 *
 * `exec.inheritEnv` is the one default that is not the strict one. What may run at
 * all is the allowlist directory's decision, and an entry there was linked to be
 * trusted with everything it can already reach; starving it of PATH and of the
 * environment does not take that back, it only makes ordinary wrappers fail. Set it
 * to false to get the built-from-scratch environment, which is what `passEnv` is for.
 */

/** tau's own directory: the config, the session transcripts and the input history. */
export function defaultTauDir(home = os.homedir()) {
    return path.join(home, ".tau")
}

export const DEFAULT_DENY_SEGMENTS = [".git", ".pi", ".agents"]

/**
 * The variables an exec.inheritEnv=false session carries over. Both of these lists
 * are dead weight in the default configuration, where the child inherits everything;
 * they are the floor for the from-scratch environment, not a filter applied to yours.
 */
const POSIX_PASS_ENV = ["HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TZ", "TMPDIR"]

/**
 * The same short list for Windows, where these are not conveniences: a process
 * started without SystemRoot fails somewhere inside the C runtime or the socket
 * stack rather than reporting anything useful, and cmd.exe, PATHEXT, TEMP and the
 * per-user directories are how ordinary programs find themselves at all. Nothing
 * here is a secret; USERPROFILE, APPDATA and LOCALAPPDATA give a program the user's
 * own configuration, which is exactly what HOME already gives it on POSIX.
 */
const WINDOWS_PASS_ENV = [
    "SystemRoot",
    "windir",
    "SystemDrive",
    "ComSpec",
    "PATHEXT",
    "USERPROFILE",
    "USERNAME",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE"
]

const DEFAULT_PASS_ENV = process.platform === "win32" ? [...POSIX_PASS_ENV, ...WINDOWS_PASS_ENV] : POSIX_PASS_ENV

const DEFAULT_EXEC = {
    timeoutMs: 120_000,
    maxOutputBytes: 100_000,
    maxOutputLines: 2_000,

    // The ceiling on a capture file, which is a different kind of limit from the
    // two above it: those keep a command's output from swamping the conversation,
    // this one only keeps a runaway from filling the disk. It is meant never to be
    // reached in ordinary work, so it is set where a mistake is still caught and a
    // real log is not. In practice exec.timeoutMs binds first for most commands.
    maxCaptureBytes: 4 * 1024 ** 3,

    // The child inherits tau's environment. The allowlist directory is what decides
    // whether a program runs at all, and everything in it was linked on the
    // understanding that it can do what that program can do — so a wrapper there
    // calling realpath, or reading a variable that was set in the shell that started
    // tau, is the design working rather than a hole in it. See buildChildEnv.
    inheritEnv: true,
    passEnv: DEFAULT_PASS_ENV,

    env: {}
}

/**
 * Hosts fetch and clone reach without asking.
 *
 * Kept to places a model fetches from for ordinary reasons — GitHub, including the
 * hosts its downloads redirect to, and the main package registries — and where a
 * plain GET is all the request ever is. Being on this list is about where a request
 * goes, not what it says: a URL that looks like it is carrying data is asked about
 * wherever it is headed.
 */
export const DEFAULT_ALLOW_HOSTS = [
    "github.com",
    "api.github.com",
    "raw.githubusercontent.com",
    "gist.githubusercontent.com",
    "codeload.github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "registry.npmjs.org",
    "pypi.org",
    "files.pythonhosted.org",
    "crates.io",
    "static.crates.io",
    "docs.rs"
]

const DEFAULT_NET = {
    enabled: true,
    allowHosts: DEFAULT_ALLOW_HOSTS,
    denyHosts: [],

    // Long enough to notice a prompt and read the URL in it, short enough that a
    // session left alone is not stalled for long by every request it makes.
    askTimeoutMs: 60_000,

    timeoutMs: 120_000,
    maxFetchBytes: 100 * 1024 ** 2
}

/**
 * Name the directory this session would capture output into.
 *
 * It sits under the OS temp directory rather than inside a write root, which
 * settles three things at once: capture adds nothing to what the model may write,
 * a result cannot be rewritten after the fact to say something it did not say,
 * and reads are unrestricted anyway, so taujs and the read tool reach a capture
 * file without needing a special case for it.
 *
 * Nothing is created here. The name is random rather than derived from the
 * session so that two sessions cannot collide, and the directory is made on the
 * first capture — with mkdir, which fails rather than follows if something is
 * already sitting at the name.
 */
function defaultCaptureDir() {
    return path.join(os.tmpdir(), `tau-${randomBytes(9).toString("hex")}`)
}

function defaultIsDirectory(p) {
    try {
        return statSync(p).isDirectory()
    } catch {
        return false
    }
}

/**
 * Read and parse the config file. A missing file is `{}`; a broken one is `{}` with a
 * warning, so a typo costs you your settings and never widens anything.
 */
export function readConfigFile(configPath, readFile = (p) => readFileSync(p, "utf8"), warnings = []) {
    let raw
    try {
        raw = readFile(configPath)
    } catch {
        return {} // No config file is the normal case for the policy half.
    }
    try {
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            warnings.push(`${configPath}: expected a JSON object, ignoring it`)
            return {}
        }
        return parsed
    } catch (error) {
        warnings.push(`${configPath}: ${error.message} — using defaults`)
        return {}
    }
}

function stringArray(value) {
    if (!Array.isArray(value)) return undefined
    const items = value.filter((item) => typeof item === "string")
    return items.length === value.length ? items : undefined
}

function positiveNumber(value, fallback) {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback
}

function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value)
}

/**
 * Resolve the model to talk to from the config file's `model` block, with command
 * line overrides on top. Returns `{ model }` when it is usable and `{ problems }`
 * listing what is missing when it is not; the caller decides how to say so.
 */
export function buildModel(file, overrides = {}, env = process.env) {
    const block = isPlainObject(file.model) ? file.model : {}
    const problems = []

    const name = overrides.name ?? block.name
    const endpoint = overrides.endpoint ?? block.endpoint
    const contextLength = overrides.contextLength ?? block.contextLength

    if (typeof name !== "string" || name.trim() === "") problems.push("model.name is missing")
    if (typeof endpoint !== "string" || !/^https?:\/\//.test(endpoint)) {
        problems.push("model.endpoint is missing or is not an http(s) URL")
    }
    if (typeof contextLength !== "number" || !Number.isFinite(contextLength) || contextLength <= 0) {
        problems.push("model.contextLength is missing or is not a positive number")
    }
    if (problems.length > 0) return { problems }

    let apiKey = typeof block.apiKey === "string" && block.apiKey !== "" ? block.apiKey : undefined
    if (apiKey === undefined && typeof block.apiKeyEnv === "string") apiKey = env[block.apiKeyEnv] || undefined

    return {
        model: {
            name,
            endpoint: endpoint.replace(/\/+$/, ""),
            contextLength,
            maxTokens: positiveNumber(block.maxTokens, undefined),
            apiKey,
            extraBody: isPlainObject(block.extraBody) ? block.extraBody : {}
        }
    }
}

/**
 * Resolve the effective policy for a session.
 *
 * Config is read only from the user's home directory, never from the project. The
 * model can write inside the project, so a project-local policy file would be a
 * policy the model can edit.
 *
 * `file` is the parsed config when the caller already has it; otherwise it is read
 * from `configPath`.
 */
export function buildPolicy(options) {
    const { cwd, home, readFile = (p) => readFileSync(p, "utf8"), isDirectory = defaultIsDirectory } = options

    const warnings = []
    const tauDir = options.tauDir ?? defaultTauDir(home)
    const configPath = options.configPath ?? path.join(tauDir, "config.json")
    const file = options.file ?? readConfigFile(configPath, readFile, warnings)

    const workspace = canonicalize(cwd, cwd)

    const configuredRoots = stringArray(file.writeRoots)
    if (file.writeRoots !== undefined && configuredRoots === undefined) {
        warnings.push(`${configPath}: writeRoots must be an array of strings — using the workspace`)
    }
    const rootCandidates = configuredRoots ?? [workspace]
    const writeRoots = []
    const addRoot = (candidate, label) => {
        const resolved = canonicalize(expandTilde(candidate, home), cwd)
        if (!isDirectory(resolved)) {
            warnings.push(`${label} ${candidate} is not an existing directory — dropped`)
            return undefined
        }
        if (!writeRoots.includes(resolved)) writeRoots.push(resolved)
        return resolved
    }
    for (const candidate of rootCandidates) addRoot(candidate, "writeRoot")

    // Roots granted for this session only, on top of whatever the config resolved to.
    // They are tracked separately as well so the session can say out loud which of its
    // write roots are the temporary ones — a root you granted on a command line an hour
    // ago is exactly the kind of thing worth being reminded of.
    const configured = new Set(writeRoots)
    const extraWriteRoots = []
    for (const candidate of options.extraWriteRoots ?? []) {
        const resolved = addRoot(candidate, "extra write root")
        if (resolved !== undefined && !configured.has(resolved) && !extraWriteRoots.includes(resolved)) {
            extraWriteRoots.push(resolved)
        }
    }

    if (writeRoots.length === 0) {
        warnings.push("no usable write roots — all writes will be denied")
    }

    const binDir = canonicalize(expandTilde(file.binDir ?? path.join(home, "taubin"), home), cwd)

    let execEnabled = true
    if (!isDirectory(binDir)) {
        execEnabled = false
        warnings.push(`command directory ${binDir} does not exist — run has nothing to run`)
    }
    // A bin directory the model can write into is not an allowlist, it is a suggestion.
    const writableBin = writeRoots.find((root) => isInside(root, binDir))
    if (writableBin) {
        execEnabled = false
        warnings.push(`command directory ${binDir} is inside writable root ${writableBin} — execution disabled`)
    }

    const denySegments = stringArray(file.denySegments) ?? DEFAULT_DENY_SEGMENTS

    // Never writable, whatever the roots say: tau's own directory and the command
    // allowlist. tau's directory holds the config, which is how the policy gets
    // rewritten rather than worked within, and the session transcripts, which a
    // session that could edit them could launder a past result through. The config
    // file is listed on its own as well, in case it was pointed somewhere else, and
    // both are listed as written and as resolved, so a config that is a symlink into
    // your dotfiles is protected at both ends.
    //
    // tau's own source is deliberately not on this list. The write roots already say
    // what may be written: if you are working somewhere else, this repository is not
    // a root and is safe by not being one, and if you are working in it, editing it
    // is the entire point of being there.
    //
    // The capture directory joins them. Its contents are how a command's output is
    // handed to the next command, so a session that could rewrite one could launder
    // a result past the person reading the transcript.
    const captureDir = options.captureDir ?? defaultCaptureDir()
    const denyPaths = [
        ...new Set([tauDir, canonicalize(tauDir, cwd), configPath, canonicalize(configPath, cwd), binDir, captureDir])
    ]

    const exec = {
        timeoutMs: positiveNumber(file.exec?.timeoutMs, DEFAULT_EXEC.timeoutMs),
        maxOutputBytes: positiveNumber(file.exec?.maxOutputBytes, DEFAULT_EXEC.maxOutputBytes),
        maxOutputLines: positiveNumber(file.exec?.maxOutputLines, DEFAULT_EXEC.maxOutputLines),
        maxCaptureBytes: positiveNumber(file.exec?.maxCaptureBytes, DEFAULT_EXEC.maxCaptureBytes),
        inheritEnv: typeof file.exec?.inheritEnv === "boolean" ? file.exec.inheritEnv : DEFAULT_EXEC.inheritEnv,
        passEnv: stringArray(file.exec?.passEnv) ?? DEFAULT_EXEC.passEnv,
        env: isPlainObject(file.exec?.env) ? file.exec.env : {}
    }

    const allowHosts = stringArray(file.net?.allowHosts)
    if (file.net?.allowHosts !== undefined && allowHosts === undefined) {
        warnings.push(`${configPath}: net.allowHosts must be an array of strings — using the built-in list`)
    }
    // A malformed deny list cannot be honoured, and falling back to an empty one would
    // quietly reach hosts the user meant to refuse, so the network goes off instead.
    const denyHosts = stringArray(file.net?.denyHosts)
    const denyHostsBroken = file.net?.denyHosts !== undefined && denyHosts === undefined
    if (denyHostsBroken) {
        warnings.push(`${configPath}: net.denyHosts must be an array of strings — network access disabled`)
    }
    const net = {
        enabled: !denyHostsBroken && (typeof file.net?.enabled === "boolean" ? file.net.enabled : DEFAULT_NET.enabled),
        allowHosts: [...(allowHosts ?? DEFAULT_NET.allowHosts)],
        denyHosts: [...(denyHosts ?? DEFAULT_NET.denyHosts)],
        askTimeoutMs: positiveNumber(file.net?.askTimeoutMs, DEFAULT_NET.askTimeoutMs),
        timeoutMs: positiveNumber(file.net?.timeoutMs, DEFAULT_NET.timeoutMs),
        maxFetchBytes: positiveNumber(file.net?.maxFetchBytes, DEFAULT_NET.maxFetchBytes)
    }

    const port = file.search?.port
    const portValid = Number.isInteger(port) && port > 0 && port < 65536
    if (port !== undefined && !portValid) {
        warnings.push(`${configPath}: search.port must be a port number — using ${DEFAULT_SEARCH_PORT}`)
    }
    const search = {
        enabled: file.search?.enabled === true,
        port: portValid ? port : DEFAULT_SEARCH_PORT
    }

    return {
        workspace,
        writeRoots,
        extraWriteRoots,
        denySegments,
        denyPaths,
        binDir,
        captureDir,
        execEnabled,
        exec,
        net,
        search,
        home,
        tauDir,
        configPath,
        warnings
    }
}

/**
 * Add a host to net.allowHosts or net.denyHosts in the config, for an "Always allow"
 * or "Always deny" answer.
 *
 * tau is the one writing here, on the user's say-so from a prompt; the model still
 * has no way to reach this file. Everything else in it is left as it was. When the
 * file has no such list of its own, the list written out is the one in force plus
 * the new host — for allowHosts that is the built-in hosts, since a list in the
 * file replaces the built-in one and writing the new host alone would quietly drop
 * the rest.
 *
 * The file is rewritten in place rather than renamed over, so a config that is a
 * symlink into someone's dotfiles stays one.
 */
export function saveHostEntry(configPath, list, entry, inForce) {
    updateConfigSection(configPath, "net", (net) => {
        const hosts = stringArray(net[list]) ?? [...inForce]
        if (!hosts.includes(entry)) hosts.push(entry)
        return { ...net, [list]: hosts }
    })
}

/**
 * Turn the search tool on or off in the config, for /search enable and disable.
 * Asking for what is already set leaves the file untouched. Returns whether it
 * changed anything.
 */
export function saveSearchEnabled(configPath, enabled) {
    return updateConfigSection(configPath, "search", (search) => ({ ...search, enabled }))
}

/**
 * Rewrite one top-level object of the config through `change`, leaving the rest of
 * the file as it was. Returns false, writing nothing, when nothing changed.
 */
function updateConfigSection(configPath, key, change) {
    let raw
    try {
        raw = readFileSync(configPath, "utf8")
    } catch (error) {
        if (error.code !== "ENOENT") throw error
    }

    const config = raw === undefined ? {} : JSON.parse(raw)
    if (!isPlainObject(config)) {
        throw new Error(`${configPath} is not a JSON object`)
    }
    const section = config[key] ?? {}
    if (!isPlainObject(section)) {
        throw new Error(`${configPath}: ${key} is not an object`)
    }

    const updated = change(section)
    if (JSON.stringify(updated) === JSON.stringify(config[key])) return false
    config[key] = updated

    // Keep whatever indentation the file was written with.
    const indent = raw?.match(/^([ \t]+)\S/m)?.[1] ?? "  "
    mkdirSync(path.dirname(configPath), { recursive: true })
    writeFileSync(configPath, `${JSON.stringify(config, null, indent)}\n`)
    return true
}
