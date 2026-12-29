// The library: memory allocation, strings, numbers and sorting.
import { describe, expect, test } from "bun:test";
import { build, output } from "./util.ts";

const run = (body: string, declarations = "") => output(`#include <stdlib.h>\n#include <string.h>\n${declarations}\nint main() { ${body} return 0; }`);
const stress = "#include <stdlib.h>\nchar *slot[24]; unsigned len[24];\nchar check(char k) { unsigned i; for (i = 0; i < len[k]; i++) if (slot[k][i] != k + 1) return 0; return 1; }\nint main() {\n    unsigned round, bad = 0, fails = 0; char k; char *first;\n    first = malloc(1); free(first);\n    srand(7);\n    for (round = 0; round < 400; round++) {\n        k = rand() % 24;\n        if (slot[k]) { if (!check(k)) bad++; if (rand() & 1) { free(slot[k]); slot[k] = 0; continue; } }\n        {\n            unsigned n = 1 + rand() % 299;\n            char *p = slot[k] ? realloc(slot[k], n) : malloc(n);\n            unsigned i;\n            if (!p) { fails++; continue; }\n            slot[k] = p; len[k] = n;\n            for (i = 0; i < n; i++) p[i] = k + 1;\n        }\n    }\n    for (k = 0; k < 24; k++) { if (slot[k] && !check(k)) bad++; free(slot[k]); }\n    { char *again = malloc(1); printf(\"%u %u %d\", bad, fails, again == first); }\n    return 0;\n}\n";
const sign = "int sgn(int v) { return v < 0 ? -1 : v > 0; }";

describe("malloc and free", () => {
    test("blocks are separate and come back", () =>
        expect(run('char *a = malloc(10), *b = malloc(20), *c = malloc(5); strcpy(a, "alpha"); strcpy(b, "bravo"); strcpy(c, "cc"); printf("%s %s %s %d ", a, b, c, b - a); free(a); free(b); printf("%d", malloc(30) == a);')).toBe("alpha bravo cc 12 1"));
    test("the heap starts after the variables", () => {
        const o = build("#include <stdlib.h>\nint big[100]; int main() { char *p = malloc(1); big[99] = 1; return (unsigned)p; }");
        expect(o.asm).toMatch(new RegExp(`__heap: equ 0*${o.end.toString(16)}h`, "i"));
    });
    test("calloc zeroes and checks the product", () => expect(run('int *z = calloc(4, sizeof(int)); printf("%d%d%d%d %d", z[0], z[1], z[2], z[3], calloc(300, 300) == 0);')).toBe("0000 1"));
    test("realloc keeps the contents", () =>
        expect(run('char *p = malloc(3), *q = malloc(4); strcpy(p, "xy"); p = realloc(p, 300); strcpy(q, "qq"); q = realloc(q, 500); printf("%s %s %d", p, q, realloc(p, 0) == 0);')).toBe("xy qq 1"));
    test("NULL when the heap meets the stack reserve", () =>
        expect(run('unsigned n = 0; char *p, *last = 0; while ((p = malloc(1000)) != 0) { n++; last = p; } printf("%d %d %d", n > 20, (unsigned)SP - (unsigned)last >= 1256, malloc(65535u) == 0);')).toBe("1 1 1"));
    test("MALLOC_RESERVE sets the reserve", () =>
        expect(output("#define MALLOC_RESERVE 8000\n#include <stdlib.h>\nint main() { char *p, *last = 0; while ((p = malloc(100)) != 0) last = p; printf(\"%d\", (unsigned)SP - (unsigned)last >= 8100); return 0; }")).toBe("1"));
    test("random use keeps every block intact and gives everything back", () => expect(output(stress)).toBe("0 0 1"));
});

describe("strings", () => {
    test("strncpy pads and cuts", () => expect(run('char b[10]; strncpy(b, "abcdefgh", 4); b[4] = 0; printf("%s ", b); memset(b, 122, 10); strncpy(b, "ab", 5); printf("%d%d%d", b[2], b[4], b[5] == 122);')).toBe("abcd 001"));
    test("strncmp", () => expect(run('printf("%d %d %d %d", sgn(strncmp("abcd", "abcf", 3)), sgn(strncmp("abcd", "abcf", 4)), sgn(strncmp("ab", "abc", 5)), sgn(strncmp("b", "a", 1)));', sign)).toBe("0 -1 -1 1"));
    test("strrchr, strstr and memchr", () =>
        expect(run('printf("%s %d %s %d %s %s %d", strrchr("a/b/c", 47), strrchr("abc", 120) == 0, strstr("hello world", "o w"), strstr("abc", "abd") == 0, strstr("abc", ""), (char *)memchr("abcdef", 100, 6), memchr("abcdef", 100, 3) == 0);')).toBe(
            "/c 1 o world 1 abc def 1",
        ));
    // what the host does, for every place up to 600 bytes and around a size of 256
    test("memchr at every length", () =>
        expect(run('memset(b, 120, 600); for (i = 0; i < 600; i++) { b[i] = 33; if (memchr(b, 33, 600) != b + i || memchr(b, 33, i + 1) != b + i || memchr(b, 33, i)) bad++; b[i] = 120; } if (memchr(b, 33, 0) || memchr(b, 33, 256) || memchr(b, 33, 600)) bad++; b[5] = b[9] = 255; if (memchr(b, 255, 600) != b + 5 || memchr(b + 6, 255, 4) != b + 9) bad++; printf("%u", bad);', "char b[600]; unsigned i, bad;")).toBe("0"));
    test("strstr", () => {
        const at = (s: string, word: string) => `{ const char *s = "${s}", *r = strstr(s, "${word}"); printf("%d ", r ? (int)(r - s) : -1); }`;
        const cases = [["aaab", "aab"], ["ababac", "abac"], ["", ""], ["", "a"], ["abc", ""], ["abc", "c"], ["abc", "cd"], ["xyzzy", "zy"], ["mississippi", "issip"], ["aaa", "aaaa"], ["a", "a"]];
        expect(run(cases.map(([s, w]) => at(s, w)).join(" "))).toBe(cases.map(([s, w]) => s.indexOf(w) + " ").join(""));
    });
    test("the character tests", () => {
        const kinds: Record<string, RegExp> = { isalpha: /[A-Za-z]/, isalnum: /[A-Za-z0-9]/, isxdigit: /[A-Fa-f0-9]/, isdigit: /\d/, isupper: /[A-Z]/, islower: /[a-z]/ };
        const all = Array.from({ length: 256 }, (_, k) => String.fromCharCode(k));
        for (const [name, kind] of Object.entries(kinds))
            expect([name, output(`#include <ctype.h>\nint main() { char k = 0; do putchar(${name}(k) ? 49 : 48); while (++k); return 0; }`)]).toEqual([name, all.map((x) => (kind.test(x) ? 1 : 0)).join("")]);
    });
});

describe("numbers and sorting", () => {
    test("strtol", () =>
        expect(run('char *end; printf("%ld %ld %ld %ld %ld ", strtol("  -1234", &end, 10), strtol("0x1F", 0, 0), strtol("0755", 0, 0), strtol("zz", 0, 36), strtol("12abc", &end, 10)); printf("%s %ld ", end, strtol("+101", 0, 2)); strtol("  x", &end, 10); printf("%d %ld", *end, atol("2000000000"));')).toBe(
            "-1234 31 493 1295 12 abc 5 32 2000000000",
        ));
    test("qsort", () =>
        expect(run('int v[13] = { 5, -3, 9, 0, 9, 12, -40, 7, 1, 2, 3, 100, -1 }; struct R r[4] = { { "D", 4 }, { "B", 2 }, { "A", 1 }, { "C", 3 } }; int i; qsort(v, 13, sizeof(int), cmp); for (i = 0; i < 13; i++) printf("%d,", v[i]); qsort(r, 4, sizeof(struct R), byk); for (i = 0; i < 4; i++) printf("%s", r[i].name); qsort(v, 0, 2, cmp);',
            "int cmp(const void *a, const void *b) { int x = *(const int *)a, y = *(const int *)b; return x < y ? -1 : x > y; } struct R { char name[4]; int k; }; int byk(const void *a, const void *b) { return ((const struct R *)a)->k - ((const struct R *)b)->k; }")).toBe(
            "-40,-3,-1,0,1,2,3,5,7,9,9,12,100,ABCD",
        ));
    test("unused functions take no space", () => {
        const o = build("#include <stdlib.h>\nint main() { return atoi(\"1\"); }");
        expect(o.asm).not.toMatch(/_malloc|_qsort|_strtol/);
    });
});

test("memset, memcpy and memmove at every count around 256", () => {
    const counts = [0, 1, 2, 255, 256, 257, 511, 512, 513];
    expect(output(`#include <string.h>
        char a[600], b[600];
        unsigned sum(char *p, unsigned n) { unsigned s = 0; while (n--) s = s * 3 + *p++; return s; }
        void main() {
            unsigned counts[] = { ${counts} };
            for (char k = 0; k < ${counts.length}; k++) {
                unsigned n = counts[k], i;
                memset(a, 0, 600);
                memset(a + 1, 7, n);
                printf("%u %u %u|", a[0], a[n], a[n + 1]);
                for (i = 0; i < 600; i++) b[i] = i;
                memcpy(a, b + 3, n);
                printf("%u %u|", sum(a, n), a[n]);
                for (i = 0; i < 600; i++) a[i] = i;
                memmove(a + 5, a, n);
                printf("%u|", sum(a, 600));
                for (i = 0; i < 600; i++) a[i] = i;
                memmove(a, a + 5, n);
                printf("%u ", sum(a, 600));
            }
        }`)).toBe(hostOutput(counts));
});

// The same program's results, worked out here.
function hostOutput(counts: number[]): string {
    const sum = (p: number[], n: number, from = 0) => { let s = 0; for (let i = 0; i < n; i++) s = (s * 3 + p[from + i]) & 0xffff; return s; };
    let out = "";
    for (const n of counts) {
        let a = new Array(600).fill(0);
        for (let i = 0; i < n; i++) a[1 + i] = 7;
        out += `${a[0]} ${a[n]} ${a[n + 1]}|`;
        const b = Array.from({ length: 600 }, (_, i) => i & 255);
        for (let i = 0; i < n; i++) a[i] = b[3 + i];
        out += `${sum(a, n)} ${a[n]}|`;
        a = Array.from({ length: 600 }, (_, i) => i & 255);
        a.splice(5, n, ...a.slice(0, n));
        out += `${sum(a, 600)}|`;
        a = Array.from({ length: 600 }, (_, i) => i & 255);
        a.splice(0, n, ...a.slice(5, 5 + n));
        out += `${sum(a, 600)} `;
    }
    return out;
}

test("ctype.h agrees with C on every ASCII character", () => {
    const names = ["isdigit", "isupper", "islower", "isalpha", "isalnum", "isxdigit", "isspace", "isprint", "iscntrl", "isgraph", "ispunct"];
    const is: Record<string, RegExp> = { isdigit: /[0-9]/, isupper: /[A-Z]/, islower: /[a-z]/, isalpha: /[A-Za-z]/, isalnum: /[A-Za-z0-9]/, isxdigit: /[0-9A-Fa-f]/, isspace: /[ \t-\r]/, isprint: /[ -~]/, iscntrl: /[\0-\x1f\x7f]/, isgraph: /[!-~]/, ispunct: /[!-\/:-@[-`{-~]/ };
    const out = output(`#include <ctype.h>\nint main() { unsigned c; ${names.map((n) => `for (c = 0; c < 256; c++) putchar(${n}(c) ? '1' : '0');`).join(" ")} for (c = 32; c < 127; c++) { putchar(toupper(c)); putchar(tolower(c)); } return 0; }`);
    const chars = Array.from({ length: 256 }, (_, c) => String.fromCharCode(c));
    names.forEach((n, k) => expect(n + out.slice(k * 256, k * 256 + 256)).toBe(n + chars.map((c) => +is[n].test(c)).join("")));
    expect(out.slice(names.length * 256)).toBe(chars.slice(32, 127).map((c) => c.toUpperCase() + c.toLowerCase()).join(""));
});

test("strncat, strspn, strcspn, strpbrk and strtok", () => {
    const out = output(`#include <string.h>
int main() {
    char b[12] = "AB", list[] = ",ONE,;TWO;", *p;
    strncat(b, "CDE", 2); strncat(b, "F", 5); strncat(b, "XYZ", 0);
    printf("%s %u %u %u ", b, strspn(b, "BA"), strcspn(b, "ED"), strcspn(b, "?"));
    printf("%s %d|", strpbrk(b, "FC"), strpbrk(b, "?") == NULL);
    for (p = strtok(list, ",;"); p; p = strtok(NULL, ",;")) printf("<%s>", p);
    printf("%d%d", strtok(NULL, ",") == NULL, strtok(b, "ABCDF") == NULL);
    return 0;
}`);
    expect(out).toBe("ABCDF 2 3 5 CDF 1|<ONE><TWO>11");
});

test("bsearch finds every element and nothing else, for every length", () => {
    const out = output(`#include <stdlib.h>
int less(const void *a, const void *b) { return *(const int *)a - *(const int *)b; }
int main() {
    int a[9], n, k, bad = 0;
    for (k = 0; k < 9; k++) a[k] = k * 2 + 1;
    for (n = 0; n <= 9; n++)
        for (k = 0; k < 20; k++) {
            int *p = bsearch(&k, a, n, sizeof a[0], less);
            int *want = (k & 1) && k / 2 < n ? a + k / 2 : NULL;
            if (p != want) bad++;
        }
    printf("%d %ld %ld", bad, labs(-70000), labs(5));
    return EXIT_SUCCESS;
}`);
    expect(out).toBe("0 70000 5");
});

test("limits.h holds in #if and in expressions", () => {
    const out = output(`#include <limits.h>
#if INT_MAX != 32767 || CHAR_MIN != 0
#error limits
#endif
int main() {
    int low = INT_MIN; long far = LONG_MIN;
    printf("%d %d %u %ld %ld %lu %d", low, INT_MAX, UINT_MAX, far, LONG_MAX, ULONG_MAX, SCHAR_MIN + CHAR_BIT);
    return 0;
}`);
    expect(out).toBe("-32768 32767 65535 -2147483648 2147483647 4294967295 -120");
});

test("assert.h", () => {
    const program = (first: string) => `${first}\n#include <assert.h>\nint main() { int x = 3; assert(x == 3); putchar('1');\nassert(x > 5);\nputchar('2'); return 0; }`;
    expect(output(program(""))).toBe("1\r\nASSERT TEST.C:5: X > 5");
    expect(output(program("#define NDEBUG"))).toBe("12");
});
