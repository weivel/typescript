/**
 * @file
 * A library whose unloading never returns: once it is unloaded it says so on standard error and stays there.
 *
 * @implNote On Windows it stays only where the program unloads it, not where the process ends, since a process held
 * there can no longer be killed from outside.
 */

#if !defined(_WIN32)
#define _POSIX_C_SOURCE 200809L
#endif

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

#if defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#define LASTING_API __declspec(dllexport)
#else
#include <unistd.h>
#define LASTING_API __attribute__((visibility("default")))
#endif

LASTING_API int32_t lasting_nothing(const uint8_t *input, size_t input_length, uint8_t **output, size_t *output_length);
LASTING_API void lasting_release(uint8_t *buffer);

int32_t lasting_nothing(const uint8_t *input, size_t input_length, uint8_t **output, size_t *output_length) {
    (void)input;
    (void)input_length;
    *output = NULL;
    *output_length = 0;
    return 0;
}

void lasting_release(uint8_t *buffer) {
    (void)buffer;
}

static void say_unloading(void) {
    fputs("lasting: its unloading never returns\n", stderr);
    fflush(stderr);
}

#if defined(_WIN32)
BOOL WINAPI DllMain(HINSTANCE library, DWORD reason, LPVOID process_ends) {
    (void)library;
    if (reason == DLL_PROCESS_DETACH && process_ends == NULL) {
        say_unloading();
        Sleep(INFINITE);
    }
    return TRUE;
}
#else
__attribute__((destructor)) static void never_return(void) {
    say_unloading();
    for (;;) {
        pause();
    }
}
#endif
