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
u8 flags[2000];
u16 k(void){ u16 i, j, p, n = 0; for (i = 0; i < 2000; i++) flags[i] = 1;
 for (i = 0; i < 2000; i++) if (flags[i]) { p = i + i + 3; for (j = i + p; j < 2000; j += p) flags[j] = 0; n++; } return n; }
void hex(u8 x) { x &= 15; putchar(x < 10 ? x + 48 : x + 55); }
MAIN { u16 r; ;; putchar(1); r = k(); putchar(2); hex(r >> 12); hex(r >> 8); hex(r >> 4); hex(r); return 0; }
