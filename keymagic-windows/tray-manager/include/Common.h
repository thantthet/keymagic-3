#pragma once

#include <windows.h>
#include <shlobj.h>
#include <sddl.h>
#include <string>
#include <memory>
#include <vector>
#include <set>
#include <map>
#include <mutex>
#include <thread>
#include <atomic>
#include <functional>

#include "../../shared/include/KeyMagicConstants.h"
#include "../../shared/include/KeyMagicUtils.h"

// Application constants
constexpr const wchar_t* KEYMAGIC_TRAY_CLASS = L"KeyMagicTrayWindow";

// Window messages
constexpr UINT WM_TRAYICON = WM_USER + 1;
constexpr UINT WM_PIPE_MESSAGE = WM_USER + 2;
constexpr UINT WM_MENU_SHOWN = WM_USER + 3;
constexpr UINT WM_MENU_DISMISSED = WM_USER + 4;

// Timer IDs
constexpr UINT TIMER_HIDE_DELAY = 1;
constexpr UINT TIMER_UPDATE_CHECK = 2;

// Delays
constexpr DWORD HIDE_DELAY_MS = 50;  // Delay before hiding icon on focus lost (optimized based on timing)

// Update check: the first look a few minutes after start, then hourly. The
// configurator is started only when the last check is a day old.
constexpr UINT UPDATE_CHECK_FIRST_MS = 2 * 60 * 1000;
constexpr UINT UPDATE_CHECK_POLL_MS = 60 * 60 * 1000;
constexpr unsigned long long UPDATE_CHECK_INTERVAL_MS = 24ULL * 60 * 60 * 1000;

// Tray icon ID
constexpr UINT TRAY_ICON_ID = 1;

// Default icon size
constexpr int DEFAULT_ICON_SIZE = 16;

// Using namespace for shared utilities
using namespace KeyMagicUtils;