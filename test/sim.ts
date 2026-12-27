// An 8080 for the tests, with stand-ins for the monitor routines. Every
// register a routine is declared to clobber is filled with garbage, so code
// that relies on more than the declaration promises fails.
export interface Run {
    out: string; // bytes sent to the console, as Latin-1
    hl: number;
    a: number;
    ticks: number;
    marks: number[]; // ticks at every character printed
    mem: Uint8Array;
    sp: number;
}

export class Cpu {
    m = new Uint8Array(65536);
    r = new Uint8Array(8); // b c d e h l - a
    f = { z: false, s: false, p: false, c: false, h: false };
    pc = 0;
    sp = 0;
    iff = false;
    ticks = 0;
    get hl() { return (this.r[4] << 8) | this.r[5]; }
    set hl(v: number) { this.setPair(2, v); }
    pair(n: number) { return n === 3 ? this.sp : (this.r[n * 2] << 8) | this.r[n * 2 + 1]; }
    setPair(n: number, v: number) {
        v &= 0xffff;
        if (n === 3) this.sp = v;
        else (this.r[n * 2] = v >> 8), (this.r[n * 2 + 1] = v & 255);
    }
    get(n: number) { return n === 6 ? this.m[this.hl] : this.r[n]; }
    set(n: number, v: number) { n === 6 ? (this.m[this.hl] = v) : (this.r[n] = v); }
    word(a: number) { return this.m[a & 0xffff] | (this.m[(a + 1) & 0xffff] << 8); }
    setWord(a: number, v: number) { (this.m[a & 0xffff] = v & 255), (this.m[(a + 1) & 0xffff] = (v >> 8) & 255); }
    push(v: number) { this.sp = (this.sp - 2) & 0xffff; this.setWord(this.sp, v); }
    pop() { const v = this.word(this.sp); this.sp = (this.sp + 2) & 0xffff; return v; }
    zsp(v: number) {
        v &= 255;
        this.f.z = v === 0;
        this.f.s = v > 127;
        let p = v ^ (v >> 4);
        p ^= p >> 2;
        this.f.p = ((p ^ (p >> 1)) & 1) === 0;
    }
    alu(op: number, v: number) {
        const a = this.r[7];
        const c = this.f.c ? 1 : 0;
        let x: number;
        switch (op) {
            case 0: case 1: x = a + v + (op ? c : 0); this.f.h = (a & 15) + (v & 15) + (op ? c : 0) > 15; this.f.c = x > 255; break;
            case 2: case 3: case 7: x = a - v - (op === 3 ? c : 0); this.f.h = (a & 15) - (v & 15) - (op === 3 ? c : 0) >= 0; this.f.c = x < 0; break;
            case 4: x = a & v; this.f.c = false; break;
            case 5: x = a ^ v; this.f.c = false; break;
            default: x = a | v; this.f.c = false;
        }
        this.zsp(x);
        if (op !== 7) this.r[7] = x & 255;
    }
    test(n: number) {
        const { z, c, p, s } = this.f;
        return [!z, z, !c, c, !p, p, !s, s][n];
    }
    step() {
        const op = this.m[this.pc];
        const imm = () => this.m[(this.pc + 1) & 0xffff];
        const imm16 = () => this.word(this.pc + 1);
        const d = (op >> 3) & 7;
        const s = op & 7;
        const rp = (op >> 4) & 3;
        const { r, f } = this;
        let len = 1;
        let t = 4;
        if (op >= 0x40 && op < 0x80) {
            if (op === 0x76) throw new Error("HLT");
            this.set(d, this.get(s));
            t = d === 6 || s === 6 ? 7 : 5;
        } else if (op >= 0x80 && op < 0xc0) {
            this.alu(d, this.get(s));
            t = s === 6 ? 7 : 4;
        } else if (op < 0x40) {
            switch (op & 15) {
                case 1: this.setPair(rp, imm16()); len = 3; t = 10; break;
                case 9: { const v = this.hl + this.pair(rp); f.c = v > 0xffff; this.hl = v; t = 10; break; }
                case 3: this.setPair(rp, this.pair(rp) + 1); t = 5; break;
                case 11: this.setPair(rp, this.pair(rp) - 1); t = 5; break;
                case 2:
                    if (rp < 2) this.m[this.pair(rp)] = r[7], (t = 7);
                    else if (rp === 2) this.setWord(imm16(), this.hl), (len = 3), (t = 16);
                    else this.m[imm16()] = r[7], (len = 3), (t = 13);
                    break;
                case 10:
                    if (rp < 2) r[7] = this.m[this.pair(rp)], (t = 7);
                    else if (rp === 2) this.hl = this.word(imm16()), (len = 3), (t = 16);
                    else r[7] = this.m[imm16()], (len = 3), (t = 13);
                    break;
                default:
                    if (s === 4 || s === 5) {
                        const v = (this.get(d) + (s === 4 ? 1 : -1)) & 255;
                        this.set(d, v);
                        this.zsp(v);
                        t = d === 6 ? 10 : 5;
                    } else if (s === 6) this.set(d, imm()), (len = 2), (t = d === 6 ? 10 : 7);
                    else if (op === 0) t = 4;
                    else if (s === 7) {
                        const a = r[7];
                        const c = f.c ? 1 : 0;
                        if (d === 0) (f.c = a > 127), (r[7] = (a << 1) | (a >> 7));
                        else if (d === 1) (f.c = !!(a & 1)), (r[7] = (a >> 1) | (a << 7));
                        else if (d === 2) (f.c = a > 127), (r[7] = (a << 1) | c);
                        else if (d === 3) (f.c = !!(a & 1)), (r[7] = (a >> 1) | (c << 7));
                        else if (d === 4) throw new Error("DAA is not simulated");
                        else if (d === 5) r[7] = ~a;
                        else if (d === 6) f.c = true;
                        else f.c = !f.c;
                    } else throw new Error(`bad opcode ${op.toString(16)} at ${this.pc.toString(16)}`);
            }
        } else {
            const next = this.pc + 3;
            if (s === 0) {
                t = 5;
                if (this.test(d)) return (this.pc = this.pop()), void (this.ticks += 11);
            } else if (s === 2) {
                t = 10;
                len = 3;
                if (this.test(d)) return (this.pc = imm16()), void (this.ticks += 10);
            } else if (s === 4) {
                t = 11;
                len = 3;
                if (this.test(d)) {
                    const to = imm16();
                    this.push(next);
                    this.pc = to;
                    this.ticks += 17;
                    return;
                }
            } else if (s === 6) this.alu(d, imm()), (len = 2), (t = 7);
            else if (s === 5 && !(op & 8)) {
                t = 11;
                this.push(rp === 3 ? (r[7] << 8) | (f.s ? 128 : 0) | (f.z ? 64 : 0) | (f.h ? 16 : 0) | (f.p ? 4 : 0) | 2 | (f.c ? 1 : 0) : this.pair(rp));
            } else if (s === 1 && !(op & 8)) {
                t = 10;
                const v = this.pop();
                if (rp === 3) {
                    r[7] = v >> 8;
                    f.s = !!(v & 128);
                    f.z = !!(v & 64);
                    f.h = !!(v & 16);
                    f.p = !!(v & 4);
                    f.c = !!(v & 1);
                } else this.setPair(rp, v);
            } else if (op === 0xc3) return (this.pc = imm16()), void (this.ticks += 10);
            else if (op === 0xc9) return (this.pc = this.pop()), void (this.ticks += 10);
            else if (op === 0xcd) {
                const to = imm16();
                this.push(next);
                this.pc = to;
                this.ticks += 17;
                return;
            } else if (op === 0xe9) return (this.pc = this.hl), void (this.ticks += 5);
            else if (op === 0xeb) { const v = this.pair(1); this.setPair(1, this.hl); this.hl = v; }
            else if (op === 0xe3) { const v = this.word(this.sp); this.setWord(this.sp, this.hl); this.hl = v; t = 18; }
            else if (op === 0xf9) this.sp = this.hl, (t = 5);
            else if (op === 0xf3 || op === 0xfb) this.iff = op === 0xfb;
            else throw new Error(`bad opcode ${op.toString(16)} at ${this.pc.toString(16)}`);
        }
        this.pc = (this.pc + len) & 0xffff;
        this.ticks += t;
    }
}

// The tape starts empty; what a program writes it can read back.
export function run(code: Uint8Array, start = 0, input = "", limit = 60_000_000): Run {
    const cpu = new Cpu();
    cpu.m.fill(0xa5); // uninitialized memory holds garbage
    cpu.m.set(code, start);
    cpu.r.fill(0x5a);
    cpu.pc = start;
    cpu.sp = 0x76cf;
    let out = "";
    const keys = [...input];
    const marks: number[] = [];
    const tape: number[] = [];
    let junk = 0x37;
    const trash = (regs: string) => {
        for (const x of regs) cpu.r["bcdehl-a".indexOf(x)] = junk = (junk * 5 + 1) & 255;
        cpu.f.c = !!(junk & 4);
        cpu.f.z = !!(junk & 8);
        cpu.f.s = !!(junk & 16);
    };
    while (cpu.pc !== 0xf86c) {
        if (cpu.pc >= 0xf800) {
            const { r } = cpu;
            switch (cpu.pc) {
                case 0xf803: {
                    const k = keys.shift();
                    if (k === undefined) throw new Error("out of input");
                    trash("");
                    r[7] = k.charCodeAt(0);
                    break;
                }
                case 0xf806: {
                    if (r[7] === 0xff) while (tape.length && tape.shift() !== 0xe6);
                    const byte = tape.shift();
                    if (byte === undefined) throw new Error("the tape has run out");
                    trash("");
                    r[7] = byte;
                    break;
                }
                case 0xf80c: tape.push(r[1]); trash(""); break;
                case 0xf82d: trash("a"); break;
                case 0xf809: marks.push(cpu.ticks); out += String.fromCharCode(r[1]); trash(""); break;
                case 0xf812: trash(""); r[7] = keys.length ? 255 : 0; break;
                case 0xf815: out += r[7].toString(16).toUpperCase().padStart(2, "0"); trash("ac"); break;
                case 0xf818: for (let p = cpu.hl; cpu.m[p]; p++) out += String.fromCharCode(cpu.m[p]); trash("achl"); break;
                case 0xf81e: trash(""); cpu.hl = 0x0507; break;
                case 0xf830: trash(""); cpu.hl = 0x75ff; break;
                case 0xf82a: {
                    let lo = 0, hi = 0;
                    const end = cpu.pair(1);
                    for (let p = cpu.hl; ; p++) {
                        lo += cpu.m[p];
                        const c = lo > 255 ? 1 : 0;
                        lo &= 255;
                        if (p === end) break;
                        hi = (hi + cpu.m[p] + c) & 255;
                    }
                    trash("ahl");
                    cpu.setPair(0, (hi << 8) | lo);
                    break;
                }
                default: throw new Error(`call of ${cpu.pc.toString(16)}`);
            }
            cpu.pc = cpu.pop();
            continue;
        }
        cpu.step();
        if (cpu.ticks > limit) throw new Error(`still running at ${cpu.pc.toString(16)}; output: ${out.slice(0, 200)}`);
    }
    return { out, marks, hl: cpu.hl, a: cpu.r[7], ticks: cpu.ticks, mem: cpu.m, sp: cpu.sp };
}
