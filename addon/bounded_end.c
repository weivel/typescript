#include "bounded_end.h"

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "detached.h"
#include "process_end.h"

/** How often the clock looks for a signal, whose handler can wake nobody. */
#define POLL_MILLISECONDS 20
/** What saying why the process ends, and writing out its streams, may take before it ends without. */
#define LAST_WORDS_MILLISECONDS 1000
/** How long the program's thread has to say what is still open before the rest is said without. */
#define ANSWER_MILLISECONDS 200

/** All of it under the lock of the end. */
static struct {
    /** Counts the runs bounded so far, so a clock that counts for one that is over stops. */
    uint32_t run;
    uint32_t bound;
    int32_t failed_exit;
    int has_begun;
    int has_stopped;
    int32_t exit;
    uint32_t signals_before;
    /** What the run waits on, and what is still open; NULL for nothing. */
    char *holding;
    char *still_open;
    int is_answered;
    int is_written_out;
    /** What the speaker is to say, once. */
    char *words;
    int is_said;
    int is_running;
    napi_threadsafe_function on_due;
} end;

static int is_asked(void) {
    return heard_terminate_signals() != end.signals_before;
}

static int is_asked_after_the_run(void) {
    return end.has_stopped && is_asked();
}

/** Under the lock: waits until the run ends, by itself or by a signal. */
static void await_the_end_of_the_plan(void) {
    while (!end.has_begun) {
        await_the_end(POLL_MILLISECONDS);
        end.has_begun = end.has_begun || is_asked();
    }
}

/** @implNote Node gives a signal back to the platform when its last listener goes, as every one does while Node ends. */
static void keep_hearing(void) {
    if (end.has_stopped) {
        hears_terminate_signals();
    }
}

/** Under the lock: waits until the time is over, or a signal came once the run had ended; 0 when another run began. */
static int await_the_bound(uint32_t run) {
    int64_t since = awake_milliseconds();
    while (end.run == run && !is_asked_after_the_run() && awake_milliseconds() - since < (int64_t)end.bound) {
        await_the_end(POLL_MILLISECONDS);
        keep_hearing();
    }
    return end.run == run;
}

/** Under the lock: waits until `is_done` holds, at most until `until`. */
static void await_until(int (*is_done)(void), int64_t until) {
    while (!is_done() && awake_milliseconds() < until) {
        await_the_end(POLL_MILLISECONDS);
    }
}

static int is_answered(void) {
    return end.is_answered;
}

/** What the program's thread wrote is waited for only when that thread is free to say that it is out. */
static int is_all_told(void) {
    return end.is_said && (!end.is_answered || end.is_written_out);
}

/** Under the lock: the words, in memory of their own; NULL when memory ran out. */
static char *why_it_ends(int is_asked_again) {
    const char *open = end.still_open == NULL ? "" : end.still_open;
    const char *held = end.holding == NULL ? "" : end.holding;
    size_t capacity = strlen(open) + strlen(held) + 256;
    char *words = malloc(capacity);
    char why[96];
    if (words == NULL) {
        return NULL;
    }
    if (is_asked_again) {
        snprintf(why, sizeof why, "asked to end after its run");
    } else {
        snprintf(why, sizeof why, "the run did not end within %lu milliseconds", (unsigned long)end.bound);
    }
    snprintf(words, capacity, "weivel-host: %s, so its process is ended: %s%s%s%s\n", why, held, *open ? " (open: " : "",
             open, *open ? ")" : "");
    return words;
}

/** Under the lock. */
static void tell_the_program(void) {
    if (end.on_due != NULL) {
        napi_call_threadsafe_function(end.on_due, NULL, napi_tsfn_nonblocking);
    }
}

/** Under the lock: says why and ends the process, whether or not anybody reads it. */
static void end_the_process(void) {
    int is_asked_again = is_asked_after_the_run();
    int64_t since = awake_milliseconds();
    tell_the_program();
    await_until(is_answered, since + ANSWER_MILLISECONDS);
    end.words = why_it_ends(is_asked_again);
    wake_the_end();
    await_until(is_all_told, since + LAST_WORDS_MILLISECONDS);
    end_where_it_stands(end.has_stopped ? end.exit : end.failed_exit);
}

static void count_the_time(void *context) {
    (void)context;
    lock_the_end();
    for (;;) {
        uint32_t run;
        await_the_end_of_the_plan();
        run = end.run;
        if (await_the_bound(run)) {
            end_the_process();
        }
    }
}

/** Is told nothing in a process that ends in time, whose end takes this thread with it. */
static void say_once_told(void *context) {
    (void)context;
    lock_the_end();
    while (end.words == NULL) {
        await_the_end(LAST_WORDS_MILLISECONDS);
    }
    unlock_the_end();
    write_to_standard_error(end.words, strlen(end.words));
    fflush(NULL);
    lock_the_end();
    end.is_said = 1;
    wake_the_end();
    unlock_the_end();
}

/** Under the lock: puts `text`, in memory of its own, in the place of what `kept` held. */
static void keeps(char **kept, char *text) {
    free(*kept);
    *kept = text;
}

/** Under the lock. */
static void begins_a_run(uint32_t bound, int32_t failed_exit) {
    end.run++;
    end.bound = bound;
    end.failed_exit = failed_exit;
    end.has_begun = 0;
    end.has_stopped = 0;
    end.signals_before = heard_terminate_signals();
    keeps(&end.holding, NULL);
    pass_terminate_signals_on();
}

/** Under the lock. */
static int runs_the_threads(void) {
    end.is_running = end.is_running || (runs_detached(say_once_told, NULL) && runs_detached(count_the_time, NULL));
    return end.is_running;
}

static napi_value boolean_of(napi_env env, int value) {
    napi_value answered;
    napi_get_boolean(env, value != 0, &answered);
    return answered;
}

static void arguments_of(napi_env env, napi_callback_info info, size_t count, napi_value *arguments) {
    napi_get_cb_info(env, info, &count, arguments, NULL, NULL);
}

/** The text argument in memory of its own; NULL for none, with an error thrown. */
static char *text_argument(napi_env env, napi_callback_info info) {
    napi_value argument = NULL;
    size_t length = 0;
    char *text;
    arguments_of(env, info, 1, &argument);
    if (napi_get_value_string_utf8(env, argument, NULL, 0, &length) != napi_ok) {
        napi_throw_type_error(env, NULL, "a text is needed");
        return NULL;
    }
    text = malloc(length + 1);
    if (text == NULL) {
        napi_throw_error(env, NULL, "out of memory");
        return NULL;
    }
    napi_get_value_string_utf8(env, argument, text, length + 1, &length);
    return text;
}

/** @implNote The environment's end frees the function whoever still holds it, so the clock must not find it after. */
static void forgets_the_program(void *context) {
    lock_the_end();
    if (end.on_due == context) {
        end.on_due = NULL;
    }
    unlock_the_end();
}

/** `on_due` as the clock can call it, holding no process open; NULL when it cannot be made. */
static napi_threadsafe_function callable_by_the_clock(napi_env env, napi_value on_due) {
    napi_threadsafe_function made;
    napi_value name;
    if (napi_create_string_utf8(env, "weivel bounded end", NAPI_AUTO_LENGTH, &name) != napi_ok ||
        napi_create_threadsafe_function(env, on_due, NULL, name, 0, 1, NULL, NULL, NULL, NULL, &made) != napi_ok) {
        return NULL;
    }
    napi_unref_threadsafe_function(env, made);
    napi_add_env_cleanup_hook(env, forgets_the_program, made);
    return made;
}

napi_value bound_the_end(napi_env env, napi_callback_info info) {
    napi_value arguments[3] = {NULL, NULL, NULL};
    napi_threadsafe_function on_due;
    uint32_t bound = 0;
    int32_t failed_exit = 0;
    int is_bounded;
    arguments_of(env, info, 3, arguments);
    if (napi_get_value_uint32(env, arguments[0], &bound) != napi_ok ||
        napi_get_value_int32(env, arguments[1], &failed_exit) != napi_ok) {
        napi_throw_type_error(env, NULL, "boundTheEnd takes milliseconds and an exit code");
        return NULL;
    }
    on_due = callable_by_the_clock(env, arguments[2]);
    if (on_due == NULL) {
        napi_throw_type_error(env, NULL, "boundTheEnd takes a function to call once the time is over");
        return NULL;
    }
    pins_the_addon();
    lock_the_end();
    begins_a_run(bound, failed_exit);
    end.on_due = on_due;
    is_bounded = runs_the_threads();
    unlock_the_end();
    return boolean_of(env, is_bounded);
}

napi_value hear_terminate_signals(napi_env env, napi_callback_info info) {
    (void)info;
    pins_the_addon();
    return boolean_of(env, hears_terminate_signals());
}

napi_value begin_the_end(napi_env env, napi_callback_info info) {
    (void)env;
    (void)info;
    lock_the_end();
    end.has_begun = 1;
    wake_the_end();
    unlock_the_end();
    return NULL;
}

napi_value hold_the_end(napi_env env, napi_callback_info info) {
    char *text = text_argument(env, info);
    if (text != NULL) {
        lock_the_end();
        keeps(&end.holding, text);
        unlock_the_end();
    }
    return NULL;
}

napi_value stop_the_run(napi_env env, napi_callback_info info) {
    napi_value argument = NULL;
    int32_t exit = 0;
    arguments_of(env, info, 1, &argument);
    if (napi_get_value_int32(env, argument, &exit) != napi_ok) {
        napi_throw_type_error(env, NULL, "stopTheRun takes an exit code");
        return NULL;
    }
    lock_the_end();
    keep_terminate_signals();
    hears_terminate_signals();
    end.has_begun = 1;
    end.has_stopped = 1;
    end.exit = exit;
    end.signals_before = heard_terminate_signals();
    wake_the_end();
    unlock_the_end();
    return NULL;
}

napi_value say_still_open(napi_env env, napi_callback_info info) {
    char *text = text_argument(env, info);
    if (text != NULL) {
        lock_the_end();
        keeps(&end.still_open, text);
        end.is_answered = 1;
        wake_the_end();
        unlock_the_end();
    }
    return NULL;
}

napi_value written_out(napi_env env, napi_callback_info info) {
    (void)env;
    (void)info;
    lock_the_end();
    end.is_written_out = 1;
    wake_the_end();
    unlock_the_end();
    return NULL;
}
