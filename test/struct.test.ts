// Structs passed and returned by value. test/fuzz.ts compares random struct
// functions with the host.
import { describe, expect, test } from "bun:test";
import { build, output } from "./util.ts";

const P = `struct P { int x, y; };
struct P make(int x, int y) { struct P p; p.x = x; p.y = y; return p; }
void show(struct P p) { printf("(%d,%d)", p.x, p.y); }`;
const run = (declarations: string, body: string) => output(`${P}\n${declarations}\nint main() { ${body} return 0; }`);
const asm = (declarations: string, body = "") => build(`#include <stdio.h>\n${P}\n${declarations}\nint main() { ${body} return 0; }`).asm;
// A block copy: the loop, or the unrolled form.
const copies = /__copy|ldax\s+d/;
// The code of one function.
const code = (text: string, name: string) => text.split(/\n(?=_\w+:)/).find((f) => f.startsWith(`_${name}:`)) ?? "";

describe("structs by value", () => {
    test("arguments and results", () => expect(run("int sum(struct P p) { return p.x + p.y; }", "struct P a = make(1, 2); show(a); printf(\" %d\", sum(a) + sum(make(3, 4)));")).toBe("(1,2) 10"));
    test("the callee changes its own copy", () => expect(run("int f(struct P p) { p.x = 9; return p.x + p.y; } struct P g = { 1, 2 };", 'printf("%d ", f(g)); show(g);')).toBe("11 (1,2)"));
    test("x = f(x) and chains", () =>
        expect(run("struct P swap(struct P p) { int t = p.x; p.x = p.y; p.y = t; return p; } struct P add(struct P a, struct P b) { a.x += b.x; a.y += b.y; return a; }", "struct P a = make(1, 2); a = swap(a); show(a); a = add(a, add(a, a)); show(a); show(swap(swap(a)));")).toBe(
            "(2,1)(6,3)(6,3)",
        ));
    test("a field of a result", () => expect(run("struct Q { char c; int a[3]; struct P in; }; struct Q q(int k) { struct Q r; r.c = k; r.a[2] = k * 3; r.in = make(k, -k); return r; }", 'printf("%d %d %d %d", q(4).a[2], q(5).in.y, q(65).c, q(2).a[2] + q(3).in.x);')).toBe("12 -5 65 9"));
    test("?: and a comma give struct values", () =>
        expect(run("struct P pick(int c, struct P a, struct P b) { return c ? a : b; } struct P g;", "struct P a = make(1, 2), b = make(3, 4); show(pick(1, a, b)); show(pick(0, a, b)); g = (1, b); show(g); show(0 ? a : make(5, 6));")).toBe("(1,2)(3,4)(3,4)(5,6)"));
    test("assignments in a chain and as arguments", () => expect(run("struct P g, h;", "struct P a = make(7, 8); g = h = a; show(g); show(h = make(1, 1)); show(h);")).toBe("(7,8)(1,1)(1,1)"));
    test("recursion", () =>
        expect(run("struct P fib(int n) { struct P r; if (n < 2) return make(n, 0); r = fib(n - 1); r.x += fib(n - 2).x; r.y++; return r; }", "show(fib(12));")).toBe("(144,11)"));
    test("a call through a pointer", () => expect(run("struct P twice(struct P p) { p.x *= 2; p.y *= 2; return p; } struct P (*f)(struct P) = twice;", "show(f(f(make(1, 3))));")).toBe("(4,12)"));
    test("more arguments than registers", () => expect(run("int f(int a, struct P b, char c, struct P d, int e) { return a + b.y + c + d.x + e; }", 'printf("%d", f(1, make(0, 2), 3, make(4, 0), 5));')).toBe("15"));
    test("longs and unions", () =>
        expect(run("struct L { char c; long v; }; union U { long l; int w[2]; }; struct L inc(struct L a) { a.v += 70000; a.c++; return a; } union U flip(union U u) { int t = u.w[0]; u.w[0] = u.w[1]; u.w[1] = t; return u; }", 'struct L a = { 1, 100000 }; union U u; a = inc(inc(a)); u.l = 0x12345678; u = flip(u); printf("%d %ld %lx", a.c, a.v, u.l);')).toBe(
            "3 240000 56781234",
        ));
    test("the callee changes the original before it reads its copy", () =>
        expect(run("struct P g = { 1, 2 }; int f(struct P p) { g.x = 100; return p.x; }", 'printf("%d", f(g));')).toBe("1"));
    test("a parameter given a result is copied", () => expect(run("struct P g = { 1, 2 }; int f(struct P p) { p = make(5, 6); return p.x; }", 'printf("%d ", f(g)); show(g);')).toBe("5 (1,2)"));
    test("the result goes where the callee can see it", () =>
        expect(run("struct P g = { 1, 2 }; struct P f(void) { struct P r; r.x = g.y; r.y = g.x; return r; } struct P h(void) { struct P r = make(10, 20); r.x = g.x; return r; }", "g = f(); show(g); g = h(); show(g);")).toBe("(2,1)(2,20)"));
    test("a result written through a pointer", () => expect(run("struct P g[2];", "struct P *p = g; *p = make(1, 2); p[1] = make(3, 4); show(g[0]); show(g[1]);")).toBe("(1,2)(3,4)"));
    test("a discarded result", () => expect(run("int n; struct P f(void) { n++; return make(n, n); }", 'f(); (void)f(); printf("%d", n);')).toBe("2"));
});

describe("a flexible array at the end", () => {
    const S = "struct S { int n; char text[]; };";
    test("takes no space and reaches past the struct", () =>
        expect(output(`#include <stdlib.h>\n#include <string.h>\n${S}\nint main() { struct S *p = malloc(sizeof(struct S) + 6); p->n = 7; strcpy(p->text, "HELLO"); printf("%d %d %s %d", sizeof(struct S), p->n, p->text, p->text - (char *)p); return 0; }`)).toBe("2 7 HELLO 2"));
    test("only there, and without an initializer", () => {
        expect(() => build("struct S { char text[]; int n; }; int main() { return 0; }")).toThrow(/incomplete/);
        expect(() => build("struct S { char text[]; }; int main() { return 0; }")).toThrow(/incomplete/);
        expect(() => build("union U { int n; char text[]; }; int main() { return 0; }")).toThrow(/incomplete/);
        expect(() => build(`${S} struct S s = { 1, "A" }; int main() { return 0; }`)).toThrow(/cannot be initialized/);
    });
});

describe("code for structs by value", () => {
    test("a parameter that is only read is not copied", () => {
        const text = asm("int sum(struct P p) { return p.x + p.y; } void see(struct P p) { show(p); }", "struct P a = make(1, 2); printf(\"%d\", sum(a)); see(a);");
        expect(code(text, "sum")).not.toMatch(copies);
        expect(code(text, "show")).not.toMatch(copies);
        expect(code(text, "see")).not.toMatch(copies);
    });
    test("a parameter that is changed is copied", () => expect(code(asm("int f(struct P p) { p.x++; return p.x; }", "struct P a; f(a);"), "f")).toMatch(copies));
    test("one that the callee may change through a global is copied", () => expect(code(asm("struct P g; int f(struct P p) { g.x = 1; return p.x; }", "f(g);"), "f")).toMatch(copies));
    test("a result is written straight into a local", () => {
        const text = code(asm("", "struct P a; a = make(1, 2); show(a);"), "main");
        expect(text).not.toMatch(copies);
    });
    test("a result passes straight through", () => expect(code(asm("struct P twice(struct P p) { return make(p.x * 2, p.y); }", "show(twice(make(1, 2)));"), "twice")).toMatch(/jmp\s+_make/));
});

// Structs of one or two bytes travel in registers, like a char or an int.
const C = `struct B { char v; }; struct W { char lo, hi; }; struct I { int v; };
struct B b(int v) { struct B r; r.v = v; return r; }
struct W w(int lo, int hi) { struct W r; r.lo = lo; r.hi = hi; return r; }`;
const small = (declarations: string, body: string) => output(`${C}\n${declarations}\nint main() { ${body} return 0; }`);

describe("small structs in registers", () => {
    test("arguments and results", () =>
        expect(small("int sum(struct W x) { return x.lo + x.hi; } struct W swap(struct W x) { char t = x.lo; x.lo = x.hi; x.hi = t; return x; } int get(struct B x) { return x.v; }", 'struct W a = w(1, 2); a = swap(a); printf("%d %d %d %d", a.lo, a.hi, sum(swap(w(3, 4))), get(b(7)));')).toBe("2 1 7 7"));
    test("a field of a result and a chain", () =>
        expect(small("struct I inc(struct I x) { x.v++; return x; }", 'struct I i; i.v = 41; printf("%d %d %d", b(5).v, w(1, 9).hi, inc(inc(i)).v);')).toBe("5 9 43"));
    test("the callee changes its own copy", () => expect(small("struct W g = { 1, 2 }; int f(struct W x) { x.lo = 50; g.hi = 60; return x.lo + x.hi; }", 'printf("%d %d %d", f(g), g.lo, g.hi);')).toBe("52 1 60"));
    test("mixed with other arguments", () =>
        expect(small("struct Q { int x, y; }; long f(char c, struct W x, long l, struct B y, struct Q q) { return c + x.hi + l + y.v + q.y; }", 'struct Q q = { 0, 4 }; printf("%ld", f(1, w(0, 2), 100000, b(3), q));')).toBe("100010"));
    test("a call through a pointer", () =>
        expect(small("struct W mix(struct B a, struct W x) { x.lo += a.v; return x; } struct W (*fp)(struct B, struct W) = mix;", 'printf("%d", fp(b(3), fp(b(4), w(1, 0))).lo);')).toBe("8"));
    test("results through pointers, arrays, ?: and assignments", () =>
        expect(small("struct W g[3]; struct W pick(int c, struct W x, struct W y) { return c ? x : y; }", 'struct W *p = g, h; p[1] = w(5, 6); *p = pick(0, g[1], w(7, 8)); h = g[2] = pick(1, g[1], g[0]); printf("%d %d %d %d %d", g[0].lo, g[1].hi, g[2].lo, h.hi, (h = w(9, 9)).lo);')).toBe("7 6 5 6 9"));
    test("a union, an array inside and a volatile destination", () =>
        expect(small("union U { int w; char b[2]; }; struct A { char s[2]; }; union U lo(union U u) { u.b[1] = 0; return u; } struct A rev(struct A a) { char t = a.s[0]; a.s[0] = a.s[1]; a.s[1] = t; return a; } volatile struct A va;", 'union U u; struct A a; u.w = 0x1234; a.s[0] = 120; a.s[1] = 121; va = rev(a); printf("%x %c%c %c", lo(u).w, rev(a).s[0], rev(rev(a)).s[0], va.s[0]);')).toBe("34 yx y"));
    test("recursion", () => expect(small("struct I fib(int n) { struct I r; if (n < 2) { r.v = n; return r; } r.v = fib(n - 1).v + fib(n - 2).v; return r; }", 'printf("%d", fib(15).v);')).toBe("610"));
    test("no hidden pointer or block copy", () => {
        const text = build(`${C}\nint sum(struct W x) { return x.lo + x.hi; }\nint main() { return sum(w(1, 2)); }`).asm;
        expect(code(text, "w")).not.toMatch(/__ret|__copy/);
        expect(code(text, "main")).not.toMatch(/__copy|ldax\s+d/);
    });
});

describe("initializers", () => {
    test("a struct member takes a struct value, or its fields without braces", () =>
        expect(output("struct P { char x, y; }; struct M { struct P at; int k; }; struct N { struct M m; char s[3]; struct P q; }; struct P mk(char x, char y) { struct P p = { x, y }; return p; } struct P g = { 5, 6 }; int main() { struct P a = { 1, 2 }; struct M m = { mk(3, 4), 7 }, m2 = { a, 8 }, m3 = { 9, 10, 11 }; struct N n = { m, \"AB\", g }, n2 = { 1, 2, 3, 'C', 'D', 0, 4, 5 }; printf(\"%d %d %d|%d %d %d|%d %d %d|%d %d %d %s %d %d|%d %d %d %s %d %d\", m.at.x, m.at.y, m.k, m2.at.x, m2.at.y, m2.k, m3.at.x, m3.at.y, m3.k, n.m.at.x, n.m.at.y, n.m.k, n.s, n.q.x, n.q.y, n2.m.at.x, n2.m.at.y, n2.m.k, n2.s, n2.q.x, n2.q.y); return 0; }")).toBe(
            "3 4 7|1 2 8|9 10 11|3 4 7 AB 5 6|1 2 3 CD 4 5"));
});

describe("where a struct result goes", () => {
    const P = "struct P { int x, y, z; } g, t[3]; struct P make(int k) { struct P r; r.x = k; r.y = g.x; r.z = 0; return r; }";
    const main = (body: string, decls = "") => code(build(`${P}\n${decls}\nint main(void) { ${body} return 0; }`).asm, "main");
    test("straight to a global, an element or through a pointer", () => {
        expect(main("g = make(1);")).toMatch(/lxi\s+h, _g\s+call _make\s+lxi/);
        expect(main("t[2] = make(1);")).toMatch(/lxi\s+h, _t\+12\s+call _make\s+lxi/);
        expect(main("struct P *p = (struct P *)rk_getc(); *p = make(1);", "#include <rk86.h>")).not.toMatch(/__t\b/);
    });
    test("through a temporary when the function may write it early, or the places may overlap", () => {
        expect(main("g = f(1);", "struct P f(int k) __naked { asm { ret } }")).toMatch(/_main__t/);
        expect(main("struct P (*volatile f)(int) = make; g = f(1);")).toMatch(/_main__t/);
        const u = "union { struct { char pad; struct P p; } a; struct P b; } u; struct P same(struct P a) { return a; }";
        expect(main("u.a.p = same(u.b);", u)).toMatch(/_main__t/);
        expect(main("g = same(t[1]);", u)).not.toMatch(/_main__t/);
    });
    test("the function still sees the old value", () =>
        // the output is that of the host compiler
        expect(output(`struct P { int x, y, z; };
struct P g = { 1, 2, 3 }, h, t[3], *gp = &t[1];
union U { struct { char pad; struct P p; } a; struct P b; } u;
struct P swap(struct P a) { struct P r; r.x = a.z; r.y = a.y; r.z = a.x; return r; }
struct P same(struct P a) { return a; }
struct P bump(void) { struct P r; g.x += 10; r = g; g.x += 10; r.y = g.x; return r; }
struct P at(int i) { return t[i]; }
struct P pass(struct P a) { return a.x > 2 ? swap(a) : same(a); }
struct P lit(int k) { return (struct P){ g.z, g.x, k }; }
struct P down(struct P a, int n) { struct P r; if (!n) return a; r = down(a, n - 1); r.x += n; a = down(r, 0); a.y += g.y; return a; }
int keeps(struct P a) { struct P l; l = swap(a); return a.x + l.x; }
int spoils(struct P a) { g = swap(a); return a.x * 100 + g.x; }
void show(struct P p) { printf("%d %d %d,", p.x, p.y, p.z); }
int main(void) {
    int i = 0; struct P l = { 7, 8, 9 }, *lp = &l;
    g = swap(g); show(g); g = bump(); show(g); g = lit(4); show(g); g = pass(g); show(g); g = same(g); show(g);
    t[2] = swap(g); *gp = at(2); show(t[1]); t[i++] = at(1); show(t[0]); t[0] = pass(t[0]); show(t[0]);
    *lp = swap(l); show(l); l = swap(*lp); show(l); g = h = swap(l); show(g); show(h);
    u.b.x = 1; u.b.y = 2; u.b.z = 3; u.a.p = same(u.b); show(u.a.p); u.b = same(u.a.p); show(u.b);
    g = down(g, 3); show(g); t[1] = down(t[1], 2); show(t[1]);
    printf("%d ", keeps(g)); printf("%d ", spoils(g)); show(g); show(swap(g = swap(g)));
    return 0;
}`)).toBe("3 2 1,13 23 1,1 13 4,1 13 4,1 13 4,4 13 1,4 13 1,1 13 4,9 8 7,7 8 9,9 8 7,9 8 7,1 2 3,1 2 3,15 32 7,7 77 1,22 1507 7 32 15,7 32 15,"));
});

describe("block copies", () => {
    test("copies of 256 bytes and more", () =>
        expect(output("struct A { char b[256]; } a, b; struct B { char b[300]; } c, d; int main() { int i; for (i = 0; i < 256; i++) b.b[i] = i; for (i = 0; i < 300; i++) d.b[i] = i + 1; a = b; c = d; printf(\"%d %d %d %d %d\", a.b[0], a.b[255], c.b[0], c.b[255], c.b[299]); return 0; }")).toBe("0 255 1 0 44"));
    test("small ones are unrolled, large ones loop", () => {
        const text = build("struct S { char b[3]; } a, b; struct L { char b[40]; } c, d; struct S *p; int main() { *p = b; a = b; c = d; return 0; }").asm;
        expect(code(text, "main")).toMatch(/ldax\s+d/);
        expect(code(text, "main")).toMatch(/lhld\s+_b\b/);
        expect(code(text, "main")).toMatch(/__copy/);
    });
    test("copies of every size between fixed and computed places", () =>
        expect(output("struct S1 { char a; } a1, b1 = { 1 }; struct S5 { char a[5]; } a5, b5 = { 1, 2, 3, 4, 5 }; struct S9 { char a[9]; } a9, b9 = { 9, 8, 7, 6, 5, 4, 3, 2, 1 }; int main() { struct S5 *p = &a5; char i; a1 = b1; *p = b5; a9 = b9; for (i = 0; i < 5; i++) printf(\"%d\", a5.a[i]); a5 = b5; printf(\" %d %d %d\", a1.a, a5.a[4], a9.a[8]); return 0; }")).toBe("12345 1 5 1"));
});

describe("errors", () => {
    for (const [source, message] of [
        ["int f(int n, ...); struct P g; void main() { f(1, g); }", "cannot be a variable argument"],
        ["struct Q { int a; }; struct P g; struct Q h; void main() { g = h; }", "cannot be converted"],
        ["struct P g; int f(struct P p); void main() { f(1); }", "cannot be converted"],
        ["void main() { &make(1, 2); }", "has no address"],
        ["void main() { make(1, 2).x = 5; }", "cannot be assigned"],
        ["int f(struct P p __reg(hl));", "passed by address"],
    ]) test(source, () => expect(() => build(`#include <stdio.h>\n${P}\n${source}`)).toThrow(message));
});
