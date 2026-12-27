#ifndef WEIVEL_TEST_REELS_H
#define WEIVEL_TEST_REELS_H

/**
 * @file
 * A library whose blocking operations take a handle and wait inside it: a player loads reels, and `next` reads the next
 * frame of one, as a stream is read. A test shuts the gate, and every blocking call then waits in the library, its reel
 * in its hands, until the test opens it.
 *
 * A released reel is never given back to the platform but marked, so a call that meets one is counted, not a crash.
 */

#include <stddef.h>
#include <stdint.h>

#include "weivel/core.h"

#if defined(_WIN32)
#define REELS_API __declspec(dllexport)
#else
#define REELS_API __attribute__((visibility("default")))
#endif

/** One reel, opaque to everyone but the library. */
typedef struct reel reel;

/** A reel inside a struct, with how many of its frames to pass over. */
typedef struct reel_clip {
    uint32_t size;
    reel *reel;
    uint64_t skip;
} reel_clip;

/** Loads reels as the player does, lent by it. */
typedef struct reel_booth {
    uint32_t size;
    void *context;
    weivel_status (*load)(void *context, uint64_t start, reel **loaded);
    void (*release_reel)(void *context, reel *loaded);
} reel_booth;

/** What `lend` answers, which `release_loan` takes back once every reel of its booth is released. */
typedef struct reel_loan {
    uint32_t size;
    const reel_booth *booth;
} reel_loan;

typedef struct reel_player {
    uint32_t size;
    void *context;
    weivel_status (*load)(void *context, uint64_t start, reel **loaded);
    /** The next frame of `playing`. @blocking */
    weivel_status (*next)(void *context, reel *playing, uint64_t *frame);
    /** The next frame of the clip's reel, `skip` frames passed over. @blocking */
    weivel_status (*splice)(void *context, const reel_clip *clip, uint64_t *frame);
    weivel_status (*lend)(void *context, reel_loan *loan);
    void (*release_reel)(void *context, reel *loaded);
    void (*release_loan)(void *context, reel_loan *loan);
} reel_player;

/** What the library saw since the last `reels_begin`. */
typedef struct reel_counts {
    /** Blocking calls that entered the library. */
    uint32_t entered;
    /** Reels released. */
    uint32_t released;
    /** Reels released while a call was inside with them. */
    uint32_t released_under_call;
    /** Calls that were handed a reel already released, or found theirs released once they went on. */
    uint32_t met_released;
    /** Loans released. */
    uint32_t loans_released;
    /** Reels released by a booth whose loan was gone already. */
    uint32_t released_after_loan;
} reel_counts;

REELS_API const void *reel_player_definition(void);
REELS_API const char *reels_contracts(void);

/** Forgets every count and shuts the gate, or opens it. */
REELS_API void reels_begin(int32_t shut);
REELS_API void reels_open_gate(void);
REELS_API void reels_count(reel_counts *counts);

#endif
