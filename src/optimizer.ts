// Machine-level optimizer. Works on one function at a time:
//   - jump clean-up and unreachable code removal;
//   - forward value tracking: what each register and memory byte holds, used
//     to drop repeated loads and to replace memory loads by register moves;
//   - liveness of registers, flags and private slots (locals whose address is
//     never taken), used to drop dead instructions and dead stores;
//   - peephole rewrites.
import {
    A, ALL, BC, CY, DE, FLAGS, HL, bytes, effects, ins, invert, isCondJump, isCondRet, isExit, liveBefore, lxi, mov,
    mvi, pairMask, regMask, type Imm, type Ins, type Mem,
} from "./ins.ts";

export interface OptContext {
    // Private slots of this function and their sizes in bytes.
    slots: Map<string, number>;
    retUses: number; // registers that carry the return value
}

const hasM = (i: Ins) => i.a === "m" || i.b === "m";

// ---------------------------------------------------------------- jumps

function cleanJumps(code: Ins[]): Ins[] {
    let changed = true;
    while (changed) {
        changed = false;
        const at = new Map<string, number>();
        code.forEach((i, n) => i.op === "label" && at.set(i.to!, n));
        const next = (n: number) => {
            while (n < code.length && code[n].op === "label") n++;
            return n;
        };
        const out: Ins[] = [];
        let dead = false;
        for (let n = 0; n < code.length; n++) {
            let i = code[n];
            if (i.op === "label") dead = false;
            else if (dead && i.asm === undefined) {
                changed = true;
                continue;
            }
            if (i.asm !== undefined) {
                dead = false;
                out.push(i);
                continue;
            }
            if ((i.op === "jmp" || isCondJump(i)) && at.has(i.to!)) {
                const t = next(at.get(i.to!)!);
                const target = code[t];
                if (t === next(n + 1) || target === i) {
                    if (target !== i) {
                        changed = true;
                        continue;
                    }
                } else if (target && target.asm === undefined) {
                    if (target.op === "jmp" && target.to !== i.to) {
                        i = { ...i, to: target.to, uses: target.uses, defs: target.defs };
                        changed = true;
                    } else if (target.op === "ret") {
                        i = i.op === "jmp" ? { ...target } : { op: "r" + i.op.slice(1), uses: target.uses };
                        changed = true;
                    }
                }
                // jcc over a jmp
                const j = code[n + 1];
                if (isCondJump(i) && j?.op === "jmp" && j.asm === undefined && !j.defs && at.has(i.to!) && next(n + 2) === next(at.get(i.to!)!)) {
                    i = { ...i, op: "j" + invert[i.op.slice(1)], to: j.to };
                    n++;
                    changed = true;
                } else if (isCondJump(i) && j?.op === "ret" && j.asm === undefined && at.has(i.to!) && next(n + 2) === next(at.get(i.to!)!)) {
                    i = { op: "r" + invert[i.op.slice(1)], uses: j.uses };
                    n++;
                    changed = true;
                }
            }
            out.push(i);
            if (isExit(i)) dead = true;
        }
        const used = new Set<string>();
        for (const i of out) {
            if (i.op !== "label" && i.to) used.add(i.to);
            i.targets?.forEach((t) => used.add(t));
        }
        code = out.filter((i) => {
            if (i.op !== "label" || i.asm !== undefined || used.has(i.to!)) return true;
            changed = true;
            return false;
        });
    }
    return code;
}

// ---------------------------------------------------------------- liveness

interface Live {
    regs: number;
    slots: bigint;
}
class Liveness {
    after: Live[] = [];
    bit = new Map<string, bigint>();
    restores = new Map<number, Live>(); // live after each restore
    private labels = new Map<string, Live>();

    constructor(code: Ins[], private ctx: OptContext) {
        let n = 0;
        for (const s of ctx.slots.keys()) this.bit.set(s, 1n << BigInt(n++));
        let changed = true;
        while (changed) {
            changed = false;
            let live: Live = { regs: 0, slots: 0n };
            for (let k = code.length - 1; k >= 0; k--) {
                const i = code[k];
                live = this.out(i, live);
                this.after[k] = live;
                live = this.before(i, live);
                if (i.op === "label") {
                    const old = this.labels.get(i.to!);
                    if (!old || old.regs !== live.regs || old.slots !== live.slots) {
                        this.labels.set(i.to!, live);
                        changed = true;
                    }
                }
            }
        }
    }

    private target(to?: string): Live {
        return (to !== undefined && this.labels.get(to)) || { regs: 0, slots: 0n };
    }

    // Live after i, given what is live before the next instruction.
    out(i: Ins, next: Live): Live {
        if (i.op === "jmp") return this.target(i.to);
        if (i.op === "ret" || i.op === "hlt") return { regs: 0, slots: 0n };
        if (i.op === "pchl") {
            let r: Live = { regs: 0, slots: 0n };
            for (const t of i.targets ?? []) {
                const l = this.target(t);
                r = { regs: r.regs | l.regs, slots: r.slots | l.slots };
            }
            return r;
        }
        if (isCondJump(i)) {
            const l = this.target(i.to);
            return { regs: next.regs | l.regs, slots: next.slots | l.slots };
        }
        return next;
    }

    listBits(i: Ins): Live {
        let slots = 0n;
        let regs = 0;
        for (const s of i.list!) {
            if (s === "bc") regs |= BC;
            else slots |= this.bit.get(s) ?? 0n;
        }
        return { regs, slots };
    }

    before(i: Ins, live: Live): Live {
        let { regs, slots } = live;
        if (i.op === "restore") {
            this.restores.set(i.id!, live);
            const l = this.listBits(i);
            // Anything on the list comes back from the stack.
            return { regs: (regs & ~l.regs & ~effects(i).defs) | (i.ret ?? 0), slots: slots & ~l.slots };
        }
        if (i.op === "save") {
            const l = this.listBits(i);
            const r = this.restores.get(i.id!) ?? live;
            return { regs: regs | (r.regs & l.regs), slots: slots | (r.slots & l.slots) };
        }
        regs = liveBefore(i, regs);
        const m = i.mem;
        const b = m?.sym !== undefined ? this.bit.get(m.sym) : undefined;
        if (b !== undefined) {
            const writes = i.op === "sta" || i.op === "shld" || (i.a === "m" && (i.op === "mov" || i.op === "mvi"));
            if (!writes) slots |= b;
            else if (m!.n === 0 && m!.size >= this.ctx.slots.get(m!.sym!)!) slots &= ~b;
        }
        for (const s of i.argSlots ?? []) slots |= this.bit.get(s) ?? 0n;
        if (i.asm !== undefined && (i.op === "raw" || i.op === "pchl" || (i.op === "jmp" && !this.labels.has(i.to!)))) regs |= ALL;
        return { regs, slots };
    }

    isLiveSlot(m: Mem, k: number): boolean {
        const b = m.sym !== undefined ? this.bit.get(m.sym) : undefined;
        return b === undefined || (this.after[k].slots & b) !== 0n;
    }
}

// Instructions whose only effect is on registers and flags.
const pureOps = new Set([
    "mov", "mvi", "lxi", "lda", "lhld", "ldax", "add", "adc", "sub", "sbb", "ana", "xra", "ora", "cmp", "adi", "aci", "sui", "sbi", "ani",
    "xri", "ori", "cpi", "inr", "dcr", "inx", "dcx", "dad", "rlc", "rrc", "ral", "rar", "cma", "stc", "cmc", "daa", "xchg", "nop",
]);

function removeDead(code: Ins[], ctx: OptContext): Ins[] {
    const lv = new Liveness(code, ctx);
    const out: Ins[] = [];
    let live: Live = { regs: 0, slots: 0n };
    for (let k = code.length - 1; k >= 0; k--) {
        const i = code[k];
        const after = lv.out(i, live);
        if (i.asm === undefined && !i.vol && !i.mem?.vol && i.a !== "sp") {
            const store = i.a === "m" || i.op === "sta" || i.op === "shld" || i.op === "stax";
            const slotDead = i.mem?.sym !== undefined && lv.bit.has(i.mem.sym) && (after.slots & lv.bit.get(i.mem.sym)!) === 0n;
            const e = effects(i);
            // pop a / push a pairs are handled by the peepholes.
            if (store ? slotDead && (e.defs & after.regs) === 0 && i.op !== "call" : pureOps.has(i.op) && (e.defs & after.regs) === 0) {
                live = after;
                continue;
            }
            if (i.op === "mov" && i.a === i.b) {
                live = after;
                continue;
            }
        }
        out.push(i);
        live = lv.before(i, after);
    }
    return out.reverse();
}

// ---------------------------------------------------------------- values

let fresh = 0;
const unknown = () => "v" + ++fresh;
type Regs = Record<string, string>;
interface State {
    r: Regs;
    mem: Map<string, string>;
    stack: [string, string][];
    z?: string; // the value Z and S describe
    cy0: boolean; // CY is known to be 0
}
const REGS = ["a", "b", "c", "d", "e", "h", "l"];
const pairRegs: Record<string, [string, string]> = { b: ["b", "c"], d: ["d", "e"], h: ["h", "l"] };
const newState = (): State => ({ r: Object.fromEntries(REGS.map((r) => [r, unknown()])), mem: new Map(), stack: [], cy0: false });
const copy = (s: State): State => ({ r: { ...s.r }, mem: new Map(s.mem), stack: s.stack.slice(), z: s.z, cy0: s.cy0 });

// Where two paths join. A place keeps its value when both paths agree on it;
// otherwise places that are equal to each other on both paths, such as A and
// the variable just stored from it in each branch, share a new value.
function meet(x: State, y: State): State {
    const joined = new Map<string, string>();
    const both = (a: string, b: string) => {
        if (a === b) return a;
        const key = `${a} ${b}`;
        let id = joined.get(key);
        if (id === undefined) joined.set(key, (id = unknown()));
        return id;
    };
    const r: Regs = {};
    for (const k of REGS) r[k] = both(x.r[k], y.r[k]);
    const mem = new Map<string, string>();
    for (const [k, v] of x.mem) {
        const w = y.mem.get(k);
        if (w !== undefined) mem.set(k, both(v, w));
    }
    const stack: [string, string][] = [];
    if (x.stack.length === y.stack.length) x.stack.forEach((p, n) => stack.push([both(p[0], y.stack[n][0]), both(p[1], y.stack[n][1])]));
    return { r, mem, stack, z: x.z !== undefined && y.z !== undefined ? both(x.z, y.z) : undefined, cy0: x.cy0 && y.cy0 };
}

// The same state with new names for the values that are not constants.
const isConst = (id: string) => id[0] === "#" || id[0] === "<" || id[0] === ">";
function renamed(s: State): State {
    const names = new Map<string, string>();
    const name = (id: string) => {
        if (isConst(id)) return id;
        let n = names.get(id);
        if (n === undefined) names.set(id, (n = unknown()));
        return n;
    };
    const r: Regs = {};
    for (const k of REGS) r[k] = name(s.r[k]);
    return { r, mem: new Map([...s.mem].map(([k, v]) => [k, name(v)])), stack: s.stack.map(([a, b]) => [name(a), name(b)]), z: s.z === undefined ? undefined : name(s.z), cy0: s.cy0 };
}
// Variables in memory whose value is nowhere else say nothing.
function dropLone(s: State) {
    const seen = new Map<string, number>();
    const all = [...Object.values(s.r), ...s.mem.values(), ...s.stack.flat(), ...(s.z === undefined ? [] : [s.z])];
    for (const id of all) seen.set(id, (seen.get(id) ?? 0) + 1);
    for (const [k, id] of s.mem) if (!isConst(id) && seen.get(id) === 1) s.mem.delete(k);
}
// Is everything that x says about constants and equal places true in y too?
function holds(x: State, y: State): boolean {
    const match = new Map<string, string>();
    const same = (a: string, b: string | undefined) => {
        if (b === undefined) return false;
        if (isConst(a)) return a === b;
        const old = match.get(a);
        if (old === undefined) match.set(a, b);
        return old === undefined || old === b;
    };
    return (
        REGS.every((k) => same(x.r[k], y.r[k])) &&
        [...x.mem].every(([k, v]) => same(v, y.mem.get(k))) &&
        x.stack.length === y.stack.length &&
        x.stack.every((p, n) => same(p[0], y.stack[n][0]) && same(p[1], y.stack[n][1])) &&
        (x.z === undefined || same(x.z, y.z)) &&
        (!x.cy0 || y.cy0)
    );
}

const byteId = (n: number) => "#" + (n & 0xff);
function immIds(i: Imm): [string, string] {
    return i.sym === undefined ? [byteId(i.n >> 8), byteId(i.n)] : [`>${i.sym}|${i.n}`, `<${i.sym}|${i.n}`];
}
function immId(i: Imm): string {
    if (i.sym === undefined) return byteId(i.part === "hi" ? i.n >> 8 : i.n);
    return `${i.part === "hi" ? ">" : "<"}${i.sym}|${i.n}`;
}
function pairImm(hi: string, lo: string): Imm | undefined {
    if (hi[0] === "#" && lo[0] === "#") return { n: (+hi.slice(1) << 8) | +lo.slice(1) };
    if (hi[0] === ">" && lo[0] === "<" && hi.slice(1) === lo.slice(1)) {
        const [sym, n] = lo.slice(1).split("|");
        return { sym, n: +n };
    }
}
const keyOf = (m: Mem | Imm, d = 0) => `${m.sym ?? ""}|${m.n + d}`;

// At the top of a loop the pass first believes what holds on entry, and checks
// that at every jump back. What turns out wrong is given up and the pass runs
// again, until all it believed is true; only that run counts.
const MAX_RUNS = 12;
function trackValues(code: Ins[], ctx: OptContext): Ins[] {
    const lv = new Liveness(code, ctx);
    const believed = new Map<string, State>();
    for (let n = 0; n < MAX_RUNS; n++) {
        const out = trackOnce(code, ctx, lv, believed);
        if (out) return out;
    }
    return trackOnce(code, ctx, lv, undefined)!;
}

// One run. "believed" has what is still thought to hold at the labels that are
// jumped back to; without it nothing is. Undefined when some of it was wrong.
function trackOnce(code: Ins[], ctx: OptContext, lv: Liveness, believed: Map<string, State> | undefined): Ins[] | undefined {
    let wrong = false;
    const wrongs = new Map<string, State>(); // and what is left of it
    const tops = new Map<string, State>(); // what this run took to hold there
    const at = new Map<string, number>();
    code.forEach((i, n) => i.op === "label" && at.set(i.to!, n));
    const backward = new Set<string>();
    const anything = new Set<string>(); // labels reached in ways not seen here
    code.forEach((i, n) => {
        if (i.op === "label") return;
        if (i.to !== undefined && at.has(i.to) && at.get(i.to)! <= n) backward.add(i.to);
        if (i.asm !== undefined && i.to !== undefined) anything.add(i.to);
        i.targets?.forEach((t) => anything.add(t));
    });
    const pending = new Map<string, State>();
    const saved = new Map<number, State>();
    let s: State | null = newState();
    const out: Ins[] = [];
    const privateSlot = (k: string) => ctx.slots.has(k.slice(0, k.indexOf("|")));
    // The value of HL after "dad" from the values of the two pairs; the same
    // operands give the same sum. With make false, undefined when unseen.
    const sums = new Map<string, [string, string]>();
    function sum(h: string, l: string, h2: string, l2: string, make?: true): [string, string];
    function sum(h: string, l: string, h2: string, l2: string, make: boolean): [string, string] | [undefined, undefined];
    function sum(h: string, l: string, h2: string, l2: string, make = true) {
        const key = [`${h}.${l}`, `${h2}.${l2}`].sort().join("+");
        let v = sums.get(key);
        if (!v && make) sums.set(key, (v = [unknown(), unknown()]));
        return v ?? [undefined, undefined];
    }

    for (let k = 0; k < code.length; k++) {
        const i = code[k];
        if (i.op === "label") {
            const p = pending.get(i.to!);
            if (i.asm !== undefined || anything.has(i.to!)) s = newState();
            else if (p) s = s ? meet(s, p) : p;
            if (backward.has(i.to!) && !anything.has(i.to!)) {
                const b = believed?.get(i.to!);
                if (!believed) s = newState();
                else if (b) s = s ? meet(s, b) : renamed(b);
                if (s) {
                    dropLone(s);
                    tops.set(i.to!, copy(s));
                }
            }
            out.push(i);
            continue;
        }
        // Not reached, as far as this run knows.
        if (!s) {
            if (i.asm !== undefined) s = newState();
            else {
                out.push(i);
                continue;
            }
        }
        const st: State = s;
        const r = st.r;
        const live = lv.after[k].regs;
        const dead = (m: number) => (live & m) === 0;

        const setFlags = (id: string | undefined, cy0 = false) => {
            st.z = id;
            st.cy0 = cy0;
        };
        const forget = () => {
            for (const key of [...st.mem.keys()]) if (!privateSlot(key)) st.mem.delete(key);
        };
        const store = (m: Mem | undefined, ids: string[]) => {
            if (!m) return forget();
            // A store to one symbol can still overlap others only through an
            // address constant without a symbol.
            if (m.sym === undefined) forget();
            ids.forEach((id, d) => (m.vol ? st.mem.delete(keyOf(m, d)) : st.mem.set(keyOf(m, d), id)));
        };
        const load = (m: Mem | undefined, d = 0): string => {
            if (!m || m.vol) return unknown();
            const key = keyOf(m, d);
            let id = st.mem.get(key);
            if (id === undefined) st.mem.set(key, (id = unknown()));
            return id;
        };
        // What M points at: the annotation, or HL when it holds a constant.
        const mref = (): Mem | undefined => i.mem ?? (() => {
            const p = pairImm(r.h, r.l);
            return p && p.sym !== undefined ? { sym: p.sym, n: p.n, size: 1 as const, vol: i.vol } : undefined;
        })();
        const holder = (id: string, except?: string) => REGS.find((x) => x !== except && r[x] === id);

        if (i.asm !== undefined || i.op === "raw") {
            const e = effects(i);
            for (const x of REGS) if (e.defs & regMask[x]) r[x] = unknown();
            setFlags(undefined);
            forget();
            st.stack = [];
            if (i.to !== undefined && at.has(i.to)) pending.set(i.to, newState());
            out.push(i);
            if (isExit(i)) s = newState();
            continue;
        }

        switch (i.op) {
            case "mov": {
                if (i.a === "m") {
                    store(mref(), [r[i.b!]]);
                    break;
                }
                const id = i.b === "m" ? load(mref()) : r[i.b!];
                if (r[i.a!] === id && !i.vol) continue;
                if (i.b === "m" && !i.vol) {
                    const h = holder(id);
                    if (h) {
                        r[i.a!] = id;
                        out.push(mov(i.a!, h));
                        continue;
                    }
                }
                r[i.a!] = id;
                break;
            }
            case "mvi": {
                const id = immId(i.imm!);
                if (i.a === "m") {
                    store(mref(), [id]);
                    const h = holder(id);
                    if (h && !i.vol) {
                        out.push({ ...mov("m", h), mem: i.mem });
                        continue;
                    }
                    break;
                }
                if (r[i.a!] === id) continue;
                const h = holder(id);
                r[i.a!] = id;
                if (h) {
                    out.push(mov(i.a!, h));
                    continue;
                }
                break;
            }
            case "lxi": {
                if (i.a === "sp") break;
                const [hi, lo] = immIds(i.imm!);
                const [rh, rl] = pairRegs[i.a!];
                const old = pairImm(r[rh], r[rl]);
                const before = [r[rh], r[rl]];
                r[rh] = hi;
                r[rl] = lo;
                if (before[0] === hi && before[1] === lo) continue;
                if (old && old.sym === i.imm!.sym) {
                    const d = ((i.imm!.n - old.n) << 16) >> 16;
                    if (d !== 0 && Math.abs(d) <= 2) {
                        for (let n = 0; n < Math.abs(d); n++) out.push(ins(d > 0 ? "inx" : "dcx", i.a));
                        continue;
                    }
                }
                if (before[0] === hi || (lo[0] === "#" && hi[0] === "#" && before[1] === lo)) {
                    const [reg, id, part] = before[0] === hi ? [rl, lo, "lo" as const] : [rh, hi, "hi" as const];
                    r[reg] = "";
                    const h = holder(id);
                    r[reg] = id;
                    out.push(h ? mov(reg, h) : i.imm!.sym === undefined ? mvi(reg, +id.slice(1)) : mvi(reg, { ...i.imm!, part }));
                    continue;
                }
                break;
            }
            case "lda": {
                const id = load(i.mem);
                if (r.a === id) continue;
                const h = holder(id);
                r.a = id;
                if (h) {
                    out.push(mov("a", h));
                    continue;
                }
                const p = pairImm(r.h, r.l);
                if (p && p.sym === i.mem!.sym && p.n === i.mem!.n) {
                    out.push({ ...mov("a", "m"), mem: i.mem, vol: i.mem!.vol });
                    continue;
                }
                break;
            }
            case "sta": {
                if (!i.mem!.vol && st.mem.get(keyOf(i.mem!)) === r.a) continue;
                store(i.mem, [r.a]);
                break;
            }
            case "lhld": {
                const lo = load(i.mem);
                const hi = load(i.mem, 1);
                // lhld x; dad b/d once more, with the sum still in a pair
                const n = code[k + 1];
                if (n?.op === "dad" && (n.a === "b" || n.a === "d") && n.asm === undefined && (lv.after[k + 1].regs & CY) === 0) {
                    const [sh, sl] = sum(hi, lo, r[pairRegs[n.a][0]], r[pairRegs[n.a][1]], false);
                    if (sh !== undefined) {
                        const at = (["h", "d", "b"] as const).find((p) => r[pairRegs[p][0]] === sh && r[pairRegs[p][1]] === sl);
                        if (at === "h" || (at === "d" && dead(DE) && (lv.after[k + 1].regs & DE) === 0) || at === "b") {
                            if (at === "d") {
                                [r.d, r.e] = [r.h, r.l];
                                out.push(ins("xchg"));
                            } else if (at === "b") out.push(mov("h", "b"), mov("l", "c"));
                            r.h = sh;
                            r.l = sl!;
                            k++;
                            continue;
                        }
                    }
                }
                if (r.l === lo && r.h === hi) continue;
                if (r.d === hi && r.e === lo) {
                    if (dead(DE) || (r.h === r.d && r.l === r.e)) {
                        [r.d, r.e, r.h, r.l] = [r.h, r.l, hi, lo];
                        out.push(ins("xchg"));
                    } else {
                        r.h = hi;
                        r.l = lo;
                        out.push(mov("h", "d"), mov("l", "e"));
                    }
                    continue;
                }
                if (r.b === hi && r.c === lo) {
                    r.h = hi;
                    r.l = lo;
                    out.push(mov("h", "b"), mov("l", "c"));
                    continue;
                }
                const c = pairImm(hi, lo);
                r.h = hi;
                r.l = lo;
                if (c) {
                    out.push(lxi("h", c));
                    continue;
                }
                break;
            }
            case "shld": {
                if (!i.mem!.vol && st.mem.get(keyOf(i.mem!)) === r.l && st.mem.get(keyOf(i.mem!, 1)) === r.h) continue;
                store(i.mem, [r.l, r.h]);
                break;
            }
            case "ldax":
                r.a = unknown();
                break;
            case "stax":
                forget();
                break;
            case "xchg":
                [r.d, r.e, r.h, r.l] = [r.h, r.l, r.d, r.e];
                if (r.d === r.h && r.e === r.l) continue;
                break;
            case "xra":
            case "sub":
                if (i.a === "a") {
                    if (r.a === "#0" && dead(FLAGS)) continue;
                    r.a = "#0";
                    setFlags("#0", true);
                } else {
                    if (i.a === "m") load(mref());
                    r.a = unknown();
                    setFlags(r.a, i.op === "xra");
                }
                break;
            case "ora":
            case "ana":
                if (i.a === "a") {
                    if (st.z === r.a && (dead(CY) || st.cy0)) continue;
                    setFlags(r.a, true);
                } else {
                    r.a = unknown();
                    setFlags(r.a, true);
                }
                break;
            case "ani":
            case "ori":
            case "xri":
                r.a = unknown();
                setFlags(r.a, true);
                break;
            case "add":
            case "adc":
            case "sbb":
            case "adi":
            case "aci":
            case "sui":
            case "sbi":
                r.a = unknown();
                setFlags(r.a);
                break;
            case "cmp":
            case "cpi":
                setFlags(undefined);
                break;
            case "inr":
            case "dcr": {
                const cy0 = st.cy0;
                const id = unknown();
                if (i.a === "m") store(mref(), [id]);
                else {
                    const d = i.op === "inr" ? 1 : -1;
                    r[i.a!] = r[i.a!][0] === "#" ? byteId(+r[i.a!].slice(1) + d) : id;
                }
                setFlags(i.a === "m" ? id : r[i.a!], cy0);
                break;
            }
            case "inx":
            case "dcx": {
                if (i.a === "sp") {
                    st.stack = [];
                    break;
                }
                const [rh, rl] = pairRegs[i.a!];
                const p = pairImm(r[rh], r[rl]);
                if (p) [r[rh], r[rl]] = immIds({ ...p, n: p.n + (i.op === "inx" ? 1 : -1) });
                else {
                    r[rh] = unknown();
                    r[rl] = unknown();
                }
                break;
            }
            case "dad": {
                [r.h, r.l] = i.a === "sp" ? [unknown(), unknown()] : sum(r.h, r.l, r[pairRegs[i.a!][0]], r[pairRegs[i.a!][1]]);
                st.cy0 = false;
                break;
            }
            case "rlc":
            case "rrc":
            case "ral":
            case "rar":
                r.a = unknown();
                st.cy0 = false;
                break;
            case "cma":
                r.a = r.a[0] === "#" ? byteId(~+r.a.slice(1)) : unknown();
                break;
            case "push":
                st.stack.push(i.a === "psw" ? [r.a, unknown()] : [r[pairRegs[i.a!][0]], r[pairRegs[i.a!][1]]]);
                break;
            case "pop": {
                const p = st.stack.pop() ?? [unknown(), unknown()];
                if (i.a === "psw") {
                    r.a = p[0];
                    setFlags(undefined);
                } else {
                    r[pairRegs[i.a!][0]] = p[0];
                    r[pairRegs[i.a!][1]] = p[1];
                }
                break;
            }
            case "save":
                saved.set(i.id!, copy(st));
                if (i.list!.some((x) => x !== "bc")) r.h = unknown(), (r.l = unknown());
                break;
            case "restore": {
                const old = saved.get(i.id!);
                const e = effects(i).defs;
                for (const x of REGS) if (e & regMask[x]) r[x] = unknown();
                for (const x of i.list!) {
                    if (x === "bc") {
                        r.b = old?.r.b ?? unknown();
                        r.c = old?.r.c ?? unknown();
                    } else
                        for (const d of [0, 1]) {
                            const id = old?.mem.get(`${x}|${d}`);
                            if (id) st.mem.set(`${x}|${d}`, id);
                            else st.mem.delete(`${x}|${d}`);
                        }
                }
                st.stack = old?.stack.slice() ?? [];
                break;
            }
            case "call": {
                const d = effects(i).defs;
                for (const x of REGS) if (d & regMask[x]) r[x] = unknown();
                setFlags(undefined);
                if (i.stackArgs) st.stack = [];
                if (!i.pure) forget();
                if (i.reenters) st.mem.clear();
                break;
            }
            default: {
                if (isCondJump(i) || isCondRet(i)) break;
                const d = effects(i).defs;
                for (const x of REGS) if (d & regMask[x]) r[x] = unknown();
                if (d & FLAGS) setFlags(undefined);
                if (i.op === "sphl" || i.op === "xthl") st.stack = [];
            }
        }
        out.push(i);
        if (i.to !== undefined && (i.op === "jmp" || isCondJump(i)) && at.has(i.to) && !anything.has(i.to)) {
            if (at.get(i.to)! > k) {
                const p = pending.get(i.to);
                pending.set(i.to, p ? meet(p, st) : copy(st));
            } else if (believed) {
                const top = tops.get(i.to);
                if (!top || !holds(top, st)) {
                    // Not even reached before, or less is true than was thought.
                    const known = wrongs.get(i.to) ?? top;
                    wrongs.set(i.to, known ? meet(known, st) : copy(st));
                    wrong = true;
                }
            }
        }
        if (isExit(i)) s = null;
    }
    if (!wrong) return out;
    for (const [to, state] of wrongs) believed!.set(to, renamed(state));
}

// ---------------------------------------------------------------- peepholes

const copyRegs = ["b", "c", "d", "e", "h", "l"];
const aluOps = new Set(["add", "adc", "sub", "sbb", "ana", "xra", "ora", "cmp"]);
const pairOf: Record<string, string> = { b: "bc", d: "de", h: "hl" };
const storeOps = new Set(["sta", "shld", "stax"]);

// The instructions from code[from] on, with the copies in map (copy -> original)
// renamed back to the originals, up to the point where every copy is dead.
// Undefined when some use cannot be renamed, an original changes while its
// copy is still needed, or the copies are still live at a jump or label.
function forward(code: Ins[], lv: Liveness, from: number, map: Record<string, string>): { code: Ins[]; end: number } | undefined {
    const live = new Set(Object.keys(map));
    const out: Ins[] = [];
    const maskOf = (s: Set<string>) => [...s].reduce((m, r) => m | regMask[r], 0);
    const originals = () => [...live].reduce((m, r) => m | regMask[map[r]], 0);
    for (let j = from; j < code.length && j < from + 12; j++) {
        const x = code[j];
        if (x.asm !== undefined || !(pureOps.has(x.op) || storeOps.has(x.op)) || x.op === "nop") return undefined;
        const e = effects(x);
        let y: Ins = x;
        if (e.uses & maskOf(live)) {
            if (aluOps.has(x.op) && x.a && live.has(x.a)) y = { ...x, a: map[x.a] };
            else if (x.op === "mov" && x.b && live.has(x.b) && !live.has(x.a!)) y = { ...x, b: map[x.b] };
            else if ((x.op === "dad" || x.op === "ldax" || x.op === "stax") && x.a && pairOf[x.a]) {
                const [hi, lo] = pairRegs[x.a];
                const to = live.has(hi) && live.has(lo) ? Object.entries(pairRegs).find(([, q]) => q[0] === map[hi] && q[1] === map[lo]) : undefined;
                if (!to || (x.op !== "dad" && to[0] === "h") || (x.op === "dad" && x.a === "h")) return undefined;
                y = { ...x, a: to[0] };
            } else return undefined;
            if (effects(y).uses & maskOf(live)) return undefined; // still reads a copy
        }
        if (e.defs & originals()) return undefined;
        out.push(y);
        for (const r of [...live]) if (e.defs & regMask[r] || (lv.after[j].regs & regMask[r]) === 0) live.delete(r);
        if (!live.size) return { code: out, end: j };
    }
    return undefined;
}

function peephole(code: Ins[], ctx: OptContext): Ins[] {
    const lv = new Liveness(code, ctx);
    const out: Ins[] = [];
    const plain = (i?: Ins): i is Ins => !!i && i.asm === undefined && i.op !== "label";
    for (let k = 0; k < code.length; k++) {
        const i = code[k];
        if (!plain(i)) {
            out.push(i);
            continue;
        }
        const n1 = code[k + 1];
        const n2 = code[k + 2];
        const deadAfter = (d: number, m: number) => (lv.after[k + d].regs & m) === 0;

        if (plain(n1)) {
            if (i.op === "xchg" && n1.op === "xchg") {
                k++;
                continue;
            }
            // xchg; dad d  ->  dad d (the sum is the same), when DE dies
            if (i.op === "xchg" && n1.op === "dad" && n1.a === "d" && deadAfter(1, DE)) {
                continue;
            }
            // mov r,s; mov s,r is handled by value tracking.
            // lxi h,x; mov a,m -> lda x
            if (i.op === "lxi" && i.a === "h" && n1.op === "mov" && n1.b === "m" && n1.a === "a" && deadAfter(1, HL)) {
                out.push({ op: "lda", mem: n1.mem ?? { ...i.imm!, size: 1, vol: n1.vol } });
                k++;
                continue;
            }
            if (i.op === "lxi" && i.a === "h" && n1.op === "mov" && n1.a === "m" && n1.b === "a" && deadAfter(1, HL)) {
                out.push({ op: "sta", mem: n1.mem ?? { ...i.imm!, size: 1, vol: n1.vol } });
                k++;
                continue;
            }
            // mvi b,x; mvi c,y -> lxi b
            if (i.op === "mvi" && n1.op === "mvi" && i.a !== "m" && n1.a !== "m" && !i.imm!.sym && !n1.imm!.sym) {
                const p = Object.entries(pairRegs).find(([, q]) => (q[0] === i.a && q[1] === n1.a) || (q[1] === i.a && q[0] === n1.a));
                if (p) {
                    const [hi, lo] = p[1][0] === i.a ? [i, n1] : [n1, i];
                    out.push(lxi(p[0], ((hi.imm!.n & 0xff) << 8) | (lo.imm!.n & 0xff)));
                    k++;
                    continue;
                }
            }
            // mov x,a (or mvi x) straight before "mov a,x" etc. dies by liveness.
            // mov a,r; inr/dcr a; mov r,a -> inr/dcr r
            if (i.op === "mov" && i.a === "a" && i.b !== "m" && (n1.op === "inr" || n1.op === "dcr") && n1.a === "a" && plain(n2) && n2.op === "mov" && n2.a === i.b && n2.b === "a") {
                out.push(ins(n1.op, i.b));
                if (!deadAfter(2, A)) out.push(mov("a", i.b!));
                k += 2;
                continue;
            }
            // mov h,b; mov l,c; mov a,m -> ldax b
            if (i.op === "mov" && n1.op === "mov" && plain(n2) && n2.op === "mov" && n2.a === "a" && n2.b === "m" && i.a === "h" && n1.a === "l" && deadAfter(2, HL)) {
                const rp = i.b === "b" && n1.b === "c" ? "b" : i.b === "d" && n1.b === "e" ? "d" : "";
                if (rp) {
                    out.push({ op: "ldax", a: rp, vol: n2.vol });
                    k += 2;
                    continue;
                }
            }
            if (i.op === "mov" && n1.op === "mov" && plain(n2) && n2.op === "mov" && n2.a === "m" && n2.b === "a" && i.a === "h" && n1.a === "l" && deadAfter(2, HL)) {
                const rp = i.b === "b" && n1.b === "c" ? "b" : i.b === "d" && n1.b === "e" ? "d" : "";
                if (rp) {
                    out.push({ op: "stax", a: rp, vol: n2.vol });
                    k += 2;
                    continue;
                }
            }
            // xchg; mov m,a / mov a,m with DE as the address
            if (i.op === "xchg" && n1.op === "mov" && hasM(n1) && (n1.a === "a" || n1.b === "a") && !n1.mem) {
                if (plain(n2) && n2.op === "xchg") {
                    out.push({ op: n1.a === "a" ? "ldax" : "stax", a: "d", vol: n1.vol });
                    k += 2;
                    continue;
                }
                if (deadAfter(1, DE | HL)) {
                    out.push({ op: n1.a === "a" ? "ldax" : "stax", a: "d", vol: n1.vol });
                    k++;
                    continue;
                }
            }
            // mov a,h; mov d,a style chains: mov a,x; mov y,a with A dead
            if (i.op === "mov" && i.a === "a" && n1.op === "mov" && n1.b === "a" && n1.a !== "m" && deadAfter(1, A) && !i.mem?.vol) {
                out.push({ ...i, a: n1.a });
                k++;
                continue;
            }
            // mvi a,k; mov r,a with A dead
            if (i.op === "mvi" && i.a === "a" && n1.op === "mov" && n1.b === "a" && deadAfter(1, A)) {
                out.push({ ...i, a: n1.a, mem: n1.mem, vol: n1.vol });
                k++;
                continue;
            }
            // mov e,a; add e with E dead -> add a ... only for "x op x"
            // mov e,r; <alu> e -> <alu> r
            if (i.op === "mov" && i.a !== "a" && i.a !== "m" && n1.a === i.a && ["add", "adc", "sub", "sbb", "ana", "xra", "ora", "cmp"].includes(n1.op) && deadAfter(1, regMask[i.a!])) {
                out.push({ ...n1, a: i.b, mem: i.mem, vol: i.vol });
                k++;
                continue;
            }
            // mov d,b; mov e,c; ...; sub e; sbb d  ->  sub c; sbb b, when every
            // use of the copy before it dies can name the original instead
            if (i.op === "mov" && copyRegs.includes(i.a!) && copyRegs.includes(i.b!) && i.a !== i.b) {
                const pair = n1.op === "mov" && copyRegs.includes(n1.a!) && copyRegs.includes(n1.b!) && n1.a !== n1.b && n1.a !== i.b && n1.b !== i.a;
                const map: Record<string, string> = pair ? { [i.a!]: i.b!, [n1.a!]: n1.b! } : { [i.a!]: i.b! };
                const from = pair ? k + 2 : k + 1;
                const rewritten = forward(code, lv, from, map);
                if (rewritten) {
                    out.push(...rewritten.code);
                    k = rewritten.end;
                    continue;
                }
            }
            // push x; pop y
            if (i.op === "push" && n1.op === "pop" && i.a !== "psw" && n1.a !== "psw") {
                if (i.a !== n1.a) {
                    const [h1, l1] = pairRegs[i.a!];
                    const [h2, l2] = pairRegs[n1.a!];
                    out.push(mov(h2, h1), mov(l2, l1));
                }
                k++;
                continue;
            }
            if (i.op === "push" && n1.op === "pop" && i.a === "psw" && n1.a === "psw") {
                k++;
                continue;
            }
        }
        // push h; S; pop d  -> xchg; S  when S leaves DE and the stack alone
        if (i.op === "push" && i.a !== "psw") {
            let j = k + 1;
            let mask = 0;
            let uses = 0;
            while (j < code.length && plain(code[j]) && code[j].op !== "push" && code[j].op !== "pop" && pureOps.has(code[j].op) && j - k < 12) {
                mask |= effects(code[j]).defs;
                uses |= effects(code[j]).uses;
                j++;
            }
            const p = code[j];
            if (plain(p) && p.op === "pop" && p.a !== "psw") {
                const to = pairMask[p.a!];
                if (p.a === i.a && (mask & to) === 0) {
                    code[j] = ins("nop");
                    continue;
                }
                if (p.a !== i.a && ((mask | uses) & to) === 0) {
                    const [h1, l1] = pairRegs[i.a!];
                    const [h2, l2] = pairRegs[p.a!];
                    if (((i.a === "h" && p.a === "d") || (i.a === "d" && p.a === "h")) && (lv.after[k].regs & pairMask[i.a!]) === 0) out.push(ins("xchg"));
                    else out.push(mov(h2, h1), mov(l2, l1));
                    code[j] = ins("nop");
                    continue;
                }
            }
        }
        if (i.op === "nop") continue;
        // The immediate, if it is a number: a + 0 is an address, not 0.
        const value = i.imm?.sym === undefined ? i.imm?.n : undefined;
        // cpi 0 -> ora a; mvi a,0 -> xra a
        if (i.op === "cpi" && value === 0) {
            out.push(ins("ora", "a"));
            continue;
        }
        if (i.op === "mvi" && i.a === "a" && value === 0 && deadAfter(0, FLAGS)) {
            out.push(ins("xra", "a"));
            continue;
        }
        if ((i.op === "adi" || i.op === "sui") && value === 1) {
            if (deadAfter(0, CY)) {
                out.push(ins(i.op === "adi" ? "inr" : "dcr", "a"));
                continue;
            }
        }
        if ((i.op === "adi" || i.op === "sui") && value === 255) {
            if (deadAfter(0, CY)) {
                out.push(ins(i.op === "adi" ? "dcr" : "inr", "a"));
                continue;
            }
        }
        if (((i.op === "ani" && value === 255) || ((i.op === "ori" || i.op === "xri") && value === 0)) && deadAfter(0, FLAGS)) continue;
        out.push(i);
    }
    return out;
}

const size = (c: Ins[]) => c.reduce((n, i) => n + bytes(i), 0);
const sig = (c: Ins[]) => c.length * 100000 + size(c);

export function optimize(code: Ins[], ctx: OptContext): Ins[] {
    code = code.map((i) => ({ ...i }));
    let last = -1;
    for (let round = 0; round < 12; round++) {
        code = cleanJumps(code);
        code = trackValues(code, ctx);
        code = removeDead(code, ctx);
        code = peephole(code, ctx);
        const now = sig(code);
        if (now === last) break;
        last = now;
    }
    return cleanJumps(removeDead(code, ctx));
}

// Turns save/restore pairs into pushes and pops of what is really live, and
// calls in tail position into jumps.
export function finish(code: Ins[], ctx: OptContext, tailCalls: boolean): Ins[] {
    const lv = new Liveness(code, ctx);
    const lists = new Map<number, string[]>();
    for (const i of code) {
        if (i.op !== "restore") continue;
        const live = lv.restores.get(i.id!)!;
        lists.set(i.id!, i.list!.filter((x) => (x === "bc" ? (live.regs & BC) !== 0 : (live.slots & (lv.bit.get(x) ?? 0n)) !== 0n)));
    }
    const out: Ins[] = [];
    for (const i of code) {
        if (i.op === "save") {
            for (const x of lists.get(i.id!) ?? []) {
                if (x === "bc") out.push(ins("push", "b"));
                else out.push({ op: "lhld", mem: { sym: x, n: 0, size: 2 } }, ins("push", "h"));
            }
        } else if (i.op === "restore") {
            const list = [...lists.get(i.id!)!].reverse();
            const slots = list.some((x) => x !== "bc");
            const keep = slots && ((i.ret ?? 0) & HL) !== 0;
            // A long result takes both pairs: park its halves in memory.
            const wide = keep && ((i.ret ?? 0) & DE) !== 0;
            const park = (op: string, n: number): Ins => ({ op, mem: { sym: "__lret", n, size: 2 } });
            if (wide) out.push(park("shld", 0), ins("xchg"), park("shld", 2));
            else if (keep) out.push(ins("xchg"));
            for (const x of list) {
                if (x === "bc") out.push(ins("pop", "b"));
                else out.push(ins("pop", "h"), { op: "shld", mem: { sym: x, n: 0, size: 2 } });
            }
            if (wide) out.push(park("lhld", 2), ins("xchg"), park("lhld", 0));
            else if (keep) out.push(ins("xchg"));
        } else out.push(i);
    }
    if (tailCalls)
        for (let k = 0; k + 1 < out.length; k++) {
            if (out[k].op !== "call" || out[k].asm !== undefined) continue;
            if (out[k + 1].op !== "ret" || out[k + 1].asm !== undefined) continue;
            out[k] = { ...out[k], op: "jmp" };
            out.splice(k + 1, 1);
        }
    return cleanJumps(out);
}
