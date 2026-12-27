// Indexed loops as pointer loops: in
//     for (i = 0; i < n; i++) a[i] = 0;
// the address a + i grows by the same amount on every pass, so a pointer can
// walk along instead, and i, if nothing else needs it, only counts down.
// Whether that pays depends on the registers, so compiler.ts compiles both.
import {
    INT, U8, UINT, binary, cmp, conv, hasEffects, isScalar, isSigned, mapChildren, mapExpr, num, range, sizeOf, walkExpr, walkStmt,
    type CType, type Expr, type Stmt, type Sym,
} from "./ast.ts";
import { mentions, type FuncInfo, type Program } from "./lower.ts";

type For = Extract<Stmt, { k: "for" }>;

const clone = (e: Expr) => mapExpr(e, (x) => x);
const varOf = (s: Sym, t: CType = s.t): Expr => ({ k: "sym", s, off: 0, t });
const comma = (l: Expr | undefined, r: Expr): Expr => (l ? { k: "comma", l, r, t: r.t } : r);
const isWhole = (e: Expr, s: Sym) => e.k === "sym" && e.s === s && e.off === 0 && sizeOf(e.t) === sizeOf(s.t);

// ---------------------------------------------------------------- what a loop changes

// The object that the address p points into, when p says so.
function target(p: Expr): Sym | undefined {
    if (p.k === "addr") return p.s;
    if (p.k === "cast") return sizeOf(p.t) === 2 ? target(p.e) : undefined;
    return p.k === "bin" && p.op === "+" ? target(p.l) ?? target(p.r) : undefined;
}

interface Changes {
    vars: Set<Sym>; // assigned by name, or arrays and structs stored into
    memory: boolean; // a store through a pointer
}
// Everything a function and those it calls may change by name; assembler
// changes what it mentions.
function changesOfCalls(prog: Program, info: FuncInfo): (e: Expr) => Set<Sym> {
    const closure = (first: Sym[]): Set<Sym> => {
        const seen = new Set<Sym>();
        const out = new Set<Sym>();
        const work = [...first];
        while (work.length) {
            const f = work.pop()!;
            const g = prog.byName.get(f);
            if (seen.has(f) || !g) continue;
            seen.add(f);
            for (const s of ownChanges(g.def.body, prog).vars) out.add(s);
            work.push(...g.calls);
        }
        return out;
    };
    return (e) => closure(e.k === "call" && e.f ? [e.f] : [...info.calls]);
}
function ownChanges(body: Stmt | Expr, prog: Program): Changes {
    const vars = new Set<Sym>();
    let memory = false;
    const place = (l: Expr) => {
        if (l.k === "sym") vars.add(l.s);
        else if (l.k === "deref") address(l.p);
        else memory = true;
    };
    const address = (p: Expr) => {
        const s = target(p);
        if (s) vars.add(s);
        else memory = true;
    };
    const onExpr = (e: Expr) => {
        switch (e.k) {
            case "assign": case "inc": case "rmw": place(e.l); break;
            case "divmod": place(e.q); place(e.m); break;
            case "lcall": place(e.lo); place(e.hi); break;
            case "lop": case "copy": address(e.l); break;
        }
    };
    const onStmt = (s: Stmt) => {
        if (s.k !== "asm") return;
        memory = true;
        for (const g of prog.unit.globals) if (s.text.toLowerCase().includes(g.asm.toLowerCase())) vars.add(g);
        for (const a of s.args) walkExpr(a, (e) => void ((e.k === "sym" || e.k === "addr") && vars.add(e.s)));
    };
    if ("t" in body) walkExpr(body, onExpr);
    else walkStmt(body as Stmt, onExpr, onStmt);
    return { vars, memory };
}

// Globals that a pointer may point to: their address is taken in code, in data
// or possibly in assembler.
function reachable(prog: Program): Set<Sym> {
    const out = new Set<Sym>();
    for (const g of prog.unit.globals) for (const i of g.init ?? []) if (i.sym) out.add(i.sym);
    for (const f of prog.funcs)
        walkStmt(
            f.def.body,
            (e) => void (e.k === "addr" && out.add(e.s)),
            (s) => {
                if (s.k !== "asm") return;
                for (const g of prog.unit.globals) if (s.text.toLowerCase().includes(g.asm.toLowerCase())) out.add(g);
            },
        );
    return out;
}
const reach = new WeakMap<Program, Set<Sym>>();

// ---------------------------------------------------------------- is a variable needed later?

const jumps = (s: Stmt): boolean => {
    let hit = false;
    walkStmt(s, () => {}, (x) => void (hit ||= x.k === "break" || x.k === "continue" || x.k === "return" || x.k === "goto" || x.k === "label" || x.k === "case"));
    return hit;
};
// May s read v before it gives v a new value?
function reads(s: Stmt | Expr | undefined, v: Sym): boolean {
    if (!s) return false;
    if ("t" in s) return s.k === "assign" && isWhole(s.l, v) ? mentions(s.r, v) : mentions(s, v);
    switch (s.k) {
        case "expr": return reads(s.e, v);
        case "block":
            for (const x of s.list) {
                if (reads(x, v)) return true;
                if (writes(x, v)) return false;
            }
            return false;
        case "if": return reads(s.c, v) || reads(s.a, v) || reads(s.b, v);
        case "for": return reads(s.init, v) || (!(s.init && writes(s.init, v)) && (reads(s.c, v) || reads(s.body, v) || reads(s.step, v)));
        default: return mentions(s, v);
    }
}
// Does s, when it runs to its end, always give v a new value?
function writes(s: Stmt, v: Sym): boolean {
    switch (s.k) {
        case "expr": return s.e.k === "assign" && isWhole(s.e.l, v);
        case "block": return s.list.some((x) => writes(x, v));
        case "if": return !!s.b && writes(s.a, v) && writes(s.b, v);
        case "for": return !!s.init && writes(s.init, v);
        default: return false;
    }
}
const contains = (s: Stmt | undefined, x: Stmt): boolean => {
    let hit = false;
    walkStmt(s, () => {}, (y) => void (hit ||= y === x));
    return hit;
};
// Is the value that v has when loop ends never used?
function deadAfter(body: Stmt, loop: Stmt, v: Sym): boolean {
    if (!v.local || v.escaped || v.t.vol) return false;
    let elsewhere = false;
    let wild = false;
    const look = (s: Stmt): Stmt => {
        if (s === loop) return { k: "block", list: [] };
        if (s.k === "goto" || s.k === "label" || s.k === "asm") wild = true;
        switch (s.k) {
            case "if": return { ...s, a: look(s.a), b: s.b && look(s.b) };
            case "while": case "do": case "switch": return { ...s, body: look(s.body) };
            case "for": return { ...s, init: s.init && look(s.init), body: look(s.body) };
            case "block": return { ...s, list: s.list.map(look) };
            default: return s;
        }
    };
    elsewhere = mentions(look(body), v);
    walkStmt(loop, () => {}, (s) => void (wild ||= s.k === "goto" || s.k === "asm"));
    if (!elsewhere) return true;
    if (wild) return false;
    // From the loop outwards: true, false, or undefined when nothing decides.
    const after = (s: Stmt): boolean | undefined => {
        if (s === loop) return undefined;
        switch (s.k) {
            case "block": {
                const n = s.list.findIndex((x) => contains(x, loop));
                const r = after(s.list[n]);
                if (r !== undefined) return r;
                for (const x of s.list.slice(n + 1)) {
                    if (reads(x, v) || jumps(x)) return false;
                    if (writes(x, v)) return true;
                }
                return undefined;
            }
            case "if": return after(contains(s.a, loop) ? s.a : s.b!);
            case "switch": return after(s.body);
            case "while": case "do": case "for": {
                if (s.k === "for" && contains(s.init, loop)) return false;
                const r = after(s.body);
                if (r !== undefined) return r;
                return reads(s.c, v) || (s.k === "for" && reads(s.step, v)) || reads(s.body, v) ? false : undefined;
            }
            default: return false;
        }
    };
    return after(body) ?? true;
}

// ---------------------------------------------------------------- the loop

// The assignments to variables in the step: i++, i += 2, j--.
type Step = Extract<Expr, { k: "inc" | "assign" }>;
function stepsOf(step: Expr | undefined): Step[] {
    if (step?.k === "comma") return [...stepsOf(step.l), ...stepsOf(step.r)];
    return (step?.k === "inc" || step?.k === "assign") && step.l.k === "sym" ? [step] : [];
}
const wide = (e: Expr): Expr => {
    while (e.k === "cast" && sizeOf(e.t) >= sizeOf(e.e.t) && !(e.t.k === "int" && e.t.bool)) e = e.e;
    return e;
};
const conjuncts = (c?: Expr): Expr[] => (!c ? [] : c.k === "land" ? [...conjuncts(c.l), ...conjuncts(c.r)] : [c]);

type Bounds = Map<Sym, [number, number]>;

// Does "i += d", with d from lo to hi, never leave the range of a byte while
// the loop runs?
function stays(i: Sym, [dlo, dhi]: [number, number], c: Expr | undefined, first: number | undefined, known: Bounds): boolean {
    if (sizeOf(i.t) === 2) return true;
    if (isSigned(i.t) || (i.t.k === "int" && i.t.bool) || (dlo < 0 && dhi >= 0)) return false;
    return conjuncts(c).some((x) => {
        if (dlo === -1 && isWhole(wide(x), i)) return true;
        if (x.k !== "cmp" || !isWhole(wide(x.l), i)) return false;
        const [lo, hi] = range(x.r, known);
        if (dhi < 0) return (dlo === -1 && x.op === "!=" && x.r.k === "num" && x.r.v === 0) || (x.op === ">" && lo + 1 + dlo >= 0) || (x.op === ">=" && lo + dlo >= 0);
        return (x.op === "<" && hi - 1 + dhi <= 255) || (dhi === 1 && x.op === "!=" && x.r.k === "num" && first !== undefined && first <= x.r.v && x.r.v <= 255);
    });
}

// What the values of local variables can be, from everything assigned to them.
// A counter of "for (...; i < n; i += d)" ends below n + d.
function bounds(body: Stmt): Bounds {
    const values = new Map<Sym, ((known: Bounds) => [number, number])[]>();
    const bad = new Set<Sym>();
    const add = (s: Sym, f: (known: Bounds) => [number, number]) => void (values.get(s) ?? values.set(s, []).get(s)!).push(f);
    const counted = new Set<Expr>();
    let asm = false;
    walkStmt(body, () => {}, (s) => {
        if (s.k === "asm") asm = true;
        if (s.k !== "for") return;
        for (const step of stepsOf(s.step)) {
            const l = step.l as Extract<Expr, { k: "sym" }>;
            const up = step.k === "inc" ? step.d : addend(step);
            const limit = conjuncts(s.c).find((x) => x.k === "cmp" && x.op === "<" && isWhole(wide(x.l), l.s));
            if (up === undefined || up <= 0 || limit?.k !== "cmp" || !isWhole(l, l.s)) continue;
            // Nothing else in the loop may touch it between the test and the step.
            let writes = 0;
            const count = (e: Expr) => void ((e.k === "assign" || e.k === "inc" || e.k === "rmw") && e.l.k === "sym" && e.l.s === l.s && writes++);
            walkStmt({ ...s, init: undefined }, count);
            if (writes !== 1) continue;
            counted.add(step);
            add(l.s, (known) => {
                const [, hi] = range(limit.r, known);
                return [0, hi - 1 + up]; // the lower end comes from where it starts
            });
        }
    });
    if (asm) return new Map();
    walkStmt(body, (e) => {
        if (e.k === "addr") bad.add(e.s);
        const places = e.k === "divmod" ? [e.q, e.m] : e.k === "lcall" ? [e.lo, e.hi] : (e.k === "inc" || e.k === "rmw") && !counted.has(e) ? [e.l] : [];
        for (const x of places) if (x.k === "sym") bad.add(x.s);
        if (e.k !== "assign" || e.l.k !== "sym" || counted.has(e)) return;
        if (isWhole(e.l, e.l.s)) add(e.l.s, (known) => range(conv(e.r, e.l.t), known));
        else bad.add(e.l.s);
    });
    let known: Bounds = new Map();
    for (let n = 0; n < 4; n++) {
        const next: Bounds = new Map();
        for (const [s, list] of values) {
            if (bad.has(s) || !s.local || s.param || s.escaped || s.t.vol || !isScalar(s.t) || sizeOf(s.t) > 2) continue;
            const all = list.map((f) => f(known));
            const r: [number, number] = [Math.min(...all.map((x) => x[0])), Math.max(...all.map((x) => x[1]))];
            const [lo, hi] = range(varOf(s));
            if (r[0] >= lo && r[1] <= hi) next.set(s, r);
        }
        known = next;
    }
    return known;
}
// n, if e is i = i + n
function addend(e: Step): number | undefined {
    if (e.k !== "assign" || e.l.k !== "sym") return;
    const r = wide(e.r.k === "cast" ? e.r.e : e.r);
    return r.k === "bin" && r.op === "+" && r.r.k === "num" && isWhole(wide(r.l), e.l.s) ? r.r.v : undefined;
}

interface Line {
    k: number; // how much the value grows with i
    parts: Expr[]; // what does not change in the loop
    n: number;
}

// The for loops of a function, inner ones first, get a number to find them by.
export function numberLoops(info: FuncInfo): number[] {
    const ids: number[] = [];
    const visit = (s: Stmt): Stmt => {
        switch (s.k) {
            case "if": return { ...s, a: visit(s.a), b: s.b && visit(s.b) };
            case "while": case "do": case "switch": return { ...s, body: visit(s.body) };
            case "block": return { ...s, list: s.list.map(visit) };
            case "for": {
                const body = visit(s.body);
                ids.push(ids.length);
                return { ...s, body, id: ids.length - 1 };
            }
            default: return s;
        }
    };
    info.def.body = visit(info.def.body);
    return ids;
}

const walkers = new WeakSet<Sym>(); // the pointers made here

// Rewrites the loop with this number. With only, just the addresses of that
// group get a pointer. Returns how many groups there are, or 0 if the loop is
// left alone.
export function walkLoop(prog: Program, info: FuncInfo, id: number, only?: number): number {
    const { def } = info;
    let found: For | undefined;
    walkStmt(def.body, () => {}, (s) => void (s.k === "for" && s.id === id && (found = s)));
    if (!found) return 0;
    const loop = found;
    // No way in but from the top.
    let odd = false;
    const cases = new Set<string>();
    walkStmt(loop.body, () => {}, (s) => {
        if (s.k === "switch") for (const l of [...s.cases.map((c) => c.label), s.def]) if (l) cases.add(l);
        if (s.k === "asm" || s.k === "label") odd = true;
        if (s.k === "case" && !cases.has(s.label)) odd = true;
    });
    if (odd) return 0;

    const own = ownChanges(loop.body, prog);
    for (const e of [loop.c, loop.step]) {
        if (!e) continue;
        const x = ownChanges(e, prog);
        x.vars.forEach((s) => own.vars.add(s));
        own.memory ||= x.memory;
    }
    let calls = false;
    const called = changesOfCalls(prog, info);
    const inside = (e: Expr) => {
        if (e.k !== "call") return;
        calls = true;
        called(e).forEach((s) => own.vars.add(s));
    };
    walkStmt({ k: "for", c: loop.c, step: loop.step, body: loop.body }, inside);
    let pointed = reach.get(prog);
    if (!pointed) reach.set(prog, (pointed = reachable(prog)));

    const fixedVar = (e: Extract<Expr, { k: "sym" }>) => {
        const { s } = e;
        if (s.t.vol || e.t.vol || s.at !== undefined || own.vars.has(s)) return false;
        return (s.local ? !s.escaped && isScalar(s.t) : !pointed.has(s)) || (!own.memory && !calls);
    };
    const fixed = (e: Expr): boolean => {
        switch (e.k) {
            case "num": case "addr": return true;
            case "sym": return isScalar(e.t) && fixedVar(e);
            case "cast": case "neg": case "not": return isScalar(e.t) && fixed(e.e);
            case "bin": return (e.op !== "/" && e.op !== "%" ? true : e.r.k === "num" && e.r.v !== 0) && fixed(e.l) && fixed(e.r);
            default: return false;
        }
    };

    // A loop counter: a local that only the step changes, by the same amount on
    // every pass.
    const steps = stepsOf(loop.step);
    const known = bounds(def.body);
    const init = loop.init;
    let start = init;
    while (start?.k === "block") start = start.list.at(-1);
    const lone = (s?: Stmt): boolean => s?.k === "expr" || (s?.k === "block" && s.list.length === 1 && lone(s.list[0]));

    for (const step of steps) {
        const i = (step.l as Extract<Expr, { k: "sym" }>).s;
        if (!isWhole(step.l, i) || !i.local || i.escaped || i.t.vol || !isScalar(i.t) || sizeOf(i.t) > 2 || walkers.has(i)) continue;
        if (steps.filter((x) => isWhole(x.l, i)).length !== 1) continue;
        const stepWith = (x: Expr, e = loop.step!): Expr => (e === step ? x : e.k === "comma" ? { ...e, l: stepWith(x, e.l), r: stepWith(x, e.r) } : e);
        const other = stepWith(num(0));
        if ([ownChanges(loop.body, prog), loop.c && ownChanges(loop.c, prog), ownChanges(other, prog)].some((x) => x?.vars.has(i))) continue;
        const begins = start?.k === "expr" && start.e.k === "assign" && isWhole(start.e.l, i) ? start.e.r : undefined;
        const first = begins?.k === "num" ? begins.v : undefined;

        // e as k * i + parts + n, modulo 65536
        const line = (e: Expr): Line | undefined => {
            if (isWhole(e, i)) return { k: 1, parts: [], n: 0 };
            if (e.k === "num") return { k: 0, parts: [], n: e.v };
            if (e.k === "addr") return { k: 0, parts: [{ ...e, off: 0, t: UINT }], n: e.off };
            if (sizeOf(e.t) !== 2 || (e.t.k === "int" && e.t.bool)) return fixed(e) ? { k: 0, parts: [e], n: 0 } : undefined;
            if (e.k === "cast" && (sizeOf(e.e.t) === 2 || isWhole(e.e, i))) return line(e.e);
            if (e.k === "bin" && (e.op === "+" || e.op === "-")) {
                const a = line(e.l);
                const b = line(e.r);
                if (a && b && (e.op === "+" || !b.parts.length)) {
                    const m = e.op === "+" ? 1 : -1;
                    return { k: a.k + m * b.k, parts: [...a.parts, ...b.parts], n: a.n + m * b.n };
                }
            }
            if (fixed(e)) return { k: 0, parts: [e], n: 0 };
            if (e.k === "bin" && (e.op === "<<" || e.op === "*") && e.r.k === "num") {
                const a = line(e.l);
                const m = e.op === "*" ? e.r.v : e.r.v >= 0 && e.r.v < 16 ? 1 << e.r.v : 0;
                if (a) return { k: a.k * m, parts: a.parts.map((x) => binary("*", conv(x, UINT), num(m, UINT), UINT)), n: a.n * m };
            }
        };
        // The step: a number d, or by, which does not change in the loop.
        let by: Expr | undefined;
        let d: number | undefined;
        if (step.k === "inc") d = step.d;
        else {
            const x = line(step.r.k === "cast" && sizeOf(step.r.t) === 1 ? step.r.e : step.r);
            if (!x || (x.k & 0xffff) !== 1) continue;
            if (x.parts.length) by = binary("+", x.parts.map((y) => conv(y, UINT)).reduce((a, b) => binary("+", a, b, UINT)), num(x.n, UINT), UINT);
            else d = (x.n << 16) >> 16;
        }
        if (d === 0) continue;
        const pace: [number, number] = d !== undefined ? [d, d] : range(by!, known);
        if (!stays(i, pace, loop.c, first, known)) continue;

        interface Group { l: Line; p: Sym; }
        const groups = new Map<string, Group>();
        const names = new Map<Sym, number>();
        const key = (e: Expr): string =>
            JSON.stringify(e, (name, v) => {
                if (name !== "s") return name === "t" ? [sizeOf(v), isSigned(v)] : v;
                if (!names.has(v)) names.set(v, names.size);
                return names.get(v);
            });
        const seen: string[] = [];
        const moving = (e: Expr): Expr => {
            const l = line(e);
            if (!l || !(l.k & 0xffff) || sizeOf(e.t) !== 2) return e;
            const at = `${l.k & 0xffff} ${l.parts.map(key).sort().join(" ")}`;
            if (!seen.includes(at)) seen.push(at);
            if (only !== undefined && seen.indexOf(at) !== only) return e;
            let g = groups.get(at);
            if (!g) {
                const p: Sym = { name: "", asm: prog.unit.asmName(`_${def.sym.name}__p`), kind: "var", t: UINT, local: true, scope: loop.scope ?? [0, Infinity] };
                walkers.add(p);
                groups.set(at, (g = { l, p }));
            }
            return binary("+", varOf(g.p), num(l.n - g.l.n, UINT), UINT);
        };
        // Outermost addresses first: a[i] inside b[a[i]] is an address of its own.
        const rewrite = (e: Expr): Expr => {
            switch (e.k) {
                case "deref": {
                    const p = moving(e.p);
                    return p === e.p ? { ...e, p: rewrite(e.p) } : { ...e, p };
                }
                case "lop": case "copy": case "lcmp": {
                    const f = (x: Expr) => {
                        const p = sizeOf(x.t) === 2 ? moving(x) : x;
                        return p === x ? rewrite(x) : p;
                    };
                    return { ...e, l: f(e.l), r: e.r && f(e.r) } as Expr;
                }
                case "assign":
                    if (e.l.k === "sym" && walkers.has(e.l.s)) {
                        const r = moving(e.r);
                        if (r !== e.r) return { ...e, r };
                    }
            }
            return mapChildren(e, rewrite);
        };
        const every = (s: Stmt): Stmt => {
            switch (s.k) {
                case "expr": return { ...s, e: rewrite(s.e) };
                case "if": return { ...s, c: rewrite(s.c), a: every(s.a), b: s.b && every(s.b) };
                case "while": case "do": return { ...s, c: rewrite(s.c), body: every(s.body) };
                case "for": return { ...s, init: s.init && every(s.init), c: s.c && rewrite(s.c), step: s.step && rewrite(s.step), body: every(s.body) };
                case "block": return { ...s, list: s.list.map(every) };
                case "return": return { ...s, e: s.e && rewrite(s.e) };
                case "switch": return { ...s, e: rewrite(s.e), body: every(s.body) };
                default: return s;
            }
        };
        const body = every(loop.body);
        const c = loop.c && rewrite(loop.c);
        const rest = rewrite(other);
        if (!groups.size) continue;

        const set = (s: Sym, r: Expr): Stmt => ({ k: "expr", e: { k: "assign", t: s.t, l: varOf(s), r } });
        const base = ({ k, parts, n }: Line): Expr => {
            const at = first !== undefined ? num(first * k, UINT) : binary("*", conv(varOf(i), UINT), num(k, UINT), UINT);
            return binary("+", [...parts.map((x) => conv(clone(x), UINT)), at].reduce((a, b) => binary("+", a, b, UINT)), num(n, UINT), UINT);
        };
        const heads = [...groups.values()].map((g) => set(g.p, base(g.l)));
        const temp = (t: CType, name: string): Sym => {
            const s: Sym = { name: "", asm: prog.unit.asmName(`_${def.sym.name}__${name}`), kind: "var", t, local: true, scope: loop.scope ?? [0, Infinity] };
            def.locals.push(s);
            return s;
        };
        const moves = [...groups.values()].map((g): Expr => {
            const p = varOf(g.p);
            if (d !== undefined) return { k: "inc", t: UINT, l: p, d: ((g.l.k * d) << 16) >> 16, post: false };
            let far = binary("*", clone(by!), num(g.l.k, UINT), UINT);
            if (far.k !== "sym" && far.k !== "cast") {
                const s = temp(UINT, "d");
                heads.push(set(s, far));
                far = varOf(s);
            }
            return { k: "assign", t: UINT, l: p, r: binary("+", varOf(g.p), far, UINT) };
        });
        def.locals.push(...[...groups.values()].map((g) => g.p));

        const from = range(begins ? conv(begins, i.t) : varOf(i), known); // where i starts
        // Both ways to do without i need a test before the first pass, unless
        // it is known to be true: if (start < limit) do ... while (...).
        const entered = (list: Stmt[], again: Expr): Stmt | undefined => {
            if (c?.k !== "cmp") return;
            const enters = first !== undefined ? cmp(c.op, num(first, c.l.t), clone(c.r)) : clone(c);
            if (enters.k === "num" && !enters.v) return;
            const all = moves.reduce((l: Expr | undefined, r) => comma(l, r), undefined);
            const run: Stmt = { k: "block", list: [...heads, ...list, { k: "do", c: comma(all, again), body }] };
            const guarded: Stmt = enters.k === "num" ? run : { k: "if", c: enters, a: run };
            return first !== undefined && lone(init) ? guarded : { k: "block", list: [...(init ? [init] : []), guarded] };
        };
        const limited = (): Expr | undefined => (c?.k === "cmp" && isWhole(wide(c.l), i) && !hasEffects(c.r) && fixed(c.r) && !mentions(c.r, i) && sizeOf(c.r.t) <= 2 ? c.r : undefined);
        // i only counts the passes: n = passes; do ... while (--n).
        const countdown = (): Stmt | undefined => {
            const limit = limited();
            if (!limit || c?.k !== "cmp" || d === undefined || d < 1) return;
            const [lo] = from;
            const [low, high] = range(limit, known);
            if (d > 1 && (limit.k !== "num" || first === undefined)) return;
            // "!=" must not run past the limit
            if (c.op === "!=" ? d !== 1 || low < 0 || first === undefined || (limit.k === "num" ? limit.v < first : first !== 0) : c.op !== "<") return;
            if (lo < 0) return;
            const start = first !== undefined ? num(first, UINT) : conv(varOf(i), UINT);
            const passes = d > 1 ? num(Math.ceil((high - lo) / d), UINT) : binary("-", conv(clone(limit), UINT), start, UINT);
            const exact = passes.k === "num" ? passes.v : undefined;
            const t = (exact ?? high - lo + 1) <= 256 ? U8 : UINT;
            const n = temp(t, "n");
            return entered([set(n, conv(passes, t))], { k: "inc", t, l: varOf(n), d: -1, post: false });
        };
        // The pointer itself meets the end: do ... while (p < end). Neither it nor
        // the end may pass 65535, so the array must lie at a known place and the
        // step have a limit.
        const race = (): Stmt | undefined => {
            const limit = limited();
            if (!limit || c?.k !== "cmp" || c.op !== "<" || pace[0] < 1) return;
            const [lo] = from;
            const [, high] = range(limit, known);
            for (const { l, p } of groups.values()) {
                const k = (l.k << 16) >> 16;
                const at = l.parts[0];
                if (k < 1 || l.parts.length !== 1 || at.k !== "addr" || at.s.kind !== "var" || lo < 0 || l.n + k * lo < 0) continue;
                const top = at.s.at !== undefined ? at.s.at : prog.top;
                if (top + l.n + k * (high - 1 + pace[1]) > 0xffff || top + l.n + k * high > 0xffff) continue;
                const end = binary("+", clone(at), binary("+", binary("*", conv(clone(limit), UINT), num(k, UINT), UINT), num(l.n, UINT), UINT), UINT);
                if (end.k === "addr") return entered([], { k: "cmp", op: "<", l: varOf(p), r: end, t: INT });
                const e = temp(UINT, "e");
                return entered([set(e, end)], { k: "cmp", op: "<", l: varOf(p), r: varOf(e), t: INT });
            }
        };

        const idle = loop.step === step && !mentions(body, i) && deadAfter(def.body, loop, i);
        const idleBeside = idle || (!mentions(body, i) && !mentions(rest, i) && deadAfter(def.body, loop, i));
        let made = idle ? countdown() ?? race() : undefined;
        if (!made) {
            // The step in its old place, with the pointers moving beside it.
            const unused = idleBeside && !(c && mentions(c, i));
            const along = moves.reduce((l: Expr | undefined, r) => comma(l, r), unused ? undefined : { ...step })!;
            const s: Stmt = { ...loop, c, step: rewrite(stepWith(along)), body };
            // A constant start is known before i is set, and is seen better there.
            made = { k: "block", list: first !== undefined && lone(init) ? [...heads, { ...s, init: unused ? undefined : init }] : [...(init ? [init] : []), ...heads, { ...s, init: undefined }] };
        }
        const result = made;
        const swap = (s: Stmt): Stmt => {
            if (s === loop) return result;
            switch (s.k) {
                case "if": return { ...s, a: swap(s.a), b: s.b && swap(s.b) };
                case "while": case "do": case "for": case "switch": return { ...s, body: swap(s.body) };
                case "block": return { ...s, list: s.list.map(swap) };
                default: return s;
            }
        };
        def.body = swap(def.body);
        return seen.length;
    }
    return 0;
}
