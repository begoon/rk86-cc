// Differential fuzzer: random programs go through this compiler and through
// the host's C compiler (with 16-bit arithmetic spelled out), and must print
// the same. Programs with odd seeds also use 32-bit integers; every third one is
// small, about one to three subjects.
//     bun test/fuzz.ts [count] [seed] [jobs] [small | registers | macros | formats]
// With "small" as the last word all of them are: only seeds divisible by 3 are used.
// With "registers" they are the programs of registers.ts, compiled in two
// versions by this compiler alone. With "macros" they are about the preprocessor,
// and with "formats" about sprintf and formats computed at run time. Most
// programs are loaded at an odd address of their own.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileReader } from "../src/node.ts";
import { formatProgram, place } from "./formats.ts";
import { macroProgram } from "./macros.ts";
import { registerProgram } from "./registers.ts";
import { run } from "./sim.ts";
import { build, exec } from "./util.ts";

type W = "int" | "unsigned" | "long" | "unsigned long";
type T = "char" | "signed char" | W;
interface E { rk: string; host: string; t: W }
const isLong = (t: T) => t === "long" || t === "unsigned long";
interface V { name: string; t: T; ro?: boolean; host?: string }

function random(seed: number): (n: number) => number {
    let state = (seed * 2654435761 + 12345) >>> 0;
    return (n) => {
        state ^= state << 13; state >>>= 0;
        state ^= state >>> 17;
        state ^= state << 5; state >>>= 0;
        return state % n;
    };
}

function generate(seed: number, wide: boolean, small: boolean): { rk: string; host: string } {
    const rnd = random(seed);
    const pick = <X>(a: readonly X[]): X => a[rnd(a.length)];
    const types: T[] = ["char", "char", "signed char", "int", "int", "unsigned"];
    if (wide) types.push("long", "long", "unsigned long");
    const H: Record<T, string> = { char: "u8", "signed char": "i8", int: "i16", unsigned: "u16", long: "i32", "unsigned long": "u32" };
    let rk = "";
    let host = "";
    const both = (a: string, b = a) => { rk += a + "\n"; host += b + "\n"; };
    const decl = (pre: string, t: T, rest: string) => both(`${pre}${t} ${rest}`, `${pre}${H[t]} ${rest}`);

    interface F { name: string; ret: T; params: T[]; rec?: boolean; pure: boolean }
    const funcs: F[] = [];
    const globals: V[] = [];
    const arrays: { name: string; t: T; n: number }[] = [];
    let id = 0;
    let scope: V[] = [];
    let ptrs: { name: string; t: T }[] = [];
    let pureBody = false; // the function being generated changes only its own variables
    // Functions that take a struct S by value; ret "struct" returns one.
    interface SF { name: string; ret: T | "struct"; x: T; rec: boolean; pure: boolean; viaPtr: boolean }
    const sfuncs: SF[] = [];
    let structs: string[] = []; // struct S variables of the function being generated
    // struct S: the full one, or half the time one of one or two bytes,
    // which travels in registers. Every shape has a field b.
    type Field = "a" | "b" | "c" | "d" | "e";
    const shapes: [Field, T][][] = [
        [["b", "signed char"]],
        [["b", "int"]],
        [["a", "char"], ["b", "signed char"]],
    ];
    const full: [Field, T][] = [["a", "char"], ["b", "int"], ["c", "signed char"], ["d", "unsigned"], ...(wide ? [["e", "long"] as [Field, T]] : [])];
    const shape = rnd(2) ? full : pick(shapes);
    const fields = shape.map(([m]) => m);
    const fieldType = Object.fromEntries(shape) as Record<Field, T>;

    const constant = (): E => {
        if (wide && rnd(4) === 0) {
            const v = pick([0, 1, 2, 10, 255, 256, 32768, 40000, 65535, 65536, 65537, 70000, 100000, 131072, 1000000, 16777216, 2147483647, rnd(2 ** 31), rnd(2 ** 20)]);
            if (rnd(4) === 0) return { rk: `(-${v}L)`, host: `((i32)-${v})`, t: "long" };
            if (rnd(4) === 0) return { rk: `${v}UL`, host: `((u32)${v})`, t: "unsigned long" };
            return { rk: v > 32767 && rnd(2) ? `${v}` : `${v}L`, host: `((i32)${v})`, t: "long" };
        }
        const v = pick([0, 1, 2, 3, 5, 7, 8, 10, 15, 16, 31, 78, 100, 127, 128, 129, 200, 254, 255, 256, 257, 300, 1000, 4095, 4096, 32767, rnd(256), rnd(32768)]);
        if (rnd(5) === 0) return { rk: `(-${v})`, host: `((i16)-${v})`, t: "int" };
        if (rnd(9) === 0) return { rk: `${v}u`, host: `((u16)${v})`, t: "unsigned" };
        return { rk: `${v}`, host: `((i16)${v})`, t: "int" };
    };
    const load = (n: string, t: T, hn = n): E => (t === "unsigned" || isLong(t) ? { rk: n, host: `((${H[t]})${hn})`, t: t as W } : { rk: n, host: `((i16)${hn})`, t: "int" });
    const index = (n: number, d: number): E => {
        const e = expr(d - 1);
        return n === 256 ? { rk: `(char)(${e.rk})`, host: `(u8)(${e.host})`, t: "int" } : { rk: `(${e.rk} & ${n - 1})`, host: `(${e.host} & ${n - 1})`, t: "int" };
    };
    const lvalue = (d: number, write: boolean): { rk: string; host: string; t: T } => {
        const k = rnd(10);
        const own = write && pureBody;
        const open = own ? arrays.filter((a) => a.name.startsWith("la")) : arrays;
        if (k < 2 && open.length) {
            const a = pick(open);
            const i = index(a.n, d);
            return { rk: `${a.name}[${i.rk}]`, host: `${a.name}[${i.host}]`, t: a.t };
        }
        if (k === 2 && ptrs.length) {
            const p = pick(ptrs);
            const n = rnd(3);
            return n ? { rk: `${p.name}[${n}]`, host: `${p.name}[${n}]`, t: p.t } : { rk: `(*${p.name})`, host: `(*${p.name})`, t: p.t };
        }
        if (k === 3 && !own) {
            const f = pick(fields.includes("e") ? [...fields, "e" as const] : fields);
            const t = fieldType[f];
            const s = pick(["gs", "gp->", "sa"]);
            if (s === "sa") {
                const i = index(4, d);
                return { rk: `sa[${i.rk}].${f}`, host: `sa[${i.host}].${f}`, t };
            }
            const n = s === "gs" ? `gs.${f}` : `gp->${f}`;
            return { rk: n, host: n, t };
        }
        const vs = [...scope, ...(own ? [] : globals)].filter((v) => !write || !v.ro);
        const v = rnd(3) && scope.some((x) => !write || !x.ro) ? pick(scope.filter((x) => !write || !x.ro)) : pick(vs);
        return { rk: v.name, host: v.name, t: v.t };
    };
    const arith = (l: { t: T }, r: { t: T }): W => ([l.t, r.t].includes("unsigned long") ? "unsigned long" : isLong(l.t) || isLong(r.t) ? "long" : l.t === "unsigned" || r.t === "unsigned" ? "unsigned" : "int");
    const C: Record<W, string> = { int: "i16", unsigned: "u16", long: "i32", "unsigned long": "u32" };
    const expr = (d: number): E => {
        if (d <= 0) {
            if (rnd(3) === 0) return constant();
            const l = lvalue(0, false);
            return load(l.rk, l.t, l.host);
        }
        const k = rnd(25);
        if (k === 24) {
            // variable arguments
            if (rnd(2)) {
                const x = expr(d - 1);
                const y = expr(d - 1);
                const n = rnd(4);
                return load(`va_rec(${n}, (int)${x.rk}, (int)${y.rk})`, "int", `va_rec(${n}, (int)(i16)${x.host}, (int)(i16)${y.host})`);
            }
            const n = rnd(7);
            const first = expr(d - 1);
            const args = Array.from({ length: n }, (_, j) => {
                const e = expr(j < 3 ? d - 1 : 0);
                return wide && j % 3 === 1 ? { rk: `(long)${e.rk}`, host: `(int)(i32)${e.host}` } : { rk: `(int)${e.rk}`, host: `(int)(i16)${e.host}` };
            });
            const ret: T = wide ? "long" : "unsigned";
            return load(`va_mix(${[String(n), first.rk, ...args.map((a) => a.rk)].join(", ")})`, ret, `va_mix(${[String(n), first.host, ...args.map((a) => a.host)].join(", ")})`);
        }
        if (k < 11) {
            const op = pick(["+", "-", "*", "&", "|", "^", "+", "-", "&"]);
            const l = expr(d - 1);
            const r = expr(d - 1 - rnd(2));
            const t = arith(l, r);
            return { rk: `(${l.rk} ${op} ${r.rk})`, host: `((${C[t]})((u32)(${C[t]})${l.host} ${op} (u32)(${C[t]})${r.host}))`, t };
        }
        if (k < 13) {
            const op = pick(["/", "%"]);
            const l = expr(d - 1);
            const c = rnd(2) ? constant() : undefined;
            const x = c ?? expr(d - 1);
            const r: E = { rk: `(${x.rk} | 1)`, host: `((${C[x.t]})(${x.host} | 1))`, t: x.t };
            const t = arith(l, r);
            return { rk: `(${l.rk} ${op} ${r.rk})`, host: t === "long" ? `(${op === "/" ? "ldiv" : "lmod"}_(${l.host}, ${r.host}))` : `((${C[t]})((${C[t]})${l.host} ${op} (${C[t]})${r.host}))`, t };
        }
        if (k < 15) {
            const l = expr(d - 1);
            const op = pick(["<<", ">>"]);
            if (rnd(4)) {
                const n = rnd(isLong(l.t) ? 32 : 16);
                return { rk: `(${l.rk} ${op} ${n})`, host: `((${C[l.t]})(${op === "<<" ? "(u32)" : ""}${l.host} ${op} ${n}))`, t: l.t };
            }
            const r = expr(d - 1);
            return { rk: `(${l.rk} ${op} (${r.rk} & ${isLong(l.t) ? 31 : 15}))`, host: `((${C[l.t]})(${op === "<<" ? "(u32)" : ""}${l.host} ${op} (${r.host} & ${isLong(l.t) ? 31 : 15})))`, t: l.t };
        }
        if (k < 18) {
            const c = cond(d - 1);
            return { rk: c.rk, host: `((i16)${c.host})`, t: "int" };
        }
        if (k === 18) {
            const e = expr(d - 1);
            const op = pick(["-", "~"]);
            return { rk: `(${op}${e.rk})`, host: `((${C[e.t]})(${op}${e.host}))`, t: e.t };
        }
        if (k === 19) {
            const c = cond(d - 1);
            const a = expr(d - 1);
            const b = expr(d - 1);
            const t = arith(a, b);
            return { rk: `(${c.rk} ? ${a.rk} : ${b.rk})`, host: `(${c.host} ? (${C[t]})${a.host} : (${C[t]})${b.host})`, t };
        }
        if (k === 21 && rnd(3) === 0) {
            // an element of an array compound literal
            const t = pick(types);
            const n = 2 + rnd(3);
            const items = Array.from({ length: n }, () => expr(d - 1));
            const i = expr(d - 1);
            return load(`(${t}[]){ ${items.map((x) => x.rk).join(", ")} }[(${i.rk}) & 1]`, t, `(${H[t]}[]){ ${items.map((x) => `(${H[t]})${x.host}`).join(", ")} }[(${i.host}) & 1]`);
        }
        if (k === 20 || k === 21) {
            const t = pick(types);
            const e = expr(d - 1);
            return { rk: `((${t})${e.rk})`, host: `(${t === "unsigned" || isLong(t) ? `(${H[t]})` : `(i16)(${H[t]})`}${e.host})`, t: t === "unsigned" || isLong(t) ? (t as W) : "int" };
        }
        // C leaves the order of calls in an expression open, so only
        // functions without side effects take part in expressions.
        const spure = sfuncs.filter((f) => f.pure);
        if (spure.length && rnd(3) === 0) {
            const f = pick(spure);
            const c = structCall(f, d);
            if (f.ret !== "struct") return load(c.rk, f.ret, c.host);
            const m = pick(fields);
            return load(`${c.rk}.${m}`, fieldType[m], `${c.host}.${m}`);
        }
        const pure = funcs.filter((f) => f.pure);
        if (pure.length) return callOf(pick(pure), d);
        return expr(0);
    };
    // the arguments of a call through a pointer must fit in registers
    const byPointer = (f: F) => !f.rec && f.params.length <= 2 && !(f.params.length === 2 && f.params.every(isLong));
    const callOf = (f: F, d: number): E => {
            const args = f.params.map((_, n) => (n === 0 && f.rec ? { rk: String(rnd(5)), host: String(rnd(1) * 0), t: "int" as const } : expr(d - 1 - rnd(2))));
            if (f.rec) args[0].host = args[0].rk;
            const viaPtr = byPointer(f) && rnd(4) === 0;
            const name = viaPtr ? `(p_${f.name})` : f.name;
            return load(`${name}(${args.map((a) => a.rk).join(", ")})`, f.ret, `${name}(${args.map((a) => a.host).join(", ")})`);
    };
    // A struct S value: a variable, or the result of a call.
    const structAt = (own: boolean) => {
        const list = [...structs, ...(own ? [] : ["gs", "*gp", `sa[${rnd(4)}]`, `sa[${rnd(4)}]`])];
        return pick(list.length ? list : ["gs"]);
    };
    const structValue = (d: number, pureOnly: boolean): { rk: string; host: string } => {
        const callees = sfuncs.filter((f) => f.ret === "struct" && (f.pure || !pureOnly));
        if (d > 0 && callees.length && rnd(3) === 0) return structCall(pick(callees), d);
        if (rnd(5) === 0) {
            // a compound literal: all fields, the first few, or some by name
            const form = rnd(3);
            const chosen = form === 0 ? fields : form === 1 ? fields.slice(0, 1 + rnd(fields.length)) : fields.filter(() => rnd(2));
            const parts = chosen.map((m) => ({ m, e: expr(Math.max(0, d - 1)) }));
            const list = (host: boolean) => parts.map(({ m, e }) => `${form === 2 ? `.${m} = ` : ""}${host ? `(${H[fieldType[m]]})${e.host}` : e.rk}`).join(", ");
            return { rk: `(struct S){ ${list(false)} }`, host: `(struct S){ ${list(true)} }` };
        }
        const v = structAt(false);
        return { rk: v, host: v };
    };
    const structCall = (f: SF, d: number): { rk: string; host: string } => {
        // the other argument may read what an impure call changes
        const a = structValue(d - 1, true);
        const x = expr(Math.max(0, d - 2));
        const depth = f.rec ? `${rnd(4)}, ` : "";
        const name = f.viaPtr && rnd(3) === 0 ? `(q_${f.name})` : f.name;
        return { rk: `${name}(${depth}${a.rk}, ${x.rk})`, host: `${name}(${depth}${a.host}, (${H[f.x]})${x.host})` };
    };
    // A struct assignment, often from a call, then a look at the result.
    const structStmt = (ind: string): boolean => {
        const to = structAt(pureBody);
        if (pureBody && !structs.length) return false;
        let e = structValue(2, pureBody);
        const callees = sfuncs.filter((f) => f.ret === "struct" && (f.pure || !pureBody));
        if (callees.length && rnd(2)) e = structCall(pick(callees), 2);
        if (rnd(4) === 0) {
            const c = cond(1);
            const other = structValue(1, pureBody);
            e = rnd(2) ? { rk: `(${c.rk} ? ${e.rk} : ${other.rk})`, host: `(${c.host} ? ${e.host} : ${other.host})` } : { rk: `(${c.rk} ? ${other.rk} : ${e.rk})`, host: `(${c.host} ? ${other.host} : ${e.host})` };
        }
        both(`${ind}${to} = ${e.rk};`, `${ind}${to} = ${e.host};`);
        const m = pick(fields);
        const f = to === "*gp" ? `gp->${m}` : `${to}.${m}`;
        const sum = pureBody ? "z" : "g_sum";
        both(`${ind}${sum} += ${f};`, `${ind}${sum} = (u16)(${sum} + ${f});`);
        return true;
    };
    const cond = (d: number): { rk: string; host: string } => {
        const k = rnd(8);
        if ((k < 5 || d <= 0) && rnd(4) === 0) {
            // bytes plus small constants, as in x < w - 1, compared in 8 bits
            const op = pick(["<", "<=", ">", ">="]);
            const side = () => {
                const e = expr(d - 1);
                const [rt, ht] = rnd(5) ? ["unsigned char", "u8"] : ["signed char", "i8"];
                const n = pick([0, 1, 1, 2, 3, -1, -1, -2, -3, 200, -200, 255, -255]);
                const add = n < 0 ? ` - ${-n}` : n ? ` + ${n}` : "";
                return { rk: `((${rt})(${e.rk})${add})`, host: `((${ht})(${e.host})${add})` };
            };
            const l = side();
            const r = side();
            return { rk: `(${l.rk} ${op} ${r.rk})`, host: `(${l.host} ${op} ${r.host})` };
        }
        if (k < 5 || d <= 0) {
            const op = pick(["==", "!=", "<", "<=", ">", ">="]);
            const l = expr(d - 1);
            const r = rnd(2) ? constant() : expr(d - 1);
            const t = arith(l, r);
            return { rk: `(${l.rk} ${op} ${r.rk})`, host: `((${C[t]})${l.host} ${op} (${C[t]})${r.host})` };
        }
        if (k === 5) {
            const e = expr(d - 1);
            return { rk: `(!${e.rk})`, host: `(!${e.host})` };
        }
        const op = pick(["&&", "||"]);
        const l = cond(d - 1);
        const r = cond(d - 1);
        return { rk: `(${l.rk} ${op} ${r.rk})`, host: `(${l.host} ${op} ${r.host})` };
    };

    const stmt = (d: number, ind: string, ret?: T): void => {
        if (sfuncs.length && rnd(8) === 0 && structStmt(ind)) return;
        const k = rnd(27);
        if (k === 26 && !pureBody) {
            // struct assignment, then a use of what was there before
            const at = () => { const i = rnd(5); return i < 4 ? `sa[${i}]` : rnd(2) ? "gs" : "*gp"; };
            const [to, from] = [at(), at()];
            both(`${ind}${to} = ${from};`);
            return both(`${ind}g_sum += ${to === "*gp" ? "gp->" : to + "."}b;`, `${ind}g_sum = (u16)(g_sum + ${to === "*gp" ? "gp->" : to + "."}b);`);
        }
        if (k === 25) {
            // the value of an assignment
            const vs = [...scope, ...(pureBody ? [] : globals)].filter((x) => !x.ro);
            const v = pick(vs);
            const w = pick(vs);
            const e = expr(2);
            if (v === w) return stmt(d - 1, ind, ret);
            if (rnd(2)) return both(`${ind}${v.name} = ${w.name} = ${e.rk};`, `${ind}${v.name} = (${H[v.t]})(${w.name} = (${H[w.t]})${e.host});`);
            const t = arith(w, e);
            return both(`${ind}${v.name} = ${w.name} -= ${e.rk};`, `${ind}${v.name} = (${H[v.t]})(${w.name} = (${H[w.t]})((u32)(${C[t]})${w.name} - (u32)(${C[t]})${e.host}));`);
        }
        if (k === 24) {
            // plain truth, and a switch with scattered cases
            const e = expr(2);
            if (rnd(2)) {
                const f = expr(1);
                both(`${ind}if (${e.rk} && ${f.rk}) {`, `${ind}if (${e.host} && ${f.host}) {`);
                stmt(0, ind + "  ", ret);
                return both(`${ind}}`);
            }
            const picked = isLong(e.t) ? pick([[0, 1, 65536, 65537, 131072], [5, 70000, 3], [0, 1, 2, 3]]) : pick([[0, 1, 300, 1000], [0, 1, 2, 3], [0, 256, 512]]);
            both(`${ind}switch (${e.rk}) {`, `${ind}switch (${e.host}) {`);
            for (const c of picked) {
                both(`${ind}case ${c}:`);
                stmt(0, ind + "  ", ret);
                if (rnd(3)) both(`${ind}  break;`);
            }
            if (rnd(2)) {
                both(`${ind}default:`);
                stmt(0, ind + "  ", ret);
            }
            return both(`${ind}}`);
        }
        if (k >= 22) {
            // n % k beside n / k, in either order, with and without reuse of n
            const vs = [...scope, ...(pureBody ? [] : globals)].filter((x) => !x.ro);
            const own = scope.filter((x) => !x.ro);
            const n = pick(own.length ? own : vs);
            const q = rnd(2) ? n : pick(vs);
            const m = pick(vs);
            const by = pick(["3", "7u", "10", "10u", "200", "255u", "256u", "300u", "1000", "40000u"]);
            const t = arith(n, { t: by.endsWith("u") ? "unsigned" : "int" });
            const part = (op: string) => [`${n.name} ${op} ${by}`, `(${C[t]})${n.name} ${op} (${C[t]})${parseInt(by)}`];
            const [dr, dh] = part("/");
            const [mr, mh] = part("%");
            const set = (v: V, r: string, h: string) => both(`${ind}${v.name} = ${r};`, `${ind}${v.name} = (${H[v.t]})(${h});`);
            const div = () => set(q, dr, dh);
            const mod = () => (rnd(2) ? set(m, mr, mh) : both(`${ind}${m.name} += ${mr};`, `${ind}${m.name} = (${H[m.t]})(${m.name} + (${mh}));`));
            if (rnd(3)) mod(), div();
            else div(), mod();
            return;
        }
        if (k >= 20) {
            const impure = pureBody ? [] : funcs.filter((f) => !f.pure);
            if (!impure.length) return stmt(d - 1, ind, ret);
            const e = callOf(pick(impure), 2);
            const v = pick([...scope, ...globals].filter((x) => !x.ro));
            return both(`${ind}${v.name} = ${e.rk};`, `${ind}${v.name} = (${H[v.t]})${e.host};`);
        }
        if (k < 7 || d <= 0) {
            const l = lvalue(1, true);
            const e = expr(1 + rnd(3));
            return both(`${ind}${l.rk} = ${e.rk};`, `${ind}${l.host} = (${H[l.t]})${e.host};`);
        }
        if (k < 10) {
            const l = lvalue(1, true);
            const op = pick(["+", "-", "&", "|", "^", "*", "+", "-"]);
            const e = expr(1 + rnd(2));
            const t = arith(l, e);
            // the index must be computed once and before the right side on the host too
            return both(`${ind}${l.rk} ${op}= ${e.rk};`, `${ind}{ ${H[l.t]} *q = &${l.host}; *q = (${H[l.t]})((u32)(${C[t]})*q ${op} (u32)(${C[t]})${e.host}); }`);
        }
        if (k < 12) {
            const l = lvalue(1, true);
            const op = pick(["++", "--"]);
            if (rnd(2)) return both(`${ind}${l.rk}${op};`, `${ind}${l.host}${op};`);
            const u = [...scope, ...(pureBody ? [] : globals)].filter((v) => !v.ro && v.name !== l.rk && !l.rk.includes(v.name));
            if (!u.length) return both(`${ind}${l.rk}${op};`, `${ind}${l.host}${op};`);
            const v = pick(u);
            return rnd(2) ? both(`${ind}${v.name} = ${l.rk}${op};`, `${ind}${v.name} = (${H[v.t]})${l.host}${op};`) : both(`${ind}${v.name} = ${op}${l.rk};`, `${ind}${v.name} = (${H[v.t]})${op}${l.host};`);
        }
        if (k < 15) {
            const c = cond(2);
            both(`${ind}if ${c.rk} {`, `${ind}if ${c.host} {`);
            stmt(d - 1, ind + "  ", ret);
            if (rnd(2)) {
                both(`${ind}} else {`);
                stmt(d - 1, ind + "  ", ret);
            }
            return both(`${ind}}`);
        }
        if (k < 18) {
            const name = `n${++id}`;
            const t = pick(types.filter((x) => x !== "signed char"));
            const n = 1 + rnd(9);
            const form = rnd(5);
            if (form === 4 && rnd(2)) {
                // two pointers, or two values, that move together or change places
                const a = arrays.length ? pick(arrays) : undefined;
                if (a && rnd(2)) {
                    const b = pick(arrays.filter((x) => x.t === a.t));
                    const [p, q, c] = [`to${id}`, `fr${id}`, `left${id}`];
                    const m = Math.min(n, a.n, b.n);
                    decl(`${ind}{ `, a.t, `*${p} = ${a.name}, *${q} = ${b.name};`);
                    const old = H[a.t];
                    const sum = pureBody ? "z" : "g_sum";
                    const swap = rnd(3) === 0; // before any of them moves on
                    both(`${ind}  char ${c} = ${m};`, `${ind}  u8 ${c} = ${m};`);
                    both(`${ind}  while (${c}) {`);
                    if (swap) both(`${ind}    { ${a.t} *t = ${p}; ${p} = ${q}; ${q} = t; }`, `${ind}    { ${old} *t = ${p}; ${p} = ${q}; ${q} = t; }`);
                    if (!pureBody && rnd(3)) both(`${ind}    *${p} = *${q};`);
                    both(`${ind}    ${sum} += *${p};`, `${ind}    ${sum} = (u16)(${sum} + *${p});`);
                    if (rnd(3) === 0) stmt(0, ind + "    ", ret);
                    if (rnd(4) === 0) both(`${ind}    if (*${p} == *${q}) break;`);
                    both(`${ind}    ${p}++; ${q}++; ${c}--;`);
                    return both(`${ind}} }`);
                }
                const [x, y, c] = [`was${id}`, `now${id}`, `left${id}`];
                const e = expr(1);
                const sum = pureBody ? "z" : "g_sum";
                decl(`${ind}{ `, t, `${x} = ${rnd(100)}, ${y} = ${rnd(100)};`);
                both(`${ind}  char ${c} = ${n};`, `${ind}  u8 ${c} = ${n};`);
                both(`${ind}  do {`);
                both(`${ind}    ${x} = ${y};`);
                if (rnd(2)) both(`${ind}    if (${sum} & 1) ${y}++;`);
                else both(`${ind}    ${y} = ${e.rk};`, `${ind}    ${y} = (${H[t]})${e.host};`);
                if (rnd(2)) stmt(0, ind + "    ", ret);
                both(`${ind}    ${sum} += ${x} ^ ${y};`, `${ind}    ${sum} = (u16)(${sum} + (${x} ^ ${y}));`);
                both(`${ind}  } while (--${c});`);
                return both(`${ind}}`);
            }
            if (form === 4) {
                // a pointer walk
                const a = arrays.length ? pick(arrays) : undefined;
                if (a) {
                    const p = `w${id}`;
                    // up to a pointer that never changes, half of the time
                    const end = `${a.name} + ${Math.min(n, a.n)}`;
                    const named = rnd(2);
                    decl(`${ind}{ `, a.t, named ? `*e${p} = ${end};` : `*e${p};`);
                    decl(`${ind}for (`, a.t, `*${p} = ${a.name}; ${p} ${pick(["!=", "<"])} ${named ? `e${p}` : end}; ) {`);
                    const e = expr(1);
                    if (rnd(2) && !pureBody) both(`${ind}  *${p}++ = ${e.rk};`, `${ind}  *${p}++ = (${H[a.t]})${e.host};`);
                    else if (pureBody) both(`${ind}  z += *${p}++;`, `${ind}  z = (u16)(z + *${p}++);`);
                    else both(`${ind}  g_sum += *${p}++;`, `${ind}  g_sum = (u16)(g_sum + *${p}++);`);
                    return both(`${ind}} }`);
                }
            }
            const head =
                form === 0 ? `${name} = 0; ${name} < ${n}; ${name}++` : form === 1 ? `${name} = ${n}; ${name} > 0; ${name}--` : form === 2 ? `${name} = ${n}; ${name} != 0; --${name}` : `${name} = 1; ${name} <= ${n}; ${name} += 2`;
            decl(`${ind}for (`, t, `${head}) {`);
            scope.push({ name, t, ro: true });
            const m = 1 + rnd(2);
            for (let j = 0; j < m; j++) stmt(d - 1, ind + "  ", ret);
            if (rnd(4) === 0) {
                const c = cond(1);
                const w = pick(["break", "continue"]);
                both(`${ind}  if ${c.rk} ${w};`, `${ind}  if ${c.host} ${w};`);
                stmt(0, ind + "  ", ret);
            }
            scope = scope.filter((v) => v.name !== name);
            return both(`${ind}}`);
        }
        if (k === 18) {
            const e = expr(1);
            both(`${ind}switch (${e.rk} & 15) {`, `${ind}switch (${e.host} & 15) {`);
            const used = new Set<number>();
            const n = 1 + rnd(10);
            for (let j = 0; j < n; j++) {
                const v = rnd(17);
                if (used.has(v)) continue;
                used.add(v);
                both(`${ind}case ${v}:`);
                stmt(0, ind + "  ", ret);
                if (rnd(4)) both(`${ind}  break;`);
            }
            if (rnd(2)) {
                both(`${ind}default:`);
                stmt(0, ind + "  ", ret);
            }
            return both(`${ind}}`);
        }
        if (ret && rnd(2)) {
            const c = cond(1);
            const e = expr(1);
            return both(`${ind}if ${c.rk} return ${e.rk};`, `${ind}if ${c.host} return (${H[ret]})${e.host};`);
        }
        stmt(d - 1, ind, ret);
    };

    host += `#include <stdio.h>
#include <stdarg.h>
typedef unsigned char u8; typedef signed char i8; typedef short i16; typedef unsigned short u16; typedef int i32; typedef unsigned u32;
static i32 ldiv_(i32 a, i32 b) { return b == -1 ? (i32)-(u32)a : a / b; }
static i32 lmod_(i32 a, i32 b) { return b == -1 ? 0 : a % b; }
#define L(x) printf("%d ", (int)(x))
#define P(x) printf("%u ", (unsigned)(u16)(x))
`;
    rk += `#include <stdio.h>\n#define P(x) printf("%u ", (unsigned)(x))\n#define L(x) printf("%ld ", (long)(x))\n`;
    // A line for both compilers: @int@ is the type's name for each of them.
    const line = (x: string) => both(x.replace(/@(.*?)@/g, "$1"), x.replace(/@(.*?)@/g, (_, t: T) => H[t]));
    if (small) {
        const subjects = [aligned, library, pointers, conditions, special, formats, places];
        const chosen = rnd(3) ? [pick(subjects), pick(subjects)].slice(0, 1 + rnd(2)) : [pick(subjects), pick(subjects), pick(subjects)];
        const calls = [...new Set(chosen)].map((f) => (f(), f.name));
        both(`void main() { ${calls.map((f) => `${f}();`).join(" ")} P(12345); }`, `int main() { ${calls.map((f) => `${f}();`).join(" ")} P(12345); return 0; }`);
        return { rk, host };
    }
    both(`struct S { ${shape.map(([m, t]) => `${t} ${m}; `).join("")}};`, `struct S { ${shape.map(([m, t]) => `${H[t]} ${m}; `).join("")}};`);
    const print = (t: T) => (isLong(t) ? "L" : "P");
    both("struct S gs, sa[4], *gp = &sa[1];");
    decl("", "unsigned", "g_sum;");
    both("char text[90];");
    const more = (arg: (t: T) => string) => (wide ? `if (k % 3 == 1) z = z * 5 + ${arg("long")}; else ` : "") + `z = z * 3 + ${arg("int")};`;
    const mix = (h: boolean) => `${h ? (wide ? "i32" : "u16") : wide ? "long" : "unsigned"} va_mix(${h ? "u8" : "char"} n, ${h ? "i16" : "int"} a, ...) { va_list ap; ${h ? (wide ? "i32" : "u16") : wide ? "long" : "unsigned"} z = 1; ${h ? "u8" : "char"} k; va_start(ap, a); for (k = 0; k < n; k++) { ${more((t) => (h ? (t === "long" ? "va_arg(ap, i32)" : "(i16)va_arg(ap, int)") : `va_arg(ap, ${t})`))} } va_end(ap); return z ^ a; }`;
    both(mix(false), mix(true));
    both(
        "int va_rec(char d, ...) { va_list ap; int x; int t[2]; va_start(ap, d); x = va_arg(ap, int); t[0] = x; t[1] = d; if (d) x = (x ^ d) + va_rec(d - 1, x + 7, x ^ 77); return x - va_arg(ap, int) + t[0] * t[1]; }",
        "i16 va_rec(u8 d, ...) { va_list ap; i16 x; i16 t[2]; va_start(ap, d); x = va_arg(ap, int); t[0] = x; t[1] = d; if (d) x = (x ^ d) + va_rec(d - 1, (i16)(x + 7), (i16)(x ^ 77)); return x - (i16)va_arg(ap, int) + t[0] * t[1]; }",
    );
    const placed: string[] = [];
    for (let n = 0; n < 5; n++) {
        const t = pick(types);
        const v = rnd(120);
        globals.push({ name: `g${n}`, t });
        const kind = rnd(8);
        const q = kind < 2 ? "volatile " : "";
        // above the stack, below the monitor
        // and not cleared at the start
        if (kind === 1 || kind === 2) placed.push(`g${n}`), both(`${q}${t} g${n} __at(${0xf100 + n * 16});`, `${q}${H[t]} g${n};`);
        else decl(q, t, `g${n}${rnd(2) ? ` = ${v}` : ""};`);
    }
    for (let n = 0; n < 3; n++) {
        const t = pick(types);
        const size = pick(isLong(t) ? [4, 8, 16] : [4, 8, 16, 256]);
        arrays.push({ name: `arr${n}`, t, n: size });
        const init = rnd(2) ? ` = { ${Array.from({ length: 4 }, () => rnd(100)).join(", ")} }` : "";
        const al = size === 256 && t.includes("char") && !init && rnd(2);
        rk += `${t} arr${n}[${size}]${al ? " __align(256)" : ""}${init};\n`;
        host += `${H[t]} arr${n}[${size}]${init};\n`;
    }
    const nf = 1 + rnd(4);
    for (let n = 0; n < nf; n++) {
        const rec = rnd(3) === 0;
        const ret = pick(types);
        const params = Array.from({ length: rec ? 1 + rnd(3) : rnd(5) }, () => pick(types));
        if (rec) params[0] = "char";
        const f: F = { name: `f${n}`, ret, params, rec, pure: rnd(2) === 0 };
        pureBody = f.pure;
        const list = (m: (t: T) => string) => params.map((t, k) => `${m(t)} a${n}_${k}`).join(", ") || "void";
        both(`${ret} f${n}(${list((t) => t)}) {`, `${H[ret]} f${n}(${list((t) => H[t])}) {`);
        scope = params.map((t, k) => ({ name: `a${n}_${k}`, t, ro: rec && k === 0 }));
        decl("  ", "unsigned", "z = 0;");
        scope.push({ name: "z", t: "unsigned" });
        const nl = rnd(4);
        for (let k = 0; k < nl; k++) {
            const t = pick(types);
            const constant = rnd(3) ? undefined : pick([0, 1, 7, 100, 127, 200, 255, 256, 1000, 32767, -1, -5, -300]);
            const e = constant === undefined ? expr(1) : { rk: `(${constant})`, host: `(${constant})` };
            const name = `l${n}_${k}`;
            both(`  ${t} ${name} = ${e.rk};`, `  ${H[t]} ${name} = (${H[t]})${e.host};`);
            scope.push({ name, t });
        }
        ptrs = [];
        const savedArrays = arrays.length;
        if (rnd(2)) {
            const t = pick(types);
            const vals = Array.from({ length: 4 }, () => expr(0));
            both(`  ${t} la${n}[4] = { ${vals.map((v) => v.rk).join(", ")} };`, `  ${H[t]} la${n}[4] = { ${vals.map((v) => `(${H[t]})${v.host}`).join(", ")} };`);
            arrays.push({ name: `la${n}`, t, n: 4 });
            both(`  ${t} *lp${n} = la${n};`, `  ${H[t]} *lp${n} = la${n};`);
            ptrs.push({ name: `lp${n}`, t });
            if (rnd(2)) both(`  lp${n}++;`);
            // stay inside the array
            if (rnd(2)) both(`  lp${n} = &la${n}[1];`);
        }
        if (rec) both(`  if (a${n}_0 == 0) return ${pick(["1", "7", "200"])};`);
        const ns = 1 + rnd(4);
        for (let k = 0; k < ns; k++) stmt(2, "  ", ret);
        if (rec) {
            const args = params.slice(1).map(() => expr(1));
            const e = expr(1);
            const op = pick(["+", "^", "-"]);
            const c = load(`f${n}(a${n}_0 - 1${args.map((a) => ", " + a.rk).join("")})`, ret, `f${n}(a${n}_0 - 1${args.map((a) => ", " + a.host).join("")})`);
            const t = arith(e, c);
            // the call may change what e reads, so fix the order
            both(`  { ${e.t} v = ${e.rk}; ${c.t} w = ${c.rk}; `, `  { ${C[e.t]} v = ${e.host}; ${C[c.t]} w = ${c.host}; `);
            const z = expr(1);
            both(`  return (v ${op} w) + ${z.rk}; }`, `  return (${H[ret]})((u32)(${C[t]})((u32)(${C[t]})v ${op} (u32)(${C[t]})w) + (u32)${z.host}); }`);
        } else {
            const e = expr(2);
            both(`  return ${e.rk};`, `  return (${H[ret]})${e.host};`);
        }
        both("}");
        arrays.length = savedArrays;
        ptrs = [];
        pureBody = false;
        funcs.push(f);
        if (byPointer(f)) both(`${ret} (*p_f${n})(${params.join(", ") || "void"}) = f${n};`, `${H[ret]} (*p_f${n})(${params.map((t) => H[t]).join(", ") || "void"}) = f${n};`);
    }
    const nsf = rnd(4);
    for (let n = 0; n < nsf; n++) {
        const rec = rnd(4) === 0;
        const ret: T | "struct" = rnd(4) ? "struct" : pick(types);
        const x = pick(types);
        const readOnly = rnd(3) === 0;
        const f: SF = { name: `s${n}`, ret, x, rec, pure: rnd(2) === 0, viaPtr: !rec && !isLong(x) && rnd(3) === 0 };
        pureBody = f.pure;
        const r = ret === "struct" ? "struct S" : ret;
        const depth = rec ? "char d, " : "";
        both(`${r} s${n}(${depth}struct S p${n}, ${x} x${n}) {`, `${ret === "struct" ? "struct S" : H[ret]} s${n}(${depth.replace("char", "u8")}struct S p${n}, ${H[x]} x${n}) {`);
        scope = [{ name: `x${n}`, t: x }, ...fields.map((m) => ({ name: `p${n}.${m}`, t: fieldType[m], ro: readOnly }))];
        structs = readOnly ? [] : [`p${n}`];
        decl("  ", "unsigned", "z = 0;");
        scope.push({ name: "z", t: "unsigned" });
        if (rnd(2)) {
            const from = structValue(1, f.pure);
            both(`  struct S r${n} = ${from.rk};`, `  struct S r${n} = ${from.host};`);
            structs.push(`r${n}`);
            scope.push(...fields.map((m) => ({ name: `r${n}.${m}`, t: fieldType[m] })));
        }
        if (rec) both(`  if (d == 0) return ${ret === "struct" ? `p${n}` : `p${n}.b`};`, `  if (d == 0) return ${ret === "struct" ? `p${n}` : `(${H[ret]})p${n}.b`};`);
        const ns = 1 + rnd(3);
        for (let k = 0; k < ns; k++) stmt(2, "  ", ret === "struct" ? undefined : ret);
        if (ret === "struct") {
            const local = structs.filter((v) => v !== `p${n}`);
            const k = rnd(4);
            if (rec) {
                const a = pick([`p${n}`, ...local]);
                const e = expr(1);
                both(`  return s${n}(d - 1, ${a}, ${e.rk});`, `  return s${n}(d - 1, ${a}, (${H[x]})${e.host});`);
            } else if (k === 0 && local.length) {
                const c = cond(1);
                both(`  return ${c.rk} ? p${n} : ${local[0]};`, `  return ${c.host} ? p${n} : ${local[0]};`);
            } else if (k === 1) {
                const e = structValue(2, f.pure);
                both(`  return ${e.rk};`, `  return ${e.host};`);
            } else both(`  return ${pick([`p${n}`, ...local])};`);
        } else if (rec) {
            const e = expr(1);
            const c = load(`s${n}(d - 1, p${n}, ${e.rk})`, ret, `s${n}(d - 1, p${n}, (${H[x]})${e.host})`);
            const t = arith(c, { t: "int" });
            both(`  return ${c.rk} + p${n}.b;`, `  return (${H[ret]})((u32)(${C[t]})${c.host} + (u32)(${C[t]})p${n}.b);`);
        } else {
            const e = expr(2);
            both(`  return ${e.rk};`, `  return (${H[ret]})${e.host};`);
        }
        both("}");
        pureBody = false;
        structs = [];
        sfuncs.push(f);
        if (f.viaPtr) both(`${r} (*q_s${n})(struct S, ${x}) = s${n};`, `${ret === "struct" ? "struct S" : H[ret]} (*q_s${n})(struct S, ${H[x]}) = s${n};`);
    }
    both("void main() {", "int main() {");
    scope = [];
    for (const g of placed) both(`  ${g} = ${rnd(120)};`);
    both("  struct S ms = sa[2];");
    structs = ["ms"];
    for (let k = 0; k < 4; k++) {
        const t = pick(types);
        decl("  ", t, `m${k} = ${rnd(100)};`);
        scope.push({ name: `m${k}`, t });
    }
    for (let k = 0; k < 7; k++) stmt(3, "  ");
    for (const v of [...scope, ...globals]) both(`  ${print(v.t)}(${v.name});`);
    for (const m of fields) both(`  ${print(fieldType[m])}(ms.${m});`);
    both(`  P(g_sum); ${fields.map((m) => `${print(fieldType[m])}(gs.${m});`).join(" ")}`);
    both(`  { int k; for (k = 0; k < 4; k++) { ${fields.map((m) => `${print(fieldType[m])}(sa[k].${m});`).join(" ")} } }`);
    for (const a of arrays) both(`  { int k; for (k = 0; k < ${a.n}; k++) ${print(a.t)}(${a.name}[k]); }`);
    for (let k = 0; k < 3; k++) {
        const [f, h]: [string[], string[]] = [[], []];
        const args: { rk: string; host: string }[] = [];
        const n = 1 + rnd(4);
        for (let j = 0; j < n; j++) {
            const long = wide && rnd(2) === 0;
            const kind = pick(["d", "d", "u", "X", "o", "i", "s", "c"]);
            const flags = ["", "-", "0", "+", "_", "-0", "+0", "-+"][rnd(8)].replace("_", " ");
            const star = rnd(6) === 0;
            const width = star ? "*" : pick(["", "", "1", "5", "12", "20"]);
            const precision = kind === "c" ? "" : pick(["", "", "", ".", ".0", ".1", ".4", ".9"]);
            if (star) args.push(pick(["7", "-9", "0"].map((x) => ({ rk: x, host: x }))));
            const e = expr(1);
            const l = long && !"sc".includes(kind);
            // the host leaves flags that mean nothing here undefined
            const ok = "sc".includes(kind) ? flags.replace(/[+0 ]/g, "") : "uXo".includes(kind) ? flags.replace(/[+ ]/g, "") : flags;
            f.push(`${j}%${ok}${width}${precision}${l ? "l" : ""}${kind}`);
            h.push(`${j}%${ok}${width}${precision}${kind}`);
            if (kind === "s") args.push({ rk: '"ABCDEF"', host: '"ABCDEF"' });
            else if (kind === "c") args.push({ rk: `(int)(65 + (${e.rk} & 15))`, host: `65 + (int)(${e.host} & 15)` });
            else {
                const signed = "di".includes(kind);
                const t: W = l ? (signed ? "long" : "unsigned long") : signed ? "int" : "unsigned";
                args.push({ rk: `(${t})${e.rk}`, host: `(${signed ? "int" : "unsigned"})(${C[t]})${e.host}` });
            }
        }
        const list = (m: (a: { rk: string; host: string }) => string) => args.map((a) => ", " + m(a)).join("");
        const computed = rnd(2) === 0;
        const [a, b] = [f.join("|"), h.join("|")];
        const size = rnd(3) ? 90 : 1 + rnd(20);
        const call = (x: string, m: (a: { rk: string; host: string }) => string) => `  { const char *f = "${x}"; int n = snprintf(text, ${size}, ${computed ? "f" : `"${x}"`}${list(m)}); printf("%s %d ", text, n); }`;
        both(call(a, (x) => x.rk), call(b, (x) => x.host));
    }
    both("  initializers(33, 1234);");
    both("  control();");
    both("  loops();");
    both("  lives();");
    both("  places();");
    both("}");
    initializers();
    control();
    loops();
    lives();
    places();
    return { rk: "void initializers(char v, int w); void control(void); void loops(void); void lives(void); void places(void);\n" + rk, host: "void initializers(unsigned char v, short w); void control(void); void loops(void); void lives(void); void places(void);\n" + host };

    // Jumps of every kind (switch with cases inside loops, goto into and out of
    // blocks, break, continue), pointers to rows, to pointers and to functions,
    // and static locals. Every way back burns fuel, so all of it ends.
    function control() {
        const small = types.filter((t) => !isLong(t));
        const M = pick(types);
        const params: [T, T] = [pick(small), pick(small)];
        const R = pick(types);
        const signature = (h: boolean) => params.map((t) => (h ? H[t] : t)).join(", ");
        const val = (t: T, e: E) => `(${H[t]})${e.host}`;
        const type = (t: T): [string, string] => [t, H[t]];
        const same = (f: (m: string, r: string, sig: string, c: string) => string) => both(f(M, R, signature(false), "char"), f(H[M], H[R], signature(true), "u8"));
        structs = [];
        ptrs = [];
        both("#define BURN (fuel ? fuel-- : 0)\n#define BURN_LEFT (left ? left-- : 0)");
        same((m) => `${m} mat[3][4] = { { 1, 2, 3 }, { 100, 90, 80, 70 }, { 5 } };`);
        for (let n = 0; n < 3; n++) {
            both(`${R} o${n}(${params.map((t, k) => `${t} ${"ab"[k]}`).join(", ")}) {`, `${H[R]} o${n}(${params.map((t, k) => `${H[t]} ${"ab"[k]}`).join(", ")}) {`);
            scope = [{ name: "a", t: params[0] }, { name: "b", t: params[1] }];
            const e = expr(2);
            both(`  return ${e.rk}; }`, `  return ${val(R, e)}; }`);
        }
        same((_, r, sig, c) => `struct Op { ${c} tag; ${r} (*f)(${sig}); struct Op *next; };`);
        both("extern struct Op ops[3];");
        both("struct Op ops[3] = { { 1, o0, &ops[1] }, { 200, o1, ops + 2 }, { 7, &o2, ops } };");
        same((_, r, sig) => `${r} (*tab[4])(${sig}) = { o2, o0, o1, o0 };`);
        same((_, r, sig, c) => `${r} (*choose(${c} k))(${sig}) { return k & 4 ? ops[k & 1].f : tab[k & 3]; }`);
        // c0 and c1 call themselves and each other, by name or through a table
        same((_, r, sig) => `${r} c0(${sig}); ${r} c1(${sig}); struct Op self[2] = { { 0, c0 }, { 1, c1, self } };`);
        const again = (n: number) => pick([`c${n}`, `c${1 - n}`, `self[${n}].f`, `self[calls & 1].f`, `(*self[1].next[${n}].f)`]);
        const call = (): E => {
            const [x, y] = [expr(1), expr(0)];
            const i = expr(0);
            const pre = pick([
                () => [`ops[${i.rk} & 1].f`, `ops[${i.host} & 1].f`], () => ["op->f", "op->f"], () => ["(*op->next->f)", "(*op->next->f)"], () => ["own.f", "own.f"],
                () => [`(*tab[${i.rk} & 3])`, `(*tab[${i.host} & 3])`], () => [`choose(${i.rk})`, `choose((u8)${i.host})`], () => ["fp", "fp"],
            ])();
            return load(`${pre[0]}(${x.rk}, ${y.rk})`, R, `${pre[1]}(${val(params[0], x)}, ${val(params[1], y)})`);
        };
        const value = (): E => {
            const k = rnd(8);
            if (k === 0) return call();
            if (k === 1) {
                const [i, j] = [expr(1), expr(1)];
                const f = pick([(a: string, b: string) => `mat[(${a} & 1) + 1][${b} & 3]`, (a: string, b: string) => `*(*(row + (${a} & 1)) + (${b} & 3))`, (a: string, b: string) => `parr[${a} & 3][${b} & 1]`, (a: string, b: string) => `(*(parr + (${a} & 3)))[${b} & 1]`]);
                return load(`(${f(i.rk, j.rk)})`, M, `(${f(i.host, j.host)})`);
            }
            if (k === 2) return load(pick(["(int)(row - mat)", "(int)(op - ops)", "(op->f == ops[1].f)", "(fp != tab[1])", "(*pp == p0)", "(pp == &p1)"]), "int");
            return expr(1 + rnd(2));
        };
        const test = () => {
            // most random comparisons are nearly always false or nearly always true
            if (rnd(3) === 0) return cond(1);
            const e = value();
            if (rnd(4) === 0) return { rk: `(${e.rk})`, host: `(${e.host})` };
            const [bit, by] = [1 << rnd(3), pick(["fuel", "calls", "x", "st"])];
            const zero = rnd(2) ? " == 0" : "";
            return { rk: `(((${e.rk} ^ ${by}) & ${bit})${zero})`, host: `(((${e.host} ^ ${by}) & ${bit})${zero})` };
        };
        let labels: string[] = []; // of this function
        let placed = 0;
        type Cases = { left: string[]; tail: boolean } | undefined;
        interface Place { loop: boolean; brk: boolean; jumps: boolean; cases: Cases }
        const line = (d: number, a: string, b = a) => both("  ".repeat(4 - d) + a, "  ".repeat(4 - d) + b);
        const mark = (d: number, at: Place) => {
            if (at.jumps && placed < labels.length && rnd(3) === 0) line(d, `${labels[placed++]}: ;`);
            while (at.cases?.left.length && rnd(3) === 0) line(d, at.cases.left.pop()!);
        };
        const body = (d: number, at: Place, n = 1 + rnd(3)) => {
            for (let k = 0; k < n; k++) {
                mark(d, at);
                statement(d, at);
            }
        };
        const statement = (d: number, at: Place): void => {
            const k = d <= 0 ? rnd(6) : rnd(15);
            if (k < 3) {
                const v = pick(scope.filter((x) => !x.ro));
                const e = value();
                const form = rnd(5);
                if (form === 0) return line(d, pick([`${v.name}++;`, `--${v.name};`]));
                if (form === 1) {
                    const op = pick(["+", "-", "^", "*"]);
                    const t = arith(v, e);
                    return line(d, `${v.name} ${op}= ${e.rk};`, `${v.name} = (${H[v.t]})((u32)(${C[t]})${v.name} ${op} (u32)(${C[t]})${e.host});`);
                }
                return line(d, `${v.name} = ${e.rk};`, `${v.name} = ${val(v.t, e)};`);
            }
            if (k === 3) {
                const e = expr(1);
                const c = test();
                const f = pick([
                    (e: string) => `row = &mat[${e} & 1];`, (e: string) => `row = mat + (${e} & 1);`, (_: string, c: string) => `pp = ${c} ? &p0 : &p1;`, (e: string) => `*pp = mat[${e} & 1] + (${e} & 1);`,
                    (e: string) => `p0 = parr[${e} & 3];`, () => "p1 = *row;", () => "p1 = &(*row)[2];", (e: string) => `parr[${e} & 3] = *pp;`, () => "{ u8 *swap = (u8 *)p0; p0 = p1; p1 = (void *)swap; }",
                    () => "op = op->next;", (e: string) => `op = &ops[${e} & 1];`, () => "own = *op;", (e: string) => `own.f = tab[${e} & 3];`, () => "own.next = op->next->next;", (e: string) => `fp = choose(${e});`, () => "fp = op->next->f;", (_: string, c: string) => `fp = ${c} ? o1 : own.f;`,
                ]);
                return line(d, f(e.rk, c.rk).replaceAll("u8", "char"), f(e.host, c.host).replace("choose(", "choose((u8)"));
            }
            if (k === 4) {
                const c = test();
                const to = pick(labels);
                return line(d, `if (${c.rk} && BURN) goto ${to};`, `if (${c.host} && BURN) goto ${to};`);
            }
            if (k === 5) {
                const c = test();
                const way = at.loop && rnd(2) ? "continue" : at.brk ? "break" : "";
                if (way) return rnd(12) ? line(d, `if (${c.rk}) ${way};`, `if (${c.host}) ${way};`) : line(d, `${way};`);
                const e = value();
                return line(d, `if (${c.rk} && calls % 5 == 4) return ${e.rk};`, `if (${c.host} && calls % 5 == 4) return ${val(R, e)};`);
            }
            if (k < 8) {
                const c = test();
                line(d, `if (${c.rk}) {`, `if (${c.host}) {`);
                body(d - 1, at);
                if (rnd(2)) {
                    line(d, "} else {");
                    body(d - 1, at);
                }
                return line(d, "}");
            }
            if (k < 11) {
                const c = test();
                const inner = { ...at, loop: true, brk: true };
                const [open, close] = pick([["while (BURN && #) {", "}"], ["do {", "} while (BURN && #);"], ["for (; fuel && #; BURN) {", "}"], ["for (;;) { if (!BURN) break;", "}"]]);
                line(d, open.replace("#", () => c.rk), open.replace("#", () => c.host));
                body(d - 1, inner);
                return line(d, close.replace("#", () => c.rk), close.replace("#", () => c.host));
            }
            if (k === 11) {
                // variables of the block, one of them over the function's x; the other
                // needs a name of its own: in "int v = v" the second v is the new one
                const [t, u] = [pick(types), pick(types)];
                const e = value();
                const name = `in${d}`;
                line(d, `{ ${t} ${name} = ${e.rk}; ${u} x = ${name};`, `{ ${H[t]} ${name} = ${val(t, e)}; ${H[u]} x = (${H[u]})${name};`);
                const outer = scope;
                scope = [...scope.filter((v) => v.name !== "x"), { name, t }, { name: "x", t: u }];
                body(d - 1, { ...at, jumps: false, cases: undefined });
                scope = outer;
                return line(d, "}");
            }
            const e = value();
            const sort = isLong(e.t) ? pick(["whole", "low"]) : pick(["whole", "low", "low", "byte", "signed"]);
            const [a, b] = { whole: [e.rk, e.host], low: [`${e.rk} & 7`, `${e.host} & 7`], byte: [`(char)${e.rk}`, `(u8)${e.host}`], signed: [`(signed char)${e.rk}`, `(i8)${e.host}`] }[sort]!;
            const from = sort === "low" ? [0, 1, 2, 3, 4, 5, 6, 7] : sort === "byte" ? [0, 1, 2, 3, 10, 100, 127, 128, 200, 255] : sort === "signed" ? [-128, -100, -3, -2, -1, 0, 1, 2, 3, 127]
                : e.t === "unsigned" || e.t === "unsigned long" ? [0, 1, 2, 3, 4, 255, 256, 1000, 32767] : [-32767, -300, -2, -1, 0, 1, 2, 3, 100, 255, 256, 1000];
            if (sort === "whole" && isLong(e.t)) from.push(65536, 65537, 70000);
            const count = 1 + rnd(from.length);
            const start = rnd(from.length - count + 1);
            const chosen = rnd(2) ? from.slice(start, start + count) : from.filter(() => rnd(2));
            const list = chosen.map((c) => `case ${c}:`);
            if (rnd(3)) list.push("default:");
            for (let i = list.length - 1; i > 0; i--) if (rnd(2)) {
                const j = rnd(i + 1);
                [list[i], list[j]] = [list[j], list[i]];
            }
            const inner: Place = { ...at, brk: true, cases: { left: list, tail: true } };
            line(d, `switch (${a}) {`, `switch (${b}) {`);
            const parts = 1 + rnd(5);
            for (let i = 0; i < parts; i++) {
                if (list.length) line(d, list.pop()!);
                body(d - 1, inner, 1 + rnd(2));
                if (rnd(2)) line(d - 1, "break;");
            }
            while (list.length) line(d, list.pop()!);
            line(d, "  ;");
            line(d, "}");
        };
        for (let n = 0; n < 2; n++) {
            const [x, y, s, t] = [pick(types), pick(types), pick(types), pick(types)].map(type);
            both(`${R} c${n}(${params[0]} a, ${params[1]} b) {`, `${H[R]} c${n}(${H[params[0]]} a, ${H[params[1]]} b) {`);
            const locals = (h: 0 | 1) => {
                const m = h ? H[M] : M;
                const r = h ? H[R] : R;
                const c = h ? "u8" : "char";
                return `  static ${s[h]} st = ${n + 3}; static ${t[h]} sv[2][2] = { { 1 }, { 2, 3 } }; static ${c} calls; static struct Op *last = ops;
  ${x[h]} x = a; ${y[h]} y = b; ${c} fuel = 12; ${m} (*row)[4] = mat + 1; ${m} *p0 = mat[1], *p1 = &mat[2][1], **pp = &p0; ${m} *parr[4] = { mat[0], mat[1] + 1, *mat + 2, mat[2] };
  struct Op own = ops[1], *op = last; ${r} (*fp)(${signature(!!h)}) = tab[calls & 3];`;
            };
            both(locals(0), locals(1));
            both("  calls++;");
            scope = [
                { name: "a", t: params[0] }, { name: "b", t: params[1] }, { name: "x", t: x[0] as T }, { name: "y", t: y[0] as T }, { name: "x", t: x[0] as T }, { name: "y", t: y[0] as T },
                { name: "st", t: s[0] as T }, { name: "sv[1][0]", t: t[0] as T }, { name: "sv[0][1]", t: t[0] as T }, { name: "(*row)[1]", t: M }, { name: "row[1][2]", t: M }, { name: "(**pp)", t: M }, { name: "(*pp)[1]", t: M }, { name: "(*parr[2])", t: M },
                { name: "p1[0]", t: M }, { name: "op->tag", t: "char" }, { name: "own.tag", t: "char" }, { name: "op->next->next->tag", t: "char" }, { name: "calls", t: "char", ro: true },
            ];
            labels = [0, 1, 2].map((k) => `at${k}`);
            placed = 0;
            const top: Place = { loop: false, brk: false, jumps: true, cases: undefined };
            body(3, top, 4 + rnd(3));
            const me = again(n);
            if (rnd(3)) line(3, `if (calls < 6) { ${x[0]} r = ${me}(y, x); x = r; }`, `if (calls < 6) { ${x[1]} r = (${x[1]})${me}((${H[params[0]]})y, (${H[params[1]]})x); x = r; }`);
            while (placed < labels.length) line(3, `${labels[placed++]}: ;`);
            both("  last = op;");
            for (const v of scope) both(`  ${print(v.t)}(${v.name});`);
            const e = value();
            both(`  return ${e.rk};`, `  return ${val(R, e)};`);
            both("}");
        }
        both("void control(void) { char i, j;", "void control(void) { u8 i, j;");
        both(`  for (i = 0; i < 9; i++) { ${print(R)}(c0(i * 29, i)); ${print(R)}(c1(7 - i, i * 99)); }`);
        both(`  for (i = 0; i < 3; i++) for (j = 0; j < 4; j++) ${print(M)}(mat[i][j]);`);
        both("}");
    }

    // Many variables declared together, each needed for a short while: they share
    // registers, and a value may survive only along a goto, a continue, a case or
    // an assignment that does not always happen.
    function lives() {
        line("@unsigned@ seen; @char@ left; @unsigned@ note(@int@ v) { seen = (@unsigned@)(seen * 31 + v); return seen & 7; }");
        const count = 4;
        for (let f = 0; f < count; f++) {
            const vars = Array.from({ length: 4 + rnd(4) }, (_, n) => ({ name: `v${n}`, t: pick(["int", "int", "unsigned", "char"] as const) }));
            // Only variables that surely have a value are read. Setting them late keeps
            // them from being needed together at the start.
            let ready = new Set<string>();
            const common = (...sets: Set<string>[]) => new Set([...sets[0]].filter((v) => sets.every((x) => x.has(v))));
            const any = () => (ready.size ? pick([...ready]) : "n");
            const atom = () => (rnd(5) ? any() : pick(["n", `${rnd(99)}`]));
            const val = () => (rnd(3) ? `${atom()} ${pick(["+", "-", "^", "&", "|"])} ${atom()}` : rnd(4) ? atom() : `note(${any()})`);
            const set = () => {
                const v = pick(vars);
                const text = `${v.name} = (@${v.t}@)(${val()})`;
                last = v.name;
                return text;
            };
            let last = "";
            const assign = () => {
                const text = set();
                ready.add(last);
                return text;
            };
            const test = () => {
                const c = `(@int@)${any()} ${pick(["<", ">", "==", "!="])} ${rnd(60)}`;
                return rnd(3) ? c : pick([`${c} && (${set()})`, `${c} || (${set()})`, `(${c} ? (${set()}) : ${any()})`, `!(${c} && (${set()}))`]);
            };
            const labels = Array.from({ length: 2 + rnd(2) }, (_, n) => ({ name: `L${n}`, placed: undefined as Set<string> | undefined, from: [] as Set<string>[] }));
            const block = (d: number, ind: string, loop: boolean, inner: boolean) => {
                for (let k = 1 + rnd(3); k > 0; k--) step(d, ind, loop, inner);
            };
            // loop: continue is allowed; inner: break is
            const step = (d: number, ind: string, loop: boolean, inner: boolean) => {
                switch (rnd(d > 0 ? 14 : 8)) {
                    case 0: case 1: case 2: return line(`${ind}${assign()};`);
                    case 3: case 4: return line(`${ind}note(${any()});`);
                    case 5: return line(`${ind}if (${test()}) ${inner && rnd(2) ? "break" : loop ? "continue" : set()};`);
                    case 6: {
                        const c = test();
                        const l = pick(labels);
                        if (l.placed && [...l.placed].some((v) => !ready.has(v))) return;
                        if (!l.placed) l.from.push(new Set(ready));
                        return line(`${ind}if (BURN_LEFT && (${c})) goto ${l.name};`);
                    }
                    case 7: return line(`${ind}${pick(["if (", "note("])}${test()}) ${rnd(2) ? `${set()};` : ";"}`.replace(/^(\s*note\(.*\)) (.*);$/, "$1; $2;"));
                    case 8: case 9: {
                        line(`${ind}if (${test()}) {`);
                        const before = new Set(ready);
                        block(d - 1, ind + "  ", loop, inner);
                        const one = ready;
                        ready = before;
                        line(`${ind}} else {`);
                        block(d - 1, ind + "  ", loop, inner);
                        ready = common(one, ready);
                        return line(`${ind}}`);
                    }
                    case 10: case 11: case 12: {
                        const kind = rnd(3);
                        if (kind === 0) line(`${ind}while (BURN_LEFT && (${test()})) {`);
                        else if (kind === 1) line(`${ind}do {`);
                        else line(`${ind}for (${assign()}; BURN_LEFT && (${test()}); ${set()}) {`);
                        const before = new Set(ready);
                        block(d - 1, ind + "  ", true, true);
                        ready = before;
                        return line(kind === 1 ? `${ind}} while (BURN_LEFT && (${test()}));` : `${ind}}`);
                    }
                    default: {
                        line(`${ind}switch (${any()} & 3) {`);
                        const before = new Set(ready);
                        for (const c of ["case 0", "case 2", rnd(2) ? "default" : "case 3"]) {
                            ready = new Set(before);
                            line(`${ind}${c}:`);
                            block(d - 1, ind + "  ", loop, true);
                            if (rnd(2)) line(`${ind}  break;`);
                        }
                        ready = before;
                        return line(`${ind}}`);
                    }
                }
            };
            line(`@int@ live${f}(@int@ n, @char@ m) {`);
            for (const v of vars) line(`  @${v.t}@ ${v.name};`);
            for (const l of labels) {
                block(2, "  ", false, false);
                line(`${l.name}: ;`);
                l.placed = ready = common(ready, ...l.from);
                ready = new Set(ready);
            }
            block(2, "  ", false, false);
            line(`  return note(${any()});`);
            line("}");
        }
        line("void lives(void) { @char@ k;");
        for (let f = 0; f < count; f++) line(`  for (k = 0; k < 6; k++) { left = 20; live${f}(k * 13, 40 - k); } P(seen);`);
        line("}");
    }

    // Arrays indexed by loop counters: every kind of counter and limit, rows,
    // fields, several arrays at once; limits, pointers and counters that change
    // on the way, counters used after the loop, bytes that wrap around.
    // Arrays at round addresses: the gaps before them, the variables around
    // them and the constants in front of all that must stay whole.
    function aligned() {
        // Often alone: just around 256 bytes the start-up code changes.
        const list = Array.from({ length: pick([1, 1, 1, 2, 3]) }, (_, k) => {
            const t = pick(["char", "char", "int"] as const);
            return { name: `al${k}`, t, n: pick([1, 5, 16, 100, 128, 200, 250, 256, 256, 1 + rnd(300)]), a: pick([0, 2, 16, 64, 128, 256, 256]), init: rnd(5) === 0 };
        });
        for (const x of list) {
            const rest = `[${x.n}]`;
            const init = x.init ? " = { 9 }" : "";
            both(`${x.t} ${x.name}${rest}${x.a ? ` __align(${x.a})` : ""}${init};`, `${H[x.t]} ${x.name}${rest}${init};`);
        }
        const more = rnd(2) === 0;
        if (more) line("@unsigned@ before[3];");
        line("@unsigned@ around = 777; const @char@ fixed[] = { 3, 1, 4 };");
        line("void aligned(void) { @unsigned@ k, sum;");
        for (const x of list) {
            line(`  sum = 0; for (k = 0; k < ${x.n}; k++) { sum += ${x.name}[k]; ${x.name}[k] = k * ${1 + rnd(9)} + around; } P(sum);`);
            if (x.n <= 256) line(`  { @char@ i = 0; sum = 0; do sum = sum * 3 + ${x.name}[i]; while (++i != ${x.n & 255}); P(sum); ${x.name}[(@char@)(${rnd(x.n)})] ^= 0x55; }`);
            line(`  sum = 0; for (k = ${x.n}; k--; ) sum = sum * 5 + ${x.name}[k]; P(sum);`);
            if (x.a) both(`  P((unsigned)${x.name} % ${x.a});`, "  P(0);");
        }
        if (more) line("  before[2] = around; P(before[0] + before[1] + before[2]);");
        line("  P(fixed[0] * 100 + fixed[1] * 10 + fixed[2]); }");
    }

    // string.h, ctype.h, stdlib.h.
    function library() {
        both("#include <string.h>\n#include <stdlib.h>\n#include <ctype.h>");
        host += "char *itoa(int n, char *to) { sprintf(to, \"%d\", n); return to; }\nchar *utoa(unsigned n, char *to) { sprintf(to, \"%u\", n); return to; }\n";
        const word = () => Array.from({ length: rnd(7) }, () => pick(["a", "b", "ab", "c", " ", ","])).join("");
        both(`char *words[6] = { ${Array.from({ length: 6 }, () => `"${word()}"`).join(", ")} }; char out[60];`);
        line("#define SIGN(x) (((x) > 0) - ((x) < 0))\n#define AT(p, s) P((p) ? (@int@)((p) - (s)) : -1)");
        line("@int@ up(const void *x, const void *y) { @int@ a = *(const @int@ *)x, b = *(const @int@ *)y; return a < b ? -1 : a > b; }");
        line("@int@ down(const void *x, const void *y) { return -up(x, y); }");
        host = host.replace("i16 up(", "int up(").replace("i16 down(", "int down(");
        line("void library(void) { @char@ i, j; char *s, *t;");
        const w = () => pick(["words[i]", "words[j]", "words[(i + j) % 6]", `"${word()}"`]);
        const text = () => `${pick(["", " ", "\\t", "\\n "])}${pick(["", "", "-", "+", "+-"])}${pick(["", "0", "0x", "00", "1"])}${pick(["", "7", "12", "345", "zz", "1f", "FA", "9z"])}${pick(["", " ", "x", "-1", ".5"])}`;
        const ops: (() => string)[] = [
            () => `P(SIGN(strcmp(s, t)));`, () => `P(SIGN(strncmp(s, t, ${rnd(6)})));`, () => `P(strlen(s) + strlen(t) * 10);`,
            () => `{ char *r = strchr(s, ${pick(["'a'", "'b'", "0", "' '"])}); AT(r, s); }`, () => `{ char *r = strrchr(s, ${pick(["'a'", "'b'", "0"])}); AT(r, s); }`,
            () => "{ char *r = strstr(s, t); AT(r, s); }", () => "{ char *r = strpbrk(s, t); AT(r, s); }", () => `{ char *r = memchr(s, ${pick(["*t", "97", "32"])}, ${pick(["0", "strlen(s)", "strlen(s) + 1"])}); AT(r, s); }`, () => "P(strspn(s, t)); P(strcspn(s, t));",
            () => `strcpy(out, s); strcat(out, t); strncat(out, s, ${rnd(5)}); printf("<%s> ", out);`,
            () => `memset(out, '#', 20); strncpy(out + 1, s, ${rnd(9)}); out[20] = 0; { @char@ k; for (k = 0; k < 20; k++) P(out[k]); }`,
            () => `{ @char@ k; for (k = 0; k < 30; k++) out[k] = k + 65; out[30] = 0; ${pick(["memmove", "memmove"])}(out + ${rnd(12)}, out + ${rnd(12)}, ${rnd(15)}); memcpy(out + 28, s, 1); out[29] = 0; printf("%s ", out); P(SIGN(memcmp(out, out + ${rnd(9)}, ${rnd(9)}))); }`,
            () => `{ char *r = memchr(s, ${pick(["'a'", "'c'", "0"])}, strlen(s) + 1); AT(r, s); }`,
            () => `P(atoi("${text()}"));`, () => `L(atol("${text()}"));`,
            () => `{ const char *n = "${text()}"; char *e; L(strtol(n, &e, ${pick([0, 10, 16, 8, 2, 36])})); P(e - n); }`,
            () => `printf("%s ", ${pick(["itoa", "utoa"])}(${pick(["i * 1000", "0", "j", "32767"])}, out));`,
            () => `strcpy(out, s); strcat(out, ",x a"); { char *r; for (r = strtok(out, ${pick(['","', '", "', '"a"'])}); r; r = strtok(0, ", ")) printf("[%s] ", r); }`,
            () => `{ @int@ c; for (c = 0; c < 128; c += ${1 + rnd(5)}) P(${pick(["!!isalpha", "!!isdigit", "!!isalnum", "!!isspace", "!!ispunct", "!!isupper", "!!islower", "!!isxdigit", "!!iscntrl", "!!isprint", "!!isgraph", "toupper", "tolower"])}(c)); }`,
            () => {
                const n = 1 + rnd(12);
                return `{ @int@ v[12] = { ${Array.from({ length: 12 }, () => rnd(2) ? rnd(20) - 9 : rnd(65536) - 32768).join(", ")} }; @char@ k; @int@ key = v[${rnd(n)}], *f; qsort(v, ${n}, sizeof v[0], ${pick(["up", "up", "down"])}); for (k = 0; k < 12; k++) P(v[k]); qsort(v, ${n}, sizeof v[0], up); f = bsearch(&key, v, ${n}, sizeof v[0], up); P(f && *f == key); key = 12000; f = bsearch(&key, v, ${n}, sizeof v[0], up); P(f && *f == key); }`;
            },
            () => {
                const n = 2 + rnd(5);
                const steps = Array.from({ length: 6 + rnd(8) }, () => {
                    const k = rnd(n);
                    const size = 1 + rnd(60);
                    return pick([`free(m[${k}]); m[${k}] = malloc(z[${k}] = ${size}); memset(m[${k}], ${rnd(99)}, ${size});`, `free(m[${k}]); m[${k}] = 0; z[${k}] = 0;`,
                        `m[${k}] = realloc(m[${k}], ${size}); if (z[${k}] < ${size}) memset(m[${k}] + z[${k}], ${rnd(99)}, ${size} - z[${k}]); z[${k}] = ${size};`, `if (!m[${k}]) { m[${k}] = calloc(${1 + rnd(6)}, 5); z[${k}] = 5; }`]);
                });
                return `{ @char@ *m[${n}] = { 0 }, z[${n}] = { 0 }, k, q; ${steps.join(" ")} for (k = 0; k < ${n}; k++) { @unsigned@ sum = 0; for (q = 0; q < z[k]; q++) sum = sum * 3 + m[k][q]; P(sum); free(m[k]); } }`;
            },
        ];
        for (let k = 3 + rnd(5); k > 0; k--) {
            const op = pick(ops)();
            // the slow ones run once
            line(op.length > 260 || op.includes("isa") ? `  i = ${rnd(6)}; j = ${rnd(6)}; s = ${w()}; t = ${w()}; ${op}` : `  for (i = ${rnd(3)}; i < 6; i += 2) for (j = 0; j < 6; j++) { s = ${w()}; t = ${w()}; ${op} }`);
        }
        line("}");
    }

    // Pointers that may be null, pointers to pointers, lists.
    function pointers() {
        line("@char@ buf[8] = { 5, 0, 7, 1, 0, 9, 2, 4 }; @char@ *gp, *ps[2]; struct Node { struct Node *next; @int@ v; @char@ t[2]; } pool[6], *top, *two[2];");
        line("#define WHERE(p) P((p) ? (@int@)((p) - buf) : -1)");
        const args = () => pick(["p", "gp", "*pp", "ps[1]", "0", "buf + 3", "&buf[n & 7]"]);
        line(`@char@ *first(@char@ *p, @char@ *q) { return ${pick(["p ? p : q", "!p ? q : p", "p && *p ? p : q", "p == q ? 0 : p", "p && q ? (p < q ? p : q) : 0"])}; }`);
        line(`void move(@char@ **p) { if (*p${pick(["", " && **p"])}) { ${pick(["if (*p < buf + 7) ++*p;", "if (*p > buf) (*p)--;", "*p = 0;", "**p += 3;"])} } ${pick(["", "else *p = buf + 2;", "else if (!*p) *p = &buf[6];"])} }`);
        line("struct Node *find(@int@ v) { struct Node *n = top; while (n && n->v != v) n = n->next; return n; }");
        line("void drop(@int@ v) { struct Node **p = &top; while (*p) if ((*p)->v == v) *p = (*p)->next; else p = &(*p)->next; }");
        line("void turn(void) { struct Node *done = 0, *n; while ((n = top)) { top = n->next; n->next = done; done = n; } top = done; }");
        line("void pointers(void) { @char@ n, *p = buf, *q = 0, **pp = &p; struct Node *k;");
        line("  for (n = 0; n < 6; n++) { pool[n].v = n % 4; pool[n].t[1] = n * 3; pool[n].next = top; top = &pool[n]; }");
        const v = () => pick(["p", "q", "gp", "(*pp)", "ps[n & 1]"]);
        const test = () => pick([() => v(), () => `!${v()}`, () => `${v()} == ${v()}`, () => `${v()} != buf`, () => `${v()} == 0`, () => `(${v()} && ${v()})`, () => `(${v()} || !${v()})`, () => `first(${args()}, ${args()})`, () => { const x = v(); return `(${x} && *${x})`; }, () => { const x = v(); return `(!${x} || !*${x})`; }, () => "top->next", () => "find(n)"])();
        const steps: (() => string)[] = [
            () => `${v()} = ${args()};`, () => `${v()} = first(${args()}, ${args()});`, () => `${v()} = ${test()} ? ${args()} : ${args().replace(/^0$/, "(@char@ *)0")};`, () => `pp = ${pick(["&p", "&q", "&gp", "&ps[n & 1]", "ps"])};`,
            () => `move(${pick(["&p", "&gp", "pp", "ps + 1", "&q"])});`, () => { const x = v(); return `if (${x} && ${x} < buf + 7) ${pick([`${x}++`, `++${x}`, `P(*${x}++)`, `P(*++${x})`])};`; },
            () => { const x = v(); return `if (${x} > buf) ${pick([`--${x}`, `P(*--${x})`, `P(${x}[-1])`, `${x}[-1]++`])};`; }, () => { const x = v(); return `if (${x}) ${pick([`*${x} += n`, `P(*${x})`, `(*${x})++`, `*${x} = !*${x}`])};`; },
            () => `if (${test()}) ${v()} = ${args()}; else P(${rnd(9)});`, () => `P(!!(${test()}));`, () => `P((${test()}) ? ${rnd(99)} : ${rnd(99)});`,
            () => "k = find(n); P(k ? k->t[1] : 99);", () => "k = find(n & 1); if (k && k->next) P(k->next->v);", () => `if (n == ${rnd(5)}) drop(${rnd(4)});`, () => "if (n & 1) turn();",
            () => "two[n & 1] = top; if (two[0] && two[1]) P(two[0] == two[1]);",
        ];
        for (let g = 1 + rnd(3); g > 0; g--) {
            line("  for (n = 0; n < 5; n++) {");
            for (let j = 2 + rnd(5); j > 0; j--) line(`    ${pick(steps)()}`);
            line("    if (!top) { top = pool; pool[0].next = 0; } }");
            line("  WHERE(p); WHERE(q); WHERE(gp); WHERE(ps[0]); WHERE(ps[1]); for (k = top; k; k = k->next) P(k->v * 10 + (k - pool));");
        }
        line("  for (n = 0; n < 8; n++) P(buf[n]); }");
    }

    // What && || ! ?: do with calls, bytes, words and pointers.
    function conditions() {
        const locals = ["a", "b", "u", "s", "gc", "gi"];
        line("@char@ gc; @int@ gi; @unsigned@ log; @char@ cell = 3;");
        line("@char@ tc(@char@ x) { log = log * 3 + x; return x & 3; } @int@ ti(@int@ x) { log = log * 5 + x; return x < 2 ? x - 1 : 0; } @char@ *tp(@char@ x) { log = log * 7 + x; return x & 1 ? &cell : 0; }");
        const atom = (): string => pick([() => pick(locals), () => pick(locals), () => "p", () => "*p", () => `tc(${pick(locals)})`, () => `ti(${rnd(4)})`, () => `tp(${pick(["a", "gc"])})`, () => `(@int@)${pick(locals)} ${pick(["==", "!=", "<", ">", "<=", ">="])} ${rnd(5) - 1}`, () => `${pick(["a", "s", "b"])} & ${pick([1, 2, 128, 256])}`, () => `${rnd(2)}`, () => `(gc = ${pick(["a", "0", "2"])})`])();
        const truth = (d: number): string => (d === 0 ? (rnd(3) ? atom() : `!(${atom()})`) : pick([() => `(${truth(d - 1)}) && (${truth(d - 1)})`, () => `(${truth(d - 1)}) || (${truth(d - 1)})`, () => `!(${truth(d - 1)})`, () => `(${truth(d - 1)}) ? (${truth(0)}) != 0 : (${truth(0)}) != 0`, () => `(${truth(d - 1)}) == 0`.replace(/^\((.*)\) == 0$/, "!($1) == 0"), () => truth(0)])());
        const number = (d: number): string => (d === 0 ? pick([pick(["a", "b", "s", "gi"]), `${rnd(300) - 100}`, "(@int@)u"]) : `((${truth(1)}) ? ${number(rnd(2) ? d - 1 : 0)} : ${number(d - 1)})`);
        for (let f = 0; f < 3; f++) {
            line(`@int@ check${f}(@char@ a, @int@ b, @unsigned@ u, @char@ *p) { @signed char@ s = b; @char@ fuel = 4; @int@ r = 0;`);
            for (let k = 2 + rnd(4); k > 0; k--)
                line("  " + pick([
                    () => `if (${truth(2)}) r += ${1 + rnd(99)};`, () => `if (${truth(2)}) r ^= ${1 + rnd(99)}; else gi++;`, () => `r += ${number(2)};`, () => `gc = (${truth(2)}) != 0;`,
                    () => `while (fuel && (${truth(1)})) { fuel--; r += 3; ${rnd(2) ? "a >>= 1;" : ""} }`, () => `do r++; while (fuel-- && (${truth(1)}));`, () => `if (${truth(1)}) return r + ${rnd(50)};`,
                    () => `(${truth(1)}) ? (void)(r += 5) : (void)(gi = b);`, () => `(${truth(1)}) && (r += ${rnd(9)});`, () => `r = r * 2 + !(${truth(1)});`, () => `p = (${truth(1)}) ? &cell : p;`,
                ])());
            line(`  return ${rnd(2) ? "r" : `(${truth(1)}) ? r : gi`}; }`);
        }
        line("void conditions(void) { @char@ a; @int@ b; @char@ zero = 0;");
        line("  for (a = 0; a < 3; a++) for (b = -257; b < 300; b += 128) {");
        for (let f = 0; f < 3; f++) line(`    P(check${f}(a * ${pick([1, 1, 77])}, b, ${pick(["0", "a", "40000", "(@unsigned@)b"])}, ${pick(["&zero", "&cell", "a & 1 ? &cell : &zero"])}));`);
        line("    P(log); P(gc); P(gi); } }");
    }

    // volatile, fixed addresses, _Bool, enums and unions.
    function special() {
        const c = pick(["char", "signed char"] as const);
        const w = pick(["int", "unsigned"] as const);
        line("union Mix { @char@ b[4]; @unsigned@ w; @int@ i; struct { @char@ lo, hi; } h; }; enum Shade { DARK, GREY = 7, LIGHT = 200 }; enum Side { LEFT = -1, MID, RIGHT };");
        line(`volatile @${c}@ vc; volatile @${w}@ vw, va[3]; _Bool gb, ba[3]; enum Shade shade; enum Side side; union Mix mix; struct { volatile @char@ s; _Bool on; @int@ n; union { @unsigned@ all; @char@ part[2]; }; } rec;`);
        both(`${c} fc __at(${0xf200}); ${w} fw __at(${0xf210}); char fa[4] __at(${0xf220}); volatile char fv __at(${0xf230}); union Mix fm __at(${0xf240});`, `${H[c]} fc; ${H[w]} fw; u8 fa[4]; volatile u8 fv; union Mix fm;`);
        line("_Bool truth(@int@ x) { return x; } _Bool flip(_Bool b) { return !b; } union Mix swap(union Mix m) { @char@ t = m.h.lo; m.h.lo = m.h.hi; m.b[1] = t; return m; }");
        const words = ["vw", "va[n % 3]", "fw", "mix.w", "mix.i", "fm.i", "rec.n", "rec.all", "lw"];
        const bytes = ["vc", "fc", "fa[n & 3]", "fv", "mix.b[n & 1]", "mix.h.hi", "fm.h.lo", "rec.s", "rec.part[1]", "lv"];
        const flags = ["gb", "ba[n % 3]", "rec.on", "lb"];
        const any = () => pick([...words, ...bytes, ...flags, "shade", "side", "n"]);
        const value = () => (rnd(3) ? pick([any(), any(), `${rnd(600) - 200}`]) : `(@int@)(${any()} ${pick(["+", "-", "^", "&", "|"])} ${any()})`);
        const test = () => pick([() => `(@int@)${any()} ${pick(["==", "!=", "<", ">"])} ${rnd(40) - 5}`, () => pick([...flags, ...bytes, ...words]), () => `!${pick([...flags, ...bytes])}`, () => `${pick(flags)} && ${pick(flags)}`, () => `shade ${pick(["==", "!=", ">"])} ${pick(["GREY", "LIGHT"])}`, () => `side ${pick(["==", "<", ">"])} ${pick(["LEFT", "MID", "RIGHT"])}`])();
        const steps: (() => string)[] = [
            () => `${pick([...words, ...bytes])} = ${value()};`, () => `${pick([...words, ...bytes])} ${pick(["+=", "-=", "^=", "|=", "&="])} ${value()};`, () => { const x = pick([...words, ...bytes]); return pick([`${x}++;`, `--${x};`, `P(${x}++);`, `P(--${x});`, `${x} <<= 1;`, `${x} >>= 2;`]); },
            () => `${pick(flags)} = ${pick([value(), test(), "truth(vw)", "flip(lb)", "0x100", "(@char@)n"])};`, () => { const x = pick(flags); return pick([`${x} ^= 1;`, `${x} |= ${value()};`, `${x} &= ${pick(flags)};`, `${x} += ${value()};`, `${x} = !${x};`, `${x}++;`, `${x}--;`]); },
            () => `shade = ${pick(["DARK", "GREY", "LIGHT", `${test()} ? LIGHT : GREY`])};`, () => `side = ${pick(["LEFT", "MID", "RIGHT", `${test()} ? LEFT : RIGHT`])};`,
            () => "switch (shade) { case DARK: vw++; break; case GREY: vc--; case LIGHT: fw += 3; }", () => "switch (side) { case LEFT: fv++; break; case MID: rec.n--; break; default: lw ^= 5; }",
            () => `${pick(["mix = swap(fm)", "fm = mix", "fm = swap(mix)", "mix = fm"])};`, () => `if (${test()}) ${pick([...words, ...bytes])} = ${value()}; else ${pick(flags)} = ${value()};`, () => `P(${value()});`, () => `P((${test()}) ? ${rnd(99)} : ${any()});`,
            () => `fv = ${1 + rnd(9)}; while (fv) { fv--; ${pick(["vw += 2", "lw--", "fa[1]++"])}; }`, () => `va[1] = va[0]; vw = vw + vw;`,
        ];
        line(`void special(void) { @char@ n; volatile @${c}@ lv = 3; volatile @${w}@ lw = -2; _Bool lb = ${pick(["5", "0", "256"])}; mix.w = ${rnd(65536)}; mix.b[2] = mix.b[3] = 1; fm = mix; fc = fv = 1; fw = 500; for (n = 0; n < 4; n++) fa[n] = n * 80;`);
        for (let g = 2; g > 0; g--) {
            line("  for (n = 0; n < 5; n++) {");
            for (let j = 3 + rnd(6); j > 0; j--) line(`    ${pick(steps)()}`);
            line(`  } ${[...words, ...bytes, ...flags, "shade", "side", "mix.b[2]"].map((x) => `P(${x.replace(/n (%|&) \d/, "1")});`).join(" ")}`);
        }
        line("}");
    }

    // printf with formats known to the compiler, which calls simpler functions.
    function formats() {
        line("void formats(void) { @char@ k; for (k = 0; k < 6; k++) { static const @int@ v[6] = { 0, 7, -7, 255, -32767 - 1, 32767 }; @int@ x = v[k]; @char@ c = x; const char *s = &\"ABCDEF\"[k];");
        for (let n = 3 + rnd(4); n > 0; n--) {
            const [f, h, a, b]: string[][] = [[], [], [], []];
            for (let j = 1 + rnd(4); j > 0; j--) {
                const width = pick(["", "", "", "1", "2", "3", "4", "5", "6", "8", "12"]);
                const zero = width && rnd(3) === 0 ? "0" : "";
                const long = wide && rnd(3) === 0;
                const put = (rkf: string, hostf: string, rka?: string, hosta = rka) => { f.push(rkf); h.push(hostf); if (rka !== undefined) a.push(rka), b.push(hosta!); };
                pick([
                    () => (long ? put(`%${zero}${width}ld`, `%${zero}${width}d`, "x * 1000L", "x * 1000") : put(`%${zero}${width}d`, `%${zero}${width}d`, pick(["x", "c", "x / 2"]))),
                    () => (long ? put(`%${zero}${width}lu`, `%${zero}${width}u`, "(unsigned long)x", "(u32)x") : put(`%${zero}${width}u`, `%${zero}${width}u`, ...(rnd(2) ? ["(unsigned)x", "(u16)x"] : ["c", "c"]) as [string, string])),
                    () => (long ? put(`%${zero}${width}lX`, `%${zero}${width}X`, "x * 70000L", "(u32)x * 70000u") : put(`%${zero}${width}X`, `%${zero}${width}X`, ...(rnd(2) ? ["(unsigned)x", "(u16)x"] : ["c", "c"]) as [string, string])),
                    () => put(`%${width}s`, `%${width}s`, pick(["s", '"XY"', '""', 'k & 1 ? "ODD" : s'])),
                    () => put("%c", "%c", pick(["65 + k", "'Z'", "*s"])), () => put("%%", "%%"), () => put(pick(["A", " TEXT ", "1,", "(", "0"]), ""),
                ])();
                if (h.at(-1) === "") h[h.length - 1] = f.at(-1)!;
            }
            const args = (l: string[]) => l.map((x) => `, ${x}`).join("");
            both(`  printf("${f.join("|")} "${args(a)});`, `  printf("${h.join("|")} "${args(b)});`);
        }
        both("  } }");
    }

    // Pointers compared with arrays, elements and variables.
    function places() {
        const kinds = ["@char@", "@int@", "struct Place"];
        line("struct Place { @char@ a; @int@ b; };");
        kinds.forEach((t, n) => line(`${t} spot${n}[9], lone${n};`));
        const count = 4;
        for (let f = 0; f < count; f++) {
            const n = rnd(3);
            const t = kinds[n];
            const local = rnd(3) === 0;
            const a = local ? "own" : `spot${n}`;
            const at = (k: number) => (k ? pick([`${a} + ${k}`, `&${a}[${k}]`]) : pick([a, a, `&${a}[0]`]));
            const some = () => at(rnd(2) ? 0 : rnd(9));
            const test = () => {
                const op = pick(["==", "!=", "==", "!=", "<", ">", "<=", ">="]);
                const x = op.length === 2 && op !== "<=" && op !== ">=" && rnd(4) === 0 ? `&lone${n}` : some();
                return rnd(3) ? `p ${op} ${x}` : `${x} ${op} p`;
            };
            line(`@unsigned@ place${f}(@char@ n, @char@ far) { ${local ? `${t} own[9]; ` : ""}${t} *p = far ? &lone${n} : ${a} + n; @unsigned@ r = n; @char@ c = 0;`);
            line(`  if (far) return (p == ${at(0)}) + 2 * (&lone${n} == p) + 4 * (p != ${some()});`);
            for (let k = 2 + rnd(3); k > 0; k--)
                line(pick([
                    () => `  if (${test()}) r += ${1 + rnd(99)};`,
                    () => `  r = r * 3 + (${test()});`,
                    () => `  r += ${test()} ? ${rnd(99)} : ${rnd(99)};`,
                    () => `  if (${test()} ${pick(["&&", "||"])} ${test()}) r ^= ${1 + rnd(999)};`,
                ])());
            line(pick([
                () => `  while (p != ${at(0)}) { --p; r += ++c; }`,
                () => `  while (p != ${at(8)}) { r = r * 5 + (p++ == ${some()}); }`,
                () => `  while (p > ${at(0)}) { p--; if (${test()}) r += 7; }`,
                () => `  for (p = ${at(0)}; p < ${at(8)}; p++) if (${test()}) r = r * 3 + ++c;`,
                () => `  do { r += ++c; if (p == ${at(0)}) break; p--; } while (${test()} || p != ${at(0)});`,
            ])());
            line(`  return r + (@unsigned@)(p - ${a}); }`);
        }
        line("void places(void) { @char@ k;");
        for (let f = 0; f < count; f++) both(`  for (k = 0; k < 10; k++) P(place${f}(k < 9 ? k : 0, k == 9));`);
        both("}");
    }
    function loops() {
        // @type@ is a type under its name on either side
        const [A, B, C2] = [pick(types), pick(types), pick(types)];
        const small = types.filter((t) => !isLong(t));
        const F = pick(small);
        line(`@${A}@ la0[40]; @${B}@ la1[40]; @${C2}@ grid[12][14]; struct L { @char@ p; @${F}@ q; @${A}@ r; } ls[40]; @char@ wide_[300], c_;`);
        line(`@${B}@ *lp = la1; @char@ limit = 7, *to_limit = &limit; @${B}@ **to_lp = &lp; @unsigned@ mixed;`);
        line(`void nudge(@char@ k) { if (k & 1) lp = la1 + (k & 7); else if (limit > 3) limit--; }`);
        line(`@${A}@ peek(@char@ k) { return la0[k & 31]; }`);
        // Indexes stay below 40: a counter is at most 10, the others at most 11 and 13.
        const index = (vars: string[]): string => {
            const v = pick(vars);
            switch (rnd(9)) {
                case 0: case 1: case 2: return v;
                case 3: return `${v} + ${1 + rnd(4)}`;
                case 4: return `${v} * 2 + ${rnd(3)}`;
                case 5: return `${v} * 3`;
                case 6: return `${20 + rnd(9)} - ${v}`;
                case 7: return `${v} + base`;
                default: return `${v} + ${pick(vars)}`;
            }
        };
        const place = (vars: string[]): [string, T] => {
            const i = index(vars);
            switch (rnd(9)) {
                case 0: case 1: return [`la0[${i}]`, A];
                case 2: return [`la1[${i}]`, B];
                case 3: return [`lp[${pick(vars)}]`, B];
                case 4: return [`param[${i}]`, A];
                case 5: return [`grid[${pick([...vars, "base"])}][${pick(vars)}${rnd(2) ? " + 1" : ""}]`, C2];
                case 6: return [`ls[${i}].q`, F];
                case 7: return [`ls[${i}].r`, A];
                default: return [`own[${pick(vars)} + ${rnd(3)}]`, "int"];
            }
        };
        const read = (vars: string[]) => (rnd(4) ? place(vars)[0] : pick([...vars, "base", "limit", `${rnd(90)}`]));
        const count = 3;
        for (let f = 0; f < count; f++) {
            line(`void loop${f}(@${A}@ *param, @char@ base, @${pick(["char", "int", "unsigned"])}@ n) {`);
            line(`  @int@ own[16]; @char@ t; @${pick(["char", "int", "unsigned"])}@ i, j = 0; @${pick(["char", "signed char", "int", "unsigned"])}@ k; @${pick(["char", "int", "unsigned"])}@ hop = 1 + (${pick(["base", "n"])} & 3);`);
            line("  for (t = 0; t < 16; t++) own[t] = t * 5;");
            const body = (ind: string, vars: string[], changeable: string | undefined, d: number) => {
                const n = 1 + rnd(3);
                for (let s = 0; s < n; s++) {
                    const [p, t] = place(vars);
                    const c = `(@int@)(${read(vars)}) ${pick(["<", ">", "==", "!="])} ${rnd(60)}`;
                    switch (rnd(12)) {
                        case 0: case 1: case 2: line(`${ind}${p} = (@${t}@)(${read(vars)});`); break;
                        case 3: line(`${ind}${p} = (@${t}@)(${read(vars)} + (@int@)(${read(vars)}));`); break;
                        case 4: line(`${ind}${p} ${pick(["+=", "^=", "|="])} ${rnd(50)};`); break;
                        case 5: line(`${ind}${p}${pick(["++", "--"])};`); break;
                        case 6: line(`${ind}if (${c}) ${p} = (@${t}@)(${read(vars)}); else mixed += 3;`); break;
                        case 7: line(`${ind}if (${c}) ${pick(["break", "continue"])};`); break;
                        case 8: line(`${ind}${pick([`nudge(${vars[0]});`, `mixed ^= (@unsigned@)peek(${vars[0]});`, `if (limit > 2) limit--;`, `lp = la1 + base;`, "if (n > 1) n--;"])}`); break;
                        case 9:
                            if (changeable && rnd(2)) line(`${ind}if (${c}) ${changeable};`);
                            else line(`${ind}{ @${t}@ x = ${p}; ${p} = ${p.replace(/\[(\w+)( \+ \d)?\]$/, "[$1]")}; mixed += (@unsigned@)x; }`);
                            break;
                        case 10:
                            if (d) {
                                nest(ind, vars, d - 1);
                                break;
                            }
                        // falls through
                        default: line(`${ind}mixed = (@unsigned@)(mixed * 3 + (@unsigned@)(${read(vars)}));`);
                    }
                }
                line(`${ind}mixed = (@unsigned@)(mixed * 5 + (@unsigned@)${place(vars)[0]});`);
            };
            const nest = (ind: string, vars: string[], d: number) => {
                const free = ["i", "j", "k"].filter((v) => !vars.includes(v));
                if (!free.length) return;
                const v = pick(free);
                const top = 2 + rnd(8);
                const lim = pick([`${top}`, `${top}`, "limit", "n", `11 - ${pick(["base", ...vars])}`]);
                const own = rnd(3) === 0 ? `@${pick(["char", "int", "unsigned"])}@ ` : "";
                const [head, change] = pick([
                    [`${v} = 0; ${v} < ${lim}; ${v}++`, `${v}++`], [`${v} = 0; ${v} < ${lim}; ${v}++`, `${v}++`], [`${v} = ${rnd(3)}; ${v} < ${lim}; ++${v}`, `${v}++`],
                    [`${v} = 0; ${v} != ${top}; ${v}++`, ""], [`${v} = ${rnd(2)}; ${v} <= ${top}; ${v}++`, `${v}++`], [`${v} = ${top}; ${v} > 0; ${v}--`, ""], [`${v} = ${top}; ${v} != 0; ${v}--`, ""],
                    [`${v} = ${top}; ${v}; --${v}`, ""], [`${v} = 0; ${v} < ${lim} && mixed != 77; ${v}++`, `${v}++`], [`${v} = 1; ${v} < 10; ${v} += 2`, ""], [`${v} = ${rnd(3)}; ${v} < ${lim}; ${v} += ${1 + rnd(4)}`, `${v}++`], [`${v} = ${rnd(3)}; ${v} < ${lim}; ${v} += hop`, `${v}++`],
                    [`${v} = base; ${v} < ${lim}; ${v} += hop`, ""], [`${v} = base; ${v} < ${lim}; ${v}++`, `${v}++`], [`${v} = hop; ${v} < ${top}; ${v} = ${v} + hop + 1`, ""], [`${v} = ${top}; ${v} > 1; ${v} -= 2`, ""], [`${v} = 0, t = 9; ${v} < ${top}; ${v}++, t--`, ""],
                ]);
                line(`${ind}for (${head.includes(", t") ? "" : own}${head}) {`);
                body(ind + "  ", [...vars, v].slice(-2), change || undefined, d);
                line(`${ind}}`);
                if ((!own || head.includes(", t")) && rnd(3) === 0) line(`${ind}mixed += (@unsigned@)${v};`);
            };
            for (let k = 0; k < 3; k++) nest("  ", [], 2);
            if (rnd(2)) line(pick([
                "  { @char@ b; for (b = 250; b != 5; b++) { wide_[b]++; mixed += wide_[(@char@)(b + 6)]; } }",
                "  { @char@ b; for (b = 200; b < 255; b++) wide_[b + 40] = b; mixed += wide_[260] + b; }",
                "  { @unsigned@ b; for (b = 0; b < 300; b++) wide_[b] = wide_[299 - b] + 1; mixed += wide_[7]; }",
                "  { @char@ b = 0; do wide_[b]++; while (++b); mixed += wide_[255] + wide_[0]; }",
                "  { @unsigned@ b, far = (base & 3) + 65400; for (b = 200; b < 300; b += far) wide_[b]++; mixed += wide_[64 + (base & 3)]; }",
                "  { @unsigned@ b, far = (base + 1) * 9; for (b = far; b < 300; b += far) wide_[b] += 3; mixed += b; }",
                "  { @int@ b, far = base + n + 2; for (b = far - 1; b <= 290; b += far) wide_[b + 1]--; }",
                "  { @char@ b, c = 0; for (b = 0; b < 254 && ++c < 100; b += 4) wide_[b + 1]++; mixed += b; }",
                "  { @char@ b, c = 0; for (b = 0; b < 250; b += hop) { wide_[b]++; if (++c > 200) break; } }",
                "  { @int@ b; for (b = -6; b < 6; b += 3) mixed = (@unsigned@)(mixed * 3 + wide_[b + 9]); }",
                "  { @int@ b, back = 1 - (@int@)hop; c_ = 0; for (b = 5; b < 9; b += back) { wide_[b + 60]++; if (++c_ > 3) break; if (!back) break; } }",
                "  { @signed char@ b; for (b = -5; b < 5; b++) mixed = (@unsigned@)(mixed * 3 + wide_[b + 9]); }",
                "  { @char@ b; for (b = 0; b < limit; b++) { la0[b]++; if (b == 2) *to_limit = 4; } }",
                `  { @char@ b; for (b = 0; b < 9; b++) { lp[b]++; if (b == n) *to_lp = la1 + 5; } }`,
            ]));
            for (const v of ["mixed", "own[3]", "own[9]"]) line(`  P((@unsigned@)${v});`);
            line("}");
        }
        line("void loops(void) { @int@ k;");
        line("  for (k = 0; k < 40; k++) { la0[k] = k * 7; la1[k] = 90 - k; ls[k].p = k; ls[k].q = k * 3; ls[k].r = 5 - k; }");
        for (let f = 0; f < count; f++) line(`  loop${f}(la0 + ${rnd(2) ? 0 : 2}, ${rnd(5)}, ${rnd(9)}); limit = ${4 + rnd(6)}; loop${f}(la0, ${rnd(5)}, ${rnd(9)});`);
        line("  for (k = 0; k < 40; k++) { mixed = (@unsigned@)(mixed * 31 + (@unsigned@)la0[k]); mixed = (@unsigned@)(mixed * 31 + (@unsigned@)la1[k]); mixed = (@unsigned@)(mixed * 31 + (@unsigned@)ls[k].q + (@unsigned@)ls[k].r); }");
        line("  P(mixed); for (k = 0; k < 168; k++) mixed = (@unsigned@)(mixed * 31 + (@unsigned@)grid[k / 14][k % 14]);");
        line("  P(mixed); for (k = 0; k < 300; k++) mixed = (@unsigned@)(mixed * 31 + wide_[k]); P(mixed);");
        line("}");
    }

    // Random struct types, with unnamed members and unions, and initializers
    // for them: nested braces or none, designators in any order, values set twice.
    function initializers() {
        type Node = { k: "one"; t: T } | { k: "arr"; of: Node; n: number } | { k: "struct"; union: boolean; m: { name: string; of: Node }[] };
        let field = 0;
        const one = (t: T): Node => ({ k: "one", t });
        const node = (d: number): Node => {
            const k = rnd(d > 0 ? 7 : 3);
            if (k < 3) return one(pick(types));
            if (k === 3) return { k: "arr", of: one(pick(types)), n: 1 + rnd(4) };
            if (k === 4) return { k: "arr", of: node(d - 1), n: 1 + rnd(3) };
            return aggregate(d);
        };
        const aggregate = (d: number): Node => {
            const name = () => (rnd(3) ? `n${field++}` : "");
            // every member of a union has its two bytes, so that all can be printed
            if (rnd(3) === 0) return { k: "struct", union: true, m: [
                { name: `n${field++}`, of: one("int") },
                { name: `n${field++}`, of: { k: "arr", of: one("char"), n: 2 } },
                { name: name(), of: { k: "struct", union: false, m: [{ name: `n${field++}`, of: one("char") }, { name: `n${field++}`, of: one("signed char") }] } },
            ].sort(() => rnd(3) - 1) as { name: string; of: Node }[] };
            return { k: "struct", union: false, m: Array.from({ length: 1 + rnd(4) }, () => {
                const of = node(d - 1);
                return { name: of.k === "struct" ? name() : `n${field++}`, of };
            }) };
        };
        const type = (n: Node, name: string, h: boolean): string => {
            if (n.k === "one") return `${h ? H[n.t] : n.t} ${name};`;
            if (n.k === "arr") return type(n.of, `${name}[${n.n}]`, h);
            return `${n.union ? "union" : "struct"} { ${n.m.map((m) => type(m.of, m.name, h)).join(" ")} } ${name};`;
        };
        const size = (n: Node) => (n.k === "arr" ? n.n : n.k === "struct" ? (n.union ? 1 : n.m.length) : 1);
        const at = (n: Node, i: number): Node => (n.k === "arr" ? n.of : n.k === "struct" ? n.m[i].of : n);
        const atom = (local: boolean): string => (local && rnd(3) === 0 ? pick(["v", "w & 127", "v + 1"]) : `${rnd(120)}`);
        // The values of n without braces: all of them, so that the next one starts a new member.
        const flat = (n: Node, local: boolean): string[] => (n.k === "one" ? [atom(local)] : Array.from({ length: size(n) }, (_, i) => flat(at(n, i), local)).flat());
        const init = (n: Node, local: boolean): string => {
            if (n.k === "one") return atom(local);
            const out: string[] = [];
            let i = 0; // the next member; -1: only a designator can follow
            for (let left = 1 + rnd(5); left > 0; left--) {
                if (i < 0 || i >= size(n) || rnd(4) === 0) {
                    let path = "";
                    let x: Node = n;
                    let steps = 0;
                    for (;;) {
                        const y: Node = x;
                        if (y.k === "one") break;
                        i = rnd(y.k === "struct" ? y.m.length : y.n);
                        const unnamed = y.k === "struct" && !y.m[i].name;
                        if (y.k === "arr") path += `[${i}]`;
                        else if (!unnamed) path += `.${y.m[i].name}`;
                        x = at(y, i);
                        steps++;
                        if (!unnamed && rnd(2)) break;
                    }
                    out.push(`${path} = ${init(x, local)}`);
                    i = steps > 1 || (n.k === "struct" && n.union) ? -1 : i + 1;
                } else {
                    const x = at(n, i++);
                    const values = x.k !== "one" && rnd(2) ? flat(x, local) : [init(x, local)];
                    if (values.length > 1 && rnd(4) === 0) {
                        values.length = 1 + rnd(values.length - 1);
                        i = -1;
                    }
                    out.push(...values);
                }
            }
            return `{ ${out.join(", ")} }`;
        };
        const show = (n: Node, path: string): string[] => {
            if (n.k === "one") return [`${print(n.t)}(${path});`];
            if (n.k === "arr") return Array.from({ length: n.n }, (_, i) => show(n.of, `${path}[${i}]`)).flat();
            return n.m.flatMap((m) => show(m.of, m.name ? `${path}.${m.name}` : path));
        };
        const checks: string[] = [];
        for (let k = 0; k < 3; k++) {
            let root = aggregate(2);
            if (rnd(4) === 0) root = { k: "arr", of: root, n: 1 + rnd(3) };
            const [g, l, s] = [init(root, false), init(root, true), init(root, false)];
            both(`${type(root, `IT${k}`, false)}`.replace(/^/, "typedef "), `${type(root, `IT${k}`, true)}`.replace(/^/, "typedef "));
            both(`IT${k} ig${k} = ${g};`);
            checks.push(`  { IT${k} x = ${l}; static IT${k} y = ${s}; ${["ig" + k, "x", "y"].flatMap((x) => show(root, x)).join(" ")} }`);
        }
        both("void initializers(char v, int w) {", "void initializers(unsigned char v, short w) {");
        for (const c of checks) both(c);
        both("}");
    }
}

const mode = ["small", "registers", "macros", "formats"].find((x) => x === process.argv.at(-1));
const args = process.argv.slice(2, mode ? -1 : undefined);
const step = mode === "small" ? 3 : 1;
const count = +(args[0] ?? 200);
const seed = Math.ceil(+(args[1] ?? 1) / step) * step;
// The seeds are shared out between several processes: [jobs] [job].
const jobs = +(args[2] ?? 0) || Math.min(8, Math.max(1, Math.floor(availableParallelism() / 2)));
const job = args[3];
if (job === undefined && jobs > 1) {
    const all = Array.from({ length: jobs }, (_, k) => Bun.spawn(["bun", import.meta.path, String(count), String(seed), String(jobs), String(k), ...(mode ? [mode] : [])], { stdout: "pipe", stderr: "inherit" }));
    const texts = await Promise.all(all.map((p) => new Response(p.stdout).text()));
    const total = [0, 0, 0];
    for (const t of texts) {
        const lines = t.trimEnd().split("\n");
        const m = /^(\d+) programs compared, (\d+) differ, (\d+) too slow$/.exec(lines.pop()!);
        if (lines.length) console.log(lines.join("\n"));
        if (!m) console.log("a fuzzing process died"), total[1]++;
        else [1, 2, 3].forEach((n) => (total[n - 1] += +m[n]));
    }
    console.log(`${total[0]} programs compared, ${total[1]} differ, ${total[2]} too slow`);
    process.exit(total[1] ? 1 : 0);
}
const dir = mkdtempSync(join(tmpdir(), "rk86-cc-fuzz-"));
let bad = 0;
let ran = 0;
let slow = 0;
// What the program prints when compiled by this compiler; undefined if it does not end.
function print(source: string, n: number, header?: string): string | undefined {
    const files = fileReader();
    const reader: typeof files = { read: (name, from, system) => (header !== undefined && name === "part.h" ? { file: name, text: header } : files.read(name, from, system)) };
    try {
        const at = place(random(n ^ 0x5bd1e995), mode === "formats");
        const o = build(source, { ...at, reader });
        // a large program may not fit there
        return (o.warnings.some((w) => w.includes("the program and its variables end at")) ? exec(source, "", { stack: 0xf000, reader }) : run(o.code, o.start)).out;
    } catch (e) {
        if (String(e).includes("still running")) return;
        return `${(e as Error).stack?.split("\n").slice(0, 4).join("\n")}`;
    }
}
function compare(n: number, file: string, want: string, got: string) {
    ran++;
    if (got === want) return;
    bad++;
    const a = want.split(" ");
    const b = got.split(" ");
    const k = a.findIndex((x, i) => x !== b[i]);
    console.log(`seed ${n}: ${file} differs at value ${k}: want ${a[k]}, got ${got.length < 400 && !/^\d/.test(got) ? got : b[k]}`);
}
function registers(n: number) {
    const { plain, machine } = registerProgram(random(n));
    const base = join(dir, `r${n}`);
    writeFileSync(base + ".plain.c", plain);
    writeFileSync(base + ".rk.c", machine);
    const want = print(plain, n);
    if (want === undefined) return void slow++;
    // a lost loop counter shows as a program that does not end
    compare(n, base + ".rk.c", want, print(machine, n) ?? "still running");
}
async function one(n: number) {
    if (mode === "registers") return registers(n);
    const macros = mode === "macros" ? macroProgram(random(n)) : undefined;
    const formats = mode === "formats" ? formatProgram(random(n)) : undefined;
    const { rk, host } = formats ? { rk: formats, host: formats } : macros ? { rk: macros.source, host: macros.source } : generate(n, n % 2 === 1, n % 3 === 0);
    const base = join(dir, `p${n}`);
    if (macros) {
        mkdirSync(base + ".h");
        writeFileSync(join(base + ".h", "part.h"), macros.header);
    }
    writeFileSync(base + ".c", host);
    writeFileSync(base + ".rk.c", rk);
    const cc = Bun.spawn(["cc", "-O1", "-w", "-fwrapv", ...(macros ? ["-I", base + ".h"] : []), "-o", base, base + ".c"], { stderr: "pipe" });
    if ((await cc.exited) !== 0) {
        const why = await new Response(cc.stderr).text();
        // An expansion may bring in commas, or ## something it cannot join.
        if (macros && /macro .* (passed|requires) |does not give a valid|arguments provided to function-like|pasting formed/.test(why)) return;
        console.log(`seed ${n}: the host compiler refused it: ${why.split("\n")[0]}`);
        bad++;
        return;
    }
    const p = Bun.spawn(["perl", "-e", "alarm 5; exec @ARGV", base], { stdout: "pipe" });
    const want = await new Response(p.stdout).text();
    await p.exited;
    if (p.exitCode !== 0) return;
    const t = performance.now();
    const got = print(rk, n, macros?.header);
    if (got === undefined) return void slow++;
    const ms = performance.now() - t;
    if (ms > 8000) console.log(`seed ${n}: took ${Math.round(ms)} ms`);
    // , ## __VA_ARGS__ is not standard C: its space after the comma, and the
    // comma itself when the arguments expand to nothing, may differ.
    const same = (s: string) => (macros ? s.replace(/f\(0, /g, "f(0,").replaceAll("f(0,)", "f(0)") : s);
    compare(n, base + ".rk.c", same(formats ? want.replaceAll("\n", "\r\n") : want), same(got));
}
for (let n = +(job ?? 0); n < count; n += jobs) await one(seed + n * step);
console.log(`${ran} programs compared, ${bad} differ, ${slow} too slow`);
process.exit(bad ? 1 : 0);
