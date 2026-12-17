/**
 * Environment Configuration Utilities
 *
 * Provides functions for managing the workspace-level arduino-bridge configuration
 * file (arduino-requirements.txt). This configuration declares required board
 * platforms and libraries, enabling reproducible Arduino development environments.
 *
 * Features:
 * - **Configuration Schema**: Plain text format with platforms and libraries
 * - **Auto-normalization**: Cleans and validates configuration on read
 * - **Merge-friendly Output**: Sorted entries for clean git diffs
 * - **Concurrency Safety**: Write lock prevents file corruption from concurrent saves
 * - **Legacy Migration**: Transparently migrates arduino-bridge.config.json
 *
 * Configuration File Format:
 * ```text
 * # Platforms
 * platform arduino:avr 1.8.6
 *
 * # Libraries
 * library Servo 1.2.1
 * ```
 *
 * @module config/environmentConfig
 */

import * as fs from "fs";
import * as path from "path";

// Simple write lock to prevent concurrent file writes
let writeLock: Promise<void> = Promise.resolve();

/** A board platform (core) requirement with an optional pinned version. */
export interface PlatformRequirement {
  id: string;
  version?: string | null;
}

/** A library requirement with an optional pinned version. */
export interface LibraryRequirement {
  name: string;
  version?: string | null;
}

/**
 * A learned device mapping: a USB VID:PID pair proven (by a successful
 * upload) to be a specific board. Key format: "0xVVVV:0xPPPP".
 */
export interface DeviceRequirement {
  key: string;
  fqbn: string;
}

/** The parsed environment configuration: required platforms and libraries. */
export interface EnvironmentConfig {
  version: number;
  platforms: PlatformRequirement[];
  libraries: LibraryRequirement[];
  devices: DeviceRequirement[];
}

/** File name of the environment requirements config stored in the workspace. */
export const CONFIG_FILE_NAME = "arduino-requirements.txt";
const LEGACY_CONFIG_FILE_NAME = "arduino-bridge.config.json";

/** Line format of a learned device entry: device 0xVVVV:0xPPPP <fqbn> */
const DEVICE_KEY_RE = /^0x[0-9a-fA-F]{4}:0x[0-9a-fA-F]{4}$/;

const DEFAULT_CONFIG: EnvironmentConfig = {
  version: 1,
  platforms: [],
  libraries: [],
  devices: [],
};

/**
 * Ensure the config file exists and return its normalized contents
 */
export async function ensureEnvironmentConfig(
  workspaceRoot: string,
): Promise<EnvironmentConfig> {
  const configPath = getConfigPath(workspaceRoot);
  const legacyPath = path.join(workspaceRoot, LEGACY_CONFIG_FILE_NAME);

  // Check for legacy JSON config first: read it, write the new format,
  // delete the old file (one-time migration).
  try {
    await fs.promises.access(legacyPath, fs.constants.F_OK);
    const raw = await fs.promises.readFile(legacyPath, "utf8");
    const parsed = JSON.parse(raw);
    const config = normalizeConfig(parsed, legacyPath);
    await writeConfigFile(configPath, config);
    await fs.promises.unlink(legacyPath);
    return config;
  } catch {
    // No legacy file
  }

  try {
    await fs.promises.access(configPath, fs.constants.F_OK);
  } catch {
    await writeConfigFile(configPath, DEFAULT_CONFIG);
    return DEFAULT_CONFIG;
  }

  return readEnvironmentConfig(workspaceRoot);
}

/**
 * Read and normalize the configuration file
 */
export async function readEnvironmentConfig(
  workspaceRoot: string,
): Promise<EnvironmentConfig> {
  const configPath = getConfigPath(workspaceRoot);

  try {
    const raw = await fs.promises.readFile(configPath, "utf8");
    return parseRequirementsTxt(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read ${CONFIG_FILE_NAME}: ${message}`);
  }
}

/**
 * Parse the plain-text requirements format:
 *   platform <id> [version]
 *   library <name|"quoted name"> [version]
 *   device 0xVVVV:0xPPPP <fqbn>
 * Blank lines and #-comments are ignored.
 */
function parseRequirementsTxt(content: string): EnvironmentConfig {
  const platforms: PlatformRequirement[] = [];
  const libraries: LibraryRequirement[] = [];
  const devices: DeviceRequirement[] = [];
  const lines = content.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    if (trimmed.startsWith("platform ")) {
      const parts = trimmed.substring(9).trim().split(/\s+/);
      if (parts.length > 0) {
        platforms.push({ id: parts[0], version: parts[1] || null });
      }
    } else if (trimmed.startsWith("library ")) {
      const rest = trimmed.substring(8).trim();
      // Name may be quoted (library names can contain spaces)
      const match = rest.match(/^(?:"([^"]+)"|([^\s]+))(?:\s+(.+))?$/);
      if (match) {
        const name = match[1] || match[2];
        // The version is one token; anything after it (e.g. "# note") is
        // not part of it.
        const version = match[3] ? match[3].trim().split(/\s+/)[0] : null;
        if (name) {
          libraries.push({ name, version });
        }
      }
    } else if (trimmed.startsWith("device ")) {
      const parts = trimmed.substring(7).trim().split(/\s+/);
      if (parts.length >= 2 && DEVICE_KEY_RE.test(parts[0])) {
        devices.push({ key: parts[0].toLowerCase(), fqbn: parts[1] });
      }
    }
  }

  return {
    version: 1,
    platforms: sortPlatforms(platforms),
    libraries: sortLibraries(libraries),
    devices: sortDevices(dedupeDevices(devices)),
  };
}

/**
 * Write the config file with sorted content for merge friendliness
 */
export async function writeEnvironmentConfig(
  workspaceRoot: string,
  config: EnvironmentConfig,
): Promise<void> {
  const configPath = getConfigPath(workspaceRoot);
  await writeConfigFile(configPath, config);
}

/**
 * Build the absolute path to the environment config file for a workspace.
 *
 * @param workspaceRoot Absolute path to the workspace root directory.
 * @returns Absolute path to the config file.
 */
export function getConfigPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, CONFIG_FILE_NAME);
}

function normalizeConfig(config: any, _configPath: string): EnvironmentConfig {
  const version = Number.isInteger(config?.version) ? config.version : 1;

  const platforms = Array.isArray(config?.platforms)
    ? config.platforms
        .map((p: unknown) => normalizePlatform(p))
        .filter(
          (item: PlatformRequirement | null): item is PlatformRequirement =>
            Boolean(item),
        )
    : [];

  const libraries = Array.isArray(config?.libraries)
    ? config.libraries
        .map((l: unknown) => normalizeLibrary(l))
        .filter((item: LibraryRequirement | null): item is LibraryRequirement =>
          Boolean(item),
        )
    : [];

  const normalized: EnvironmentConfig = {
    version,
    platforms: sortPlatforms(platforms),
    libraries: sortLibraries(libraries),
    devices: [],
  };

  // Note: We no longer auto-rewrite here to avoid race conditions.
  // Use writeEnvironmentConfig() explicitly when you need to persist changes.

  return normalized;
}

function normalizePlatform(input: any): PlatformRequirement | null {
  if (!input) {
    return null;
  }

  if (typeof input === "string") {
    return input.trim() ? { id: input.trim(), version: null } : null;
  }

  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (!id) {
    return null;
  }

  const version =
    typeof input.version === "string" && input.version.trim().length > 0
      ? input.version.trim()
      : null;

  return { id, version };
}

function normalizeLibrary(input: any): LibraryRequirement | null {
  if (!input) {
    return null;
  }

  if (typeof input === "string") {
    return input.trim() ? { name: input.trim(), version: null } : null;
  }

  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) {
    return null;
  }

  const version =
    typeof input.version === "string" && input.version.trim().length > 0
      ? input.version.trim()
      : null;

  return { name, version };
}

function sortPlatforms(
  platforms: PlatformRequirement[],
): PlatformRequirement[] {
  return [...platforms].sort((a, b) => a.id.localeCompare(b.id));
}

function sortLibraries(libraries: LibraryRequirement[]): LibraryRequirement[] {
  return [...libraries].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Sort learned device entries by key for merge-friendly output.
 *
 * @param devices The device entries to sort.
 * @returns A new sorted array.
 */
function sortDevices(devices: DeviceRequirement[]): DeviceRequirement[] {
  return [...devices].sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Collapse duplicate device keys - the LAST entry in file order wins
 * (matches the latest-successful-upload-wins policy).
 *
 * @param devices Parsed device entries in file order.
 * @returns Deduplicated entries.
 */
function dedupeDevices(devices: DeviceRequirement[]): DeviceRequirement[] {
  const map = new Map<string, DeviceRequirement>();
  for (const d of devices) {
    map.set(d.key, d);
  }
  return [...map.values()];
}

/**
 * Render a config as the exact text written to arduino-requirements.txt.
 *
 * @param config The environment configuration to serialise.
 * @returns The file content.
 */
export function serializeConfig(input: EnvironmentConfig): string {
  // Always write sorted entries so the file is stable regardless of the
  // order arduino-cli reports them in (merge-friendly, no spurious diffs).
  const config: EnvironmentConfig = {
    ...input,
    platforms: sortPlatforms([...input.platforms]),
    libraries: sortLibraries([...input.libraries]),
    devices: input.devices ? sortDevices([...input.devices]) : input.devices,
  };
  let output =
    "# Arduino Bridge Configuration\n# This file is automatically generated. Edits are preserved.\n\n";

  if (config.platforms.length > 0) {
    output += "# Platforms\n";
    for (const p of config.platforms) {
      output += `platform ${p.id}${p.version ? " " + p.version : ""}\n`;
    }
    output += "\n";
  }

  if (config.libraries.length > 0) {
    output += "# Libraries\n";
    for (const l of config.libraries) {
      const name = l.name.includes(" ") ? `"${l.name}"` : l.name;
      output += `library ${name}${l.version ? " " + l.version : ""}\n`;
    }
  }

  if (config.devices && config.devices.length > 0) {
    output += "\n# Devices (learned from successful uploads)\n";
    for (const d of config.devices) {
      output += `device ${d.key} ${d.fqbn}\n`;
    }
  }

  return output;
}

async function writeConfigFile(
  configPath: string,
  config: EnvironmentConfig,
): Promise<void> {
  // Use a lock to prevent concurrent writes that can corrupt the file
  const previousLock = writeLock;
  let releaseLock: () => void;
  writeLock = new Promise((resolve) => {
    releaseLock = resolve;
  });

  try {
    await previousLock; // Wait for any previous write to complete
    const serialized = serializeConfig(config);
    await fs.promises.writeFile(configPath, serialized, {
      encoding: "utf8",
      flag: "w",
    });
  } finally {
    releaseLock!();
  }
}
