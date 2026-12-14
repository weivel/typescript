/**
 * @file
 * Resolves the addon's Node-API imports, named NODE.EXE by the def file, against whichever executable loaded the
 * addon, so it loads in a renamed or another Node-API host as well as in node.exe.
 */

#include <windows.h>

#include <delayimp.h>
#include <string.h>

static FARPROC WINAPI resolves_against_the_host(unsigned notification, PDelayLoadInfo info) {
    if (notification == dliNotePreLoadLibrary && _stricmp(info->szDll, "NODE.EXE") == 0) {
        return (FARPROC)GetModuleHandleW(NULL);
    }
    return NULL;
}

const PfnDliHook __pfnDliNotifyHook2 = resolves_against_the_host;
