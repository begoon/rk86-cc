import { AsmError } from "asm8080";
import { CError, LinkError } from "../src/compiler.ts";

// Finds the source line that an assembler or linker complaint is about: the
// compiler gives those by name or as generated assembler, not by line.

// The source with comments and strings blanked, so the lines stay in place.
const code = (source: string): string =>
    source.replace(/\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, (s) => s.replace(/[^\n]/g, " "));

// The first line with this identifier, 1-based.
export function lineOfName(source: string, name: string): number | null {
    const word = new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`);
    const i = code(source).split("\n").findIndex((s) => word.test(s));
    return i < 0 ? null : i + 1;
}

// The line of an asm block that became this line of the generated assembler.
export function lineOfAsm(source: string, asm: string): number | null {
    const squeeze = (s: string) => s.replace(/(;|\/\/).*/, "").replace(/\s+/g, "").toLowerCase();
    const wanted = squeeze(asm);
    if (!wanted) return null;
    const i = source.split("\n").findIndex((s) => squeeze(s.replace(/^.*\b(?:__)?asm\b[^{(]*[{(]/, "").replace(/[})]\s*;?\s*$/, "")) === wanted);
    return i < 0 ? null : i + 1;
}

// A line inside the text: an unexpected end is on the last line with anything on it.
export function clampLine(source: string, line: number): number {
    const last = source.trimEnd().split("\n").length;
    return Math.min(Math.max(line, 1), last);
}

// The line of the program to mark for a failed compilation, if there is one.
export function errorLine(source: string, file: string, e: unknown): number | null {
    if (e instanceof CError) return e.file === file ? clampLine(source, e.line) : null;
    if (e instanceof LinkError) {
        const name = /^(\w+)(?:\(\))? is declared/.exec(e.message)?.[1];
        return name ? lineOfName(source, name) : null;
    }
    return e instanceof AsmError ? lineOfAsm(source, e.source) : null;
}
