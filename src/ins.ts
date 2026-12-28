// The instruction model: every instruction the compiler emits is an Ins with
// precise register, flag and memory effects. Code selection and the optimizer
// both work from these effects.

export const A = 1, B = 2, C = 4, D = 8, E = 16, H = 32, L = 64;
export const ZF = 128; // Z, S, P and AC
export const CY = 256;
// "Argument slots": set by code that fills static argument slots or the
// indirect-call vector, destroyed by any call to compiled code.
export const ARGS = 512;
export const BC = B | C, DE = D | E, HL = H | L, FLAGS = ZF | CY;
export const ALL = A | BC | DE | HL | FLAGS;

export const regMask: Record<string, number> = { a: A, b: B, c: C, d: D, e: E, h: H, l: L };
export const pairMask: Record<string, number> = { b: BC, d: DE, h: HL, sp: 0, psw: A | FLAGS };
// Names used in __reg()/__clobbers() and for the register variables.
export const placeMask: Record<string, number> = {
    ...regMask, bc: BC, de: DE, hl: HL, dehl: DE | HL, psw: A | FLAGS, cy: CY, zf: ZF,
};

// A constant operand: a number or a symbol plus an offset.
export interface Imm {
    sym?: string;
    n: number;
    part?: "lo" | "hi";
}
// A memory operand at a known address.
export interface Mem {
    sym?: string;
    n: number;
    size: 1 | 2;
    vol?: boolean;
}

export interface Ins {
    op: string;
    a?: string; // first register operand
    b?: string; // second register operand
    imm?: Imm;
    mem?: Mem; // lda/sta/lhld/shld, or what M is known to point at
    to?: string; // jump or call target, or the label name
    targets?: string[]; // pchl through a jump table
    uses?: number; // call, ret: registers read
    defs?: number; // call: registers destroyed
    pure?: boolean; // call: does not touch C memory (runtime helpers)
    reenters?: boolean; // call: may re-enter this function
    stackArgs?: boolean; // call: the callee may write to what was pushed
    argSlots?: string[]; // call: static argument slots it reads
    id?: number; // save/restore pair
    list?: string[]; // save/restore: private slots, or "bc"
    ret?: number; // restore: registers holding the call result
    asm?: string; // inline assembler, kept verbatim
    vol?: boolean;
    weight?: number; // estimated execution frequency
    extra?: number; // call: estimated T-states of the callee
}

export const hex = (n: number) => {
    n &= 0xffff;
    if (n < 10) return String(n);
    const s = n.toString(16).toUpperCase();
    return (/^[A-F]/.test(s) ? "0" : "") + s + "h";
};

export function immText(i: Imm): string {
    let n = i.n;
    if (i.sym === undefined) {
        if (i.part === "lo") n &= 0xff;
        if (i.part === "hi") n = (n >> 8) & 0xff;
        return hex(n);
    }
    n = ((n & 0xffff) ^ 0x8000) - 0x8000;
    const s = n === 0 ? i.sym : n > 0 ? `${i.sym}+${n}` : `${i.sym}-${-n}`;
    return i.part === "lo" ? `LOW(${s})` : i.part === "hi" ? `HIGH(${s})` : s;
}

const memM = "m";
const isAlu = new Set(["add", "adc", "sub", "sbb", "ana", "xra", "ora", "cmp"]);
const isAluImm = new Set(["adi", "aci", "sui", "sbi", "ani", "xri", "ori", "cpi"]);
export const condFlag: Record<string, number> = { z: ZF, nz: ZF, m: ZF, p: ZF, pe: ZF, po: ZF, c: CY, nc: CY };
export const invert: Record<string, string> = { z: "nz", nz: "z", c: "nc", nc: "c", m: "p", p: "m", pe: "po", po: "pe" };

export const isCondJump = (i: Ins) => i.op[0] === "j" && i.op !== "jmp";
export const isCondRet = (i: Ins) => i.op[0] === "r" && i.op.slice(1) in condFlag;
export const isCondCall = (i: Ins) => i.op[0] === "c" && i.op.slice(1) in condFlag;
export const isExit = (i: Ins) => i.op === "jmp" || i.op === "ret" || i.op === "pchl" || i.op === "hlt";

const rm = (r?: string) => (r === undefined ? 0 : r === memM ? HL : (regMask[r] ?? 0));
const rd = (r?: string) => (r === undefined || r === memM ? 0 : (regMask[r] ?? 0));

export interface Effects {
    uses: number;
    defs: number;
}
const cache = new WeakMap<Ins, Effects>();
export function effects(i: Ins): Effects {
    let e = cache.get(i);
    if (!e) cache.set(i, (e = compute(i)));
    return e;
}

function compute(i: Ins): Effects {
    const { op, a, b } = i;
    const eff = (uses: number, defs: number) => ({ uses, defs });
    if (op === "nop") return eff(i.uses ?? 0, 0);
    if (op === "label" || op === "ei" || op === "di") return eff(0, 0);
    if (op === "save") return eff(0, i.list!.some((x) => x !== "bc") ? HL : 0);
    if (op === "restore") {
        // "bc" is given back its old value; slots go back through HL (and DE).
        return eff(0, (i.list!.some((x) => x !== "bc") ? HL | DE : 0) & ~(i.ret ?? 0));
    }
    if (op === "mov") return eff(rm(b) | (a === memM ? HL : 0), rd(a));
    if (op === "mvi") return eff(a === memM ? HL : 0, rd(a));
    if (op === "lxi") return eff(0, pairMask[a!]);
    if (op === "lda") return eff(0, A);
    if (op === "sta") return eff(A, 0);
    if (op === "lhld") return eff(0, HL);
    if (op === "shld") return eff(HL, 0);
    if (op === "ldax") return eff(pairMask[a!], A);
    if (op === "stax") return eff(A | pairMask[a!], 0);
    if (op === "xchg") return eff(DE | HL, DE | HL);
    if (op === "xthl") return eff(HL, HL);
    if (isAlu.has(op)) {
        let uses = A | rm(a);
        if (a === "a" && (op === "xra" || op === "sub" || op === "sbb")) uses = 0; // the old A does not matter
        if (op === "adc" || op === "sbb") uses |= CY;
        return eff(uses, (op === "cmp" ? 0 : A) | FLAGS);
    }
    if (isAluImm.has(op)) return eff(A | (op === "aci" || op === "sbi" ? CY : 0), (op === "cpi" ? 0 : A) | FLAGS);
    if (op === "inr" || op === "dcr") return eff(rm(a), rd(a) | ZF);
    if (op === "inx" || op === "dcx") return eff(pairMask[a!], pairMask[a!]);
    if (op === "dad") return eff(HL | pairMask[a!], HL | CY);
    if (op === "rlc" || op === "rrc") return eff(A, A | CY);
    if (op === "ral" || op === "rar") return eff(A | CY, A | CY);
    if (op === "cma") return eff(A, A);
    if (op === "daa") return eff(A | FLAGS, A | FLAGS);
    if (op === "stc") return eff(0, CY);
    if (op === "cmc") return eff(CY, CY);
    // The compiler itself pushes PSW only to keep A.
    if (op === "push") return eff(a === "psw" && i.asm === undefined ? A : pairMask[a!], 0);
    if (op === "pop") return eff(0, pairMask[a!]);
    if (op === "sphl") return eff(HL, 0);
    if (op === "pchl") return i.targets ? eff(HL, 0) : eff(ALL, ALL);
    if (op === "in") return eff(0, A);
    if (op === "out") return eff(A, 0);
    if (op === "jmp") return eff(i.uses ?? 0, i.defs ?? 0);
    if (op === "ret") return eff(i.uses ?? 0, 0);
    if (op === "call") return eff(i.uses ?? ALL, i.defs ?? ALL);
    if (isCondJump(i)) return eff((condFlag[op.slice(1)] ?? FLAGS) | (i.uses ?? 0), i.defs ?? 0);
    if (isCondRet(i)) return eff((condFlag[op.slice(1)] ?? FLAGS) | (i.uses ?? 0), 0);
    if (op === "hlt") return eff(0, 0);
    return eff(ALL, ALL); // conditional calls, rst, raw data
}

const T: Record<string, number> = {
    lxi: 10, lda: 13, sta: 13, lhld: 16, shld: 16, ldax: 7, stax: 7, xchg: 4, xthl: 18, inx: 5, dcx: 5, dad: 10,
    push: 11, pop: 10, sphl: 5, pchl: 5, jmp: 10, call: 17, ret: 10, in: 10, out: 10, label: 0,
};
export function tstates(i: Ins): number {
    if (i.op === "save") return i.list!.reduce((n, x) => n + (x === "bc" ? 11 : 27), 0);
    if (i.op === "restore") return i.list!.reduce((n, x) => n + (x === "bc" ? 10 : 26), 0);
    if (i.op === "call") return 17 + (i.extra ?? 0);
    if (i.op in T) return T[i.op];
    if (i.op === "mov") return i.a === "m" || i.b === "m" ? 7 : 5;
    if (i.op === "mvi") return i.a === "m" ? 10 : 7;
    if (isAlu.has(i.op)) return i.a === "m" ? 7 : 4;
    if (isAluImm.has(i.op)) return 7;
    if (i.op === "inr" || i.op === "dcr") return i.a === "m" ? 10 : 5;
    if (isCondJump(i)) return 10;
    if (isCondRet(i)) return 8;
    return 4;
}
const three = new Set(["lxi", "lda", "sta", "lhld", "shld", "jmp", "call"]);
export function bytes(i: Ins): number {
    if (i.op === "label") return 0;
    if (i.op === "save" || i.op === "restore") return i.list!.reduce((n, x) => n + (x === "bc" ? 1 : 4), 0);
    if (three.has(i.op) || isCondJump(i)) return 3;
    if (i.op === "mvi" || isAluImm.has(i.op) || i.op === "in" || i.op === "out") return 2;
    return 1;
}

// One byte is worth this many T-states when choosing between sequences.
export const BYTE_COST = 3;
export const cost = (code: Ins[]) => code.reduce((n, i) => n + tstates(i) + BYTE_COST * bytes(i), 0);

// Registers needed before i, given those needed after it.
export function liveBefore(i: Ins, live: number): number {
    if (i.op === "xchg" && i.asm === undefined) {
        // each half is needed only if the other one is needed afterwards
        return (live & ~(DE | HL)) | ((live & DE) << 2) | ((live & HL) >> 2);
    }
    // The old carry ends up in A only.
    if ((i.op === "ral" || i.op === "rar") && !(live & A)) return (live & ~CY) | A;
    const e = effects(i);
    return (live & ~e.defs) | e.uses;
}

const masks = new WeakMap<Ins[], { defs: number; exposed: number }>();
function fragMasks(code: Ins[]) {
    let m = masks.get(code);
    if (!m) {
        m = { defs: 0, exposed: 0 };
        // Jumps inside a fragment only go forward, so one backward pass
        // finds what is live on entry.
        const at = new Map<string, number>();
        let live = 0;
        for (let k = code.length - 1; k >= 0; k--) {
            const i = code[k];
            const e = effects(i);
            m.defs |= e.defs | (i.op === "call" && !i.pure ? ARGS : 0);
            if (i.op === "label") at.set(i.to!, live);
            else if (isExit(i)) live = at.get(i.to ?? "") ?? 0;
            else if (isCondJump(i)) live |= at.get(i.to!) ?? 0;
            live = liveBefore(i, live);
        }
        m.exposed = live;
        masks.set(code, m);
    }
    return m;
}
export const clobbers = (code: Ins[]) => fragMasks(code).defs;
// Registers whose value on entry matters.
export const exposed = (code: Ins[]) => fragMasks(code).exposed;

export function text(i: Ins): string {
    if (i.asm !== undefined) return i.op === "label" ? `${i.to}:` : `    ${i.asm}`;
    if (i.op === "label") return `${i.to}:`;
    const parts: string[] = [];
    if (i.a) parts.push(i.a);
    if (i.b) parts.push(i.b);
    if (i.imm) parts.push(immText(i.imm));
    if (i.mem && (i.op === "lda" || i.op === "sta" || i.op === "lhld" || i.op === "shld")) parts.push(immText(i.mem));
    if (i.to) parts.push(i.to);
    return `    ${i.op.padEnd(5)}${parts.join(", ")}`.trimEnd();
}

// Constructors.
export const ins = (op: string, a?: string, b?: string): Ins => ({ op, a, b });
export const mov = (a: string, b: string): Ins => ({ op: "mov", a, b });
export const mvi = (a: string, n: number | Imm): Ins => ({ op: "mvi", a, imm: typeof n === "number" ? { n: n & 0xff } : n });
export const lxi = (a: string, n: number | Imm): Ins => ({ op: "lxi", a, imm: typeof n === "number" ? { n: n & 0xffff } : n });
export const alui = (op: string, n: number): Ins => ({ op, imm: { n: n & 0xff } });
export const label = (to: string): Ins => ({ op: "label", to });
export const jump = (cc: string, to: string): Ins => ({ op: cc === "" ? "jmp" : "j" + cc, to });
