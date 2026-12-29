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

## 7. Release 0.3.0 (done)
- What landed since 0.2.0: structs of one or two bytes in registers, the faster code of step 6, the `switch` crash fix, the browser playground with syntax colouring.

## 8. A struct result in place (done, differently)
- Measured first, on six small functions. `p = f(...)` with a global `p` copied the result twice: from the local in `f` to a temporary of the caller, and from there to `p`.
- Dropping the second copy won everywhere: 3 to 36% faster, and 12 to 24 bytes smaller. The caller now passes the destination itself (`DESIGN.md` says when it cannot).
- Dropping the first one, by building the local through the hidden pointer, was the original idea. It is mixed: a 64-byte buffer filled by `memset` takes less than half the time, but a loop over the fields is 53% slower and 42 bytes bigger, and `p = f(p)` would need the temporary back. Not done.

## 9. A second real program
- Tally, a spreadsheet: `examples/tally.c` (done). `test/examples.test.ts` compares it with the host build, screen by screen. What it uncovered:
  - a flexible array at the end of a struct, `char text[]`, was refused (fixed);
  - there was no `ctype.h` (added);
  - no wrong code: 600 random sessions of 25 commands, matched the host.
- Weak code it showed (both done; Tally 12490 → 12323 bytes, Lantern 7567 → 7537):
  - an `enum` took two bytes, so every test of one was a 16-bit comparison; it takes one when its constants fit;
  - a local that never changes, as in `for (p = t; p < end; p++)` with `end = t + N`, stayed in memory; it is a constant now.
- It is in the rk86.ru catalog (tally.rk, under «Система и утилиты»). Left: loading a sheet from tape on a real machine.

## 10. Release 0.4.0 (done)
- What landed since 0.3.0: flexible array members, `ctype.h`, one-byte enums (`sizeof` of an enum can be 1), locals that hold one constant, Tally.

## 11. DE as a variable register (measured, not worth it)
- An estimate from execution counts, taking the best variable for DE in every loop and counting its memory accesses as free: about 1% on Lantern and on Tally. `dad d` is the only cheap way to index, so nearly every hot loop needs DE for that.
- `flood` with `i` in DE, written by hand: Lantern's demo is 0.3% faster.
- Loops over two pointers do gain (`strings` 38%), but not because of DE: the second pointer is in HL already, and is stored and loaded again on every pass.

## 12. Values kept around a loop (done)
- The optimizer forgot at the top of a loop what the registers held. Now a value that is in the same place on entry and at every jump back is kept (`DESIGN.md`), so `lhld p; inx h; shld p` becomes `inx h`.
- `strings` 152697 → 96237 T-states and 28 bytes smaller. Lantern 7537 → 7462 bytes, the demo 0.4% faster; Tally 12660 → 12592 bytes.
- Register allocation still tries only B, C and BC; HL and DE keep a variable through a loop when the code happens to leave it there.

## 13. Release 0.4.1 (done)
- What landed since 0.4.0: struct results straight to their destination, values kept around loops. No change to the language.

## 14. A wider look at the language (done)
- 116 small programs, each using one ordinary feature of C, compared with the host compiler. Three things compiled without an error into wrong code, all in initializers; they date from the first version:
  - the members of an unnamed struct or union were counted one by one, so `{ 1, 2, 3 }` filled the wrong ones;
  - a value set again by a later designator, as in `{ 1, 2, 3, [1] = 9 }`, sometimes kept the first;
  - `int a[2] = { [5] = 1 }` was accepted.
- The fuzzer writes random struct types and initializers for them now.
- Added: designators such as `.pos.x` and `[1].y`, `__func__`, `_Noreturn`, `int a[static 3]`, `, ##__VA_ARGS__`, `limits.h`, `assert.h`, `strncat`, `strspn`, `strcspn`, `strpbrk`, `strtok`, `bsearch`, `labs`.
- Left out until a real program needs them: bit-fields, `_Generic`, `typeof`, `setjmp`, `div`, case ranges.

## 15. Release 0.4.2 (done)
- What landed since 0.4.1: the initializer fixes and the additions of step 14.

## 16. The fuzzer on control flow and pointers
- Two more random functions in every program: `switch` with cases inside loops and blocks, `goto` into and out of them, `break` and `continue`, pointers to rows, to pointers and to functions, functions called through struct members and tables, recursion through them, `static` locals.
- Six mistakes put into copies of the compiler on purpose (jump tables, values at labels, recursion through pointers, static locals) were all noticed within 60 programs.
- About 3,800 programs: no bug in the compiler. The one difference came from the generator, which wrote `int v = v`; 400 programs made after the fix are clean under clang's memory, address and undefined-behaviour sanitizers. gcc's do not notice an unset variable.
- A program takes about 2.5 times as long to compile and compare as before.

## 17. Compile time
- Over 95% of the time on large functions goes into trying register allocations, each a full compile of the function. The search came back to the same allocation in different orders; it is now compiled once.
- 306 programs (the examples and 300 random ones) give the same code as before, in 27% less time. Lantern and Tally hardly change: they compile in under a second and repeat little.
- What is left is the cost of one attempt: value tracking and liveness, which run about four rounds each.

## 18. Indexed loops walked with a pointer
- Measured first, by hand: the gain is large on tables and the screen, about 1% on Lantern and Tally, and three of Lantern's seven loops got slower. So the compiler tries both ways and keeps the cheaper one (`src/pointers.ts`, `DESIGN.md`).
- `screen_fill` takes 10% of the time it took, `life` 36%, `bubble_sort` 44%, `matrix_int` 82% (52 bytes bigger). The Lantern demo is 0.6% faster and 14 bytes bigger, a Tally session 0.8% faster and 4 bytes bigger.
- Compiling takes longer: Lantern and Tally about a quarter, fuzz programs more than twice, partly because they have more loops now.
- The fuzzer writes three functions full of indexed loops in every program. A copy of the compiler that takes every allowed rewrite, whether it pays or not, agreed with the host on 300 programs; with any one of seven safety conditions removed, it did not.
- Larger steps, constant (`i += 3`) or not (`k += prime`): `examples/sieve.c` is 23% faster and 5 bytes bigger, the `sieve` kernel 15% and 5 bytes. An accepted rewrite is dropped again if the function is cheaper without it once all loops are done.
- Left: `while` loops; a variable declared at the top of a function keeps its register even in loops that do not use it, which costs the `sieve` kernel its first loop.

## 19. Release 0.5.0 (done)
- What landed since 0.4.2: indexed loops walked with a pointer, with steps of any size; each register allocation is compiled only once. No change to the language.

## 20. Variables share registers when they can
- Two variables shared a register only if they were declared in separate blocks. Now it is enough that they are never needed at the same time (`src/live.ts`, `DESIGN.md`).
- The `sieve` kernel is 16% faster and 17 bytes smaller; Tally 0.25% faster and 42 bytes smaller; Lantern 23 bytes smaller at the same speed; 48 random programs 0.3% faster, every one of them a little.
- Trying more variables in more orders gives a little more (Lantern 0.3%, `life` 2%), but compiling takes 70% longer. Not done.
- Random programs rarely show a mistake in this analysis, because some other reason keeps the same two variables apart. `test/live.test.ts` asks it directly: one small function for every way a value can be carried. Eleven mistakes made on purpose were all noticed.

## 21. Comparing a pointer with an array
- `p == a` and `p != a`, where `a` is a global or static array or the address of such a variable, compared `p` with 0: the optimizer took "the address of a plus 0" for the number 0. Wrong from 0.4.0 to 0.5.0; found while measuring `while` loops. `a + 1`, `<` and `>` were right.
- The random programs never compared a pointer with an array. Now they do, and the old compiler fails on every one of them.
- `while` loops that index arrays stay as they are. Treating them as `for` loops changes nothing in Tally and Lantern, and rewriting them by hand with pointers gives 0.65% and 0.01%.

## 22. Release 0.5.1 (done)
- What landed since 0.5.0: comparing a pointer with an array is fixed, and variables never needed together share registers. No change to the language.

## 23. What the random programs did not test
- Measured which parts of the compiler and which combinations of operators and operands only real programs reach. Every third random program is now a small one about aligned arrays, the library, pointers that may be null, conditions, `volatile`/`__at`/`_Bool`/enums/unions or simple `printf` formats; some globals of the large ones are `volatile` or at a fixed address.
- Three bugs found and fixed. Variables that needed the longer clearing loop only because of the gap before an `__align` array wiped the program's last constants. `atoi` took no `+` and no tabs. `%4X`, `%2X` and other widths of a literal format were not padded as C says.
- Each bug, put back alone, is noticed within 150 small programs.
- Left to unit tests: inline assembler, register parameters, the preprocessor and rarer syntax.

## 24. Release 0.5.2 (done)
- What landed since 0.5.1: the three fixes above. No change to the language.

## 25. Functions in chosen registers and inline assembler
- The host cannot run them, so `test/registers.ts` writes each program twice for this compiler: in ordinary C, and with the same functions in assembler or in odd registers, which destroy whatever they may. `just fuzz-registers`, and 500 programs on every push.
- Three bugs found and fixed. A result in B, C or BC was lost when the caller kept a variable there (`rk_checksum` returns in BC). Two bytes in one pair, `__reg(h)` and `__reg(l)`, overwrote each other when both went through the stack. A jump from `asm` to another function was not seen to change any registers.
- Each bug, put back alone, fails the new job.

## 26. Release 0.5.3 (done)
- What landed since 0.5.2: the three fixes above. No change to the language.

## 27. The preprocessor (done)
- 291 small programs were compared with the host's compiler first. Wrong without a message: `#if` counted in signed 32 bits, `#x` lost or added spaces after nested expansions, `#line` was ignored. Refused though valid: `0x##n`, `don't` or `1.5` in skipped text, `#if defined(N) && 100 / N`, braces in macro arguments, a backslash inside a name, a global `_Bool` with a value, `extern` in a function before the definition. Accepted though wrong: `09`, `int a; char a;`, `int char`, a local with a parameter's name, a second `#else`. All fixed.
- Bad numbers, quotes and characters are only marked by the lexer, and reported when the parser gets them.
- `test/macros.ts` writes programs full of macros, conditions and skipped garbage: `just fuzz-macros`, and 500 on every push. Fourteen mistakes put back one at a time are all noticed.
- Left out on purpose: `args...`, `__VA_OPT__`, `#elifdef`, `__COUNTER__` and other GNU or C23 extensions.

## 28. Release 0.6.0 (done)
- What landed since 0.5.3: the preprocessor and declaration fixes above. Some programs with mistakes that went unnoticed are now refused.

## 29. Fuzz `sprintf`, run-time formats and the load address (done)
- `test/formats.ts` writes programs about `sprintf`, `snprintf`, the `v` functions and `printf`, with literal formats and with ones chosen or put together at run time: `just fuzz-formats`, and 500 on every push. Every kind of random program is now loaded at various addresses, these also above the stack.
- No program differed. One false message was fixed: a program loaded above the stack was always told that it is too close to it. It is now told when it runs into the monitor.
- Nineteen of twenty mistakes put back one at a time are noticed; a digit buffer one byte too short is not.

## 30. Faster value tracking and liveness (done)
- Compiling takes 43% of the time it took: Lantern 0.6 s instead of 1.2, a large random program about 2.5 s instead of 5.5. The code is the same byte for byte in 754 programs: the examples, the kernels and every kind of random program.
- Values and places are numbers instead of strings, live slots are bits in an integer array, and the liveness pass skips stretches where nothing changed. A pass that changes nothing gives back the array it got, so it is not run again on code it has already left alone; that was the largest gain.

## 31. A wider register search (done)
- Twelve variables of a function are tried for registers instead of eight: Lantern 0.4% faster, `life` 2.2%, Tally the same. Compiling takes 16% longer on large random programs and no longer on the examples.
- More orders of trying them, or a wider search while loops are compared, gained nothing more.

## 32. A third real program (done)
- Folio, a text editor: `examples/folio.c`, 9 KB. The text is in a gap buffer; what can be undone and the clipboard are on the heap; files on tape have a sum in every record. `test/examples.test.ts` compares it with the host build, screen by screen.
- What it uncovered: no wrong code and nothing missing in the language, but slow library functions. `memchr` is now in assembler, `strstr` no longer calls `strncmp` at every character, and `isalpha`, `isalnum` and `isxdigit` call nothing. Finding and replacing 38 words in 7 KB went from 2.5 s to 1.8 s with them, counting the words from 2.1 s to 1.4 s.
- 246 random sessions of 40 to 45 commands matched the host. In 400 more the screen, the counters and undo were checked against the text itself, which found a mistake in the editor: replacing in several lines drew only the last one.
- Weak code it showed: a function of one line, such as `is_word` or `place`, costs more to call than to run. Such functions could be put in place of their calls.
- Left: a real machine, and the rk86.ru catalog.

## 33. Release 0.6.1 (done)
- What landed since 0.6.0: steps 29 to 32. No change to the language; programs may come out a little faster, and compiling takes less than half the time.

## 34. More language, only when a program needs it
- `typeof` and `_Generic` are settled at compile time, so they are cheap. `setjmp` needs care with variables in B and C. Bit-fields are the largest and the least useful here.

## 35. More library, only when a program needs it
- C8080 also has `time`, console and graphics functions. Block graphics would come first.

## 36. Measure against C8080 again
- The rows of `RK86CC-vs-C8080.md` come from 0.1.0, 0.3.0, 0.5.0 and 0.5.1.

## Not planned
- `long long`, `float`, and other machines: large, and of little use on the RK86.
