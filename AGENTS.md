# AGENTS.md

Guidance for AI agents (and humans) working in this repository.

## What this repository is

An example library of applications built with SimpleExpress. Each example
lives in its own top-level folder (e.g. `petshop/`) and is a fully standalone
npm project: its own package.json, dependencies, tests, and configs. The root
holds only shared items: this file, `README.md`, `CONTRIBUTING.md`, `LICENSE`,
`.gitignore`, and `.github/` workflows.

## Working on an example

- Treat each example folder as an independent project. Evaluate, change, and
  test one example at a time.
- Do not couple changes across examples, share code between them, or
  restructure one to fit another.
- Run installs, tests, and scripts from inside the example's own folder.
- Exception: package and library maintenance changes — dependency bumps,
  security updates, shared tooling, CI workflow maintenance — may apply to
  all examples at once.

## Adding a new example

- Create it as a new standalone top-level folder.
- Expose standard npm scripts (`test`, `test:coverage`, and `lint`), commit an
  `eslint.config.js`, and commit a `package-lock.json` — CI discovers example
  folders automatically and relies on these.
- Add a one-line entry with a link to its README in the root `README.md`.

## Commit attribution (AI coders)

AI-assisted commits must be attributed in the message with a
`Co-Authored-By` trailer identifying the tool that did the work. The
trailer's email must be one valid for that tool's own convention — never
borrowed from another tool:

- OpenCode: `Co-Authored-By: OpenCode (<model>, <provider>) <noreply@opencode.ai>`
- Claude Code: `Co-Authored-By: Claude <noreply@anthropic.com>`
- GitHub Copilot: `Co-Authored-By: Copilot <175728472+Copilot@users.noreply.github.com>`
- Other harnesses/agents: use their documented trailer convention; if you
  can't find one, ask rather than guess.

Keep the model/provider detail where the tool's convention supports it so
attribution stays precise.

- Do not claim human authorship for AI-generated work, and do not invent
  `Co-Authored-By` trailers for work an AI did not do.

Signing is optional: the owner's global git config SSH-signs commits
(`commit.gpgsign=true`, ed25519 key) and GitHub shows them Verified, but an
unsigned commit is not broken and signing must never block or complicate one.
Never disable or override the global signing config. Bot-generated commits
(Dependabot, CI) are exempt — their bot identity is the attribution.

## API Architecture & Domain File Organization (`simpleexpress`)

Express 5 apps in this repo organize code **vertically by business domain
inside `routes/`** using `simpleexpress` directory entries (`<domain>/index.js`)
and recursive `createApp(Router(), ...)` mounting — never separate top-level
`/controllers`, `/services`, or `/schemas` folders. Domain logic is colocated
with its domain (`*.service.js`, `*.schema.js`, `*.test.js`) alongside
per-domain `routes/` and `middleware/` folders.

The full rules — directory tree, naming conventions, route patterns, and mount
mechanics — live in the `simpleexpress-domain-architecture` skill at
`.agents/skills/simpleexpress-domain-architecture/SKILL.md` (mirrored at
`.claude/skills/`). That skill is the source of truth; load it whenever
scaffolding, refactoring, or reviewing routes.
