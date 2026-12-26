// Variable arguments. They are on the stack in declaration order, so a
// va_list is a pointer that can be copied and passed on.
#pragma once
typedef char *va_list;
#define va_start(ap, last) ((ap) = __va_start)
#define va_arg(ap, type) (*(type *)(((ap) += __va_size(type)) - __va_size(type)))
#define va_copy(to, from) ((to) = (from))
#define va_end(ap) ((void)0)
#define __va_size(type) ((sizeof(type) + 1) & ~1)
