# KeyMagic IBus Engine

Linux input method engine for KeyMagic 3 using the IBus framework.

## Overview

This IBus engine provides KeyMagic input method support on Linux systems. It features:

- **Single Engine Architecture**: One engine handles all keyboard layouts
- **File-Based Configuration**: Monitors `~/.config/keymagic3/config.toml` for changes made by the Configuration Manager
- **On-Demand Loading**: Keyboards loaded only when needed
- **Silent Error Handling**: Failed keyboards eat keys without visual errors
- **Preedit Text**: The composing text is shown as underlined preedit and committed when a word ends

## Architecture

```
┌─────────────────┐    ┌──────────────────┐    ┌─────────────────┐
│   Application   │◄──►│   IBus Daemon    │◄──►│ KeyMagic Engine │
└─────────────────┘    └──────────────────┘    └─────────────────┘
                                                         │
                                                         ▼
                                                ┌─────────────────┐
                                                │ keymagic-core   │
                                                │  (Rust FFI)     │
                                                └─────────────────┘
```

## Project Structure

```
keymagic-ibus/
├── src/
│   ├── main.c              # IBus component and main entry point
│   ├── engine.h/.c         # Core engine implementation
│   ├── config.h/.c         # Configuration loading
│   ├── toml.h/.c           # TOML parser
│   ├── keycode_map.h/.c    # Linux keycode to VirtualKey mapping
│   └── ffi_bridge.h/.c     # Rust keymagic-core FFI bridge
├── data/
│   ├── keymagic3.xml       # IBus component definition
│   ├── keymagic3.desktop   # Desktop entry for the Configuration Manager
│   └── icon-*.png
├── packaging/              # Debian and RPM packaging
├── build-scripts/          # Docker-based package builds
├── scripts/                # Package signing
├── Makefile
└── test-debug.sh           # Run the engine without installing it
```

## Installation

Install the `.deb` or `.rpm` package from the [releases page](https://github.com/thantthet/keymagic-3/releases). It contains the IBus engine and the Configuration Manager. Then add KeyMagic 3 as an input source (GNOME: Settings > Keyboard; elsewhere: `ibus-setup`).

To build the packages yourself, see [docs/BUILD.md](../docs/BUILD.md) and [build-scripts/README.md](build-scripts/README.md).

## Building From Source

### Dependencies

- IBus development headers (`libibus-1.0-dev`)
- GLib and GIO development headers (`libglib2.0-dev`)
- Rust toolchain (keymagic-core is built from source and linked statically)

### Build Commands

```bash
make check-deps                # Check dependencies
make                           # Debug build (default)
make BUILD_TYPE=release        # Release build
sudo make install              # Install to /usr
sudo make dev-install          # Install and register with IBus
sudo make uninstall
make help
```

The engine is statically linked with `keymagic-core`, so it has no runtime dependency on the Rust library.

### File Locations

After installation:

```
/usr/lib/ibus-keymagic3/
└── ibus-engine-keymagic3    # Engine executable

/usr/share/ibus/component/
└── keymagic3.xml            # IBus component definition

~/.config/keymagic3/
└── config.toml              # Configuration, written by the Configuration Manager

~/.local/share/keymagic3/
└── keyboards/               # Installed keyboard files
```

If the engine doesn't appear after a manual install, restart IBus:

```bash
ibus restart
```

## Configuration

The Configuration Manager writes `~/.config/keymagic3/config.toml`. The engine reads the `[keyboards]` section:

```toml
[keyboards]
active = "zawcode"                       # Current active keyboard
last_used = ["zawcode", "myanmar3"]

[[keyboards.installed]]
id = "zawcode"
name = "ZawCode"
filename = "ZawCode.km2"
```

### Configuration Monitoring

The engine monitors the config file for changes using GFileMonitor:

1. **Startup**: Load initial configuration and active keyboard
2. **File Change**: Detect config file modifications
3. **Keyboard Switch**: Reload if `keyboards.active` changed
4. **Error Handling**: Mark keyboard as failed if loading fails

## Key Processing Flow

1. **Key Event**: IBus sends key event to engine
2. **Keyboard Check**: Load keyboard if not loaded or changed
3. **Engine Processing**: Call keymagic-core via FFI
4. **Preedit Update**: Show composing text as underlined preedit
5. **Commit Decision**: Commit text based on engine output and key type

### Preedit Behavior

- **Show Preedit**: When engine has composing text
- **Commit Triggers**:
  - Engine returns empty composing text
  - Special keys: Enter, Tab, Escape
  - Unprocessed keys (engine didn't handle)
  - Focus out and IBus reset
- The engine is reset after each commit

## FFI Integration

The engine talks to keymagic-core through a C FFI bridge (`src/ffi_bridge.h`):

```c
// Load keyboard
EngineHandle* handle = keymagic_ffi_load_keyboard("/path/to/keyboard.km2");

// Process key
KeyProcessingResult result;
KeyMagicResult status = keymagic_ffi_process_key(handle, keyval, keycode, modifiers, &result);
```

## Development

### Debug Mode (Without System Installation)

```bash
# Build and run the engine as 'keymagic3-debug'
./test-debug.sh

# In another terminal:
ibus engine keymagic3-debug
ibus list-engine | grep keymagic3
```

### Logs

```bash
# Run the installed engine with debug logging
G_MESSAGES_DEBUG=all /usr/lib/ibus-keymagic3/ibus-engine-keymagic3 --ibus --verbose
```

## Platform Compliance

This implementation follows Linux desktop standards:

- **XDG Base Directory**: Config in `~/.config`, data in `~/.local/share`
- **IBus Protocol**: Standard IBus engine interface
- **GObject**: Proper GLib/GObject integration
- **Desktop Integration**: Works with GNOME, KDE, and other desktops
