# KeyMagic Windows Implementation

This directory contains the Windows-specific parts of KeyMagic:

- **TSF Text Service** (`tsf/`): the input method, a Text Services Framework DLL (C++)
- **Tray Manager** (`tray-manager/`): the system tray app that shows and switches the active keyboard (C++)
- **Installer** (`installer/`): Inno Setup scripts for the single x64/ARM64 installer

The Configuration Manager is the shared Tauri GUI in [`keymagic-shared/gui`](../keymagic-shared/gui), built as the `keymagic-gui` crate.

## Project Structure

```
keymagic-windows/
├── make.bat                  # Build, register and clean the TSF DLL and GUI
├── make-arm64x.bat           # Build the ARM64X TSF DLL used by the ARM64 install
├── tsf/                      # TSF Text Service (C++)
│   ├── CMakeLists.txt
│   ├── CMakePresets.json    # ARM64 / ARM64EC presets for the ARM64X build
│   └── src/
│       ├── DllMain.cpp, ClassFactory.*, Registry.*   # COM server and registration
│       ├── KeyMagicTextService.*                     # Main TSF implementation
│       ├── DirectEditSession.*                       # Direct mode (edit sessions, SendInput fallback)
│       ├── Composition.*, CompositionEditSession.*   # Composition mode
│       ├── DisplayAttribute.*                        # Composition underline
│       ├── KeyProcessingUtils.*                      # Key to engine input conversion
│       ├── ProcessDetector.*                         # Host process detection for mode selection
│       ├── TrayClient.*                              # Named pipe client to the tray manager
│       ├── HUD.*                                     # On-screen keyboard switch notices
│       └── KeyMagicGuids.h                           # CLSID and GUIDs
├── tray-manager/             # Tray Manager (C++)
│   ├── make.bat
│   ├── include/
│   └── src/
│       ├── TrayManager.*, TrayIcon.*                 # Tray icon and keyboard menu
│       ├── NamedPipeServer.*                         # IPC with the TSF DLL
│       ├── RegistryMonitor.*, ProfileMonitor.*       # Settings changes, whether KeyMagic is the active input method
│       ├── IconVisibilityManager.*                   # Keeps the icon out of the overflow area
│       └── KeyboardPreviewWindow.*                   # Keyboard preview popup
├── shared/include/           # Headers shared by TSF and tray manager (FFI, registry, protocol)
├── scripts/                  # Build helpers (Visual Studio detection, ARM64X checks)
└── installer/                # Inno Setup installer
```

## Building

### Prerequisites
- Visual Studio 2022 or later, with the ARM64 build tools for ARM64 builds
- CMake 3.20+
- Rust toolchain (stable-msvc), with the target for the architecture you build
- Windows SDK
- Inno Setup 6 (installer only)

### Commands

```cmd
cd keymagic-windows

:: TSF DLL + GUI
make.bat build              :: ARM64 Release (default)
make.bat build x64          :: x64 Release
make.bat build x64 Debug    :: x64 Debug

:: Tray manager
cd tray-manager
make.bat build x64 Release
cd ..

:: Register / unregister the TSF DLL (requires admin)
make.bat register
make.bat unregister

:: Build status and cleanup
make.bat status
make.bat clean

:: Full installer for x64 and ARM64 (see installer/README.md)
cd installer
build-installer.bat
```

## Architecture

### TSF Text Service

The text service processes each key through keymagic-core and applies the result in one of two modes:

1. **Direct mode (default)**: The text goes straight into the document, with no composition underline.
   - Uses TSF edit sessions to replace the text before the caret
   - Falls back to `SendInput` (backspaces and Unicode packets) where edit sessions aren't reliable
   - Injected keys carry a signature in their extra info, so the service can skip its own backspaces

2. **Composition mode**: The engine's composing text is shown as an underlined composition and committed when a word ends or focus leaves the field.
   - Used for the processes listed in the `CompositionModeHosts` setting, which the Configuration Manager edits
   - For `msedgewebview2.exe`, the host app's process name is used

### Tray Manager

`keymagic-tray.exe` starts with Windows (the installer adds it to the `Run` key) and owns the tray icon. It shows the active keyboard's icon, lets you switch keyboards from its menu, and keeps the icon promoted out of the taskbar's overflow area (also after Explorer restarts).

The TSF DLL connects to it over a per-user named pipe (`\\.\pipe\KeyMagicTray-<SID>`) to report focus and keyboard changes. The TSF DLL doesn't write the registry itself, because packaged (MSIX) apps such as Notepad get a private copy of `HKCU`. The tray manager saves the selected keyboard and signals the `Global\KeyMagicRegistryUpdate` event, which the TSF instances in every process listen for.

### Settings

Settings live in the registry under `HKEY_CURRENT_USER\Software\KeyMagic`:
- `Settings`: `DefaultKeyboard`, `CompositionModeHosts`, `EnabledLanguages` and other options
- `Keyboards`: one subkey per installed keyboard

Keyboard files are stored in `%LOCALAPPDATA%\KeyMagic\Keyboards`. Bundled keyboards ship in `{app}\keyboards`.

### ARM64

The ARM64 install uses an ARM64X TSF DLL (built by `make-arm64x.bat`), so one DLL loads in both native ARM64 and emulated x64 processes. See [tsf/README.md](tsf/README.md).
