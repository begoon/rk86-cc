// Whole-program analysis and tree rewriting between the parser and code
// generation: call graph, recursion, escaping locals, loop counters.
import {
    INT, LONG, UINT, ULONG, binary, cmp, isLong, isScalar, isSigned, lnot, children, conv, hasEffects, mapExpr, mapStmt, num, range, sizeOf, walkExpr, walkStmt, type CType, type Expr, type FuncDef, type Stmt, type Sym,
} from "./ast.ts";
import { lowerLongs } from "./long.ts";
import { lowerStructs } from "./struct.ts";
import type { Unit } from "./parser.ts";

export interface FuncInfo {
    sym: Sym;
    def: FuncDef;
    calls: Set<Sym>;
    indirect: boolean;
    scc: number; // functions with the same number call each other
    recursive: boolean;
    frame?: { fp: Sym; size: number }; // locals on the CPU stack
}
export interface Program {
    funcs: FuncInfo[]; // callees first
    byName: Map<Sym, FuncInfo>;
    unit: Unit;
    top: number; // variables lie below this address
}

export class LinkError extends Error {}

const BYTE: CType = { k: "int", size: 1, signed: false };
const isCallTo = (e: Expr) => (e.k === "call" ? e.f : undefined);

export function mentions(e: Expr | Stmt | undefined, s: Sym): boolean {
    if (!e) return false;
    let hit = false;
    const f = (x: Expr) => {
        if ((x.k === "sym" || x.k === "addr") && x.s === s) hit = true;
    };
    if ("t" in e) walkExpr(e, f);
    else walkStmt(e as Stmt, f);
    return hit;
}

// ---------------------------------------------------------------- constants

// A local that is written once, with a constant, holds nothing else whenever
// it may be read: "end = t + N" is t + N everywhere. Its address must not be
// taken, and assembler must not name it.
function constantLocals(def: FuncDef) {
    for (;;) {
        const values = new Map<Sym, Expr>();
        const bad = new Set<Sym>(def.params);
        if (def.va) bad.add(def.va);
        const whole = (e: Extract<Expr, { k: "sym" }>) => e.off === 0 && sizeOf(e.t) === sizeOf(e.s.t);
        let text = "";
        walkStmt(
            def.body,
            (e) => {
                if (e.k === "addr" || (e.k === "sym" && !whole(e))) bad.add(e.s);
                if ((e.k !== "assign" && e.k !== "inc" && e.k !== "rmw") || e.l.k !== "sym") return;
                const { s } = e.l;
                const constant = e.k === "assign" && (e.r.k === "num" || (e.r.k === "addr" && !e.r.s.local && e.r.s.kind === "var"));
                if (!constant || values.has(s)) bad.add(s);
                else values.set(s, e.r);
            },
            (s) => {
                if (s.k !== "asm") return;
                text += s.text;
                for (const a of s.args) walkExpr(a, (e) => void ((e.k === "sym" || e.k === "addr") && bad.add(e.s)));
            },
        );
        for (const s of values.keys())
            if (bad.has(s) || !s.local || s.param || s.at !== undefined || s.t.vol || !isScalar(s.t) || sizeOf(s.t) > 2 || text.includes(s.asm)) values.delete(s);
        if (!values.size) return;
        const constant = (e: Expr) => e.k === "num" || e.k === "addr";
        def.body = mapStmt(def.body, (e) => {
            switch (e.k) {
                case "sym": return values.has(e.s) ? conv(values.get(e.s)!, e.t) : e;
                // the assignment itself: its left side is the constant by now
                case "assign": return constant(e.l) ? e.r : e;
                case "deref": return e.p.k === "addr" && !e.p.s.local ? { k: "sym", s: e.p.s, off: e.p.off, t: e.t } : e;
                case "bin": return constant(e.l) || constant(e.r) ? binary(e.op, e.l, e.r, e.t) : e;
                case "cmp": return constant(e.l) || constant(e.r) ? cmp(e.op, e.l, e.r) : e;
                case "cast": return constant(e.e) ? conv(e.e, e.t) : e;
                case "neg": return e.e.k === "num" ? num(-e.e.v, e.t) : e;
                case "not": return e.e.k === "num" ? num(~e.e.v, e.t) : e;
                case "lnot": return e.e.k === "num" ? lnot(e.e) : e;
                default: return e;
            }
        });
        def.locals = def.locals.filter((s) => !values.has(s));
    }
}

// ---------------------------------------------------------------- loops

const single = (s?: Stmt): Stmt | undefined => (s?.k === "block" && s.list.length === 1 ? single(s.list[0]) : s);

function constInit(s: Stmt | undefined): { s: Sym; v: number; stmt: Extract<Stmt, { k: "expr" }> } | undefined {
    const x = single(s);
    if (x?.k !== "expr" || x.e.k !== "assign" || x.e.l.k !== "sym" || x.e.l.off !== 0 || x.e.r.k !== "num") return;
    return { s: x.e.l.s, v: x.e.r.v, stmt: x };
}
const counterOf = (e?: Expr): Sym | undefined => {
    while (e?.k === "cast") e = e.e;
    return e?.k === "sym" && e.off === 0 && e.s.local && (e.t.k === "int" || e.t.k === "ptr") && !e.t.vol ? e.s : undefined;
};
// The loop "s < limit" or "s != limit" stepping s by one.
function upLoop(f: Extract<Stmt, { k: "for" }>): { s: Sym; limit: number } | undefined {
    if (f.step?.k !== "inc" || f.step.d !== 1 || f.c?.k !== "cmp" || f.c.r.k !== "num") return;
    const s = counterOf(f.step.l);
    if (!s || sizeOf(s.t) > 2 || counterOf(f.c.l) !== s || (f.c.op !== "<" && f.c.op !== "!=")) return;
    return { s, limit: f.c.r.v & 0xffff };
}

// for (T i = a; i < n; i++) whose body ignores i only counts: run it down to
// zero, which on the 8080 is a DCR and a JNZ.
function countDown(s: Stmt): Stmt {
    if (s.k !== "for") return s;
    const init = constInit(s.init);
    const up = upLoop(s);
    if (!init || !up || init.s !== up.s || s.init!.k !== "block") return s;
    const v = up.s;
    if (init.v < 0 || init.v >= up.limit || up.limit > 32767 || mentions(s.body, v)) return s;
    const n = up.limit - init.v;
    if (sizeOf(v.t) === 1 && n > 256) return s;
    const t = v.t;
    if (n <= 256 && sizeOf(t) === 2) v.narrow = 255;
    const l: Expr = { k: "sym", s: v, off: 0, t };
    return {
        k: "block",
        list: [
            { k: "expr", e: { k: "assign", t, l, r: num(n <= 256 ? n & 255 : n, t) } },
            { k: "do", c: { k: "inc", l: { ...l }, d: -1, post: false, t }, body: s.body },
        ],
    };
}

// A 16-bit counter that only ever holds 0..255 is kept in one byte.
function narrowCounters(def: FuncDef) {
    const steps = new Map<Expr, number>(); // the step expression -> largest value after it
    const max = new Map<Sym, number>();
    const bad = new Set<Sym>();
    walkStmt(def.body, () => {}, (s) => {
        if (s.k !== "for") return;
        const up = upLoop(s);
        if (up && up.limit <= 254 && s.c?.k === "cmp" && s.c.op === "<") steps.set(s.step!, up.limit);
        // counting down to zero
        if (s.step?.k === "inc" && s.step.d === -1 && s.c?.k === "cmp" && s.c.r.k === "num") {
            const v = counterOf(s.step.l);
            if (v && counterOf(s.c.l) === v && ((s.c.op === ">=" && s.c.r.v >= 1) || (s.c.op === "!=" && s.c.r.v === 0))) steps.set(s.step, 0);
        }
    });
    walkStmt(def.body, (e) => {
        if (e.k === "addr") bad.add(e.s);
        if (e.k === "lcall") for (const x of [e.lo, e.hi]) if (x.k === "sym") bad.add(x.s);
        if (e.k !== "assign" && e.k !== "inc" && e.k !== "rmw") return;
        if (e.l.k !== "sym") return;
        const s = e.l.s;
        let v: number | undefined;
        if (e.k === "assign" && e.r.k === "num" && e.r.v >= 0 && e.r.v <= 254) v = e.r.v;
        else if (e.k === "inc") v = steps.get(e);
        if (v === undefined) bad.add(s);
        else max.set(s, Math.max(max.get(s) ?? 0, v));
    });
    for (const [s, v] of max) if (s.local && !s.param && s.narrow === undefined && !bad.has(s) && s.t.k === "int" && s.t.size === 2 && !s.t.vol) s.narrow = v;
}

// ---------------------------------------------------------------- expressions

function simplify(e: Expr, void_: boolean): Expr {
    // x++ as a statement
    if (void_) {
        if (e.k === "inc" && e.post) return { ...e, post: false };
        if (e.k === "comma") return { ...e, l: simplify(e.l, true), r: simplify(e.r, true) };
        if (e.k === "cast" && e.t.k === "void") return { ...e, e: simplify(e.e, true) };
    }
    return e;
}
function simplifyStmt(s: Stmt): Stmt {
    switch (s.k) {
        case "expr": return { ...s, e: simplify(s.e, true) };
        case "if": return { ...s, a: simplifyStmt(s.a), b: s.b && simplifyStmt(s.b) };
        case "while": case "do": case "switch": return { ...s, body: simplifyStmt(s.body) };
        case "for": return countDown({ ...s, init: s.init && simplifyStmt(s.init), step: s.step && simplify(s.step, true), body: simplifyStmt(s.body) });
        case "block": return { ...s, list: s.list.map(simplifyStmt) };
        default: return s;
    }
}

const clone = (e: Expr) => mapExpr(e, (x) => x);
const heavy = (e: Expr): boolean => (e.k === "bin" && (e.op === "*" || e.op === "/" || e.op === "%")) || children(e).some(heavy);

// Formatted output leaves out its 32-bit half when no format needs it.
function foldFeature(body: Stmt, unit: Unit): Stmt {
    if (!mentions(body, unit.longFormat.s)) return body;
    const prune = (s: Stmt): Stmt => {
        switch (s.k) {
            case "if":
                // __long_format && x
                if (s.c.k === "land" && s.c.l.k === "num") return prune({ ...s, c: s.c.l.v ? s.c.r : s.c.l });
                return s.c.k === "num" ? prune(s.c.v ? s.a : (s.b ?? { k: "block", list: [] })) : { ...s, a: prune(s.a), b: s.b && prune(s.b) };
            case "while": case "do": case "for": case "switch": return { ...s, body: prune(s.body) };
            case "block": return { ...s, list: s.list.map(prune) };
            default: return s;
        }
    };
    return prune(mapStmt(body, (e) => (e.k === "sym" && e.s === unit.longFormat.s ? num(unit.longFormat.used ? 1 : 0, e.t) : e)));
}

function newTemp(f: FuncInfo, unit: Unit, t: CType): Sym {
    const v: Sym = { name: "", asm: unit.asmName(`_${f.sym.name}__t`), kind: "var", t, local: true, scope: [0, Infinity] };
    f.def.locals.push(v);
    return v;
}

// Rewrites "l op= r" and ++/-- into plain assignments unless the code
// generator has a better way to do them in place.
function compound(e: Expr, temp: (t: CType) => Sym): Expr {
    if (e.k === "comma") {
        e = { ...e, l: simplify(e.l, true) };
        return e;
    }
    if (e.k !== "rmw" && e.k !== "inc") return e;
    const bool = e.l.t.k === "int" && e.l.t.bool;
    let l = e.l;
    let before: Expr | undefined;
    if (l.k === "deref" && (hasEffects(l.p) || (e.k === "rmw" && hasEffects(e.r)) || (heavy(l.p) && sizeOf(l.t) === 2))) {
        const s = temp(UINT);
        const v: Expr = { k: "sym", s, off: 0, t: UINT };
        before = { k: "assign", t: UINT, l: v, r: conv(l.p, UINT) };
        l = { ...l, p: { ...v } };
    }
    const done = (x: Expr): Expr => (before ? { k: "comma", l: before, r: x, t: x.t } : x);
    if (e.k === "inc") {
        const small = Math.abs(e.d) === 1;
        if (!bool && (l.k === "sym" || (small && sizeOf(l.t) === 1))) return done({ ...e, l });
        const sum = conv(binary("+", conv(clone(l), UINT), num(e.d), UINT), l.t);
        const set: Expr = { k: "assign", t: l.t, l, r: sum };
        return done(e.post ? conv(binary("+", conv(set, UINT), num(-e.d), UINT), e.t) : set);
    }
    if (l.k === "deref" && sizeOf(l.t) === 1 && "+-&|^".includes(e.op) && !bool) return done({ ...e, l });
    return done({ k: "assign", t: l.t, l, r: conv(binary(e.op, conv(clone(l), e.ct), e.r, e.ct), l.t) });
}

// n / k and n % k in neighbouring statements take one division:
//     d[i++] = n % 10 + '0'; n /= 10;      or      q = n / 10; r = n % 10;
// becomes "q = n / k, t = n % k" and the other statement using t. With wide,
// before long.ts, it joins divisions of longs.
function joinDivisions(f: FuncInfo, unit: Unit, wide = false) {
    const bare = (e: Expr): Expr => {
        while (e.k === "cast" && e.t.k === "int" && !e.t.bool && range(e.e)[0] >= range(e)[0] && range(e.e)[1] <= range(e)[1]) e = e.e;
        return e;
    };
    // before long.ts "escaped" is not known yet
    const taken = new Set<Sym>();
    if (wide) walkStmt(f.def.body, (e) => void (e.k === "addr" && taken.add(e.s)));
    const own = (e: Expr) => e.k === "sym" && e.off === 0 && !!e.s.local && !e.s.escaped && !taken.has(e.s) && !e.s.t.vol && e.s.t.k === "int" && !e.s.t.bool;
    const same = (a: Expr, b: Expr) => (a.k === "num" && b.k === "num" ? a.v === b.v : a.k === "sym" && b.k === "sym" && a.s === b.s);
    const join = (div: Stmt, use: Stmt, divFirst: boolean): Stmt | undefined => {
        if (div.k !== "expr" || (use.k !== "expr" && (use.k !== "return" || !divFirst)) || !use.e) return;
        // n /= k is still an rmw before long.ts
        const rmw = wide && div.e.k === "rmw" && div.e.op === "/";
        if (div.e.k !== "assign" && !rmw) return;
        const q = (div.e as Extract<Expr, { k: "assign" | "rmw" }>).l;
        let d: Expr = rmw ? { k: "bin", op: "/", l: q, r: (div.e as Extract<Expr, { k: "rmw" }>).r, t: (div.e as Extract<Expr, { k: "rmw" }>).ct } : (div.e as Extract<Expr, { k: "assign" }>).r;
        while (!wide && d.k === "cast" && d.t.k === "int" && !d.t.bool) d = d.e;
        if (!own(q) || q.k !== "sym" || q.s.narrow !== undefined || d.k !== "bin" || d.op !== "/") return;
        if (wide && !(isLong(d.t) && isLong(q.t) && isSigned(q.t) === isSigned(d.t))) return;
        const { l, r } = d;
        // Signs matter only where an operand may be negative.
        const signed = d.t.k === "int" && d.t.signed && d.t.size === (wide ? 4 : 2) && (range(l)[0] < 0 || range(r)[0] < 0);
        if (!signed && (range(l)[0] < 0 && !(l.t.k === "int" && !l.t.signed))) return;
        if ((!signed && range(r)[0] < 0) || !own(bare(l)) || (r.k !== "num" && !own(bare(r)))) return;
        const n = bare(l);
        const k = bare(r);
        if (divFirst && (same(q, n) || same(q, k))) return;
        const small = !wide && !signed && range(r)[1] <= 255;
        let t: Sym | undefined;
        const code = mapExpr(use.e, (e) => {
            if (e.k !== "bin" || e.op !== "%" || !same(bare(e.l), n) || !same(bare(e.r), k)) return e;
            if (wide !== isLong(e.t)) return e;
            if (signed ? !(e.t.k === "int" && e.t.signed && e.t.size === (wide ? 4 : 2)) : range(e.l)[0] < 0 || range(e.r)[0] < 0) return e;
            t ??= newTemp(f, unit, wide ? (signed ? LONG : ULONG) : signed ? INT : small ? BYTE : UINT);
            return conv({ k: "sym", s: t, off: 0, t: t.t }, e.t);
        });
        if (!t) return;
        // The division moves in front of the other statement, which therefore
        // must not touch the quotient or change the operands.
        const changed = (s: Sym) => {
            let hit = false;
            walkExpr(code, (e) => {
                if ((e.k === "assign" || e.k === "inc" || e.k === "rmw") && e.l.k === "sym" && e.l.s === s) hit = true;
                if (e.k === "lcall" && [e.lo, e.hi].some((x) => x.k === "sym" && x.s === s)) hit = true;
            });
            return hit;
        };
        if (mentions(code, q.s) || (n.k === "sym" && changed(n.s)) || (k.k === "sym" && changed(k.s))) {
            f.def.locals = f.def.locals.filter((s) => s !== t);
            return;
        }
        const m: Expr = { k: "sym", s: t, off: 0, t: t.t };
        return { k: "block", list: [{ k: "expr", e: { k: "divmod", l, r, q, m, signed, t: UINT } }, { ...use, e: code } as Stmt] };
    };
    const visit = (s: Stmt): Stmt => {
        switch (s.k) {
            case "if": return { ...s, a: visit(s.a), b: s.b && visit(s.b) };
            case "while": case "do": case "for": case "switch": return { ...s, body: visit(s.body) };
            case "block": {
                const list: Stmt[] = [];
                for (const x of s.list) {
                    const last = list.at(-1);
                    const joined = last && (join(x, last, false) ?? join(last, x, true));
                    if (joined) list[list.length - 1] = joined;
                    else list.push(visit(x));
                }
                return { ...s, list };
            }
            default: return s;
        }
    };
    f.def.body = visit(f.def.body);
}

// ---------------------------------------------------------------- the program

export function lower(unit: Unit, top = 0xffff, entry = "main"): Program {
    const main = unit.names.get(entry);
    if (main?.kind !== "func" || !main.def) throw new LinkError(`${entry}() is not defined`);
    const labels = new Map<string, Sym>();
    for (const s of unit.globals) labels.set(s.asm.toLowerCase(), s);

    const infos = new Map<Sym, FuncInfo>();
    const seenData = new Set<Sym>();
    const taken = new Set<Sym>();
    const work: Sym[] = [main];
    const data = (s: Sym) => {
        if (s.kind === "func") {
            taken.add(s);
            work.push(s);
            return;
        }
        if (seenData.has(s)) return;
        seenData.add(s);
        for (const i of s.init ?? []) if (i.sym) data(i.sym);
    };
    while (work.length) {
        const s = work.pop()!;
        if (infos.has(s) || s.at !== undefined) continue;
        if (!s.def) throw new LinkError(`${s.name}() is declared but not defined`);
        const def = s.def;
        const info: FuncInfo = { sym: s, def, calls: new Set(), indirect: false, scc: 0, recursive: false };
        infos.set(s, info);
        constantLocals(def);
        def.body = simplifyStmt(foldFeature(def.body, unit));
        lowerStructs(def, unit, (t) => newTemp(info, unit, t));
        joinDivisions(info, unit, true);
        lowerLongs(def, unit, (t) => newTemp(info, unit, t));
        narrowCounters(def);
        def.body = mapStmt(def.body, (e) => compound(e, (t) => newTemp(info, unit, t)));
        walkStmt(
            def.body,
            (e) => {
                const f = isCallTo(e);
                if (f) {
                    info.calls.add(f);
                    work.push(f);
                } else if (e.k === "call") info.indirect = true;
                if (e.k === "addr" || e.k === "sym") {
                    if (!e.s.local) data(e.s);
                    if (e.k === "addr") e.s.escaped = true;
                }
            },
            (st) => {
                if (st.k !== "asm") return;
                for (const w of st.text.match(/\b_\w+/g) ?? []) {
                    const f = labels.get(w.toLowerCase());
                    if (!f) continue;
                    if (f.kind === "func") {
                        info.calls.add(f);
                        work.push(f);
                    } else data(f);
                }
                for (const a of st.args)
                    if (a.k === "addr" && a.s.kind === "func") {
                        taken.delete(a.s);
                        info.calls.add(a.s);
                        work.push(a.s);
                    }
            },
        );
    }
    for (const f of infos.values()) {
        joinDivisions(f, unit);
        for (const g of [...f.calls]) if (!infos.has(g)) f.calls.delete(g);
        // A call through a pointer may reach any function whose address is taken.
        if (f.indirect) for (const g of taken) if (infos.has(g)) f.calls.add(g);
    }
    for (const g of taken) g.addressTaken = true;

    // Strongly connected components (Tarjan); they come out callees first.
    const funcs: FuncInfo[] = [];
    const index = new Map<FuncInfo, number>();
    const low = new Map<FuncInfo, number>();
    const stack: FuncInfo[] = [];
    let count = 0;
    let scc = 0;
    const visit = (f: FuncInfo) => {
        index.set(f, count);
        low.set(f, count++);
        stack.push(f);
        for (const c of f.calls) {
            const g = infos.get(c)!;
            if (!index.has(g)) {
                visit(g);
                low.set(f, Math.min(low.get(f)!, low.get(g)!));
            } else if (stack.includes(g)) low.set(f, Math.min(low.get(f)!, index.get(g)!));
        }
        if (low.get(f) !== index.get(f)) return;
        scc++;
        const group = stack.splice(stack.indexOf(f));
        for (const g of group) {
            g.scc = scc;
            g.recursive = group.length > 1 || g.calls.has(g.sym);
            funcs.push(g);
        }
    };
    for (const f of infos.values()) if (!index.has(f)) visit(f);
    for (const f of funcs) {
        if (!f.recursive) continue;
        settleArguments(f, unit);
        stackFrame(f, unit);
    }
    return { funcs, byName: infos, unit, top };
}

// Locals are saved before the arguments of a recursive call are computed and
// restored after it, so arguments must not change them: f(x++) becomes
// t = x++, f(t).
function settleArguments(f: FuncInfo, unit: Unit) {
    const changesLocal = (e: Expr): boolean => ((e.k === "assign" || e.k === "inc" || e.k === "rmw") && e.l.k === "sym" && !!e.l.s.local) || e.k === "lcall" || children(e).some(changesLocal);
    f.def.body = mapStmt(f.def.body, (e) => {
        if (e.k !== "call" || !e.args.some(changesLocal)) return e;
        const pre: Expr[] = [];
        const args = e.args.map((a) => {
            if (a.k === "num" || (a.k === "addr" && !a.s.local)) return a;
            const v = newTemp(f, unit, a.t);
            const l: Expr = { k: "sym", s: v, off: 0, t: a.t };
            pre.push({ k: "assign", t: a.t, l, r: a });
            return { ...l };
        });
        return pre.reduceRight<Expr>((r, l) => ({ k: "comma", l, r, t: r.t }), { ...e, args });
    });
}

// In a recursive function every activation needs its own copy of the locals
// that pointers can reach, so those live on the CPU stack. The others stay in
// static slots, saved around the recursive calls only while they are live.
function stackFrame(f: FuncInfo, unit: Unit) {
    const { def } = f;
    const moved = def.locals.filter((s) => s.escaped || s.t.k === "arr" || s.t.k === "struct");
    if (!moved.length) return;
    const fp: Sym = { name: "", asm: unit.asmName(`_${f.sym.name}__fp`), kind: "var", t: UINT, local: true, scope: [0, Infinity] };
    def.locals.push(fp);
    let size = 0;
    const prologue: Stmt[] = [];
    const homes = new Map<Sym, number>();
    for (const s of moved) {
        homes.set(s, size);
        size += sizeOf(s.t);
    }
    const base: Expr = { k: "sym", s: fp, off: 0, t: UINT };
    def.body = mapStmt(def.body, (e) => {
        if ((e.k !== "sym" && e.k !== "addr") || !homes.has(e.s)) return e;
        const p = binary("+", { ...base }, num(homes.get(e.s)! + e.off), e.k === "addr" ? e.t : UINT);
        return e.k === "addr" ? p : { k: "deref", p, t: e.t };
    });
    // ++ on a variable that has just moved needs lowering like any other *p.
    // So does storing the result of a function returning a long.
    def.body = mapStmt(def.body, (e) => {
        if (e.k !== "lcall" || e.lo.k !== "deref") return compound(e, (t) => newTemp(f, unit, t));
        const [lo, hi] = [0, 1].map((): Expr => ({ k: "sym", s: newTemp(f, unit, UINT), off: 0, t: UINT }));
        const set = (l: Expr, r: Expr): Expr => ({ k: "assign", t: l.t, l, r: { ...r } });
        return { k: "comma", l: { ...e, lo, hi }, r: { k: "comma", l: set(e.lo, lo), r: set(e.hi, hi), t: e.t }, t: e.t };
    });
    for (const s of moved) {
        s.onStack = { fp, off: homes.get(s)! };
        s.narrow = undefined;
        if (!s.param) continue;
        s.escaped = false;
        prologue.push({ k: "expr", e: { k: "assign", t: s.t, l: { k: "deref", p: binary("+", { ...base }, num(homes.get(s)!), UINT), t: s.t }, r: { k: "sym", s, off: 0, t: s.t } } });
    }
    def.locals = def.locals.filter((s) => !homes.has(s) || s.param);
    def.body = { k: "block", list: [...prologue, def.body] };
    f.frame = { fp, size };
}