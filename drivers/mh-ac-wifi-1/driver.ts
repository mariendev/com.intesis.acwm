import Homey from 'homey';
import type PairSession from 'homey/lib/PairSession';
import IntesisApi, { normalizeMac } from '../../lib/IntesisApi';
import type MhAcWifi1 from './device';

interface DiscoveredPairDevice {
  name: string;
  data: {
    id: string;
  };
  store: {
    address: string;
  };
}

class MyDriver extends Homey.Driver {

  /**
   * onInit is called when the driver is initialized.
   */
  async onInit(): Promise<void> {
    this.registerFlowCards();
    this.log('MH-AC-WIFI-1 driver has been initialized');
  }

  private registerFlowCards(): void {
    this.homey.flow.getActionCard('temperature').registerRunListener(
      async ({ degrees, device }: { degrees: number; device: MhAcWifi1 }) => {
        await device.onSetPoint(degrees);
      },
    );

    this.homey.flow.getActionCard('thermostat_mode').registerRunListener(
      async ({ mode, device }: { mode: string; device: MhAcWifi1 }) => {
        await device.onThermostatMode(mode);
      },
    );

    this.homey.flow.getConditionCard('thermostat_mode').registerRunListener(
      async ({ mode, device }: { mode: string; device: MhAcWifi1 }) => {
        return mode === device.getCapabilityValue('thermostat_mode_mh');
      },
    );

    this.homey.flow.getActionCard('fanrate').registerRunListener(
      async ({ rate, device }: { rate: string; device: MhAcWifi1 }) => {
        await device.onFanRate(rate);
      },
    );

    this.homey.flow.getConditionCard('fanrate').registerRunListener(
      async ({ when, device }: { when: string; device: MhAcWifi1 }) => {
        return when === device.getCapabilityValue('fan_rate_mh');
      },
    );

    this.homey.flow.getActionCard('vane_updown_position').registerRunListener(
      async ({ position, device }: { position: string; device: MhAcWifi1 }) => {
        await device.onVaneUpDownDirection(position);
      },
    );

    // Intesis UID 12: 0 = remote enabled, 1 = remote disabled
    this.homey.flow.getActionCard('remote_true').registerRunListener(
      async ({ device }: { device: MhAcWifi1 }) => {
        await device.onRemoteSet(0);
      },
    );

    this.homey.flow.getActionCard('remote_false').registerRunListener(
      async ({ device }: { device: MhAcWifi1 }) => {
        await device.onRemoteSet(1);
      },
    );

    this.homey.flow.getConditionCard('remote').registerRunListener(
      async ({ device }: { device: MhAcWifi1 }) => {
        return Boolean(device.getCapabilityValue('remote'));
      },
    );
  }

  async onPair(session: PairSession): Promise<void> {
    this.log('Start pairing');

    session.setHandler('list_devices', async () => {
      const devices = await this.onPairListDevices();
      const registeredIds = new Set(
        this.getDevices().map((device) => normalizeMac((device.getData() as { id?: string }).id)),
      );

      const alreadyInstalled = devices.filter((d) => registeredIds.has(normalizeMac(d.data.id))).length;
      this.log(`Devices already installed: ${alreadyInstalled} Total found: ${devices.length}`);

      if (alreadyInstalled >= devices.length) {
        await session.showView('by_ip');
        return [];
      }

      return devices;
    });

    session.setHandler('ipVerify', async (rawIp: unknown) => {
      const ip = typeof rawIp === 'string' ? rawIp.trim() : '';
      if (ip === '') {
        return false;
      }

      this.log(`Trying ${ip}`);
      try {
        const api = new IntesisApi(ip);
        const info = await api.getInfo();
        return info.wlanSTAMAC ?? false;
      } catch (err) {
        this.log(err);
        return false;
      }
    });

    session.setHandler('showView', async (viewId: string) => {
      this.log(viewId);
    });
  }

  async onPairListDevices(): Promise<DiscoveredPairDevice[]> {
    const strategy = this.getDiscoveryStrategy();
    if (!strategy) {
      return [];
    }
    const results = Object.values(strategy.getDiscoveryResults());

    const checks = await Promise.allSettled(
      results.map(async (discoverDevice): Promise<DiscoveredPairDevice> => {
        const api = new IntesisApi(discoverDevice.address);
        await api.getInfo();
        return {
          name: `MH-AC-WIFI-1 (${discoverDevice.address})`,
          data: {
            id: discoverDevice.id,
          },
          store: {
            address: discoverDevice.address,
          },
        };
      }),
    );

    const list: DiscoveredPairDevice[] = [];
    for (const check of checks) {
      if (check.status === 'fulfilled') {
        list.push(check.value);
      }
    }
    return list;
  }

}

export = MyDriver;
