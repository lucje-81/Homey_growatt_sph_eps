import * as Modbus from 'jsmodbus';
import * as net from 'net';
import moment from 'moment-timezone';
/* eslint-disable node/no-missing-import */
import {
  checkRegisterGrowatt,
  checkHoldingRegisterGrowatt,
  CustomRegister,
  CUSTOM_CAPABILITY,
  parseCustomRegisters,
  readCustomRegisters,
  Measurement,
  scanRegisters,
  SCAN_RANGES,
  RegisterSource,
} from '../../lib/growatt-modbus';
import { Growatt } from '../growatt';
import withErrorContext from '../../lib/error-context';
/* eslint-enable node/no-missing-import */

const DEFAULT_RETRY_INTERVAL = 28;

// System work mode (input register 1000) - Growatt Modbus protocol v1.24
const WORK_MODES: Record<number, string> = {
  0: 'Wachten',
  1: 'Zelftest',
  2: 'Gereserveerd',
  3: 'Systeemfout',
  4: 'Firmware-update',
  5: 'Normaal (PV + batterij, net)',
  6: 'Normaal (batterij, net)',
  7: 'EPS / noodstroom (PV)',
  8: 'EPS / noodstroom (batterij)',
};
const EPS_MODES = new Set([7, 8]);
// Display order of the EPS values: [capability, only for three-phase models]
const EPS_ORDER: [string, boolean][] = [
  ['eps_active', false],
  ['eps_mode', false],
  ['measure_power.eps', false],
  ['eps_load', false],
  ['measure_frequency.eps', false],
  ['measure_power.eps_l1', true],
  ['measure_power.eps_l2', true],
  ['measure_power.eps_l3', true],
  ['measure_voltage.eps', false],
  ['measure_voltage.eps_l2', true],
  ['measure_voltage.eps_l3', true],
  ['measure_current.eps', false],
  ['measure_current.eps_l2', true],
  ['measure_current.eps_l3', true],
];
// Bump when EPS_ORDER changes: existing devices then get their EPS values re-added in the new order
const CAPABILITY_ORDER_VERSION = 2;
// Signed summary values, shown just before the inverter clock
const NET_CAPABILITIES = ['measure_power.grid_net', 'measure_power.battery_net'];
const MAX_SCANS = 6;

class MyGrowattBattery extends Growatt {
  timer!: NodeJS.Timer;
  customRegisters: CustomRegister[] = [];
  polling = false;
  pollStarted = 0;
  scanning = false;
  /**
   * onInit is called when the device is initialized.
   */
  async onInit() {
    this.log('MyGrowattBattery has been initialized');

    const name = this.getData().id;
    this.log(`device name id ${name}`);
    this.log(`device name ${this.getName()}`);

    this.pollInvertor().catch(this.error);

    let settings = this.getSettings();

    if (settings.pollinginterval === undefined) {
      this.setSettings({ pollinginterval: DEFAULT_RETRY_INTERVAL });
      settings.pollinginterval = 28;
    }

    this.timer = this.homey.setInterval(() => {
      // poll device state from inverter
      this.pollInvertor().catch(this.error);
    }, settings.pollinginterval * 1000);

    // on/off state condition
    const onoffCondition = this.homey.flow.getConditionCard('on_off');
    onoffCondition.registerRunListener(async (args, state) => {
      const result = Number(await args.device.getCapabilityValue('growatt_onoff')) === Number(args.inverterstate);
      return Promise.resolve(result);
    });

    // priority condition
    const prioCondition = this.homey.flow.getConditionCard('priorityMode');
    prioCondition.registerRunListener(async (args, state) => {
      const result = Number(await args.device.getCapabilityValue('priority')) === Number(args.priority);
      return Promise.resolve(result);
    });

    const limitCondition = this.homey.flow.getConditionCard('exportLimit');
    limitCondition.registerRunListener(async (args, state) => {
      const result = Number(await args.device.getCapabilityValue('exportlimitenabled')) === Number(args.exportlimit);
      return Promise.resolve(result);
    });

    const acCondition = this.homey.flow.getConditionCard('acCharge');
    acCondition.registerRunListener(async (args, state) => {
      const result = Number(await args.device.getCapabilityValue('battacchargeswitch')) === Number(args.accharge);
      return Promise.resolve(result);
    });

    // flow action
    const onoffAction = this.homey.flow.getActionCard('on_off');
    onoffAction.registerRunListener(async (args, state) => {
      await this.updateControl('growatt_onoff', Number(args.mode));
    });

    const exportEnabledAction = this.homey.flow.getActionCard('exportlimitenabled');
    exportEnabledAction.registerRunListener(async (args, state) => {
      await this.updateControl('exportlimitenabled', Number(args.mode));
    });

    const exportlimitpowerrateAction = this.homey.flow.getActionCard('exportlimitpowerrate');
    exportlimitpowerrateAction.registerRunListener(async (args, state) => {
      await this.updateControl('exportlimitpowerrate', args.percentage);
    });

    const battmaxsocAction = this.homey.flow.getActionCard('battery_maximum_capacity');
    battmaxsocAction.registerRunListener(async (args, state) => {
      await this.updateControl('batterymaxsoc', Number(args.percentage));
    });

    const battminsocAction = this.homey.flow.getActionCard('battery_minimum_capacity');
    battminsocAction.registerRunListener(async (args, state) => {
      await this.updateControl('batteryminsoc', args.percentage);
    });

    const battminsocLFAction = this.homey.flow.getActionCard('battery_min_cap_load_first');
    battminsocLFAction.registerRunListener(async (args, state) => {
      await this.updateControl('batteryminsoclf', args.percentage);
    });

    const dischargeRateAction = this.homey.flow.getActionCard('discharge_rate_grid_first');
    dischargeRateAction.registerRunListener(async (args, state) => {
      await this.updateControl('gfdischargerate', args.percentage);
    });

    const chargeRateAction = this.homey.flow.getActionCard('charge_rate_batt_first');
    chargeRateAction.registerRunListener(async (args, state) => {
      await this.updateControl('bfchargerate', args.percentage);
    });

    const prioritychangeAction = this.homey.flow.getActionCard('prioritymode');
    prioritychangeAction.registerRunListener(async (args, state) => {
      await this.updateControl('priority', Number(args.mode));
    });

    const battacchargeswitchAction = this.homey.flow.getActionCard('battacchargeswitch');
    battacchargeswitchAction.registerRunListener(async (args, state) => {
      await this.updateControl('battacchargeswitch', Number(args.mode));
    });

    const clocksyncAction = this.homey.flow.getActionCard('timesync');
    clocksyncAction.registerRunListener(async (args, state) => {
      await this.updateControl('timesync', Number(args.syncdate));
    });

    const battFirstAction = this.homey.flow.getActionCard('batt_first_for_interval_with_percentage');
    battFirstAction.registerRunListener(async (args, state) => {
      await this.updateControlPrio('batfirstrate', Number(args.hours), Number(args.percentage), Number(args.soc), Number(args.accharge));
    });

    const gridFirstAction = this.homey.flow.getActionCard('grid_first_for_interval_with_percentage');
    gridFirstAction.registerRunListener(async (args, state) => {
      await this.updateControlPrio('gridfirstrate', Number(args.hours), Number(args.percentage), Number(args.soc), 0);
    });

    const battfirsttime1Action = this.homey.flow.getActionCard('battfirsttime1');
    battfirsttime1Action.registerRunListener(async (args, state) => {
      await this.updateControlProfile('battfirst1', args.starttime, args.stoptime, Number(args.active));
    });
    const battfirsttime2Action = this.homey.flow.getActionCard('battfirsttime2');
    battfirsttime2Action.registerRunListener(async (args, state) => {
      await this.updateControlProfile('battfirst2', args.starttime, args.stoptime, Number(args.active));
    });
    const battfirsttime3Action = this.homey.flow.getActionCard('battfirsttime3');
    battfirsttime3Action.registerRunListener(async (args, state) => {
      await this.updateControlProfile('battfirst3', args.starttime, args.stoptime, Number(args.active));
    });

    const gridfirsttime1Action = this.homey.flow.getActionCard('gridfirsttime1');
    gridfirsttime1Action.registerRunListener(async (args, state) => {
      await this.updateControlProfile('gridfirst1', args.starttime, args.stoptime, Number(args.active));
    });
    const gridfirsttime2Action = this.homey.flow.getActionCard('gridfirsttime2');
    gridfirsttime2Action.registerRunListener(async (args, state) => {
      await this.updateControlProfile('gridfirst2', args.starttime, args.stoptime, Number(args.active));
    });
    const gridfirsttime3Action = this.homey.flow.getActionCard('gridfirsttime3');
    gridfirsttime3Action.registerRunListener(async (args, state) => {
      await this.updateControlProfile('gridfirst3', args.starttime, args.stoptime, Number(args.active));
    });

    // homey menu / device actions
    this.registerCapabilityListener('exportlimitenabled', async (value) => {
      await this.updateControl('exportlimitenabled', Number(value));
      return value;
    });
    this.registerCapabilityListener('exportlimitpowerrate', async (value) => {
      await this.updateControl('exportlimitpowerrate', value);
      return value;
    });

    if (this.hasCapability('growatt_onoff') === false) {
      await this.addCapability('growatt_onoff');
    }
    if (this.hasCapability('priority') === false) {
      await this.addCapability('priority');
    }
    if (this.hasCapability('measure_power.houseload') === false) {
      await this.addCapability('measure_power.houseload');
    }
    if (this.hasCapability('meter_power.today_grid_import') === false) {
      await this.addCapability('meter_power.today_grid_import');
    }
    if (this.hasCapability('meter_power.today_grid_export') === false) {
      await this.addCapability('meter_power.today_grid_export');
    }
    if (this.hasCapability('meter_power.today_batt_output') === false) {
      await this.addCapability('meter_power.today_batt_output');
    }
    if (this.hasCapability('meter_power.today_batt_input') === false) {
      await this.addCapability('meter_power.today_batt_input');
    }
    if (this.hasCapability('meter_power.today_load') === false) {
      await this.addCapability('meter_power.today_load');
    }
    if (this.hasCapability('batteryminsoc') === false) {
      await this.addCapability('batteryminsoc');
    }
    if (this.hasCapability('batterymaxsoc') === false) {
      await this.addCapability('batterymaxsoc');
    }
    if (this.hasCapability('gridfirst1') === false) {
      await this.addCapability('gridfirst1');
    }
    if (this.hasCapability('gridfirst2') === false) {
      await this.addCapability('gridfirst2');
    }
    if (this.hasCapability('gridfirst3') === false) {
      await this.addCapability('gridfirst3');
    }
    if (this.hasCapability('battfirst1') === false) {
      await this.addCapability('battfirst1');
    }
    if (this.hasCapability('battfirst2') === false) {
      await this.addCapability('battfirst2');
    }
    if (this.hasCapability('battfirst3') === false) {
      await this.addCapability('battfirst3');
    }
    if (this.hasCapability('battacchargeswitch') === false) {
      await this.addCapability('battacchargeswitch');
    }
    if (this.hasCapability('measure_power.import') === false) {
      await this.addCapability('measure_power.import');
    }
    if (this.hasCapability('measure_power.export') === false) {
      await this.addCapability('measure_power.export');
    }
    if (this.hasCapability('batteryminsoclf') === false) {
      await this.addCapability('batteryminsoclf');
    }
    if (this.hasCapability('gfdischargerate') === false) {
      await this.addCapability('gfdischargerate');
    }
    if (this.hasCapability('bfchargerate') === false) {
      await this.addCapability('bfchargerate');
    }
    // Battery settings, settable from the device page and dashboards (same writes as the flow cards)
    for (const capability of ['batterymaxsoc', 'batteryminsoc', 'batteryminsoclf', 'gfdischargerate', 'bfchargerate']) {
      this.registerCapabilityListener(capability, async (value) => {
        await this.updateControl(capability, Math.round(Number(value)));
        return value;
      });
    }
    for (const capability of ['priority', 'battacchargeswitch']) {
      this.registerCapabilityListener(capability, async (value) => {
        await this.updateControl(capability, Number(value));
        return value;
      });
    }

    // Time slots, each settable as enabled / start / stop (same write as the time slot flow cards)
    const toTime = (hours: number): string => {
      const minutes = Math.min(Math.round(Number(hours) * 60), 23 * 60 + 59);
      return `${Math.floor(minutes / 60)}:${minutes % 60}`;
    };
    for (const slot of ['battfirst1', 'battfirst2', 'battfirst3', 'gridfirst1', 'gridfirst2', 'gridfirst3']) {
      const parts = [`slotenabled.${slot}`, `slotstart.${slot}`, `slotstop.${slot}`];
      for (const capability of parts) {
        if (!this.hasCapability(capability)) await this.addCapability(capability).catch(this.error);
      }
      this.registerMultipleCapabilityListener(parts, async (values) => {
        if (slot.startsWith('grid') && Number(this.getCapabilityValue('exportlimitenabled')) === 1) {
          throw new Error('Grid First time slots cannot be changed while the export limit is enabled');
        }
        const get = (capability: string) => (capability in values ? values[capability] : this.getCapabilityValue(capability));
        const enabled = get(`slotenabled.${slot}`) === true ? 1 : 0;
        await this.updateControlProfile(slot, toTime(get(`slotstart.${slot}`) ?? 0), toTime(get(`slotstop.${slot}`) ?? 0), enabled);
      }, 1000);
    }

    // Re-order once: removing and re-adding is the only way to change the tile order in Homey
    const reorder = this.getStoreValue('capabilityOrder') !== CAPABILITY_ORDER_VERSION;
    for (const cap of [...NET_CAPABILITIES, 'inverter_clock']) {
      if (reorder && this.hasCapability(cap)) await this.removeCapability(cap).catch(this.error);
    }
    for (const cap of [...NET_CAPABILITIES, 'inverter_clock']) {
      if (!this.hasCapability(cap)) await this.addCapability(cap).catch(this.error);
    }
    await this.syncEpsCapabilities(this.getSetting('three_phase') !== false, reorder);

    try {
      this.customRegisters = parseCustomRegisters(this.getSetting('custom_registers'));
    } catch (err) {
      this.error('Invalid extra register setting', err);
      this.customRegisters = [];
    }
    await this.syncCustomCapabilities(this.customRegisters, reorder);
    if (reorder) await this.setStoreValue('capabilityOrder', CAPABILITY_ORDER_VERSION).catch(this.error);
  }

  /** Add/remove/update the growatt_custom.* capabilities so they match the setting. */
  async syncCustomCapabilities(list: CustomRegister[], reorder = false) {
    const wanted = new Set(list.map((r) => r.capabilityId));
    for (const cap of this.getCapabilities()) {
      if (cap.startsWith(`${CUSTOM_CAPABILITY}.`) && (reorder || !wanted.has(cap))) {
        await this.removeCapability(cap).catch(this.error);
      }
    }
    for (const reg of list) {
      if (!this.hasCapability(reg.capabilityId)) {
        await this.addCapability(reg.capabilityId).catch(this.error);
      }
      await this.setCapabilityOptions(reg.capabilityId, {
        title: { en: reg.name, nl: reg.name },
        units: { en: reg.unit, nl: reg.unit },
        decimals: reg.decimals,
      }).catch(this.error);
    }
  }

  /**
   * Add/remove the EPS values in display order (L1, L2, L3 after each other).
   * With reorder=true all EPS values are removed first, so they are re-added in the right order.
   */
  async syncEpsCapabilities(threePhase: boolean, reorder = false) {
    if (reorder) {
      for (const [cap] of EPS_ORDER) {
        if (this.hasCapability(cap)) await this.removeCapability(cap).catch(this.error);
      }
    }
    for (const [cap, phaseOnly] of EPS_ORDER) {
      const wanted = !phaseOnly || threePhase;
      if (wanted && !this.hasCapability(cap)) await this.addCapability(cap).catch(this.error);
      if (!wanted && this.hasCapability(cap)) await this.removeCapability(cap).catch(this.error);
    }
    await this.setCapabilityOptions('measure_power.eps', {
      title: threePhase
        ? { en: 'EPS power (total)', nl: 'EPS-vermogen (totaal)' }
        : { en: 'EPS power', nl: 'EPS-vermogen' },
    }).catch(this.error);
    await this.setCapabilityOptions('measure_voltage.eps', {
      title: threePhase ? { en: 'EPS voltage L1', nl: 'EPS-spanning L1' } : { en: 'EPS voltage', nl: 'EPS-spanning' },
    }).catch(this.error);
    await this.setCapabilityOptions('measure_current.eps', {
      title: threePhase ? { en: 'EPS current L1', nl: 'EPS-stroom L1' } : { en: 'EPS current', nl: 'EPS-stroom' },
    }).catch(this.error);
  }

  /**
   * Diagnostic register scan: reads all registers in the chosen ranges and stores the
   * result in the app settings, where the settings page can compare two scans.
   */
  async runScan(label: string, rangeKey: string, sourceArg: string): Promise<{ count: number; id: string }> {
    if (this.scanning) throw new Error('Er loopt al een registerscan');
    this.scanning = true;
    try {
      // wait for a running poll to finish: many Growatt dongles accept only one Modbus client
      for (let i = 0; i < 30 && this.polling; i++) await this.delay(1000);
      const ranges = SCAN_RANGES[rangeKey] ?? SCAN_RANGES.all;
      const sources: RegisterSource[] = sourceArg === 'both' ? ['input', 'holding'] : [sourceArg === 'holding' ? 'holding' : 'input'];
      const data = await this.withClient(async (client) => {
        const res: Record<string, Record<number, number>> = {};
        for (const src of sources) res[src] = await scanRegisters(client, ranges, src);
        return res;
      });
      const scan = {
        id: `${Date.now()}`,
        deviceId: this.getData().id,
        device: this.getName(),
        label: label || 'scan',
        time: new Date().toISOString(),
        range: rangeKey,
        input: data.input ?? {},
        holding: data.holding ?? {},
      };
      const scans = (this.homey.settings.get('scans') as any[]) || [];
      scans.unshift(scan);
      this.homey.settings.set('scans', scans.slice(0, MAX_SCANS));
      const count = Object.keys(scan.input).length + Object.keys(scan.holding).length;
      this.log(`Register scan "${scan.label}" stored: ${count} registers`);
      return { count, id: scan.id };
    } finally {
      this.scanning = false;
    }
  }

  /** Open a Modbus TCP connection, run the task, always close the connection. */
  withClient<T>(task: (client: InstanceType<typeof Modbus.client.TCP>) => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const socket = new net.Socket();
      const client = new Modbus.client.TCP(socket, this.getSetting('id'), 2000);
      let done = false;
      const finish = (err: unknown, value?: T) => {
        if (done) return;
        done = true;
        socket.end();
        socket.destroy();
        if (err) reject(err instanceof Error ? err : new Error(String(err)));
        else resolve(value as T);
      };
      socket.setKeepAlive(false);
      socket.on('connect', () => {
        task(client).then((v) => finish(null, v)).catch((e) => finish(e));
      });
      socket.on('error', (err) => finish(new Error(`Geen verbinding met de omvormer: ${err.message}`)));
      socket.connect({ host: this.getSetting('address'), port: this.getSetting('port') });
    });
  }

  /** Show the inverter clock and its offset to Homey's clock (time slots use the inverter clock). */
  async processClock(result: Record<string, Measurement>) {
    const h = result.clockHour;
    const m = result.clockMinute;
    if (!h || !m || h.value === 'xxx' || m.value === 'xxx') return;
    const hour = Number(h.value);
    const minute = Number(m.value);
    if (hour > 23 || minute > 59) return;
    const now = moment().tz(this.homey.clock.getTimezone());
    let offset = (hour * 60 + minute) - (now.hours() * 60 + now.minutes());
    if (offset > 720) offset -= 1440;
    if (offset < -720) offset += 1440;
    const clock = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    const text = Math.abs(offset) <= 2 ? `${clock} (ok)` : `${clock} (${offset > 0 ? '+' : ''}${offset} min t.o.v. Homey)`;
    if (!this.hasCapability('inverter_clock')) await this.addCapability('inverter_clock').catch(this.error);
    await this.setCapabilityValue('inverter_clock', text).catch(this.error);
  }

  /** Signed values for dashboards: grid (+ import / - export) and battery (+ charge / - discharge). */
  async processNet() {
    const val = (cap: string) => {
      const v = this.hasCapability(cap) ? this.getCapabilityValue(cap) : null;
      return typeof v === 'number' ? v : null;
    };
    const imp = val('measure_power.import');
    const exp = val('measure_power.export');
    if (imp !== null && exp !== null && this.hasCapability('measure_power.grid_net')) {
      await this.setCapabilityValue('measure_power.grid_net', Math.round(imp - exp)).catch(this.error);
    }
    const charge = val('measure_power.batt_charge');
    const discharge = val('measure_power.batt_discharge');
    if (charge !== null && discharge !== null && this.hasCapability('measure_power.battery_net')) {
      await this.setCapabilityValue('measure_power.battery_net', Math.round(charge - discharge)).catch(this.error);
    }
  }

  /** PV production as solar power for Homey Energy, plus the inverter AC output and PV total energy. */
  async processSolar(result: Record<string, Measurement>, outputPower: Measurement | undefined, pvMode: boolean) {
    for (const cap of ['measure_power.ac_output', 'meter_power.pv_total']) {
      if (!this.hasCapability(cap)) await this.addCapability(cap).catch(this.error);
    }
    const scaled = (m?: Measurement) => (m && m.value !== 'xxx' ? Number(m.value) * 10 ** Number(m.scale) : null);
    const ac = scaled(outputPower);
    if (ac !== null) await this.setCapabilityValue('measure_power.ac_output', Math.round(ac)).catch(this.error);
    if (pvMode) {
      const pv = this.getCapabilityValue('measure_power.input');
      if (typeof pv === 'number') await this.setCapabilityValue('measure_power', Math.round(pv)).catch(this.error);
    }
    const pv1 = scaled(result.pv1TotalEnergy);
    const pv2 = scaled(result.pv2TotalEnergy);
    if (pv1 !== null || pv2 !== null) {
      await this.setCapabilityValue('meter_power.pv_total', Number(((pv1 ?? 0) + (pv2 ?? 0)).toFixed(1))).catch(this.error);
    }
  }

  /** Pass the battery values to the linked "Growatt home battery" device(s). */
  async publishBattery(result: Record<string, Measurement>) {
    let batteries: any[] = [];
    try {
      batteries = this.homey.drivers.getDriver('growatt_battery').getDevices()
        .filter((d: any) => d.getData().inverterId === this.getData().id);
    } catch (err) {
      return;
    }
    if (batteries.length === 0) return;
    const num = (cap: string) => {
      const v = this.hasCapability(cap) ? this.getCapabilityValue(cap) : null;
      return typeof v === 'number' ? v : null;
    };
    const scaled = (m?: Measurement) => (m && m.value !== 'xxx' ? Number(m.value) * 10 ** Number(m.scale) : null);
    const charge = num('measure_power.batt_charge');
    const discharge = num('measure_power.batt_discharge');
    const values = {
      power: charge !== null && discharge !== null ? charge - discharge : null,
      soc: num('measure_battery'),
      charged: scaled(result.total_battery_intput_energy),
      discharged: scaled(result.total_battery_output_energy),
      temperature: num('measure_temperature.battery'),
      voltage: num('measure_voltage.battery'),
    };
    for (const battery of batteries) await battery.updateFromInverter(values).catch(this.error);
  }

  /** Values that changed in the most recent poll: capability -> previous value */
  lastChanges: Map<string, number> = new Map();

  numericSnapshot(): Record<string, number | null> {
    const snap: Record<string, number | null> = {};
    for (const cap of this.getCapabilities()) {
      const v = this.getCapabilityValue(cap);
      if (typeof v === 'number' || v === null) snap[cap] = v;
    }
    return snap;
  }

  /** Fire "value changed" for every numeric value that differs from the previous reading. */
  async processChanges(before: Record<string, number | null>) {
    const changes = new Map<string, number>();
    for (const [cap, previous] of Object.entries(before)) {
      if (!this.hasCapability(cap)) continue;
      const value = this.getCapabilityValue(cap);
      if (typeof value !== 'number' || typeof previous !== 'number' || value === previous) continue;
      changes.set(cap, previous);
    }
    this.lastChanges = changes;
    const card = this.homey.flow.getDeviceTriggerCard('value_changed');
    for (const [cap, previous] of changes) {
      const value = this.getCapabilityValue(cap) as number;
      const difference = Number((value - previous).toFixed(3));
      await card.trigger(this, {
        name: this.capabilityTitle(cap), value, previous, difference,
      }, { capability: cap }).catch(this.error);
    }
  }

  /** Human-readable title of a capability in the user's language. */
  capabilityTitle(cap: string): string {
    const lang = this.homey.i18n.getLanguage();
    const pick = (t: any): string | null => {
      if (!t) return null;
      if (typeof t === 'string') return t;
      return t[lang] || t.nl || t.en || null;
    };
    let options: any = {};
    try { options = this.getCapabilityOptions(cap) || {}; } catch (e) { options = {}; }
    const manifest: any = (this.homey.manifest as any)?.capabilities?.[cap.split('.')[0]];
    return pick(options.title) || pick(manifest?.title) || cap;
  }

  /** Numeric values for the flow-card autocomplete. */
  getNumericValueList(): { id: string; name: string; description: string }[] {
    return this.getCapabilities()
      .filter((cap) => typeof this.getCapabilityValue(cap) === 'number')
      .map((cap) => ({ id: cap, name: this.capabilityTitle(cap), description: `${this.getCapabilityValue(cap)}` }));
  }

  /** Extra registers for the flow-card autocomplete. */
  getCustomRegisterList(): CustomRegister[] {
    return this.customRegisters;
  }

  /** EPS status from the system work mode + flow triggers. */
  async processEps(result: Record<string, Measurement>) {
    const mode = result.sysWorkMode;
    if (mode && mode.value !== 'xxx') {
      const code = Number(mode.value);
      const label = WORK_MODES[code] ?? `Onbekend (${code})`;
      const active = EPS_MODES.has(code);
      const wasActive = this.getCapabilityValue('eps_active');
      await this.setCapabilityValue('eps_mode', label).catch(this.error);
      await this.setCapabilityValue('eps_active', active).catch(this.error);
      if (wasActive !== null && wasActive !== active) {
        const card = active ? 'eps_activated' : 'eps_deactivated';
        await this.homey.flow.getDeviceTriggerCard(card).trigger(this, { mode: label }, {}).catch(this.error);
      }
    }
    const threePhase = this.getSetting('three_phase') !== false;
    if (threePhase) {
      for (const phase of ['L2', 'L3']) {
        const cap = `measure_current.eps_${phase.toLowerCase()}`;
        if (!this.hasCapability(cap)) continue;
        const current = this.epsPhaseCurrent(result[`epsCurrent${phase}`], result[`epsPower${phase}`], result[`epsVoltage${phase}`]);
        if (current !== null) await this.setCapabilityValue(cap, current).catch(this.error);
      }
    }
    const phaseKeys = threePhase ? ['epsPower', 'epsPowerL2', 'epsPowerL3'] : ['epsPower'];
    const phases = phaseKeys.map((k) => result[k]).filter((m) => m && m.value !== 'xxx');
    if (phases.length > 0) {
      const watts = Math.round(phases.reduce((sum, m) => sum + Number(m.value) * 10 ** Number(m.scale), 0));
      await this.setCapabilityValue('measure_power.eps', watts).catch(this.error);
      if (this.lastEpsPower !== watts) {
        this.lastEpsPower = watts;
        await this.homey.flow.getDeviceTriggerCard('eps_power_changed').trigger(this, { power: watts }, {}).catch(this.error);
      }
    }
  }

  lastEpsPower: number | null = null;

  /**
   * Current for EPS L2/L3. Registers 1073/1077 are documented as "No use": use the register
   * when it is plausible, otherwise calculate power / voltage.
   */
  epsPhaseCurrent(current?: Measurement, power?: Measurement, voltage?: Measurement): number | null {
    const scaled = (m?: Measurement) => (m && m.value !== 'xxx' ? Number(m.value) * 10 ** Number(m.scale) : null);
    const i = scaled(current);
    const p = scaled(power);
    const v = scaled(voltage);
    const calculated = p !== null && v !== null && v > 50 ? p / v : null;
    if (i !== null && i > 0) return Number(i.toFixed(1));
    if (calculated !== null) return Number(calculated.toFixed(1));
    return i;
  }

  /** Set the user-defined register values and fire the flow trigger on change. */
  async processCustom(values: Record<string, number>) {
    for (const reg of this.customRegisters) {
      const value = values[reg.slug];
      if (value === undefined || !this.hasCapability(reg.capabilityId)) continue;
      const previous = this.getCapabilityValue(reg.capabilityId);
      await this.setCapabilityValue(reg.capabilityId, value).catch(this.error);
      if (previous !== null && previous !== value) {
        await this.homey.flow
          .getDeviceTriggerCard('custom_value_changed')
          .trigger(this, { name: reg.name, value, unit: reg.unit }, { slug: reg.slug })
          .catch(this.error);
      }
    }
  }

  /**
   * onAdded is called when the user adds the device, called just after pairing.
   */
  async onAdded() {
    this.log('MyGrowattBattery has been added');
  }

  /**
   * onSettings is called when the user updates the device's settings.
   * @param {object} event the onSettings event data
   * @param {object} event.oldSettings The old settings object
   * @param {object} event.newSettings The new settings object
   * @param {string[]} event.changedKeys An array of keys changed since the previous version
   * @returns {Promise<string|void>} return a custom message that will be displayed
   */
  async onSettings({
    oldSettings,
    newSettings,
    changedKeys,
  }: {
    oldSettings: { [key: string]: string };
    newSettings: { [key: string]: string };
    changedKeys: string[];
  }): Promise<string | void> {
    this.log('MyGrowattBattery settings were changed');
    if (changedKeys.indexOf('three_phase') > -1) {
      await this.syncEpsCapabilities(Boolean(newSettings.three_phase), true);
      await this.syncCustomCapabilities(this.customRegisters, true);
    }
    if (changedKeys.indexOf('custom_registers') > -1) {
      // Throws a readable error (shown in Homey) when a line is invalid, so the setting is not saved
      const list = parseCustomRegisters(newSettings.custom_registers);
      this.customRegisters = list;
      await this.syncCustomCapabilities(list);
    }
    if (changedKeys.indexOf('pollinginterval') > -1) {
      console.log('Changing the "pollinginterval" settings from', oldSettings.pollinginterval, 'to', newSettings.pollinginterval);

      this.homey.clearInterval(this.timer);
      this.timer = this.homey.setInterval(() => {
        // poll device state from inverter
        this.pollInvertor();
      }, Number(newSettings.pollinginterval) * 1000);
    }

  }

  /**
   * onRenamed is called when the user updates the device's name.
   * This method can be used this to synchronise the name to the device.
   * @param {string} name The new name
   */
  async onRenamed(name: string) {
    this.log('MyGrowattBattery was renamed');
  }

  /**
   * onDeleted is called when the user deleted the device.
   */
  async onDeleted() {
    this.log('MyGrowattBattery has been deleted');
    this.homey.clearInterval(this.timer);
  }

  delay(ms: number) {
    return new Promise((resolve) => this.homey.setTimeout(resolve, ms));
  }

  private getRegisterAddressForCapability(capability: string): number | undefined {
    const result = this.getMappingAndRegister(capability, this.holdingRegisters);
    if (!result) return undefined;
    return result.registerDefinition[0];
  }

  private processRegisterValue(capability: string, registerValue: number): number | null {
    return this.processRegisterValueCommon(capability, registerValue, this.holdingRegisters);
  }

  async updateControl(type: string, value: number) {
    const socket = new net.Socket();
    const unitID = this.getSetting('id');
    const client = new Modbus.client.TCP(socket, unitID);

    const modbusOptions = {
      host: this.getSetting('address'),
      port: this.getSetting('port'),
      unitId: this.getSetting('id'),
      timeout: 15,
      autoReconnect: false,
      logLabel: 'growatt Inverter',
      logLevel: 'error',
      logEnabled: true,
    };

    socket.setKeepAlive(false);
    socket.connect(modbusOptions);
    this.log(modbusOptions);

    socket.on('connect', () => {
      withErrorContext(`Growatt driver=${this.driver.id} device=${this.getData().id} name=${this.getName()} write=${type} unit=${unitID}`, async () => {
        this.log('Connected ...');
        let res;
        switch (type) {
          case 'priority': {
            this.log(`prioritymode value: ${value}`);
            const limit = Number(this.getCapabilityValue('exportlimitenabled'));
            this.log('export limit is:', limit);
            // All slot registers start with gridfirst1starttime
            const startRegister = this.holdingRegisters['gridfirst1starttime'][0];
            res = client.readHoldingRegisters(startRegister, 29);
            const actualRes = await res;
            await this.delay(850); // Growatt needs at least 850ms between commands
            const registers = actualRes.response.body.valuesAsArray;

            switch (value) {
              case 0:
                // disable all time slots, to enforce Load First
                if (limit === 0) {
                  // eslint-disable-next-line no-multi-assign
                  registers[2] = registers[5] = registers[8] = registers[22] = registers[25] = registers[28] = 0;
                } else {
                  // eslint-disable-next-line no-multi-assign
                  registers[22] = registers[25] = registers[28] = 0;
                }
                this.log('prioritymode Load First: all time slots for Batt&Grid set to disabled');
                break;
              case 1:
                // set Battery First slot#1 to enabled / 00:00-23:59
                registers[20] = 0; // 1100->00:00
                registers[21] = 5947; // 1101->23:59
                registers[22] = 1; // 1102->enabled
                // disable all other slots
                if (limit === 0) {
                  // eslint-disable-next-line no-multi-assign
                  registers[2] = registers[5] = registers[8] = registers[25] = registers[28] = 0;
                } else {
                  // eslint-disable-next-line no-multi-assign
                  registers[25] = registers[28] = 0;
                }
                this.log('prioritymode Batt First: slot#1 is enabled and set to 00:00-23:59');
                break;
              case 2:
                if (limit === 0) {
                  // set Grid First slot#1 to enabled / 00:00-23:59
                  registers[0] = 0; // 1080->00:00
                  registers[1] = 5947; // 1081->23:59
                  registers[2] = 1; // 1082->enabled
                  // disable all other slots
                  // eslint-disable-next-line no-multi-assign
                  registers[5] = registers[8] = registers[22] = registers[25] = registers[28] = 0;
                  this.log('prioritymode Grid First: slot#1 is enabled and set to 00:00-23:59');
                } else {
                  this.log('prioritymode Grid First: not possible, export limit is enabled');
                }
                break;
              default:
                this.log(`prioritymode unknown value: ${value}`);
            }

            const setData: number[] = Array.from(registers);
            if (limit === 0) {
              res = await client.writeMultipleRegisters(startRegister, setData);
            } else if (value !== 2) {
              // export limit is enabled, only write Batt First registers
              const modifiedSetData = setData.slice(20, 29);
              res = await client.writeMultipleRegisters(startRegister + 20, modifiedSetData);
            } else {
              res = 'Grid First: not possible, export limit is enabled';
            }
            this.log('prioritymode', res);
            // Update the changed capabilities value
            const typedValue = this.castToCapabilityType(type, value);
            this.log(`typeof typedValue: ${typeof typedValue}, value:`, typedValue);
            await Promise.all([
              this.setCapabilityValue(type, typedValue),
            ]);
            this.setSlotCapabilities('gridfirst1', setData[0], setData[1], setData[2]);
            this.setSlotCapabilities('gridfirst2', setData[3], setData[4], setData[5]);
            this.setSlotCapabilities('gridfirst3', setData[6], setData[7], setData[8]);
            this.setSlotCapabilities('battfirst1', setData[20], setData[21], setData[22]);
            this.setSlotCapabilities('battfirst2', setData[23], setData[24], setData[25]);
            this.setSlotCapabilities('battfirst3', setData[26], setData[27], setData[28]);
            break;
          }
          case 'timesync': {
            this.log(`timesync value: ${value}`);
            const now = moment().tz(this.homey.clock.getTimezone());
            const time: number[] = [now.hours(), now.minutes(), now.milliseconds() > 500 ? now.seconds() + 1 : now.seconds()];
            const date: number[] = [now.year() - 2000, now.month() + 1, now.date()];
            let format = 'hh:mm:ss';

            if (value === 1) {
              format = `DD-MM-YYYY ${format}`;
              await client.writeMultipleRegisters(45, [...date, ...time]);
            } else {
              await client.writeMultipleRegisters(48, time);
            }
            this.log(`timesync: ${now.format(format)}`);
            break;
          }
          default: {
            this.log(`${type} value: ${value}`);
            const registerAddress = this.getRegisterAddressForCapability(type);
            const regValue = this.processRegisterValue(type, value);
            if (registerAddress === undefined) {
              this.log(`${type} register mapping not found`);
            } else if (regValue === null) {
              this.log(`${type} register value not valid`);
            } else {
              this.log(`${type} register: ${registerAddress} value: ${regValue}`);
              res = await client.writeSingleRegister(registerAddress, regValue);
              this.log(type, res);
              // Update the changed capability value
              const typedValue = this.castToCapabilityType(type, value);
              this.log(`typeof typedValue: ${typeof typedValue}, value:`, typedValue);
              await this.setCapabilityValue(type, typedValue);
            }
            break;
          }
        }

        this.log('disconnect');
        client.socket.end();
        socket.end();
      })().catch(this.error);
    });

    socket.on('close', () => {
      this.log('Client closed');
    });

    socket.on('error', (err) => {
      this.log(err);
      socket.end();
      this.homey.setTimeout(() => socket.connect(modbusOptions), 4000);
    });
  }

  async updateControlProfile(type: string, startTime: string, stopTime: string, active: number) {
    const socket = new net.Socket();
    const unitID = this.getSetting('id');
    const client = new Modbus.client.TCP(socket, unitID, 500);

    const modbusOptions = {
      host: this.getSetting('address'),
      port: this.getSetting('port'),
      unitId: this.getSetting('id'),
      timeout: 15,
      autoReconnect: false,
      logLabel: 'growatt Inverter',
      logLevel: 'error',
      logEnabled: true,
    };

    socket.setKeepAlive(false);
    socket.connect(modbusOptions);
    this.log(modbusOptions);

    socket.on('connect', () => {
      withErrorContext(`Growatt driver=${this.driver.id} device=${this.getData().id} name=${this.getName()} write-profile=${type} unit=${unitID}`, async () => {
        this.log('Connected ...');
        const limit = Number(this.getCapabilityValue('exportlimitenabled'));
        const startRegister = this.holdingRegisters[`${type}starttime`]?.[0];
        if (startRegister === undefined) {
          this.log(`${type}starttime register mapping not found`);
          return;
        }
        this.log(`${type} start register: ${startRegister}`);
        if (limit === 1 && startRegister < 1100) {
          this.log('export limit is enabled, cannot change grid first time slot');
        } else {
          // Parse startTime and stopTime in "HH:MM" format
          const [hourstart, minstart] = startTime.split(':').map(Number);
          const [hourstop, minstop] = stopTime.split(':').map(Number);
          // any slot has the same structure: start time, stop time, enabled status
          const setData: number[] = [(hourstart << 8) + minstart, (hourstop << 8) + minstop, active];
          const res = await client.writeMultipleRegisters(startRegister, setData);
          this.log(type, res);
          this.setSlotCapabilities(type, setData[0], setData[1], setData[2]);
        }

        this.log('disconnect');
        client.socket.end();
        socket.end();
      })().catch(this.error);
    });

    socket.on('close', () => {
      this.log('Client closed');
    });

    socket.on('error', (err) => {
      this.log(err);
      socket.end();
      this.homey.setTimeout(() => socket.connect(modbusOptions), 4000);
    });
  }

  async updateControlPrio(type: string, hours: number, percentage: number, soc: number, ac: number) {
    const socket = new net.Socket();
    const unitID = this.getSetting('id');
    const client = new Modbus.client.TCP(socket, unitID, 500);

    const modbusOptions = {
      host: this.getSetting('address'),
      port: this.getSetting('port'),
      unitId: this.getSetting('id'),
      timeout: 15,
      autoReconnect: false,
      logLabel: 'growatt Inverter',
      logLevel: 'error',
      logEnabled: true,
    };

    socket.setKeepAlive(false);
    socket.connect(modbusOptions);
    this.log(modbusOptions);

    // Set start registers for all slots
    const startRegister = this.holdingRegisters[type]?.[0];
    if (startRegister === undefined) {
      this.log(`${type} register mapping not found`);
      return;
    }

    const minutesToAdd = Math.round((hours * 60) / 15) * 15 - 1;
    const now = moment().tz(this.homey.clock.getTimezone());
    const end = now.clone().add(minutesToAdd, 'minutes');
    let startTime = (now.hours() << 8) + now.minutes();
    let endTime = 0;
    // if end time is not today, set to 23:59
    if (end.date() !== now.date()) {
      endTime = 5947; // 23:59
    } else {
      endTime = (end.hours() << 8) + (end.minutes());
    }

    socket.on('connect', () => {
      withErrorContext(`Growatt driver=${this.driver.id} device=${this.getData().id} name=${this.getName()} write-priority=${type} unit=${unitID}`, async () => {
        this.log('Connected ...');
        // The inverter decides with its OWN clock whether a time slot is active. Use that clock
        // (holding 48/49) instead of Homey's, so a clock offset (e.g. DST not applied) cannot
        // place the slot in the past or future.
        try {
          const clock = await client.readHoldingRegisters(48, 2);
          const [invHour, invMinute] = clock.response.body.valuesAsArray as number[];
          if (invHour <= 23 && invMinute <= 59) {
            const offset = (invHour * 60 + invMinute) - (now.hours() * 60 + now.minutes());
            this.log(`inverter clock ${invHour}:${invMinute}, Homey ${now.format('HH:mm')}, offset ${offset} min`);
            startTime = (invHour << 8) + invMinute;
            const endMinutes = invHour * 60 + invMinute + minutesToAdd;
            endTime = endMinutes > 23 * 60 + 59 ? 5947 : ((Math.floor(endMinutes / 60) << 8) + (endMinutes % 60));
          }
          await this.delay(850); // Growatt needs at least 850ms between commands
        } catch (err) {
          this.log('could not read inverter clock, using Homey time', err);
        }
        const registers: number[] = Array(13).fill(0);
        registers[0] = percentage; // Charge/discharge rate limit
        registers[1] = soc; // SOC limit
        if (type === 'batfirstrate') {
          registers[2] = ac;
        } // Battery First AC charge enable
        registers[10] = startTime; // Slot start time
        registers[11] = endTime; // Slot stop time
        registers[12] = 1; // Slot enabled
        const res = await client.writeMultipleRegisters(startRegister, registers);
        this.log('prioritychange', res);
        if (type === 'gridfirstrate') {
          await Promise.all([
            this.setCapabilityValue('gfdischargerate', percentage),
            this.setCapabilityValue('batteryminsoc', soc),
            this.setCapabilityValue('gridfirst1', this.getSlotCapabilityValue(startTime, endTime, 1)),
            this.setCapabilityValue('priority', '2'),
          ]);
        } else {
          await Promise.all([
            this.setCapabilityValue('bfchargerate', percentage),
            this.setCapabilityValue('batterymaxsoc', soc),
            this.setCapabilityValue('battacchargeswitch', String(ac)),
            this.setCapabilityValue('battfirst1', this.getSlotCapabilityValue(startTime, endTime, 1)),
            this.setCapabilityValue('priority', '1'),
          ]);
        }

        this.log('disconnect');
        client.socket.end();
        socket.end();
      })().catch(this.error);
    });

    socket.on('close', () => {
      this.log('Client closed');
    });

    socket.on('error', (err) => {
      this.log(err);
      socket.end();
      this.homey.setTimeout(() => socket.connect(modbusOptions), 4000);
    });
  }

  async pollInvertor() {
    if (this.scanning) {
      this.log('skip poll: register scan running');
      return;
    }
    // A short polling interval must not stack polls: skip while the previous one is still running (at most 30 s)
    if (this.polling && Date.now() - this.pollStarted < 30000) {
      this.log('skip poll: previous poll still running');
      return;
    }
    this.pollStarted = Date.now();
    this.log('pollInvertor');
    this.log(this.getSetting('address'));

    const modbusOptions = {
      host: this.getSetting('address'),
      port: this.getSetting('port'),
      unitId: this.getSetting('id'),
      timeout: this.getSetting('pollinginterval') - 1, 
      autoReconnect: false,
      logLabel: 'Growatt Inverter',
      logLevel: 'error',
      logEnabled: true,
    };

    const socket = new net.Socket();
    const unitID = this.getSetting('id');
    const client = new Modbus.client.TCP(socket, unitID, 1000);
    socket.setKeepAlive(false);
    socket.connect(modbusOptions);

    this.polling = true;
    socket.on('connect', () => {
      withErrorContext(`Growatt driver=${this.driver.id} device=${this.getData().id} name=${this.getName()} poll unit=${unitID}`, async () => {
        this.log('Connected ...');
        this.log(modbusOptions);

        const checkRegisterRes = await checkRegisterGrowatt(this.registers, client);
        const checkHoldingRegisterRes = await checkHoldingRegisterGrowatt(this.holdingRegisters, client);
        const customValues = await readCustomRegisters(this.customRegisters, client);

        this.log('disconnect');
        client.socket.end();
        socket.end();
        const finalRes = { ...checkRegisterRes, ...checkHoldingRegisterRes };
        const before = this.numericSnapshot();
        // Homey Energy: with a home battery the inverter AC output also contains battery discharge.
        // In 'pv' mode measure_power (= solar production in Homey Energy) is the PV input instead.
        const pvMode = this.getSetting('solar_power_source') !== 'ac';
        const outputPower = finalRes.outputPower;
        const resForMapping = { ...finalRes };
        if (pvMode) delete resForMapping.outputPower;
        await this.processResult(resForMapping, this.getSetting('maxpeakpower'));
        await this.processSolar(finalRes, outputPower, pvMode);
        await this.processEps(finalRes);
        await this.processClock(finalRes);
        await this.processNet();
        await this.publishBattery(finalRes);
        await this.processCustom(customValues);
        await this.processChanges(before);
      })().catch(this.error);
    });

    socket.on('close', () => {
      this.polling = false;
      this.log('Client closed');
    });

    socket.on('timeout', () => {
      this.log('socket timed out!');
      client.socket.end();
      socket.end();
    });

    socket.on('error', (err) => {
      this.log(err);
      client.socket.end();
      socket.end();
    });
  }
}

module.exports = MyGrowattBattery;
