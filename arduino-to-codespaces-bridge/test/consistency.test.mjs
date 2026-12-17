/**
 * Static consistency tripwires.
 *
 * Cheap source checks for mistakes that are easy to make when adding code
 * and that no runtime test would notice until a user hits them:
 *  - a setting read in code but not declared in package.json (users can't
 *    see or set it), or declared but never read (a setting that does
 *    nothing);
 *  - a new state-changing arduino-cli route that bypasses the CLI queue;
 *  - a new route that passes request data to arduino-cli without
 *    isSafeCliArg-style validation;
 *  - a POST fetch that sends a JSON body without a JSON Content-Type
 *    (express.json() then silently sees an empty body);
 *  - child processes started through a shell in the extension.
 */

import fs from "fs";
import path from "path";
import { ok, section, finish, ROOT } from "./lib/harness.mjs";

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const server = fs.readFileSync(path.join(ROOT, "src", "server", "index.ts"), "utf8");

/**
 * Recursively list files under `dir` with one of the given extensions.
 *
 * @param {string} dir Directory.
 * @param {string[]} exts Extensions such as ".ts".
 * @returns {string[]} File paths.
 */
function listFiles(dir, exts) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && e.name !== "node_modules") out.push(...listFiles(p, exts));
    else if (exts.some((x) => e.name.endsWith(x))) out.push(p);
  }
  return out;
}

const srcFiles = listFiles(path.join(ROOT, "src"), [".ts"]);
const clientFiles = listFiles(path.join(ROOT, "web-client", "src"), [".js"]);
const rel = (p) => path.relative(ROOT, p);

// ---------------------------------------------------------------------------
section("1. Settings: code <-> package.json");
// ---------------------------------------------------------------------------
{
  const declared = Object.keys(pkg.contributes?.configuration?.properties || {})
    .filter((k) => k.startsWith("arduinoBridge."))
    .map((k) => k.slice("arduinoBridge.".length));
  const used = new Set();
  for (const f of srcFiles) {
    const src = fs.readFileSync(f, "utf8");
    // Only count reads on the arduinoBridge configuration object: either
    // chained directly or through a variable it was assigned to.
    const ACCESS = String.raw`\s*\.(?:get|inspect|update)(?:<[^>]*>)?\(\s*["']([\w.]+)["']`;
    const vars = [...src.matchAll(/(?:const|let|var)\s+(\w+)\s*=\s*(?:vscode\.)?workspace\s*\.getConfiguration\(\s*["']arduinoBridge["']\s*\)/g)].map((m) => m[1]);
    const patterns = [
      new RegExp(String.raw`getConfiguration\(\s*["']arduinoBridge["']\s*\)` + ACCESS, "g"),
      ...vars.map((v) => new RegExp(String.raw`\b${v}` + ACCESS, "g")),
    ];
    for (const re of patterns) {
      for (const m of src.matchAll(re)) used.add(m[1]);
    }
  }
  // Settings the code legitimately does not read (document why).
  // e.g. { someSetting: "reason it is declared but not read" }
  const KNOWN_UNUSED = {};
  const undeclared = [...used].filter((k) => !declared.includes(k));
  ok("every arduinoBridge.* setting read in code is declared", undeclared.length === 0, undeclared.join(", "));
  const unused = declared.filter((k) => !used.has(k) && !(k in KNOWN_UNUSED));
  ok("every declared setting is read somewhere (or listed in KNOWN_UNUSED)", unused.length === 0, unused.join(", "));
  const stale = Object.keys(KNOWN_UNUSED).filter((k) => used.has(k) || !declared.includes(k));
  ok("KNOWN_UNUSED has no stale entries", stale.length === 0, stale.join(", "));
  for (const k of declared) {
    const def = pkg.contributes.configuration.properties[`arduinoBridge.${k}`];
    ok(`arduinoBridge.${k} has a type, default and description`,
      !!def.type && "default" in def && !!(def.description || def.markdownDescription));
  }
  ok("allowedHosts cannot be set by a workspace (scope machine)",
    pkg.contributes.configuration.properties["arduinoBridge.allowedHosts"]?.scope === "machine");
  ok("extension declares it does not run in untrusted workspaces",
    pkg.capabilities?.untrustedWorkspaces?.supported === false);
}

// ---------------------------------------------------------------------------
section("2. Server routes: CLI queue and input validation");
// ---------------------------------------------------------------------------
{
  // Split the source into route registrations: this.app.<verb>("<path>", ...)
  const routeRe = /this\.app\.(get|post|put|patch|delete)\(\s*\n?\s*"([^"]+)"/g;
  const starts = [...server.matchAll(routeRe)].map((m) => ({ verb: m[1], path: m[2], index: m.index }));
  // A route's body ends at the next registration or at the end of the
  // enclosing method (a closing brace at class-member indentation).
  const routes = starts.map((r, i) => {
    const nextRoute = starts[i + 1]?.index ?? server.length;
    const methodEnd = server.indexOf("\n  }\n", r.index);
    return {
      ...r,
      body: server.slice(r.index, Math.min(nextRoute, methodEnd === -1 ? server.length : methodEnd)),
    };
  });

  const exclusiveBlock = server.match(/this\.app\.post\(\s*\[([\s\S]*?)\],\s*exclusive/);
  const exclusive = new Set([...(exclusiveBlock?.[1] || "").matchAll(/"([^"]+)"/g)].map((m) => m[1]));
  ok("CLI queue middleware is registered", exclusive.size > 0);

  const MUTATING_CLI = /runCliCommand\(\s*\[\s*"(lib|core|config)"\s*,\s*"(install|uninstall|upgrade|update-index|add|remove)"|\[\s*"lib"\s*,\s*"install"|args\s*=\s*\[\s*"lib",\s*"install"/;
  const bypass = routes
    .filter((r) => MUTATING_CLI.test(r.body) || /compileSketch\(/.test(r.body))
    .filter((r) => !exclusive.has(r.path) && !/withCliLock\(/.test(r.body))
    .map((r) => `${r.verb.toUpperCase()} ${r.path}`);
  ok("every state-changing CLI route goes through the CLI queue", bypass.length === 0, bypass.join(", "));

  const doubleLock = routes
    .filter((r) => exclusive.has(r.path) && /withCliLock\(/.test(r.body))
    .map((r) => r.path);
  ok("no route takes the CLI lock twice (would deadlock)", doubleLock.length === 0, doubleLock.join(", "));

  const listedButMissing = [...exclusive].filter((p) => !routes.some((r) => r.path === p));
  ok("queue list only names routes that exist", listedButMissing.length === 0, listedButMissing.join(", "));

  // Any handler that reads request data AND runs arduino-cli must validate.
  const unvalidated = routes
    .filter((r) => /req\.(body|query|params)/.test(r.body) && /runCliCommand\(|compileSketch\(|generateIntelliSense\(|getBoardDetails\(/.test(r.body))
    .filter((r) => !/isSafeCliArg\(|isAllowedGitUrl\(|isPathInside\(|resolveToolSketch\(/.test(r.body))
    .map((r) => `${r.verb.toUpperCase()} ${r.path}`);
  ok("routes passing request data to arduino-cli validate it", unvalidated.length === 0, unvalidated.join(", "));

  const decodes = routes.filter((r) => /decodeURIComponent\(req\.params/.test(r.body)).map((r) => r.path);
  ok("route params are not double-decoded", decodes.length === 0, decodes.join(", "));

  ok("final JSON error handler is registered after the routes",
    server.lastIndexOf("this.app.use(") > server.lastIndexOf('this.app.get("*"'));
}

// ---------------------------------------------------------------------------
section("3. Process spawning");
// ---------------------------------------------------------------------------
{
  const shelly = srcFiles.flatMap((f) =>
    fs
      .readFileSync(f, "utf8")
      .split("\n")
      .map((line, i) => [line, i])
      .filter(([line]) => /\bexec(Sync)?\(|shell:\s*true|spawn\(\s*["'](ba)?sh["']/.test(line) && !/^\s*(\/\/|\*)/.test(line))
      .map(([, i]) => `${rel(f)}:${i + 1}`),
  );
  ok("extension never starts processes through a shell", shelly.length === 0, shelly.join(", "));
  ok("server binds to loopback", /\.listen\(\s*port,\s*"127\.0\.0\.1"\s*\)/.test(server));
}

// ---------------------------------------------------------------------------
section("4. JSON request bodies carry a JSON Content-Type");
// ---------------------------------------------------------------------------
{
  const missing = [];
  for (const f of [...srcFiles, ...clientFiles]) {
    const src = fs.readFileSync(f, "utf8");
    for (const m of src.matchAll(/\b(?:fetch|bridgeFetch)\(/g)) {
      // Extract the balanced call expression.
      let depth = 0;
      let end = m.index;
      for (let i = m.index; i < Math.min(src.length, m.index + 2000); i++) {
        if (src[i] === "(") depth++;
        else if (src[i] === ")" && --depth === 0) {
          end = i;
          break;
        }
      }
      const call = src.slice(m.index, end);
      if (/body:\s*JSON\.stringify/.test(call) && !/Content-Type|JSON_HEADERS/i.test(call)) {
        missing.push(`${rel(f)}:${src.slice(0, m.index).split("\n").length}`);
      }
    }
  }
  ok("every fetch with a JSON body sets Content-Type", missing.length === 0, missing.join(", "));
}

finish();
