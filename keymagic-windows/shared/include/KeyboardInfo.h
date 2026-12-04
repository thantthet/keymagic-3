#pragma once

#include <string>

// Common structure for keyboard information
struct KeyboardInfo {
    std::wstring id;
    std::wstring name;
    std::wstring path;
    std::wstring hotkey;
    // False when the registry has no Hotkey value: use the keyboard file's own
    // hotkey. True with an empty hotkey: the user turned it off.
    bool hasHotkey = false;
    bool enabled = true;  // Default to enabled if not specified
};