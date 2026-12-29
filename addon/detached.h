#ifndef WEIVEL_ADDON_DETACHED_H
#define WEIVEL_ADDON_DETACHED_H

/** @file Work of the addon that outlasts whoever started it. */

/**
 * Keeps the addon loaded for the rest of the process, so a detached thread finishing a teardown never runs in an
 * unloaded addon: Node unloads it when the last environment that loaded it, a worker's, ends.
 */
void pins_the_addon(void);

/** Runs `work` on a thread of its own that nothing joins, so the caller never waits for it; 0 when no thread started. */
int runs_detached(void (*work)(void *), void *argument);

#endif
