#ifndef WEIVEL_ADDON_PROCESS_END_H
#define WEIVEL_ADDON_PROCESS_END_H

#include <node_api.h>

/**
 * @file
 * What a worker needs to end the process while a plugin holds the program's own thread, where Node hears no signal and
 * writes nothing. The signals are counted for the process, so a worker's own instance of the addon reads what the
 * program's thread hooked.
 */

/**
 * hearTerminateSignals(): counts the platform's terminate signals from now on, beside whoever hears them; false when it
 * could not. Called once Node listens for them, since on POSIX whoever hooks one later takes it.
 */
napi_value hear_terminate_signals(napi_env env, napi_callback_info info);

/** terminateSignals(): how many were heard. */
napi_value terminate_signals(napi_env env, napi_callback_info info);

/**
 * getReadyToSay(): starts the thread that says the process's last words, which nobody waits for, since nobody may read
 * them; false when none started.
 *
 * @implNote Started long before it is needed: a new thread waits for the loader's lock, which a library that hangs may
 * hold, and under load for its first turn as well.
 */
napi_value get_ready_to_say(napi_env env, napi_callback_info info);

/**
 * say(text): has that thread write text to standard error, then write out every stream of the C library; false when it
 * is not there or has words already.
 */
napi_value say(napi_env env, napi_callback_info info);

/** hasSaid(): whether that is done. */
napi_value has_said(napi_env env, napi_callback_info info);

/** endProcess(code): ends the process where it stands: an exit handler or a library that is unloaded may hang. */
napi_value end_process(napi_env env, napi_callback_info info);

#endif
