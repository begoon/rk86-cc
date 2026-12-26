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
i16 a[5][5]; i16 b[5][5]; i16 c[5][5];
u16 k(void){ u8 i, j, m; i16 s; u16 r = 0; for (i = 0; i < 5; i++) for (j = 0; j < 5; j++) { s = 0; for (m = 0; m < 5; m++) s += a[i][m] * b[m][j]; c[i][j] = s; }
 for (i = 0; i < 5; i++) for (j = 0; j < 5; j++) r = r * 3 + c[i][j]; return r; }
void hex(u8 x) { x &= 15; putchar(x < 10 ? x + 48 : x + 55); }
MAIN { u16 r; { u8 i, j; for (i = 0; i < 5; i++) for (j = 0; j < 5; j++) { a[i][j] = i * 9 - j; b[i][j] = i - j * 5; } }; putchar(1); r = k(); putchar(2); hex(r >> 12); hex(r >> 8); hex(r >> 4); hex(r); return 0; }
