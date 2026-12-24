import type { Logger } from "../context/index.js";
import type { Contract, Manifest } from "../core/index.js";
import type { Host, LoadedLibrary } from "../host/index.js";
import { alive } from "./alive.js";

/** The services `libraries` offer plugins, but the `withheld`, at the revision each declaration states. */
export function offersOf(libraries: readonly LoadedLibrary[], withheld: readonly string[]): Contract[] {
  return libraries.flatMap((library) =>
    library.declaration.services.filter((service) => !withheld.includes(service.id)).map(({ id, revision }) => ({ id, revision })),
  );
}

/**
 * Asks the core whether the plugin can be given what it was built with, comparing it with `offered`; answers why not, or
 * undefined. An optional service offered at an earlier revision is withheld from it and logged.
 */
export function refusedForItsContracts(host: Host, plugin: bigint, manifest: Manifest, offered: readonly Contract[], log: Logger): string | undefined {
  const support = alive(host.supports(manifest, { contracts: offered }));
  if (!support.supported) {
    return support.refusal.detail ?? "the core does not support it";
  }
  const consumed = new Set(manifest.services?.consumes?.map((want) => want.id));
  for (const { id, builtWith, offered: revision } of support.shortfalls) {
    if (revision > 0 && consumed.has(id)) {
      host.withholdFromPlugin(plugin, id);
      log.warn(`${manifest.importName} runs without ${id}: it was built with revision ${builtWith} and revision ${revision} is offered`);
    }
  }
  return undefined;
}
