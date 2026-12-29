#if !defined(_WIN32) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#include "heard_definitions.h"

#include <stdint.h>
#include <stdlib.h>

#include "detached.h"
#include "locks.h"
#include "weivel/closures.h"

#define LARGEST_SAFE_INTEGER 9007199254740991

typedef weivel_status (*make_function)(const weivel_standard_description *description,
                                       weivel_standard_closures_call call, void *context,
                                       weivel_standard_refusal *refusal, weivel_standard_closures **made,
                                       const void **definition);
typedef void (*release_function)(weivel_standard_closures *made);

struct heard_definition;

/** One call into a definition, on the stack of the thread that makes it. */
typedef struct heard_call {
    const struct heard_definition *definition;
    double holder;
    size_t operation;
    void **arguments;
    weivel_status status;
    int is_taken;
    int is_answered;
    struct heard_call *next;
} heard_call;

/**
 * What the definitions of one environment share. `waiting` holds the calls other threads made and that are not
 * answered yet, the oldest first; it and `has_ended` are the lock's, all else is the event loop's.
 */
typedef struct hearing {
    addon_lock lock;
    addon_condition answered;
    int has_ended;
    heard_call *waiting;
    addon_thread loop;
    napi_threadsafe_function wake;
    napi_ref hear;
    void (*relay)(void *call);
    size_t definition_count;
} hearing;

/** `holder`, the lock's, is who hears it now, so a call that waited for an earlier holder reaches no later one. */
typedef struct heard_definition {
    hearing *owner;
    const weivel_standard_description *description;
    weivel_standard_closures *made;
    const void *definition;
    release_function release;
    double holder;
} heard_definition;

/** Under the lock. */
static void joins_the_waiting(hearing *owner, heard_call *call) {
    heard_call **last = &owner->waiting;
    while (*last != NULL) {
        last = &(*last)->next;
    }
    *last = call;
}

/** Under the lock. */
static void leaves_the_waiting(hearing *owner, const heard_call *call) {
    heard_call **at = &owner->waiting;
    while (*at != call) {
        at = &(*at)->next;
    }
    *at = call->next;
}

/** Under the lock, which it gives up meanwhile. */
static void waits_for_the_loop(hearing *owner, heard_call *call) {
    joins_the_waiting(owner, call);
    if (napi_call_threadsafe_function(owner->wake, NULL, napi_tsfn_nonblocking) != napi_ok) {
        leaves_the_waiting(owner, call);
        return;
    }
    while (!call->is_answered) {
        CONDITION_AWAIT(owner->answered, owner->lock);
    }
}

/**
 * What every closure calls, on whichever thread called it.
 *
 * @implNote koffi runs C on a stack of its own, on which no JavaScript may run, so a call on the loop's own thread goes
 * back through a function of koffi's, which changes to the runtime's stack.
 */
static weivel_status hears(void *context, size_t operation, void **arguments) {
    heard_definition *definition = context;
    hearing *owner = definition->owner;
    const int is_on_the_loop = IS_THIS_THREAD(owner->loop);
    int is_relayed;
    heard_call call = {0};
    call.definition = definition;
    call.operation = operation;
    call.arguments = arguments;
    call.status = WEIVEL_STATUS_REFUSED;
    LOCK_TAKE(owner->lock);
    call.holder = definition->holder;
    is_relayed = !owner->has_ended && is_on_the_loop;
    if (!owner->has_ended && !is_on_the_loop) {
        waits_for_the_loop(owner, &call);
    }
    LOCK_GIVE(owner->lock);
    if (is_relayed) {
        owner->relay(&call);
    }
    return call.status;
}

static napi_value unsigned_of(napi_env env, uint64_t integer) {
    napi_value made = NULL;
    if (integer <= LARGEST_SAFE_INTEGER) {
        napi_create_double(env, (double)integer, &made);
    } else {
        napi_create_bigint_uint64(env, integer, &made);
    }
    return made;
}

static napi_value signed_of(napi_env env, int64_t integer) {
    napi_value made = NULL;
    if (integer >= -LARGEST_SAFE_INTEGER && integer <= LARGEST_SAFE_INTEGER) {
        napi_create_double(env, (double)integer, &made);
    } else {
        napi_create_bigint_int64(env, integer, &made);
    }
    return made;
}

static napi_value text_or_null(napi_env env, const char *text) {
    napi_value made = NULL;
    if (text == NULL) {
        napi_get_null(env, &made);
    } else {
        napi_create_string_utf8(env, text, NAPI_AUTO_LENGTH, &made);
    }
    return made;
}

static napi_value pointer_or_null(napi_env env, void *pointer) {
    napi_value made = NULL;
    if (pointer == NULL) {
        napi_get_null(env, &made);
    } else {
        napi_create_external(env, pointer, NULL, NULL, &made);
    }
    return made;
}

/** The input `argument` points at: a scalar, a text, or the pointer it is. */
static napi_value input_of(napi_env env, uint32_t kind, const void *argument) {
    napi_value made = NULL;
    switch (kind) {
    case WEIVEL_STANDARD_DESCRIBED_U32:
        return unsigned_of(env, *(const uint32_t *)argument);
    case WEIVEL_STANDARD_DESCRIBED_U64:
        return unsigned_of(env, *(const uint64_t *)argument);
    case WEIVEL_STANDARD_DESCRIBED_SIZE:
        return unsigned_of(env, *(const size_t *)argument);
    case WEIVEL_STANDARD_DESCRIBED_I64:
        return signed_of(env, *(const int64_t *)argument);
    case WEIVEL_STANDARD_DESCRIBED_F64:
        napi_create_double(env, *(const double *)argument, &made);
        return made;
    case WEIVEL_STANDARD_DESCRIBED_TEXT:
        return text_or_null(env, *(const char *const *)argument);
    default:
        return pointer_or_null(env, *(void *const *)argument);
    }
}

/** One value per parameter of the call's operation, none for the context. */
static napi_value parameters_of(napi_env env, const heard_call *call) {
    const weivel_standard_described_operation *operation = &call->definition->description->operations[call->operation];
    napi_value parameters = NULL;
    size_t at;
    napi_create_array_with_length(env, operation->parameter_count, &parameters);
    for (at = 1; at < operation->parameter_count; at++) {
        napi_set_element(env, parameters, (uint32_t)at,
                         input_of(env, operation->parameters[at].kind, call->arguments[at - 1]));
    }
    return parameters;
}

/** The status JavaScript answers `call` with; REFUSED where it cannot run any more. */
static weivel_status asks_javascript(napi_env env, const hearing *owner, const heard_call *call) {
    napi_value given[3];
    napi_value nobody = NULL;
    napi_value hear = NULL;
    napi_value answer = NULL;
    int32_t status = WEIVEL_STATUS_REFUSED;
    napi_get_undefined(env, &nobody);
    napi_get_reference_value(env, owner->hear, &hear);
    napi_create_double(env, call->holder, &given[0]);
    napi_create_double(env, (double)call->operation, &given[1]);
    given[2] = parameters_of(env, call);
    if (napi_call_function(env, nobody, hear, 3, given, &answer) != napi_ok) {
        napi_get_and_clear_last_exception(env, &answer);
        return WEIVEL_STATUS_REFUSED;
    }
    napi_get_value_int32(env, answer, &status);
    return (weivel_status)status;
}

static heard_call *takes_the_oldest(hearing *owner) {
    heard_call *call;
    LOCK_TAKE(owner->lock);
    call = owner->waiting;
    while (call != NULL && call->is_taken) {
        call = call->next;
    }
    if (call != NULL) {
        call->is_taken = 1;
    }
    LOCK_GIVE(owner->lock);
    return call;
}

/**
 * On the loop, once per call another thread made.
 *
 * @implNote JavaScript may end the environment while it answers, as process.exit does, and the call is then gone.
 */
static void answers_the_oldest(napi_env env, napi_value callback, void *context, void *data) {
    hearing *owner = context;
    heard_call *call = env == NULL ? NULL : takes_the_oldest(owner);
    weivel_status status;
    (void)callback;
    (void)data;
    if (call == NULL) {
        return;
    }
    status = asks_javascript(env, owner, call);
    LOCK_TAKE(owner->lock);
    if (!owner->has_ended) {
        leaves_the_waiting(owner, call);
        call->status = status;
        call->is_answered = 1;
        CONDITION_TELL(owner->answered);
    }
    LOCK_GIVE(owner->lock);
}

static void frees_hearing(hearing *owner) {
    CONDITION_FREE(owner->answered);
    LOCK_FREE(owner->lock);
    free(owner);
}

/**
 * At the environment's end: every waiting call is refused at once, and what a provider may still call stays, with this,
 * for as long as the process.
 */
static void ends_the_hearing(void *context) {
    hearing *owner = context;
    LOCK_TAKE(owner->lock);
    owner->has_ended = 1;
    for (; owner->waiting != NULL; owner->waiting = owner->waiting->next) {
        owner->waiting->is_answered = 1;
    }
    CONDITION_TELL(owner->answered);
    LOCK_GIVE(owner->lock);
    napi_release_threadsafe_function(owner->wake, napi_tsfn_abort);
    if (owner->definition_count == 0) {
        frees_hearing(owner);
    }
}

static void *address_in(napi_env env, napi_value value) {
    uint64_t address = 0;
    bool is_lossless = true;
    napi_get_value_bigint_uint64(env, value, &address, &is_lossless);
    return (void *)(uintptr_t)address;
}

static void *pointer_in(napi_env env, napi_value value) {
    void *pointer = NULL;
    napi_get_value_external(env, value, &pointer);
    return pointer;
}

static hearing *owner_of(napi_env env, napi_callback_info info, size_t count, napi_value *arguments) {
    void *owner = NULL;
    napi_get_cb_info(env, info, &count, arguments, NULL, &owner);
    return owner;
}

/** make(closuresMake, closuresRelease, description): a definition nobody hears yet, and its struct. */
static napi_value make(napi_env env, napi_callback_info info) {
    napi_value arguments[3] = {NULL, NULL, NULL};
    napi_value answered = NULL;
    hearing *owner = owner_of(env, info, 3, arguments);
    make_function make_closures = (make_function)(uintptr_t)address_in(env, arguments[0]);
    heard_definition *definition = calloc(1, sizeof *definition);
    if (definition == NULL) {
        napi_throw_error(env, NULL, "out of memory");
        return NULL;
    }
    definition->owner = owner;
    definition->release = (release_function)(uintptr_t)address_in(env, arguments[1]);
    definition->description = pointer_in(env, arguments[2]);
    if (make_closures(definition->description, hears, definition, NULL, &definition->made, &definition->definition) !=
        WEIVEL_STATUS_OK) {
        free(definition);
        napi_throw_error(env, NULL, "the standard could not make a definition of the functions handed in");
        return NULL;
    }
    owner->definition_count++;
    napi_create_object(env, &answered);
    napi_set_named_property(env, answered, "definition", pointer_or_null(env, definition));
    napi_set_named_property(env, answered, "struct", pointer_or_null(env, (void *)definition->definition));
    return answered;
}

/** hold(definition, holder): who hears every call that comes from now on. */
static napi_value hold(napi_env env, napi_callback_info info) {
    napi_value arguments[2] = {NULL, NULL};
    hearing *owner = owner_of(env, info, 2, arguments);
    heard_definition *definition = pointer_in(env, arguments[0]);
    double holder = 0;
    napi_get_value_double(env, arguments[1], &holder);
    LOCK_TAKE(owner->lock);
    definition->holder = holder;
    LOCK_GIVE(owner->lock);
    return NULL;
}

/** answer(call): answers the call `relay` was handed. */
static napi_value answer_relayed(napi_env env, napi_callback_info info) {
    napi_value argument = NULL;
    const hearing *owner = owner_of(env, info, 1, &argument);
    heard_call *call = pointer_in(env, argument);
    call->status = asks_javascript(env, owner, call);
    return NULL;
}

/** free(definition): once no provider may call it any more, its library being closed. */
static napi_value free_definition(napi_env env, napi_callback_info info) {
    napi_value argument = NULL;
    hearing *owner = owner_of(env, info, 1, &argument);
    heard_definition *definition = pointer_in(env, argument);
    definition->release(definition->made);
    free(definition);
    owner->definition_count--;
    return NULL;
}

static napi_value functions_of(napi_env env, hearing *owner) {
    const napi_property_descriptor functions[] = {
        {"make", NULL, make, NULL, NULL, NULL, napi_default, owner},
        {"hold", NULL, hold, NULL, NULL, NULL, napi_default, owner},
        {"answer", NULL, answer_relayed, NULL, NULL, NULL, napi_default, owner},
        {"free", NULL, free_definition, NULL, NULL, NULL, napi_default, owner},
    };
    napi_value made = NULL;
    napi_create_object(env, &made);
    napi_define_properties(env, made, sizeof functions / sizeof functions[0], functions);
    return made;
}

napi_value hear_definitions(napi_env env, napi_callback_info info) {
    napi_value arguments[2] = {NULL, NULL};
    napi_value name = NULL;
    hearing *owner = calloc(1, sizeof *owner);
    owner_of(env, info, 2, arguments);
    napi_create_string_utf8(env, "weivel definition handed in", NAPI_AUTO_LENGTH, &name);
    if (owner == NULL || napi_create_reference(env, arguments[1], 1, &owner->hear) != napi_ok ||
        napi_create_threadsafe_function(env, NULL, NULL, name, 0, 1, NULL, NULL, owner, answers_the_oldest,
                                        &owner->wake) != napi_ok) {
        free(owner);
        napi_throw_error(env, NULL, "the definitions handed in could not be heard");
        return NULL;
    }
    pins_the_addon();
    LOCK_INIT(owner->lock);
    CONDITION_INIT(owner->answered);
    owner->loop = THIS_THREAD();
    owner->relay = (void (*)(void *))(uintptr_t)address_in(env, arguments[0]);
    napi_unref_threadsafe_function(env, owner->wake);
    napi_add_env_cleanup_hook(env, ends_the_hearing, owner);
    return functions_of(env, owner);
}
