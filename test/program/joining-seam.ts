import type { LoadedLibrary } from "../../src/host/index.ts";
import type { WireAddon, WireAddonModule } from "../../src/program/wire/addon.ts";

/**
 * What the module mocks of `joining.test.ts` read: what the host library's `weivel.host` is bound as, and what the
 * joining run's wire is opened as.
 *
 * @implNote A file of its own that imports no module at run time, since the mocks load it while those are loading.
 */
export const seam: { bound: (() => object) | undefined; opens: (opened: WireAddon) => WireAddon } = { bound: undefined, opens: (opened) => opened };

const theRunsOwnSpelling = "/./";

/** The addon at `path` as the joining run alone spells it, which tells its wire from an exporter's. */
export function asTheJoiningRunSpells(path: string): string {
  return path.replace(/[\\/](?=[^\\/]+$)/, theRunsOwnSpelling);
}

export function openedThroughTheSeam(module: WireAddonModule, path: string | undefined): WireAddonModule {
  if (path?.includes(theRunsOwnSpelling) !== true) {
    return module;
  }
  const open: WireAddonModule["open"] = (...given) => seam.opens(module.open(...given));
  return Object.create(module, { open: { value: open } }) as WireAddonModule;
}

export function servedByTheTest(loaded: LoadedLibrary): LoadedLibrary {
  return seam.bound === undefined ? loaded : { ...loaded, described: new Map([["weivel.host", seam.bound() as never]]) };
}
