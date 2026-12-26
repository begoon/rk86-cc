// Speed and size on bench/kernels/*.c, checked against the host's cc.
//   C8080=/path/to/c8080 bun bench/kernels.ts [name...]
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { run } from "../test/sim.ts";
import { c8080, dir, ours, pool, theirs, type Built } from "./tools.ts";

const folder = join(import.meta.dir, "kernels");
const names = process.argv.length > 2 ? process.argv.slice(2) : readdirSync(folder).map((f) => f.slice(0, -2)).sort();
const rows: string[] = [];

await pool(names, async (name, n) => {
    const file = join(folder, name + ".c");
    const source = readFileSync(file, "utf8");
    const host = Bun.spawnSync(["sh", "-c", `cc -w -funsigned-char -DHOST -o ${dir}/${name} ${file} && ${dir}/${name}`]).stdout.toString();
    // The kernel runs between the characters 1 and 2.
    const measure = (b: Built) => {
        if ("error" in b) return { text: b.error, ticks: 0 };
        const r = run(b.code, 0, "", 200_000_000);
        const ticks = r.marks[1] - r.marks[0];
        return { text: r.out === host ? `${ticks} | ${b.code.length}` : "WRONG RESULT |", ticks };
    };
    const a = measure(ours(source));
    // C8080 needs -S (everything on the CPU stack) for recursion.
    const b = c8080 ? measure(await theirs(source, name.includes("recursive") ? ["-S"] : [])) : undefined;
    rows[n] = `| ${name} | ${a.text} |${b ? ` ${b.text} | ${(b.ticks / a.ticks).toFixed(2)}x |` : ""}`;
});
console.log(`| kernel | rk86-cc, T-states | bytes |${c8080 ? " C8080, T-states | bytes | C8080 time / ours |" : ""}`);
console.log(`|---|--:|--:|${c8080 ? "--:|--:|--:|" : ""}`);
console.log(rows.join("\n"));
