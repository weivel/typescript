#if !defined(_WIN32)
#define _POSIX_C_SOURCE 200809L
#endif

#include "reels.h"

#if defined(_WIN32)
#include <windows.h>
typedef volatile LONG counter;
#else
#include <time.h>
typedef volatile int32_t counter;
#endif

enum { reel_capacity = 1024 };

struct reel {
    uint64_t position;
    counter calls_inside;
    counter is_released;
    /** Whether a booth loaded it, whose loan has to outlive it. */
    int32_t is_from_booth;
};

static reel reels[reel_capacity];
static counter loaded_count;
static counter gate_is_shut;
static counter entered;
static counter released;
static counter released_under_call;
static counter met_released;
static counter loans_released;
static counter released_after_loan;

static int32_t add(counter *to, int32_t amount) {
#if defined(_WIN32)
    return (int32_t)InterlockedExchangeAdd(to, amount) + amount;
#else
    return __atomic_add_fetch(to, amount, __ATOMIC_SEQ_CST);
#endif
}

static int32_t read_of(counter *of) {
    return add(of, 0);
}

static void set(counter *to, int32_t value) {
#if defined(_WIN32)
    InterlockedExchange(to, value);
#else
    __atomic_store_n(to, value, __ATOMIC_SEQ_CST);
#endif
}

static void wait_a_little(void) {
#if defined(_WIN32)
    Sleep(1);
#else
    const struct timespec millisecond = {0, 1000000};
    nanosleep(&millisecond, NULL);
#endif
}

static weivel_status load_reel(uint64_t start, int32_t is_from_booth, reel **loaded) {
    int32_t at = add(&loaded_count, 1) - 1;
    if (at >= reel_capacity) {
        return WEIVEL_STATUS_OUT_OF_MEMORY;
    }
    reels[at].position = start;
    reels[at].is_from_booth = is_from_booth;
    set(&reels[at].is_released, 0);
    *loaded = &reels[at];
    return WEIVEL_STATUS_OK;
}

static weivel_status load(void *context, uint64_t start, reel **loaded) {
    (void)context;
    return load_reel(start, 0, loaded);
}

static weivel_status load_from_booth(void *context, uint64_t start, reel **loaded) {
    (void)context;
    return load_reel(start, 1, loaded);
}

static void release_reel(void *context, reel *loaded) {
    (void)context;
    if (read_of(&loaded->calls_inside) > 0) {
        add(&released_under_call, 1);
    }
    if (loaded->is_from_booth && read_of(&loans_released) > 0) {
        add(&released_after_loan, 1);
    }
    set(&loaded->is_released, 1);
    add(&released, 1);
}

static weivel_status frame_after(reel *playing, uint64_t skip, uint64_t *frame) {
    int32_t was_released = read_of(&playing->is_released);
    add(&playing->calls_inside, 1);
    add(&entered, 1);
    while (read_of(&gate_is_shut)) {
        wait_a_little();
    }
    if (was_released || read_of(&playing->is_released)) {
        add(&met_released, 1);
    }
    playing->position += skip + 1;
    *frame = playing->position;
    add(&playing->calls_inside, -1);
    return WEIVEL_STATUS_OK;
}

static weivel_status next(void *context, reel *playing, uint64_t *frame) {
    (void)context;
    return frame_after(playing, 0, frame);
}

static weivel_status splice(void *context, const reel_clip *clip, uint64_t *frame) {
    (void)context;
    return frame_after(clip->reel, clip->skip, frame);
}

static const reel_booth booth = {sizeof(reel_booth), NULL, load_from_booth, release_reel};

static weivel_status lend(void *context, reel_loan *loan) {
    (void)context;
    loan->booth = &booth;
    return WEIVEL_STATUS_OK;
}

static void release_loan(void *context, reel_loan *loan) {
    (void)context;
    (void)loan;
    add(&loans_released, 1);
}

static const reel_player player = {sizeof(reel_player), NULL, load, next, splice, lend, release_reel, release_loan};

const void *reel_player_definition(void) {
    return &player;
}

const char *reels_contracts(void) {
    return "weivel-contracts 1\n"
           "contract reel-player 1\n"
           "  answered-by reel_player_definition\n"
           "definition reel_player 6\n"
           "operation reel_player load status\n"
           "  parameter context context input none - - -\n"
           "  parameter start u64 input none - - -\n"
           "  parameter loaded handle answer none reel - release_reel\n"
           "operation reel_player next status\n"
           "  parameter context context input none - - -\n"
           "  parameter playing handle input none reel - release_reel\n"
           "  parameter frame u64 answer none - - -\n"
           "  blocks\n"
           "operation reel_player splice status\n"
           "  parameter context context input none - - -\n"
           "  parameter clip pointer input struct reel_clip - -\n"
           "  parameter frame u64 answer none - - -\n"
           "  blocks\n"
           "operation reel_player lend status\n"
           "  parameter context context input none - - -\n"
           "  parameter loan pointer answer struct reel_loan - release_loan\n"
           "operation reel_player release_reel nothing\n"
           "  parameter context context input none - - -\n"
           "  parameter loaded handle input none reel - release_reel\n"
           "operation reel_player release_loan nothing\n"
           "  parameter context context input none - - -\n"
           "  parameter loan pointer answer struct reel_loan - -\n"
           "struct reel_player reel_clip sized 3\n"
           "  member size u32 none - - -\n"
           "  member reel handle none reel - release_reel\n"
           "  member skip u64 none - - -\n"
           "struct reel_player reel_loan sized 2\n"
           "  member size u32 none - - -\n"
           "  member booth definition none reel_booth - -\n"
           "struct reel_player reel_player sized 2\n"
           "  member size u32 none - - -\n"
           "  member context context none - - -\n"
           "definition reel_booth 2\n"
           "operation reel_booth load status\n"
           "  parameter context context input none - - -\n"
           "  parameter start u64 input none - - -\n"
           "  parameter loaded handle answer none reel - release_reel\n"
           "operation reel_booth release_reel nothing\n"
           "  parameter context context input none - - -\n"
           "  parameter loaded handle input none reel - release_reel\n"
           "struct reel_booth reel_booth sized 2\n"
           "  member size u32 none - - -\n"
           "  member context context none - - -\n"
           "end 48\n";
}

void reels_begin(int32_t shut) {
    set(&loaded_count, 0);
    set(&entered, 0);
    set(&released, 0);
    set(&released_under_call, 0);
    set(&met_released, 0);
    set(&loans_released, 0);
    set(&released_after_loan, 0);
    set(&gate_is_shut, shut);
}

void reels_open_gate(void) {
    set(&gate_is_shut, 0);
}

void reels_count(reel_counts *counts) {
    counts->entered = (uint32_t)read_of(&entered);
    counts->released = (uint32_t)read_of(&released);
    counts->released_under_call = (uint32_t)read_of(&released_under_call);
    counts->met_released = (uint32_t)read_of(&met_released);
    counts->loans_released = (uint32_t)read_of(&loans_released);
    counts->released_after_loan = (uint32_t)read_of(&released_after_loan);
}
