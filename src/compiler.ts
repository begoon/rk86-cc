import { asm, listing, wrapRk86File, type RkFormat } from "asm8080";
import { sizeOf, isScalar, symSize, type DataItem, type FuncType, type Sym } from "./ast.ts";
import { Gen, RejectAlloc, resetLabels, type Alloc, type FuncCode } from "./codegen.ts";
import { ALL, FLAGS, bytes, effects, hex, placeMask, text, tstates, type Ins } from "./ins.ts";
import { CError } from "./lexer.ts";
import { conflicts } from "./live.ts";
import { LinkError, lower, type FuncInfo, type Program } from "./lower.ts";
import { finish, optimize, type OptContext } from "./optimizer.ts";
import { Parser } from "./parser.ts";
import { Preprocessor, type SourceReader } from "./preprocessor.ts";
import { numberLoops, walkLoop } from "./pointers.ts";
import { runtime } from "./runtime.ts";

export { CError, LinkError };
export interface Options {
    org?: number;
    stack?: number; // initial SP; 0 keeps the monitor's stack
    exit?: number; // where main returns to
    defines?: Record<string, string>;
    upper?: boolean;
    reader?: SourceReader;
}
export interface Output {
    asm: string;
    start: number;
    code: Uint8Array;
    end: number; // first free byte after variables
    warnings: string[];
    functions: { name: string; size: number; registers: string; frame: string }[];
    map: { name: string; address: number; size: number }[];
    file(format: RkFormat): Uint8Array;
    listing(): string;
}

const MONITOR_PROMPT = 0xf86c;
const MONITOR = 0xf800;

// ---------------------------------------------------------------- one function

function weigh(code: Ins[]): number {
    let n = 0;
    let w = 1;
    for (const i of code) {
        w = i.weight ?? w;
        n += w * tstates(i) + 4 * bytes(i);
    }
    return n;
}

// Indexed loops are also tried with pointers (pointers.ts), one loop after the
// other; what makes the function cheaper stays. A quick search for registers
// is enough to compare them.
function compileFunction(prog: Program, info: FuncInfo, done: Map<Sym, FuncCode>): FuncCode {
    const { def } = info;
    const plain = allocate(prog, info, done, 4);
    if (info.sym.naked || def.usesBC) return plain.func;
    const original = { body: def.body, locals: def.locals };
    const loops = numberLoops(info);
    const start = { body: def.body, locals: def.locals };
    // Which addresses of which loops get a pointer: all of them, or just one.
    type Choice = { id: number; only?: number };
    let chosen: Choice[] = [];
    let cost = plain.quick;
    const rewrite = (choices: Choice[]): number => {
        Object.assign(def, { body: start.body, locals: [...start.locals] });
        return choices.reduce((_, c) => walkLoop(prog, info, c.id, c.only), 0);
    };
    const attempt = (choices: Choice[]): number => {
        const groups = rewrite(choices);
        if (!groups && choices.length) return 0;
        const x = choices.length ? allocate(prog, info, done, 1).cost : plain.quick;
        if (x < cost) (cost = x), (chosen = choices);
        return groups;
    };
    for (const id of loops) {
        const before = chosen;
        const groups = attempt([...before, { id }]);
        // Several addresses may be more than the registers can hold.
        if (groups > 1) for (let only = 0; only < Math.min(groups, 3); only++) attempt([...before, { id, only }]);
    }
    // A pointer that paid at first may be in the way of a later one.
    if (chosen.length > 1) for (const c of chosen) attempt(chosen.filter((x) => x !== c));
    rewrite(chosen);
    if (!chosen.length) return plain.func;
    const best = allocate(prog, info, done, 4);
    if (best.cost < plain.cost) return best.func;
    Object.assign(def, original);
    return plain.func;
}

// Finds registers for the variables, trying them in several orders. quick is
// the cost of what the first order gave.
function allocate(prog: Program, info: FuncInfo, done: Map<Sym, FuncCode>, orders: number): { func: FuncCode; cost: number; quick: number } {
    type Attempt = { code: Ins[]; cost: number; gen: Gen; ctx: OptContext } | undefined;
    const compileWith = (alloc: Alloc): Attempt => {
        try {
            const gen = new Gen(prog, info, alloc, done);
            const ctx: OptContext = { slots: gen.slots, retUses: gen.retUses() };
            let code = optimize(gen.run(), ctx);
            if (info.sym.naked) return { code, cost: 0, gen, ctx };
            code = optimize(finish(code, ctx, false), ctx);
            return { code: finish(code, ctx, true), cost: weigh(code), gen, ctx };
        } catch (e) {
            if (e instanceof RejectAlloc) return undefined;
            throw e;
        }
    };
    // The search below comes back to the same allocation in different orders.
    const tried = new Map<string, Attempt>();
    const attempt = (alloc: Alloc): Attempt => {
        const key = [...alloc].map(([s, r]) => `${s.asm}=${r}`).sort().join();
        if (!tried.has(key)) tried.set(key, compileWith(alloc));
        return tried.get(key);
    };
    let best = attempt(new Map())!;
    let alloc: Alloc = new Map();
    let quick = best.cost;
    const { def } = info;

    if (!info.sym.naked && !def.usesBC) {
        // Which variables are touched most, by estimated execution count?
        const heat = new Map<string, number>();
        for (const i of best.code) {
            const s = i.mem?.sym ?? (i.op === "lxi" ? i.imm?.sym : undefined);
            if (s) heat.set(s, (heat.get(s) ?? 0) + (i.weight ?? 1));
        }
        const hot = def.locals
            .filter((s) => !s.escaped && isScalar(s.t) && sizeOf(s.t) <= 2 && !s.t.vol && !(s.onStack && !s.param) && heat.has(s.asm))
            .sort((x, y) => heat.get(y.asm)! - heat.get(x.asm)!)
            .slice(0, 12);
        // Variables of separate blocks, or never needed at the same time, can share a register.
        const conflict = conflicts(def);
        const overlap = (a: Sym, b: Sym) => a.scope![0] < b.scope![1] && b.scope![0] < a.scope![1] && (!conflict || conflict(a, b));
        const grow = (order: Sym[]) => {
            let cur: Alloc = new Map();
            let at = best0;
            for (const s of order) {
                for (const r of symSize(s) === 1 ? (["b", "c"] as const) : (["bc"] as const)) {
                    if ([...cur].some(([o, x]) => overlap(o, s) && placeMask[x] & placeMask[r])) continue;
                    if (cur.has(s)) continue;
                    const next: Alloc = new Map(cur).set(s, r);
                    const t = attempt(next);
                    if (t && t.cost < at.cost) {
                        at = t;
                        cur = next;
                    }
                }
            }
            if (at.cost < best.cost) {
                best = at;
                alloc = cur;
            }
        };
        const best0 = best;
        for (let n = 0; n < Math.min(hot.length, orders); n++) {
            grow([hot[n], ...hot.filter((_, k) => k !== n)]);
            if (n === 0) quick = best.cost;
        }
    }

    let defs = 0;
    for (const i of best.code) defs |= effects(i).defs | (i.op === "jmp" ? (i.defs ?? 0) : 0);
    const ft = info.sym.t as FuncType;
    if (ft.clobbers !== undefined) defs = ft.clobbers | FLAGS;
    return { func: { info, code: best.code, defs: defs & ALL, slots: best.gen.slots, tables: best.gen.tables, alloc }, cost: best.cost, quick };
}

// ---------------------------------------------------------------- data

function dataLines(s: Sym): string[] {
    const out: string[] = [];
    const items = [...(s.init ?? [])].sort((a, b) => a.off - b.off);
    let at = 0;
    const gap = (to: number) => {
        if (to > at) out.push(`    ds   ${to - at}`);
        at = Math.max(at, to);
    };
    for (let n = 0; n < items.length; ) {
        const i = items[n];
        gap(i.off);
        const run: DataItem[] = [];
        while (n < items.length && items[n].size === i.size && items[n].off === at && run.length < (i.size === 1 ? 32 : 8)) {
            run.push(items[n++]);
            at += i.size;
        }
        if (!run.length) {
            n++; // a later initializer for the same place wins
            continue;
        }
        if (i.size === 2) out.push("    dw   " + run.map((x) => (x.sym ? (x.n ? `${x.sym.asm}+${x.n}` : x.sym.asm) : hex(x.n))).join(", "));
        else {
            const parts: string[] = [];
            let str = "";
            const flush = () => {
                if (str.length > 1) parts.push(`"${str}"`);
                else if (str) parts.push(hex(str.charCodeAt(0)));
                str = "";
            };
            for (const x of run) {
                const c = x.n & 255;
                if (c >= 32 && c < 127 && c !== 34 && c !== 39 && c !== 92 && c !== 59 && c !== 47) str += String.fromCharCode(c);
                else {
                    flush();
                    parts.push(hex(c));
                }
            }
            flush();
            out.push("    db   " + parts.join(", "));
        }
    }
    gap(sizeOf(s.t));
    return out;
}

// ---------------------------------------------------------------- the program

export function compile(source: string, file: string, opts: Options = {}): Output {
    resetLabels();
    const org = opts.org ?? 0;
    const stack = opts.stack ?? 0x7600;
    const pp = new Preprocessor(opts.reader ?? { read: () => undefined }, { upper: opts.upper });
    pp.define("__RK86__");
    pp.define("__STDC__");
    pp.define("__STDC_VERSION__", "199901L");
    for (const [k, v] of Object.entries(opts.defines ?? {})) pp.define(k, v);
    const parser = new Parser(pp.run(source, file), (t) => pp.expand(t));
    const unit = parser.parse();
    // A program that starts above the stack may reach to the end of memory.
    const prog = lower(unit, org < (stack || 0x7600) ? stack || 0x7600 : 0xffff);

    const done = new Map<Sym, FuncCode>();
    for (const f of prog.funcs) done.set(f.sym, compileFunction(prog, f, done));

    // What does the final code refer to?
    const used = new Set<string>();
    const note = (i: Ins) => {
        if (i.imm?.sym) used.add(i.imm.sym);
        if (i.mem?.sym) used.add(i.mem.sym);
        if (i.to && i.op !== "label") used.add(i.to);
        i.argSlots?.forEach((s) => used.add(s));
        if (i.asm) for (const w of i.asm.match(/\b_\w+/g) ?? []) used.add(w);
    };
    for (const f of done.values()) f.code.forEach(note);
    const helpers = new Set<string>();
    const need = (h: string) => {
        if (helpers.has(h)) return;
        helpers.add(h);
        runtime[h].needs?.forEach(need);
    };
    for (const u of used) if (u in runtime) need(u);

    const globals = unit.globals.filter((s) => s.kind === "var" && s.at === undefined);
    const lowerCase = new Set([...used].map((u) => u.toLowerCase()));
    const live = new Set<Sym>();
    const visit = (s: Sym) => {
        if (live.has(s) || s.kind !== "var" || s.at !== undefined) return;
        live.add(s);
        s.init?.forEach((i) => i.sym && visit(i.sym));
    };
    for (const s of globals) if (lowerCase.has(s.asm.toLowerCase())) visit(s);
    for (const s of live) if (!s.defined) throw new LinkError(`${s.name} is declared extern but not defined`);

    // Static frames overlap when their functions are never active together:
    // a frame starts where the frames of all possible callers end.
    const frameAt = new Map<string, number>();
    const start = new Map<FuncInfo, number>();
    let frames = 0;
    const order = [...prog.funcs].reverse();
    for (let n = 0; n < order.length; ) {
        const group = order.filter((f) => f.scc === order[n].scc);
        n += group.length;
        let at = Math.max(0, ...group.map((f) => start.get(f) ?? 0));
        for (const f of group) {
            for (const s of f.def.locals) {
                if (!lowerCase.has(s.asm.toLowerCase()) || frameAt.has(s.asm)) continue;
                frameAt.set(s.asm, at);
                at += f.recursive ? Math.max(2, sizeOf(s.t)) : symSize(s) === 1 ? 1 : sizeOf(s.t);
            }
        }
        frames = Math.max(frames, at);
        for (const f of group)
            for (const c of f.calls) {
                const g = prog.byName.get(c)!;
                if (g.scc !== f.scc) start.set(g, Math.max(start.get(g) ?? 0, at));
            }
    }

    const initialized = [...live].filter((s) => s.init);
    const zeroed = [...live].filter((s) => !s.init).sort((a, b) => (a.align ?? 1) - (b.align ?? 1));

    const main = done.get(unit.names.get("main")!)!;
    const functions = [main, ...[...done.values()].filter((f) => f !== main).reverse()];

    const generate = (end: number, far: boolean): { asm: string; end: number; bss: { name: string; address: number; size: number }[]; far: boolean } => {
        const lines: string[] = [];
        const bss: { name: string; address: number; size: number }[] = [];
        let at = end;
        for (const s of zeroed) {
            const a = s.align ?? 1;
            at = Math.ceil(at / a) * a;
            bss.push({ name: s.asm, address: at, size: sizeOf(s.t) });
            at += sizeOf(s.t);
        }
        const zeroEnd = at;
        const equ = bss.map((b) => `${b.name}: equ ${hex(b.address)}`);
        for (const [s, off] of frameAt) equ.push(`${s}: equ ${hex(zeroEnd + off)}`);
        equ.push(`__heap: equ ${hex(zeroEnd + frames)}`); // malloc starts here
        lines.push(`; ${file.split("/").at(-1)}, compiled by rk86-cc`, "", `    org  ${hex(org)}`, "", "__start:");
        if (stack) lines.push(`    lxi  sp, ${hex(stack)}`);
        lines.push(`    lxi  h, ${hex(opts.exit ?? MONITOR_PROMPT)}`, "    push h");
        if (zeroed.length) {
            const n = zeroEnd - end;
            far ||= n > 256;
            if (!far) lines.push(`    lxi  h, ${hex(end)}`, `    mvi  b, ${n & 255}`, "    xra  a", "__zero:", "    mov  m, a", "    inx  h", "    dcr  b", "    jnz  __zero");
            else lines.push(`    lxi  h, ${hex(end)}`, `    lxi  b, ${hex(n)}`, "__zero:", "    mvi  m, 0", "    inx  h", "    dcx  b", "    mov  a, b", "    ora  c", "    jnz  __zero");
        }
        for (const f of functions) {
            lines.push("", `${f.info.sym.asm}:`, ...f.code.map(text));
            for (const t of f.tables) if (used.has(t.label)) lines.push(`${t.label}:`, ...t.targets.map((x) => `    dw   ${x}`));
        }
        for (const h of helpers) lines.push("", `${h}:${runtime[h].code}`);
        if (initialized.length) lines.push("");
        for (const s of initialized) {
            if (s.align && s.align > 1) lines.push(`    ds   (0-$)&${hex(s.align - 1)}`);
            lines.push(`${s.asm}:`, ...dataLines(s));
        }
        lines.push("", "; variables", "__end:", ...equ, "");
        return { asm: lines.join("\n"), end: zeroEnd + frames, bss, far };
    };

    // A first pass finds where the variables start. The size of the code depends
    // on their addresses in one way only: aligned ones may leave gaps that need
    // the longer loop to clear them (far), and then it is measured again.
    const assemble = (src: string) => {
        const s = asm(src).filter((x) => x.data.length);
        const code = new Uint8Array(s.at(-1)!.end - org + 1);
        for (const x of s) code.set(x.data, x.start - org);
        return code;
    };
    const place = (far: boolean) => generate(org + assemble(generate(0x4000, far).asm).length, far);
    const near = place(false);
    const final = near.far ? place(true) : near;
    const code = assemble(final.asm);
    const symbols = new Map<string, number>();
    for (const l of listing(final.asm).split("\n")) {
        const m = /^([0-9A-F]{4}):.*?\s([A-Za-z_]\w*):/.exec(l);
        if (m) symbols.set(m[2], parseInt(m[1], 16));
    }

    const warnings = [...parser.warnings];
    const top = stack || 0x7600;
    // Above the stack a program can grow up to the monitor.
    const where = `the program and its variables end at ${hex(Math.min(final.end, 0xffff))}`;
    if (org >= top) {
        if (final.end > MONITOR) warnings.push(`${file}: warning: ${where}, past the start of the monitor at ${hex(MONITOR)}`);
    } else if (final.end > top - 64) warnings.push(`${file}: warning: ${where}, too close to the stack at ${hex(top)}`);
    const names: Record<string, string> = { b: "B", c: "C", bc: "BC" };
    return {
        asm: final.asm,
        start: org,
        code,
        end: final.end,
        warnings,
        functions: functions.map((f) => ({
            name: f.info.sym.name,
            size: f.code.reduce((n, i) => n + bytes(i), 0),
            registers: [...f.alloc].map(([s, r]) => `${s.name || "(temp)"}=${names[r]}`).join(" "),
            frame: f.info.recursive ? "recursive" : "",
        })),
        map: [
            ...[...symbols].filter(([n]) => !/^l_\d+$/.test(n)).map(([name, address]) => ({ name, address, size: 0 })),
            ...final.bss,
            ...[...frameAt].map(([name, off]) => ({ name, address: final.end - frames + off, size: 0 })),
        ].sort((a, b) => a.address - b.address),
        file: (format) => (format === "bin" ? code : wrapRk86File(code, org, org + code.length - 1, format)),
        listing: () => listing(final.asm),
    };
}
