#ifndef WEIVEL_WAITS_H
#define WEIVEL_WAITS_H

/**
 * @file
 * A library for the tests of blocking calls: each of its blocking operations reads all it was handed, waits until the
 * test opens the gate, and reads it again, so an input that moved, changed or was freed meanwhile is counted.
 */

#include <stddef.h>
#include <stdint.h>

#include "weivel/core.h"

#if defined(_WIN32)
#define WAITS_API __declspec(dllexport)
#else
#define WAITS_API __attribute__((visibility("default")))
#endif

/** A line someone opened, opaque to everyone but the library. */
typedef struct waits_line waits_line;

/** What a call is handed to read. First shape ends at `next`. */
typedef struct waits_note {
    uint32_t size;
    const char *name;
    const uint8_t *bytes;
    size_t bytes_length;
    const char *const *texts;
    size_t text_count;
    const struct waits_note *next;
} waits_note;

/** What a call read before it waited and after. First shape ends at `after`. */
typedef struct waits_report {
    uint32_t size;
    uint64_t before;
    uint64_t after;
} waits_report;

/** Whom a call tells. First shape ends at `hear`. */
typedef struct waits_ear {
    uint32_t size;
    void *context;
    weivel_status (*hear)(void *context, uint64_t value);
} waits_ear;

/**
 * Reads, opens lines and hears them. First shape ends at `release_line`.
 *
 * @revision 1
 */
typedef struct waits_desk {
    uint32_t size;
    void *context;
    /** Reads all it is handed twice. @blocking until the gate is open. */
    weivel_status (*read)(void *context, const waits_note *note, const char *text, const uint64_t *numbers,
                          size_t number_count, waits_report *report);
    /** Opens the line `note` describes. @blocking until the gate is open. */
    weivel_status (*open)(void *context, const waits_note *note, waits_line **opened);
    /** How often `line` was heard. @blocking until the gate is open. */
    weivel_status (*hear)(void *context, waits_line *line, uint64_t *heard);
    /** Tells `told` each number below `times`. @blocking until it was told. @borrows it calls `told` during the call. */
    weivel_status (*tell)(void *context, const waits_ear *told, uint64_t times);
    void (*release_line)(void *context, waits_line *opened);
} waits_desk;

/** What the library saw since the last `waits_begin`. */
typedef struct waits_counts {
    uint32_t waiting;
    uint32_t returned;
    /** Calls that read something else after they waited than before. */
    uint32_t changed;
    uint32_t lines_released;
    /** Lines released while a call was inside with them. */
    uint32_t released_under_call;
} waits_counts;

/** Answers the desk, one static waits_desk living until the library is unloaded. */
WAITS_API const void *waits_desk_definition(void);

/** Answers the text of the desk's contract, `waits-desk`. */
WAITS_API const char *waits_contracts(void);

/** Forgets every count and shuts the gate, or opens it. Called while no call is inside. */
WAITS_API void waits_begin(int32_t shut);
WAITS_API void waits_open_gate(void);
WAITS_API void waits_count(waits_counts *counts);

#endif
