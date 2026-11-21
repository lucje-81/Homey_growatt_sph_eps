import Homey from 'homey';

interface RegisterArg {
  id: string;
  name: string;
  description?: string;
}

class MyGrowattBatteryDriver extends Homey.Driver {
  async onInit() {
    this.log('Growatt SPH driver has been initialized');

    // --- EPS ---
    this.homey.flow.getConditionCard('eps_is_active').registerRunListener(async (args) => {
      return args.device.getCapabilityValue('eps_active') === true;
    });

    this.homey.flow.getConditionCard('eps_power_above').registerRunListener(async (args) => {
      const value = args.device.getCapabilityValue('measure_power.eps');
      return typeof value === 'number' && value > Number(args.power);
    });

    // --- Any numeric value: changed since the previous reading ---
    const valueAutocomplete = async (query: string, args: any) => {
      const q = (query || '').toLowerCase();
      return (args.device?.getNumericValueList?.() ?? [])
        .filter((v: any) => v.name.toLowerCase().includes(q) || v.id.includes(q))
        .sort((a: any, b: any) => a.name.localeCompare(b.name));
    };
    const valueChanged = this.homey.flow.getDeviceTriggerCard('value_changed');
    valueChanged.registerArgumentAutocompleteListener('value', valueAutocomplete);
    valueChanged.registerRunListener(async (args, state) => args.value?.id === state.capability);

    const changedLastPoll = this.homey.flow.getConditionCard('value_changed_last_poll');
    changedLastPoll.registerArgumentAutocompleteListener('value', valueAutocomplete);
    changedLastPoll.registerRunListener(async (args) => args.device.lastChanges?.has(args.value?.id) === true);

        // --- Diagnostics: register scan ---
    this.homey.flow.getActionCard('register_scan').registerRunListener(async (args) => {
      const { count } = await args.device.runScan(args.label, args.range, args.source);
      return { registers: count };
    });

    // --- Extra (user-defined) registers ---
    const autocomplete = async (query: string, args: any): Promise<RegisterArg[]> => {
      const list = args.device?.getCustomRegisterList?.() ?? [];
      const q = (query || '').toLowerCase();
      return list
        .filter((r: any) => r.name.toLowerCase().includes(q))
        .map((r: any) => ({
          id: r.slug,
          name: r.name,
          description: `${r.source} ${r.address} (${r.type}${r.unit ? `, ${r.unit}` : ''})`,
        }));
    };

    const changed = this.homey.flow.getDeviceTriggerCard('custom_value_changed');
    changed.registerArgumentAutocompleteListener('register', autocomplete);
    changed.registerRunListener(async (args, state) => {
      // Empty selection = any register
      if (!args.register || !args.register.id) return true;
      return args.register.id === state.slug;
    });

    const getValue = (args: any): number | null => {
      if (!args.register?.id) return null;
      const value = args.device.getCapabilityValue(`growatt_custom.${args.register.id}`);
      return typeof value === 'number' ? value : null;
    };

    const above = this.homey.flow.getConditionCard('custom_value_above');
    above.registerArgumentAutocompleteListener('register', autocomplete);
    above.registerRunListener(async (args) => {
      const value = getValue(args);
      return value !== null && value > Number(args.value);
    });

    const equals = this.homey.flow.getConditionCard('custom_value_equals');
    equals.registerArgumentAutocompleteListener('register', autocomplete);
    equals.registerRunListener(async (args) => {
      const value = getValue(args);
      return value !== null && value === Number(args.value);
    });
  }
}

module.exports = MyGrowattBatteryDriver;
