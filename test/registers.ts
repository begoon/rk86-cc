// Programs for test/fuzz.ts that the host's C compiler cannot run: functions
// with parameters and results in chosen registers, and inline assembler. Each
// comes in two versions that must print the same. In the plain one everything
// is ordinary C. In the other one the functions are assembler (or C) with
// __reg, __returns and __clobbers, and destroy whatever they may.
export function registerProgram(rnd: (n: number) => number): { plain: string; machine: string } {
    const pick = <X>(a: readonly X[]): X => a[rnd(a.length)];
    let plain = "";
    let machine = "";
    const both = (a: string, b = a) => { plain += a + "\n"; machine += b + "\n"; };
    type T = "char" | "signed char" | "int" | "unsigned";
    const isByte = (t: T) => t.includes("char");
    const single = ["a", "b", "c", "d", "e", "h", "l"];
    const pairs = ["bc", "de", "hl"];
    interface F { name: string; ret: T | "void"; params: T[] }
    const functions: F[] = [];

    both('#include <stdio.h>\n#define P(x) printf("%u ", (unsigned)(x))\nchar regs[8];');
    const count = 2 + rnd(3);
    for (let f = 0; f < count; f++) {
        // Parameters in registers that do not overlap.
        const params: T[] = [];
        const at: string[] = [];
        let free = single;
        for (let k = rnd(5); k > 0; k--) {
            const t = pick(["char", "char", "signed char", "int", "unsigned"] as const);
            const list = isByte(t) ? free : pairs.filter((p) => [...p].every((x) => free.includes(x)));
            if (!list.length) break;
            const r = pick(list);
            params.push(t);
            at.push(r);
            free = free.filter((x) => !r.includes(x));
        }
        const ret = pick(["void", "char", "signed char", "int", "unsigned"] as const);
        const value = (k: number) => `q${f}_${k}`;
        const sum = params.map((_, k) => `${value(k)} * ${1 + rnd(9)}`).join(pick([" + ", " ^ ", " - "])) || `${rnd(999)}`;
        params.forEach((t, k) => both(`${t} ${value(k)};`));
        both(`${ret === "void" ? "unsigned" : ret} r${f}; unsigned s${f};`);
        // Some end in a jump and save nothing: B and C are changed only by the
        // function they jump to, and the compiler must see that.
        const jumps = ret === "void" && rnd(3) > 0;
        // The work is done in C, with B and C in use when there is a loop.
        both(`void body${f}(void) { ${jumps || rnd(2) ? `unsigned i, x = 1; for (i = 0; i < 3; i++) x = x * 3 + i; s${f} += x; ` : ""}r${f} = ${sum}; }`);

        const usual = isByte(ret as T) ? "a" : "hl";
        const where = ret === "void" ? "" : rnd(2) ? usual : pick(isByte(ret) ? single : pairs);
        const signature = (m: boolean) => `${ret} f${f}(${params.map((t, k) => `${t} a${k}${m ? ` __reg(${at[k]})` : ""}`).join(", ") || "void"})`;
        const returns = where && (where !== usual || rnd(2)) ? ` __returns(${where})` : "";
        const inC = `{ ${params.map((_, k) => `${value(k)} = a${k}; `).join("")}body${f}();${ret === "void" ? "" : ` return r${f};`} }`;
        const head = `${signature(false)} ${inC}`;
        functions.push({ name: `f${f}`, ret, params });
        if (rnd(5) === 0) {
            both(head, `${signature(true)}${returns} ${inC}`);
            continue;
        }

        // All registers go to memory, and the parameters from there to where the body looks.
        const save = jumps ? [] : ["push psw", "push b", "push d", "push h"];
        const restore = ["pop h", "pop d", "pop b", "pop psw"];
        const text = [...save, "shld {regs}", "xchg", "shld {regs}+2", "mov l, c", "mov h, b", "shld {regs}+4", "sta {regs}+6"];
        const place: Record<string, number> = { l: 0, h: 1, e: 2, d: 3, c: 4, b: 5, a: 6, hl: 0, de: 2, bc: 4 };
        params.forEach((t, k) => text.push(`${isByte(t) ? "lda" : "lhld"} {regs}+${place[at[k]]}`, `${isByte(t) ? "sta" : "shld"} {${value(k)}}`));
        const trash = single.filter((x) => where.includes(x) || rnd(3) === 0);
        if (jumps) text.push(...pick([[`jmp _body${f}`], ["ora a", `jz _body${f}`, `jmp _body${f}`], [`lxi h, _body${f}`, "pchl"]]));
        else {
            text.push(`call _body${f}`, ...restore);
            for (const x of trash) if (!where.includes(x)) text.push(`mvi ${x}, ${rnd(256)}`);
            if (where === "a") text.push(`lda {r${f}}`);
            else if (where === "hl") text.push(`lhld {r${f}}`);
            else if (where === "de") text.push("push h", `lhld {r${f}}`, "xchg", "pop h");
            else if (where === "bc") text.push("push h", `lhld {r${f}}`, "mov b, h", "mov c, l", "pop h");
            else if (where) text.push("push psw", `lda {r${f}}`, `mov ${where}, a`, "pop psw");
            text.push(pick(["stc", "ora a", "cmp a", "nop"]), "ret");
        }
        // Nothing said, exactly what is destroyed, or everything.
        const said = jumps && rnd(3) ? 0 : rnd(3);
        let exact = trash;
        const list: string[] = [];
        for (const p of pairs)
            if ([...p].every((x) => exact.includes(x)) && rnd(2)) {
                list.push(p);
                exact = exact.filter((x) => !p.includes(x));
            }
        const clobbers = said === 0 ? "" : ` __clobbers(${said === 1 && !jumps ? [...exact, ...list].join(", ") : "a, bc, de, hl"})`;
        both(head, `${signature(true)} __naked${clobbers}${returns} { asm { ${text.join(" \n ")} } }`);
    }

    both("char g0 = 3; int g1 = -500; unsigned g2 = 40000; char arr[8] = { 1, 2, 3, 4, 5, 6, 7, 8 };");
    const users = 2 + rnd(2);
    for (let m = 0; m < users; m++) {
        const own: { name: string; t: T }[] = Array.from({ length: 2 + rnd(5) }, (_, k) => ({ name: `v${k}`, t: pick(["char", "char", "int", "unsigned", "signed char"] as const) }));
        const names = [...own.map((v) => v.name), "x", "y", "g0", "g1", "g2"];
        const atom = () => (rnd(4) ? pick(names) : rnd(3) ? `${rnd(300)}` : `arr[${pick(names)} & 7]`);
        const giving = functions.filter((f) => f.ret !== "void");
        // The functions change nothing that the rest of an expression reads.
        const call = (d: number): string => {
            if (!giving.length) return atom();
            const f = pick(giving);
            return `${f.name}(${f.params.map(() => expr(d)).join(", ")})`;
        };
        const expr = (d: number): string => {
            if (d === 0) return atom();
            const k = rnd(5);
            if (k === 0) return atom();
            if (k < 3) return call(d - 1);
            return `(${expr(d - 1)} ${k === 3 ? pick(["+", "-", "^", "&", "|", "*"]) : pick(["<", "==", ">"])} ${expr(d - 1)})`;
        };
        both(`unsigned m${m}(int x, char y) { ${own.map((v) => `${v.t} ${v.name} = ${rnd(2) ? rnd(300) : pick(["x", "y"])};`).join(" ")} char i; unsigned z = 0;`);
        let loops = 0;
        const statements = (n: number, inLoop: boolean) => { while (n-- > 0) statement(inLoop); };
        const statement = (inLoop: boolean): void => {
            switch (rnd(inLoop ? 7 : 9)) {
                case 0: case 1: return both(`  ${pick(names)} = ${expr(2)};`);
                case 2: return both(`  z = z * 3 + ${expr(2)};`);
                case 3: {
                    const f = pick(functions);
                    return both(`  ${f.name}(${f.params.map(() => expr(1)).join(", ")});`);
                }
                case 4: {
                    // One statement in assembler, which also destroys other registers.
                    const junk = () => Array.from({ length: rnd(4) }, () => pick(["mvi b, 17", "mvi c, 99", "lxi d, 0BEEFh", "mvi e, 1", "stc", "lxi b, 0", "inr b", "dcx d", "push b \n pop d", "xchg"]));
                    const { name, t } = pick(own);
                    const [c, text] = isByte(t)
                        ? pick([[`${name}++`, [`lxi h, {${name}}`, "inr m"]], [`${name} ^= 85`, [`lda {${name}}`, "xri 55h", `sta {${name}}`]], [`${name} *= 2`, [`lda {${name}}`, "add a", `sta {${name}}`]]] as [string, string[]][])
                        : pick([[`${name}++`, [`lhld {${name}}`, "inx h", `shld {${name}}`]], [`${name} += 1000`, [`lhld {${name}}`, "lxi d, 1000", "dad d", `shld {${name}}`]], [`${name} = 0`, ["lxi h, 0", `shld {${name}}`]]] as [string, string[]][]);
                    return both(`  ${c};`, `  asm { ${[...junk(), ...text, ...junk()].join(" \n ")} }`);
                }
                case 5: return both(`  if (${expr(1)}) ${pick(names)} = ${expr(1)}; else ${pick(names)}++;`);
                case 6: return both(`  arr[${expr(1)} & 7] = ${expr(1)};`);
                case 7: both(`  for (i = 0; i < ${1 + rnd(6)}; i++) {`); break;
                default: {
                    const k = `k${loops++}`;
                    both(`  { char ${k} = ${1 + rnd(5)}; while (${k}) { ${k}--;`);
                    statements(1 + rnd(3), true);
                    return both("  } }");
                }
            }
            statements(1 + rnd(3), true);
            both("  }");
        };
        statements(4 + rnd(5), false);
        both(`  return z + ${names.join(" + ")}; }`);
    }
    const calls = Array.from({ length: users }, (_, m) => `P(m${m}(k * 77 - 50, k * 3));`).join(" ");
    both(`int main(void) { char k; for (k = 0; k < 4; k++) { ${calls} P(g0); P(g1); P(g2); } for (k = 0; k < 8; k++) P(arr[k]); ${functions.map((_, f) => `P(s${f});`).join(" ")} return 0; }`);
    return { plain, machine };
}
