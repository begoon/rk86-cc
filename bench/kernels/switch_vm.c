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
const u8 prog[] = { 1, 50, 2, 3, 3, 7, 4, 5, 255, 6, 2, 0 };
u16 k(void){ u16 acc = 0; u8 n = 0, pc = 0; for (;;) { switch (prog[pc++]) { case 0: return acc; case 1: n = prog[pc++]; break; case 2: acc += prog[pc++]; break; case 3: acc ^= prog[pc++]; break; case 4: acc += 1; break; case 5: acc += prog[pc++]; break; case 6: pc = prog[pc]; if (--n == 0) return acc; break; } } }
void hex(u8 x) { x &= 15; putchar(x < 10 ? x + 48 : x + 55); }
MAIN { u16 r; ;; putchar(1); r = k(); putchar(2); hex(r >> 12); hex(r >> 8); hex(r >> 4); hex(r); return 0; }
