<div align="center">

# ❄️ `wfrac`

**Control Mitsubishi WF-RAC air conditioners from your terminal.**
Status, temperatures, and full control over the local network — no cloud, no account, no dependencies.

[![Bun](https://img.shields.io/badge/Bun-%E2%89%A51.1-black?logo=bun)](https://bun.sh)
[![License: MIT](https://img.shields.io/badge/License-MIT-green)](LICENSE)
[![Transport](https://img.shields.io/badge/transport-HTTP%20%7C%20mDNS-blue)](<>)

</div>

> `wfrac` talks directly to WF-RAC WLAN modules (the adapters used by Mitsubishi
> Heavy Industries split systems, sold under names like Smart M-Air) on your
> LAN using their local `_beaver._tcp` protocol. If your phone app can control
> the unit on your home Wi-Fi, `wfrac` can too — locally, instantly, scriptably.

## Features

- **Status at a glance** — power, mode, setpoint, **indoor & outdoor temperatures**, fan, compressor demand, errors, firmware
- **Full control** — on/off, mode (`auto|cool|heat|dry|fan`), setpoint, fan speed — with verified follow-up polls
- **Discovery** — mDNS (`_beaver._tcp.local`) plus unicast fallback
- **Interactive REPL** — run `wfrac` on a terminal: device picker, value prompts, built-in setup wizard
- **Setup & config in-tool** — name your rooms/units once, address them forever
- **Pretty, plain, or JSON output** — coloured blocks on a TTY, one-liners when piped, single JSON documents for other tools
- **Protocol-correct writes** — proper command encoding (set-bits, CRC16, V2 account format), ≥1.1s request spacing, 60s write-lock aware retries
- **Pure Bun** — one runtime, zero npm dependencies

## Quick start

Requires [Bun](https://bun.sh) ≥ 1.1 and a WF-RAC unit on the same network.

```bash
git clone https://github.com/PylotLight/wfrac-cli.git
cd wfrac-cli
bun link            # installs the `wfrac` command
wfrac setup         # wizard: name + IP for each unit (probes as it goes)
wfrac status all
```

No link? `bun run src/cli.ts …` works too.

## Usage

```bash
wfrac status all
wfrac status living-room
wfrac status 192.168.1.50 --json | jq .indoorTempC
wfrac on living-room
wfrac temp living-room 23.5
wfrac mode living-room cool
wfrac fan living-room auto
wfrac off living-room
wfrac discover --unicast 192.168.1.50,192.168.1.51
```

### Interactive mode

Running `wfrac` with no arguments on a terminal (or `wfrac repl`) starts a
REPL: it prints current status for all configured units, then accepts the
same commands. `use <device>` picks a default target; write commands offer a
device picker and prompt for missing values.

```
wfrac> use living-room
wfrac> temp 23
living-room (192.168.1.50)  ON  mode=cool preset=23°C indoor=21.5°C outdoor=24.2°C …
```

### Output modes

| Mode   | Flag                                   | Behaviour                                                                                        |
| ------ | -------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Pretty | _(TTY default)_, `--pretty`            | Aligned, coloured status blocks                                                                  |
| Plain  | `--plain`, or automatically when piped | One line per device — script-friendly                                                            |
| JSON   | `--json`                               | One JSON document on stdout (array for `status all`); errors as `{"error": …}` on stderr, exit 1 |

## Configuration

State lives in `~/.config/wfrac-cli/` (override with `WFRAC_HOME`):

- `config.json` — your named devices:
  ```json
  { "devices": { "living-room": { "ip": "192.168.1.50" }, "bedroom": { "ip": "192.168.1.51" } } }
  ```
- `client.json` — this client's stable identity (auto-created)
- `cache.json` — ip ↔ airconId cache from probing (auto-created)

Manage it from the CLI — no file editing needed:
`wfrac setup`, `wfrac config show|add|remove|rename`, `wfrac devices`.

## How it works

```
phone/app ──mDNS _beaver._tcp──▶ WF-RAC module ──CNS/SPI──▶ indoor unit
wfrac ─────HTTP :51443 JSON───▶        ▲
        /beaver/command/<getAirconStat|setAirconStat|getDeviceInfo>
```

- Discovery: mDNS service `_beaver._tcp.local`, instance = MAC-derived airconId, port 51443.
- State lives in a base64 `airconStat` blob (command block + receive block, CRC16-CCITT each).
- Reads use apiVer `1.0`; writes use the current V2 format (`operatorId` = airconId/MAC, `opMode: 0`).
- Temperatures come from the receive block's pushed thermistor segments, decoded with the manufacturer's lookup tables.

> ⚠️ **Safety notes.** The WF-RAC local API is unauthenticated HTTP — only run
> `wfrac` on networks you trust. A successful write takes a ~60s exclusive
> write-lock (the phone app is locked out meanwhile); `wfrac` waits it out and
> retries. Keep requests ≥1s apart (the module is single-threaded) — `wfrac` does this for you.

## Development

```bash
bun test            # blob codec unit tests (synthetic fixtures)
bun run src/cli.ts --help
```

```
src/
  cli.ts        # commands, REPL, setup wizard, output formatting
  client.ts     # HTTP client, identity/config/cache, target resolution
  blob.ts       # airconStat encode/decode (CRC16, set-bits, masks)
  mdns.ts       # _beaver._tcp discovery (multicast + unicast fallback)
  temp_tables.ts# indoor/outdoor thermistor lookup tables
test/
  blob.test.ts
```

## References

The protocol behaviour implemented here was reverse-engineered and documented by:

- Home Assistant integration — https://github.com/blues-sechseck/Mitsubishi-WF-RAC-Integration/tree/main/custom_components/mitsubishi_wf_rac
- `pywfrac` protocol library — https://github.com/blues-sechseck/pywfrac
- WF-RAC module interface reference (firmware-derived) — https://github.com/blues-sechseck/Mitsubishi-WF-RAC-Integration/blob/main/docs/wf-rac-module-reference.md

Our encoder's output was verified byte-for-byte against pywfrac's for identical desired states.

## License

[MIT](LICENSE) — do whatever you like; if it cools your home, that's a win.
