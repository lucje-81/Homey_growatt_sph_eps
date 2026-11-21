import Homey from 'homey';

class GrowattEpsApp extends Homey.App {
  async onInit() {
    this.log('Growatt SPH + EPS app has been initialized');
  }
}

module.exports = GrowattEpsApp;
