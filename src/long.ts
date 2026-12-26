// 32-bit integers. The code generator knows bytes and words only, so this pass
// rewrites every long before the rest of the lowering sees it:
//   - a long lives in memory, and the operations work in place through helpers
//     that take addresses ("lop": *l op= r);
//   - loads, stores, tests and shifts by 16 and more become word operations;
//   - a long argument is two word arguments, a long result is DE:HL;
//   - a local whose address no helper needs is split into two word variables,
//     which can then live in registers like any other.
import {
    INT, U8, UINT, VOID, I8, binary, children, cmp, conv, hasEffects, isLong, isSigned, lnot, mapChildren, mapStmt, num, range, sizeOf, walkExpr, walkStmt,
    type BinOp, type CType, type CmpOp, type Expr, type FuncDef, type FuncType, type Stmt, type Sym,
} from "./ast.ts";
import type { Unit } from "./parser.ts";

type Kind<K extends Expr["k"]> = Extract<Expr, { k: K }>;
type Lvalue = Kind<"sym"> | Kind<"deref">;
interface Place {
    pre: Expr[]; // to be evaluated first
    at: Lvalue;
}

const isWide = (e: Expr): boolean => isLong(e.t) || children(e).some(isWide);
const isLvalue = (e: Expr): e is Lvalue => e.k === "sym" || e.k === "deref";
const isNum = (e: Expr): e is Kind<"num"> => e.k === "num";
const nothing: Expr = { k: "cast", t: VOID, e: num(0) };
const seq = (list: Expr[]): Expr => (list.length ? list.reduceRight((r, l) => ({ k: "comma", l, r, t: r.t })) : nothing);
const after = (pre: Expr[], e: Expr): Expr => seq([...pre, e]);
const set = (l: Expr, r: Expr): Expr => ({ k: "assign", t: l.t, l, r: conv(r, l.t) });
const isWord = (e: Expr) => range(e)[0] >= 0 && range(e)[1] <= 65535;
const isInt = (e: Expr) => range(e)[0] >= -32768 && range(e)[1] <= 32767;

// One of the words of a long.
function part(at: Lvalue, d: number, base: CType = UINT): Expr {
    const t = (at.t.vol ? { ...base, vol: true } : base) as CType;
    return at.k === "sym" ? { k: "sym", s: at.s, off: at.off + d, t } : { k: "deref", p: binary("+", conv(at.p, UINT), num(d), UINT), t };
}
const lo = (at: Lvalue) => part(at, 0);
const hi = (at: Lvalue, base?: CType) => part(at, 2, base);
const address = (at: Lvalue): Expr => (at.k === "sym" ? { k: "addr", s: at.s, off: at.off, t: UINT } : conv(at.p, UINT));

function same(a: Expr, b: Expr): boolean {
    if (a.k === "cast" && sizeOf(a.t) === 2 && sizeOf(a.e.t) === 2) return same(a.e, b);
    if (b.k === "cast" && sizeOf(b.t) === 2 && sizeOf(b.e.t) === 2) return same(a, b.e);
    if (a.k === "num" && b.k === "num") return a.v === b.v;
    if ((a.k === "sym" && b.k === "sym") || (a.k === "addr" && b.k === "addr")) return a.s === b.s && a.off === b.off;
    if (a.k === "deref" && b.k === "deref") return same(a.p, b.p);
    return a.k === "bin" && b.k === "bin" && a.op === b.op && same(a.l, b.l) && same(a.r, b.r);
}

// How a function with longs in its type is really called.
function plainType(ft: FuncType): FuncType {
    if (!isLong(ft.ret) && !ft.params.some((p) => isLong(p.t))) return ft;
    return {
        ...ft,
        params: ft.params.flatMap((p) => (isLong(p.t) ? [{ t: UINT }, { t: UINT }] : [p])),
        ...(isLong(ft.ret) ? { ret: UINT, wide: true } : {}),
    };
}

const constants = new WeakMap<Unit, Map<number, Sym>>();
// Where __ludivr and __lsdivr leave the remainder.
const remainder: Sym = { name: "", asm: "__ld", kind: "var", t: { k: "int", size: 4, signed: false }, defined: true };

class Longs {
    private pool = new Map<string, Sym[]>();
    private used = new Map<string, number>();
    private own = new Set<Sym>();
    private taken = new Set<Sym>();
    private labels = 0;

    constructor(def: FuncDef, private unit: Unit, private newTemp: (t: CType) => Sym) {
        const f = (e: Expr) => void (e.k === "addr" && this.taken.add(e.s));
        walkStmt(def.body, f);
    }

    // ------------------------------------------------------------ places

    private temp(t: CType): Kind<"sym"> {
        const key = isLong(t) ? "long" : String(sizeOf(t));
        const list = this.pool.get(key) ?? [];
        this.pool.set(key, list);
        const n = this.used.get(key) ?? 0;
        this.used.set(key, n + 1);
        if (!list[n]) this.own.add((list[n] = this.newTemp(t)));
        return { k: "sym", s: list[n], off: 0, t };
    }
    private constant(v: number, t: CType): Lvalue {
        let all = constants.get(this.unit);
        if (!all) constants.set(this.unit, (all = new Map()));
        const key = v >>> 0;
        let s = all.get(key);
        if (!s) {
            s = { name: "", asm: this.unit.asmName(`long_${key.toString(16)}`), kind: "var", t, defined: true, init: [0, 16].map((n) => ({ off: n / 8, size: 2, n: (key >>> n) & 0xffff })) };
            all.set(key, s);
            this.unit.globals.push(s);
            this.own.add(s);
        }
        this.own.add(s);
        return { k: "sym", s, off: 0, t };
    }

    // An lvalue that can be used several times.
    private stable(l: Lvalue): Place {
        if (l.k === "sym") return { pre: [], at: l };
        const p = this.value(l.p);
        const simple = (e: Expr): boolean =>
            e.k === "addr" || (e.k === "sym" && !hasEffects(e)) || (e.k === "cast" && sizeOf(e.t) === 2 && sizeOf(e.e.t) === 2 && simple(e.e)) || (e.k === "bin" && e.op === "+" && e.r.k === "num" && simple(e.l));
        if (simple(p)) return { pre: [], at: { ...l, p } };
        const v = this.temp(UINT);
        return { pre: [set(v, p)], at: { ...l, p: { ...v } } };
    }
    private mayAlias(a: Lvalue, b: Lvalue): boolean {
        for (const x of [a, b]) if (x.k === "sym" && this.own.has(x.s)) return a.k === "sym" && b.k === "sym" && a.s === b.s;
        if (a.k === "sym" && b.k === "sym") return a.s === b.s && Math.abs(a.off - b.off) < 4;
        const s = a.k === "sym" ? a.s : b.k === "sym" ? b.s : undefined;
        return !(s?.local && !this.taken.has(s));
    }

    // Where the value of e is. "safe" means that nothing with side effects is
    // evaluated between e and the use of the place; "whole" that such a thing
    // may even come between the uses of its two words.
    private place(e: Expr, safe: boolean, whole = false): Place {
        if (e.k === "num") return { pre: [], at: this.constant(e.v, e.t) };
        if (e.k === "comma") {
            const r = this.place(e.r, safe, whole);
            return { pre: [...this.effects(e.l), ...r.pre], at: r.at };
        }
        if (e.k === "cast" && isLong(e.e.t)) return this.place(e.e, safe, whole);
        if (isLvalue(e) && (safe || !whole)) return this.stable(e);
        if (safe && (e.k === "assign" || e.k === "rmw" || (e.k === "inc" && !e.post))) return this.store(e);
        const at = this.temp(e.t);
        return { pre: this.into(at, e), at };
    }

    // ------------------------------------------------------------ operations

    private lop(op: string, at: Lvalue, r?: Expr): Expr {
        return { k: "lop", op, l: address(at), r, t: VOID };
    }
    private copy(to: Lvalue, from: Lvalue): Expr[] {
        return same(to, from) ? [] : [set(lo(to), lo(from)), set(hi(to), hi(from))];
    }
    // Runs an assignment and returns the place assigned to.
    private store(e: Kind<"assign"> | Kind<"rmw"> | Kind<"inc">): Place {
        const { pre, at } = this.stable(e.l as Lvalue);
        const r: Expr = e.k === "assign" ? e.r : e.k === "inc" ? binary("+", at, num(e.d, e.t), e.t) : binary(e.op, at, e.r, e.ct);
        return { pre: [...pre, ...this.into(at, r)], at };
    }

    // Code that stores the long e in dst. Side effects in e come before dst is
    // written, so e may use the old value of dst.
    private into(dst: Lvalue, e: Expr): Expr[] {
        switch (e.k) {
            case "num": return [set(lo(dst), num(e.v & 0xffff, UINT)), set(hi(dst), num(e.v >>> 16, UINT))];
            case "sym": case "deref": {
                if (same(e, dst)) return [];
                const { pre, at } = this.stable(e);
                return [...pre, ...this.copy(dst, at)];
            }
            case "cast": {
                if (isLong(e.e.t)) return this.into(dst, e.e);
                const v = conv(this.value(e.e), UINT);
                if (range(e.e)[0] >= 0) return [set(lo(dst), v), set(hi(dst), num(0, UINT))];
                const from = dst.t.vol ? this.temp(UINT) : (lo(dst) as Lvalue);
                return [set(from, v), ...(dst.t.vol ? [set(lo(dst), from)] : []), set(hi(dst), { k: "sign", e: { ...from, t: INT }, t: UINT })];
            }
            case "assign": case "rmw": {
                const { pre, at } = this.store(e);
                return [...pre, ...this.copy(dst, at)];
            }
            case "inc": {
                if (!e.post) {
                    const { pre, at } = this.store(e);
                    return [...pre, ...this.copy(dst, at)];
                }
                const { pre, at } = this.stable(e.l as Lvalue);
                return [...pre, ...this.copy(dst, at), ...this.store({ ...e, l: at, post: false }).pre];
            }
            case "call": return this.fetch(dst, this.call(e));
            case "comma": return [...this.effects(e.l), ...this.into(dst, e.r)];
            case "sel": return [{ k: "sel", c: this.cond(e.c), a: seq(this.into(dst, e.a)), b: seq(this.into(dst, e.b)), t: VOID }];
            case "neg": case "not": return [...this.into(dst, e.e), this.lop(e.k, dst)];
            case "bin": return e.op === "<<" || e.op === ">>" ? this.shift(dst, e) : this.arith(dst, e);
        }
        throw new Error(`internal error: long ${e.k}`);
    }
    // Stores the DE:HL result of code, which may be a comma expression.
    private fetch(dst: Lvalue, code: Expr): Expr[] {
        if (code.k === "comma") return [code.l, ...this.fetch(dst, code.r)];
        if (dst.k === "sym") return [{ k: "lcall", e: code, lo: lo(dst), hi: hi(dst), t: VOID }];
        const t = this.temp(dst.t);
        return [{ k: "lcall", e: code, lo: lo(t), hi: hi(t), t: VOID }, ...this.copy(dst, t)];
    }

    // The word or byte x as an operand used after dst has been written.
    private operand(x: Expr, dst: Lvalue, t: CType): { pre: Expr[]; v: Expr } {
        x = conv(this.value(x), t);
        let ok = !hasEffects(x);
        walkExpr(x, (e) => {
            // a comparison of longs reads them through their addresses
            if (e.k === "deref" || e.k === "lcmp" || (e.k === "sym" && (e.s === (dst.k === "sym" ? dst.s : undefined) || (dst.k === "deref" && (!e.s.local || this.taken.has(e.s) || sizeOf(e.s.t) > 2))))) ok = false;
        });
        if (ok) return { pre: [], v: x };
        const v = this.temp(t);
        return { pre: [set(v, x)], v: { ...v } };
    }

    private shift(dst: Lvalue, e: Kind<"bin">): Expr[] {
        const { op, l, r } = e;
        const signed = isSigned(e.t);
        const name = op === ">>" && !signed ? "u>>" : op;
        if (r.k !== "num") {
            const n = this.operand(r, dst, U8);
            return [...n.pre, ...this.into(dst, l), this.lop(name, dst, n.v)];
        }
        let k = r.v & 255;
        if (k > 31) {
            if (op === "<<" || !signed) return [...this.effects(l), ...this.into(dst, num(0, e.t))];
            k = 31;
        }
        if (k < 16) return [...this.into(dst, l), ...(k ? [this.lop(name, dst, num(k, U8))] : [])];
        const { pre, at } = this.place(l, true);
        if (op === "<<") return [...pre, set(hi(dst), binary("<<", lo(at), num(k - 16), UINT)), set(lo(dst), num(0, UINT))];
        if (!signed) return [...pre, set(lo(dst), binary(">>", hi(at), num(k - 16), UINT)), set(hi(dst), num(0, UINT))];
        // the sign is that of the high word, which dst may be about to lose
        return [...pre, set(lo(dst), binary(">>", hi(at, INT), num(k - 16), INT)), set(hi(dst), { k: "sign", e: hi(at, INT), t: UINT })];
    }

    private arith(dst: Lvalue, e: Kind<"bin">): Expr[] {
        const { op, t } = e;
        let { l, r } = e;
        const signed = isSigned(t);
        if (op === "*" && ((isWord(l) && isWord(r)) || (isInt(l) && isInt(r)))) {
            const u = isWord(l) && isWord(r);
            const w = u ? UINT : INT;
            return this.fetch(dst, { k: "mulw", l: this.value(conv(l, w)), r: this.value(conv(r, w)), signed: !u, t: UINT });
        }
        // Start with the operand that needs work.
        const plain = (x: Expr) => isLvalue(x) || isWord(x);
        if ("+*&|^".includes(op) && r.k !== "num" && plain(l) && !plain(r) && !hasEffects(l) && !same(l, dst)) [l, r] = [r, l];
        if ("&|^".includes(op) && isNum(r)) {
            const k = r.v;
            const word = (x: Expr, k: number): Expr[] => {
                if (k === (op === "&" ? 0xffff : 0)) return [];
                return [set(x, op === "&" && k === 0 ? num(0, UINT) : binary(op, x, num(k, UINT), UINT))];
            };
            return [...this.into(dst, l), ...word(lo(dst), k & 0xffff), ...word(hi(dst), k >>> 16)];
        }
        if ("+-".includes(op) && isNum(r)) {
            // Signs do not matter here: add or subtract the smaller number.
            const v = (op === "+" ? r.v : -r.v) | 0;
            if (Math.abs(v) <= 0xffff) {
                const first = this.into(dst, l);
                if (Math.abs(v) === 1) return [...first, this.lop(v > 0 ? "++" : "--", dst)];
                return v ? [...first, this.lop(v > 0 ? "+w" : "-w", dst, num(Math.abs(v), UINT))] : first;
            }
        } else if ("+-&|^".includes(op) && isWord(r)) {
            const x = this.operand(conv(r, UINT), dst, UINT);
            const first = [...x.pre, ...this.into(dst, l)];
            if (op === "+" || op === "-") return [...first, this.lop(op + "w", dst, x.v)];
            return [...first, set(lo(dst), binary(op, lo(dst), x.v, UINT)), ...(op === "&" ? [set(hi(dst), num(0, UINT))] : [])];
        }
        if (op === "*" && isNum(r)) {
            // Few enough additions beat the multiplication routine.
            const k = r.v >>> 0;
            if (k === 0) return [...this.effects(l), ...this.into(dst, r)];
            const bits = k.toString(2).slice(1);
            const ones = bits.split("1").length - 1;
            if (bits.length + ones <= 5) {
                const v = this.temp(dst.t);
                const code = [...this.into(dst, l), ...this.copy(v, dst)];
                for (const b of bits) {
                    code.push(this.lop("+", dst, address(dst)));
                    if (b === "1") code.push(this.lop("+", dst, address(v)));
                }
                return code;
            }
        }
        const x = this.place(r, !hasEffects(l));
        const name = "/%".includes(op) && !signed ? "u" + op : op;
        if (same(l, dst) || !this.mayAlias(x.at, dst)) return [...x.pre, ...this.into(dst, l), this.lop(name, dst, address(x.at))];
        const tmp = this.temp(dst.t);
        return [...x.pre, ...this.into(tmp, l), this.lop(name, tmp, address(x.at)), ...this.copy(dst, tmp)];
    }

    // ------------------------------------------------------------ uses

    private compare(op: CmpOp, l: Expr, r: Expr): Expr {
        const signed = isSigned(l.t);
        if (r.k === "num") {
            const high = r.v >>> 16;
            const low = r.v & 0xffff;
            if (op === "==" || op === "!=") {
                if (r.v === 0) {
                    // flags & MASK looks only at the words the mask touches
                    const mask = l.k === "bin" && l.op === "&" && l.r.k === "num" ? l.r.v >>> 0 : 0xffffffff;
                    if (mask === 0) return after(this.effects(l), num(op === "==" ? 1 : 0));
                    const { pre, at } = this.place(mask === 0xffffffff ? l : (l as Kind<"bin">).l, true);
                    const parts = [mask & 0xffff ? binary("&", lo(at), num(mask & 0xffff, UINT), UINT) : undefined, mask >>> 16 ? binary("&", hi(at), num(mask >>> 16, UINT), UINT) : undefined];
                    const [a, b] = parts.filter((x) => x !== undefined);
                    return after(pre, cmp(op, b ? { k: "bin", op: "|", l: a, r: b, t: UINT } : a, num(0, UINT)));
                }
                const { pre, at } = this.place(l, true);
                return after(pre, { k: op === "==" ? "land" : "lor", l: cmp(op, lo(at), num(low, UINT)), r: cmp(op, hi(at), num(high, UINT)), t: INT });
            }
            if (low === 0 && (op === "<" || op === ">=")) {
                const w = signed ? INT : UINT;
                const { pre, at } = this.place(l, true);
                return after(pre, cmp(op, hi(at, w), num(high, w)));
            }
        }
        if (op === ">" || op === "<=") return this.compare(op === ">" ? "<" : ">=", r, l);
        const x = this.place(l, !hasEffects(r));
        const y = this.place(r, true);
        return after([...x.pre, ...y.pre], { k: "cmp", op, l: conv({ k: "lcmp", l: address(x.at), r: address(y.at), signed, t: I8 }, INT), r: num(0), t: INT });
    }

    private call(e: Kind<"call">): Expr {
        const pre: Expr[] = [];
        const args = e.args.flatMap((a, n) => {
            if (!isLong(a.t)) return [this.value(a)];
            const others = e.args.some((x, k) => k !== n && hasEffects(x)) || !!(e.p && hasEffects(e.p));
            const v = this.place(a, !others, true);
            pre.push(...v.pre);
            return [lo(v.at), hi(v.at)];
        });
        const ft = plainType(e.ft);
        return after(pre, { ...e, ft, p: e.p && this.value(e.p), args, t: ft.ret });
    }

    // e as a condition.
    private cond(e: Expr): Expr {
        if (!isWide(e)) return e;
        if (isLong(e.t)) return this.compare("!=", e, num(0, e.t));
        return this.value(e);
    }

    // The low bits of a long as a value of the type t.
    private low(e: Expr, t: CType): Expr {
        if (e.k === "sym") return conv(lo(e), t);
        if (e.k === "deref") return conv({ ...e, p: this.value(e.p), t: (e.t.vol ? { ...UINT, vol: true } : UINT) as CType }, t);
        if (e.k === "cast") return isLong(e.e.t) ? this.low(e.e, t) : conv(this.value(e.e), t);
        if (e.k === "call") {
            const c = this.call(e);
            return conv(c, t);
        }
        if (e.k === "comma") return after(this.effects(e.l), this.low(e.r, t));
        if (e.k === "bin" && e.op === ">>" && e.r.k === "num" && e.r.v >= 8 && e.r.v < 32) {
            const k = e.r.v;
            const { pre, at } = this.place(e.l, true);
            if (k >= 16) {
                const w = isSigned(e.t) ? INT : UINT;
                return after(pre, conv(binary(">>", hi(at, w), num(k - 16), w), t));
            }
            if (k === 8) return after(pre, conv(part(at, 1), t));
        }
        const { pre, at } = this.place(e, true);
        return after(pre, conv(lo(at), t));
    }

    // e, which is not a long itself, without longs inside.
    value(e: Expr): Expr {
        if (!isWide(e)) return e;
        const v = (x: Expr) => this.value(x);
        switch (e.k) {
            case "cast":
                if (e.t.k === "void") return seq([...this.effects(e.e), nothing]);
                return isLong(e.e.t) ? this.low(e.e, e.t) : { ...e, e: v(e.e) };
            case "cmp": return isLong(e.l.t) ? this.compare(e.op, e.l, e.r) : { ...e, l: v(e.l), r: v(e.r) };
            case "lnot": return lnot(this.cond(e.e));
            case "land": case "lor": return { ...e, l: this.cond(e.l), r: this.cond(e.r) };
            case "sel": {
                const c = this.cond(e.c);
                return e.t.k === "void" ? { ...e, c, a: seq(this.effects(e.a)), b: seq(this.effects(e.b)) } : { ...e, c, a: v(e.a), b: v(e.b) };
            }
            case "comma": return after(this.effects(e.l), e.t.k === "void" ? seq(this.effects(e.r)) : v(e.r));
            case "call": return this.call(e);
            case "rmw": {
                if (!isLong(e.ct)) break;
                // a short variable with a long operand
                const { pre, at } = this.stable(e.l as Lvalue);
                return after(pre, set(at, v(conv(binary(e.op, conv(at, e.ct), e.r, e.ct), e.l.t))));
            }
        }
        return mapChildren(e, v);
    }

    // q = l / r and m = l % r on longs: one division, see joinDivisions.
    private divmod(e: Kind<"divmod">): Expr[] {
        const q = e.q as Kind<"sym">;
        const code = this.arith(q, { k: "bin", op: "/", l: e.l, r: e.r, t: q.t });
        const n = code.findIndex((x) => x.k === "lop" && (x.op === "/" || x.op === "u/"));
        if (n < 0) throw new Error("internal error: long divmod");
        const div = code[n] as Kind<"lop">;
        code[n] = { ...div, op: div.op + "r" };
        return [...code, ...this.into(e.m as Kind<"sym">, { k: "sym", s: remainder, off: 0, t: e.m.t })];
    }

    // e for its side effects only.
    effects(e: Expr): Expr[] {
        if (!isWide(e)) return [e];
        if (e.k === "divmod") return this.divmod(e);
        if (!isLong(e.t)) return [this.value(e)];
        switch (e.k) {
            case "assign": case "rmw": case "inc": return this.store(e as Kind<"assign">).pre;
            case "call": return [this.call(e)];
            case "comma": return [...this.effects(e.l), ...this.effects(e.r)];
            case "sel": return [{ k: "sel", c: this.cond(e.c), a: seq(this.effects(e.a)), b: seq(this.effects(e.b)), t: VOID }];
            case "sym": case "deref": if (e.t.vol) return this.into(this.temp(e.t), e);
        }
        return hasEffects(e) ? this.place(e, true).pre : [];
    }

    // ------------------------------------------------------------ statements

    stmt(s: Stmt): Stmt {
        this.used.clear();
        const m = (x: Stmt) => this.stmt(x);
        const c = (x: Expr) => {
            this.used.clear();
            return this.cond(x);
        };
        const run = (x: Expr) => {
            this.used.clear();
            return isWide(x) ? seq(this.effects(x)) : x;
        };
        switch (s.k) {
            case "expr": return isWide(s.e) ? { k: "block", list: this.effects(s.e).map((e) => ({ k: "expr", e })) } : s;
            case "if": return { ...s, c: c(s.c), a: m(s.a), b: s.b && m(s.b) };
            case "while": case "do": return { ...s, c: c(s.c), body: m(s.body) };
            case "for": return { ...s, init: s.init && m(s.init), c: s.c && c(s.c), step: s.step && run(s.step), body: m(s.body) };
            case "block": return { ...s, list: s.list.map(m) };
            case "return": {
                if (!s.e || !isWide(s.e)) return s;
                if (!isLong(s.e.t)) return { ...s, e: this.value(s.e) };
                const { pre, at } = this.place(s.e, true);
                return { k: "block", list: [...pre.map((e): Stmt => ({ k: "expr", e })), { k: "return", e: { k: "pair", l: lo(at), r: hi(at), t: UINT } }] };
            }
            case "switch": return this.switch(s);
            default: return s;
        }
    }

    private switch(s: Extract<Stmt, { k: "switch" }>): Stmt {
        if (!isLong(s.e.t)) {
            const e = this.value(s.e);
            return { ...s, e, body: this.stmt(s.body) };
        }
        const { pre, at } = this.place(s.e, true);
        const list: Stmt[] = pre.map((e) => ({ k: "expr", e }));
        const highs = [...new Set(s.cases.map((x) => x.v >>> 16))];
        const end = `long_${++this.labels}`;
        const other: Stmt = { k: "goto", name: s.def ?? end };
        const cases = s.cases.map((x) => ({ ...x, v: x.v & 0xffff }));
        if (highs.length === 1) {
            list.push({ k: "if", c: cmp("!=", hi(at), num(highs[0], UINT)), a: other });
            const e = lo(at);
            list.push({ ...s, e, cases, body: this.stmt(s.body) });
        } else {
            for (const h of highs) {
                const tests = s.cases.filter((x) => x.v >>> 16 === h).map((x): Stmt => ({ k: "if", c: cmp("==", lo(at), num(x.v & 0xffff, UINT)), a: { k: "goto", name: x.label } }));
                list.push({ k: "if", c: cmp("==", hi(at), num(h, UINT)), a: { k: "block", list: [...tests, other] } });
            }
            list.push({ ...s, e: num(0), cases: [], body: this.stmt(s.body) });
        }
        if (!s.def) list.push({ k: "label", name: end });
        return { k: "block", list };
    }
}

export function lowerLongs(def: FuncDef, unit: Unit, newTemp: (t: CType) => Sym) {
    const ft = def.sym.t as FuncType;
    const plain = plainType(ft);
    let found = plain !== ft || def.locals.some((s) => isLong(s.t));
    let asm = false;
    walkStmt(def.body, (e) => void (found ||= isLong(e.t) || (e.k === "rmw" && isLong(e.ct))), (s) => void (asm ||= s.k === "asm"));
    if (!found) return;
    def.body = new Longs(def, unit, newTemp).stmt(def.body);
    def.sym.t = plain;

    // Which locals are only used word by word?
    const whole = new Set<Sym>();
    walkStmt(def.body, (e) => {
        if (e.k === "addr" || (e.k === "sym" && ((e.off !== 0 && e.off !== 2) || isLong(e.t)))) whole.add(e.s);
    });
    const halves = new Map<Sym, [Sym, Sym]>();
    const prologue: Stmt[] = [];
    const half = (s: Sym, end: string): Sym => ({ ...s, asm: unit.asmName(`${s.asm}_${end}`), t: s.t.vol ? { ...UINT, vol: true } : UINT });
    const locals: Sym[] = [];
    for (const s of def.locals) {
        const split = isLong(s.t) && !whole.has(s) && !asm;
        if (!isLong(s.t)) {
            locals.push(s);
            continue;
        }
        if (split || s.param) {
            const pair: [Sym, Sym] = [half(s, "lo"), half(s, "hi")];
            locals.push(...pair);
            if (split) halves.set(s, pair);
            if (s.param) def.params = def.params.flatMap((p) => (p === s ? pair : [p]));
            if (!split) {
                s.param = false;
                pair.forEach((p, n) => prologue.push({ k: "expr", e: set({ k: "sym", s, off: n * 2, t: UINT }, { k: "sym", s: p, off: 0, t: UINT }) }));
            }
        }
        if (!split) {
            s.escaped = true;
            locals.push(s);
        }
    }
    def.locals = locals;
    const replace = (e: Expr): Expr => {
        const pair = e.k === "sym" ? halves.get(e.s) : undefined;
        return pair ? ({ ...e, s: pair[(e as Kind<"sym">).off / 2], off: 0 } as Expr) : e;
    };
    def.body = mapStmt(def.body, replace);
    if (prologue.length) def.body = { k: "block", list: [...prologue, def.body] };
}
export type { BinOp };
