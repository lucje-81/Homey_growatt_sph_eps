import * as Modbus from 'jsmodbus';

export interface Measurement {
  value: string;
  scale: string;
  label: string;
}

/** [address, length, type, label, scale (power of ten)] */
export type RegisterDefinition = [number, number, string, string, number];

export type RegisterSource = 'input' | 'holding';
export type RegisterType = 'UINT16' | 'INT16' | 'UINT32' | 'INT32';

type ModbusClient = InstanceType<typeof Modbus.client.TCP>;

/** Decode one value from raw 16-bit register words (Growatt uses big-endian, high word first). */
export function decodeWords(type: string, words: number[]): number | null {
  if (!words || words.length === 0) return null;
  switch (type) {
    case 'UINT16':
      return words[0] & 0xffff;
    case 'INT16': {
      const v = words[0] & 0xffff;
      return v >= 0x8000 ? v - 0x10000 : v;
    }
    case 'UINT32':
      if (words.length < 2) return null;
      return ((words[0] & 0xffff) * 0x10000) + (words[1] & 0xffff);
    case 'INT32': {
      if (words.length < 2) return null;
      const v = ((words[0] & 0xffff) * 0x10000) + (words[1] & 0xffff);
      return v >= 0x80000000 ? v - 0x100000000 : v;
    }
    default:
      return null;
  }
}

export function registerLength(type: string): number {
  return type === 'UINT32' || type === 'INT32' ? 2 : 1;
}

async function readRegisters(
  registers: { [key: string]: RegisterDefinition },
  client: ModbusClient,
  source: RegisterSource,
): Promise<Record<string, Measurement>> {
  const result: Record<string, Measurement> = {};
  for (const [key, def] of Object.entries(registers)) {
    try {
      const res = source === 'input'
        ? await client.readInputRegisters(def[0], def[1])
        : await client.readHoldingRegisters(def[0], def[1]);
      const words = res.response.body.valuesAsArray as number[];
      const decoded = decodeWords(def[2], words);
      result[key] = {
        value: decoded === null ? 'xxx' : decoded.toString(),
        scale: String(def[4]),
        label: def[3],
      };
    } catch (err) {
      console.log(`error reading ${source} register ${def[0]} (${key})`);
    }
  }
  return result;
}

/** Read input registers (function code 04). */
export function checkRegisterGrowatt(registers: { [key: string]: RegisterDefinition }, client: ModbusClient) {
  return readRegisters(registers, client, 'input');
}

/** Read holding registers (function code 03). */
export function checkHoldingRegisterGrowatt(registers: { [key: string]: RegisterDefinition }, client: ModbusClient) {
  return readRegisters(registers, client, 'holding');
}

// ---------------------------------------------------------------------------
// User-defined extra registers (read only)
// ---------------------------------------------------------------------------

export interface CustomRegister {
  /** Capability id, e.g. growatt_custom.eps_l2_power */
  capabilityId: string;
  /** Slug used in the capability id and in flow arguments */
  slug: string;
  name: string;
  source: RegisterSource;
  address: number;
  type: RegisterType;
  factor: number;
  unit: string;
  decimals: number;
}

export const CUSTOM_CAPABILITY = 'growatt_custom';
const TYPES: RegisterType[] = ['UINT16', 'INT16', 'UINT32', 'INT32'];

export function slugify(name: string): string {
  const slug = name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return slug || 'register';
}

function decimalsForFactor(factor: number): number {
  if (!Number.isFinite(factor) || factor === 0) return 0;
  const text = Math.abs(factor).toString();
  if (text.includes('e-')) return Math.min(6, Number(text.split('e-')[1]));
  const dot = text.indexOf('.');
  return dot === -1 ? 0 : Math.min(6, text.length - dot - 1);
}

/**
 * Parse the "extra registers" device setting.
 * One register per line:  name ; input|holding ; address ; type ; factor ; unit
 * Example:                EPS L2 power ; input ; 1074 ; UINT32 ; 0.1 ; W
 * Empty lines and lines starting with # are ignored. Throws an Error with a readable message on invalid input.
 */
export function parseCustomRegisters(text: string | undefined | null): CustomRegister[] {
  const list: CustomRegister[] = [];
  const slugs = new Set<string>();
  const lines = (text || '').split(/\r?\n/);
  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const lineNo = index + 1;
    const parts = line.split(';').map((p) => p.trim());
    if (parts.length < 4) {
      throw new Error(`Regel ${lineNo}: verwacht "naam;input|holding;adres;type;factor;eenheid" maar kreeg "${line}"`);
    }
    const [name, sourceRaw, addressRaw, typeRaw, factorRaw = '1', unit = ''] = parts;
    if (!name) throw new Error(`Regel ${lineNo}: naam ontbreekt`);
    const source = sourceRaw.toLowerCase();
    if (source !== 'input' && source !== 'holding') {
      throw new Error(`Regel ${lineNo}: bron moet "input" of "holding" zijn, niet "${sourceRaw}"`);
    }
    const address = Number(addressRaw);
    if (!Number.isInteger(address) || address < 0 || address > 65535) {
      throw new Error(`Regel ${lineNo}: ongeldig registeradres "${addressRaw}"`);
    }
    const type = typeRaw.toUpperCase() as RegisterType;
    if (!TYPES.includes(type)) {
      throw new Error(`Regel ${lineNo}: type moet ${TYPES.join(', ')} zijn, niet "${typeRaw}"`);
    }
    const factor = Number(factorRaw.replace(',', '.'));
    if (!Number.isFinite(factor)) {
      throw new Error(`Regel ${lineNo}: ongeldige factor "${factorRaw}"`);
    }
    let slug = slugify(name);
    let n = 2;
    while (slugs.has(slug)) slug = `${slugify(name)}_${n++}`;
    slugs.add(slug);
    list.push({
      capabilityId: `${CUSTOM_CAPABILITY}.${slug}`,
      slug,
      name,
      source,
      address,
      type,
      factor,
      unit,
      decimals: decimalsForFactor(factor),
    });
  });
  if (list.length > 30) throw new Error('Maximaal 30 extra registers');
  return list;
}

/** Read the user-defined registers; returns slug -> scaled value. */
export async function readCustomRegisters(list: CustomRegister[], client: ModbusClient): Promise<Record<string, number>> {
  const values: Record<string, number> = {};
  for (const reg of list) {
    try {
      const len = registerLength(reg.type);
      const res = reg.source === 'input'
        ? await client.readInputRegisters(reg.address, len)
        : await client.readHoldingRegisters(reg.address, len);
      const raw = decodeWords(reg.type, res.response.body.valuesAsArray as number[]);
      if (raw === null) continue;
      values[reg.slug] = Number((raw * reg.factor).toFixed(reg.decimals));
    } catch (err) {
      console.log(`error reading extra register ${reg.name} (${reg.source} ${reg.address})`);
    }
  }
  return values;
}

// ---------------------------------------------------------------------------
// Register scan (diagnostics, read only)
// ---------------------------------------------------------------------------

export interface ScanRange {
  start: number;
  end: number; // inclusive
}

/** Register ranges of the Growatt Modbus protocol v1.24 that apply to SPH / SPH TL3. */
export const SCAN_RANGES: Record<string, ScanRange[]> = {
  basic: [{ start: 0, end: 124 }],
  storage: [{ start: 1000, end: 1124 }],
  extended: [{ start: 3000, end: 3374 }],
  all: [{ start: 0, end: 124 }, { start: 1000, end: 1124 }, { start: 3000, end: 3374 }],
};

/**
 * Read every register in the given ranges. Reads in blocks; when a block fails,
 * it falls back to single registers so one unsupported address does not hide the rest.
 * Returns address -> raw 16-bit value (unreadable addresses are left out).
 */
export async function scanRegisters(
  client: ModbusClient,
  ranges: ScanRange[],
  source: RegisterSource,
  blockSize = 25,
): Promise<Record<number, number>> {
  const out: Record<number, number> = {};
  const read = (start: number, count: number) => (source === 'input'
    ? client.readInputRegisters(start, count)
    : client.readHoldingRegisters(start, count));
  for (const range of ranges) {
    for (let start = range.start; start <= range.end; start += blockSize) {
      const count = Math.min(blockSize, range.end - start + 1);
      try {
        const res = await read(start, count);
        const words = res.response.body.valuesAsArray as number[];
        words.forEach((w, i) => { out[start + i] = w & 0xffff; });
      } catch (err) {
        let failures = 0;
        for (let addr = start; addr < start + count && failures < 5; addr++) {
          try {
            const res = await read(addr, 1);
            out[addr] = (res.response.body.valuesAsArray as number[])[0] & 0xffff;
            failures = 0;
          } catch (e) {
            // address not supported by this inverter; give up on this block after 5 in a row
            failures++;
          }
        }
      }
    }
  }
  return out;
}
