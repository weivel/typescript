#ifndef WEIVEL_ADDON_LOCKS_H
#define WEIVEL_ADDON_LOCKS_H

/** @file The platform's lock, its condition and its thread ids, by one name each. */

#ifdef _WIN32
#include <windows.h>
typedef SRWLOCK addon_lock;
#define LOCK_INIT(lock) InitializeSRWLock(&(lock))
#define LOCK_TAKE(lock) AcquireSRWLockExclusive(&(lock))
#define LOCK_GIVE(lock) ReleaseSRWLockExclusive(&(lock))
#define LOCK_FREE(lock) ((void)0)
typedef CONDITION_VARIABLE addon_condition;
#define CONDITION_INIT(condition) InitializeConditionVariable(&(condition))
#define CONDITION_AWAIT(condition, lock) SleepConditionVariableSRW(&(condition), &(lock), INFINITE, 0)
#define CONDITION_TELL(condition) WakeAllConditionVariable(&(condition))
#define CONDITION_FREE(condition) ((void)0)
typedef DWORD addon_thread;
#define THIS_THREAD() GetCurrentThreadId()
#define IS_THIS_THREAD(thread) ((thread) == GetCurrentThreadId())
#else
#include <pthread.h>
typedef pthread_mutex_t addon_lock;
#define LOCK_INIT(lock) pthread_mutex_init(&(lock), NULL)
#define LOCK_TAKE(lock) pthread_mutex_lock(&(lock))
#define LOCK_GIVE(lock) pthread_mutex_unlock(&(lock))
#define LOCK_FREE(lock) pthread_mutex_destroy(&(lock))
typedef pthread_cond_t addon_condition;
#define CONDITION_INIT(condition) pthread_cond_init(&(condition), NULL)
#define CONDITION_AWAIT(condition, lock) pthread_cond_wait(&(condition), &(lock))
#define CONDITION_TELL(condition) pthread_cond_broadcast(&(condition))
#define CONDITION_FREE(condition) pthread_cond_destroy(&(condition))
typedef pthread_t addon_thread;
#define THIS_THREAD() pthread_self()
#define IS_THIS_THREAD(thread) pthread_equal((thread), pthread_self())
#endif

#endif
