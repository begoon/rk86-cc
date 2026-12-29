import { describe, expect, test } from "bun:test";
import { build, exec, output, value } from "./util.ts";

const main = (body: string, decls = "") => output(`${decls}\nvoid main() { ${body} }`);

describe("expressions", () => {
    test.each([
        ["1 + 2 * 3", 7], ["(5 - 8) / 2", -1], ["-7 % 3", -1], ["7 / -2", -3], ["1 << 10", 1024], ["-16 >> 2", -4], ["0xFFFF >> 12", 15],
        ["~5", -6], ["!5", 0], ["3 > 2 ? 10 : 20", 10], ["sizeof(int)", 2], ["sizeof(char[10])", 10], ["(char)300", 44], ["(signed char)200", -56],
        ["'A'", 65], ["0b101", 5], ["017", 15], ["1 && 0 || 1", 1], ["(1, 2, 3)", 3],
    ])("constant %s", (e, v) => expect(value(e)).toBe(v));

    test.each([
        ["a + b", 93], ["a - b", 107], ["a * b", -700], ["a / b", -14], ["a % b", 2], ["b / 2", -3], ["b >> 1", -4], ["a << 3", 800], ["a & b", 96],
        ["a | b", -3], ["a ^ b", -99], ["a < b", 0], ["b < a", 1], ["b < 0", 1], ["b >= 0", 0], ["u > 5", 1], ["(unsigned)b > u", 1], ["c + 1", 256],
        ["(char)(c + 1)", 0], ["s", -3], ["s + c", 252], ["c * c", -511], ["u / 7", 5714], ["u % 7", 2], ["-a", -100], ["a == 100", 1], ["a != 100", 0],
        ["u >> 7", 312], ["u >> 8", 156], ["a * 78", 7800], ["c >> 3", 31], ["c / 10", 25], ["c % 10", 5],
    ])("variables %s", (e, v) => expect(value(e, "int a = 100; int b = -7; unsigned u = 40000; char c = 255; signed char s = -3;")).toBe(v));

    test("signed comparison across the overflow boundary", () => {
        expect(main(`printf("%d%d%d%d", x < y, x > y, y <= x, y >= x);`, "int x = -30000, y = 30000;")).toBe("1001");
    });
    test("short circuit", () => {
        expect(main(`char a = 0; if (a && f()) putchar('x'); if (!a || f()) putchar('y');`, "char f() { putchar('!'); return 1; }")).toBe("y");
    });
    test("compound assignment evaluates its target once", () => {
        expect(main(`a[f()] += 5; a[f()]++; b[f()] *= 3; printf("%d %d %d %d", n, a[1], a[2], b[3]);`, "char n; char a[4]; int b[4] = {1, 2, 3, 4}; char f() { return ++n; }")).toBe("3 5 1 12");
    });
});

describe("statements", () => {
    test("loops", () => {
        expect(main(`int i; for (i = 0; i < 5; i++) { if (i == 1) continue; if (i == 4) break; printf("%d", i); } while (i--) putchar('.'); do putchar('#'); while (++i < 2);`)).toBe("023....###");
    });
    test("a loop that only counts runs down to zero", () => {
        const r = exec(`#include <stdio.h>\nvoid main() { for (int i = 0; i < 10; i++) rk_putc('*'); }`);
        expect(r.out).toBe("*".repeat(10));
        expect(r.asm).toContain("dcr  b");
    });
    test("256 and more iterations", () => {
        expect(main(`unsigned n = 0; for (int i = 0; i < 256; i++) n++; for (int i = 0; i < 300; i++) n++; for (char i = 0; i < 255; i++) n++; printf("%u", n);`)).toBe("811");
    });
    test("switch, dense and sparse", () => {
        const f = `int f(int x) { switch (x) { case 0: return 10; case 1: case 2: return 12; case 3: x++; case 4: return x; case 5: return 5; case 6: return 66; case 7: return 77; default: return -1; } }
                   int g(int x) { switch (x) { case -5: return 1; case 300: return 2; case 1000: return 3; } return 4; }`;
        expect(main(`int i; for (i = -1; i < 9; i++) printf("%d ", f(i)); printf("%d%d%d%d", g(-5), g(300), g(1000), g(0));`, f)).toBe("-1 10 12 12 4 4 5 66 77 -1 1234");
    });
    test("goto", () => {
        expect(main(`char n = 0; again: putchar('a' + n); if (++n < 3) goto again;`)).toBe("abc");
    });
});

describe("data", () => {
    test("structs, unions, pointers", () => {
        const d = `struct P { char x; int y; struct { char a, b; } in[2]; }; struct P p = { 1, 2, { { 3, 4 }, { 5, 6 } } }; struct P q; union { int w; char b[2]; } u;`;
        expect(main(`struct P *r = &q; q = p; r->y += 40; r->in[1].b++; u.w = 0x4142; printf("%d %d %d %d %c%c", q.x, r->y, q.in[1].b, p.y, u.b[0], u.b[1]);`, d)).toBe("1 42 7 2 BA");
    });
    test("arrays of arrays and of pointers", () => {
        expect(main(`char i; for (i = 0; i < 3; i++) printf("%s=%d ", names[i], m[i][1]); m[2][0] = 9; printf("%d", m[2][0]);`, `const char *names[] = { "ONE", "TWO", "THREE" }; int m[3][2] = { { 1, 2 }, { 3, 4 }, { 5, 6 } };`)).toBe("ONE=2 TWO=4 THREE=6 9");
    });
    test("local aggregates and static locals", () => {
        expect(main(`f(); f(); f();`, `void f() { static int n = 5; char s[] = "AB"; int v[3] = { n, 7 }; s[0] += n++; printf("%s%d%d%d ", s, v[0], v[1], v[2]); }`)).toBe("FB570 GB670 HB770 ");
    });
    test("function pointers", () => {
        expect(main(`char i; for (i = 0; i < 2; i++) printf("%d ", ops[i](7, 3)); printf("%d", apply(sub, 1));`, `int add(int a, int b) { return a + b; } int sub(int a, int b) { return a - b; } int (*ops[])(int, int) = { add, sub }; int apply(int (*f)(int, int), int x) { return f(x, 10); }`)).toBe("10 4 -9");
    });
    test("uninitialized globals are zero", () => expect(main(`printf("%d%d%d", a, b[299], c);`, "int a; char b[300]; char c;")).toBe("000"));
    test("page-aligned tables are indexed without arithmetic", () => {
        const r = exec(`char t[256] __align(256); char k; char f(char i) { return t[i]; } void main() { t[7] = 5; k = f(7); }`);
        expect(r.asm).toContain("mvi  h, HIGH(_t)");
    });
    test("pointer walk", () => expect(main(`char *p = s; while (*p) rk_putc(*p++ + 1); printf("%d", p - s);`, `char s[] = "HAL";`)).toBe("IBM3"));
});

describe("functions", () => {
    test("recursion", () => {
        expect(main(`printf("%u %d ", fact(7), fib(12)); hanoi(3, 'A', 'B', 'C');`, `unsigned fact(char n) { return n ? n * fact(n - 1) : 1; } int fib(int n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); } void hanoi(char n, char a, char b, char c) { if (!n) return; hanoi(n - 1, a, c, b); printf("%c%c ", a, c); hanoi(n - 1, b, a, c); }`)).toBe("5040 144 AC AB CB AC BA BC AC ");
    });
    test("recursion with local arrays and pointers to locals", () => {
        const r = exec(`#include <stdio.h>
            void show(unsigned n) { char d[3]; int k = n % 10; int *p = &k; d[0] = '0' + *p; d[1] = 0; if (n > 9) show(n / 10); printf("%s%d", d, *p); }
            void main() { show(1234); }`);
        expect(r.out).toBe("11223344");
        expect(r.sp).toBe(0x7600);
    });
    test("mutual recursion", () => expect(main(`printf("%d%d", even(10), even(7));`, `char odd(char n); char even(char n) { return n ? odd(n - 1) : 1; } char odd(char n) { return n ? even(n - 1) : 0; }`)).toBe("10"));
    test("more arguments than registers", () => expect(main(`printf("%d", f(1, 2, 3, 4, f(1, 1, 1, 1, 1)));`, `int f(int a, int b, int c, int d, int e) { return a + b * 2 + c * 3 + d * 4 + e * 5; }`)).toBe("105"));
    test("K&R definitions", () => expect(output(`add(a, b) int a, b; { return a + b; } main() { printf("%d", add(2, 3)); }`)).toBe("5"));
    test("register arguments go straight through", () => {
        const o = build("int add(int a, int b) { return a + b; } int r; void main() { r = add(1, 2); }");
        expect(o.asm).toMatch(/_add:\n    dad  d\n    ret/);
    });
    test("unused functions and data are left out", () => expect(build(`char big[1000] = {1}; void f() { big[0]++; } void main() { }`).code.length).toBeLessThan(12));
    test("frames of functions that are never active together overlap", () => {
        const f = (n: string) => `int ${n}(int a) { char b[100]; b[a] = 1; return b[a]; }`;
        const o = build(`${f("f")} ${f("g")} int r; void main() { r = f(1) + g(2); }`);
        expect(o.end - o.start - o.code.length).toBeLessThan(120);
    });
});

describe("machine access", () => {
    test("a monitor call is a register load and a CALL", () => {
        const o = build(`#include <rk86.h>\nvoid main() { rk_putc('A'); rk_puts("B"); }`);
        expect(o.asm).toContain("mvi  c, 41h\n    call 0F809h");
        expect(o.asm).toMatch(/lxi  h, str_\d+\n    jmp  0F818h/);
    });
    test("variables stay in registers across monitor calls that keep them", () => {
        const o = build(`#include <rk86.h>\nvoid main() { for (char c = 'A'; c <= 'Z'; c++) rk_putc(c); }`);
        expect(o.asm).not.toContain("push b");
        expect(o.asm).not.toContain("sta  ");
    });
    test("register variables", () => {
        expect(main(`HL = 1234; DE = 4321; asm { dad d } n = HL; printf("%u ", n); C = 'x'; asm { call 0F809h } A = 5; B = A; A += B; k = A; printf("%d", k);`, "unsigned n; char k;")).toBe("5555 x10");
    });
    test("a routine with several results", () => {
        expect(main(`swap(1, 2); x = HL; y = DE; if (CY) putchar('c'); printf("%d%d", x, y);`, "int x, y; void swap(int a, int b) __naked { asm { xchg / stc / ret } }")).toBe("c21");
    });
    test("results in other registers", () => expect(main(`printf("%u", rk_checksum(d, d + 2));`, "char d[3] = { 1, 2, 3 };")).toBe(String(((1 + 2) << 8) | 6)));
    test("asm operands and labels", () => {
        expect(main(`char i = 3; asm { lda {i} \n loop: mvi c, {K} \n call 0F809h \n dcr a \n jnz loop \n sta {g} } printf("%d", g);`, "enum { K = 'z' }; char g = 9;")).toBe("zzz0");
    });
    test("naked functions get their arguments in registers", () => {
        const o = exec(`#include <stdio.h>\nchar hi(unsigned x) __naked { asm { mov a, h \n ret } }\nvoid main() { printf("%d", hi(0x1234)); }`);
        expect(o.out).toBe("18");
    });
    test("fixed addresses", () => expect(build("char port __at(0x8001); char r; void main() { port; r = port; port = 1; }").asm.match(/8001h/g)!.length).toBe(3));
    test("volatile memory is read every time", () => {
        const o = build("volatile char v; char r; void main() { r = v; r = v; while (v) ; }");
        expect(o.asm.match(/lda  _v/g)!.length).toBe(3);
    });
});

describe("library", () => {
    test("printf", () => {
        expect(main(`printf("%d %5d|%05d|%u|%x|%02x|%04x|%c|%s|%6s|%%\\n", -12, -12, 42, 65535u, 0xBEE, 10, 0xAB, 'Z', "str", "pad");`)).toBe("-12   -12|00042|65535|BEE|0A|00AB|Z|str|   pad|%\r\n");
        expect(main(`printf("%d %d %5u|%7u|%3d", a, b, c, c, a);`, "int a = -32767 - 1, b = 0; unsigned c = 123;")).toBe("-32768 0   123|    123|-32768");
    });
    test("strings", () => {
        expect(main(`strcpy(b, "ABC"); strcat(b, "DEF"); memmove(b + 1, b, 4); memset(b, '-', 1); printf("%s %u %d %d %d %s", b, strlen(b), strcmp("A", "B"), strcmp("B", "A"), strcmp("A", "A"), strchr(b, 'D'));`, "#include <string.h>\nchar b[20];")).toBe("-ABCDF 6 -1 1 0 DF");
    });
    test("stdlib", () => {
        expect(main(`printf("%d %d %s %s %d", atoi("-123"), atoi(" 77"), utoa(60000, b), itoa(-5, b + 10), abs(-9)); for (int i = 0; i < 500; i++) if (random(6) > 5) putchar('!');`, "#include <stdlib.h>\nchar b[20];")).toBe("-123 77 60000 -5 9");
    });
    test("input", () => expect(output(`char b[10]; void main() { gets_s(b, 5); printf("[%s]", b); }`, "ABX\bCDEF\r")).toBe("ABX\b \bCD\r\n[ABCD]"));
    test("Russian text becomes KOI-7", () => {
        expect(main(`rk_puts("ПРИВЕТ");`)).toBe("priwet");
        expect(output(`void main() { rk_puts("abc"); }`, "", { upper: true })).toBe("ABC");
    });
});

describe("preprocessor", () => {
    test("macros", () => {
        const d = `#define SQ(x) ((x) * (x))
#define STR(x) #x
#define CAT(a, b) a##b
#define EACH(f, ...) f(__VA_ARGS__)
#define SELF SELF
int CAT(va, lue) = 3; int SELF = 4;
#if defined(SQ) && SQ(3) == 9 && !defined(NOPE)
#define OK 1
#elif 1
#error wrong
#else
#error wrong
#endif`;
        expect(main(`printf("%d%s%d%d%d", SQ(value + 1), STR(a b), OK, SELF, EACH(SQ, 2));`, d)).toBe("16a b144");
    });
});

describe("preprocessor details", () => {
    const X = "#define S(x) #x\n#define X(x) S(x)\n#define CAT(a, b) a##b\n";
    const text = (d: string, e: string) => main(`printf("%s", ${e});`, `${X}${d}`);
    const branch = (cond: string, d = "") => main('printf("%d", R);', `${d}\n#if ${cond}\n#define R 1\n#else\n#define R 0\n#endif`);
    const refused = (d: string, m = "") => expect(() => main(m, d));
    test("#if has 64 bits, and unsigned numbers", () => {
        for (const c of ["(0x80000000 | 1) > 0", "~0u > 0", "-1 > 0u", "0u - 1 > 0", "(1 << 31) > 0", "0xFFFFFFFFFFFF > 1", "5LL == 5", "-7 / 2 == -3", "(0 ? 1u : -1) > 0", "'A' == 65"]) expect([c, branch(c)]).toEqual([c, "1"]);
        for (const c of ["~0 > 0", "4294967295 == -1", "-1 > 0"]) expect([c, branch(c)]).toEqual([c, "0"]);
    });
    test("#if does not evaluate what C does not", () => {
        expect(branch("defined(N) && 100 / N > 5")).toBe("0");
        expect(branch("!defined(N) || 100 % N")).toBe("1");
        expect(branch("1 ? 2 : 1 / 0")).toBe("1");
        refused("#if 1 / 0\n#endif").toThrow("division by zero in #if");
    });
    test("the spaces of #x after an expansion", () => {
        const d = "#define ONE 1\n#define P(a, b) a + b\n#define T(a) [a]\n#define E\n";
        for (const [e, want] of [["-ONE", "-1"], ["P(1,2)", "1 + 2"], ["T( 1)", "[1]"], ["a E b", "a b"], ["a\nb", "a b"], ["a \\\nb", "a b"], ["a\\\nb", "ab"], ["ONE+T( 2 ) ONE", "1+[2] 1"], [`"a\\n" '"'`, `"a\\n" '"'`]]) expect(text(d, `X(${e})`)).toBe(want);
    });
    test("## makes numbers and names out of any pieces", () => {
        expect(main('printf("%d %d %d %d", HEX(1F), CAT(v, 2x), CAT(a_, 1_2), CAT(1, 2u));', `${X}#define HEX(n) 0x##n\nint v2x = 5, a_1_2 = 4;`)).toBe("31 5 4 12");
        expect(text("#define M(a, b) a ## #b\n", "M(, hi)")).toBe("hi");
    });
    test("only parentheses keep a comma inside an argument", () =>
        expect(main('int v[2] = PAIR({1, 2}); printf("%d%d", v[1], ONE((3, 4)));', "#define PAIR(a, b) a, b\n#define ONE(x) x")).toBe("24"));
    test("skipped text may be anything", () => {
        for (const s of ["don't", 'an "open string', "float x = 1.5;", "asm { mov a, b", "$ ` \\ @ 3abc 0x 089", "#error Can't", "#if ((\n#elif also (\n#endif", '#include "nothing.h"', "5LL 99999999999"]) expect(main('printf("%d", k);', `#if 0\n${s}\n#endif\nint k = 2;`)).toBe("2");
        for (const [s, why] of [["int a = 08;", "bad digit"], ["int a = 0x;", "bad number 0x"], ["int a = 'b;", "missing '"], ["int a = 1.5;", "floating point"], ["int a = `;", "unexpected character"], ["int a = 5LL;", "long long"]]) refused("", s).toThrow(why);
    });
    test("a backslash joins lines anywhere", () => {
        expect(main('printf("%d %d", ab, __LINE__); // no \\\n more\n', "#def\\\nine N 1\\\n2\nint a\\\nb = N >\\\n> 1; // one \\\nint ab = 1;")).toBe("6 9");
        expect(main('printf("a\\\r\nb");')).toBe("ab");
        expect(main("NOPS printf(\"%d\", 1);", "#define NOPS asm { nop \\\n nop }\n")).toBe("1");
    });
    test("#line, _Pragma, #ident, digraphs, __STDC__ and the date", () => {
        expect(output('int main(void) {\n#line 500 "x.c"\nprintf("%d %s", __LINE__, __FILE__); return 0; }')).toBe("500 x.c");
        expect(main("printf(\"%d %d %d\", a<:1:>, (int)sizeof(__DATE__), (int)sizeof __TIME__);", '#ident "x"\n_Pragma("once") int a<:2:> = <%1, 2%>;')).toBe("2 12 9");
        expect(branch("__STDC__ && __STDC_VERSION__ >= 199901L && defined(__LINE__)")).toBe("1");
        refused("#line 7\nint a = ;").toThrow('unexpected ";"');
    });
    test("mistakes in directives", () => {
        for (const [d, why] of [["#if 1\n#else\n#else\n#endif", "#else after #else"], ["#if 1\n#else\n#elif 1\n#endif", "#elif after #else"], ["#define F(a, a) a", "duplicate macro parameter"], ["#define F(a) #b", "# must be followed"], ["#define F(a) ## a", "## needs"], ["#define F a ##", "## needs"]]) refused(d).toThrow(why);
    });
});

describe("declarations", () => {
    const refused = (d: string, m = "") => expect(() => main(m, d));
    test("a global or static _Bool with a value", () =>
        expect(main('static _Bool s = 256; printf("%d%d%d%d%d", a, b, c[1], c[2], s);', "_Bool a = 1, b = !1, c[3] = { 0, 1, 700 };")).toBe("10111"));
    test("extern in a function, defined later", () => {
        expect(output('int f(void) { extern int z; return z; } int main(void) { extern int z; z++; printf("%d %d", z, f()); return 0; } int z = 8;')).toBe("9 9");
        expect(output('int main(void) { extern char v[]; printf("%s", v); return 0; } char v[] = "ok";')).toBe("ok");
    });
    test("_Alignof", () => expect(main('printf("%d", _Alignof(int));')).toBe("1"));
    test("two declarations must agree", () => {
        for (const d of ["int a; char a;", "extern char *p; int *p;", "int f(int); int f(char *x) { return 0; }", "int f(void); char f(void) { return 0; }", "int f(void) { extern int z; return z; } char z;", "int v[2]; int v[3];"]) refused(d).toThrow("declared with");
        expect(main('printf("%d", (int)sizeof v + f(1));', "extern int v[]; int v[3]; int v[]; int f(); int f(int x) { return x; } extern const char c; const char c = 1;")).toBe("7");
    });
    test("types and names that make no sense", () => {
        for (const t of ["int char", "long char", "signed unsigned", "short long", "unsigned void", "int int"]) refused(`${t} a;`).toThrow("is not a type");
        refused("static extern int a;").toThrow("only one of");
        refused("int f(int a) { int a = 5; return a; }").toThrow("already declared");
        expect(main('printf("%d", f(1));', "int f(int a) { { int a = 5; return a; } }")).toBe("5");
    });
});

describe("initializers", () => {
    const show = (decl: string, expr: string, before = "") => expect(main(`${before} printf("%d %d %d %d", ${expr});`, decl));
    test("a designator inside a member, and what follows it", () => {
        show("struct P { int x, y; }; struct P p[3] = { [1].y = 4, 5 };", "p[0].y, p[1].x, p[1].y, p[2].x").toBe("0 0 4 5");
        show("struct { int k; struct { char c[3]; int v; } in; } s = { .in.c[1] = 7, 8, 9 };", "s.k, s.in.c[1], s.in.c[2], s.in.v").toBe("0 7 8 9");
        show("struct P { int x, y; }; struct { struct P p; int z; } s = { 1, .z = 3 };", "s.p.x, s.p.y, s.z, 0").toBe("1 0 3 0");
    });
    test("an unnamed struct or union is one member", () => {
        const u = "struct S { int k; union { int i; char c[2]; }; int z; };";
        show(`${u} struct S s = { 1, 2, 3 };`, "s.k, s.i, s.z, 0").toBe("1 2 3 0");
        show(u, "s.k, s.i, s.z, 0", "int q = 2; struct S s = { 1, q, 3 };").toBe("1 2 3 0");
        show(`${u} struct S s = { 1, .c = { 4, 5 }, 6 };`, "s.k, s.c[0], s.c[1], s.z").toBe("1 4 5 6");
        show("struct { int k; struct { char a, b; }; int z; } s = { 1, { 2 }, 4 };", "s.k, s.a, s.b, s.z").toBe("1 2 0 4");
    });
    test("the last value of an element counts", () => {
        show("int a[4] = { 1, 2, 3, [1] = 9, 8 };", "a[0], a[1], a[2], a[3]").toBe("1 9 8 0");
        show("", "a[0], a[1], a[2], a[3]", "int q = 5; int a[4] = { q, q, 3, [0] = 9, [2] = q, [1] = 7 };").toBe("9 7 5 0");
        show("union { char c[2]; int i; } u = { .i = 0x4142, .c = { 7 } };", "u.c[0], u.c[1], 0, 0").toBe("7 0 0 0");
    });
});

describe("small things real programs use", () => {
    test("__func__", () => expect(main('printf("%s ", __func__); other();', 'void other(void) { printf("%s", __func__); }')).toBe("main other"));
    test("_Noreturn and qualifiers in array parameters", () =>
        expect(main('int a[3] = { 1, 2, 3 }; if (!a[0]) die(); printf("%d", f(a, a));', "_Noreturn void die(void) { for (;;); } int f(int a[static 3], int b[const]) { return a[2] + b[1]; }")).toBe("5"));
    test(", ## __VA_ARGS__ and empty arguments of ##", () => {
        expect(main('LOG("a"); LOG("%d%d", ONE, 2);', "#define ONE 1\n#define LOG(f, ...) printf(f, ##__VA_ARGS__)\n")).toBe("a12");
        expect(main('printf("%d %d %d", J(,2), J(3,), K(,,4));', "#define J(a, b) one a##b\n#define K(a, b, c) one a##b##c\n#define one 10 *\n")).toBe("20 30 40");
    });
});

describe("compound literals and static assertions", () => {
    const P = "struct P { int x, y; }; int get(struct P *p) { return p->y; } int sum(struct P p) { return p.x + p.y; }";
    test("as arguments and values", () => expect(main('struct P a; a = (struct P){ 3, 4 }; printf("%d %d %d %d", sum((struct P){ 1, 2 }), get(&(struct P){ .y = 5 }), a.y, (struct P){ 9, 10 }.y);', P)).toBe("3 5 4 10"));
    test("arrays, scalars and strings", () => expect(main('char *s = (char[]){ "hey" }; printf("%d %d %s", (int[]){ 4, 5, 6 }[1], (int){ 42 }, s);')).toBe("5 42 hey"));
    test("made again on every pass", () => expect(main('int i, t = 0; for (i = 0; i < 3; i++) { int *p = (int[]){ i, i * 2 }; p[1] += 1; t += p[0] + p[1]; } printf("%d", t);')).toBe("12"));
    test("an lvalue", () => expect(main('struct P *p = &(struct P){ 7 }; p->y++; (struct P){ 1, 1 }.x = 5; printf("%d %d", p->x, p->y);', P)).toBe("7 1"));
    test("static outside functions", () => expect(main('printf("%d %d", gp->y, ga[2]);', "struct P { int x, y; }; struct P *gp = &(struct P){ 7, 8 }; int *ga = (int[]){ 10, 20, 30 };")).toBe("8 30"));
    test("_Static_assert at file scope, in a struct and in a block", () =>
        expect(main('_Static_assert(sizeof(long) == 4, "long"); printf("ok");', '_Static_assert(sizeof(int) == 2, "int"); _Static_assert(1); struct T { char a; static_assert(sizeof(char) == 1); };')).toBe("ok"));
    test("a partial initializer zeroes the rest", () =>
        expect(main("dirty(); use(1, 2);", 'void dirty(void) { char junk[8]; int i; for (i = 0; i < 8; i++) junk[i] = 0x55; } void use(char x, char y) { struct { int a; char b; char c; } s = { x, y }; char t[2] = { y }; printf("%d %d %d %d", s.a, s.b, s.c, t[1]); }')).toBe("1 2 0 0"));
});

describe("errors", () => {
    test.each([
        ["void main() { x = 1; }", "1: error: x is not declared"], ["void main() { foo(); }", "foo is not declared"], ["float f; void main() {}", "floating point is not supported"],
        ["long long x; void main() {}", "long long is not supported"], ["int f(int a) { return a; }\nvoid main() { f(); }", "2: error: f takes 1 argument, got 0"],
        ["void main() { 5 = 6; }", "cannot be assigned to"], ["const int k = 1; void main() { k = 2; }", "const"], ["void f(); void main() { f(); }", "f() is declared but not defined"],
        ["int x;", "main() is not defined"], ["void main() { break; }", "break outside a loop"], ["void main() { return 1; }", "returns no value"],
        ["void main() { char c = \"\u4e2d\"[0]; }", "not in the RK86 character set"], ["struct S { int a; } s; void main() { s.b = 1; }", "no field b"],
        ["void main() { int a[2]; a = 0; }", "cannot be assigned to"], ["void main() { goto x; }", "label x is not defined"], ["void main() { int a; int a; }", "already declared"],
        ["int v; void main() { v = 1 / 0; }", "division by zero"], ['_Static_assert(sizeof(int) == 4, "int is 4");', "static assertion failed: int is 4"],
        ["_Static_assert(0);", "static assertion failed"], ["int x; _Static_assert(x);", "a constant is needed"], ["struct T; void main() { (struct T){ 1 }; }", "cannot be a compound literal"],
        ["int a[2] = { [5] = 1 };", "the array has no element 5"], ["int a[2] = { [0].x = 1 };", "int has no members"], ["struct { union { int a; }; } s = { .b = 1 };", "no field b"],
    ])("%s", (src, message) => {
        let text = "";
        try {
            build(src);
        } catch (e) {
            text = String(e);
        }
        expect(text).toContain(message);
    });
});

describe("signed comparisons of small values", () => {
    const xs = [0, 1, 2, 3, 127, 128, 254, 255];
    const program = `#include <stdio.h>
        unsigned char xs[] = { ${xs} };
        void main() {
            for (char i = 0; i < ${xs.length}; i++)
                for (char j = 0; j < ${xs.length}; j++) {
                    unsigned char x = xs[i], w = xs[j];
                    putchar('0' + (x < w - 1) + 2 * (x - 2 >= w) + 4 * (x - 3 < w - 1));
                }
        }`;
    test("x < w - 1 becomes x + 1 < w without the sign helper", () => expect(build(program).asm).not.toMatch(/__scmp/));
    test("and gives C's results at the edges", () =>
        expect(exec(program).out).toBe(xs.flatMap((x) => xs.map((w) => String(+(x < w - 1) + 2 * +(x - 2 >= w) + 4 * +(x - 3 < w - 1)))).join("")));
});

describe("values kept around a loop", () => {
    const copy = "char a[9], b[9]; void copy(char *d, const char *s) { while ((*d = *s) != 0) { d++; s++; } }";
    const cmp = "char a[9], b[9]; int cmp(const char *p, const char *q) { while (*p && *p == *q) { p++; q++; } return *p - *q; }";
    const asm = (src: string, main: string, name: string) => build(`${src}\nint main(void) { ${main} return 0; }`).asm.split(/\n(?=_\w+:)/).find((x) => x.startsWith(`_${name}:`)) ?? "";
    test("two pointers stay in registers", () => {
        expect(asm(copy, "copy(a, b);", "copy")).not.toMatch(/lhld|shld/);
        expect(asm(cmp, "return cmp(a, b);", "cmp")).not.toMatch(/lhld|shld/);
    });
    test("what changes on the way round is not taken for granted", () =>
        expect(output(`int g = 3, t[4] = { 1, 2, 3, 4 };
unsigned fib(char n) { unsigned a = 0, b = 1; while (n--) { unsigned c = a + b; a = b; b = c; } return a; }
int late(int n) { int p = 7, q = 7, s = 0; do { s = s * 3 + p - q; if (n == 2) q = 5; p = 7; } while (--n); return s; }
int seen(int *p) { int s = 0; char k; for (k = 0; k < 4; k++) { s += g; *p += k; s = s * 2 + g; } return s; }
int nest(void) { int i, j, x = 1, y = 1, s = 0; for (i = 0; i < 3; i++) { for (j = 0; j < 3; j++) { s += x == y; if (j == i) x++; } y = x; } return s * 100 + x; }
int back(int n) { int x = 1, y = 1; again: if (x != y) return n * 10 + y; if (n > 3) y = 2; n++; goto again; }
int swap(void) { int *p = t, *q = t + 2, *u; char k; int s = 0; for (k = 0; k < 5; k++) { s = s * 3 + *p; u = p; p = q; q = u; } return s; }
int main(void) { printf("%u %d %d %d %d %d", fib(20), late(4), seen(&g), nest(), back(0), swap()); return 0; }`)).toBe("6765 2 161 604 52 181"));
});

describe("copies that are only read", () => {
    const source = `unsigned digits(unsigned n, const unsigned *p) {
    unsigned d = 0;
    for (unsigned char k = 0; k < 3; k++) {
        unsigned power = *p++;
        while (n >= power) { n -= power; d++; }
    }
    return d;
}
const unsigned powers[] = { 100, 10, 1 };`;
    test("a word in BC is subtracted from BC, not copied to DE first", () => {
        const text = build("unsigned a[9], g; void tick(unsigned i) { a[i] = g++; }\nunsigned rest(unsigned n, unsigned m) { char k = 0; while (k < 3) { g -= m; tick(k); a[k] -= m; k++; } return n; }\nint main(void) { return rest(987, 10); }").asm;
        const f = text.split(/\n(?=_\w+:)/).find((x) => x.startsWith("_rest:")) ?? "";
        expect(f).toMatch(/sbb\s+b/);
        expect(f).not.toMatch(/mov\s+[de], [bc]/);
    });
    test("*p++ of a word moves p on once, without stepping back", () => {
        const text = build(`${source}\nint main(void) { return digits(987, powers); }`).asm;
        const f = text.split(/\n(?=_\w+:)/).find((x) => x.startsWith("_digits:")) ?? "";
        expect(f).not.toMatch(/dcx\s+h/);
    });
    test("and is still right", () => expect(output(`${source}\nint main(void) { printf("%u %u %u", digits(987, powers), digits(5, powers), digits(0, powers)); return 0; }`)).toBe("24 5 0"));
});

test("a switch case that only calls a function becomes a jump to it", () => expect(output(`unsigned char g;
void a(void) { g++; }
void b(void) { g += 2; }
void f(unsigned char x) { switch (x) { case 1: b(); break; case 7: a(); break; default: g = 9; } }
int main(void) { f(1); printf("%d", g); f(7); printf("%d", g); f(5); printf("%d", g); return 0; }`)).toBe("239"));

describe("enums", () => {
    test("take one byte when their constants fit", () =>
        expect(output(`enum A { P, Q = 255 }; enum B { M = -128, N = 127 }; enum C { R = -1, S = 128 }; enum D { T = 256 }; typedef enum { X, Y } E; struct Z { enum A a; E e; enum D d; };
int main(void) { enum A { BIG = 1000 } inner = BIG; printf("%d %d %d %d %d %d %d", sizeof(enum B), sizeof(enum C), sizeof(enum D), sizeof(E), sizeof(struct Z), sizeof inner, sizeof P); return 0; }`)).toBe("1 2 2 1 4 2 2"));
    test("keep their values and signs", () =>
        expect(output(`enum A { P, Q = 255 } a = Q, t[2] = { Q, P }; enum B { M = -128, N = 127 } b = M; enum C { R = -300 } c = R;
enum B twice(enum B x) { return x + x; }
int main(void) { printf("%d %d %d %d %d %d %d", a, t[0] + t[1], b, b < 0, c, twice(-3), a > 200); return 0; }`)).toBe("255 255 -128 1 -300 -6 1"));
});

describe("locals that hold one constant", () => {
    const main = (body: string, before = "") => build(`${before}\nint main(void) { ${body} }`).asm.split(/\n(?=_\w+:)/).find((x) => x.startsWith("_main:")) ?? "";
    test("become the constant", () => {
        const walk = "int *p, *end = t + 10; int n = 0; for (p = t; p < end; p++) n += *p; return n;";
        expect(main(walk, "int t[10];")).not.toMatch(/main__end/);
        expect(main("int k = 3, m = k * 2 + 1; return m;")).toMatch(/lxi\s+h, 7\s+ret/);
    });
    test("also through pointers and in bool", () =>
        expect(output(`#include <stdbool.h>\nint g = 5; char s[] = "AB"; int main(void) { int *p = &g; char *q = s; bool yes = 7, no = 0; *p += 2; q[1] = 'C'; printf("%d %s %d %d %d", *p, q, yes, no, !no); return 0; }`)).toBe("7 AC 1 0 1"));
    test("not when they change, or may", () =>
        expect(output(`void set(int *p) { *p = 9; } int f(int a) { a = 4; return a; }
int main(void) { int a = 1, b = 2, c = 3, d = 4; volatile int e = 5; set(&a); b++; if (c == 3) c = 7; asm { lxi h, 8 \n shld {d} } printf("%d %d %d %d %d %d", a, b, c, d, e, f(1)); return 0; }`)).toBe("9 3 7 8 5 4"));
});

describe("a base plus an index computed again", () => {
    const source = `unsigned char *t;
unsigned char r;
unsigned char near(unsigned i, unsigned char x) { return t[i] <= r || (x > 0 && t[i - 1] <= r); }
unsigned char data[] = { 9, 3, 9, 1, 9 };`;
    test("is taken from HL, where the first one left it", () => {
        const text = build(`${source}\nint main(void) { t = data; return near(1, 0); }`).asm;
        const f = text.split(/\n(?=_\w+:)/).find((x) => x.startsWith("_near:")) ?? "";
        expect(f.match(/lhld\s+_t\b/g)?.length).toBe(1);
    });
    test("and is still right", () => expect(output(`${source}\nint main(void) { t = data; r = 2; for (unsigned char i = 1; i < 5; i++) printf("%d", near(i, i - 1)); return 0; }`)).toBe("0011"));
});

describe("values where paths join", () => {
    const source = `unsigned char t[4];
void f(unsigned char c) {
    unsigned char s;
    if (c == 1) s = 5;
    else if (c == 2) s = 7;
    else s = c;
    t[0] = s;
}`;
    test("a value set in every branch stays in A", () => {
        const text = build(`${source}\nint main(void) { f(1); return t[0]; }`).asm;
        const f = text.split(/\n(?=_\w+:)/).find((x) => x.startsWith("_f:")) ?? "";
        expect(f).not.toMatch(/mov\s+[a-e], [a-e]|mvi\s+b|_f__s/);
    });
    test("and is still right", () => expect(output(`${source}\nint main(void) { f(1); printf("%d ", t[0]); f(2); printf("%d ", t[0]); f(9); printf("%d", t[0]); return 0; }`)).toBe("5 7 9"));
});

describe("bytes plus constants compared in 8 bits", () => {
    const values = [0, 1, 2, 3, 127, 128, 253, 254, 255];
    const forms: [string, (x: number, w: number) => boolean][] = [
        ["x < w - 1", (x, w) => x < w - 1], ["x >= w - 1", (x, w) => x >= w - 1], ["x > w - 1", (x, w) => x > w - 1], ["x <= w - 1", (x, w) => x <= w - 1],
        ["x + 1 < w", (x, w) => x + 1 < w], ["x - 1 < w", (x, w) => x - 1 < w], ["x + 2 < w + 1", (x, w) => x + 2 < w + 1], ["x - 3 >= w - 1", (x, w) => x - 3 >= w - 1],
        ["x + 200 < w", (x, w) => x + 200 < w], ["x < w - 255", (x, w) => x < w - 255], ["x + 3 > w", (x, w) => x + 3 > w], ["x - 2 <= w + 2", (x, w) => x - 2 <= w + 2],
    ];
    test.each(forms)("%s", (form, want) => {
        const list = values.join(", ");
        const got = output(`unsigned char v[] = { ${list} };
int main(void) { unsigned char i, j; for (i = 0; i < ${values.length}; i++) for (j = 0; j < ${values.length}; j++) { unsigned char x = v[i], w = v[j]; putchar(${form} ? '1' : '0'); } return 0; }`);
        expect(got).toBe(values.flatMap((x) => values.map((w) => (want(x, w) ? "1" : "0"))).join(""));
    });
    test("with the right byte saved on the stack meanwhile", () =>
        expect(output(`signed char arr0[8]; signed char arr2[256] __align(256);
unsigned f(unsigned l, int n) { return ((unsigned char)((arr2[(char)(arr0[(l & 7)])] | n)) - 1) >= ((unsigned char)((l >> 1)) + 1); }
int main(void) { unsigned k; for (k = 0; k < 6; k++) putchar('0' + f(0xF000, k)); arr2[0] = 3; for (k = 0; k < 6; k++) putchar('0' + f(0xF000, k)); return 0; }`)).toBe("001111111111"));
    test("x < w - 1 needs no 16-bit subtraction", () => {
        const text = build("unsigned char w; unsigned char f(unsigned char x) { return x < w - 1; }\nint main(void) { return f(1); }").asm;
        const f = text.split(/\n(?=_\w+:)/).find((x) => x.startsWith("_f:")) ?? "";
        expect(f).not.toMatch(/sbb/);
        expect(f).toMatch(/adi\s+1/);
    });
});

describe("indexed loops walked with a pointer", () => {
    const decls = "#define u8 unsigned char\n#define u16 unsigned\nu8 a[20], b[20], *p = a, limit = 8, *q = &limit; u8 g[4][6]; u16 w[300]; u8 big[300];\nvoid show(void) { u8 *x = a; while (x < a + 12) printf(\"%u \", *x++); }";
    const shown = (code: string, more = "") => output(`${decls}\n${more}\nint main(void) { ${code} show(); return 0; }`).trim();
    const loopOf = (src: string) => build(`unsigned char a[90], c[9][9]; unsigned w[90]; void f(unsigned char n) { ${src} }\nint main(void) { f(9); return a[3] + w[2] + c[1][1]; }`).asm.split(/\n(?=_\w+:)/).find((x) => x.startsWith("_f:")) ?? "";

    test("the base is not added on every pass", () => {
        expect(loopOf("unsigned char i; for (i = 0; i < 90; i++) a[i] = 7;")).not.toMatch(/dad/);
        expect(loopOf("unsigned char i; for (i = 0; i < n; i++) a[i] = 7;")).not.toMatch(/dad/);
        expect(loopOf("unsigned i; for (i = 0; i < 90; i++) w[i] = 7;")).not.toMatch(/dad/);
    });
    test("the row of a table is found once", () => {
        const text = loopOf("unsigned char x; for (x = 0; x < 9; x++) c[n][x] = 1;");
        expect(text.slice(text.search(/\nl_\d+:/))).not.toMatch(/dad/);
    });
    test("counters of every kind", () => {
        expect(shown("u8 i; for (i = 0; i < 12; i++) a[i] = i;")).toBe("0 1 2 3 4 5 6 7 8 9 10 11");
        expect(shown("u8 i; for (i = 11; i > 0; i--) a[i] = i;")).toBe("0 1 2 3 4 5 6 7 8 9 10 11");
        expect(shown("u8 i; for (i = 2; i != 5; i++) a[i + 1] = a[i * 2] + 1;")).toBe("0 0 0 1 1 1 0 0 0 0 0 0");
        expect(shown("int i, n = limit - 10; for (i = 0; i < n; i++) a[i] = 1;")).toBe("0 0 0 0 0 0 0 0 0 0 0 0");
        expect(shown("u16 i; for (i = 0; i < 300; i++) w[i] = i; for (i = 0; i < 12; i++) a[i] = w[299 - i] - 200;")).toBe("99 98 97 96 95 94 93 92 91 90 89 88");
    });
    test("larger steps", () => {
        expect(loopOf("unsigned char i; for (i = 0; i < 90; i += 3) a[i] = 7;").match(/dad/g)).toBeNull();
        // only the pointer moves: one addition in the loop
        const text = loopOf("unsigned k, d = n + 3; for (k = d; k < 90; k += d) a[k] = 0;");
        expect(text.slice(text.search(/\n(l_\d+):(?=(?:(?!\nl_)[^])*j\w+ +\1)/)).match(/dad/g)).toHaveLength(1);
        expect(shown("u8 i; for (i = 1; i < 12; i += 3) a[i] = i;")).toBe("0 1 0 0 4 0 0 7 0 0 10 0");
        expect(shown("u8 i, d = limit - 3; for (i = 0; i < 12; i += d) a[i] = 1;")).toBe("1 0 0 0 0 1 0 0 0 0 1 0");
        expect(shown("int k, d = limit - 5; for (k = d - 6; k < 9; k += d) a[k + 3] = 1;")).toBe("1 0 0 1 0 0 1 0 0 1 0 0");
        expect(shown("int i; for (i = 11; i >= 0; i -= 4) a[i] = i;")).toBe("0 0 0 3 0 0 0 7 0 0 0 11");
    });
    test("a step that goes past the end of memory", () =>
        expect(shown("u16 k, d = (limit & 8) + 65392; for (k = 200; k < 300; k += d) big[k] = 5; a[0] = big[200]; a[1] = big[64]; a[2] = big[63];")).toBe("5 5 0 0 0 0 0 0 0 0 0 0"));
    test("a counter that is used afterwards keeps its value", () => {
        expect(shown("u8 i; for (i = 0; i < limit; i++) a[i] = 1; a[11] = i;")).toBe("1 1 1 1 1 1 1 1 0 0 0 8");
        expect(shown("u8 i, k; for (k = 0; k < 2; k++) { if (k) a[10] = i; for (i = 0; i < 3; i++) a[i]++; }")).toBe("2 2 2 0 0 0 0 0 0 0 3 0");
    });
    test("a byte that wraps around comes back to the start of the array", () =>
        expect(shown("u8 i; for (i = 250; i != 5; i++) big[i] = 3; a[0] = big[2]; a[1] = big[257]; a[2] = big[255];")).toBe("3 0 3 0 0 0 0 0 0 0 0 0"));
    test("what the loop changes is not taken for constant", () => {
        expect(shown("u8 i; for (i = 0; i < limit; i++) { a[i] = 1; if (i == 2) *q = 5; }")).toBe("1 1 1 1 1 0 0 0 0 0 0 0");
        expect(shown("u8 i; for (i = 0; i < limit; i++) { a[i] = 1; less(); }", "void less(void) { limit--; }")).toBe("1 1 1 1 0 0 0 0 0 0 0 0");
        expect(shown("u8 i; for (i = 0; i < 6; i++) { p[i] = 1; if (i == 2) p = a + 5; }")).toBe("1 1 1 0 0 0 0 0 1 1 1 0");
        expect(shown("u8 i; for (i = 0; i < 9; i++) { a[i] = 1; if (i == 2) i = 6; }")).toBe("1 1 1 0 0 0 0 1 1 0 0 0");
    });
});

describe("results in B and C", () => {
    const loop = (call: string) => `char i; int t = 0; for (i = 0; i < 4; i++) t += ${call}; printf("%d %d", t, i);`;
    test("BC", () => expect(output(`int f(int x) __returns(bc) { return x * 3; } int main(void) { ${loop("f(i) + f(1)")} return 0; }`)).toBe("30 4"));
    test("one byte", () => {
        for (const r of ["b", "c"]) expect(output(`char f(char x __reg(a)) __naked __returns(${r}) { asm { adi 3 \n mov ${r}, a \n ret } } int main(void) { ${loop("f(f(i))")} return 0; }`)).toBe("30 4");
    });
    test("a monitor call", () =>
        expect(output(`#include <rk86.h>\nchar buf[4] = { 1, 2, 3, 4 }; int main(void) { char i; unsigned s = 0; for (i = 0; i < 3; i++) s = rk_checksum(buf, buf + i) + i; printf("%u", s); return 0; }`)).toBe("776"));
});

describe("two bytes in one register pair", () => {
    // each argument needs a call of its own, so both go through the stack
    for (const [x, y] of ["hl", "lh", "de", "ed", "bc", "cb"])
        test(`${x} and ${y}`, () => {
            const f = `char f(char x __reg(${x}), char y __reg(${y}), char z __reg(a)) { return x * 9 + y * 3 + z; }`;
            expect(output(`${f} int main(void) { char i, t = 0; for (i = 0; i < 4; i++) t += f(f(i, 0, 0), f(0, i, 0), f(0, 0, i)); printf("%d", t); return 0; }`)).toBe(`${(6 * (81 + 9 + 1)) & 255}`);
        });
});

describe("assembler that jumps to another function", () => {
    const inner = "char k; void inner(void) { char j; for (j = 0; j < 3; j++) k += j; }";
    for (const end of ["jmp _inner", "ora a \n jz _inner \n jmp _inner", "lxi h, _inner \n pchl"])
        test(end.replace(/ \n /g, ", "), () =>
            expect(output(`${inner} void mid(void) __naked { asm { ${end} } } int main(void) { char i, n = 0; for (i = 0; i < 6; i++) { mid(); n += i; } printf("%d %d", n, k); return 0; }`)).toBe("15 18"));
    test("labels of the block stay inside", () =>
        expect(output(`char f(char x) __naked { asm { ora a \n jz none \n mvi a, 7 \n none: ret } } int main(void) { printf("%d %d", f(0), f(9)); return 0; }`)).toBe("0 7"));
});

describe("aligned arrays", () => {
    // The gap before the array can make the variables too many for the short
    // loop that clears them.
    for (const align of [2, 16, 64, 128, 256])
        test(`to ${align}`, () => {
            for (const n of [1, 100, 200, 250, 256, 300])
                for (const more of ["", "char x[1];", "char x[100];"])
                    expect(output(`char t[${n}] __align(${align}); ${more} int main(void) { t[0] = 5; ${more && "x[0] = 1;"} printf("%d %u %u", t[0], 1234, (unsigned)t % ${align}); return 0; }`)).toBe("5 1234 0");
        }, 30_000);
});

describe("hexadecimal numbers in a literal format", () => {
    const values = [0, 10, 255, 256, 0x1234, -1];
    for (const f of ["%X", "%1X", "%2X", "%3X", "%4X", "%8X", "%02X", "%03X", "%04X", "%05X"])
        test(f, () => {
            const [, zero, width] = /%(0?)(\d*)X/.exec(f)!;
            const want = values.map((x) => (x & 0xffff).toString(16).toUpperCase().padStart(+width, zero ? "0" : " ") + "|").join("");
            expect(output(`int main(void) { ${values.map((x) => `{ int x = ${x}; printf("${f}|", x); }`).join(" ")} return 0; }`)).toBe(want);
        });
    test("bytes keep the monitor's call", () => expect(exec('#include <stdio.h>\nchar c = 10; int main(void) { printf("%02X", c); return 0; }').asm).not.toContain("___pf_hexw:"));
});

test("atoi skips white space and takes a sign", () =>
    expect(output(`#include <stdlib.h>\nint main(void) { printf("%d %d %d %d %d", atoi("+7"), atoi("\\t\\n -12x"), atoi("+-3"), atoi(""), atoi("32767")); return 0; }`)).toBe("7 -12 0 0 32767"));

describe("pointers compared with an array or the address of a variable", () => {
    const pre = "typedef unsigned char u8; u8 a[9], k; int w[9]; struct S { u8 x, y; } s[3]; u8 *z = a;";
    const is = (type: string, x: string) => (op: string) => value(`f(${x})`, `${pre} int f(${type} *p) { if (p ${op} ${x}) return 7; return 3; }`);
    for (const [type, x] of [["u8", "a"], ["u8", "&k"], ["int", "w"], ["struct S", "s"], ["u8", "a + 1"], ["u8", "a + 255"]])
        test(`${type}: ${x}`, () => expect(["==", "!=", "<", ">", "<=", ">="].map(is(type, x))).toEqual([7, 3, 3, 3, 7, 7]));
    test("as a value", () => {
        expect(value("f(a) * 10 + f(a + 1)", `${pre} int f(u8 *p) { return p == a; }`)).toBe(10);
        expect(value("f(a) * 10 + f(a + 1)", `${pre} int f(u8 *p) { return a != p; }`)).toBe(1);
        expect(value("z == a", pre)).toBe(1);
    });
    test("in loops", () => {
        expect(value("f(4)", `${pre} int f(u8 n) { u8 *p = a + n; int c = 0; while (p != a && c < 20) { --p; c++; } return c; }`)).toBe(4);
        expect(value("f(3)", "int f(int n) { char own[4]; char *p = own + n; int c = 0; while (p != own && c < 20) { p--; c++; } return c; }")).toBe(3);
    });
});

describe("variables that share a register", () => {
    const registers = (src: string, name = "f") => build(src).functions.find((f) => f.name === name)!.registers;
    test("counters of two loops, declared together", () => {
        const text = registers("void put(char c) { *(char *)0x7000 = c; }\nvoid f(void) { unsigned i, j; for (i = 0; i < 900; i++) put(i >> 2); for (j = 0; j < 800; j++) put(j >> 3); }\nint main(void) { f(); return 0; }");
        expect(text).toContain("i=BC");
        expect(text).toContain("j=BC");
    });
    const f = (body: string, call = "f(3)") => output(`char g; void see(int v) { g++; printf("%d ", v); }\nvoid f(int n) { int a, b, c, k; ${body} }\nint main(void) { ${call}; return 0; }`).trim();
    test("a value needed after a loop is not lost in it", () => expect(f("a = n * 7; for (b = 0; b < 3; b++) see(b); see(a); for (c = 5; c < 7; c++) see(c); see(b);")).toBe("0 1 2 21 5 6 3"));
    test("a value needed on the next pass", () => expect(f("a = 1; for (k = 0; k < 3; k++) { see(a); for (b = 0; b < 2; b++) see(b + 50); a = k + n; for (c = 0; c < 2; c++) see(c + 70); }")).toBe("1 50 51 70 71 3 50 51 70 71 4 50 51 70 71"));
    test("a value set on one path only", () => expect(f("a = 9; for (k = 0; k < 4; k++) { if (k & 1) a = k; else { b = k + 20; see(b); see(b + 1); } see(a); }")).toBe("20 21 9 1 22 23 1 3"));
    test("a value carried by goto", () => expect(f("k = 0; a = 5; again: b = a + k; see(b); see(b); a = b; if (++k < n) goto again; see(a);")).toBe("5 5 6 6 8 8 8"));
    test("values set and used in a condition", () => expect(f("a = 4; if (n > 5 && (a = n)) see(1); b = a + 1; see(b); see(b); see(a); c = (n > 1 || (b = 8)) ? b : 0; see(c);")).toBe("5 5 4 5"));
    test("parameters that are never read", () => expect(output('void see(int v) { printf("%d ", v); } void f(int a, int b, int c) { see(c); see(c); see(b); }\nint main(void) { f(1, 2, 3); return 0; }').trim()).toBe("3 3 2"));
});

describe("a program and the end of memory", () => {
    const warnings = (org: number, stack?: number, size = 300) => build(`char big[${size}]; int main(void) { big[5] = 1; return big[6]; }`, { org, stack }).warnings.map((w) => w.replace(/^.*end at \w+, /, ""));
    test("below the stack", () => {
        expect(warnings(0)).toEqual([]);
        expect(warnings(0x7500)).toEqual(["too close to the stack at 7600h"]);
    });
    test("above it", () => {
        expect(warnings(0x8000)).toEqual([]);
        expect(warnings(0x8000, 0)).toEqual([]);
        expect(warnings(0xf780)).toEqual(["past the start of the monitor at 0F800h"]);
        expect(warnings(0x9000, undefined, 30000)).toEqual(["past the start of the monitor at 0F800h"]);
    });
});
