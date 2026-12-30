import { configDefaults, defineConfig } from "vitest/config";

/** Timed by their own process alone, each after every other file has ended: a file beside one slows what it times. */
const timedFiles = ["test/benchmarks/benchmarks.test.ts", "test/benchmarks/engine.test.ts"];

export default defineConfig({
  test: {
    setupFiles: ["test/without-views.ts"],
    projects: [
      { extends: true, test: { name: "tests", include: ["src/**/*.test.ts", "test/**/*.test.ts"], exclude: [...configDefaults.exclude, ...timedFiles] } },
      ...timedFiles.map((file, index) => ({ extends: true as const, test: { name: `timed-${index + 1}`, include: [file], sequence: { groupOrder: index + 1 } } })),
    ],
  },
});
