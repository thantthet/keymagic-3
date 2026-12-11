# KeyMagic Windows Installer

This directory contains the Inno Setup script and build script for the KeyMagic Windows installer. One installer covers both x64 and ARM64 Windows.

## Prerequisites

1. **Inno Setup 6.x**: https://jrsoftware.org/isdl.php
2. **Visual Studio 2022**: with the x64 and ARM64 C++ build tools
3. **Rust**: with the `x86_64-pc-windows-msvc` and `aarch64-pc-windows-msvc` targets
4. **CMake**: for the TSF DLL and tray manager

## Building the Installer

```cmd
cd keymagic-windows\installer
build-installer.bat
```

The script:
1. Builds the x64 TSF DLL, GUI and tray manager
2. Builds the ARM64 TSF DLL, GUI and tray manager
3. Builds the ARM64X TSF DLL (`make-arm64x.bat`)
4. Checks that every build output exists
5. Compiles `setup.iss` with Inno Setup

The installer is written to `output\KeyMagic3-Setup-<version>.exe`. The version comes from `version.txt` through `update-version.sh` / `update-version.ps1`, which update `setup.iss`.

## What Gets Installed

| Component | x64 Windows | ARM64 Windows |
|-----------|-------------|---------------|
| Configuration Manager (`keymagic.exe`) | x64 build | native ARM64 build |
| Tray manager (`keymagic-tray.exe`) | x64 build | native ARM64 build |
| TSF DLL (`TSF\<version>\KeyMagicTSF.dll`) | x64 DLL | ARM64X DLL, loads in ARM64 and emulated x64 apps |

The installer also:
- Installs the bundled keyboards from [`keyboards/bundled`](../../keyboards/bundled) to `{app}\keyboards`
- Installs the Microsoft Edge WebView2 Runtime if it's missing
- Registers the TSF DLL and removes older registered versions
- Adds the tray manager to the `Run` key so it starts with Windows, and starts it
- Unregisters the TSF DLL and removes the `Run` entry on uninstall

## Development Scripts

To register a TSF DLL for testing without installing (run as Administrator):
```powershell
.\scripts\register-tsf.ps1 -Architecture Auto
```

## Testing

After installation, verify:
1. KeyMagic appears in the language list (Settings > Time & language > Language & region)
2. The tray icon appears and shows the active keyboard
3. The Configuration Manager opens from the Start menu
4. Typing works in a text field, for example Notepad

## Troubleshooting

- **Build failures**: check that each step above completed. The script stops at the first missing output and names it.
- **Registration issues**: the installer needs administrator rights. Check that the DLL architecture matches Windows (`..\scripts\verify-arm64x.ps1` checks the ARM64X DLL).
