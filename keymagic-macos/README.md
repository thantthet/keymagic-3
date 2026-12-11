# KeyMagic 3 macOS Input Method

This is the macOS implementation of KeyMagic 3 using the Input Method Kit (IMK) framework.

**Note**: This is a standalone macOS project that is not part of the Rust cargo workspace. It uses Swift to integrate with macOS IMK and links against the keymagic-core static library.

## Overview

KeyMagic on macOS is two app bundles:

| Bundle | Location | Role |
|--------|----------|------|
| `KeyMagic3.app` | `/Applications` | Configuration Manager (the shared Tauri GUI in [`keymagic-shared/gui`](../keymagic-shared/gui)) |
| `KeyMagic3-Server.app` | `~/Library/Input Methods` | The input method (this directory) |

The DMG ships only `KeyMagic3.app`. The input method is bundled inside it (`Contents/Resources/KeyMagic3-Server.app`), and the Configuration Manager installs it into `~/Library/Input Methods`.

Both read the same files:
- Configuration: `~/Library/Preferences/net.keymagic/config.plist`
- Keyboards: `~/Library/Application Support/KeyMagic/Keyboards/`

## Architecture

```
keymagic-macos/
├── Makefile                     # Builds core, input method and GUI
├── Info.plist                   # Input method bundle metadata
├── assets/                      # DMG background
├── scripts/
│   ├── package-macos-dmg.sh     # Builds the DMG
│   ├── sign-bundle.sh           # Signs the bundles
│   └── list-certificates.sh
└── src/swift/
    ├── main.swift               # Entry point, IMK server
    ├── KMInputController.swift  # Key handling, composition and direct mode
    ├── KMConfiguration.swift    # Reads the shared config, watches for changes
    ├── KMKeyboardSwitcher.swift # Keyboard list shown while a switch hotkey is held
    ├── MacHotkey.swift          # Hotkey parsing and matching
    ├── KeycodeMapping.swift     # macOS keycode to VirtualKey mapping
    ├── KMUpdateCheck.swift      # Starts the Configuration Manager daily to check for updates
    └── KeyMagic-Bridging-Header.h
```

Swift calls keymagic-core's FFI functions directly through the bridging header. There is no intermediate C layer.

### Input Modes

- **Direct mode** (default): The text goes straight into the field. It is typed with key presses (backspaces, then Unicode key events), which needs Accessibility permission. In Safari the text after the backspaces is inserted by the input method instead, because Safari pages can receive Unicode key presses before the backspaces. Fields that delete more than one character per backspace (such as Slate editors) get input-method edits.
- **Composition mode**: The composing text is shown as underlined marked text. Used for the apps listed in the configuration's `composition_mode` hosts, and everywhere while Accessibility isn't allowed.

The Configuration Manager asks for Accessibility only when you click **Allow…**; the input method never prompts while you type.

### Key Processing Flow

1. IMK sends key events to `KMInputController.handle(_:client:)`
2. Swift converts the macOS keycode to a VirtualKey and calls `keymagic_engine_process_key()`
3. The engine returns the composing text and the edit to make
4. Swift applies it as marked text (composition mode) or edits the field (direct mode)

## Building

### Prerequisites

- Xcode Command Line Tools
- Rust toolchain with the `aarch64-apple-darwin` and `x86_64-apple-darwin` targets
- Tauri CLI (`cargo install tauri-cli`)

### Build Commands

```bash
make all                       # Core, input method and GUI (release, universal)
BUILD_CONFIG=debug make all    # Debug build
make build-core                # Only the Rust core library
make build-swift               # Only the input method bundle
make build-gui                 # Only the Configuration Manager
make clean
make help
```

### Packaging

```bash
./scripts/package-macos-dmg.sh
```

## Installation for Development

```bash
make install        # Input method to ~/Library/Input Methods, GUI to /Applications
make install-imk    # Input method only
make uninstall
```

The Makefile doesn't sign the bundle, and an unsigned replaced input method fails to launch. After installing, sign it and restart the running input method:

```bash
codesign --force --deep --sign - ~/Library/Input\ Methods/KeyMagic3-Server.app
pkill -f 'Input Methods/KeyMagic3-Server.app'
```

An ad-hoc signature changes with every build, so macOS forgets the Accessibility permission each time. Sign with an Apple Development certificate instead to keep it.

On a first install, log out and back in, then add KeyMagic in System Settings > Keyboard > Input Sources.

## Debugging

Debug builds (`BUILD_CONFIG=debug`) write a log with the typed text to `~/Library/Logs/KeyMagic3-debug.log`. Release builds log through NSLog with the text redacted. See [ViewIMKLogs.md](ViewIMKLogs.md).
