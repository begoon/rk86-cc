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

## 5. Proof on real programs
- One complete game: `examples/lantern.c` (done). What it uncovered:
  - a struct member could not be initialized from a struct value, as in `{ f(), 7 }` (fixed);
  - `memset`, `memcpy`, `memmove` and struct copies took 46 to 58 T-states a byte, now 27 to 39;
  - `x < w - 1` on bytes called the signed comparison; it now compares `x + 1 < w` without the sign.
  - a struct of one or two bytes, such as a position, went through memory to and from every call; it travels in registers now.
- GitHub Actions: type check, unit tests and a short fuzz run on every push (done: `.github/workflows/ci.yml`, 400 fresh seeds a run from 10000000 + 1000 × the run number).
- Publish npm releases from GitHub Actions on a tag, as the `rk86` package does (done: `.github/workflows/publish.yml`, `RELEASING.md`; 0.1.0 was published by hand).
- Add a compiled example to the rk86.ru catalog (done: lantern.rk, under «Игры»; the playground is at rk86.ru/cc).

## Not planned
- `long long`, `float`, and other machines: large, and of little use on the RK86.

## Open questions
- Is this order right, or should the game (5) come straight after structs, to steer the rest?
