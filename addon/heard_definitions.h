#ifndef WEIVEL_ADDON_HEARD_DEFINITIONS_H
#define WEIVEL_ADDON_HEARD_DEFINITIONS_H

/**
 * @file
 * Definitions JavaScript hands to C: each made by the standard's closures, so a provider may call one from any thread
 * for as long as it holds it, also once the environment whose JavaScript answers it has ended. From then on every call
 * answers REFUSED, one that waited for the event loop included.
 */

#include <node_api.h>

/**
 * hearDefinitions(relay, hear): the functions `make`, `hold`, `answer` and `free` of this environment's definitions.
 * `relay` is the address of a C function taking one pointer, which has JavaScript hand that pointer to `answer` on this
 * thread; `hear(holder, operation, parameters)` answers the status of one call.
 */
napi_value hear_definitions(napi_env env, napi_callback_info info);

#endif
