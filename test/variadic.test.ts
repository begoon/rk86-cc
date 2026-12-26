// Functions with ... and the formatted output built on them. test/fuzz.ts
// compares random formats and calls with the host.
import { describe, expect, test } from "bun:test";
import { build, output } from "./util.ts";

const run = (declarations: string, body: string) => output(`#include <stdarg.h>\n${declarations}\nchar b[80];\nint main() { ${body} return 0; }`);
const sum = "long sum(char n, ...) { va_list ap; long s = 0; va_start(ap, n); while (n--) s += va_arg(ap, int); va_end(ap); return s; }";

describe("variable arguments", () => {
    test("any number of them", () => expect(run(sum, 'printf("%ld %ld %ld", sum(0), sum(3, 1, 2, 4), sum(7, 1, 2, 3, 4, 5, 6, 30000));')).toBe("0 7 30021"));
    test("a call through a pointer", () => expect(run(`${sum} long (*p)(char, ...) = sum;`, 'printf("%ld", p(2, 30000, 30000));')).toBe("60000"));
    test("types of different sizes", () =>
        expect(run("long f(const char *t, ...) { va_list ap; long s = 0; va_start(ap, t); for (; *t; t++) if (*t == 'l') s += va_arg(ap, long); else if (*t == 's') s += *va_arg(ap, char *); else s += va_arg(ap, int); return s; }", "char c = 200; printf(\"%ld\", f(\"lcsl\", 100000L, c, \"A\", -1L));")).toBe("100264"));
    test("recursion", () => expect(run("int f(int n, ...) { va_list ap; int a; va_start(ap, n); a = va_arg(ap, int); if (!n) return a; return f(n - 1, a + 1, n) + va_arg(ap, int); }", 'printf("%d", f(3, 10, 1));')).toBe("19"));
    test("va_copy, and a va_list as an argument", () =>
        expect(run("int first(va_list ap) { return va_arg(ap, int); } int f(int n, ...) { va_list a, c; va_start(a, n); n = va_arg(a, int); va_copy(c, a); return n * 100 + first(a) * 10 + va_arg(c, int); }", 'printf("%d", f(0, 1, 2));')).toBe("122"));
    test("the stack is left as it was", () => expect(run(`${sum} char *f(int a, ...) { return "x"; }`, 'unsigned s = SP; sum(1, 2); f(1, 2L, 3, 4L, 5); s -= SP; printf("%u", s);')).toBe("0"));
});

describe("formatted output", () => {
    test("sprintf", () => expect(run("", 'int n = sprintf(b, "[%-5d|%5s|%.2s|%+d|%05d|%*d|%lx|%o|%c|%%|%5.3d|%p]", 42, "AB", "XYZ", 5, -42, 6, 7, 0xABCDEFL, 8, \'Q\', 9, 0x1F); printf("%s %d", b, n);')).toBe("[42   |   AB|XY|+5|-0042|     7|ABCDEF|10|Q|%|  009|001F] 57"));
    test("snprintf cuts and returns the full length", () => expect(run("", 'int n = snprintf(b, 5, "%s", "TRUNCATED"); int m = snprintf(0, 0, "%d", 123); printf("%s %d %d", b, n, m);')).toBe("TRUN 9 3"));
    test("printf with a computed format", () => expect(run('const char *f = "%d!%s\\n";', 'printf(f, 7, "X");')).toBe("7!X\r\n"));
    test("printf falls back to the interpreter", () => expect(run("", 'printf("%-6d|%5x|%.3s|%3c|", -3, 0xAB, "ABCDEF", 65);')).toBe("-3    |   AB|ABC|  A|"));
    test("vprintf in a function of one's own", () => expect(run("void say(const char *format, ...) { va_list ap; va_start(ap, format); vprintf(format, ap); va_end(ap); }", 'say("%s=%ld", "V", -70000L);')).toBe("V=-70000"));
    test("a literal format converts its arguments", () => expect(run("char c = 200;", 'sprintf(b, "%ld %d %lu", c, c, 7); printf("%s", b);')).toBe("200 200 7"));
    test("sprintf through a pointer still prints longs", () => expect(run("int (*p)(char *, const char *, ...) = sprintf;", 'p(b, "%ld", 100000L); printf("%s", b);')).toBe("100000"));
    test("32-bit code only where a format needs it", () => {
        const size = (f: string) => build(`#include <stdio.h>\nchar b[20]; int main() { sprintf(b, ${f}); return 0; }`);
        expect(size('"%d", 5').asm).not.toMatch(/\b__l/);
        expect(size('"%ld", 5L').asm).toMatch(/\b__l/);
    });
    for (const [body, message] of [
        ['sprintf(b, "%d")', "too few arguments"], ['sprintf(b, "%d", 1, 2)', "too many arguments"], ['sprintf(b, "%s", 1)', "%s does not fit int"], ['sprintf(b, "%f", 1)', "does not support %f"],
        ["sprintf(b)", "at least 2 arguments"], ["__va_start", "only in a function with ..."],
    ]) test(`error: ${body}`, () => expect(() => build(`#include <stdio.h>\nchar b[9]; int main() { ${body}; return 0; }`)).toThrow(message));
});
