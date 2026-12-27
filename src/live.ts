// Which local variables are needed at the same time? Two that never are can
// share a register. Works on whole expressions: everything an expression
// mentions, and everything needed after it, is taken to be needed together.
import { children, isScalar, sizeOf, walkExpr, walkStmt, type Expr, type FuncDef, type Stmt, type Sym } from "./ast.ts";

interface Node {
    uses: Set<Sym>; // read, or perhaps not written
    sets: Set<Sym>; // always given a new value before any use
    next: Node[];
    live: Set<Sym>; // needed after it
}

// Returns undefined when it cannot tell.
export function conflicts(def: FuncDef): ((a: Sym, b: Sym) => boolean) | undefined {
    let asm = false;
    walkStmt(def.body, () => {}, (s) => void (asm ||= s.k === "asm"));
    if (asm) return;
    const vars = new Set(def.locals.filter((s) => !s.escaped && isScalar(s.t) && sizeOf(s.t) <= 2));
    const nodes: Node[] = [];
    const node = (next: Node[] = [], e?: Expr): Node => {
        const n: Node = { uses: new Set(), sets: new Set(), next, live: new Set() };
        // Only assignments that always happen, in order, count as new values.
        const visit = (x: Expr): void => {
            if (x.k === "assign" && x.l.k === "sym" && vars.has(x.l.s) && x.l.off === 0 && sizeOf(x.l.t) === sizeOf(x.l.s.t)) {
                visit(x.r);
                if (!n.uses.has(x.l.s)) n.sets.add(x.l.s);
                return;
            }
            if (x.k === "land" || x.k === "lor" || x.k === "sel") return perhaps(x);
            if ((x.k === "sym" || x.k === "addr") && vars.has(x.s) && !n.sets.has(x.s)) n.uses.add(x.s);
            children(x).forEach(visit);
        };
        const perhaps = (x: Expr) => walkExpr(x, (y) => void ((y.k === "sym" || y.k === "addr") && vars.has(y.s) && !n.sets.has(y.s) && n.uses.add(y.s)));
        if (e) visit(e);
        nodes.push(n);
        return n;
    };
    const labels = new Map<string, Node>();
    const at = (name: string) => labels.get(name) ?? labels.set(name, node()).get(name)!;
    const entry = (name: string, next: Node) => {
        const n = at(name);
        n.next = [next];
        return n;
    };
    const end = node();
    // The first node of s, when next follows it.
    const flow = (s: Stmt | undefined, next: Node, brk: Node, cont: Node): Node => {
        if (!s) return next;
        switch (s.k) {
            case "expr": return node([next], s.e);
            case "block": return s.list.reduceRight((n, x) => flow(x, n, brk, cont), next);
            case "if": return node([flow(s.a, next, brk, cont), flow(s.b, next, brk, cont)], s.c);
            case "while": {
                const test = node([next], s.c);
                test.next.push(flow(s.body, test, next, test));
                return test;
            }
            case "do": {
                const test = node([next], s.c);
                const top = flow(s.body, test, next, test);
                test.next.push(top);
                return top;
            }
            case "for": {
                const test = node([next], s.c);
                const step = node([test], s.step);
                test.next.push(flow(s.body, step, next, step));
                return flow(s.init, test, brk, cont);
            }
            case "return": return node([end], s.e);
            case "break": return brk;
            case "continue": return cont;
            case "goto": return at(s.name);
            case "label": return entry(s.name, next);
            case "case": return entry(s.label, next);
            case "switch": {
                flow(s.body, next, next, cont);
                return node([...s.cases.map((c) => at(c.label)), s.def ? at(s.def) : next], s.e);
            }
            default: return next;
        }
    };
    const start = node([flow(def.body, end, end, end)]);
    for (let again = true; again; ) {
        again = false;
        for (let k = 0; k < nodes.length; k++) {
            const n = nodes[k];
            const size = n.live.size;
            for (const m of n.next) {
                m.uses.forEach((v) => n.live.add(v));
                m.live.forEach((v) => m.sets.has(v) || n.live.add(v));
            }
            if (n.live.size !== size) again = true;
        }
    }
    const pairs = new Map<Sym, Set<Sym>>();
    const together = (list: Set<Sym>) => {
        for (const v of list) {
            const p = pairs.get(v) ?? pairs.set(v, new Set()).get(v)!;
            list.forEach((x) => p.add(x));
        }
    };
    for (const n of nodes) together(new Set([...n.uses, ...n.sets, ...n.live]));
    // What the start of the function stores: the parameters, and what the code
    // generator sets by itself, which looks like a use of an unset variable.
    together(new Set([...def.params, ...start.live]));
    return (a, b) => pairs.get(a)?.has(b) ?? false;
}
