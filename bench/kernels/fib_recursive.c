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
u16 STACK fib(u8 n){ if (n < 2) return n; return fib(n - 1) + fib(n - 2); }
void hex(u8 x) { x &= 15; putchar(x < 10 ? x + 48 : x + 55); }
MAIN { u16 r; ;; putchar(1); r = fib(15); putchar(2); hex(r >> 12); hex(r >> 8); hex(r >> 4); hex(r); return 0; }
