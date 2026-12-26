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
u8 scr[30][78];
void box(u8 x, u8 y, u8 w, u8 h, u8 c){ u8 i, j; for (j = 0; j < h; j++) for (i = 0; i < w; i++) scr[y + j][x + i] = c; }
u16 k(void){ box(0, 0, 78, 30, 32); box(5, 4, 30, 12, 35); return scr[4][5] + scr[3][5]; }
void hex(u8 x) { x &= 15; putchar(x < 10 ? x + 48 : x + 55); }
MAIN { u16 r; ;; putchar(1); r = k(); putchar(2); hex(r >> 12); hex(r >> 8); hex(r >> 4); hex(r); return 0; }
