## KeyMagic 3 is out of beta 🎉

Version 1.0 brings a redesigned KeyMagic app on every system, and KeyMagic now checks for updates by itself.

**All Platforms**
- **A redesigned KeyMagic app**
  - Keyboards are a list with a detail pane that shows each keyboard's hotkey as key caps, its layout and its file. A Try it field lets you type with a keyboard without switching input sources.
  - A full-width layout view, a pop-out layout window, and printing a layout or saving it as a PDF.
  - Settings is one page of grouped sections.
  - Create Keyboard opens around a script: drop a .kms file on the page, or start from a template. The format guide is one click away.
  - The About page links to the setup guide, the website, the source code, the issue tracker and the format guide.
  - A new guide to turning KeyMagic on as an input method, with pictures for each system.
  - New Add Keyboards, Add an App, hotkey and update windows. Confirmations such as removing a keyboard use the system's own alerts.
  - The app follows the system's light or dark appearance.
- **Automatic update checks**
  - KeyMagic checks for a new version once a day, even when the app is closed, and shows a window only when there is one. Turn it off under Settings → Check for updates automatically.

**macOS**
- The input method setup window is redesigned.
- The input method leaves keys alone in the KeyMagic app, so the Try it field types with the keyboard you're trying.

**Windows**
- The window uses Mica behind the title bar and sidebar on Windows 11.
- The tray icon's keyboard preview is redesigned on acrylic. It is sharp on high-DPI screens and stays above the taskbar.

**Linux**
- The setup steps match GNOME's Add Input Source dialog.
- The .deb package installs its files owned by root.

## Downloads

**Windows**
<a href="https://github.com/thantthet/keymagic-3/releases/download/v1.0.0/KeyMagic3-Setup-1.0.0.exe">
<img src="https://upload.wikimedia.org/wikipedia/commons/5/5f/Windows_logo_-_2012.svg" width=34 alt="download for windows"/>
</a>

**macOS**
<a href="https://github.com/thantthet/keymagic-3/releases/download/v1.0.0/KeyMagic3-1.0.0.dmg">
<img src="https://upload.wikimedia.org/wikipedia/commons/1/1b/Apple_logo_grey.svg" width=34 alt="download for macos"/>
</a>

**Linux**
- **Debian (amd64)**: `keymagic3_1.0.0_amd64.deb`
- **Debian (arm64)**: `keymagic3_1.0.0_arm64.deb`
- **RPM (x86_64)**: `keymagic3-1.0.0-1.x86_64.rpm`
- **RPM (aarch64)**: `keymagic3-1.0.0-1.aarch64.rpm`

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
sudo dpkg -i keymagic3_1.0.0_*.deb
sudo apt-get install -f  # Install any missing dependencies
```

*Fedora/RHEL:*
```bash
sudo rpm -i keymagic3-1.0.0-1.*.rpm
```

**Post-Installation:**
1. Restart IBus: `ibus restart`
2. Or log out and log back in
3. Add KeyMagic in your system's input method settings

