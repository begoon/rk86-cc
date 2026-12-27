# rk86-cc and Morozov's C8080

A comparison with [C8080](https://github.com/alemorf/c8080) by Aleksey
Morozov, a C compiler for the 8080 written in C++. Measured on 26 December
2026 against its commit `c1c443f` (19 July 2026), built from source, and
rk86-cc 0.1.0; the rows of the language table for structs by value, compound
literals, `_Static_assert` and `malloc` come from rk86-cc 0.3.0, and the
kernel table from 0.5.0 (`sieve` from the version after it). The C8080 side was measured again
with 0.3.0, on Linux, with the same results.
([c8080-js](https://github.com/begoon/c8080-js), the TypeScript port of
C8080, was not measured: it has a code generator of its own, computes `long`
in 16 bits, and cannot assemble most of C8080's library.)

## Summary

- **rk86-cc** makes faster and smaller code, follows C's arithmetic rules more
  closely, and gives direct access to registers and monitor calls.
- **C8080** has a much larger library, runs on five machines, and has real
  games written with it.

| choose | when the program needs |
|---|---|
| rk86-cc | speed or size on the RK86, recursion beside fast code, registers in C |
| C8080 | another machine, existing C8080 code |

**Read the numbers with this in mind:** the author of rk86-cc also wrote these
benchmarks and checks, and rk86-cc had been fuzzed heavily before.

## At a glance

| | rk86-cc | C8080 |
|---|---|---|
| Written in | TypeScript (bun) | C++17 |
| Assembler | `asm8080`, 8080 mnemonics | `sjasmplus` (bundled), Z80 mnemonics |
| Machines | Radio-86RK | Radio-86RK, CP/M, Specialist, Micro-80, Iskra 1080 |
| Output | `.rk .rkr .pki .gam .bin .asm .lst` | `.bin`, `.rks`, `.asm`, `.lst` |
| Low-level language | registers and `asm` inside C | CMM, a separate C-like assembler (`-m`) |
| Library | monitor calls, strings, the `printf` family, heap, `qsort`, `strtol` | adds `time`, console, graphics, unpacker |
| Tests | unit tests, differential fuzzer | sample programs in `tests/` |
| Licence | MIT | GPL-3.0; library Apache-2.0 |

An `.rks` file made with `-DARCH_86RK` and renamed to `.rk` starts in the
rk86.ru emulator.

## Calls, variables, registers

Both compilers put arguments and locals at fixed addresses, because the 8080
is slow at addressing memory relative to SP. They differ in the rest:

| | rk86-cc | C8080 |
|---|---|---|
| Arguments in registers | bytes in A, E, C; words in HL, DE, BC | only the last one: A, HL or DE+HL |
| Result | A, HL, DE:HL | A, HL, DE+HL |
| Locals in registers | B, C or BC, chosen by trial compilation | none seen in the kernels inspected |
| Registers saved around a call | only those the callee changes | |
| Recursion | found automatically; only live variables are saved | needs `__stack` functions, in practice `-S` for the whole program |
| Function pointers | any function | `__stack` functions only |
| Monitor call | a declaration: `__at(0xF809)`, `__reg(c)`, `__clobbers()` | a library function containing `asm` |

`-S` makes C8080 address everything through SP. The sieve below then takes
2.28 million T-states instead of 1.12 million.

### Extensions

| purpose | rk86-cc | C8080 |
|---|---|---|
| fixed address | `__at(n)` | `__address(n)` |
| parameter's register | `__reg(r)` | |
| result's register | `__returns(r)` | |
| what a function destroys | `__clobbers(...)` | |
| body is all assembler | `__naked` | `asm` body using `__a_1_name` symbols |
| alignment | `__align(n)` | `__attribute__((aligned(n)))` |
| calling mode | not needed | `__stack`, `__global` |
| registers as variables | `HL = x; x = DE; if (CY)` | in CMM only |
| pull in a library file | not needed: unused code is dropped | `__link("file.c")` |

## Speed and size

The same source for both, in `bench/kernels/`. T-states cover the kernel only;
bytes are the whole program, including start-up and hex output. All results
matched the host's C compiler.

| kernel | rk86-cc, T-states | bytes | C8080, T-states | bytes | C8080 time / ours |
|---|--:|--:|--:|--:|--:|
| screen_fill | 79115 | 250 | 974305 | 319 | 12.32x |
| long_digits | 51947 | 647 | 307199 | 468 | 5.91x |
| long_sum | 230400 | 524 | 987727 | 614 | 4.29x |
| life | 445877 | 609 | 1523262 | 914 | 3.42x |
| bubble_sort | 145940 | 261 | 480458 | 380 | 3.29x |
| long_hash | 142275 | 390 | 413129 | 498 | 2.90x |
| divide_digits | 79006 | 248 | 223369 | 343 | 2.83x |
| strings | 96237 | 293 | 252595 | 436 | 2.62x |
| divide_plain | 57473 | 253 | 112343 | 343 | 1.95x |
| crc16 | 72270 | 227 | 141198 | 337 | 1.95x |
| fib_recursive (C8080 with `-S`) | 176634 | 130 | 334529 | 289 | 1.89x |
| matrix_int | 105629 | 490 | 186294 | 573 | 1.76x |
| sieve | 607913 | 225 | 1115558 | 307 | 1.84x |
| switch_vm | 55344 | 273 | 65953 | 386 | 1.19x |
| structs | 122384 | 341 | 135887 | 448 | 1.11x |

The `long_` kernels use 32-bit numbers: sums and squares of ints, decimal
digits, and an FNV hash. `screen_fill`, `life` and `bubble_sort` index arrays in
loops, which rk86-cc turns into pointer loops. `long_digits` is the one kernel where our program is
larger: the 32-bit division is written for speed and adds the 16-bit one.

An empty program is 106 bytes with rk86-cc and 175 with C8080, which also
clears memory and sets up a heap.

A program that prints one number with `printf("%d\n", x)` is 231 bytes with
rk86-cc and 1141 with C8080. C8080 links a
`printf` that reads its format at run time. rk86-cc turns a literal format into
direct calls while compiling, and links its interpreter only for what those
cannot do. Then ours is still smaller. With longs, the interpreter makes
every number 32 bits and divides it by the base a byte at a time, so it needs
neither the 32-bit nor the 16-bit division routine:

| whole program | rk86-cc | C8080 |
|---|--:|--:|
| `sprintf(b, "%d", x)` | 1086 | 1216 |
| `sprintf(b, "%ld", 70000L)` | 1161 | 1222 |
| `printf(f, x)`, `f` computed | 1096 | 1142 |

### Division

The first comparison had one kernel that C8080 won: `divide_digits`, 311505
T-states against 223369. Two changes followed.

- **A new division routine.** With a divisor below 256 the remainder stays in A,
  and 8 steps are enough when the high byte of the dividend is smaller than the
  divisor. With a larger divisor the quotient fits in a byte, so 8 steps are
  always enough. The routine is 36 bytes longer than before.
- **One division instead of two.** `n % 10` in the statement next to `n /= 10`
  or `q = n / 10` uses the remainder of the same division. It applies to
  local variables, signed or unsigned, 16 or 32 bits; `long_digits` became
  1.9 times faster with it.

`divide_plain` contains only `/`, so it shows the routine alone.

## Language

Checked by compiling and running small programs (`bench/features.ts`).

| feature | rk86-cc | C8080 | C8080 `-S` |
|---|---|---|---|
| `malloc` | **yes** | **yes** | **yes** |
| struct passed by value | **yes** | **yes** | no |
| recursion | **yes** | no | **yes** |
| calls through function pointers | **yes** | no | **yes** |
| local array initializers | **yes** | no | no |
| designated initializers | **yes** | no | no |
| K&R definitions | **yes** | no | no |
| `sizeof x` without parentheses | **yes** | no | no |
| struct returned by value | **yes** | no | no |
| `long long`, `float` | no | declared, arithmetic fails | same |
| compound literals, `_Static_assert` | **yes** | no | no |
| bit-fields | no | no | no |

Both handle 32-bit `long` with `%ld`, variadic functions, `sprintf`, struct
assignment, unions, 2-D arrays, static locals, `goto`,
`for` declarations, `inline`, enums, typedefs, `volatile`, and macros with `#`
and `##`. Plain `char` is unsigned in both.

## Correctness

`bench/conformance.ts` makes random assignments whose value C defines
completely: no signed overflow, no division by zero, no negative left shifts.
It computes the answers itself. Out of 5760 statements:

| | right | wrong | did not compile |
|---|--:|--:|--:|
| rk86-cc | 5760 | 0 | 0 |
| C8080 | 5558 (96.5%) | 130 | 72 |

With 32-bit variables added (`conformance.ts 2 240 7 long`), 2880 statements:

| | right | wrong | did not compile |
|---|--:|--:|--:|
| rk86-cc | 2880 | 0 | 0 |
| C8080 | 2260 (78.5%) | 81 | 539 |

Most of the 539 share one cause: `-x`, `~x` or `!x` converted to 32 bits, as in
`uint32_t r = !x;`, stops C8080 with an internal error. This is not in the report below.

What goes wrong in C8080, with examples to reproduce it:

| problem | example | C says | C8080 gives |
|---|---|---|---|
| signed 8-bit comparison | `int8_t i = -1; i < 2` | 1 | 0 |
| no promotion of `-` and `~` | `uint8_t u = 1; int16_t r = -u;` | -1 | 255 |
| 16-bit comparison across overflow | `int a = -30000, b = 30000; a < b` | 1 | 0 |
| target evaluated twice | `a[f()] += 5` | one call of `f` | two calls |
| constant in `&&` or `\|\|` | `x && 0` | 0 | internal compiler error |

They were reported to the author on 26 December 2026 as
[alemorf/c8080#6](https://github.com/alemorf/c8080/issues/6), with two more:
local array initializers, and function names that match Z80 registers (`hx`).

rk86-cc's own record: its fuzzer (`test/fuzz.ts`) found about a
dozen miscompilations during development, all fixed. The latest runs, after
variadic functions were added, compared 2700 random programs with the host
compiler and found no difference. Fuzzing covers what the generator writes, not all of C: a stale
value read after a struct assignment was found by hand, and only then did the
fuzzer learn to write struct assignments.

## In practice

C8080 has been used for complete programs: 2048, Color Lines, a Sokoban, Tetris
and a file manager are among its examples, and its 2048 for the RK86 starts
in the rk86.ru emulator. rk86-cc has the small programs in `examples/` and
one complete game, Lantern (7.4 KB), checked there with the real monitor ROM. Neither was tested on real hardware
for this comparison.

## Method and limits

- T-states come from the simulator in `test/sim.ts`. It ignores the time the
  RK86's screen DMA takes, which slows both compilers' code.
- Monitor calls cost nothing in the simulator. No kernel calls the monitor.
- The kernels are small. Large programs may behave differently.
- C8080 ran with `-DARCH_86RK -Orks`, plus `-S` where noted. Someone who knows
  it well may get better code by writing for its conventions.

To repeat it, build C8080 (`make` in its `c8080_source`) and run:

```bash
C8080_FLAGS=-A/path/to/c8080/include/sjasmplus.macos just compare /path/to/c8080/c8080
```

`C8080_FLAGS` is needed on macOS only.

## What rk86-cc could take next

1. One division for `/` and `%` on signed values and on longs.
