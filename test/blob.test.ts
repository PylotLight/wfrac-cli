import { describe, expect, test } from "bun:test";
import { base64ToBlob, buildSetBlob, crc16Ccitt, decodeBlob, blobToBase64 } from "../src/blob.ts";

// Synthetic device-response blobs (constructed here from a chosen receive
// state — no captured traffic). Receive state: model 1, cool, preset 24°C,
// indoor raw 145 (21.5°C), fan auto; trailer segments report indoor raw 145,
// outdoor raw 180 (22.2°C) and energy 3 x 0.25 kWh.
function responseBlob(operationOn: boolean): Uint8Array {
  const cmdState = [
    0,
    0,
    operationOn ? 0xeb : 0xea,
    0x8f,
    0xb0,
    0xff,
    0,
    0,
    0,
    0,
    0,
    16,
    139,
    0,
    0,
    0,
    0,
    0,
  ];
  const recvState = [
    0x81,
    0x04,
    operationOn ? 0x49 : 0x48,
    0x07,
    48,
    145,
    0,
    0,
    0x88,
    0,
    0,
    16,
    1,
    0,
    0,
    3,
    128,
    32,
  ];
  const segments = [
    [0x80, 0x20, 145, 255],
    [0x80, 0x10, 180, 255],
    [0x94, 0x10, 3, 0],
  ];
  const block = (state: number[], segs: number[][]): Uint8Array => {
    const body = new Uint8Array(19 + segs.length * 4);
    body.set(state, 0);
    body[18] = segs.length;
    segs.forEach((s, i) => body.set(s, 19 + i * 4));
    const crc = crc16Ccitt(body);
    const out = new Uint8Array(body.length + 2);
    out.set(body, 0);
    out[body.length] = crc & 0xff;
    out[body.length + 1] = (crc >> 8) & 0xff;
    return out;
  };
  const cmd = block(cmdState, [[0xff, 0xff, 0xff, 0xff]]);
  const recv = block(recvState, segments);
  const blob = new Uint8Array(cmd.length + recv.length);
  blob.set(cmd, 0);
  blob.set(recv, cmd.length);
  return blob;
}

describe("crc16Ccitt", () => {
  test("standard CCITT-FALSE check value", () => {
    expect(crc16Ccitt(new TextEncoder().encode("123456789"))).toBe(0x29b1);
  });
});

describe("decodeBlob", () => {
  test("decodes OFF response (temps, preset, mode, energy)", () => {
    const d = decodeBlob(responseBlob(false));
    expect(d.operation).toBe(false);
    expect(d.mode).toBe("cool");
    expect(d.presetTempC).toBe(24);
    expect(d.indoorTempC).toBe(21.5);
    expect(d.outdoorTempC).toBe(22.2);
    expect(d.fan).toBe("auto");
    expect(d.errorCode).toBe(0);
    expect(d.energyKwhThisRun).toBe(0.75);
    expect(d.receiveState).toHaveLength(18);
  });

  test("decodes ON response as operation=true", () => {
    const d = decodeBlob(responseBlob(true));
    expect(d.operation).toBe(true);
    expect(d.mode).toBe("cool");
    expect(d.presetTempC).toBe(24);
  });

  test("base64 round-trip", () => {
    const blob = responseBlob(false);
    expect(Array.from(base64ToBlob(blobToBase64(blob)))).toEqual(Array.from(blob));
  });
});

describe("buildSetBlob", () => {
  const off = decodeBlob(responseBlob(false));

  test("turn-on matches the app command byte (0xeb) and structure", () => {
    const blob = buildSetBlob(off.receiveState, { operation: true });
    expect(blob).toHaveLength(50);
    expect(blob[2]).toBe(0xeb); // power set-bit | power | mode set-bit | cool | swing set-bit...
    expect(blob[4]).toBe(0xb0); // setpoint set-bit | 24.0*2
    expect(blob[5]).toBe(0xff); // leave internal room sensor alone
    expect(blob[11]).toBe(16); // LR auto mask (required, declining otherwise)
    expect(blob[12]).toBe(155); // LR mask 3 | entrust-off 8 | self-clean-operation 144
    // Command block CRC covers first 23 bytes, stored little-endian at 23..24
    const crc = crc16Ccitt(blob.subarray(0, 23));
    expect(blob[23]).toBe(crc & 0xff);
    expect(blob[24]).toBe((crc >> 8) & 0xff);
    // Receive echo block is re-encoded from fields: byte0 = model (no signature bit)
    expect(blob[25]).toBe(1);
    expect(decodeBlob(blob).operation).toBe(true);
  });

  test("turn-off from ON state gives 0xea", () => {
    const on = decodeBlob(responseBlob(true));
    const blob = buildSetBlob(on.receiveState, { operation: false });
    expect(blob[2]).toBe(0xea);
  });

  test("setpoint change sets value+set-bit and preserves power", () => {
    const blob = buildSetBlob(off.receiveState, { presetTempC: 25 });
    expect(blob[4]).toBe(0x80 | 50);
    expect(blob[2] & 0x01).toBe(0); // still off
    // Cool/hot-judge bit carried into command byte 8 (required for acceptance)
    expect(blob[8]).toBe(0x08);
  });

  test("mode change sets mode bits + set-bit", () => {
    const blob = buildSetBlob(off.receiveState, { operation: true, mode: "heat" });
    expect(blob[2] & 0x20).toBe(0x20); // mode set-bit
    expect((blob[2] & 0x1c) >> 2).toBe(4); // heat index
    expect(blob[2] & 0x03).toBe(0x03); // power set-bit + on
  });
});
