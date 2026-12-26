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
const char text[] = "THE QUICK BROWN FOX JUMPS OVER THE LAZY DOG";
u32 fnv(const char *p){ u32 h = 2166136261UL; while (*p) { h ^= (u8)*p++; h *= 16777619UL; } return h; }
void hex(u8 x) { x &= 15; putchar(x < 10 ? x + 48 : x + 55); }
void hex8(u32 x) { u8 i; for (i = 0; i < 8; i++) { hex((u16)(x >> 28)); x <<= 4; } }
MAIN { u32 r; putchar(1); r = fnv(text); putchar(2); hex8(r); return 0; }
