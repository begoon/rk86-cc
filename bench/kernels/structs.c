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
struct Ball { u8 x; u8 y; i8 dx; i8 dy; }; struct Ball q[8];
void step(void){ u8 i; struct Ball *b = q; for (i = 0; i < 8; i++) { b->x += b->dx; b->y += b->dy; if (b->x == 0 || b->x == 63) b->dx = -b->dx; if (b->y == 0 || b->y == 24) b->dy = -b->dy; b++; } }
u16 k(void){ u8 i; u16 r = 0; for (i = 0; i < 50; i++) step(); for (i = 0; i < 8; i++) r = r * 5 + q[i].x + q[i].y; return r; }
void hex(u8 x) { x &= 15; putchar(x < 10 ? x + 48 : x + 55); }
MAIN { u16 r; { u8 i; for (i = 0; i < 8; i++) { q[i].x = i * 7 + 2; q[i].y = i + 5; q[i].dx = 1; q[i].dy = i & 1 ? 1 : -1; } }; putchar(1); r = k(); putchar(2); hex(r >> 12); hex(r >> 8); hex(r >> 4); hex(r); return 0; }
