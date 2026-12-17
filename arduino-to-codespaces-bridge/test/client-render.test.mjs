/**
 * Web client rendering safety tests.
 *
 * Board and library cards are built as HTML strings from data that comes
 * from third-party package indexes (any board-manager URL a student pastes)
 * and from arduino-cli output. A single unescaped field lets that data run
 * script in the bridge page, which can call every /api route and reach serial
 * ports the user has already granted.
 *
 * 1. escapeHtml() escapes all five HTML-significant characters.
 * 2. The real render methods are run (in Node, with a minimal DOM stub) with
 *    every field set to a hostile payload; the output must contain no raw
 *    payload and only the tags the template itself emits.
 * 3. Static checks that the page stays compatible with the server's
 *    Content-Security-Policy (no inline handlers, inline scripts, eval,
 *    javascript: URLs or third-party script/connect origins), plus a
 *    tripwire for new innerHTML templates that are not covered here.
 */

import fs from "fs";
import path from "path";
import { pathToFileURL } from "url";
import { ok, section, finish, ROOT } from "./lib/harness.mjs";

const CLIENT = path.join(ROOT, "web-client", "src", "client");

// Minimal DOM stub: the UI classes only touch `document` in constructors
// and event wiring, which these tests do not exercise.
globalThis.document = {
  getElementById: () => null,
  createElement: () => ({ style: {}, set textContent(v) { this._t = v; } }),
  querySelector: () => null,
  querySelectorAll: () => [],
};
globalThis.window = globalThis.window || { location: { origin: "http://localhost" } };

const load = async (rel) => import(pathToFileURL(path.join(CLIENT, rel)).href);
const { BoardManagerUI } = await load("ui/BoardManagerUI.js");
const { LibraryManagerUI } = await load("ui/LibraryManagerUI.js");
const { ReferenceUI } = await load("ui/ReferenceUI.js");

/** Hostile value: breaks out of attributes AND text if left unescaped. */
const P = `x"y'z<img src=x onerror=alert(1)>&amp;`;
const RAW_FRAGMENTS = ["<img", 'x"y', "onerror=alert(1)>"];

/**
 * Fake element whose innerHTML the render methods write into.
 *
 * @returns {{innerHTML:string, querySelectorAll:Function, querySelector:Function, addEventListener:Function, style:object}}
 */
function fakeEl() {
  return {
    innerHTML: "",
    style: {},
    textContent: "",
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener: () => {},
    classList: { add() {}, remove() {}, toggle() {} },
  };
}

/**
 * Assert rendered HTML carries no raw payload and only expected tags.
 *
 * @param {string} name Assertion name.
 * @param {string} html Rendered HTML.
 * @param {string[]} allowedTags Tag names the template legitimately emits.
 */
function assertSafe(name, html, allowedTags) {
  const raw = RAW_FRAGMENTS.filter((f) => html.includes(f));
  ok(`${name}: no raw payload in output`, raw.length === 0, `found ${JSON.stringify(raw)} in ${html.slice(0, 300)}`);
  const tags = [...html.matchAll(/<\/?([a-zA-Z][\w-]*)/g)].map((m) => m[1].toLowerCase());
  const unexpected = [...new Set(tags.filter((t) => !allowedTags.includes(t)))];
  ok(`${name}: only template tags present`, unexpected.length === 0, `unexpected <${unexpected.join(">, <")}>`);
  // Look only at real attributes: blank out quoted attribute values (escaped
  // text such as "&lt;img onerror=...&gt;" inside them is harmless).
  const handlers = [...html.matchAll(/<[a-zA-Z][^>]*>/g)]
    .map((m) => m[0].replace(/"[^"]*"/g, '""'))
    .filter((tag) => /\son[a-z]+\s*=/i.test(tag));
  ok(`${name}: no event-handler attributes`, handlers.length === 0, handlers.join(" "));
}

// ---------------------------------------------------------------------------
section("1. escapeHtml");
// ---------------------------------------------------------------------------
for (const [label, ui] of [
  ["BoardManagerUI", new BoardManagerUI("x")],
  ["LibraryManagerUI", new LibraryManagerUI("x")],
]) {
  ok(`${label}: escapes & < > " '`, ui.escapeHtml(`&<>"'`) === "&amp;&lt;&gt;&quot;&#39;", ui.escapeHtml(`&<>"'`));
  ok(`${label}: null/undefined -> ""`, ui.escapeHtml(null) === "" && ui.escapeHtml(undefined) === "");
  ok(`${label}: 0 is kept (not treated as empty)`, ui.escapeHtml(0) === "0");
  ok(`${label}: non-strings are stringified`, ui.escapeHtml(12.5) === "12.5");
  ok(`${label}: escaping is not double-applied to plain text`, ui.escapeHtml("Servo 1.2.3") === "Servo 1.2.3");
}

// ---------------------------------------------------------------------------
section("2. Board Manager rendering with hostile package-index data");
// ---------------------------------------------------------------------------
{
  const BOARD_TAGS = ["div", "h3", "span", "select", "option", "button"];
  const ui = new BoardManagerUI("x");
  const hostile = {
    id: P,
    name: P,
    maintainer: P,
    website: P,
    installedVersion: P,
    latestVersion: P,
    hasUpdate: true,
    versions: [P, `${P}2`],
    boards: [{ name: P, fqbn: P }],
  };
  assertSafe("installed platform card", ui.renderPlatformCard(hostile), BOARD_TAGS);
  assertSafe("uninstalled platform card", ui.renderPlatformCard({ ...hostile, installedVersion: null }), BOARD_TAGS);
  ok("card escapes quotes in data-id", ui.renderPlatformCard(hostile).includes('data-id="x&quot;y'));
  const many = { ...hostile, boards: Array.from({ length: 8 }, () => ({ name: P })) };
  assertSafe("platform card with >5 boards", ui.renderPlatformCard(many), BOARD_TAGS);
  const sparse = { id: "a:b", name: "A" };
  let sparseOk = true;
  try {
    ui.renderPlatformCard(sparse);
  } catch {
    sparseOk = false;
  }
  ok("card tolerates missing optional fields", sparseOk);

  ui.elements = { list: fakeEl() };
  ui.platforms = [hostile, { ...hostile, installedVersion: null }];
  ui.renderPlatformList();
  assertSafe("platform list", ui.elements.list.innerHTML, [...BOARD_TAGS, "p"]);

  ui.elements = { urlList: fakeEl(), urlPresets: fakeEl() };
  ui.additionalUrls = [P];
  ui.renderUrlList();
  assertSafe("additional URL list", ui.elements.urlList.innerHTML, ["div", "span", "button", "p"]);
  assertSafe("URL presets", ui.elements.urlPresets.innerHTML, ["div", "span", "button"]);

  ui.elements = { list: fakeEl() };
  ui.showError(P);
  assertSafe("board error message", ui.elements.list.innerHTML, ["div", "p"]);
}

// ---------------------------------------------------------------------------
section("3. Library Manager rendering with hostile library-index data");
// ---------------------------------------------------------------------------
{
  const LIB_TAGS = ["div", "h3", "span", "p", "select", "option", "button", "label", "input"];
  const ui = new LibraryManagerUI("x");
  const hostile = {
    name: P,
    author: P,
    sentence: P,
    paragraph: P,
    category: P,
    architectures: [P, P, P, P, P],
    versions: [P],
    latestVersion: P,
    installedVersion: P,
    website: P,
  };
  assertSafe("installed library card", ui.renderLibraryCard(hostile), LIB_TAGS);
  assertSafe("uninstalled library card", ui.renderLibraryCard({ ...hostile, installedVersion: null }), LIB_TAGS);
  ok("card escapes quotes in data-name", ui.renderLibraryCard(hostile).includes('data-name="x&quot;y'));

  ui.elements = { list: fakeEl() };
  ui.libraries = [hostile];
  ui.categoryFilter = "All";
  ui.showInstalled = false;
  ui.searchQuery = "";
  ui.renderLibraryList();
  assertSafe("library list", ui.elements.list.innerHTML, LIB_TAGS);

  ui.libraries = [];
  ui.searchQuery = P;
  ui.categoryFilter = P;
  ui.renderLibraryList();
  assertSafe("'no results' message echoes the search safely", ui.elements.list.innerHTML, ["div", "p"]);

  ui.elements = { list: fakeEl() };
  ui.showError(P);
  assertSafe("library error message", ui.elements.list.innerHTML, ["div", "p"]);
}

// ---------------------------------------------------------------------------
section("4. Reference search echo");
// ---------------------------------------------------------------------------
{
  const ui = new ReferenceUI("x");
  ui.contentEl = fakeEl();
  ui.searchTerm = P.toLowerCase();
  ui.currentFilter = "all";
  ui.render();
  assertSafe("reference 'no functions found'", ui.contentEl.innerHTML, ["div", "span", "p"]);
  ui.searchTerm = "";
  ui.render();
  const html = ui.contentEl.innerHTML;
  ok("reference renders cards with no inline onclick", html.includes("function-card") && !/\sonclick=/i.test(html));
  ok("external doc links open safely (noopener)", !/target="_blank"(?![^>]*noopener)/.test(html));
}

// ---------------------------------------------------------------------------
section("5. CSP compatibility (static)");
// ---------------------------------------------------------------------------
{
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".js")) files.push(p);
    }
  };
  walk(CLIENT);
  walk(path.join(ROOT, "web-client", "src", "shared"));
  const rel = (p) => path.relative(ROOT, p);

  const offenders = (re) =>
    files.flatMap((f) =>
      fs
        .readFileSync(f, "utf8")
        .split("\n")
        .map((line, i) => [line, i])
        .filter(([line]) => re.test(line) && !/^\s*(\/\/|\*)/.test(line))
        .map(([, i]) => `${rel(f)}:${i + 1}`),
    );

  const inlineHandlers = offenders(/<[^>]*\son(click|change|input|load|error|submit|mouse\w+|key\w+|focus|blur)\s*=/i);
  ok("no inline on*= handlers in generated HTML (blocked by CSP)", inlineHandlers.length === 0, inlineHandlers.join(", "));
  const evals = offenders(/\beval\s*\(|new\s+Function\s*\(|set(Timeout|Interval)\s*\(\s*["'`]/);
  ok("no eval / new Function / string timers (blocked by CSP)", evals.length === 0, evals.join(", "));
  const jsUrls = offenders(/href\s*=\s*["']javascript:/i);
  ok("no javascript: URLs", jsUrls.length === 0, jsUrls.join(", "));
  const external = offenders(/fetch\(\s*["'`]https?:\/\/|new\s+(WebSocket|EventSource)\(\s*["'`](wss?|https?):\/\//);
  ok("no fetch/WebSocket to external origins (connect-src 'self')", external.length === 0, external.join(", "));

  const indexHtml = fs.readFileSync(path.join(ROOT, "web-client", "index.html"), "utf8");
  const inlineScripts = [...indexHtml.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].filter((m) => m[1].trim());
  ok("index.html has no inline <script> blocks", inlineScripts.length === 0);
  const htmlHandlers = indexHtml.match(/<[^>]*\son[a-z]+\s*=/gi) || [];
  ok("index.html has no on*= attributes", htmlHandlers.length === 0, htmlHandlers.join(", "));
  const thirdParty = [...indexHtml.matchAll(/<(script|link)[^>]+(src|href)=["'](https?:)?\/\//gi)].map((m) => m[0]);
  ok("index.html loads no third-party scripts/styles", thirdParty.length === 0, thirdParty.join(", "));

  // Tripwire: every UI file that builds HTML strings with interpolation must
  // be covered by the dynamic checks above (or render static data only).
  const COVERED = new Set([
    "BoardManagerUI.js",
    "LibraryManagerUI.js",
    "ReferenceUI.js",
    "DriversUI.js", // static module data only
  ]);
  const uncovered = files
    .filter((f) => {
      const src = fs.readFileSync(f, "utf8");
      return /\.innerHTML\s*[+]?=\s*[^;]*`[^`]*\$\{/.test(src) || /insertAdjacentHTML\(/.test(src);
    })
    .map((f) => path.basename(f))
    .filter((b) => !COVERED.has(b));
  ok("no new innerHTML-with-interpolation outside covered files", uncovered.length === 0,
    `add hostile-data tests for: ${uncovered.join(", ")}`);

  // Data from the server inside covered templates must go through escapeHtml.
  // Only lines that build markup (a tag or an attribute value) count;
  // confirm()/textContent messages are plain text.
  const unescaped = offenders(/(<\/?[a-z]|=\s*"\$\{)[^\n]*\$\{\s*(platform|library|lib|b|v|url|preset|arch)\b(?!\s*[.]length)/i)
    .concat(offenders(/^\s*\$\{\s*(platform|library|lib|b|v|url|preset|arch)\.\w+\s*\}?\s*$/))
    .filter((loc) => /BoardManagerUI|LibraryManagerUI/.test(loc));
  ok("Board/Library templates interpolate data only via escapeHtml()", unescaped.length === 0, unescaped.join(", "));
}

finish();
