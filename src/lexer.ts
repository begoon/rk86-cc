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
    space?: boolean; // preceded by white space
    hide?: Set<string>; // macros that must not expand this token again
}

export interface LexOptions {
    upper?: boolean; // fold Latin letters in literals to upper case
}

const ops = [
    "<<=", ">>=", "...", "->", "++", "--", "<<", ">>", "<=", ">=", "==", "!=", "&&", "||", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "##",
];
const escapes: Record<string, number> = { n: 10, r: 13, t: 9, "0": 0, a: 7, b: 8, f: 12, v: 11, e: 27, "\\": 92, "'": 39, '"': 34, "?": 63 };

export function tokenize(src: string, file: string, opts: LexOptions = {}): Tok[] {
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
    const literal = (quote: string): number[] => {
        const bytes: number[] = [];
        p++;
        while (src[p] !== quote) {
            if (p >= src.length || src[p] === "\n") fail(`missing ${quote}`);
            if (src[p] === "\\") {
                p++;
                if (src[p] === "\n") {
                    p++;
                    line++;
                } else if (src[p] === "x") {
                    const m = /^[0-9a-fA-F]+/.exec(src.slice(p + 1, p + 3));
                    if (!m) return fail("bad \\x escape");
                    bytes.push(parseInt(m[0], 16));
                    p += 1 + m[0].length;
                } else if (/[0-7]/.test(src[p])) {
                    const m = /^[0-7]{1,3}/.exec(src.slice(p, p + 3))!;
                    bytes.push(parseInt(m[0], 8) & 255);
                    p += m[0].length;
                } else {
                    const e = escapes[src[p]];
                    if (e === undefined) fail(`unknown escape \\${src[p]}`);
                    bytes.push(e);
                    p++;
                }
                continue;
            }
            const c = String.fromCodePoint(src.codePointAt(p)!);
            const code = encode(c, !!opts.upper);
            if (code === undefined) fail(`character "${c}" is not in the RK86 character set`);
            bytes.push(code!);
            p += c.length;
        }
        p++;
        return bytes;
    };

    while (p < src.length) {
        const c = src[p];
        if (c === "\n") {
            p++;
            line++;
            first = true;
            space = false;
            continue;
        }
        if (c === " " || c === "\t" || c === "\r" || c === "\f" || c === "\uFEFF") {
            p++;
            space = true;
            continue;
        }
        if (c === "\\" && /^\\\r?\n/.test(src.slice(p, p + 3))) {
            p = src.indexOf("\n", p) + 1;
            line++;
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
                    const at = line;
                    let q = p + open[0].length;
                    const start = q;
                    let depth = 1;
                    let quote = "";
                    for (; q < src.length; q++) {
                        const ch = src[q];
                        if (quote) {
                            if (ch === "\n") quote = "";
                            else if (ch === "\\") q++;
                            else if (ch === quote) quote = "";
                        } else if (ch === ";" || src.startsWith("//", q)) {
                            while (q < src.length && src[q] !== "\n") q++;
                            q--;
                        } else if (ch === "'" || ch === '"') quote = ch;
                        else if (ch === "{") depth++;
                        else if (ch === "}" && --depth === 0) break;
                    }
                    if (depth) fail("asm block is not closed");
                    for (let k = p; k < q; k++) if (src[k] === "\n") line++;
                    push({ k: "asm", s: src.slice(start, q) }, at + (open[0].match(/\n/g)?.length ?? 0));
                    p = q + 1;
                    continue;
                }
            }
            push({ k: "id", s: id });
            continue;
        }
        m = /^(0[xX][0-9a-fA-F]+|0[bB][01]+|[0-9]+)([uUlL]*)/.exec(src.slice(p, p + 64));
        if (m) {
            const after = src[p + m[0].length];
            if (after && /[\w.]/.test(after)) fail(after === "." ? "floating point is not supported" : `bad number ${m[0]}${after}`);
            const d = m[1];
            const v = /^0[xXbB]/.test(d) ? Number(d) : d.length > 1 && d[0] === "0" ? parseInt(d, 8) : parseInt(d, 10);
            if (v > 0xffffffff) fail(`${d} does not fit in 32 bits`);
            if (/ll/i.test(m[2])) fail("long long is not supported");
            // A decimal constant that does not fit in an int is a long; the
            // others may also be unsigned.
            const u = /u/i.test(m[2]);
            const decimal = d[0] !== "0" && !u;
            const long = /l/i.test(m[2]) || v > 0xffff || (decimal && v > 0x7fff);
            p += m[0].length;
            push({ k: "num", s: m[0], v, uns: u || v > (long ? 0x7fffffff : 0x7fff), long });
            continue;
        }
        if (c === '"') {
            const at = p;
            const start = line;
            const data = literal('"');
            push({ k: "str", s: src.slice(at, p), data }, start);
            continue;
        }
        if (c === "'") {
            const at = p;
            const data = literal("'");
            if (data.length !== 1) fail("a character constant must hold one character");
            push({ k: "chr", s: src.slice(at, p), v: data[0] });
            continue;
        }
        const op = ops.find((o) => src.startsWith(o, p)) ?? c;
        if (!/^[-+*\/%&|^~!<>=?:;,.()\[\]{}#@]/.test(op)) fail(`unexpected character "${c}"`);
        p += op.length;
        push({ k: "op", s: op });
    }
    return out;
}
