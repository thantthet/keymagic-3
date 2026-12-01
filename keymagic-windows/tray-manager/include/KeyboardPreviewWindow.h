#pragma once

#include <windows.h>
#include <objbase.h>
#include <gdiplus.h>
#include <string>
#include <vector>
#include <memory>
#include <unordered_map>

// Forward declaration
struct KeyboardInfo;

// Key information structure
struct KeyInfo {
    std::wstring unshifted;
    std::wstring shifted;
    bool mappedUnshifted = false;  // the keyboard changes what this key types
    bool mappedShifted = false;
};

// Visual key structure for rendering
struct VisualKey {
    int x, y, width, height;
    std::wstring label;
    std::wstring unshifted;
    std::wstring shifted;
    bool isModifier;
    bool mappedUnshifted = false;
    bool mappedShifted = false;
};

// Colours for the light and dark themes
struct PreviewTheme {
    Gdiplus::Color background;
    Gdiplus::Color keycap;
    Gdiplus::Color keycapUnmapped;
    Gdiplus::Color modifier;
    Gdiplus::Color border;
    Gdiplus::Color text;
    Gdiplus::Color textSecondary;
    Gdiplus::Color textTertiary;
    Gdiplus::Color accent;
};

class KeyboardPreviewWindow {
public:
    KeyboardPreviewWindow();
    ~KeyboardPreviewWindow();
    
    bool Initialize(HINSTANCE hInstance);
    void Show(const POINT& anchorPoint, const std::wstring& keyboardId, const std::wstring& keyboardPath);
    void Hide();
    bool IsVisible() const { return m_visible; }
    
    // Scaling
    void SetScale(float scale);
    float GetScale() const { return m_scale; }
    
    // Window procedure
    static LRESULT CALLBACK WindowProc(HWND hWnd, UINT message, WPARAM wParam, LPARAM lParam);
    
private:
    // Window creation and management
    bool RegisterWindowClass();
    bool CreatePreviewWindow();
    void PositionWindow(const POINT& anchorPoint);
    
    // Keyboard layout parsing
    bool LoadKeyboardLayout(const std::wstring& keyboardPath);
    void SimulateKeyboardLayout();
    void InitializeDefaultLayout();
    
    // Rendering
    void OnPaint(HDC hdc);
    void DrawKeyboard(Gdiplus::Graphics& graphics);
    void DrawKey(Gdiplus::Graphics& graphics, const VisualKey& key);
    void ApplyTheme();
    void ApplyWindowStyle();
    void DrawTextWithComplexScript(Gdiplus::Graphics& graphics, const std::wstring& text, 
                                   const Gdiplus::RectF& rect, const Gdiplus::StringFormat& format,
                                   const Gdiplus::Brush& brush, float fontSize);
    
    // Layout generation
    void GenerateKeyboardLayout();
    void AddKey(int row, int col, int colSpan, const std::wstring& label, 
                const std::wstring& keyCode, bool isModifier = false);
    
    // Layout offset for centering
    int m_keyboardXOffset;
    
    // Message handling
    LRESULT HandleMessage(HWND hWnd, UINT message, WPARAM wParam, LPARAM lParam);
    
private:
    static KeyboardPreviewWindow* s_instance;
    static const wchar_t* WINDOW_CLASS_NAME;
    
    HINSTANCE m_hInstance;
    HWND m_hWnd;
    bool m_visible;
    
    // GDI+ resources
    ULONG_PTR m_gdiplusToken;
    std::unique_ptr<Gdiplus::Font> m_fontNormal;
    std::unique_ptr<Gdiplus::Font> m_fontSmall;
    std::unique_ptr<Gdiplus::Font> m_fontLabel;
    
    // Keyboard data
    std::wstring m_keyboardName;
    std::wstring m_keyboardPath;
    std::unordered_map<std::wstring, KeyInfo> m_keyMap;
    std::vector<VisualKey> m_visualKeys;
    
    // KeyMagic engine handle for simulation
    void* m_engineHandle;  // EngineHandle from FFI
    
    // Layout constants (base values at scale 1.0)
    static const int BASE_WINDOW_WIDTH = 800;
    static const int BASE_WINDOW_HEIGHT = 320;
    static const int BASE_KEY_SIZE = 48;
    static const int BASE_KEY_GAP = 4;
    static const int BASE_MARGIN = 20;
    static const int BASE_TITLE_HEIGHT = 40;
    static constexpr float BASE_SCALE = 0.7f;  // compact size at 96 DPI
    
    // Scaling
    float m_scale;
    int Scale(int value) const { return static_cast<int>(value * m_scale); }
    
    // Timer for auto-hide
    UINT_PTR m_hideTimer;
    static const UINT TIMER_AUTO_HIDE = 1;
    static const UINT AUTO_HIDE_DELAY = 5000; // 5 seconds
    
    // While visible, the preview shows the Shift layer while Shift is held
    static const UINT TIMER_SHIFT_POLL = 2;
    bool m_showShift = false;

    // On acrylic, repaint once just after showing: DWM drops the first frame
    // painted right after the acrylic accent is turned on or changed
    static const UINT TIMER_REPAINT = 3;

    bool m_darkMode = false;
    // Windows 11 with transparency effects on: the preview sits on acrylic
    // and paints translucent keycaps over it
    bool m_acrylic = false;
    PreviewTheme m_theme;

    // Tracking for smart auto-hide
    POINT m_lastTrayIconPos;
    bool IsMouseNearTrayIcon() const;
};