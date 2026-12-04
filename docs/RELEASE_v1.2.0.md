## Type in Google Keep, Docs and Sheets on macOS

Version 1.2 fixes typing on macOS in web editors that handle keys their own way: Google Keep, Google Docs and Google Sheets, in Chrome-based browsers such as Chrome and Brave, and in Safari.

**macOS**
- **Google Keep**: typing no longer leaves Latin letters (such as "t" for အ) in place of the Myanmar text, and corrections such as ၇က် to ရက် are applied.
- **Google Docs**: Docs doesn't accept the edits KeyMagic normally makes, so KeyMagic notices this and switches Docs to composition mode, with the text underlined until it is committed. Docs works this way for a couple of minutes after you leave it, since it refocuses its input often.
- **Google Sheets**: typing into a cell opens it for editing, including text that starts with an invisible character such as ZWNJ.
- **New setting: Type with key presses where needed** (Settings → Typing, off by default)
  - In editors like Docs that don't accept KeyMagic's edits, KeyMagic sends real key presses instead of using composition mode, the way it already works on Windows. Text goes straight in, without an underline.
  - It needs permission to control the keyboard. Turn on KeyMagic3-Server in System Settings → Privacy & Security → Accessibility (Device Control and Data Access on macOS 27). KeyMagic never asks for this while you type. The setting shows when it isn't allowed yet, with a button that opens System Settings.
- Text typed quickly, or typed just before you click elsewhere or switch apps, is no longer lost or doubled in these editors.

**Known limitation**
- In Safari, spreadsheet grids that only start editing on a plain key press (such as jspreadsheet) need a double-click on the cell before you type. Google Sheets isn't affected.

## Download

Get KeyMagic 1.2 for Windows, macOS or Linux from [keymagic.net/downloads](https://keymagic.net/downloads).
