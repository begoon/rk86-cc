// Helpers for operations the 8080 has no instructions for. Each entry lists
// the helpers it needs; the register contracts are in codegen.ts.
export const runtime: Record<string, { needs?: string[]; code: string }> = {
    // HL = HL * DE
    __mul: {
        code: `
    push b
    mov  b, h
    mov  c, l
    lxi  h, 0
    mov  a, b
    ora  a
    cnz  __mul_byte
    mov  a, c
    call __mul_byte
    pop  b
    ret
__mul_byte:
    mvi  b, 8
@next:
    dad  h
    add  a
    jnc  @skip
    dad  d
@skip:
    dcr  b
    jnz  @next
    ret`,
    },
    // HL = A * DE, destroys DE
    __mul8: {
        code: `
    lxi  h, 0
@next:
    ora  a
    rar
    jnc  @skip
    dad  d
@skip:
    rz
    xchg
    dad  h
    xchg
    jmp  @next`,
    },
    // HL = HL / DE, DE = HL % DE
    __udiv: {
        code: `
    push b
    mov  b, d
    mov  c, e
    lxi  d, 0
    mvi  a, 16
    inr  h
    dcr  h
    jnz  @next
    mov  h, l
    mov  l, d
    mvi  a, 8
@next:
    push psw
    dad  h
    mov  a, e
    ral
    mov  e, a
    mov  a, d
    ral
    mov  d, a
    jc   @fits
    mov  a, e
    sub  c
    mov  a, d
    sbb  b
    jc   @skip
@fits:
    mov  a, e
    sub  c
    mov  e, a
    mov  a, d
    sbb  b
    mov  d, a
    inr  l
@skip:
    pop  psw
    dcr  a
    jnz  @next
    pop  b
    ret`,
    },
    // HL = HL / DE, signed
    __sdiv: {
        needs: ["__udiv", "__sabs"],
        code: `
    mov  a, h
    xra  d
    push psw
    call __sabs
    call __udiv
    pop  psw
    rp
    jmp  __neg`,
    },
    // HL = HL % DE, signed: the sign of the dividend
    __smod: {
        needs: ["__udiv", "__sabs"],
        code: `
    mov  a, h
    ora  a
    push psw
    call __sabs
    call __udiv
    xchg
    pop  psw
    rp
    jmp  __neg`,
    },
    __sabs: {
        code: `
    mov  a, h
    ora  a
    cm   __neg
    mov  a, d
    ora  a
    rp
    xchg
    call __neg
    xchg
    ret
__neg:
    dcx  h
    mov  a, h
    cma
    mov  h, a
    mov  a, l
    cma
    mov  l, a
    ret`,
    },
    // A = A / E, D = A % E
    __div8: {
        code: `
    push h
    mov  h, a
    mvi  l, 8
    mvi  d, 0
@next:
    mov  a, h
    add  a
    mov  h, a
    mov  a, d
    ral
    mov  d, a
    jc   @fits
    cmp  e
    jc   @skip
@fits:
    sub  e
    mov  d, a
    inr  h
@skip:
    dcr  l
    jnz  @next
    mov  a, h
    pop  h
    ret`,
    },
    // HL = HL << A
    __shl: {
        code: `
    ora  a
    rz
@next:
    dad  h
    dcr  a
    jnz  @next
    ret`,
    },
    // HL = HL >> A, unsigned
    __shr: {
        code: `
    ora  a
    rz
    mov  e, a
@next:
    ora  a
    mov  a, h
    rar
    mov  h, a
    mov  a, l
    rar
    mov  l, a
    dcr  e
    jnz  @next
    ret`,
    },
    // HL = HL >> A, signed
    __sar: {
        code: `
    ora  a
    rz
    mov  e, a
@next:
    mov  a, h
    ral
    mov  a, h
    rar
    mov  h, a
    mov  a, l
    rar
    mov  l, a
    dcr  e
    jnz  @next
    ret`,
    },
    // A = A << E
    __shl8: {
        code: `
    inr  e
@next:
    dcr  e
    rz
    add  a
    jmp  @next`,
    },
    // A = A >> E, unsigned
    __shr8: {
        code: `
    inr  e
@next:
    dcr  e
    rz
    ora  a
    rar
    jmp  @next`,
    },
    // CY = HL < DE, signed
    __scmp: {
        code: `
    mov  a, h
    xra  d
    jm   @differ
    mov  a, l
    sub  e
    mov  a, h
    sbb  d
    ret
@differ:
    mov  a, h
    ral
    ret`,
    },
    // copy BC bytes from DE to HL
    __copy: {
        code: `
    ldax d
    mov  m, a
    inx  h
    inx  d
    dcx  b
    mov  a, b
    ora  c
    jnz  __copy
    ret`,
    },
    __jump: { code: `\n    jmp  0` },
};
