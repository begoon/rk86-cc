// Recursive-descent C parser. Produces typed, folded trees (see ast.ts).
import {
    BOOL, I8, INT, LONG, U8, UINT, ULONG, VOID, binary, cmp, compatible, conv, isLong, isScalar, isSigned, lnot, num, ptr, range as rangeOf, sizeOf, typeName, wrap, type BinOp, type CType,
    type CmpOp, type DataItem, type Expr, type Field, type FuncDef, type FuncType, type Param, type Stmt, type Sym,
} from "./ast.ts";
import { BC, placeMask } from "./ins.ts";
import { CError, tokenize, type Tok } from "./lexer.ts";

// One value of an initializer, for the object of type t at off.
interface InitItem {
    off: number;
    t: CType;
    e: Expr;
    at: Tok;
}
interface Tag {
    name: string;
    fields?: Field[];
    members?: Field[]; // as declared: an anonymous struct or union is one, without a name
    size: number;
    union: boolean;
}
interface Scope {
    names: Map<string, Sym>;
    tags: Map<string, Tag>;
    enums: Map<string, CType>;
    syms: Sym[];
}
interface Spec {
    t: CType;
    typedef?: boolean;
    static?: boolean;
    extern?: boolean;
}
interface Attrs {
    at?: number;
    align?: number;
    reg?: string;
    clobbers?: number;
    returns?: string;
    naked?: boolean;
    printf?: boolean;
    format?: boolean;
}
interface Decl {
    name: string;
    t: CType;
    at: Tok;
    attrs: Attrs;
}

const typeWords = new Set(["void", "char", "short", "int", "long", "signed", "unsigned", "float", "double", "_Bool", "struct", "union", "enum"]);
const quals = new Set(["const", "volatile", "restrict", "register", "auto", "inline", "__inline", "_Noreturn"]);
const storage = new Set(["typedef", "static", "extern"]);
const attrWords = new Set(["__at", "__align", "__reg", "__clobbers", "__returns", "__naked", "__printf", "__format"]);
const regVars: Record<string, CType> = { A: U8, B: U8, C: U8, D: U8, E: U8, H: U8, L: U8, BC: UINT, DE: UINT, HL: UINT, SP: UINT, CY: BOOL, ZF: BOOL };
const binPrec: Record<string, number> = {
    "||": 1, "&&": 2, "|": 3, "^": 4, "&": 5, "==": 6, "!=": 6, "<": 7, ">": 7, "<=": 7, ">=": 7, "<<": 8, ">>": 8, "+": 9, "-": 9, "*": 10, "/": 10, "%": 10,
};
const assignOps = new Set(["=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<=", ">>="]);

interface Conversion {
    flags: string;
    width: string; // "", digits or *
    precision?: string;
    long: boolean;
    kind: string;
}
export interface Unit {
    longFormat: { s: Sym; used: boolean };
    globals: Sym[]; // variables and functions, in order of definition
    names: Map<string, Sym>;
    asmName(want: string): string; // a fresh assembler label
    warnings: string[];
}

export class Parser {
    private p = 0;
    private scopes: Scope[] = [{ names: new Map(), tags: new Map(), enums: new Map(), syms: [] }];
    private globals: Sym[] = [];
    private strings = new Map<string, Sym>();
    private labels = new Set<string>();
    private fn?: FuncDef;
    private switches: Extract<Stmt, { k: "switch" }>[] = [];
    private loops = 0;
    private unique = 0;
    private clock = 0;
    private externs = new Map<string, Sym>(); // declared only inside functions so far
    private gotos: { name: string; at: Tok }[] = [];
    private userLabels = new Set<string>();
    private literals = new Set<Sym>(); // the objects of compound literals in functions
    warnings: string[] = [];
    // __long_format in <stdio.h> is 1 when some format may print a long.
    private longFormat = { s: { name: "__long_format", asm: "__long_format", kind: "var", t: U8 } as Sym, used: false };

    constructor(private toks: Tok[], private expandMacros: (t: Tok[]) => Tok[]) {
        const last = toks.at(-1);
        this.toks = [...toks, { k: "eof", s: "end of file", file: last?.file ?? "", line: last?.line ?? 1 }];
    }

    parse(): Unit {
        while (this.tok.k !== "eof") this.external();
        return { globals: this.globals, names: this.scopes[0].names, asmName: (w) => this.asmName(w), warnings: this.warnings, longFormat: this.longFormat };
    }

    // ------------------------------------------------------------ helpers

    private get tok() {
        return this.toks[this.p];
    }
    private fail(m: string, t: Tok = this.tok): never {
        throw new CError(m, t.file, t.line);
    }
    private warn(m: string, t: Tok = this.tok) {
        this.warnings.push(`${t.file}:${t.line}: warning: ${m}`);
    }
    private is(s: string, d = 0) {
        const t = this.toks[this.p + d];
        return !!t && (t.k === "op" || t.k === "id") && t.s === s;
    }
    private accept(s: string) {
        if (!this.is(s)) return false;
        this.p++;
        return true;
    }
    private expect(s: string) {
        if (!this.accept(s)) this.fail(`expected "${s}" before "${this.tok.s}"`);
    }
    private ident(): string {
        if (this.tok.k !== "id") this.fail(`expected a name before "${this.tok.s}"`);
        return this.toks[this.p++].s;
    }
    private find(name: string): Sym | undefined {
        for (let n = this.scopes.length - 1; n >= 0; n--) {
            const s = this.scopes[n].names.get(name);
            if (s) return s;
        }
    }
    private findTag(name: string): Tag | undefined {
        for (let n = this.scopes.length - 1; n >= 0; n--) {
            const s = this.scopes[n].tags.get(name);
            if (s) return s;
        }
    }
    // The assembler ignores case, so labels must differ in more than case.
    private asmName(want: string): string {
        let name = want;
        for (let n = 2; this.labels.has(name.toLowerCase()); n++) name = `${want}__${n}`;
        this.labels.add(name.toLowerCase());
        return name;
    }
    private push() {
        this.scopes.push({ names: new Map(), tags: new Map(), enums: new Map(), syms: [] });
    }
    private pop() {
        const end = ++this.clock;
        for (const s of this.scopes.pop()!.syms) if (s.scope && !s.param) s.scope[1] = end;
    }

    // ------------------------------------------------------------ declarations

    private isStaticAssert() {
        return this.is("_Static_assert") || this.is("static_assert");
    }
    // _Static_assert(constant, "message"); the message may be left out.
    private staticAssert() {
        const at = this.tok;
        this.p++;
        this.expect("(");
        const v = this.constant();
        let message = "";
        if (this.accept(",")) {
            if (this.tok.k !== "str") this.fail("expected a string");
            message = String.fromCharCode(...this.stringBytes());
        }
        this.expect(")");
        this.expect(";");
        if (!v) this.fail(message ? `static assertion failed: ${message}` : "static assertion failed", at);
    }

    private startsType(d = 0): boolean {
        const t = this.toks[this.p + d];
        if (t.k !== "id") return false;
        return typeWords.has(t.s) || quals.has(t.s) || storage.has(t.s) || this.find(t.s)?.kind === "typedef";
    }

    private specifiers(implicitInt = false): Spec {
        const spec: Spec = { t: INT };
        const words: string[] = [];
        let base: CType | undefined;
        let vol = false;
        let konst = false;
        const start = this.tok;
        for (;;) {
            const t = this.tok;
            if (t.k !== "id") break;
            if (t.s === "typedef" || t.s === "static" || t.s === "extern") spec[t.s] = true;
            else if (t.s === "volatile") vol = true;
            else if (t.s === "const") konst = true;
            else if (quals.has(t.s)) {
                // accepted and ignored: the compiler decides itself
            } else if (t.s === "struct" || t.s === "union") {
                this.p++;
                base = this.structType(t.s === "union");
                continue;
            } else if (t.s === "enum") {
                this.p++;
                base = this.enumType();
                continue;
            } else if (typeWords.has(t.s)) words.push(t.s);
            else {
                const s = this.find(t.s);
                if (s?.kind !== "typedef" || base || words.length) break;
                base = s.t;
            }
            this.p++;
        }
        if (+!!spec.typedef + +!!spec.static + +!!spec.extern > 1) this.fail("only one of typedef, static and extern can be used", start);
        if (words.length) {
            if (base) this.fail("conflicting types", start);
            const has = (w: string) => words.includes(w);
            if (has("float") || has("double")) this.fail("floating point is not supported", start);
            if (words.filter((w) => w === "long").length > 1) this.fail("long long is not supported", start);
            const kinds = words.filter((w) => ["void", "_Bool", "char", "int"].includes(w));
            const sizes = words.filter((w) => w === "short" || w === "long");
            const signs = words.filter((w) => w === "signed" || w === "unsigned");
            const plain = has("void") || has("_Bool");
            if (kinds.length > 1 || sizes.length > 1 || signs.length > 1 || (sizes.length && (plain || has("char"))) || (signs.length && plain)) this.fail(`${words.join(" ")} is not a type`, start);
            if (has("void")) base = VOID;
            else if (has("_Bool")) base = BOOL;
            else if (has("char")) base = has("signed") ? I8 : U8;
            else if (has("long")) base = has("unsigned") ? ULONG : LONG;
            else base = has("unsigned") ? UINT : INT;
        }
        if (!base) {
            if (!implicitInt && !spec.static && !spec.extern && !spec.typedef && !vol && !konst && start === this.tok) this.fail(`expected a type before "${this.tok.s}"`);
            base = INT;
        }
        spec.t = vol || konst ? ({ ...base, vol: vol || base.vol, konst: konst || base.konst } as CType) : base;
        return spec;
    }

    private structType(union: boolean): CType {
        const name = this.tok.k === "id" ? this.ident() : "";
        const scope = this.scopes.at(-1)!;
        let tag = name ? (this.is("{") ? scope.tags.get(name) : this.findTag(name)) : undefined;
        if (!tag) {
            tag = { name: name || "(unnamed)", size: 0, union };
            if (name) scope.tags.set(name, tag);
        }
        if (this.is("{")) {
            if (tag.fields) this.fail(`${name} is already defined`);
            this.p++;
            const fields: Field[] = [];
            const members: Field[] = [];
            let off = 0;
            let size = 0;
            while (!this.accept("}")) {
                if (this.isStaticAssert()) {
                    this.staticAssert();
                    continue;
                }
                const spec = this.specifiers();
                do {
                    const add = (n: string, t: CType) => {
                        // char text[]; may end a struct: it takes no space of its own
                        const flexible = t.k === "arr" && t.n < 0 && !union && fields.length > 0 && this.is(";") && this.toks[this.p + 1].s === "}";
                        if (t.k === "func" || t.k === "void" || (t.k === "arr" && t.n < 0 && !flexible) || (t.k === "struct" && !t.tag.fields)) this.fail(`field ${n} has an incomplete type`);
                        if (fields.some((f) => f.name === n)) this.fail(`duplicate field ${n}`);
                        fields.push({ name: n, t, off: union ? 0 : off });
                        members.push(fields.at(-1)!);
                        off += sizeOf(t);
                        size = union ? Math.max(size, sizeOf(t)) : off;
                    };
                    if (this.is(";") && spec.t.k === "struct" && spec.t.tag.fields) {
                        // anonymous struct or union: its fields join this one
                        const at = union ? 0 : off;
                        for (const f of spec.t.tag.fields) fields.push({ ...f, off: at + f.off });
                        members.push({ name: "", t: spec.t, off: at });
                        off += sizeOf(spec.t);
                        size = union ? Math.max(size, sizeOf(spec.t)) : off;
                    } else {
                        const d = this.declarator(spec.t);
                        if (this.is(":")) this.fail("bit-fields are not supported");
                        add(d.name, d.t);
                    }
                } while (this.accept(","));
                this.expect(";");
            }
            tag.fields = fields;
            tag.members = members;
            tag.size = size;
        }
        return { k: "struct", tag };
    }

    private enumType(): CType {
        const tag = this.tok.k === "id" ? this.ident() : "";
        if (!this.is("{")) return this.scopes.findLast((s) => s.enums.has(tag))?.enums.get(tag) ?? INT;
        // One byte when every constant fits in it.
        let low = 0;
        let high = 0;
        this.p++;
        let v = 0;
        while (!this.accept("}")) {
            const at = this.tok;
            const name = this.ident();
            if (this.accept("=")) v = this.constant();
            this.declare({ name, asm: "", kind: "enum", t: INT, v: wrap(v, INT) }, at);
            low = Math.min(low, wrap(v, INT));
            high = Math.max(high, wrap(v, INT));
            v++;
            if (!this.is("}")) this.expect(",");
        }
        const t = low >= 0 && high <= 255 ? U8 : low >= -128 && high <= 127 ? I8 : INT;
        if (tag) this.scopes.at(-1)!.enums.set(tag, t);
        return t;
    }

    private declare(s: Sym, at: Tok): Sym {
        const scope = this.scopes.at(-1)!;
        if (scope.names.has(s.name) || this.hidesParam(s.name)) this.fail(`${s.name} is already declared`, at);
        scope.names.set(s.name, s);
        scope.syms.push(s);
        return s;
    }

    private attributes(a: Attrs = {}): Attrs {
        const place = () => {
            const n = this.ident().toLowerCase();
            if (!(n in placeMask)) this.fail(`${n} is not a register`);
            return n;
        };
        while (this.tok.k === "id" && attrWords.has(this.tok.s)) {
            const w = this.ident();
            if (w === "__naked") a.naked = true;
            else if (w === "__printf") a.printf = true;
            else if (w === "__format") a.format = true;
            else {
                this.expect("(");
                if (w === "__at") a.at = this.constant() & 0xffff;
                else if (w === "__align") a.align = this.constant();
                else if (w === "__reg") a.reg = place();
                else if (w === "__returns") a.returns = place();
                else {
                    a.clobbers = placeMask.psw & ~1; // flags are always lost
                    while (!this.is(")")) {
                        a.clobbers |= placeMask[place()];
                        if (!this.is(")")) this.expect(",");
                    }
                }
                this.expect(")");
            }
        }
        return a;
    }

    private declarator(base: CType, abstract = false): Decl {
        const at = this.tok;
        let name = "";
        const parse = (): ((t: CType) => CType) => {
            if (this.accept("*")) {
                let vol = false;
                while (this.is("const") || this.is("volatile") || this.is("restrict")) vol = this.toks[this.p++].s === "volatile" || vol;
                const inner = parse();
                return (t) => inner(vol ? { k: "ptr", to: t, vol } : ptr(t));
            }
            let inner = (t: CType) => t;
            if (this.is("(") && !(abstract && (this.is(")", 1) || this.startsType(1)))) {
                this.p++;
                inner = parse();
                this.expect(")");
            } else if (this.tok.k === "id" && !attrWords.has(this.tok.s)) name = this.ident();
            else if (!abstract) this.fail(`expected a name before "${this.tok.s}"`);
            const suffix = (): ((t: CType) => CType) => {
                if (this.accept("[")) {
                    // int a[static 3], char *argv[const]: only in parameters, and no news to us
                    while (this.is("static") || (this.tok.k === "id" && quals.has(this.tok.s))) this.p++;
                    const n = this.is("]") ? -1 : this.constant();
                    if (n === 0) this.fail("an array cannot be empty");
                    this.expect("]");
                    const rest = suffix();
                    return (t) => {
                        const of = rest(t);
                        if (of.k === "func" || of.k === "void") this.fail(`array of ${typeName(of)}`, at);
                        return { k: "arr", of, n, vol: of.vol, konst: of.konst };
                    };
                }
                if (this.accept("(")) {
                    const f = this.params();
                    const rest = suffix();
                    return (t) => {
                        const ret = rest(t);
                        if (ret.k === "arr" || ret.k === "func") this.fail(`a function cannot return ${typeName(ret)}`, at);
                        return { k: "func", ret, ...f };
                    };
                }
                return (t) => t;
            };
            const s = suffix();
            return (t) => inner(s(t));
        };
        let t = parse()(base);
        const attrs = this.attributes();
        if (t.k === "func" && isLong(t.ret) && attrs.returns) this.fail("a long is always returned in DE:HL");
        if (t.k === "func" && (attrs.at !== undefined || attrs.clobbers !== undefined || attrs.returns)) t = { ...t, at: attrs.at, clobbers: attrs.clobbers, returns: attrs.returns };
        return { name, t, at, attrs };
    }

    private params(): { params: Param[]; variadic?: boolean; old?: boolean } {
        const params: Param[] = [];
        if (this.accept(")")) return { params, old: true };
        if (this.is("void") && this.is(")", 1)) {
            this.p += 2;
            return { params };
        }
        // K&R definition: f(a, b) int a; char b; { ... }
        if (this.tok.k === "id" && !this.startsType()) {
            do params.push({ name: this.ident(), t: INT });
            while (this.accept(","));
            this.expect(")");
            while (this.startsType()) {
                const spec = this.specifiers();
                do {
                    const d = this.declarator(spec.t);
                    const q = params.find((x) => x.name === d.name) ?? this.fail(`${d.name} is not a parameter`, d.at);
                    q.t = this.decay(d.t);
                } while (this.accept(","));
                this.expect(";");
            }
            return { params };
        }
        let variadic = false;
        do {
            if (this.accept("...")) {
                variadic = true;
                break;
            }
            const spec = this.specifiers();
            const d = this.declarator(spec.t, true);
            const t = this.decay(d.t);
            if (t.k === "struct" && d.attrs.reg) this.fail("a struct does not fit in a register: it is passed by address", d.at);
            if (t.k === "void") this.fail("a parameter cannot be void", d.at);
            if (isLong(t) && d.attrs.reg) this.fail("a long does not fit in one register pair", d.at);
            params.push({ name: d.name || undefined, t, reg: d.attrs.reg });
        } while (this.accept(","));
        this.expect(")");
        return { params, variadic };
    }

    private decay(t: CType): CType {
        if (t.k === "arr") return ptr(t.of);
        if (t.k === "func") return ptr(t);
        return t;
    }

    private typeNameHere(): CType {
        const spec = this.specifiers();
        return this.declarator(spec.t, true).t;
    }

    private external() {
        if (this.accept(";")) return;
        if (this.tok.k === "asm") this.fail("asm outside a function: put it in a __naked function");
        if (this.isStaticAssert()) return this.staticAssert();
        const implicit = this.tok.k === "id" && !this.startsType();
        const spec = this.specifiers(implicit);
        if (this.accept(";")) return;
        for (;;) {
            const d = this.declarator(spec.t);
            if (d.t.k === "func" && !spec.typedef) {
                const s = this.declareFunction(d);
                if (this.is("{")) return this.functionBody(s, d);
            } else if (implicit) this.fail(`expected a type before "${d.name}"`, d.at);
            else if (spec.typedef) this.declare({ name: d.name, asm: "", kind: "typedef", t: d.t }, d.at);
            else this.globalVar(spec, d);
            if (this.accept(";")) return;
            this.expect(",");
        }
    }

    private declareFunction(d: Decl): Sym {
        const t = d.t as FuncType;
        const top = this.scopes[0];
        const old = top.names.get(d.name);
        if (old) {
            if (old.kind !== "func") this.fail(`${d.name} is already declared`, d.at);
            const o = old.t as FuncType;
            if (!o.old && !t.old && (o.params.length !== t.params.length || o.params.some((p, n) => sizeOf(p.t) !== sizeOf(t.params[n].t)))) this.fail(`${d.name} was declared with other parameters`, d.at);
            if (!compatible(o, t)) this.fail(`${d.name} was declared with another type`, d.at);
            // Keep register assignments and attributes from the prototype.
            old.t = {
                ...t,
                at: t.at ?? o.at,
                clobbers: t.clobbers ?? o.clobbers,
                returns: t.returns ?? o.returns,
                params: t.params.map((p, n) => ({ ...p, reg: p.reg ?? o.params[n]?.reg })),
            };
            old.naked ||= d.attrs.naked;
            old.format ||= d.attrs.format;
            old.at = (old.t as FuncType).at;
            return old;
        }
        const s: Sym = { name: d.name, asm: this.asmName("_" + d.name), kind: "func", t, at: t.at, naked: d.attrs.naked, printf: d.attrs.printf, format: d.attrs.format };
        top.names.set(d.name, s);
        this.globals.push(s);
        return s;
    }

    private functionBody(s: Sym, d: Decl) {
        if (s.def) this.fail(`${s.name} is already defined`, d.at);
        if (s.at !== undefined) this.fail(`${s.name} has a fixed address and cannot have a body`, d.at);
        const t = s.t as FuncType;
        if (t.old) t.old = false;
        this.push();
        const def: FuncDef = { sym: s, params: [], locals: [], body: { k: "block", list: [] }, file: d.at.file, line: d.at.line };
        s.def = def;
        s.defined = true;
        this.fn = def;
        this.gotos = [];
        this.userLabels = new Set();
        for (const p of t.params) {
            if (!p.name) this.fail("a parameter needs a name", d.at);
            const q = this.local(p.name, p.t, d.at);
            q.param = true;
            def.params.push(q);
        }
        this.expect("{");
        def.body = this.block();
        for (const g of this.gotos) if (!this.userLabels.has(g.name)) this.fail(`label ${g.name} is not defined`, g.at);
        this.pop();
        const end = ++this.clock;
        for (const q of def.params) q.scope = [0, end];
        this.fn = undefined;
    }

    private local(name: string, t: CType, at: Tok): Sym {
        const s: Sym = { name, asm: this.asmName(`_${this.fn!.sym.name}__${name}`), kind: "var", t, local: true, scope: [++this.clock, Infinity] };
        this.fn!.locals.push(s);
        return this.declare(s, at);
    }

    // extern inside a function: the variable may be defined later in the file.
    private externVar(d: Decl) {
        const scope = this.scopes.at(-1)!;
        let s = this.scopes[0].names.get(d.name) ?? this.externs.get(d.name);
        if (!s) {
            s = { name: d.name, asm: this.asmName("_" + d.name), kind: "var", t: d.t };
            this.externs.set(d.name, s);
            this.globals.push(s);
        } else if (s.kind !== "var" || !compatible(s.t, d.t)) this.fail(`${d.name} was declared with another type`, d.at);
        if (this.hidesParam(d.name) || (scope.names.has(d.name) && scope.names.get(d.name) !== s)) this.fail(`${d.name} is already declared`, d.at);
        scope.names.set(d.name, s);
    }

    // The body of a function and its parameters are one scope in C.
    private hidesParam(name: string): boolean {
        return this.scopes.length === 3 && !!this.scopes[1].names.get(name)?.param;
    }

    private globalVar(spec: Spec, d: Decl, local = false): Sym {
        const scope = this.scopes.at(-1)!;
        let s = scope.names.get(d.name);
        if (local && this.hidesParam(d.name)) this.fail(`${d.name} is already declared`, d.at);
        if (!s && !local && this.externs.has(d.name)) {
            s = this.externs.get(d.name)!;
            s.at = d.attrs.at;
            s.align = d.attrs.align;
            scope.names.set(d.name, s);
        }
        if (s) {
            if (s.kind !== "var" || local) this.fail(`${d.name} is already declared`, d.at);
            if (!compatible(s.t, d.t)) this.fail(`${d.name} was declared with another type`, d.at);
            if (sizeOf(s.t) !== sizeOf(d.t) && s.t.k === "arr" && s.t.n < 0) s.t = d.t;
        } else {
            const name = local ? `_${this.fn!.sym.name}__${d.name}` : "_" + d.name;
            s = { name: d.name, asm: this.asmName(name), kind: "var", t: d.t, at: d.attrs.at, align: d.attrs.align };
            scope.names.set(d.name, s);
            this.globals.push(s);
        }
        if (d.t.k === "void" || (d.t.k === "struct" && !d.t.tag.fields)) this.fail(`${d.name} has an incomplete type`, d.at);
        if (s.align && (s.align & (s.align - 1)) !== 0) this.fail("__align takes a power of two", d.at);
        if (this.accept("=")) {
            if (s.at !== undefined) this.fail(`${d.name} has a fixed address and cannot be initialized`, d.at);
            if (s.init) this.fail(`${d.name} is already initialized`, d.at);
            const { n, items } = this.initializer(s.t);
            const init = items.flatMap((i) => this.dataItem(i.off, i.t, i.e, i.at));
            if (s.t.k === "arr" && s.t.n < 0) s.t = { ...s.t, n };
            s.init = init;
            s.defined = true;
        } else if (!spec.extern) s.defined = true;
        if (s.defined && s.t.k === "arr" && s.t.n < 0) this.fail(`the size of ${d.name} is not known`, d.at);
        return s;
    }

    private dataItem(off: number, t: CType, e: Expr, at: Tok): DataItem[] {
        const x = conv(e, t);
        const size = sizeOf(t) as 1 | 2;
        if (x.k === "num" && isLong(t)) return [{ off, size: 2, n: x.v & 0xffff }, { off: off + 2, size: 2, n: (x.v >>> 16) & 0xffff }];
        if (x.k === "num") return [{ off, size, n: x.v }];
        let a: Expr = x;
        while (a.k === "cast") a = a.e;
        if (a.k === "num") return [{ off, size, n: a.v }]; // a _Bool
        if (a.k === "addr" && size === 2) {
            if (a.s.local) this.fail("the address of a local variable is not a constant", at);
            if (a.s.kind === "func") a.s.addressTaken = true;
            return [a.s.at !== undefined ? { off, size, n: a.s.at + a.off } : { off, size, n: a.off, sym: a.s }];
        }
        return this.fail("the initializer is not a constant", at);
    }

    // The scalars and whole structs that an initializer sets, and the number of
    // elements of an array.
    private initializer(t: CType): { n: number; items: InitItem[] } {
        let items: InitItem[] = [];
        const sink = (off: number, t: CType, e: Expr, at: Tok) => items.push({ off, t, e, at });
        // A designator may go back to what is set already: the last value counts.
        let designators = false;
        const clear = (off: number, size: number) => {
            if (designators) items = items.filter((i) => i.off + sizeOf(i.t) <= off || i.off >= off + size);
        };
        // The member of the union at this offset and depth that is set now.
        const active = new Map<string, number>();
        // An expression read ahead for a struct member without braces: a whole
        // struct, or else the first scalar of the member.
        let pending: { e: Expr; at: Tok } | undefined;
        const item = (t: CType, off: number): number => {
            const at = pending?.at ?? this.tok;
            if (t.k === "struct" && this.depthOfInit > 0 && !this.is("{") && this.tok.k !== "str") {
                pending ??= { e: this.assignment(), at };
                const e = pending.e;
                if (e.t.k === "struct" && e.t.tag === t.tag) {
                    pending = undefined;
                    clear(off, sizeOf(t));
                    sink(off, t, e, at);
                    return 1;
                }
            }
            if (t.k === "arr" && !pending) {
                const wrapped = this.is("{") && this.toks[this.p + 1].k === "str" && t.of.k === "int" && t.of.size === 1;
                if (wrapped) this.p++;
                if (this.tok.k === "str" && t.of.k === "int" && t.of.size === 1) {
                    const data = this.stringBytes();
                    if (wrapped) {
                        this.accept(",");
                        this.expect("}");
                    }
                    const n = t.n < 0 ? data.length + 1 : t.n;
                    if (data.length > n) this.fail("the string is longer than the array", at);
                    clear(off, n);
                    for (let k = 0; k < Math.min(n, data.length + 1); k++) sink(off + k, t.of, num(data[k] ?? 0, U8), at);
                    return n;
                }
            }
            if (t.k === "arr" || t.k === "struct") {
                const braced = !pending && this.accept("{");
                if (!braced && off === 0 && this.depthOfInit === 0) this.fail("expected { in the initializer");
                if (braced && !(t.k === "arr" && t.n < 0)) clear(off, sizeOf(t));
                this.depthOfInit++;
                const n = list(t, off, braced);
                this.depthOfInit--;
                return n;
            }
            const braced = !pending && this.accept("{");
            const e = this.value(pending?.e ?? this.assignment());
            pending = undefined;
            if (braced) {
                this.accept(",");
                this.expect("}");
            }
            this.checkAssign(t, e, at);
            clear(off, sizeOf(t));
            sink(off, t, e, at);
            return 1;
        };
        // The members of t. Without braces it takes as many values as it needs;
        // named: it starts with a designator, the rest of one like .a[1].b
        const list = (t: CType, off: number, braced: boolean, named = false): number => {
            const fields = t.k === "struct" ? t.tag.members! : undefined;
            const union = t.k === "struct" && t.tag.union;
            const count = fields ? (union ? 1 : fields.length) : (t as { n: number }).n;
            let n = 0;
            let max = 0;
            while (pending || !this.is("}")) {
                let deeper = false; // the designator goes on inside the member
                if (pending) {
                    // the first member takes it
                } else if ((braced || named) && this.is("[") && !fields) {
                    this.p++;
                    n = this.constant();
                    if (n < 0 || (count >= 0 && n >= count)) this.fail(`the array has no element ${n}`);
                    this.expect("]");
                    deeper = designator();
                } else if ((braced || named) && this.is(".") && fields) {
                    const name = this.toks[this.p + 1].s;
                    n = fields.findIndex((f) => f.name === name || (!f.name && f.t.k === "struct" && f.t.tag.fields!.some((g) => g.name === name)));
                    if (n < 0) this.fail(`no field ${name}`);
                    designators = true;
                    if (fields[n].name) {
                        this.p += 2;
                        deeper = designator();
                    } else deeper = true; // it names a member of the anonymous one
                } else if (count >= 0 && n >= count) {
                    if (!braced) return max;
                    this.fail("too many initializers");
                }
                named = false;
                const of = fields ? fields[n].t : (t as { of: CType }).of;
                const at = off + (fields ? fields[n].off : n * sizeOf(of));
                if (fields && of.k === "arr" && of.n < 0) this.fail(`${fields[n].name} has no size of its own and cannot be initialized`);
                if (union) {
                    const key = `${off} ${this.depthOfInit}`;
                    if ((active.get(key) ?? n) !== n) clear(off, sizeOf(t));
                    active.set(key, n);
                }
                if (deeper) {
                    if (of.k !== "arr" && of.k !== "struct") this.fail(`${typeName(of)} has no members`);
                    this.depthOfInit++;
                    list(of, at, false, true);
                    this.depthOfInit--;
                } else item(of, at);
                n++;
                max = Math.max(max, n);
                if (!braced && count >= 0 && n >= count) return max;
                // a designator belongs to the braces around
                if (!braced && !pending && this.is(",") && (this.is(".", 1) || this.is("[", 1))) return max;
                if (!pending && !this.is("}")) this.expect(",");
            }
            if (braced) this.expect("}");
            return max;
        };
        // After a member's name or index: true if it is followed by another one.
        const designator = (): boolean => {
            designators = true;
            if (this.is(".") || this.is("[")) return true;
            this.expect("=");
            return false;
        };
        const depth = this.depthOfInit; // a compound literal may start one inside another
        this.depthOfInit = 0;
        const n = item(t, 0);
        this.depthOfInit = depth;
        return { n, items };
    }
    private depthOfInit = 0;

    private stringBytes(): number[] {
        const data: number[] = [];
        while (this.tok.k === "str") data.push(...this.toks[this.p++].data!);
        return data;
    }
    private stringSym(data: number[]): Sym {
        const key = data.join();
        let s = this.strings.get(key);
        if (!s) {
            s = {
                name: "", asm: this.asmName(`str_${this.strings.size + 1}`), kind: "var", t: { k: "arr", of: U8, n: data.length + 1 }, defined: true,
                init: [...data, 0].map((n, off) => ({ off, size: 1, n })),
            };
            this.strings.set(key, s);
            this.globals.push(s);
        }
        return s;
    }

    private localDecl(out: Stmt[]) {
        const spec = this.specifiers();
        if (this.accept(";")) return;
        do {
            const d = this.declarator(spec.t);
            if (spec.typedef) {
                this.declare({ name: d.name, asm: "", kind: "typedef", t: d.t }, d.at);
                continue;
            }
            if (d.t.k === "func") {
                this.scopes.at(-1)!.names.set(d.name, this.declareFunction(d));
                continue;
            }
            if (spec.static || spec.extern || d.attrs.at !== undefined) {
                if (spec.extern && d.attrs.at === undefined) this.externVar(d);
                else this.globalVar(spec, d, true);
                continue;
            }
            if (d.t.k === "void" || (d.t.k === "struct" && !d.t.tag.fields)) this.fail(`${d.name} has an incomplete type`, d.at);
            const s = this.local(d.name, d.t, d.at);
            if (!this.accept("=")) {
                if (s.t.k === "arr" && s.t.n < 0) this.fail(`the size of ${d.name} is not known`, d.at);
                continue;
            }
            out.push(...this.initialize(s).map((e): Stmt => ({ k: "expr", e })));
        } while (this.accept(","));
        this.expect(";");
    }

    // The code that gives the local s the value of the initializer that follows.
    private initialize(s: Sym): Expr[] {
        if (isScalar(s.t)) {
            const braced = this.accept("{");
            const at = this.tok;
            const e = this.value(this.assignment());
            if (braced) {
                this.accept(",");
                this.expect("}");
            }
            this.checkAssign(s.t, e, at);
            return [{ k: "assign", t: s.t, l: this.lvalueOf(s), r: conv(e, s.t) }];
        }
        if (s.t.k === "struct" && !this.is("{")) {
            const at = this.tok;
            return [this.assignTo(this.lvalueOf(s), this.assignment(), at)];
        }
        // An aggregate: copy a constant image, then fill in the rest.
        const out: Expr[] = [];
        const image: DataItem[] = [];
        const rest: Expr[] = [];
        const filled = new Set<number>();
        const { n, items } = this.initializer(s.t);
        for (const { off, t, e, at } of items) {
            if (t.k === "struct") {
                rest.push(this.assignTo({ k: "sym", s, off, t }, e, at));
                for (let k = 0; k < sizeOf(t); k++) filled.add(off + k);
                continue;
            }
            const x = conv(e, t);
            if (x.k === "num" || (x.k === "addr" && !x.s.local)) image.push(...this.dataItem(off, t, x, at));
            else {
                rest.push({ k: "assign", t, l: { k: "sym", s, off, t }, r: x });
                for (let k = 0; k < sizeOf(t); k++) filled.add(off + k);
            }
        }
        if (s.t.k === "arr" && s.t.n < 0) s.t = { ...s.t, n };
        const size = sizeOf(s.t);
        if (image.length === 0 && filled.size >= size) {
            // everything is assigned below
        } else if (size <= 2) for (let off = 0; off < size; off++) {
            const b = image.find((i) => i.off === off && i.size === 1);
            if (b) out.push({ k: "assign", t: U8, l: { k: "sym", s, off, t: U8 }, r: num(b.n, U8) });
            else if (!image.some((i) => i.off === off) && !filled.has(off) && !image.some((i) => i.off === off - 1 && i.size === 2)) out.push({ k: "assign", t: U8, l: { k: "sym", s, off, t: U8 }, r: num(0, U8) });
            else image.filter((i) => i.off === off).forEach((i) => out.push({ k: "assign", t: UINT, l: { k: "sym", s, off, t: UINT }, r: i.sym ? { k: "addr", s: i.sym, off: i.n, t: UINT } : num(i.n, UINT) }));
        } else {
            const from: Sym = { name: "", asm: this.asmName(s.asm + "_init"), kind: "var", t: s.t, defined: true, init: image };
            this.globals.push(from);
            out.push({ k: "copy", t: VOID, l: { k: "addr", s, off: 0, t: UINT }, r: { k: "addr", s: from, off: 0, t: UINT }, n: size });
        }
        return [...out, ...rest];
    }

    // ------------------------------------------------------------ statements

    private block(): Stmt {
        const list: Stmt[] = [];
        this.push();
        while (!this.accept("}")) {
            if (this.tok.k === "eof") this.fail("missing }");
            this.item(list);
        }
        this.pop();
        return { k: "block", list };
    }
    private item(list: Stmt[]) {
        if (this.isStaticAssert()) this.staticAssert();
        else if (this.startsType() && !this.is(":", 1)) this.localDecl(list);
        else list.push(this.statement());
    }
    private newLabel(): string {
        return "case_" + ++this.unique;
    }
    private loopBody(): Stmt {
        this.loops++;
        const b = this.statement();
        this.loops--;
        return b;
    }

    private statement(): Stmt {
        const t = this.tok;
        if (t.k === "asm") {
            this.p++;
            return this.asmStatement(t.s, t);
        }
        if (this.accept("{")) return this.block();
        if (this.accept(";")) return { k: "block", list: [] };
        if (t.k === "id") {
            if (this.is(":", 1) && t.s !== "default" && t.s !== "case") {
                this.p += 2;
                if (this.userLabels.has(t.s)) this.fail(`label ${t.s} is already defined`, t);
                this.userLabels.add(t.s);
                const list: Stmt[] = [{ k: "label", name: "u_" + t.s }];
                if (!this.is("}")) this.item(list);
                return { k: "block", list };
            }
            switch (t.s) {
                case "if": {
                    this.p++;
                    const c = this.condition();
                    const a = this.statement();
                    const b = this.accept("else") ? this.statement() : undefined;
                    return { k: "if", c, a, b };
                }
                case "while": {
                    this.p++;
                    const c = this.condition();
                    return { k: "while", c, body: this.loopBody() };
                }
                case "do": {
                    this.p++;
                    const body = this.loopBody();
                    this.expect("while");
                    const c = this.condition();
                    this.expect(";");
                    return { k: "do", c, body };
                }
                case "for": {
                    this.p++;
                    this.expect("(");
                    this.push();
                    const from = ++this.clock;
                    let init: Stmt | undefined;
                    if (this.startsType()) {
                        const list: Stmt[] = [];
                        this.localDecl(list);
                        init = { k: "block", list };
                    } else if (!this.accept(";")) {
                        init = { k: "expr", e: this.expression() };
                        this.expect(";");
                    }
                    const c = this.is(";") ? undefined : this.truth(this.expression());
                    this.expect(";");
                    const step = this.is(")") ? undefined : this.expression();
                    this.expect(")");
                    const body = this.loopBody();
                    this.pop();
                    return { k: "for", init, c, step, body, scope: [from, this.clock] };
                }
                case "switch": {
                    this.p++;
                    this.expect("(");
                    const e = this.promote(this.expression());
                    this.expect(")");
                    const s: Stmt = { k: "switch", e, body: { k: "block", list: [] }, cases: [] };
                    this.switches.push(s);
                    s.body = this.statement();
                    this.switches.pop();
                    return s;
                }
                case "case":
                case "default": {
                    const s = this.switches.at(-1) ?? this.fail(`${t.s} outside switch`);
                    this.p++;
                    const list: Stmt[] = [];
                    const label = this.newLabel();
                    if (t.s === "case") {
                        const v = wrap(this.constant(), s.e.t);
                        if (s.cases.some((c) => c.v === v)) this.fail(`case ${v} is repeated`, t);
                        s.cases.push({ v, label });
                    } else {
                        if (s.def) this.fail("default is repeated", t);
                        s.def = label;
                    }
                    this.expect(":");
                    list.push({ k: "case", label });
                    if (!this.is("}")) this.item(list);
                    return { k: "block", list };
                }
                case "break":
                case "continue":
                    this.p++;
                    this.expect(";");
                    if (!this.loops && !(t.s === "break" && this.switches.length)) this.fail(`${t.s} outside a loop`, t);
                    return { k: t.s };
                case "goto": {
                    this.p++;
                    this.gotos.push({ name: this.tok.s, at: this.tok });
                    const name = this.ident();
                    this.expect(";");
                    return { k: "goto", name: "u_" + name };
                }
                case "return": {
                    this.p++;
                    if (this.accept(";")) return { k: "return" };
                    const e = this.value(this.expression());
                    this.expect(";");
                    const ret = (this.fn!.sym.t as FuncType).ret;
                    if (ret.k === "void") {
                        if (e.t.k === "void") return { k: "block", list: [{ k: "expr", e }, { k: "return" }] };
                        this.fail(`${this.fn!.sym.name} returns no value`, t);
                    }
                    this.checkAssign(ret, e, t);
                    return { k: "return", e: this.convert(e, ret) };
                }
                case "asm":
                case "__asm": {
                    this.p++;
                    this.expect("(");
                    let text = "";
                    while (this.tok.k === "str") text += String.fromCharCode(...this.toks[this.p++].data!);
                    this.expect(")");
                    this.expect(";");
                    return this.asmStatement(text, t);
                }
            }
        }
        const e = this.expression();
        this.expect(";");
        return { k: "expr", e };
    }

    // {expr} inside asm stands for the address of an object or a constant.
    private asmStatement(text: string, at: Tok): Stmt {
        if (!this.fn) this.fail("asm outside a function", at);
        const args: Expr[] = [];
        text = text
            .split("\n")
            .map((l) => l.replace(/\/\/.*$/, "").replace(/("[^"]*"|'[^']*')|;.*$/g, (_, q) => q ?? ""))
            .join("\n")
            .replace(/\{([^{}]*)\}/g, (_, src: string) => {
                const toks = this.expandMacros(tokenize(src, at.file).map((x) => ({ ...x, line: at.line })));
                const saved: [Tok[], number] = [this.toks, this.p];
                this.toks = [...toks, { k: "eof", s: "}", file: at.file, line: at.line }];
                this.p = 0;
                let e = this.expression();
                if (this.tok.k !== "eof") this.fail(`bad operand {${src}} in asm`, at);
                [this.toks, this.p] = saved;
                if (e.k === "sym") e = { k: "addr", s: e.s, off: e.off, t: UINT };
                if (e.k !== "num" && e.k !== "addr") this.fail(`{${src}} is not a variable or a constant`, at);
                args.push(e);
                return `\u0001${args.length - 1}\u0002`;
            });
        return { k: "asm", text, args, file: at.file, line: at.line };
    }

    private condition(): Expr {
        this.expect("(");
        const e = this.truth(this.expression());
        this.expect(")");
        return e;
    }

    // ------------------------------------------------------------ expressions

    private constant(): number {
        const at = this.tok;
        const e = this.ternary();
        if (e.k !== "num") return this.fail("a constant is needed here", at);
        return e.v;
    }

    private expression(): Expr {
        let e = this.assignment();
        while (this.accept(",")) {
            const r = this.assignment();
            e = { k: "comma", l: e, r, t: r.t };
        }
        return e;
    }

    // Arrays and functions become pointers.
    private value(e: Expr): Expr {
        if (e.t.k === "arr") {
            const t = ptr(e.t.of);
            if (e.k === "comma") return { ...e, r: this.value(e.r), t };
            return e.k === "sym" ? { k: "addr", s: e.s, off: e.off, t } : { ...(e as Extract<Expr, { k: "deref" }>).p, t };
        }
        return e;
    }
    // conv, which leaves structs alone: struct.ts passes them by address.
    private convert(e: Expr, t: CType): Expr {
        return t.k === "struct" ? e : conv(e, t);
    }
    // A struct that is not an lvalue, such as a function result, goes to a
    // temporary so that its fields can be read: f().x is (t = f(), t).x.
    private temporary(e: Expr, at: Tok): Expr {
        const fn = this.fn ?? this.fail("this struct has no address", at);
        const s: Sym = { name: "", asm: this.asmName(`_${fn.sym.name}__s`), kind: "var", t: e.t, local: true, scope: [0, Infinity] };
        fn.locals.push(s);
        const v = this.lvalueOf(s);
        return { k: "comma", l: { k: "assign", t: e.t, l: v, r: e }, r: { ...v }, t: e.t };
    }
    private lvalueOf(s: Sym): Expr {
        return { k: "sym", s, off: 0, t: s.t };
    }
    private truth(e: Expr): Expr {
        e = this.value(e);
        if (!isScalar(e.t)) this.fail(`${typeName(e.t)} cannot be used as a condition`);
        return e;
    }
    private promote(e: Expr): Expr {
        e = this.value(e);
        if (e.t.k !== "int") this.fail(`an integer is needed here, not ${typeName(e.t)}`);
        return e.t.size === 1 ? conv(e, INT) : e;
    }
    // How far to shift.
    private count(e: Expr): Expr {
        e = this.promote(e);
        return isLong(e.t) ? conv(e, UINT) : e;
    }
    private common(l: Expr, r: Expr): [Expr, Expr, CType] {
        l = this.promote(l);
        r = this.promote(r);
        const long = isLong(l.t) || isLong(r.t);
        // an unsigned int fits in a long, an unsigned long does not
        const t = long ? ([l, r].some((x) => isLong(x.t) && !isSigned(x.t)) ? ULONG : LONG) : isSigned(l.t) && isSigned(r.t) ? INT : UINT;
        return [conv(l, t), conv(r, t), t];
    }
    private isLvalue(e: Expr): boolean {
        return e.k === "sym" || e.k === "deref" || e.k === "reg" || (e.k === "comma" && e.r.k === "sym" && this.literals.has(e.r.s));
    }
    // f applied to the object of a compound literal, after its initialization.
    private through(l: Expr, f: (l: Expr) => Expr): Expr {
        if (l.k !== "comma") return f(l);
        const r = this.through(l.r, f);
        return { ...l, r, t: r.t };
    }
    private checkAssign(t: CType, e: Expr, at: Tok) {
        const from = this.value(e).t;
        if (from.k === "void") this.fail("this expression has no value", at);
        if (t.k === "struct" || from.k === "struct") {
            if (t.k !== "struct" || from.k !== "struct" || t.tag !== from.tag) this.fail(`${typeName(from)} cannot be converted to ${typeName(t)}`, at);
        }
        if (t.k === "ptr" && from.k === "int" && e.k !== "num") this.warn(`${typeName(from)} used as ${typeName(t)} without a cast`, at);
        if (t.k === "int" && from.k === "ptr") this.warn(`${typeName(from)} used as ${typeName(t)} without a cast`, at);
        if (t.k === "ptr" && from.k === "ptr" && t.to.k !== "void" && from.to.k !== "void" && t.to.k !== "func" && typeName(t.to).replace("signed ", "") !== typeName(from.to).replace("signed ", "")) this.warn(`${typeName(from)} used as ${typeName(t)} without a cast`, at);
    }
    private assignTo(l: Expr, r: Expr, at: Tok): Expr {
        if (l.k === "comma" && this.isLvalue(l)) return this.through(l, (x) => this.assignTo(x, r, at));
        if (!this.isLvalue(l) || l.t.k === "arr" || l.t.k === "func") this.fail("this cannot be assigned to", at);
        if (l.t.konst && l.k !== "reg") this.fail("assignment to a const object", at);
        r = this.value(r);
        this.checkAssign(l.t, r, at);
        if (l.t.k === "struct") return { k: "assign", t: l.t, l, r };
        if (l.k === "reg") this.noteReg(l.r, true, at);
        return { k: "assign", t: l.t, l, r: conv(r, l.t) };
    }
    private noteReg(r: string, write: boolean, at: Tok) {
        if (!this.fn) this.fail("register variables work only inside functions", at);
        if (write && (r === "SP" || r === "CY" || r === "ZF")) this.fail(`${r} cannot be assigned to`, at);
        if (placeMask[r.toLowerCase()] & BC) this.fn.usesBC = true;
    }

    private assignment(): Expr {
        const l = this.ternary();
        const at = this.tok;
        if (at.k !== "op" || !assignOps.has(at.s)) return l;
        this.p++;
        const r = this.assignment();
        if (at.s === "=") return this.assignTo(l, r, at);
        const op = at.s.slice(0, -1) as BinOp;
        if (l.k === "comma" && this.isLvalue(l)) return this.through(l, (x) => this.compoundAssign(op, x, r, at));
        return this.compoundAssign(op, l, r, at);
    }
    private compoundAssign(op: BinOp, l: Expr, r: Expr, at: Tok): Expr {
        if (!this.isLvalue(l) || !isScalar(l.t)) this.fail("this cannot be assigned to", at);
        if (l.t.konst && l.k !== "reg") this.fail("assignment to a const object", at);
        if (l.k === "reg") return this.assignTo(l, this.binaryOp(op, l, r, at), at);
        if (l.t.k === "ptr") {
            if (op !== "+" && op !== "-") this.fail(`bad operand of ${at.s}`, at);
            const scaled = binary("*", conv(this.promote(r), INT), num(sizeOf(l.t.to)), INT);
            if (scaled.k === "num") return { k: "inc", l, d: op === "+" ? scaled.v : -scaled.v, post: false, t: l.t };
            return { k: "rmw", op, l, r: scaled, ct: UINT, t: l.t };
        }
        const shift = op === "<<" || op === ">>";
        const [, b, ct] = shift ? [l, this.count(r), this.promote(l).t] : this.common(l, r);
        if ((op === "+" || op === "-") && b.k === "num" && !(l.t.k === "int" && l.t.bool)) return { k: "inc", l, d: op === "+" ? b.v : -b.v, post: false, t: l.t };
        return { k: "rmw", op, l, r: b, ct, t: l.t };
    }

    private ternary(): Expr {
        const c = this.binaryExpr(1);
        if (!this.is("?")) return c;
        const at = this.tok;
        this.p++;
        let a = this.value(this.expression());
        this.expect(":");
        let b = this.value(this.ternary());
        const cond = this.truth(c);
        let t: CType;
        if (a.t.k === "int" && b.t.k === "int") [a, b, t] = this.common(a, b);
        else if (a.t.k === "ptr") (t = a.t), (b = conv(b, t));
        else if (b.t.k === "ptr") (t = b.t), (a = conv(a, t));
        else if (a.t.k === "void" && b.t.k === "void") t = VOID;
        else if (a.t.k === "struct" && b.t.k === "struct" && a.t.tag === b.t.tag) t = a.t;
        else this.fail("the branches of ?: have different types", at);
        if (cond.k === "num") return cond.v ? a : b;
        return { k: "sel", c: cond, a, b, t };
    }

    private binaryExpr(min: number): Expr {
        let l = this.unary();
        for (;;) {
            const at = this.tok;
            const q = at.k === "op" ? binPrec[at.s] : undefined;
            if (!q || q < min) return l;
            this.p++;
            const r = this.binaryExpr(q + 1);
            l = this.binaryOp(at.s, l, r, at);
        }
    }

    private binaryOp(op: string, l: Expr, r: Expr, at: Tok): Expr {
        if (op === "&&" || op === "||") {
            l = this.truth(l);
            r = this.truth(r);
            if (l.k === "num") {
                if (op === "&&" ? !l.v : l.v) return num(op === "&&" ? 0 : 1);
                return cmp("!=", r, num(0, r.t.k === "ptr" ? UINT : r.t));
            }
            return { k: op === "&&" ? "land" : "lor", l, r, t: INT };
        }
        l = this.value(l);
        r = this.value(r);
        const compare = ["==", "!=", "<", "<=", ">", ">="].includes(op);
        if (l.t.k === "ptr" || r.t.k === "ptr") {
            if (compare) {
                if (!isScalar(l.t) || !isScalar(r.t)) this.fail(`bad operands of ${op}`, at);
                return cmp(op as CmpOp, conv(l, UINT), conv(r, UINT));
            }
            if (op === "-" && l.t.k === "ptr" && r.t.k === "ptr") {
                if (l.k === "addr" && r.k === "addr" && l.s === r.s) return num((l.off - r.off) / sizeOf(l.t.to));
                const d = binary("-", conv(l, UINT), conv(r, UINT), INT);
                return binary("/", d, num(sizeOf(l.t.to)), INT);
            }
            if (op === "+" && r.t.k === "ptr") [l, r] = [r, l];
            if ((op === "+" || op === "-") && l.t.k === "ptr" && r.t.k === "int") {
                if (l.t.to.k === "struct" && !l.t.to.tag.fields) this.fail(`${typeName(l.t.to)} is incomplete`, at);
                const i = binary("*", conv(this.promote(r), INT), num(sizeOf(l.t.to)), INT);
                return binary(op, l, i, l.t);
            }
            this.fail(`bad operands of ${op}: ${typeName(l.t)} and ${typeName(r.t)}`, at);
        }
        if (l.t.k !== "int" || r.t.k !== "int") this.fail(`bad operands of ${op}: ${typeName(l.t)} and ${typeName(r.t)}`, at);
        if (op === "<<" || op === ">>") {
            l = this.promote(l);
            return binary(op, l, this.count(r), l.t);
        }
        const [a, b, t] = this.common(l, r);
        if ((op === "/" || op === "%") && b.k === "num" && b.v === 0) this.fail("division by zero", at);
        return compare ? cmp(op as CmpOp, a, b) : binary(op as BinOp, a, b, t);
    }

    private address(e: Expr, at: Tok): Expr {
        if (e.k === "comma" && this.isLvalue(e)) return this.through(e, (x) => this.address(x, at));
        if (e.k === "deref") return { ...e.p, t: ptr(e.t) };
        if (e.k === "sym") return { k: "addr", s: e.s, off: e.off, t: ptr(e.t) };
        if (e.k === "addr" && e.s.kind === "func") return e;
        return this.fail("this has no address", at);
    }
    private indirect(e: Expr, at: Tok): Expr {
        e = this.value(e);
        if (e.t.k !== "ptr") return this.fail(`${typeName(e.t)} is not a pointer`, at);
        const to = e.t.to;
        if (to.k === "func") return e;
        if (to.k === "void") this.fail("void* cannot be dereferenced", at);
        if (e.k === "addr" && e.s.kind === "var") return { k: "sym", s: e.s, off: e.off, t: to };
        return { k: "deref", p: e, t: to };
    }

    private unary(): Expr {
        const at = this.tok;
        if (at.k === "op") {
            switch (at.s) {
                case "+": this.p++; return this.promote(this.unary());
                case "-": {
                    this.p++;
                    const e = this.promote(this.unary());
                    return e.k === "num" ? num(-e.v, e.t) : { k: "neg", e, t: e.t };
                }
                case "~": {
                    this.p++;
                    const e = this.promote(this.unary());
                    return e.k === "num" ? num(~e.v, e.t) : { k: "not", e, t: e.t };
                }
                case "!": this.p++; return lnot(this.truth(this.unary()));
                case "&": this.p++; return this.address(this.unary(), at);
                case "*": this.p++; return this.indirect(this.unary(), at);
                case "++":
                case "--": this.p++; return this.increment(this.unary(), at.s === "++" ? 1 : -1, false, at);
                case "(":
                    if (this.startsType(1)) {
                        this.p++;
                        const t = this.typeNameHere();
                        this.expect(")");
                        if (this.is("{")) return this.postfix(this.compoundLiteral(t, at));
                        const e = this.value(this.unary());
                        if (t.k === "void") return { k: "cast", t, e };
                        if (!isScalar(t) || !isScalar(e.t)) this.fail(`${typeName(e.t)} cannot be converted to ${typeName(t)}`, at);
                        return conv(e, t);
                    }
            }
        }
        if (at.k === "id" && at.s === "sizeof") {
            this.p++;
            let t: CType;
            if (this.is("(") && this.startsType(1)) {
                this.p++;
                t = this.typeNameHere();
                this.expect(")");
            } else t = this.unary().t;
            if (t.k === "void" || t.k === "func" || (t.k === "arr" && t.n < 0) || (t.k === "struct" && !t.tag.fields)) this.fail(`the size of ${typeName(t)} is not known`, at);
            return num(sizeOf(t), UINT);
        }
        // nothing needs an even address here
        if (at.k === "id" && at.s === "_Alignof" && this.is("(", 1) && this.startsType(2)) {
            this.p += 2;
            this.typeNameHere();
            this.expect(")");
            return num(1, UINT);
        }
        return this.postfix();
    }

    private increment(l: Expr, sign: number, post: boolean, at: Tok): Expr {
        if (l.k === "comma" && this.isLvalue(l)) return this.through(l, (x) => this.increment(x, sign, post, at));
        if (!this.isLvalue(l) || !isScalar(l.t)) this.fail("this cannot be incremented", at);
        if (l.t.konst && l.k !== "reg") this.fail("assignment to a const object", at);
        const d = sign * (l.t.k === "ptr" ? sizeOf(l.t.to) : 1);
        if (l.k === "reg") {
            if (post) this.warn(`${l.r}++ gives the new value`, at);
            return this.assignTo(l, binary("+", conv(l, sizeOf(l.t) === 1 ? INT : UINT), num(d), UINT), at);
        }
        return { k: "inc", l, d, post, t: l.t };
    }

    // (type){ initializers }: an unnamed object, static outside functions.
    private compoundLiteral(t: CType, at: Tok): Expr {
        if (t.k === "void" || t.k === "func" || (t.k === "struct" && !t.tag.fields)) this.fail(`${typeName(t)} cannot be a compound literal`, at);
        const fn = this.fn;
        if (!fn) {
            const s: Sym = { name: "", asm: this.asmName("literal"), kind: "var", t, defined: true };
            const { n, items } = this.initializer(t);
            const init = items.flatMap((i) => this.dataItem(i.off, i.t, i.e, i.at));
            if (t.k === "arr" && t.n < 0) s.t = { ...t, n };
            s.init = init;
            this.globals.push(s);
            return this.lvalueOf(s);
        }
        const s: Sym = { name: "", asm: this.asmName(`_${fn.sym.name}__literal`), kind: "var", t, local: true, scope: [0, Infinity] };
        fn.locals.push(s);
        this.literals.add(s);
        const code = this.initialize(s);
        return { k: "comma", l: code.reduceRight((r, l) => ({ k: "comma", l, r, t: r.t })), r: this.lvalueOf(s), t: s.t };
    }

    private postfix(e = this.primary()): Expr {
        for (;;) {
            const at = this.tok;
            if (this.accept("[")) {
                const i = this.expression();
                this.expect("]");
                e = this.indirect(this.binaryOp("+", e, i, at), at);
            } else if (this.accept("(")) e = this.call(e, at);
            else if (this.is(".") || this.is("->")) {
                this.p++;
                if (at.s === "->") e = this.indirect(e, at);
                const name = this.ident();
                if (e.t.k !== "struct") return this.fail(`${typeName(e.t)} has no fields`, at);
                const f = e.t.tag.fields?.find((x) => x.name === name);
                if (!f) return this.fail(`${typeName(e.t)} has no field ${name}`, at);
                const t = e.t.vol ? ({ ...f.t, vol: true } as CType) : f.t;
                const field = (e: Expr): Expr => {
                    if (e.k === "sym") return { ...e, off: e.off + f.off, t };
                    if (e.k === "deref") return { k: "deref", p: binary("+", e.p, num(f.off), e.p.t), t };
                    // a temporary made below, (t = f(), t).x, or a compound literal
                    if (e.k === "comma" && e.r.k === "sym" && !e.r.s.name && e.r.s.local) return { ...e, r: field(e.r), t };
                    return field(this.temporary(e, at));
                };
                e = field(e);
            } else if (this.accept("++")) e = this.increment(e, 1, true, at);
            else if (this.accept("--")) e = this.increment(e, -1, true, at);
            else return e;
        }
    }

    private call(f: Expr, at: Tok): Expr {
        const args: Expr[] = [];
        const ats: Tok[] = [];
        if (!this.accept(")")) {
            do {
                ats.push(this.tok);
                args.push(this.value(this.assignment()));
            } while (this.accept(","));
            this.expect(")");
        }
        const callee = this.value(f);
        const ft = callee.t.k === "ptr" && callee.t.to.k === "func" ? callee.t.to : callee.t.k === "func" ? callee.t : undefined;
        if (!ft) return this.fail(`${typeName(f.t)} is not a function`, at);
        const direct = callee.k === "addr" && callee.s.kind === "func" ? callee.s : undefined;
        if (direct?.printf) return this.printf(args, at);
        if (direct?.format) this.format(direct.name, ft, args, at);
        if (ft.old && !direct?.defined) {
            // f() without a prototype: take the types of the arguments
            if (args.length && direct) this.warn(`${direct.name} is called without a prototype`, at);
            return { k: "call", f: direct, p: direct ? undefined : callee, ft: { ...ft, params: args.map((a) => ({ t: a.t.k === "int" ? this.promote(a).t : a.t })) }, args: args.map((a) => (a.t.k === "int" ? this.promote(a) : a)), t: ft.ret };
        }
        if (ft.variadic ? args.length < ft.params.length : args.length !== ft.params.length) this.fail(`${direct?.name ?? "the function"} takes ${ft.variadic ? "at least " : ""}${ft.params.length} argument${ft.params.length === 1 ? "" : "s"}, got ${args.length}`, at);
        const conved = args.map((a, n) => {
            if (n >= ft.params.length) {
                if (!isScalar(a.t)) this.fail(`${typeName(a.t)} cannot be a variable argument`, ats[n]);
                return a.t.k === "int" ? this.promote(a) : a;
            }
            this.checkAssign(ft.params[n].t, a, ats[n]);
            return this.convert(a, ft.params[n].t);
        });
        return { k: "call", f: direct, p: direct ? undefined : callee, ft, args: conved, t: ft.ret };
    }

    // The conversions of a literal format, with the text between them.
    private conversions(text: number[], at: Tok): (number[] | Conversion)[] {
        const list: (number[] | Conversion)[] = [];
        let run: number[] = [];
        for (let n = 0; n < text.length; n++) {
            if (text[n] !== 37) {
                run.push(text[n]);
                continue;
            }
            const m = /^([-+ 0]*)(\*|\d*)(?:\.(\*|\d*))?([hl]?)([a-zA-Z%])/.exec(String.fromCharCode(...text.slice(n + 1, n + 24))) ?? this.fail("bad printf format", at);
            n += m[0].length;
            if (m[5] === "%") {
                run.push(37);
                continue;
            }
            const kind = m[5] === "p" ? "p" : m[5].toLowerCase();
            if (!"diuxocsp".includes(kind) || (m[4] === "l" && !"diuxo".includes(kind))) this.fail(`printf does not support %${m[4]}${m[5]}`, at);
            list.push(run, { flags: m[1], width: m[2], precision: m[3], long: m[4] === "l", kind });
            run = [];
        }
        return [...list, run];
    }
    private literal(f: Expr | undefined): number[] | undefined {
        if (f?.k !== "addr" || f.off || !f.s.init || f.s.t.k !== "arr" || f.s.t.of.k !== "int" || (f.s.name && !f.s.t.of.konst)) return undefined;
        const text = f.s.init.map((i) => i.n);
        const end = text.indexOf(0);
        return end < 0 ? text : text.slice(0, end);
    }

    // Checks the arguments of sprintf and its relatives against a literal
    // format, and converts them to what it asks for.
    private format(name: string, ft: FuncType, args: Expr[], at: Tok) {
        const n = ft.params.findIndex((p) => p.name === "format");
        const text = this.literal(args[n]);
        if (!text) return void (this.longFormat.used = true);
        const list = this.conversions(text, at).filter((c): c is Conversion => !Array.isArray(c));
        if (list.some((c) => c.long)) this.longFormat.used = true;
        if (!ft.variadic) return;
        let k = ft.params.length;
        const take = (what: string, ok: (a: Expr) => boolean, t?: CType) => {
            if (k >= args.length) this.fail(`${name} has too few arguments`, at);
            if (!ok(args[k])) this.fail(`${what} does not fit ${typeName(args[k].t)}`, at);
            if (t) args[k] = conv(args[k], t);
            k++;
        };
        for (const c of list) {
            for (const star of [c.width, c.precision]) if (star === "*") take("*", (a) => a.t.k === "int", INT);
            const signed = "di".includes(c.kind);
            if (c.kind === "s") take("%s", (a) => a.t.k === "ptr");
            else {
                const a = args[k];
                if (a && isLong(a.t) && !c.long && a.k !== "num") this.warn(`%${c.kind} prints only the low 16 bits of a long: use %l${c.kind}`, at);
                take("%" + c.kind, (a) => isScalar(a.t), c.long ? (signed ? LONG : ULONG) : signed || c.kind === "c" ? INT : UINT);
            }
        }
        if (k < args.length) this.fail(`${name} has too many arguments`, at);
    }

    // printf with a literal format becomes direct calls where possible: no
    // format interpreter ends up in the program.
    private printf(args: Expr[], at: Tok): Expr {
        const text = this.literal(args[0]);
        const list = text && this.conversions(text, at);
        const direct = (c: Conversion) =>
            !/[-+ ]/.test(c.flags) && c.width !== "*" && +c.width < 256 && c.precision === undefined && c.kind !== "p" && c.kind !== "o" &&
            !(c.kind === "c" && c.width) && !(c.kind === "x" && !c.long && !["", "2", "4"].includes(c.width));
        const hidden = (name: string) => this.scopes[0].names.get(name) ?? this.fail(`${name} is missing: include <stdio.h>`, at);
        if (!list || !list.every((c) => Array.isArray(c) || direct(c))) {
            if (!args.length || args[0].t.k !== "ptr") this.fail("printf needs a format", at);
            const s = hidden("__pf_printf");
            const ft = s.t as FuncType;
            this.format("printf", ft, args, at);
            const rest = args.slice(1).map((a) => {
                if (!isScalar(a.t)) this.fail(`${typeName(a.t)} cannot be a variable argument`, at);
                return a.t.k === "int" ? this.promote(a) : a;
            });
            return { k: "call", f: s, ft, args: [conv(args[0], ft.params[0].t), ...rest], t: ft.ret };
        }
        args.shift();
        const calls: Expr[] = [];
        const emit = (name: string, ...a: Expr[]) => {
            const s = hidden(name);
            const ft = s.t as FuncType;
            calls.push({ k: "call", f: s, ft, args: a.map((x, n) => conv(x, ft.params[n].t)), t: ft.ret });
        };
        let run: number[] = [];
        const flush = () => {
            if (run.length === 1) emit("__pf_chr", num(run[0], U8));
            else if (run.length) emit("__pf_str", this.value(this.lvalueOf(this.stringSym(run))));
            run = [];
        };
        for (const c of list) {
            if (Array.isArray(c)) {
                for (const x of c) x === 10 ? run.push(13, 10) : run.push(x);
                continue;
            }
            const { kind } = c;
            const a = args.shift() ?? this.fail("printf has too few arguments", at);
            const width = +c.width;
            const zero = c.flags.includes("0");
            const pad = num(zero ? 48 : 32, U8);
            const w = num(width, U8);
            if ("diux".includes(kind) && a.t.k !== "int" && a.t.k !== "ptr") this.fail(`%${kind} needs an integer`, at);
            const i = a.t.k === "int" ? this.promote(a) : a;
            const signed = "di".includes(kind);
            if (isLong(i.t) && !c.long && i.k !== "num" && "dixu".includes(kind)) this.warn(`%${kind} prints only the low 16 bits of a long: use %l${kind}`, at);
            if (c.long) {
                flush();
                if (kind === "x") emit("__pf_hexl", conv(i, ULONG), w, pad);
                else if (signed && !(isSigned(i.t) && rangeOf(i)[0] >= 0)) emit("__pf_long", conv(i, LONG), w, pad);
                else emit("__pf_ulong", conv(i, ULONG), w, pad, num(0, U8));
            } else if ("diu".includes(kind)) {
                flush();
                const nonneg = signed && isSigned(i.t) && rangeOf(i)[0] >= 0;
                if (signed && !nonneg) width ? emit("__pf_intw", conv(i, INT), w, pad) : emit("__pf_int", conv(i, INT));
                else width ? emit("__pf_unsw", conv(i, UINT), w, pad) : emit("__pf_uns", conv(i, UINT));
            } else if (kind === "x") {
                flush();
                const [lo, hi] = rangeOf(i);
                if (width === 2 && zero && lo >= 0 && hi <= 255) emit("__pf_hex2", conv(i, U8));
                else if (width === 4 && zero) emit("__pf_hex4", conv(i, UINT));
                else width > 1 ? emit("__pf_hexw", conv(i, UINT), w, pad) : emit("__pf_hex", conv(i, UINT));
            } else if (kind === "c") {
                if (a.t.k !== "int") this.fail("%c needs a character", at);
                if (a.k === "num") run.push(a.v & 255);
                else {
                    flush();
                    emit("__pf_chr", conv(a, U8));
                }
            } else {
                if (a.t.k !== "ptr") this.fail("%s needs a string", at);
                flush();
                width ? emit("__pf_strw", a, w) : emit("__pf_str", a);
            }
        }
        flush();
        if (args.length) this.fail("printf has too many arguments", at);
        if (!calls.length) return { k: "cast", t: VOID, e: num(0) };
        return calls.reduce((l, r) => ({ k: "comma", l, r, t: VOID }));
    }

    private primary(): Expr {
        const t = this.tok;
        if (t.k === "num") {
            this.p++;
            return num(t.v!, t.long ? (t.uns ? ULONG : LONG) : t.uns ? UINT : INT);
        }
        if (t.k === "chr") {
            this.p++;
            return num(t.v!, INT);
        }
        if (t.k === "str") return this.lvalueOf(this.stringSym(this.stringBytes()));
        if (this.accept("(")) {
            const e = this.expression();
            this.expect(")");
            return e;
        }
        if (t.k === "id") {
            this.p++;
            const s = this.find(t.s);
            if (!s) {
                if (t.s === this.longFormat.s.name) return this.lvalueOf(this.longFormat.s);
                if (t.s === "__func__" && this.fn) return this.lvalueOf(this.stringSym([...this.fn.sym.name].map((c) => c.charCodeAt(0))));
                if (t.s === "__va_start") {
                    const fn = this.fn;
                    if (!fn || !(fn.sym.t as FuncType).variadic) return this.fail("va_start works only in a function with ...", t);
                    if (fn.sym.naked) this.fail("va_start does not work in a __naked function", t);
                    if (!fn.va) {
                        fn.va = { name: "", asm: this.asmName(`_${fn.sym.name}__va`), kind: "var", t: ptr(U8), local: true, scope: [0, Infinity] };
                        fn.locals.push(fn.va);
                    }
                    return this.lvalueOf(fn.va);
                }
                const rt = regVars[t.s];
                if (rt) {
                    this.noteReg(t.s, false, t);
                    return { k: "reg", r: t.s.toLowerCase(), t: rt };
                }
                if (this.is("(")) this.fail(`${t.s} is not declared: add a prototype or include its header`, t);
                return this.fail(`${t.s} is not declared`, t);
            }
            if (s.kind === "enum") return num(s.v!, INT);
            if (s.kind === "typedef") return this.fail(`${t.s} is a type`, t);
            if (s.format && !this.is("(")) this.longFormat.used = true; // called through a pointer
            if (s.kind === "func") return { k: "addr", s, off: 0, t: ptr(s.t) };
            return this.lvalueOf(s);
        }
        return this.fail(`unexpected "${t.s}"`);
    }
}
