#if !defined(_WIN32) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#include "process_end.h"

#ifdef _WIN32
#include <windows.h>

static volatile LONG heard_signals;
static volatile LONG is_kept;
static SRWLOCK end_lock = SRWLOCK_INIT;
static CONDITION_VARIABLE end_changed = CONDITION_VARIABLE_INIT;

void lock_the_end(void) {
    AcquireSRWLockExclusive(&end_lock);
}

void unlock_the_end(void) {
    ReleaseSRWLockExclusive(&end_lock);
}

void await_the_end(uint32_t milliseconds) {
    SleepConditionVariableSRW(&end_changed, &end_lock, milliseconds, 0);
}

void wake_the_end(void) {
    WakeAllConditionVariable(&end_changed);
}

int64_t awake_milliseconds(void) {
    ULONGLONG hundreds_of_nanoseconds = 0;
    QueryUnbiasedInterruptTime(&hundreds_of_nanoseconds);
    return (int64_t)(hundreds_of_nanoseconds / 10000);
}

uint32_t heard_terminate_signals(void) {
    return (uint32_t)InterlockedCompareExchange(&heard_signals, 0, 0);
}

/** @implNote Answering FALSE hands the event on to Node's handler, and once Node took that away, to the one that ends the process. */
static BOOL WINAPI hear(DWORD event) {
    if (event != CTRL_C_EVENT && event != CTRL_BREAK_EVENT) {
        return FALSE;
    }
    InterlockedIncrement(&heard_signals);
    return InterlockedCompareExchange(&is_kept, 0, 0) != 0;
}

int keeps_libuv_hearing(void) {
    return 1;
}

int hears_terminate_signals(void) {
    static int is_hooked;
    is_hooked = is_hooked || SetConsoleCtrlHandler(hear, TRUE);
    return is_hooked;
}

void keep_terminate_signals(void) {
    InterlockedExchange(&is_kept, 1);
}

void write_to_standard_error(const char *text, size_t length) {
    HANDLE standard_error = GetStdHandle(STD_ERROR_HANDLE);
    DWORD written = 0;
    while (length > 0 && WriteFile(standard_error, text, (DWORD)length, &written, NULL) && written > 0) {
        text += written;
        length -= written;
    }
}

/** @implNote Flushing a pipe returns once its reader took all of it, a write under way included. */
static void await_the_pipe_read(HANDLE stream) {
    if (GetFileType(stream) == FILE_TYPE_PIPE) {
        FlushFileBuffers(stream);
    }
}

void await_the_output_read(void) {
    await_the_pipe_read(GetStdHandle(STD_OUTPUT_HANDLE));
    await_the_pipe_read(GetStdHandle(STD_ERROR_HANDLE));
}

/** @implNote ExitProcess would wait for the lock of a library whose own end hangs. */
void end_where_it_stands(int32_t code) {
    TerminateProcess(GetCurrentProcess(), (UINT)code);
}
#else
#include <dlfcn.h>
#include <errno.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <stdatomic.h>
#include <time.h>
#include <unistd.h>

#ifdef __APPLE__
#define AWAKE_CLOCK CLOCK_UPTIME_RAW
#else
#define AWAKE_CLOCK CLOCK_MONOTONIC
#endif

static atomic_uint heard_signals;
static atomic_int is_kept;
static struct sigaction before_interrupt;
static struct sigaction before_terminate;
static pthread_mutex_t end_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t end_changed;
static pthread_once_t end_changed_once = PTHREAD_ONCE_INIT;

#ifdef __APPLE__
static void make_end_changed(void) {
    pthread_cond_init(&end_changed, NULL);
}

/** @implNote A condition of macOS takes no clock of its own, but waits for a time to pass where one is given it so. */
void await_the_end(uint32_t milliseconds) {
    struct timespec longest = {(time_t)(milliseconds / 1000), (long)(milliseconds % 1000) * 1000000L};
    pthread_cond_timedwait_relative_np(&end_changed, &end_lock, &longest);
}
#else
/** @implNote A condition waits by the system's time unless it is given another clock as it is made. */
static void make_end_changed(void) {
    pthread_condattr_t attributes;
    pthread_condattr_init(&attributes);
    pthread_condattr_setclock(&attributes, AWAKE_CLOCK);
    pthread_cond_init(&end_changed, &attributes);
    pthread_condattr_destroy(&attributes);
}

void await_the_end(uint32_t milliseconds) {
    int64_t until = awake_milliseconds() + milliseconds;
    struct timespec deadline = {(time_t)(until / 1000), (long)(until % 1000) * 1000000L};
    pthread_cond_timedwait(&end_changed, &end_lock, &deadline);
}
#endif

/** @implNote Whoever waits or wakes holds the lock, so the condition is made before the first of them. */
void lock_the_end(void) {
    pthread_once(&end_changed_once, make_end_changed);
    pthread_mutex_lock(&end_lock);
}

void unlock_the_end(void) {
    pthread_mutex_unlock(&end_lock);
}

void wake_the_end(void) {
    pthread_cond_broadcast(&end_changed);
}

int64_t awake_milliseconds(void) {
    struct timespec now;
    clock_gettime(AWAKE_CLOCK, &now);
    return (int64_t)now.tv_sec * 1000 + now.tv_nsec / 1000000L;
}

uint32_t heard_terminate_signals(void) {
    return atomic_load(&heard_signals);
}

/**
 * Counts the signal, then hands it to whoever heard it before.
 *
 * @implNote SA_SIGINFO may stand beside SIG_DFL and SIG_IGN too, neither of which can be called.
 */
static void hear(int number, siginfo_t *information, void *context) {
    const struct sigaction *before = number == SIGINT ? &before_interrupt : &before_terminate;
    atomic_fetch_add(&heard_signals, 1);
    if (atomic_load(&is_kept) || before->sa_handler == SIG_DFL || before->sa_handler == SIG_IGN) {
        return;
    }
    if ((before->sa_flags & SA_SIGINFO) != 0) {
        before->sa_sigaction(number, information, context);
    } else {
        before->sa_handler(number);
    }
}

/** What libuv's `uv_handle_type`, whose numbers its binary interface keeps, calls a signal. */
#define LIBUV_SIGNAL 16

/** The functions of the libuv in this process, each NULL where it has none. */
typedef struct libuv {
    size_t (*loop_size)(void);
    int (*loop_init)(void *loop);
    size_t (*handle_size)(int type);
    int (*signal_init)(void *loop, void *handle);
    int (*signal_start)(void *handle, void (*heard)(void *handle, int number), int number);
} libuv;

/** @implNote ISO C turns no pointer to data into one to a function, so its bytes are copied. */
static int finds(const char *name, void *function) {
    void *found = dlsym(RTLD_DEFAULT, name);
    memcpy(function, &found, sizeof found);
    return found != NULL;
}

static int finds_libuv(libuv *found) {
    return finds("uv_loop_size", &found->loop_size) && finds("uv_loop_init", &found->loop_init) &&
           finds("uv_handle_size", &found->handle_size) && finds("uv_signal_init", &found->signal_init) &&
           finds("uv_signal_start", &found->signal_start);
}

static void hears_nothing(void *handle, int number) {
    (void)handle;
    (void)number;
}

static int listens_for_good(const libuv *uv, void *loop, int number) {
    void *handle = calloc(1, uv->handle_size(LIBUV_SIGNAL));
    return handle != NULL && uv->signal_init(loop, handle) == 0 && uv->signal_start(handle, hears_nothing, number) == 0;
}

/** @implNote What it makes is never given back: libuv is to find it for as long as the process lives. */
int keeps_libuv_hearing(void) {
    static int is_kept_hearing;
    libuv uv;
    void *loop;
    if (is_kept_hearing || !finds_libuv(&uv)) {
        return is_kept_hearing;
    }
    loop = calloc(1, uv.loop_size());
    is_kept_hearing = loop != NULL && uv.loop_init(loop) == 0 && listens_for_good(&uv, loop, SIGINT) &&
                      listens_for_good(&uv, loop, SIGTERM);
    return is_kept_hearing;
}

static int hooks(int number, struct sigaction *before) {
    struct sigaction now;
    if (sigaction(number, NULL, &now) != 0) {
        return 0;
    }
    if ((now.sa_flags & SA_SIGINFO) != 0 && now.sa_sigaction == hear) {
        return 1;
    }
    if (!atomic_load(&is_kept)) {
        *before = now;
    }
    now.sa_flags |= SA_SIGINFO | SA_RESTART;
    now.sa_sigaction = hear;
    return sigaction(number, &now, NULL) == 0;
}

int hears_terminate_signals(void) {
    int hears_interrupt = hooks(SIGINT, &before_interrupt);
    return hooks(SIGTERM, &before_terminate) && hears_interrupt;
}

void keep_terminate_signals(void) {
    atomic_store(&is_kept, 1);
}

/** @implNote Node has its pipes answer at once (O_NONBLOCK), which holds for whoever else writes to them. */
static int can_write_again(void) {
    struct pollfd standard_error = {STDERR_FILENO, POLLOUT, 0};
    if (errno == EAGAIN) {
        return poll(&standard_error, 1, -1) > 0 || errno == EINTR;
    }
    return errno == EINTR;
}

void write_to_standard_error(const char *text, size_t length) {
    while (length > 0) {
        ssize_t written = write(STDERR_FILENO, text, length);
        if (written > 0) {
            text += written;
            length -= (size_t)written;
        } else if (written == 0 || !can_write_again()) {
            return;
        }
    }
}

/** @implNote Nothing to wait for: Node's writes to a pipe never hold its thread here, which then answers itself. */
void await_the_output_read(void) {
}

void end_where_it_stands(int32_t code) {
    _exit(code);
}
#endif
