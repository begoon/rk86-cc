// Random statements whose result C defines completely (no overflow, no
// division by zero...), evaluated here and by both compilers.
//   C8080=/path/to/c8080 bun bench/conformance.ts [depth] [programs] [seed]
import { run } from "../test/sim.ts";
import { c8080, ours, pool, theirs, type Built } from "./tools.ts";

const depth = +(process.argv[2] ?? 2);
const programs = +(process.argv[3] ?? 240);
let state = +(process.argv[4] ?? 20261226);
const PER_PROGRAM = 12;

const rnd = (n: number) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % n;
};
const types = ["u8", "i8", "i16", "u16"] as const;
type T = (typeof types)[number];
interface Value { s: string; v: number; u: boolean } // u: unsigned int, else int
interface Line { s: string; want: number }
class Undefined extends Error {}

const wrap = (t: T, v: number) => (t === "u8" ? v & 255 : t === "i8" ? (v << 24) >> 24 : t === "u16" ? v & 65535 : (v << 16) >> 16);
const fit = (v: number, u: boolean) => {
    if (u) return v & 65535;
    if (v < -32768 || v > 32767) throw new Undefined();
    return v;
};
let vars: Record<string, { t: T; v: number }> = {};
const constants = [0, 1, 2, 3, 5, 8, 10, 15, 16, 100, 127, 128, 200, 255, 256, 1000, 4096, -1, -2, -7, -100];
const starts = [0, 1, 2, 7, 10, 100, 127, 128, 200, 255, 256, 1000, 30000, 32767, 40000, 65535, -1, -2, -50, -128, -300, -30000];

function expression(d: number): Value {
    if (d === 0 || rnd(5) === 0) {
        if (rnd(4) === 0) {
            const v = constants[rnd(constants.length)];
            return { s: v < 0 ? `(${v})` : `${v}`, v, u: false };
        }
        const names = Object.keys(vars);
        const n = names[rnd(names.length)];
        return { s: n, v: vars[n].v, u: vars[n].t === "u16" };
    }
    const k = rnd(20);
    const a = expression(d - 1);
    if (k === 0) return { s: `(-${a.s})`, v: fit(-a.v, a.u), u: a.u };
    if (k === 1) return { s: `(~${a.s})`, v: fit(~a.v, a.u), u: a.u };
    if (k === 2) return { s: `(!${a.s})`, v: +!a.v, u: false };
    if (k === 3) {
        const t = types[rnd(4)];
        return { s: `((${t})${a.s})`, v: wrap(t, a.v), u: t === "u16" };
    }
    const b = expression(d - 1);
    if (k === 4) {
        const c = expression(d - 1);
        const u = b.u || c.u;
        return { s: `(${a.s} ? ${b.s} : ${c.s})`, v: fit(a.v ? b.v : c.v, u), u };
    }
    if (k === 5) {
        const and = rnd(2);
        return { s: `(${a.s} ${and ? "&&" : "||"} ${b.s})`, v: +(and ? !!(a.v && b.v) : !!(a.v || b.v)), u: false };
    }
    if (k < 8) {
        const n = rnd(16);
        if (rnd(2)) return { s: `(${a.s} >> ${n})`, v: a.v >> n, u: a.u };
        if (!a.u && a.v < 0) throw new Undefined();
        return { s: `(${a.s} << ${n})`, v: fit(a.v * 2 ** n, a.u), u: a.u };
    }
    const u = a.u || b.u;
    const x = u ? a.v & 65535 : a.v;
    const y = u ? b.v & 65535 : b.v;
    const op = ["+", "-", "*", "/", "%", "&", "|", "^", "<", "<=", ">", ">=", "==", "!="][rnd(14)];
    const s = `(${a.s} ${op} ${b.s})`;
    if ((op === "/" || op === "%") && !y) throw new Undefined();
    switch (op) {
        case "+": return { s, v: fit(x + y, u), u };
        case "-": return { s, v: fit(x - y, u), u };
        case "*": return { s, v: fit(x * y, u), u };
        case "/": return { s, v: fit(Math.trunc(x / y), u), u };
        case "%": return { s, v: fit(x % y, u), u };
        case "&": return { s, v: x & y, u };
        case "|": return { s, v: x | y, u };
        case "^": return { s, v: x ^ y, u };
        case "<": return { s, v: +(x < y), u: false };
        case "<=": return { s, v: +(x <= y), u: false };
        case ">": return { s, v: +(x > y), u: false };
        case ">=": return { s, v: +(x >= y), u: false };
        case "==": return { s, v: +(x === y), u: false };
        default: return { s, v: +(x !== y), u: false };
    }
}

interface Program { lines: Line[]; declarations: string }
const all: Program[] = [];
for (let p = 0; p < programs; p++) {
    vars = {};
    for (const t of types) for (const n of [0, 1]) vars[`${t}_${n}`] = { t, v: wrap(t, starts[rnd(starts.length)]) };
    const lines: Line[] = [];
    while (lines.length < PER_PROGRAM) {
        try {
            const e = expression(depth);
            const t = types[rnd(4)];
            if (e.s.includes("_")) lines.push({ s: `r_${t} = ${e.s}; show(r_${t});`, want: wrap(t, e.v) & 65535 });
        } catch (e) {
            if (!(e instanceof Undefined)) throw e;
        }
    }
    const declarations = Object.entries(vars).map(([n, x]) => `${x.t} ${n} = ${x.v === -32768 ? "-32767 - 1" : x.v};`).join("\n");
    all.push({ lines, declarations });
}
const text = (p: Program, lines: Line[]) => `#include <stdio.h>
#include <stdint.h>
typedef uint8_t u8; typedef int8_t i8; typedef uint16_t u16; typedef int16_t i16;
${p.declarations}
u8 r_u8; i8 r_i8; u16 r_u16; i16 r_i16;
void hexdigit(u8 x) { x &= 15; putchar(x < 10 ? x + 48 : x + 55); }
void show(u16 x) { hexdigit(x >> 12); hexdigit(x >> 8); hexdigit(x >> 4); hexdigit(x); }
#ifdef C8080
int main(int argc, char **argv)
#else
int main(void)
#endif
{ ${lines.map((l) => l.s).join("\n")} return 0; }
`;

async function check(name: string, build: (source: string) => Built | Promise<Built>) {
    const total = { right: 0, wrong: 0, failed: 0 };
    const notes: string[] = [];
    const test = async (p: Program, lines: Line[]): Promise<void> => {
        const b = await build(text(p, lines));
        let out = "";
        if ("code" in b) {
            try {
                out = run(b.code, 0, "", 30_000_000).out;
            } catch {
                out = "";
            }
        }
        const got = (n: number) => parseInt(out.slice(n * 4, n * 4 + 4), 16);
        if (lines.every((l, n) => got(n) === l.want)) return void (total.right += lines.length);
        // One bad statement must not spoil the others.
        if (lines.length > 1) {
            for (const l of lines) await test(p, [l]);
            return;
        }
        const s = lines[0].s.split(";")[0];
        if ("error" in b) total.failed++, notes.push(`${s}   does not compile: ${b.error}`);
        else {
            const used = [...new Set(s.match(/[ui]\d+_[01]/g))].map((n) => new RegExp(`${n} = .*?;`).exec(p.declarations)![0]);
            total.wrong++, notes.push(`${s}   want ${lines[0].want}, got ${got(0)}   ${used.join(" ")}`);
        }
    };
    await pool(all, (p) => test(p, p.lines));
    console.log(`${name}: ${total.right} right, ${total.wrong} wrong, ${total.failed} do not compile`);
    for (const n of notes.sort((a, b) => a.length - b.length).slice(0, 12)) console.log("    " + n);
}
await check("rk86-cc", ours);
if (c8080) await check("C8080", (s) => theirs(s));
