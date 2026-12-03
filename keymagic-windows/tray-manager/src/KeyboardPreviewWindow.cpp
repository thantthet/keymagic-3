#include <windows.h>
#include <objbase.h>  // For COM types
#include <gdiplus.h>
#include "KeyboardPreviewWindow.h"
#include <usp10.h>  // For Uniscribe (complex script support)
#include <algorithm>
#include <fstream>
#include <sstream>

#include <dwmapi.h>
#include <shellscalingapi.h>

#pragma comment(lib, "gdiplus.lib")
#pragma comment(lib, "dwmapi.lib")
#pragma comment(lib, "shcore.lib")
#pragma comment(lib, "usp10.lib")  // Uniscribe library

// KeyMagic FFI declarations
extern "C" {
    // Engine handle management
    void* keymagic_engine_new();
    void keymagic_engine_free(void* handle);
    int keymagic_engine_load_keyboard(void* handle, const char* km2_path);
    void keymagic_engine_reset(void* handle);
    
    // Process key output structure
    struct ProcessKeyOutput {
        int action_type;
        char* text;
        int delete_count;
        char* composing_text;
        int is_processed;
    };
    
    // Key processing
    int keymagic_engine_process_key_test_win(
        void* handle,
        int vk_code,
        char character,
        int shift,
        int ctrl,
        int alt,
        int caps_lock,
        ProcessKeyOutput* output
    );
    
    // String management
    void keymagic_free_string(char* s);
    
    // KM2 file access
    void* keymagic_km2_load(const char* path);
    void keymagic_km2_free(void* handle);
    char* keymagic_km2_get_name(void* handle);
    void keymagic_free_string(char* str);
}

KeyboardPreviewWindow* KeyboardPreviewWindow::s_instance = nullptr;
const wchar_t* KeyboardPreviewWindow::WINDOW_CLASS_NAME = L"KeyMagicPreviewWindow";

KeyboardPreviewWindow::KeyboardPreviewWindow()
    : m_hInstance(nullptr)
    , m_hWnd(nullptr)
    , m_visible(false)
    , m_gdiplusToken(0)
    , m_hideTimer(0)
    , m_engineHandle(nullptr)
    , m_scale(0.7f)  // Default to 0.7 scale for compact view
    , m_keyboardXOffset(0) {
    s_instance = this;
}

KeyboardPreviewWindow::~KeyboardPreviewWindow() {
    Hide();
    
    if (m_hWnd) {
        DestroyWindow(m_hWnd);
        m_hWnd = nullptr;
    }
    
    // Free KeyMagic engine
    if (m_engineHandle) {
        keymagic_engine_free(m_engineHandle);
        m_engineHandle = nullptr;
    }
    
    // Shutdown GDI+
    if (m_gdiplusToken) {
        Gdiplus::GdiplusShutdown(m_gdiplusToken);
    }
    
    s_instance = nullptr;
}

// Follow the Windows app theme (Settings > Personalization > Colors).
void KeyboardPreviewWindow::ApplyTheme() {
    DWORD lightTheme = 1;
    DWORD size = sizeof(lightTheme);
    RegGetValueW(HKEY_CURRENT_USER,
                 L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
                 L"AppsUseLightTheme", RRF_RT_REG_DWORD, nullptr, &lightTheme, &size);
    m_darkMode = (lightTheme == 0);

    if (m_darkMode) {
        m_theme = {
            Gdiplus::Color(255, 35, 35, 37),     // background
            Gdiplus::Color(255, 58, 58, 61),     // keycap
            Gdiplus::Color(255, 46, 46, 48),     // keycapUnmapped
            Gdiplus::Color(255, 44, 44, 46),     // modifier
            Gdiplus::Color(255, 74, 74, 78),     // border
            Gdiplus::Color(255, 242, 242, 244),  // text
            Gdiplus::Color(255, 161, 161, 166),  // textSecondary
            Gdiplus::Color(255, 110, 110, 115),  // textTertiary
            Gdiplus::Color(255, 59, 142, 240),   // accent
        };
    } else {
        m_theme = {
            Gdiplus::Color(255, 243, 243, 245),
            Gdiplus::Color(255, 255, 255, 255),
            Gdiplus::Color(255, 236, 236, 239),
            Gdiplus::Color(255, 232, 232, 235),
            Gdiplus::Color(255, 213, 213, 218),
            Gdiplus::Color(255, 29, 29, 31),
            Gdiplus::Color(255, 110, 110, 115),
            Gdiplus::Color(255, 154, 154, 160),
            Gdiplus::Color(255, 10, 104, 216),
        };
    }

    // Acrylic on Windows 11 (rounded corners to match), and only with the
    // user's "Transparency effects" setting on.
    DWORD build = 0;
    wchar_t buildText[16] = {};
    DWORD buildSize = sizeof(buildText);
    if (RegGetValueW(HKEY_LOCAL_MACHINE, L"SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion",
                     L"CurrentBuildNumber", RRF_RT_REG_SZ, nullptr, buildText, &buildSize) == ERROR_SUCCESS) {
        build = static_cast<DWORD>(_wtoi(buildText));
    }
    DWORD transparency = 1;
    size = sizeof(transparency);
    RegGetValueW(HKEY_CURRENT_USER,
                 L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
                 L"EnableTransparency", RRF_RT_REG_DWORD, nullptr, &transparency, &size);
    m_acrylic = build >= 22000 && transparency != 0 &&
                GetProcAddress(GetModuleHandleW(L"user32.dll"), "SetWindowCompositionAttribute") != nullptr;

    // On acrylic the background is left clear and the keys are tinted layers,
    // like WinUI's control fills, so the material shows through them.
    if (m_acrylic) {
        m_theme.background = Gdiplus::Color(0, 0, 0, 0);
        if (m_darkMode) {
            m_theme.keycap = Gdiplus::Color(30, 255, 255, 255);
            m_theme.keycapUnmapped = Gdiplus::Color(12, 255, 255, 255);
            m_theme.modifier = Gdiplus::Color(8, 255, 255, 255);
            m_theme.border = Gdiplus::Color(28, 255, 255, 255);
        } else {
            m_theme.keycap = Gdiplus::Color(200, 255, 255, 255);
            m_theme.keycapUnmapped = Gdiplus::Color(110, 255, 255, 255);
            m_theme.modifier = Gdiplus::Color(80, 255, 255, 255);
            m_theme.border = Gdiplus::Color(28, 0, 0, 0);
        }
    }
}

// Rounded corners and the system border on Windows 11, and a dark frame in
// dark mode. Older Windows ignores these attributes.
void KeyboardPreviewWindow::ApplyWindowStyle() {
    if (!m_hWnd) return;
    const DWORD DWMWA_WINDOW_CORNER_PREFERENCE_ = 33;
    const DWORD DWMWCP_ROUND_ = 2;
    const DWORD DWMWA_USE_IMMERSIVE_DARK_MODE_ = 20;
    DWORD corner = DWMWCP_ROUND_;
    DwmSetWindowAttribute(m_hWnd, DWMWA_WINDOW_CORNER_PREFERENCE_, &corner, sizeof(corner));
    BOOL dark = m_darkMode ? TRUE : FALSE;
    DwmSetWindowAttribute(m_hWnd, DWMWA_USE_IMMERSIVE_DARK_MODE_, &dark, sizeof(dark));

    // Acrylic behind the whole client area; pixels the preview leaves clear
    // show the blurred desktop. The DWM system backdrops (DWMWA_SYSTEMBACKDROP_TYPE)
    // draw a flat colour for windows that aren't active, and the preview never
    // takes focus, so this uses the accent policy that the shell's own flyouts
    // use. SetWindowCompositionAttribute is undocumented; ApplyTheme only picks
    // acrylic when it exists, otherwise the preview keeps its solid look.
    MARGINS margins = m_acrylic ? MARGINS{-1, -1, -1, -1} : MARGINS{0, 0, 0, 0};
    DwmExtendFrameIntoClientArea(m_hWnd, &margins);

    struct ACCENT_POLICY { int AccentState; DWORD AccentFlags; DWORD GradientColor; DWORD AnimationId; };
    struct WINDOWCOMPOSITIONATTRIBDATA { DWORD Attrib; PVOID pvData; SIZE_T cbData; };
    using SetWindowCompositionAttributeFn = BOOL(WINAPI*)(HWND, WINDOWCOMPOSITIONATTRIBDATA*);
    const int ACCENT_DISABLED = 0;
    const int ACCENT_ENABLE_ACRYLICBLURBEHIND = 4;
    const DWORD WCA_ACCENT_POLICY = 19;
    static const auto setCompositionAttribute = reinterpret_cast<SetWindowCompositionAttributeFn>(
        GetProcAddress(GetModuleHandleW(L"user32.dll"), "SetWindowCompositionAttribute"));
    if (setCompositionAttribute) {
        // Tint is AABBGGRR: the theme's window colour at ~70%
        ACCENT_POLICY policy = {m_acrylic ? ACCENT_ENABLE_ACRYLICBLURBEHIND : ACCENT_DISABLED, 2,
                                m_darkMode ? 0xB0202020u : 0xB0F3F3F3u, 0};
        WINDOWCOMPOSITIONATTRIBDATA data = {WCA_ACCENT_POLICY, &policy, sizeof(policy)};
        setCompositionAttribute(m_hWnd, &data);
    }
}

bool KeyboardPreviewWindow::Initialize(HINSTANCE hInstance) {
    m_hInstance = hInstance;
    
    // Initialize GDI+
    Gdiplus::GdiplusStartupInput gdiplusStartupInput;
    if (Gdiplus::GdiplusStartup(&m_gdiplusToken, &gdiplusStartupInput, nullptr) != Gdiplus::Ok) {
        return false;
    }
    
    // Register window class
    if (!RegisterWindowClass()) {
        return false;
    }
    
    // Create window
    if (!CreatePreviewWindow()) {
        return false;
    }
    
    // Create fonts for rendering with scaling
    // Use a font that supports complex scripts (e.g., Segoe UI, Arial Unicode MS, or Noto Sans)
    m_fontNormal = std::make_unique<Gdiplus::Font>(L"Segoe UI", 14.0f * m_scale, Gdiplus::FontStyleRegular);
    m_fontSmall = std::make_unique<Gdiplus::Font>(L"Segoe UI", 10.0f * m_scale, Gdiplus::FontStyleRegular);
    m_fontLabel = std::make_unique<Gdiplus::Font>(L"Segoe UI", 9.0f * m_scale, Gdiplus::FontStyleBold);
    
    // If Segoe UI doesn't support the script, try fallback fonts
    if (m_fontNormal->GetLastStatus() != Gdiplus::Ok) {
        m_fontNormal = std::make_unique<Gdiplus::Font>(L"Arial Unicode MS", 14.0f * m_scale, Gdiplus::FontStyleRegular);
        m_fontSmall = std::make_unique<Gdiplus::Font>(L"Arial Unicode MS", 10.0f * m_scale, Gdiplus::FontStyleRegular);
    }
    
    // Create KeyMagic engine for simulation
    m_engineHandle = keymagic_engine_new();
    if (!m_engineHandle) {
        return false;
    }
    
    return true;
}

void KeyboardPreviewWindow::Show(const POINT& anchorPoint, const std::wstring& keyboardId, const std::wstring& keyboardPath) {
    if (!m_hWnd) return;
    
    m_keyboardPath = keyboardPath;
    m_lastTrayIconPos = anchorPoint;

    ApplyTheme();
    ApplyWindowStyle();

    // The process is per-monitor DPI aware, so size the preview for the DPI of
    // the monitor it opens on instead of letting Windows stretch it.
    UINT dpiX = 96, dpiY = 96;
    HMONITOR monitor = MonitorFromPoint(anchorPoint, MONITOR_DEFAULTTONEAREST);
    if (FAILED(GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &dpiX, &dpiY))) {
        dpiX = 96;
    }
    float scale = BASE_SCALE * static_cast<float>(dpiX) / 96.0f;
    if (scale != m_scale) {
        SetScale(scale);
    }
    m_showShift = (GetAsyncKeyState(VK_SHIFT) & 0x8000) != 0;
    
    // Load keyboard layout
    if (!LoadKeyboardLayout(keyboardPath)) {
        // Use default layout if loading fails
        InitializeDefaultLayout();
    } else {
        // Simulate keyboard layout using engine
        SimulateKeyboardLayout();
    }
    
    // Generate visual layout
    GenerateKeyboardLayout();
    
    // Position window near anchor point (usually tray icon)
    PositionWindow(anchorPoint);
    
    // Show window
    ShowWindow(m_hWnd, SW_SHOWNOACTIVATE);
    InvalidateRect(m_hWnd, nullptr, TRUE);
    if (m_acrylic) {
        SetTimer(m_hWnd, TIMER_REPAINT, 50, nullptr);
    }
    m_visible = true;
    
    // Set auto-hide timer (shorter delay for hover mode)
    if (m_hideTimer) {
        KillTimer(m_hWnd, m_hideTimer);
    }
    m_hideTimer = SetTimer(m_hWnd, TIMER_AUTO_HIDE, 2000, nullptr);  // 2 seconds initial delay
    SetTimer(m_hWnd, TIMER_SHIFT_POLL, 100, nullptr);
}

void KeyboardPreviewWindow::Hide() {
    if (m_hWnd && m_visible) {
        ShowWindow(m_hWnd, SW_HIDE);
        m_visible = false;
        
        if (m_hideTimer) {
            KillTimer(m_hWnd, m_hideTimer);
            m_hideTimer = 0;
        }
        KillTimer(m_hWnd, TIMER_SHIFT_POLL);
        KillTimer(m_hWnd, TIMER_REPAINT);
    }
}

void KeyboardPreviewWindow::SetScale(float scale) {
    m_scale = scale;
    
    // Update window size if already created
    if (m_hWnd) {
        SetWindowPos(m_hWnd, nullptr, 0, 0, 
                     Scale(BASE_WINDOW_WIDTH), Scale(BASE_WINDOW_HEIGHT), 
                     SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
        
        // Recreate fonts with scaled sizes
        m_fontNormal = std::make_unique<Gdiplus::Font>(L"Segoe UI", 14.0f * m_scale, Gdiplus::FontStyleRegular);
        m_fontSmall = std::make_unique<Gdiplus::Font>(L"Segoe UI", 10.0f * m_scale, Gdiplus::FontStyleRegular);
        m_fontLabel = std::make_unique<Gdiplus::Font>(L"Segoe UI", 9.0f * m_scale, Gdiplus::FontStyleBold);
        
        InvalidateRect(m_hWnd, nullptr, TRUE);
    }
}

bool KeyboardPreviewWindow::RegisterWindowClass() {
    WNDCLASSEXW wcex = {};
    wcex.cbSize = sizeof(WNDCLASSEXW);
    wcex.style = CS_HREDRAW | CS_VREDRAW | CS_DROPSHADOW;
    wcex.lpfnWndProc = WindowProc;
    wcex.hInstance = m_hInstance;
    wcex.hCursor = LoadCursor(nullptr, IDC_ARROW);
    wcex.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1);
    wcex.lpszClassName = WINDOW_CLASS_NAME;
    
    return RegisterClassExW(&wcex) != 0;
}

bool KeyboardPreviewWindow::CreatePreviewWindow() {
    // Create a layered window for smooth rendering
    m_hWnd = CreateWindowExW(
        WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_NOACTIVATE,
        WINDOW_CLASS_NAME,
        L"KeyMagic Preview",
        WS_POPUP,
        0, 0, Scale(BASE_WINDOW_WIDTH), Scale(BASE_WINDOW_HEIGHT),
        nullptr,
        nullptr,
        m_hInstance,
        nullptr
    );
    
    return m_hWnd != nullptr;
}

void KeyboardPreviewWindow::PositionWindow(const POINT& anchorPoint) {
    // Get monitor info
    HMONITOR hMonitor = MonitorFromPoint(anchorPoint, MONITOR_DEFAULTTONEAREST);
    MONITORINFO mi = {};
    mi.cbSize = sizeof(MONITORINFO);
    GetMonitorInfo(hMonitor, &mi);
    
    // Calculate position - try to show above the anchor point
    int x = anchorPoint.x - Scale(BASE_WINDOW_WIDTH) / 2;
    int y = anchorPoint.y - Scale(BASE_WINDOW_HEIGHT) - 10;
    // The anchor is the cursor on the taskbar; stay above the taskbar
    const int gap = Scale(12);
    if (y + Scale(BASE_WINDOW_HEIGHT) > mi.rcWork.bottom - gap) {
        y = mi.rcWork.bottom - Scale(BASE_WINDOW_HEIGHT) - gap;
    }
    
    // Adjust if window goes off screen
    if (x < mi.rcWork.left) {
        x = mi.rcWork.left + 10;
    } else if (x + Scale(BASE_WINDOW_WIDTH) > mi.rcWork.right) {
        x = mi.rcWork.right - Scale(BASE_WINDOW_WIDTH) - 10;
    }
    
    if (y < mi.rcWork.top) {
        // Show below if not enough space above
        y = anchorPoint.y + 10;
    }
    
    SetWindowPos(m_hWnd, HWND_TOPMOST, x, y, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE);
}

bool KeyboardPreviewWindow::LoadKeyboardLayout(const std::wstring& keyboardPath) {
    if (!m_engineHandle || keyboardPath.empty()) {
        return false;
    }
    
    // Convert wide string to narrow string for FFI
    std::string narrowPath;
    int size_needed = WideCharToMultiByte(CP_UTF8, 0, keyboardPath.c_str(), -1, nullptr, 0, nullptr, nullptr);
    if (size_needed > 0) {
        narrowPath.resize(size_needed - 1);
        WideCharToMultiByte(CP_UTF8, 0, keyboardPath.c_str(), -1, &narrowPath[0], size_needed, nullptr, nullptr);
    }
    
    // Load keyboard into engine
    if (keymagic_engine_load_keyboard(m_engineHandle, narrowPath.c_str()) != 0) {
        return false;
    }
    
    // Load KM2 file to get metadata
    void* km2Handle = keymagic_km2_load(narrowPath.c_str());
    if (km2Handle) {
        char* name = keymagic_km2_get_name(km2Handle);
        if (name) {
            // Convert UTF-8 to wide string
            int wsize = MultiByteToWideChar(CP_UTF8, 0, name, -1, nullptr, 0);
            if (wsize > 0) {
                m_keyboardName.resize(wsize - 1);
                MultiByteToWideChar(CP_UTF8, 0, name, -1, &m_keyboardName[0], wsize);
            }
            keymagic_free_string(name);
        } else {
            m_keyboardName = L"KeyMagic Keyboard";
        }
        keymagic_km2_free(km2Handle);
    }
    
    return true;
}

void KeyboardPreviewWindow::SimulateKeyboardLayout() {
    if (!m_engineHandle) {
        return;
    }
    
    m_keyMap.clear();
    
    // Key codes for standard US QWERTY layout
    struct KeyMapping {
        const wchar_t* keyCode;
        UINT vkCode;
        char unshifted;
        char shifted;
    } keyMappings[] = {
        // Number row
        {L"Backquote", VK_OEM_3, '`', '~'},
        {L"Digit1", '1', '1', '!'},
        {L"Digit2", '2', '2', '@'},
        {L"Digit3", '3', '3', '#'},
        {L"Digit4", '4', '4', '$'},
        {L"Digit5", '5', '5', '%'},
        {L"Digit6", '6', '6', '^'},
        {L"Digit7", '7', '7', '&'},
        {L"Digit8", '8', '8', '*'},
        {L"Digit9", '9', '9', '('},
        {L"Digit0", '0', '0', ')'},
        {L"Minus", VK_OEM_MINUS, '-', '_'},
        {L"Equal", VK_OEM_PLUS, '=', '+'},
        
        // Letters
        {L"KeyQ", 'Q', 'q', 'Q'},
        {L"KeyW", 'W', 'w', 'W'},
        {L"KeyE", 'E', 'e', 'E'},
        {L"KeyR", 'R', 'r', 'R'},
        {L"KeyT", 'T', 't', 'T'},
        {L"KeyY", 'Y', 'y', 'Y'},
        {L"KeyU", 'U', 'u', 'U'},
        {L"KeyI", 'I', 'i', 'I'},
        {L"KeyO", 'O', 'o', 'O'},
        {L"KeyP", 'P', 'p', 'P'},
        {L"KeyA", 'A', 'a', 'A'},
        {L"KeyS", 'S', 's', 'S'},
        {L"KeyD", 'D', 'd', 'D'},
        {L"KeyF", 'F', 'f', 'F'},
        {L"KeyG", 'G', 'g', 'G'},
        {L"KeyH", 'H', 'h', 'H'},
        {L"KeyJ", 'J', 'j', 'J'},
        {L"KeyK", 'K', 'k', 'K'},
        {L"KeyL", 'L', 'l', 'L'},
        {L"KeyZ", 'Z', 'z', 'Z'},
        {L"KeyX", 'X', 'x', 'X'},
        {L"KeyC", 'C', 'c', 'C'},
        {L"KeyV", 'V', 'v', 'V'},
        {L"KeyB", 'B', 'b', 'B'},
        {L"KeyN", 'N', 'n', 'N'},
        {L"KeyM", 'M', 'm', 'M'},
        
        // Punctuation
        {L"BracketLeft", VK_OEM_4, '[', '{'},
        {L"BracketRight", VK_OEM_6, ']', '}'},
        {L"Backslash", VK_OEM_5, '\\', '|'},
        {L"Semicolon", VK_OEM_1, ';', ':'},
        {L"Quote", VK_OEM_7, '\'', '"'},
        {L"Comma", VK_OEM_COMMA, ',', '<'},
        {L"Period", VK_OEM_PERIOD, '.', '>'},
        {L"Slash", VK_OEM_2, '/', '?'},
        {L"Space", VK_SPACE, ' ', ' '}
    };
    
    // Reset engine before simulation
    keymagic_engine_reset(m_engineHandle);
    
    // Process each key to get actual output from the keyboard layout
    for (const auto& mapping : keyMappings) {
        ProcessKeyOutput output;
        KeyInfo keyInfo;
        
        // Test unshifted key
        keymagic_engine_reset(m_engineHandle);
        int result = keymagic_engine_process_key_test_win(
            m_engineHandle,
            mapping.vkCode,
            mapping.unshifted,
            0,  // shift
            0,  // ctrl
            0,  // alt
            0,  // caps_lock
            &output
        );
        
        keyInfo.mappedUnshifted = (result == 0 && output.is_processed);
        if (result == 0 && output.is_processed) {
            if (output.action_type == 1 && output.text) {  // Insert action
                // Convert UTF-8 to wide string
                int wsize = MultiByteToWideChar(CP_UTF8, 0, output.text, -1, nullptr, 0);
                if (wsize > 0) {
                    keyInfo.unshifted.resize(wsize - 1);
                    MultiByteToWideChar(CP_UTF8, 0, output.text, -1, &keyInfo.unshifted[0], wsize);
                }
            } else if (output.composing_text && strlen(output.composing_text) > 0) {
                // Use composing text if available
                int wsize = MultiByteToWideChar(CP_UTF8, 0, output.composing_text, -1, nullptr, 0);
                if (wsize > 0) {
                    keyInfo.unshifted.resize(wsize - 1);
                    MultiByteToWideChar(CP_UTF8, 0, output.composing_text, -1, &keyInfo.unshifted[0], wsize);
                }
            }
        } else {
            // Use default if not processed
            keyInfo.unshifted = std::wstring(1, mapping.unshifted);
        }
        
        // Free allocated strings
        if (output.text) keymagic_free_string(output.text);
        if (output.composing_text) keymagic_free_string(output.composing_text);
        
        // Test shifted key
        keymagic_engine_reset(m_engineHandle);
        result = keymagic_engine_process_key_test_win(
            m_engineHandle,
            mapping.vkCode,
            mapping.shifted,
            1,  // shift
            0,  // ctrl
            0,  // alt
            0,  // caps_lock
            &output
        );
        
        keyInfo.mappedShifted = (result == 0 && output.is_processed);
        if (result == 0 && output.is_processed) {
            if (output.action_type == 1 && output.text) {  // Insert action
                int wsize = MultiByteToWideChar(CP_UTF8, 0, output.text, -1, nullptr, 0);
                if (wsize > 0) {
                    keyInfo.shifted.resize(wsize - 1);
                    MultiByteToWideChar(CP_UTF8, 0, output.text, -1, &keyInfo.shifted[0], wsize);
                }
            } else if (output.composing_text && strlen(output.composing_text) > 0) {
                int wsize = MultiByteToWideChar(CP_UTF8, 0, output.composing_text, -1, nullptr, 0);
                if (wsize > 0) {
                    keyInfo.shifted.resize(wsize - 1);
                    MultiByteToWideChar(CP_UTF8, 0, output.composing_text, -1, &keyInfo.shifted[0], wsize);
                }
            }
        } else {
            // Use default if not processed
            keyInfo.shifted = std::wstring(1, mapping.shifted);
        }
        
        // Free allocated strings
        if (output.text) keymagic_free_string(output.text);
        if (output.composing_text) keymagic_free_string(output.composing_text);
        
        // Store the key mapping
        m_keyMap[mapping.keyCode] = keyInfo;
    }
}

void KeyboardPreviewWindow::InitializeDefaultLayout() {
    // Initialize with default QWERTY layout
    m_keyboardName = L"Default QWERTY";
    m_keyMap.clear();
    
    // Number row
    m_keyMap[L"Backquote"] = {L"`", L"~"};
    m_keyMap[L"Digit1"] = {L"1", L"!"};
    m_keyMap[L"Digit2"] = {L"2", L"@"};
    m_keyMap[L"Digit3"] = {L"3", L"#"};
    m_keyMap[L"Digit4"] = {L"4", L"$"};
    m_keyMap[L"Digit5"] = {L"5", L"%"};
    m_keyMap[L"Digit6"] = {L"6", L"^"};
    m_keyMap[L"Digit7"] = {L"7", L"&"};
    m_keyMap[L"Digit8"] = {L"8", L"*"};
    m_keyMap[L"Digit9"] = {L"9", L"("};
    m_keyMap[L"Digit0"] = {L"0", L")"};
    m_keyMap[L"Minus"] = {L"-", L"_"};
    m_keyMap[L"Equal"] = {L"=", L"+"};
    
    // Letters (showing example with complex scripts)
    // In a real implementation, these would come from the KM2 file
    m_keyMap[L"KeyQ"] = {L"q", L"Q"};
    m_keyMap[L"KeyW"] = {L"w", L"W"};
    m_keyMap[L"KeyE"] = {L"e", L"E"};
    // ... etc
}

void KeyboardPreviewWindow::GenerateKeyboardLayout() {
    m_visualKeys.clear();
    
    // Calculate total keyboard width (30 half-key units)
    const int totalColumns = 30;
    const int keyboardWidth = totalColumns * Scale(BASE_KEY_SIZE + BASE_KEY_GAP) / 2 - Scale(BASE_KEY_GAP);
    const int windowInnerWidth = Scale(BASE_WINDOW_WIDTH) - 2 * Scale(BASE_MARGIN);
    m_keyboardXOffset = (windowInnerWidth - keyboardWidth) / 2;  // Center the keyboard
    
    // Define keyboard rows with their keys
    // Row 0: Number row
    AddKey(0, 0, 2, L"`", L"Backquote");
    for (int i = 1; i <= 9; i++) {
        AddKey(0, i * 2, 2, std::to_wstring(i), L"Digit" + std::to_wstring(i));
    }
    AddKey(0, 20, 2, L"0", L"Digit0");
    AddKey(0, 22, 2, L"-", L"Minus");
    AddKey(0, 24, 2, L"=", L"Equal");
    AddKey(0, 26, 4, L"Backspace", L"Backspace", true);
    
    // Row 1: QWERTY row
    AddKey(1, 0, 3, L"Tab", L"Tab", true);
    const wchar_t* row1[] = {L"Q", L"W", L"E", L"R", L"T", L"Y", L"U", L"I", L"O", L"P"};
    for (int i = 0; i < 10; i++) {
        AddKey(1, 3 + i * 2, 2, row1[i], std::wstring(L"Key") + row1[i]);
    }
    AddKey(1, 23, 2, L"[", L"BracketLeft");
    AddKey(1, 25, 2, L"]", L"BracketRight");
    AddKey(1, 27, 3, L"\\", L"Backslash");
    
    // Row 2: ASDF row
    AddKey(2, 0, 4, L"Caps", L"CapsLock", true);
    const wchar_t* row2[] = {L"A", L"S", L"D", L"F", L"G", L"H", L"J", L"K", L"L"};
    for (int i = 0; i < 9; i++) {
        AddKey(2, 4 + i * 2, 2, row2[i], std::wstring(L"Key") + row2[i]);
    }
    AddKey(2, 22, 2, L";", L"Semicolon");
    AddKey(2, 24, 2, L"'", L"Quote");
    AddKey(2, 26, 4, L"Enter", L"Enter", true);
    
    // Row 3: ZXCV row
    AddKey(3, 0, 5, L"Shift", L"ShiftLeft", true);
    const wchar_t* row3[] = {L"Z", L"X", L"C", L"V", L"B", L"N", L"M"};
    for (int i = 0; i < 7; i++) {
        AddKey(3, 5 + i * 2, 2, row3[i], std::wstring(L"Key") + row3[i]);
    }
    AddKey(3, 19, 2, L",", L"Comma");
    AddKey(3, 21, 2, L".", L"Period");
    AddKey(3, 23, 2, L"/", L"Slash");
    AddKey(3, 25, 5, L"Shift", L"ShiftRight", true);
    
    // Row 4: Space row
    AddKey(4, 0, 3, L"Ctrl", L"ControlLeft", true);
    AddKey(4, 3, 3, L"Win", L"MetaLeft", true);
    AddKey(4, 6, 3, L"Alt", L"AltLeft", true);
    AddKey(4, 9, 12, L"", L"Space");
    AddKey(4, 21, 3, L"AltGr", L"AltRight", true);
    AddKey(4, 24, 3, L"Win", L"MetaRight", true);
    AddKey(4, 27, 3, L"Ctrl", L"ControlRight", true);
}

void KeyboardPreviewWindow::AddKey(int row, int col, int colSpan, const std::wstring& label, 
                                   const std::wstring& keyCode, bool isModifier) {
    VisualKey key;
    key.x = Scale(BASE_MARGIN) + m_keyboardXOffset + col * Scale(BASE_KEY_SIZE + BASE_KEY_GAP) / 2;
    key.y = Scale(BASE_TITLE_HEIGHT + BASE_MARGIN) + row * Scale(BASE_KEY_SIZE + BASE_KEY_GAP);
    key.width = Scale(BASE_KEY_SIZE + BASE_KEY_GAP) * colSpan / 2 - Scale(BASE_KEY_GAP);
    key.height = Scale(BASE_KEY_SIZE);
    key.label = label;
    key.isModifier = isModifier;
    
    // Get actual key mappings
    auto it = m_keyMap.find(keyCode);
    if (it != m_keyMap.end()) {
        key.unshifted = it->second.unshifted;
        key.shifted = it->second.shifted;
        key.mappedUnshifted = it->second.mappedUnshifted;
        key.mappedShifted = it->second.mappedShifted;
    } else if (!isModifier) {
        // Default to label if no mapping found
        key.unshifted = label;
        std::transform(key.unshifted.begin(), key.unshifted.end(), key.unshifted.begin(), ::tolower);
    }
    
    m_visualKeys.push_back(key);
}

LRESULT CALLBACK KeyboardPreviewWindow::WindowProc(HWND hWnd, UINT message, WPARAM wParam, LPARAM lParam) {
    if (s_instance) {
        return s_instance->HandleMessage(hWnd, message, wParam, lParam);
    }
    return DefWindowProc(hWnd, message, wParam, lParam);
}

LRESULT KeyboardPreviewWindow::HandleMessage(HWND hWnd, UINT message, WPARAM wParam, LPARAM lParam) {
    switch (message) {
        case WM_PAINT:
            {
                PAINTSTRUCT ps;
                HDC hdc = BeginPaint(hWnd, &ps);
                OnPaint(hdc);
                EndPaint(hWnd, &ps);
            }
            return 0;
            
        case WM_TIMER:
            if (wParam == TIMER_REPAINT) {
                KillTimer(hWnd, TIMER_REPAINT);
                InvalidateRect(hWnd, nullptr, FALSE);
                return 0;
            }
            if (wParam == TIMER_SHIFT_POLL) {
                bool shift = (GetAsyncKeyState(VK_SHIFT) & 0x8000) != 0;
                if (shift != m_showShift) {
                    m_showShift = shift;
                    InvalidateRect(hWnd, nullptr, FALSE);
                }
                return 0;
            }
            if (wParam == TIMER_AUTO_HIDE) {
                KillTimer(hWnd, TIMER_AUTO_HIDE);
                m_hideTimer = 0;
                
                // Check if mouse is over the preview window
                POINT pt;
                GetCursorPos(&pt);
                RECT windowRect;
                GetWindowRect(m_hWnd, &windowRect);
                
                if (PtInRect(&windowRect, pt)) {
                    // Mouse is over the window, reset timer
                    m_hideTimer = SetTimer(hWnd, TIMER_AUTO_HIDE, 2000, nullptr);
                } else if (IsMouseNearTrayIcon()) {
                    // Mouse is near tray icon, reset timer with shorter delay
                    m_hideTimer = SetTimer(hWnd, TIMER_AUTO_HIDE, 500, nullptr);
                } else {
                    // Mouse is away from both, hide the window
                    Hide();
                }
            }
            return 0;
            
        case WM_MOUSEMOVE:
            // Track mouse for auto-hide
            {
                TRACKMOUSEEVENT tme = {};
                tme.cbSize = sizeof(TRACKMOUSEEVENT);
                tme.dwFlags = TME_LEAVE;
                tme.hwndTrack = hWnd;
                TrackMouseEvent(&tme);
                
                // Reset auto-hide timer when mouse is over the window
                if (m_hideTimer) {
                    KillTimer(hWnd, m_hideTimer);
                    m_hideTimer = SetTimer(hWnd, TIMER_AUTO_HIDE, AUTO_HIDE_DELAY, nullptr);
                }
            }
            return 0;
            
        case WM_MOUSELEAVE:
            // Start auto-hide timer when mouse leaves the window
            if (m_hideTimer) {
                KillTimer(hWnd, m_hideTimer);
            }
            m_hideTimer = SetTimer(hWnd, TIMER_AUTO_HIDE, 500, nullptr); // Check quickly after mouse leaves
            return 0;
            
        case WM_ERASEBKGND:
            return 1; // We'll handle background in WM_PAINT

    }
    
    return DefWindowProc(hWnd, message, wParam, lParam);
}

void KeyboardPreviewWindow::OnPaint(HDC hdc) {
    // Paint into a back buffer so redraws (e.g. when Shift changes) don't flicker
    RECT client;
    GetClientRect(m_hWnd, &client);
    const int width = client.right - client.left;
    const int height = client.bottom - client.top;
    if (width <= 0 || height <= 0) return;

    // The back buffer is a premultiplied 32-bit DIB copied to the window with
    // BitBlt, so its alpha reaches DWM: on acrylic, clear pixels show the
    // backdrop.
    BITMAPINFO bmi = {};
    bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bmi.bmiHeader.biWidth = width;
    bmi.bmiHeader.biHeight = -height;  // top-down
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;
    void* bits = nullptr;
    HDC memDC = CreateCompatibleDC(hdc);
    HBITMAP dib = CreateDIBSection(hdc, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
    if (!memDC || !dib) {
        if (dib) DeleteObject(dib);
        if (memDC) DeleteDC(memDC);
        return;
    }
    HGDIOBJ oldBitmap = SelectObject(memDC, dib);

    {
    Gdiplus::Bitmap buffer(width, height, width * 4, PixelFormat32bppPARGB, static_cast<BYTE*>(bits));
    // Font sizes are in points and m_scale already includes the monitor DPI,
    // so measure points at 96 DPI or the text would be scaled twice.
    buffer.SetResolution(96.0f, 96.0f);
    Gdiplus::Graphics graphics(&buffer);

    // ClearType needs an opaque background; over acrylic use greyscale
    // antialiasing, which keeps correct alpha.
    graphics.SetTextRenderingHint(m_acrylic ? Gdiplus::TextRenderingHintAntiAliasGridFit
                                            : Gdiplus::TextRenderingHintClearTypeGridFit);
    graphics.SetSmoothingMode(Gdiplus::SmoothingModeHighQuality);

    graphics.Clear(m_theme.background);

    // Header: keyboard name on the left, the layer hint on the right
    const float margin = static_cast<float>(Scale(BASE_MARGIN) + m_keyboardXOffset);
    Gdiplus::RectF headerRect(margin, 0, static_cast<float>(width) - margin * 2, static_cast<float>(Scale(BASE_TITLE_HEIGHT + BASE_MARGIN / 2)));

    Gdiplus::StringFormat nameFormat;
    nameFormat.SetAlignment(Gdiplus::StringAlignmentNear);
    nameFormat.SetLineAlignment(Gdiplus::StringAlignmentCenter);
    nameFormat.SetTrimming(Gdiplus::StringTrimmingEllipsisCharacter);
    nameFormat.SetFormatFlags(Gdiplus::StringFormatFlagsNoWrap);
    Gdiplus::SolidBrush nameBrush(m_theme.text);
    Gdiplus::Font nameFont(L"Segoe UI Semibold", 15.0f * m_scale, Gdiplus::FontStyleRegular);
    if (nameFont.GetLastStatus() == Gdiplus::Ok) {
        graphics.DrawString(m_keyboardName.c_str(), -1, &nameFont, headerRect, &nameFormat, &nameBrush);
    } else {
        DrawTextWithComplexScript(graphics, m_keyboardName, headerRect, nameFormat, nameBrush, 15.0f * m_scale);
    }

    Gdiplus::StringFormat hintFormat;
    hintFormat.SetAlignment(Gdiplus::StringAlignmentFar);
    hintFormat.SetLineAlignment(Gdiplus::StringAlignmentCenter);
    Gdiplus::SolidBrush hintBrush(m_showShift ? m_theme.accent : m_theme.textTertiary);
    Gdiplus::Font hintFont(L"Segoe UI", 10.0f * m_scale, Gdiplus::FontStyleRegular);
    const wchar_t* hint = m_showShift ? L"Shift layer" : L"Hold Shift to see the Shift layer";
    graphics.DrawString(hint, -1, &hintFont, headerRect, &hintFormat, &hintBrush);

    DrawKeyboard(graphics);
    }

    BitBlt(hdc, 0, 0, width, height, memDC, 0, 0, SRCCOPY);
    SelectObject(memDC, oldBitmap);
    DeleteObject(dib);
    DeleteDC(memDC);
}

void KeyboardPreviewWindow::DrawKeyboard(Gdiplus::Graphics& graphics) {
    for (const auto& key : m_visualKeys) {
        DrawKey(graphics, key);
    }
}

void KeyboardPreviewWindow::DrawKey(Gdiplus::Graphics& graphics, const VisualKey& key) {
    const std::wstring& output = m_showShift ? key.shifted : key.unshifted;
    const bool mapped = m_showShift ? key.mappedShifted : key.mappedUnshifted;
    const bool isSpace = !key.isModifier && key.label.empty();

    Gdiplus::Color fill = key.isModifier ? m_theme.modifier
                        : (mapped || isSpace) ? m_theme.keycap : m_theme.keycapUnmapped;
    Gdiplus::SolidBrush keyBrush(fill);
    Gdiplus::Pen keyPen(m_theme.border, 1.0f);

    Gdiplus::RectF keyRect(static_cast<float>(key.x), static_cast<float>(key.y),
                           static_cast<float>(key.width), static_cast<float>(key.height));

    float radius = 6.0f * m_scale;
    Gdiplus::GraphicsPath path;
    path.AddArc(keyRect.X, keyRect.Y, radius * 2, radius * 2, 180, 90);
    path.AddArc(keyRect.X + keyRect.Width - radius * 2, keyRect.Y, radius * 2, radius * 2, 270, 90);
    path.AddArc(keyRect.X + keyRect.Width - radius * 2, keyRect.Y + keyRect.Height - radius * 2, radius * 2, radius * 2, 0, 90);
    path.AddArc(keyRect.X, keyRect.Y + keyRect.Height - radius * 2, radius * 2, radius * 2, 90, 90);
    path.CloseFigure();

    graphics.FillPath(&keyBrush, &path);
    graphics.DrawPath(&keyPen, &path);

    // Hold Shift: outline the Shift keys
    if (m_showShift && key.isModifier && key.label == L"Shift") {
        Gdiplus::Pen accentPen(m_theme.accent, 2.0f);
        graphics.DrawPath(&accentPen, &path);
    }

    // Key label, small, top-left
    if (!key.label.empty()) {
        Gdiplus::RectF labelRect(keyRect.X + Scale(5), keyRect.Y + Scale(3), keyRect.Width - Scale(10), keyRect.Height / 2);
        Gdiplus::StringFormat labelFormat;
        labelFormat.SetAlignment(Gdiplus::StringAlignmentNear);
        labelFormat.SetLineAlignment(Gdiplus::StringAlignmentNear);
        labelFormat.SetFormatFlags(Gdiplus::StringFormatFlagsNoWrap | Gdiplus::StringFormatFlagsNoClip);
        Gdiplus::SolidBrush labelBrush(m_theme.textTertiary);
        Gdiplus::Font labelFont(L"Segoe UI", 8.5f * m_scale, Gdiplus::FontStyleRegular);
        graphics.DrawString(key.label.c_str(), -1, &labelFont, labelRect, &labelFormat, &labelBrush);
    }

    // What the key types, centred in the lower part of the key
    if (!key.isModifier && !isSpace && !output.empty()) {
        Gdiplus::RectF outputRect(keyRect.X, keyRect.Y + keyRect.Height * 0.3f, keyRect.Width, keyRect.Height * 0.66f);
        Gdiplus::StringFormat outputFormat;
        outputFormat.SetAlignment(Gdiplus::StringAlignmentCenter);
        outputFormat.SetLineAlignment(Gdiplus::StringAlignmentCenter);
        outputFormat.SetFormatFlags(Gdiplus::StringFormatFlagsNoWrap | Gdiplus::StringFormatFlagsNoClip);
        Gdiplus::SolidBrush outputBrush(mapped ? m_theme.text : m_theme.textTertiary);
        DrawTextWithComplexScript(graphics, output, outputRect, outputFormat, outputBrush, 16.0f * m_scale);
    }
}

void KeyboardPreviewWindow::DrawTextWithComplexScript(Gdiplus::Graphics& graphics, const std::wstring& text,
                                                     const Gdiplus::RectF& rect, const Gdiplus::StringFormat& format,
                                                     const Gdiplus::Brush& brush, float fontSize) {
    // Try multiple fonts to ensure complex script support
    const wchar_t* fontFamilies[] = {
        L"Segoe UI",           // Default Windows font
        L"Arial Unicode MS",   // Broad Unicode support
        L"Microsoft Sans Serif",
        L"Nirmala UI",        // Good for Indic scripts
        L"Microsoft YaHei",    // Chinese
        L"Meiryo",            // Japanese
        L"Malgun Gothic",     // Korean
        L"Leelawadee UI",     // Thai
        L"Myanmar Text"        // Myanmar
    };
    
    // Try each font until we find one that can render the text
    for (const auto& fontFamily : fontFamilies) {
        Gdiplus::Font font(fontFamily, fontSize, Gdiplus::FontStyleRegular);
        if (font.GetLastStatus() == Gdiplus::Ok) {
            // Use DirectWrite/Uniscribe for complex script shaping
            graphics.DrawString(text.c_str(), -1, &font, rect, &format, &brush);
            
            // Check if the font actually rendered the characters
            // (In a real implementation, you might want to check if glyphs are missing)
            break;
        }
    }
}

bool KeyboardPreviewWindow::IsMouseNearTrayIcon() const {
    POINT currentPos;
    GetCursorPos(&currentPos);
    
    // Get the taskbar/system tray area
    HWND hTaskbar = FindWindowW(L"Shell_TrayWnd", nullptr);
    if (!hTaskbar) return false;
    
    HWND hTrayNotify = FindWindowExW(hTaskbar, nullptr, L"TrayNotifyWnd", nullptr);
    if (!hTrayNotify) return false;
    
    RECT trayRect;
    GetWindowRect(hTrayNotify, &trayRect);
    
    // Expand the rect a bit for tolerance
    InflateRect(&trayRect, 20, 20);
    
    // Check if mouse is in the tray area
    return PtInRect(&trayRect, currentPos) != FALSE;
}