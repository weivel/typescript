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
#define NOBODY 0.0

typedef weivel_status (*make_function)(const weivel_standard_description *description,
                                       weivel_standard_closures_call call, void *context,
                                       weivel_standard_refusal *refusal, weivel_standard_closures **made,
                                       const void **definition);

struct heard_definition;

/** One call into a definition, on the stack of the thread that makes it, which waits for `answered`. */
typedef struct heard_call {
    addon_condition answered;
    struct heard_definition *definition;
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
 * answered yet, the oldest first; they and `has_ended` are the lock's, all else is the event loop's.
 */
typedef struct hearing {
    addon_lock lock;
    int has_ended;
    heard_call *waiting;
    heard_call *waiting_last;
    addon_thread loop;
    napi_threadsafe_function wake;
    napi_ref hear;
    void (*relay)(void);
    heard_call *relayed;
    int has_definitions;
} hearing;

/** What follows the context of one operation: the kind of each parameter. */
typedef struct heard_operation {
    size_t input_count;
    uint32_t *kinds;
} heard_operation;

/**
 * One definition, for as long as the process: nothing tells when the last thread has left it, since a thread is in its
 * closure before and after all this code can see of it. `holder`, who hears it now, NOBODY between two, and
 * `waiting_count`, its calls among the hearing's waiting, are the lock's.
 */
typedef struct heard_definition {
    hearing *owner;
    heard_operation *operations;
    size_t operation_count;
    double holder;
    size_t waiting_count;
} heard_definition;

/** Under the lock. */
static void joins_the_waiting(hearing *owner, heard_call *call) {
    if (owner->waiting == NULL) {
        owner->waiting = call;
    } else {
        owner->waiting_last->next = call;
    }
    owner->waiting_last = call;
    call->definition->waiting_count++;
}

/** Under the lock. */
static void leaves_the_waiting(hearing *owner, const heard_call *call) {
    heard_call **at = &owner->waiting;
    heard_call *before = NULL;
    while (*at != call) {
        before = *at;
        at = &before->next;
    }
    *at = call->next;
    if (owner->waiting_last == call) {
        owner->waiting_last = before;
    }
    call->definition->waiting_count--;
}

/** Under the lock, with which the call, on its own thread's stack, is gone. */
static void answers_the_call(heard_call *call, weivel_status status) {
    call->status = status;
    call->is_answered = 1;
    CONDITION_TELL(call->answered);
}

/** Under the lock, which it gives up meanwhile. */
static void waits_for_the_loop(hearing *owner, heard_call *call) {
    CONDITION_INIT(call->answered);
    joins_the_waiting(owner, call);
    if (napi_call_threadsafe_function(owner->wake, NULL, napi_tsfn_nonblocking) != napi_ok) {
        leaves_the_waiting(owner, call);
        call->is_answered = 1;
    }
    while (!call->is_answered) {
        CONDITION_AWAIT(call->answered, owner->lock);
    }
    CONDITION_FREE(call->answered);
}

/** On the loop: has JavaScript answer the call on the runtime's own stack. */
static void goes_through_the_relay(hearing *owner, heard_call *call) {
    call->next = owner->relayed;
    owner->relayed = call;
    owner->relay();
    owner->relayed = call->next;
}

/**
 * What every closure calls, on whichever thread called it.
 *
 * @implNote koffi runs C on a stack of its own, on which no JavaScript may run, so a call on the loop's own thread goes
 * back through a function of koffi's, which changes to the runtime's stack. That function takes nothing, since koffi
 * aborts the process when it makes a pointer for JavaScript in an environment that is ending.
 */
static weivel_status hears(void *context, size_t operation, void **arguments) {
    heard_definition *definition = context;
    hearing *owner = definition->owner;
    const int is_on_the_loop = IS_THIS_THREAD(owner->loop);
    int is_heard;
    heard_call call = {0};
    call.definition = definition;
    call.operation = operation;
    call.arguments = arguments;
    call.status = WEIVEL_STATUS_REFUSED;
    LOCK_TAKE(owner->lock);
    call.holder = definition->holder;
    is_heard = !owner->has_ended && call.holder != NOBODY;
    if (is_heard && !is_on_the_loop) {
        waits_for_the_loop(owner, &call);
    }
    LOCK_GIVE(owner->lock);
    if (is_heard && is_on_the_loop) {
        goes_through_the_relay(owner, &call);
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
    const heard_operation *operation = &call->definition->operations[call->operation];
    napi_value parameters = NULL;
    size_t at;
    napi_create_array_with_length(env, operation->input_count + 1, &parameters);
    for (at = 0; at < operation->input_count; at++) {
        napi_set_element(env, parameters, (uint32_t)at + 1, input_of(env, operation->kinds[at], call->arguments[at]));
    }
    return parameters;
}

/** The status JavaScript answers `call` with; REFUSED, and the exception pending, where it threw or was stopped. */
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
    if (napi_call_function(env, nobody, hear, 3, given, &answer) == napi_ok) {
        napi_get_value_int32(env, answer, &status);
    }
    return (weivel_status)status;
}

/** The oldest call nobody answers yet; NULL for none, its holder having let go meanwhile. */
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
    napi_value forgotten = NULL;
    weivel_status status;
    (void)callback;
    (void)data;
    if (call == NULL) {
        return;
    }
    status = asks_javascript(env, owner, call);
    napi_get_and_clear_last_exception(env, &forgotten);
    LOCK_TAKE(owner->lock);
    if (!owner->has_ended) {
        leaves_the_waiting(owner, call);
        answers_the_call(call, status);
    }
    LOCK_GIVE(owner->lock);
}

static void frees_hearing(hearing *owner) {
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
        answers_the_call(owner->waiting, WEIVEL_STATUS_REFUSED);
    }
    LOCK_GIVE(owner->lock);
    napi_release_threadsafe_function(owner->wake, napi_tsfn_abort);
    if (!owner->has_definitions) {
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

static void frees_definition(heard_definition *definition) {
    size_t at;
    if (definition != NULL && definition->operations != NULL) {
        for (at = 0; at < definition->operation_count; at++) {
            free(definition->operations[at].kinds);
        }
        free(definition->operations);
    }
    free(definition);
}

/** 0 when out of memory. */
static int copies_kinds(heard_operation *operation, const weivel_standard_described_operation *described) {
    size_t at;
    operation->input_count = described->parameter_count == 0 ? 0 : described->parameter_count - 1;
    operation->kinds = calloc(operation->input_count + 1, sizeof *operation->kinds);
    if (operation->kinds == NULL) {
        return 0;
    }
    for (at = 0; at < operation->input_count; at++) {
        operation->kinds[at] = described->parameters[at + 1].kind;
    }
    return 1;
}

/** A definition nobody hears yet, which keeps nothing of `description`; NULL when out of memory. */
static heard_definition *definition_of(hearing *owner, const weivel_standard_description *description) {
    heard_definition *definition = calloc(1, sizeof *definition);
    int is_copied = definition != NULL;
    size_t at;
    if (is_copied) {
        definition->owner = owner;
        definition->operation_count = description->operation_count;
        definition->operations = calloc(description->operation_count + 1, sizeof *definition->operations);
        is_copied = definition->operations != NULL;
    }
    for (at = 0; is_copied && at < description->operation_count; at++) {
        is_copied = copies_kinds(&definition->operations[at], &description->operations[at]);
    }
    if (!is_copied) {
        frees_definition(definition);
        return NULL;
    }
    return definition;
}

/** make(closuresMake, description): a definition nobody hears yet, and its struct. */
static napi_value make(napi_env env, napi_callback_info info) {
    napi_value arguments[2] = {NULL, NULL};
    napi_value answered = NULL;
    hearing *owner = owner_of(env, info, 2, arguments);
    make_function make_closures = (make_function)(uintptr_t)address_in(env, arguments[0]);
    const weivel_standard_description *description = pointer_in(env, arguments[1]);
    heard_definition *definition = definition_of(owner, description);
    weivel_standard_closures *made = NULL;
    const void *laid_out = NULL;
    if (definition == NULL) {
        napi_throw_error(env, NULL, "out of memory");
        return NULL;
    }
    if (make_closures(description, hears, definition, NULL, &made, &laid_out) != WEIVEL_STATUS_OK) {
        frees_definition(definition);
        napi_throw_error(env, NULL, "the standard could not make a definition of the functions handed in");
        return NULL;
    }
    owner->has_definitions = 1;
    napi_create_object(env, &answered);
    napi_set_named_property(env, answered, "definition", pointer_or_null(env, definition));
    napi_set_named_property(env, answered, "struct", pointer_or_null(env, (void *)laid_out));
    return answered;
}

/** Under the lock: refuses every call of `definition` that nobody answers yet. */
static void refuses_the_waiting(hearing *owner, const heard_definition *definition) {
    heard_call *call;
    heard_call *next;
    for (call = definition->waiting_count == 0 ? NULL : owner->waiting; call != NULL; call = next) {
        next = call->next;
        if (call->definition == definition && !call->is_taken) {
            leaves_the_waiting(owner, call);
            answers_the_call(call, WEIVEL_STATUS_REFUSED);
        }
    }
}

/** hold(definition, holder): who hears every call that comes from now on, NOBODY for 0; one that waits is refused. */
static napi_value hold(napi_env env, napi_callback_info info) {
    napi_value arguments[2] = {NULL, NULL};
    hearing *owner = owner_of(env, info, 2, arguments);
    heard_definition *definition = pointer_in(env, arguments[0]);
    double holder = 0;
    napi_get_value_double(env, arguments[1], &holder);
    LOCK_TAKE(owner->lock);
    definition->holder = holder;
    refuses_the_waiting(owner, definition);
    LOCK_GIVE(owner->lock);
    return NULL;
}

/** answer(): answers the call that went through `relay` last. An exception stays pending: it is the environment's end. */
static napi_value answer_relayed(napi_env env, napi_callback_info info) {
    const hearing *owner = owner_of(env, info, 0, NULL);
    heard_call *call = owner->relayed;
    call->status = asks_javascript(env, owner, call);
    return NULL;
}

static napi_value functions_of(napi_env env, hearing *owner) {
    const napi_property_descriptor functions[] = {
        {"make", NULL, make, NULL, NULL, NULL, napi_default, owner},
        {"hold", NULL, hold, NULL, NULL, NULL, napi_default, owner},
        {"answer", NULL, answer_relayed, NULL, NULL, NULL, napi_default, owner},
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
    owner->loop = THIS_THREAD();
    owner->relay = (void (*)(void))(uintptr_t)address_in(env, arguments[0]);
    napi_unref_threadsafe_function(env, owner->wake);
    napi_add_env_cleanup_hook(env, ends_the_hearing, owner);
    return functions_of(env, owner);
}
