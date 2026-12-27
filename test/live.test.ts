import { describe, expect, test } from "bun:test";
import { conflicts } from "../src/live.ts";
import { lower } from "../src/lower.ts";
import { Parser } from "../src/parser.ts";
import { Preprocessor } from "../src/preprocessor.ts";

// In every function a and b are needed at the same time for one reason only,
// so each test fails if the analysis overlooks that reason.
function conflict(body: string, x = "a", y = "b"): boolean {
    const pp = new Preprocessor({ read: () => undefined }, {});
    const source = `void put(int x) { *(int *)0x7000 = x; }\nvoid f(int n, int m) { int a, b, c, k; ${body} }\nint main(void) { f(1, 2); return 0; }`;
    const { def } = lower(new Parser(pp.run(source, "test.c"), (t) => pp.expand(t)).parse()).funcs.find((f) => f.sym.name === "f")!;
    const v = (name: string) => def.locals.find((s) => s.name === name)!;
    const both = conflicts(def)!;
    expect(both(v(x), v(y))).toBe(both(v(y), v(x)));
    return both(v(x), v(y));
}
const between = "a = n + 1; b = n + 2; put(b);";

describe("variables needed at the same time", () => {
    test("one after the other: no", () => expect(conflict("a = n + 1; put(a); b = n + 2; put(b);")).toBe(false));
    test("counters of two loops: no", () => expect(conflict("for (a = 0; a < n; a++) put(a); for (b = 0; b < n; b++) put(b);")).toBe(false));
    test("in two branches: no", () => expect(conflict("if (n) { a = n + 1; put(a); } else { b = n + 2; put(b); }")).toBe(false));
    test("given a new value before it is needed again: no", () => expect(conflict(`${between} a = n + 3; put(a);`)).toBe(false));
    test("read later", () => expect(conflict(`${between} put(a);`)).toBe(true));
    test("read in one branch", () => expect(conflict(`${between} if (n) put(a);`)).toBe(true));
    test("read in the other branch", () => expect(conflict(`${between} if (n) put(n); else put(a);`)).toBe(true));
    test("read in the same expression", () => expect(conflict("a = n + 1; put(a); b = n + 2; put(a = b + 1);")).toBe(true));
    test("read on the next pass of a loop", () => {
        const pass = "if (k > 1) put(a); a = n + k; b = n + 2; put(b);";
        expect(conflict(`for (k = 0; k < n; k++) { ${pass} }`)).toBe(true);
        expect(conflict(`k = 0; while (k < n) { k++; ${pass} }`)).toBe(true);
        expect(conflict(`k = 0; do { k++; ${pass} } while (k < n);`)).toBe(true);
    });
    test("read by the condition and the step of a loop", () => {
        expect(conflict("a = 1; for (k = 0; k < a; k++) { a = n + 1; b = n + 2; put(b); }")).toBe(true);
        expect(conflict("for (k = 0; k < n; k += a) { a = n + 1; b = n + 2; put(b); }")).toBe(true);
        expect(conflict("do { a = n + 1; b = n + 2; put(b); } while (a < m);")).toBe(true);
    });
    test("read after goto", () => {
        expect(conflict(`${between} if (n > 3) goto out; a = n + 5; out: put(a);`)).toBe(true);
        expect(conflict(`k = 0; a = n; again: put(a); ${between} if (++k < n) goto again;`)).toBe(true);
    });
    test("read after continue", () => {
        expect(conflict(`for (k = 0; k < n; k += a) { ${between} if (n > 3) continue; a = n + 5; }`)).toBe(true);
        expect(conflict(`do { ${between} if (n > 3) continue; a = n + 5; } while (a < m);`)).toBe(true);
    });
    test("read after break", () => {
        expect(conflict(`a = n; for (k = 0; k < n; k++) { ${between} if (n > 3) break; a = n + 5; } put(a);`)).toBe(true);
        expect(conflict(`${between} switch (n) { case 1: break; default: a = n + 5; } put(a);`)).toBe(true);
    });
    test("read in a case", () => {
        expect(conflict(`${between} switch (n) { case 1: put(a); break; case 2: put(n); break; default: put(m); }`)).toBe(true);
        expect(conflict(`${between} switch (n) { case 1: put(m); break; default: put(a); }`)).toBe(true);
        expect(conflict(`${between} switch (n) { case 1: put(m); } put(a);`)).toBe(true);
    });
    test("read when a condition did not assign it", () => {
        expect(conflict(`${between} if (n > 3 && (a = m)) put(m); put(a);`)).toBe(true);
        expect(conflict(`${between} if (n > 3 || (a = m)) put(m); put(a);`)).toBe(true);
        expect(conflict(`${between} c = n > 3 ? (a = m) : 5; put(c); put(a);`)).toBe(true);
    });
    test("changed in place", () => expect(conflict(`${between} a += m; put(a);`)).toBe(true));
    test("a parameter and what is set while it is needed", () => {
        expect(conflict("a = m + 1; put(a); put(n);", "n", "a")).toBe(true);
        expect(conflict("put(n); a = m + 1; put(a);", "n", "a")).toBe(false);
        expect(conflict("put(1);", "n", "m")).toBe(true); // both are stored on entry
    });
});
