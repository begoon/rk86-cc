// A token-based C preprocessor.
import { CError, tokenize, type LexOptions, type Tok } from "./lexer.ts";

export interface SourceReader {
    // Resolves an include; returns undefined when the file does not exist.
    read(name: string, from: string, system: boolean): { file: string; text: string } | undefined;
}
interface Macro {
    params?: string[];
    variadic?: boolean;
    body: Tok[];
}

// Macros whose value depends on the place or the time.
const builtin: Record<string, (t: Tok, now: Date) => string> = {
    __LINE__: (t) => String(t.line),
    __FILE__: (t) => JSON.stringify(t.file),
    __DATE__: (_, now) => `"${now.toDateString().slice(4, 7)} ${String(now.getDate()).padStart(2)} ${now.getFullYear()}"`,
    __TIME__: (_, now) => `"${now.toTimeString().slice(0, 8)}"`,
};
// An empty expansion leaves a token without text, because the white space
// before it still counts when the result becomes a string.
const nothing = (t: Tok): Tok => ({ k: "op", s: "", file: t.file, line: t.line, space: t.space });
const spaced = (t: Tok, space?: boolean): Tok => ({ ...t, space });

export class Preprocessor {
    macros = new Map<string, Macro>();
    private once = new Set<string>();
    private depth = 0;
    private now = new Date();

    constructor(private reader: SourceReader, private opts: LexOptions = {}) {}

    define(name: string, value = "1") {
        this.macros.set(name, { body: tokenize(value, "<command line>", this.opts) });
    }

    private isDefined(name?: string): boolean {
        return name !== undefined && (this.macros.has(name) || name in builtin);
    }

    run(text: string, file: string): Tok[] {
        if (++this.depth > 40) throw new CError("includes are nested too deeply", file, 1);
        const toks = tokenize(text, file, this.opts);
        const out: Tok[] = [];
        // Each entry: is this branch active, was any branch taken, is the parent active.
        const conds: { on: boolean; taken: boolean; parent: boolean; last?: boolean; at: Tok }[] = [];
        const active = () => conds.every((c) => c.on);
        let p = 0;
        let pendingText: Tok[] = [];
        const flush = () => {
            out.push(...this.expand(pendingText));
            pendingText = [];
        };
        // What #line says about the lines that follow it.
        let moved: { by: number; file: string } | undefined;
        const next = (): Tok => {
            const t = toks[p++];
            return moved ? { ...t, line: t.line + moved.by, file: moved.file } : t;
        };
        while (p < toks.length) {
            const t = next();
            if (!(t.first && t.k === "op" && t.s === "#")) {
                if (active()) pendingText.push(t);
                continue;
            }
            // Text before a directive uses the macros defined so far.
            const line: Tok[] = [];
            while (p < toks.length && !toks[p].first) line.push(next());
            const name = line.shift();
            if (!name) continue;
            const fail = (m: string): never => {
                throw new CError(m, name.file, name.line);
            };
            switch (name.s) {
                case "ifdef":
                case "ifndef": {
                    const parent = active();
                    if (parent && !line[0]) fail("macro name expected");
                    const on = parent && this.isDefined(line[0].s) === (name.s === "ifdef");
                    conds.push({ on, taken: on, parent, at: name });
                    continue;
                }
                case "if": {
                    const parent = active();
                    const on = parent && this.evaluate(line, name) !== 0;
                    conds.push({ on, taken: on, parent, at: name });
                    continue;
                }
                case "elif":
                case "else": {
                    const c = conds.at(-1) ?? fail(`#${name.s} without #if`);
                    if (c.last) fail(`#${name.s} after #else`);
                    c.last = name.s === "else";
                    if (c.taken) c.on = false;
                    else {
                        c.on = c.parent && (name.s === "else" || this.evaluate(line, name) !== 0);
                        c.taken = c.on;
                    }
                    continue;
                }
                case "endif":
                    if (!conds.pop()) fail("#endif without #if");
                    continue;
            }
            if (!active()) continue;
            flush();
            switch (name.s) {
                case "define":
                    this.defineMacro(line, fail);
                    break;
                case "undef":
                    this.macros.delete(line[0]?.s);
                    break;
                case "include": {
                    let target = "";
                    let system = false;
                    if (line[0]?.k === "id") line.splice(0, line.length, ...this.rescan(line).filter((x) => x.s));
                    const head: Tok | undefined = line[0];
                    if (head?.k === "str") target = head.s.slice(1, -1);
                    else if (head?.s === "<") {
                        system = true;
                        for (const x of line.slice(1)) {
                            if (x.s === ">") break;
                            target += x.s;
                        }
                    } else fail("file name expected after #include");
                    const got = this.reader.read(target, file, system) ?? fail(`cannot find ${target}`);
                    if (!this.once.has(got.file)) out.push(...this.run(got.text, got.file));
                    break;
                }
                case "pragma":
                    if (line[0]?.s === "once") this.once.add(file);
                    break;
                case "error":
                    fail("#error " + spelling(line));
                    break;
                case "line": {
                    const [n, to] = this.rescan(line).filter((x) => x.s);
                    if (n?.k !== "num" || !/^\d+$/.test(n.s) || (to && to.k !== "str")) fail("#line takes a number and a file name");
                    moved = { by: Number(n.s) - (toks[p - 1].end ?? toks[p - 1].line) - 1, file: to ? to.s.slice(1, -1) : name.file };
                    break;
                }
                case "warning":
                case "ident":
                    break;
                default:
                    fail(`unknown directive #${name.s}`);
            }
        }
        if (conds.length) throw new CError("#if is not closed", conds.at(-1)!.at.file, conds.at(-1)!.at.line);
        flush();
        this.depth--;
        return out;
    }

    private defineMacro(line: Tok[], fail: (m: string) => never) {
        const name = line.shift();
        if (name?.k !== "id") return fail("macro name expected");
        const m: Macro = { body: line };
        if (line[0]?.s === "(" && !line[0].space) {
            line.shift();
            m.params = [];
            while (line.length && line[0].s as string !== ")") {
                const t = line.shift()!;
                if (t.s === "...") m.variadic = true;
                else if (t.k === "id") {
                    if (m.params.includes(t.s)) fail(`duplicate macro parameter ${t.s}`);
                    m.params.push(t.s);
                }
                else if (t.s !== ",") fail("bad macro parameter list");
            }
            if (!line.shift()) fail("missing ) in macro parameter list");
            if (m.variadic) m.params.push("__VA_ARGS__");
        }
        const { body } = m;
        const is = (t: Tok | undefined, s: string) => t?.k === "op" && t.s === s;
        if (is(body[0], "##") || is(body.at(-1), "##")) fail("## needs something on both sides");
        if (m.params && body.some((t, n) => is(t, "#") && !m.params!.includes(body[n + 1]?.s))) fail("# must be followed by a macro parameter");
        this.macros.set(name.s, m);
    }

    // Tokens for the parser, which must make sense.
    expand(input: Tok[]): Tok[] {
        const out: Tok[] = [];
        const all = this.rescan(input).filter((t) => t.s || t.k === "asm");
        for (let n = 0; n < all.length; n++) {
            const t = all[n];
            if (t.bad) throw new CError(t.bad, t.file, t.line);
            if (t.k === "id" && t.s === "_Pragma" && all[n + 1]?.s === "(" && all[n + 2]?.k === "str" && all[n + 3]?.s === ")") n += 3;
            else out.push(t);
        }
        return out;
    }

    private rescan(input: Tok[]): Tok[] {
        const out: Tok[] = [];
        const work = input.slice().reverse(); // a stack, top is the next token
        let space = false; // left behind by an empty expansion
        while (work.length) {
            let t = work.pop()!;
            if (!t.s && t.k === "op") {
                // The first one stays, to be given the space of the place that
                // the whole expansion goes to.
                if (out.length) space ||= !!t.space;
                else out.push(t);
                continue;
            }
            if (space) t = spaced(t, true);
            space = false;
            const m = t.k === "id" ? this.macros.get(t.s) : undefined;
            if (!m && t.k === "id" && t.s in builtin) {
                out.push({ ...tokenize(builtin[t.s](t, this.now), t.file, this.opts)[0], line: t.line, first: false, space: t.space });
                continue;
            }
            if (!m || t.hide?.has(t.s)) {
                out.push(t);
                continue;
            }
            const hide = new Set(t.hide);
            hide.add(t.s);
            if (!m.params) {
                this.pushBody(work, this.substitute(m, [], t), t, hide);
                continue;
            }
            let open = work.length - 1;
            while (open >= 0 && !work[open].s && work[open].k === "op") open--;
            if (work[open]?.s !== "(") {
                out.push(t);
                continue;
            }
            work.length = open;
            const args: Tok[][] = [[]];
            let depth = 0;
            let gap = false;
            for (;;) {
                let a = work.pop();
                if (!a) throw new CError(`missing ) in the call of macro ${t.s}`, t.file, t.line);
                if (!a.s && a.k === "op") {
                    if (args.at(-1)!.length) gap ||= !!a.space;
                    continue;
                }
                if (gap) a = spaced(a, true);
                gap = false;
                if (a.k === "op" && a.s === ")" && depth-- === 0) break;
                if (a.k === "op" && a.s === "(") depth++;
                if (a.k === "op" && a.s === "," && depth === 0 && !(m.variadic && args.length >= m.params.length)) args.push([]);
                else args.at(-1)!.push(a);
            }
            if (m.params.length === 0 && args.length === 1 && args[0].length === 0) args.pop();
            if (m.variadic && args.length === m.params.length - 1) args.push([]);
            if (args.length !== m.params.length)
                throw new CError(`macro ${t.s} takes ${m.params.length} arguments, got ${args.length}`, t.file, t.line);
            this.pushBody(work, this.substitute(m, args, t), t, hide);
        }
        if (space) out.push({ ...nothing(input.at(-1)!), space });
        return out;
    }

    private pushBody(work: Tok[], body: Tok[], at: Tok, hide: Set<string>) {
        body = body.length ? [spaced(body[0], at.space), ...body.slice(1)] : [nothing(at)];
        for (let n = body.length - 1; n >= 0; n--) {
            const b = body[n];
            const h = b.hide ? new Set([...b.hide, ...hide]) : hide;
            work.push({ ...b, file: at.file, line: at.line, first: false, hide: h });
        }
    }

    private substitute(m: Macro, args: Tok[][], at: Tok): Tok[] {
        const out: Tok[] = [];
        const { body } = m;
        const param = (t?: Tok) => (t?.k === "id" && m.params ? m.params.indexOf(t.s) : -1);
        const isOp = (n: number, s: string) => body[n]?.k === "op" && body[n].s === s;
        const paste = (l: Tok, r: Tok): Tok[] => {
            if (!l.s) return [spaced(r, l.space)];
            if (!r.s) return [l];
            return tokenize(l.s + r.s, at.file, this.opts).map((x, k) => ({ ...x, line: at.line, first: false, space: k ? x.space : l.space }));
        };
        const placed = (list: Tok[], t: Tok): Tok[] => (list.length ? [spaced(list[0], t.space), ...list.slice(1)] : [nothing(t)]);
        let n = 0;
        // The next part of the body, with its arguments as they were written
        // when it stands next to ##.
        const part = (raw: boolean): Tok[] => {
            const t = body[n++];
            if (m.params && t.k === "op" && t.s === "#") return placed(tokenize(`"${spelling(args[param(body[n++])], true)}"`, at.file, this.opts), t);
            const p = param(t);
            if (p < 0) return [t];
            return placed(raw || isOp(n, "##") ? args[p] : this.rescan(args[p]), t);
        };
        while (n < body.length) {
            if (n > 0 && isOp(n, "##")) {
                n++;
                if (m.variadic && body[n].s === "__VA_ARGS__" && isOp(n - 2, ",")) {
                    // , ## __VA_ARGS__ drops the comma when there are no arguments
                    const rest = args[param(body[n])];
                    if (rest.length) out.push(...rest);
                    else out.pop();
                    n++;
                    continue;
                }
                const right = part(true);
                out.push(...paste(out.pop() ?? nothing(at), right[0]), ...right.slice(1));
            } else out.push(...part(false));
        }
        return out;
    }

    // Numbers have 64 bits here and may be unsigned, as C says.
    private evaluate(line: Tok[], at: Tok): number {
        type Value = { v: bigint; u: boolean };
        const toks: Tok[] = [];
        for (let n = 0; n < line.length; n++) {
            if (line[n].s === "defined") {
                const paren = line[n + 1]?.s === "(";
                const id = line[n + (paren ? 2 : 1)];
                toks.push({ ...line[n], k: "num", s: this.isDefined(id?.s) ? "1" : "0" });
                n += paren ? 3 : 1;
            } else toks.push(line[n]);
        }
        const x = this.rescan(toks).filter((t) => t.s);
        let p = 0;
        let unused = 0; // inside a part that C does not evaluate
        const fail = (m = "bad #if expression"): never => {
            throw new CError(m, at.file, at.line);
        };
        const make = (v: bigint, u = false): Value => ({ v: u ? BigInt.asUintN(64, v) : BigInt.asIntN(64, v), u });
        const truth = (b: boolean) => make(b ? 1n : 0n);
        const without = (skip: boolean, f: () => Value): Value => {
            if (skip) unused++;
            const v = f();
            if (skip) unused--;
            return v;
        };
        const prec: Record<string, number> = {
            "||": 1, "&&": 2, "|": 3, "^": 4, "&": 5, "==": 6, "!=": 6, "<": 7, ">": 7, "<=": 7, ">=": 7, "<<": 8, ">>": 8, "+": 9, "-": 9, "*": 10, "/": 10, "%": 10,
        };
        const number = (t: Tok): Value => {
            const m = /^(0[xX][0-9a-fA-F]+|0[bB][01]+|0[0-7]*|[1-9][0-9]*)([uU]?(?:l|L|ll|LL)?|(?:l|L|ll|LL)[uU])$/.exec(t.s);
            if (!m) return fail(t.bad);
            const v = BigInt(/^0[0-7]/.test(m[1]) ? "0o" + m[1] : m[1]);
            if (v >> 64n) fail(`${m[1]} does not fit in 64 bits`);
            return make(v, /u/i.test(m[2]) || (v >> 63n) > 0n);
        };
        const unary = (): Value => {
            const t = x[p++] ?? fail();
            if (t.k === "num") return number(t);
            if (t.bad) fail(t.bad);
            if (t.k === "chr") return make(BigInt(t.v!));
            if (t.k === "id") return make(0n);
            if (t.s === "(") {
                const v = ternary();
                if (x[p++]?.s !== ")") fail();
                return v;
            }
            if (!["!", "-", "+", "~"].includes(t.s)) return fail();
            const { v, u } = unary();
            return t.s === "!" ? truth(v === 0n) : make(t.s === "-" ? -v : t.s === "~" ? ~v : v, u);
        };
        const apply = (op: string, l: Value, r: Value): Value => {
            if (op === "||") return truth(l.v !== 0n || r.v !== 0n);
            if (op === "&&") return truth(l.v !== 0n && r.v !== 0n);
            if (op === "<<" || op === ">>") {
                const by = r.v < 0n ? -r.v : r.v;
                const left = (op === "<<") === r.v >= 0n;
                return make(left ? (by > 63n ? 0n : l.v << by) : l.v >> (by > 63n ? 64n : by), l.u);
            }
            const u = l.u || r.u;
            const a = make(l.v, u).v;
            const b = make(r.v, u).v;
            switch (op) {
                case "==": return truth(a === b);
                case "!=": return truth(a !== b);
                case "<": return truth(a < b);
                case ">": return truth(a > b);
                case "<=": return truth(a <= b);
                case ">=": return truth(a >= b);
                case "|": return make(a | b, u);
                case "^": return make(a ^ b, u);
                case "&": return make(a & b, u);
                case "+": return make(a + b, u);
                case "-": return make(a - b, u);
                case "*": return make(a * b, u);
            }
            if (b === 0n) return unused ? make(0n, u) : fail("division by zero in #if");
            return make(op === "/" ? a / b : a % b, u);
        };
        const binary = (min: number): Value => {
            let l = unary();
            for (;;) {
                const op = x[p]?.s;
                const q = x[p]?.k === "op" ? prec[op!] : undefined;
                if (!q || q < min) return l;
                p++;
                const settled = (op === "&&" && l.v === 0n) || (op === "||" && l.v !== 0n);
                l = apply(op!, l, without(settled, () => binary(q + 1)));
            }
        };
        const ternary = (): Value => {
            const c = binary(1);
            if (x[p]?.s !== "?") return c;
            p++;
            const l = without(c.v === 0n, ternary);
            if (x[p++]?.s !== ":") fail();
            const r = without(c.v !== 0n, ternary);
            return make(c.v ? l.v : r.v, l.u || r.u);
        };
        const v = ternary();
        if (p !== x.length) fail();
        return v.v ? 1 : 0;
    }
}

// The text of these tokens. Inside a string, quotes and backslashes of
// literals need a backslash of their own.
function spelling(list: Tok[], quoted = false): string {
    return list.map((t, n) => (n && t.space ? " " : "") + (quoted && (t.k === "str" || t.k === "chr") ? t.s.replace(/[\\"]/g, "\\$&") : t.s)).join("");
}
