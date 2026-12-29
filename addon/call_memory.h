#ifndef WEIVEL_ADDON_CALL_MEMORY_H
#define WEIVEL_ADDON_CALL_MEMORY_H

/**
 * @file
 * The memory of the calls on a pool: what each reads its inputs from and writes its answers into. JavaScript opens one
 * per call and frees it, but one lent to a running call outlives the environment that opened it, and is then freed by
 * whoever sees the call return.
 *
 * Threads. All of it is the event loop's, but for frees_call_memory of an abandoned memory, which any one thread calls.
 */

#include <stddef.h>

typedef struct call_memory call_memory;

/** Every memory one environment opened and has not freed; empty when zeroed. */
typedef struct call_memories {
    call_memory *first;
} call_memories;

/** NULL when there is no memory. */
call_memory *opens_call_memory(call_memories *opener);

/** `size` zeroed bytes aligned for any scalar or pointer, which never move; NULL when there is no memory. */
void *takes_call_memory(call_memory *memory, size_t size);

/** Marks `memory` as read and written by a call from now on, and as not any more. */
void lends_call_memory(call_memory *memory);
void takes_back_call_memory(call_memory *memory);

void frees_call_memory(call_memory *memory);

/** At the environment's end: frees every memory no call runs on, and leaves each other one to its call. */
void abandons_call_memories(call_memories *opener);

#endif
