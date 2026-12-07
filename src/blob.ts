// airconStat blob codec for Mitsubishi WF-RAC ("beaver") modules.
//
// Blob = COMMAND block ++ RECEIVE block, each:
//   18B state | 1B segment count | count*4B segments | 2B CRC16-CCITT (LE)
// RECEIVE state is what the unit actually is; COMMAND state is what you want,
// with per-field set-bits (a value without its set-bit is ignored by the unit).
// Layout/firmware behaviour per the blues-sechseck WF-RAC module reference
// (https://github.com/blues-sechseck/Mitsubishi-WF-RAC-Integration/blob/main/docs/wf-rac-module-reference.md)
// and verified byte-for-byte against the pywfrac encoder
// (https://github.com/blues-sechseck/pywfrac).

import { indoorTempList, outdoorTempList } from "./temp_tables.ts";

export type Mode = "auto" | "dry" | "cool" | "fan" | "heat";
export const MODE_INDEX: Record<Mode, number> = {
  auto: 0,
  dry: 1,
  cool: 2,
  fan: 3,
  heat: 4,
};
const MODE_BY_INDEX: Mode[] = ["auto", "dry", "cool", "fan", "heat"];

// Receive-state fan bits (state[3] & 0x0f) <-> human fan setting.
const FAN_FROM_BITS: Record<number, string> = {
  0x07: "auto",
  0x00: "1",
  0x01: "2",
  0x02: "3",
  0x06: "4",
};
export const FAN_TO_BITS: Record<string, number> = {
  auto: 0x07,
  "1": 0x00,
  "2": 0x01,
  "3": 0x02,
  "4": 0x06,
};

/** CRC16-CCITT: poly 0x1021, init 0xFFFF, no reflection, no final XOR. */
export function crc16Ccitt(data: Uint8Array): number {
  let crc = 0xffff;
  for (const b of data) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) {
      crc = (crc & 0x8000) !== 0 ? (crc << 1) ^ 0x1021 : crc << 1;
      crc &= 0xffff;
    }
  }
  return crc;
}

export interface DecodedState {
  operation: boolean;
  mode: Mode;
  presetTempC: number;
  indoorTempC: number | null;
  outdoorTempC: number | null;
  fan: string;
  vaneUD: number;
  swingUD: boolean;
  compressorDemand: boolean;
  defrost: boolean;
  errorCode: number;
  energyKwhThisRun: number | null;
  /** Raw 18-byte RECEIVE state block (for building commands). */
  receiveState: number[];
  /** Raw variable segments from the RECEIVE trailer: [code, sel, op2, op3]. */
  segments: number[][];
  /** Raw blob length. */
  rawLength: number;
}

export function decodeBlob(raw: Uint8Array): DecodedState {
  if (raw.length < 25) throw new Error(`airconStat blob too short (${raw.length}B)`);
  const cmdSegCount = raw[18];
  const rxStart = cmdSegCount * 4 + 21;
  const st = Array.from(raw.subarray(rxStart, rxStart + 18));
  if (st.length < 18 || rxStart + 18 >= raw.length) {
    throw new Error("airconStat blob: RECEIVE block out of bounds");
  }
  const rxSegCount = raw[rxStart + 18];
  const segments: number[][] = [];
  for (let i = 0; i < rxSegCount; i++) {
    const o = rxStart + 19 + i * 4;
    if (o + 4 > raw.length) break;
    segments.push([raw[o], raw[o + 1], raw[o + 2], raw[o + 3]]);
  }

  let indoorRaw: number | null = null;
  let outdoorRaw: number | null = null;
  let energyKwh: number | null = null;
  for (const [code, sel, op2, op3] of segments) {
    if (code === 0x80 && sel === 0x20)
      indoorRaw = op2; // indoor air temp
    else if (code === 0x80 && sel === 0x10)
      outdoorRaw = op2; // outdoor air temp
    else if (code === 0x94) energyKwh = ((op3 << 8) | op2) * 0.25;
  }
  // State byte 5 is the room temp the unit is working with; same raw value
  // as the pushed indoor segment. Prefer the segment, fall back to state.
  const indoor = indoorRaw ?? st[5];

  return {
    operation: (st[2] & 0x03) === 1,
    mode: MODE_BY_INDEX[(st[2] & 0x3c) >> 2] ?? "auto",
    presetTempC: st[4] / 2,
    indoorTempC: indoorTempList[indoor] ?? null,
    outdoorTempC: outdoorRaw !== null ? (outdoorTempList[outdoorRaw] ?? null) : null,
    fan: FAN_FROM_BITS[st[3] & 0x0f] ?? `0x${(st[3] & 0x0f).toString(16)}`,
    vaneUD: (st[3] & 0xf0) >> 4,
    swingUD: (st[2] & 0xc0) === 0x40,
    compressorDemand: (st[9] & 0x02) !== 0,
    defrost: (st[9] & 0x01) !== 0,
    errorCode: st[6],
    energyKwhThisRun: energyKwh,
    receiveState: st,
    segments,
    rawLength: raw.length,
  };
}

function encodeBlock(state18: number[]): Uint8Array {
  // state + segCount=1 + sentinel segment [0xFF,0xFF,0xFF,0xFF] + CRC16 LE
  const body = new Uint8Array(23);
  body.set(state18, 0);
  body[18] = 1;
  body.set([0xff, 0xff, 0xff, 0xff], 19);
  const crc = crc16Ccitt(body);
  const block = new Uint8Array(25);
  block.set(body, 0);
  block[23] = crc & 0xff;
  block[24] = (crc >> 8) & 0xff;
  return block;
}

export interface StateChanges {
  operation?: boolean;
  mode?: Mode;
  presetTempC?: number;
  fan?: string; // "auto" | "1".."4"
}

/**
 * Build a setAirconStat blob (command block + receive echo block, 50B)
 * from the unit's current RECEIVE state, applying only the requested
 * changes with their set-bits. Mirrors the official app's encoding:
 * command[5]=0xFF (leave internal room sensor), read-only bytes zeroed,
 * byte12 keeps current bits plus app set-bits (0x8a).
 */
interface ReceiveFields {
  operation: boolean;
  modeIdx: number; // doc encoding: auto0 dry1 cool2 fan3 heat4 (bits <<2)
  presetTempC: number;
  fan: string;
  windUD: number; // 0 = swing/auto, 1..4 = vane position
  windLR: number; // 0 = auto, 1..7 = vane position
  entrust: boolean;
  coolHotJudge: boolean;
  modelNrRaw: number;
  modelNrGroup: number; // pywfrac grouping: raw5->0, raw3/4/6->2, else index in [0,1,2] or -1
  vacant: boolean;
  selfCleanOperation: boolean;
  selfCleanReset: boolean;
}

const RCV_MODE_BITS: Record<string, number> = { auto: 0, dry: 4, cool: 8, fan: 12, heat: 16 };

function decodeReceiveFields(recv: number[]): ReceiveFields {
  const modelNrRaw = recv[0] & 0x7f;
  let modelNrGroup: number;
  if (modelNrRaw === 5) modelNrGroup = 0;
  else if ([3, 4, 6].includes(modelNrRaw)) modelNrGroup = 2;
  else modelNrGroup = [0, 1, 2].indexOf(modelNrRaw);
  const windUD = (recv[2] & 0xc0) === 0x40 ? 0 : [0, 16, 32, 48].indexOf(recv[3] & 0xf0) + 1;
  const windLR = (recv[12] & 0x03) === 1 ? 0 : [0, 1, 2, 3, 4, 5, 6].indexOf(recv[11] & 0x1f) + 1;
  return {
    operation: (recv[2] & 0x03) === 1,
    modeIdx: (recv[2] & 0x3c) >> 2,
    presetTempC: recv[4] / 2,
    fan: FAN_FROM_BITS[recv[3] & 0x0f] ?? "auto",
    windUD,
    windLR,
    entrust: (recv[12] & 0x0c) === 0x04,
    coolHotJudge: (recv[8] & 0x08) === 0,
    modelNrRaw,
    modelNrGroup,
    vacant: (recv[10] & 0x01) !== 0,
    selfCleanOperation: (recv[15] & 0x01) !== 0,
    selfCleanReset: (recv[10] & 0x04) !== 0,
  };
}

/**
 * Encode the RECEIVE-half echo block the way field-proven clients do:
 * re-encode from decoded fields, crucially with byte0 = modelNrRaw
 * (signature bit stripped). Copying the device's byte0 (0x81) verbatim
 * is rejected by the module with result 12.
 */
function buildReceiveEcho(f: ReceiveFields): number[] {
  const out = new Array<number>(18).fill(0);
  out[5] = 0xff;
  if (f.operation) out[2] |= 0x01;
  const modeName = MODE_BY_INDEX[f.modeIdx] ?? "auto";
  out[2] |= RCV_MODE_BITS[modeName] ?? 0;
  out[3] |= FAN_TO_BITS[f.fan] ?? 0x07;
  if (f.windUD === 0) out[2] |= 64;
  else if (f.windUD >= 2 && f.windUD <= 4) out[3] |= (f.windUD - 1) * 16;
  if (f.windLR === 0) out[12] |= 1;
  else if (f.windLR >= 1 && f.windLR <= 7) out[11] |= f.windLR - 1;
  out[4] |= Math.round(f.presetTempC * 2);
  if (f.entrust) out[12] |= 4;
  if (!f.coolHotJudge) out[8] |= 8;
  out[0] |= f.modelNrRaw;
  if (f.modelNrGroup === 1 && f.vacant) out[10] |= 1;
  if (f.modelNrGroup === 1 || f.modelNrGroup === 2) {
    out[12] |= f.selfCleanOperation ? 144 : 128;
  }
  return out;
}

export function buildSetBlob(currentReceiveState: number[], changes: StateChanges): Uint8Array {
  const recv = currentReceiveState;
  if (recv.length !== 18) throw new Error(`receive state must be 18 bytes, got ${recv.length}`);
  const cmd = new Array<number>(18).fill(0);

  const modeIdx = changes.mode ? MODE_INDEX[changes.mode] : (recv[2] & 0x3c) >> 2;
  const on = changes.operation ?? (recv[2] & 0x03) === 1;
  // DB0: swing value (preserve) | swing set-bit | mode set-bit | mode | power set-bit | power
  cmd[2] = (recv[2] & 0x40) | 0x80 | 0x20 | (modeIdx << 2) | 0x02 | (on ? 0x01 : 0x00);
  // DB1: vane UD position (preserve) | vane set-bit | fan set-bit | fan value
  const fanBits = changes.fan !== undefined ? FAN_TO_BITS[changes.fan] : recv[3] & 0x0f;
  if (fanBits === undefined) throw new Error(`unknown fan setting: ${changes.fan}`);
  cmd[3] = (recv[3] & 0x30) | 0x80 | 0x08 | fanBits;
  // DB2: setpoint set-bit | value (0.5C steps)
  const preset = changes.presetTempC ?? recv[4] / 2;
  cmd[4] = 0x80 | Math.round(preset * 2);
  // DB3: 0xFF = leave the unit's internal room-temperature sensor alone
  cmd[5] = 0xff;
  // DB6 bit3: carry the cool/hot-judge state back. Omitting it (0x00) makes
  // the indoor MCU decline the whole frame (result 12) on this unit, even
  // though the official app's frames have it clear — verified A/B live.
  if ((recv[8] & 0x08) !== 0) cmd[8] |= 0x08;
  // Extended bytes: horizontal vane (LR) masks + entrust + self-clean bits.
  // CMD_WIND_LR_MASKS: LR -> (byte12 mask, byte11 mask). Copying the raw
  // receive bytes here instead is declined by the indoor MCU (result 12).
  const cur = decodeReceiveFields(recv);
  const LR_MASKS: Record<number, [number, number]> = {
    0: [3, 16],
    1: [2, 16],
    2: [2, 17],
    3: [2, 18],
    4: [2, 19],
    5: [2, 20],
    6: [2, 21],
    7: [2, 22],
  };
  const [lrMask12, lrMask11] = LR_MASKS[cur.windLR] ?? LR_MASKS[0];
  cmd[11] |= lrMask11;
  cmd[12] |= lrMask12;
  cmd[12] |= cur.entrust ? 12 : 8;
  if (cur.modelNrGroup === 1 && cur.vacant) cmd[10] |= 1;
  if (cur.modelNrGroup === 1 || cur.modelNrGroup === 2) {
    if (cur.selfCleanReset) cmd[10] |= 4;
    cmd[12] |= cur.selfCleanOperation ? 144 : 128;
  }

  // Receive-half echo: re-encoded from (desired) fields, NOT a verbatim
  // copy of the device state — byte0 must be modelNrRaw (signature stripped).
  const desired: ReceiveFields = {
    ...decodeReceiveFields(recv),
    operation: on,
    modeIdx,
    presetTempC: preset,
    fan: changes.fan ?? decodeReceiveFields(recv).fan,
  };
  const out = new Uint8Array(50);
  out.set(encodeBlock(cmd), 0);
  out.set(encodeBlock(buildReceiveEcho(desired)), 25);
  return out;
}

export function blobToBase64(raw: Uint8Array): string {
  return Buffer.from(raw).toString("base64");
}

export function base64ToBlob(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, "base64"));
}
