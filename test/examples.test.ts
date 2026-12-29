import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "./sim.ts";
import { build, exec } from "./util.ts";

const example = (name: string) => exec(readFileSync(`${import.meta.dir}/../examples/${name}.c`, "utf8"));

test("hello", () => expect(example("hello").out).toBe("\r\nHELLO, WORLD!\r\npriwet, mir!\r\n"));
test("sieve", () => expect(example("sieve").out).toBe("\r\n1899 PRIMES\r\n"));
test("registers", () => expect(example("registers").out).toBe("\r\n50000 = 77 * 649 + 27\r\nSWAB 3412\r\n*\r\n"));

// The host C compiler builds the same source with test/host/rk86.h, and both
// must print the same for the same keys.
const hasCc = Bun.spawnSync(["cc", "--version"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
const dir = mkdtempSync(join(tmpdir(), "rk86-cc-examples-"));
afterAll(() => rmSync(dir, { recursive: true }));
function onBoth(name: string, defines: Record<string, string>): (input: string) => string {
    const file = `${import.meta.dir}/../examples/${name}.c`;
    const o = build(readFileSync(file, "utf8"), { defines });
    const binary = join(dir, name);
    const flags = Object.entries(defines).map(([k, v]) => `-D${k}=${v}`);
    const cc = Bun.spawnSync(["cc", "-funsigned-char", "-w", ...flags, "-I", `${import.meta.dir}/host`, "-o", binary, file], { stderr: "pipe" });
    expect(cc.stderr.toString()).toBe("");
    return (input) => {
        const ours = run(o.code, o.start, input, 400_000_000).out;
        const host = Bun.spawnSync([binary], { stdin: Buffer.from(input, "latin1") }).stdout.toString("latin1");
        expect(ours).toBe(host);
        return ours;
    };
}

// The computer plays: a demo, then no second game; with screen fingerprints.
test.skipIf(!hasCc)("lantern plays the same as on the host", () => {
    expect(onBoth("lantern", { DEMO_DELAY: "0" })("DN")).toMatch(/SCREEN [0-9A-F]{4} TURN \d+\r\n[^]*LEVEL [2-9]/); // got past level 1
}, 30_000);

// TRACE prints the whole screen after every command.
describe.skipIf(!hasCc)("tally does the same as on the host", () => {
    let tally: (input: string) => string;
    beforeAll(() => void (tally = onBoth("tally", { TRACE: "1" })), 30_000);
    const go = (ref: string) => `\tG${ref}\r`;
    // the last screen as lines
    const last = (keys: string) => tally(keys + "\tQ").match(/(?:[^\n]{64}\|\r\n){25}/g)!.at(-1)!.split("|\r\n").map((x) => x.trimEnd());
    const contents = (keys: string) => last(keys)[0];
    // what B1 shows with these formulas in B1, B2...
    const shows = (...cells: string[]) => last(cells.map((c, n) => go(`B${n + 1}`) + c + "\r").join("") + go("A20"))[3].slice(13).trim();

    test("the example: copied formulas, sums, a share of a fixed cell", () => {
        const rows = last("\tX").slice(3);
        expect(rows[3]).toBe(" 4  TRAIN             2     18.60     37.20     26.28");
        expect(rows[6]).toBe(" 7  ICE CREAM        12      0.40      4.80      3.39");
        expect(rows[8]).toBe(" 9  ALL                              141.50     99.98");
        expect(contents("\tX" + go("E7"))).toBe("E7  =D7*100/D$9");
    });
    test("both delete keys work while typing", () => expect(contents("AX\x08BY\x7fC\r")).toBe("A1  ABC"));
    test("arithmetic", () => {
        expect(shows("=1+2*3-(4-6)/4")).toBe("7.50");
        expect(shows("=-10/3")).toBe("-3.33");
        expect(shows("=1234.56*78.9")).toBe("97406.78");
        expect(shows("=9999999/0.01")).toBe("#TOO BIG");
        expect(shows("=IF(B2=0,0,1/B2)")).toBe("0");
        expect(shows("=1/B2")).toBe("#DIV/0");
        expect(shows("=MAX(B2:B4)-MIN(B2:B4)+COUNT(B2:B4)", "4", "-2.5", "7.25")).toBe("12.75");
        expect(shows("=AVG(B2:B4)+ABS(B3)+INT(B4)", "4", "-2.5", "7.25")).toBe("12.41");
        expect(shows("=1+")).toBe("#SYNTAX");
    });
    test("a circle is found, and a long chain is not one", () => {
        expect(shows("=B2", "=B3+1", "=B1")).toBe("#CYCLE");
        const chain = Array.from({ length: 59 }, (_, k) => `=B${k + 2}+1\r`).join("");
        expect(last(go("B1") + chain.replaceAll("\r", "\r\x1a") + "5\r" + "\x0c")[3].slice(14).trim()).toBe("64");
    });
    test("inserting and deleting rows move the references", () => {
        expect(contents("\tX" + go("A5") + "\tI" + go("D10"))).toBe("D10 =SUM(D4:D8)");
        expect(contents("\tX" + go("A5") + "\tD" + go("E4"))).toBe("E4  =D4*100/D$8");
        expect(contents("\tX" + go("A4") + "\tD" + go("D8"))).toBe("D8  =SUM(#:D6)");
    });
    test("an edit redraws every row that it changes", () => {
        // going to the last row and back draws the whole screen again
        const fresh = go("A60") + go("A1");
        const edits: Record<string, string> = {
            "a number that others use": "\tX" + go("B4") + "9\r",
            "a formula that turns into an error": "\tX" + go("D9") + "=1/0\r",
            "a cell emptied": "\tX" + go("C5") + "\x1f",
            "a circle closed": go("B1") + "=B5\r" + go("B5") + "=B9\r" + go("B9") + "=B1\r",
            "a circle opened": go("B1") + "=B5\r" + go("B5") + "=B9\r" + go("B9") + "=B1\r3\r",
        };
        for (const [name, keys] of Object.entries(edits)) expect([name, ...last(keys + "\x0c")]).toEqual([name, ...last(keys + fresh)]);
    });
    test("formulas in the last rows are found after rows come and go", () => {
        // B59 is a formula of B1; then B1 changes
        const low = go("B59") + "=B1+1\r";
        const at = (keys: string, ref: string) => last(low + keys + go("B1") + "5\r" + go(ref)).find((x) => x.startsWith(ref.slice(1)))?.slice(4).replace(/[[\]]/g, "").trim();
        expect(at("", "A59")).toBe("6");
        expect(at(go("A30") + "\tI", "A60")).toBe("6");
        expect(at(go("A30") + "\tD", "A58")).toBe("6");
        expect(at(go("A60") + "1\r\x1f" + go("A30") + "\tI", "A60")).toBe("6"); // a last row that was in use once
        expect(at("\tN" + low, "A59")).toBe("6");
    });
    test("a sheet comes back from the tape", () => expect(last("\tX\tS \tN\tL")).toEqual(last("\tX").with(1, "LOADED.")));
});

describe.skipIf(!hasCc)("folio does the same as on the host", () => {
    let folio: (input: string) => string;
    beforeAll(() => void (folio = onBoth("folio", { TRACE: "1" })), 30_000);
    const ctrl = (c: string) => String.fromCharCode(c.charCodeAt(0) - 64);
    // the last screen as lines: the status, the messages, the text
    const last = (keys: string) => folio(keys + "\tQY").match(/(?:[^\n]{64}\|\r\n){25}/g)!.at(-1)!.split("|\r\n").map((x) => x.trimEnd());
    const text = (keys: string) => last(keys).slice(2, 24).join("\n").trimEnd();
    const example = "\tE";

    test("typing, rubbing out, new lines that keep the indent", () => {
        expect(text("ONE\r  TWO\rTHREX\x7fE")).toBe("ONE\n  TWO\n  THREE");
        expect(text("ONE\rTWO\x19\x1f")).toBe("ONETWO");
        expect(last("ABC\rDE")[0]).toBe("UNTITLED        *LINE 2/2  COLUMN 3  FREE 9994");
    });
    test("undoing goes back to the start", () => {
        expect(text("ONE TWO\x7f\x7f\x7f" + ctrl("U"))).toBe("ONE TWO");
        expect(text("ONE TWO\x7f\x7f\x7f" + ctrl("U") + ctrl("U"))).toBe("");
        const changes = ctrl("K") + "NEW\r" + ctrl("T") + "\tRE\rOO\r" + "\x1a\x1a\tJ\tM\x1a\tX";
        expect(text(example + changes)).not.toBe(text(example));
        expect(text(example + changes + ctrl("U").repeat(12))).toBe(text(example));
    });
    test("finding and replacing", () => {
        expect(last(example + "\tFBOOK\r")[0]).toBe("UNTITLED         LINE 3/11  COLUMN 34  FREE 9661");
        expect(last(example + "\tFBOOK\r" + ctrl("F"))[0]).toContain("LINE 8/");
        expect(last(example + "\tFBOOK\r" + ctrl("F") + ctrl("F"))[1]).toBe("FROM THE START.");
        expect(last("A-B-C\r-D\tR-\r+++\r").slice(1, 4)).toEqual(["3 REPLACED.", "A+++B+++C", "+++D"]);
        expect(text("A-B-C\r-D\tR-\r\r")).toBe("ABC\nD");
    });
    test("cutting, pasting and filling", () => {
        expect(text("ONE\rTWO\r\x0c" + ctrl("B") + "\x1a\tX\x1a" + ctrl("V"))).toBe("TWO\nONE");
        expect(text("AA  BB\rCC\r\rDD\x0c\tJ")).toBe("AA BB CC\n\nDD");
        const words = Array.from({ length: 30 }, (_, k) => "W".repeat(1 + (k * 7) % 11));
        const filled = text(words.join(" ") + "\tJ").split("\n");
        expect(filled.join(" ")).toBe(words.join(" "));
        filled.forEach((x, k) => expect(x.length <= 60 && (k + 1 === filled.length || x.length + 1 + filled[k + 1].split(" ")[0].length > 60)).toBe(true));
    });
    test("a long line moves sideways", () => expect(text("A".repeat(60) + "BCDEFGH")).toBe("A".repeat(28) + "BCDEFGH"));
    test("every changed line is drawn", () => {
        const change = "ONE\rTWO\rONE\tRO\r00\r";
        for (const keys of [change, change + ctrl("U")]) expect(text(keys)).toBe(text(keys + "\x0c" + "\r\x7f"));
    });
    test("a text comes back from the tape", () => {
        const big = example + "\x0c\tM\tG99\r\tC" + ctrl("V").repeat(7);
        const loaded = last(big + "\tS\x1fBOOK\r \tL");
        expect(loaded.slice(0, 2)).toEqual(["BOOK             LINE 1/81  COLUMN 1  FREE 7288", "LOADED."]);
        expect(loaded.slice(2)).toEqual(last(big + "\x0c").slice(2));
    });
    test("no more fits than there is room for", () => expect(last(example + "\x0c\tM\tG99\r\tC" + ctrl("V").repeat(40))[1]).toBe("NO ROOM LEFT."));
});
