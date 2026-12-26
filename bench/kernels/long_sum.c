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
typedef uint8_t u8; typedef uint16_t u16; typedef int16_t i16; typedef int8_t i8; typedef uint32_t u32;
u16 v[100];
u32 total, squares, most;
void sum(void){ u8 i; total = 0; squares = 0; most = 0; for (i = 0; i < 100; i++) { u16 x = v[i]; u32 q = (u32)x * x; total += x; squares += q >> 4; if (q > most) most = q; } }
void hex(u8 x) { x &= 15; putchar(x < 10 ? x + 48 : x + 55); }
void hex8(u32 x) { u8 i; for (i = 0; i < 8; i++) { hex((u16)(x >> 28)); x <<= 4; } }
MAIN { { u8 i; for (i = 0; i < 100; i++) v[i] = i * 613; }; putchar(1); sum(); putchar(2); hex8(total); hex8(squares); hex8(most); return 0; }
