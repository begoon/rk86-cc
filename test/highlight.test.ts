// Syntax colouring in the playground keeps the text exactly, so the coloured
// copy lines up with the editor over it.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "fs";
import { highlightAsm, highlightC } from "../playground/highlight.ts";
import { build } from "./util.ts";

const text = (html: string) => html.replace(/<[^>]*>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const examples = readdirSync("examples").filter((f) => f.endsWith(".c"));

describe("syntax colouring", () => {
    test("keeps every character of the examples and their assembler", () => {
        for (const f of examples) {
            const source = readFileSync(`examples/${f}`, "utf8");
            expect(text(highlightC(source))).toBe(source);
            const asm = build(source).asm;
            expect(text(highlightAsm(asm))).toBe(asm);
        }
    }, 30_000); // compiles every example
    test("keeps unfinished comments, strings and odd characters", () => {
        for (const s of ["/* open", '"open', "'x", "a < b && c > d", "#include <stdio", "x = 1; // end\n", "<>&\t\r\n"]) {
            expect(text(highlightC(s))).toBe(s);
            expect(text(highlightAsm(s))).toBe(s);
        }
    });
    test("C parts", () => {
        const html = highlightC('#include <stdio.h>\nstatic int f(char c) { return c + 0x1Fu; } /* end */ char *s = "a\\"b";');
        expect(html).toContain('<span class="t-pp">#include </span><span class="t-str">&lt;stdio.h&gt;</span>');
        expect(html).toContain('<span class="t-kw">static</span> <span class="t-type">int</span> <span class="t-fn">f</span>(');
        expect(html).toContain('<span class="t-num">0x1Fu</span>');
        expect(html).toContain('<span class="t-com">/* end */</span>');
        expect(html).toContain('<span class="t-str">"a\\"b"</span>');
    });
    test("assembler parts, in either case", () => {
        expect(highlightAsm("_main:  lxi  h, str_1 ; hi")).toBe('<span class="t-label">_main:</span>  <span class="t-op">lxi</span>  <span class="t-reg">h</span>, str_1 <span class="t-com">; hi</span>');
        expect(highlightAsm("    MVI   A, 0F8h")).toBe('    <span class="t-op">MVI</span>   <span class="t-reg">A</span>, <span class="t-num">0F8h</span>');
        expect(highlightAsm('    db   0Dh, "HI", 0')).toBe('    <span class="t-dir">db</span>   <span class="t-num">0Dh</span>, <span class="t-str">"HI"</span>, <span class="t-num">0</span>');
        expect(highlightAsm("__heap: equ 2Dh")).toBe('<span class="t-label">__heap:</span> <span class="t-dir">equ</span> <span class="t-num">2Dh</span>');
        expect(highlightAsm(".Lfor1:")).toBe('<span class="t-label">.Lfor1:</span>');
    });
});
