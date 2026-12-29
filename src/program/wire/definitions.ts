import koffi from "koffi";
import { Status } from "../../core/index.js";
import type { DefinitionHearer, MadeDefinition } from "../../host/index.js";
import type { ClosureFunctions } from "../../standard/index.js";
import type { HeardDefinitions, WireAddonModule } from "./addon.js";

const relayPrototype = koffi.proto("void", ["void *"]);

/** The definitions this environment hears through one addon, each call finding its hearer by the holder it was made for. */
class DefinitionHearing {
  readonly #definitions: HeardDefinitions;
  readonly #hearers = new Map<number, DefinitionHearer>();
  #holders = 0;

  constructor(addon: WireAddonModule) {
    const relay = koffi.register((call: object) => this.#definitions.answer(call), koffi.pointer(relayPrototype));
    this.#definitions = addon.hearDefinitions(koffi.address(relay), (holder, operation, parameters) => {
      const hearer = this.#hearers.get(holder);
      return hearer === undefined ? Status.Refused : hearer(operation, parameters);
    });
  }

  make(closures: ClosureFunctions, description: object): MadeDefinition {
    const { definition, struct } = this.#definitions.make(closures.make, closures.release, description);
    let holder = 0;
    return {
      struct,
      hearBy: (hearer) => {
        this.#hearers.delete(holder);
        if (hearer !== undefined) {
          holder = this.#holders += 1;
          this.#hearers.set(holder, hearer);
          this.#definitions.hold(definition, holder);
        }
      },
      free: () => {
        this.#hearers.delete(holder);
        this.#definitions.free(definition);
      },
    };
  }
}

const hearings = new WeakMap<WireAddonModule, DefinitionHearing>();

/**
 * A definition of `description` that C may call from any thread.
 *
 * @implNote One hearing serves the environment to its end, so koffi keeps one callback for it whatever is handed in.
 */
export function makeHeardDefinition(addon: WireAddonModule, closures: ClosureFunctions, description: object): MadeDefinition {
  let hearing = hearings.get(addon);
  if (hearing === undefined) {
    hearing = new DefinitionHearing(addon);
    hearings.set(addon, hearing);
  }
  return hearing.make(closures, description);
}
