// Building and running the same source with rk86-cc and with Morozov's C8080.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile } from "../src/compiler.ts";
import { fileReader } from "../src/node.ts";

export const c8080 = process.env.C8080; // path to the c8080 binary; without it only rk86-cc runs
export const c8080Flags = (process.env.C8080_FLAGS ?? "").split(" ").filter(Boolean);
export const dir = mkdtempSync(join(tmpdir(), "rk86-cc-bench-"));

export type Built = { code: Uint8Array } | { error: string };

export function ours(source: string): Built {
    try {
        return { code: compile(source, "test.c", { reader: fileReader() }).code };
    } catch (e) {
        return { error: String(e).slice(0, 200) };
    }
}

let count = 0;
export async function theirs(source: string, flags: string[] = []): Promise<Built> {
    const base = join(dir, `t${++count}`);
    writeFileSync(base + ".c", source);
    const p = Bun.spawn([c8080!, ...c8080Flags, "-DARCH_86RK", "-DC8080", ...flags, "-Orks", `-o${base}.rks`, `-a${base}.asm`, base + ".c"], { stdout: "pipe", stderr: "pipe" });
    const text = (await new Response(p.stderr).text()) + (await new Response(p.stdout).text());
    if (await p.exited) {
        const line = text.split("\n").find((l) => /error: |assertion/i.test(l)) ?? text;
        return { error: line.replace(/^.*?error: /, "").slice(0, 200) };
    }
    return { code: new Uint8Array(readFileSync(base + ".rks").subarray(4, -2)) }; // header and checksum
}

// Runs jobs a few at a time.
export async function pool<T>(items: T[], job: (item: T, n: number) => Promise<void>, width = 5) {
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const n = next++;
            await job(items[n], n);
        }
    };
    await Promise.all(Array.from({ length: width }, worker));
}
