# rk86-cc: what to do next

Each step ends with unit tests, fuzzing on unused seeds, a run on the real monitor ROM, updated docs and its own commit.

## 1. Structs by value
- **Arguments:** the caller passes the struct's address like any pointer; the callee copies it into its own variable on entry. This also covers recursion and calls through pointers.
- **No copy** when the callee only reads the parameter and nothing it does can change the original.
- **Results:** the caller passes a hidden address for the result, first in the argument order. `x = f(x)` goes through a temporary unless writing straight into `x` is provably safe.
- **Also:** `f().field`, `return cond ? a : b`, and a struct result passed straight to another call. Structs in `...` stay an error.
- **Work:** `parser.ts` (lift the two errors), a new pass before `long.ts` that rewrites everything to pointers and copies, struct functions in `test/fuzz.ts`.

## 2. Small language gaps
- `_Static_assert`, then compound literals `(struct P){1, 2}`, which are most useful once structs can be passed.
- Bit-fields: only if a real program needs them.

## 3. Library
- `malloc`, `free`, `calloc`, `realloc`: a first-fit free list with merging, from the end of the program's variables up to a stack reserve; linked only when used.
- Missing string functions: `strncpy`, `strncmp`, `strrchr`, `strstr`, `memchr`; then `atol`, `strtol`, `qsort`.

## 4. Smaller and faster code
- One division for `/` and `%` on signed values and on longs.
- Shrink the `printf` interpreter: `sprintf` with `%ld` is 1684 bytes, C8080's is 1222.
- Faster block copy for structs: unrolled for small sizes, instead of the byte loop in `__copy`.

## 5. Proof on real programs
- Write or port one complete game, then fix what it uncovers. So far only small examples have been compiled.
- GitHub Actions: type check, unit tests and a short fuzz run on every push.
- Publish npm releases from GitHub Actions on a tag, as the `rk86` package does (0.1.0 was published by hand).
- Add a compiled example to the rk86.ru catalog.

## Not planned
- `long long`, `float`, and other machines: large, and of little use on the RK86.

## Open questions
- Is this order right, or should the game (5) come straight after structs, to steer the rest?
- Should `malloc` keep a fixed stack reserve (say 512 bytes) or one set by a compiler option?
