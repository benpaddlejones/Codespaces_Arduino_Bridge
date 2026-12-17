#!/usr/bin/env node
/**
 * Fake arduino-cli used by test/server-api.test.mjs.
 *
 * The bridge server spawns <extensionPath>/bin/arduino-cli when it exists,
 * so the test copies this file there. It mimics the JSON shapes of
 * arduino-cli 1.4.0 (the version scripts/fetch-arduino-cli.sh bundles) and
 * records every invocation so tests can assert exactly what reached the CLI.
 *
 * Controlled through environment variables (inherited from the test process
 * at spawn time):
 *   FAKE_CLI_LOG    JSONL file; one {ev:"start"|"end", args, pid, t} per call
 *   FAKE_CLI_STATE  JSON file holding mutable state (board URLs)
 *   FAKE_CLI_MODE   "normal" (default) | "fail" (every call fails) |
 *                   "hang" (ignore SIGTERM and never exit)
 *   FAKE_CLI_DELAY  ms to sleep for state-changing commands (default 0)
 *   FAKE_ARDUINO_USER / FAKE_ARDUINO_DATA  directories for `config dump`
 * Argument markers:
 *   any arg containing "SLOW"    -> sleep 1500 ms
 *   any arg containing "FAIL_ME" -> exit 1
 */

const fs = require("fs");
const path = require("path");

const args = process.argv.slice(2);
const json = args.includes("--format") && args.includes("json");
const positional = args.filter(
  (a, i) => !(a === "--format" || args[i - 1] === "--format"),
);

function log(ev) {
  if (!process.env.FAKE_CLI_LOG) return;
  fs.appendFileSync(
    process.env.FAKE_CLI_LOG,
    JSON.stringify({ ev, args, pid: process.pid, t: Date.now() }) + "\n",
  );
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(process.env.FAKE_CLI_STATE, "utf8"));
  } catch {
    return { urls: [] };
  }
}

function writeState(state) {
  if (process.env.FAKE_CLI_STATE) {
    fs.writeFileSync(process.env.FAKE_CLI_STATE, JSON.stringify(state));
  }
}

function out(data) {
  process.stdout.write(json ? JSON.stringify(data, null, 2) + "\n" : String(data));
}

function done(code = 0) {
  log("end");
  process.exit(code);
}

async function main() {
  log("start");
  const mode = process.env.FAKE_CLI_MODE || "normal";

  if (mode === "hang") {
    process.on("SIGTERM", () => {
      /* deliberately ignored: the server must escalate to SIGKILL */
    });
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === "fail" || args.some((a) => a.includes("FAIL_ME"))) {
    process.stderr.write("Error: simulated failure\n");
    return done(1);
  }

  const [cmd, sub, ...rest] = positional;
  const mutating =
    ["install", "uninstall", "upgrade", "update-index", "add", "remove"].includes(sub) ||
    cmd === "compile";
  const delay =
    (args.some((a) => a.includes("SLOW")) ? 1500 : 0) +
    (mutating ? Number(process.env.FAKE_CLI_DELAY || 0) : 0);
  if (delay) await new Promise((r) => setTimeout(r, delay));

  switch (`${cmd} ${sub ?? ""}`.trim()) {
    case "version":
      out({ Application: "arduino-cli", VersionString: "1.4.0" });
      return done();
    case "config dump": {
      out({
        config: {
          board_manager: { additional_urls: readState().urls },
          directories: {
            data: process.env.FAKE_ARDUINO_DATA,
            user: process.env.FAKE_ARDUINO_USER,
          },
        },
      });
      return done();
    }
    case "config add":
    case "config remove": {
      const state = readState();
      const url = rest[1];
      state.urls = state.urls.filter((u) => u !== url);
      if (sub === "add") state.urls.push(url);
      writeState(state);
      return done();
    }
    case "core list":
      out({
        platforms: [
          { id: "arduino:avr", installed_version: "1.8.6", latest_version: "1.8.6", releases: { "1.8.6": { name: "Arduino AVR Boards", boards: [{ name: "Arduino Uno", fqbn: "arduino:avr:uno" }] } } },
        ],
      });
      return done();
    case "core search":
      out({
        platforms: [
          { id: "arduino:avr", latest_version: "1.8.6", releases: { "1.8.6": { name: "Arduino AVR Boards", boards: [] } } },
        ],
      });
      return done();
    case "board listall":
      out({ boards: [{ fqbn: "arduino:avr:uno", name: "Arduino Uno", platform: { name: "AVR" } }] });
      return done();
    case "board details":
      out({ fqbn: rest[rest.length - 1], name: "Board", build_properties: [] });
      return done();
    case "lib search":
      out({ libraries: [{ name: rest[0] === "Foo" ? "FooLib" : "Servo", latest: { version: "1.0.0", author: "A" } }] });
      return done();
    case "lib list":
      out({ installed_libraries: [{ library: { name: "Other", version: "1.0.0" } }] });
      return done();
    case "lib deps": {
      const name = rest[0];
      out({
        dependencies:
          name === "Other" ? [{ name: "Other" }] : [{ name }, { name: "DepLib" }],
      });
      return done();
    }
    case "lib examples":
      out(`Examples for library ${rest[0]}\n  - /fake/libraries/${rest[0]}/examples/Blink\n`);
      return done();
    default:
      break;
  }

  if (cmd === "compile") {
    const buildPath = args[args.indexOf("--build-path") + 1];
    const sketchDir = positional[positional.length - 1];
    const name = path.basename(sketchDir);
    const ino = path.join(sketchDir, `${name}.ino`);
    const src = fs.readFileSync(ino, "utf8");
    if (src.includes("MISSING_HEADER")) {
      process.stderr.write(
        `${ino}:1:10: fatal error: Foo.h: No such file or directory\n #include <Foo.h>\n          ^~~~~~~\ncompilation terminated.\nexit status 1\n`,
      );
      return done(1);
    }
    if (src.includes("SYNTAX_ERROR")) {
      process.stderr.write(
        `${ino}: In function 'void loop()':\n${ino}:3:1: error: expected ';' before '}' token\n }\n ^\nexit status 1\n`,
      );
      return done(1);
    }
    fs.mkdirSync(buildPath, { recursive: true });
    fs.writeFileSync(path.join(buildPath, `${name}.ino.hex`), ":00000001FF\n");
    out("Sketch uses 924 bytes (2%) of program storage space.\n");
    return done();
  }

  // install / uninstall / upgrade / update-index etc.
  out(json ? {} : "done\n");
  return done();
}

main();
