import { compile, type Options, type Output } from "../src/compiler.ts";
import { fileReader } from "../src/node.ts";
import { run, type Run } from "./sim.ts";

export const build = (src: string, opts: Options = {}): Output => compile(src, "test.c", { reader: fileReader(), ...opts });
export function exec(src: string, input = "", opts: Options = {}): Run & { asm: string; size: number } {
    const o = build(src, opts);
    return { ...run(o.code, o.start, input), asm: o.asm, size: o.code.length };
}
// Compiles a program and returns what it prints.
export const output = (src: string, input = "", opts: Options = {}) => exec(`#include <stdio.h>\n${src}`, input, opts).out;
// The value of an expression, printed as a signed integer.
export const value = (expr: string, decls = "") => +output(`${decls}\nint main() { printf("%d", ${expr}); return 0; }`);
