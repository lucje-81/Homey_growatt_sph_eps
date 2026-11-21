# Growatt SPH + EPS (Modbus TCP) – Homey App

Homey Pro app that talks **only** to a Growatt SPH hybrid inverter (with battery) over Modbus TCP.
Based on the Growatt code from [biemond/solaredge.modbus](https://github.com/biemond/solaredge.modbus) by Edwin Biemond (GPL v3), stripped down to Growatt SPH only and extended with:

1. **EPS readout** (emergency power / backup output)
2. **Your own extra registers**: read-only and usable in flows
3. **Register scan** to find out which register holds a value
4. **Signed grid and battery power** for dashboards, and "value changed" flow cards
5. A separate **Growatt home battery** device for Homey Energy

The app has its own app ID (`growatt.sph.eps`), so it can be installed next to the original app.
Note: many Growatt dongles/datalogger modules accept only one Modbus TCP client at a time. Don't use both apps for the same inverter at the same time.

## What the app reads

Everything Edwin's "Growatt + Battery" driver did (PV, grid, battery, house load, priority, time slots, ...), plus control via flows (priority, export limit, SoC limits, AC charging, clock sync).

### EPS (new)

| Value on the device | Register (input, FC04) | Scale |
|---|---|---|
| System mode (text) | 1000 | 0 = waiting … 5/6 = normal, 7/8 = backup |
| Backup active (grid down) | 1000 = 7 or 8 | |
| EPS power (total) | sum of L1 + L2 + L3 | W |
| EPS power L1 / L2 / L3 | 1070 / 1074 / 1078 (UINT32) | 0.1 W (VA) |
| EPS voltage L1 / L2 / L3 | 1068 / 1072 / 1076 | 0.1 V |
| EPS current L1 | 1069 | 0.1 A |
| EPS current L2 / L3 | 1073 / 1077 (documented as "No use"; if the register is 0, calculated as power ÷ voltage) | 0.1 A |
| EPS frequency | 1067 | 0.01 Hz |
| EPS load | 1080 | 0.1 % (the documentation says 1 %, measured on an SPH 7000TL3 BH-UP: 0.1 %) |

Source: Growatt Inverter Modbus RTU Protocol v1.24 (SPH registers 1000–1124).
The L2/L3 values appear when **Three-phase model (TL3)** is enabled in the device settings (on by default).

**Important for SPH BH-UP:** as long as the grid is present, the EPS output is fed from the grid (bypass).
The inverter does measure the voltage, but frequency, current, power and load stay at 0.
These values are only filled in when the inverter supplies backup power itself (grid down, system mode 7/8).
Use the register scan (below) to check whether your model reports EPS consumption somewhere else.

### Flow cards for EPS

- **When**: *Backup became active (grid down)* (tag: system mode), *Backup ended (grid back)*, *EPS power changed* (tag: power)
- **And**: *Backup is / is not active (grid down)*, *EPS power is / is not above … W*
- All values are also available as device tags in every flow, and are logged in Insights.

## Dashboard and "value changed"

Two signed values, ideal for a gauge on a Homey dashboard (it moves live, no flow needed):

| Value | Calculation |
|---|---|
| Grid (+ import / − export) | Imported from grid − Exported to grid |
| Battery (+ charge / − discharge) | Battery Power charge − Battery Power discharge |

Flow cards for **every** numeric value of the device:
- **When** *[value] changed*. Tags: new value, previous value, difference, name.
- **And** *[value] changed / did not change since the previous reading*

## Home battery in Homey Energy

After the inverter, add a second device: **Growatt home battery**. It shows up in Homey Energy as a home battery (class `battery`, `homeBattery`).
It takes its values from the inverter device (no extra Modbus connection):

| Value | Source |
|---|---|
| Battery power (+ charge / − discharge) | Battery Power charge − Battery Power discharge |
| Battery level | SoC |
| Total charged / discharged (kWh) | input registers 1058 / 1054 |
| Temperature, voltage | battery temperature and voltage |

To avoid double counting, the inverter by default reports the **PV yield** as solar power (`measure_power`) and the **total PV yield** (PV1 + PV2) as energy meter.
The inverter's AC output (including battery discharge) is available separately as *Inverter AC output*.
If you prefer the original behaviour, choose *Inverter AC output (original)* under *Solar power in Homey Energy* in the inverter settings.

## Charging the battery from the grid

Use the card **Set Battery First for the next [hours] hours at charge rate [%] and max SoC [%] with AC charge [ ]**.
It writes charge rate, max SoC, AC charging and time slot 1 in one command. The time slot is calculated with the **inverter's clock** (holding 48/49), not Homey's.
The device shows *Inverter clock*: if it is off, run the card *Sync Inverter Clock*.
Don't combine this card with *Set Priority mode to Battery*: that one sets time slot 1 to 00:00–23:59.

## Adding extra registers

Open the device → Settings → **Extra registers (read only)**. One register per line:

```
name ; input|holding ; address ; type ; factor ; unit
```

- `input` = input register (FC04), `holding` = holding register (FC03)
- `type`: `UINT16`, `INT16`, `UINT32`, `INT32` (32-bit = 2 registers, high word first)
- `factor`: multiplier, e.g. `0.1` or `0,01` (the number of decimals follows from it)
- `unit`: optional (W, V, A, Hz, %, ...)
- lines starting with `#` are ignored

Example:

```
EPS power factor ; input ; 1081 ; UINT16 ; 0.1 ;
IPM temperature ; input ; 94 ; UINT16 ; 0.1 ; °C
```

When saving, the app checks every line. If there is an error you get a message (the messages are in Dutch, e.g. *Regel 2: type moet UINT16, INT16, UINT32, INT32 zijn* – "line 2: type must be …") and nothing is saved.
Each register becomes its own value on the device (with Insights). The app never writes to these registers.

### Flow cards for extra registers

- **When**: *Value of [register] changed*. Tags: name, value, unit. Leave the register empty to trigger on any extra register.
- **And**: *[register] is / is not above [value]*, *[register] is / is not equal to [value]*
- The value itself is also available as a device tag (e.g. in a logic card or notification).

## Register scan (diagnostics)

To find out which register holds a value:

1. Create a flow with the action card **Run register scan** (on the Growatt device). Choose a name (e.g. `pc off`), the range (`1000-1124` is fastest, `All ranges` takes longer) and input or holding registers.
2. Run the card with the *Test* button. Then switch on a load on the EPS output and run the card again with the name `pc on`.
3. In the Homey app open **Settings → Apps → Growatt SPH + EPS → Configure**. Pick scan A and B: changed registers are highlighted in yellow, with the difference, the value as INT16 and as 32-bit (together with the next register).
4. Click a row to get a line you can paste into *Extra registers*. Adjust name, type and factor there.

The app keeps the last 6 scans. During a scan the normal polling is skipped, because many Growatt dongles accept only one Modbus connection at a time. The scan only reads and never writes to the inverter.

## Installing on your Homey Pro

Requirements: Node.js 18+ and a Homey Pro (the app runs locally).

```bash
npm install -g homey
git clone https://github.com/lucje-81/Homey_growatt_sph_eps.git
cd Homey_growatt_sph_eps
npm install
homey login
homey app install        # installs permanently on your Homey
# or: homey app run      # runs temporarily with live logging (handy for testing)
```

To update later: `git pull`, then `homey app install` again.

Then add a device: *Growatt SPH + battery*. Enter the IP address of the Growatt dongle/Modbus gateway, the port (usually 502) and the Modbus ID (default 1).
For Homey Energy, also add *Growatt home battery*.

## Files

- `drivers/growatt_sph/device.ts`: polling, EPS processing, extra registers, signed values, flow triggers
- `drivers/growatt_sph/driver.ts`: flow conditions and autocomplete
- `drivers/growatt_battery/`: home battery device for Homey Energy
- `drivers/growatt.ts`: register map and mapping (Edwin's code + EPS registers)
- `lib/growatt-modbus.ts`: Modbus reading, decoding (UINT16/INT16/UINT32/INT32), extra-register parser, register scan
- `settings/index.html`: settings page to compare scans

## License

GPL v3, like the original. Original code © Edwin Biemond and contributors.
Changed: all non-Growatt drivers removed; EPS registers and flow cards, configurable extra registers, register scan, signed power values, "value changed" cards and a home battery device added.
