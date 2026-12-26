import { expect, test } from "bun:test";
import { build, exec, output } from "./util.ts";

test("unsigned division over the whole range of divisors", () => {
    const values = [0, 1, 2, 7, 9, 10, 99, 127, 128, 200, 254, 255, 256, 257, 511, 1000, 2559, 2560, 4095, 20000, 32767, 32768, 32769, 40000, 65279, 65280, 65534, 65535];
    const divisors = values.slice(1);
    const r = exec(`#include <rk86.h>
        unsigned n[] = { ${values} }; unsigned d[] = { ${divisors} };
        void hex(unsigned x) { rk_puthex(x >> 8); rk_puthex(x); }
        void main() { char i, j; for (i = 0; i < ${values.length}; i++) for (j = 0; j < ${divisors.length}; j++) { hex(n[i] / d[j]); hex(n[i] % d[j]); } }`);
    const hex = (x: number) => x.toString(16).toUpperCase().padStart(4, "0");
    expect(r.out).toBe(values.flatMap((a) => divisors.map((b) => hex(Math.floor(a / b)) + hex(a % b))).join(""));
});

const divisions = (body: string) => build(`unsigned r; char c[9]; ${body}`).asm.match(/call __(udiv|div8|sdiv|smod)/g)?.length ?? 0;

test("n % k next to n / k takes one division", () => {
    expect(divisions("void main() { unsigned n = r; char i = 0; do { c[i++] = n % 10 + '0'; n /= 10; } while (n); }")).toBe(1);
    expect(divisions("void main() { unsigned n = r, q, m; q = n / 300; m = n % 300; r = q + m; }")).toBe(1);
    expect(divisions("void main() { char n = c[0], q, m; m = n % 7; q = n / 7; c[1] = q; c[2] = m; }")).toBe(1);
    expect(divisions("unsigned f(unsigned n) { unsigned q = n / 10; return n % 10 + q; } void main() { r = f(r); }")).toBe(2); // q is used
});

test("joined divisions give the same results", () => {
    expect(output(`
        void word(unsigned n, unsigned k) { unsigned q, m; q = n / k; m = n % k; printf("%u %u ", q, m); }
        void byte(char n, char k) { char q, m; m = n % k; q = n / k; printf("%u %u ", q, m); }
        void digits(unsigned n) { do { putchar(n % 10 + '0'); n /= 10; } while (n); putchar(' '); }
        void order(unsigned n) { unsigned s = n; s += n % 10; n = n / 10; printf("%u %u ", s, n); }
        void changed(unsigned n) { unsigned q; q = n / 10; n = n % 10 + n; printf("%u %u ", q, n); }
        void mixed(unsigned n) { unsigned a, b; a = n % 10; b = n / 20; printf("%u %u", a, b); }
        void main() { word(50000, 300); word(50000, 77); word(9, 40000); byte(250, 7); byte(3, 200); digits(60512); order(1234); changed(1234); mixed(59); }`)).toBe(
        "166 200 649 27 0 9 35 5 0 3 21506 1238 123 123 1238 9 2");
});

const signedDivisions = (body: string) => build(`int r; long l; char c[12]; ${body}`).asm.match(/call __(sdiv|smod|sdivmod|ludiv|lumod|lsdiv|lsmod|ludivr|lsdivr)\b/g) ?? [];

test("signed and long n % k next to n / k take one division", () => {
    expect(signedDivisions("void main() { int n = r, q, m; q = n / 10; m = n % 10; r = q + m; }")).toEqual(["call __sdivmod"]);
    expect(signedDivisions("void main() { long n = l; char i = 0; do { c[i++] = n % 10 + '0'; n /= 10; } while (n); }")).toEqual(["call __lsdivr"]);
    expect(signedDivisions("void main() { unsigned long n = l, q, m; q = n / 7; m = n % 7; l = q + m; }")).toEqual(["call __ludivr"]);
    expect(signedDivisions("long *p; void main() { long n = l, q, m; p = &n; q = n / 7; m = n % 7; l = q + m; }")).toHaveLength(2); // n escapes
});

test("joined signed and long divisions give C's results", () => {
    expect(output(`
        void word(int n, int k) { int q, m; q = n / k; m = n % k; printf("%d %d ", q, m); }
        void wide(long n, long k) { long q, m; m = n % k; q = n / k; printf("%ld %ld ", q, m); }
        void digits(unsigned long n) { do { putchar(n % 10 + '0'); n /= 10; } while (n); putchar(' '); }
        void main() { word(-7, 2); word(7, -2); word(-32767, -10); wide(-1000000, 7); wide(1000000, -7); wide(-5, 100000); digits(4294967295); }`)).toBe(
        "-3 -1 -3 1 3276 -7 -142857 -1 -142857 1 0 -5 5927694924 ");
});

test("printf prints longs in every base with one byte division", () => {
    expect(output(`void main() { const char *f = "%ld %lu %lx %lo %d %u %x %5ld|%-6lX|%08ld"; printf(f, -2147483647L - 1, 4294967295UL, 0xDEADBEEFUL, 01234567UL, -32767 - 1, 65535u, 0xBEEF, -42L, 0xABCL, -123L); }`)).toBe(
        "-2147483648 4294967295 DEADBEEF 1234567 -32768 65535 BEEF   -42|ABC   |-0000123");
});
