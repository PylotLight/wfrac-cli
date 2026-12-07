import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collapseDuplicateDevices, loadConfig, saveConfig, upsertDevice } from "../src/client.ts";

let home: string;
let prevHome: string | undefined;

beforeEach(() => {
  prevHome = process.env.WFRAC_HOME;
  home = mkdtempSync(join(tmpdir(), "wfrac-test-"));
  process.env.WFRAC_HOME = home;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.WFRAC_HOME;
  else process.env.WFRAC_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
});

describe("collapseDuplicateDevices", () => {
  test("same IP under two names keeps the last-defined", () => {
    const { config, removed } = collapseDuplicateDevices({
      devices: {
        "unit-1": { ip: "192.0.2.10" },
        "unit-2": { ip: "192.0.2.11" },
        "Living Room": { ip: "192.0.2.10" },
      },
    });
    expect(Object.keys(config.devices ?? {})).toEqual(["unit-2", "Living Room"]);
    expect(removed).toEqual(["unit-1"]);
  });

  test("same airconId under different IPs keeps the last-defined", () => {
    const { config, removed } = collapseDuplicateDevices({
      devices: {
        old: { ip: "192.0.2.10", airconId: "aabbccddeeff" },
        new: { ip: "192.0.2.99", airconId: "AABBCCDDEEFF" },
      },
    });
    expect(Object.keys(config.devices ?? {})).toEqual(["new"]);
    expect(removed).toEqual(["old"]);
  });

  test("distinct devices are untouched", () => {
    const { config, removed } = collapseDuplicateDevices({
      devices: { a: { ip: "192.0.2.10" }, b: { ip: "192.0.2.11" } },
    });
    expect(Object.keys(config.devices ?? {})).toEqual(["a", "b"]);
    expect(removed).toEqual([]);
  });
});

describe("upsertDevice (setup/add path)", () => {
  test("adding a known device under a new name renames instead of duplicating", async () => {
    await upsertDevice("unit-1", "192.0.2.10");
    const { replaced } = await upsertDevice("Living Room", "192.0.2.10", "aabbccddeeff");
    expect(replaced).toEqual(["unit-1"]);
    const config = await loadConfig();
    expect(Object.keys(config.devices ?? {})).toEqual(["Living Room"]);
    expect(config.devices?.["Living Room"]?.airconId).toBe("aabbccddeeff");
  });

  test("saveConfig can never write duplicates", async () => {
    await saveConfig({
      devices: {
        first: { ip: "192.0.2.10" },
        second: { ip: "192.0.2.10" },
      },
    });
    const config = await loadConfig();
    expect(Object.keys(config.devices ?? {})).toEqual(["second"]);
  });
});
