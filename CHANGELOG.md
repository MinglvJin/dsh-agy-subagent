# Changelog

## 0.2.0 (2026-12-27)

- Added first-class Windows support for `agy acp --stdio` through native `agy.exe`/`agy.com`.
- Windows proxy gate: reads `ProxyEnable`/`ProxyServer` via system `reg.exe`, TCP-probes the proxy, injects proxy environment variables, and fails closed before spawn when the system proxy is off/unreachable.
- Rejects `.cmd`/`.bat` as `wrapperPath` on Windows instead of treating an unverified batch shim as a trusted proxy wrapper.
- Windows process/PATH/environment handling and a platform-aware offline + live test suite; macOS strict proxy-wrapper behavior is preserved.
- Lowered the declared DSH minimum to `0.3.0-rc.4` after validating the plugin against that release.

## 0.1.0

- Initial macOS release.
