# KeyMagic TSF Text Service

This directory contains the Windows Text Services Framework (TSF) implementation for KeyMagic. See [../README.md](../README.md) for how it fits with the tray manager and the Configuration Manager.

## Building

### Prerequisites
- Visual Studio 2022 or later
- CMake 3.20 or later
- Windows SDK
- Rust toolchain (for building keymagic-core)

### Build Steps

Use the build script in `keymagic-windows`. It builds keymagic-core and the GUI for the target architecture, then the DLL:

```cmd
cd keymagic-windows
make.bat build arm64 Release    :: tsf\build-arm64\Release\KeyMagicTSF_arm64.dll
make.bat build x64 Release      :: tsf\build-x64\Release\KeyMagicTSF_x64.dll
```

For the ARM64 installer, `make-arm64x.bat Release` builds an ARM64X `KeyMagicTSF.dll` from the `CMakePresets.json` presets. One ARM64X DLL loads in both native ARM64 and emulated x64 processes. See [Creating-Arm64x-Binaries.md](Creating-Arm64x-Binaries.md).

## Registration

```cmd
:: Requires an administrator prompt
make.bat register x64
make.bat unregister x64
```

The installer installs and registers the DLL in a versioned folder, `{app}\TSF\<version>`.

## Development

Each key goes through keymagic-core and the result is applied in one of two modes:
- **Direct mode** (default): edits the text before the caret with TSF edit sessions, falling back to `SendInput` where edit sessions aren't reliable.
- **Composition mode**: shows the composing text as an underlined composition. Used for the hosts listed in the `CompositionModeHosts` setting.

Logging goes to `OutputDebugString`; view it with DebugView.

Key files:
- `KeyMagicTextService.cpp/h`: main TSF implementation (key events, focus, keyboard switching)
- `DirectEditSession.cpp/h`: direct mode
- `Composition*.cpp/h`: composition mode
- `TrayClient.cpp/h`: named pipe client to the tray manager
- `DllMain.cpp`, `ClassFactory.cpp`, `Registry.cpp`: COM server and registration
- `KeyMagicGuids.h`: all GUIDs/CLSIDs
- `../shared/include/keymagic_ffi.h`: FFI interface to keymagic-core

### GUIDs and CLSIDs

- **CLSID_KeyMagicTextService**: `{094A562B-D08B-4CAF-8E95-8F8031CFD24C}`: COM class ID for the text service
- **GUID_KeyMagicProfile**: `{C29D9340-87AA-4149-A1CE-F6ACAA8AF30B}`: TSF language profile identifier
- **GUID_KeyMagicLangBarButton**: `{9756F03C-080F-4692-B779-25DBEC1FE48F}`: language bar button identifier
- **GUID_KeyMagicDisplayAttributeInput**: `{2839B100-4CB8-4079-B44B-8032D4C70342}`: display attribute for composing text
- **GUID_KeyMagicPreservedKey**: `{F7D8B5A0-3E2C-4B89-9F6D-1234567890AB}`: base GUID for the preserved-key hotkeys, varied per keyboard

To generate a new GUID:
```powershell
[guid]::NewGuid().ToString()
```
