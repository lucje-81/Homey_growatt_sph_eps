import Homey from 'homey';

class GrowattBatteryDriver extends Homey.Driver {
  async onInit() {
    this.log('Growatt home battery driver initialized');
  }

  /** Offer one battery device per Growatt SPH inverter that has no battery device yet. */
  async onPairListDevices() {
    const inverters = this.homey.drivers.getDriver('growatt_sph').getDevices();
    const linked = new Set(this.getDevices().map((d) => d.getData().inverterId));
    return inverters
      .filter((inv) => !linked.has(inv.getData().id))
      .map((inv) => ({
        name: `${inv.getName()} batterij`,
        data: { id: `${inv.getData().id}-battery`, inverterId: inv.getData().id },
      }));
  }
}

module.exports = GrowattBatteryDriver;
