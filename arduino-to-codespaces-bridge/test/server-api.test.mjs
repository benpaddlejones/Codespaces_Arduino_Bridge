/**
 * Bridge server integration tests.
 *
 * Boots the REAL BridgeServer (src/server/index.ts, bundled with esbuild and
 * a stubbed `vscode` module) against a temporary workspace and a fake
 * arduino-cli (test/fixtures/fake-arduino-cli.cjs) that records every call.
 * Requests go over real HTTP, so middleware order, header handling, JSON
 * parsing, child-process spawning and timeouts are all exercised.
 *
 * What this is meant to catch:
 *  - security regressions: Host/DNS-rebinding, cross-site POSTs, CSP and
 *    framing headers, path traversal and symlink escapes, argument injection
 *    into arduino-cli, unsafe Git/ZIP/board URLs;
 *  - robustness: wrong JSON types, malformed/oversized bodies, hung or
 *    failing CLI processes, aborted requests;
 *  - behaviour: compile success/failure diagnostics, browser vs extension
 *    path exposure, serialised CLI operations, dependency clean-up opt-in,
 *    learned devices, port fallback, stop/restart lifecycle;
 *  - real CLI JSON shapes (arduino-cli 1.x nests `config dump` output).
 *
 * Needs no network and no real arduino-cli. Takes roughly 20 seconds (one
 * test waits for the SIGTERM -> SIGKILL escalation on a hung CLI).
 */

import fs from "fs";
import http from "http";
import net from "net";
import path from "path";
import {
  ok,
  section,
  finish,
  bundleTs,
  makeTempDir,
  getFreePort,
  sleep,
  ROOT,
} from "./lib/harness.mjs";

if (process.platform === "win32") {
  console.log("server-api tests use a POSIX shebang fake CLI; skipped on Windows");
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Fixture layout
// ---------------------------------------------------------------------------

const TMP = makeTempDir("bridge-api-");
const WS = path.join(TMP, "ws");
const EXT = path.join(TMP, "ext");
const OUTSIDE = path.join(TMP, "outside");
const ARD_USER = path.join(TMP, "arduino-user");
const ARD_DATA = path.join(TMP, "arduino-data");
const CLI_LOG = path.join(TMP, "cli.log");
const CLI_STATE = path.join(TMP, "cli-state.json");

/**
 * Create a sketch folder <dir>/<name>/<name>.ino.
 *
 * @param {string} dir Parent directory.
 * @param {string} name Sketch name.
 * @param {string} [body] Sketch source.
 * @returns {string} Sketch folder path.
 */
function makeSketch(dir, name, body = "void setup(){}\nvoid loop(){}\n") {
  const sketchDir = path.join(dir, name);
  fs.mkdirSync(sketchDir, { recursive: true });
  fs.writeFileSync(path.join(sketchDir, `${name}.ino`), body);
  return sketchDir;
}

makeSketch(WS, "demo");
makeSketch(WS, "missing_header", "#include <Foo.h> // MISSING_HEADER\n");
makeSketch(WS, "syntax_error", "void setup(){}\nvoid loop(){ int x = 1 }\n// SYNTAX_ERROR\n");
makeSketch(WS, "Slow_SLOW");
const outsideSketch = makeSketch(OUTSIDE, "secret");
const exampleSketch = makeSketch(
  path.join(ARD_USER, "libraries", "Lib", "examples"),
  "Example",
);
makeSketch(path.join(EXT, "dist", "tools"), "I2C_Scanner");
fs.mkdirSync(path.join(ARD_DATA), { recursive: true });
// A symlink inside the workspace that points at a sketch outside it.
fs.mkdirSync(path.join(WS, "links"), { recursive: true });
fs.symlinkSync(outsideSketch, path.join(WS, "links", "secret"));
// ZIP fixtures (content is irrelevant to the fake CLI).
fs.writeFileSync(path.join(WS, "lib.zip"), "PK");
fs.writeFileSync(path.join(OUTSIDE, "evil.zip"), "PK");
fs.symlinkSync(path.join(OUTSIDE, "evil.zip"), path.join(WS, "link.zip"));
fs.writeFileSync(path.join(WS, "notazip.txt"), "x");
// Web client stub.
fs.mkdirSync(path.join(EXT, "dist", "web"), { recursive: true });
fs.writeFileSync(
  path.join(EXT, "dist", "web", "index.html"),
  "<!doctype html><title>bridge</title>",
);
// Fake CLI.
fs.mkdirSync(path.join(EXT, "bin"), { recursive: true });
const cliBin = path.join(EXT, "bin", "arduino-cli");
fs.copyFileSync(path.join(ROOT, "test", "fixtures", "fake-arduino-cli.cjs"), cliBin);
fs.chmodSync(cliBin, 0o755);

Object.assign(process.env, {
  FAKE_CLI_LOG: CLI_LOG,
  FAKE_CLI_STATE: CLI_STATE,
  FAKE_CLI_MODE: "normal",
  FAKE_CLI_DELAY: "0",
  FAKE_ARDUINO_USER: ARD_USER,
  FAKE_ARDUINO_DATA: ARD_DATA,
});
delete process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN;

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

const { BridgeServer } = await bundleTs("src/server/index.ts", TMP);
const vs = globalThis.__vscodeTest;
vs.workspaceFolders = [{ uri: { fsPath: WS } }];
vs.config = { serverPort: await getFreePort() };

const serverLog = [];
const outputChannel = { appendLine: (l) => serverLog.push(l) };
const context = {
  extensionPath: EXT,
  extension: { packageJSON: { version: "9.9.9-test" } },
};

let server = new BridgeServer(context, outputChannel);
await server.start();
let PORT = server.getPort();

/**
 * Send an HTTP request with full control over headers (fetch() refuses to
 * set Host and Sec-Fetch-*).
 *
 * @param {string} method HTTP method.
 * @param {string} urlPath Path and query.
 * @param {object} [opts] { body, headers, browser (default true: sends
 *   Sec-Fetch-Site: same-origin like the real web client), raw (send body
 *   as-is), timeoutMs }.
 * @returns {Promise<{status:number, headers:object, text:string, json:any}>}
 */
function request(method, urlPath, opts = {}) {
  const { body, browser = true, raw = false, timeoutMs = 20_000 } = opts;
  const headers = {
    host: `127.0.0.1:${PORT}`,
    ...(browser ? { "sec-fetch-site": "same-origin" } : {}),
    ...(body !== undefined ? { "content-type": "application/json" } : {}),
    ...(opts.headers || {}),
  };
  const payload =
    body === undefined ? undefined : raw ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: PORT, method, path: urlPath, headers },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => {
          let json;
          try {
            json = JSON.parse(text);
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`request hung > ${timeoutMs}ms`));
    });
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

const get = (p, o) => request("GET", p, o);
const post = (p, body, o = {}) => request("POST", p, { ...o, body });

/** @returns {Array<{ev:string,args:string[],pid:number,t:number}>} */
function cliCalls() {
  if (!fs.existsSync(CLI_LOG)) return [];
  return fs
    .readFileSync(CLI_LOG, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

/** Clear the CLI call log. */
function resetCliLog() {
  fs.writeFileSync(CLI_LOG, "");
}

/**
 * Did the CLI receive a call whose positional args start with `prefix`?
 *
 * @param {string[]} prefix Leading arguments to match exactly.
 * @returns {boolean}
 */
function cliSaw(prefix) {
  return cliCalls().some(
    (c) => c.ev === "start" && prefix.every((p, i) => c.args[i] === p),
  );
}

try {
  // -------------------------------------------------------------------------
  section("1. Boot, health and routing");
  // -------------------------------------------------------------------------
  {
    const r = await get("/api/health");
    ok("GET /api/health -> 200", r.status === 200, `got ${r.status}`);
    ok("health reports the package version", r.json?.data?.version === "9.9.9-test");
    ok("server listens on loopback only", server.server.address().address === "127.0.0.1");

    const nf = await get("/api/does-not-exist");
    ok("unknown /api route -> JSON 404", nf.status === 404 && nf.json?.success === false);

    const spa = await get("/some/client/route");
    ok("non-API route falls back to index.html", spa.status === 200 && spa.text.includes("<title>bridge"));
    ok(
      "index.html is never cached",
      /no-store/.test(spa.headers["cache-control"] || ""),
    );

    const cli = await get("/api/cli/health");
    ok("CLI health uses the bundled bin/arduino-cli", cli.json?.available === true && cli.json?.version === "1.4.0", JSON.stringify(cli.json));
  }

  // -------------------------------------------------------------------------
  section("2. Security headers");
  // -------------------------------------------------------------------------
  for (const p of ["/", "/api/health"]) {
    const r = await get(p);
    const csp = r.headers["content-security-policy"] || "";
    const scriptSrc = (csp.match(/script-src([^;]*)/) || [])[1] || "";
    ok(`${p}: CSP restricts scripts to 'self'`, /'self'/.test(scriptSrc) && !/unsafe-inline|unsafe-eval|\*/.test(scriptSrc), csp);
    ok(`${p}: CSP has default-src, object-src 'none', frame-ancestors 'none'`,
      /default-src 'self'/.test(csp) && /object-src 'none'/.test(csp) && /frame-ancestors 'none'/.test(csp));
    ok(`${p}: X-Frame-Options DENY`, r.headers["x-frame-options"] === "DENY");
    ok(`${p}: nosniff`, r.headers["x-content-type-options"] === "nosniff");
    ok(`${p}: no permissive CORS header`, r.headers["access-control-allow-origin"] === undefined);
  }

  // -------------------------------------------------------------------------
  section("3. Host header allowlist (DNS rebinding)");
  // -------------------------------------------------------------------------
  {
    const cases = [
      ["127.0.0.1:" + PORT, 200],
      ["localhost:3000", 200],
      ["localhost", 200],
      ["[::1]:3000", 200],
      ["bridge.localhost", 200],
      ["name-3000.app.github.dev", 200],
      ["NAME-3000.APP.GITHUB.DEV", 200],
      ["evil.example", 403],
      ["evil.example:" + PORT, 403],
      ["app.github.dev.evil.com", 403],
      ["evilapp.github.dev", 403],
      ["127.0.0.1.nip.io", 403],
      ["localhost.evil.com", 403],
    ];
    for (const [host, expected] of cases) {
      const r = await get("/api/health", { headers: { host } });
      ok(`Host ${host} -> ${expected}`, r.status === expected, `got ${r.status}`);
    }

    process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN = "custom.example.dev";
    const env = await get("/api/health", { headers: { host: "x-3000.custom.example.dev" } });
    ok("GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN is honoured", env.status === 200, `got ${env.status}`);
    delete process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN;

    vs.config.allowedHosts = ["bridge.lan", 42, null];
    const extra = await get("/api/health", { headers: { host: "bridge.lan:8080" } });
    ok("arduinoBridge.allowedHosts adds a host", extra.status === 200, `got ${extra.status}`);
    const notExtra = await get("/api/health", { headers: { host: "other.lan" } });
    ok("non-string allowedHosts entries are ignored safely", notExtra.status === 403);
    vs.config.allowedHosts = "not-an-array";
    const bad = await get("/api/health", { headers: { host: "bridge.lan" } });
    ok("malformed allowedHosts setting does not crash or allow", bad.status === 403);
    delete vs.config.allowedHosts;
  }

  // -------------------------------------------------------------------------
  section("4. Fetch Metadata CSRF guard");
  // -------------------------------------------------------------------------
  {
    const body = { vid: 0x2341, pid: 0x0043, fqbn: "arduino:avr:uno" };
    const cases = [
      ["cross-site", 403],
      ["same-site", 403],
      ["same-origin", 200],
      ["none", 200],
      [undefined, 200],
    ];
    for (const [site, expected] of cases) {
      const r = await post("/api/devices/learned", body, {
        browser: false,
        headers: site ? { "sec-fetch-site": site } : {},
      });
      ok(`POST with Sec-Fetch-Site=${site ?? "(absent)"} -> ${expected}`, r.status === expected, `got ${r.status}`);
    }
    resetCliLog();
    const blocked = await post("/api/cli/libraries/install", { name: "Servo" }, {
      browser: false,
      headers: { "sec-fetch-site": "cross-site" },
    });
    ok("blocked cross-site install never reaches arduino-cli", blocked.status === 403 && !cliSaw(["lib", "install"]));
    const restart = await request("POST", "/api/restart", { browser: false, headers: { "sec-fetch-site": "cross-site" } });
    ok("cross-site /api/restart is blocked", restart.status === 403);
    const read = await get("/api/sketches", { browser: false, headers: { "sec-fetch-site": "cross-site" } });
    ok("cross-site GET still answered (no CORS header, so unreadable)", read.status === 200 && !read.headers["access-control-allow-origin"]);
  }

  // -------------------------------------------------------------------------
  section("5. Malformed and oversized bodies");
  // -------------------------------------------------------------------------
  {
    const bad = await request("POST", "/api/compile", { body: "{not json", raw: true });
    ok("malformed JSON -> 400 (not 500)", bad.status === 400, `got ${bad.status}`);
    ok("malformed JSON error is JSON the client can parse", bad.json?.success === false, bad.text.slice(0, 80));
    ok("error response leaks no stack trace or file paths", !/\bat \S+ \(|node_modules|\.cjs|\.ts:/.test(bad.text), bad.text.slice(0, 200));
    const big = await request("POST", "/api/compile", {
      body: JSON.stringify({ sketchPath: "x".repeat(3 * 1024 * 1024) }),
      raw: true,
    });
    ok("body over 2 MB -> 413", big.status === 413, `got ${big.status}`);
    ok("413 response is JSON without a stack trace", big.json?.success === false && !/\bat \S+ \(/.test(big.text));
    const empty = await request("POST", "/api/compile", {});
    ok("missing body -> 400", empty.status === 400, `got ${empty.status}`);
    const alive = await get("/api/health");
    ok("server still healthy after bad bodies", alive.status === 200);
  }

  // -------------------------------------------------------------------------
  section("6. Input fuzzing: every user-controlled field");
  // -------------------------------------------------------------------------
  {
    resetCliLog();
    const MARK = "ZZINJ";
    const garbage = [
      ["number", 123],
      ["object", { [MARK]: 1 }],
      ["array", [MARK]],
      ["null", null],
      ["boolean", true],
      ["flag", `--${MARK}=1`],
      ["short flag", `-${MARK}`],
      ["NUL byte", `${MARK}\u0000x`],
      ["newline", `${MARK}\nx`],
      ["oversized", MARK.repeat(60)],
    ];
    const postRoutes = [
      ["/api/cli/libraries/install", { name: "Servo" }, ["name", "version"]],
      ["/api/cli/libraries/upgrade", { name: "Servo" }, ["name"]],
      ["/api/cli/libraries/uninstall", { name: "Servo" }, ["name"]],
      ["/api/cli/libraries/install-git", { url: "https://github.com/a/b.git" }, ["url"]],
      ["/api/cli/libraries/install-zip", { path: "lib.zip" }, ["path"]],
      ["/api/cli/cores/install", { platformId: "arduino:avr" }, ["platformId", "version"]],
      ["/api/cli/cores/upgrade", { platformId: "arduino:avr" }, ["platformId"]],
      ["/api/cli/cores/uninstall", { platformId: "arduino:avr" }, ["platformId"]],
      ["/api/cli/cores/urls/add", { url: "https://example.com/i.json" }, ["url"]],
      ["/api/cli/cores/urls/remove", { url: "https://example.com/i.json" }, ["url"]],
      ["/api/compile", { sketchPath: "demo", fqbn: "arduino:avr:uno" }, ["sketchPath", "fqbn"]],
      ["/api/intellisense", { fqbn: "arduino:avr:uno" }, ["fqbn"]],
      ["/api/devices/learned", { vid: 0x2341, pid: 0x43, fqbn: "arduino:avr:uno" }, ["vid", "pid", "fqbn"]],
    ];
    const problems = [];
    for (const [route, base, fields] of postRoutes) {
      for (const field of fields) {
        for (const [label, value] of garbage) {
          // 123 is a perfectly valid USB vendor/product id.
          if ((field === "vid" || field === "pid") && label === "number") continue;
          // An optional version of null means "latest" (sent by the sync).
          if (field === "version" && label === "null") continue;
          const r = await post(route, { ...base, [field]: value });
          const accepted = r.status < 400 && r.json?.success !== false;
          if (r.status >= 500 || accepted) {
            problems.push(`${route} ${field}=${label} -> ${r.status} ${r.text.slice(0, 80)}`);
          }
        }
      }
    }
    const getRoutes = [
      (v) => `/api/cli/libraries/search?q=${encodeURIComponent(v)}`,
      (v) => `/api/cli/cores/search?q=${encodeURIComponent(v)}`,
      (v) => `/api/cli/libraries/${encodeURIComponent(v)}/examples`,
      (v) => `/api/board-details/${encodeURIComponent(v)}`,
      (v) => `/api/hex/${encodeURIComponent(v)}`,
    ];
    for (const route of getRoutes) {
      for (const [label, value] of garbage.filter(([, v]) => typeof v === "string")) {
        const r = await get(route(value));
        if (r.status !== 400 && r.status !== 404) {
          problems.push(`GET ${route(label)} -> ${r.status}`);
        }
      }
    }
    // Array-valued query strings (?q=a&q=b) must not crash the handler.
    const arr = await get("/api/cli/libraries/search?q=a&q=b");
    if (arr.status >= 500) problems.push(`search with repeated q -> ${arr.status}`);

    ok("no garbage input is accepted or causes a 5xx", problems.length === 0, "\n      " + problems.join("\n      "));
    const leaked = cliCalls().filter((c) => c.args.some((a) => a.includes(MARK)));
    ok("no garbage value ever reached arduino-cli", leaked.length === 0, JSON.stringify(leaked.slice(0, 3)));
  }

  // -------------------------------------------------------------------------
  section("7. Valid inputs are not over-rejected (exact CLI argv)");
  // -------------------------------------------------------------------------
  {
    resetCliLog();
    const good = [
      ["library name with spaces + version", "/api/cli/libraries/install", { name: "Adafruit NeoPixel", version: "1.12.0" }, ["lib", "install", "Adafruit NeoPixel@1.12.0"]],
      ["install without deps", "/api/cli/libraries/install", { name: "Servo", installDeps: false }, ["lib", "install", "Servo", "--no-deps"]],
      ["third-party core with version", "/api/cli/cores/install", { platformId: "esp32:esp32", version: "3.0.7" }, ["core", "install", "esp32:esp32@3.0.7"]],
      ["git https URL", "/api/cli/libraries/install-git", { url: "https://github.com/arduino-libraries/Servo.git" }, ["lib", "install", "--git-url", "https://github.com/arduino-libraries/Servo.git"]],
      ["git scp-style URL", "/api/cli/libraries/install-git", { url: "git@github.com:arduino-libraries/Servo.git" }, ["lib", "install", "--git-url", "git@github.com:arduino-libraries/Servo.git"]],
      ["git ssh:// URL", "/api/cli/libraries/install-git", { url: "ssh://git@github.com/a/b.git" }, ["lib", "install", "--git-url", "ssh://git@github.com/a/b.git"]],
      ["relative zip in workspace", "/api/cli/libraries/install-zip", { path: "lib.zip" }, ["lib", "install", "--zip-path", path.join(WS, "lib.zip")]],
      ["absolute zip in workspace", "/api/cli/libraries/install-zip", { path: path.join(WS, "lib.zip") }, ["lib", "install", "--zip-path", path.join(WS, "lib.zip")]],
      ["board URL with query string", "/api/cli/cores/urls/add", { url: "https://example.com/package_x_index.json?v=2" }, ["config", "add", "board_manager.additional_urls", "https://example.com/package_x_index.json?v=2"]],
      ["plain http board URL", "/api/cli/cores/urls/add", { url: "http://arduino.esp8266.com/stable/package_esp8266com_index.json" }, ["config", "add", "board_manager.additional_urls", "http://arduino.esp8266.com/stable/package_esp8266com_index.json"]],
    ];
    for (const [label, route, body, argv] of good) {
      const r = await post(route, body);
      ok(`${label} -> 200 and argv ${JSON.stringify(argv)}`, r.status === 200 && cliSaw(argv), `status ${r.status} ${r.text.slice(0, 120)}`);
    }
    const s1 = await get(`/api/cli/libraries/search?q=${encodeURIComponent("Adafruit GFX")}`);
    ok("library search with spaces", s1.status === 200 && cliSaw(["lib", "search", "Adafruit GFX"]));
    const ex = await get(`/api/cli/libraries/${encodeURIComponent("Adafruit GFX Library")}/examples`);
    ok("library examples for a name with spaces", ex.status === 200 && ex.json?.examples?.[0]?.name === "Blink", ex.text.slice(0, 120));
    const bd = await get(`/api/board-details/${encodeURIComponent("esp32:esp32:esp32:PSRAM=enabled")}`);
    ok("board-details with FQBN options", bd.status === 200 && cliSaw(["board", "details", "-b", "esp32:esp32:esp32:PSRAM=enabled"]));
    const pct = await get(`/api/board-details/${encodeURIComponent("100%")}`);
    ok("board-details with a literal % does not throw", pct.status === 200, `got ${pct.status}`);
  }

  // -------------------------------------------------------------------------
  section("8. Unsafe URLs and paths are refused");
  // -------------------------------------------------------------------------
  {
    resetCliLog();
    const gitBad = ["file:///etc", "http://github.com/a/b.git", "ext::sh -c touch% /tmp/pwned", "git://github.com/a/b.git", "javascript:alert(1)", "https://", "git@github.com:a/b.git; rm -rf ~"];
    for (const url of gitBad) {
      const r = await post("/api/cli/libraries/install-git", { url });
      ok(`install-git refuses ${JSON.stringify(url)}`, r.status === 400, `got ${r.status}`);
    }
    const boardBad = ["file:///etc/passwd", "javascript:alert(1)", "ftp://example.com/i.json", "data:text/plain,x"];
    for (const url of boardBad) {
      const r = await post("/api/cli/cores/urls/add", { url });
      ok(`board URL refuses ${url}`, r.status === 400, `got ${r.status}`);
    }
    const zipBad = [
      ["outside the workspace", path.join(OUTSIDE, "evil.zip")],
      ["../ escape", "../outside/evil.zip"],
      ["symlink pointing outside", "link.zip"],
      ["not a .zip", "notazip.txt"],
      ["missing file", "nope.zip"],
      ["directory named .zip", "."],
    ];
    for (const [label, p] of zipBad) {
      const r = await post("/api/cli/libraries/install-zip", { path: p });
      ok(`install-zip refuses ${label}`, r.status === 400, `got ${r.status}`);
    }
    ok("none of the refused URLs/paths reached arduino-cli", !cliSaw(["lib", "install"]) && !cliSaw(["config", "add"]));

    const hexBad = ["..", "...", "a%2F..%2F..", "%2e%2e", ".%2e", "demo%00"];
    for (const h of hexBad) {
      const r = await get(`/api/hex/${h}`);
      ok(`/api/hex/${h} is refused`, r.status === 400 || r.status === 404, `got ${r.status}`);
    }
  }

  // -------------------------------------------------------------------------
  section("9. Compile: path containment");
  // -------------------------------------------------------------------------
  {
    const reject = [
      ["absolute path outside", outsideSketch],
      ["../ escape", "../outside/secret"],
      ["symlink inside the workspace to outside", "links/secret"],
      ["filesystem root", "/"],
      ["unknown tool id", "__TOOL__:../../../etc"],
      ["tool id prototype key", "__TOOL__:constructor"],
    ];
    for (const [label, sketchPath] of reject) {
      resetCliLog();
      const r = await post("/api/compile", { sketchPath, fqbn: "arduino:avr:uno" });
      ok(`browser compile refuses ${label}`, r.status === 400 && !cliSaw(["compile"]), `got ${r.status} ${r.text.slice(0, 100)}`);
    }
    const allow = [
      ["workspace-relative", "demo"],
      ["workspace absolute", path.join(WS, "demo")],
      ["library example in Arduino user dir", exampleSketch],
      ["bundled tool sketch", "__TOOL__:i2c-scanner"],
    ];
    for (const [label, sketchPath] of allow) {
      const r = await post("/api/compile", { sketchPath, fqbn: "arduino:avr:uno" });
      ok(`browser compile allows ${label}`, r.status === 200 && r.json?.success === true, `got ${r.status} ${r.text.slice(0, 160)}`);
    }
    const ext = await post("/api/compile", { sketchPath: outsideSketch, fqbn: "arduino:avr:uno" }, { browser: false });
    ok("extension command (no Fetch Metadata) may compile an open sketch anywhere", ext.status === 200 && ext.json?.success === true, ext.text.slice(0, 160));
  }

  // -------------------------------------------------------------------------
  section("10. Compile: results and diagnostics");
  // -------------------------------------------------------------------------
  {
    const r = await post("/api/compile", { path: "demo", fqbn: "arduino:avr:uno" });
    ok("success response has an artifact URL", r.json?.success === true && r.json?.artifact?.url === "/api/hex/demo", r.text.slice(0, 200));
    ok("artifact size is reported", r.json?.artifact?.size > 0);
    ok("browser response contains no absolute temp paths", !r.text.includes(TMP), r.text.match(new RegExp(`${TMP}[^"]*`))?.[0]);
    ok("browser sketchPath is workspace-relative", r.json?.sketchPath === "demo", r.json?.sketchPath);
    const hex = await get(r.json.artifact.url);
    ok("artifact URL serves the built hex", hex.status === 200 && hex.text.startsWith(":00000001FF"));

    const e = await post("/api/compile", { sketchPath: path.join(WS, "demo"), fqbn: "arduino:avr:uno" }, { browser: false });
    ok("extension response keeps the absolute hexPath", e.json?.hexPath === path.join(WS, "build", "sketches", "demo", "demo.ino.hex"), e.json?.hexPath);

    const mh = await post("/api/compile", { sketchPath: "missing_header", fqbn: "arduino:avr:uno" });
    ok("missing header: success=false", mh.status === 200 && mh.json?.success === false);
    ok("missing header: missingIncludes names Foo.h", mh.json?.missingIncludes?.[0]?.header === "Foo.h", JSON.stringify(mh.json?.missingIncludes));
    ok("missing header: Library Manager suggestion offered", mh.json?.missingIncludes?.[0]?.suggestions?.[0]?.name === "FooLib");
    ok("missing header: diagnosis present", !!mh.json?.diagnosis);

    const se = await post("/api/compile", { sketchPath: "syntax_error", fqbn: "arduino:avr:uno" });
    ok("syntax error: diagnostics list is non-empty", Array.isArray(se.json?.diagnostics) && se.json.diagnostics.length > 0, JSON.stringify(se.json?.diagnostics));
    ok("syntax error: log carries the compiler message", (se.json?.log || "").includes("expected ';'"));

    const nf = await post("/api/compile", { sketchPath: "no_such_sketch", fqbn: "arduino:avr:uno" });
    ok("missing sketch -> success=false, no CLI crash", nf.status === 200 && nf.json?.success === false);
  }

  // -------------------------------------------------------------------------
  section("11. Board URLs round-trip (arduino-cli 1.x config layout)");
  // -------------------------------------------------------------------------
  {
    fs.writeFileSync(CLI_STATE, JSON.stringify({ urls: [] }));
    const url = "https://espressif.github.io/arduino-esp32/package_esp32_index.json";
    const add = await post("/api/cli/cores/urls/add", { url });
    ok("adding a URL returns it in the list", add.json?.urls?.includes(url), JSON.stringify(add.json));
    const list = await get("/api/cli/cores/urls");
    ok("GET /api/cli/cores/urls lists it", list.json?.urls?.includes(url), JSON.stringify(list.json));
    const rm = await post("/api/cli/cores/urls/remove", { url });
    ok("removing it empties the list", Array.isArray(rm.json?.urls) && rm.json.urls.length === 0, JSON.stringify(rm.json));
  }

  // -------------------------------------------------------------------------
  section("12. Library uninstall: dependency clean-up is opt-in");
  // -------------------------------------------------------------------------
  {
    resetCliLog();
    const r1 = await post("/api/cli/libraries/uninstall", { name: "Fancy" });
    ok("default uninstall succeeds", r1.status === 200 && r1.json?.success === true);
    ok("default uninstall leaves dependencies alone", !cliSaw(["lib", "uninstall", "DepLib"]) && (r1.json?.removedDependencies || []).length === 0);
    resetCliLog();
    const r2 = await post("/api/cli/libraries/uninstall", { name: "Fancy", removeUnusedDeps: true });
    ok("opt-in uninstall removes the unused dependency", cliSaw(["lib", "uninstall", "DepLib"]) && r2.json?.removedDependencies?.includes("DepLib"), JSON.stringify(r2.json));
    ok("opt-in uninstall never removes the library's own entry twice", cliCalls().filter((c) => c.ev === "start" && c.args[1] === "uninstall" && c.args[2] === "Fancy").length === 1);
  }

  // -------------------------------------------------------------------------
  section("13. Serialised CLI operations");
  // -------------------------------------------------------------------------
  {
    resetCliLog();
    process.env.FAKE_CLI_DELAY = "250";
    const t0 = Date.now();
    const results = await Promise.all([
      post("/api/cli/libraries/install", { name: "A" }),
      post("/api/cli/cores/install", { platformId: "arduino:avr" }),
      post("/api/compile", { sketchPath: "demo", fqbn: "arduino:avr:uno" }),
      post("/api/cli/libraries/install", { name: "FAIL_ME" }),
      post("/api/cli/libraries/uninstall", { name: "B" }),
    ]);
    process.env.FAKE_CLI_DELAY = "0";
    ok("all concurrent requests answered", results.every((r) => r.status === 200 || r.status === 500), results.map((r) => r.status).join(","));
    ok("a failing install reports failure", results[3].status === 500 && results[3].json?.success === false);

    // Overlap check on the state-changing calls only (config dump/lib list
    // reads may run alongside).
    const isMutating = (args) => args[0] === "compile" || ["install", "uninstall", "upgrade"].includes(args[1]);
    const spans = new Map();
    for (const c of cliCalls()) {
      if (!isMutating(c.args)) continue;
      const s = spans.get(c.pid) || {};
      s[c.ev] = c.t;
      s.args = c.args;
      spans.set(c.pid, s);
    }
    const list = [...spans.values()].filter((s) => s.start && s.end).sort((a, b) => a.start - b.start);
    const overlaps = list.filter((s, i) => i > 0 && s.start < list[i - 1].end);
    ok("state-changing arduino-cli calls never overlap", list.length >= 4 && overlaps.length === 0, `${list.length} calls, overlaps: ${JSON.stringify(overlaps.map((o) => o.args))}`);
    ok("queue kept moving after a failure", Date.now() - t0 < 10_000);

    // Reads are not blocked behind a slow install.
    const slow = post("/api/cli/libraries/install", { name: "SLOW" });
    await sleep(100);
    const t1 = Date.now();
    const search = await get("/api/cli/libraries/search?q=Servo");
    ok("library search is not queued behind a slow install", search.status === 200 && Date.now() - t1 < 1000, `${Date.now() - t1}ms`);
    await slow;

    // A client that disconnects mid-request must not wedge the queue.
    await new Promise((resolve) => {
      const req = http.request({
        host: "127.0.0.1", port: PORT, method: "POST", path: "/api/cli/libraries/install",
        headers: { host: `127.0.0.1:${PORT}`, "content-type": "application/json", "sec-fetch-site": "same-origin" },
      });
      req.on("error", () => {});
      req.end(JSON.stringify({ name: "SLOW" }));
      setTimeout(() => { req.destroy(); resolve(); }, 200);
    });
    const after = await post("/api/cli/libraries/install", { name: "AfterAbort" }, { timeoutMs: 10_000 });
    ok("queue is not wedged by an aborted request", after.status === 200, `got ${after.status}`);
  }

  // -------------------------------------------------------------------------
  section("14. Learned devices");
  // -------------------------------------------------------------------------
  {
    let changed = 0;
    const onChange = () => changed++;
    server.on("environmentChanged", onChange);
    const r = await post("/api/devices/learned", { vid: 0x2341, pid: 0x0043, fqbn: "arduino:avr:uno" });
    ok("valid mapping stored with normalised key", r.json?.devices?.some((d) => d.key === "0x2341:0x0043" && d.fqbn === "arduino:avr:uno"), JSON.stringify(r.json));
    ok("storing a mapping triggers an environment sync", changed === 1);
    for (const [label, body] of [
      ["vid out of range", { vid: 0x10000, pid: 1, fqbn: "a:b:c" }],
      ["vid zero", { vid: 0, pid: 1, fqbn: "a:b:c" }],
      ["fractional pid", { vid: 1, pid: 1.5, fqbn: "a:b:c" }],
      ["fqbn with spaces", { vid: 1, pid: 1, fqbn: "a:b:c d" }],
      ["fqbn too short", { vid: 1, pid: 1, fqbn: "a:b" }],
      ["vid as boolean", { vid: true, pid: 1, fqbn: "a:b:c" }],
      ["vid as array", { vid: [5], pid: 1, fqbn: "a:b:c" }],
      ["vid as string", { vid: "1", pid: 1, fqbn: "a:b:c" }],
    ]) {
      const bad = await post("/api/devices/learned", body);
      ok(`rejects ${label}`, bad.status === 400);
    }
    server.off("environmentChanged", onChange);
  }

  // -------------------------------------------------------------------------
  section("15. Hung arduino-cli is killed (SIGTERM ignored -> SIGKILL)");
  // -------------------------------------------------------------------------
  {
    resetCliLog();
    process.env.FAKE_CLI_MODE = "hang";
    const t0 = Date.now();
    const r = await get("/api/cli/health", { timeoutMs: 20_000 });
    process.env.FAKE_CLI_MODE = "normal";
    const elapsed = Date.now() - t0;
    ok("request completes instead of hanging", r.status === 200 && r.json?.available === false, `${r.status} ${r.text}`);
    ok("completes in ~timeout + kill grace (5s + 5s)", elapsed >= 9_000 && elapsed < 15_000, `${elapsed}ms`);
    const pid = cliCalls().find((c) => c.ev === "start")?.pid;
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch {
      /* gone */
    }
    ok("the hung process is actually dead", pid && !alive, `pid ${pid}`);
  }

  // -------------------------------------------------------------------------
  section("16. Lifecycle: restart, stop with work in flight, port fallback");
  // -------------------------------------------------------------------------
  {
    const restartEvent = new Promise((r) => server.once("restartRequested", () => r(true)));
    const rr = await post("/api/restart", {});
    ok("/api/restart responds and emits restartRequested", rr.json?.success === true && (await Promise.race([restartEvent, sleep(2000).then(() => false)])));

    resetCliLog();
    const inflight = post("/api/cli/libraries/install", { name: "SLOW" }).catch((e) => e);
    await sleep(300);
    const t0 = Date.now();
    await Promise.race([server.stop(), sleep(8000).then(() => { throw new Error("stop() hung"); })]);
    ok("stop() completes promptly with a CLI command in flight", Date.now() - t0 < 8000, `${Date.now() - t0}ms`);
    ok("isRunning() is false after stop", server.isRunning() === false);
    const pid = cliCalls().find((c) => c.ev === "start")?.pid;
    await sleep(200);
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch { /* gone */ }
    ok("in-flight arduino-cli child was killed on stop", pid && !alive);
    await inflight;

    await server.start();
    ok("server restarts after stop", server.isRunning() && (await get("/api/health")).status === 200);
    await server.stop();

    // Port fallback: occupy the configured port from THIS process (so the
    // port-freeing logic, which skips its own pid, leaves it alone).
    const busyPort = await getFreePort();
    const blocker = net.createServer().listen(busyPort, "127.0.0.1");
    await new Promise((r) => blocker.once("listening", r));
    vs.config.serverPort = busyPort;
    server = new BridgeServer(context, outputChannel);
    await server.start();
    PORT = server.getPort();
    ok("falls back to the next port when the configured one is busy", PORT > busyPort && PORT <= busyPort + 10, `got ${PORT}`);
    ok("fallback server answers", (await get("/api/health")).status === 200);
    await server.stop();
    blocker.close();

    for (const bad of ["3000; touch /tmp/pwned", -1, 70000, 3000.5, null]) {
      vs.config.serverPort = bad;
      const s = new BridgeServer(context, outputChannel);
      ok(`invalid serverPort ${JSON.stringify(bad)} falls back to 3000`, s.getPort() === 3000);
    }
  }
} catch (error) {
  ok(`suite crashed: ${error?.stack || error}`, false);
} finally {
  try {
    if (server?.isRunning()) await server.stop();
  } catch {
    /* ignore */
  }
  fs.rmSync(TMP, { recursive: true, force: true });
}

finish();
