# Design

## What the 8080 wants

The 8080 has no way to address memory relative to SP. Reading a word from a
stack frame costs `lxi h,n / dad sp / mov a,m / inx h / mov h,m / mov l,a`:
8 bytes and 46 T-states, against 3 bytes and 16 for `lhld addr`. Small-C
pays that price on every access. Most decisions here follow from it.

1. **Locals are static.** Every local variable has a fixed address. Frames of
   functions that can never be active together share memory, which is known
   from the call graph.
2. **Recursion still works.** The compiler finds recursive functions itself
   and saves only the variables that are still needed around the inner call.
   Arrays and variables whose address is taken in such functions live on the
   stack.
3. **Arguments travel in registers.**
4. **The whole program is compiled at once.** Callees come first, so a caller
   knows exactly which registers each call destroys.
5. **Bytes stay bytes.** C promotes `char` to `int`; the compiler tracks value
   ranges and goes back to 8 bits wherever the result is the same.

## Calling convention

| | 1st | 2nd | 3rd | then |
| --- | --- | --- | --- | --- |
| bytes | A | E | C | the callee's static memory |
| words | HL | DE | BC | the callee's static memory |

A register pair already taken by one kind is skipped by the other, so
`f(unsigned x, char y)` gets `x` in HL and `y` in A. Results come back in A or
HL. A `long` argument counts as two words, the low one first, and a `long`
result comes back in DE:HL, with the high word in DE. A callee may destroy anything; the caller saves B and C only when it has
something there and the callee really changes them.

So `int add(int a, int b) { return a + b; }` is `dad d / ret`.

A struct or union of one or two bytes travels as a `char` or an `int`, in a
register like any other, and is returned in A or HL; the callee stores an
argument in its own variable on entry. So `struct W f(struct W)` is called
like `unsigned f(unsigned)`.

A larger struct argument travels as its address, a word like any pointer. The
callee copies it into its own variable on entry, unless it only reads it and
nothing it does can change the original: it writes only its own variables and
calls only functions that do the same. Then it reads the caller's struct in
place. A larger struct result is written through a hidden pointer that the caller
passes as the first argument, so `struct P f(int)` is called like
`void f(struct P *, int)`. The callee writes it last, in one copy, so the caller
passes the destination itself, even in `x = f(x)` or for a global that the
callee reads; `return g(...)` passes the pointer on. The caller uses a temporary
when it cannot count on that: for a `__naked` function, a call through a pointer,
and when the destination and what the callee returns may overlap in part, as in
a union.

Variable arguments, those that match `...`, go on the CPU stack, and the caller
takes them off again. `char` becomes `int`, and a `long` takes two words with the
low one at the lower address. `va_start` gives the address of the first one, so
a `va_list` is a plain pointer. The named arguments still travel in registers.

Calls through a pointer have to fit in the registers, and assume that
everything is destroyed.

## Monitor calls

The clobber lists in `lib/rk86.h` were measured on `mon32.bin`:

| routine | changes |
| --- | --- |
| putc F809, tape out F80C, set limit F833 | nothing |
| getc F803, tape in F806, kbhit F812, inkey F81B, screen char F821, video init F82D | A |
| cursor F81E, get limit F830 | HL |
| hex F815 | A, C |
| puts F818 | A, C, HL |
| checksum F82A | A, BC, HL (the sum is in BC) |
| load F824, save F827 | assume everything (save: A, BC, HL) |

A loop counter can therefore stay in B across `rk_putc`. A different monitor
ROM may need different lists.

## Stages

| file | |
| --- | --- |
| `lexer.ts`, `preprocessor.ts` | tokens, macros |
| `parser.ts`, `ast.ts` | typed tree, constant folding, value ranges |
| `struct.ts` | structs by value turned into addresses and block copies |
| `long.ts` | 32-bit values turned into words and helper calls |
| `lower.ts` | reachability, call graph, recursion, narrow and countdown loops |
| `pointers.ts` | loops that index arrays, rewritten to walk them with a pointer |
| `live.ts` | which variables are needed at the same time |
| `codegen.ts` | several sequences for every expression; the cheapest valid one wins |
| `optimizer.ts` | value tracking, dead code, jumps, tail calls |
| `ins.ts` | what every instruction reads, writes and costs |
| `runtime.ts` | multiply, divide, shifts, 32-bit arithmetic, linked only when used |
| `compiler.ts` | register allocation, memory layout, assembly |

Variables are given B, C or BC by trial: each promising choice is compiled and
costed, with loops weighted, and the cheapest is kept. Two variables may share a
register if they belong to separate blocks, or if `live.ts` finds that they are
never needed at the same time. It works on whole expressions, so variables of
one expression never share, and it leaves functions with `asm` alone.

Value tracking knows which registers and variables hold the same value, and
keeps that around loops. At the top of a loop it first believes what holds on
entry, and checks it at every jump back; what turns out wrong is given up and
the pass runs again, until everything it believed is true. So a pointer that is
in HL or DE all the way round is neither stored nor loaded, though only B, C and
BC are allocated to variables.

### Indexed loops

In `for (i = 0; i < n; i++) a[i] = 0` the address `a + i` grows by the same
amount on every pass. `pointers.ts` gives it a pointer that moves together with
`i`; addresses that differ by a constant, as `v[j]` and `v[j + 1]`, share one,
and the row of `t[y][x]` is found once, before the loop. If nothing else needs
`i`, it becomes a count that runs down to zero.

The step may be any amount that stays the same in the loop, as in the sieve's
`for (k = i + p; k < N; k += p) flags[k] = 0`. There the number of passes would
take a division, so the pointer itself is compared with the end of the array.
That is right only if neither can pass 65535: the array must lie at a known
address, and the largest step must be known from what is assigned to `p`.

A pointer needs a pair of registers, so this can also make a loop slower. Each
loop is compiled both ways, inner loops first, and the cheaper way is kept. A
loop is left alone when:

- the body changes `i`, or a byte `i` could wrap around;
- the array's address may change in the loop: by name, in a function it calls,
  or through a pointer, if the address of that variable is taken anywhere;
- the step changes in the loop, or the loop is not a `for`.

## 32-bit integers

A `long` does not fit in the registers together with anything else, so longs
stay in memory and are changed in place: `x += y` is `lxi d,y / lxi h,x /
call __ladd`, 9 bytes and about 145 T-states. `long.ts` rewrites every long
expression into such steps before the rest of the compiler sees it, so the
code generator still knows only bytes and words.

- Values known to fit in 16 bits are computed in 16 bits, whatever their type.
- `x >> 16`, `x == 0`, `x < 0`, `x & 0xFF` and `(int)x` touch only the words
  they need.
- `(long)a * b` on two ints is one 16 x 16 multiplication.
- A long whose address no helper needs is split into two word variables, which
  can live in registers.

## The heap

The variables end at `__heap`, which the compiler defines after the static
frames, and `malloc` (in `stdlib.h`, C apart from that one address) hands out
memory from there up to `MALLOC_RESERVE` bytes below the current SP. A block
starts with its size; free blocks form a list in address order, merge with
their neighbours on `free`, and one that reaches the top of the heap gives its
memory back, so the stack can use it again.

## Writing fast code

- Use `char` wherever a value fits, and `unsigned` rather than `int`:
  signed comparison and `>>` cost more.
- Index arrays in simple `for` loops: the compiler walks them with a
  pointer when that is faster. In other loops use a pointer yourself, because
  indexing adds the base every time.
- Give 256-byte tables `__align(256)`.
- Put the busiest function's arguments in the order that suits its body: the
  first word is already in HL.
- `v / 8` and `v % 8` are cheap for unsigned `v`; other divisions call a loop,
  fastest when the divisor is below 256. Keep `n % k` and `n / k` in
  neighbouring statements, on locals (signed, unsigned or long): they then share one division.
- A 32-bit division takes 1200 to 4500 T-states, a multiplication about 2500.
  Keep operands in ints and write `(long)a * b` where they fit.
- `-v` shows which variables got registers.

## Tests

`bun test` runs compiled programs on a small 8080 simulator whose monitor
stubs deliberately destroy every register they are allowed to.

`test/variadic.test.ts` covers variable arguments and formatted output.
`test/long.test.ts` checks every 32-bit operator against exact arithmetic.
`test/struct.test.ts` covers structs passed and returned by value,
`test/library.test.ts` the heap, string, number and sorting functions.
`test/examples.test.ts` runs the examples. The host's C compiler also builds
Lantern, Tally and Folio, with the stand-in `test/host/rk86.h`, and the two must
print the same: the computer plays the game, scripts of keys work the spreadsheet
and the editor.

`test/fuzz.ts` writes random programs (those with odd seeds use longs, every third is small), with functions
that take and return structs (half of them of one or two bytes), compiles each with this compiler and
with the host's C compiler, and compares what they print. Run it after any
change to `codegen.ts`, `optimizer.ts`, `lower.ts` or `long.ts`.

`test/registers.ts` writes programs for the parts the host cannot run: functions
with `__reg`, `__returns` and `__clobbers`, `__naked` ones and `asm`. The same
program in ordinary C must print the same. `test/macros.ts` writes programs about
the preprocessor, which both compilers get as they are. `test/formats.ts`
does the same for `sprintf` and its relatives, with formats put together at run
time. The fuzzer loads most programs at an address of their own, those of
`test/formats.ts` also above the stack.
