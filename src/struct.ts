// Structs by value. The code generator copies structs only as blocks between
// addresses ("copy"), so this pass rewrites them before long.ts:
//   - a struct of one or two bytes travels as a byte or a word, in registers
//     like any other, and the callee stores it in its own variable on entry;
//   - a larger struct argument travels as its address, and the callee copies
//     it into its own variable on entry, unless it only reads it and nothing
//     it does can change the original;
//   - a larger struct result is written through a hidden pointer, the first
//     argument;
//   - assignments become block copies, through a temporary only where the
//     destination might be seen by the code that computes the value.
import { U8, UINT, VOID, binary, children, conv, hasEffects, mapChildren, mapStmt, num, ptr, sizeOf, walkExpr, walkStmt, type CType, type Expr, type FuncDef, type FuncType, type Stmt, type Sym } from "./ast.ts";
import type { Unit } from "./parser.ts";

type Kind<K extends Expr["k"]> = Extract<Expr, { k: K }>;
type Lvalue = Kind<"sym"> | Kind<"deref">;
interface Place {
    pre: Expr[]; // to be evaluated first
    at: Lvalue;
}

const isStruct = (t: CType) => t.k === "struct";
// A struct that fits a register: passed and returned as its bytes.
const small = (t: CType) => isStruct(t) && sizeOf(t) <= 2;
const bitsOf = (t: CType): CType => {
    const w = sizeOf(t) === 1 ? U8 : UINT;
    return t.vol ? { ...w, vol: true } : w;
};
const hasStruct = (e: Expr): boolean => isStruct(e.t) || (e.k === "call" && isStruct(e.ft.ret)) || children(e).some(hasStruct);
const nothing: Expr = { k: "cast", t: VOID, e: num(0) };
const seq = (list: Expr[]): Expr => (list.length ? list.reduceRight((r, l) => ({ k: "comma", l, r, t: r.t })) : nothing);
const after = (pre: Expr[], e: Expr): Expr => seq([...pre, e]);
const mentions = (e: Expr, s: Sym) => {
    let hit = false;
    walkExpr(e, (x) => void ((x.k === "sym" || x.k === "addr") && x.s === s && (hit = true)));
    return hit;
};

// How a function with structs in its type is really called.
export function byAddress(ft: FuncType): FuncType {
    if (!isStruct(ft.ret) && !ft.params.some((p) => isStruct(p.t))) return ft;
    const hidden = isStruct(ft.ret) && !small(ft.ret);
    const params = ft.params.map((p) => (!isStruct(p.t) ? p : { ...p, t: small(p.t) ? bitsOf(p.t) : ptr(p.t) }));
    if (!isStruct(ft.ret)) return { ...ft, params };
    if (!hidden) return { ...ft, params, ret: bitsOf(ft.ret), returns: undefined };
    return { ...ft, params: [{ t: ptr(ft.ret) }, ...params], ret: VOID, returns: undefined };
}

// The hidden result pointers: writing through one changes only a place
// that its caller chose for the result.
const results = new WeakSet<Sym>();

// Changes a function nothing but its own variables and the result?
const harmlessCache = new WeakMap<Sym, boolean>();
function harmless(f: Sym): boolean {
    const known = harmlessCache.get(f);
    if (known !== undefined) return known;
    const ft = f.t as FuncType;
    if (f.at !== undefined) return ft.clobbers !== undefined; // a monitor routine
    if (!f.def || f.naked) return false;
    harmlessCache.set(f, false); // recursion: assume the worst
    const v = onlyOwn(f.def);
    harmlessCache.set(f, v);
    return v;
}
// Do the writes in def go only to its own variables, the result, or
// through harmless calls?
function onlyOwn(def: FuncDef, also?: (e: Expr) => boolean): boolean {
    let ok = true;
    const own = (l: Expr) => l.k === "sym" && !!l.s.local;
    // an address: of a variable of its own, or the result pointer
    const ownAt = (a: Expr): boolean => (a.k === "cast" ? ownAt(a.e) : (a.k === "addr" && !!a.s.local) || (a.k === "sym" && results.has(a.s)));
    walkStmt(
        def.body,
        (e) => {
            if (!ok) return;
            switch (e.k) {
                case "assign": case "inc": case "rmw":
                    if (!own(e.l)) ok = false;
                    break;
                case "copy": case "lop":
                    if (!ownAt(e.l)) ok = false;
                    break;
                case "lcall":
                    if (!own(e.lo) || !own(e.hi)) ok = false;
                    break;
                case "divmod":
                    if (!own(e.q) || !own(e.m)) ok = false;
                    break;
                case "call":
                    if (!e.f || !harmless(e.f) || (e.out && !ownAt(e.args[0]))) ok = false;
                    break;
            }
            if (ok && also && !also(e)) ok = false;
        },
        (s) => void (s.k === "asm" && (ok = false)),
    );
    return ok;
}

// What a function returning a large struct returns, taken from its body before
// it is rewritten: nothing but its own variables and results of calls?
interface Returns {
    own: boolean;
    calls: (Sym | undefined)[];
}
const returnsCache = new WeakMap<FuncDef, Returns>();
function returnsOf(def: FuncDef): Returns {
    const known = returnsCache.get(def);
    if (known) return known;
    const found: Returns = { own: true, calls: [] };
    const visit = (e: Expr): void => {
        switch (e.k) {
            case "sym": if (!e.s.local || e.s.param) found.own = false; return;
            case "call": found.calls.push(e.f); return;
            case "comma": return visit(e.r);
            case "sel": visit(e.a); return visit(e.b);
            default: found.own = false;
        }
    };
    walkStmt(def.body, () => {}, (s) => void (s.k === "return" && s.e && visit(s.e)));
    returnsCache.set(def, found);
    return found;
}
// A compiled function writes its result last, in one copy, so the result may
// go straight to a variable that the function reads or changes. Not so for a
// __naked one, or one called through a pointer. The copy goes wrong only when
// the two places overlap in part, as members of a union may: a "whole"
// variable cannot, and neither can anything when f returns its own variables.
function writesLast(f: Sym | undefined, whole: boolean, seen = new Set<Sym>()): boolean {
    if (!f?.def || f.naked) return false;
    if (seen.has(f)) return true;
    seen.add(f);
    const { own, calls } = returnsOf(f.def);
    return (own || whole) && calls.every((x) => writesLast(x, whole, seen));
}

class Structs {
    written = new Set<Sym>(); // variables that struct stores change
    private taken = new Set<Sym>();
    private pool = new Map<unknown, Sym[]>();
    private used = new Map<unknown, number>();

    constructor(def: FuncDef, private ret: Sym | undefined, private newTemp: (t: CType) => Sym) {
        walkStmt(def.body, (e) => void (e.k === "addr" && this.taken.add(e.s)));
    }

    private temp(t: CType): Kind<"sym"> {
        const key = t.k === "struct" ? t.tag : sizeOf(t);
        const list = this.pool.get(key) ?? [];
        this.pool.set(key, list);
        const n = this.used.get(key) ?? 0;
        this.used.set(key, n + 1);
        list[n] ??= this.newTemp(t);
        return { k: "sym", s: list[n], off: 0, t };
    }

    // ------------------------------------------------------------ places

    // An lvalue that can be used several times.
    private stable(l: Lvalue): Place {
        if (l.k === "sym") return { pre: [], at: l };
        const p = this.value(l.p);
        const simple = (e: Expr): boolean =>
            e.k === "addr" || (e.k === "sym" && !hasEffects(e)) || (e.k === "cast" && sizeOf(e.t) === 2 && sizeOf(e.e.t) === 2 && simple(e.e)) || (e.k === "bin" && e.op === "+" && e.r.k === "num" && simple(e.l));
        if (simple(p)) return { pre: [], at: { ...l, p } };
        const v = this.temp(UINT);
        return { pre: [{ k: "assign", t: UINT, l: v, r: conv(p, UINT) }], at: { ...l, p: { ...v } } };
    }
    private address(at: Lvalue): Expr {
        return at.k === "sym" ? { k: "addr", s: at.s, off: at.off, t: ptr(at.t) } : at.p;
    }
    private copy(to: Lvalue, from: Expr): Expr[] {
        const l = this.address(to);
        if (from.k === "addr" && l.k === "addr" && from.s === l.s && from.off === l.off) return [];
        return [{ k: "copy", t: VOID, l, r: from, n: sizeOf(to.t) }];
    }

    // Can a call write its result straight into dst?
    private direct(dst: Lvalue, call: Kind<"call">): boolean {
        if (dst.k === "deref") {
            const p = dst.p.k === "cast" ? dst.p.e : dst.p;
            if (p.k === "sym" && p.s === this.ret) return true; // writesLast looks through these
            return !dst.t.vol && writesLast(call.f, false);
        }
        if (!dst.t.vol && !dst.s.t.vol && writesLast(call.f, dst.off === 0 && sizeOf(dst.t) === sizeOf(dst.s.t))) return true;
        return !!dst.s.local && !this.taken.has(dst.s) && !dst.t.vol && !dst.s.t.vol && !mentions(call, dst.s);
    }

    // ------------------------------------------------------------ struct values

    // Code that stores the struct e in dst, which is stable.
    private store(dst: Lvalue, e: Expr): Expr[] {
        if (dst.k === "sym") this.written.add(dst.s);
        switch (e.k) {
            case "sym": return this.copy(dst, this.address(e));
            case "deref": return this.copy(dst, this.value(e.p));
            case "call": {
                if (small(e.t)) return [{ k: "assign", t: bitsOf(e.t), l: { ...dst, t: bitsOf(e.t) }, r: this.call(e) }];
                if (this.direct(dst, e)) return [this.call(e, this.address(dst))];
                const t = this.temp(e.t);
                return [this.call(e, this.address(t)), ...this.copy(dst, this.address(t))];
            }
            case "assign": {
                const { pre, at } = this.assign(e);
                return [...pre, ...this.copy(dst, this.address(at))];
            }
            case "comma": return [...this.effects(e.l), ...this.store(dst, e.r)];
            case "sel": return [{ k: "sel", c: this.value(e.c), a: seq(this.store(dst, e.a)), b: seq(this.store(dst, e.b)), t: VOID }];
        }
        throw new Error(`internal error: struct ${e.k}`);
    }
    // Runs a struct assignment and returns the place assigned to. Unless the
    // place is needed again, a value that is stored in one go does not need
    // its address kept.
    private assign(e: Kind<"assign">, once = false): Place {
        const l = e.l as Lvalue;
        if (once && (e.r.k === "sym" || e.r.k === "deref" || e.r.k === "call")) {
            const at = l.k === "deref" ? { ...l, p: this.value(l.p) } : l;
            return { pre: this.store(at, e.r), at };
        }
        const { pre, at } = this.stable(l);
        return { pre: [...pre, ...this.store(at, e.r)], at };
    }
    // The address of the struct e.
    private addressOf(e: Expr): { pre: Expr[]; p: Expr } {
        switch (e.k) {
            case "sym": return { pre: [], p: this.address(e) };
            case "deref": return { pre: [], p: this.value(e.p) };
            case "comma": {
                const r = this.addressOf(e.r);
                return { pre: [...this.effects(e.l), ...r.pre], p: r.p };
            }
            case "assign": {
                const { pre, at } = this.assign(e);
                return { pre, p: this.address(at) };
            }
            case "sel": {
                // c ? a : b of two lvalues is the address of one of them
                const a = this.addressOf(e.a);
                const b = this.addressOf(e.b);
                if (!a.pre.length && !b.pre.length) return { pre: [], p: { k: "sel", c: this.value(e.c), a: a.p, b: b.p, t: ptr(e.t) } };
                break;
            }
        }
        const t = this.temp(e.t);
        return { pre: this.store(t, e), p: this.address(t) };
    }

    // The bytes of the small struct e, as a byte or a word.
    private bits(e: Expr): { pre: Expr[]; e: Expr } {
        const t = bitsOf(e.t);
        switch (e.k) {
            case "sym": return { pre: [], e: { ...e, t } };
            case "deref": return { pre: [], e: { ...e, p: this.value(e.p), t } };
            case "call": return { pre: [], e: this.call(e) };
            case "comma": {
                const r = this.bits(e.r);
                return { pre: [...this.effects(e.l), ...r.pre], e: r.e };
            }
            case "assign": {
                const { pre, at } = this.assign(e);
                return { pre, e: { ...at, t } };
            }
        }
        const v = this.temp(e.t);
        return { pre: this.store(v, e), e: { ...v, t } };
    }

    private call(e: Kind<"call">, dst?: Expr): Expr {
        const pre: Expr[] = [];
        const args = e.args.map((a) => {
            if (!isStruct(a.t)) return this.value(a);
            if (small(a.t)) {
                const x = this.bits(a);
                pre.push(...x.pre);
                return x.e;
            }
            const x = this.addressOf(a);
            pre.push(...x.pre);
            return x.p;
        });
        const out = isStruct(e.ft.ret) && !small(e.ft.ret);
        if (out) args.unshift(dst ?? this.address(this.temp(e.t)));
        const ft = byAddress(e.ft);
        return after(pre, { ...e, ft, p: e.p && this.value(e.p), args, t: ft.ret, ...(out && { out }) });
    }

    // ------------------------------------------------------------ uses

    // e, which is not a struct itself, without structs inside.
    value(e: Expr): Expr {
        if (!hasStruct(e)) return e;
        switch (e.k) {
            case "call": return this.call(e);
            case "comma": return after(this.effects(e.l), this.value(e.r));
            case "cast": if (e.t.k === "void") return seq([...this.effects(e.e), nothing]);
        }
        return mapChildren(e, (x) => this.value(x));
    }

    // e for its side effects only.
    effects(e: Expr): Expr[] {
        if (!hasStruct(e)) return [e];
        if (!isStruct(e.t)) return [this.value(e)];
        switch (e.k) {
            case "assign": return this.assign(e, true).pre;
            case "call": return [this.call(e)];
            case "comma": return [...this.effects(e.l), ...this.effects(e.r)];
            case "sel": return [{ k: "sel", c: this.value(e.c), a: seq(this.effects(e.a)), b: seq(this.effects(e.b)), t: VOID }];
            case "deref": return this.effects(e.p);
        }
        return [];
    }

    // ------------------------------------------------------------ statements

    stmt(s: Stmt): Stmt {
        this.used.clear();
        const m = (x: Stmt) => this.stmt(x);
        const v = (x: Expr) => {
            this.used.clear();
            return this.value(x);
        };
        switch (s.k) {
            case "expr": return hasStruct(s.e) ? { k: "block", list: this.effects(s.e).map((e) => ({ k: "expr", e })) } : s;
            case "if": return { ...s, c: v(s.c), a: m(s.a), b: s.b && m(s.b) };
            case "while": case "do": return { ...s, c: v(s.c), body: m(s.body) };
            case "for": return { ...s, init: s.init && m(s.init), c: s.c && v(s.c), step: s.step && (this.used.clear(), seq(this.effects(s.step))), body: m(s.body) };
            case "block": return { ...s, list: s.list.map(m) };
            case "switch": return { ...s, e: v(s.e), body: m(s.body) };
            case "return": {
                if (!s.e) return s;
                if (!isStruct(s.e.t)) return { ...s, e: this.value(s.e) };
                if (small(s.e.t)) {
                    const { pre, e } = this.bits(s.e);
                    return { k: "block", list: [...pre.map((x): Stmt => ({ k: "expr", e: x })), { k: "return", e }] };
                }
                const at: Lvalue = { k: "deref", p: { k: "sym", s: this.ret!, off: 0, t: this.ret!.t }, t: s.e.t };
                return { k: "block", list: [...this.store(at, s.e).map((e): Stmt => ({ k: "expr", e })), { k: "return" }] };
            }
            default: return s;
        }
    }
}

export function lowerStructs(def: FuncDef, unit: Unit, newTemp: (t: CType) => Sym) {
    const ft = def.sym.t as FuncType;
    const plain = byAddress(ft);
    if (isStruct(ft.ret)) returnsOf(def); // its callers will ask
    let found = plain !== ft;
    walkStmt(def.body, (e) => void (found ||= hasStruct(e)));
    if (!found) return;
    let ret: Sym | undefined;
    if (isStruct(ft.ret) && !small(ft.ret)) {
        ret = { name: "", asm: unit.asmName(`_${def.sym.name}__ret`), kind: "var", t: ptr(ft.ret), local: true, param: true, scope: [0, Infinity] };
        results.add(ret);
        def.locals.push(ret);
    }
    const structs = new Structs(def, ret, newTemp);
    def.body = structs.stmt(def.body);
    def.sym.t = plain;

    const prologue: Stmt[] = [];
    const params: Sym[] = ret ? [ret] : [];
    for (const s of def.params) {
        if (!isStruct(s.t)) {
            params.push(s);
            continue;
        }
        if (small(s.t)) {
            // the bytes come in a register; the struct lives in memory, as
            // fields are read at offsets that a register variable lacks
            const t = bitsOf(s.t);
            const p: Sym = { name: s.name, asm: unit.asmName(`${s.asm}_w`), kind: "var", t, local: true, param: true, scope: s.scope };
            params.push(p);
            def.locals.push(p);
            s.param = false;
            prologue.push({ k: "expr", e: { k: "assign", t, l: { k: "sym", s, off: 0, t }, r: { k: "sym", s: p, off: 0, t } } });
            continue;
        }
        const p: Sym = { name: s.name, asm: unit.asmName(`${s.asm}_p`), kind: "var", t: ptr(s.t), local: true, param: true, scope: s.scope };
        params.push(p);
        def.locals.push(p);
        s.param = false;
        const at: Expr = { k: "sym", s: p, off: 0, t: p.t };
        // Only read, and nothing can change the original meanwhile: use it
        // where it is. Copying it is the other way.
        const reads = !s.t.vol && !structs.written.has(s) && onlyOwn(def, (e) => !(e.k === "assign" || e.k === "inc" || e.k === "rmw" ? e.l.k === "sym" && e.l.s === s : false)) && onlyAsSource(def.body, s);
        if (!reads) {
            prologue.push({ k: "expr", e: { k: "copy", t: VOID, l: { k: "addr", s, off: 0, t: p.t }, r: at, n: sizeOf(s.t) } });
            continue;
        }
        def.locals = def.locals.filter((x) => x !== s);
        def.body = mapStmt(def.body, (e) => {
            if ((e.k !== "sym" && e.k !== "addr") || e.s !== s) return e;
            const a = binary("+", conv({ ...at }, UINT), num(e.off), UINT);
            return e.k === "addr" ? conv(a, e.t) : { k: "deref", p: a, t: e.t };
        });
    }
    def.params = params;
    if (prologue.length) def.body = { k: "block", list: [...prologue, def.body] };
}

// Is the address of s taken only to copy s somewhere else, or to pass it to
// a call (which onlyOwn has found harmless)?
function onlyAsSource(body: Stmt, s: Sym): boolean {
    let ok = true;
    const visit = (e: Expr, source: boolean) => {
        if (e.k === "addr" && e.s === s && !source) ok = false;
        if (e.k === "copy") {
            visit(e.l, false);
            visit(e.r, true);
            return;
        }
        if (e.k === "call") {
            if (e.p) visit(e.p, false);
            for (const a of e.args) visit(a, true);
            return;
        }
        for (const c of children(e)) visit(c, false);
    };
    walkStmt(body, () => {}, (st) => {
        const top = (e?: Expr) => e && visit(e, false);
        switch (st.k) {
            case "expr": top(st.e); break;
            case "if": case "while": case "do": top(st.c); break;
            case "for": top(st.c); top(st.step); break;
            case "return": top(st.e); break;
            case "switch": top(st.e); break;
            case "asm": st.args.forEach(top); break;
        }
    });
    return ok;
}
