#!/usr/bin/env bun
// wfrac — CLI for Mitsubishi WF-RAC ("beaver" / Smart M-Air) aircons on the LAN.
//
// One-shot:
//   wfrac discover [--unicast <ip>[,<ip>...]] [--timeout <ms>] [--json]
//   wfrac status [target|all] [--json] [--pretty|--plain]
//   wfrac device-info <target> [--json]
//   wfrac on|off <target>
//   wfrac temp <target> <celsius>
//   wfrac mode <target> <auto|cool|heat|dry|fan>
//   wfrac fan <target> <auto|1|2|3|4>
//   wfrac devices [--json]
//   wfrac config show|path|add <name> <ip> [--probe]|remove <name>|rename <old> <new> [--json]
//   wfrac setup [--name <name> --ip <ip>]
// Interactive:
//   wfrac                  (on a TTY: REPL; otherwise help)
//   wfrac repl
//
// <target>: IPv4, a configured device name, or an airconId/MAC.
// Output: pretty on a TTY, plain when piped, JSON with --json.

import {
  WfracClient,
  configuredTargets,
  configSummary,
  discover,
  loadIdentity,
  removeDevice,
  renameDevice,
  resolveTarget,
  upsertDevice,
  type Status,
} from "./client.ts";
import { MODE_INDEX, type Mode, type StateChanges } from "./blob.ts";

interface Opts {
  json: boolean;
  pretty: boolean; // forced --pretty
  plain: boolean; // forced --plain
}
interface Ctx {
  opts: Opts;
  interactive: boolean;
  reader?: LineReader;
  defaultTarget?: string;
}

const isTtyOut = (process.stdout as any).isTTY === true;
const isTtyIn = (process.stdin as any).isTTY === true;

function colorOn(opts: Opts): boolean {
  return !opts.json && !opts.plain && !process.env.NO_COLOR && isTtyOut;
}
function prettyOn(opts: Opts): boolean {
  return !opts.json && !opts.plain && (opts.pretty || isTtyOut);
}
function paint(opts: Opts, s: string, code: string): string {
  return colorOn(opts) ? `\x1b[${code}m${s}\x1b[0m` : s;
}

const MODE_ICON: Record<string, string> = {
  cool: "❄",
  heat: "🔥",
  dry: "💧",
  fan: "🌀",
  auto: "🔄",
};

function fmtTemp(v: number | null | undefined): string {
  return v === null || v === undefined ? "?" : `${v.toFixed(1)}°C`;
}
function fmtInt(v: number | null | undefined): string {
  return v === null || v === undefined ? "?" : `${v}°C`;
}

function statusPayload(label: string, ip: string, s: Status, extra: Record<string, unknown> = {}) {
  return {
    target: label,
    ip,
    operation: s.operation ? "on" : "off",
    mode: s.mode,
    presetTempC: s.presetTempC,
    indoorTempC: s.indoorTempC,
    outdoorTempC: s.outdoorTempC,
    fan: s.fan,
    vaneUD: s.vaneUD,
    swingUD: s.swingUD,
    compressorDemand: s.compressorDemand,
    defrost: s.defrost,
    errorCode: s.errorCode,
    energyKwhThisRun: s.energyKwhThisRun,
    ledStat: s.ledStat,
    firmType: s.firmType,
    wirelessFirmVer: s.wirelessFirmVer,
    mcuFirmVer: s.mcuFirmVer,
    timezone: s.timezone,
    expires: s.expires,
    ...extra,
  };
}

function printStatus(
  label: string,
  ip: string,
  s: Status,
  opts: Opts,
  extra: Record<string, unknown> = {},
) {
  if (opts.json) {
    console.log(JSON.stringify(statusPayload(label, ip, s, extra), null, 2));
    return;
  }
  if (prettyOn(opts)) {
    const key = (k: string) => paint(opts, k.padEnd(11), "90");
    const pow = s.operation ? paint(opts, "ON", "1;32") : paint(opts, "OFF", "2");
    console.log(paint(opts, `${label} (${ip})`, "1"));
    console.log(`  ${key("Power")}${pow}`);
    console.log(`  ${key("Mode")}${MODE_ICON[s.mode] ?? ""} ${s.mode}`);
    console.log(`  ${key("Setpoint")}${paint(opts, fmtTemp(s.presetTempC), "36")}`);
    console.log(
      `  ${key("Indoor")}${paint(opts, fmtTemp(s.indoorTempC), "36")}   ${key("Outdoor")}${fmtTemp(s.outdoorTempC)}`,
    );
    console.log(
      `  ${key("Fan")}${s.fan}   Compressor ${s.compressorDemand ? paint(opts, "on", "32") : "off"}`,
    );
    console.log(
      `  ${key("Firmware")}${s.firmType ?? "?"} ${s.wirelessFirmVer ?? "?"}/${s.mcuFirmVer ?? "?"}   Error ${s.errorCode === 0 ? "0" : paint(opts, String(s.errorCode), "31")}`,
    );
    return;
  }
  const onoff = s.operation ? "ON" : "OFF";
  console.log(
    `${label} (${ip})  ${onoff}  mode=${s.mode} preset=${fmtInt(s.presetTempC)} ` +
      `indoor=${fmtTemp(s.indoorTempC)} outdoor=${fmtTemp(s.outdoorTempC)} fan=${s.fan} ` +
      `compressor=${s.compressorDemand ? "on" : "off"} error=${s.errorCode}` +
      (s.firmType ? ` firm=${s.firmType}/${s.wirelessFirmVer ?? "?"}/${s.mcuFirmVer ?? "?"}` : ""),
  );
}

// ---------- line input (REPL / wizard) ----------

class LineReader {
  private queue: string[] = [];
  private waiters: Array<(l: string | null) => void> = [];
  private buf = "";
  private ended = false;
  private started = false;
  private cancelFn: (() => void) | null = null;

  constructor(private input: any = (globalThis as any).Bun?.stdin?.stream?.() ?? process.stdin) {}

  private push(line: string) {
    const w = this.waiters.shift();
    if (w) w(line);
    else this.queue.push(line);
  }

  private feed(chunk: Uint8Array) {
    this.buf += new TextDecoder().decode(chunk, { stream: true });
    let idx: number;
    while ((idx = this.buf.indexOf("\n")) >= 0) {
      this.push(this.buf.slice(0, idx).replace(/\r$/, ""));
      this.buf = this.buf.slice(idx + 1);
    }
  }

  private start() {
    if (this.started) return;
    this.started = true;
    void (async () => {
      try {
        if (typeof this.input?.getReader === "function") {
          const rdr = this.input.getReader();
          this.cancelFn = () => {
            rdr.cancel().catch(() => {});
          };
          for (;;) {
            const { done, value } = await rdr.read();
            if (done) break;
            if (value) this.feed(value);
          }
        } else {
          for await (const chunk of this.input) this.feed(chunk as Uint8Array);
        }
      } catch {}
      if (this.buf) this.push(this.buf);
      this.ended = true;
      for (const w of this.waiters.splice(0)) w(null);
    })();
  }

  async question(prompt: string): Promise<string | null> {
    this.start();
    process.stdout.write(prompt);
    if (this.queue.length) return this.queue.shift()!;
    if (this.ended) return null;
    return new Promise((res) => this.waiters.push(res));
  }

  close() {
    this.ended = true;
    try {
      this.cancelFn?.();
    } catch {}
    try {
      (this.input as any)?.destroy?.();
    } catch {}
    for (const w of this.waiters.splice(0)) w(null);
  }
}

function tokenize(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inS = false,
    inD = false,
    esc = false,
    has = false;
  for (const ch of line) {
    if (esc) {
      cur += ch;
      esc = false;
      has = true;
      continue;
    }
    if (ch === "\\" && !inS) {
      esc = true;
      continue;
    }
    if (ch === '"' && !inS) {
      inD = !inD;
      has = true;
      continue;
    }
    if (ch === "'" && !inD) {
      inS = !inS;
      has = true;
      continue;
    }
    if (/\s/.test(ch) && !inS && !inD) {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
      continue;
    }
    cur += ch;
    has = true;
  }
  if (has || cur) out.push(cur);
  return out;
}

function extractOpts(args: string[]): { argv: string[]; opts: Opts } {
  const opts: Opts = { json: false, pretty: false, plain: false };
  const argv: string[] = [];
  for (const a of args) {
    if (a === "--json") opts.json = true;
    else if (a === "--pretty") opts.pretty = true;
    else if (a === "--plain") opts.plain = true;
    else argv.push(a);
  }
  return { argv, opts };
}

function optValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function isIpv4(s: string): boolean {
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(s) && s.split(".").every((p) => Number(p) <= 255);
}

// ---------- target resolution with interactive fallback ----------

async function targetArg(
  arg: string | undefined,
  ctx: Ctx,
  interactivePrompt = true,
): Promise<string> {
  if (arg) return arg;
  if (ctx.defaultTarget) return ctx.defaultTarget;
  if (ctx.interactive && ctx.reader && interactivePrompt) {
    const targets = await configuredTargets();
    if (targets.length === 1) return targets[0].name ?? targets[0].ip;
    if (targets.length > 1) {
      console.log("Devices:");
      targets.forEach((t, i) => console.log(`  ${i + 1}) ${t.name ?? t.ip} (${t.ip})`));
      for (;;) {
        const ans = await ctx.reader.question(`Select device [1..${targets.length}]: `);
        if (ans === null) throw new Error("cancelled");
        const n = Number(ans.trim());
        if (Number.isInteger(n) && n >= 1 && n <= targets.length) {
          ctx.defaultTarget = targets[n - 1].name ?? targets[n - 1].ip;
          return ctx.defaultTarget;
        }
        console.log("Please enter a number from the list.");
      }
    }
  }
  throw new Error("no target given (pass an IP, a configured device name, or use `use <device>`)");
}

// ---------- setup wizard ----------

async function setupWizard(ctx: Ctx, preseed?: { name?: string; ip?: string }): Promise<string[]> {
  const ask = async (p: string): Promise<string | null> => {
    if (!ctx.reader)
      throw new Error("setup needs a terminal (or use setup --name <name> --ip <ip>)");
    return ctx.reader.question(p);
  };
  const client = new WfracClient(await loadIdentity());
  const added: string[] = [];
  for (;;) {
    // Existing devices first: rename in place rather than re-adding a duplicate.
    if (!preseed) {
      const existing = await configuredTargets();
      if (existing.length) {
        console.log("Configured devices:");
        existing.forEach((t, i) => console.log(`  ${i + 1}) ${t.name ?? t.ip} (${t.ip})`));
        const choice = await ask(
          "Enter a number to rename, Enter to add a new device, or q to finish: ",
        );
        if (choice === null || /^q(uit)?$/i.test(choice.trim())) break;
        const n = Number(choice.trim());
        if (Number.isInteger(n) && n >= 1 && n <= existing.length) {
          const oldName = existing[n - 1].name ?? existing[n - 1].ip;
          const a = await ask(`New name for '${oldName}' [keep]: `);
          if (a === null) break;
          const newName = a.trim();
          if (newName && newName !== oldName) {
            await renameDevice(oldName, newName);
            console.log(`Renamed '${oldName}' -> '${newName}'`);
            added.push(newName);
          } else {
            console.log(`Kept '${oldName}'`);
          }
          continue;
        }
        // Empty / non-number: fall through to the add-new-device flow.
      }
    }
    let name = preseed?.name;
    let ip = preseed?.ip;
    preseed = undefined;
    if (!name) {
      const a = await ask(`Device name [unit-${added.length + 1}]: `);
      if (a === null) break;
      name = a.trim() || `unit-${added.length + 1}`;
    }
    if (!ip) {
      for (let tries = 0; tries < 3 && !ip; tries++) {
        const a = await ask("IP address: ");
        if (a === null) break;
        if (isIpv4(a.trim())) ip = a.trim();
        else console.log("That doesn't look like an IPv4 address, try again.");
      }
      if (!ip) break;
    }
    let airconId: string | undefined;
    try {
      const info = await client.deviceInfo(ip);
      airconId = info.airconId;
      const st = await client.status(ip, airconId);
      console.log(
        `Detected ${info.airconId} — ${st.operation ? "ON" : "OFF"}, ${st.mode}, indoor ${fmtTemp(st.indoorTempC)}, outdoor ${fmtTemp(st.outdoorTempC)}`,
      );
    } catch (e) {
      console.log(`Probe failed: ${e instanceof Error ? e.message : String(e)}`);
      const a = await ask("Save anyway? [y/N]: ");
      if (!a || !/^y/i.test(a.trim())) break;
    }
    const { replaced } = await upsertDevice(name, ip, airconId);
    added.push(name);
    console.log(`Saved '${name}' -> ${ip} in config`);
    for (const old of replaced) console.log(`(renamed existing '${old}' for same device)`);
    // Loop back to the menu: rename another, add another, or q to finish.
  }
  return added;
}

// ---------- command execution ----------

async function execute(argv: string[], ctx: Ctx): Promise<void> {
  const { opts } = ctx;
  const [command, ...args] = argv;

  if (!command || command === "help") {
    console.log(HELP);
    return;
  }

  if (command === "discover") {
    const unicast = optValue(args, "--unicast")
      ?.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const timeoutMs = Number(optValue(args, "--timeout") ?? 4000);
    const found = await discover({ timeoutMs, unicastIps: unicast });
    if (opts.json) {
      console.log(JSON.stringify(found, null, 2));
    } else if (found.length === 0) {
      console.log(
        "no _beaver._tcp devices found (multicast may be blocked on this network; try --unicast <ip>)",
      );
    } else {
      for (const d of found) {
        console.log(`${paint(opts, d.airconId, "1")}  ${d.ip ?? "?"}:${d.port}  ${d.host}`);
      }
    }
    return;
  }

  if (command === "setup") {
    const name = optValue(args, "--name");
    const ip = optValue(args, "--ip");
    const client = new WfracClient(await loadIdentity());
    let added: string[];
    let localReader: LineReader | undefined;
    if (name || ip) {
      if (!name || !ip) throw new Error("setup flags need both --name and --ip");
      if (!isIpv4(ip)) throw new Error(`'${ip}' is not a valid IPv4 address`);
      let airconId: string | undefined;
      let probeError: string | undefined;
      try {
        airconId = (await client.deviceInfo(ip)).airconId;
        await client.status(ip, airconId);
      } catch (e) {
        probeError = e instanceof Error ? e.message : String(e);
      }
      const { replaced } = await upsertDevice(name, ip, airconId);
      added = [name];
      if (opts.json) {
        console.log(
          JSON.stringify(
            {
              added: [
                { name, ip, airconId: airconId ?? null, probeError: probeError ?? null, replaced },
              ],
            },
            null,
            2,
          ),
        );
      } else {
        console.log(
          `Saved '${name}' -> ${ip}${airconId ? ` (${airconId})` : ""}` +
            (probeError ? ` — warning: probe failed: ${probeError}` : "") +
            (replaced.length ? ` (renamed existing: ${replaced.join(", ")})` : ""),
        );
      }
      return;
    }
    if (!ctx.reader) {
      localReader = new LineReader();
      ctx = { ...ctx, reader: localReader, interactive: true };
    }
    try {
      added = await setupWizard(ctx);
    } finally {
      localReader?.close();
    }
    if (opts.json) {
      console.log(JSON.stringify({ added }, null, 2));
    } else if (added.length) {
      console.log(`Setup complete: ${added.join(", ")}. Try: wfrac status all`);
    } else {
      console.log("Setup cancelled, nothing saved.");
    }
    return;
  }

  if (command === "config") {
    const sub = args[0] ?? "show";
    if (sub === "path") {
      const { configPath } = await import("./client.ts");
      if (opts.json) console.log(JSON.stringify({ configPath: configPath() }, null, 2));
      else console.log(configPath());
      return;
    }
    if (sub === "show") {
      const summary = await configSummary();
      if (opts.json) {
        console.log(JSON.stringify(summary, null, 2));
      } else if (prettyOn(opts)) {
        console.log(paint(opts, "Configuration", "1"));
        console.log(`  Config file  ${summary.configPath}`);
        console.log(`  Client file  ${summary.clientPath}`);
        console.log(`  Device ID    ${summary.deviceId ?? "(created on first use)"}`);
        const entries = Object.entries(summary.devices);
        console.log(`  Devices (${entries.length})`);
        for (const [name, d] of entries) {
          console.log(
            `    ${paint(opts, name, "1")} -> ${d.ip ?? "?"}${d.airconId ? ` (${d.airconId})` : ""}`,
          );
        }
        if (!entries.length) console.log("    (none — run `wfrac setup`)");
      } else {
        console.log(`config: ${summary.configPath}`);
        console.log(`deviceId: ${summary.deviceId ?? "(none yet)"}`);
        for (const [name, d] of Object.entries(summary.devices)) {
          console.log(`  ${name} -> ${d.ip ?? "?"}`);
        }
      }
      return;
    }
    if (sub === "add") {
      // Name may contain spaces ("Living Room"): ip is the last non-flag arg.
      const rest = args.slice(1).filter((a) => a !== "--probe");
      const ip = rest[rest.length - 1];
      const name = rest.slice(0, -1).join(" ").trim();
      if (!name || !ip) throw new Error("usage: config add <name> <ip> [--probe]");
      if (name.startsWith("-")) throw new Error(`invalid device name '${name}'`);
      if (!isIpv4(ip)) throw new Error(`'${ip}' is not a valid IPv4 address`);
      let airconId: string | undefined;
      if (args.includes("--probe")) {
        const client = new WfracClient(await loadIdentity());
        airconId = (await client.deviceInfo(ip)).airconId;
      }
      const { replaced } = await upsertDevice(name, ip, airconId);
      if (opts.json)
        console.log(
          JSON.stringify({ added: { name, ip, airconId: airconId ?? null, replaced } }, null, 2),
        );
      else
        console.log(
          `Added '${name}' -> ${ip}` +
            (replaced.length ? ` (renamed existing: ${replaced.join(", ")})` : ""),
        );
      return;
    }
    if (sub === "remove") {
      const name = args.slice(1).join(" ").trim();
      if (!name) throw new Error("usage: config remove <name>");
      if (!(await removeDevice(name))) throw new Error(`no device named '${name}' in config`);
      if (opts.json) console.log(JSON.stringify({ removed: name }, null, 2));
      else console.log(`Removed '${name}'`);
      return;
    }
    if (sub === "rename") {
      const [, oldName, newName] = args;
      if (!oldName || !newName) throw new Error("usage: config rename <old> <new>");
      await renameDevice(oldName, newName);
      if (opts.json)
        console.log(JSON.stringify({ renamed: { from: oldName, to: newName } }, null, 2));
      else console.log(`Renamed '${oldName}' -> '${newName}'`);
      return;
    }
    throw new Error(`unknown config subcommand '${sub}' (show|path|add|remove|rename)`);
  }

  if (command === "devices") {
    const summary = await configSummary();
    const list = Object.entries(summary.devices).map(([name, d]) => ({
      name,
      ip: d.ip ?? summary.cache[name]?.ip ?? null,
      airconId: d.airconId ?? null,
    }));
    if (opts.json) console.log(JSON.stringify({ devices: list }, null, 2));
    else if (!list.length) console.log("No devices configured — run `wfrac setup`");
    else
      for (const d of list)
        console.log(
          `${paint(opts, d.name, "1")}  ${d.ip ?? "?"}${d.airconId ? `  ${d.airconId}` : ""}`,
        );
    return;
  }

  if (command === "use") {
    const t = await targetArg(args.join(" ") || undefined, { ...ctx, interactive: false });
    ctx.defaultTarget = t;
    console.log(`Current device: ${t}`);
    return;
  }

  const client = new WfracClient(await loadIdentity());

  if (command === "status") {
    const target = args.join(" ") || undefined;
    if (!target || target === "all") {
      let targets = await configuredTargets();
      if (targets.length === 0) {
        const found = await discover({ timeoutMs: 4000 });
        targets = found.filter((d) => d.ip).map((d) => ({ ip: d.ip!, airconId: d.airconId }));
      }
      if (targets.length === 0)
        throw new Error("no configured or discovered devices (see: wfrac discover)");
      if (opts.json) {
        const payloads = [];
        for (const t of targets) {
          payloads.push(statusPayload(t.name ?? t.ip, t.ip, await client.status(t.ip, t.airconId)));
        }
        console.log(JSON.stringify(payloads, null, 2));
        return;
      }
      for (const t of targets) {
        const label = t.name ?? t.ip;
        printStatus(label, t.ip, await client.status(t.ip, t.airconId), opts);
        if (prettyOn(opts)) console.log("");
      }
      return;
    }
    const t = await resolveTarget(target);
    printStatus(t.name ?? target, t.ip, await client.status(t.ip, t.airconId), opts);
    return;
  }

  if (command === "device-info") {
    const targetStr = args.join(" ") || undefined;
    const t = await resolveTarget(await targetArg(targetStr, ctx));
    const info = await client.deviceInfo(t.ip);
    if (opts.json)
      console.log(JSON.stringify({ target: t.name ?? targetStr, ip: t.ip, ...info }, null, 2));
    else
      console.log(
        `${t.name ?? targetStr} (${t.ip})  airconId=${info.airconId} mac=${info.macAddress ?? "?"} apMode=${info.apMode ?? "?"}`,
      );
    return;
  }

  const writeCommands = ["on", "off", "temp", "mode", "fan"];
  if (writeCommands.includes(command)) {
    // Device names may contain spaces: on/off take the whole remainder as
    // the target; temp/mode/fan take the last arg as the value.
    let targetStr: string | undefined;
    let value: string | undefined;
    if (command === "on" || command === "off") {
      targetStr = args.join(" ") || undefined;
    } else if (args.length >= 2) {
      value = args[args.length - 1];
      targetStr = args.slice(0, -1).join(" ");
    } else if (args.length === 1 && ctx.defaultTarget) {
      value = args[0];
    } else if (args.length === 1) {
      targetStr = args[0];
    }
    const target = await targetArg(targetStr, ctx);
    const t = await resolveTarget(target);
    if (
      value === undefined &&
      command !== "on" &&
      command !== "off" &&
      ctx.interactive &&
      ctx.reader
    ) {
      value = (await ctx.reader.question(`${command} value: `)) ?? undefined;
    }
    const changes: StateChanges = {};
    if (command === "on") changes.operation = true;
    else if (command === "off") changes.operation = false;
    else if (command === "temp") {
      const v = Number(value);
      if (!Number.isFinite(v) || v < 16 || v > 31)
        throw new Error("temp needs a value in °C (16..31)");
      changes.presetTempC = v;
    } else if (command === "mode") {
      if (!(value in MODE_INDEX)) throw new Error("mode must be one of: auto dry cool fan heat");
      changes.mode = value as Mode;
    } else if (command === "fan") {
      if (!["auto", "1", "2", "3", "4"].includes(value ?? ""))
        throw new Error("fan must be auto|1|2|3|4");
      changes.fan = value;
    }
    const after = await client.setState(t.ip, changes, t.airconId);
    printStatus(t.name ?? target, t.ip, after, opts, { applied: command });
    return;
  }

  throw new Error(`unknown command '${command}'\n\n${HELP}`);
}

// ---------- REPL ----------

async function repl(reader: LineReader, ctx: Ctx): Promise<void> {
  ctx.interactive = true;
  ctx.reader = reader;
  console.log(
    "wfrac interactive — commands: status, on, off, temp, mode, fan, discover, devices, setup, config, use, help, quit",
  );
  try {
    await execute(["status", "all"], ctx);
  } catch (e) {
    console.log(`(initial status failed: ${e instanceof Error ? e.message : String(e)})`);
  }
  for (;;) {
    const line = await reader.question("wfrac> ");
    if (line === null) break;
    const trimmed = line.trim();
    if (!trimmed) continue;
    const tokens = tokenize(trimmed);
    if (tokens[0] === "quit" || tokens[0] === "exit") break;
    // --json etc. typed in REPL are stripped; interactive stays human/pretty
    const argv = tokens.filter((a) => a !== "--json" && a !== "--pretty" && a !== "--plain");
    if (!argv.length) continue;
    if (argv[0] === "clear") {
      process.stdout.write("\x1b[2J\x1b[H");
      continue;
    }
    try {
      await execute(argv, ctx);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(paint(ctx.opts, `error: ${msg}`, "31"));
    }
  }
  console.log("bye");
}

const HELP = `wfrac — WF-RAC (Smart M-Air / beaver) LAN CLI

usage:
  wfrac discover [--unicast <ip>[,<ip>...]] [--timeout <ms>] [--json]
  wfrac status [target|all] [--json] [--pretty|--plain]
  wfrac device-info <target> [--json]
  wfrac on|off <target>
  wfrac temp <target> <celsius>
  wfrac mode <target> <auto|cool|heat|dry|fan>
  wfrac fan <target> <auto|1|2|3|4>
  wfrac devices [--json]
  wfrac config show|path|add <name> <ip> [--probe]|remove <name>|rename <old> <new> [--json]
  wfrac setup [--name <name> --ip <ip>]

Run with no arguments on a terminal for interactive mode (or: wfrac repl).
<target>: IPv4 address, a name from ~/.config/wfrac-cli/config.json,
          or an airconId/MAC. Writes verify with a follow-up status poll.
Output: pretty on a TTY, plain when piped, JSON with --json (errors as JSON on stderr).
env: WFRAC_HOME overrides the config dir (default ~/.config/wfrac-cli), NO_COLOR disables colour.`;

// ---------- entrypoint ----------

async function main(): Promise<void> {
  const { argv, opts } = extractOpts(process.argv.slice(2));
  const ctx: Ctx = { opts, interactive: false };

  if (argv.length === 0) {
    if (isTtyIn && !opts.json) {
      const reader = new LineReader();
      try {
        await repl(reader, ctx);
      } finally {
        reader.close();
      }
      return;
    }
    console.log(HELP);
    return;
  }

  const [command] = argv;
  if ((command === "repl" || command === "interactive") && !opts.json) {
    const reader = new LineReader();
    try {
      await repl(reader, ctx);
    } finally {
      reader.close();
    }
    return;
  }

  try {
    await execute(argv, ctx);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (opts.json) console.error(JSON.stringify({ error: msg }));
    else console.error(paint(opts, `error: ${msg}`, "31"));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
