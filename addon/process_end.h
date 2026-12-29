#ifndef WEIVEL_ADDON_PROCESS_END_H
#define WEIVEL_ADDON_PROCESS_END_H

#include <stddef.h>
#include <stdint.h>

/** @file What each platform does to end the process: its terminate signals, a clock, one lock, and its last write. */

/** Takes the one lock of the process's end, which guards all that bounded_end.c shares between threads. */
void lock_the_end(void);

void unlock_the_end(void);

/**
 * Under the lock: waits until wake_the_end or `milliseconds` passed, which no change of the system's time moves; it may
 * also wake for nothing.
 */
void await_the_end(uint32_t milliseconds);

void wake_the_end(void);

/** Milliseconds on a clock no change of the system's time moves, and that stands still while the machine sleeps. */
int64_t awake_milliseconds(void);

/**
 * Has libuv listen for the terminate signals for as long as the process lives, on a loop nobody runs; 0 when it could
 * not. Only for a runtime that stands on libuv: another may answer its names with functions that end the process.
 *
 * @implNote On POSIX libuv gives a signal back to the platform when its last listener goes, as Node's does while it
 * ends, and a signal that comes before it is hooked again ends the process without the run's code.
 */
int keeps_libuv_hearing(void);

/**
 * Counts the platform's terminate signals from now on, passing each to whoever heard them before; 0 when it could not.
 * Called again it hooks what another took since.
 *
 * @implNote On POSIX whoever hooks a signal later takes it, so Node has to listen before.
 */
int hears_terminate_signals(void);

/** Keeps each later signal from whoever heard them before, so none of them, nor the platform, ends the process by it. */
void keep_terminate_signals(void);

uint32_t heard_terminate_signals(void);

/** Writes to standard error past every stream and its lock; waits for as long as a full pipe is not read. */
void write_to_standard_error(const char *text, size_t length);

/**
 * Where a write to standard output or standard error holds the thread that makes it until its pipe is read, waits until
 * somebody read all of both, for ever when nobody does.
 */
void await_the_output_read(void);

/** Ends the process where it stands: an exit handler or a library that is unloaded may hang. */
void end_where_it_stands(int32_t code);

#endif
