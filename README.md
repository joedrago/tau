# tau

tau talks to one OpenAI-compatible endpoint — llama-server, mlx_lm, anything behind
[lui](https://github.com/joedrago/lui) — and gives the model a short, fixed list of tools,
so you can point it at a directory and walk away.

|                     |                                                                                                             |
| ------------------- | ----------------------------------------------------------------------------------------------------------- |
| **Read**            | Anywhere. `read`, `ls`, `grep` and `find` work on the whole machine — it is all your own.                   |
| **Write**           | Only inside the workspace. Symlinks are resolved first, so a link out of the tree is not a way out.         |
| **Execute**         | Only what you have symlinked into `~/taubin`, run directly with an argument array. There is no shell.       |
| **Network**         | A plain GET or a shallow clone, into a file tau chooses. Any host you have not listed is asked about first. |
| **Everything else** | Not there. The nine tools below are the whole list; there are no extensions and no way to add one.          |

There is no `bash`. In its place is `run`, which takes a command name and an array of
arguments and execs it with no shell in between. Nothing is expanded — no pipes, no `>`,
no globs, no `$(...)` — so redirection cannot be used to write where the write gate would
have said no.

Output still has to reach the next command somehow, and [capture](#capturing-output) is how:
tau writes the command's stdout to a file of its own choosing and hands back the path. The
model never names the destination, so this stays true — there is no `>` to point anywhere.

tau started life as tin, an extension for [pi](https://pi.dev), and most of its effort went
into switching pi's features off. Now it is the harness itself, and twice as good as pi:
plain ES modules, no runtime dependencies, and nothing between the model and the policy.

## The tools

| Tool     | What it does                                                                                       |
| -------- | -------------------------------------------------------------------------------------------------- |
| `read`   | A text file, 2000 lines or 50 KB at a time, with `offset` and `limit` to page through it.          |
| `ls`     | A directory, sorted, directories marked with `/`.                                                  |
| `grep`   | File contents by regex, through ripgrep, respecting `.gitignore`.                                  |
| `find`   | Files by glob, through ripgrep, respecting `.gitignore`.                                           |
| `write`  | Create or overwrite a file — inside a write root.                                                  |
| `edit`   | Exact-text replacements in a file — inside a write root.                                           |
| `run`    | One command from `~/taubin`, with an argument array.                                               |
| `fetch`  | GET one URL into a file tau chooses.                                                               |
| `clone`  | A shallow, anonymous clone of a git repository into a directory tau chooses.                       |
| `search` | A Google search in your browser, sent back when you click a bookmarklet. Off until you turn it on. |

`grep` and `find` need `rg` on your `PATH`; without it they are left out and tau says so
when it starts. tau runs that `rg` itself, with an argument list it builds, so it is not the
same thing as the model running `rg` — see [`rg`](#rg--ripgrep-without-its-exec-flags) for
the difference.

## Install

```sh
git clone https://github.com/joedrago/tau.git
cd tau
ln -s "$(pwd)/bin/tau.js" ~/bin/tau     # or anywhere on your PATH; npm link works too
tau --setup
```

There is nothing to `npm install` to run it: tau uses only what ships with Node (22 or
later). `npm install` is for working on tau — prettier and eslint.

`tau --setup` creates `~/taubin`, links in the [read-only `git` and `rg`
wrappers](#ready-made-wrappers) and the [genuinely inert commands](#allowing-commands) that
are actually on your machine, and builds and links [`taujs`](#taujs). It never asks
anything, never overwrites something it did not create, and prints what it did:

```
tau --setup
  • ~/taubin ready at /home/you/taubin
  • linked git (read-only git)
  • linked rg (read-only rg)
  • linked jq
  • grep: not on PATH, skipped
  ...
  • taujs built
  • linked taujs

Done!
```

Run it again after installing a tool you did not have yet, and it links only what is new.
It does not touch any configuration.

Then tell tau where the model is, in `~/.tau/config.json`:

```json
{
    "model": {
        "name": "qwen",
        "endpoint": "http://localhost:8080/v1",
        "contextLength": 131072
    }
}
```

That is the whole of the required configuration. If [lui](#with-lui) runs your model, it
can write this block for you.

## Using it

```sh
tau                       # talk to the model; it may write in this directory
tau ../shared ~/notes     # and in those two as well, for this session only
tau -c                    # pick up this directory's most recent session
tau -r                    # choose one of this directory's sessions to pick up
tau -p "summarise TODO.md"  # one turn, no questions, the answer on stdout
tau --model other --endpoint http://box:8080/v1 --context 32k   # override the config once
```

Picking up a session shows your last message and the model's last answer, so you can see
where you left off.

At the prompt, type a message and press Enter. Shift-Enter, Ctrl-Enter or Alt-Enter starts a
new line instead, as long as the terminal reports them; where it does not, Ctrl-J or ending
the line in `\` does the same. A pasted block is one message, newlines and all; `/edit` opens
`$EDITOR` for anything longer.

While the model works:

- **Typing** shows up in a small area under the output, along with what tau is doing. What
  you have not sent yet comes back at the prompt when the turn ends.
- **Enter** queues what you typed, and Shift-Enter or Ctrl-Enter adds a line to it. The model gets it as soon as the tool calls it is making
  are done, or when the turn ends if there are none. A queued `/command` waits for the turn
  to end, and so does anything queued after it.
- **Up**, with nothing typed, takes back the last message queued.
- **Esc** stops the turn, and anything queued is sent right away. A command that is running
  is killed, with everything it started.
- **Ctrl-C** does the same; a second one within a moment quits tau.

If tau asks to reach a host while you are typing, a number answers the question only after a
moment's pause; until then it is part of your message.

What you said is in bright yellow, and only that and the model's answers start at the left
edge. Tool calls, their output, reasoning and tau's own notices are indented.

Answers are markdown, and tau draws them as they stream: headings and inline styles in
colour, bullets for list items, and tables with their columns lined up (a table appears
once its last row is in). Code blocks are printed as written. `tau -p` prints the raw
markdown, for whatever is reading it.

The model's reasoning is hidden behind a "thinking" spinner; `/think` shows it. Each turn
ends with a footer saying how full the context is, how many tools ran, and how long it took:

```
ctx 41.2k/262.1k · 7 tool calls · 38.0s
```

| Command    |                                                                                            |
| ---------- | ------------------------------------------------------------------------------------------ |
| `/tau`     | The policy in force: model, write roots, protected paths, commands, network, session file. |
| `/new`     | Start a new session.                                                                       |
| `/compact` | Summarise the conversation so far, to free up context.                                     |
| `/export`  | Save the conversation as Markdown: `/export [path]`. See [Sessions](#sessions).            |
| `/think`   | Show or hide the model's reasoning.                                                        |
| `/search`  | Web search: `/search enable`, `/search disable`, `/search setup`. See [Search](#search).   |
| `/edit`    | Write the next message in `$EDITOR`.                                                       |
| `/help`    | The list.                                                                                  |
| `/exit`    | Leave (Ctrl-D does too).                                                                   |

### Sessions

Every message is appended to `~/.tau/sessions/<this directory>/<time>.jsonl` as it
happens, so closing the terminal loses nothing. `tau -c` picks up the most recent session
for the directory you are in and `tau -r` lists them to choose from. History is a straight
line: there is no branching.

`/export [path]` writes the current session out as Markdown, tool calls and results
included, along with anything a compaction has since summarised. Each tool call is a
collapsed `<details>` box that opens to its arguments and result. The model's reasoning is
included when `/think` has it showing. Without a path, or given a directory, the file is
named `tau-<time>.md`, in the directory tau was started in or the one you gave. It will not
replace a file that already exists.

When the conversation nears the model's context length, tau has the model summarise
everything but the most recent stretch, and carries on from the summary. `/compact` does
the same on demand.

### Instructions

`~/.tau/AGENTS.md` is read into every session, and then the first `AGENTS.md` or
`CLAUDE.md` in each directory from `/` down to the working directory, nearest last. Note
that the workspace is writable, so a file the model writes there today is in its prompt
tomorrow; that is a reason to read a diff that touches `AGENTS.md`.

### With lui

[lui](https://github.com/joedrago/lui) has a tau harness. Turn it on, and lui writes the
`model` block of `~/.tau/config.json` — name, endpoint, context length and output cap —
whenever a model is Ready, leaving everything else in the file alone:

```sh
lui set harness.tau.enabled true
```

Restart tau after lui switches models; it reads its config when it starts.

## Extra write roots for one session

The workspace is the only writable directory, which is the point, right up until the job
genuinely spans two of them. Name the others on the command line and they are writable for
that session and no longer:

```sh
tau ../shared ~/notes
```

A directory that does not exist is an error from the shell you are still looking at, not
a warning inside a session you have already started. tau prints the roots it ended up with
as the session opens, with the temporary ones marked, because a root you granted on a
command line an hour ago is exactly the kind of thing worth being reminded of:

```
tau: writable directories
  /home/you/work/thing
  /home/you/notes  (this session only)
```

`/tau` shows them too.

## Allowing commands

Link in exactly what you are willing to let the model run:

```sh
mkdir -p ~/taubin
ln -s /path/to/tau/wrappers/rg  ~/taubin/rg    # not the real rg; see below
ln -s /path/to/tau/wrappers/git ~/taubin/git   # nor the real git
ln -s "$(command -v jq)"      ~/taubin/jq
```

The model can then call them:

```
run { command: "rg", args: ["-n", "TODO", "src"] }
run { command: "git", args: ["status", "--short"] }
```

If `~/taubin` is empty, nothing can be executed at all, which is a perfectly reasonable way
to run. Adding and removing links takes effect immediately — no restart.

**Choose these carefully.** The allowlist is the whole security model for execution. Linking
`bash`, `sh`, `python`, `node`, `perl`, `make`, `npm`, `docker` or `env` hands back general
code execution, and with it the ability to write anywhere you can write. `find` will run
arbitrary programs through `-exec`. `git` can run hooks and pagers.

The ones that catch people out are the tools that look inert and are not. `sed` writes an
arbitrary path with its `w` command and edits in place with `-i`; `awk` has `system()` and
`print > "file"`; `sort` has `-o`; `fd` has `-x`; even `rg`, which has no way to write a
file at all, will run a program of your choosing through `--pre`. Read the manual page
adversarially before you link something, and prefer a narrow tool, or a small wrapper in
`~/taubin` that pins what you actually want — [`wrappers/`](wrappers) has a read-only `git`
and a `rg` with its two exec flags closed, either of which you can link instead of the real
thing.

Genuinely inert, for a starting point: `jq`, `grep`, `wc`, `cut`, `tr`, `uniq`, `comm`,
`diff`, `strings`, `xxd`, `base64`, `head`, `tail`, `file`, `stat`. None of them has a flag
that writes a file or starts a program. Inert is not the same as blind, though: `jq -n env`
prints the environment it was given, which by default is yours. If that environment holds a
secret, `jq` is enough to read it — see [`exec.inheritEnv`](#execinheritenv-false).

If what you wanted from `python` or `node` was a scratch script to chew on some data,
[`taujs`](#taujs) is that without the general code execution.

### Saying what a command is for

The model sees the names in `~/taubin`. A name is often enough — `jq`, `wc` — and often
not: a script named `pubdocs` tells the model nothing about what it does or what it
takes, and a model left guessing will guess. A script can say what it is for in a comment
near the top:

```sh
#!/bin/sh
# tau: rebuild the docs site and publish it; no arguments; prints the published URL
```

tau reads the first twenty lines of each entry for a `# tau:` line (or `// tau:` in a
`.mjs`) and lists the command with it, so the prompt reads
`pubdocs — rebuild the docs site and publish it; ...`. Binaries are not read. It is safe to
put in front of the model for the same reason the allowlist is safe to trust: nothing the
model does can write into `~/taubin`. This is all tau has in place of skills.

## Writing a wrapper

Linking a binary gives away everything that binary can do. Often what you actually want
to hand over is one capability, which means a small script in `~/taubin` that pins the
dangerous parts and passes the rest through. A few things are worth knowing before you
write one:

- **`PATH` is yours, unchanged.** `grep`, `sed`, `cut` and `realpath` are all reachable,
  so a wrapper is written the way you would write any other script. `~/taubin` is _not_
  added to it: that directory is the table `run` resolves a command name against, and
  what a script finds once it is running is a different question with a different answer.
  Under `exec.inheritEnv: false` the old rule applies instead — nothing but `binDir` is on
  `PATH`, and absolute paths are the only way out.
- **Pin credentials and targets, and refuse the flags that change them.** Reads are
  unrestricted, so a model can find the passwords in your config files. A wrapper that
  pins a low-privilege account is only worth something if it also refuses the flag that
  would swap that account back out.
- **Check what the tool itself can be talked into.** Plenty of ordinary programs will
  write an arbitrary file or run a shell command if you pass the right option — logging,
  debug, pager and plugin-path flags are the usual suspects. Read the manual page
  adversarially and turn off the feature at the source when you can.
- **Allowlist short options rather than denying them.** They cluster, so a check for
  `-u` never sees the one hiding in `-Nuvalue`.
- **Push the real guarantee downwards.** If the underlying system can enforce what you
  want — a read-only account, a restricted token — let it. The wrapper's job is then
  only to protect the credential, which is a much smaller thing to get right.
- **Say what it is for**, in a [`# tau:` line](#saying-what-a-command-is-for).

## Ready-made wrappers

`wrappers/` holds wrappers general enough to be worth sharing. Nothing in it is active
until you link one in — tau never looks at that directory itself, only at `binDir`:

```sh
ln -s /path/to/tau/wrappers/git ~/taubin/git
```

They are POSIX shell scripts with no dependencies beyond the tool they wrap, written to
the rules above: each calls the real binary by absolute path, chosen from a short list of
the usual locations at the top of the script. Edit that list if yours lives somewhere
else. Naming it outright rather than looking it up keeps the wrapper independent of the
`PATH` it inherits — including your own, if you have put `~/taubin` on it to use these
by hand, where a bare `git` would find the wrapper again and recurse. Read the one you
link before you link it — you are the one who ends up trusting it.

Windows has no `/bin/sh`, so a wrapper that is worth having there is written for Node
instead and named `.mjs` — see [Windows](#windows) below. `git` and `git.mjs` are the
same policy in two languages, which means a rule added to one is missing from the other
until it is added there too. `test/wrapper-git.test.js` covers the Node one.

### `git` — read-only git

An allowlist of subcommands that only inspect a repository: `log`, `diff`, `show`,
`status`, `grep`, `blame`, `rev-parse`, `ls-files`, `cat-file` and friends. Everything
that writes objects, refs, the index, the working tree or the config is refused, and so
is everything that touches the network. `branch` and `tag` are pinned to `--list` and
`reflog` to `show`, which puts their destructive modes out of reach; `stash` is limited
to `list` and `show`, `worktree` to `list`, `remote` to `remote -v`.

The rest of the script is about the options, because git has a lot of ways to turn a read
into an exec:

- **Top-level options are refused outright, except one leading `-C <dir>`.** `-c` sets
  any config key — a pager, an alias, an external diff — and `--exec-path`, `--git-dir`
  and `--config-env` are no better. `-C` only changes directory, and reads are
  unrestricted, so `git -C ../other log` and `git -C <a clone> diff` work from
  anywhere; `run`'s own `cwd` stays inside the write roots. The one thing to know
  about reaching _any_ repository: git trusts a repository's own `.git/config`, and a
  diff or filter driver defined there runs when you diff or check status in it. Yours,
  and ones `clone` made, define none; one someone else put on your drive with its
  `.git` intact could.
- **Options that name a file to write or a program to run are refused**, including
  through abbreviations. Git expands any unambiguous prefix, so `--open-f=/bin/sh`
  really does reach `--open-files-in-pager`; the check compares prefixes in both
  directions rather than matching names.
- **Short options may not bundle a value**, since `-Sfoo` and the cluster `-vO` are the
  same shape. Write `-S foo`. Every letter has to be safe on its own, which is all of
  them except `-o` and `-O`.
- **The config keys that run programs are overridden on every call** — pager, editor,
  `diff.external`, `core.fsmonitor`, `gpg.program`, hooks path — so a repository that
  sets one does not get to use it. `--no-optional-locks` keeps a plain `status` from
  rewriting the index, so the read stays a read.
- **The `GIT_*` variables that name a program are unset**, `GIT_EXTERNAL_DIFF`,
  `GIT_SSH_COMMAND`, `GIT_ASKPASS`, the `GIT_CONFIG_*` family and `GIT_EXEC_PATH` among
  them. This is the list that matters most now that the child inherits your environment:
  `GIT_EXEC_PATH` names the directory git loads `git-log` and its other subcommands from,
  which makes it `--exec-path` by another route.

### `rg` — ripgrep without its exec flags

Much shorter than the git one, because ripgrep is very nearly inert already: it has no
flag that writes a file, and everything it produces goes to stdout. What it has is two
flags that hand it a program, and the wrapper is mostly those:

- **`--pre` and `--hostname-bin` are refused**, and `--pre-glob` with them, since it
  exists only to steer the first. `--pre` runs a command of your choosing on every file
  before searching it, which is general code execution wearing a search flag.
- **`--no-config` is passed on every call**, and `RIPGREP_CONFIG_PATH` is unset. A config
  file can contain `--pre` as easily as a command line can.
- **Everything after `--` is left alone**, so a pattern that looks like a flag is still
  searchable. Before it, an argument that merely resembles one of the refused flags is
  refused rather than reasoned about.

`-z`/`--search-zip` is deliberately left working. It runs a decompressor it finds on
`PATH`, choosing it by the file's extension rather than from anything in the arguments —
so what it can reach is `gzip`, `xz`, `zstd` and their handful of siblings, and never a
program the model named. Under `exec.inheritEnv: false` it narrows further, to whichever
of those you have linked yourself.

The `grep` and `find` tools are a different case: there tau runs the real `rg` itself,
and the model supplies only a pattern and a glob, which land after `--` or in the value of
a flag tau chose. tau passes `--no-config`, unsets `RIPGREP_CONFIG_PATH`, and never passes
`--pre`, so they get what the wrapper gets without needing it.

`test/wrapper-rg.test.js` covers the Node one.

## taujs

Models reach for a throwaway script constantly — parse this log, group those records,
pull the versions out of that lockfile — and under tau there is nothing to reach for.
A real interpreter would hand back general code execution, which is the one thing the
allowlist exists to prevent.

[`taujs/`](taujs) is the way out of that trade: a JavaScript interpreter built so that
it cannot write. Standard ES2023 is all there — regular expressions with named groups
and lookbehind, `JSON`, `Map`, `Set`, typed arrays, `Date`, `BigInt`, classes,
`async`/`await` — plus `read`, `readBytes` (whole file or a byte slice by offset and
length), `stat`, `readdir`, `walk`, `readlink`, `lines` (`.gz` and `.xz` files too),
`print`, `console`, `inspect`, `args` and `exit`, and a handful that only compute: `gzip`
and `deflate` with their inverses, `unxz`, `md5`/`sha1`/`sha256`, `crc32`/`adler32`, and
`TextEncoder`/`TextDecoder`. Nothing else. There is no function that creates a file, opens
a socket, starts a process, reads the environment or loads a module, because the engine's
host bindings are not compiled into the binary at all.

`tau --setup` builds and links it when cmake is around; doing it by hand is
[its own README](taujs/README.md#building). Once it is there:

```
run { command: "taujs", args: ["-e", "print(JSON.parse(read('package.json')).version)"] }
```

`read` wants the whole file in memory, which stops being reasonable around the size of
the log you actually wanted to search. `lines` is the same read one line at a time, and
holds only the line it is on:

```
run { command: "taujs", args: ["-e",
  "let n=0; for (const l of lines(args[0])) if (l.includes(' ERROR ')) n++; print(n)",
  "access.log"] }
```

Results come back on stdout and nowhere else, so a script prints what it worked out and
tau's own write tool puts it on disk under the usual check. That is what makes taujs
safe to link when `node` is not: it is not trusted to respect the write roots, it is
incapable of writing, whatever ends up in the script.

tau recognises the name and tells the model what it is, so linking it is the whole
setup. [`taujs/README.md`](taujs/README.md) has the rest — the limits, what the build
leaves out and why, and how the vendored engine is updated.

## Capturing output

There is no shell, so there is no `|` and no `>`, and without help the only way one
command's output reaches another is through the conversation: the model reads it, retypes
it into a file, and reads it back. That works for twenty lines and fails for twenty
thousand, both on cost and because a model retyping a large payload verbatim gets it
subtly wrong.

`capture` is the way across. Ask for it and the command's stdout goes to a file instead
of coming back whole:

```
run { command: "rg", args: ["--json", "TODO", "src"], capture: true }
```

```
rg --json TODO src exited with code 0

stdout was captured to /tmp/tau-4f9a.../1-rg.out (47.2 MB, 310204 lines)

first 30 lines:
...
```

The path is what the model does something with — usually hands it straight to the next
command, which is where `taujs`'s `lines` comes in, since the whole file never has to fit
anywhere:

```
run { command: "taujs", args: ["summarise.js", "/tmp/tau-4f9a.../1-rg.out"] }
```

What comes back from a captured run is the shape of the file and its first thirty lines,
which is enough to see that the command did what was wanted — that it matched something,
that the output is JSON and not an error page — without paying for the rest of it.

Some details that matter:

- **tau chooses the path, not the model.** That is what keeps this from being redirection
  by another name: nothing in the call names a destination, so it cannot be pointed at
  `~/.ssh/authorized_keys`. The directory is created under the OS temp directory on the
  first capture of a session, with a fresh random name, and it is never writable — it is
  on the same list as tau's own directory and the allowlist directory.
- **stderr is not in the file.** It comes back in the result as it always has. A capture
  file is data for another program to read, and a warning interleaved into it corrupts
  that quietly; a warning in the result is in front of you instead.
- **tau never deletes a capture file.** A path handed out an hour ago should still work
  an hour later, so cleanup is the operating system's job, the way it is for everything
  else in the temp directory. `/tau` prints the directory when you want to look, or to
  clear it out yourself.
- **`exec.maxCaptureBytes` is the only bound**, and it is set at 4 GB — high enough that
  it is a backstop against a runaway rather than a limit you work around. In practice
  `exec.timeoutMs` stops most things long before it.

## Network: `fetch` and `clone`

A model working on code wants the documentation for the library it is calling,
or the source of it, constantly. Two tools make that possible without handing over
a network client:

```
fetch { url: "https://raw.githubusercontent.com/owner/repo/main/README.md" }
clone { url: "https://github.com/owner/repo", branch: "v2" }
```

Each gives back a path and nothing else to do with: the fetched file or the cloned
directory, under the [capture directory](#capturing-output), never in the
workspace. A fetch also says its status, content type and size, and the final URL
if it was redirected. Neither tool takes anything that would turn it into a
general client — no method, no headers, no body, no git options.

The goal is not to keep the model off the network. It is that nothing it does there
is destructive or leaks what it has read, and the shape of both tools follows from
that:

- **A fetch is a GET, carrying a Chrome user agent and nothing else.** No cookies,
  no `Authorization`, no `Referer`, no proxy. A URL with `user:password@` in it is
  refused. Redirects are followed by tau, up to five, so each one is checked like
  the original.
- **A clone is anonymous, shallow, and http(s) only.** It runs the real `git` off
  your `PATH` — not the read-only wrapper — with none of your git configuration:
  no credential helper quietly using your GitHub token, no `insteadOf` turning https
  into ssh and your agent, no global hooks or filters. `ext::`, `file://` and ssh are
  refused at the protocol level, redirects are not followed, submodules are never
  fetched, and symlinks are checked out as plain files. Only the URL and an optional
  branch or tag come from the model, after `--` and in the `=` form.

### Hosts, and asking

Every request is to a _host_ — the name or IP address in the URL, plus `:port`
when it is not the scheme's default. The ones on `net.allowHosts` go through without
asking; by default that is GitHub (including the hosts its downloads redirect to)
and the main package registries. The ones on `net.denyHosts` are refused without
asking. For anything else, tau asks:

```
? fetch wants to reach a host that is not on your allowed list: docs.example.com

  GET https://docs.example.com/guide/install.md
  1) Allow once
  2) Allow docs.example.com for this session
  3) Always allow docs.example.com (adds it to config.json)
  4) Deny
  5) Always deny docs.example.com (adds it to config.json)
  press 1-5, or Esc to deny · 57s
```

An IP address is a host like any other. `localhost`, `192.168.1.5:8080` and
`169.254.169.254` are not on the list, so they are asked about, and denying one you
do not recognise is the whole of the protection against the model poking at your
own network.

The two "Always" answers write to `config.json` for you, keeping everything else in
it as it was. A plain "Deny" holds for the rest of the session, so you are not asked
twice.

**A URL that looks like it is carrying data is asked about too**, wherever it is
going: a long run of base64 or hex in the path or query, something shaped like a
key or token, a hostname long enough to be a DNS tunnel. Only once or deny, for
that request alone. This is a speed bump rather than a wall — a model patient enough
to send a secret forty characters at a time gets past it — but the careless shape
is the one a prompt-injected model actually produces, and this puts it in front of
you first. Query strings are otherwise sent as written: `?raw=true` and
`?per_page=100` are ordinary, and data fits in a path just as well.

**Nobody answering is not the same as no.** Each question waits
`net.askTimeoutMs` (a minute) and then gives up, and the model is told that you
did not answer rather than that you refused: that you have probably stepped away,
that it should carry on with what does not depend on the request, and that it
should say at the end what is waiting for you. A session you walked away from
stalls for a minute per unlisted host, and then gets on without them. Under
`tau -p` there is nobody to ask, and unlisted hosts are simply not reached.

## Search

`search` lets the model look things up on the web through your own browser, with you
deciding each time what it gets to see. It is off until you turn it on:

```
/search enable
```

That sets `search.enabled` in `~/.tau/config.json` (asking again changes nothing) and
opens a page, `~/.tau/search-setup.html`, with a **tau-grab** button to drag onto your
bookmarks bar. That is the whole setup. `/search setup` brings the page back,
`/search disable` turns search off again, and `/search` says which it is.

When the model searches:

1. tau opens a Google search for the query in a new tab.
2. You look at the results, and if you are happy to hand them over, click tau-grab.
3. The bookmarklet sends the titles, links and snippets on the page to tau on a local
   port, and the tab closes.
4. The model gets them as text. To read one of the pages it uses `fetch`, which goes
   through the [host rules](#hosts-and-asking) like any other fetch.

Ignore the tab, or press Esc in tau, and the model gets nothing. If nobody clicks within
two minutes the search fails, and the model is told to say so rather than try again.
The first click may make your browser ask whether google.com can connect to apps on
this device: that is tau-grab reaching tau, so allow it.

**Several tau sessions at once.** The bookmarklet has the port baked in, so only one process can
be listening on it. There is no daemon for this. A tau with a search waiting holds the
port, and lets it go when nothing is left waiting. A tau that finds the port taken hands
its search to the one holding it, which opens the tab and routes the results back by the
search id in the Google URL. If the holder exits mid-search, the other tau takes the port
and opens the search again.

Search is not available under `tau -p`: there would be nobody at the browser.

## Windows

The allowlist directory is `%USERPROFILE%\taubin`, and everything above still holds, but
what you can put in it is narrower:

- **Link the file, extension and all.** `mklink %USERPROFILE%\taubin\rg.exe C:\path\to\rg.exe`
  wants Developer Mode on or an elevated prompt; copying the file in works just as well
  if neither is convenient. The name in the directory is the name the model calls, so
  this one is `rg.exe`, not `rg`.
- **An entry with no extension will not run.** Windows starts an image, not a shebang
  line, so a POSIX script named `git` is not something it can launch. Wrappers meant for
  Windows carry an extension, and the model calls them by it.
- **`.mjs`, `.cjs` and `.js` entries run under Node**, started with the same node tau is
  running on, so there is nothing to find or install. Arguments go straight into `argv`
  with no shell and no cmd in between, and node reads none of its own options out of
  them. This is the good way to write a wrapper with a policy in it: `wrappers/git.mjs`
  is the read-only git policy in a language that can express it.
- **`.bat` and `.cmd` entries are launched through `cmd /d /s /c`**, because they are not
  images either and Node refuses to spawn one without a shell. Arguments are escaped for
  both of cmd's parses on the way in, so `& | < > ^ %` quotes and backslashes reach the
  program verbatim — the model still gets an argument array, not a shell. `/d` skips
  whatever `AutoRun` is set in the registry. Prefer `.mjs` unless you specifically need
  cmd.
- **There is no executable bit.** Every file reads as executable on Windows, so being in
  the directory at all is the whole allowlist decision. Keep data files out of it.

So the read-only git looks like this, and the model calls it as `git.mjs`:

```bat
mklink %USERPROFILE%\taubin\git.mjs C:\work\tau\wrappers\git.mjs
```

A link points at the file it was made from, so linking a wrapper straight out of this
repo means editing the repo edits the allowlisted command. That is usually what you want.

It is also safe, and for the ordinary reason rather than a special one. A session's write
roots are the directory you pointed it at; this repository is not one of them and neither
is the allowlist directory, so there is nothing a model under tau can do to reach either
end of the link. It cannot edit the wrapper, and it cannot replace the entry pointing
at it.

## Configuration

`~/.tau/config.json`. Only the `model` block is required. Every other field has a strict
default, and a malformed file falls back to those defaults rather than to something more
permissive.

```json
{
    "model": {
        "name": "qwen",
        "endpoint": "http://localhost:8080/v1",
        "contextLength": 131072,
        "maxTokens": 32768,
        "apiKey": "",
        "apiKeyEnv": "",
        "extraBody": {}
    },
    "binDir": "~/taubin",
    "writeRoots": ["."],
    "denySegments": [".git", ".pi", ".agents"],
    "exec": {
        "timeoutMs": 120000,
        "maxOutputBytes": 100000,
        "maxOutputLines": 2000,
        "maxCaptureBytes": 4294967296,
        "inheritEnv": true,
        "passEnv": ["HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TZ", "TMPDIR"],
        "env": {}
    },
    "net": {
        "enabled": true,
        "allowHosts": ["github.com", "raw.githubusercontent.com", "..."],
        "denyHosts": [],
        "askTimeoutMs": 60000,
        "timeoutMs": 120000,
        "maxFetchBytes": 104857600
    },
    "search": {
        "enabled": false,
        "port": 27183
    }
}
```

- **`model.name`**, **`model.endpoint`** and **`model.contextLength`** — what to ask
  for, where, and how much it can hold. The endpoint is the OpenAI-compatible base URL,
  the part before `/chat/completions`. `--model`, `--endpoint` and `--context` override
  them for one run.
- **`model.maxTokens`** — the cap on one response. Left to the server if absent.
- **`model.apiKey`** or **`model.apiKeyEnv`** — a bearer token, or the name of the
  environment variable holding one. Local servers usually want neither.
- **`model.extraBody`** — merged into every request as written, for whatever a
  particular server wants: `{ "chat_template_kwargs": { "enable_thinking": false } }`,
  a temperature, a seed. tau has no per-server settings of its own; this is where they
  go.
- **`binDir`** — where allowed commands are linked from. It must live outside every write
  root; if it does not, tau disables execution entirely and says so, because an allowlist
  the model can add to is not an allowlist.
- **`writeRoots`** — directories the model may write into. Defaults to the session's working
  directory. Setting this _replaces_ the default rather than adding to it.
- **`denySegments`** — path segments that stay read-only at any depth inside a write root.
  `.git` because hooks are code; `.pi` and `.agents` because they configure other agents
  you may still run in the same trees.
- **`exec.maxCaptureBytes`** — the ceiling on one [capture](#capturing-output) file. A
  different kind of limit from `maxOutputBytes` and `maxOutputLines` above it: those keep
  a command's output from swamping the conversation, this one only keeps a runaway from
  filling the disk, so it is set where a mistake is still caught and a real log is not.
- **`exec.inheritEnv`** — whether an allowed command inherits tau's environment. True by
  default, which is the one default here that is not the strict one; see [what the child
  process gets](#what-the-child-process-gets) for why, and for when to turn it off.
- **`exec.passEnv`** — the variables carried over when `inheritEnv` is false. Ignored
  otherwise.
- **`net.enabled`** — false takes [`fetch` and `clone`](#network-fetch-and-clone)
  away entirely.
- **`net.allowHosts`** and **`net.denyHosts`** — hosts reached, and refused, without
  asking: `example.com` for that host alone, `*.example.com` for everything under it,
  `host:port` off the default port. Deny wins when a host is on both. Setting
  `allowHosts` replaces the built-in list, and the first "Always allow" writes the
  built-in list out along with the new host so nothing is dropped. A `denyHosts`
  that is not a list of strings turns the network off rather than being ignored.
- **`net.askTimeoutMs`** — how long a question waits before it counts as nobody there.
- **`net.timeoutMs`** and **`net.maxFetchBytes`** — bounds on one fetch or clone,
  not counting time spent waiting on a question.
- **`search.enabled`** — the [`search`](#search) tool. `/search enable` and
  `/search disable` set it for you.
- **`search.port`** — the local port tau-grab sends results to. It is baked into the
  bookmarklet, so after changing it run `/search setup` and drag the new button over
  the old one.

The config is read from your home directory and never from the project, because the model
can write in the project — a project-local policy file would be a policy the model edits.
For the same reason **all of `~/.tau/`** and `binDir` are never writable, whatever the
write roots say: `~/.tau` holds the config, which is how the policy gets rewritten rather
than worked within, and the session transcripts, which a model that could edit them could
use to rewrite what it had been told. The capture directory is on that list too — its
contents are how one command's output reaches the next, so a session that could rewrite
one could launder a result past you.

tau's own source is not on that list, and does not need to be. The write roots already
answer the question: work anywhere else and this repository is not a root, so it is safe
by not being one; work inside it and editing it is the whole reason you are there.

## What the child process gets

`run` hands the child your environment as it is. `PATH` included, `TERM` included,
everything; `exec.env` is applied last and wins over any of it.

The reasoning: `~/taubin` is the whole execution decision, and anything linked there was
linked on the understanding that it can do what that program can do — a wrapper in it is
already allowed to run whatever it likes. Starving it of `PATH` does not take that back; it
only makes ordinary wrappers fail in confusing ways. Reads are unrestricted too, so an
environment variable is not somewhere the model could not have looked anyway. And the model
cannot _set_ any of this: `run` takes a command and an argument array and no environment.

**`~/taubin` is not on that `PATH`, on purpose.** It is the table `run` resolves a
command name against — the tool joins the directory with the name it was given and never
consults `PATH` at all — and that is the entirety of its job. What a script finds once it is
running is a separate question, and the answer is your `PATH`, because what your scripts do
is your decision. Prepending it would also mean a wrapper that calls `git` found _itself_,
which is a hazard every script in the directory would then have to know about.

The one consequence worth stating plainly: **a variable can be a credential rather than a
fact.** `SSH_AUTH_SOCK` is the sharp one. It is not something to read — its value is a
socket path that tells you nothing — it is the ability to have your `ssh-agent` sign a
challenge, which is the whole of authenticating as you. The key on disk is encrypted and
useless to a reader; the agent holds the decrypted one. So this is the case that does not
follow from "reads are unrestricted anyway," and it reaches any allowed command that can
open a unix socket. It costs nothing while nothing in `~/taubin` speaks ssh — the read-only
`git` wrapper does not, having no networked subcommand and unsetting `GIT_SSH*` besides —
but linking the real `ssh` or the real `git` hands over your agent. `exec.env` can pin it
out without giving up inheritance:

```json
"exec": { "env": { "SSH_AUTH_SOCK": "" } }
```

### `exec.inheritEnv: false`

Setting it builds the environment from scratch instead: `PATH` is `~/taubin` alone,
`TERM=dumb`, and only the variables named in `passEnv` are carried over — by default
`HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `TZ` and `TMPDIR`. On Windows the default list
also carries `SystemRoot`, `windir`, `SystemDrive`, `ComSpec`, `PATHEXT`, `USERPROFILE`,
`USERNAME`, `APPDATA`, `LOCALAPPDATA`, `TEMP`, `TMP`, `NUMBER_OF_PROCESSORS` and
`PROCESSOR_ARCHITECTURE`, without which most programs there fail in ways that are hard to
read. Setting `passEnv` yourself replaces the whole list, Windows names included; it is
ignored entirely while `inheritEnv` is true.

Worth it in two cases. If you link real binaries rather than wrappers, the narrow `PATH` is a
real second line: `find -exec sh -c` and `fd -x` have to find `sh` before they can run it, and
under this setting there is nowhere to find it. And if tau's environment holds a credential you
would rather no allowed command could use, this is the setting that keeps it out — bearing in
mind that `jq -n env` prints the environment, and `jq` is on the inert list above.

Either way:

- stdin is closed, so nothing sits waiting for input. Nothing is piped in either: a
  command that only reads stdin has no way to be fed, and the way output travels between
  commands is [capture](#capturing-output) and a path.
- The command runs in a session of its own, and is killed as a process group on timeout or
  when you press Esc — killing just the child would leave its children running and holding
  the pipes. The session also means no controlling terminal, so an allowed command cannot
  open `/dev/tty` to reach the terminal you are sitting at. Windows has neither, so the
  tree is killed with `taskkill /T` there instead.

Output is capped by bytes and lines, and the model is told when it was truncated. A run
that asked to [capture](#capturing-output) writes its stdout to a file as well, and gets
back the path and the first lines rather than the whole thing; that file is bounded only
by `exec.maxCaptureBytes`.

## What tau is not

tau is a policy inside one process. It is not an OS sandbox. Specifically:

- **The commands you allow are trusted completely.** Once `git` runs, it runs as you, with
  your files. tau decides _what_ may start, not what it does afterwards.
- **Reads are unrestricted by design, and the network is not closed.** A model that can
  read `~/.ssh` and then reach a host can move data out — through `fetch` to a host
  you allowed, or through anything in `~/taubin` that talks to the network. tau asks
  before any host you have not listed and flags the obvious shapes of data in a URL,
  which catches the careless attempt, not a patient one. If that matters for your threat
  model, set `net.enabled` to false and do not link a network tool.
- **An allowed host is trusted with its name.** tau decides by the host in the URL and
  lets the system resolve it, so a name you allowed that resolves to `127.0.0.1` reaches
  `127.0.0.1`. The built-in list is hosts where that is not a realistic concern.
- **There is a narrow write race.** `write` and `edit` check the path, create its
  directory, check again, and open the file without following a symlink at its last
  step. What is left is a directory swapped for a link between the second check and the
  open, which needs an allowed command that can make symlinks, running at the same time.
- **`taujs` rests on the engine being sound.** It has no function that writes, so there is
  no policy to get wrong — but it is an interpreter running attacker-chosen source, and a
  memory-safety bug in quickjs would be a way out that no amount of curation upstream of it
  would catch. That is a much higher bar than a forgotten `os.execute`, which is why the
  batteries are the engine's rather than something linked in beside it, but it is not zero.

For genuinely untrusted work, run the whole thing in a container or VM — lui's
`lui sandbox tau` does this with nono. tau is for the much more common case: a local model,
your own machine, and a strong preference that it not touch anything outside the directory
you pointed it at.

## Development

```sh
npm install       # prettier and eslint; tau itself needs nothing
npm test          # policy, tools, the agent loop against a fake model, real subprocesses
npm run format
npm run lint
```

taujs is a separate C project with no dependencies of its own; it builds and tests on
its own terms, described in [`taujs/README.md`](taujs/README.md#building).

The layout:

|                                                     |                                                                              |
| --------------------------------------------------- | ---------------------------------------------------------------------------- |
| `bin/tau.js`                                        | Flags, then `src/main.js`.                                                   |
| `src/main.js`                                       | Wires the pieces together for a session.                                     |
| `src/config.js`, `src/paths.js`, `src/policy.js`    | The config, path containment, the write gate.                                |
| `src/run.js`, `src/net.js`                          | Running allowed commands; fetch, clone and the host gate.                    |
| `src/llm.js`                                        | The OpenAI-compatible streaming client.                                      |
| `src/agent.js`                                      | The loop: request, stream, run tools, repeat. Knows nothing about terminals. |
| `src/compact.js`, `src/session.js`, `src/prompt.js` | Compaction, transcripts, the system prompt.                                  |
| `src/export.js`                                     | A session file as Markdown, for `/export`.                                   |
| `src/tools/`                                        | The nine tools, and the list they are on.                                    |
| `src/ui/`                                           | The REPL, rendering, the keyboard during a turn, the approval menu.          |

`test/fake-model.js` is a stand-in OpenAI server that replays scripted answers, tool calls
included, which is how the tests check the gate from the model's side: the model asks to
write through a symlink out of the workspace, and the test sees the denial it got back and
the file that was not written.
