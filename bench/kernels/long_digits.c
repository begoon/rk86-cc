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
u8 d[12];
u8 split(u32 n){ u8 i = 0; do { d[i++] = (u8)(n % 10) + 48; n /= 10; } while (n); return i; }
void run(void) { split(4294967295UL); split(1234567UL); split(40000UL); split(7UL); split(86400UL); }
void hex(u8 x) { x &= 15; putchar(x < 10 ? x + 48 : x + 55); }
void hex8(u32 x) { u8 i; for (i = 0; i < 8; i++) { hex((u16)(x >> 28)); x <<= 4; } }
MAIN { u8 i; putchar(1); run(); putchar(2); i = split(3141592653UL); while (i) { i--; hex(d[i]); } return 0; }
