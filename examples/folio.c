// Folio: a text editor. Typing inserts, arrows move, TAB opens the menu:
// marking, cutting and pasting, finding and replacing, filling a paragraph,
// undoing, saving to tape. With the control key: A and E go to the ends of the
// line, R and C turn the pages, K deletes the line, T a word, F finds again,
// B marks, V pastes, U undoes.
//
// The text is one block of memory with a gap in it where it was last changed,
// so typing moves nothing. The same source builds with a host compiler
// (test/host/rk86.h), so the test can compare the two.
#include <ctype.h>
#include <rk86.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef uint8_t u8;
typedef uint16_t u16;

#define ROWS 22
#define ROOM 10000     // characters of text
#define CLIP_MAX 2000  // that can be cut, copied or filled
#define UNDO_ROOM 3000 // for what can be undone
#define ENTRY_MAX 40
#define NAME_MAX 16
#define FILL_WIDTH 60 // of a filled paragraph
#define BLOCK 128     // characters in a record on tape
#define NOWHERE 0xFFFF
#define RUBOUT 0x7F // the key next to KEY_LEFT
#define CTRL(c) ((c) - '@')

enum Line { STATUS, ENTRY, TEXT, HELP = TEXT + ROWS };
enum Stale { FRESH, ROW, ALL };

// What a change took away and how much it put there instead.
struct Edit {
    struct Edit *before;
    u16 at, added, removed;
    u8 joined; // undone together with the one before
    char text[];
};
#define EDIT_COST 12 // of an edit, besides its text

char *text;             // ROOM characters and a 0
u16 gap, rest;          // the gap: from here to there
u16 cursor, line;       // where, and in which line, from 0
u16 lines;              // line ends in the text
u16 top, top_line;      // the first line on the screen
u16 left;               // and the first column
u16 wanted;             // the column that moving up and down aims at
u16 mark = NOWHERE;     // the other end of the marked text
char *clip;             // what was cut or copied
u16 clip_size;
struct Edit *last_edit; // the one to undo first
u16 undo_used;
enum Stale stale;       // what the screen does not show yet
u8 changed;             // since it was saved
u8 typing;              // the last edit can take one more character
char name[NAME_MAX + 1] = "UNTITLED";
char needle[ENTRY_MAX + 1];

// ------------------------------------------------------------ the screen

void put_line(u8 y, const char *s) {
    char *to = &SCREEN[TEXT_TOP + y][TEXT_LEFT];
    u8 n = strlen(s);
    if (n > TEXT_WIDTH) n = TEXT_WIDTH;
    memcpy(to, s, n);
    memset(to + n, ' ', TEXT_WIDTH - n);
}

void say(const char *s) { put_line(ENTRY, s); }

// ------------------------------------------------------------ the text

u16 length(void) { return gap + (ROOM - rest); }

char *place(u16 p) { return text + (p < gap ? p : p + (rest - gap)); }

void move_gap(u16 to) {
    u16 n;
    if (to < gap) {
        n = gap - to;
        rest -= n;
        gap = to;
        memmove(text + rest, text + gap, n);
    } else if (to > gap) {
        n = to - gap;
        memmove(text + gap, text + rest, n);
        gap = to;
        rest += n;
    }
}

u16 count_lines(const char *s, u16 n) {
    u16 count = 0;
    for (const char *end = s + n; s < end; s++)
        if (*s == '\n') count++;
    return count;
}

// Line ends from p to q.
u16 lines_between(u16 p, u16 q) {
    u16 n = q - p;
    if (p >= gap || q <= gap) return count_lines(place(p), n);
    return count_lines(text + p, gap - p) + count_lines(text + rest, q - gap);
}

u16 line_start(u16 p) {
    if (p > gap) {
        const char *from = text + rest, *q = from + (p - gap);
        for (; q > from; q--)
            if (q[-1] == '\n') return gap + (q - from);
        p = gap;
    }
    const char *q = text + p;
    while (q > text && q[-1] != '\n') q--;
    return q - text;
}

u16 line_end(u16 p) {
    if (p < gap) {
        const char *end = memchr(text + p, '\n', gap - p);
        if (end) return end - text;
        p = gap;
    }
    const char *from = text + rest + (p - gap);
    const char *end = memchr(from, '\n', text + ROOM - from);
    return end ? p + (end - from) : length();
}

void copy_out(char *to, u16 p, u16 n) {
    if (p < gap) {
        u16 before = gap - p < n ? gap - p : n;
        memcpy(to, text + p, before);
        to += before;
        p += before;
        n -= before;
    }
    if (n) memcpy(to, place(p), n);
}

void go(u16 p) {
    if (p > cursor) line += lines_between(cursor, p);
    else line -= lines_between(p, cursor);
    cursor = p;
}

u16 column(void) { return cursor - line_start(cursor); }

// Makes the screen follow the cursor.
void scroll(void) {
    u16 x = column();
    if (line < top_line || line >= top_line + ROWS) {
        // one line more, or a jump: then the cursor goes to the middle
        u8 above = line + 1 == top_line ? 0 : line == top_line + ROWS ? ROWS - 1 : ROWS / 2;
        top = cursor - x;
        top_line = line;
        while (above && top) {
            top = line_start(top - 1);
            top_line--;
            above--;
        }
        stale = ALL;
    }
    if (x < left || x >= left + TEXT_WIDTH) {
        left = x < TEXT_WIDTH ? 0 : (x / 16 - 2) * 16;
        stale = ALL;
    }
}

// ------------------------------------------------------------ changes

void forget_edits(struct Edit **from) {
    struct Edit *e = *from;
    *from = NULL;
    while (e) {
        struct Edit *before = e->before;
        undo_used -= EDIT_COST + e->removed;
        free(e);
        e = before;
    }
}

// Forgets the oldest edits until there is room for one with n characters.
u8 make_room(u16 n) {
    if (n > UNDO_ROOM - EDIT_COST) return 0;
    while (undo_used + EDIT_COST + n > UNDO_ROOM) {
        struct Edit **e = &last_edit;
        while ((*e)->before) e = &(*e)->before;
        forget_edits(e);
    }
    return 1;
}

// Keeps what is about to change.
void remember(u16 at, u16 removed, u16 added, u8 joined) {
    struct Edit *e = last_edit;
    if (typing && e && !joined) {
        if (!removed && added == 1 && !e->removed && e->at + e->added == at) {
            e->added++;
            return;
        }
        // one more character rubbed out, on the left of the others
        if (removed == 1 && !added && !e->added && e->at == at + 1 && undo_used < UNDO_ROOM) {
            e = realloc(e, sizeof(struct Edit) + e->removed + 1);
            if (e) {
                memmove(e->text + 1, e->text, e->removed);
                e->text[0] = *place(at);
                e->removed++;
                e->at = at;
                undo_used++;
                last_edit = e;
                return;
            }
        }
    }
    e = NULL;
    if (make_room(removed)) e = malloc(sizeof(struct Edit) + removed);
    if (!e) {
        forget_edits(&last_edit); // they would undo a text that is gone
        return;
    }
    *e = (struct Edit){ last_edit, at, added, removed, joined };
    copy_out(e->text, at, removed);
    undo_used += EDIT_COST + removed;
    last_edit = e;
}

// Puts n characters in place of some others and the cursor after them.
u8 put(u16 at, u16 removed, const char *s, u16 n) {
    if (n > removed && n - removed > rest - gap) {
        say("NO ROOM LEFT.");
        beep();
        return 0;
    }
    go(at);
    if (at < top) scroll(); // while the lines above are still there
    move_gap(at);
    u16 gone = count_lines(text + rest, removed);
    rest += removed;
    memcpy(text + gap, s, n);
    gap += n;
    u16 come = count_lines(s, n);
    cursor += n;
    line += come;
    lines += come - gone;
    if (mark != NOWHERE && mark > at) mark = mark >= at + removed ? mark + n - removed : at;
    // a second change before the screen is drawn may be in another line
    stale = gone || come || stale != FRESH ? ALL : ROW;
    changed = 1;
    return 1;
}

u8 replace(u16 at, u16 removed, const char *s, u16 n, u8 joined) {
    if (n <= removed || n - removed <= rest - gap) remember(at, removed, n, joined);
    typing = 0;
    return put(at, removed, s, n);
}

void type(char c) {
    if (replace(cursor, 0, &c, 1, 0)) typing = c != '\n';
}

void rub_out(void) {
    if (!cursor) return;
    if (replace(cursor - 1, 1, "", 0, 0)) typing = 1;
}

void undo(void) {
    u8 more;
    if (!last_edit) {
        say("NOTHING TO UNDO.");
        return;
    }
    do {
        struct Edit *e = last_edit;
        put(e->at, e->added, e->text, e->removed);
        more = e->joined;
        undo_used -= EDIT_COST + e->removed;
        last_edit = e->before;
        free(e);
    } while (more && last_edit);
}

void clear_text(void) {
    gap = cursor = line = lines = top = top_line = left = 0;
    rest = ROOM;
    mark = NOWHERE;
    stale = ALL;
    changed = typing = 0;
    forget_edits(&last_edit);
}

// ------------------------------------------------------------ commands

void new_line(void) {
    char s[TEXT_WIDTH + 1];
    u16 start = line_start(cursor);
    u8 n = 0;
    s[n++] = '\n'; // and as many spaces as this line starts with
    while (n < TEXT_WIDTH && start < cursor && *place(start) == ' ') {
        s[n++] = ' ';
        start++;
    }
    replace(cursor, 0, s, n, 0);
}

void go_column(u16 start) {
    u16 end = line_end(start);
    go(end - start < wanted ? end : start + wanted);
}

void move_lines(int by) {
    u16 p = line_start(cursor);
    for (; by < 0 && p; by++) p = line_start(p - 1);
    for (; by > 0; by--) {
        u16 end = line_end(p);
        if (end == length()) break;
        p = end + 1;
    }
    go_column(p);
}

u8 is_word(char c) { return isalnum(c) || c >= '`'; }

void delete_word(void) {
    u16 end = cursor, size = length();
    if (end == size) return;
    if (is_word(*place(end)))
        while (end < size && is_word(*place(end))) end++;
    else end++;
    while (end < size && *place(end) == ' ') end++;
    replace(cursor, end - cursor, "", 0, 0);
}

void delete_line(void) {
    u16 start = line_start(cursor), end = line_end(cursor);
    if (end < length()) end++;
    if (end > start) replace(start, end - start, "", 0, 0);
}

// Copies the marked text; cuts it too if asked.
void take(u8 cut) {
    if (mark == NOWHERE) {
        say("MARK ONE END FIRST: TAB, M.");
        return;
    }
    u16 from = mark < cursor ? mark : cursor;
    u16 n = mark < cursor ? cursor - mark : mark - cursor;
    if (n > CLIP_MAX) {
        say("TOO MUCH TEXT.");
        return;
    }
    free(clip);
    clip = malloc(n + 1);
    clip_size = 0;
    if (!clip) {
        say("NO MEMORY LEFT.");
        return;
    }
    copy_out(clip, from, n);
    clip_size = n;
    mark = NOWHERE;
    if (cut && n) replace(from, n, "", 0, 0);
}

void paste(void) {
    if (clip_size) replace(cursor, 0, clip, clip_size, 0);
}

// Where the needle is, looking from p on.
u16 search(u16 p) {
    move_gap(p);
    const char *found = strstr(text + rest, needle);
    return found ? gap + (found - (text + rest)) : NOWHERE;
}

void find(void) {
    if (!*needle) return;
    u16 p = cursor < length() ? search(cursor + 1) : NOWHERE;
    if (p == NOWHERE) {
        p = search(0);
        if (p == NOWHERE) {
            say("NOT FOUND.");
            return;
        }
        say("FROM THE START.");
    }
    go(p);
}

void replace_all(const char *with) {
    char message[ENTRY_MAX];
    u16 count = 0, p = 0, size = strlen(needle), n = strlen(with);
    while ((p = search(p)) != NOWHERE) {
        if (!replace(p, size, with, n, count != 0)) return;
        p += n;
        count++;
    }
    sprintf(message, "%u REPLACED.", count);
    say(message);
}

// Joins the lines of a paragraph and breaks them again.
void fill(void) {
    u16 from = line_start(cursor), to = line_end(cursor);
    if (from == to) return;
    while (from) {
        u16 p = line_start(from - 1);
        if (p == from - 1) break; // an empty line
        from = p;
    }
    while (to < length()) {
        u16 p = line_end(to + 1);
        if (p == to + 1) break;
        to = p;
    }
    u16 n = to - from;
    if (n > CLIP_MAX) {
        say("TOO MUCH TEXT.");
        return;
    }
    char *old = malloc(n + 1), *new = malloc(n + 1);
    if (old && new) {
        char *out = new, *start = new;
        copy_out(old, from, n);
        old[n] = 0;
        for (char *word = strtok(old, " \n"); word; word = strtok(NULL, " \n")) {
            u16 size = strlen(word);
            if (out > new) {
                if (out - start + 1 + size > FILL_WIDTH) {
                    *out++ = '\n';
                    start = out;
                } else *out++ = ' ';
            }
            strcpy(out, word);
            out += size;
        }
        replace(from, n, new, out - new, 0);
    } else say("NO MEMORY LEFT.");
    free(new);
    free(old);
}

void count_words(void) {
    char message[TEXT_WIDTH + 1];
    u16 words = 0, letters = 0, size = length();
    u8 inside = 0;
    move_gap(size);
    for (const char *p = text, *end = p + size; p < end; p++) {
        u8 now = is_word(*p);
        if (now) {
            letters++;
            if (!inside) words++;
        }
        inside = now;
    }
    snprintf(message, sizeof message, "%u WORDS, %u LETTERS, %u CHARACTERS, %u LINES.", words, letters, size, lines + 1);
    say(message);
}

// ------------------------------------------------------------ the tape

// A file is "TX", the name and 0; then records of up to BLOCK characters, with
// their number before them and their sum after; the last one is empty. Zeros
// and the sync byte before a record give time to put away the one before.
void start_record(u8 zeros) {
    while (zeros--) rk_tape_out(0);
    rk_tape_out(0xE6);
}

void save(void) {
    const char *s = name;
    u16 p = 0, size = length();
    u8 n;
    move_gap(size); // the text is in one piece now
    start_record(255);
    rk_tape_out('T');
    rk_tape_out('X');
    do rk_tape_out(*s);
    while (*s++);
    do {
        u16 sum = 0;
        n = size - p < BLOCK ? size - p : BLOCK;
        start_record(16);
        rk_tape_out(n);
        for (const char *q = text + p, *end = q + n; q < end; q++) {
            sum += *q;
            rk_tape_out(*q);
        }
        rk_tape_out(sum >> 8);
        rk_tape_out(sum);
        p += n;
    } while (n);
    rk_video_init();
    changed = 0;
}

// Reads a file into an empty text.
const char *load(void) {
    const char *result = "TAPE ERROR. THE TEXT ENDS THERE.";
    if (rk_tape_in(0xFF) == 'T' && rk_tape_in(8) == 'X') {
        char *to = name;
        char c;
        do *to++ = c = rk_tape_in(8);
        while (c && to < name + NAME_MAX);
        *to = 0;
        for (;;) {
            u8 n = rk_tape_in(0xFF);
            u16 sum = 0;
            if (n > BLOCK || n > ROOM - gap) break;
            for (char *q = text + gap, *end = q + n; q < end; q++) sum += *q = rk_tape_in(8);
            sum -= rk_tape_in(8) << 8;
            sum -= rk_tape_in(8);
            if (sum) break;
            if (!n) {
                result = "LOADED.";
                break;
            }
            gap += n;
        }
    } else result = "NOT A TEXT OF FOLIO.";
    rk_video_init();
    lines = count_lines(text, gap);
    return result;
}

// ------------------------------------------------------------ drawing

void draw_status(void) {
    char s[TEXT_WIDTH + 1];
    snprintf(s, sizeof s, "%-16s%cLINE %u/%u  COLUMN %u  FREE %u%s", name, changed ? '*' : ' ', line + 1, lines + 1, column() + 1, rest - gap,
             mark == NOWHERE ? "" : "  MARK");
    put_line(STATUS, s);
}

// Shows the line at p and returns where the next one starts, or NOWHERE.
u16 draw_row(u8 y, u16 p) {
    char *to = &SCREEN[TEXT_TOP + TEXT + y][TEXT_LEFT];
    u8 n = 0;
    u16 end = NOWHERE;
    if (p != NOWHERE) {
        end = line_end(p);
        if (end - p > left) {
            u16 shown = end - p - left;
            n = shown < TEXT_WIDTH ? shown : TEXT_WIDTH;
            copy_out(to, p + left, n);
        }
        end = end < length() ? end + 1 : NOWHERE;
    }
    memset(to + n, ' ', TEXT_WIDTH - n);
    return end;
}

void draw(void) {
    scroll();
    if (stale == ALL) {
        u16 p = top;
        for (u8 y = 0; y < ROWS; y++) p = draw_row(y, p);
    } else if (stale == ROW) draw_row(line - top_line, line_start(cursor));
    stale = FRESH;
    draw_status();
}

void help(void) { put_line(HELP, "TAB: MENU   CLEAR: DELETE   CONTROL + A E R C K T F B V U"); }

// ------------------------------------------------------------ the keyboard

// Edits s on the entry line. Returns 0 after ESC.
u8 ask(const char *prompt, char *s, u8 max) {
    char shown[TEXT_WIDTH + 1];
    u8 n = strlen(s);
    for (;;) {
        strcpy(shown, prompt);
        strcat(shown, s);
        say(shown);
        gotoxy(strlen(shown), ENTRY);
        char key = rk_getc();
        switch (key) {
        case KEY_ENTER:
        case KEY_ESC:
            say("");
            return key == KEY_ENTER;
        case KEY_LEFT:
        case RUBOUT:
            if (n) s[--n] = 0;
            break;
        case KEY_CLEAR:
            s[n = 0] = 0;
            break;
        default:
            if (key >= ' ' && key < 0x7F && n < max) {
                s[n++] = key;
                s[n] = 0;
            }
        }
    }
}

const char sample[] =
    "THE LIGHTHOUSE\n\n"
    "THE KEEPER WROTE ONE LINE IN THE BOOK EVERY NIGHT: THE WIND, THE SHIPS, THE OIL THAT WAS LEFT. "
    "IN FORTY YEARS HE HAD MISSED TWO NIGHTS, AND HE REMEMBERED BOTH OF THEM BETTER THAN ALL THE OTHERS.\n\n"
    "    ONE WAS A WEDDING.\n"
    "    ONE WAS A STORM.\n\n"
    "NOBODY EVER ASKED TO READ THE BOOK.\n"
    "NOBODY BUT THE SEA,\n"
    "WHICH TOOK IT IN THE END.\n";

// Returns 0 to leave.
u8 menu(void) {
    char with[ENTRY_MAX + 1] = "";
    char number[6] = "";
    put_line(ENTRY, "MARK  CUT (X)  COPY  PASTE  FIND  REPLACE  GO TO  JOIN  UNDO");
    put_line(HELP, "WORDS  NEW  EXAMPLE  SAVE  LOAD  QUIT   PRESS THE FIRST LETTER");
    char key = rk_getc();
    say("");
    help();
    typing = 0;
    switch (key) {
    case 'M': mark = cursor; break;
    case 'X': take(1); break;
    case 'C': take(0); break;
    case 'P': paste(); break;
    case 'F':
        if (ask("FIND: ", needle, ENTRY_MAX)) find();
        break;
    case 'R':
        if (ask("REPLACE: ", needle, ENTRY_MAX) && *needle && ask("WITH: ", with, ENTRY_MAX)) replace_all(with);
        break;
    case 'G':
        if (ask("GO TO LINE: ", number, 5)) {
            u16 to = atoi(number);
            if (to) {
                wanted = 0;
                go(0);
                move_lines(to - 1);
            }
        }
        break;
    case 'J': fill(); break;
    case 'U': undo(); break;
    case 'W': count_words(); break;
    case 'N':
    case 'E':
    case 'L':
    case 'Q':
        if (changed) {
            say("THE TEXT IS NOT SAVED. PRESS Y TO LOSE IT.");
            if (rk_getc() != 'Y') {
                say("");
                break;
            }
            say("");
        }
        if (key == 'Q') return 0;
        clear_text();
        strcpy(name, "UNTITLED");
        if (key == 'E') {
            put(0, 0, sample, sizeof sample - 1);
            go(0);
            changed = 0;
        }
        if (key == 'L') {
            draw();
            say("START THE TAPE...");
            say(load());
            stale = ALL;
        }
        break;
    case 'S':
        if (!ask("NAME: ", name, NAME_MAX)) break;
        say("START THE TAPE, THEN PRESS A KEY.");
        rk_getc();
        save();
        say("SAVED.");
    }
    return 1;
}

#ifdef TRACE
void trace(void) {
    for (u8 y = 0; y < TEXT_HEIGHT; y++) {
        for (u8 x = 0; x < TEXT_WIDTH; x++) rk_putc(SCREEN[TEXT_TOP + y][TEXT_LEFT + x]);
        printf("|\n");
    }
    printf("%u %u %u %u\n", cursor, line, mark, undo_used);
}
#else
#define trace()
#endif

void main() {
    u8 vertical = 0; // the last key moved up or down
    text = malloc(ROOM + 1);
    if (!text) {
        puts("NO MEMORY");
        return;
    }
    text[ROOM] = 0; // for strstr
    clrscr();
    clear_text();
    say("F O L I O   A TEXT EDITOR. TAB, THEN E SHOWS AN EXAMPLE.");
    help();
    for (;;) {
        draw();
        trace();
        gotoxy(column() - left, TEXT + line - top_line);
        char key = rk_getc();
        say("");
        if (key == KEY_UP || key == KEY_DOWN || key == CTRL('R') || key == CTRL('C')) {
            if (!vertical) wanted = column();
            vertical = 1;
            typing = 0;
            move_lines(key == KEY_UP ? -1 : key == KEY_DOWN ? 1 : key == CTRL('R') ? -(ROWS - 1) : ROWS - 1);
            continue;
        }
        vertical = 0;
        if (key == KEY_LEFT || key == KEY_RIGHT || (key < ' ' && key != KEY_ENTER)) typing = 0;
        switch (key) {
        case KEY_LEFT: if (cursor) go(cursor - 1); break;
        case KEY_RIGHT: if (cursor < length()) go(cursor + 1); break;
        case KEY_HOME: go(0); break;
        case CTRL('A'): go(line_start(cursor)); break;
        case CTRL('E'): go(line_end(cursor)); break;
        case KEY_ENTER: new_line(); break;
        case RUBOUT: rub_out(); break;
        case KEY_CLEAR: if (cursor < length()) replace(cursor, 1, "", 0, 0); break;
        case CTRL('K'): delete_line(); break;
        case CTRL('T'): delete_word(); break;
        case CTRL('F'): find(); break;
        case CTRL('B'): mark = cursor; break;
        case CTRL('V'): paste(); break;
        case CTRL('U'): undo(); break;
        case KEY_TAB:
            if (!menu()) {
                clrscr();
                return;
            }
            break;
        default:
            if (key >= ' ' && key < 0x7F) type(key);
        }
    }
}
