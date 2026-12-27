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

/** @implNote ExitProcess would wait for the lock of a library whose own end hangs. */
void end_where_it_stands(int32_t code) {
    TerminateProcess(GetCurrentProcess(), (UINT)code);
}
#else
#include <errno.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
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

void end_where_it_stands(int32_t code) {
    _exit(code);
}
#endif
