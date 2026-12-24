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

/** The services `manifests` provide, at the revision each names, the latest of two; none that `offered` holds already. */
export function offersOfPlugins(manifests: readonly Manifest[], offered: readonly Contract[]): Contract[] {
  const own = new Set(offered.map(({ id }) => id));
  const latest = new Map<string, number>();
  for (const { services, contracts } of manifests) {
    const revisions = new Map(contracts?.map(({ id, revision }) => [id, revision]));
    for (const { id } of services?.provides ?? []) {
      const revision = revisions.get(id) ?? 0;
      if (!own.has(id) && revision > (latest.get(id) ?? 0)) {
        latest.set(id, revision);
      }
    }
  }
  return [...latest].map(([id, revision]) => ({ id, revision }));
}

/**
 * Asks the core whether the plugin can be given what it was built with, `offered` being everything the run has; answers why not, or
 * undefined. An optional service offered at an earlier revision is withheld from it and logged.
 */
export function refusedForItsContracts(host: Host, plugin: bigint, manifest: Manifest, offered: readonly Contract[], log: Logger): string | undefined {
  const support = alive(host.supports(manifest, { contracts: offered, complete: true }));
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
