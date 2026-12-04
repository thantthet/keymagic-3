#ifndef KEYMAGIC_HUD_H
#define KEYMAGIC_HUD_H

#include <windows.h>
#include <string>
#include <vector>

// On-screen notices from the text service: the keyboard it switched to, and
// the keyboard list shown while a next/previous keyboard hotkey's modifiers
// are held. On Windows 11 with transparency effects on they sit on acrylic,
// like the tray's keyboard preview; otherwise on a solid background.
class KeyMagicHUD
{
public:
    static KeyMagicHUD& GetInstance();

    // Initialize the HUD window
    HRESULT Initialize();

    // Show the keyboard switched to: its icon (image file data, may be
    // empty) above its name
    // caret: the text cursor's screen rectangle if known; then a small bubble
    // with the icon appears under it instead of the centred HUD.
    void ShowKeyboard(const std::wstring& keyboardName, const std::vector<BYTE>& icon = {},
                      const RECT* caret = nullptr);

    // Keyboard list shown while a next/previous keyboard hotkey's modifiers
    // are held. The first call shows it after a short delay, so a quick press
    // never flashes it; later calls redraw it at once.
    // With a caret, a row of icons under the cursor; otherwise centred.
    void ShowList(const std::vector<std::wstring>& names,
                  const std::vector<std::vector<BYTE>>& icons, int highlighted,
                  const RECT* caret = nullptr);
    // picked: a keyboard was chosen from the list. If the list was on screen,
    // the "switched to" notice that follows is skipped (the list showed it).
    void HideList(bool picked);

    // Cleanup
    void Cleanup();

private:
    KeyMagicHUD();
    ~KeyMagicHUD();

    // Prevent copying
    KeyMagicHUD(const KeyMagicHUD&) = delete;
    KeyMagicHUD& operator=(const KeyMagicHUD&) = delete;

    // Window procedure
    static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam);
    LRESULT HandleMessage(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam);

    enum class Mode { Hidden, Notice, List };

    void LoadTheme();
    void ApplyWindowStyle();
    void Present(Mode mode);
    void Hide();
    void Paint(HDC hdc);

    HWND m_hwnd;
    ULONG_PTR m_gdiplusToken;
    Mode m_mode;
    std::wstring m_notice;
    std::vector<BYTE> m_noticeIcon;
    std::vector<std::wstring> m_names;
    std::vector<std::vector<BYTE>> m_icons;
    int m_highlighted;
    bool m_compact;     // Under the text cursor rather than centred
    RECT m_caret;
    bool m_listPending;
    bool m_skipNextNotice;
    bool m_acrylic;
    bool m_darkMode;
    float m_scale;

    struct ListState {
        std::vector<std::wstring> names;
        std::vector<std::vector<BYTE>> icons;
        int highlighted = 0;
        bool hasCaret = false;
        RECT caret = {};
    };
    struct NoticeState {
        std::wstring name;
        std::vector<BYTE> icon;
        bool hasCaret = false;
        RECT caret = {};
    };

    static const UINT WM_SHOW_HUD = WM_USER + 1;
    static const UINT WM_SHOW_LIST = WM_USER + 2;
    static const UINT WM_HIDE_LIST = WM_USER + 3;
    static const UINT HUD_TIMER_ID = 1;
    static const UINT LIST_TIMER_ID = 2;
    static const UINT REPAINT_TIMER_ID = 3;
    static const UINT WATCH_TIMER_ID = 4;   // Hides the list if its modifiers were released elsewhere
    static const UINT HUD_DISPLAY_TIME_MS = 1500;
    static const UINT LIST_DELAY_MS = 400;
};

#endif // KEYMAGIC_HUD_H
