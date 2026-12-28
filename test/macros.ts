// Programs for test/fuzz.ts about the preprocessor. Both compilers get the very
// same text. Most of the results are strings made by #x, which show every
// token and every space of an expansion, so macros may expand to nonsense.
export function macroProgram(rnd: (n: number) => number): { source: string; header: string } {
    const pick = <X>(a: readonly X[]): X => a[rnd(a.length)];
    const times = <X>(n: number, f: (k: number) => X): X[] => Array.from({ length: n }, (_, k) => f(k));
    let out: string[] = [];
    const line = (s: string) => void out.push(s);
    const main: string[] = [];
    // White space between two tokens that need none, and between those that do.
    const wide = () => pick([" ", " ", " ", "  ", "\t", " /* ' */ ", "/**/"]);
    const gap = () => (rnd(3) ? "" : wide());

    // ---- macros that make text

    interface M { name: string; params?: { word: boolean }[]; variadic?: boolean; wordy: boolean } // wordy: expands to one word
    const macros: M[] = [];
    // Whatever ## joins must be a single token again: letters and digits only.
    const word = () => pick(["A", "b", "x1", "Z", "7", "10", "0x", "9f", "_", "q_2"]);
    const wordArg = (own: string[] = []) => (own.length && rnd(2) ? pick(own) : rnd(5) ? pick([word, () => pick([word(), ...macros.filter((m) => !m.params && m.wordy).map((m) => m.name)])])() : "");
    const literal = () => pick(['"s"', String.raw`"a\n"`, String.raw`"q\"z\\"`, "'c'", String.raw`'\''`, String.raw`'"'`, "1.5e+3", "0x1F", "12u", ".5"]);
    const mark = () => pick(["+", "-", "*", "<<", "->", "...", "==", "&&", "=", ";", ":", "[", "]", "{", "}", ".", "!", "~", "?"]);
    const call = (m: M, d: number, own: { name: string; word: boolean }[]): string => {
        if (!m.params) return m.name;
        if (!rnd(12)) return m.name + " +"; // without a call it is only a name
        const words = own.filter((p) => p.word).map((p) => p.name);
        const args = m.params.map((p) => (p.word ? wordArg(words) : text(rnd(3), d - 1, own)));
        if (m.variadic) args.push(...times(rnd(3), () => text(1 + rnd(2), d - 1, own)));
        return `${m.name}${gap()}(${args.map((a) => gap() + a + gap()).join(",")})`;
    };
    // n things in a row; the parameters of the macro may be among them.
    const text = (n: number, d: number, own: { name: string; word: boolean }[] = []): string => {
        let s = "";
        for (let k = 0; k < n; k++) {
            const t = own.length && rnd(2) ? pick(own).name : pick([word, word, literal, mark, mark, () => `(${text(rnd(3), d - 1, own)}${rnd(3) ? "" : `, ${word()}`})`, () => (macros.length && d > 0 ? call(pick(macros), d, own) : word()), () => (macros.length && d > 0 ? call(pick(macros), d, own) : word())])();
            // two words or two marks must not run together
            s += (k ? (/\w$/.test(s) && /^[\w"'.]/.test(t) ? pick([" ", "  ", "\t"]) : /[\w)]$/.test(s) && /^\(/.test(t) ? gap() : /[\w"')(]$/.test(s) && /^[\w"'()]/.test(t) ? gap() : wide().replace("/**/", " ")) : "") + t;
        }
        return s;
    };
    // The program shows what is written now and what it expands to.
    const show = (s: string) => main.push(`printf("<%s> ", ${pick(["S", "X", "X", "X"])}(${gap()}${s.replace(/ /g, () => (rnd(12) ? " " : "\n"))}${gap()}));`);
    const define = () => {
        const name = `M${macros.length}`;
        const kind = rnd(4);
        if (kind === 0) {
            // may be empty, one word, or longer
            const wordy = rnd(3) === 0;
            const body = wordy ? pick(["A", "b2", "44", "Z ## 1", "_ ## A ## 7"]) : text(rnd(4), 2);
            line(`#define ${name} ${body}`);
            macros.push({ name, wordy });
            return;
        }
        const params = times(rnd(4), (k) => ({ name: pick(["a", "b", "x", "p"]) + k, word: rnd(2) === 0 }));
        const variadic = kind === 1;
        const all = [...params, ...(variadic ? [{ name: "__VA_ARGS__", word: false }] : [])];
        const words = params.filter((p) => p.word).map((p) => p.name);
        const parts = times(rnd(5), () => {
            const k = rnd(6);
            if (k === 0 && all.length) return `#${gap()}${pick(all).name}`;
            if (k < 3 && words.length) return times(2 + rnd(2), () => (rnd(3) ? pick(words) : word())).join(`${gap()}##${gap()}`);
            if (k === 3 && variadic) return pick(["f(0, ## __VA_ARGS__)", "f(__VA_ARGS__)", "[__VA_ARGS__ ]", "#__VA_ARGS__"]);
            return text(1 + rnd(3), 2, all);
        });
        const list = [...params.map((p) => p.name), ...(variadic ? ["..."] : [])].map((p) => gap() + p + gap()).join(",");
        line(`#${gap()}define ${name}(${list})${rnd(3) ? " " : wide()}${parts.join(" ")}`);
        macros.push({ name, params, variadic, wordy: false });
    };

    // ---- #if

    // Both the value of 64-bit arithmetic and which operands are evaluated count.
    const numbers: string[] = [];
    const known = new Map<string, boolean>(); // is this name defined now?
    const constant = () => pick([() => `${rnd(100)}`, () => pick(["0", "1", "2u", "7L", "3UL", "5LL", "'A'", "'\\n'", "017", "0x7fffffff", "0x80000000", "0xFFFFFFFF", "0xFFFFFFFFFFFFFFFF", "4294967296", "65535", "32768", "NOPE"]), () => (numbers.length ? pick(numbers) : "3"), () => (known.size ? `defined${pick([" @", "(@)", " ( @ )"]).replace("@", pick([...known.keys()]))}` : "1")])();
    const expr = (d: number): string => {
        if (d === 0 || !rnd(6)) return constant();
        const e = () => expr(d - 1);
        switch (rnd(9)) {
            case 0: return `${pick(["-", "~", "!", "+", "- -"])}${constant()}`;
            case 1: return `(${e()} ${pick(["/", "%"])} ${pick(["3", "7u", "0x10", "1000L"])})`;
            case 2: return `(${e()} ${pick(["<<", ">>"])} ${pick(["1", "4", "15", "31", "33", "62"])})`;
            case 3: return pick([`(0 && (${e()}) / 0)`, `(1 || (${e()}) % 0)`, `(1 ? ${e()} : 1 / 0)`, `(0 ? 1 / 0 : ${e()})`, `(NOPE && 100 / NOPE)`]);
            case 4: return `(${e()} ? ${e()} : ${e()})`;
            case 5: return `${e()} ${pick(["+", "-", "*", "|", "&", "^", "==", "<", "&&", "||"])} ${e()}`; // priorities
            default: return `(${e()} ${pick(["+", "-", "*", "|", "&", "^", "==", "!=", "<", ">", "<=", ">=", "&&", "||"])} ${e()})`;
        }
    };
    let steps = 0;
    const step = () => line(`T(${++steps})`);
    // Nothing here may be looked at, except for directives about conditions.
    const garbage = () => {
        for (let k = 1 + rnd(3); k > 0; k--)
            line(pick([
                "don't look here", 'an "open string', "float x = 1.5, y = 1e-3;", "asm { mov a, b", "$ ` \\ @ 3abc 0x 089", "99999999999 5LL", "#error Can't happen", "#foo bar", "#define T(x) wrong", "#undef S", '#include "nothing.h"', "// it's /* fine", "/* #endif\n#else */ }", "#if garbage ((\n#elif also (\ndon't\n#else\nx\n#endif", "#ifdef\n#endif", "#ifndef S\n#else no\n#endif y", "#line what",
            ]));
    };
    const flags = ["F0", "F1", "F2"];
    const change = () => {
        const f = pick(flags);
        if (known.get(f)) line(`#undef ${f}`);
        else line(`#define ${f}${pick(["", " 1", " (2 - 5)"])}`);
        known.set(f, !known.get(f));
    };
    const block = (d: number) => {
        for (let k = 1 + rnd(3); k > 0; k--) {
            const what = rnd(d > 0 ? 6 : 2);
            if (what === 0) step();
            else if (what === 1) change();
            else if (what < 4) {
                // a condition whose value is known here: the other branches are dead
                const f = pick(flags);
                const on = !!known.get(f);
                const [cond, value] = pick<[string, boolean]>([[`ifdef ${f}`, on], [`ifndef ${f}`, !on], ["if 0", false], ["if 1", true], [`if defined ${f}`, on], [`if !defined(${f}) && 1`, !on]]);
                let done = value;
                line(`#${gap()}${cond}`);
                if (value) block(d - 1);
                else garbage();
                for (let n = rnd(3); n > 0; n--) {
                    const now = rnd(2) === 0;
                    line(done ? `#elif ${pick(["1", "0", "1 / 0", "nonsense ((", "defined"])}` : `#elif ${now ? "1" : "0"}`);
                    if (!done && now) block(d - 1);
                    else garbage();
                    done ||= now;
                }
                if (!done || rnd(2)) {
                    line(`#else${pick(["", " // it's here"])}`);
                    if (done) garbage();
                    else block(d - 1);
                }
                line("#endif");
            } else {
                line(`#if ${expr(3)}`);
                step();
                if (rnd(2)) line(`#elif ${expr(2)}`), step();
                line("#else"), step();
                line("#endif");
            }
        }
    };

    // ---- the program

    line('#include <stdio.h>\n#define S(x) #x\n#define SV(...) #__VA_ARGS__\n#define X(...) SV(__VA_ARGS__)\n#define T(n) sum = sum * 5 + n;');
    line("#define CAT(a, b) a##b\n#define HEX(n) 0x##n\n#define PAIR(a, b) a, b\n#define ID(...) __VA_ARGS__\n#define MAX(a, b) ((a) > (b) ? (a) : (b))\n#define LOG(f, ...) printf(f, ##__VA_ARGS__)");
    for (const n of times(rnd(4), (k) => `N${k}`)) {
        line(`#define ${n} ${rnd(3) ? expr(1) : `(${expr(2)})`}`);
        numbers.push(n);
    }
    for (let k = 2 + rnd(6); k > 0; k--) {
        define();
        if (rnd(2)) show(call(macros.at(-1)!, 2, []));
    }
    for (let k = 2 + rnd(5); k > 0; k--) show(text(1 + rnd(4), 3));
    // Code that has to mean something after the expansion.
    const hex = pick(["1F", "0a", "FF", "7e", "9", "12"]);
    const u = `v${rnd(9)}${pick(["x", "_", ""])}`;
    line(`int CAT(${u[0]},${gap()}${u.slice(1)}) = HEX(${hex}); int pair[2] = PAIR({${rnd(50)}, ${rnd(50)}}); int list[] = ID({1, ID(${rnd(9)}, 3), 4});`);
    line(`_Bool yes = ${pick(["1", "0", "256", "!0", "3 > 2"])}; static _Bool some[3] = { ${rnd(2)}, ${rnd(400)} };`);
    line(`#define COLORS(X) X(red, ${rnd(9)}) X(green, ${10 + rnd(9)}) X(blue, 30)\n#define ITEM(n, v) n = v,\n#define NAME(n, v) case v: return #n;\nenum { COLORS(ITEM) };\nconst char *color(int c) { switch (c) { COLORS(NAME) } return "?"; }`);
    main.push(`printf("%d %d %d %d ", ${u}, pair[1], (int)sizeof(list) / (int)sizeof(list[0]), list[2]);`, `printf("%d %d %d ", yes, some[0], some[1]);`, `printf("%s %s ", color(green), color(5 * 20));`);
    main.push(`printf("%d ", MAX(MAX(${rnd(20)}, pair[0]), MAX${gap()}(${rnd(60)},\n${rnd(60)})));`, 'LOG("log ");', `LOG("%d%d ", ${rnd(9)}, ${rnd(9)});`);
    main.push(`{ extern int later; printf("%d ", later); }`);
    const own = out;
    out = [];
    // The blocks go into the function, some of them into a file that is included.
    const inside: string[] = [];
    let header = "";
    const again = rnd(2) === 0;
    for (let k = 1 + rnd(3); k > 0; k--) {
        block(3);
        if (!header && rnd(2)) {
            header = `${again ? "#ifndef ONCE\n#define ONCE\n" : "#pragma once\n"}${out.join("\n")}\n${again ? "#endif\n" : ""}`;
            inside.push(pick(['#include "part.h"', '#define PART "part.h"\n#include PART']), '#include "part.h"');
        } else inside.push(...out);
        out = [];
    }
    if (rnd(3) === 0) inside.push(`#line ${1 + rnd(9000)}`, ...times(rnd(3), () => ""), 'printf("%d ", __LINE__);');
    let source = [...own, "int main(void) { unsigned short sum = 0;", ...inside, 'printf("%u ", sum);', ...main, "return 0; }", `int later = ${rnd(99)};`, ""].join("\n");
    // A backslash at the end of a line may cut anything in two.
    if (rnd(2))
        for (let k = rnd(12); k > 0; k--) {
            const at = rnd(source.length);
            if (source[at - 1] === "\\") continue;
            source = source.slice(0, at) + "\\\n" + source.slice(at);
        }
    if (rnd(6) === 0) source = source.replace(/\n/g, "\r\n");
    return { source, header };
}
