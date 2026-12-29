# Changelog

## 0.2.2 (2026-12-29)

- Raised the declared DSH compatibility range to `>=0.3.0-rc.4 <0.5.0` for `engines.dsh` and the DSH peer dependencies, so DSH `0.4.0-rc.2` and later 0.4.x releases pass the compatibility check. rc.2 is supported by static compatibility analysis; local runtime validation remains on `0.3.0-rc.4`.

## 0.2.1 (2026-12-27)

- Raised the declared DSH compatibility ceiling to `0.4.0-rc.1`: engines and DSH peer ranges are now `>=0.3.0-rc.4 <=0.4.0-rc.1` (0.4.0-rc.1 verified by follow-up compatibility analysis; local runtime validation remains on 0.3.0-rc.4).

## 0.2.0 (2026-12-27)

- Added first-class Windows support for `agy acp --stdio` through native `agy.exe`/`agy.com`.
- Windows proxy gate: reads `ProxyEnable`/`ProxyServer` via system `reg.exe`, TCP-probes the proxy, injects proxy environment variables, and fails closed before spawn when the system proxy is off/unreachable.
- Rejects `.cmd`/`.bat` as `wrapperPath` on Windows instead of treating an unverified batch shim as a trusted proxy wrapper.
- Windows process/PATH/environment handling and a platform-aware offline + live test suite; macOS strict proxy-wrapper behavior is preserved.
- Lowered the declared DSH minimum to `0.3.0-rc.4` after validating the plugin against that release.

## 0.1.0

- Initial macOS release.
