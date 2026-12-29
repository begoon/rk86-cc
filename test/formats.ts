// Programs for test/fuzz.ts about sprintf and its relatives: literal formats,
// formats chosen or put together at run time, and the same through functions of
// the program with arguments of their own. The source is the same for both
// compilers. On the host a prelude takes the l out of every format, since
// int is long enough there, and prints %x and %p the way this library does.
const PRELUDE = `#include <stdio.h>
#include <string.h>
#include <stdarg.h>
#ifdef __RK86__
typedef char byte;
typedef unsigned word;
typedef int number;
typedef long wide;
#define I(x) (int)(x)
#define U(x) (unsigned)(x)
#define L(x) (long)(x)
#define UL(x) (unsigned long)(x)
#define PTR(x) (void *)(x)
#define ALIGN __align(256)
#define LOW(x) ((unsigned)(x) & 255)
#else
typedef unsigned char byte;
typedef unsigned short word;
typedef short number;
typedef int wide;
#define I(x) (int)(short)(x)
#define U(x) (unsigned)(unsigned short)(x)
#define L(x) (int)(x)
#define UL(x) (unsigned)(x)
#define PTR(x) U(x)
#define ALIGN
#define LOW(x) 0
static const char *host_format(const char *f) {
    static int n;
    static char ring[8][400];
    char *start = ring[n++ & 7], *to = start;
    while (*f) {
        if ((*to++ = *f++) != '%') continue;
        for (; *f && strchr("-+ 0123456789.*lh", *f); f++) if (*f != 'l' && *f != 'h') *to++ = *f;
        if (*f == 'p') strcpy(to, ".4X"), to += 3, f++;
        else if (*f == 'x') *to++ = 'X', f++;
        else if (*f) *to++ = *f++;
    }
    *to = 0;
    return start;
}
#define printf(f, ...) printf(host_format(f), ##__VA_ARGS__)
#define vprintf(f, ap) vprintf(host_format(f), ap)
#define sprintf(to, f, ...) sprintf(to, host_format(f), ##__VA_ARGS__)
#define snprintf(to, n, f, ...) snprintf(to, n, host_format(f), ##__VA_ARGS__)
#define vsprintf(to, f, ap) vsprintf(to, host_format(f), ap)
#define vsnprintf(to, n, f, ap) vsnprintf(to, n, host_format(f), ap)
#endif
`;

export function formatProgram(rnd: (n: number) => number): string {
    const pick = <X>(a: readonly X[]): X => a[rnd(a.length)];
    const wide = rnd(2) === 0;
    // Without longs and formats computed at run time the 16-bit interpreter is used.
    const literal = rnd(3) === 0;
    let out = PRELUDE;
    const line = (s: string) => (out += s + "\n");
    line("char text[200], other[200], format[64];");
    line("byte guard = 77;");
    const big = rnd(2) === 0;
    if (big) line(`byte page[${pick([16, 64, 256])}], aligned[256] ALIGN; const byte table[] ALIGN = { 3, 1, 2 };`);
    else line("byte page[8], aligned[8]; const byte table[] = { 3, 1, 2 };");
    line(`const char *words[4] = { "", "A", "HELLO", "LONGER TEXT, 100%" };`);
    line(`number numbers[8] = { 0, 1, -1, 32767, -32767 - 1, ${rnd(32768)}, -${rnd(1000)}, ${rnd(100)} };`);
    if (wide) line(`wide longs[8] = { 0, -1, 2147483647, -2147483647 - 1, 65536, ${rnd(2 ** 31)}, -${rnd(2 ** 31)}, ${rnd(100000)} };`);

    interface Arg { spec: string; args: string[] }
    const one = (): Arg => {
        const kind = pick(wide ? ["d", "d", "i", "u", "x", "X", "o", "c", "s", "s", "p", "%"] : ["d", "i", "u", "x", "X", "o", "c", "s", "s", "p", "%"]);
        if (kind === "%") return { spec: "%%", args: [] };
        const args: string[] = [];
        const signed = kind === "d" || kind === "i";
        let flags = "";
        for (let n = rnd(4); n > 0; n--) flags += pick(["-", "0", "+", " "]);
        // the rest means nothing in standard C
        if ("cs".includes(kind)) flags = flags.replace(/[0+ ]/g, "");
        else if (kind === "p") flags = flags.replace(/[0+ ]/g, "");
                let width = pick(["", "", "", "1", "3", "6", "9", "10", "15", "33", "*"]);
        if (width === "*") args.push(pick(["I(k * 3)", "I(-k)", "I(0)", "I(12)", "I(-14)", "I(k - 4)"]));
        let precision = "cp".includes(kind) ? "" : pick(["", "", "", ".", ".0", ".1", ".3", ".7", ".12", ".*"]);
        if (precision === ".*") args.push(pick(["I(k)", "I(-1)", "I(0)", "I(5)", "I(k * 2 - 3)"]));
        const long = wide && "diuxXo".includes(kind) && rnd(2) === 0;
        const size = long ? "l" : "diuxXo".includes(kind) && rnd(6) === 0 ? "h" : "";
        const n = pick(["numbers[k & 7]", "numbers[(k + 3) & 7]", "k", "k * 1111", "k - 5", "guard"]);
        const l = pick(["longs[k & 7]", "longs[(k * 3 + 1) & 7]", "numbers[k & 7]", "k"]);
        if (kind === "s") args.push(pick(["words[k & 3]", "words[(k + 1) & 3]", "words[3] + k", '"XYZ"', '&"ABCDEFGH"[k]']));
        else if (kind === "c") args.push(pick(["I('A' + k)", "I('*')", "I(words[2][k & 3])"]));
        // the host gets the number a pointer of this machine would be
        else if (kind === "p") args.push("PTR(numbers[k & 7])");
        else args.push(long ? `${signed ? "L" : "UL"}(${l})` : `${signed ? "I" : "U"}(${n})`);
        return { spec: `%${flags}${width}${precision}${size}${kind}`, args };
    };
    const some = (most: number, newline: boolean): Arg => {
        const all = Array.from({ length: rnd(most + 1) }, one);
        const words = ["", "", "|", " ", "A", "N=", "0", ", ", "9", "LONG TEXT ", ...(newline ? ["\\n", "\\n\\n"] : [])];
        return { spec: pick(words) + all.map((a) => a.spec + pick(words)).join(""), args: all.flatMap((a) => a.args) };
    };
    const list = (a: string[]) => a.map((x) => `, ${x}`).join("");

    // functions of the program with arguments of their own
    if (!literal) line(`int note(const char *how, ...) { va_list ap; int n; va_start(ap, how); n = vsprintf(text, how, ap); va_end(ap); return n; }
int append(char *to, word size, const char *how, ...) { va_list ap; int n = strlen(to); va_start(ap, how); if (n < size) n += vsnprintf(to + n, size - n, how, ap); va_end(ap); return n; }
int say(byte times, const char *how, ...) { int n = 0; while (times) { va_list ap; va_start(ap, how); n += vprintf(how, ap); va_end(ap); times--; } return n; }`);
    line(`void show(int n) { byte k; word sum = 0; for (k = 0; k < 200; k++) sum = sum * 3 + (byte)text[k] + (byte)other[k]; printf("<%s> %d %u %d\\n", text, I(n), U(sum), I(guard)); }
void nested(byte depth, number v) { char own[24]; int n; if (!depth) return; n = snprintf(own, sizeof own, "%d:%-4d:%c", I(depth), I(v), I('A' + depth)); nested(depth - 1, v * 3); printf("%s %d\\n", own, I(n)); }`);
    // Writes the format f a piece at a time, or returns the text itself.
    let made = 0;
    let before = "";
    const formatted = (f: string): string => {
        const text = `"${f}"`;
        const how = literal ? 0 : rnd(7);
        if (how < 2) return text;
        const n = made++;
        if (how === 2) return before += `static const char f${n}[] = ${text}; `, `f${n}`;
        if (how === 3) return before += `const char *f${n} = ${text}; `, `f${n}`;
        if (how === 4) return `(k & 1 ? ${text} : "%%${pick(["", "-", "NONE"])}")`;
        if (how === 5) return before += `const char *f${n} = "##" ${text}; `, `f${n} + 2`;
        const at = f.search(/%/) < 0 ? 0 : rnd(f.length);
        // never inside an escape sequence
        const cut = f[at - 1] === "\\" ? at - 1 : at;
        return `(strcpy(format, "${f.slice(0, cut)}"), strcat(format, "${f.slice(cut)}"), format)`;
    };
    line("void body(byte k) {");
    for (let n = 4 + rnd(5); n > 0; n--) {
        before = "";
        const f = some(4, false);
        const g = some(4, true);
        const [size, at] = [pick(["0", "1", "2", "8", "20", "200", "k", "k * 4"]), rnd(20)];
        const own = [
            () => `n = note(${formatted(f.spec)}${list(f.args)}); show(n);`,
            () => `strcpy(text, "OLD"); n = append(text, ${pick(["4", "30", "200", "k * 5"])}, ${formatted(f.spec)}${list(f.args)}); show(n);`,
            () => `n = say(${pick(["1", "2", "k & 3"])}, ${formatted(g.spec)}${list(g.args)}); show(n);`,
            () => `n = sprintf(text, ${formatted(f.spec)}${list(f.args)}); show(n);`,
            () => `n = sprintf(text + ${at}, ${formatted(f.spec)}${list(f.args)}); show(n);`,
            () => `strcpy(text, "OLD"); n = snprintf(text, ${size}, ${formatted(f.spec)}${list(f.args)}); show(n);`,
            () => `printf(${formatted(g.spec)}${list(g.args)}); printf("\\n");`,
        ];
        const call = pick([
            ...own.filter((_, i) => !literal || i > 2),
            () => `nested(k & 3, numbers[k & 7]);`,
            () => `sprintf(other, "%s", words[k & 3]); n = sprintf(text, "%s-%s", other, words[2]); show(n);`,
            () => `for (n = 0; n < sizeof page; n++) page[n] = n + k; for (n = 0; n < sizeof aligned; n++) aligned[n] ^= page[n & (sizeof page - 1)]; printf("%u\\n", U(aligned[k & 7] + aligned[sizeof aligned - 1] + table[k % 3]));`,
        ])();
        line(`  { int n; ${before}${call} }`);
    }
    line("}");
    line(`int main(void) { byte k; for (k = 0; k < 8; k++) body(k); printf("%s %d %d", words[3], I(guard), I(${big ? "LOW(aligned) + LOW(table)" : "0"})); return 0; }`);
    return out;
}

// Where a program is loaded, and where its stack is: below the stack, right up
// to it, or above it.
export function place(rnd: (n: number) => number, small: boolean): { org: number; stack: number } {
    const stacks = [0, 0x7600, 0x7000, 0xf000];
    if (!small) return { org: [0, 1 + rnd(255), 256 * rnd(32), rnd(0x2000)][rnd(4)], stack: 0xf000 };
    if (rnd(4) === 0) return { org: 0x7700 + rnd(0x4000), stack: [0, 0x7600, 0x4000][rnd(3)] };
    return { org: [0, 0x100, 0x4000, 0x3fff, rnd(0x4000)][rnd(5)], stack: stacks[rnd(4)] };
}
