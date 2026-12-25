import koffi from "koffi";
import type { LibraryContract, LibraryDeclaration, LibraryMadeAtRunTime, Standard } from "../standard/index.js";
import { refuseUnknownKeys } from "./expectations.js";

/** A library's declaration as a vector writes it. */
export interface GivenDeclaration {
  readonly importName: string;
  readonly version: string;
  readonly release?: string;
  readonly describedBy?: string;
  readonly services?: readonly GivenService[];
  readonly contracts?: readonly LibraryContract[];
  readonly madeAtRunTime?: readonly LibraryMadeAtRunTime[];
}

interface GivenService {
  readonly id: string;
  readonly revision: number;
  readonly kind?: string;
  readonly functions?: readonly { readonly name: string; readonly symbol: string; readonly kind: string }[];
}

function functionsOf(service: GivenService): LibraryDeclaration["services"][number]["functions"] {
  if (service.kind !== undefined && (service.kind !== "definition" || service.functions !== undefined)) {
    throw new Error(`The declaration's ${service.id} is of the kind ${service.kind}, which this driver does not know beside what it lists.`);
  }
  return (service.functions ?? []).map(({ name, symbol, kind }) => {
    if (kind !== "bytes") {
      throw new Error(`The declaration names the kind ${kind}, which this driver does not know.`);
    }
    return { name, symbol, context: 0 };
  });
}

/** The declaration as the suite builds it, no function given context facts. */
export function declarationOf(given: GivenDeclaration): LibraryDeclaration {
  const { importName, version, release, describedBy, services = [], contracts, madeAtRunTime } = given;
  refuseUnknownKeys(`${importName}'s declaration`, given, ["importName", "version", "release", "describedBy", "services", "contracts", "madeAtRunTime"]);
  return {
    importName,
    version,
    release: release ?? null,
    services: services.map((service) => {
      refuseUnknownKeys(`${importName}'s ${service.id}`, service, ["id", "revision", "kind", "functions"]);
      return { id: service.id, revision: service.revision, functions: functionsOf(service) };
    }),
    ...(contracts === undefined ? {} : { contracts }),
    ...(madeAtRunTime === undefined ? {} : { madeAtRunTime }),
    ...(describedBy === undefined ? {} : { describedBy }),
  };
}

/** What the function of one contract of a library's text answered, read on the suite's own. */
export interface AnsweredContract {
  readonly address: bigint;
  /** Its description, valid during the call it is handed to. */
  readonly description: object;
}

/**
 * Hands `use` each contract a function of the library answers, by id, read on a handle of the suite's own, opened while
 * the layer holds the binary, so it is the same mapping, and closed again before the next step.
 */
export function readAnsweredContracts(
  path: string,
  declaration: LibraryDeclaration,
  standard: Standard,
  use: (id: string, answered: AnsweredContract) => void,
): void {
  if (declaration.describedBy === undefined) {
    return;
  }
  const binary = koffi.load(path);
  const call = (symbol: string, result: string): unknown => (binary.func(symbol, result, []) as () => unknown)();
  try {
    const contracts = standard.readContracts(new TextEncoder().encode(call(declaration.describedBy, "const char *") as string)).value!;
    for (const { id, answeredBy, description } of contracts.all()) {
      if (answeredBy !== undefined) {
        const answered = call(answeredBy, "void *") as object | null;
        use(id, { address: answered === null ? 0n : koffi.address(answered), description });
      }
    }
    contracts.release();
  } finally {
    binary.unload();
  }
}

/** Where a refused load says its reader found the fault: the text between the backquotes after `at`; empty for none. */
export function refusedAt(error: unknown): string {
  return /^The reader refused .*? at `([^`]*)`/.exec((error as Error).message)?.[1] ?? "";
}
