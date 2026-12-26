// 32-bit integers: every operator against BigInt, then how longs meet the
// rest of the language.
import { describe, expect, test } from "bun:test";
import { build, output } from "./util.ts";

const edges = [0, 1, 2, 3, 7, 9, 10, 127, 128, 255, 256, 257, 1000, 32767, 32768, 40000, 65535, 65536, 65537, 70000, 0xffffff, 0x1000000, 0x7fffffff, 0x80000000, 0x80000001, 0xffff0000, 0xfffffff6, 0xfffffffe, 0xffffffff];
let state = 20261226;
const random = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    // all sizes are equally likely
    return (state >>> 0) >>> ((state >>> 7) % 32);
};
const pairs: [number, number][] = [...edges.flatMap((a) => edges.map((b): [number, number] => [a, b])), ...Array.from({ length: 600 }, (): [number, number] => [random(), random()])];

const s32 = (v: number) => BigInt.asIntN(32, BigInt(v));
const u32 = (v: number) => BigInt(v);
const operators: [string, (a: bigint, b: bigint) => bigint][] = [
    ["+", (a, b) => a + b], ["-", (a, b) => a - b], ["*", (a, b) => a * b], ["/", (a, b) => a / b], ["%", (a, b) => a % b], ["&", (a, b) => a & b], ["|", (a, b) => a | b], ["^", (a, b) => a ^ b],
    ["<<", (a, b) => a << (b & 31n)], [">>", (a, b) => a >> (b & 31n)], ["<", (a, b) => BigInt(a < b)], ["<=", (a, b) => BigInt(a <= b)], ["==", (a, b) => BigInt(a === b)],
];
describe("operators", () => {
    for (const [type, as] of [["long", s32], ["unsigned long", u32]] as const)
        for (const [op, f] of operators)
            test(`${type} ${op}`, () => {
                const list = pairs.filter(([, b]) => b !== 0 || !"/%".includes(op));
                const wants = list.map(([a, b]) => BigInt.asUintN(32, f(as(a), as(b))));
                const shift = op === "<<" || op === ">>";
                // the program compares, so that only failures are printed
                const got = output(`
                    const unsigned long t[][3] = { ${list.map(([a, b], n) => `{${a}UL,${b}UL,${wants[n]}UL}`).join(",")} };
                    int main() {
                        unsigned n;
                        for (n = 0; n < ${list.length}; n++) {
                            ${type} a = t[n][0], b = t[n][1], r = a ${op} ${shift ? "(char)(b & 31)" : "b"};
                            if ((unsigned long)r != t[n][2]) printf("%lx ${op === "%" ? "mod" : op} %lx = %lx\\n", a, b, r);
                            a ${["<", "<=", "=="].includes(op) ? "= a " + op : op + "="} ${shift ? "(char)(b & 31)" : "b"};
                            if (a != r) printf("in place %u\\n", n);
                        }
                        return 0;
                    }`, "", { stack: 0xf000 });
                expect(got).toBe("");
            });
});

const cases: [string, string, string, string][] = [
    ["constants", "", 'printf("%ld %ld %lu %lx", 40000, -70000, 4000000000, 0xABCDEF);', "40000 -70000 4000000000 ABCDEF"],
    ["sizes", "", 'printf("%d %d %d", sizeof(long), sizeof(40000), sizeof(0xFFFF));', "4 4 2"],
    ["widths", "long a = -1234;", 'printf("[%8ld][%08ld][%lu][%06lx][%lX]", a, a, 77UL, 0x1234UL, 0UL);', "[   -1234][-0001234][77][001234][0]"],
    ["conversions", "signed char c = -3; char b = 200; int i = -300; unsigned u = 60000;", 'long x = c; printf("%ld ", x); x = b; printf("%ld ", x); x = i; printf("%ld ", x); x = u; printf("%ld ", x); printf("%d", (int)(x * 3));', "-3 200 -300 60000 -16608"],
    ["a call with longs", "long f(char c, long a, int i, long b) { return a * c + b * i; }", 'printf("%ld", f(3, 100000, 7, -20000));', "160000"],
    ["recursion", "long f(int n) { if (n < 2) return n; return f(n - 1) + f(n - 2); }", 'printf("%ld", f(15));', "610"],
    ["recursion with a long argument", "long f(long n) { return n < 2 ? 1 : n * f(n - 1); }", 'printf("%ld", f(12));', "479001600"],
    ["a call through a pointer", "long f(long a, int b) { return a - b; } long (*p)(long, int) = f;", 'printf("%ld", p(100000, 1));', "99999"],
    ["structs and arrays", "struct S { char c; long v[2]; } s[3], *p = s; ", 's[1].v[1] = 70000; p++; p->v[1] += 5; p->v[0] = p->v[1]++; printf("%ld %ld %d", s[1].v[0], s[1].v[1], sizeof(s));', "70005 70006 27"],
    ["initializers", "long a[3] = { 1, -2, 70000 }; struct { int i; long l; } s = { 3, 0x12345678 };", 'long b[3] = { 5, a[2] }; printf("%ld %ld %ld %ld %ld", a[1], s.l, b[0], b[1], b[2]);', "-2 305419896 5 70000 0"],
    ["increments", "long g = 65535;", 'long a = g++; long b = ++g; long c = g--; printf("%ld %ld %ld %ld", a, b, c, --g);', "65535 65537 65537 65535"],
    ["truth", "long a = 65536, z;", 'printf("%d%d%d%d%d", a ? 1 : 0, !a, a && !z, z || a, !z);', "10111"],
    ["flags", "unsigned long f = 0x80010000;", 'printf("%d%d%d", (f & 0x10000) != 0, (f & 1) != 0, (f & 0x80000001) == 0);', "100"],
    ["an empty mask keeps the call", "int n; long f() { n++; return 5; }", 'printf("%d%d%d", (f() & 0L) == 0, (f() & 0L) != 0, n);', "102"],
    ["switch", "int f(long x) { switch (x) { case 1: return 1; case 65537: return 2; case -1: return 3; } return 4; }", 'printf("%d%d%d%d", f(1), f(65537), f(-1), f(131073));', "1234"],
    ["both operands in the target", "long a = 100, b = 7;", 'a = b - a; b = a * a - b; printf("%ld %ld", a, b);', "-93 8642"],
    ["a comparison of the target", "long m = 15; long f() { return 100; }", 'm = (m < 129) ^ f(); printf("%ld", m);', "101"],
    ["an int with a long operand", "int i = 1000; char c = 100;", 'i = i * 100L / 7; c += 70000; printf("%d %d", i, c);', "14285 212"],
    ["multiplying by constants", "", 'long i; for (i = 0; i < 13; i++) { long a = 100003, b = a; volatile long v = a; switch ((int)i) { case 0: a *= 0; v *= 0; break; case 1: a *= 1; v *= 1; break; case 2: a *= 2; v *= 2; break; case 3: a *= 3; v *= 3; break; case 5: a *= 5; v *= 5; break; case 6: a *= 6; v *= 6; break; case 7: a *= 7; v *= 7; break; case 10: a *= 10; v *= 10; break; case 12: a *= 12; v *= 12; break; default: a *= i; v *= i; } if (a != b * i || v != a) printf("%ld ", i); }', ""],
    ["dividing by constants", "unsigned long a = 1000000; long b = -1000000;", 'a /= 16; b /= 16; printf("%lu %ld ", a, b); a %= 8; b %= 8; printf("%lu %ld", a, b);', "62500 -62500 4 -4"],
    ["volatile", "volatile long v = 5;", 'v += 100000; v; printf("%ld", v);', "100005"],
    ["words of a long", "unsigned long x = 0x12345678;", 'printf("%x %x %x %x", (unsigned)(x >> 16), (unsigned)x, (char)(x >> 24), (char)(x >> 8));', "1234 5678 12 56"],
    ["the count of a loop", "", 'long i; int n = 0; for (i = 0; i < 100000; i += 1000) n++; for (i = 3; i; i--) n++; printf("%d", n);', "103"],
    ["stdint.h", "#include <stdint.h>\nint32_t a = INT32_MIN; uint32_t b = UINT32_MAX;", 'printf("%ld %lu", a, b);', "-2147483648 4294967295"],
];
describe("language", () => {
    for (const [name, declarations, body, want] of cases) test(name, () => expect(output(`${declarations}\nint main() { ${body} return 0; }`)).toBe(want));
    test("struct assignment changes the fields already read", () =>
        expect(output('struct S { int a, b; } x, y; int main() { y.a = 7; x.a = 1; x = y; printf("%d", x.a); return 0; }')).toBe("7"));
    test("a program without longs has no 32-bit code", () => expect(build('#include <stdio.h>\nint main() { printf("%d", 5); return 0; }').asm).not.toMatch(/\b__l/));
    test("%d with a long is reported", () => expect(build('#include <stdio.h>\nlong x; int main() { printf("%d", x); return 0; }').warnings.join()).toContain("use %ld"));
});
