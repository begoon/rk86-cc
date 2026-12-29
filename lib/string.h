#pragma once
#include <stddef.h>

void *memcpy(void *to, const void *from, unsigned n) __naked __clobbers(a, bc, de) {
    asm {
        ; HL = to, DE = from, BC = n
        push h
        mov  a, b
        ora  c
        jz   done
        mov  a, c       ; C bytes, then B passes of 256
        ora  a
        jz   next
        inr  b
    next:
        ldax d
        mov  m, a
        inx  d
        inx  h
        dcr  c
        jnz  next
        dcr  b
        jnz  next
    done:
        pop  h
        ret
    }
}
void *memmove(void *to, const void *from, unsigned n) __naked __clobbers(a, bc, de) {
    asm {
        mov  a, l       ; CY = to < from
        sub  e
        mov  a, h
        sbb  d
        jc   _memcpy
        push h
        dad  b          ; from the end backwards
        xchg
        dad  b
        xchg
        mov  a, b
        ora  c
        jz   done
        mov  a, c       ; C bytes, then B passes of 256
        ora  a
        jz   next
        inr  b
    next:
        dcx  d
        dcx  h
        ldax d
        mov  m, a
        dcr  c
        jnz  next
        dcr  b
        jnz  next
    done:
        pop  h
        ret
    }
}
void *memset(void *to, char value, unsigned n) __naked __clobbers(a, bc, de) {
    asm {
        ; HL = to, A = value, DE = n
        push h
        mov  c, a
        mov  a, d
        ora  e
        jz   done
        mov  b, e       ; E bytes, then D passes of 256
        mov  a, e
        ora  a
        jz   next
        inr  d
    next:
        mov  m, c
        inx  h
        dcr  b
        jnz  next
        dcr  d
        jnz  next
    done:
        pop  h
        ret
    }
}
int memcmp(const void *a, const void *b, unsigned n) {
    const char *p = a, *q = b;
    for (; n; n--, p++, q++)
        if (*p != *q) return *p - *q;
    return 0;
}
unsigned strlen(const char *s) __naked __clobbers(a, de, hl) {
    asm {
        lxi  d, -1
    next:
        mov  a, m
        inx  h
        inx  d
        ora  a
        jnz  next
        xchg
        ret
    }
}
char *strcpy(char *to, const char *from) __naked __clobbers(a, de) {
    asm {
        push h
    next:
        ldax d
        mov  m, a
        inx  d
        inx  h
        ora  a
        jnz  next
        pop  h
        ret
    }
}
int strcmp(const char *a, const char *b) __naked __clobbers(a, de, hl) {
    asm {
    next:
        ldax d
        cmp  m
        jnz  differ
        inx  h
        inx  d
        ora  a
        jnz  next
        lxi  h, 0
        ret
    differ:
        lxi  h, 1       ; CY = *b < *a
        rc
        dcx  h
        dcx  h
        ret
    }
}
char *strcat(char *to, const char *from) {
    char *p = to;
    while (*p) p++;
    strcpy(p, from);
    return to;
}
char *strchr(const char *s, char c) {
    for (;; s++) {
        if (*s == c) return (char *)s;
        if (!*s) return NULL;
    }
}
char *strncpy(char *to, const char *from, size_t n) {
    char *p = to;
    for (; n && *from; n--) *p++ = *from++;
    for (; n; n--) *p++ = 0;
    return to;
}
int strncmp(const char *a, const char *b, size_t n) {
    for (; n; n--, a++, b++) {
        if (*a != *b) return *a - *b;
        if (!*a) break;
    }
    return 0;
}
char *strrchr(const char *s, char c) {
    const char *found = NULL;
    for (;; s++) {
        if (*s == c) found = s;
        if (!*s) return (char *)found;
    }
}
char *strstr(const char *s, const char *word) {
    char first = *word, c;
    size_t n;
    if (!first) return (char *)s;
    word++;
    n = strlen(word);
    for (; (c = *s); s++)
        if (c == first && !strncmp(s + 1, word, n)) return (char *)s;
    return NULL;
}
void *memchr(const void *s, char c, size_t n) __naked __clobbers(a, bc, de) {
    asm {
        ; HL = s, A = c, DE = n
        mov  c, a
        mov  a, d
        ora  e
        jz   none
        mov  b, e       ; E bytes, then D passes of 256
        mov  a, e
        ora  a
        mov  a, c
        jz   next
        inr  d
    next:
        cmp  m
        rz
        inx  h
        dcr  b
        jnz  next
        dcr  d
        jnz  next
    none:
        lxi  h, 0
        ret
    }
}
char *strncat(char *to, const char *from, size_t n) {
    char *p = to;
    while (*p) p++;
    for (; n && *from; n--) *p++ = *from++;
    *p = 0;
    return to;
}
size_t strcspn(const char *s, const char *set) {
    const char *p = s;
    while (*p && !strchr(set, *p)) p++;
    return p - s;
}
size_t strspn(const char *s, const char *set) {
    const char *p = s;
    while (*p && strchr(set, *p)) p++;
    return p - s;
}
char *strpbrk(const char *s, const char *set) {
    s += strcspn(s, set);
    return *s ? (char *)s : NULL;
}
char *__strtok_next;
char *strtok(char *s, const char *set) {
    char *end;
    if (!s) s = __strtok_next;
    if (!s) return NULL;
    s += strspn(s, set);
    end = s + strcspn(s, set);
    __strtok_next = NULL;
    if (end == s) return NULL;
    if (*end) {
        *end = 0;
        __strtok_next = end + 1;
    }
    return s;
}
