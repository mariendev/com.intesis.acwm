import Homey, { DiscoveryResult } from 'homey';
import IntesisApi, { IntesisApiError, normalizeMac } from '../../lib/IntesisApi';

type StandardThermostatMode = 'auto' | 'heat' | 'cool' | 'off';

interface DeviceSettings {
  address?: string;
  username?: string;
  password?: string;
  interval?: number;
}

class MhAcWifi1 extends Homey.Device {
  private static readonly MAX_POLL_FAILURES = 3;
  private static readonly RECONNECT_INTERVAL_MS = 60 * 1000;
  private static readonly BLIND_TIME_MS = 5000;
  private static readonly INVALID_DATAPOINT_VALUE = 32768;
  private static readonly TARGET_TEMPERATURE_OPTIONS = {
    min: 18,
    max: 30,
    step: 1,
  };

  private static readonly MH_TO_THERMOSTAT_MODE: Record<string, StandardThermostatMode | null> = {
    0: 'auto',
    1: 'heat',
    2: null, // Dry (no standard Homey thermostat_mode value)
    3: null, // Fan (no standard Homey thermostat_mode value)
    4: 'cool',
  };

  private static readonly THERMOSTAT_MODE_TO_MH: Record<string, string> = {
    auto: '0',
    heat: '1',
    cool: '4',
  };

  private api?: IntesisApi;
  private pollTimer?: NodeJS.Timeout;
  private blindTimeTimer?: NodeJS.Timeout;
  private blindTime = false;
  private isPolling = false;
  private lastReconnectAttempt = 0;
  private consecutivePollFailures = 0;

  /**
   * onInit is called when the device is initialized.
   */
  async onInit(): Promise<void> {
    await this.migrateCapabilities();

    this.registerCapabilityListener('onoff', this.onPowerOnoff.bind(this));
    this.registerCapabilityListener('thermostat_mode', this.onStandardThermostatMode.bind(this));
    this.registerCapabilityListener('thermostat_mode_mh', this.onThermostatMode.bind(this));
    this.registerCapabilityListener('fan_rate_mh', this.onFanRate.bind(this));
    this.registerCapabilityListener('vane_updown_position_mh', this.onVaneUpDownDirection.bind(this));
    this.registerCapabilityListener('remote_mh', this.onRemoteSet.bind(this));
    this.registerCapabilityListener('target_temperature', this.onSetPoint.bind(this));

    const { address } = this.getStore() as { address?: string };

    this.log(`Initializing ${address ?? 'unknown'} API available? ${this.api === undefined ? 'No' : 'Yes'}`);

    await this.syncAddressSetting(address);

    if (address && this.api === undefined) {
      this.api = new IntesisApi(address);

      const { password, username, interval } = this.getTypedSettings();
      await this.login(username, password);

      // Set up polling
      this.setPollTimer(interval);
    }

    this.log(`${this.getName()} device has been initialized`);
  }

  /**
   * Migrate already-paired devices from the legacy `.inside` temperature sub-capabilities
   * to standard root `target_temperature`, `measure_temperature`, and `thermostat_mode`
   * capabilities, and ensure `target_temperature` options (min/max/step) are applied.
   */
  private async migrateCapabilities(): Promise<void> {
    if (!this.hasCapability('remote_mh')) {
      await this.addCapability('remote_mh');
    }

    if (!this.hasCapability('thermostat_mode')) {
      await this.addCapability('thermostat_mode');
      const isOn = Boolean(this.getCapabilityValue('onoff'));
      const mhMode = this.getCapabilityValue('thermostat_mode_mh') as string | null;
      const mapped = MhAcWifi1.mapToThermostatMode(isOn, mhMode);
      if (mapped !== null) {
        await this.setCapabilityValue('thermostat_mode', mapped);
      }
    }

    if (!this.hasCapability('target_temperature')) {
      const previousTarget = this.hasCapability('target_temperature.inside')
        ? this.getCapabilityValue('target_temperature.inside')
        : null;
      await this.addCapability('target_temperature');
      await this.setCapabilityOptions('target_temperature', MhAcWifi1.TARGET_TEMPERATURE_OPTIONS);
      if (
        typeof previousTarget === 'number'
        && previousTarget >= MhAcWifi1.TARGET_TEMPERATURE_OPTIONS.min
        && previousTarget <= MhAcWifi1.TARGET_TEMPERATURE_OPTIONS.max
      ) {
        await this.setCapabilityValue('target_temperature', previousTarget);
      }
    } else {
      const currentOpts = (this.getCapabilityOptions('target_temperature') as Record<string, unknown> | undefined) ?? {};
      if (
        currentOpts.min !== MhAcWifi1.TARGET_TEMPERATURE_OPTIONS.min
        || currentOpts.max !== MhAcWifi1.TARGET_TEMPERATURE_OPTIONS.max
        || currentOpts.step !== MhAcWifi1.TARGET_TEMPERATURE_OPTIONS.step
      ) {
        await this.setCapabilityOptions('target_temperature', MhAcWifi1.TARGET_TEMPERATURE_OPTIONS);
      }
    }

    if (this.hasCapability('target_temperature.inside')) {
      await this.removeCapability('target_temperature.inside');
    }

    if (!this.hasCapability('measure_temperature')) {
      const previousMeasure = this.hasCapability('measure_temperature.inside')
        ? this.getCapabilityValue('measure_temperature.inside')
        : null;
      await this.addCapability('measure_temperature');
      if (typeof previousMeasure === 'number') {
        await this.setCapabilityValue('measure_temperature', previousMeasure);
      }
    }

    if (this.hasCapability('measure_temperature.inside')) {
      await this.removeCapability('measure_temperature.inside');
    }
  }

  private getTypedSettings(): { username: string; password: string; interval: number } {
    const settings = this.getSettings() as DeviceSettings;
    return {
      username: settings.username ?? 'admin',
      password: settings.password ?? 'admin',
      interval: settings.interval ?? 10,
    };
  }

  private ensureReady(): IntesisApi {
    if (!this.api || !this.getAvailable()) {
      throw new Error(this.homey.__('device.not_available'));
    }
    return this.api;
  }

  private static mapToThermostatMode(isOn: boolean, mhMode: string | null): StandardThermostatMode | null {
    if (!isOn) {
      return 'off';
    }
    if (mhMode === null) {
      return null;
    }
    return MhAcWifi1.MH_TO_THERMOSTAT_MODE[mhMode] ?? null;
  }

  /**
   * The Intesis module needs time to communicate to the unit itself to retrieve the set values.
   * With the blind time we enforce that we never apply polled values directly after setting new values.
   */
  private enforceBlindTime(): void {
    if (this.blindTimeTimer !== undefined) {
      this.homey.clearTimeout(this.blindTimeTimer);
    }
    this.blindTime = true;

    this.blindTimeTimer = this.homey.setTimeout(() => {
      this.blindTime = false;
      this.updateAllValues().catch((err) => this.error(err));
    }, MhAcWifi1.BLIND_TIME_MS);
  }

  async onPowerOnoff(value: boolean): Promise<void> {
    const api = this.ensureReady();
    this.log('onPowerOnoff', value);
    await api.setDataPointValue(1, value ? 1 : 0);

    this.enforceBlindTime();
    await this.setCapabilityValue('onoff', value);
    const mhMode = this.getCapabilityValue('thermostat_mode_mh') as string | null;
    await this.setCapabilityValue('thermostat_mode', MhAcWifi1.mapToThermostatMode(value, mhMode));
  }

  async onStandardThermostatMode(value: string): Promise<void> {
    const api = this.ensureReady();
    this.log('onStandardThermostatMode', value);

    if (value === 'off') {
      await api.setDataPointValue(1, 0);
      this.enforceBlindTime();
      await this.setCapabilityValue('onoff', false);
      await this.setCapabilityValue('thermostat_mode', 'off');
      return;
    }

    const mhMode = MhAcWifi1.THERMOSTAT_MODE_TO_MH[value];
    if (mhMode === undefined) {
      throw new Error(`Unsupported thermostat mode: ${value}`);
    }

    await api.setDataPointValue(2, Number(mhMode));
    if (!this.getCapabilityValue('onoff')) {
      await api.setDataPointValue(1, 1);
      await this.setCapabilityValue('onoff', true);
    }

    this.enforceBlindTime();
    await this.setCapabilityValue('thermostat_mode_mh', mhMode);
    await this.setCapabilityValue('thermostat_mode', value);
  }

  async onThermostatMode(value: string): Promise<void> {
    const api = this.ensureReady();
    this.log('onThermostatMode', value);
    await api.setDataPointValue(2, Number(value));

    this.enforceBlindTime();
    await this.setCapabilityValue('thermostat_mode_mh', String(value));
    const isOn = Boolean(this.getCapabilityValue('onoff'));
    await this.setCapabilityValue('thermostat_mode', MhAcWifi1.mapToThermostatMode(isOn, String(value)));
  }

  async onFanRate(value: string): Promise<void> {
    const api = this.ensureReady();
    this.log('onFanRate', value);
    await api.setDataPointValue(4, Number(value));

    this.enforceBlindTime();
    await this.setCapabilityValue('fan_rate_mh', String(value));
  }

  async onRemoteSet(value: string | number): Promise<void> {
    const api = this.ensureReady();
    const numericValue = Number(value);
    this.log('onRemoteSet', numericValue);
    await api.setDataPointValue(12, numericValue);

    this.enforceBlindTime();
    await this.setCapabilityValue('remote_mh', String(numericValue));
    await this.setCapabilityValue('remote', numericValue === 0);
  }

  async onVaneUpDownDirection(value: string): Promise<void> {
    const api = this.ensureReady();
    this.log('onVaneUpDownDirection', value);
    await api.setDataPointValue(5, Number(value));

    this.enforceBlindTime();
    await this.setCapabilityValue('vane_updown_position_mh', String(value));
  }

  async onSetPoint(value: number): Promise<void> {
    const api = this.ensureReady();
    const rounded = Math.round(value);
    this.log('onSetpoint', rounded);
    await api.setDataPointValue(9, rounded * 10);

    this.enforceBlindTime();
    await this.setCapabilityValue('target_temperature', rounded);
  }

  async updateAllValues(): Promise<void> {
    if (this.isPolling) {
      return;
    }

    this.isPolling = true;
    try {
      // Keep trying to reconnect, but not on every poll while the unit is unreachable
      if (!this.getAvailable() && Date.now() - this.lastReconnectAttempt >= MhAcWifi1.RECONNECT_INTERVAL_MS) {
        this.lastReconnectAttempt = Date.now();
        this.log(`${this.getName()} not available, retry connect`);
        const { password, username } = this.getTypedSettings();
        await this.login(username, password, false, false);
      }

      if (!this.api || !this.getAvailable() || this.blindTime) {
        return;
      }

      let result;
      try {
        result = await this.api.getDataPointValue();
      } catch (err) {
        this.error(err);
        await this.handlePollFailure(MhAcWifi1.errorMessage(err));
        return;
      }

      // Discard stale poll results if a user command started blindTime while the request was in flight
      if (this.blindTime) {
        return;
      }

      this.consecutivePollFailures = 0;

      let polledOnOff: boolean | undefined;
      let polledMhMode: string | undefined;

      for (const x of result) {
        try {
          switch (x.uid) {
            case 1:
              polledOnOff = x.value === 1;
              await this.setCapabilityValue('onoff', polledOnOff);
              break;
            case 2:
              polledMhMode = String(x.value);
              await this.setCapabilityValue('thermostat_mode_mh', polledMhMode);
              break;
            case 4:
              await this.setCapabilityValue('fan_rate_mh', String(x.value));
              break;
            case 5:
              await this.setCapabilityValue('vane_updown_position_mh', String(x.value));
              break;
            case 9:
              if (x.value !== MhAcWifi1.INVALID_DATAPOINT_VALUE) {
                await this.setCapabilityValue('target_temperature', x.value / 10);
              }
              break;
            case 10:
              await this.setCapabilityValue('measure_temperature', x.value / 10);
              await this.setCapabilityValue('measure_temperature_inside', x.value / 10);
              break;
            case 12:
              await this.setCapabilityValue('remote', Number(x.value) === 0);
              await this.setCapabilityValue('remote_mh', String(x.value));
              break;
            case 37:
              await this.setCapabilityValue('measure_temperature_outside', x.value / 10);
              break;
            default:
              break;
          }
        } catch (err) {
          this.error(err);
        }
      }

      if (polledOnOff !== undefined || polledMhMode !== undefined) {
        const effectiveOn = polledOnOff ?? Boolean(this.getCapabilityValue('onoff'));
        const effectiveMode = polledMhMode ?? (this.getCapabilityValue('thermostat_mode_mh') as string | null);
        try {
          await this.setCapabilityValue('thermostat_mode', MhAcWifi1.mapToThermostatMode(effectiveOn, effectiveMode));
        } catch (err) {
          this.error(err);
        }
      }
    } finally {
      this.isPolling = false;
    }
  }

  // Set up timer to poll status of the device
  setPollTimer(interval: number): void {
    if (this.pollTimer !== undefined) {
      this.homey.clearInterval(this.pollTimer);
    }
    this.pollTimer = this.homey.setInterval(() => {
      this.updateAllValues().catch((err) => this.error(err));
    }, (interval ?? 10) * 1000);
  }

  /**
   * onAdded is called when the user adds the device, called just after pairing.
   */
  async onAdded(): Promise<void> {
    this.log(`${this.getName()} has been added`);
  }

  /**
   * onSettings is called when the user updates the device's settings.
   */
  async onSettings({
    newSettings,
    changedKeys,
  }: {
    oldSettings: Record<string, unknown>;
    newSettings: Record<string, unknown>;
    changedKeys: string[];
  }): Promise<string | void> {
    const addressChanged = changedKeys.includes('address');
    const credentialsChanged = changedKeys.includes('username') || changedKeys.includes('password');
    const interval = typeof newSettings.interval === 'number' ? newSettings.interval : 10;

    // If only the polling interval changed and we already have a working session, just update the timer
    if (!addressChanged && !credentialsChanged) {
      if (this.api) {
        this.setPollTimer(interval);
      }
      this.log(`${this.getName()} settings were changed`);
      return;
    }

    const newAddress = String(newSettings.address ?? '').trim();
    const username = String(newSettings.username ?? 'admin');
    const password = String(newSettings.password ?? 'admin');
    let newApi: IntesisApi | undefined;

    if (addressChanged || !this.api) {
      if (newAddress === '') {
        throw new Error(this.homey.__('device.address_empty'));
      }
      // Make sure there really is an Intesis unit on the new address before switching
      newApi = new IntesisApi(newAddress);
      try {
        await newApi.getInfo();
      } catch (err) {
        this.log(`Could not reach ${newAddress}: ${MhAcWifi1.errorMessage(err)}`);
        throw new Error(this.homey.__('device.address_not_found', { address: newAddress }));
      }
    }

    if (this.api) {
      try {
        await this.api.logout();
      } catch (err) {
        // The old session may already be gone, that should not block applying the new credentials
        this.log(`Logout failed, continuing: ${MhAcWifi1.errorMessage(err)}`);
      }
    }

    const previousApi = this.api;
    if (newApi) {
      this.api = newApi;
    }

    // Throw on failure so the user sees the error in the settings screen
    try {
      await this.login(username, password, true);
    } catch (err) {
      // The settings are rejected, so keep talking to the old address
      this.api = previousApi;
      throw err;
    }

    if (newApi) {
      await this.setStoreValue('address', newAddress);
    }

    // Always (re)start polling: it is not running if the initial login failed
    this.setPollTimer(interval);

    this.log(`${this.getName()} settings were changed`);
  }

  /**
   * The address lives in the store (set during pairing and updated by discovery),
   * mirror it into the settings so the user can see and edit it.
   */
  private async syncAddressSetting(address?: string): Promise<void> {
    if (address != null && this.getSetting('address') !== address) {
      await this.setSettings({ address });
    }
  }

  /**
   * Polls that keep failing mean the unit is unreachable (or the address now belongs to another device).
   * Mark the device unavailable so it doesn't show stale values, the reconnect logic takes it from there.
   */
  private async handlePollFailure(message: string): Promise<void> {
    this.consecutivePollFailures++;
    if (this.consecutivePollFailures >= MhAcWifi1.MAX_POLL_FAILURES) {
      this.consecutivePollFailures = 0;
      this.log(`${this.getName()} did not respond ${MhAcWifi1.MAX_POLL_FAILURES} times in a row: ${message}`);
      await this.setUnavailable(this.homey.__('device.error', { message }));
    }
  }

  private static errorMessage(err: unknown): string {
    if (err instanceof Error) {
      return err.message;
    }
    if (typeof err === 'string') {
      return err;
    }
    return 'Unknown';
  }

  async login(
    username: string,
    password: string,
    throwError = false,
    pollAfterLogin = true,
  ): Promise<void> {
    if (!this.api) {
      await this.setUnavailable(this.homey.__('device.api_unavailable'));
      return;
    }

    try {
      await this.api.login(username, password);
    } catch (err) {
      const message = MhAcWifi1.errorMessage(err);
      this.error(`Login error: ${message}`);
      if (throwError) {
        throw new Error(message);
      }
      await this.setUnavailable(this.homey.__('device.error', { message }));
      if (!(err instanceof IntesisApiError && err.code === 5)) {
        this.error(err);
      }
      return;
    }

    await this.setAvailable();
    if (pollAfterLogin) {
      await this.updateAllValues();
    }
  }

  /**
   * onRenamed is called when the user updates the device's name.
   */
  async onRenamed(name: string): Promise<void> {
    this.log(`${this.getName()} was renamed to ${name}`);
  }

  /**
   * onDeleted is called when the user deleted the device.
   */
  async onDeleted(): Promise<void> {
    this.clearTimers();
    this.log(`${this.getName()} has been deleted`);
  }

  /**
   * onUninit is called when the device is unloaded (app stop/restart or deletion).
   */
  async onUninit(): Promise<void> {
    this.clearTimers();
  }

  private clearTimers(): void {
    if (this.pollTimer !== undefined) {
      this.homey.clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.blindTimeTimer !== undefined) {
      this.homey.clearTimeout(this.blindTimeTimer);
      this.blindTimeTimer = undefined;
    }
  }

  onDiscoveryResult(discoveryResult: DiscoveryResult): boolean {
    const data = this.getData() as { id?: string };
    return normalizeMac(data.id) === normalizeMac(discoveryResult.id);
  }

  async onDiscoveryAvailable(discoveryResult: DiscoveryResult): Promise<void> {
    this.log(`${this.getName()} discovered at ${discoveryResult.address}`);

    const { address: storedAddress } = this.getStore() as { address?: string };
    const addressChanged = Boolean(discoveryResult.address) && storedAddress !== discoveryResult.address;

    if (addressChanged) {
      await this.setStoreValue('address', discoveryResult.address);
      await this.syncAddressSetting(discoveryResult.address);
      this.api = new IntesisApi(discoveryResult.address);
    } else if (this.api === undefined && discoveryResult.address) {
      this.api = new IntesisApi(discoveryResult.address);
    }

    if (addressChanged || !this.getAvailable() || this.pollTimer === undefined) {
      const { password, username, interval } = this.getTypedSettings();
      await this.login(username, password);
      this.setPollTimer(interval);
    }
  }

  async onDiscoveryAddressChanged(discoveryResult: DiscoveryResult): Promise<void> {
    this.log(`${this.getName()} ip changed to ${discoveryResult.address}`);
    await this.setStoreValue('address', discoveryResult.address);
    await this.syncAddressSetting(discoveryResult.address);

    this.api = new IntesisApi(discoveryResult.address);

    const { password, username, interval } = this.getTypedSettings();
    await this.login(username, password);
    this.setPollTimer(interval);
  }

  async onDiscoveryLastSeenChanged(discoveryResult: DiscoveryResult): Promise<void> {
    if (this.api && !this.getAvailable()) {
      this.log(`${this.getName()} seen again on network, retrying login`);
      const { password, username } = this.getTypedSettings();
      await this.login(username, password);
    }
  }

}

export = MhAcWifi1;
