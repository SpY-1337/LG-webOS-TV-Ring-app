# Ring TV for LG webOS

An unofficial Ring camera app for LG smart TVs, built with Preact and TypeScript.
The same two packages run on webOS 5 and later, with a Chromium 68 compatibility check.

## Download and install

Download both `.ipk` files from [Releases](https://github.com/SpY-1337/LG-webOS-TV-Ring-app/releases):

- `com.family.ringtv_1.0.0_all.ipk` — the app and its background services.
- `com.family.ringtv.bar_1.0.0_all.ipk` — the hidden companion for the doorbell bar.

Install them with your preferred webOS sideloading tool, or use the commands below.
Developer Mode must be active for ordinary developer installations. Keep its session
extended: expiry can remove sideloaded applications and their saved login.

Open Ring on the TV and sign in with your own Ring account and verification code.
Each TV should have its own login session. No developer account or saved credentials
are included in the downloads.

```sh
# After configuring your TV as an ares device named my-tv:
ares-install --device my-tv com.family.ringtv_1.0.0_all.ipk
ares-install --device my-tv com.family.ringtv.bar_1.0.0_all.ipk
ares-launch --device my-tv com.family.ringtv
```

Use an in-place install when updating to keep your TV's saved login. Uninstalling first
removes that login. Installation on webOS 5 can require retries after `ipk verified failed`.

## Features

- Camera dashboard, snapshots, live video, and recording history.
- Multi-view, camera shuffle, digital zoom, and audio mute.
- Doorbell alerts and an optional companion bar over other applications.
- Camera health, supported camera controls, quick replies, and siren controls.
- Optional Philips Hue doorbell lighting.
- Remote navigation, light and dark themes.

On webOS 5, multi-view uses one live camera with snapshots for the remaining cameras.
Overlay support and background behavior vary with TV firmware. If video becomes stuck,
exit the app and reopen it. Device and account support depend on Ring's services.

## Build from source

Use Node.js 24 or later. Tests also require OpenSSL 3. On Windows, the test helper
can use OpenSSL bundled with Git for Windows. Test TLS material is generated in a
temporary directory and removed after loading.

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run package
npm run check:release
```

`dist/` contains the main app, the companion bar, staged services, and both IPKs.
Release builds are minified without source maps. `npm run build -- --dev` makes
a readable build. Every build checks both bundles against Chromium 68 and verifies
the services against the older webOS Node.js runtime.

To build and install directly on a configured TV:

```sh
node tools/deploy.mjs --tv my-tv
```

This installs both packages in place. `--force-remove` clears the existing login.

## Privacy and contributions

Sign in on your own TV. Keep tokens, passwords, pairing keys, device inventories,
private network details, recordings, and diagnostic captures out of commits and issues.
Use synthetic fixtures for tests. See [SECURITY.md](SECURITY.md) for reporting guidance.

## License and assets

Original project code is available under the [MIT license](LICENSE).
The existing app wording and assets are retained. Third-party fonts, artwork, and
trademarks are excluded from the MIT grant; see [third-party notices](THIRD_PARTY_NOTICES.md).

This is an independent project, unaffiliated with Ring, Amazon, or LG.
