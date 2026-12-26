// The playground marks the source line of a compilation error.
import { describe, expect, test } from "bun:test";
import { errorLine } from "../playground/error-line.ts";
import { compile } from "../src/compiler.ts";

const cases: [string, string, number | null][] = [
    ["a syntax error", "int main(void) {\n  int a = ;\n  return a;\n}\n", 2],
    ["an undeclared variable", "int f(void) {\n  int i = 1;\n  return i;\n}\nint main(void) {\n  return f() + i;\n}\n", 6],
    ["an undeclared function", "// foo\nint main(void) {\n  foo();\n  return 0;\n}\n", 3],
    ["a function without a body", "int foo(int a);\nint main(void) {\n  return foo(1);\n}\n", 1],
    ["the text of a macro", "#define M(x) (x +)\nint main(void) {\n  int a = 1;\n  return M(a);\n}\n", 4],
    ["an unexpected end", "int main(void) {\n  return 0;\n\n\n", 2],
    ["an asm block", "int main(void) {\n  asm {\n    mvi a, 1\n    zork b ; no such\n  }\n  return 0;\n}\n", 4],
    ["a missing header", "\n#include <nope.h>\nint main(void) { return 0; }\n", 2],
    ["no error", "int main(void) {\n  return 0;\n}\n", null],
];

describe("the line of an error", () => {
    for (const [name, source, line] of cases)
        test(name, () => {
            let found: number | null = null;
            try {
                compile(source, "source.c", { reader: { read: () => undefined } });
            } catch (e) {
                found = errorLine(source, "source.c", e);
            }
            expect(found).toBe(line);
        });
});
