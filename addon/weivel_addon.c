/**
 * @file
 * weivel's Node-API addon: glue between a JavaScript event loop and the standard's wire engine, its pump and its pool
 * (records spec 2026-12-10, section 10.6). It holds no wire code and links nothing but Node-API: the engine, the pump
 * and the pool arrive as the function tables the program's koffi call of the standard answered, so one standard
 * serves the process. Each export is one engine call. The event loop is marked and is the one drain thread, woken by
 * an unreferenced thread-safe function that at most one wake waits on.
 */

#if !defined(_WIN32) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#include <node_api.h>

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "weivel/wire_engine.h"
#include "weivel/wire_pool.h"
#include "weivel/calls.h"
#include "weivel/wire_pump.h"

#ifdef _WIN32
#include <windows.h>
typedef volatile LONG addon_flag;
#define FLAG_RAISE(flag) InterlockedExchange(&(flag), 1)
#define FLAG_LOWER(flag) InterlockedExchange(&(flag), 0)
typedef SRWLOCK addon_lock;
#define LOCK_INIT(lock) InitializeSRWLock(&(lock))
#define LOCK_TAKE(lock) AcquireSRWLockExclusive(&(lock))
#define LOCK_GIVE(lock) ReleaseSRWLockExclusive(&(lock))
#define LOCK_FREE(lock) ((void)0)
#else
#include <dlfcn.h>
#include <pthread.h>
#include <stdatomic.h>
#include <time.h>
typedef atomic_int addon_flag;
#define FLAG_RAISE(flag) atomic_exchange(&(flag), 1)
#define FLAG_LOWER(flag) atomic_exchange(&(flag), 0)
typedef pthread_mutex_t addon_lock;
#define LOCK_INIT(lock) pthread_mutex_init(&(lock), NULL)
#define LOCK_TAKE(lock) pthread_mutex_lock(&(lock))
#define LOCK_GIVE(lock) pthread_mutex_unlock(&(lock))
#define LOCK_FREE(lock) pthread_mutex_destroy(&(lock))
#endif

typedef void (*refusal_release_function)(weivel_standard_refusal *refusal);

typedef struct addon {
    const weivel_standard_wire_engine_functions *api;
    const weivel_standard_wire_pump_functions *pumping;
    const weivel_standard_wire_pool_functions *pooling;
    refusal_release_function release_refusal;
    weivel_standard_wire_pump *pump;
    weivel_standard_wire_pool *pool;
    weivel_standard_wire_engine *engine;
    napi_threadsafe_function wake_function;
    addon_flag woken;
    addon_lock closing_lock;
    int closing;
    int stopped;
    /** Synchronous C calls entered with a SERVE and not yet left, so a close made inside one waits to destroy. */
    uint32_t entered;
    int destroy_waits;
    uint8_t *staging;
    size_t staging_capacity;
    napi_ref staging_buffer;
    uint8_t *records;
    size_t records_capacity;
    napi_ref records_buffer;
    napi_ref on_records;
} addon;

typedef struct run_job {
    weivel_standard_wire_pool_job pooled;
    addon *owner;
    uint64_t run;
} run_job;

typedef struct ended_job {
    weivel_standard_wire_pool_job pooled;
    addon *owner;
    uint64_t connection;
} ended_job;

/** The pump's clock, read as the standard's transport reads it, so `advance` and a connection's opening agree. */
static int64_t now_milliseconds(void) {
#ifdef _WIN32
    return (int64_t)GetTickCount64();
#else
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (int64_t)now.tv_sec * 1000 + (int64_t)now.tv_nsec / 1000000;
#endif
}

/**
 * Keeps the addon loaded for the rest of the process, so a detached thread finishing a teardown never runs in an
 * unloaded addon: Node unloads it when the last environment that loaded it, a worker's, ends.
 */
static void pins_the_addon(void) {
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

/** Runs `work` on a thread of its own that nothing joins, so the caller never waits for it; 0 when no thread started. */
static int runs_detached(void (*work)(void *), void *argument) {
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

static void wake(void *context) {
    addon *state = context;
    if (FLAG_RAISE(state->woken) != 0) {
        return;
    }
    LOCK_TAKE(state->closing_lock);
    if (!state->closing) {
        napi_call_threadsafe_function(state->wake_function, NULL, napi_tsfn_nonblocking);
    }
    LOCK_GIVE(state->closing_lock);
}

static void runs_job(weivel_standard_wire_pool_job *pooled) {
    run_job *job = (run_job *)pooled;
    job->owner->api->run(job->owner->engine, job->run, NULL, NULL);
    free(job);
}

/** The engine's `submit`: a run on the standard's pool, a release never refused. */
static int submit(void *context, uint64_t run, uint32_t flags) {
    addon *state = context;
    run_job *job = calloc(1, sizeof *job);
    if (job == NULL) {
        return 0;
    }
    job->pooled.run = runs_job;
    job->owner = state;
    job->run = run;
    if (!state->pooling->submit(state->pool, &job->pooled,
                                (flags & WEIVEL_STANDARD_WIRE_ENGINE_SUBMIT_RELEASE) != 0 ? WEIVEL_STANDARD_WIRE_POOL_RELEASE
                                                                                          : 0)) {
        free(job);
        return 0;
    }
    return 1;
}

static napi_value number_of(napi_env env, double value) {
    napi_value made;
    napi_create_double(env, value, &made);
    return made;
}

static napi_value undefined_of(napi_env env) {
    napi_value made;
    napi_get_undefined(env, &made);
    return made;
}

static double number_from(napi_env env, napi_value value) {
    double read = 0;
    napi_get_value_double(env, value, &read);
    return read;
}

static uint64_t id_from(napi_env env, napi_value value) {
    return (uint64_t)number_from(env, value);
}

static void *address_from(napi_env env, napi_value value) {
    uint64_t read = 0;
    bool lossless = true;
    if (napi_get_value_bigint_uint64(env, value, &read, &lossless) != napi_ok) {
        return NULL;
    }
    return (void *)(uintptr_t)read;
}

static napi_value address_of(napi_env env, const void *address) {
    napi_value made;
    napi_create_bigint_uint64(env, (uint64_t)(uintptr_t)address, &made);
    return made;
}

/** A copy of a JavaScript string, NUL-terminated, the caller freeing it; NULL for anything but a string. */
static char *text_from(napi_env env, napi_value value) {
    size_t length = 0;
    char *text;
    if (napi_get_value_string_utf8(env, value, NULL, 0, &length) != napi_ok) {
        return NULL;
    }
    text = malloc(length + 1);
    if (text != NULL) {
        napi_get_value_string_utf8(env, value, text, length + 1, &length);
    }
    return text;
}

static int bytes_from(napi_env env, napi_value value, const uint8_t **bytes, size_t *length) {
    void *data = NULL;
    if (napi_get_typedarray_info(env, value, NULL, length, &data, NULL, NULL) != napi_ok) {
        return 0;
    }
    *bytes = data;
    return 1;
}

/** The call's arguments, at most `wanted`, and the wire its function was made for; how many were passed. */
static size_t arguments_of(napi_env env, napi_callback_info info, napi_value *into, size_t wanted, addon **state) {
    size_t count = wanted;
    void *data = NULL;
    napi_get_cb_info(env, info, &count, into, NULL, &data);
    *state = data;
    return count;
}

/** Whether the wire's pump runs; throws when it does not. */
static int is_running(napi_env env, const addon *state) {
    if (state->pump == NULL || state->stopped) {
        napi_throw_error(env, NULL, "the wire is not open");
        return 0;
    }
    return 1;
}

static weivel_standard_wire_engine_area loop_area(const addon *state, size_t staged) {
    weivel_standard_wire_engine_area area;
    memset(&area, 0, sizeof area);
    area.size = (uint32_t)sizeof area;
    area.in = state->staging;
    area.in_capacity = staged <= state->staging_capacity ? staged : state->staging_capacity;
    area.in_length = staged;
    area.out = state->records;
    area.out_capacity = state->records_capacity;
    return area;
}

static void lets_go(napi_env env, napi_ref *kept) {
    if (*kept != NULL) {
        napi_delete_reference(env, *kept);
        *kept = NULL;
    }
}

static int takes_buffer(napi_env env, napi_value value, uint8_t **bytes, size_t *capacity, napi_ref *kept) {
    void *data = NULL;
    size_t length = 0;
    if (napi_get_arraybuffer_info(env, value, &data, &length) != napi_ok) {
        return 0;
    }
    lets_go(env, kept);
    napi_create_reference(env, value, 1, kept);
    *bytes = data;
    *capacity = length;
    return 1;
}

/** Lets go of the wire's callback and buffers, which hold all that JavaScript reaches from them, its host included. */
static void lets_go_of_javascript(napi_env env, addon *state) {
    state->staging = NULL;
    state->staging_capacity = 0;
    state->records = NULL;
    state->records_capacity = 0;
    lets_go(env, &state->staging_buffer);
    lets_go(env, &state->records_buffer);
    lets_go(env, &state->on_records);
}

/** Calls onRecords(length), or onRecords(-needed) when the next record needs a larger area; 0 once it threw. */
static int hands_records(napi_env env, addon *state, double argument) {
    napi_value callback;
    napi_value global;
    napi_value passed;
    napi_get_reference_value(env, state->on_records, &callback);
    napi_get_global(env, &global);
    passed = number_of(env, argument);
    return napi_call_function(env, global, callback, 1, &passed, NULL) == napi_ok;
}

/**
 * Drains every record to JavaScript, the wake flag lowered first so a record queued meanwhile wakes the loop again.
 *
 * @implNote A handler that throws leaves records queued that no later wake would announce, since a wake comes only
 * when the queue goes from empty to holding one, so the drain asks for another turn before the exception surfaces.
 */
static void drains(napi_env env, addon *state) {
    FLAG_LOWER(state->woken);
    while (state->engine != NULL) {
        weivel_standard_wire_engine_area area = loop_area(state, 0);
        uint32_t count = 0;
        uint32_t pending = 0;
        weivel_standard_wire_engine_outcome outcome = state->api->records(state->engine, &area, &count, &pending);
        int handed;
        if (outcome == WEIVEL_STANDARD_WIRE_ENGINE_SPACE) {
            handed = hands_records(env, state, -(double)count);
        } else if (outcome == WEIVEL_STANDARD_WIRE_ENGINE_DONE && area.out_length > 0) {
            handed = hands_records(env, state, (double)area.out_length);
        } else {
            return;
        }
        if (!handed) {
            wake(state);
            return;
        }
        if (outcome == WEIVEL_STANDARD_WIRE_ENGINE_DONE && pending == 0) {
            return;
        }
    }
}

static void woken_on_the_loop(napi_env env, napi_value callback, void *context, void *data) {
    (void)callback;
    (void)data;
    if (env != NULL) {
        drains(env, context);
    }
}

static void stops_waking(addon *state) {
    LOCK_TAKE(state->closing_lock);
    state->closing = 1;
    LOCK_GIVE(state->closing_lock);
}

static void frees_wire(addon *state) {
    LOCK_FREE(state->closing_lock);
    free(state);
}

/** Off the environment's thread: ends every connection, joins the pump's and the pool's threads, and frees the wire. */
static void stops_and_frees(void *context) {
    addon *state = context;
    state->pumping->stop(state->pump);
    state->pooling->stop(state->pool);
    state->pumping->destroy(state->pump);
    state->pooling->destroy(state->pool);
    frees_wire(state);
}

/**
 * The environment's teardown: wake becomes a no-op at once, and every connection ends and the wire is freed on a
 * thread of its own, so a thread still inside a provider is never waited for here (spec 10.6); what it holds is freed
 * once it returns, or ends with the process, as all of it does when no thread can be started.
 *
 * @implNote A wire's state, some hundred bytes, lives until here, closed or not, since its functions may still be
 * called after close; what it held is let go of as it closes.
 */
static void tears_down(void *context) {
    addon *state = context;
    stops_waking(state);
    if (state->wake_function != NULL) {
        napi_release_threadsafe_function(state->wake_function, napi_tsfn_abort);
        state->wake_function = NULL;
    }
    if (state->pump == NULL) {
        frees_wire(state);
        return;
    }
    state->stopped = 1;
    runs_detached(stops_and_frees, state);
}

static int version_holds(const void *table, uint32_t size) {
    return table != NULL && *(const uint32_t *)table >= size;
}

static napi_value throws(napi_env env, const char *message) {
    napi_throw_error(env, NULL, message);
    return NULL;
}

static napi_value wire_object(napi_env env, addon *state);
static void destroys_closed(napi_env env, addon *state);

static napi_value refuses_to_open(napi_env env, addon *state, const char *message) {
    lets_go_of_javascript(env, state);
    return throws(env, message);
}

/**
 * open(engineTable, pumpTable, poolTable, refusalRelease, staging, records, onRecords, withdrawalMilliseconds?): a
 * wire, its pump and engine over the tables the standard answered and its pool, this thread marked as its event loop.
 */
static napi_value open_wire(napi_env env, napi_callback_info info) {
    napi_value arguments[8];
    size_t given;
    napi_value name;
    addon *state;
    weivel_standard_wire_pump_options options;
    weivel_standard_wire_pool_options pool_options;
    given = arguments_of(env, info, arguments, 8, &state);
    if (given < 7) {
        return throws(env, "open takes seven arguments");
    }
    pins_the_addon();
    state = calloc(1, sizeof *state);
    if (state == NULL) {
        return throws(env, "out of memory");
    }
    LOCK_INIT(state->closing_lock);
    napi_add_env_cleanup_hook(env, tears_down, state);
    state->api = address_from(env, arguments[0]);
    state->pumping = address_from(env, arguments[1]);
    state->pooling = address_from(env, arguments[2]);
    state->release_refusal = (refusal_release_function)(uintptr_t)address_from(env, arguments[3]);
    if (!version_holds(state->api, (uint32_t)sizeof *state->api) || state->api->version < WEIVEL_STANDARD_WIRE_ENGINE_VERSION ||
        !version_holds(state->pumping, (uint32_t)sizeof *state->pumping) ||
        !version_holds(state->pooling, (uint32_t)sizeof *state->pooling) || state->release_refusal == NULL) {
        return throws(env, "the standard answered no engine, pump or pool of this addon's version");
    }
    if (!takes_buffer(env, arguments[4], &state->staging, &state->staging_capacity, &state->staging_buffer) ||
        !takes_buffer(env, arguments[5], &state->records, &state->records_capacity, &state->records_buffer)) {
        return refuses_to_open(env, state, "open takes two ArrayBuffers");
    }
    napi_create_reference(env, arguments[6], 1, &state->on_records);
    napi_create_string_utf8(env, "weivel wire wake", NAPI_AUTO_LENGTH, &name);
    if (napi_create_threadsafe_function(env, NULL, NULL, name, 0, 1, NULL, NULL, state, woken_on_the_loop,
                                        &state->wake_function) != napi_ok) {
        return refuses_to_open(env, state, "the wake could not be made");
    }
    napi_unref_threadsafe_function(env, state->wake_function);
    memset(&pool_options, 0, sizeof pool_options);
    pool_options.size = (uint32_t)sizeof pool_options;
    if (state->pooling->create(&pool_options, &state->pool) != WEIVEL_STANDARD_WIRE_ENGINE_DONE) {
        return refuses_to_open(env, state, "the standard's pool could not be made");
    }
    memset(&options, 0, sizeof options);
    options.size = (uint32_t)sizeof options;
    options.wake = wake;
    options.wake_context = state;
    options.submit = submit;
    options.submit_context = state;
    if (given >= 8) {
        options.withdrawal_milliseconds = (uint32_t)number_from(env, arguments[7]);
    }
    if (state->pumping->create(&options, &state->pump) != WEIVEL_STANDARD_WIRE_ENGINE_DONE) {
        state->pooling->destroy(state->pool);
        state->pool = NULL;
        return refuses_to_open(env, state, "the standard's pump could not be made");
    }
    state->engine = state->pumping->engine(state->pump);
    state->api->mark_thread(state->engine, 1);
    return wire_object(env, state);
}

/** setStaging(buffer) and setRecords(buffer): a larger area in place of the one held; a closed wire takes none. */
static napi_value set_staging(napi_env env, napi_callback_info info) {
    napi_value argument;
    addon *state;
    size_t given = arguments_of(env, info, &argument, 1, &state);
    if (state->pump == NULL) {
        return undefined_of(env);
    }
    if (given < 1 ||
        !takes_buffer(env, argument, &state->staging, &state->staging_capacity, &state->staging_buffer)) {
        return throws(env, "setStaging takes an ArrayBuffer");
    }
    return undefined_of(env);
}

static napi_value set_records(napi_env env, napi_callback_info info) {
    napi_value argument;
    addon *state;
    size_t given = arguments_of(env, info, &argument, 1, &state);
    if (state->pump == NULL) {
        return undefined_of(env);
    }
    if (given < 1 ||
        !takes_buffer(env, argument, &state->records, &state->records_capacity, &state->records_buffer)) {
        return throws(env, "setRecords takes an ArrayBuffer");
    }
    return undefined_of(env);
}

/** drain(): drains now, as a wake would. */
static napi_value drain(napi_env env, napi_callback_info info) {
    addon *state;
    arguments_of(env, info, NULL, 0, &state);
    if (is_running(env, state)) {
        drains(env, state);
    }
    return undefined_of(env);
}

/** contract(capability, description): the outcome. */
static napi_value contract(napi_env env, napi_callback_info info) {
    napi_value arguments[2];
    addon *state;
    char *capability;
    weivel_standard_wire_engine_outcome outcome;
    if (arguments_of(env, info, arguments, 2, &state) < 2 || !is_running(env, state)) {
        return NULL;
    }
    capability = text_from(env, arguments[0]);
    if (capability == NULL) {
        return throws(env, "contract takes a capability");
    }
    outcome = state->api->contract(state->engine, capability, address_from(env, arguments[1]), NULL);
    free(capability);
    return number_of(env, outcome);
}

static void frees_texts(char **texts, size_t count) {
    size_t at;
    for (at = 0; texts != NULL && at < count; at++) {
        free(texts[at]);
    }
    free(texts);
}

/** The strings of a JavaScript array, copied; NULL after throwing. */
static char **texts_from(napi_env env, napi_value array, uint32_t *count) {
    char **texts;
    uint32_t at;
    if (napi_get_array_length(env, array, count) != napi_ok) {
        throws(env, "an array of texts was expected");
        return NULL;
    }
    texts = calloc(*count == 0 ? 1 : *count, sizeof *texts);
    for (at = 0; texts != NULL && at < *count; at++) {
        napi_value item;
        napi_get_element(env, array, at, &item);
        texts[at] = text_from(env, item);
        if (texts[at] == NULL) {
            frees_texts(texts, at);
            throws(env, "an array of texts was expected");
            return NULL;
        }
    }
    return texts;
}

/** exportCapabilities(capabilities, endpoint, secret): the export's id, or the outcome negated. */
static napi_value export_capabilities(napi_env env, napi_callback_info info) {
    napi_value arguments[3];
    addon *state;
    weivel_standard_host_export planned;
    uint32_t count = 0;
    char **capabilities;
    char *endpoint;
    uint64_t id = 0;
    weivel_standard_wire_engine_outcome outcome;
    if (arguments_of(env, info, arguments, 3, &state) < 3 || !is_running(env, state)) {
        return NULL;
    }
    capabilities = texts_from(env, arguments[0], &count);
    if (capabilities == NULL) {
        return NULL;
    }
    endpoint = text_from(env, arguments[1]);
    memset(&planned, 0, sizeof planned);
    planned.capabilities = (const char *const *)capabilities;
    planned.capability_count = count;
    planned.endpoint = endpoint;
    if (endpoint == NULL || !bytes_from(env, arguments[2], &planned.secret, &planned.secret_length)) {
        frees_texts(capabilities, count);
        free(endpoint);
        return throws(env, "exportCapabilities takes capabilities, an endpoint and a secret");
    }
    outcome = state->api->export_capabilities(state->engine, &planned, &id);
    frees_texts(capabilities, count);
    free(endpoint);
    return number_of(env, outcome == WEIVEL_STANDARD_WIRE_ENGINE_DONE ? (double)id : -(double)outcome);
}

/** provide(exportId, importName, identity, capabilities, token): a provider served by JavaScript (HOST). */
static napi_value provide(napi_env env, napi_callback_info info) {
    napi_value arguments[5];
    addon *state;
    weivel_standard_wire_engine_provider provider;
    uint32_t count = 0;
    char **capabilities;
    char *import_name;
    char *identity;
    uint64_t id = 0;
    weivel_standard_wire_engine_outcome outcome = WEIVEL_STANDARD_WIRE_ENGINE_MALFORMED;
    if (arguments_of(env, info, arguments, 5, &state) < 5 || !is_running(env, state)) {
        return NULL;
    }
    capabilities = texts_from(env, arguments[3], &count);
    if (capabilities == NULL) {
        return NULL;
    }
    import_name = text_from(env, arguments[1]);
    identity = text_from(env, arguments[2]);
    memset(&provider, 0, sizeof provider);
    provider.size = (uint32_t)sizeof provider;
    provider.import_name = import_name;
    provider.identity = identity;
    provider.serving = WEIVEL_STANDARD_WIRE_ENGINE_SERVED_BY_HOST;
    provider.token = id_from(env, arguments[4]);
    provider.capabilities = (const char *const *)capabilities;
    provider.capability_count = count;
    if (import_name != NULL && identity != NULL && count > 0) {
        outcome = state->api->provide(state->engine, id_from(env, arguments[0]), &provider, &id);
    }
    frees_texts(capabilities, count);
    free(import_name);
    free(identity);
    return number_of(env, outcome == WEIVEL_STANDARD_WIRE_ENGINE_DONE ? (double)id : -(double)outcome);
}

/** A refusal's detail as a JavaScript string, the refusal released; "no detail" for none. */
static napi_value detail_of(napi_env env, addon *state, weivel_standard_refusal *refusal) {
    napi_value detail;
    napi_create_string_utf8(env, refusal->detail == NULL ? "no detail" : refusal->detail, NAPI_AUTO_LENGTH, &detail);
    state->release_refusal(refusal);
    return detail;
}

/** listen(exportId, endpoint, secret): undefined, or the refusal's detail. */
static napi_value listen_at(napi_env env, napi_callback_info info) {
    napi_value arguments[3];
    addon *state;
    weivel_standard_refusal refusal;
    const uint8_t *secret = NULL;
    size_t secret_length = 0;
    char *endpoint;
    weivel_standard_wire_engine_outcome outcome = WEIVEL_STANDARD_WIRE_ENGINE_MALFORMED;
    if (arguments_of(env, info, arguments, 3, &state) < 3 || !is_running(env, state)) {
        return NULL;
    }
    memset(&refusal, 0, sizeof refusal);
    refusal.size = (uint32_t)sizeof refusal;
    endpoint = text_from(env, arguments[1]);
    if (endpoint != NULL && bytes_from(env, arguments[2], &secret, &secret_length)) {
        outcome = state->pumping->listen(state->pump, id_from(env, arguments[0]), endpoint, secret, secret_length,
                                         &refusal);
    }
    free(endpoint);
    return outcome == WEIVEL_STANDARD_WIRE_ENGINE_DONE ? undefined_of(env) : detail_of(env, state, &refusal);
}

/** connect(endpoint, secret): the connection's id, or the refusal's detail. */
static napi_value connect_to(napi_env env, napi_callback_info info) {
    napi_value arguments[2];
    addon *state;
    weivel_standard_refusal refusal;
    const uint8_t *secret = NULL;
    size_t secret_length = 0;
    uint64_t connection = 0;
    char *endpoint;
    weivel_standard_wire_engine_outcome outcome = WEIVEL_STANDARD_WIRE_ENGINE_MALFORMED;
    if (arguments_of(env, info, arguments, 2, &state) < 2 || !is_running(env, state)) {
        return NULL;
    }
    memset(&refusal, 0, sizeof refusal);
    refusal.size = (uint32_t)sizeof refusal;
    endpoint = text_from(env, arguments[0]);
    if (endpoint != NULL && bytes_from(env, arguments[1], &secret, &secret_length)) {
        outcome = state->pumping->connect(state->pump, endpoint, secret, secret_length, &connection, &refusal);
    }
    free(endpoint);
    return outcome == WEIVEL_STANDARD_WIRE_ENGINE_DONE ? number_of(env, (double)connection)
                                                       : detail_of(env, state, &refusal);
}

/** connected(connection): the export it serves, 0 for an import, or -1 for one the pump no longer holds. */
static napi_value connected(napi_env env, napi_callback_info info) {
    napi_value argument;
    addon *state;
    uint64_t export_id = 0;
    if (arguments_of(env, info, &argument, 1, &state) < 1 || !is_running(env, state)) {
        return NULL;
    }
    if (state->pumping->connected(state->pump, id_from(env, argument), &export_id) != WEIVEL_STANDARD_WIRE_ENGINE_DONE) {
        return number_of(env, -1);
    }
    return number_of(env, (double)export_id);
}

static void closes_ended(weivel_standard_wire_pool_job *pooled) {
    ended_job *job = (ended_job *)pooled;
    job->owner->pumping->ended(job->owner->pump, job->connection);
    free(job);
}

/**
 * ended(connection): closes the transport of a connection whose ENDED record was drained.
 *
 * @implNote Joining a connection's threads may wait for a call one of them makes into a C provider, which may wait in
 * turn for a SERVE only this loop runs, so the join is a job on the pool and the loop never waits for it; one the pool
 * cannot take is left to close or the environment's teardown, where stopping the pump joins every connection.
 */
static napi_value ended(napi_env env, napi_callback_info info) {
    napi_value argument;
    addon *state;
    ended_job *job;
    if (arguments_of(env, info, &argument, 1, &state) < 1 || !is_running(env, state)) {
        return NULL;
    }
    job = calloc(1, sizeof *job);
    if (job == NULL) {
        return undefined_of(env);
    }
    job->pooled.run = closes_ended;
    job->owner = state;
    job->connection = id_from(env, argument);
    if (!state->pooling->submit(state->pool, &job->pooled, WEIVEL_STANDARD_WIRE_POOL_RELEASE)) {
        free(job);
    }
    return undefined_of(env);
}

/** end(connection): the outcome. */
static napi_value end_connection(napi_env env, napi_callback_info info) {
    napi_value argument;
    addon *state;
    if (arguments_of(env, info, &argument, 1, &state) < 1 || !is_running(env, state)) {
        return NULL;
    }
    return number_of(env, state->pumping->end(state->pump, id_from(env, argument)));
}

/** accepted(exportId): the ids of the connections the pump accepted for the export. */
static napi_value accepted(napi_env env, napi_callback_info info) {
    napi_value argument;
    napi_value array;
    addon *state;
    uint64_t *ids = NULL;
    size_t count = 0;
    size_t room = 0;
    size_t at;
    if (arguments_of(env, info, &argument, 1, &state) < 1 || !is_running(env, state)) {
        return NULL;
    }
    do {
        uint64_t *grown;
        room = count;
        grown = realloc(ids, (room + 1) * sizeof *ids);
        if (grown == NULL) {
            free(ids);
            return throws(env, "out of memory");
        }
        ids = grown;
        state->pumping->accepted(state->pump, id_from(env, argument), ids, room, &count);
    } while (count > room);
    napi_create_array_with_length(env, count, &array);
    for (at = 0; at < count; at++) {
        napi_set_element(env, array, (uint32_t)at, number_of(env, (double)ids[at]));
    }
    free(ids);
    return array;
}

/**
 * call(target, operation, stagedLength, within): the call's id, or the outcome negated. One crossing. `within` is the
 * SERVE whose handler makes the call, 0 for none, so it carries that SERVE's cause (spec 10.7).
 */
static napi_value call(napi_env env, napi_callback_info info) {
    napi_value arguments[4];
    addon *state;
    weivel_standard_wire_engine_area area;
    uint64_t made = 0;
    weivel_standard_wire_engine_outcome outcome;
    arguments_of(env, info, arguments, 4, &state);
    area = loop_area(state, (size_t)number_from(env, arguments[2]));
    outcome = state->api->call(state->engine, &area, id_from(env, arguments[0]), (uint32_t)number_from(env, arguments[1]),
                               id_from(env, arguments[3]), &made);
    return number_of(env, outcome == WEIVEL_STANDARD_WIRE_ENGINE_DONE ? (double)made : -(double)outcome);
}

/** invoke(definition, description, operation, stagedLength): a local C operation on the pool; the call's id. */
static napi_value invoke(napi_env env, napi_callback_info info) {
    napi_value arguments[4];
    addon *state;
    weivel_standard_wire_engine_area area;
    uint64_t made = 0;
    weivel_standard_wire_engine_outcome outcome;
    if (arguments_of(env, info, arguments, 4, &state) < 4 || !is_running(env, state)) {
        return NULL;
    }
    area = loop_area(state, (size_t)number_from(env, arguments[3]));
    outcome = state->api->invoke(state->engine, &area, address_from(env, arguments[0]), address_from(env, arguments[1]),
                                 (uint32_t)number_from(env, arguments[2]), &made);
    return number_of(env, outcome == WEIVEL_STANDARD_WIRE_ENGINE_DONE ? (double)made : -(double)outcome);
}

/** answer(call, status, stagedLength): the outcome. */
static napi_value answer(napi_env env, napi_callback_info info) {
    napi_value arguments[3];
    addon *state;
    weivel_standard_wire_engine_area area;
    arguments_of(env, info, arguments, 3, &state);
    area = loop_area(state, (size_t)number_from(env, arguments[2]));
    return number_of(env, state->api->answer(state->engine, &area, id_from(env, arguments[0]),
                                             (uint32_t)number_from(env, arguments[1])));
}

/** release(reference): the outcome. */
static napi_value release(napi_env env, napi_callback_info info) {
    napi_value argument;
    addon *state;
    arguments_of(env, info, &argument, 1, &state);
    return number_of(env, state->api->release(state->engine, id_from(env, argument), NULL));
}

/** adoptHandle(token, type): [reference, generation], or the outcome negated as the reference. */
static napi_value adopt_handle(napi_env env, napi_callback_info info) {
    napi_value arguments[2];
    napi_value pair;
    addon *state;
    weivel_standard_wire_engine_adoption adoption;
    uint64_t reference = 0;
    uint64_t generation = 0;
    char *type;
    weivel_standard_wire_engine_outcome outcome = WEIVEL_STANDARD_WIRE_ENGINE_MALFORMED;
    arguments_of(env, info, arguments, 2, &state);
    type = text_from(env, arguments[1]);
    memset(&adoption, 0, sizeof adoption);
    adoption.size = (uint32_t)sizeof adoption;
    adoption.kind = WEIVEL_STANDARD_WIRE_ENGINE_ADOPT_HANDLE;
    adoption.token = id_from(env, arguments[0]);
    adoption.handle_type = type;
    if (type != NULL) {
        outcome = state->api->adopt(state->engine, &adoption, &reference, &generation);
    }
    free(type);
    napi_create_array_with_length(env, 2, &pair);
    napi_set_element(env, pair, 0,
                     number_of(env, outcome == WEIVEL_STANDARD_WIRE_ENGINE_DONE ? (double)reference : -(double)outcome));
    napi_set_element(env, pair, 1, number_of(env, (double)generation));
    return pair;
}

/** mirrored(mirror, outcome) and forget(mirror): the outcome. */
static napi_value mirrored(napi_env env, napi_callback_info info) {
    napi_value arguments[2];
    addon *state;
    if (arguments_of(env, info, arguments, 2, &state) < 2 || !is_running(env, state)) {
        return NULL;
    }
    return number_of(env, state->api->mirrored(state->engine, id_from(env, arguments[0]),
                                               (uint32_t)number_from(env, arguments[1])));
}

static napi_value forget(napi_env env, napi_callback_info info) {
    napi_value argument;
    addon *state;
    if (arguments_of(env, info, &argument, 1, &state) < 1 || !is_running(env, state)) {
        return NULL;
    }
    return number_of(env, state->api->forget(state->engine, id_from(env, argument)));
}

/** withdraw(provider): the outcome. */
static napi_value withdraw(napi_env env, napi_callback_info info) {
    napi_value argument;
    addon *state;
    if (arguments_of(env, info, &argument, 1, &state) < 1 || !is_running(env, state)) {
        return NULL;
    }
    return number_of(env, state->api->withdraw(state->engine, id_from(env, argument)));
}

/**
 * enterServe(call): the thread's cause before, a bigint, once the loop's synchronous C calls carry the cause of the
 * SERVE `call` names (spec 10.7, rev 65); leaveServe(previous) hands it back.
 */
static napi_value enter_serve(napi_env env, napi_callback_info info) {
    napi_value argument;
    napi_value previous_value;
    addon *state;
    uint64_t previous = 0;
    if (arguments_of(env, info, &argument, 1, &state) < 1 || !is_running(env, state)) {
        return NULL;
    }
    state->api->enter_serve(state->engine, id_from(env, argument), &previous);
    state->entered++;
    napi_create_bigint_uint64(env, previous, &previous_value);
    return previous_value;
}

static napi_value leave_serve(napi_env env, napi_callback_info info) {
    napi_value argument;
    addon *state;
    uint64_t previous = 0;
    bool lossless = true;
    if (arguments_of(env, info, &argument, 1, &state) < 1 || state->engine == NULL || state->entered == 0) {
        return undefined_of(env);
    }
    napi_get_value_bigint_uint64(env, argument, &previous, &lossless);
    state->api->leave_serve(state->engine, previous);
    if (--state->entered == 0 && state->destroy_waits) {
        state->destroy_waits = 0;
        destroys_closed(env, state);
    }
    return undefined_of(env);
}

/** advance(): the engine's time moved to the pump's clock. */
static napi_value advance(napi_env env, napi_callback_info info) {
    addon *state;
    arguments_of(env, info, NULL, 0, &state);
    if (is_running(env, state)) {
        state->api->advance(state->engine, now_milliseconds(), NULL);
    }
    return undefined_of(env);
}

/** now(): the pump's clock, in milliseconds. */
static napi_value now(napi_env env, napi_callback_info info) {
    (void)info;
    return number_of(env, (double)now_milliseconds());
}

/** standIn(reference): the C definition standing for it, or null. */
static napi_value stand_in(napi_env env, napi_callback_info info) {
    napi_value argument;
    napi_value none;
    addon *state;
    const void *definition = NULL;
    if (arguments_of(env, info, &argument, 1, &state) < 1 || !is_running(env, state)) {
        return NULL;
    }
    if (state->api->stand_in(state->engine, id_from(env, argument), &definition) != WEIVEL_STANDARD_WIRE_ENGINE_DONE) {
        napi_get_null(env, &none);
        return none;
    }
    return address_of(env, definition);
}

/** Destroys a stopped wire's pump, engine and pool, and lets go of what it held of JavaScript, which none reads now. */
static void destroys_closed(napi_env env, addon *state) {
    state->pumping->destroy(state->pump);
    state->pooling->destroy(state->pool);
    state->pump = NULL;
    state->pool = NULL;
    state->engine = NULL;
    lets_go_of_javascript(env, state);
}

/**
 * close(): stops the pump, runs every job the pool took, and destroys both, once every provider was withdrawn and
 * every mirror forgotten.
 *
 * @implNote Stopping the pool on the loop is safe once the pump has stopped: every connection has ended, so a pool job
 * calling a stand-in is answered refused at once and none can wait for a SERVE this loop would run.
 */
static napi_value close_wire(napi_env env, napi_callback_info info) {
    addon *state;
    arguments_of(env, info, NULL, 0, &state);
    if (state->pump == NULL) {
        return undefined_of(env);
    }
    if (!state->stopped) {
        state->stopped = 1;
        state->pumping->stop(state->pump);
    }
    state->pooling->stop(state->pool);
    state->api->mark_thread(state->engine, 0);
    stops_waking(state);
    if (state->wake_function != NULL) {
        napi_release_threadsafe_function(state->wake_function, napi_tsfn_abort);
        state->wake_function = NULL;
    }
    if (state->entered > 0) {
        state->destroy_waits = 1;
    } else {
        destroys_closed(env, state);
    }
    return undefined_of(env);
}

typedef weivel_status (*calls_invoke_function)(const weivel_standard_calls *calls, const void *definition,
                                               size_t operation, void **arguments, weivel_status *answered);

/**
 * The standard's pool for a host's `@blocking` C operations, and how their answers reach the loop. `closed`, set on the
 * loop, refuses every new call, and `emptying` that its threads are being ended; `emptied`, that they have, and
 * `orphaned`, that the environment is gone, are read and set under the lock by the loop and the thread ending them, the
 * later of which frees this.
 */
typedef struct blocking_pool {
    const weivel_standard_wire_pool_functions *pooling;
    weivel_standard_wire_pool *pool;
    calls_invoke_function invoke;
    napi_threadsafe_function settled;
    uint32_t pending;
    int closed;
    int emptying;
    addon_lock closing_lock;
    int closing;
    int emptied;
    int orphaned;
} blocking_pool;

typedef struct blocking_job {
    weivel_standard_wire_pool_job pooled;
    blocking_pool *owner;
    const weivel_standard_calls *calls;
    const void *definition;
    size_t operation;
    void **arguments;
    weivel_status invoked;
    weivel_status answered;
    napi_deferred deferred;
} blocking_job;

static void runs_blocking(weivel_standard_wire_pool_job *pooled) {
    blocking_job *job = (blocking_job *)pooled;
    blocking_pool *owner = job->owner;
    int closing;
    job->invoked = owner->invoke(job->calls, job->definition, job->operation, job->arguments, &job->answered);
    LOCK_TAKE(owner->closing_lock);
    closing = owner->closing;
    if (!closing) {
        napi_call_threadsafe_function(owner->settled, job, napi_tsfn_nonblocking);
    }
    LOCK_GIVE(owner->closing_lock);
    if (closing) {
        free(job);
    }
}

static void frees_blocking_pool(blocking_pool *owner) {
    LOCK_FREE(owner->closing_lock);
    free(owner);
}

/** Joins the pool's threads, once their calls returned, and frees the pool. */
static void empties_blocking_pool(void *context) {
    blocking_pool *owner = context;
    int orphaned;
    owner->pooling->stop(owner->pool);
    owner->pooling->destroy(owner->pool);
    LOCK_TAKE(owner->closing_lock);
    owner->emptied = 1;
    orphaned = owner->orphaned;
    LOCK_GIVE(owner->closing_lock);
    if (orphaned) {
        frees_blocking_pool(owner);
    }
}

/**
 * Lets a closed pool's threads end, no call of theirs waiting to be settled, so joining them here waits for none when
 * no thread can be started for it.
 *
 * @implNote The lock is taken first, since the thread whose answer was settled last may still be leaving the
 * thread-safe function it told the loop through.
 */
static void ends_closed_pool(blocking_pool *owner) {
    LOCK_TAKE(owner->closing_lock);
    owner->closing = 1;
    LOCK_GIVE(owner->closing_lock);
    napi_release_threadsafe_function(owner->settled, napi_tsfn_release);
    owner->settled = NULL;
    owner->emptying = 1;
    if (!runs_detached(empties_blocking_pool, owner)) {
        empties_blocking_pool(owner);
    }
}

/** One call less waits: the loop is unreferenced after the last, and a pool closed meanwhile ends. */
static void settles_one(napi_env env, blocking_pool *owner) {
    if (--owner->pending > 0) {
        return;
    }
    napi_unref_threadsafe_function(env, owner->settled);
    if (owner->closed) {
        ends_closed_pool(owner);
    }
}

static napi_value rejected(napi_env env, napi_deferred deferred, napi_value promise, const char *why) {
    napi_value message;
    napi_value error;
    napi_create_string_utf8(env, why, NAPI_AUTO_LENGTH, &message);
    napi_create_error(env, NULL, message, &error);
    napi_reject_deferred(env, deferred, error);
    return promise;
}

/** On the loop: settles the call's promise with the status the operation answered. */
static void blocking_settled(napi_env env, napi_value callback, void *context, void *data) {
    blocking_job *job = data;
    blocking_pool *owner = context;
    napi_value value;
    (void)callback;
    if (env != NULL) {
        if (job->invoked == WEIVEL_STATUS_OK) {
            napi_create_int32(env, (int32_t)job->answered, &value);
            napi_resolve_deferred(env, job->deferred, value);
        } else {
            napi_value message;
            napi_create_string_utf8(env, "the standard's calls refused the operation", NAPI_AUTO_LENGTH, &message);
            napi_create_error(env, NULL, message, &value);
            napi_reject_deferred(env, job->deferred, value);
        }
        settles_one(env, owner);
    }
    free(job);
}

/** call(calls, definition, operation, arguments): a promise of the status, the call made on the standard's pool. */
static napi_value pool_call(napi_env env, napi_callback_info info) {
    napi_value arguments[4];
    napi_value promise;
    blocking_pool *owner;
    blocking_job *job;
    size_t count = 4;
    void *data = NULL;
    napi_get_cb_info(env, info, &count, arguments, NULL, &data);
    owner = data;
    job = calloc(1, sizeof *job);
    if (count < 4 || job == NULL) {
        free(job);
        return throws(env, "a pool's call takes the calls, the definition, the operation and the arguments");
    }
    job->pooled.run = runs_blocking;
    job->owner = owner;
    job->calls = address_from(env, arguments[0]);
    job->definition = address_from(env, arguments[1]);
    job->operation = (size_t)number_from(env, arguments[2]);
    job->arguments = address_from(env, arguments[3]);
    napi_create_promise(env, &job->deferred, &promise);
    if (owner->closed) {
        rejected(env, job->deferred, promise, "the pool was closed");
        free(job);
        return promise;
    }
    if (owner->pending++ == 0) {
        napi_ref_threadsafe_function(env, owner->settled);
    }
    if (!owner->pooling->submit(owner->pool, &job->pooled, 0)) {
        rejected(env, job->deferred, promise, "the standard's pool is at its thread ceiling");
        free(job);
        settles_one(env, owner);
    }
    return promise;
}

/** close(): refuses every call from now on, and ends the pool's threads once each running one was answered. */
static napi_value close_blocking_pool(napi_env env, napi_callback_info info) {
    void *data = NULL;
    blocking_pool *owner;
    napi_get_cb_info(env, info, NULL, NULL, NULL, &data);
    owner = data;
    if (!owner->closed) {
        owner->closed = 1;
        if (owner->pending == 0) {
            ends_closed_pool(owner);
        }
    }
    return undefined_of(env);
}

/**
 * At the environment's teardown no call settles any more, and the pool is joined and freed on a thread of its own,
 * so a `@blocking` operation that never returns never holds the teardown (spec 10.6). When no thread can be started, it
 * is joined here if none of its calls runs, and left to the process's end otherwise.
 *
 * @implNote A closed pool's state lives until here too, since its functions may still be called. Once the lock is given
 * back with `orphaned` set, the thread emptying the pool may free `owner` at any moment.
 */
static void stops_blocking_pool(void *context) {
    blocking_pool *owner = context;
    int emptied;
    int emptying;
    LOCK_TAKE(owner->closing_lock);
    owner->closing = 1;
    owner->orphaned = 1;
    emptied = owner->emptied;
    emptying = owner->emptying;
    LOCK_GIVE(owner->closing_lock);
    if (emptied) {
        frees_blocking_pool(owner);
        return;
    }
    if (emptying) {
        return;
    }
    napi_release_threadsafe_function(owner->settled, napi_tsfn_abort);
    if (!runs_detached(empties_blocking_pool, owner) && owner->pending == 0) {
        empties_blocking_pool(owner);
    }
}

/** blockingPool(poolTable, callsInvoke): a pool for `@blocking` C operations, as its `call` and its `close`. */
static napi_value blocking_pool_of(napi_env env, napi_callback_info info) {
    napi_value arguments[2];
    napi_value name;
    napi_value pool;
    napi_value function;
    weivel_standard_wire_pool_options options;
    blocking_pool *owner = calloc(1, sizeof *owner);
    size_t count = 2;
    napi_get_cb_info(env, info, &count, arguments, NULL, NULL);
    if (owner == NULL || count < 2) {
        free(owner);
        return throws(env, "blockingPool takes the pool's table and the standard's calls invoke");
    }
    LOCK_INIT(owner->closing_lock);
    pins_the_addon();
    owner->pooling = address_from(env, arguments[0]);
    owner->invoke = (calls_invoke_function)(uintptr_t)address_from(env, arguments[1]);
    memset(&options, 0, sizeof options);
    options.size = (uint32_t)sizeof options;
    if (!version_holds(owner->pooling, (uint32_t)sizeof *owner->pooling) || owner->invoke == NULL ||
        owner->pooling->create(&options, &owner->pool) != WEIVEL_STANDARD_WIRE_ENGINE_DONE) {
        free(owner);
        return throws(env, "the standard's pool could not be made");
    }
    napi_create_string_utf8(env, "weivel blocking call", NAPI_AUTO_LENGTH, &name);
    napi_create_threadsafe_function(env, NULL, NULL, name, 0, 1, NULL, NULL, owner, blocking_settled, &owner->settled);
    napi_unref_threadsafe_function(env, owner->settled);
    napi_add_env_cleanup_hook(env, stops_blocking_pool, owner);
    napi_create_object(env, &pool);
    napi_create_function(env, "call", NAPI_AUTO_LENGTH, pool_call, owner, &function);
    napi_set_named_property(env, pool, "call", function);
    napi_create_function(env, "close", NAPI_AUTO_LENGTH, close_blocking_pool, owner, &function);
    napi_set_named_property(env, pool, "close", function);
    return pool;
}

static napi_value nothing(napi_env env, napi_callback_info info) {
    (void)env;
    (void)info;
    return NULL;
}

/** The functions of one wire, each carrying its state as its data, so a call finds its wire with no lookup. */
static napi_value wire_object(napi_env env, addon *state) {
    static const struct {
        const char *name;
        napi_callback function;
    } functions[] = {
        {"setStaging", set_staging}, {"setRecords", set_records}, {"drain", drain},
        {"contract", contract}, {"exportCapabilities", export_capabilities}, {"provide", provide},
        {"withdraw", withdraw}, {"listen", listen_at}, {"connect", connect_to},
        {"connected", connected}, {"ended", ended}, {"end", end_connection},
        {"accepted", accepted}, {"call", call}, {"invoke", invoke},
        {"answer", answer}, {"release", release}, {"adoptHandle", adopt_handle},
        {"mirrored", mirrored}, {"forget", forget}, {"advance", advance},
        {"standIn", stand_in}, {"close", close_wire}, {"enterServe", enter_serve},
        {"leaveServe", leave_serve},
    };
    napi_value wire;
    size_t at;
    napi_create_object(env, &wire);
    for (at = 0; at < sizeof functions / sizeof functions[0]; at++) {
        napi_value function;
        napi_create_function(env, functions[at].name, NAPI_AUTO_LENGTH, functions[at].function, state, &function);
        napi_set_named_property(env, wire, functions[at].name, function);
    }
    return wire;
}

#define EXPORTED(name, function) {name, NULL, function, NULL, NULL, NULL, napi_default, NULL}

static napi_value init(napi_env env, napi_value exports) {
    napi_value version;
    napi_property_descriptor properties[] = {
        EXPORTED("open", open_wire),
        EXPORTED("now", now),
        EXPORTED("nothing", nothing),
        EXPORTED("blockingPool", blocking_pool_of),
    };
    napi_define_properties(env, exports, sizeof properties / sizeof properties[0], properties);
    napi_create_uint32(env, WEIVEL_STANDARD_WIRE_ENGINE_VERSION, &version);
    napi_set_named_property(env, exports, "engineVersion", version);
    return exports;
}

NAPI_MODULE_INIT() {
    return init(env, exports);
}
