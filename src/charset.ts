// Source text -> Radio-86RK character codes (KOI-7 N2 plus block graphics).

const map = new Map<string, number>();
[..."ЮАБЦДЕФГХИЙКЛМНОПЯРСТУЖВЬЫЗШЭЩЧЪ"].forEach((c, n) => {
    map.set(c, 0x60 + n);
    map.set(c.toLowerCase(), 0x60 + n);
});
map.set("Ё", 0x65);
map.set("ё", 0x65);
const graphics: Record<string, number> = {
    "▘": 1, "▝": 2, "▀": 3, "▗": 4, "▚": 5, "▐": 6, "▜": 7, "✿": 9, "↑": 0x0b, "◀": 0x0e, "▼": 0x0f, "▖": 0x10, "▌": 0x11, "▞": 0x12,
    "▛": 0x13, "▄": 0x14, "▙": 0x15, "▟": 0x16, "█": 0x17, "│": 0x1b, "─": 0x1c, "▶": 0x1d, "⌐": 0x1e,
};
for (const [c, n] of Object.entries(graphics)) map.set(c, n);

export function encode(c: string, upper: boolean): number | undefined {
    const code = c.codePointAt(0)!;
    if (code < 0x80) return upper && c >= "a" && c <= "z" ? code - 0x20 : code;
    return map.get(c);
}
