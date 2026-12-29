#include "call_memory.h"

#include <stdint.h>
#include <stdlib.h>

/** What most calls' texts, structs and answers fit in, so that one allocation serves them. */
#define FIRST_WORDS 64u
#define LATER_WORDS 512u

typedef struct memory_chunk {
    struct memory_chunk *next;
    uint64_t words[1];
} memory_chunk;

struct call_memory {
    call_memories *opener;
    call_memory *previous;
    call_memory *next;
    memory_chunk *chunks;
    uint64_t *free_words;
    size_t free_count;
    int is_lent;
    uint64_t first_words[FIRST_WORDS];
};

call_memory *opens_call_memory(call_memories *opener) {
    call_memory *memory = calloc(1, sizeof *memory);
    if (memory == NULL) {
        return NULL;
    }
    memory->opener = opener;
    memory->next = opener->first;
    if (memory->next != NULL) {
        memory->next->previous = memory;
    }
    opener->first = memory;
    memory->free_words = memory->first_words;
    memory->free_count = FIRST_WORDS;
    return memory;
}

static int adds_chunk(call_memory *memory, size_t words) {
    size_t count = words > LATER_WORDS ? words : LATER_WORDS;
    memory_chunk *chunk;
    if (count > (SIZE_MAX - sizeof *chunk) / sizeof(uint64_t)) {
        return 0;
    }
    chunk = calloc(1, sizeof *chunk + count * sizeof(uint64_t));
    if (chunk == NULL) {
        return 0;
    }
    chunk->next = memory->chunks;
    memory->chunks = chunk;
    memory->free_words = chunk->words;
    memory->free_count = count;
    return 1;
}

void *takes_call_memory(call_memory *memory, size_t size) {
    size_t words = size / sizeof(uint64_t) + (size % sizeof(uint64_t) != 0);
    void *taken;
    if (words > memory->free_count && !adds_chunk(memory, words)) {
        return NULL;
    }
    taken = memory->free_words;
    memory->free_words += words;
    memory->free_count -= words;
    return taken;
}

void lends_call_memory(call_memory *memory) {
    memory->is_lent = 1;
}

void takes_back_call_memory(call_memory *memory) {
    memory->is_lent = 0;
}

static void leaves_opener(call_memory *memory) {
    if (memory->opener == NULL) {
        return;
    }
    if (memory->previous != NULL) {
        memory->previous->next = memory->next;
    } else {
        memory->opener->first = memory->next;
    }
    if (memory->next != NULL) {
        memory->next->previous = memory->previous;
    }
    memory->opener = NULL;
}

void frees_call_memory(call_memory *memory) {
    memory_chunk *chunk = memory->chunks;
    leaves_opener(memory);
    while (chunk != NULL) {
        memory_chunk *next = chunk->next;
        free(chunk);
        chunk = next;
    }
    free(memory);
}

void abandons_call_memories(call_memories *opener) {
    while (opener->first != NULL) {
        call_memory *memory = opener->first;
        if (memory->is_lent) {
            leaves_opener(memory);
        } else {
            frees_call_memory(memory);
        }
    }
}
