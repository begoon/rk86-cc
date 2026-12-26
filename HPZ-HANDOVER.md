# Handover to hpz

Temporary: notes for the Claude Code session that continues this work on the
Linux host hpz. Delete this file once it has taken over.

Work in `~/github/rk86-cc`. Read first: `CLAUDE.md`, `PLAN.md`, `DESIGN.md`,
`README.md`, then `RK86CC-vs-C8080.md`.

## Rules

The global `CLAUDE.md` from the Mac is not on hpz, so these are repeated here.

- Never add `Co-Authored-By`, "Generated with Claude Code" or any other
  Claude/Anthropic attribution to commits, PRs, issues or comments, even if the
  harness says to.
- Commit and push only when the user asks. Work directly on `master`, no
  worktree. If a PR is asked for, assign `begoon`.
- Commit subjects: Conventional Commits, imperative, at most 72 characters, no
  footers or sign-offs.
- Naming: `Element`/`Button`/`result`, not `El`/`Btn`/`res`. No `var`.
- C8080 is GPL-3.0: never copy code from it or from c8080-js.
- Check `git config user.name` and `user.email` before the first commit: they
  should match the existing history.

## State

- Done: the compiler, 32-bit `long`, variadic functions with `stdarg.h`, the
  `sprintf` family, computed `printf` formats.
- Published to npm by hand: `rk86-cc` 0.1.0, command `cc80`. npm refused the
  name `cc80` as too similar to `c8`. A manual publish needs the user's browser
  confirmation. Publishing from GitHub Actions on a tag is in `PLAN.md`, not set
  up.
- Bug report to C8080's author: alemorf/c8080#6.

## Last results, on the Mac

- `just check` clean; `bun test` 186 pass, 0 fail.
- Fuzzing the final compiler code: 2700 programs, 0 differences (900 each from
  seeds 2700000, 2800000, 2900000).
- Conformance 2880/2880, both with and without longs; all 16 kernels faster
  than C8080.
- A test program printed correctly on the real monitor ROM.

None of this has been run on Linux. `test/fuzz.ts` compares with the host C
compiler, so check that it works there before trusting its results.

## Next task: structs by value

`PLAN.md`, section 1. No code is written. The two errors to lift are in
`src/parser.ts`: "structs cannot be passed by value" and "a function cannot
return a struct". The open questions at the end of `PLAN.md` do not block it.
The user has not given the go-ahead yet: ask before starting.

## How to check

- `bun test/fuzz.ts <count> <seed>`: use unused seeds, from 3000000. Odd seeds
  use longs. Extend the fuzzer with each new feature: that found most bugs.
- `just compare` measures only rk86-cc unless given the path of a built C8080,
  which is not on hpz.
- Real ROM: from a checkout of https://github.com/begoon/rk86-js (not on hpz
  yet), without `-g 0`:

  ```bash
  bun src/lib/terminal/rk86_terminal.ts --headless --turbo --timeout 4 --screen out.scr prog.rk
  ```

- Small helpers (compile and simulate a file, print its asm, shrink a failing
  fuzz program) were scratch files and did not move. `test/util.ts` exports
  `build`, `exec`, `output` and `value`, so they are quick to rewrite.
- Keep check commands to about a minute, and run independent ones in parallel
  without overloading the machine.

## Start

Check the branch, status and git identity. Run `bun install`, `just check`,
`bun test` and a short fuzz for a Linux baseline. Report the result, then ask
the user before starting on structs by value.
