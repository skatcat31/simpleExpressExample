# AGENTS.md

Guidance for AI agents (and humans) working in this repository.

## What this repository is

An example library of applications built with SimpleExpress. Each example
lives in its own top-level folder (e.g. `petshop/`) and is a fully standalone
npm project: its own package.json, dependencies, tests, and configs. The root
holds only shared items: this file, `README.md`, `.gitignore`, and
`.github/` workflows.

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
- Expose standard npm scripts (`test` and `test:coverage`) and commit a
  `package-lock.json` — CI discovers example folders automatically and
  relies on these.
- Add a one-line entry with a link to its README in the root `README.md`.

## Commit signing (AI coders)

Every commit in this repository — human or AI — must be SSH-signed. The
signing config lives in the user's global git config (`commit.gpgsign=true`,
`gpg.format=ssh`, `user.signingkey` pointing at an ed25519 key), and GitHub
verifies the resulting signatures.

- Never bypass signing: do not commit with `--no-verify` expecting it to skip
  signatures, and never disable or override `commit.gpgsign`, `gpg.format`,
  or `user.signingkey` to make a commit "easier". If signing fails, stop and
  report it — an unsigned commit is a broken commit here.
- AI-authored commits are signed with the same configured key as the human's;
  the signature attests that the repository owner pushed the change, not that
  they typed every line. Authorship is attributed in the message instead:
  AI agents add a trailer naming the tool and model, e.g.
  `Co-Authored-By: OpenCode (model-id, provider) <noreply@opencode.ai>`.
- Do not claim human authorship for AI-generated work, and do not invent
  `Co-Authored-By` trailers for work an AI did not do.