// assert(x) prints x with its place and returns to the monitor when x is 0.
// With NDEBUG defined it does nothing; the header may be included again.
#ifndef __ASSERT_H
#define __ASSERT_H
#include <rk86.h>

// Small Latin letters would show as Cyrillic.
void __assert_put(const char *s) {
    for (; *s; s++) rk_putc(*s >= 'a' && *s <= 'z' ? *s - 32 : *s);
}
void __assert_fail(const char *what, const char *file, const char *line) {
    __assert_put("\r\nASSERT ");
    __assert_put(file);
    rk_putc(':');
    __assert_put(line);
    __assert_put(": ");
    __assert_put(what);
    rk_exit();
}
#define __ASSERT_TEXT(x) #x
#define __ASSERT_LINE(x) __ASSERT_TEXT(x)
#endif

#undef assert
#ifdef NDEBUG
#define assert(x) ((void)0)
#else
#define assert(x) ((x) ? (void)0 : __assert_fail(#x, __FILE__, __ASSERT_LINE(__LINE__)))
#endif
