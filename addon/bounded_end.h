#ifndef WEIVEL_ADDON_BOUNDED_END_H
#define WEIVEL_ADDON_BOUNDED_END_H

#include <node_api.h>

/**
 * @file
 * The process's one bounded end: a thread of the addon's own counts the time and ends the process, whatever the
 * program's thread does, and another says why. The program's thread only tells them how far its run is.
 */

/**
 * boundTheEnd(milliseconds, failedExit, onDue): starts the two threads; false when they could not be started. It throws
 * for whoever asks again, as a process ends once. `onDue` is called on this thread, when it is free, once the time is
 * over, and is waited for shortly: it answers with sayStillOpen and then writtenOut.
 *
 * @implNote Started long before they are needed: a new thread waits for the loader's lock, which a library that hangs
 * may hold, and under load for its first turn as well.
 */
napi_value bound_the_end(napi_env env, napi_callback_info info);

/** hearTerminateSignals(): counts the platform's terminate signals too, beside Node; false when it could not. */
napi_value hear_terminate_signals(napi_env env, napi_callback_info info);

/** beginTheEnd(): the run was asked to end or left its plan, so the time counts. */
napi_value begin_the_end(napi_env env, napi_callback_info info);

/** holdTheEnd(text): what the run waits on from now on. */
napi_value hold_the_end(napi_env env, napi_callback_info info);

/**
 * stopTheRun(exit): the run ended with `exit`. A terminate signal from now on is the addon's alone, and ends the process
 * at once.
 */
napi_value stop_the_run(napi_env env, napi_callback_info info);

/** sayStillOpen(text): what still keeps Node's event loop going, said beside what holds the process. */
napi_value say_still_open(napi_env env, napi_callback_info info);

/** writtenOut(): all that was written on the program's thread has left the process. */
napi_value written_out(napi_env env, napi_callback_info info);

#endif
