## Typing on macOS now works like on Windows

Version 1.3 changes how KeyMagic types on macOS. In direct mode it now sends key presses, the same way it does on Windows, instead of asking each app to change its text. Apps that handled those changes their own way, such as Google Keep, Docs and Sheets, now get the same typing as every other app.

**macOS**
- **Let KeyMagic type**: macOS has to allow KeyMagic to send key presses. When you install or update the input method, KeyMagic explains this; click **Allow…**, then turn on KeyMagic3-Server in System Settings → Privacy & Security → Device Control and Data Access (Accessibility on older macOS). Until you do, KeyMagic underlines the text as you type, in every app. The Keyboards page and Settings → Input Method show whether it's allowed.
- The **Type with key presses where needed** setting is gone: KeyMagic now types with key presses in every app.
- **Google Keep, Docs and Sheets**: typing fast no longer leaves Latin letters or mixed-up text, and a Sheets cell opens on the first key.
- **Discord and editors built like it**: their message box deletes a whole character cluster with each Backspace. KeyMagic notices, puts back what was deleted, and changes the text in that field directly from then on.
- **Spreadsheet grids such as jspreadsheet**: the first key typed on a selected cell is corrected instead of staying a Latin letter, in Chrome-based browsers and Safari.
- **Apps such as WPS Office and PhotoCraft**, which typed the key's own letter alongside KeyMagic's text, now switch to composition mode by themselves.

**Windows**
- **Discord and editors built like it**: typing no longer loses letters when a keyboard changes characters you've already typed, such as ZawCode's ေ before its consonant. KeyMagic notices that the message box deletes a whole character cluster with each Backspace, puts back what was lost, and deletes the same way from then on.
- **Spreadsheet grids such as jspreadsheet**: the first key typed on a selected cell is corrected instead of staying a Latin letter.
- **Editors such as Quill and Draft.js**: the first word typed into an empty editor no longer comes out wrong (for example ‌ေတာ် instead of တော်).

**All systems**
- The KeyMagic app fits narrow windows: the sidebar collapses to icons, and the keyboard details no longer squeeze or overlap.

**Known limitation**
- On Windows, keep Discord in direct mode: in composition mode its message box can stop taking input.

## Download

Get KeyMagic 1.3 for Windows, macOS or Linux from [keymagic.net/downloads](https://keymagic.net/downloads).
