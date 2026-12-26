# rk86-cc

C compiler for the Radio-86RK in TypeScript. `README.md` is the user's guide,
`DESIGN.md` explains the calling convention and the stages.

- `just` type-checks and runs the tests; `just fuzz [count] [seed]` compares
  random programs with the host `cc`. Run the fuzzer after any change to the
  code generator, optimizer or lowering, with a seed range not used before.
- Every instruction sequence relies on the register effects in `src/ins.ts`;
  a wrong mask there miscompiles silently.
- A monitor call's `__clobbers` in `lib/rk86.h` must match the ROM.
- MIT licensed and written from scratch. c8080-js is GPL-3.0: do not copy
  code from it.
- Naming: `Element`, `Button`, `result`, not `El`, `Btn`, `res`; no `var`.
- `just compare <path to c8080>` reproduces the tables in `RK86CC-vs-C8080.md`;
  update that file when a change moves the numbers.
