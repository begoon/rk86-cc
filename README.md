# rk86-cc

[![CI](https://github.com/begoon/rk86-cc/actions/workflows/ci.yml/badge.svg)](https://github.com/begoon/rk86-cc/actions/workflows/ci.yml)

An optimizing C compiler for the Radio-86RK (Intel 8080 / KR580VM80A),
written in TypeScript. It compiles one C file, with everything it
includes, into a `.rk` file the computer can load.

```c
#include <rk86.h>

void main() {
    for (char c = 'A'; c <= 'Z'; c++) rk_putc(c);
}
```

```asm
_main:
    mvi  b, 41h
l_5:
    mov  c, b
    call 0F809h
    inr  b
    mov  a, b
    cpi  5Bh
    jc   l_5
    ret
```

## Use

In the browser, at [rk86.ru/cc](https://rk86.ru/cc/): edit C, see the
assembler and the bytes as you type, try the examples, and run the program in
the rk86.ru emulator. `just serve-playground` serves the same page from
`playground/` locally.

With Node 20 or later, from npm:

```bash
npx rk86-cc hello.c         # writes hello.rk
npx rk86 hello.rk           # the terminal emulator, needs bun
```

or `npm install -g rk86-cc`, then `cc80 hello.c`: the installed command is
`cc80`.

From the source, with [bun](https://bun.sh) and optionally
[just](https://just.systems):

```bash
bun install
bun bin/rk86-cc.ts examples/hello.c -o hello.rk
```

| option | |
| --- | --- |
| `-o file` | output; the extension picks `.rk .rkr .pki .gam .bin .asm .lst` |
| `-S` | assembler source |
| `-l` | listing next to the output |
| `-v` | size and register use of every function |
| `-I dir`, `-D name=value` | as usual |
| `--org addr`, `--stack addr` | load address (0), initial SP (7600h; 0 keeps the monitor's) |
| `--upper` | upper-case the Latin letters in strings |

In the source tree, `just run examples/snake.c` compiles and runs an example.
`examples/lantern.c` is a complete game of about 500 lines: a dark maze with
keys, an exit, a lamp that burns down and monsters; D on its title screen lets
the computer play. `examples/tally.c` is a spreadsheet of about 850 lines, with
formulas, copying that adjusts references, and saving to tape. `examples/folio.c` is
a text editor of about 740 lines: undo, cutting and pasting, find and replace,
filling paragraphs, and files on tape.

## The language

- `char` (unsigned), `signed char`, 16-bit `int` and `unsigned`, 32-bit `long`
  and `unsigned long`, `_Bool`, pointers, arrays, `struct`, `union`, `enum`, `typedef`, function pointers.
- Structs and unions passed to and returned from functions by value.
- Compound literals, `(struct P){ 1, 2 }`, `_Static_assert`, `__func__`, and a
  flexible array at the end of a struct, `char text[]`.
- An `enum` takes one byte when all its constants fit in 0..255 or -128..127,
  otherwise two; the constants themselves are `int`.
- All C statements, all initializers, prototypes and K&R definitions, and a
  full preprocessor.
- Functions with variable arguments (`stdarg.h`), `sprintf`, `snprintf`,
  `vprintf`, `vsprintf`, `vsnprintf`.
- **Not supported:** `long long`, `float`, bit-fields, structs in `...`,
  `_Generic`, `typeof`, `setjmp`.
- `printf` with a literal format becomes direct calls at compile time, so it is
  small. A format computed at run time, `*`, a precision, or the flags `-`, `+`
  and space bring in a format interpreter (about 1 KB, 1.6 KB if some format
  may print a `long`), as do `sprintf` and the rest. Literal formats are checked
  against the arguments. Hexadecimal digits are always upper-case.
- Russian text in strings becomes KOI-7. Lower-case Latin codes show as
  Cyrillic on this machine, so use upper case or `--upper`.

Headers: `rk86.h` (monitor, screen, keyboard, sound), `stdio.h`, `stdarg.h`,
`stdlib.h`, `string.h`, `ctype.h`, `limits.h`, `assert.h`, `stdint.h`,
`stddef.h`, `stdbool.h`.
Functions that are not used take no space.

`malloc`, `calloc`, `realloc` and `free` take memory from the end of the
program's variables up to 256 bytes below the stack pointer;
`#define MALLOC_RESERVE n` before `#include <stdlib.h>` changes the reserve.
Freed blocks merge with their neighbours. `stdlib.h` also has `atoi`, `atol`,
`strtol` (which wraps around instead of stopping at `LONG_MAX`), `qsort`,
`bsearch`, `rand`; `string.h` has the `mem` and `str` functions, `strncpy`,
`strncmp`, `strrchr`, `strstr`, `strtok` and `memchr` among them. A failed
`assert` prints the condition with its file and line, in capitals, and returns
to the monitor.

## Close to the machine

Monitor calls are ordinary declarations, so there are no wrappers:

```c
void rk_putc(char c __reg(c)) __at(0xF809) __clobbers();
```

| | |
| --- | --- |
| `__at(addr)` | a function or variable at a fixed address |
| `__reg(r)` | the register a parameter travels in |
| `__returns(r)` | the register the result comes back in |
| `__clobbers(...)` | what the function destroys; the rest is known to survive |
| `__naked` | no code around the body: it is all `asm` |
| `__align(n)` | alignment; `char t[256] __align(256)` is indexed with no addition |

The registers are variables: `A B C D E H L BC DE HL SP`, and the flags `CY`
and `ZF`, unless the program declares something of that name.

```c
divide(50000, 77);
q = HL;                     // right after a call: what it left there
r = DE;

C = '*';                    // right before a call or asm: loads the register
asm { call 0F809h }
```

`asm { ... }` takes 8080 source; `{name}` in it is the address of a variable
or the value of a constant.

How it works, the calling convention and advice on writing fast code are in
[DESIGN.md](DESIGN.md). [RK86CC-vs-C8080.md](RK86CC-vs-C8080.md) compares it with
Morozov's C8080: features, speed, size and correctness.

## License

[MIT](LICENSE)
