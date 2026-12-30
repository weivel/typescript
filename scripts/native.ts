import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { executableFileName, sharedLibraryFileName } from "../src/core/library-file.ts";

interface BuiltTarget {
  target: string;
  /** The file CMake writes for the target, under the build's `bin`. */
  fileName: string;
  destination: string;
}

interface NativeLibrary {
  /** The CMake project: a path under `siblings/`, or one of this repository's own where `own` is set. */
  sibling: string;
  own?: boolean;
  /** The build directory's name under `build/`, kept short since MSBuild's paths below it are long. */
  buildName: string;
  targets: BuiltTarget[];
  configureDefinitions: string[];
  /** Programs a project above it built, each handed to CMake as the definition it is named by. */
  builtTools?: Record<string, { buildName: string; fileName: string }>;
  /** Files the build wrote beside its binaries, each from its path in the build directory to a destination. */
  companions: { source: string; destination: string }[];
}

const repositoryRoot = resolve(import.meta.dirname, "..");
const siblingsDirectory = join(repositoryRoot, "siblings");
const buildDirectory = join(repositoryRoot, "build");
const nativeDirectory = join(repositoryRoot, "native");
const testLibraryDirectory = join(nativeDirectory, "test");
const stubHostDirectory = join(testLibraryDirectory, "stub-host");

const nativeLibraries: NativeLibrary[] = [
  {
    sibling: "core",
    buildName: "core",
    targets: [
      { target: "weivel_core_shared", fileName: sharedLibraryFileName("weivel_core"), destination: nativeDirectory },
    ],
    configureDefinitions: [],
    companions: [],
  },
  {
    sibling: "standard",
    buildName: "standard",
    targets: [
      { target: "weivel_standard_shared", fileName: sharedLibraryFileName("weivel_standard"), destination: nativeDirectory },
      {
        target: "weivel_standard_described",
        fileName: sharedLibraryFileName("weivel_standard_described"),
        destination: testLibraryDirectory,
      },
      {
        target: "weivel_standard_echo",
        fileName: sharedLibraryFileName("weivel_standard_echo"),
        destination: testLibraryDirectory,
      },
      {
        target: "weivel_standard_reels",
        fileName: sharedLibraryFileName("weivel_standard_reels"),
        destination: testLibraryDirectory,
      },
      { target: "layouts", fileName: executableFileName("layouts"), destination: testLibraryDirectory },
      {
        target: "weivel_standard_wire_probe",
        fileName: sharedLibraryFileName("weivel_standard_wire_probe"),
        destination: testLibraryDirectory,
      },
    ],
    configureDefinitions: [
      `-DWEIVEL_CORE_SOURCE_DIR=${join(siblingsDirectory, "core")}`,
      `-DLIBFFI_SOURCE_DIR=${join(siblingsDirectory, "libffi")}`,
    ],
    companions: [],
  },
  {
    sibling: join("conformance", "test", "stub-host"),
    buildName: "sh",
    targets: [{ target: "stub-host", fileName: sharedLibraryFileName("stub-host"), destination: stubHostDirectory }],
    configureDefinitions: [
      `-DWEIVEL_STANDARD_SOURCE_DIR=${join(siblingsDirectory, "standard")}`,
      `-DWEIVEL_CORE_SOURCE_DIR=${join(siblingsDirectory, "core")}`,
      `-DLIBFFI_SOURCE_DIR=${join(siblingsDirectory, "libffi")}`,
    ],
    companions: ["library.json", "library-serves-no-scope.json", "library-serves-the-scope.json", "library-declares-log.json", "library-declares-events.json", "library-declares-a-host-only-service.json", "library-declares-a-contract.json", "library-publishes-the-relay.json", "library-publishes-two-relays.json"].map((name) => ({ source: join("declarations", name), destination: join(stubHostDirectory, name) })),
  },
  {
    sibling: join("conformance", "benchmarks"),
    buildName: "kb",
    targets: [
      {
        target: "weivel-benchmark-cross-process",
        fileName: executableFileName("weivel-benchmark-cross-process"),
        destination: testLibraryDirectory,
      },
    ],
    configureDefinitions: [
      `-DWEIVEL_STANDARD_SOURCE_DIR=${join(siblingsDirectory, "standard")}`,
      `-DWEIVEL_CORE_SOURCE_DIR=${join(siblingsDirectory, "core")}`,
      `-DLIBFFI_SOURCE_DIR=${join(siblingsDirectory, "libffi")}`,
    ],
    companions: [],
  },
  {
    sibling: "addon",
    own: true,
    buildName: "addon",
    targets: [{ target: "weivel_addon", fileName: "weivel_addon.node", destination: nativeDirectory }],
    configureDefinitions: [
      `-DNODE_API_HEADERS_DIR=${join(repositoryRoot, "node_modules", "node-api-headers")}`,
      `-DWEIVEL_STANDARD_SOURCE_DIR=${join(siblingsDirectory, "standard")}`,
      `-DWEIVEL_CORE_SOURCE_DIR=${join(siblingsDirectory, "core")}`,
    ],
    companions: [],
  },
  {
    sibling: join("addon", "lasting"),
    own: true,
    buildName: "lasting",
    targets: [{ target: "lasting", fileName: sharedLibraryFileName("lasting"), destination: testLibraryDirectory }],
    configureDefinitions: [],
    companions: [],
  },
  {
    sibling: join("addon", "waits"),
    own: true,
    buildName: "waits",
    targets: [{ target: "weivel_waits", fileName: sharedLibraryFileName("weivel_waits"), destination: testLibraryDirectory }],
    configureDefinitions: [
      `-DWEIVEL_STANDARD_SOURCE_DIR=${join(siblingsDirectory, "standard")}`,
      `-DWEIVEL_CORE_SOURCE_DIR=${join(siblingsDirectory, "core")}`,
    ],
    builtTools: { WEIVEL_DESCRIBE: { buildName: "standard", fileName: executableFileName("weivel-describe") } },
    companions: [],
  },
];

function isMissingProgram(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function runCmake(cmakeArguments: string[]): void {
  try {
    execFileSync("cmake", cmakeArguments, { stdio: "inherit" });
  } catch (error) {
    if (isMissingProgram(error)) {
      throw new Error("cmake is not on the PATH. Building the core and the standard needs CMake 3.15 or later and a C compiler.");
    }
    throw error;
  }
}

function requireSibling(sibling: string): string {
  const siblingDirectory = join(siblingsDirectory, sibling);
  if (!existsSync(join(siblingDirectory, "CMakeLists.txt"))) {
    throw new Error(
      `siblings/${sibling} is missing. CI checks it out from repo.json; locally, link or clone ` +
        `the ${sibling} checkout there at the commit repo.json pins.`,
    );
  }
  return siblingDirectory;
}

function findBuiltFile(libraryBuildDirectory: string, fileName: string): string {
  const candidates = [join(libraryBuildDirectory, "bin", "Release", fileName), join(libraryBuildDirectory, "bin", fileName)];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined) {
    throw new Error(`${fileName} was not built; looked for ${candidates.join(" and ")}`);
  }
  return found;
}

function builtToolDefinitions(library: NativeLibrary): string[] {
  return Object.entries(library.builtTools ?? {}).map(([name, { buildName, fileName }]) => `-D${name}=${findBuiltFile(join(buildDirectory, buildName), fileName)}`);
}

function buildNativeLibrary(library: NativeLibrary): void {
  const libraryBuildDirectory = join(buildDirectory, library.buildName);
  const sourceDirectory = library.own === true ? join(repositoryRoot, library.sibling) : requireSibling(library.sibling);
  runCmake([
    "-S",
    sourceDirectory,
    "-B",
    libraryBuildDirectory,
    "-DCMAKE_BUILD_TYPE=Release",
    ...library.configureDefinitions,
    ...builtToolDefinitions(library),
  ]);
  const targetNames = library.targets.map((built) => built.target);
  runCmake(["--build", libraryBuildDirectory, "--config", "Release", "--target", ...targetNames, "--parallel"]);
  for (const built of library.targets) {
    copyFileSync(findBuiltFile(libraryBuildDirectory, built.fileName), join(built.destination, built.fileName));
  }
  for (const companion of library.companions) {
    copyFileSync(join(libraryBuildDirectory, companion.source), companion.destination);
  }
}

mkdirSync(stubHostDirectory, { recursive: true });
for (const library of nativeLibraries) {
  buildNativeLibrary(library);
}
