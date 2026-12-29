// rk86-cc browser playground: the compiler runs in the page and recompiles
// as you type. Built from the c8080-js playground.
import { CError, compile, type Output } from "../src/compiler.ts";
import type { SourceReader } from "../src/preprocessor.ts";
import { errorLine } from "./error-line.ts";
import { highlightAsm, highlightC } from "./highlight.ts";

import assertH from "../lib/assert.h" with { type: "text" };
import ctypeH from "../lib/ctype.h" with { type: "text" };
import limitsH from "../lib/limits.h" with { type: "text" };
import rk86H from "../lib/rk86.h" with { type: "text" };
import stdargH from "../lib/stdarg.h" with { type: "text" };
import stdboolH from "../lib/stdbool.h" with { type: "text" };
import stddefH from "../lib/stddef.h" with { type: "text" };
import stdintH from "../lib/stdint.h" with { type: "text" };
import stdioH from "../lib/stdio.h" with { type: "text" };
import stdlibH from "../lib/stdlib.h" with { type: "text" };
import stringH from "../lib/string.h" with { type: "text" };

import folio from "../examples/folio.c" with { type: "text" };
import hello from "../examples/hello.c" with { type: "text" };
import lantern from "../examples/lantern.c" with { type: "text" };
import registers from "../examples/registers.c" with { type: "text" };
import sieve from "../examples/sieve.c" with { type: "text" };
import snake from "../examples/snake.c" with { type: "text" };
import tally from "../examples/tally.c" with { type: "text" };

const headers: Record<string, string> = {
    "assert.h": assertH, "ctype.h": ctypeH, "limits.h": limitsH, "rk86.h": rk86H, "stdarg.h": stdargH, "stdbool.h": stdboolH, "stddef.h": stddefH,
    "stdint.h": stdintH, "stdio.h": stdioH, "stdlib.h": stdlibH, "string.h": stringH,
};
const examples: Record<string, string> = { hello, snake, lantern, tally, folio, sieve, registers };

// Only the library is reachable: the program is one file.
const reader: SourceReader = {
    read(name) {
        const text = headers[name];
        return text === undefined ? undefined : { file: `/lib/${name}`, text };
    },
};

type Result = { output: Output | null; error: string | null; errorLine: number | null; ms: number };

function build(source: string): Result {
    const t0 = performance.now();
    try {
        const output = compile(source, "source.c", { reader });
        return { output, error: null, errorLine: null, ms: performance.now() - t0 };
    } catch (e) {
        // "source.c:3: error: ...", as on the command line
        return { output: null, error: e instanceof CError ? e.toString() : (e as Error).message, errorLine: errorLine(source, "source.c", e), ms: performance.now() - t0 };
    }
}

const hex2 = (n: number) => n.toString(16).padStart(2, "0").toUpperCase();
const hex4 = (n: number) => n.toString(16).padStart(4, "0").toUpperCase();

function dump(bytes: Uint8Array, origin: number): string {
    const lines: string[] = [];
    for (let i = 0; i < bytes.length; i += 16) {
        const row = [...bytes.slice(i, i + 16)];
        const text = row.map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : ".")).join("");
        lines.push(`${hex4(origin + i)}  ${row.map(hex2).join(" ").padEnd(47)}  ${text}`);
    }
    return lines.join("\n");
}

const STORAGE_KEY = "rk86cc-playground-source";
const THEME_KEY = "rk86cc-playground-theme";
type Theme = "dark" | "light";

function loadTheme(): Theme {
    try {
        return localStorage.getItem(THEME_KEY) === "light" ? "light" : "dark";
    } catch {
        return "dark";
    }
}
function saveTheme(theme: Theme): void {
    try {
        localStorage.setItem(THEME_KEY, theme);
    } catch {}
}
const applyTheme = (theme: Theme) => document.body.classList.toggle("theme-light", theme === "light");

// Waits for a pause in typing; a program that takes long to compile waits longer.
function debounce(fn: () => void, ms: () => number): () => void {
    let handle: ReturnType<typeof setTimeout> | null = null;
    return () => {
        if (handle !== null) clearTimeout(handle);
        handle = setTimeout(fn, ms());
    };
}

function toBase64(bytes: Uint8Array): string {
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s);
}

// The public emulator, unless conf.js names one on the same origin
// (window.rk86ccEmulatorUrl = "../"), which can take any size of program
// through localStorage instead of the URL.
const EMULATOR_URL = (window as unknown as { rk86ccEmulatorUrl?: string }).rk86ccEmulatorUrl ?? "https://rk86.ru/index.html";

// The emulator reads and deletes "<prefix><id>" once it opens with ?handoff=<id>.
const HANDOFF_PREFIX = "rk86cc-handoff:";
const HANDOFF_TTL_MS = 60 * 60 * 1000;

function sweepStaleHandoffs(): void {
    try {
        const now = Date.now();
        for (let i = localStorage.length - 1; i >= 0; i--) {
            const key = localStorage.key(i);
            if (!key?.startsWith(HANDOFF_PREFIX)) continue;
            try {
                const { ts } = JSON.parse(localStorage.getItem(key) ?? "{}") as { ts?: number };
                if (!ts || now - ts > HANDOFF_TTL_MS) localStorage.removeItem(key);
            } catch {
                localStorage.removeItem(key);
            }
        }
    } catch {}
}

const newHandoffId = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`;

function init(): void {
    const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
    const sourceElement = element<HTMLTextAreaElement>("source");
    const colorsElement = element<HTMLPreElement>("source-colors").firstElementChild as HTMLElement;
    const asmElement = element<HTMLPreElement>("asm");
    const errorLineElement = element<HTMLDivElement>("error-line");
    const errorElement = element<HTMLDivElement>("error");
    const statusElement = element<HTMLDivElement>("status");
    const bytesElement = element<HTMLPreElement>("bytes");
    const runButton = element<HTMLButtonElement>("run");
    const downloadButton = element<HTMLButtonElement>("download");
    const downloadFormat = element<HTMLSelectElement>("download-format");
    const exampleSelect = element<HTMLSelectElement>("example");
    const resetButton = element<HTMLButtonElement>("reset");
    const themeButton = element<HTMLButtonElement>("theme");
    const confirmModal = element<HTMLDivElement>("confirm-modal");
    const confirmMessage = element<HTMLParagraphElement>("confirm-message");
    const confirmOk = element<HTMLButtonElement>("confirm-ok");
    const confirmCancel = element<HTMLButtonElement>("confirm-cancel");

    let confirmResolver: ((ok: boolean) => void) | null = null;
    const askConfirm = (message: string): Promise<boolean> => {
        confirmMessage.textContent = message;
        confirmModal.hidden = false;
        confirmOk.focus();
        return new Promise((resolve) => (confirmResolver = resolve));
    };
    const closeConfirm = (result: boolean): void => {
        confirmModal.hidden = true;
        const resolve = confirmResolver;
        confirmResolver = null;
        resolve?.(result);
    };
    confirmOk.addEventListener("click", () => closeConfirm(true));
    confirmCancel.addEventListener("click", () => closeConfirm(false));
    confirmModal.addEventListener("click", (e) => e.target === confirmModal && closeConfirm(false));
    window.addEventListener("keydown", (e) => {
        if (confirmModal.hidden) return;
        if (e.key === "Escape") closeConfirm(false);
        if (e.key === "Enter") closeConfirm(true);
    });

    // The editor is transparent over a coloured copy of its text, which
    // follows its scrolling.
    const follow = (): void => {
        colorsElement.style.transform = `translate(${-sourceElement.scrollLeft}px, ${-sourceElement.scrollTop}px)`;
        errorLineElement.style.transform = `translateY(${-sourceElement.scrollTop}px)`;
    };
    const paint = (): void => {
        colorsElement.innerHTML = highlightC(sourceElement.value) + "\n";
        follow();
    };
    sourceElement.addEventListener("scroll", follow);

    applyTheme(loadTheme());
    themeButton.addEventListener("click", () => {
        const next: Theme = document.body.classList.contains("theme-light") ? "dark" : "light";
        applyTheme(next);
        saveTheme(next);
    });

    const replaceSource = async (text: string, what: string): Promise<void> => {
        if (sourceElement.value !== text && !(await askConfirm(`Replace the editor contents with ${what}? Your current edits will be lost.`))) return;
        sourceElement.value = text;
        paint();
        run();
        sourceElement.focus();
    };
    resetButton.addEventListener("click", () => void replaceSource(examples.hello!, "the hello example"));
    for (const name of Object.keys(examples)) {
        const option = document.createElement("option");
        option.value = name;
        option.textContent = `${name}.c`;
        exampleSelect.append(option);
    }
    exampleSelect.addEventListener("change", async () => {
        const name = exampleSelect.value;
        exampleSelect.value = "";
        if (name) await replaceSource(examples[name]!, `examples/${name}.c`);
    });

    let latest: Result | null = null;

    const save = (filename: string, data: BlobPart, type = "application/octet-stream"): void => {
        const url = URL.createObjectURL(new Blob([data], { type }));
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    };

    downloadButton.addEventListener("click", () => {
        const format = downloadFormat.value;
        const name = "rk86cc-playground";
        if (format === "c") return save(`${name}.c`, sourceElement.value, "text/plain");
        const output = latest?.output;
        if (!output) return;
        if (format === "asm") return save(`${name}.asm`, output.asm, "text/plain");
        if (format === "lst") return save(`${name}.lst`, output.listing(), "text/plain");
        if (format === "bin" || format === "rk" || format === "rkr" || format === "pki" || format === "gam") save(`${name}.${format}`, output.file(format) as BlobPart);
    });

    sourceElement.value = localStorage.getItem(STORAGE_KEY) ?? examples.hello!;

    runButton.addEventListener("click", () => {
        const output = latest?.output;
        if (!output) return;
        const dataUrl = `data:;name=rk86cc-playground.rk;base64,${toBase64(output.file("rk"))}`;
        const target = new URL(EMULATOR_URL, location.href);
        if (target.origin === location.origin) {
            sweepStaleHandoffs();
            const id = newHandoffId();
            try {
                localStorage.setItem(HANDOFF_PREFIX + id, JSON.stringify({ ts: Date.now(), url: dataUrl }));
            } catch (e) {
                alert(`localStorage is unavailable, so the program cannot go to the emulator: ${(e as Error).message}`);
                return;
            }
            target.searchParams.set("handoff", id);
        } else target.searchParams.set("run", dataUrl);
        window.open(target.toString(), "_blank", "noopener");
    });

    const run = (): void => {
        const result = build(sourceElement.value);
        latest = result;
        const { output, error } = result;
        if (output) asmElement.innerHTML = highlightAsm(output.asm);
        else asmElement.textContent = "(no output)";
        const warnings = output?.warnings ?? [];
        errorElement.textContent = error ?? warnings.join("\n");
        errorLineElement.hidden = result.errorLine === null;
        errorLineElement.style.setProperty("--line", String(result.errorLine ?? 1));
        errorElement.hidden = !error && warnings.length === 0;
        errorElement.classList.toggle("warning", !error);
        const parts = [`${result.ms.toFixed(1)} ms`];
        if (output) parts.push(`${output.code.length} bytes, ${hex4(output.start)}h–${hex4(output.start + output.code.length - 1)}h, variables up to ${hex4(output.end - 1)}h`);
        if (warnings.length) parts.push(`${warnings.length} warning${warnings.length === 1 ? "" : "s"}`);
        statusElement.textContent = parts.join(" · ");
        bytesElement.textContent = output ? dump(output.code, output.start) : "";
        bytesElement.hidden = !output;
        runButton.disabled = !output;
        localStorage.setItem(STORAGE_KEY, sourceElement.value);
    };

    const later = debounce(run, () => Math.max(150, latest?.ms ?? 0));
    sourceElement.addEventListener("input", () => {
        paint();
        later();
    });
    paint();
    run();
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
else init();
