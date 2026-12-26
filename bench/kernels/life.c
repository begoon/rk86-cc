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
u8 g[18][18]; u8 h[18][18];
u16 k(void){ u8 t, x, y, n; u16 r = 0; for (t = 0; t < 3; t++) { for (y = 1; y < 17; y++) for (x = 1; x < 17; x++) { n = g[y-1][x-1] + g[y-1][x] + g[y-1][x+1] + g[y][x-1] + g[y][x+1] + g[y+1][x-1] + g[y+1][x] + g[y+1][x+1]; h[y][x] = n == 3 || (n == 2 && g[y][x]); }
 for (y = 1; y < 17; y++) for (x = 1; x < 17; x++) g[y][x] = h[y][x]; } for (y = 1; y < 17; y++) for (x = 1; x < 17; x++) if (g[y][x]) r += x + y * 3; return r; }
void hex(u8 x) { x &= 15; putchar(x < 10 ? x + 48 : x + 55); }
MAIN { u16 r; { u8 x, y; for (y = 1; y < 17; y++) for (x = 1; x < 17; x++) g[y][x] = (x * 5 + y * 3) % 7 < 3; }; putchar(1); r = k(); putchar(2); hex(r >> 12); hex(r >> 8); hex(r >> 4); hex(r); return 0; }
