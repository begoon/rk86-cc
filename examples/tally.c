// Tally: a spreadsheet. Arrows move, typing fills a cell, ENTER keeps it.
// A cell holds text, a number or a formula: =B2*1.2, =SUM(B2:B9)/2,
// =IF(C3>100,C3-100,0). TAB opens the menu: copying (references follow the
// copy unless they have a $), inserting and deleting rows, saving to tape.
//
// Amounts are hundredths in 32 bits, up to 9999999.99 either way. The same
// source builds with a host compiler (test/host/rk86.h), so the test can
// compare the two.
#include <ctype.h>
#include <rk86.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef uint8_t u8;
typedef uint16_t u16;
typedef int32_t money;

#define COLS 16
#define ROWS 60
#define SHOWN_COLS 6
#define SHOWN_ROWS 20
#define LABEL 3  // the row numbers take this much of a line
#define WIDTH 10 // of a column, with the space before it
#define TEXT_MAX 56
#define ROOM 11500 // bytes for the cells; the rest is the stack's
#define OVERHEAD 12
#define LIMIT 999999999L
#define RUBOUT 0x7F // the key next to KEY_LEFT
#define MAX_NESTING TEXT_MAX // formulas within formulas, on the stack; one cell always fits

enum Line { CONTENTS, ENTRY, HEADER, GRID, HELP = GRID + SHOWN_ROWS };
enum Kind { TEXT, NUMBER, FORMULA };
enum State { DONE, STALE, BUSY };
enum Error { NONE, SYNTAX, CYCLE, DIVIDE, BIG, REF, DEEP };

struct Ref {
    u8 col, row;
};
struct Range {
    struct Ref from, to;
};
struct Cell {
    money value;
    enum Kind kind;
    enum State state;
    enum Error error;
    u8 changed; // not on the screen yet
    char text[];
};

const char *const error_names[] = { "", "#SYNTAX", "#CYCLE", "#DIV/0", "#TOO BIG", "#REF", "#DEEP" };

struct Cell *sheet[ROWS][COLS];
struct Ref cursor;
u8 left, top; // the first column and row on the screen
u16 room = ROOM;
u8 used; // no cells from this row on

// ------------------------------------------------------------ the screen

void put_line(u8 y, const char *text) {
    char *to = &SCREEN[TEXT_TOP + y][TEXT_LEFT];
    u8 n = strlen(text);
    memcpy(to, text, n);
    memset(to + n, ' ', TEXT_WIDTH - n);
}

void say(const char *text) { put_line(ENTRY, text); }

void show_amount(money v, char *to) {
    char digits[10];
    u8 n = 0;
    if (v < 0) {
        *to++ = '-';
        v = -v;
    }
    u8 cents = v % 100;
    v /= 100;
    while (v > 0xFFFF) {
        digits[n++] = '0' + v % 10;
        v /= 10;
    }
    u16 rest = v; // 16 bits are quicker to divide
    do {
        digits[n++] = '0' + rest % 10;
        rest /= 10;
    } while (rest);
    while (n) *to++ = digits[--n];
    if (cents) {
        *to++ = '.';
        *to++ = '0' + cents / 10;
        *to++ = '0' + cents % 10;
    }
    *to = 0;
}

void draw_row(u8 row) {
    char line[TEXT_WIDTH + 1], amount[14];
    if (row < top || row >= top + SHOWN_ROWS) return;
    memset(line, ' ', TEXT_WIDTH);
    line[TEXT_WIDTH] = 0;
    if (row >= 9) line[0] = '0' + (row + 1) / 10;
    line[1] = '0' + (row + 1) % 10;
    for (u8 x = 0; x < SHOWN_COLS; x++) {
        struct Cell *c = sheet[row][left + x];
        if (!c) continue;
        c->changed = 0;
        u8 start = LABEL + x * WIDTH;
        const char *text = c->text;
        memset(line + start, ' ', TEXT_WIDTH - start); // cut a long text on the left
        start++;
        if (c->error) text = error_names[c->error];
        else if (c->kind != TEXT) {
            show_amount(c->value, amount);
            u8 n = strlen(amount);
            if (n < WIDTH) start += WIDTH - 1 - n;
            else strcpy(amount, "*********");
            text = amount;
        } else if (*text == '\'') text++;
        while (*text && start < TEXT_WIDTH) line[start++] = *text++;
    }
    if (row == cursor.row) {
        u8 at = LABEL + (cursor.col - left) * WIDTH;
        line[at] = '[';
        line[at + WIDTH] = ']';
    }
    put_line(GRID + row - top, line);
}

void draw_contents(void) {
    char line[TEXT_WIDTH + 1];
    const struct Cell *c = sheet[cursor.row][cursor.col];
    sprintf(line, "%c%-3u%s", 'A' + cursor.col, cursor.row + 1, c ? c->text : "");
    put_line(CONTENTS, line);
}

void draw(void) {
    char line[TEXT_WIDTH + 1];
    memset(line, ' ', TEXT_WIDTH);
    for (u8 x = 0; x < SHOWN_COLS; x++) line[LABEL + x * WIDTH + WIDTH / 2] = 'A' + left + x;
    line[TEXT_WIDTH] = 0;
    put_line(HEADER, line);
    for (u8 y = 0; y < SHOWN_ROWS; y++) draw_row(top + y);
    draw_contents();
}

// After an edit: the row of the cursor and those with new results.
void draw_changed(void) {
    for (u8 y = 0; y < SHOWN_ROWS; y++) {
        struct Cell **p = &sheet[top + y][left];
        u8 changed = top + y == cursor.row;
        for (u8 x = 0; x < SHOWN_COLS && !changed; x++, p++) changed = *p && (*p)->changed;
        if (changed) draw_row(top + y);
    }
    draw_contents();
}

void move_to(struct Ref to) {
    struct Ref old = cursor;
    u8 old_left = left, old_top = top;
    cursor = to;
    if (to.col < left) left = to.col;
    else if (to.col >= left + SHOWN_COLS) left = to.col - SHOWN_COLS + 1;
    if (to.row < top) top = to.row;
    else if (to.row >= top + SHOWN_ROWS) top = to.row - SHOWN_ROWS + 1;
    if (left != old_left || top != old_top) draw();
    else {
        draw_row(old.row);
        if (to.row != old.row) draw_row(to.row);
        draw_contents();
    }
}

// ------------------------------------------------------------ arithmetic

enum Error error; // the first one in the formula at hand

money fail(enum Error e) {
    if (!error) error = e;
    return 0;
}

money within(money v) { return v > LIMIT || v < -LIMIT ? fail(BIG) : v; }

money multiply(money a, money b) {
    u8 minus = (a < 0) != (b < 0);
    if (a < 0) a = -a;
    if (b < 0) b = -b;
    money whole = a / 100, part = a % 100;
    if (whole && b > LIMIT / whole) return fail(BIG);
    // part * b / 100, without going over 32 bits
    money v = within(whole * b + part * (b / 100) + part * (b % 100) / 100);
    return minus ? -v : v;
}

money divide(money a, money b) {
    u8 minus = (a < 0) != (b < 0);
    if (!b) return fail(DIVIDE);
    if (a < 0) a = -a;
    if (b < 0) b = -b;
    money v = a / b, rest = a % b;
    if (v > LIMIT / 100) return fail(BIG);
    for (u8 n = 0; n < 2; n++) {
        // the next decimal digit: rest * 10 / b
        u8 digit = 0;
        money sum = 0;
        for (u8 k = 0; k < 10; k++) {
            sum += rest;
            if (sum >= b) {
                sum -= b;
                digit++;
            }
        }
        v = v * 10 + digit;
        rest = sum;
    }
    v = within(v);
    return minus ? -v : v;
}

// ------------------------------------------------------------ formulas

const char *at; // the rest of the formula
u8 nesting;

money expression(void);
void calculate(struct Cell *c);
money factor(void);

// B7, $B7, B$7: where p points after it, or NULL. The marks say what is fixed.
const char *read_ref(const char *p, struct Ref *r, u8 *fixed_col, u8 *fixed_row) {
    *fixed_col = *p == '$';
    if (*p == '$') p++;
    if (*p < 'A' || *p >= 'A' + COLS) return NULL;
    r->col = *p++ - 'A';
    *fixed_row = *p == '$';
    if (*p == '$') p++;
    if (!isdigit(*p)) return NULL;
    u16 n = 0;
    while (isdigit(*p) && n < 100) n = n * 10 + *p++ - '0';
    if (!n || n > ROWS) return NULL;
    r->row = n - 1;
    return p;
}

u8 accept(char c) {
    while (*at == ' ') at++;
    if (*at != c) return 0;
    at++;
    return 1;
}

u8 accept_ref(struct Ref *r) {
    u8 fixed_col, fixed_row;
    while (*at == ' ') at++;
    const char *end = read_ref(at, r, &fixed_col, &fixed_row);
    if (end) at = end;
    return end != NULL;
}

// A1:B9 with the corners in order; at stays put when there is none.
u8 accept_range(struct Range *r) {
    const char *start = at;
    if (accept_ref(&r->from) && accept(':') && accept_ref(&r->to)) {
        struct Range x = *r;
        if (x.from.col > x.to.col) r->from.col = x.to.col, r->to.col = x.from.col;
        if (x.from.row > x.to.row) r->from.row = x.to.row, r->to.row = x.from.row;
        return 1;
    }
    at = start;
    return 0;
}

money number(void) {
    money v = 0;
    u8 decimals = 0, point = 0, digits = 0;
    for (;; at++) {
        if (*at == '.' && !point) point = 1;
        else if (isdigit(*at)) {
            digits++;
            if (point && decimals == 2) continue; // dropped
            if (v > LIMIT / 10) return fail(BIG);
            v = v * 10 + (*at - '0');
            decimals += point;
        } else break;
    }
    if (!digits) return fail(SYNTAX);
    for (; decimals < 2; decimals++) {
        if (v > LIMIT / 10) return fail(BIG);
        v *= 10;
    }
    return v;
}

money cell_value(struct Ref r) {
    struct Cell *c = sheet[r.row][r.col];
    if (!c || c->kind == TEXT) return 0;
    if (c->state == STALE) calculate(c);
    if (c->state == BUSY) return fail(CYCLE);
    if (c->state == STALE) return fail(DEEP);
    return c->error ? fail(c->error) : c->value;
}

struct Total {
    money sum, low, high;
    u16 count;
};

void include(struct Total *t, money v) {
    t->sum = within(t->sum + v);
    if (!t->count || v < t->low) t->low = v;
    if (!t->count || v > t->high) t->high = v;
    t->count++;
}

struct Total arguments(void) {
    struct Total t = { 0 };
    struct Range r;
    do {
        if (accept_range(&r)) {
            struct Ref k;
            for (k.row = r.from.row; k.row <= r.to.row; k.row++)
                for (k.col = r.from.col; k.col <= r.to.col; k.col++) {
                    const struct Cell *c = sheet[k.row][k.col];
                    if (c && c->kind != TEXT) include(&t, cell_value(k));
                }
        } else include(&t, expression());
    } while (accept(','));
    return t;
}

money sum(void) { return arguments().sum; }
money lowest(void) { return arguments().low; }
money highest(void) { return arguments().high; }
money count(void) { return arguments().count * 100L; }
money average(void) {
    struct Total t = arguments();
    return t.count ? divide(t.sum, t.count * 100L) : fail(DIVIDE);
}
money absolute(void) {
    money v = expression();
    return v < 0 ? -v : v;
}
money whole(void) {
    money v = expression();
    return v - v % 100;
}
// The branch not taken may divide by zero and the like, but must be readable.
money choose(void) {
    money value[2];
    enum Error before, found[2];
    u8 no = expression() == 0;
    before = error;
    for (u8 n = 0; n < 2; n++) {
        if (!accept(',')) return fail(SYNTAX);
        error = NONE;
        value[n] = expression();
        found[n] = error;
        if (error == SYNTAX) return 0;
    }
    error = before ? before : found[no];
    return value[no];
}

const struct Function {
    char name[6];
    money (*run)(void);
} functions[] = {
    { "SUM", sum }, { "MIN", lowest }, { "MAX", highest }, { "COUNT", count },
    { "AVG", average }, { "ABS", absolute }, { "INT", whole }, { "IF", choose },
};

money call(void) {
    char name[6];
    u8 n = 0;
    while (isalpha(*at) && n < sizeof name - 1) name[n++] = *at++;
    name[n] = 0;
    if (!accept('(')) return fail(SYNTAX);
    for (const struct Function *f = functions; f < functions + sizeof functions / sizeof *functions; f++)
        if (!strcmp(f->name, name)) {
            money v = f->run();
            return accept(')') ? v : fail(SYNTAX);
        }
    return fail(SYNTAX);
}

money operand(void) {
    struct Ref r;
    if (accept('-')) return -factor();
    if (accept('(')) {
        money v = expression();
        return accept(')') ? v : fail(SYNTAX);
    }
    if (accept('#')) return fail(REF);
    if (accept_ref(&r)) return cell_value(r);
    if (!isalpha(*at)) return number();
    // a call takes the stack of three levels
    if (nesting > MAX_NESTING - 2) return fail(DEEP);
    nesting += 2;
    money v = call();
    nesting -= 2;
    return v;
}

money factor(void) {
    if (nesting == MAX_NESTING) return fail(DEEP);
    nesting++;
    money v = operand();
    nesting--;
    return v;
}

money term(void) {
    money v = factor();
    while (!error)
        if (accept('*')) v = multiply(v, factor());
        else if (accept('/')) v = divide(v, factor());
        else break;
    return v;
}

money addition(void) {
    money v = term();
    while (!error)
        if (accept('+')) v = within(v + term());
        else if (accept('-')) v = within(v - term());
        else break;
    return v;
}

money expression(void) {
    money a = addition();
    u8 less = accept('<'), more = !less && accept('>'), equal = accept('=');
    if (less && !equal) more = accept('>');
    if (!less && !more && !equal) return a;
    money b = addition();
    return (a < b && less) || (a > b && more) || (a == b && equal) ? 100 : 0;
}

void calculate(struct Cell *c) {
    const char *old_at = at;
    enum Error old_error = error;
    c->state = BUSY;
    at = c->text + 1;
    error = NONE;
    money v = expression();
    while (*at == ' ') at++;
    if (*at) fail(SYNTAX);
    if (error == DEEP) c->state = STALE; // for the next pass
    else {
        if (v != c->value || error != c->error) c->changed = 1;
        c->value = v;
        c->error = error;
        c->state = DONE;
    }
    at = old_at;
    error = old_error;
}

// A chain of cells deeper than MAX_NESTING takes several passes. When a pass
// gets nowhere, what is left goes around in a circle.
void recalculate(void) {
    struct Cell **p, **all = &sheet[0][0] + used * COLS, **end = &sheet[0][0], *c;
    u16 stale = 0, before;
    for (p = &sheet[0][0]; p < all; p++)
        if ((c = *p) != NULL && c->kind == FORMULA) {
            c->state = STALE;
            stale++;
            end = p + 1; // after the last formula
        }
    while (stale) {
        before = stale;
        stale = 0;
        for (p = &sheet[0][0]; p < end; p++)
            if ((c = *p) != NULL && c->state == STALE) {
                calculate(c);
                stale += c->state == STALE;
            }
        if (stale == before) {
            for (p = &sheet[0][0]; p < end; p++)
                if ((c = *p) != NULL && c->state == STALE) {
                    c->state = DONE;
                    if (c->error != CYCLE) c->changed = 1;
                    c->error = CYCLE;
                }
            return;
        }
    }
}

// ------------------------------------------------------------ the cells

void erase(struct Ref r) {
    struct Cell **p = &sheet[r.row][r.col];
    if (*p) room += strlen((*p)->text) + OVERHEAD;
    free(*p);
    *p = NULL;
}

// Returns 0 when there is no room.
u8 set(struct Ref r, const char *text) {
    u8 n = strlen(text);
    erase(r);
    if (!n) return 1;
    if (room < n + OVERHEAD) return 0;
    struct Cell *c = malloc(sizeof(struct Cell) + n + 1);
    if (!c) return 0;
    room -= n + OVERHEAD;
    strcpy(c->text, text);
    c->kind = TEXT;
    c->state = DONE;
    c->error = NONE;
    c->value = 0;
    c->changed = 1;
    if (*text == '=') c->kind = FORMULA;
    else {
        at = text;
        error = NONE;
        u8 minus = accept('-');
        money v = number();
        if (!*at && error != SYNTAX) {
            c->kind = NUMBER;
            c->error = error;
            c->value = minus ? -v : v;
        }
    }
    sheet[r.row][r.col] = c;
    if (r.row >= used) used = r.row + 1;
    return 1;
}

void erase_all(void) {
    struct Ref r;
    for (r.row = 0; r.row < ROWS; r.row++)
        for (r.col = 0; r.col < COLS; r.col++) erase(r);
    used = 0;
}

// ------------------------------------------------------------ references

// How references change: every one that is not fixed moves by cols and rows
// (a copy), or those from first on by rows (a row inserted or deleted).
struct Shift {
    int cols, rows;
    u8 first, copy;
};

// Returns 0 when the result does not fit.
u8 rewrite(const char *from, char *to, const struct Shift *s) {
    const char *end = to + TEXT_MAX;
    struct Ref r;
    u8 fixed_col, fixed_row;
    while (*from) {
        char item[8];
        const char *next = NULL;
        if (!isalpha(*from) || !isalpha(from[1])) next = read_ref(from, &r, &fixed_col, &fixed_row);
        if (next) {
            int col = r.col, row = r.row;
            if (s->copy) {
                if (!fixed_col) col += s->cols;
                if (!fixed_row) row += s->rows;
            } else if (row >= s->first) row = row == s->first && s->rows < 0 ? -1 : row + s->rows;
            if (col < 0 || col >= COLS || row < 0 || row >= ROWS) strcpy(item, "#");
            else sprintf(item, "%s%c%s%d", fixed_col ? "$" : "", 'A' + col, fixed_row ? "$" : "", row + 1);
        } else {
            // a word or one other character
            u8 n = 0;
            do item[n++] = *from++;
            while (isalpha(from[-1]) && isalpha(*from) && n < 7);
            item[n] = 0;
            next = from;
        }
        from = next;
        if (to + strlen(item) > end) return 0;
        to = strcpy(to, item) + strlen(item);
    }
    *to = 0;
    return 1;
}

u8 copy_cell(struct Ref from, struct Ref to) {
    char text[TEXT_MAX + 1];
    const struct Cell *c = sheet[from.row][from.col];
    struct Shift s = { .copy = 1, .cols = to.col - from.col, .rows = to.row - from.row };
    if (from.col == to.col && from.row == to.row) return 1;
    if (!c) {
        erase(to);
        return 1;
    }
    if (c->kind != FORMULA) strcpy(text, c->text);
    else if (!rewrite(c->text, text, &s)) return 0;
    return set(to, text);
}

u8 shift_formulas(u8 first, int rows) {
    char text[TEXT_MAX + 1];
    struct Shift s = { 0, rows, first, 0 };
    struct Ref r;
    u8 good = 1;
    for (r.row = 0; r.row < ROWS; r.row++)
        for (r.col = 0; r.col < COLS; r.col++) {
            const struct Cell *c = sheet[r.row][r.col];
            if (!c || c->kind != FORMULA) continue;
            if (!rewrite(c->text, text, &s)) good = 0;
            else if (strcmp(text, c->text)) good &= set(r, text);
        }
    return good;
}

// ------------------------------------------------------------ the tape

// The tape does not wait: the next byte starts about 1500 T-states after the
// last one ends. So every record has zeros and the sync byte before it, which
// leaves time to put away the one before. The records: "TL"; column, row,
// text and 0 for every cell; 0xFF and the sum of the cells' bytes.
u16 tape_sum;

void start_record(u8 zeros) {
    while (zeros--) rk_tape_out(0);
    rk_tape_out(0xE6);
}
void tape_put(u8 c) {
    tape_sum += c;
    rk_tape_out(c);
}

void save(void) {
    struct Ref r;
    start_record(255);
    rk_tape_out('T');
    rk_tape_out('L');
    tape_sum = 0;
    for (r.row = 0; r.row < used; r.row++) {
        rk_tape_out(0); // no silence while empty rows go by
        for (r.col = 0; r.col < COLS; r.col++) {
            const struct Cell *c = sheet[r.row][r.col];
            if (!c) continue;
            start_record(4);
            tape_put(r.col);
            tape_put(r.row);
            const char *p = c->text;
            do tape_put(*p);
            while (*p++);
        }
    }
    start_record(4);
    rk_tape_out(0xFF);
    rk_tape_out(tape_sum >> 8);
    rk_tape_out(tape_sum);
    rk_video_init();
}

const char *load(void) {
    char text[TEXT_MAX + 1];
    const char *result = "TAPE ERROR.";
    struct Ref r;
    if (rk_tape_in(0xFF) == 'T' && rk_tape_in(8) == 'L') {
        tape_sum = 0;
        for (;;) {
            r.col = rk_tape_in(0xFF);
            r.row = rk_tape_in(8); // or half of the sum
            if (r.col >= COLS) {
                u8 low = rk_tape_in(8);
                if (r.col == 0xFF && tape_sum == (r.row << 8 | low)) result = "LOADED.";
                break;
            }
            char *p = text;
            u8 c;
            do *p++ = c = rk_tape_in(8);
            while (c && p < text + sizeof text);
            if (c || r.row >= ROWS) break;
            tape_sum += r.col + r.row;
            for (p = text; *p; p++) tape_sum += *p;
            if (!set(r, text)) break;
        }
    } else result = "NOT A TALLY SHEET.";
    rk_video_init();
    return result;
}

// ------------------------------------------------------------ the keyboard

// Edits text on the entry line; first is a key pressed already, or 0.
// Returns 0 after ESC.
u8 edit(const char *prompt, char *text, char first) {
    char line[TEXT_WIDTH + 1];
    u8 n = strlen(text), width = strlen(prompt);
    u8 max = TEXT_WIDTH - 1 - width < TEXT_MAX ? TEXT_WIDTH - 1 - width : TEXT_MAX;
    for (;;) {
        char key = first;
        if (!key) {
            strcpy(line, prompt);
            strcat(line, text);
            say(line);
            gotoxy(width + n, ENTRY);
            key = rk_getc();
        }
        first = 0;
        switch (key) {
        case KEY_ENTER:
        case KEY_ESC:
            say("");
            return key == KEY_ENTER;
        case KEY_LEFT:
        case RUBOUT:
            if (n) text[--n] = 0;
            break;
        default:
            if (key >= ' ' && key < 0x7F && n < max) {
                text[n++] = key;
                text[n] = 0;
            }
        }
    }
}

void enter(char *text, char first) {
    if (!edit("", text, first)) return;
    if (!set(cursor, text)) say("NO ROOM LEFT.");
    recalculate();
    draw_changed();
}

void copy(void) {
    char text[TEXT_MAX + 1] = "";
    struct Range r;
    struct Ref k;
    if (!edit("COPY TO (B2 OR B2:B9): ", text, 0)) return;
    at = text;
    if (!accept_range(&r)) {
        if (!accept_ref(&r.from)) {
            say("WHERE?");
            return;
        }
        r.to = r.from;
    }
    u8 good = 1;
    for (k.row = r.from.row; k.row <= r.to.row; k.row++)
        for (k.col = r.from.col; k.col <= r.to.col; k.col++) good &= copy_cell(cursor, k);
    if (!good) say("SOME COPIES DID NOT FIT.");
}

void insert_row(void) {
    u8 row = cursor.row;
    for (u8 x = 0; x < COLS; x++)
        if (sheet[ROWS - 1][x]) {
            say("THE LAST ROW IS TAKEN.");
            return;
        }
    memmove(sheet[row + 1], sheet[row], (ROWS - 1 - row) * sizeof sheet[0]);
    for (u8 x = 0; x < COLS; x++) sheet[row][x] = NULL;
    if (row < used && used < ROWS) used++;
    if (!shift_formulas(row, 1)) say("SOME FORMULAS DID NOT FIT.");
}

void delete_row(void) {
    struct Ref r = cursor;
    for (r.col = 0; r.col < COLS; r.col++) erase(r);
    memmove(sheet[r.row], sheet[r.row + 1], (ROWS - 1 - r.row) * sizeof sheet[0]);
    for (u8 x = 0; x < COLS; x++) sheet[ROWS - 1][x] = NULL;
    if (r.row < used) used--;
    shift_formulas(r.row, -1);
}

const struct Sample {
    struct Ref at;
    const char *text;
} sample[] = {
    { { 0, 0 }, "A TRIP TO THE SEA" },
    { { 1, 2 }, "DAYS" }, { { 2, 2 }, "A DAY" }, { { 3, 2 }, "TOTAL" }, { { 4, 2 }, "SHARE, %" },
    { { 0, 3 }, "TRAIN" }, { { 1, 3 }, "2" }, { { 2, 3 }, "18.60" },
    { { 0, 4 }, "ROOM" }, { { 1, 4 }, "12" }, { { 2, 4 }, "4.50" },
    { { 0, 5 }, "FOOD" }, { { 1, 5 }, "14" }, { { 2, 5 }, "3.25" },
    { { 0, 6 }, "ICE CREAM" }, { { 1, 6 }, "12" }, { { 2, 6 }, "0.40" },
    { { 3, 3 }, "=B4*C4" }, { { 4, 3 }, "=D4*100/D$9" },
    { { 0, 8 }, "ALL" }, { { 3, 8 }, "=SUM(D4:D7)" }, { { 4, 8 }, "=SUM(E4:E7)" },
    { { 0, 9 }, "SAVED" }, { { 3, 9 }, "150" },
    { { 0, 10 }, "LEFT" }, { { 3, 10 }, "=D10-D9" }, { { 4, 10 }, "=IF(D11<0,D11/D9*100,0)" },
};

void show_sample(void) {
    struct Ref from, to;
    erase_all();
    for (u8 n = 0; n < sizeof sample / sizeof sample[0]; n++) set(sample[n].at, sample[n].text);
    for (from.col = to.col = 3; from.col < 5; from.col++, to.col++)
        for (from.row = 3, to.row = 4; to.row < 7; to.row++) copy_cell(from, to);
}

// Returns 0 to leave.
u8 menu(void) {
    char text[TEXT_MAX + 1] = "";
    const struct Cell *c = sheet[cursor.row][cursor.col];
    struct Ref r;
    put_line(HELP, "COPY  EDIT  GO TO  INSERT ROW  DELETE ROW  NEW  EXAMPLE (X)");
    put_line(HELP + 1, "SAVE TO TAPE  LOAD FROM TAPE  QUIT        PRESS THE FIRST LETTER");
    char key = rk_getc();
    say("");
    switch (key) {
    case 'C': copy(); break;
    case 'E':
        if (c) strcpy(text, c->text);
        enter(text, 0);
        return 1;
    case 'G':
        if (!edit("GO TO: ", text, 0)) return 1;
        at = text;
        if (accept_ref(&r)) move_to(r);
        return 1;
    case 'I': insert_row(); break;
    case 'D': delete_row(); break;
    case 'N': erase_all(); break;
    case 'X': show_sample(); break;
    case 'S':
        say("START THE TAPE, THEN PRESS A KEY.");
        rk_getc();
        save();
        say("SAVED.");
        return 1;
    case 'L':
        erase_all(); // now: there is no time for it later
        draw();
        say("START THE TAPE...");
        say(load());
        break;
    case 'Q': return 0;
    default: return 1;
    }
    recalculate();
    draw();
    return 1;
}

void help(void) {
    char line[TEXT_WIDTH + 1];
    put_line(HELP, "ARROWS MOVE, TYPING FILLS A CELL, CLEAR EMPTIES IT, TAB: MENU");
    sprintf(line, "=B2*1.2  =SUM(B2:B9)  AVG MIN MAX COUNT ABS INT IF  FREE %u", room);
    put_line(HELP + 1, line);
}

#ifdef TRACE
void trace(void) {
    for (u8 y = 0; y < TEXT_HEIGHT; y++) {
        for (u8 x = 0; x < TEXT_WIDTH; x++) rk_putc(SCREEN[TEXT_TOP + y][TEXT_LEFT + x]);
        printf("|\n");
    }
}
#else
#define trace()
#endif

void main() {
    struct Ref to = { 0, 0 };
    clrscr();
    say("T A L L Y   A SPREADSHEET. TAB, THEN X SHOWS AN EXAMPLE.");
    help();
    draw();
    for (;;) {
        trace();
        gotoxy(LABEL + 1 + (cursor.col - left) * WIDTH, GRID + cursor.row - top);
        char key = rk_getc();
        to = cursor;
        say("");
        switch (key) {
        case KEY_LEFT: to.col -= to.col > 0; break;
        case KEY_RIGHT: to.col += to.col < COLS - 1; break;
        case KEY_UP: to.row -= to.row > 0; break;
        case KEY_ENTER:
        case KEY_DOWN: to.row += to.row < ROWS - 1; break;
        case KEY_HOME: to.col = to.row = 0; break;
        case KEY_CLEAR:
            erase(cursor);
            recalculate();
            draw_changed();
            help();
            continue;
        case KEY_TAB:
            if (!menu()) {
                clrscr();
                return;
            }
            help();
            continue;
        default:
            if (key > ' ' && key < 0x7F) {
                char text[TEXT_MAX + 1] = "";
                enter(text, key);
                help();
            }
            continue;
        }
        move_to(to);
    }
}
