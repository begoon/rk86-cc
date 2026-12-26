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
HL. A callee may destroy anything; the caller saves B and C only when it has
something there and the callee really changes them.

So `int add(int a, int b) { return a + b; }` is `dad d / ret`.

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
| `lower.ts` | reachability, call graph, recursion, narrow and countdown loops |
| `codegen.ts` | several sequences for every expression; the cheapest valid one wins |
| `optimizer.ts` | value tracking, dead code, jumps, tail calls |
| `ins.ts` | what every instruction reads, writes and costs |
| `runtime.ts` | multiply, divide, shifts, linked only when used |
| `compiler.ts` | register allocation, memory layout, assembly |

Variables are given B, C or BC by trial: each promising choice is compiled and
costed, with loops weighted, and the cheapest is kept.

## Writing fast code

- Use `char` wherever a value fits, and `unsigned` rather than `int`:
  signed comparison and `>>` cost more.
- Walk arrays with a pointer. Indexing adds the base every time.
- Give 256-byte tables `__align(256)`.
- Put the busiest function's arguments in the order that suits its body: the
  first word is already in HL.
- `v / 8` and `v % 8` are cheap for unsigned `v`; other divisions call a loop,
  fastest when the divisor is below 256. Keep `n % k` and `n / k` in
  neighbouring statements, on unsigned locals: they then share one division.
- `-v` shows which variables got registers.

## Tests

`bun test` runs compiled programs on a small 8080 simulator whose monitor
stubs deliberately destroy every register they are allowed to.

`test/fuzz.ts` writes random programs, compiles each with this compiler and
with the host's C compiler, and compares what they print. Run it after any
change to `codegen.ts`, `optimizer.ts` or `lower.ts`.
