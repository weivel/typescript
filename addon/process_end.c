#if !defined(_WIN32) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#include "process_end.h"

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include "detached.h"

#ifdef _WIN32
#include <windows.h>

static volatile LONG heard_signals;
static SRWLOCK words_lock = SRWLOCK_INIT;
static CONDITION_VARIABLE words_told = CONDITION_VARIABLE_INIT;

static void lock_words(void) {
    AcquireSRWLockExclusive(&words_lock);
}

static void unlock_words(void) {
    ReleaseSRWLockExclusive(&words_lock);
}

static void await_words(void) {
    SleepConditionVariableSRW(&words_told, &words_lock, INFINITE, 0);
}

static void wake_the_speaker(void) {
    WakeAllConditionVariable(&words_told);
}

static uint32_t heard_so_far(void) {
    return (uint32_t)InterlockedCompareExchange(&heard_signals, 0, 0);
}

/** @implNote Answers that it handled nothing, so Node's own handler hears the event too. */
static BOOL WINAPI hear(DWORD event) {
    if (event == CTRL_C_EVENT || event == CTRL_BREAK_EVENT) {
        InterlockedIncrement(&heard_signals);
    }
    return FALSE;
}

static int hooks_the_signals(void) {
    static int is_hooked;
    is_hooked = is_hooked || SetConsoleCtrlHandler(hear, TRUE);
    return is_hooked;
}

static void write_to_standard_error(const char *text, size_t length) {
    HANDLE standard_error = GetStdHandle(STD_ERROR_HANDLE);
    DWORD written = 0;
    while (length > 0 && WriteFile(standard_error, text, (DWORD)length, &written, NULL) && written > 0) {
        text += written;
        length -= written;
    }
}

/** @implNote ExitProcess would wait for the lock of a library whose own end hangs. */
static void end_where_it_stands(int32_t code) {
    TerminateProcess(GetCurrentProcess(), (UINT)code);
}
#else
#include <errno.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <unistd.h>

static atomic_uint heard_signals;
static struct sigaction before_interrupt;
static struct sigaction before_terminate;
static pthread_mutex_t words_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t words_told = PTHREAD_COND_INITIALIZER;

static void lock_words(void) {
    pthread_mutex_lock(&words_lock);
}

static void unlock_words(void) {
    pthread_mutex_unlock(&words_lock);
}

static void await_words(void) {
    pthread_cond_wait(&words_told, &words_lock);
}

static void wake_the_speaker(void) {
    pthread_cond_broadcast(&words_told);
}

static uint32_t heard_so_far(void) {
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
    if (before->sa_handler == SIG_DFL || before->sa_handler == SIG_IGN) {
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
    *before = now;
    now.sa_flags |= SA_SIGINFO;
    now.sa_sigaction = hear;
    return sigaction(number, &now, NULL) == 0;
}

static int hooks_the_signals(void) {
    int hears_interrupt = hooks(SIGINT, &before_interrupt);
    return hooks(SIGTERM, &before_terminate) && hears_interrupt;
}

/** @implNote Node has its pipes answer at once (O_NONBLOCK), which holds for whoever else writes to them. */
static int can_write_again(void) {
    struct pollfd standard_error = {STDERR_FILENO, POLLOUT, 0};
    if (errno == EAGAIN) {
        return poll(&standard_error, 1, -1) > 0 || errno == EINTR;
    }
    return errno == EINTR;
}

static void write_to_standard_error(const char *text, size_t length) {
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

static void end_where_it_stands(int32_t code) {
    _exit(code);
}
#endif

typedef struct last_words {
    size_t length;
    char text[1];
} last_words;

static last_words *words_to_say;
static int is_ready_to_say;
static int is_said;

/** Is told nothing in a process that ends in time, whose end takes this thread with it. */
static void say_once_told(void *context) {
    (void)context;
    lock_words();
    while (words_to_say == NULL) {
        await_words();
    }
    unlock_words();
    write_to_standard_error(words_to_say->text, words_to_say->length);
    fflush(NULL);
    lock_words();
    is_said = 1;
    unlock_words();
}

static napi_value boolean_of(napi_env env, int value) {
    napi_value answered;
    napi_get_boolean(env, value != 0, &answered);
    return answered;
}

static napi_value only_argument(napi_env env, napi_callback_info info) {
    napi_value argument = NULL;
    size_t count = 1;
    napi_get_cb_info(env, info, &count, &argument, NULL, NULL);
    return argument;
}

napi_value hear_terminate_signals(napi_env env, napi_callback_info info) {
    (void)info;
    pins_the_addon();
    return boolean_of(env, hooks_the_signals());
}

napi_value terminate_signals(napi_env env, napi_callback_info info) {
    napi_value count;
    (void)info;
    napi_create_uint32(env, heard_so_far(), &count);
    return count;
}

napi_value get_ready_to_say(napi_env env, napi_callback_info info) {
    int is_ready;
    (void)info;
    pins_the_addon();
    lock_words();
    is_ready_to_say = is_ready_to_say || runs_detached(say_once_told, NULL);
    is_ready = is_ready_to_say;
    unlock_words();
    return boolean_of(env, is_ready);
}

napi_value has_said(napi_env env, napi_callback_info info) {
    int answered;
    (void)info;
    lock_words();
    answered = is_said;
    unlock_words();
    return boolean_of(env, answered);
}

napi_value say(napi_env env, napi_callback_info info) {
    napi_value text = only_argument(env, info);
    size_t length = 0;
    int is_taken;
    last_words *words;
    if (napi_get_value_string_utf8(env, text, NULL, 0, &length) != napi_ok) {
        napi_throw_type_error(env, NULL, "say takes a text");
        return NULL;
    }
    words = malloc(sizeof *words + length);
    if (words == NULL) {
        return boolean_of(env, 0);
    }
    napi_get_value_string_utf8(env, text, words->text, length + 1, &words->length);
    lock_words();
    is_taken = is_ready_to_say && words_to_say == NULL;
    if (is_taken) {
        words_to_say = words;
        wake_the_speaker();
    }
    unlock_words();
    if (!is_taken) {
        free(words);
    }
    return boolean_of(env, is_taken);
}

napi_value end_process(napi_env env, napi_callback_info info) {
    int32_t code = 0;
    if (napi_get_value_int32(env, only_argument(env, info), &code) != napi_ok) {
        napi_throw_type_error(env, NULL, "endProcess takes a whole number");
        return NULL;
    }
    end_where_it_stands(code);
    return NULL;
}
