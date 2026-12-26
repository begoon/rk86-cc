import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { exec } from "./util.ts";

const example = (name: string) => exec(readFileSync(`${import.meta.dir}/../examples/${name}.c`, "utf8"));

test("hello", () => expect(example("hello").out).toBe("\r\nHELLO, WORLD!\r\npriwet, mir!\r\n"));
test("sieve", () => expect(example("sieve").out).toBe("\r\n1899 PRIMES\r\n"));
test("registers", () => expect(example("registers").out).toBe("\r\n50000 = 77 * 649 + 27\r\nSWAB 3412\r\n*\r\n"));
