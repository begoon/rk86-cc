// Differential fuzzer: random programs go through this compiler and through
// the host's C compiler (with 16-bit arithmetic spelled out), and must print
// the same. Programs with odd seeds also use 32-bit integers.   bun test/fuzz.ts [count] [seed]
import { mkdtempSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { exec } from "./util.ts";

type W = "int" | "unsigned" | "long" | "unsigned long";
type T = "char" | "signed char" | W;
interface E { rk: string; host: string; t: W }
const isLong = (t: T) => t === "long" || t === "unsigned long";
interface V { name: string; t: T; ro?: boolean; host?: string }

function generate(seed: number, wide: boolean): { rk: string; host: string } {
    let state = (seed * 2654435761 + 12345) >>> 0;
    const rnd = (n: number) => {
        state ^= state << 13; state >>>= 0;
        state ^= state >>> 17;
        state ^= state << 5; state >>>= 0;
        return state % n;
    };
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
    for (let n = 0; n < 5; n++) {
        const t = pick(types);
        const v = rnd(120);
        globals.push({ name: `g${n}`, t });
        decl("", t, `g${n}${rnd(2) ? ` = ${v}` : ""};`);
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
    both("}");
    initializers();
    return { rk: "void initializers(char v, int w);\n" + rk, host: "void initializers(unsigned char v, short w);\n" + host };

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

const count = +(process.argv[2] ?? 200);
const seed = +(process.argv[3] ?? 1);
// The seeds are shared out between several processes: [jobs] [job].
const jobs = +(process.argv[4] ?? 0) || Math.min(8, Math.max(1, Math.floor(availableParallelism() / 2)));
const job = process.argv[5];
if (job === undefined && jobs > 1) {
    const all = Array.from({ length: jobs }, (_, k) => Bun.spawn(["bun", import.meta.path, String(count), String(seed), String(jobs), String(k)], { stdout: "pipe", stderr: "inherit" }));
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
async function one(n: number) {
    const { rk, host } = generate(n, n % 2 === 1);
    const base = join(dir, `p${n}`);
    writeFileSync(base + ".c", host);
    writeFileSync(base + ".rk.c", rk);
    const cc = Bun.spawn(["cc", "-O1", "-w", "-fwrapv", "-o", base, base + ".c"], { stderr: "pipe" });
    if ((await cc.exited) !== 0) {
        console.log(`seed ${n}: the host compiler refused it: ${(await new Response(cc.stderr).text()).split("\n")[0]}`);
        bad++;
        return;
    }
    const p = Bun.spawn(["perl", "-e", "alarm 5; exec @ARGV", base], { stdout: "pipe" });
    const want = await new Response(p.stdout).text();
    await p.exited;
    if (p.exitCode !== 0) return;
    let got = "";
    const t = performance.now();
    try {
        got = exec(rk, "", { stack: 0xf000 }).out;
    } catch (e) {
        if (String(e).includes("still running")) return void slow++;
        got = `${(e as Error).stack?.split("\n").slice(0, 4).join("\n")}`;
    }
    const ms = performance.now() - t;
    if (ms > 8000) console.log(`seed ${n}: took ${Math.round(ms)} ms`);
    ran++;
    if (got !== want) {
        bad++;
        const a = want.split(" ");
        const b = got.split(" ");
        const k = a.findIndex((x, i) => x !== b[i]);
        console.log(`seed ${n}: ${base}.rk.c differs at value ${k}: want ${a[k]}, got ${got.length < 400 && !/^\d/.test(got) ? got : b[k]}`);
    }
}
for (let n = seed + +(job ?? 0); n < seed + count; n += jobs) await one(n);
console.log(`${ran} programs compared, ${bad} differ, ${slow} too slow`);
process.exit(bad ? 1 : 0);
