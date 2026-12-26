import type { Mem } from "./ins.ts";

// ---------------------------------------------------------------- types

export interface Field {
    name: string;
    t: CType;
    off: number;
}
export interface Param {
    name?: string;
    t: CType;
    reg?: string; // __reg(x)
}
export type CType = { vol?: boolean; konst?: boolean } & (
    | { k: "void" }
    | { k: "int"; size: 1 | 2; signed: boolean; bool?: boolean }
    | { k: "ptr"; to: CType }
    | { k: "arr"; of: CType; n: number } // n < 0: size not known yet
    | { k: "struct"; tag: { name: string; fields?: Field[]; size: number; union: boolean } }
    | { k: "func"; ret: CType; params: Param[]; variadic?: boolean; old?: boolean; at?: number; clobbers?: number; returns?: string }
);
export type FuncType = Extract<CType, { k: "func" }>;

export const VOID: CType = { k: "void" };
export const U8: CType = { k: "int", size: 1, signed: false };
export const I8: CType = { k: "int", size: 1, signed: true };
export const INT: CType = { k: "int", size: 2, signed: true };
export const UINT: CType = { k: "int", size: 2, signed: false };
export const BOOL: CType = { k: "int", size: 1, signed: false, bool: true };
export const ptr = (to: CType): CType => ({ k: "ptr", to });

export function sizeOf(t: CType): number {
    switch (t.k) {
        case "int": return t.size;
        case "ptr": return 2;
        case "arr": return sizeOf(t.of) * Math.max(t.n, 0);
        case "struct": return t.tag.size;
        case "func": return 2;
        default: return 1; // void: pointer arithmetic on void* counts bytes
    }
}
export const isScalar = (t: CType) => t.k === "int" || t.k === "ptr";
export const isSigned = (t: CType) => t.k === "int" && t.signed;

export function typeName(t: CType): string {
    switch (t.k) {
        case "void": return "void";
        case "int": return t.bool ? "bool" : t.size === 1 ? (t.signed ? "signed char" : "char") : t.signed ? "int" : "unsigned";
        case "ptr": return typeName(t.to) + "*";
        case "arr": return `${typeName(t.of)}[${t.n < 0 ? "" : t.n}]`;
        case "struct": return `${t.tag.union ? "union" : "struct"} ${t.tag.name}`;
        case "func": return `${typeName(t.ret)}(${t.params.map((p) => typeName(p.t)).join(", ")})`;
    }
}

// ---------------------------------------------------------------- symbols

export interface DataItem {
    off: number;
    size: 1 | 2;
    n: number;
    sym?: Sym;
}
export interface Sym {
    name: string;
    asm: string; // label in the generated source
    kind: "var" | "func" | "enum" | "typedef";
    t: CType;
    v?: number; // enum constant
    local?: boolean; // lives in a function's static frame
    param?: boolean;
    at?: number; // fixed address
    align?: number;
    init?: DataItem[];
    defined?: boolean;
    def?: FuncDef;
    printf?: boolean;
    naked?: boolean;
    helper?: string; // runtime helper source
    // Filled in by analysis.
    escaped?: boolean; // the address is taken, or it is an aggregate
    onStack?: { fp: Sym; off: number }; // recursive functions: lives on the CPU stack
    addressTaken?: boolean; // functions
    narrow?: number; // a 16-bit loop counter whose values fit 0..narrow
    scope?: [number, number];
}
export interface FuncDef {
    sym: Sym;
    params: Sym[];
    locals: Sym[];
    body: Stmt;
    file: string;
    line: number;
    usesBC?: boolean; // reads or writes B, C or BC as register variables
}

// ---------------------------------------------------------------- expressions

export type BinOp = "+" | "-" | "*" | "/" | "%" | "&" | "|" | "^" | "<<" | ">>";
export type CmpOp = "==" | "!=" | "<" | "<=" | ">" | ">=";
export type Expr = { t: CType } & (
    | { k: "num"; v: number }
    | { k: "sym"; s: Sym; off: number } // object at a known address
    | { k: "addr"; s: Sym; off: number } // its address
    | { k: "deref"; p: Expr }
    | { k: "reg"; r: string }
    | { k: "bin"; op: BinOp; l: Expr; r: Expr }
    | { k: "cmp"; op: CmpOp; l: Expr; r: Expr }
    | { k: "neg" | "not" | "lnot" | "cast"; e: Expr }
    | { k: "land" | "lor" | "comma"; l: Expr; r: Expr }
    | { k: "sel"; c: Expr; a: Expr; b: Expr }
    | { k: "assign"; l: Expr; r: Expr }
    | { k: "rmw"; op: BinOp; l: Expr; r: Expr; ct: CType } // l op= r, computed in type ct
    | { k: "inc"; l: Expr; d: number; post: boolean }
    | { k: "call"; f?: Sym; p?: Expr; ft: FuncType; args: Expr[] }
    | { k: "copy"; l: Expr; r: Expr; n: number } // memcpy between addresses
    | { k: "divmod"; l: Expr; r: Expr; q: Expr; m: Expr } // q = l / r and m = l % r, unsigned; made by lower.ts
);

export type Stmt =
    | { k: "expr"; e: Expr }
    | { k: "if"; c: Expr; a: Stmt; b?: Stmt }
    | { k: "while"; c: Expr; body: Stmt }
    | { k: "do"; c: Expr; body: Stmt }
    | { k: "for"; init?: Stmt; c?: Expr; step?: Expr; body: Stmt }
    | { k: "block"; list: Stmt[] }
    | { k: "return"; e?: Expr }
    | { k: "break" | "continue" }
    | { k: "goto" | "label"; name: string }
    | { k: "switch"; e: Expr; body: Stmt; cases: { v: number; label: string }[]; def?: string }
    | { k: "case"; label: string }
    | { k: "asm"; text: string; args: Expr[]; file: string; line: number };

export function wrap(v: number, t: CType): number {
    if (t.k === "int" && t.size === 1) return t.signed ? ((v & 0xff) ^ 0x80) - 0x80 : v & 0xff;
    if (isSigned(t)) return ((v & 0xffff) ^ 0x8000) - 0x8000;
    return v & 0xffff;
}
export const num = (v: number, t: CType = INT): Expr => ({ k: "num", t, v: wrap(v, t) });

export const symSize = (s: Sym): number => (s.narrow !== undefined ? 1 : sizeOf(s.t));
export const memOf = (e: Extract<Expr, { k: "sym" }>): Mem => ({
    ...(e.s.at !== undefined ? { n: (e.s.at + e.off) & 0xffff } : { sym: e.s.asm, n: e.off }),
    size: e.s.narrow !== undefined || sizeOf(e.t) === 1 ? 1 : 2,
    ...(e.t.vol || e.s.t.vol || e.s.at !== undefined ? { vol: true } : {}),
});

// The interval of values e can take, in its own type.
export function range(e: Expr): [number, number] {
    const t = e.t;
    const full: [number, number] =
        t.k === "int" ? (t.bool ? [0, 1] : t.size === 1 ? (t.signed ? [-128, 127] : [0, 255]) : t.signed ? [-32768, 32767] : [0, 65535]) : [0, 65535];
    const fit = (lo: number, hi: number): [number, number] => (lo >= full[0] && hi <= full[1] ? [lo, hi] : full);
    switch (e.k) {
        case "num": return [e.v, e.v];
        case "sym": return e.s.narrow !== undefined ? [0, e.s.narrow] : full;
        case "cast": return fit(...range(e.e));
        case "cmp":
        case "lnot":
        case "land":
        case "lor": return [0, 1];
        case "comma": return fit(...range(e.r));
        case "sel": {
            const [a, b] = range(e.a);
            const [c, d] = range(e.b);
            return fit(Math.min(a, c), Math.max(b, d));
        }
        case "neg": {
            const [a, b] = range(e.e);
            return fit(-b, -a);
        }
        case "bin": {
            const [a, b] = range(e.l);
            const [c, d] = range(e.r);
            switch (e.op) {
                case "+": return fit(a + c, b + d);
                case "-": return fit(a - d, b - c);
                case "*": {
                    const p = [a * c, a * d, b * c, b * d];
                    return fit(Math.min(...p), Math.max(...p));
                }
                case "&":
                    if (c >= 0 && a >= 0) return [0, Math.min(b, d)];
                    if (c >= 0) return [0, d];
                    if (a >= 0) return [0, b];
                    return full;
                case "|":
                case "^": {
                    if (a < 0 || c < 0) return full;
                    let m = 1;
                    while (m <= Math.max(b, d)) m *= 2;
                    return fit(0, m - 1);
                }
                case "<<": return c === d && c >= 0 && c < 16 && a >= 0 ? fit(a << c, b * 2 ** c) : full;
                case ">>": return a >= 0 ? (c === d && c >= 0 && c < 16 ? [a >> c, b >> c] : [0, b]) : full;
                case "/": return a >= 0 && c > 0 ? [Math.floor(a / d), Math.floor(b / c)] : full;
                case "%": return a >= 0 && c > 0 ? [0, Math.min(b, d - 1)] : full;
            }
        }
    }
    return full;
}

export function children(e: Expr): Expr[] {
    switch (e.k) {
        case "deref": return [e.p];
        case "bin": case "cmp": case "land": case "lor": case "comma": case "assign": case "rmw": case "copy": return [e.l, e.r];
        case "neg": case "not": case "lnot": case "cast": return [e.e];
        case "sel": return [e.c, e.a, e.b];
        case "divmod": return [e.l, e.r, e.q, e.m];
        case "inc": return [e.l];
        case "call": return e.p ? [e.p, ...e.args] : e.args;
        default: return [];
    }
}
export function mapExpr(e: Expr, f: (e: Expr) => Expr): Expr {
    const m = (x: Expr) => mapExpr(x, f);
    let n: Expr = e;
    switch (e.k) {
        case "deref": n = { ...e, p: m(e.p) }; break;
        case "bin": case "cmp": case "land": case "lor": case "comma": case "assign": case "rmw": case "copy": n = { ...e, l: m(e.l), r: m(e.r) }; break;
        case "neg": case "not": case "lnot": case "cast": n = { ...e, e: m(e.e) }; break;
        case "sel": n = { ...e, c: m(e.c), a: m(e.a), b: m(e.b) }; break;
        case "divmod": n = { ...e, l: m(e.l), r: m(e.r), q: m(e.q), m: m(e.m) }; break;
        case "inc": n = { ...e, l: m(e.l) }; break;
        case "call": n = { ...e, p: e.p && m(e.p), args: e.args.map(m) }; break;
        default: n = { ...e };
    }
    return f(n);
}
export function walkExpr(e: Expr, f: (e: Expr) => void) {
    f(e);
    for (const c of children(e)) walkExpr(c, f);
}
export function walkStmt(s: Stmt | undefined, onExpr: (e: Expr) => void, onStmt?: (s: Stmt) => void) {
    if (!s) return;
    onStmt?.(s);
    const x = (e?: Expr) => e && walkExpr(e, onExpr);
    switch (s.k) {
        case "expr": x(s.e); break;
        case "if": x(s.c); walkStmt(s.a, onExpr, onStmt); walkStmt(s.b, onExpr, onStmt); break;
        case "while": case "do": x(s.c); walkStmt(s.body, onExpr, onStmt); break;
        case "for": walkStmt(s.init, onExpr, onStmt); x(s.c); x(s.step); walkStmt(s.body, onExpr, onStmt); break;
        case "block": s.list.forEach((y) => walkStmt(y, onExpr, onStmt)); break;
        case "return": x(s.e); break;
        case "switch": x(s.e); walkStmt(s.body, onExpr, onStmt); break;
        case "asm": s.args.forEach(x); break;
    }
}
export function mapStmt(s: Stmt, f: (e: Expr) => Expr): Stmt {
    const x = (e: Expr) => mapExpr(e, f);
    const m = (y: Stmt) => mapStmt(y, f);
    switch (s.k) {
        case "expr": return { ...s, e: x(s.e) };
        case "if": return { ...s, c: x(s.c), a: m(s.a), b: s.b && m(s.b) };
        case "while": case "do": return { ...s, c: x(s.c), body: m(s.body) };
        case "for": return { ...s, init: s.init && m(s.init), c: s.c && x(s.c), step: s.step && x(s.step), body: m(s.body) };
        case "block": return { ...s, list: s.list.map(m) };
        case "return": return { ...s, e: s.e && x(s.e) };
        case "switch": return { ...s, e: x(s.e), body: m(s.body) };
        case "asm": return { ...s, args: s.args.map(x) };
        default: return s;
    }
}
const effectful = new Set(["assign", "rmw", "inc", "call", "copy", "divmod"]);
export function hasEffects(e: Expr): boolean {
    // Reading a volatile object or a hardware register is an effect.
    if (e.k === "sym" && (e.t.vol || (e.s.at !== undefined && isScalar(e.s.t)))) return true;
    return effectful.has(e.k) || !!(e.t.vol && e.k === "deref") || children(e).some(hasEffects);
}

// ---------------------------------------------------------------- typed construction with folding

export function conv(e: Expr, t: CType): Expr {
    if (t.k === "int" && t.bool) return e.t.k === "int" && e.t.bool ? e : { k: "cast", t, e: cmp("!=", e, num(0, e.t.k === "ptr" ? UINT : e.t)) };
    if (e.k === "num") return num(e.v, t);
    if (e.k === "addr" && sizeOf(t) === 2) return { ...e, t };
    if (sizeOf(e.t) === 2 && sizeOf(t) === 2 && e.k === "cast" && sizeOf(e.e.t) === 2) return { k: "cast", t, e: e.e };
    if (e.t.k === "int" && t.k === "int" && e.t.size === t.size && e.t.signed === t.signed) return e;
    return { k: "cast", t, e };
}

export function binary(op: BinOp, l: Expr, r: Expr, t: CType): Expr {
    if (l.k === "num" && r.k === "num") {
        const a = l.v;
        const b = r.v;
        const n = b & 0xffff;
        switch (op) {
            case "+": return num(a + b, t);
            case "-": return num(a - b, t);
            case "*": return num(Math.imul(a, b), t);
            case "&": return num(a & b, t);
            case "|": return num(a | b, t);
            case "^": return num(a ^ b, t);
            case "<<": return num(n > 15 ? 0 : a << n, t);
            case ">>": return num(n > 15 ? (a < 0 ? -1 : 0) : a >> n, t);
            case "/": if (b) return num(Math.trunc(a / b), t); break;
            case "%": if (b) return num(a % b, t); break;
        }
    }
    // Constants go to the right.
    if (l.k === "num" && "+*&|^".includes(op)) [l, r] = [r, l];
    if (op === "-" && r.k === "num") return binary("+", l, num(-r.v, INT), t);
    if (op === "+" && l.k !== "addr" && r.k === "addr") [l, r] = [r, l];
    if (op === "+") {
        if (r.k === "num") {
            if (r.v === 0) return conv(l, t);
            if (l.k === "addr") return { ...l, t, off: l.off + r.v };
            const x = strip(l);
            if (x.k === "bin" && x.op === "+" && x.r.k === "num") return binary("+", x.l, num(x.r.v + r.v), t);
        } else {
            // (x + k) + y -> (x + y) + k; constants end up outermost
            const a = strip(l);
            const b = strip(r);
            if (b.k === "bin" && b.op === "+" && b.r.k === "num") return binary("+", binary("+", l, b.l, t), b.r, t);
            if (a.k === "bin" && a.op === "+" && a.r.k === "num") return binary("+", binary("+", a.l, r, t), a.r, t);
        }
    }
    if (r.k === "num") {
        const u = r.v & 0xffff;
        if (op === "*") {
            if (u === 0) return hasEffects(l) ? { k: "comma", l, r: num(0, t), t } : num(0, t);
            if (u === 1) return conv(l, t);
            const x = strip(l);
            if (x.k === "bin" && x.op === "+" && x.r.k === "num") return binary("+", binary("*", x.l, r, t), num(x.r.v * r.v), t);
            if (x.k === "bin" && x.op === "*" && x.r.k === "num") return binary("*", x.l, num(Math.imul(x.r.v, r.v)), t);
            if ((u & (u - 1)) === 0) return binary("<<", l, num(Math.log2(u)), t);
        }
        if (op === "<<" || op === ">>") {
            if (u === 0) return conv(l, t);
            if (op === "<<" && u > 15 && !hasEffects(l)) return num(0, t);
        }
        if ((op === "/" || op === "%") && r.v > 0 && (range(l)[0] >= 0 || !isSigned(t)) && (u & (u - 1)) === 0)
            return op === "/" ? binary(">>", l, num(Math.log2(u)), t) : binary("&", l, num(u - 1), t);
        if (op === "&") {
            if (u === 0 && !hasEffects(l)) return num(0, t);
            const [a, b] = range(l);
            if (u === 0xffff || (a >= 0 && ((u + 1) & u) === 0 && b <= u)) return conv(l, t);
        }
        if ((op === "|" || op === "^") && u === 0) return conv(l, t);
        if (op === "/" && r.v === 1) return conv(l, t);
    }
    return { k: "bin", op, l, r, t };
}
// Looks through conversions that do not change any bit of a 16-bit value.
export function strip(e: Expr): Expr {
    while (e.k === "cast" && sizeOf(e.t) === 2 && sizeOf(e.e.t) === 2 && !(e.t.k === "int" && e.t.bool)) e = e.e;
    return e;
}

const swapped: Record<CmpOp, CmpOp> = { "==": "==", "!=": "!=", "<": ">", ">": "<", "<=": ">=", ">=": "<=" };
export const negated: Record<CmpOp, CmpOp> = { "==": "!=", "!=": "==", "<": ">=", ">=": "<", ">": "<=", "<=": ">" };
// Both operands already have a common type.
export function cmp(op: CmpOp, l: Expr, r: Expr): Expr {
    if (l.k === "num" && r.k !== "num") return cmp(swapped[op], r, l);
    const [a, b] = range(l);
    const [c, d] = range(r);
    if (!hasEffects(l) && !hasEffects(r)) {
        const yes = num(1);
        const no = num(0);
        if (b < c) return op === "<" || op === "<=" || op === "!=" ? yes : no;
        if (a > d) return op === ">" || op === ">=" || op === "!=" ? yes : no;
        if (b <= c && op === "<=") return yes;
        if (b <= c && op === ">") return no;
        if (a >= d && op === ">=") return yes;
        if (a >= d && op === "<") return no;
        if (a === b && c === d && a === c) return op === "==" || op === "<=" || op === ">=" ? yes : no;
    }
    // x > k is x >= k+1
    if (r.k === "num") {
        if (op === ">" && r.v < 32767) return cmp(">=", l, { ...r, v: r.v + 1 });
        if (op === "<=" && r.v < 32767) return cmp("<", l, { ...r, v: r.v + 1 });
        if (op === ">=" && r.v === 1 && a >= 0) return cmp("!=", l, { ...r, v: 0 });
        if (op === "<" && r.v === 1 && a >= 0) return cmp("==", l, { ...r, v: 0 });
        // a comparison compared with 0
        const x = l.k === "cast" ? l.e : l;
        if (r.v === 0 && (op === "!=" || op === "==") && (x.k === "cmp" || x.k === "land" || x.k === "lor" || x.k === "lnot")) return op === "!=" ? x : lnot(x);
    }
    return { k: "cmp", op, l, r, t: INT };
}
export function lnot(e: Expr): Expr {
    if (e.k === "num") return num(e.v ? 0 : 1);
    if (e.k === "cmp") return { ...e, op: negated[e.op] };
    if (e.k === "lnot" && (e.e.k === "cmp" || e.e.k === "land" || e.e.k === "lor")) return e.e;
    return { k: "lnot", e, t: INT };
}
