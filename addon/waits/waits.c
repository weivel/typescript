#include "waits.h"

#include <stdlib.h>

#if defined(_WIN32)
#include <windows.h>
static SRWLOCK lock = SRWLOCK_INIT;
static CONDITION_VARIABLE changed = CONDITION_VARIABLE_INIT;
#define TAKE_LOCK() AcquireSRWLockExclusive(&lock)
#define GIVE_LOCK() ReleaseSRWLockExclusive(&lock)
#define WAIT_FOR_CHANGE() SleepConditionVariableSRW(&changed, &lock, INFINITE, 0)
#define TELL_CHANGE() WakeAllConditionVariable(&changed)
#define THREAD_RESULT DWORD WINAPI
#else
#include <pthread.h>
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t changed = PTHREAD_COND_INITIALIZER;
#define TAKE_LOCK() pthread_mutex_lock(&lock)
#define GIVE_LOCK() pthread_mutex_unlock(&lock)
#define WAIT_FOR_CHANGE() pthread_cond_wait(&changed, &lock)
#define TELL_CHANGE() pthread_cond_broadcast(&changed)
#define THREAD_RESULT void *
#endif

struct waits_line {
    uint64_t heard;
    uint32_t calls_inside;
    waits_ear told;
};

/** Everything `read` is handed. */
typedef struct handed {
    const waits_note *note;
    const char *text;
    const uint64_t *numbers;
    size_t number_count;
} handed;

static int32_t gate_is_shut;
static waits_counts counts;
/** Whom a ring tells, NULL for nobody; the lock's. */
static waits_line *kept_last;
static waits_line overheard;

static uint64_t add_bytes(uint64_t sum, const void *bytes, size_t length) {
    const uint8_t *at = bytes;
    size_t index;
    for (index = 0; index < length; index++) {
        sum = (sum ^ at[index]) * 1099511628211u;
    }
    return sum;
}

static uint64_t add_text(uint64_t sum, const char *text) {
    size_t length = 0;
    while (text != NULL && text[length] != 0) {
        length++;
    }
    return add_bytes(sum, text == NULL ? "" : text, length + 1);
}

static uint64_t add_notes(uint64_t sum, const waits_note *note) {
    size_t index;
    for (; note != NULL; note = note->next) {
        sum = add_text(sum, note->name);
        sum = add_bytes(sum, note->bytes, note->bytes_length);
        for (index = 0; index < note->text_count; index++) {
            sum = add_text(sum, note->texts[index]);
        }
    }
    return sum;
}

/** A sum of all that was handed, small enough for a JavaScript number. */
static uint64_t sum_of(const handed *read) {
    uint64_t sum = add_text(add_notes(14695981039346656037u, read->note), read->text);
    return add_bytes(sum, read->numbers, read->number_count * sizeof *read->numbers) >> 12;
}

static void wait_at_the_gate(void) {
    TAKE_LOCK();
    counts.waiting++;
    while (gate_is_shut) {
        WAIT_FOR_CHANGE();
    }
    counts.waiting--;
    GIVE_LOCK();
}

static void count_returned(int is_changed) {
    TAKE_LOCK();
    counts.returned++;
    counts.changed += is_changed ? 1u : 0u;
    GIVE_LOCK();
}

static weivel_status read_twice(void *context, const waits_note *note, const char *text, const uint64_t *numbers,
                                size_t number_count, waits_report *report) {
    const handed read = {note, text, numbers, number_count};
    const uint64_t before = sum_of(&read);
    (void)context;
    report->before = before;
    wait_at_the_gate();
    report->after = sum_of(&read);
    count_returned(report->before != before || report->after != before);
    return WEIVEL_STATUS_OK;
}

static weivel_status open_line(void *context, const waits_note *note, waits_line **opened) {
    const handed read = {note, NULL, NULL, 0};
    const uint64_t before = sum_of(&read);
    waits_line *line = calloc(1, sizeof *line);
    (void)context;
    if (line == NULL) {
        return WEIVEL_STATUS_OUT_OF_MEMORY;
    }
    wait_at_the_gate();
    count_returned(sum_of(&read) != before);
    *opened = line;
    return WEIVEL_STATUS_OK;
}

static void change_calls_inside(waits_line *line, int is_entering) {
    TAKE_LOCK();
    line->calls_inside += is_entering ? 1u : (uint32_t)-1;
    GIVE_LOCK();
}

static weivel_status hear(void *context, waits_line *line, uint64_t *heard) {
    (void)context;
    change_calls_inside(line, 1);
    wait_at_the_gate();
    TAKE_LOCK();
    *heard = ++line->heard;
    GIVE_LOCK();
    change_calls_inside(line, 0);
    count_returned(0);
    return WEIVEL_STATUS_OK;
}

static weivel_status tell(void *context, const waits_ear *told, uint64_t times) {
    weivel_status status = WEIVEL_STATUS_OK;
    uint64_t value;
    (void)context;
    for (value = 0; value < times && status == WEIVEL_STATUS_OK; value++) {
        status = told->hear(told->context, value);
    }
    count_returned(0);
    return status;
}

static void keep_last(waits_line *line, const waits_ear *told) {
    TAKE_LOCK();
    line->told = *told;
    kept_last = line;
    GIVE_LOCK();
}

static weivel_status keep(void *context, const waits_ear *told, waits_line **kept) {
    waits_line *line = calloc(1, sizeof *line);
    (void)context;
    if (line == NULL) {
        return WEIVEL_STATUS_OUT_OF_MEMORY;
    }
    keep_last(line, told);
    *kept = line;
    return WEIVEL_STATUS_OK;
}

static weivel_status overhear(void *context, const waits_ear *told) {
    (void)context;
    keep_last(&overheard, told);
    return WEIVEL_STATUS_OK;
}

/** 0 when nobody is kept. */
static int find_kept(waits_ear *told) {
    int is_kept;
    TAKE_LOCK();
    is_kept = kept_last != NULL;
    if (is_kept) {
        *told = kept_last->told;
    }
    GIVE_LOCK();
    return is_kept;
}

static weivel_status ring_here(void *context, uint64_t times) {
    weivel_status status = WEIVEL_STATUS_OK;
    waits_ear told;
    uint64_t value;
    (void)context;
    for (value = 0; value < times && status == WEIVEL_STATUS_OK; value++) {
        status = find_kept(&told) ? told.hear(told.context, value) : WEIVEL_STATUS_NONE;
    }
    return status;
}

static weivel_status ring(void *context, uint64_t times) {
    const weivel_status status = ring_here(context, times);
    count_returned(0);
    return status;
}

static THREAD_RESULT ring_on_this_thread(void *times) {
    weivel_status status;
    wait_at_the_gate();
    status = ring_here(NULL, (uint64_t)(uintptr_t)times);
    TAKE_LOCK();
    counts.rung_alone++;
    counts.refused_alone += status == WEIVEL_STATUS_REFUSED ? 1u : 0u;
    GIVE_LOCK();
    return 0;
}

static weivel_status ring_alone(void *context, uint64_t times) {
    void *argument = (void *)(uintptr_t)times;
    (void)context;
#if defined(_WIN32)
    {
        HANDLE thread = CreateThread(NULL, 0, ring_on_this_thread, argument, 0, NULL);
        if (thread == NULL) {
            return WEIVEL_STATUS_OUT_OF_MEMORY;
        }
        CloseHandle(thread);
    }
#else
    {
        pthread_t thread;
        if (pthread_create(&thread, NULL, ring_on_this_thread, argument) != 0) {
            return WEIVEL_STATUS_OUT_OF_MEMORY;
        }
        pthread_detach(thread);
    }
#endif
    return WEIVEL_STATUS_OK;
}

static void release_line(void *context, waits_line *opened) {
    int is_inside;
    (void)context;
    TAKE_LOCK();
    if (kept_last == opened) {
        kept_last = NULL;
    }
    is_inside = opened->calls_inside > 0;
    counts.lines_released++;
    counts.released_under_call += is_inside ? 1u : 0u;
    GIVE_LOCK();
    if (!is_inside) {
        free(opened);
    }
}

static const waits_desk desk = {sizeof(waits_desk), NULL, read_twice, open_line, hear, tell,
                                keep, overhear, ring, ring_here, ring_alone, release_line};

const void *waits_desk_definition(void) {
    return &desk;
}

void waits_begin(int32_t shut) {
    static const waits_counts none = {0};
    TAKE_LOCK();
    counts = none;
    gate_is_shut = shut;
    TELL_CHANGE();
    GIVE_LOCK();
}

void waits_open_gate(void) {
    TAKE_LOCK();
    gate_is_shut = 0;
    TELL_CHANGE();
    GIVE_LOCK();
}

void waits_count(waits_counts *into) {
    TAKE_LOCK();
    *into = counts;
    GIVE_LOCK();
}
