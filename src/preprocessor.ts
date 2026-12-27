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

export class Preprocessor {
    macros = new Map<string, Macro>();
    private once = new Set<string>();
    private depth = 0;

    constructor(private reader: SourceReader, private opts: LexOptions = {}) {}

    define(name: string, value = "1") {
        this.macros.set(name, { body: tokenize(value, "<command line>", this.opts) });
    }

    run(text: string, file: string): Tok[] {
        if (++this.depth > 40) throw new CError("includes are nested too deeply", file, 1);
        const toks = tokenize(text, file, this.opts);
        const out: Tok[] = [];
        // Each entry: is this branch active, was any branch taken, is the parent active.
        const conds: { on: boolean; taken: boolean; parent: boolean; at: Tok }[] = [];
        const active = () => conds.every((c) => c.on);
        let p = 0;
        let pendingText: Tok[] = [];
        const flush = () => {
            out.push(...this.expand(pendingText));
            pendingText = [];
        };
        while (p < toks.length) {
            const t = toks[p];
            if (!(t.first && t.k === "op" && t.s === "#")) {
                if (active()) pendingText.push(t);
                p++;
                continue;
            }
            // Text before a directive uses the macros defined so far.
            p++;
            const line: Tok[] = [];
            while (p < toks.length && !toks[p].first) line.push(toks[p++]);
            const name = line.shift();
            if (!name) continue;
            const fail = (m: string): never => {
                throw new CError(m, name.file, name.line);
            };
            switch (name.s) {
                case "ifdef":
                case "ifndef": {
                    const has = this.macros.has(line[0]?.s ?? fail("macro name expected"));
                    const on = has === (name.s === "ifdef");
                    conds.push({ on, taken: on, parent: active(), at: name });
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
                    if (line[0]?.k === "id") line.splice(0, line.length, ...this.expand(line));
                    const head: Tok | undefined = line[0];
                    if (head?.k === "str") target = head.s.slice(1, -1);
                    else if (head?.s === "<") {
                        system = true;
                        for (const x of line.slice(1)) {
                            if (x.s === ">") break;
                            target += x.s;
                        }
                    } else fail("file name expected after #include");
                    const got = this.reader.read(target, name.file, system) ?? fail(`cannot find ${target}`);
                    if (!this.once.has(got.file)) out.push(...this.run(got.text, got.file));
                    break;
                }
                case "pragma":
                    if (line[0]?.s === "once") this.once.add(name.file);
                    break;
                case "error":
                    fail("#error " + line.map((x) => x.s).join(" "));
                    break;
                case "warning":
                case "line":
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
                else if (t.k === "id") m.params.push(t.s);
                else if (t.s !== ",") fail("bad macro parameter list");
            }
            if (!line.shift()) fail("missing ) in macro parameter list");
            if (m.variadic) m.params.push("__VA_ARGS__");
        }
        this.macros.set(name.s, m);
    }

    expand(input: Tok[]): Tok[] {
        const out: Tok[] = [];
        const work = input.slice().reverse(); // a stack, top is the next token
        while (work.length) {
            const t = work.pop()!;
            const m = t.k === "id" ? this.macros.get(t.s) : undefined;
            if (t.k === "id" && t.s === "__LINE__") {
                out.push({ ...t, k: "num", s: String(t.line), v: t.line });
                continue;
            }
            if (t.k === "id" && t.s === "__FILE__") {
                out.push({ ...t, k: "str", s: JSON.stringify(t.file), data: [...t.file].map((c) => c.charCodeAt(0) & 127) });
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
            if (work.at(-1)?.s !== "(") {
                out.push(t);
                continue;
            }
            work.pop();
            const args: Tok[][] = [[]];
            let depth = 0;
            for (;;) {
                const a = work.pop();
                if (!a) throw new CError(`missing ) in the call of macro ${t.s}`, t.file, t.line);
                if (a.k === "op" && (a.s === "(" || a.s === "[" || a.s === "{")) depth++;
                if (a.k === "op" && a.s === ")" && depth === 0) break;
                if (a.k === "op" && (a.s === ")" || a.s === "]" || a.s === "}")) depth--;
                if (a.k === "op" && a.s === "," && depth === 0 && !(m.variadic && args.length >= m.params.length)) args.push([]);
                else args.at(-1)!.push(a);
            }
            if (m.params.length === 0 && args.length === 1 && args[0].length === 0) args.pop();
            if (m.variadic && args.length === m.params.length - 1) args.push([]);
            if (args.length !== m.params.length)
                throw new CError(`macro ${t.s} takes ${m.params.length} arguments, got ${args.length}`, t.file, t.line);
            this.pushBody(work, this.substitute(m, args, t), t, hide);
        }
        return out;
    }

    private pushBody(work: Tok[], body: Tok[], at: Tok, hide: Set<string>) {
        for (let n = body.length - 1; n >= 0; n--) {
            const b = body[n];
            const h = b.hide ? new Set([...b.hide, ...hide]) : hide;
            work.push({ ...b, file: at.file, line: at.line, first: false, hide: h });
        }
    }

    private substitute(m: Macro, args: Tok[][], at: Tok): Tok[] {
        const out: Tok[] = [];
        const param = (t?: Tok) => (t?.k === "id" && m.params ? m.params.indexOf(t.s) : -1);
        // Stands for an empty argument next to ##.
        const nothing: Tok = { k: "op", s: "", file: at.file, line: at.line };
        const paste = (l: Tok, r: Tok): Tok[] => {
            if (!l.s) return [r];
            if (!r.s) return [l];
            return tokenize(l.s + r.s, at.file, this.opts).map((x) => ({ ...x, line: at.line, first: false }));
        };
        for (let n = 0; n < m.body.length; n++) {
            const t = m.body[n];
            if (t.s === "#" && m.params && param(m.body[n + 1]) >= 0) {
                const text = args[param(m.body[++n])].map((x, k) => (k && x.space ? " " : "") + x.s).join("");
                out.push(...tokenize(JSON.stringify(text), at.file, this.opts));
                continue;
            }
            if (t.s === "##" && t.k === "op" && n > 0 && n + 1 < m.body.length) {
                const r = m.body[++n];
                const rp = param(r);
                const right = rp >= 0 ? args[rp].slice() : [r];
                if (m.variadic && r.s === "__VA_ARGS__" && m.body[n - 2].s === ",") {
                    // , ## __VA_ARGS__ drops the comma when there are no arguments
                    if (right.length) out.push(...this.expand(right));
                    else out.pop();
                    continue;
                }
                out.push(...paste(out.pop() ?? nothing, right.shift() ?? nothing), ...right);
                continue;
            }
            const p = param(t);
            if (p < 0) out.push(t);
            else if (m.body[n + 1]?.s === "##") out.push(...(args[p].length ? args[p] : [nothing]));
            else out.push(...this.expand(args[p]));
        }
        return out.filter((t) => t !== nothing);
    }

    private evaluate(line: Tok[], at: Tok): number {
        const toks: Tok[] = [];
        for (let n = 0; n < line.length; n++) {
            if (line[n].s === "defined") {
                const paren = line[n + 1]?.s === "(";
                const id = line[n + (paren ? 2 : 1)];
                toks.push({ ...line[n], k: "num", v: this.macros.has(id?.s) ? 1 : 0 });
                n += paren ? 3 : 1;
            } else toks.push(line[n]);
        }
        const x = this.expand(toks);
        let p = 0;
        const fail = (): never => {
            throw new CError("bad #if expression", at.file, at.line);
        };
        const prec: Record<string, number> = {
            "||": 1, "&&": 2, "|": 3, "^": 4, "&": 5, "==": 6, "!=": 6, "<": 7, ">": 7, "<=": 7, ">=": 7, "<<": 8, ">>": 8, "+": 9, "-": 9, "*": 10, "/": 10, "%": 10,
        };
        const unary = (): number => {
            const t = x[p++] ?? fail();
            if (t.k === "num" || t.k === "chr") return t.v!;
            if (t.k === "id") return 0;
            if (t.s === "!") return unary() ? 0 : 1;
            if (t.s === "-") return -unary();
            if (t.s === "+") return unary();
            if (t.s === "~") return ~unary();
            if (t.s === "(") {
                const v = ternary();
                if (x[p++]?.s !== ")") fail();
                return v;
            }
            return fail();
        };
        const binary = (min: number): number => {
            let l = unary();
            for (;;) {
                const op = x[p]?.s;
                const q = x[p]?.k === "op" ? prec[op!] : undefined;
                if (!q || q < min) return l;
                p++;
                const r = binary(q + 1);
                l = { "||": () => +(!!l || !!r), "&&": () => +(!!l && !!r), "|": () => l | r, "^": () => l ^ r, "&": () => l & r, "==": () => +(l === r), "!=": () => +(l !== r), "<": () => +(l < r), ">": () => +(l > r), "<=": () => +(l <= r), ">=": () => +(l >= r), "<<": () => l << r, ">>": () => l >> r, "+": () => l + r, "-": () => l - r, "*": () => l * r, "/": () => (r ? Math.trunc(l / r) : fail()), "%": () => (r ? l % r : fail()) }[op!]!();
            }
        };
        const ternary = (): number => {
            const c = binary(1);
            if (x[p]?.s !== "?") return c;
            p++;
            const l = ternary();
            if (x[p++]?.s !== ":") fail();
            const r = ternary();
            return c ? l : r;
        };
        const v = ternary();
        if (p !== x.length) fail();
        return v;
    }
}
