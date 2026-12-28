import { encode } from "./charset.ts";

export class CError extends Error {
    constructor(message: string, public file: string, public line: number) {
        super(message);
    }
    override toString() {
        return `${this.file}:${this.line}: error: ${this.message}`;
    }
}

export interface Tok {
    k: "id" | "num" | "str" | "chr" | "op" | "asm" | "eof";
    s: string; // spelling
    v?: number; // num, chr
    uns?: boolean; // num with an unsigned type
    long?: boolean; // num with a 32-bit type
    data?: number[]; // str
    file: string;
    line: number;
    first?: boolean; // first token on its line
    end?: number; // where that line ends, when it was joined from several
    space?: boolean; // preceded by white space
    hide?: Set<string>; // macros that must not expand this token again
    bad?: string; // what is wrong with it, if the parser ever gets to see it
}

export interface LexOptions {
    upper?: boolean; // fold Latin letters in literals to upper case
}

const ops = [
    "<<=", ">>=", "...", "->", "++", "--", "<<", ">>", "<=", ">=", "==", "!=", "&&", "||", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "##",
];
const escapes: Record<string, number> = { n: 10, r: 13, t: 9, "0": 0, a: 7, b: 8, f: 12, v: 11, e: 27, "\\": 92, "'": 39, '"': 34, "?": 63 };

const digraphs: Record<string, string> = { "<:": "[", ":>": "]", "<%": "{", "%>": "}", "%:": "#" };

// The value and the type of a number, or what is wrong with it. The text may
// be any C "preprocessing number", such as 0x, 2x or 1.5e+3.
function number(s: string): Pick<Tok, "v" | "uns" | "long" | "bad"> {
    const m = /^(0[xX][0-9a-fA-F]+|0[bB][01]+|[0-9]+)([uUlL]*)$/.exec(s);
    if (!m) return { bad: /^(\d+\.|\.\d|\d+[eE])/.test(s) ? "floating point is not supported" : `bad number ${s}` };
    const d = m[1];
    const octal = d.length > 1 && /^0\d/.test(d);
    if (octal && /[89]/.test(d)) return { bad: `bad digit in the octal number ${d}` };
    const v = octal ? parseInt(d, 8) : Number(d);
    if (v > 0xffffffff) return { bad: `${d} does not fit in 32 bits` };
    if (/ll/i.test(m[2])) return { bad: "long long is not supported" };
    // A decimal constant that does not fit in an int is a long; the
    // others may also be unsigned.
    const u = /u/i.test(m[2]);
    const decimal = d[0] !== "0" && !u;
    const long = /l/i.test(m[2]) || v > 0xffff || (decimal && v > 0x7fff);
    return { v, uns: u || v > (long ? 0x7fffffff : 0x7fff), long };
}

// Text that is skipped by #if or pasted by a macro may hold anything, so a
// token that makes no sense is only marked as bad.
export function tokenize(raw: string, file: string, opts: LexOptions = {}): Tok[] {
    // A backslash at the end of a line joins it with the next one, even inside
    // a name. Each cut is a place in the joined text and what was removed there.
    const cuts: { at: number; size: number }[] = [];
    let src = raw;
    if (/\\\r?\n/.test(raw)) {
        let removed = 0;
        src = raw.replace(/\\\r?\n/g, (m, at: number) => {
            cuts.push({ at: at - removed, size: m.length });
            removed += m.length;
            return "";
        });
    }
    let cut = 0; // the next one
    let removed = 0; // characters removed by those before it
    const out: Tok[] = [];
    let p = 0;
    let line = 1;
    let first = true;
    let space = false;
    const fail = (m: string): never => {
        throw new CError(m, file, line);
    };
    const push = (t: Omit<Tok, "file" | "line" | "first" | "space">, at = line) => {
        out.push({ ...t, file, line: at, first, space });
        first = false;
        space = false;
    };
    // The bytes of a string or character constant.
    const decode = (text: string): { data: number[]; bad?: string } => {
        const data: number[] = [];
        for (let n = 0; n < text.length; ) {
            if (text[n] === "\\") {
                const m = /^\\(?:x([0-9a-fA-F]{1,2})|([0-7]{1,3})|(.))/.exec(text.slice(n, n + 4))!;
                const code = m[1] ? parseInt(m[1], 16) : m[2] ? parseInt(m[2], 8) & 255 : escapes[m[3]];
                if (code === undefined) return { data, bad: m[3] === "x" ? "bad \\x escape" : `unknown escape \\${m[3]}` };
                data.push(code);
                n += m[0].length;
                continue;
            }
            const c = String.fromCodePoint(text.codePointAt(n)!);
            const code = encode(c, !!opts.upper);
            if (code === undefined) return { data, bad: `character "${c}" is not in the RK86 character set` };
            data.push(code);
            n += c.length;
        }
        return { data };
    };

    while (p < src.length) {
        for (; cut < cuts.length && cuts[cut].at <= p; cut++) {
            removed += cuts[cut].size;
            line++;
        }
        const c = src[p];
        if (c === "\n") {
            if (!first && out.at(-1)!.line !== line) out.at(-1)!.end = line;
            p++;
            line++;
            first = true;
            space = true;
            continue;
        }
        if (c === " " || c === "\t" || c === "\r" || c === "\f" || c === "\uFEFF") {
            p++;
            space = true;
            continue;
        }
        if (src.startsWith("//", p)) {
            while (p < src.length && src[p] !== "\n") p++;
            continue;
        }
        if (src.startsWith("/*", p)) {
            const end = src.indexOf("*/", p + 2);
            if (end < 0) fail("comment is not closed");
            for (; p < end; p++) if (src[p] === "\n") line++;
            p = end + 2;
            space = true;
            continue;
        }
        let m = /^[A-Za-z_]\w*/.exec(src.slice(p, p + 128));
        if (m) {
            const id = m[0];
            p += id.length;
            const isDirective = out.at(-1)?.s === "#" && out.at(-1)?.first;
            // asm { ... } keeps its body verbatim.
            if ((id === "asm" || id === "__asm") && !isDirective) {
                const open = /^\s*\{/.exec(src.slice(p));
                if (open) {
                    // Joined lines stay separate here: one instruction on each.
                    let q = p + open[0].length + removed;
                    for (let k = cut; k < cuts.length && cuts[k].at <= p + open[0].length; k++) q += cuts[k].size;
                    const start = q;
                    let depth = 1;
                    let quote = "";
                    for (; q < raw.length; q++) {
                        const ch = raw[q];
                        if (quote) {
                            if (ch === "\n") quote = "";
                            else if (ch === "\\") q++;
                            else if (ch === quote) quote = "";
                        } else if (ch === ";" || raw.startsWith("//", q)) {
                            while (q < raw.length && raw[q] !== "\n") q++;
                            q--;
                        } else if (ch === "'" || ch === '"') quote = ch;
                        else if (ch === "#" && /\n[ \t]*$/.test(raw.slice(Math.max(start, q - 40), q)) && /^#[ \t]*(if|el|endif)/.test(raw.slice(q, q + 40))) break; // not a part of the block
                        else if (ch === "{") depth++;
                        else if (ch === "}" && --depth === 0) break;
                    }
                    if (depth) {
                        push({ k: "id", s: id, bad: "asm block is not closed" });
                        continue;
                    }
                    const lines = (from: number, to: number) => raw.slice(from, to).split("\n").length - 1;
                    const at = line + lines(p + removed, start);
                    line = at + lines(start, q);
                    push({ k: "asm", s: raw.slice(start, q).replace(/\\\r?\n/g, "\n") }, at);
                    for (; cut < cuts.length && cuts[cut].at + removed < q; cut++) removed += cuts[cut].size;
                    p = q + 1 - removed;
                    continue;
                }
            }
            push({ k: "id", s: id });
            continue;
        }
        m = /^\.?\d(?:[\w.]|(?<=^[\d.]+[eE])[-+])*/.exec(src.slice(p, p + 128));
        if (m) {
            p += m[0].length;
            push({ k: "num", s: m[0], ...number(m[0]) });
            continue;
        }
        if (c === '"' || c === "'") {
            const end = src.indexOf("\n", p) < 0 ? src.length : src.indexOf("\n", p);
            let q = p + 1;
            while (q < end && src[q] !== c) q += src[q] === "\\" ? 2 : 1;
            if (q >= end) {
                push({ k: "op", s: src.slice(p, end), bad: `missing ${c}` });
                p = end;
                continue;
            }
            const { data, bad } = decode(src.slice(p + 1, q));
            const s = src.slice(p, ++q);
            p = q;
            if (c === '"') push({ k: "str", s, data, bad });
            else push({ k: "chr", s, v: data[0], bad: bad ?? (data.length === 1 ? undefined : "a character constant must hold one character") });
            continue;
        }
        const two = src.slice(p, p + 2);
        const op = ops.find((o) => src.startsWith(o, p)) ?? (two in digraphs ? two : String.fromCodePoint(src.codePointAt(p)!));
        p += op.length;
        push({ k: "op", s: digraphs[op] ?? op, bad: /^[-+*\/%&|^~!<>=?:;,.()\[\]{}#@]/.test(op) ? undefined : `unexpected character "${op}"` });
    }
    return out;
}
