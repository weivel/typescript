/* Scratch only: pauses right after node closes task_queues_async_, and tells who sends to a closing async. */
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
typedef void (*close_fn)(void *, void *);
static close_fn real_close;
static int pause_ms; static volatile LONG windows_seen;
static __declspec(thread) int last_type;
static int type_of(void *h) { return *(int *)((char *)h + 0x10); }
static int flags_of(void *h) { return *(int *)((char *)h + 0x58); }
static void on_close(void *h, void *cb) {
    int t = type_of(h), before = last_type;
    last_type = t;
    real_close(h, cb);
    if (t == 1 && before == 2) { InterlockedIncrement(&windows_seen); if (pause_ms) Sleep(pause_ms); }
}
static unsigned char *near_page(unsigned char *at) {
    unsigned char *a; for (a = at + 0x8000000; a < at + 0x70000000; a += 0x10000) {
        void *p = VirtualAlloc(a, 4096, MEM_COMMIT | MEM_RESERVE, PAGE_EXECUTE_READWRITE); if (p) return p; } return NULL; }
static void *hook(unsigned char *at, void *to, const unsigned char *want, int len) {
    unsigned char *p; DWORD old; int rel;
    if (memcmp(at, want, len) != 0) return NULL;
    p = near_page(at); if (!p) return NULL;
    memcpy(p, at, len); p[len] = 0xFF; p[len + 1] = 0x25; *(int *)(p + len + 2) = 0; *(void **)(p + len + 6) = at + len;
    p[32] = 0xFF; p[33] = 0x25; *(int *)(p + 34) = 0; *(void **)(p + 38) = to;
    VirtualProtect(at, 6, PAGE_EXECUTE_READWRITE, &old);
    rel = (int)((p + 32) - (at + 5)); at[0] = 0xE9; memcpy(at + 1, &rel, 4); if (len > 5) at[5] = 0x90;
    VirtualProtect(at, 6, old, &old); FlushInstructionCache(GetCurrentProcess(), at, 6);
    return p;
}
__declspec(dllexport) int widen(int ms) {
    HMODULE n = GetModuleHandleW(NULL); unsigned char *c = (unsigned char *)GetProcAddress(n, "uv_close");
    static const unsigned char pushes[6] = {0x56, 0x57, 0x48, 0x83, 0xEC, 0x28};
    pause_ms = ms;
    real_close = (close_fn)hook(c, on_close, pushes, 6);
    return real_close != NULL;
}
__declspec(dllexport) int seen(void) { return windows_seen; }
