// WF-RAC LAN client: config/identity handling, HTTP calls to port 51443,
// target resolution (IP / configured name / airconId-or-MAC via discovery).

import { join } from "node:path";
import { homedir } from "node:os";
import { chmodSync, mkdirSync } from "node:fs";
import {
  base64ToBlob,
  blobToBase64,
  buildSetBlob,
  decodeBlob,
  type DecodedState,
  type StateChanges,
} from "./blob.ts";
import { discover, type DiscoveredDevice } from "./mdns.ts";

export const WF_PORT = 51443;
const MIN_INTERVAL_MS = 1100; // module is single-threaded; >=1s between requests

export function configDir(): string {
  return process.env.WFRAC_HOME ?? join(homedir(), ".config", "wfrac-cli");
}

interface ClientIdentity {
  deviceId: string;
  operatorId: string; // UUID used for read calls (apiVer 1.0)
}

interface DeviceConfig {
  ip?: string;
  airconId?: string;
}

interface ConfigFile {
  devices?: Record<string, DeviceConfig>;
}

interface CacheEntry {
  ip?: string;
  airconId?: string;
  macAddress?: string;
  apMode?: number;
}

interface CacheFile {
  byIp?: Record<string, CacheEntry>;
  byAirconId?: Record<string, CacheEntry>;
}

async function readJson<T>(path: string): Promise<T | null> {
  const f = Bun.file(path);
  if (!(await f.exists())) return null;
  return (await f.json()) as T;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await Bun.write(path, JSON.stringify(value, null, 2) + "\n");
}

export async function loadIdentity(): Promise<ClientIdentity> {
  const path = join(configDir(), "client.json");
  const existing = await readJson<ClientIdentity>(path);
  if (existing?.deviceId && existing?.operatorId) return existing;
  const identity: ClientIdentity = {
    deviceId: `bun-wfrac-${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
    operatorId: crypto.randomUUID(),
  };
  await ensureConfigDir();
  await Bun.write(path, JSON.stringify(identity, null, 2) + "\n").catch(() => {});
  try {
    chmodSync(path, 0o600);
  } catch {}
  return identity;
}

export async function loadConfig(): Promise<ConfigFile> {
  return (await readJson<ConfigFile>(configPath())) ?? {};
}

export function configPath(): string {
  return join(configDir(), "config.json");
}

export function clientPath(): string {
  return join(configDir(), "client.json");
}

export function cachePath(): string {
  return join(configDir(), "cache.json");
}

export async function ensureConfigDir(): Promise<void> {
  mkdirSync(configDir(), { recursive: true });
}

export async function saveConfig(config: ConfigFile): Promise<void> {
  await ensureConfigDir();
  // Invariant: the file can never contain two names for the same unit
  // (same IP or airconId). Collapse before writing, every write path.
  const { config: collapsed } = collapseDuplicateDevices(config);
  await writeJson(configPath(), collapsed);
}

/**
 * Collapse config entries that point at the same physical unit (same IP or
 * same airconId), keeping the last-defined name for each unit. Used by
 * saveConfig so duplicates can never be written through the tool.
 */
export function collapseDuplicateDevices(config: ConfigFile): {
  config: ConfigFile;
  removed: string[];
} {
  const result: Record<string, DeviceConfig> = {};
  const keep = new Map<string, string>();
  const removed: string[] = [];
  for (const [name, dev] of Object.entries(config.devices ?? {})) {
    const keys = [
      dev.ip ? `ip:${dev.ip}` : null,
      dev.airconId ? `id:${normalizeId(dev.airconId)}` : null,
    ].filter((k): k is string => k !== null);
    const dupNames = new Set<string>();
    for (const k of keys) {
      const prior = keep.get(k);
      if (prior && prior !== name) dupNames.add(prior);
    }
    for (const dup of dupNames) {
      delete result[dup];
      removed.push(dup);
      for (const [k, v] of [...keep]) if (v === dup) keep.delete(k);
    }
    result[name] = dev;
    for (const k of keys) keep.set(k, name);
  }
  return { config: { ...config, devices: result }, removed };
}

export async function upsertDevice(
  name: string,
  ip: string,
  airconId?: string,
): Promise<{ config: ConfigFile; replaced: string[] }> {
  const config = await loadConfig();
  config.devices ??= {};
  // Same physical unit already configured under another name (same IP or
  // airconId)? Rename/replace that entry instead of duplicating the device.
  const replaced: string[] = [];
  for (const [existing, dev] of Object.entries(config.devices)) {
    if (existing === name) continue;
    const sameIp = dev.ip === ip;
    const sameId =
      airconId !== undefined &&
      dev.airconId !== undefined &&
      normalizeId(dev.airconId) === normalizeId(airconId);
    if (sameIp || sameId) {
      delete config.devices[existing];
      replaced.push(existing);
    }
  }
  config.devices[name] = { ip, ...(airconId ? { airconId } : {}) };
  await saveConfig(config);
  return { config, replaced };
}

export async function removeDevice(name: string): Promise<boolean> {
  const config = await loadConfig();
  if (!config.devices?.[name]) return false;
  delete config.devices[name];
  await saveConfig(config);
  return true;
}

export async function renameDevice(oldName: string, newName: string): Promise<void> {
  const config = await loadConfig();
  if (!config.devices?.[oldName]) throw new Error(`no device named '${oldName}' in config`);
  if (config.devices[newName]) throw new Error(`device '${newName}' already exists in config`);
  config.devices[newName] = config.devices[oldName];
  delete config.devices[oldName];
  await saveConfig(config);
}

export async function configSummary() {
  const [config, cache, identity] = await Promise.all([
    loadConfig(),
    loadCache(),
    readJson<ClientIdentity>(clientPath()),
  ]);
  return {
    configPath: configPath(),
    clientPath: clientPath(),
    cachePath: cachePath(),
    configDir: configDir(),
    deviceId: identity?.deviceId ?? null,
    devices: config.devices ?? {},
    cache: cache.byIp ?? {},
  };
}

async function loadCache(): Promise<CacheFile> {
  return (
    (await readJson<CacheFile>(join(configDir(), "cache.json"))) ?? { byIp: {}, byAirconId: {} }
  );
}

async function saveCache(cache: CacheFile): Promise<void> {
  try {
    await ensureConfigDir();
    await writeJson(cachePath(), cache);
  } catch {}
}

export interface ResolvedTarget {
  ip: string;
  airconId?: string;
  name?: string;
}

function isIpv4(s: string): boolean {
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(s);
}

function normalizeId(s: string): string {
  return s.replace(/:/g, "").toLowerCase();
}

export async function resolveTarget(arg?: string): Promise<ResolvedTarget> {
  const config = await loadConfig();
  const cache = await loadCache();

  if (arg && isIpv4(arg)) {
    return { ip: arg, airconId: cache.byIp?.[arg]?.airconId };
  }
  if (arg && config.devices?.[arg]) {
    const d = config.devices[arg];
    const ip = d.ip ?? cache.byAirconId?.[normalizeId(d.airconId ?? "")]?.ip;
    if (!ip) throw new Error(`device '${arg}' has no ip in config or cache`);
    return { ip, airconId: d.airconId, name: arg };
  }
  if (arg) {
    const id = normalizeId(arg);
    const cached = cache.byAirconId?.[id];
    if (cached?.ip) return { ip: cached.ip, airconId: id };
    const found = await discover({ timeoutMs: 4000 });
    const hit = found.find((d) => d.airconId === id);
    if (hit?.ip) return { ip: hit.ip, airconId: hit.airconId };
    throw new Error(`target '${arg}' not found (not an IP, config name, or discovered airconId)`);
  }
  const names = Object.keys(config.devices ?? {});
  if (names.length === 1) {
    const d = config.devices![names[0]];
    if (d.ip) return { ip: d.ip, airconId: d.airconId, name: names[0] };
  }
  throw new Error("no target given (pass an IP, a configured device name, or configure devices)");
}

export async function configuredTargets(): Promise<ResolvedTarget[]> {
  // Dedupe in-memory so `status all` never polls the same unit twice,
  // even if the config file still contains duplicate entries.
  const { config } = collapseDuplicateDevices(await loadConfig());
  const out: ResolvedTarget[] = [];
  for (const [name, d] of Object.entries(config.devices ?? {})) {
    if (d.ip) out.push({ ip: d.ip, airconId: d.airconId, name });
  }
  return out;
}

export interface DeviceInfo {
  airconId: string;
  macAddress?: string;
  apMode?: number;
}

export interface Status extends DecodedState {
  firmType?: string;
  wirelessFirmVer?: string;
  mcuFirmVer?: string;
  ledStat?: number;
  timezone?: string;
  updatedBy?: string;
  expires?: number;
}

const lastRequestAt = new Map<string, number>();

async function throttle(host: string): Promise<void> {
  const last = lastRequestAt.get(host) ?? 0;
  const wait = MIN_INTERVAL_MS - (Date.now() - last);
  if (wait > 0) await Bun.sleep(wait);
  lastRequestAt.set(host, Date.now());
}

export class WfracClient {
  constructor(private identity: ClientIdentity) {}

  private async post(
    ip: string,
    command: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, any>> {
    await throttle(ip);
    const url = `http://${ip}:${WF_PORT}/beaver/command/${command}`;
    let resp: Response;
    try {
      resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": "okhttp/5.1.0" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
      });
    } catch (e) {
      throw new Error(`${command} to ${ip} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    const text = await resp.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(
        `${command} to ${ip}: HTTP ${resp.status}, non-JSON body: ${text.slice(0, 120)}`,
      );
    }
    if (resp.status !== 200 || json.result !== 0) {
      throw new Error(
        `${command} to ${ip}: HTTP ${resp.status} result=${json.result} ` +
          `(1/11/12=refused/write-locked, 2=bad request/unknown operator, 20=wrong api format)`,
      );
    }
    return json;
  }

  private envelope(command: string, apiVer: string, operatorId: string) {
    return {
      apiVer,
      command,
      deviceId: this.identity.deviceId,
      operatorId,
      timestamp: Math.floor(Date.now() / 1000),
    };
  }

  async deviceInfo(ip: string): Promise<DeviceInfo> {
    const body = this.envelope("getDeviceInfo", "1.0", this.identity.operatorId);
    const json = await this.post(ip, "getDeviceInfo", body);
    const c = json.contents ?? {};
    const info: DeviceInfo = { airconId: c.airconId, macAddress: c.macAddress, apMode: c.apMode };
    if (info.airconId) {
      const cache = await loadCache();
      cache.byIp ??= {};
      cache.byAirconId ??= {};
      const entry: CacheEntry = { ip, ...info };
      cache.byIp[ip] = entry;
      cache.byAirconId[normalizeId(info.airconId)] = entry;
      await saveCache(cache);
    }
    return info;
  }

  async resolveAirconId(ip: string, known?: string): Promise<string> {
    if (known) return known;
    const cache = await loadCache();
    const cached = cache.byIp?.[ip]?.airconId;
    if (cached) return cached;
    const info = await this.deviceInfo(ip);
    return info.airconId;
  }

  async status(ip: string, knownAirconId?: string): Promise<Status> {
    const airconId = await this.resolveAirconId(ip, knownAirconId);
    const body = {
      ...this.envelope("getAirconStat", "1.0", this.identity.operatorId),
      contents: { airconId },
    };
    const json = await this.post(ip, "getAirconStat", body);
    const c = json.contents ?? {};
    const decoded = decodeBlob(base64ToBlob(c.airconStat));
    return {
      ...decoded,
      firmType: c.firmType,
      wirelessFirmVer: c.wireless?.firmVer,
      mcuFirmVer: c.mcu?.firmVer,
      ledStat: c.ledStat,
      timezone: c.timezone,
      updatedBy: c.updatedBy,
      expires: c.expires,
    };
  }

  /**
   * Apply changes (V2 write format: apiVer 2.0, operatorId = airconId/MAC,
   * opemode 0). Returns verified status after the write.
   */
  async setState(ip: string, changes: StateChanges, knownAirconId?: string): Promise<Status> {
    const airconId = await this.resolveAirconId(ip, knownAirconId);
    // A successful write takes a ~60s exclusive lock keyed by deviceId.
    // If another client (e.g. the phone app) wrote recently, setAirconStat
    // answers result 1/11/12; wait out `expires` and retry with fresh state.
    for (let attempt = 0; ; attempt++) {
      const before = await this.status(ip, airconId);
      const blob = buildSetBlob(before.receiveState, changes);
      const body = {
        ...this.envelope("setAirconStat", "2.0", airconId),
        opemode: 0,
        contents: { airconId, airconStat: blobToBase64(blob) },
      };
      try {
        await this.post(ip, "setAirconStat", body);
        break;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (!/result=(1|11|12)\b/.test(msg) || attempt >= 2) throw e;
        const st = await this.status(ip, airconId).catch(() => null);
        const now = Math.floor(Date.now() / 1000);
        const waitMs =
          st?.expires && st.expires > now
            ? Math.min((st.expires - now + 1) * 1000, 70_000)
            : 12_000;
        console.error(
          `write refused (result 1/11/12), retrying in ${Math.round(waitMs / 1000)}s...`,
        );
        await Bun.sleep(waitMs);
      }
    }
    return this.status(ip, airconId);
  }
}

export { discover, type DiscoveredDevice };
