# Intesis AirConWithMe (Homey Portal Fork)

Homey app to control your Mitsubishi Heavy Industries air conditioner locally via the Intesis AirConWithMe Wi-Fi module (`MH-AC-WIFI-1`).

## Why This Fork Exists

This repository is a fork of [mariendev/com.intesis.acwm](https://github.com/mariendev/com.intesis.acwm).

It was forked primarily to make the thermostat work properly on **Homey Portal**. The original driver exposed temperature controls using `.inside` sub-capabilities (`target_temperature.inside` and `measure_temperature.inside`) and a custom mode capability (`thermostat_mode_mh`). While that worked in the Homey mobile/web UI and dashboards, Homey Portal requires Homey's standard root thermostat capabilities—so the device appeared on Homey Portal, but you could not adjust the temperature with the ring.

While fixing that, the codebase was also vibe-coded and modernized into an up-to-date Homey Apps SDK v3 implementation:

- **Homey Portal & standard climate capabilities:**
  - Migrated to standard `target_temperature` (configured with `min: 18`, `max: 30`, `step: 1`) and `measure_temperature`, with automatic in-place migration for already-paired devices.
  - Added standard `thermostat_mode` (`auto`, `heat`, `cool`, `off`) synced with `onoff` and `thermostat_mode_mh` (keeping `thermostat_mode_mh` for `Dry` and `Fan` modes and existing Flows).
- **Bug fixes & reliability:**
  - Fixed the broken `remote` Flow condition card, inverted `remote_true` / `remote_false` Flow actions, and missing numeric conversion in `onRemoteSet`.
  - Properly throw errors when commands fail or the device is unavailable instead of silently succeeding in Flows/UI.
  - Switched timers to `this.homey.setInterval` / `this.homey.setTimeout`, guarded against overlapping polls and stale in-flight poll overwrites during `blindTime`, and improved MAC discovery/reconnection & `onSettings` handling.
  - Fixed timer/UI reset issues in the manual IP pairing view (`by_ip.html`) and moved the driver `icon.svg` to the standard Homey path.
- **Up-to-date tooling & architecture:**
  - Rewrote the local Intesis HTTP API client as a strict TypeScript module in `lib/IntesisApi.ts` with request serialization (protecting the module's single-threaded web server).
  - Upgraded to Node.js v22 (`compatibility: ">=12.9.0"`), `@tsconfig/node22` (`strict: true`), `@types/homey` v1.8, TypeScript 5.9, and `eslint-config-athom` v4 (`athom/homey-app`).

## Installing on Your Homey

Requires Node.js v22+ and the [Homey CLI](https://apps.developer.homey.app/the-basics/getting-started):

```bash
npm install -g homey
homey login
homey select
homey app install
```

Because the app ID (`com.intesis`) is kept identical, installing via the Homey CLI updates the app in place and automatically migrates existing paired devices on startup.

## Credits

- Upstream Homey SDK3 app by [Marien den Besten](https://github.com/mariendev/com.intesis.acwm)
- Original Intesis AirConWithMe Homey code & API client by [Ramón Baas](https://github.com/nlrb/com.intesis.acwm)
- Initial Homey app structure inspired by Peter Eier's [Daikin AI](https://github.com/PeterEIER/nl.climate.daikin)
