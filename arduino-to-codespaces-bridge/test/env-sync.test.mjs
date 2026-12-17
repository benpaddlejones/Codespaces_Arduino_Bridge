/**
 * arduino-requirements.txt and environment sync tests.
 *
 * Part A exercises the config module directly: parsing edge cases, writer /
 * reader round trips, the "serializeConfig is exactly what gets written"
 * invariant the file watcher relies on, concurrent writes and the legacy
 * JSON migration.
 *
 * Part B runs the REAL EnvironmentSyncController against the REAL bridge
 * server and the fake arduino-cli, end to end over HTTP. This is where
 * contract mismatches between the two halves show up (e.g. the sync sending
 * `version: null` for unpinned requirements, which the server once
 * rejected, so hand-written `library Servo` lines never installed).
 */

import fs from "fs";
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
  console.log("env-sync tests use a POSIX shebang fake CLI; skipped on Windows");
  process.exit(0);
}

const TMP = makeTempDir("bridge-env-");
const cfg = await bundleTs("src/config/environmentConfig.ts", TMP);
const FILE = cfg.CONFIG_FILE_NAME;

/**
 * Make an empty workspace directory.
 *
 * @param {string} name Folder name under the temp root.
 * @returns {string} Its path.
 */
function workspace(name) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const read = (ws) => fs.readFileSync(path.join(ws, FILE), "utf8");

try {
  // -------------------------------------------------------------------------
  section("A1. Parsing arduino-requirements.txt");
  // -------------------------------------------------------------------------
  {
    const ws = workspace("parse");
    fs.writeFileSync(
      path.join(ws, FILE),
      [
        "# comment",
        "",
        "   platform arduino:avr 1.8.6   ",
        "platform esp32:esp32",
        'library "Adafruit NeoPixel" 1.12.0',
        'library "Adafruit GFX Library"',
        "library Servo",
        "library Servo2 1.0.0 # trailing text",
        "device 0x2341:0x0043 arduino:avr:uno",
        "device 0X2341:0X0043 arduino:avr:uno",
        "device 0x2341:0x0043 arduino:avr:nano",
        "device 0xZZZZ:0x0001 bad:key:here",
        "device 0x1a86:0x7523",
        "unknown directive here",
        "platformx not:a:platform",
      ].join("\r\n"),
    );
    const c = await cfg.readEnvironmentConfig(ws);
    ok("CRLF and surrounding whitespace handled", c.platforms.some((p) => p.id === "arduino:avr" && p.version === "1.8.6"));
    ok("unpinned platform has version null", c.platforms.find((p) => p.id === "esp32:esp32")?.version === null);
    ok("quoted library name with spaces + version", c.libraries.some((l) => l.name === "Adafruit NeoPixel" && l.version === "1.12.0"));
    ok("quoted library name with spaces, unpinned", c.libraries.some((l) => l.name === "Adafruit GFX Library" && l.version === null));
    ok("unquoted unpinned library", c.libraries.some((l) => l.name === "Servo" && l.version === null));
    ok("unknown directives and look-alikes are ignored", c.platforms.length === 2 && !c.platforms.some((p) => p.id.includes("not:a")));
    ok("invalid device keys / missing fqbn ignored", !c.devices.some((d) => /zzzz|7523/i.test(d.key)));
    ok("device keys normalised to lower case and de-duplicated (last wins)",
      c.devices.length === 1 && c.devices[0].key === "0x2341:0x0043" && c.devices[0].fqbn === "arduino:avr:nano",
      JSON.stringify(c.devices));
    const trailing = c.libraries.find((l) => l.name === "Servo2");
    ok("trailing text after a version is not silently kept as the version", trailing?.version === "1.0.0", JSON.stringify(trailing));

    let threw = false;
    try {
      await cfg.readEnvironmentConfig(workspace("missing"));
    } catch {
      threw = true;
    }
    ok("reading a missing file throws a clear error", threw);
  }

  // -------------------------------------------------------------------------
  section("A2. Writer / reader round trip");
  // -------------------------------------------------------------------------
  {
    const ws = workspace("roundtrip");
    const config = {
      version: 1,
      platforms: [
        { id: "esp32:esp32", version: "3.0.7" },
        { id: "arduino:avr", version: null },
      ],
      libraries: [
        { name: "Servo", version: "1.2.1" },
        { name: "Adafruit NeoPixel", version: null },
        { name: "ArduinoJson", version: "7.0.0" },
      ],
      devices: [{ key: "0x2341:0x0043", fqbn: "arduino:avr:uno" }],
    };
    await cfg.writeEnvironmentConfig(ws, config);
    const text = read(ws);
    ok("written file equals serializeConfig() (watcher relies on this)", text === cfg.serializeConfig(config));
    const back = await cfg.readEnvironmentConfig(ws);
    const key = (x) => JSON.stringify([...x].map((o) => JSON.stringify(o)).sort());
    ok("platforms survive the round trip", key(back.platforms) === key(config.platforms), JSON.stringify(back.platforms));
    ok("libraries (incl. names with spaces) survive", key(back.libraries) === key(config.libraries), JSON.stringify(back.libraries));
    ok("devices survive", key(back.devices) === key(config.devices));

    // Stable output: re-serialising what was read must not change the file,
    // or every sync would produce a spurious diff / watcher event.
    await cfg.writeEnvironmentConfig(ws, back);
    ok("rewrite of an unchanged config is byte-identical", read(ws) === text,
      `\n--- first\n${text}\n--- second\n${read(ws)}`);
    const p1 = text.indexOf("platform arduino:avr");
    const p2 = text.indexOf("platform esp32:esp32");
    ok("entries are written sorted (merge-friendly, as documented)", p1 >= 0 && p2 >= 0 && p1 < p2);
  }

  // -------------------------------------------------------------------------
  section("A3. Concurrent writes and setup");
  // -------------------------------------------------------------------------
  {
    const ws = workspace("concurrent");
    const configs = Array.from({ length: 25 }, (_, i) => ({
      version: 1,
      platforms: [{ id: `vendor${i}:arch`, version: `${i}.0.0` }],
      libraries: Array.from({ length: 50 }, (__, j) => ({ name: `Lib${i}_${j}`, version: "1.0.0" })),
      devices: [],
    }));
    await Promise.all(configs.map((c) => cfg.writeEnvironmentConfig(ws, c)));
    const text = read(ws);
    ok("25 concurrent writes leave exactly one complete config", configs.some((c) => cfg.serializeConfig(c) === text));

    const fresh = workspace("fresh");
    await cfg.ensureEnvironmentConfig(fresh);
    ok("ensureEnvironmentConfig creates a default file", fs.existsSync(path.join(fresh, FILE)));
    fs.writeFileSync(path.join(fresh, FILE), "platform keep:me 1.0.0\n");
    await cfg.ensureEnvironmentConfig(fresh);
    ok("ensureEnvironmentConfig never overwrites an existing file", read(fresh) === "platform keep:me 1.0.0\n");

    const legacy = workspace("legacy");
    fs.writeFileSync(
      path.join(legacy, "arduino-bridge.config.json"),
      JSON.stringify({ version: 1, platforms: [{ id: "arduino:avr", version: "1.8.6" }], libraries: [{ name: "Servo" }] }),
    );
    const migrated = await cfg.ensureEnvironmentConfig(legacy);
    ok("legacy JSON config is migrated", migrated.platforms[0]?.id === "arduino:avr" && read(legacy).includes("platform arduino:avr 1.8.6"));
    ok("legacy JSON file is removed after migration", !fs.existsSync(path.join(legacy, "arduino-bridge.config.json")));

    const corrupt = workspace("corrupt");
    fs.writeFileSync(path.join(corrupt, "arduino-bridge.config.json"), "{ not json");
    let corruptOk = true;
    try {
      await cfg.ensureEnvironmentConfig(corrupt);
    } catch {
      corruptOk = false;
    }
    ok("corrupt legacy JSON does not crash activation", corruptOk);
    ok("corrupt legacy JSON is kept for the user to fix", fs.existsSync(path.join(corrupt, "arduino-bridge.config.json")));
  }

  // -------------------------------------------------------------------------
  // Part B: real controller + real server + fake CLI
  // -------------------------------------------------------------------------
  const WS = workspace("sync-ws");
  const EXT = workspace("sync-ext");
  const CLI_LOG = path.join(TMP, "cli.log");
  fs.mkdirSync(path.join(EXT, "bin"), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "test", "fixtures", "fake-arduino-cli.cjs"), path.join(EXT, "bin", "arduino-cli"));
  fs.chmodSync(path.join(EXT, "bin", "arduino-cli"), 0o755);
  Object.assign(process.env, {
    FAKE_CLI_LOG: CLI_LOG,
    FAKE_CLI_STATE: path.join(TMP, "cli-state.json"),
    FAKE_CLI_MODE: "normal",
    FAKE_CLI_DELAY: "0",
    FAKE_ARDUINO_USER: path.join(TMP, "ard-user"),
    FAKE_ARDUINO_DATA: path.join(TMP, "ard-data"),
  });

  const { BridgeServer } = await bundleTs("src/server/index.ts", TMP);
  const { EnvironmentSyncController } = await bundleTs("src/services/environmentSync.ts", TMP);
  const vs = globalThis.__vscodeTest;
  vs.workspaceFolders = [{ uri: { fsPath: WS } }];
  vs.config = { serverPort: await getFreePort() };

  const log = [];
  const output = { appendLine: (l) => log.push(l) };
  const context = { extensionPath: EXT, subscriptions: [], extension: { packageJSON: { version: "t" } } };
  const server = new BridgeServer(context, output);
  // Same wiring as extension.ts.
  const controller = await EnvironmentSyncController.create(context, server, output);
  server.on("environmentChanged", () => controller.syncInstalledToConfig());

  const cliCalls = () =>
    fs.existsSync(CLI_LOG)
      ? fs.readFileSync(CLI_LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.ev === "start").map((c) => c.args.join(" "))
      : [];
  const resetCli = () => fs.writeFileSync(CLI_LOG, "");
  const waitIdle = async () => {
    for (let i = 0; i < 100 && controller.syncing; i++) await sleep(50);
    await sleep(150);
  };

  try {
    // -----------------------------------------------------------------------
    section("B1. Sync is deferred until the server runs");
    // -----------------------------------------------------------------------
    ok("create() ensured the requirements file exists", fs.existsSync(path.join(WS, FILE)));
    fs.writeFileSync(
      path.join(WS, FILE),
      [
        "platform arduino:avr 1.8.6",
        "platform esp32:esp32",
        "library Servo",
        'library "Adafruit NeoPixel" 1.12.0',
        "library Other 1.0.0",
        "device 0x2341:0x0043 arduino:avr:uno",
      ].join("\n") + "\n",
    );
    resetCli();
    await controller.runSyncNow();
    ok("no CLI calls while the server is stopped", cliCalls().length === 0, cliCalls().join(" | "));

    // -----------------------------------------------------------------------
    section("B2. Installs exactly the missing requirements (end to end)");
    // -----------------------------------------------------------------------
    await server.start();
    vs.messages.length = 0;
    resetCli();
    await controller.runSyncNow();
    await waitIdle();
    const calls = cliCalls();
    ok("unpinned platform installed without @version", calls.includes("core install esp32:esp32"), calls.join(" | "));
    ok("unpinned library installed (sync sends version:null)", calls.includes("lib install Servo"), calls.join(" | "));
    ok("pinned library installed with @version", calls.includes("lib install Adafruit NeoPixel@1.12.0"));
    ok("already-installed platform skipped", !calls.some((c) => c.startsWith("core install arduino:avr")));
    ok("already-installed library skipped", !calls.some((c) => c.startsWith("lib install Other")));
    const errors = vs.messages.filter(([kind]) => kind === "error");
    ok("no sync errors shown to the user", errors.length === 0, JSON.stringify(errors));
    ok("learned devices from the file are seeded into the server",
      server.getLearnedDevices().some((d) => d.key === "0x2341:0x0043" && d.fqbn === "arduino:avr:uno"));

    // -----------------------------------------------------------------------
    section("B3. Hostile requirement lines are refused by the server");
    // -----------------------------------------------------------------------
    fs.appendFileSync(path.join(WS, FILE), "library --config-file=/tmp/evil\nplatform -x:y\n");
    vs.messages.length = 0;
    resetCli();
    await controller.onConfigFileChanged();
    await waitIdle();
    ok("flag-like names never reach arduino-cli", !cliCalls().some((c) => c.includes("--config-file") || c.includes("-x:y")), cliCalls().join(" | "));
    ok("the user is told those entries failed", vs.messages.some(([k, m]) => k === "error" && /config-file/.test(m)), JSON.stringify(vs.messages));

    // -----------------------------------------------------------------------
    section("B4. Writing back the installed state; watcher ignores own writes");
    // -----------------------------------------------------------------------
    await controller.syncInstalledToConfig();
    const written = read(WS);
    ok("file rewritten from what is actually installed", /platform arduino:avr 1\.8\.6/.test(written) && /library Other 1\.0\.0/.test(written), written);
    ok("learned devices are preserved on rewrite", /device 0x2341:0x0043 arduino:avr:uno/.test(written));

    let scheduled = 0;
    const realSchedule = controller.scheduleSync.bind(controller);
    controller.scheduleSync = () => {
      scheduled++;
      realSchedule();
    };
    await controller.onConfigFileChanged();
    ok("watcher event for the extension's own write is ignored", scheduled === 0);

    fs.appendFileSync(path.join(WS, FILE), "library ArduinoJson 7.0.0\n");
    resetCli();
    await controller.onConfigFileChanged();
    await waitIdle();
    ok("a user edit triggers a sync", scheduled === 1);
    ok("...which installs the newly listed library", cliCalls().includes("lib install ArduinoJson@7.0.0"), cliCalls().join(" | "));

    fs.rmSync(path.join(WS, FILE));
    scheduled = 0;
    await controller.onConfigFileChanged();
    ok("deleting the file does not trigger installs", scheduled === 0);
    controller.scheduleSync = realSchedule;

    // -----------------------------------------------------------------------
    section("B5. A failed CLI query never wipes the requirements file");
    // -----------------------------------------------------------------------
    const precious = "platform keep:me 1.0.0\nlibrary KeepMe 2.0.0\n";
    fs.writeFileSync(path.join(WS, FILE), precious);
    process.env.FAKE_CLI_MODE = "fail";
    await controller.syncInstalledToConfig();
    process.env.FAKE_CLI_MODE = "normal";
    ok("file untouched when installed-state query fails", read(WS) === precious, read(WS));

    resetCli();
    process.env.FAKE_CLI_MODE = "fail";
    await controller.runSyncNow();
    await waitIdle();
    process.env.FAKE_CLI_MODE = "normal";
    ok("no reinstall storm when the installed-state query fails",
      !cliCalls().some((c) => / install /.test(` ${c} `)), cliCalls().join(" | "));
  } finally {
    if (server.isRunning()) await server.stop();
  }
} catch (error) {
  ok(`suite crashed: ${error?.stack || error}`, false);
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

finish();
