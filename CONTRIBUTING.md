# Contributing

Thanks for your interest! This repository is an example library: each
top-level folder is a **standalone npm project** built with
[SimpleExpress](https://www.npmjs.com/package/simpleexpress). The root holds
only shared items (`README.md`, `AGENTS.md`, `LICENSE`, `.github/`); everything
else lives inside an example folder.

## Ground rules

- **Each example is independent.** Its own `package.json`, lockfile, tests,
  and configs. Do not share code between examples or couple changes across
  them; evaluate, change, and test one example at a time.
- **Run everything from inside the example folder** (`cd petshop && npm test`).
  Nothing at the root is installable or runnable.
- **Every example exposes the standard scripts**: `test`, `test:coverage`,
  `lint`. CI discovers example folders automatically (any top-level folder with
  a `package.json`) and relies on these scripts plus a committed
  `package-lock.json`.

## Quality gates

Each example must pass all of these before a change is mergeable:

1. `npm test` — `node --test`; every test green.
2. `npm run test:coverage` — c8 with **90% thresholds on all four metrics**
   (statements, branches, functions, lines). New code needs tests, not
   threshold edits.
3. `npm run lint` — ESLint 9 flat config (`eslint.config.js`), minimal
   recommended ruleset. Fix findings; don't suppress them wholesale.

CI runs the full matrix on pull requests and pushes: tests on Node 20/22/24,
a coverage job, and a lint job, per discovered example.

## Commit conventions

- Subject prefixes in use: `FEAT:`, `FIX:`, `REFACTOR:`, `HARDEN:`, `DOCS:`,
  `CHORE:`, `CI:`, `TEST:`. Keep subjects short and specific.
- **AI-assisted commits must be attributed** with a `Co-Authored-By` trailer
  identifying the tool that did the work, per root `AGENTS.md` — e.g. for
  OpenCode:
  `Co-Authored-By: OpenCode (<model>, <provider>) <noreply@opencode.ai>`.
  Never claim human authorship for AI-generated work, and never borrow a
  trailer convention that doesn't belong to the tool.
- Commit signing is optional. If your global git config signs commits, keep
  it; signing must never block or complicate a commit.

## Adding a new example

1. Create a new top-level folder as a standalone project: `package.json`
   (with the standard scripts), a committed `package-lock.json`, `README.md`,
   tests, and an `eslint.config.js`.
2. Add a one-line entry with a link to its README in the root `README.md`.
3. CI picks it up automatically — no workflow edits needed.

## License

By contributing, you agree that your contributions are licensed under the
repository's [MIT license](LICENSE).