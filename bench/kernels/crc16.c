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
u8 d[64];
u16 crc(const u8 *p, u8 n){ u16 c = 0xFFFF; u8 i; while (n) { c ^= (u16)*p << 8; p++; for (i = 0; i < 8; i++) { if (c & 0x8000) c = (c << 1) ^ 0x1021; else c <<= 1; } n--; } return c; }
void hex(u8 x) { x &= 15; putchar(x < 10 ? x + 48 : x + 55); }
MAIN { u16 r; { u8 i; for (i = 0; i < 64; i++) d[i] = i * 7; }; putchar(1); r = crc(d, 64); putchar(2); hex(r >> 12); hex(r >> 8); hex(r >> 4); hex(r); return 0; }
