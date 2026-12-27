// lib/rk86.h for the host C compiler: the console is stdin and stdout, the
// screen is an array, and printf turns "\n" into CR LF as the RK86's does.
// Build with -funsigned-char, as char is unsigned on the RK86.
#pragma once
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define SCREEN_WIDTH 78
#define SCREEN_HEIGHT 30
#define TEXT_LEFT 8
#define TEXT_TOP 3
#define TEXT_WIDTH 64
#define TEXT_HEIGHT 25
char SCREEN[SCREEN_HEIGHT][SCREEN_WIDTH];

#define KEY_LEFT 0x08
#define KEY_TAB 0x09
#define KEY_ENTER 0x0D
#define KEY_HOME 0x0C
#define KEY_RIGHT 0x18
#define KEY_UP 0x19
#define KEY_DOWN 0x1A
#define KEY_ESC 0x1B
#define KEY_CLEAR 0x1F
#define KEY_NONE 0xFF
#define KEY_RUSLAT 0xFE

static void rk_putc(char c) { putchar(c); }
static void rk_puts(const char *s) { fputs(s, stdout); }
static char rk_getc(void) {
    int c = getchar();
    if (c == EOF) {
        fputs("out of input\n", stderr);
        exit(2);
    }
    return c;
}
static char rk_kbhit(void) { return 0xFF; } // like the simulator while input is left

// The tape starts empty; what a program writes it can read back.
static unsigned char tape[65536];
static unsigned tape_end, tape_at;
static void rk_tape_out(char c) { tape[tape_end++ % sizeof tape] = c; }
static char rk_tape_in(char sync) {
    if (sync == 0xFF)
        while (tape_at < tape_end && tape[tape_at++] != 0xE6);
    if (tape_at == tape_end) {
        fputs("the tape has run out\n", stderr);
        exit(2);
    }
    return tape[tape_at++];
}
static void rk_video_init(void) {}

#define clrscr() rk_putc(0x1F)
#define beep() rk_putc(7)

static void gotoxy(char x, char y) {
    rk_putc(0x1B);
    rk_putc('Y');
    rk_putc(y + 0x20);
    rk_putc(x + 0x20);
}
static void tone(char pitch, unsigned periods) { (void)pitch, (void)periods; }
static void delay(unsigned ms) { (void)ms; }

static int rk_printf(const char *format, ...) {
    char text[512];
    va_list ap;
    va_start(ap, format);
    int n = vsnprintf(text, sizeof text, format, ap);
    va_end(ap);
    for (char *p = text; *p; p++) {
        if (*p == '\n') putchar('\r');
        putchar(*p);
    }
    return n;
}
#define printf rk_printf
