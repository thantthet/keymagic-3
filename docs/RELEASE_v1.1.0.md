## Switch keyboards with a hotkey, and install keyboards from the collection

Version 1.1 adds hotkeys that switch to the next or previous keyboard, with a keyboard list while you hold them, like the system's own input switcher. You can also browse and install keyboards from the KeyMagic keyboard collection without leaving the app.

**All Platforms**
- **Next and previous keyboard hotkeys**
  - Settings has a new Hotkeys section with Next keyboard and Previous keyboard. Both are off until you set a shortcut, and they take any shortcut a keyboard's own hotkey can use.
  - A quick press switches to the next or previous keyboard, in the same name order as your keyboard list.
  - Keep holding the modifiers to see the keyboard list. Each tap moves to the next keyboard. Let go to stay on it, or press Esc to go back to the keyboard you started from.
  - The keyboard you switch to is shown with its icon, just below the text cursor when its position is known, otherwise in the middle of the screen.
  - Don't want it? Turn off Settings → Hotkeys → Show the keyboard when switching.
- **Browse Keyboards**
  - The Add button on the Keyboards page opens Browse Keyboards, which lists the keyboards in the KeyMagic keyboard collection, with search and language filters.
  - Each keyboard's file is checked before it is installed. If you have an older version of a keyboard, it is offered as Replace, which keeps its hotkey and settings.
  - Add from File… still opens a file from your computer.
  - Browse Keyboards and Create Keyboard link to the steps for sharing your own keyboard in the collection.
- **Removing the old KeyMagic**
  - If the old KeyMagic is still installed, KeyMagic 3 offers to remove it. Your old keyboard files are left alone.
- The bundled ZawCode keyboard has its own icon.
- The Add an App window no longer freezes while it lists running apps. On macOS it opens about 25 times faster.
- The right-click menu no longer offers Inspect Element.

**macOS**
- The input menu has Next Keyboard and Previous Keyboard.
- The notice shown after switching keyboards is now a panel like the system's own, in place of a notification banner that recent versions of macOS didn't always show.
- The KeyMagic app offers to remove KeyMagic 1.x from Input Methods.
- Fixed the input method install messages showing raw formatting tags.
- Fixed a blank Browse Keyboards window coming back after Add from File.

**Windows**
- Setup offers to uninstall KeyMagic 2 when it finds it. Updates never ask.
- The keyboard switch notice and the keyboard list are drawn on acrylic on Windows 11.
- Setting a keyboard's hotkey to Use default, or clearing it, now takes effect right away.

**Linux**
- The keyboard list appears in the IBus candidate popup.
- The KeyMagic app offers to remove the old IBus KeyMagic engine and its keyboard packages.
- Release builds no longer write what you type to the log.

**Verifying downloads**
- Every release file now has a GitHub build attestation. Check a download with `gh attestation verify <file> --repo thantthet/keymagic-3`. See [Verifying Releases](https://github.com/thantthet/keymagic-3/blob/master/docs/VERIFYING_RELEASES.md).

## Download

Get KeyMagic 1.1 for Windows, macOS or Linux from [keymagic.net/downloads](https://keymagic.net/downloads).
