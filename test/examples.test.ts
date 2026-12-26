import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "./sim.ts";
import { build, exec } from "./util.ts";

const example = (name: string) => exec(readFileSync(`${import.meta.dir}/../examples/${name}.c`, "utf8"));

test("hello", () => expect(example("hello").out).toBe("\r\nHELLO, WORLD!\r\npriwet, mir!\r\n"));
test("sieve", () => expect(example("sieve").out).toBe("\r\n1899 PRIMES\r\n"));
test("registers", () => expect(example("registers").out).toBe("\r\n50000 = 77 * 649 + 27\r\nSWAB 3412\r\n*\r\n"));

// The computer plays Lantern; the host C compiler builds the same source with
// test/host/rk86.h, and both must print the same, screen fingerprints included.
const hasCc = Bun.spawnSync(["cc", "--version"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
test.skipIf(!hasCc)("lantern plays the same as on the host", () => {
    const file = `${import.meta.dir}/../examples/lantern.c`;
    const input = "DN"; // a demo, then no second game
    const o = build(readFileSync(file, "utf8"), { defines: { DEMO_DELAY: "0" } });
    const ours = run(o.code, o.start, input, 400_000_000).out;
    const dir = mkdtempSync(join(tmpdir(), "rk86-cc-lantern-"));
    try {
        const binary = join(dir, "lantern");
        const cc = Bun.spawnSync(["cc", "-funsigned-char", "-w", "-I", `${import.meta.dir}/host`, "-o", binary, file], { stderr: "pipe" });
        expect(cc.stderr.toString()).toBe("");
        const host = Bun.spawnSync([binary], { stdin: Buffer.from(input) }).stdout.toString("latin1");
        expect(ours).toBe(host);
        expect(ours).toMatch(/SCREEN [0-9A-F]{4} TURN \d+\r\n[^]*LEVEL [2-9]/); // got past level 1
    } finally {
        rmSync(dir, { recursive: true });
    }
});
