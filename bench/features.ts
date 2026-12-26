// Which C features each compiler accepts and gets right.
//   C8080=/path/to/c8080 bun bench/features.ts
import { run } from "../test/sim.ts";
import { c8080, ours, pool, theirs, type Built } from "./tools.ts";

// name, declarations, body of main, expected output
const probes: [string, string, string, string][] = [
    ["printf int","",'printf("%d", x);',"300"],
    ["long 32-bit","unsigned long l = 100000;",'l = l * 3; printf("%u %u", (unsigned)(l >> 16), (unsigned)l);',"4 37856"],
    ["signed long","long a = -100000;",'printf("%d %d %d", (int)(a / 1000), (int)(a % 1000), a < 5);',"-100 0 1"],
    ["function returning long","long f(long a, int b) { return a * b; }",'printf("%d", f(70000, 3) == 210000);',"1"],
    ["printf %ld","long a = -100000;",'printf("%ld %lu", a, 4000000000UL);',"-100000 4000000000"],
    ["long long","unsigned long long l = 100000;",'l = l * 100000; printf("%u", (unsigned)(l >> 32));',"2"],
    ["float","float f = 1.5;",'f = f * 2; printf("%d", (int)f);',"3"],
    ["bit-fields","struct { unsigned a:3; unsigned b:5; } s;",'s.a = 5; s.b = 9; printf("%d %d", s.a, s.b);',"5 9"],
    ["struct assignment","struct S { int a, b; } p = {1, 2}, q;",'q = p; printf("%d", q.b);',"2"],
    ["struct passed by value","struct S { int a, b; } p = {1, 2}; int f(struct S s) { return s.a + s.b; }",'printf("%d", f(p));',"3"],
    ["struct returned by value","struct S { int a, b; }; struct S f(int a) { struct S s; s.a = a; s.b = a + 1; return s; } struct S q;",'q = f(4); printf("%d", q.b);',"5"],
    ["variadic definition","#include <stdarg.h>\nint sum(int n, ...) { va_list v; int s = 0; va_start(v, n); while (n--) s += va_arg(v, int); va_end(v); return s; }",'printf("%d", sum(3, 1, 2, 4));',"7"],
    ["printf non-literal format",'const char *f = "%d!";','printf(f, 7);',"7!"],
    ["sprintf","char b[20];",'sprintf(b, "%d", x); printf("%s", b);',"300"],
    ["recursion","int f(int n) { return n ? n + f(n - 1) : 0; }",'printf("%d", f(4));',"10"],
    ["union","union { int w; char b[2]; } u;",'u.w = 0x4142; printf("%d", u.b[0]);',"66"],
    ["function pointer","int a(int x) { return x + 1; } int (*f)(int) = a;",'printf("%d", f(4));',"5"],
    ["function pointer, 2 args","int a(int x, int y) { return x - y; } int (*f)(int, int) = a;",'printf("%d", f(9, 4));',"5"],
    ["K&R definition","int a(x, y) int x, y; { return x - y; }",'printf("%d", a(9, 4));',"5"],
    ["designated initializer","int a[5] = { [2] = 7, 8 }; struct { int p, q; } s = { .q = 3 };",'printf("%d %d", a[3], s.q);',"8 3"],
    ["static local","int f(void) { static int n = 3; return ++n; }",'f(); printf("%d", f());',"5"],
    ["local array initializer","",'int a[3] = {1, x, 3}; printf("%d", a[1]);',"300"],
    ["goto","",'l: if (++x < 305) goto l; printf("%d", x);',"305"],
    ["for declaration","",'for (int i = 0; i < 3; i++) printf("%d", i);',"012"],
    ["do/continue","",'int i = 0; do { i++; if (i == 2) continue; printf("%d", i); } while (i < 4);',"134"],
    ["2-D array","int m[3][4];",'m[2][1] = 5; printf("%d", *(m[2] + 1));',"5"],
    ["signed compare across overflow","int a = -30000, b = 30000;",'printf("%d%d", a < b, a > b);',"10"],
    ["signed divide","int a = -7;",'printf("%d %d", a / 2, a % 3);',"-3 -1"],
    ["signed shift right","int a = -16;",'printf("%d", a >> 2);',"-4"],
    ["negative / 4","int a = -7;",'printf("%d", a / 4);',"-1"],
    ["compound assignment once","int n; int f(void) { return ++n; } int a[4];",'a[f()] += 5; printf("%d %d", n, a[1]);',"1 5"],
    ["ternary + comma","",'int y = (x++, x > 300 ? 1 : 2); printf("%d", y);',"1"],
    ["enum + typedef","typedef enum { A = 3, B } E; E e = B;",'printf("%d", e);',"4"],
    ["sizeof","struct { char a; int b; } s;",'printf("%d", (int)sizeof s);',"3"],
    ["_Static_assert",'_Static_assert(sizeof(int) == 2, "x");','printf("1");',"1"],
    ["compound literal","struct S { int a, b; }; int f(struct S *s) { return s->b; }",'printf("%d", f(&(struct S){1, 2}));',"2"],
    ["inline","static inline int f(int a) { return a * 3; }",'printf("%d", f(x));',"900"],
    ["memcpy/strlen","#include <string.h>\nchar b[9];",'memcpy(b, "ABC", 4); printf("%d", (int)strlen(b));',"3"],
    ["malloc","#include <stdlib.h>",'char *p = malloc(5); p[1] = 7; printf("%d", p[1]);',"7"],
    ["char is unsigned","char c = 200;",'printf("%d", c > 100);',"1"],
    ["volatile + extern","extern volatile int v; volatile int v = 5;",'printf("%d", v);',"5"],
    ["#x and ##","#define C(a,b) a##b\n#define S(x) #x",'int C(q,r) = 4; printf("%d%s", qr, S(OK));',"4OK"],
];
const lines: string[] = [];
await pool(probes, async ([name, declarations, body, want], n) => {
    const source = `#include <stdio.h>\n#include <stdint.h>\n${declarations}\nint x = 300;\n#ifdef C8080\nint main(int argc, char **argv)\n#else\nint main(void)\n#endif\n{ ${body} return 0; }\n`;
    const verdict = (b: Built) => {
        if ("error" in b) return `no: ${b.error.slice(0, 90)}`;
        try {
            const { out } = run(b.code, 0, "", 30_000_000);
            return out === want ? "yes" : `WRONG: ${JSON.stringify(out.slice(0, 20))}, not ${JSON.stringify(want)}`;
        } catch (e) {
            return `CRASH: ${String(e).slice(0, 60)}`;
        }
    };
    const cells = [name, verdict(ours(source))];
    if (c8080) cells.push(verdict(await theirs(source)), verdict(await theirs(source, ["-S"])));
    lines[n] = `| ${cells.map((c) => c.replaceAll("|", "\\|")).join(" | ")} |`;
});
console.log(`| feature | rk86-cc |${c8080 ? " C8080 | C8080 -S |" : ""}\n|---|---|${c8080 ? "---|---|" : ""}\n${lines.join("\n")}`);
