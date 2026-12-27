# rk86-cc: what to do next

Each step ends with unit tests, fuzzing on unused seeds, a run on the real monitor ROM, updated docs and its own commit.

## 1. Structs by value (done)
- `src/struct.ts`; the calling convention is in `DESIGN.md`.
- Left for later: a local that is only returned could live in the caller's result instead of being copied there.

## 2. Small language gaps (done)
- `_Static_assert` (also `static_assert`) and compound literals.
- Bit-fields: only if a real program needs them.

## 3. Library (done)
- `malloc`, `free`, `calloc`, `realloc` in `stdlib.h`; the compiler marks where the heap starts with `__heap`. The stack reserve is `MALLOC_RESERVE` (256), which a program may define.
- `strncpy`, `strncmp`, `strrchr`, `strstr`, `memchr`, `atol`, `strtol`, `qsort` (a Shell sort: no recursion).

## 4. Smaller and faster code (done)
- One division for `/` and `%` on signed values and on longs (`__sdivmod`, `__ludivr`, `__lsdivr`).
- The `printf` interpreter with longs divides by the base a byte at a time: `sprintf` with `%ld` went from 1684 bytes to 1161 (C8080: 1222).
- Struct copies of up to 8 bytes are unrolled, and up to 16 between fixed addresses go a word at a time, when that is cheaper than `__copy`.

## 5. Proof on real programs (done)
- One complete game: `examples/lantern.c` (done). What it uncovered:
  - a struct member could not be initialized from a struct value, as in `{ f(), 7 }` (fixed);
  - `memset`, `memcpy`, `memmove` and struct copies took 46 to 58 T-states a byte, now 27 to 39;
  - `x < w - 1` on bytes called the signed comparison; it now compares `x + 1 < w` without the sign.
  - a struct of one or two bytes, such as a position, went through memory to and from every call; it travels in registers now.
- GitHub Actions: type check, unit tests and a short fuzz run on every push (done: `.github/workflows/ci.yml`, 400 fresh seeds a run from 10000000 + 1000 × the run number).
- Publish npm releases from GitHub Actions on a tag, as the `rk86` package does (done: `.github/workflows/publish.yml`, `RELEASING.md`; 0.1.0 was published by hand).
- Add a compiled example to the rk86.ru catalog (done: lantern.rk, under «Игры»; the playground is at rk86.ru/cc).

## 6. Tune on Lantern
- Profile the Lantern demo in the simulator: T-states per function, and the hottest loops.
- Improve the code generator where that code is weak; Lantern's size and speed are the measure, and the host comparison keeps the game the same.
- The first profile: `flood` 25% of the demo, `draw` 17%, `lit_row` 13%, `lit_wall` 6%. Done so far (Lantern 7720 → 7567 bytes, the demo 5.2% faster):
  - where paths join, places equal on every path keep one value, so a variable stored in each branch and read after the join is neither stored nor read (`strings` 12% faster, `sieve` 4%);
  - a byte plus a constant compared with another, as in `x < w - 1`, takes 8 bits and the carry instead of a 16-bit subtraction.
  - a register copied only to be read, as in `mov d,b; mov e,c; ...; sub e; sbb d`, is read where it is (`sub c; sbb b`);
  - `*p++` of a word reads it and moves `p` on in one pass, instead of moving `p` first and stepping back.
  - a base plus an index computed again, as in `d[i] ... d[i - 1]`, is taken from the pair that still holds the sum.
- Found on the way by the fuzzer: a `switch` case ending in a call could crash the compiler (0.2.0 has the bug); fixed.
- Tried and dropped: the `offset[k]` loop in `flood` as a pointer loop is 3.6% slower (a pointer in memory costs more than a byte counter in B); unrolled it is 6% faster but 151 bytes bigger.
- Left: only B, C and BC hold variables, so `flood` keeps `i`, `j` and its pointers in memory; `a[i]` with `i` counting adds the base on every pass.

## 7. Release 0.3.0
- Publish what has landed since 0.2.0: structs of one or two bytes in registers, the browser playground, syntax colouring. `just bump`, `just tag`, and the publish workflow does the rest (`RELEASING.md`).

## 8. A struct result in place
- The leftover from step 1: a local that is only returned lives in the caller's result, through the hidden pointer, instead of being copied there.
- Measure first: on the 8080 a fixed address is cheaper than a pointer, so this may only pay for large structs or few field accesses.

## 9. A second real program
- Another complete program, a utility or a game, to find gaps the way Lantern did; then add it to the examples and to the rk86.ru catalog.

## Not planned
- `long long`, `float`, and other machines: large, and of little use on the RK86.

## Open questions
- Is this order right, or should the game (5) come straight after structs, to steer the rest?
