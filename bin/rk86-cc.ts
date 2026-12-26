#!/usr/bin/env bun
import { AsmError } from "asm8080";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { parseArgs } from "node:util";
import pkg from "../package.json";
import { CError, LinkError, compile } from "../src/compiler.ts";
import { fileReader } from "../src/node.ts";

const usage = `rk86-cc ${pkg.version}: C compiler for the Radio-86RK

usage: rk86-cc [options] file.c

  -o <file>        output file; the extension picks the format:
                   .rk (default) .rkr .pki .gam .bin .asm .lst
  -S               write assembler source (same as -o file.asm)
  -l               also write the listing next to the output
  -v               print the size and registers of every function
  -I <dir>         look for headers in <dir>
  -D <name[=val]>  define a macro
  --org <addr>     load address (default 0)
  --stack <addr>   initial SP (default 7600h, 0: keep the monitor's)
  --upper          turn Latin letters in strings into upper case
                   (lower case codes show as Cyrillic on the RK86)
`;

const { values: o, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        output: { type: "string", short: "o" },
        S: { type: "boolean", short: "S" },
        listing: { type: "boolean", short: "l" },
        verbose: { type: "boolean", short: "v" },
        include: { type: "string", short: "I", multiple: true },
        define: { type: "string", short: "D", multiple: true },
        org: { type: "string" },
        stack: { type: "string" },
        upper: { type: "boolean" },
        help: { type: "boolean", short: "h" },
    },
});
if (o.help || positionals.length !== 1) {
    console.log(usage);
    process.exit(o.help ? 0 : 2);
}
const address = (s: string | undefined) => {
    if (s === undefined) return undefined;
    const n = /^[0-9a-f]+h$/i.test(s) ? parseInt(s, 16) : Number(s);
    if (!Number.isInteger(n) || n < 0 || n > 0xffff) {
        console.error(`rk86-cc: bad address ${s}`);
        process.exit(2);
    }
    return n;
};
const input = positionals[0];
try {
    const out = compile(readFileSync(input, "utf8"), input, {
        org: address(o.org),
        stack: address(o.stack),
        upper: o.upper,
        reader: fileReader(o.include),
        defines: Object.fromEntries((o.define ?? []).map((d) => [d.split("=")[0], d.includes("=") ? d.slice(d.indexOf("=") + 1) : "1"])),
    });
    for (const w of out.warnings) console.error(w);
    const target = o.output ?? basename(input).replace(/\.c$/i, "") + (o.S ? ".asm" : ".rk");
    const format = /\.(\w+)$/.exec(target)?.[1].toLowerCase() ?? "";
    mkdirSync(dirname(target), { recursive: true });
    if (format === "asm") writeFileSync(target, out.asm);
    else if (format === "lst") writeFileSync(target, out.listing());
    else if (["rk", "rkr", "pki", "gam", "bin"].includes(format)) writeFileSync(target, out.file(format as "rk"));
    else {
        console.error(`rk86-cc: unknown output format: ${target}`);
        process.exit(2);
    }
    if (o.listing) writeFileSync(target.replace(/\.\w+$/, "") + ".lst", out.listing());
    const h = (n: number) => n.toString(16).toUpperCase().padStart(4, "0");
    if (o.verbose) for (const f of out.functions) console.log(`${String(f.size).padStart(6)}  ${f.name.padEnd(20)} ${f.registers}${f.frame ? ` (${f.frame})` : ""}`);
    console.log(`${target}: ${out.code.length} bytes, ${h(out.start)}-${h(out.start + out.code.length - 1)}, variables up to ${h(out.end - 1)}`);
} catch (e) {
    if (e instanceof CError) console.error(e.toString());
    else if (e instanceof LinkError) console.error(`${input}: error: ${e.message}`);
    else if (e instanceof AsmError) console.error(`${input}: assembler error: ${e.message}: ${e.source.trim()}`);
    else throw e;
    process.exit(1);
}
