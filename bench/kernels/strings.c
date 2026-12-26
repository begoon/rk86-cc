#include <stdio.h>
#include <stdint.h>
#include <string.h>
#ifdef HOST
#define MAIN int main(void)
#define STACK
#elif defined(C8080)
#define MAIN int main(int argc, char **argv)
#define STACK __stack
#else
#define MAIN int main(void)
#define STACK
#endif
typedef uint8_t u8; typedef uint16_t u16; typedef int16_t i16; typedef int8_t i8;
char a[40]; char b[40];
u16 len(const char *s){ u16 n = 0; while (*s) { s++; n++; } return n; }
void copy(char *d, const char *s){ while ((*d = *s) != 0) { d++; s++; } }
i16 cmp(const char *p, const char *q){ while (*p && *p == *q) { p++; q++; } return (u8)*p - (u8)*q; }
u16 k(void){ u8 i; u16 r = 0; for (i = 0; i < 20; i++) { copy(b, a); r += len(b); if (cmp(a, b) == 0) r++; b[3] = 65; if (cmp(a, b) != 0) r++; } return r; }
void hex(u8 x) { x &= 15; putchar(x < 10 ? x + 48 : x + 55); }
MAIN { u16 r; copy(a, "THE QUICK BROWN FOX JUMPS OVER"); putchar(1); r = k(); putchar(2); hex(r >> 12); hex(r >> 8); hex(r >> 4); hex(r); return 0; }
