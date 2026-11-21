import Homey from 'homey';

export interface BatteryValues {
  power: number | null; // + charging / - discharging (W)
  soc: number | null; // %
  charged: number | null; // total kWh
  discharged: number | null; // total kWh
  temperature: number | null; // °C
  voltage: number | null; // V
}

/**
 * Home battery for Homey Energy. Gets its values from the linked Growatt SPH inverter device
 * after every poll, so no second Modbus connection is opened.
 */
class GrowattBatteryDevice extends Homey.Device {
  private watchdog?: NodeJS.Timeout;
  private lastUpdate = Date.now();

  async onInit() {
    this.log(`Growatt battery ${this.getName()} initialized`);
    this.watchdog = this.homey.setInterval(() => this.checkStale().catch(this.error), 60 * 1000);
  }

  async onUninit() {
    if (this.watchdog) this.homey.clearInterval(this.watchdog);
  }

  async onDeleted() {
    if (this.watchdog) this.homey.clearInterval(this.watchdog);
  }

  private async checkStale() {
    if (Date.now() - this.lastUpdate > 10 * 60 * 1000 && this.getAvailable()) {
      await this.setUnavailable('Geen gegevens van de Growatt-omvormer ontvangen').catch(this.error);
    }
  }

  async updateFromInverter(v: BatteryValues) {
    this.lastUpdate = Date.now();
    if (!this.getAvailable()) await this.setAvailable().catch(this.error);
    const set = async (cap: string, value: number | null, decimals: number) => {
      if (value === null || !Number.isFinite(value) || !this.hasCapability(cap)) return;
      const rounded = Number(value.toFixed(decimals));
      if (this.getCapabilityValue(cap) !== rounded) await this.setCapabilityValue(cap, rounded).catch(this.error);
    };
    await set('measure_power', v.power, 0);
    await set('measure_battery', v.soc, 0);
    await set('meter_power.charged', v.charged, 1);
    await set('meter_power.discharged', v.discharged, 1);
    await set('measure_temperature', v.temperature, 1);
    await set('measure_voltage', v.voltage, 1);
  }
}

module.exports = GrowattBatteryDevice;
