// File access for the command line and the tests.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SourceReader } from "./preprocessor.ts";

export const libDir = join(dirname(fileURLToPath(import.meta.url)), "../lib");

export function fileReader(paths: string[] = []): SourceReader {
    return {
        read(name, from, system) {
            const dirs = [...(system ? [] : [dirname(from)]), ...paths, libDir];
            for (const d of dirs) {
                const file = resolve(d, name);
                if (existsSync(file)) return { file, text: readFileSync(file, "utf8") };
            }
        },
    };
}
