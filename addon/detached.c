#if !defined(_WIN32) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#include "detached.h"

#include <stdlib.h>

#ifdef _WIN32
#include <windows.h>
#else
#include <dlfcn.h>
#include <pthread.h>
#endif

void pins_the_addon(void) {
    static int pinned;
    if (pinned) {
        return;
    }
#ifdef _WIN32
    {
        HMODULE module;
        pinned = GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_PIN | GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS,
                                    (LPCWSTR)(void *)pins_the_addon, &module) != 0;
    }
#else
    {
        Dl_info found;
        if (dladdr((void *)pins_the_addon, &found) != 0 && found.dli_fname != NULL) {
            pinned = dlopen(found.dli_fname, RTLD_NOW | RTLD_NODELETE) != NULL;
        }
    }
#endif
}

typedef struct detached_work {
    void (*work)(void *);
    void *argument;
} detached_work;

#ifdef _WIN32
static DWORD WINAPI detached_entry(LPVOID context) {
#else
static void *detached_entry(void *context) {
#endif
    detached_work work = *(detached_work *)context;
    free(context);
    work.work(work.argument);
#ifdef _WIN32
    return 0;
#else
    return NULL;
#endif
}

int runs_detached(void (*work)(void *), void *argument) {
    detached_work *made = malloc(sizeof *made);
#ifdef _WIN32
    HANDLE thread;
#else
    pthread_t thread;
    pthread_attr_t attributes;
#endif
    if (made == NULL) {
        return 0;
    }
    made->work = work;
    made->argument = argument;
#ifdef _WIN32
    thread = CreateThread(NULL, 0, detached_entry, made, 0, NULL);
    if (thread != NULL) {
        CloseHandle(thread);
        return 1;
    }
#else
    pthread_attr_init(&attributes);
    pthread_attr_setdetachstate(&attributes, PTHREAD_CREATE_DETACHED);
    if (pthread_create(&thread, &attributes, detached_entry, made) == 0) {
        pthread_attr_destroy(&attributes);
        return 1;
    }
    pthread_attr_destroy(&attributes);
#endif
    free(made);
    return 0;
}
