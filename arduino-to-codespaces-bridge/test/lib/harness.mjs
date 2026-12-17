/**
 * Shared helpers for the Node-based test suites.
 *
 * - ok()/section()/finish(): the same tiny reporting style as the other
 *   *.test.mjs files (no test framework dependency).
 * - bundleTs(): compile a TypeScript module from src/ with esbuild (already a
 *   devDependency), replacing the `vscode` module with a stub, so extension
 *   code can be exercised in plain Node without launching VS Code.
 * - makeVscodeStub(): writes that stub. Tests change settings at runtime via
 *   globalThis.__vscodeTest.config.
 */

import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { createRequire } from "module";

export const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

let passed = 0;
let failed = 0;

// Code under test must never leave a promise rejection unhandled (in the
// server that means a request that never gets a response). Record it as a
// failure instead of letting Node abort the whole suite with no summary.
process.on("unhandledRejection", (reason) => {
  ok(`no unhandled promise rejection (${reason?.message || reason})`, false);
});

/**
 * Record the outcome of a single assertion.
 *
 * @param {string} name Human-readable description of the assertion.
 * @param {boolean} condition Whether the assertion passed.
 * @param {string} [detail] Extra context shown when the assertion fails.
 */
export function ok(name, condition, detail = "") {
  if (condition) {
    passed++;
    console.log(`  \u2713 ${name}`);
  } else {
    failed++;
    console.error(`  \u2717 ${name}${detail ? ` \u2014 ${detail}` : ""}`);
  }
}

/**
 * Print a section heading.
 *
 * @param {string} title The section title.
 */
export function section(title) {
  console.log(`\n${title}`);
}

/**
 * Print the summary and exit with a failing code if anything failed.
 */
export function finish() {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

/**
 * Create a fresh temporary directory for one test run.
 *
 * @param {string} prefix Directory name prefix.
 * @returns {string} Absolute path (symlinks resolved, so path comparisons
 *   against realpath()'d values in the server behave).
 */
export function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/**
 * Write a CommonJS stub of the `vscode` API surface the extension uses.
 *
 * @param {string} dir Directory to write the stub into.
 * @returns {string} Path of the stub file.
 */
export function makeVscodeStub(dir) {
  const file = path.join(dir, "vscode-stub.cjs");
  fs.writeFileSync(
    file,
    `
const state = (globalThis.__vscodeTest = globalThis.__vscodeTest || {
  config: {},
  workspaceFolders: [],
  messages: [],
});
const noopDisposable = { dispose() {} };
module.exports = {
  workspace: {
    get workspaceFolders() { return state.workspaceFolders; },
    getConfiguration: () => ({
      get: (key, def) => (key in state.config ? state.config[key] : def),
      update: async () => {},
      inspect: () => undefined,
    }),
    findFiles: async () => [],
    createFileSystemWatcher: () => ({
      onDidCreate: () => noopDisposable,
      onDidChange: () => noopDisposable,
      onDidDelete: () => noopDisposable,
      dispose() {},
    }),
  },
  window: {
    showInformationMessage: (m) => state.messages.push(["info", m]),
    showWarningMessage: (m) => state.messages.push(["warn", m]),
    showErrorMessage: (m) => state.messages.push(["error", m]),
    withProgress: async (_opts, task) =>
      task({ report() {} }, { isCancellationRequested: false }),
  },
  ProgressLocation: { Notification: 15 },
  RelativePattern: class { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
  ConfigurationTarget: { Global: 1, Workspace: 2 },
};
`,
  );
  return file;
}

/**
 * Bundle a TypeScript entry point into a CommonJS file that can be
 * require()d from Node, with `vscode` replaced by the stub.
 *
 * @param {string} entry Path of the .ts entry, relative to the package root.
 * @param {string} outDir Directory to write the bundle into.
 * @returns {Promise<any>} The bundled module's exports.
 */
export async function bundleTs(entry, outDir) {
  const esbuild = await import("esbuild");
  const stub = makeVscodeStub(outDir);
  const outfile = path.join(
    outDir,
    `${path.basename(entry, ".ts")}.bundle.cjs`,
  );
  await esbuild.build({
    entryPoints: [path.join(ROOT, entry)],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node18",
    outfile,
    alias: { vscode: stub },
    logLevel: "error",
  });
  return createRequire(import.meta.url)(outfile);
}

/**
 * Find a TCP port that is currently free on 127.0.0.1.
 *
 * @returns {Promise<number>} The port number.
 */
export async function getFreePort() {
  const net = await import("net");
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Resolve after `ms` milliseconds.
 *
 * @param {number} ms Delay.
 * @returns {Promise<void>}
 */
export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
