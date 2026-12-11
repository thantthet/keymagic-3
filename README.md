# KeyMagic 3

**KeyMagic: Rust-powered, future-ready**

A modern rewrite of the KeyMagic input method editor in Rust, focusing on performance, memory safety, and cross-platform compatibility. This project is the successor to the original KeyMagic IME, rebuilt from the ground up.

## Installation

Download the latest release from the [releases page](https://github.com/thantthet/keymagic-3/releases):

| Platform | File |
|----------|------|
| Windows (x64 and ARM64) | `KeyMagic3-Setup-x.x.x.exe` |
| macOS | `KeyMagic3-x.x.x.dmg` |
| Debian / Ubuntu | `keymagic3_x.x.x_amd64.deb`, `keymagic3_x.x.x_arm64.deb` |
| Fedora / RHEL | `keymagic3-x.x.x-1.x86_64.rpm`, `keymagic3-x.x.x-1.aarch64.rpm` |

See [docs/VERIFYING_RELEASES.md](docs/VERIFYING_RELEASES.md) to verify a download.

On Windows, after installation:
1. KeyMagic will appear in the system tray
2. Use the Configuration Manager to add keyboard layouts (.km2 files)
3. Configure hotkeys for switching between keyboards
4. The TSF IME will be automatically registered with Windows

## Project Structure

This is a monorepo organized as a Cargo workspace:

```
keymagic-v3/
├── Cargo.toml                 # Workspace configuration
├── keymagic-core/            # Core engine library
│   ├── Cargo.toml
│   ├── src/
│   │   ├── lib.rs
│   │   ├── ffi.rs           # C FFI used by all platform integrations
│   │   ├── engine/          # Key processing, rule matching, state
│   │   ├── km2/             # KM2 file loader
│   │   └── types/           # KM2 format types and definitions
│   └── tests/
├── kms2km2/                  # KMS to KM2 converter
│   ├── Cargo.toml
│   ├── src/
│   │   ├── lib.rs
│   │   ├── lexer/           # KMS lexical analyzer
│   │   ├── parser/          # KMS parser
│   │   ├── binary/          # KM2 compilation and writing
│   │   └── bin/
│   │       ├── kms2km2.rs   # CLI converter
│   │       └── km2_dump.rs  # KM2 file dumper
│   └── tests/
├── keymagic-shared/         # Cross-platform shared components
│   └── gui/                 # Unified Tauri-based GUI
│       ├── src-tauri/      # Backend logic
│       └── src/            # Frontend UI
├── keymagic-ibus/           # Linux IBus integration
├── keymagic-macos/          # macOS IMK integration
├── keymagic-windows/        # Windows implementation
│   ├── tsf/                 # Text Services Framework IME
│   ├── tray-manager/        # System tray app
│   └── installer/           # Inno Setup installer scripts
├── keyboards/bundled/       # Keyboard layouts shipped with installers
└── docs/                    # Format and engine documentation
```

## Architecture

1. **keymagic-core**: Platform-agnostic core engine
   - KM2 format definitions
   - Layout parsing and rule matching
   - State management
   - FFI API for platform integrations

2. **kms2km2**: Converter utility
   - Lexer for KMS script format
   - Parser generating AST
   - Compiler to KM2 binary format
   - Binary writer with proper endianness

3. **keymagic-shared**: Cross-platform shared components
   - Unified Tauri-based GUI for all platforms
   - Common configuration management
   - Keyboard layout management
   - Hotkey configuration

4. **Platform Integrations**:
   - keymagic-ibus: Linux desktop support via IBus
   - keymagic-macos: macOS support via Input Method Kit
   - keymagic-windows: Windows support with:
     - TSF (Text Services Framework) IME implementation
     - Tray manager for the system tray icon and keyboard switching
     - Inno Setup installer

## Documentation

- [KMS script format](docs/KMS_FORMAT.md)
- [KM2 binary format](docs/KM2_FORMAT.md)
- [Engine processing logic](docs/ENGINE_LOGIC.md)
- [Building Linux packages](docs/BUILD.md)
- [macOS build and architecture](keymagic-macos/README.md)
- [Windows build and architecture](keymagic-windows/README.md)

## Building

```bash
# Build all crates
cargo build --workspace

# Build specific crate
cargo build -p kms2km2

# Run tests
cargo test --workspace

# Build the GUI
cargo build -p keymagic-gui --release

# macOS (universal binary)
cd keymagic-macos && make BUILD_CONFIG=release all

# Linux (IBus engine)
cd keymagic-ibus && make BUILD_TYPE=release
```

### Windows Development

To build from source on Windows:

```bash
cd keymagic-windows
# Build TSF + GUI
make.bat build            # ARM64 Release (default)
make.bat build x64        # x64 Release
make.bat build x64 Debug  # x64 Debug

# Register TSF (requires admin)
make.bat register

# Check build status
make.bat status

# Clean build artifacts
make.bat clean

# Unregister TSF (requires admin)
make.bat unregister

# Build the installer (TSF, tray manager and GUI for x64 and ARM64)
cd installer && build-installer.bat
```

## Usage

### Convert KMS to KM2

```bash
cargo run -p kms2km2 --bin kms2km2 -- input.kms output.km2
```

### Dump KM2 file contents

```bash
cargo run -p kms2km2 --bin km2_dump -- file.km2
```

## Features

### Core Engine
- Full KMS parsing support including:
  - Variable declarations
  - Unicode literals (U1000, u1000)
  - String literals
  - Virtual key combinations
  - Pattern matching with wildcards ([*], [^])
  - Back-references ($1, $2, etc.)
  - State management
  - Include directives
- Binary KM2 format generation (version 1.5)
- Command-line interface
- Cross-platform support

### Cross-Platform GUI
- **Unified Configuration Manager**:
  - Modern Tauri-based interface shared across all platforms
  - Keyboard management (add/remove/activate)
  - Hotkey configuration with platform-specific key displays
  - Auto-update mechanism
  - Dark mode support
  - Platform-specific adaptations (e.g., macOS menu bar, Windows tray)

### Platform Implementations

#### Windows
- **Text Services Framework (TSF) IME**:
  - Full TSF integration with Windows
  - Composition string management
  - Preserved key support for hotkeys
- **Tray Manager**:
  - System tray icon showing the active keyboard
  - Saves the selected keyboard and tells the IME when it changes
- **Windows Installer**:
  - One Inno Setup installer for x64 and ARM64
  - Auto-start with Windows
  - Registry integration
  - Clean uninstallation

#### macOS
- **Input Method Kit (IMK)**:
  - Native IMK integration
  - Keyboard switching notifications
  - Hotkey support with system event monitoring
  - Automatic composition commit on keyboard switch
  - Direct mode for web editors, which needs Accessibility permission

#### Linux
- **IBus Engine**:
  - Full IBus integration
  - Keyboard input processing
  - System-wide input method support
  - `.deb` and `.rpm` packages for amd64 and arm64

## License

GPL-2.0

## Sponsors
Free code signing on Windows provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/)
