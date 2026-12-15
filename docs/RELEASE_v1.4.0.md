## Keyboard updates, and fixes for fast typing and the tray icon

Version 1.4 tells you when keyboards from the online collection have a newer version, and fixes typing and tray icon problems on Windows.

**All systems**
- **Keyboard updates**: KeyMagic checks the online collection when it opens. When a keyboard you installed from it has a newer version, the Keyboards page shows a notice with **Update** and **Update All**, and Browse shows an **Update** button. Keyboards you changed yourself aren't updated.
- **Anonymous usage counts**: KeyMagic now sends anonymous usage counts, so we can see which systems and keyboards people use. A notice on the Keyboards page explains it the first time, with **Keep On** and **Turn Off**, and nothing is sent before you see it. You can change it any time in Settings → General → **Share anonymous usage data**.
  - Sent: once a day, the KeyMagic version, the system and its version, the processor type, which keyboards from the online collection you have and use, and how many other keyboards you have; and whether installing or updating a keyboard from the collection worked. Each comes with a random ID that isn't linked to you, and a new one is made if you turn it off and on again.
  - Never sent: anything you type, the names or files of your own keyboards, or file paths. IP addresses aren't stored, and no location is looked up.
  - Only the KeyMagic app sends it, never the input method.
- KeyMagic downloads the keyboard list and update information only when they've changed.

**Windows**
- **Fast typing**: pressing two keys almost at once no longer lets the second key's English letter through (for example ဟk instead of ဟု). Thanks to @SawLay043.
- **Tray icon**: it comes back after Windows Explorer restarts, and it stays visible in the taskbar instead of moving to the hidden icons when KeyMagic was started from a short path.

**macOS**
- **Secure Keyboard Entry**: while another app has Secure Keyboard Entry on (some terminals and password managers), macOS greys out KeyMagic. The Keyboards page now names that app and links to the fix.

**Keyboard compiler (kms2km2)**
- `@EAT_KEYS` and `@POSITIONAL_LAYOUT` work again. Older `.kms` files use these names, and recompiling them turned the options off.

## Download

Get KeyMagic 1.4 for Windows, macOS or Linux from [keymagic.net/downloads](https://keymagic.net/downloads).
