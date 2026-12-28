// Code selection. For every expression the generator builds the plausible
// instruction sequences, checks from their register effects which of them are
// valid, and keeps the cheapest.
import {
    UINT, binary, children, conv, hasEffects, memOf, negated, num, range, sizeOf, symSize, type CType, type CmpOp, type Expr, type FuncType, type Stmt, type Sym,
} from "./ast.ts";
import {
    A, ALL, ARGS, BC, CY, D, DE, E, FLAGS, HL, alui, clobbers, cost, effects, exposed, hex, immText, ins, isCondJump, jump, label, lxi, mov, mvi,
    placeMask, regMask, type Imm, type Ins, type Mem,
} from "./ins.ts";
import { CError } from "./lexer.ts";
import type { FuncInfo, Program } from "./lower.ts";

export type Frag = Ins[];
export type Alloc = Map<Sym, "b" | "c" | "bc">;
// Thrown when a register allocation cannot be honoured.
export class RejectAlloc extends Error {}

export interface FuncCode {
    info: FuncInfo;
    code: Ins[];
    defs: number;
    slots: Map<string, number>;
    tables: { label: string; targets: string[] }[];
    alloc: Alloc;
}
export type Place = { r: string } | { slot: Sym | undefined };

const byteOrder = ["a", "e", "c", "l", "d", "b"];
const wordOrder = ["hl", "de", "bc"];

// The calling convention: the first byte goes in A, the next ones in E and C;
// words go in HL, DE and BC; what does not fit goes to static slots.
export function places(ft: FuncType, f?: Sym): Place[] {
    let used = 0;
    for (const p of ft.params) if (p.reg) used |= placeMask[p.reg];
    return ft.params.map((p, n) => {
        if (p.reg) return { r: p.reg };
        const r = (sizeOf(p.t) === 1 ? byteOrder.slice(0, 3) : wordOrder).find((x) => !(placeMask[x] & used));
        if (!r) return { slot: f?.def?.params[n] };
        used |= placeMask[r];
        return { r };
    });
}
export function resultPlace(ft: FuncType): string | undefined {
    if (ft.ret.k === "void") return undefined;
    if (ft.wide) return "dehl"; // a long: the high word in DE, the low one in HL
    return ft.returns ?? (sizeOf(ft.ret) === 1 ? "a" : "hl");
}

const ALU: Record<string, { reg: string; imm: string; comm: boolean }> = {
    "+": { reg: "add", imm: "adi", comm: true }, "-": { reg: "sub", imm: "sui", comm: false }, "&": { reg: "ana", imm: "ani", comm: true },
    "|": { reg: "ora", imm: "ori", comm: true }, "^": { reg: "xra", imm: "xri", comm: true }, cmp: { reg: "cmp", imm: "cpi", comm: false },
};
const helperInfo: Record<string, { uses: number; defs: number; extra: number }> = {
    __mul: { uses: HL | DE, defs: A | HL | FLAGS, extra: 500 },
    __mul8: { uses: A | DE, defs: A | DE | HL | FLAGS, extra: 300 },
    __udiv: { uses: HL | DE, defs: A | DE | HL | FLAGS, extra: 750 },
    __sdiv: { uses: HL | DE, defs: A | DE | HL | FLAGS, extra: 850 },
    __smod: { uses: HL | DE, defs: A | DE | HL | FLAGS, extra: 850 },
    __sdivmod: { uses: HL | DE, defs: A | DE | HL | FLAGS, extra: 900 },
    __div8: { uses: A | E, defs: A | D | FLAGS, extra: 400 },
    __shl: { uses: HL | A, defs: A | HL | FLAGS, extra: 80 },
    __shr: { uses: HL | A, defs: A | HL | E | FLAGS, extra: 200 },
    __sar: { uses: HL | A, defs: A | HL | E | FLAGS, extra: 220 },
    __shl8: { uses: A | E, defs: A | E | FLAGS, extra: 80 },
    __shr8: { uses: A | E, defs: A | E | FLAGS, extra: 100 },
    __scmp: { uses: HL | DE, defs: A | FLAGS, extra: 40 },
    __copy: { uses: HL | DE | BC, defs: A | BC | DE | HL | FLAGS, extra: 500 },
    __mulw: { uses: HL | DE, defs: A | DE | HL | FLAGS, extra: 900 },
    __mulsw: { uses: HL | DE, defs: A | DE | HL | FLAGS, extra: 1050 },
};
// 32-bit helpers: the address of the left operand in HL, that of the right one
// in DE (or a word in DE, or a shift count in A). They keep BC.
const longHelper: Record<string, { name: string; r?: "word" | "count"; extra: number }> = {
    "+": { name: "__ladd", extra: 130 }, "-": { name: "__lsub", extra: 130 }, "&": { name: "__land", extra: 130 }, "|": { name: "__lor", extra: 130 }, "^": { name: "__lxor", extra: 130 },
    "+w": { name: "__laddw", r: "word", extra: 60 }, "-w": { name: "__lsubw", r: "word", extra: 60 }, "++": { name: "__linc", extra: 20 }, "--": { name: "__ldec", extra: 40 },
    "*": { name: "__lmul", extra: 2000 }, "/": { name: "__lsdiv", extra: 3000 }, "%": { name: "__lsmod", extra: 3000 }, "u/": { name: "__ludiv", extra: 2500 }, "u%": { name: "__lumod", extra: 2500 },
    "/r": { name: "__lsdivr", extra: 3100 }, "u/r": { name: "__ludivr", extra: 2550 }, // the remainder goes to __ld
    "<<": { name: "__lshl", r: "count", extra: 400 }, ">>": { name: "__lsar", r: "count", extra: 400 }, "u>>": { name: "__lshr", r: "count", extra: 400 },
    neg: { name: "__lneg", extra: 110 }, not: { name: "__lnot", extra: 90 },
};
const helper = (name: string): Ins => ({ op: "call", to: name, pure: name !== "__copy", ...helperInfo[name] });
const NOBC = ~BC;

const fits8 = (e: Expr) => {
    const [a, b] = range(e);
    return a >= 0 && b <= 255;
};
const byteWindow = (...es: Expr[]) => es.every(fits8) || es.every((e) => range(e)[0] >= -128 && range(e)[1] <= 127);
const isBoolCast = (e: Expr) => e.k === "cast" && e.t.k === "int" && !!e.t.bool;
// The low byte does not depend on integer conversions.
const peel = (e: Expr): Expr => {
    while (e.k === "cast" && !isBoolCast(e) && e.t.k !== "void") e = e.e;
    return e;
};
// Conversions between 16-bit types change nothing.
const peel16 = (e: Expr): Expr => {
    while (e.k === "cast" && sizeOf(e.t) === 2 && sizeOf(e.e.t) === 2) e = e.e;
    return e;
};
const size1 = (e: Expr) => (e.k === "sym" ? e.s.narrow !== undefined || sizeOf(e.t) === 1 : sizeOf(e.t) === 1);

let labelCount = 0;
export const newLabel = () => "l_" + ++labelCount;
export const resetLabels = () => void (labelCount = 0);

export class Gen {
    private memo8 = new Map<Expr, Frag>();
    private memo16 = new Map<Expr, Frag>();
    private weight = 1;
    private breaks: string[] = [];
    private continues: string[] = [];
    private saveIds = 0;
    private allocMask = 0;
    private pins = 0;
    private exit = "";
    private asmBlocks = 0;
    private cases = new Map<string, string>();
    tables: { label: string; targets: string[] }[] = [];
    readonly def;
    readonly ft: FuncType;
    readonly slots = new Map<string, number>();

    constructor(private prog: Program, private info: FuncInfo, private alloc: Alloc, private compiled: Map<Sym, FuncCode>) {
        this.def = info.def;
        this.ft = info.sym.t as FuncType;
        for (const r of alloc.values()) this.allocMask |= placeMask[r];
        for (const s of this.def.locals) if (!s.escaped && !alloc.has(s)) this.slots.set(s.asm, symSize(s));
    }

    private fail(m: string): never {
        throw new CError(m, this.def.file, this.def.line);
    }

    // ------------------------------------------------------------ choosing

    private best(list: (Frag | false | undefined | null)[]): Frag {
        let b: Frag | undefined;
        let bc = Infinity;
        for (const x of list) {
            if (!x) continue;
            const c = cost(x);
            if (c < bc) (b = x), (bc = c);
        }
        return b ?? this.fail("internal error: an expression is too complex for the registers");
    }
    // May y run after x without losing registers y reads (register variables)?
    private after(x: Frag, y: Frag) {
        return (clobbers(x) & exposed(y) & NOBC) === 0;
    }
    private keeps(x: Frag, mask: number) {
        return (clobbers(x) & mask) === 0;
    }
    private home(e: Expr): "b" | "c" | "bc" | undefined {
        return e.k === "sym" ? this.alloc.get(e.s) : undefined;
    }
    private mem(e: Extract<Expr, { k: "sym" }>, size?: 1 | 2): Mem {
        if (this.def.sym.naked && e.s.param) this.fail(`parameters of the __naked function ${this.def.sym.name} are in registers`);
        const m = memOf(e);
        return size ? { ...m, size } : m;
    }
    private addrImm(e: Extract<Expr, { k: "sym" | "addr" }>, d = 0): Imm {
        return e.s.at !== undefined ? { n: (e.s.at + e.off + d) & 0xffff } : { sym: e.s.asm, n: e.off + d };
    }

    // ------------------------------------------------------------ bytes: value in A

    g8(e: Expr): Frag {
        e = peel(e);
        let f = this.memo8.get(e);
        if (!f) this.memo8.set(e, (f = this.byte(e)));
        return f;
    }

    private byte(e: Expr): Frag {
        switch (e.k) {
            case "num": return [mvi("a", e.v)];
            case "addr": return [mvi("a", { ...this.addrImm(e), part: "lo" })];
            case "sym": {
                const r = this.home(e);
                if (r) return [mov("a", r === "bc" ? "c" : r)];
                return [{ op: "lda", mem: this.mem(e, 1) }];
            }
            case "reg": {
                if (e.r === "cy") return [{ op: "nop", uses: CY }, ins("sbb", "a"), alui("ani", 1)];
                if (e.r === "zf") return this.materialize(e);
                if (e.r === "sp") return [...this.g16(e), mov("a", "l")];
                const r = e.r.at(-1)!;
                return r === "a" ? [{ op: "nop", uses: A }] : [mov("a", r)];
            }
            case "deref": return this.loadByte(e);
            case "bin": return this.byteBin(e);
            case "neg": return [...this.g8(e.e), ins("cma"), ins("inr", "a")];
            case "not": return [...this.g8(e.e), ins("cma")];
            case "cast":
                if (isBoolCast(e)) return this.g8(e.e);
                return this.fail("a void value is used");
            case "cmp": case "lnot": case "land": case "lor": return this.materialize(e);
            case "comma": return [...this.void(e.l), ...this.g8(e.r)];
            case "sel": return this.select(e, (x) => this.g8(x));
            case "assign": return this.assign(e, 1);
            case "inc": return this.inc(e, 1);
            case "rmw": return this.rmw(e);
            case "call": return this.callFor(e, 1);
            case "lcmp": return [...this.two(e.l, e.r), this.longCall(e.signed ? "__lscmp" : "__lucmp", HL | DE, 80)];
            case "sign": return [...this.high(e.e), ins("ral"), ins("sbb", "a")];
            default: return this.fail("a struct value is used");
        }
    }

    private loadByte(e: Extract<Expr, { k: "deref" }>): Frag {
        const vol = e.t.vol;
        const p = peel16(e.p);
        if (this.home(p) === "bc") return [{ op: "ldax", a: "b", vol }];
        if (p.k === "inc" && p.post && Math.abs(p.d) <= 2) {
            const step = (r: string) => Array.from({ length: Math.abs(p.d) }, () => ins(p.d > 0 ? "inx" : "dcx", r));
            if (this.home(p.l) === "bc") return [{ op: "ldax", a: "b", vol }, ...step("b")];
            if (p.l.k === "sym") return [{ op: "lhld", mem: this.mem(p.l) }, { ...mov("a", "m"), vol }, ...step("h"), { op: "shld", mem: this.mem(p.l) }];
        }
        return [...this.g16(p), { ...mov("a", "m"), vol }];
    }

    // The high byte of a 16-bit value.
    private high(e: Expr): Frag {
        e = peel16(e);
        if (this.home(e) === "bc") return [mov("a", "b")];
        if (e.k === "sym" && !size1(e)) return [{ op: "lda", mem: { ...this.mem(e, 1), n: this.mem(e).n + 1 } }];
        return [...this.g16(e), mov("a", "h")];
    }

    // Ways to use the byte e as an operand of "op" with A, given code that
    // leaves the other operand in A.
    private operand(op: string, first: Frag, e: Expr): (Frag | false)[] {
        const o = ALU[op];
        const x = peel(e);
        const list: (Frag | false)[] = [];
        if (x.k === "num") {
            const k = x.v & 255;
            if (op === "+" && k === 1 && first.length) list.push([...first, ins("inr", "a")]);
            if (op === "+" && k === 255 && first.length) list.push([...first, ins("dcr", "a")]);
            list.push([...first, alui(o.imm, k)]);
            return list;
        }
        const r = this.home(x);
        if (r) return [[...first, ins(o.reg, r === "bc" ? "c" : r)]];
        if (x.k === "reg" && x.r !== "cy" && x.r !== "zf" && x.r !== "sp") {
            const n = x.r.at(-1)!;
            if (n !== "a" && this.keeps(first, regMask[n])) return [[...first, ins(o.reg, n)]];
        }
        if (x.k === "sym") list.push([...first, lxi("h", this.addrImm(x)), { ...ins(o.reg, "m"), mem: this.mem(x, 1), vol: this.mem(x).vol }]);
        if (x.k === "deref") {
            const p = this.g16(x.p);
            list.push(this.keeps(p, A) && this.after(first, p) && [...first, ...p, { ...ins(o.reg, "m"), vol: x.t.vol }]);
        }
        const v = this.g8(x);
        if (this.after(v, first)) {
            list.push(this.keeps(first, E) && [...v, mov("e", "a"), ...first, ins(o.reg, "e")]);
            list.push(this.keeps(first, D) && [...v, mov("d", "a"), ...first, ins(o.reg, "d")]);
            list.push([...v, ins("push", "psw"), ...first, ins("pop", "d"), ins(o.reg, "d")]);
        }
        if (this.after(first, v)) list.push([...first, ins("push", "psw"), ...v, mov("e", "a"), ins("pop", "psw"), ins(o.reg, "e")]);
        return list;
    }
    private alu(op: string, l: Expr, r: Expr): Frag {
        const list = this.operand(op, this.g8(l), r);
        if (ALU[op].comm && peel(r).k !== "num") list.push(...this.operand(op, this.g8(r), l));
        return this.best(list);
    }

    // Can the low byte of e be computed without going through g16(e)?
    private byteWise({ op, l, r }: Extract<Expr, { k: "bin" }>): boolean {
        if (op in ALU || op === "<<") return true;
        if (op === ">>") return fits8(l) || (r.k === "num" && r.v >= 8 && r.v < 16 && (r.v === 8 || range(l)[0] >= 0));
        if (op === "*") return r.k === "num" && (r.v & 255) !== 0;
        return fits8(l) && fits8(r);
    }
    private byteBin(e: Extract<Expr, { k: "bin" }>): Frag {
        const { op, l, r } = e;
        const via16 = () => [...this.g16(e), mov("a", "l")];
        if (op in ALU) return this.alu(op, l, r);
        if (op === "<<" || op === ">>") {
            if (r.k !== "num") {
                if (op === ">>" && !fits8(l)) return via16();
                return [...this.pairAE(l, r), helper(op === "<<" ? "__shl8" : "__shr8")];
            }
            const n = r.v & 0xffff;
            const v = this.g8(l);
            if (op === "<<") return n > 7 ? [...this.void(l), mvi("a", 0)] : [...v, ...Array.from({ length: n }, () => ins("add", "a"))];
            if (fits8(l)) return n > 7 ? [...this.void(l), mvi("a", 0)] : [...v, ...this.shiftRight8(n)];
            if (n >= 8 && n < 16 && (n === 8 || range(l)[0] >= 0)) return [...this.high(l), ...this.shiftRight8(n - 8)];
            return via16();
        }
        if (op === "*") {
            const list: Frag[] = [];
            if (r.k === "num") {
                const k = r.v & 255;
                const code: Frag = [...this.g8(l)];
                const bits = k.toString(2).slice(1);
                if (bits.includes("1")) code.push(mov("e", "a"));
                for (const b of bits) {
                    code.push(ins("add", "a"));
                    if (b === "1") code.push(ins("add", "e"));
                }
                if (k) list.push(code);
            }
            if (!this.byteWise(e)) list.push(via16());
            return this.best(list);
        }
        if (fits8(l) && fits8(r)) return [...this.pairAE(l, r), helper("__div8"), ...(op === "%" ? [mov("a", "d")] : [])];
        return via16();
    }
    private shiftRight8(n: number): Frag {
        if (n === 0) return [];
        const left = n > 4;
        return [...Array.from({ length: left ? 8 - n : n }, () => ins(left ? "rlc" : "rrc")), alui("ani", 0xff >> n)];
    }
    // l in A, r in E
    private pairAE(l: Expr, r: Expr): Frag {
        const x = this.g8(l);
        const y = this.g8(r);
        const py = peel(r);
        const direct = py.k === "num" ? [mvi("e", py.v)] : this.home(py) ? [mov("e", this.home(py)!.at(-1)!)] : undefined;
        return this.best([
            direct && [...x, ...direct],
            this.keeps(x, E) && this.after(y, x) && [...y, mov("e", "a"), ...x],
            this.after(x, y) && [...x, ins("push", "psw"), ...y, mov("e", "a"), ins("pop", "psw")],
        ]);
    }

    private select(e: Extract<Expr, { k: "sel" }>, f: (e: Expr) => Frag): Frag {
        const no = newLabel();
        const end = newLabel();
        return [...this.cond(e.c, no, false), ...f(e.a), jump("", end), label(no), ...f(e.b), label(end)];
    }

    // A condition as 0 or 1 in A.
    private materialize(e: Expr): Frag {
        const yes = newLabel();
        const c = this.cond(e, yes, true);
        const last = c.at(-1);
        if (last && isCondJump(last) && last.to === yes && !c.slice(0, -1).some((i) => i.to === yes)) {
            const head = c.slice(0, -1);
            if (last.op === "jc") return [...head, ins("sbb", "a"), alui("ani", 1)];
            if (last.op === "jnc") return [...head, ins("sbb", "a"), ins("inr", "a")];
            return [...head, mvi("a", 1), last, ins("dcr", "a"), label(yes)];
        }
        const end = newLabel();
        return [...c, ins("xra", "a"), jump("", end), label(yes), mvi("a", 1), label(end)];
    }

    // ------------------------------------------------------------ words: value in HL

    g16(e: Expr): Frag {
        e = peel16(e);
        let f = this.memo16.get(e);
        if (!f) this.memo16.set(e, (f = this.word(e)));
        return f;
    }
    // A holds the low byte; extend it according to the value of e.
    private extend(e: Expr): Frag {
        if (range(e)[0] >= 0) return [mov("l", "a"), mvi("h", 0)];
        return [mov("l", "a"), ins("ral"), ins("sbb", "a"), mov("h", "a")];
    }

    private word(e: Expr): Frag {
        if (size1(e)) {
            const r = this.home(e);
            if (r && range(e)[0] >= 0) return [mov("l", r), mvi("h", 0)];
            const list = [[...this.g8(e), ...this.extend(e)]];
            if (e.k === "deref" && range(e)[0] >= 0) list.push([...this.g16(e.p), { ...mov("l", "m"), vol: e.t.vol }, mvi("h", 0)]);
            return this.best(list);
        }
        switch (e.k) {
            case "num": return [lxi("h", e.v)];
            case "addr": return [lxi("h", this.addrImm(e))];
            case "sym": return this.home(e) ? [mov("h", "b"), mov("l", "c")] : [{ op: "lhld", mem: this.mem(e) }];
            case "deref": {
                const vol = e.t.vol;
                const list = [[...this.g16(e.p), { ...mov("a", "m"), vol }, ins("inx", "h"), { ...mov("h", "m"), vol }, mov("l", "a")]];
                const p = peel16(e.p);
                if (p.k === "inc" && p.post && p.d === 2 && this.home(p.l) === "bc") {
                    list.push([{ op: "ldax", a: "b", vol }, ins("inx", "b"), mov("l", "a"), { op: "ldax", a: "b", vol }, ins("inx", "b"), mov("h", "a")]);
                }
                const read = this.popWord(e);
                if (read) list.push([...read, ins("xchg")]);
                return this.best(list);
            }
            case "reg": {
                if (e.r === "hl") return [{ op: "nop", uses: HL }];
                if (e.r === "sp") return [lxi("h", 0), ins("dad", "sp")];
                return [mov("h", e.r[0]), mov("l", e.r[1])];
            }
            case "cast": return this.g16(e.e); // widening
            case "neg": return [...this.g16(e.e), ins("dcx", "h"), ...this.complement()];
            case "not": return [...this.g16(e.e), ...this.complement()];
            case "cmp": case "lnot": case "land": case "lor": return [...this.materialize(e), ...this.extend(e)];
            case "comma": return [...this.void(e.l), ...this.g16(e.r)];
            case "sel": return this.select(e, (x) => this.g16(x));
            case "assign": return this.assign(e, 2);
            case "inc": return this.inc(e, 2);
            case "rmw": return this.fail("internal error: word rmw");
            case "call": return this.callFor(e, 2);
            case "sign": return [...this.g8(e), mov("l", "a"), mov("h", "a")];
            case "bin": {
                const list = this.wordBin(e);
                if (fits8(e) && this.byteWise(e)) list.push([...this.g8(e), mov("l", "a"), mvi("h", 0)]);
                return this.best(list);
            }
            default: return this.fail("a struct value is used");
        }
    }
    private complement(): Frag {
        return [mov("a", "h"), ins("cma"), mov("h", "a"), mov("a", "l"), ins("cma"), mov("l", "a")];
    }

    // Ways to get e into DE.
    private inDE(e: Expr): Frag[] {
        e = peel16(e);
        if (e.k === "cast" && sizeOf(e.t) === 2) {
            let x: Expr = e;
            while (x.k === "cast" && sizeOf(x.t) === 2) x = x.e;
            if (sizeOf(x.t) === 1) e = x;
        }
        if (e.k === "num") return [[lxi("d", e.v)]];
        if (e.k === "addr") return [[lxi("d", this.addrImm(e))]];
        if (e.k === "reg" && e.r === "de") return [[{ op: "nop", uses: DE }]];
        const r = this.home(e);
        if (r === "bc") return [[mov("d", "b"), mov("e", "c")]];
        if (r && range(e)[0] >= 0) return [[mov("e", r), mvi("d", 0)]];
        const list: Frag[] = [[...this.g16(e), ins("xchg")]];
        if (size1(e) && range(e)[0] >= 0) list.push([...this.g8(e), mov("e", "a"), mvi("d", 0)]);
        else if (size1(e)) list.push([...this.g8(e), mov("e", "a"), ins("ral"), ins("sbb", "a"), mov("d", "a")]);
        else if (fits8(e) && (e.k !== "bin" || this.byteWise(e))) list.push([...this.g8(e), mov("e", "a"), mvi("d", 0)]);
        if (e.k === "deref" && !size1(e)) {
            const vol = e.t.vol;
            list.push([...this.g16(e.p), { ...mov("e", "m"), vol }, ins("inx", "h"), { ...mov("d", "m"), vol }]);
            const read = this.popWord(e);
            if (read) list.push(read);
        }
        return list;
    }

    // *p++ for a word, with p an ordinary variable: DE (or lo, hi) gets the word and p
    // moves on, in one pass over it.
    private popWord(e: Extract<Expr, { k: "deref" }>, lo = "e", hi = "d"): Frag | undefined {
        const p = peel16(e.p);
        if (p.k !== "inc" || !p.post || p.d !== 2 || p.l.k !== "sym" || this.home(p.l)) return undefined;
        const vol = e.t.vol;
        const m = this.mem(p.l);
        return [{ op: "lhld", mem: m }, { ...mov(lo, "m"), vol }, ins("inx", "h"), { ...mov(hi, "m"), vol }, ins("inx", "h"), { op: "shld", mem: m }];
    }

    // l in HL and r in DE (either way round when swap is allowed).
    private two(l: Expr, r: Expr, swap = false): Frag {
        const list: (Frag | false)[] = [];
        const add = (l: Expr, r: Expr) => {
            const x = this.g16(l);
            const y = this.g16(r);
            for (const d of this.inDE(r)) {
                list.push(this.keeps(x, DE) && this.after(d, x) && [...d, ...x]);
                list.push(this.keeps(d, HL) && this.after(x, d) && [...x, ...d]);
            }
            list.push(this.after(x, y) && [...x, ins("push", "h"), ...y, ins("xchg"), ins("pop", "h")]);
            list.push(this.after(y, x) && [...y, ins("push", "h"), ...x, ins("pop", "d")]);
            list.push(this.keeps(y, DE) && this.after(x, y) && [...x, ins("xchg"), ...y, ins("xchg")]);
        };
        add(l, r);
        if (swap) add(r, l);
        return this.best(list);
    }

    private wordBin(e: Extract<Expr, { k: "bin" }>): Frag[] {
        const { op, l, r } = e;
        const list: Frag[] = [];
        const k = r.k === "num" ? r.v & 0xffff : -1;
        const bytewise = (o: string, carry = o): Frag => [mov("a", "l"), ins(o, "e"), mov("l", "a"), mov("a", "h"), ins(carry, "d"), mov("h", "a")];
        switch (op) {
            case "+": {
                if (k >= 0) {
                    const v = this.g16(l);
                    const d = (k ^ 0x8000) - 0x8000;
                    if (Math.abs(d) <= 4) list.push([...v, ...Array.from({ length: Math.abs(d) }, () => ins(d > 0 ? "inx" : "dcx", "h"))]);
                    if ((k & 255) === 0) list.push([...v, mov("a", "h"), alui("adi", k >> 8), mov("h", "a")]);
                    list.push([...v, lxi("d", k), ins("dad", "d")]);
                    return list;
                }
                if (this.home(peel16(r)) === "bc") list.push([...this.g16(l), ins("dad", "b")]);
                if (this.home(peel16(l)) === "bc") list.push([...this.g16(r), ins("dad", "b")]);
                // A page-aligned table: the index is the low byte of the address.
                if (l.k === "addr" && (l.s.align ?? 0) >= 256 && l.off === 0 && sizeOf(l.s.t) <= 256 && fits8(r)) {
                    const i = this.home(peel(r));
                    list.push([...(i ? [mov("l", i.at(-1)!)] : [...this.g8(r), mov("l", "a")]), mvi("h", { ...this.addrImm(l), part: "hi" })]);
                }
                list.push([...this.two(l, r, true), ins("dad", "d")]);
                return list;
            }
            case "-":
                return [[...this.two(l, r), ...bytewise("sub", "sbb")]];
            case "&": case "|": case "^": {
                const o = ALU[op];
                if (k < 0) {
                    // The high byte of a small operand is 0.
                    if (fits8(r) || fits8(l)) {
                        const [x, y] = fits8(r) ? [l, r] : [r, l];
                        const low = [mov("a", "l"), ins(o.reg, "e"), mov("l", "a")];
                        if (op !== "&") list.push([...this.two(x, y), ...low]);
                    }
                    list.push([...this.two(l, r, true), ...bytewise(o.reg)]);
                    return list;
                }
                const one = (reg: string, v: number): Frag => {
                    if (op === "&" ? v === 255 : v === 0) return [];
                    if (op === "&" && v === 0) return [mvi(reg, 0)];
                    if (op === "|" && v === 255) return [mvi(reg, 255)];
                    return [mov("a", reg), alui(o.imm, v), mov(reg, "a")];
                };
                return [[...this.g16(l), ...one("l", k & 255), ...one("h", k >> 8)]];
            }
            case "<<": {
                if (k < 0) return [[...this.shiftArgs(l, r), helper("__shl")]];
                if (k > 15) return [[...this.void(l), lxi("h", 0)]];
                if (k >= 8) list.push([...this.g8({ k: "bin", op: "<<", l, r: num(k - 8), t: UINT }), mov("h", "a"), mvi("l", 0)]);
                list.push([...this.g16(l), ...Array.from({ length: k }, () => ins("dad", "h"))]);
                return list;
            }
            case ">>": {
                const signed = range(l)[0] < 0;
                if (k < 0) return [[...this.shiftArgs(l, r), helper(signed ? "__sar" : "__shr")]];
                const v = this.g16(l);
                if (k > 15 && !signed) return [[...this.void(l), lxi("h", 0)]];
                if (!signed) {
                    if (k >= 8) return [[...this.high(l), ...this.shiftRight8(k - 8), mov("l", "a"), mvi("h", 0)]];
                    if (k === 7) list.push([...v, ins("dad", "h"), mov("l", "h"), ins("sbb", "a"), alui("ani", 1), mov("h", "a")]);
                    const step = [mov("a", "h"), ins("ora", "a"), ins("rar"), mov("h", "a"), mov("a", "l"), ins("rar"), mov("l", "a")];
                    if (k <= 3) list.push([...v, ...Array.from({ length: k }, () => step).flat()]);
                } else {
                    if (k === 8) list.push([...this.high(l), mov("l", "a"), ins("ral"), ins("sbb", "a"), mov("h", "a")]);
                    if (k >= 15) list.push([...this.high(l), ins("ral"), ins("sbb", "a"), mov("l", "a"), mov("h", "a")]);
                    const step = [mov("a", "h"), ins("ral"), mov("a", "h"), ins("rar"), mov("h", "a"), mov("a", "l"), ins("rar"), mov("l", "a")];
                    if (k <= 2) list.push([...v, ...Array.from({ length: k }, () => step).flat()]);
                }
                list.push([...v, mvi("a", Math.min(k, 15)), helper(signed ? "__sar" : "__shr")]);
                return list;
            }
            case "*": {
                if (k > 0) {
                    const bits = k.toString(2).slice(1);
                    const code = [...this.g16(l)];
                    if (bits.includes("1")) code.push(mov("d", "h"), mov("e", "l"));
                    for (const b of bits) {
                        code.push(ins("dad", "h"));
                        if (b === "1") code.push(ins("dad", "d"));
                    }
                    list.push(code);
                }
                const [x, y] = fits8(l) ? [l, r] : [r, l];
                if (fits8(x)) {
                    const a = this.g8(x);
                    for (const d of this.inDE(y)) {
                        if (this.keeps(a, DE) && this.after(d, a)) list.push([...d, ...a, helper("__mul8")]);
                        if (this.keeps(d, A) && this.after(a, d)) list.push([...a, ...d, helper("__mul8")]);
                    }
                    if (this.after(a, this.g16(y))) list.push([...a, ins("push", "psw"), ...this.g16(y), ins("xchg"), ins("pop", "psw"), helper("__mul8")]);
                }
                list.push([...this.two(l, r, true), helper("__mul")]);
                return list;
            }
            case "/": case "%": {
                const signed = e.t.k === "int" && e.t.signed && (range(l)[0] < 0 || range(r)[0] < 0);
                const v = this.two(l, r);
                if (signed) return [[...v, helper(op === "/" ? "__sdiv" : "__smod")]];
                return [[...v, helper("__udiv"), ...(op === "%" ? [ins("xchg")] : [])]];
            }
        }
    }
    // l in HL, the count r in A
    private shiftArgs(l: Expr, r: Expr): Frag {
        const v = this.g16(l);
        const n = this.g8(r);
        return this.best([
            this.keeps(v, A) && this.after(n, v) && [...n, ...v],
            this.keeps(n, HL) && this.after(v, n) && [...v, ...n],
            this.after(v, n) && [...v, ins("push", "h"), ...n, ins("pop", "h")],
        ]);
    }

    // ------------------------------------------------------------ conditions

    // Jumps to "to" when the truth of e equals sense, else falls through.
    cond(e: Expr, to: string, sense: boolean): Frag {
        const zero = (code: Frag): Frag => [...code, jump(sense ? "nz" : "z", to)];
        switch (e.k) {
            case "num": return !!e.v === sense ? [jump("", to)] : [];
            case "lnot": return this.cond(e.e, to, !sense);
            case "land": case "lor": {
                if ((e.k === "land") !== sense) return [...this.cond(e.l, to, sense), ...this.cond(e.r, to, sense)];
                const skip = newLabel();
                return [...this.cond(e.l, skip, !sense), ...this.cond(e.r, to, sense), label(skip)];
            }
            case "comma": return [...this.void(e.l), ...this.cond(e.r, to, sense)];
            case "cast":
                if (isBoolCast(e) || sizeOf(e.t) >= sizeOf(e.e.t)) return this.cond(e.e, to, sense);
                break;
            case "cmp": return this.compare(sense ? e.op : negated[e.op], e.l, e.r, to);
            case "reg":
                if (e.r === "cy") return [{ op: "nop", uses: CY }, jump(sense ? "c" : "nc", to)];
                if (e.r === "zf") return [jump(sense ? "z" : "nz", to)];
                break;
            case "inc":
                if (!e.post && Math.abs(e.d) === 1 && size1(e.l)) return zero(this.inc(e, 0));
                if (!e.post && this.home(e.l) === "bc") return zero([...this.inc(e, 0), mov("a", "b"), ins("ora", "c")]);
                break;
            case "bin":
                // Only the high byte is tested.
                if (e.op === "&" && e.r.k === "num" && (e.r.v & 255) === 0) return zero([...this.high(e.l), alui("ani", (e.r.v >> 8) & 255)]);
                break;
        }
        return zero(this.test(e));
    }
    // Sets Z when e is zero.
    private test(e: Expr): Frag {
        e = peel16(e);
        if (this.home(e) === "bc") return [mov("a", "b"), ins("ora", "c")];
        if (byteWindow(e) || size1(e)) return [...this.g8(e), ins("ora", "a")];
        return [...this.g16(e), mov("a", "h"), ins("ora", "l")];
    }

    // Jumps to "to" when l op r holds.
    private compare(op: CmpOp, l: Expr, r: Expr, to: string): Frag {
        if (l.k === "num" && r.k !== "num") return this.compare(({ "<": ">", ">": "<", "<=": ">=", ">=": "<=" } as Record<string, CmpOp>)[op] ?? op, r, l, to);
        if (op === "==" || op === "!=") {
            const end = jump(op === "==" ? "z" : "nz", to);
            if (r.k === "num" && r.v === 0) return [...this.test(l), end];
            if (byteWindow(l, r)) return [...this.best([this.alu("cmp", l, r), peel(r).k !== "num" && this.alu("cmp", r, l)]), end];
            const list: Frag[] = [];
            if (r.k === "num") {
                const v = this.g16(l);
                const k = r.v & 0xffff;
                if (k < 256) list.push([...v, mov("a", "l"), alui("xri", k), ins("ora", "h")]);
                if (k === 0xffff) list.push([...v, mov("a", "h"), ins("ana", "l"), ins("inr", "a")]);
                if (0x10000 - k <= 3) list.push([...v, ...Array.from({ length: 0x10000 - k }, () => ins("inx", "h")), mov("a", "h"), ins("ora", "l")]);
                list.push([...v, lxi("d", -k), ins("dad", "d"), mov("a", "h"), ins("ora", "l")]);
            } else {
                const x = peel16(r).k === "addr" ? r : l;
                const other = x === r ? l : r;
                const [lo, hi] = this.halves(x, "xri");
                if (lo) list.push([...this.g16(other), mov("a", "l"), lo, mov("l", "a"), mov("a", "h"), hi, ins("ora", "l")]);
                list.push([...this.two(l, r, true), mov("a", "l"), ins("xra", "e"), mov("l", "a"), mov("a", "h"), ins("xra", "d"), ins("ora", "l")]);
            }
            return [...this.best(list), end];
        }
        if (r.k === "num" && (op === ">" || op === "<=")) {
            const top = l.t.k === "int" && l.t.signed ? 32767 : 65535;
            if (r.v === top) return op === ">" ? this.void(l) : [...this.void(l), jump("", to)];
            r = { ...r, v: r.v + 1 };
            op = op === ">" ? ">=" : "<";
        }
        const signed = l.t.k === "int" && l.t.signed && (range(l)[0] < 0 || range(r)[0] < 0);
        if (fits8(l) && fits8(r)) {
            const list: Frag[] = [];
            if (op === "<" || op === ">=") list.push([...this.alu("cmp", l, r), jump(op === "<" ? "c" : "nc", to)]);
            else list.push([...this.alu("cmp", r, l), jump(op === ">" ? "c" : "nc", to)]);
            return this.best(list);
        }
        if (op === ">" || op === "<=") return this.compare(op === ">" ? "<" : ">=", r, l, to);
        const nine = this.byteCompare(op, l, r, to);
        const wide = this.wideCompare(op, l, r, to, signed);
        return nine ? this.best([nine, wide]) : wide;
    }

    // The two bytes of a constant address as operands, if e is one.
    private halves(e: Expr, op: string, op2 = op): [Ins, Ins] | [undefined, undefined] {
        const x = peel16(e);
        if (x.k !== "addr" || x.s.local) return [undefined, undefined];
        const imm = this.addrImm(x);
        return [{ op, imm: { ...imm, part: "lo" } }, { op: op2, imm: { ...imm, part: "hi" } }];
    }

    // A byte plus a constant on each side, as in x < w - 1: the bytes are
    // compared after the difference of the constants is added to the left one,
    // and a carry out of that addition decides on its own.
    private byteCompare(op: "<" | ">=", l: Expr, r: Expr, to: string): Frag | undefined {
        const split = (e: Expr): { b: Expr; k: number } | undefined => {
            if (fits8(e)) return { b: e, k: 0 };
            const x = peel16(e);
            if (x.k !== "bin" || (x.op !== "+" && x.op !== "-") || x.r.k !== "num" || !fits8(x.l)) return;
            const v = (((x.r.v & 0xffff) ^ 0x8000) - 0x8000) * (x.op === "-" ? -1 : 1);
            // exact: no value wraps around 16 bits
            if (Math.abs(v) > 255 || (v < 0 && !(e.t.k === "int" && e.t.signed))) return;
            return { b: x.l, k: v };
        };
        const a = split(l);
        const b = split(r);
        if (!a || !b || (a.k === 0 && b.k === 0)) return;
        const c = a.k - b.k;
        if (Math.abs(c) > 255) return;
        const skip = newLabel();
        const carry = jump("c", (c > 0) === (op === "<") ? skip : to);
        const first: Frag = [...this.g8(a.b)];
        if (c !== 0) first.push(alui(c > 0 ? "adi" : "sui", Math.abs(c)), carry);
        // The carry jump leaves early: nothing may be on the stack then, as
        // when the right byte is pushed while the left one is computed.
        const balanced = (f: Frag | false) => {
            if (!f) return false;
            let depth = 0;
            for (const i of f) {
                if (i === carry) return depth === 0;
                if (i.op === "push") depth++;
                if (i.op === "pop") depth--;
            }
            return true;
        };
        const list = this.operand("cmp", first, b.b).filter(balanced);
        if (!list.length) return;
        return [...this.best(list), jump(op === "<" ? "c" : "nc", to), label(skip)];
    }

    private wideCompare(op: "<" | ">=", l: Expr, r: Expr, to: string, signed: boolean): Frag {
        if (r.k === "num") {
            if (signed && r.v === 0) {
                const v = size1(peel(l)) && range(peel(l))[0] < 0 && range(l)[0] >= -128 && range(l)[1] <= 127 ? this.g8(l) : this.high(l);
                return [...v, ins("ora", "a"), jump(op === "<" ? "m" : "p", to)];
            }
            const v = this.g16(l);
            const bias: Frag = signed ? [mov("a", "h"), alui("xri", 0x80), mov("h", "a")] : [];
            const k = (r.v ^ (signed ? 0x8000 : 0)) & 0xffff;
            if (k === 0) return op === "<" ? this.void(l) : [...this.void(l), jump("", to)];
            const list: Frag[] = [[...v, ...bias, lxi("d", -k), ins("dad", "d"), jump(op === "<" ? "nc" : "c", to)]];
            const end = jump(op === "<" ? "c" : "nc", to);
            list.push([...v, ...bias, mov("a", "l"), alui("sui", k), mov("a", "h"), alui("sbi", k >> 8), end]);
            if ((k & 255) === 0) list.push([...this.high(l), ...(signed ? [alui("xri", 0x80)] : []), alui("cpi", k >> 8), end]);
            return this.best(list);
        }
        const v = this.two(l, r);
        const end = jump(op === "<" ? "c" : "nc", to);
        const unsigned = (l: Expr, r: Expr, v = this.two(l, r)): Frag => [...v, mov("a", "l"), ins("sub", "e"), mov("a", "h"), ins("sbb", "d"), end];
        if (!signed) {
            const [lo, hi] = this.halves(r, "sui", "sbi");
            return this.best([unsigned(l, r, v), lo && [...this.g16(l), mov("a", "l"), lo, mov("a", "h"), hi, end]]);
        }
        // Operands no lower than -k, and k small: l + k < r + k without the
        // sign, as in x < w - 1, which becomes x + 1 < w.
        const k = -Math.min(range(l)[0], range(r)[0]);
        const shifted = k <= 3 && Math.max(range(l)[1], range(r)[1]) + k <= 0xffff;
        const plus = (e: Expr) => binary("+", conv(e, UINT), num(k, UINT), UINT);
        return this.best([[...v, helper("__scmp"), end], shifted && unsigned(plus(l), plus(r))]);
    }

    // ------------------------------------------------------------ effects

    void(e: Expr): Frag {
        switch (e.k) {
            case "assign": return this.assign(e, 0);
            case "inc": return this.inc(e, 0);
            case "rmw": return this.rmw(e);
            case "call": return this.call(e);
            case "copy": return this.copy(e);
            case "divmod": return this.divmod(e);
            case "lop": return this.longOp(e);
            case "lcall": return this.longResult(e);
            case "comma": return [...this.void(e.l), ...this.void(e.r)];
            case "cast": return this.void(e.e);
            case "sel": return this.select(e, (x) => this.void(x));
            case "land": case "lor": {
                if (!hasEffects(e)) return [];
                const end = newLabel();
                return [...this.cond(e.l, end, e.k === "lor"), ...this.void(e.r), label(end)];
            }
        }
        if (!hasEffects(e)) return [];
        if (e.k === "sym" || (e.k === "deref" && e.t.vol)) return size1(e) ? this.g8(e) : this.g16(e);
        return children(e).flatMap((x) => this.void(x));
    }

    private longCall(name: string, uses: number, extra: number): Ins {
        return { op: "call", to: name, uses, defs: A | DE | HL | FLAGS, extra };
    }
    private longOp({ op, l, r }: Extract<Expr, { k: "lop" }>): Frag {
        const { name, r: kind, extra } = longHelper[op];
        if (!r) return [...this.g16(l), this.longCall(name, HL, extra)];
        if (kind === "count") return [...this.shiftArgs(l, r), this.longCall(name, HL | A, extra)];
        return [...this.two(l, r), this.longCall(name, HL | DE, extra)];
    }
    // Stores DE:HL in two word variables.
    private longResult({ e, lo, hi }: Extract<Expr, { k: "lcall" }>): Frag {
        if (e.k === "comma") return [...this.void(e.l), ...this.longResult({ k: "lcall", e: e.r, lo, hi, t: e.t })];
        const put = (to: Expr): Frag => {
            if (to.k !== "sym") return this.fail("internal error: long target");
            return this.home(to) ? [mov("b", "h"), mov("c", "l")] : [{ op: "shld", mem: this.mem(to) }];
        };
        const code = e.k === "mulw" ? [...this.two(e.l, e.r, true), helper(e.signed ? "__mulsw" : "__mulw")] : e.k === "call" ? this.call(e) : this.fail("internal error: long value");
        return [...code, ...put(lo), ins("xchg"), ...put(hi)];
    }

    // One division for both results.
    private divmod(e: Extract<Expr, { k: "divmod" }>): Frag {
        // Stores A (byte) or HL (word) without touching D and E.
        const put = (to: Expr, byte: boolean): Frag => {
            if (to.k !== "sym") return this.fail("internal error: divmod target");
            const home = this.home(to);
            if (size1(to)) return [...(byte ? [] : [mov("a", "l")]), home ? mov(home, "a") : { op: "sta", mem: this.mem(to) }];
            if (home) return byte ? [mov("c", "a"), mvi("b", 0)] : [mov("b", "h"), mov("c", "l")];
            return [...(byte ? [mov("l", "a"), mvi("h", 0)] : []), { op: "shld", mem: this.mem(to) }];
        };
        if (!e.signed && fits8(e.l) && fits8(e.r)) return [...this.pairAE(e.l, e.r), helper("__div8"), ...put(e.q, true), mov("a", "d"), ...put(e.m, true)];
        return [...this.two(e.l, e.r), helper(e.signed ? "__sdivmod" : "__udiv"), ...put(e.q, false), ...(size1(e.m) ? [mov("a", "e"), ...put(e.m, true)] : [ins("xchg"), ...put(e.m, false)])];
    }

    private assign(e: Extract<Expr, { k: "assign" }>, want: 0 | 1 | 2): Frag {
        const { l, r } = e;
        const one = size1(l);
        // The stored value is in A (byte) or HL (word); convert it to "want".
        const give = (): Frag => (want === 0 ? [] : one ? (want === 1 ? [] : this.extend(l)) : want === 1 ? [mov("a", "l")] : []);
        if (l.k === "reg") return [...this.toReg(r, l.r), ...(want === 1 ? this.g8(l) : want === 2 ? this.g16(l) : [])];
        const home = this.home(l);
        const pr = peel(r);
        if (home === "b" || home === "c") {
            if (want === 0 && pr.k === "num") return [mvi(home, pr.v)];
            return [...this.g8(r), mov(home, "a"), ...give()];
        }
        if (home === "bc") {
            const x = peel16(r);
            if (want === 0 && x.k === "num") return [lxi("b", x.v)];
            if (want === 0 && x.k === "addr") return [lxi("b", this.addrImm(x))];
            if (want === 0 && size1(peel16(r.k === "cast" ? r.e : r)) && fits8(r)) return [...this.g8(r), mov("c", "a"), mvi("b", 0)];
            if (want === 0 && x.k === "deref" && !size1(x)) return this.popWord(x, "c", "b") ?? [...this.g16(x.p), { ...mov("c", "m"), vol: x.t.vol }, ins("inx", "h"), { ...mov("b", "m"), vol: x.t.vol }];
            return [...this.g16(r), mov("b", "h"), mov("c", "l"), ...give()];
        }
        if (l.k === "sym") {
            const m = this.mem(l);
            return one ? [...this.g8(r), { op: "sta", mem: m }, ...give()] : [...this.g16(r), { op: "shld", mem: m }, ...give()];
        }
        if (l.k !== "deref") return this.fail("internal error: assignment target");
        const vol = l.t.vol;
        const p = peel16(l.p);
        const store = (b: string): Ins => ({ ...mov("m", b), vol });
        if (one) {
            const v = this.g8(r);
            const list: (Frag | false)[] = [];
            const a = this.g16(p);
            if (this.home(p) === "bc") list.push([...v, { op: "stax", a: "b", vol }]);
            if (p.k === "inc" && p.post && Math.abs(p.d) === 1) {
                const op = p.d > 0 ? "inx" : "dcx";
                if (this.home(p.l) === "bc") list.push([...v, { op: "stax", a: "b", vol }, ins(op, "b")]);
                else if (p.l.k === "sym") list.push([...v, { op: "lhld", mem: this.mem(p.l) }, store("a"), ins(op, "h"), { op: "shld", mem: this.mem(p.l) }]);
            }
            if (want === 0 && pr.k === "num") list.push([...a, { ...mvi("m", pr.v), vol }]);
            if (want === 0 && this.home(pr) && !list.length) list.push([...a, store(this.home(pr)!.at(-1)!)]);
            list.push(this.keeps(v, HL) && this.after(a, v) && [...a, ...v, store("a")]);
            list.push(this.keeps(a, A) && this.after(v, a) && [...v, ...a, store("a")]);
            list.push(this.keeps(a, E) && this.after(v, a) && [...v, mov("e", "a"), ...a, store("e"), ...(want ? [mov("a", "e")] : [])]);
            list.push(this.keeps(v, DE) && this.after(a, v) && [...a, ins("xchg"), ...v, { op: "stax", a: "d", vol }]);
            list.push(this.after(v, a) && [...v, ins("push", "psw"), ...a, ins("pop", "psw"), store("a")]);
            list.push(this.after(a, v) && [...a, ins("push", "h"), ...v, ins("pop", "h"), store("a")]);
            return [...this.best(list), ...give()];
        }
        const x = peel16(r);
        if (want === 0 && x.k === "num") return [...this.g16(p), { ...mvi("m", x.v), vol }, ins("inx", "h"), { ...mvi("m", x.v >> 8), vol }];
        if (want === 0 && x.k === "addr") {
            const i = this.addrImm(x);
            return [...this.g16(p), { ...mvi("m", { ...i, part: "lo" }), vol }, ins("inx", "h"), { ...mvi("m", { ...i, part: "hi" }), vol }];
        }
        if (want === 0 && this.home(x) === "bc") return [...this.g16(p), store("c"), ins("inx", "h"), store("b")];
        return [...this.two(p, r), store("e"), ins("inx", "h"), store("d"), ...(want ? [ins("xchg")] : []), ...give()];
    }

    private inc(e: Extract<Expr, { k: "inc" }>, want: 0 | 1 | 2): Frag {
        const { l, d, post } = e;
        const one = size1(l);
        const n = Math.abs(d);
        const step = (op8: boolean, r: string, extra: Partial<Ins> = {}) =>
            Array.from({ length: n }, () => ({ ...ins(op8 ? (d > 0 ? "inr" : "dcr") : d > 0 ? "inx" : "dcx", r), ...extra }));
        const give = (code: Frag): Frag => (want === 0 ? code : one ? (want === 1 ? code : [...code, ...this.extend(l)]) : want === 1 ? [...code, mov("a", "l")] : code);
        const home = this.home(l);
        const vol = l.k === "sym" ? this.mem(l).vol : l.t.vol;
        if (one) {
            const get = (r: string, extra: Partial<Ins> = {}) => ({ ...mov("a", r), ...extra });
            if (home) {
                if (n > 2) {
                    if (want && post) return give([mov("e", home), mov("a", "e"), alui("adi", d), mov(home, "a"), mov("a", "e")]);
                    return give([mov("a", home), alui("adi", d), mov(home, "a")]);
                }
                if (!want) return step(true, home);
                return give(post ? [get(home), ...step(true, home)] : [...step(true, home), get(home)]);
            }
            let at: Frag;
            let extra: Partial<Ins> = { vol };
            if (l.k === "sym") {
                const m = this.mem(l, 1);
                extra = { vol, mem: m };
                if (n > 2) {
                    if (want && post) return give([{ op: "lda", mem: m }, mov("e", "a"), alui("adi", d), { op: "sta", mem: m }, mov("a", "e")]);
                    return give([{ op: "lda", mem: m }, alui("adi", d), { op: "sta", mem: m }]);
                }
                at = [lxi("h", this.addrImm(l))];
            } else if (l.k === "deref") at = this.g16(l.p);
            else return this.fail("internal error: increment target");
            if (!want) return [...at, ...step(true, "m", extra)];
            return give(post ? [...at, get("m", extra), ...step(true, "m", extra)] : [...at, ...step(true, "m", extra), get("m", extra)]);
        }
        if (home) {
            const read = [mov("h", "b"), mov("l", "c")];
            const add: Frag = n <= 4 ? step(false, "b") : [mov("a", "c"), alui("adi", d), mov("c", "a"), mov("a", "b"), alui("aci", d >> 8), mov("b", "a")];
            if (!want) return add;
            return give(post ? [...read, ...add] : [...add, ...read]);
        }
        if (l.k !== "sym") return this.fail("internal error: increment target");
        const m = this.mem(l);
        const add: Frag = n <= 4 ? step(false, "h") : [lxi("d", d), ins("dad", "d")];
        const code: Frag = [{ op: "lhld", mem: m }, ...add, { op: "shld", mem: m }];
        if (!want || !post) return give(code);
        if (n <= 2) return give([...code, ...Array.from({ length: n }, () => ins(d > 0 ? "dcx" : "inx", "h"))]);
        return give([...code, lxi("d", -d), ins("dad", "d")]);
    }

    // *p op= r on a byte; leaves the result in A.
    private rmw(e: Extract<Expr, { k: "rmw" }>): Frag {
        const { l, op } = e;
        if (l.k !== "deref") return this.fail("internal error: rmw target");
        const vol = l.t.vol;
        const o = ALU[op];
        const a = this.g16(l.p);
        const x = peel(e.r);
        const load = { ...mov("a", "m"), vol };
        const store = { ...mov("m", "a"), vol };
        const list: (Frag | false)[] = [];
        const easy = x.k === "num" ? alui(o.imm, x.v) : this.home(x) ? ins(o.reg, this.home(x)!.at(-1)!) : undefined;
        if (easy) {
            if (this.home(peel16(l.p)) === "bc") list.push([{ op: "ldax", a: "b", vol }, easy, { op: "stax", a: "b", vol }]);
            list.push([...a, load, easy, store]);
        }
        const v = this.g8(x);
        if (o.comm) list.push(this.keeps(a, A) && this.after(v, a) && [...v, ...a, { ...ins(o.reg, "m"), vol }, store]);
        list.push(this.keeps(a, E) && this.after(v, a) && [...v, mov("e", "a"), ...a, load, ins(o.reg, "e"), store]);
        list.push(this.after(v, a) && [...v, ins("push", "psw"), ...a, ins("pop", "d"), load, ins(o.reg, "d"), store]);
        return this.best(list);
    }

    private copy(e: Extract<Expr, { k: "copy" }>): Frag {
        const { l, r, n } = e;
        const loop = (): Frag => {
            // __copy counts down C, then B passes of 256
            const passes = (n >> 8) + (n & 255 ? 1 : 0);
            const code = [...this.two(l, r), lxi("b", (passes << 8) | (n & 255)), { ...helper("__copy"), extra: 39 * n }];
            if (!this.allocMask) return code;
            const id = ++this.saveIds;
            return [{ op: "save", id, list: ["bc"] }, ...code, { op: "restore", id, list: ["bc"], ret: 0 }];
        };
        // Small blocks: byte by byte without a loop, or word by word between
        // two fixed addresses.
        const bytes = (): Frag | undefined => {
            if (n > 8) return;
            const code = this.two(l, r);
            for (let k = 0; k < n; k++) code.push(ins("ldax", "d"), mov("m", "a"), ...(k < n - 1 ? [ins("inx", "h"), ins("inx", "d")] : []));
            return code;
        };
        const words = (): Frag | undefined => {
            if (n > 16 || l.k !== "addr" || r.k !== "addr" || l.s.t.vol || r.s.t.vol) return;
            const at = (a: Extract<Expr, { k: "addr" }>, d: number, size: 1 | 2): Mem => ({ ...this.addrImm(a, d), size });
            const code: Frag = [];
            for (let k = 0; k + 1 < n; k += 2) code.push({ op: "lhld", mem: at(r, k, 2) }, { op: "shld", mem: at(l, k, 2) });
            if (n % 2) code.push({ op: "lda", mem: at(r, n - 1, 1) }, { op: "sta", mem: at(l, n - 1, 1) });
            return code;
        };
        return this.best([loop(), bytes(), words()]);
    }

    // The value of e in any register or pair.
    private toReg(e: Expr, r: string): Frag {
        const m = placeMask[r];
        if (r.length === 1) {
            const x = peel(e);
            if (r === "a") return this.g8(e);
            if (x.k === "num") return [mvi(r, x.v)];
            if (x.k === "reg" && x.r === r) return [{ op: "nop", uses: m }];
            if (this.home(x)) return [mov(r, this.home(x)!.at(-1)!)];
            return [...this.g8(e), mov(r, "a")];
        }
        if (r === "hl") return this.g16(e);
        if (r === "de") return this.best(this.inDE(e));
        const x = peel16(e);
        if (x.k === "num") return [lxi("b", x.v)];
        if (x.k === "addr") return [lxi("b", this.addrImm(x))];
        if (this.home(x) === "bc" || (x.k === "reg" && x.r === "bc")) return [{ op: "nop", uses: BC }];
        if (fits8(e)) return this.best([[...this.g8(e), mov("c", "a"), mvi("b", 0)], [...this.g16(e), mov("b", "h"), mov("c", "l")]]);
        return [...this.g16(e), mov("b", "h"), mov("c", "l")];
    }

    // ------------------------------------------------------------ calls

    private result(e: Extract<Expr, { k: "call" }>, want: 1 | 2): Frag {
        const r = resultPlace(e.ft);
        if (!r) return this.fail("a function without a result is used in an expression");
        const byte = sizeOf(e.ft.ret) === 1;
        if (byte) {
            const get = r === "a" ? [] : r === "cy" ? [ins("sbb", "a"), alui("ani", 1)] : [mov("a", r.at(-1)!)];
            return want === 1 ? get : [...get, ...this.extend(e)];
        }
        if (want === 1) return [mov("a", r.at(-1)!)];
        return r === "hl" || r === "dehl" ? [] : r === "de" ? [ins("xchg")] : [mov("h", r[0]), mov("l", r[1])];
    }

    // A call and its result in A or HL. One that comes back in B or C is taken
    // from there before the variables saved around the call return to them.
    private callFor(e: Extract<Expr, { k: "call" }>, want: 1 | 2): Frag {
        const r = resultPlace(e.ft);
        return r && placeMask[r] & BC ? this.call(e, want) : [...this.call(e), ...this.result(e, want)];
    }

    private call(e: Extract<Expr, { k: "call" }>, want?: 1 | 2): Frag {
        const { f, ft } = e;
        const pl = places(ft, f);
        const callee = f && this.compiled.get(f);
        const inGroup = f ? this.prog.byName.get(f)?.scc === this.info.scc : this.info.recursive;
        const reenters = this.info.recursive && inGroup;
        interface Arg {
            code: Frag; // straight into place
            push: Frag; // on the stack
            pop: Frag;
            target: number;
            bc: boolean; // the place is in B or C
            r?: string;
        }
        // Variable arguments go on the stack, the last one first; the caller
        // takes them off again.
        const named = ft.params.length;
        const pushes = e.args.slice(named).reverse().flatMap((a) => [...this.g16(a), ins("push", "h")]);
        const words = e.args.length - named;
        const jobs: Arg[] = e.args.slice(0, named).map((a, n) => {
            const p = pl[n];
            const byte = sizeOf(ft.params[n].t) === 1;
            const push = byte ? [...this.g8(a), ins("push", "psw")] : [...this.g16(a), ins("push", "h")];
            if ("slot" in p) {
                if (!p.slot) return this.fail("too many arguments for a call through a pointer: they must fit in registers");
                const mem: Mem = { sym: p.slot.asm, n: 0, size: byte ? 1 : 2 };
                const put: Ins = { op: byte ? "sta" : "shld", mem };
                return { code: [...(byte ? this.g8(a) : this.g16(a)), put], push, pop: [ins("pop", byte ? "psw" : "h"), put], target: ARGS, bc: false };
            }
            const { r } = p;
            const pop = byte
                ? r === "a" ? [ins("pop", "psw")] : (() => {
                    const pair = "bc".includes(r) ? "b" : "de".includes(r) ? "d" : "h";
                    return r === pair ? [ins("pop", pair)] : [ins("pop", pair), mov(r, pair)];
                })()
                : [ins("pop", { hl: "h", de: "d", bc: "b" }[r]!)];
            return { r, code: this.toReg(a, r), push, pop, target: placeMask[r], bc: (placeMask[r] & BC) !== 0 };
        });
        if (e.p) {
            // An indirect call goes through a JMP whose operand is filled in here.
            const put: Ins = { op: "shld", mem: { sym: "__jump", n: 1, size: 2, vol: true } };
            const v = this.g16(e.p);
            jobs.push({ code: [...v, put], push: [...v, ins("push", "h")], pop: [ins("pop", "h"), put], target: ARGS, bc: false });
        }

        // Orders the jobs so that none disturbs an argument already in place;
        // the ones that cannot be ordered go through the stack.
        const arrange = (jobs: Arg[]): Frag | undefined => {
            // Pops: static slots first, they pass through HL and A. A byte whose
            // neighbour is in place already comes through A, which is then last.
            const popsOf = (pushed: Arg[]): Map<Arg, Frag> => {
                const inRegs = pushed.filter((j) => j.target !== ARGS);
                const shared = inRegs.some((x) => inRegs.some((y) => x !== y && clobbers(x.pop) & y.target));
                const rank = (j: Arg) => (j.target === ARGS ? 0 : shared && j.target === A ? 2 : 1);
                const out = new Map<Arg, Frag>();
                let done = 0;
                for (const j of [...pushed].sort((x, y) => rank(x) - rank(y))) {
                    out.set(j, clobbers(j.pop) & done ? [ins("pop", "psw"), mov(j.r!, "a")] : j.pop);
                    if (j.target !== ARGS) done |= j.target;
                }
                return out;
            };
            const pushed: Arg[] = reenters ? jobs.filter((j) => j.target === ARGS && !e.p) : [];
            if (pushed.length) pushed.push(...jobs.filter((j) => !pushed.includes(j)));
            let direct = jobs.filter((j) => !pushed.includes(j));
            for (;;) {
                const order: Arg[] = [];
                const pops = popsOf(pushed);
                const left = direct.slice();
                while (left.length) {
                    // Who may come last among those left?
                    const n = left.findIndex((x) =>
                        [...left, ...pushed].every((y) => {
                            if (y === x) return true;
                            const other = pops.get(y) ?? y.code;
                            return (clobbers(x.code) & y.target) === 0 && (clobbers(other) & exposed(x.code)) === 0;
                        }),
                    );
                    if (n < 0) break;
                    order.unshift(...left.splice(n, 1));
                }
                if (!left.length) {
                    return [...[...pops.keys()].reverse().flatMap((j) => j.push), ...[...pops.values()].flat(), ...order.flatMap((j) => j.code)];
                }
                const worst = left.reduce((x, y) => (cost(y.code) > cost(x.code) ? y : x));
                pushed.push(worst);
                direct = direct.filter((j) => j !== worst);
            }
        };

        let uses = this.pins;
        const argSlots: string[] = [];
        pl.forEach((p) => {
            if ("r" in p) uses |= placeMask[p.r];
            else if (p.slot) argSlots.push(p.slot.asm);
        });
        const at = f?.at;
        let defs = ft.clobbers !== undefined ? ft.clobbers | FLAGS : callee && !reenters ? callee.defs : ALL;
        const res = resultPlace(ft);
        if (res) defs |= placeMask[res];
        if (words) defs |= DE | (res ? 0 : HL); // taking the arguments off the stack
        const go: Ins = { op: "call", to: e.p ? "__jump" : at !== undefined ? hex(at) : f!.asm, uses, defs, reenters, argSlots, extra: 60, stackArgs: words > 0 };
        const drop = (): Frag => {
            if (words > 4 && (!res || res === "hl" || res === "a")) return [ins("xchg"), lxi("h", words * 2), ins("dad", "sp"), ins("sphl"), ins("xchg")];
            if (!res || res === "hl" || res === "a") return Array.from({ length: words }, () => ins("pop", "d"));
            return Array.from({ length: words * 2 }, () => ins("inx", "sp"));
        };

        const list: string[] = reenters ? [...this.slots.keys()] : [];
        const placed = arrange(jobs)!;
        if (words && clobbers(pushes) & exposed(placed) & NOBC) this.fail("a register variable is overwritten by the variable arguments: copy it to an ordinary variable first");
        const args = [...pushes, ...placed];
        const ret = want ? (want === 1 ? A : HL) : res ? placeMask[res] & ~BC : 0;
        const after = (): Frag => [...drop(), ...(want ? this.result(e, want) : [])];
        const wantBC = this.allocMask && ((clobbers(args) | defs) & this.allocMask) !== 0;
        if (!wantBC && !list.length) return [...args, go, ...after()];
        const id = ++this.saveIds;
        const wrap = (before: Frag, inner: Frag, l: string[]): Frag => [...before, { op: "save", id, list: l }, ...inner, go, ...after(), { op: "restore", id, list: l, ret }];
        const changed = e.args.some((a) => this.changesBC(a)) || (e.p && this.changesBC(e.p));
        if (!wantBC) return wrap([], args, list);
        list.push("bc");
        if (!changed) return wrap([], args, list);
        if (words) throw new RejectAlloc();
        // The arguments change a register variable: save after computing them.
        if (list.length > 1) throw new RejectAlloc();
        const toBC = jobs.filter((j) => j.bc);
        if (!toBC.length) return wrap(args, [], list);
        if (jobs.length === 1 && !e.p) {
            const byte = sizeOf(ft.params[0].t) === 1;
            const r = (pl[0] as { r: string }).r;
            if (byte) return wrap(this.g8(e.args[0]), [mov(r, "a")], list);
            return wrap(this.g16(e.args[0]), [mov("b", "h"), mov("c", "l")], list);
        }
        throw new RejectAlloc();
    }
    private changesBC(e: Expr): boolean {
        return ((e.k === "assign" || e.k === "inc" || e.k === "rmw") && this.home(e.l) !== undefined) || (e.k === "divmod" && !!(this.home(e.q) ?? this.home(e.m))) || (e.k === "lcall" && !!(this.home(e.lo) ?? this.home(e.hi))) || children(e).some((x) => this.changesBC(x));
    }

    // ------------------------------------------------------------ statements

    private mark(code: Frag): Frag {
        return code.map((i) => (i.weight === undefined ? { ...i, weight: this.weight } : i));
    }
    private inLoop<T>(f: () => T): T {
        const w = this.weight;
        this.weight = Math.min(w * 8, 512);
        const r = f();
        this.weight = w;
        return r;
    }

    private regsRead(e: Expr): number {
        return children(e).reduce((m, x) => m | this.regsRead(x), e.k === "reg" ? (placeMask[e.r] ?? 0) : 0);
    }
    private list(stmts: Stmt[]): Frag {
        const out: Frag = [];
        let pinned = 0; // registers loaded by "HL = ..." for what follows
        stmts.forEach((s, n) => {
            if (s.k !== "expr" && s.k !== "asm") {
                pinned = 0;
                out.push(...this.stmt(s));
                return;
            }
            const sets = s.k === "expr" && s.e.k === "assign" && s.e.l.k === "reg" ? placeMask[s.e.l.r] : 0;
            const calls = s.k === "asm" || (!sets && s.e.k === "call");
            let keep = sets ? pinned & ~sets : 0;
            if (!calls && s.k === "expr" && (sets || this.regsRead(s.e))) {
                // Registers that the statements right after this one still read.
                for (let k = n + 1; k < stmts.length; k++) {
                    const x = stmts[k];
                    if (x.k !== "expr" || x.e.k !== "assign") break;
                    const m = this.regsRead(x.e.r);
                    if (!m) break;
                    keep |= m & ~sets;
                }
            }
            this.pins = calls ? pinned : 0;
            const code = s.k === "expr" ? this.void(s.e) : this.stmt(s);
            this.pins = 0;
            const lost = clobbers(code) & keep & ~FLAGS;
            if (lost) {
                const pairs = [[A, "psw"], [HL, "h"], [DE, "d"], [BC, "b"]] as const;
                const save = pairs.filter(([m]) => lost & m).map(([, p]) => p);
                if (pairs.some(([m]) => lost & m && sets & m)) this.fail("register variables: load the pair as a whole (HL = ...) instead of its halves");
                out.push(...this.mark([...save.map((p) => ins("push", p)), ...code, ...[...save].reverse().map((p) => ins("pop", p))]));
            } else out.push(...this.mark(code));
            pinned = sets ? pinned | sets : 0;
        });
        return out;
    }

    private caseLabel(name: string): string {
        let l = this.cases.get(name);
        if (!l) this.cases.set(name, (l = newLabel()));
        return l;
    }

    stmt(s: Stmt): Frag {
        switch (s.k) {
            case "expr": return this.mark(this.void(s.e));
            case "block": return this.list(s.list);
            case "if": {
                const no = newLabel();
                const c = this.mark(this.cond(s.c, no, false));
                const a = this.stmt(s.a);
                if (!s.b) return [...c, ...a, label(no)];
                const end = newLabel();
                return [...c, ...a, ...this.mark([jump("", end)]), label(no), ...this.stmt(s.b), label(end)];
            }
            case "while": return this.loop(s.c, undefined, s.body, false);
            case "do": {
                const top = newLabel();
                const next = newLabel();
                const end = newLabel();
                this.breaks.push(end);
                this.continues.push(next);
                const body = this.inLoop(() => [label(top), ...this.stmt(s.body), label(next), ...this.mark(this.cond(s.c, top, true))]);
                this.breaks.pop();
                this.continues.pop();
                return [...body, label(end)];
            }
            case "for": {
                const init = s.init ? this.stmt(s.init) : [];
                return [...init, ...this.loop(s.c, s.step, s.body, this.runsOnce(s))];
            }
            case "return": {
                const r = resultPlace(this.ft);
                const uses = this.retUses();
                const v = s.e ? this.mark(this.toResult(s.e, r!)) : [];
                return [...v, ...this.mark(this.exit ? [jump("", this.exit)] : [{ op: "ret", uses }])];
            }
            case "break": return this.mark([jump("", this.breaks.at(-1)!)]);
            case "continue": return this.mark([jump("", this.continues.at(-1)!)]);
            case "goto": return this.mark([jump("", this.caseLabel(s.name))]);
            case "label": return [label(this.caseLabel(s.name))];
            case "case": return [label(this.caseLabel(s.label))];
            case "switch": return this.switch(s);
            case "asm": return this.mark(this.asm(s));
        }
    }
    retUses(): number {
        const r = resultPlace(this.ft);
        return r ? placeMask[r] : 0;
    }
    private toResult(e: Expr, r: string): Frag {
        if (r === "cy") return [...this.g8(e), ins("rar")];
        if (r === "dehl") return e.k === "pair" ? this.two(e.l, e.r) : this.fail("internal error: long result");
        return this.toReg(e, r);
    }

    private loop(c: Expr | undefined, step: Expr | undefined, body: Stmt, entered: boolean): Frag {
        const top = newLabel();
        const test = newLabel();
        const next = step ? newLabel() : test;
        const end = newLabel();
        this.breaks.push(end);
        this.continues.push(next);
        const forever = !c || (c.k === "num" && c.v !== 0);
        const code = this.inLoop(() => [
            label(top),
            ...this.stmt(body),
            ...(step ? [label(next), ...this.mark(this.void(step))] : []),
            label(test),
            ...this.mark(forever ? [jump("", top)] : this.cond(c, top, true)),
        ]);
        this.breaks.pop();
        this.continues.pop();
        if (c?.k === "num" && c.v === 0) return [];
        return [...(entered || forever ? [] : this.mark([jump("", test)])), ...code, label(end)];
    }
    // for (i = 0; i < 10; ...) needs no test before the first pass.
    private runsOnce(s: Extract<Stmt, { k: "for" }>): boolean {
        let i = s.init;
        while (i?.k === "block") i = i.list.at(-1);
        if (i?.k !== "expr" || i.e.k !== "assign" || i.e.l.k !== "sym" || i.e.r.k !== "num" || s.c?.k !== "cmp" || s.c.r.k !== "num") return false;
        const v = peel16(s.c.l.k === "cast" ? s.c.l.e : s.c.l);
        if (v.k !== "sym" || v.s !== i.e.l.s || v.off !== i.e.l.off) return false;
        const signed = s.c.l.t.k === "int" && s.c.l.t.signed;
        const x = signed ? i.e.r.v : i.e.r.v & 0xffff;
        const y = s.c.r.v;
        return { "<": x < y, "<=": x <= y, ">": x > y, ">=": x >= y, "==": x === y, "!=": x !== y }[s.c.op];
    }

    private switch(s: Extract<Stmt, { k: "switch" }>): Frag {
        const end = newLabel();
        this.breaks.push(end);
        const body = this.stmt(s.body);
        this.breaks.pop();
        const other = s.def ? this.caseLabel(s.def) : end;
        const [lo, hi] = range(s.e);
        const cases = s.cases.filter((c) => c.v >= lo && c.v <= hi).map((c) => ({ v: c.v, to: this.caseLabel(c.label) }));
        const code: Frag = [];
        const vs = cases.map((c) => c.v);
        const min = Math.min(...vs);
        const max = Math.max(...vs);
        if (cases.length >= 7 && max - min < 128 && cases.length * 2 >= max - min + 1) {
            const table = newLabel();
            const targets = Array.from({ length: max - min + 1 }, (_, n) => cases.find((c) => c.v === min + n)?.to ?? other);
            this.tables.push({ label: table, targets });
            if (fits8(s.e)) {
                code.push(...this.g8(s.e));
                if (min) code.push(alui("sui", min));
                if (!(lo >= min && hi <= max)) code.push(alui("cpi", max - min + 1), jump("nc", other));
                code.push(mov("l", "a"), mvi("h", 0));
            } else {
                code.push(...this.g16(s.e), lxi("d", -min), ins("dad", "d"), mov("a", "h"), ins("ora", "a"), jump("nz", other), mov("a", "l"), alui("cpi", max - min + 1), jump("nc", other));
            }
            code.push(ins("dad", "h"), lxi("d", { sym: table, n: 0 }), ins("dad", "d"), mov("e", "m"), ins("inx", "h"), mov("d", "m"), ins("xchg"), { op: "pchl", targets });
        } else if (fits8(s.e) || (lo >= -128 && hi <= 127)) {
            if (cases.length) code.push(...this.g8(s.e));
            else code.push(...this.void(s.e));
            for (const c of cases) code.push(alui("cpi", c.v), jump("z", c.to));
            code.push(jump("", other));
        } else {
            code.push(...this.g16(s.e));
            let at = 0;
            for (const c of cases) {
                const d = ((((at - c.v) & 0xffff) ^ 0x8000) - 0x8000);
                if (Math.abs(d) <= 4) for (let k = 0; k < Math.abs(d); k++) code.push(ins(d > 0 ? "inx" : "dcx", "h"));
                else code.push(lxi("d", d), ins("dad", "d"));
                at = c.v;
                code.push(mov("a", "h"), ins("ora", "l"), jump("z", c.to));
            }
            code.push(jump("", other));
        }
        return [...this.mark(code), ...body, label(end)];
    }

    // ------------------------------------------------------------ inline assembler

    private asm(s: Extract<Stmt, { k: "asm" }>): Frag {
        const block = ++this.asmBlocks;
        const local = new Map<string, string>();
        const lines = s.text.split("\n").flatMap((l) => l.split(/\s[\/\\](?=\s+[a-zA-Z]{2,4}(?:\s|$))/));
        for (const l of lines) {
            const m = /^\s*([@.]?[A-Za-z_]\w*):/.exec(l);
            if (m) local.set(m[1].toLowerCase(), `${this.info.sym.asm}__asm${block}_${m[1].replace(/^[@.]/, "")}`);
        }
        const out: Frag = [];
        for (let l of lines) {
            const m = /^\s*([@.]?[A-Za-z_]\w*):/.exec(l);
            if (m) {
                out.push({ op: "label", to: local.get(m[1].toLowerCase())!, asm: "" });
                l = l.slice(m[0].length);
            }
            l = l.trim();
            if (!l) continue;
            // Local labels get unique names; {operands} become addresses.
            l = l.replace(/"[^"]*"|'[^']*'|[@.]?[A-Za-z_]\w*/g, (w) => local.get(w.toLowerCase()) ?? w);
            l = l.replace(/\u0001(\d+)\u0002/g, (_, n) => {
                const a = s.args[+n];
                return a.k === "num" ? hex(a.v) : immText(this.addrImm(a as Extract<Expr, { k: "addr" }>));
            });
            const [, op, rest] = /^(\S+)\s*(.*)$/.exec(l)!;
            const name = op.toLowerCase();
            const parts = rest.split(",").map((x) => x.trim());
            const known = /^(mov|mvi|lxi|lda|sta|lhld|shld|ldax|stax|xchg|xthl|add|adc|sub|sbb|ana|xra|ora|cmp|adi|aci|sui|sbi|ani|xri|ori|cpi|inr|dcr|inx|dcx|dad|rlc|rrc|ral|rar|cma|stc|cmc|daa|push|pop|sphl|pchl|in|out|jmp|j(z|nz|c|nc|m|p|pe|po)|ret|r(z|nz|c|nc|m|p|pe|po)|call|ei|di|nop|hlt)$/.test(name);
            const i: Ins = { op: known ? name : "raw", asm: l };
            if (known) {
                if (parts[0] && !/^(jmp|j[a-z]+|call|lda|sta|lhld|shld|in|out|[a-z]{2}i)$/.test(name)) i.a = parts[0].toLowerCase();
                if (name === "mvi" || name === "lxi") i.a = parts[0].toLowerCase();
                if (name === "mov") i.b = parts[1]?.toLowerCase();
                if (name[0] === "j") i.to = parts[0];
                // A jump out of the block is a call that does not come back here.
                if (name === "call" || (name[0] === "j" && ![...local.values()].includes(parts[0]))) {
                    i.to = parts[0];
                    i.uses = ALL;
                    const f = [...this.compiled.values()].find((c) => c.info.sym.asm.toLowerCase() === parts[0].toLowerCase());
                    i.defs = f ? f.defs | FLAGS : ALL;
                }
                if (name === "ret" || /^r(z|nz|c|nc|m|p|pe|po)$/.test(name)) i.uses = ALL;
            }
            out.push(i);
        }
        // Inline code may leave its results anywhere; register variables of
        // the compiler in B and C are kept.
        if (this.allocMask && out.some((i) => effects(i).defs & this.allocMask)) {
            const id = ++this.saveIds;
            return [{ op: "save", id, list: ["bc"] }, ...out, { op: "restore", id, list: ["bc"], ret: ALL & ~BC }];
        }
        return out;
    }

    // ------------------------------------------------------------ functions

    run(): Ins[] {
        const { def, info } = this;
        if (info.sym.naked) return this.stmt(def.body);
        const code: Frag = [];
        const pl = places(this.ft, info.sym);
        const incoming = pl.reduce((m, p) => m | ("r" in p ? placeMask[p.r] : 0), 0);
        const order = (r: string) => (r === "a" ? 0 : r.length === 1 ? 1 : ["hl", "de", "bc"].indexOf(r) + 2);
        const params = def.params
            .map((s, n) => ({ s, p: pl[n] }))
            .filter((x): x is { s: Sym; p: { r: string } } => "r" in x.p)
            .sort((x, y) => order(x.p.r) - order(y.p.r));
        for (const { s, p } of params) {
            const home = this.alloc.get(s);
            const m: Mem = { sym: s.asm, n: 0, size: sizeOf(s.t) as 1 | 2 };
            if (home) {
                if (home === p.r) continue;
                if (placeMask[home] & incoming) throw new RejectAlloc();
                if (home === "bc") code.push(mov("b", p.r[0]), mov("c", p.r[1]));
                else code.push(mov(home, p.r));
            } else if (p.r.length === 1) code.push(...(p.r === "a" ? [] : [mov("a", p.r)]), { op: "sta", mem: m });
            else if (p.r === "hl") code.push({ op: "shld", mem: m });
            else if (p.r === "de") code.push(ins("xchg"), { op: "shld", mem: m });
            else code.push(mov("h", "b"), mov("l", "c"), { op: "shld", mem: m });
        }
        def.params.forEach((s, n) => {
            const home = this.alloc.get(s);
            if (!home || "r" in pl[n]) return;
            if (placeMask[home] & incoming) throw new RejectAlloc();
            const mem: Mem = { sym: s.asm, n: 0, size: sizeOf(s.t) as 1 | 2 };
            if (home === "bc") code.push({ op: "lhld", mem }, mov("b", "h"), mov("c", "l"));
            else code.push({ op: "lda", mem }, mov(home, "a"));
        });
        const { va } = def;
        if (va) {
            // SP points at the return address; the variable arguments follow it.
            code.push(lxi("h", 2), ins("dad", "sp"));
            if (this.alloc.has(va)) code.push(mov("b", "h"), mov("c", "l"));
            else code.push({ op: "shld", mem: { sym: va.asm, n: 0, size: 2 } });
        }
        const fr = info.frame;
        if (fr) {
            this.exit = newLabel();
            code.push(lxi("h", -fr.size), ins("dad", "sp"), ins("sphl"));
            if (this.alloc.has(fr.fp)) code.push(mov("b", "h"), mov("c", "l"));
            else code.push({ op: "shld", mem: { sym: fr.fp.asm, n: 0, size: 2 } });
        }
        code.push(...this.stmt(def.body));
        const uses = this.retUses();
        if (fr) {
            const wide = this.ft.wide;
            const keep = !wide && (uses & HL) !== 0;
            const mem: Mem = { sym: "__lret", n: 0, size: 2 };
            if (wide) code.push(label(this.exit), { op: "shld", mem }, lxi("h", fr.size), ins("dad", "sp"), ins("sphl"), { op: "lhld", mem });
            else code.push(label(this.exit), ...(keep ? [ins("xchg")] : []), lxi("h", fr.size), ins("dad", "sp"), ins("sphl"), ...(keep ? [ins("xchg")] : []));
        }
        code.push({ op: "ret", uses });
        return code;
    }
}
export type { CType };
