// Minimal mDNS discovery for WF-RAC modules (_beaver._tcp.local).
// Sends a PTR query with the QU bit set (unicast responses requested), so no
// multicast-group join is needed. Multicast may not traverse every network
// (e.g. NAT), hence optional unicast queries to specific IPs as a fallback.

export interface DiscoveredDevice {
  airconId: string; // MAC without colons, lowercase (also the mDNS instance)
  host: string; // <mac>.local
  port: number;
  ip: string | null;
  sourceIp: string;
}

const SERVICE = "_beaver._tcp.local";

export function encodeBeaverQuery(qu = true): Buffer {
  const parts = SERVICE.split(".");
  let nameLen = 1;
  for (const p of parts) nameLen += 1 + p.length;
  const buf = Buffer.alloc(12 + nameLen + 4);
  buf.writeUInt16BE(0x1234, 0);
  buf.writeUInt16BE(0, 2); // flags
  buf.writeUInt16BE(1, 4); // qdcount
  let off = 12;
  for (const p of parts) {
    buf[off++] = p.length;
    buf.write(p, off);
    off += p.length;
  }
  buf[off++] = 0;
  buf.writeUInt16BE(12, off);
  off += 2; // PTR
  buf.writeUInt16BE(qu ? 0x8001 : 0x0001, off);
  off += 2; // IN (+QU unicast response)
  return buf.subarray(0, off);
}

function readName(buf: Buffer, start: number): [string, number] {
  const labels: string[] = [];
  let off = start;
  let jumped = false;
  let next = start;
  let jumps = 0;
  for (;;) {
    if (off >= buf.length) throw new Error("dns name out of bounds");
    const len = buf[off];
    if (len === 0) {
      if (!jumped) next = off + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (!jumped) next = off + 2;
      off = ((len & 0x3f) << 8) | buf[off + 1];
      jumped = true;
      if (++jumps > 20) throw new Error("dns compression loop");
      continue;
    }
    off++;
    labels.push(buf.toString("utf8", off, off + len));
    off += len;
  }
  return [labels.join("."), next];
}

interface DnsRecord {
  name: string;
  type: number;
  rdata: Buffer;
  rdlen: number;
  rdataOffset: number;
}

export function parseDnsMessage(buf: Buffer): DnsRecord[] {
  if (buf.length < 12) return [];
  const qd = buf.readUInt16BE(4);
  const an = buf.readUInt16BE(6);
  const ns = buf.readUInt16BE(8);
  const ar = buf.readUInt16BE(10);
  let off = 12;
  for (let i = 0; i < qd; i++) {
    const [, n] = readName(buf, off);
    off = n + 4;
  }
  const records: DnsRecord[] = [];
  for (let i = 0; i < an + ns + ar; i++) {
    if (off >= buf.length) break;
    const [name, n] = readName(buf, off);
    off = n;
    if (off + 10 > buf.length) break;
    const type = buf.readUInt16BE(off);
    // class(2) ttl(4) rdlen(2) at off+2..off+9
    const rdlen = buf.readUInt16BE(off + 8);
    const rdataOffset = off + 10;
    records.push({
      name,
      type,
      rdlen,
      rdataOffset,
      rdata: buf.subarray(rdataOffset, rdataOffset + rdlen),
    });
    off = rdataOffset + rdlen;
  }
  return records;
}

export function devicesFromPacket(buf: Buffer, sourceIp: string): DiscoveredDevice[] {
  let records: DnsRecord[];
  try {
    records = parseDnsMessage(buf);
  } catch {
    return [];
  }
  const byInstance = new Map<string, DiscoveredDevice>();
  const ipByHost = new Map<string, string>();
  for (const r of records) {
    if (r.type === 1 && r.rdata.length === 4) {
      ipByHost.set(r.name.toLowerCase(), [...r.rdata].join("."));
    }
  }
  for (const r of records) {
    if (r.type !== 33) continue; // SRV
    if (!r.name.toLowerCase().endsWith(SERVICE)) continue;
    const instance = r.name.slice(0, r.name.length - SERVICE.length - 1);
    const airconId = instance.toLowerCase();
    const port = r.rdata.readUInt16BE(4);
    let host = "";
    try {
      [host] = readName(buf, r.rdataOffset + 6);
    } catch {
      host = "";
    }
    byInstance.set(airconId, {
      airconId,
      host,
      port,
      ip: ipByHost.get(host.toLowerCase()) ?? null,
      sourceIp,
    });
  }
  // Fall back to the sender's IP when no A record was included.
  for (const d of byInstance.values()) {
    if (!d.ip) d.ip = d.sourceIp;
  }
  return [...byInstance.values()];
}

export async function discover(
  opts: {
    timeoutMs?: number;
    unicastIps?: string[];
  } = {},
): Promise<DiscoveredDevice[]> {
  const timeoutMs = opts.timeoutMs ?? 4000;
  const found = new Map<string, DiscoveredDevice>();
  const socket = await Bun.udpSocket({
    socket: {
      data(_sock: unknown, buf: Buffer, _port: number, addr: string) {
        for (const d of devicesFromPacket(Buffer.from(buf), addr)) {
          found.set(d.airconId, d);
        }
      },
      error(_sock: unknown, err: Error) {
        console.error(`mdns socket error: ${err.message}`);
      },
    },
  });
  try {
    const query = encodeBeaverQuery(true);
    socket.send(query, 5353, "224.0.0.251");
    for (const ip of opts.unicastIps ?? []) {
      socket.send(query, 5353, ip);
    }
    await Bun.sleep(timeoutMs);
  } finally {
    socket.close();
  }
  return [...found.values()].sort((a, b) => a.airconId.localeCompare(b.airconId));
}
