#pragma once

#include <windows.h>
#include <shlobj.h>
#include <string>
#include <vector>
#include <memory>
#include "KeyMagicConstants.h"
#include "KeyboardInfo.h"

namespace RegistryUtils {

// Helper function to read a string value from registry
inline bool ReadRegistryString(HKEY hKey, const std::wstring& valueName, std::wstring& value) {
    WCHAR buffer[512];
    DWORD bufferSize = sizeof(buffer);
    DWORD type;
    
    if (RegQueryValueExW(hKey, valueName.c_str(), nullptr, &type,
                         reinterpret_cast<LPBYTE>(buffer), &bufferSize) == ERROR_SUCCESS) {
        if (type == REG_SZ) {
            value = buffer;
            return true;
        }
    }
    return false;
}

// Helper function to read a DWORD value from registry
inline bool ReadRegistryDword(HKEY hKey, const std::wstring& valueName, DWORD& value) {
    DWORD dataSize = sizeof(DWORD);
    DWORD type;
    
    if (RegQueryValueExW(hKey, valueName.c_str(), nullptr, &type,
                         reinterpret_cast<LPBYTE>(&value), &dataSize) == ERROR_SUCCESS) {
        if (type == REG_DWORD) {
            return true;
        }
    }
    return false;
}

// Helper function to write a string value to registry
inline bool WriteRegistryString(HKEY hKey, const std::wstring& valueName, const std::wstring& value) {
    return RegSetValueExW(hKey, valueName.c_str(), 0, REG_SZ,
                          reinterpret_cast<const BYTE*>(value.c_str()),
                          static_cast<DWORD>((value.length() + 1) * sizeof(WCHAR))) == ERROR_SUCCESS;
}

// Helper function to read a multi-string value from registry
inline bool ReadRegistryMultiString(HKEY hKey, const std::wstring& valueName, std::vector<std::wstring>& values) {
    values.clear();
    DWORD dataSize = 0;
    DWORD type;
    
    // Get size first
    if (RegQueryValueExW(hKey, valueName.c_str(), nullptr, &type, nullptr, &dataSize) != ERROR_SUCCESS || 
        type != REG_MULTI_SZ || dataSize == 0) {
        return false;
    }
    
    // Allocate buffer and read data
    std::vector<WCHAR> buffer(dataSize / sizeof(WCHAR));
    if (RegQueryValueExW(hKey, valueName.c_str(), nullptr, &type, 
                         reinterpret_cast<LPBYTE>(buffer.data()), &dataSize) == ERROR_SUCCESS) {
        // Parse multi-string data
        LPCWSTR pszCurrent = buffer.data();
        while (*pszCurrent) {
            values.push_back(pszCurrent);
            pszCurrent += wcslen(pszCurrent) + 1;
        }
        return true;
    }
    return false;
}

// Helper function to convert snake_case to PascalCase
inline std::wstring SnakeCaseToPascalCase(const std::wstring& snakeCase) {
    std::wstring pascalCase;
    bool capitalizeNext = true;
    
    for (wchar_t ch : snakeCase) {
        if (ch == L'_') {
            capitalizeNext = true;
        } else {
            if (capitalizeNext) {
                pascalCase += towupper(ch);
                capitalizeNext = false;
            } else {
                pascalCase += ch;
            }
        }
    }
    
    return pascalCase;
}

// Helper function to read a setting value from KeyMagic settings registry
// Automatically converts snake_case names to PascalCase (e.g., "preview_window_enabled" -> "PreviewWindowEnabled")
template<typename T>
inline bool ReadKeyMagicSetting(const std::wstring& valueName, T& value) {
    HKEY hSettingsKey;
    if (RegOpenKeyExW(HKEY_CURRENT_USER, KEYMAGIC_SETTINGS_PATH, 0, KEY_READ, &hSettingsKey) != ERROR_SUCCESS) {
        return false;
    }
    
    // Check if the value name contains underscores (snake_case)
    std::wstring actualValueName = valueName;
    if (valueName.find(L'_') != std::wstring::npos) {
        // Convert snake_case to PascalCase
        actualValueName = SnakeCaseToPascalCase(valueName);
    }
    
    bool result = false;
    if constexpr (std::is_same_v<T, std::wstring>) {
        result = ReadRegistryString(hSettingsKey, actualValueName, value);
    } else if constexpr (std::is_same_v<T, DWORD>) {
        result = ReadRegistryDword(hSettingsKey, actualValueName, value);
    } else if constexpr (std::is_same_v<T, std::vector<std::wstring>>) {
        result = ReadRegistryMultiString(hSettingsKey, actualValueName, value);
    }
    
    RegCloseKey(hSettingsKey);
    return result;
}

// Get keyboards directory path from settings
inline std::wstring GetKeyboardsPath() {
    std::wstring keyboardsPath;
    
    // First, try to read from registry (this is set by the GUI configurator)
    // This avoids path redirection issues in low-integrity processes
    if (ReadKeyMagicSetting(L"KeyboardsPath", keyboardsPath) && !keyboardsPath.empty()) {
        return keyboardsPath;
    }
    
    // Fallback: Try to construct default path
    // Note: For low-integrity processes like SearchHost.exe, SHGetFolderPath may return
    // a different path (e.g., AppData\Local\Packages\...\AC for packaged apps)
    // This is why we prefer the registry value set by the GUI
    wchar_t localAppData[MAX_PATH];
    if (SUCCEEDED(SHGetFolderPathW(NULL, CSIDL_LOCAL_APPDATA, NULL, 0, localAppData))) {
        keyboardsPath = std::wstring(localAppData) + L"\\KeyMagic\\Keyboards";
    } else {
        // Last resort fallback
        keyboardsPath = L"C:\\ProgramData\\KeyMagic\\Keyboards";
    }
    
    return keyboardsPath;
}

// Helper function to read keyboard info from a registry key
inline bool ReadKeyboardInfo(HKEY hKeyboardsKey, const std::wstring& keyboardId, KeyboardInfo& info) {
    HKEY hSubKey;
    if (RegOpenKeyExW(hKeyboardsKey, keyboardId.c_str(), 0, KEY_READ, &hSubKey) != ERROR_SUCCESS) {
        return false;
    }
    
    info.id = keyboardId;
    
    // Read keyboard properties
    ReadRegistryString(hSubKey, L"Name", info.name);
    
    // Handle path - try FileName first, then fall back to Path
    std::wstring filename;
    if (ReadRegistryString(hSubKey, L"FileName", filename) && !filename.empty()) {
        // Get keyboards directory
        std::wstring keyboardsDir = GetKeyboardsPath();
        
        if (!keyboardsDir.empty()) {
            info.path = keyboardsDir + L"\\" + filename;
        }
    } else {
        // Fall back to old Path value
        ReadRegistryString(hSubKey, L"Path", info.path);
    }
    
    // Read hotkey - note: the special logic for reading from KM2 file
    // should be handled by the caller if needed
    info.hasHotkey = ReadRegistryString(hSubKey, L"Hotkey", info.hotkey);
    
    // Read enabled state (default to true if not present)
    DWORD enabled = 1;
    DWORD dataSize = sizeof(enabled);
    DWORD type;
    if (RegQueryValueExW(hSubKey, L"Enabled", nullptr, &type,
                         reinterpret_cast<LPBYTE>(&enabled), &dataSize) == ERROR_SUCCESS) {
        if (type == REG_DWORD) {
            info.enabled = (enabled != 0);
        }
    }
    
    RegCloseKey(hSubKey);
    return true;
}

// Get keyboard info by ID from HKEY_CURRENT_USER
inline bool GetKeyboardInfoById(const std::wstring& keyboardId, KeyboardInfo& info) {
    HKEY hKeyboardsKey;
    if (RegOpenKeyExW(HKEY_CURRENT_USER, KEYMAGIC_KEYBOARDS_PATH, 0, KEY_READ, &hKeyboardsKey) != ERROR_SUCCESS) {
        return false;
    }
    
    bool result = ReadKeyboardInfo(hKeyboardsKey, keyboardId, info);
    RegCloseKey(hKeyboardsKey);
    return result;
}

// Get list of all installed keyboards
inline std::vector<KeyboardInfo> GetInstalledKeyboards() {
    std::vector<KeyboardInfo> keyboards;
    HKEY hKeyboardsKey;
    
    if (RegOpenKeyExW(HKEY_CURRENT_USER, KEYMAGIC_KEYBOARDS_PATH, 0, KEY_READ, &hKeyboardsKey) != ERROR_SUCCESS) {
        return keyboards;
    }
    
    WCHAR keyName[256];
    DWORD keyNameSize;
    DWORD index = 0;
    
    while (true) {
        keyNameSize = 256;
        if (RegEnumKeyExW(hKeyboardsKey, index, keyName, &keyNameSize, 
                          nullptr, nullptr, nullptr, nullptr) != ERROR_SUCCESS) {
            break;
        }
        
        KeyboardInfo info;
        if (ReadKeyboardInfo(hKeyboardsKey, keyName, info)) {
            keyboards.push_back(info);
        }
        
        index++;
    }
    
    RegCloseKey(hKeyboardsKey);
    return keyboards;
}

// Get current default keyboard ID
inline std::wstring GetDefaultKeyboardId() {
    std::wstring defaultKeyboard;
    ReadKeyMagicSetting(L"DefaultKeyboard", defaultKeyboard);
    return defaultKeyboard;
}

// Set default keyboard ID
inline bool SetDefaultKeyboardId(const std::wstring& keyboardId) {
    HKEY hSettingsKey;
    if (RegOpenKeyExW(HKEY_CURRENT_USER, KEYMAGIC_SETTINGS_PATH, 0, KEY_WRITE, &hSettingsKey) != ERROR_SUCCESS) {
        return false;
    }
    
    bool result = WriteRegistryString(hSettingsKey, L"DefaultKeyboard", keyboardId);
    RegCloseKey(hSettingsKey);
    return result;
}

// Ensure KeyMagic registry structure exists
inline void EnsureRegistryStructure() {
    HKEY hKey;
    
    // Create KeyMagic key
    if (RegCreateKeyExW(HKEY_CURRENT_USER, KEYMAGIC_REGISTRY_PATH, 0, nullptr,
                        REG_OPTION_NON_VOLATILE, KEY_WRITE, nullptr, &hKey, nullptr) == ERROR_SUCCESS) {
        RegCloseKey(hKey);
    }
    
    // Create Keyboards subkey
    if (RegCreateKeyExW(HKEY_CURRENT_USER, KEYMAGIC_KEYBOARDS_PATH, 0, nullptr,
                        REG_OPTION_NON_VOLATILE, KEY_WRITE, nullptr, &hKey, nullptr) == ERROR_SUCCESS) {
        RegCloseKey(hKey);
    }
    
    // Create Settings subkey
    if (RegCreateKeyExW(HKEY_CURRENT_USER, KEYMAGIC_SETTINGS_PATH, 0, nullptr,
                        REG_OPTION_NON_VOLATILE, KEY_WRITE, nullptr, &hKey, nullptr) == ERROR_SUCCESS) {
        RegCloseKey(hKey);
    }
}

// Read enabled languages from registry (returns language codes like "en", "my")
inline std::vector<std::wstring> GetEnabledLanguages() {
    std::vector<std::wstring> languages;
    ReadKeyMagicSetting(L"EnabledLanguages", languages);
    return languages;
}

} // namespace RegistryUtils