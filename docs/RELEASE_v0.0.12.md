## What's New 🎉

**All Platforms**
- Space now goes straight to the app, the same as in KeyMagic 2, unless a keyboard rule uses it. This fixes spaces disappearing in some apps, such as Subtitle Edit 5, and the Space play/pause shortcut in Subtitle Edit 4. (#18)
- ZawCode now uses a zero-width non-joiner (U+200C) as the placeholder before reordered vowels such as ေ, the same as Pyidaungsu and MyanSan. The old placeholder was dropped by Subtitle Edit or stripped by Notion, which broke reordering and lost characters such as the asat. (#18)

**macOS**
- Direct mode is now the default for all apps, the same as on Windows. Text is replaced in place instead of shown as an underlined composition.
  - Terminals stay in composition mode by default: Terminal, iTerm2, Ghostty, Warp, kitty, Alacritty, WezTerm and Hyper. You can add more apps under Settings → Composition Mode.
  - Apps that don't report a caret position, such as Photoshop, switch to composition mode on their own.
  - Existing settings are migrated the first time KeyMagic runs.
- Direct-mode replacements now work in web editors and browsers:
  - Notion: typing vowel combinations such as "တွေ့" no longer produces "တေွေ", lines no longer merge, and backspace no longer deletes an extra character.
  - Safari: backspacing words such as "အဆင်ပြေ" works.
  - Chrome and Electron apps: ZWNJ-based keyboards can reorder vowels.
- The input menu's "Preferences..." item is now "Open KeyMagic...".

**Windows**
- **Direct mode**
  - Edits now go through TSF in apps that support it. In Windows 11 Notepad, typing "ပြော" with ZawCode no longer leaves the line blank or produces wrong text.
  - Space, Enter, Tab, Esc and shortcuts such as Ctrl+A no longer cause the next key to delete text. With ZawCode, a space typed before a word is no longer deleted.
  - Microsoft Teams now uses direct mode by default. Existing settings are kept.
- **Composition mode**
  - Space, Enter and Tab now commit the text being composed. In apps that don't draw composition text, such as Subtitle Edit, typed text now appears right away instead of after the window is minimized and restored. (#18)
- **ARM64**
  - The ARM64 input method DLL is now a single native ARM64X DLL. It runs natively in both ARM64 and x64 (emulated) apps.
- **Windows Search and other sandboxed apps**
  - Keyboards now load reliably in Windows Search and other low-integrity processes.

**Linux**
- KeyMagic now works while Num Lock is on. Before, it typed plain Latin letters whenever Num Lock was on. (#25)

## Downloads

**Windows**
<a href="https://github.com/thantthet/keymagic-3/releases/download/v0.0.12/KeyMagic3-Setup-0.0.12.exe">
<img src="https://upload.wikimedia.org/wikipedia/commons/5/5f/Windows_logo_-_2012.svg" width=34 alt="download for windows"/>
</a>

**macOS**
<a href="https://github.com/thantthet/keymagic-3/releases/download/v0.0.12/KeyMagic3-0.0.12.dmg">
<img src="https://upload.wikimedia.org/wikipedia/commons/1/1b/Apple_logo_grey.svg" width=34 alt="download for macos"/>
</a>

**Linux**
- **Debian (amd64)**: `keymagic3_0.0.12_amd64.deb`
- **Debian (arm64)**: `keymagic3_0.0.12_arm64.deb`
- **RPM (x86_64)**: `keymagic3-0.0.12-1.x86_64.rpm`
- **RPM (aarch64)**: `keymagic3-0.0.12-1.aarch64.rpm`

## Installation Instructions

#### Windows
1. Download and run the installer
2. Follow the installation wizard
3. KeyMagic will be available in your system tray

#### macOS
1. Download and open the DMG file
2. Drag KeyMagic to your Applications folder
3. Launch KeyMagic from Applications
4. Add KeyMagic in System Settings > Keyboard > Input Sources

#### Linux

**Quick Install (Recommended):**
```bash
curl -fsSL https://thantthet.github.io/keymagic-3/install.sh | bash
```

This will automatically:
- Detect your Linux distribution
- Add the KeyMagic repository
- Install the latest version
- Keep KeyMagic updated through your package manager

**Manual Installation:**

*Debian/Ubuntu:*
```bash
sudo dpkg -i keymagic3_0.0.12_*.deb
sudo apt-get install -f  # Install any missing dependencies
```

*Fedora/RHEL:*
```bash
sudo rpm -i keymagic3-0.0.12-1.*.rpm
```

**Post-Installation:**
1. Restart IBus: `ibus restart`
2. Or log out and log back in
3. Add KeyMagic in your system's input method settings

