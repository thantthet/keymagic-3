#include "HUD.h"
#include <objbase.h>
#include <gdiplus.h>
#include <dwmapi.h>
#include <shlwapi.h>
#include <memory>
#include <vector>

KeyMagicHUD& KeyMagicHUD::GetInstance()
{
    static KeyMagicHUD instance;
    return instance;
}

KeyMagicHUD::KeyMagicHUD()
    : m_hwnd(nullptr), m_gdiplusToken(0), m_mode(Mode::Hidden), m_highlighted(0),
      m_compact(false), m_caret{},
      m_listPending(false), m_skipNextNotice(false), m_acrylic(false), m_darkMode(true), m_scale(1.0f)
{
}

KeyMagicHUD::~KeyMagicHUD()
{
    Cleanup();
}

HRESULT KeyMagicHUD::Initialize()
{
    if (m_hwnd != nullptr)
        return S_OK; // Already initialized

    Gdiplus::GdiplusStartupInput gdiplusStartupInput;
    if (Gdiplus::GdiplusStartup(&m_gdiplusToken, &gdiplusStartupInput, nullptr) != Gdiplus::Ok)
    {
        m_gdiplusToken = 0;
        return E_FAIL;
    }

    HINSTANCE hInstance = GetModuleHandle(nullptr);

    WNDCLASSEXW wc = {};
    wc.cbSize = sizeof(WNDCLASSEXW);
    wc.style = CS_HREDRAW | CS_VREDRAW;
    wc.lpfnWndProc = WndProc;
    wc.cbWndExtra = sizeof(void*);
    wc.hInstance = hInstance;
    wc.hCursor = LoadCursor(nullptr, IDC_ARROW);
    wc.hbrBackground = nullptr;
    wc.lpszClassName = L"KeyMagicHUD2";

    ATOM atom = RegisterClassExW(&wc);
    if (atom == 0 && GetLastError() != ERROR_CLASS_ALREADY_EXISTS)
    {
        return HRESULT_FROM_WIN32(GetLastError());
    }

    // An ordinary popup (not a layered window), so DWM can put acrylic behind it
    m_hwnd = CreateWindowExW(
        WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT,
        L"KeyMagicHUD2",
        L"",
        WS_POPUP,
        0, 0, 0, 0,
        nullptr,
        nullptr,
        hInstance,
        this // Pass this pointer for WM_CREATE
    );

    if (!m_hwnd)
    {
        return HRESULT_FROM_WIN32(GetLastError());
    }

    return S_OK;
}

void KeyMagicHUD::ShowKeyboard(const std::wstring& keyboardName, const std::vector<BYTE>& icon,
                               const RECT* caret)
{
    if (!m_hwnd)
        return;
    NoticeState* pNotice = new NoticeState{ keyboardName, icon, caret != nullptr, caret ? *caret : RECT{} };
    PostMessage(m_hwnd, WM_SHOW_HUD, 0, reinterpret_cast<LPARAM>(pNotice));
}

void KeyMagicHUD::ShowList(const std::vector<std::wstring>& names,
                           const std::vector<std::vector<BYTE>>& icons, int highlighted,
                           const RECT* caret)
{
    if (!m_hwnd)
        return;
    ListState* pList = new ListState{ names, icons, highlighted, caret != nullptr, caret ? *caret : RECT{} };
    PostMessage(m_hwnd, WM_SHOW_LIST, 0, reinterpret_cast<LPARAM>(pList));
}

void KeyMagicHUD::HideList(bool picked)
{
    if (m_hwnd)
        PostMessage(m_hwnd, WM_HIDE_LIST, picked ? 1 : 0, 0);
}

void KeyMagicHUD::Cleanup()
{
    if (m_hwnd)
    {
        DestroyWindow(m_hwnd);
        m_hwnd = nullptr;
    }
    // GDI+ stays up until the process exits: this runs from the DLL's static
    // destructor, where GdiplusShutdown isn't safe (it can hang under the
    // loader lock).
}

LRESULT CALLBACK KeyMagicHUD::WndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam)
{
    KeyMagicHUD* pThis = nullptr;

    if (msg == WM_CREATE)
    {
        CREATESTRUCT* pCreate = reinterpret_cast<CREATESTRUCT*>(lParam);
        pThis = reinterpret_cast<KeyMagicHUD*>(pCreate->lpCreateParams);
        SetWindowLongPtr(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(pThis));
    }
    else
    {
        pThis = reinterpret_cast<KeyMagicHUD*>(GetWindowLongPtr(hwnd, GWLP_USERDATA));
    }

    if (pThis)
    {
        return pThis->HandleMessage(hwnd, msg, wParam, lParam);
    }

    return DefWindowProcW(hwnd, msg, wParam, lParam);
}

LRESULT KeyMagicHUD::HandleMessage(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam)
{
    switch (msg)
    {
        case WM_SHOW_HUD:
        {
            NoticeState* pNotice = reinterpret_cast<NoticeState*>(lParam);
            if (pNotice && m_skipNextNotice)
            {
                // Picked from the list, which already showed the choice
                m_skipNextNotice = false;
                delete pNotice;
                return 0;
            }
            if (pNotice)
            {
                m_notice = pNotice->name;
                m_noticeIcon = pNotice->icon;
                m_compact = pNotice->hasCaret;
                m_caret = pNotice->caret;
                delete pNotice;
                KillTimer(hwnd, LIST_TIMER_ID);
                m_listPending = false;
                Present(Mode::Notice);
                SetTimer(hwnd, HUD_TIMER_ID, HUD_DISPLAY_TIME_MS, nullptr);
            }
            return 0;
        }

        case WM_SHOW_LIST:
        {
            ListState* pList = reinterpret_cast<ListState*>(lParam);
            if (pList)
            {
                m_names = pList->names;
                m_icons = pList->icons;
                m_highlighted = pList->highlighted;
                // The style is fixed when the list opens
                if (m_mode != Mode::List && !m_listPending)
                {
                    m_compact = pList->hasCaret;
                    m_caret = pList->caret;
                }
                delete pList;
                KillTimer(hwnd, HUD_TIMER_ID);
                if (m_mode == Mode::List)
                {
                    InvalidateRect(hwnd, nullptr, FALSE);
                }
                else if (!m_listPending)
                {
                    m_listPending = true;
                    SetTimer(hwnd, LIST_TIMER_ID, LIST_DELAY_MS, nullptr);
                }
            }
            return 0;
        }

        case WM_HIDE_LIST:
        {
            KillTimer(hwnd, LIST_TIMER_ID);
            m_listPending = false;
            if (m_mode == Mode::List)
            {
                m_skipNextNotice = (wParam != 0);
                Hide();
            }
            return 0;
        }

        case WM_TIMER:
        {
            if (wParam == HUD_TIMER_ID)
            {
                KillTimer(hwnd, HUD_TIMER_ID);
                if (m_mode == Mode::Notice)
                    Hide();
            }
            else if (wParam == WATCH_TIMER_ID)
            {
                // If focus moved to another app while the hotkey was held, the
                // text service never sees the modifiers go up. The keyboard is
                // already switched, so just put the list away.
                bool held = GetAsyncKeyState(VK_CONTROL) < 0 || GetAsyncKeyState(VK_SHIFT) < 0 ||
                            GetAsyncKeyState(VK_MENU) < 0;
                if (m_mode != Mode::List || !held)
                {
                    KillTimer(hwnd, WATCH_TIMER_ID);
                    if (m_mode == Mode::List)
                        Hide();
                }
            }
            else if (wParam == REPAINT_TIMER_ID)
            {
                KillTimer(hwnd, REPAINT_TIMER_ID);
                if (m_mode != Mode::Hidden)
                    InvalidateRect(hwnd, nullptr, FALSE);
            }
            else if (wParam == LIST_TIMER_ID)
            {
                KillTimer(hwnd, LIST_TIMER_ID);
                if (m_listPending)
                {
                    m_listPending = false;
                    Present(Mode::List);
                    SetTimer(hwnd, WATCH_TIMER_ID, 100, nullptr);
                }
            }
            return 0;
        }

        case WM_PAINT:
        {
            PAINTSTRUCT ps;
            HDC hdc = BeginPaint(hwnd, &ps);
            Paint(hdc);
            EndPaint(hwnd, &ps);
            return 0;
        }

        case WM_ERASEBKGND:
            return 1; // Painted in WM_PAINT

        case WM_NCHITTEST:
            return HTTRANSPARENT; // Click-through

        default:
            return DefWindowProcW(hwnd, msg, wParam, lParam);
    }
}

// Dark or light to match apps, and acrylic on Windows 11 with the user's
// "Transparency effects" setting on (the same rule as the tray's preview).
void KeyMagicHUD::LoadTheme()
{
    DWORD lightTheme = 0;
    DWORD size = sizeof(lightTheme);
    RegGetValueW(HKEY_CURRENT_USER,
                 L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
                 L"AppsUseLightTheme", RRF_RT_REG_DWORD, nullptr, &lightTheme, &size);
    m_darkMode = (lightTheme == 0);

    DWORD build = 0;
    wchar_t buildText[16] = {};
    DWORD buildSize = sizeof(buildText);
    if (RegGetValueW(HKEY_LOCAL_MACHINE, L"SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion",
                     L"CurrentBuildNumber", RRF_RT_REG_SZ, nullptr, buildText, &buildSize) == ERROR_SUCCESS)
    {
        build = static_cast<DWORD>(_wtoi(buildText));
    }
    DWORD transparency = 1;
    size = sizeof(transparency);
    RegGetValueW(HKEY_CURRENT_USER,
                 L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
                 L"EnableTransparency", RRF_RT_REG_DWORD, nullptr, &transparency, &size);
    m_acrylic = build >= 22000 && transparency != 0 &&
                GetProcAddress(GetModuleHandleW(L"user32.dll"), "SetWindowCompositionAttribute") != nullptr;

    HDC hdcScreen = GetDC(nullptr);
    m_scale = GetDeviceCaps(hdcScreen, LOGPIXELSY) / 96.0f;
    ReleaseDC(nullptr, hdcScreen);
}

// Rounded corners, dark frame and acrylic, the way the tray's preview does it.
void KeyMagicHUD::ApplyWindowStyle()
{
    const DWORD DWMWA_WINDOW_CORNER_PREFERENCE_ = 33;
    const DWORD DWMWCP_ROUND_ = 2;
    const DWORD DWMWA_USE_IMMERSIVE_DARK_MODE_ = 20;
    DWORD corner = DWMWCP_ROUND_;
    DwmSetWindowAttribute(m_hwnd, DWMWA_WINDOW_CORNER_PREFERENCE_, &corner, sizeof(corner));
    BOOL dark = m_darkMode ? TRUE : FALSE;
    DwmSetWindowAttribute(m_hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE_, &dark, sizeof(dark));

    MARGINS margins = m_acrylic ? MARGINS{-1, -1, -1, -1} : MARGINS{0, 0, 0, 0};
    DwmExtendFrameIntoClientArea(m_hwnd, &margins);

    // The DWM system backdrops draw a flat colour for windows that aren't
    // active, and this window never is, so use the accent policy the shell's
    // flyouts use. SetWindowCompositionAttribute is undocumented; LoadTheme
    // only picks acrylic when it exists.
    struct ACCENT_POLICY { int AccentState; DWORD AccentFlags; DWORD GradientColor; DWORD AnimationId; };
    struct WINDOWCOMPOSITIONATTRIBDATA { DWORD Attrib; PVOID pvData; SIZE_T cbData; };
    using SetWindowCompositionAttributeFn = BOOL(WINAPI*)(HWND, WINDOWCOMPOSITIONATTRIBDATA*);
    const int ACCENT_DISABLED = 0;
    const int ACCENT_ENABLE_ACRYLICBLURBEHIND = 4;
    const DWORD WCA_ACCENT_POLICY = 19;
    static const auto setCompositionAttribute = reinterpret_cast<SetWindowCompositionAttributeFn>(
        GetProcAddress(GetModuleHandleW(L"user32.dll"), "SetWindowCompositionAttribute"));
    if (setCompositionAttribute)
    {
        // Tint is AABBGGRR: the theme's window colour at ~70%
        ACCENT_POLICY policy = { m_acrylic ? ACCENT_ENABLE_ACRYLICBLURBEHIND : ACCENT_DISABLED, 2,
                                 m_darkMode ? 0xB0202020u : 0xB0F3F3F3u, 0 };
        WINDOWCOMPOSITIONATTRIBDATA data = { WCA_ACCENT_POLICY, &policy, sizeof(policy) };
        setCompositionAttribute(m_hwnd, &data);
    }
}

namespace
{
    // Sizes in pixels at 96 DPI, matching the macOS HUD
    const float NOTICE_SIDE = 200.0f;
    const float NOTICE_MAX_WIDTH = 340.0f;
    const float NOTICE_ICON = 96.0f;
    const float NOTICE_FONT_PX = 16.0f;
    const float LIST_FONT_PX = 15.0f;
    const float LIST_PADDING = 8.0f;
    const float ROW_HEIGHT = 40.0f;
    const float ROW_ICON = 26.0f;
    const float ROW_INSET = 10.0f;
    const float MIN_LIST_WIDTH = 240.0f;
    const float MAX_LIST_WIDTH = 460.0f;

    // Compact styles under the text cursor
    const float BUBBLE_SIDE = 36.0f;
    const float BUBBLE_ICON = 22.0f;
    const float STRIP_CELL = 34.0f;
    const float STRIP_ICON = 22.0f;
    const float STRIP_PAD = 5.0f;
    const float STRIP_NAME = 20.0f;
    const float STRIP_FONT_PX = 12.0f;

    // Decode icon image data (PNG, BMP, JPEG or ICO) with GDI+
    std::unique_ptr<Gdiplus::Bitmap> DecodeIcon(const std::vector<BYTE>& data)
    {
        if (data.empty())
            return nullptr;
        IStream* stream = SHCreateMemStream(data.data(), static_cast<UINT>(data.size()));
        if (!stream)
            return nullptr;
        std::unique_ptr<Gdiplus::Bitmap> bitmap(Gdiplus::Bitmap::FromStream(stream));
        stream->Release();
        if (!bitmap || bitmap->GetLastStatus() != Gdiplus::Ok)
            return nullptr;
        return bitmap;
    }

    // The keyboard symbol from Windows' icon font, for keyboards without an icon
    void DrawKeyboardGlyph(Gdiplus::Graphics& graphics, const Gdiplus::RectF& rect, const Gdiplus::Color& color)
    {
        static const wchar_t glyph[] = L"\uE765"; // KeyboardClassic
        for (const wchar_t* family : { L"Segoe Fluent Icons", L"Segoe MDL2 Assets" })
        {
            Gdiplus::Font font(family, rect.Height * 0.8f, Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);
            if (font.GetLastStatus() != Gdiplus::Ok)
                continue;
            Gdiplus::StringFormat format;
            format.SetAlignment(Gdiplus::StringAlignmentCenter);
            format.SetLineAlignment(Gdiplus::StringAlignmentCenter);
            Gdiplus::SolidBrush brush(color);
            graphics.DrawString(glyph, -1, &font, rect, &format, &brush);
            return;
        }
    }

    void AddRoundRect(Gdiplus::GraphicsPath& path, const Gdiplus::RectF& r, float radius)
    {
        const float d = radius * 2;
        path.AddArc(r.X, r.Y, d, d, 180, 90);
        path.AddArc(r.X + r.Width - d, r.Y, d, d, 270, 90);
        path.AddArc(r.X + r.Width - d, r.Y + r.Height - d, d, d, 0, 90);
        path.AddArc(r.X, r.Y + r.Height - d, d, d, 90, 90);
        path.CloseFigure();
    }
}

// Size and place the window for the notice or the list, then show it.
void KeyMagicHUD::Present(Mode mode)
{
    LoadTheme();

    // Measure with the same fonts Paint uses
    HDC hdcScreen = GetDC(nullptr);
    float width = 0;
    float height = 0;
    {
        Gdiplus::Graphics graphics(hdcScreen);
        graphics.SetPageUnit(Gdiplus::UnitPixel);
        if (m_compact && mode == Mode::Notice)
        {
            width = height = BUBBLE_SIDE * m_scale;
        }
        else if (m_compact)
        {
            Gdiplus::Font font(L"Segoe UI Semibold", STRIP_FONT_PX * m_scale, Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);
            float longest = 0;
            for (const auto& name : m_names)
            {
                Gdiplus::RectF bounds;
                graphics.MeasureString(name.c_str(), -1, &font, Gdiplus::PointF(0, 0), &bounds);
                if (bounds.Width > longest) longest = bounds.Width;
            }
            width = (m_names.size() * STRIP_CELL + STRIP_PAD * 2) * m_scale;
            if (width < longest + 20 * m_scale) width = longest + 20 * m_scale;
            if (width > 520 * m_scale) width = 520 * m_scale;
            height = (STRIP_CELL + STRIP_PAD * 2 + STRIP_NAME) * m_scale;
        }
        else if (mode == Mode::Notice)
        {
            Gdiplus::Font font(L"Segoe UI Semibold", NOTICE_FONT_PX * m_scale, Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);
            Gdiplus::RectF bounds;
            graphics.MeasureString(m_notice.c_str(), -1, &font, Gdiplus::PointF(0, 0), &bounds);
            width = bounds.Width + 40 * m_scale;
            if (width < NOTICE_SIDE * m_scale) width = NOTICE_SIDE * m_scale;
            if (width > NOTICE_MAX_WIDTH * m_scale) width = NOTICE_MAX_WIDTH * m_scale;
            height = NOTICE_SIDE * m_scale;
        }
        else
        {
            Gdiplus::Font font(L"Segoe UI Semibold", LIST_FONT_PX * m_scale, Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);
            float textWidth = 0;
            for (const auto& name : m_names)
            {
                Gdiplus::RectF bounds;
                graphics.MeasureString(name.c_str(), -1, &font, Gdiplus::PointF(0, 0), &bounds);
                if (bounds.Width > textWidth) textWidth = bounds.Width;
            }
            width = textWidth + (ROW_INSET + ROW_ICON + 12 + 12 + LIST_PADDING * 2) * m_scale;
            if (width < MIN_LIST_WIDTH * m_scale) width = MIN_LIST_WIDTH * m_scale;
            if (width > MAX_LIST_WIDTH * m_scale) width = MAX_LIST_WIDTH * m_scale;
            height = (m_names.size() * ROW_HEIGHT + LIST_PADDING * 2) * m_scale;
        }
    }
    ReleaseDC(nullptr, hdcScreen);

    // Both go in the middle of the screen with the focused window.
    HWND foreground = GetForegroundWindow();
    HMONITOR monitor = foreground ? MonitorFromWindow(foreground, MONITOR_DEFAULTTOPRIMARY)
                                  : MonitorFromPoint(POINT{0, 0}, MONITOR_DEFAULTTOPRIMARY);
    MONITORINFO mi = {};
    mi.cbSize = sizeof(MONITORINFO);
    GetMonitorInfo(monitor, &mi);
    const int w = static_cast<int>(width + 0.5f);
    const int h = static_cast<int>(height + 0.5f);
    int x = (mi.rcWork.left + mi.rcWork.right - w) / 2;
    int y = (mi.rcWork.top + mi.rcWork.bottom - h) / 2;
    if (m_compact)
    {
        // Just below the text cursor, or above it when there's no room below,
        // on the monitor the cursor is on.
        HMONITOR caretMonitor = MonitorFromRect(&m_caret, MONITOR_DEFAULTTONEAREST);
        MONITORINFO cmi = {};
        cmi.cbSize = sizeof(MONITORINFO);
        GetMonitorInfo(caretMonitor, &cmi);
        const int gap = static_cast<int>(6 * m_scale);
        x = m_caret.left - static_cast<int>(8 * m_scale);
        y = m_caret.bottom + gap;
        if (y + h > cmi.rcWork.bottom)
            y = m_caret.top - h - gap;
        if (x + w > cmi.rcWork.right) x = cmi.rcWork.right - w - 4;
        if (x < cmi.rcWork.left) x = cmi.rcWork.left + 4;
        if (y < cmi.rcWork.top) y = cmi.rcWork.top + 4;
    }

    m_mode = mode;
    ApplyWindowStyle();
    SetWindowPos(m_hwnd, HWND_TOPMOST, x, y, w, h, SWP_NOACTIVATE | SWP_SHOWWINDOW);
    InvalidateRect(m_hwnd, nullptr, FALSE);
    UpdateWindow(m_hwnd);
    // DWM can show the first frame before the new backdrop has the content;
    // draw once more a moment later.
    SetTimer(m_hwnd, REPAINT_TIMER_ID, 50, nullptr);
}

void KeyMagicHUD::Hide()
{
    m_mode = Mode::Hidden;
    ShowWindow(m_hwnd, SW_HIDE);
}

void KeyMagicHUD::Paint(HDC hdc)
{
    RECT client;
    GetClientRect(m_hwnd, &client);
    const int width = client.right - client.left;
    const int height = client.bottom - client.top;
    if (width <= 0 || height <= 0 || m_mode == Mode::Hidden) return;

    // A premultiplied 32-bit DIB copied with BitBlt, so its alpha reaches DWM:
    // on acrylic, clear pixels show the backdrop.
    BITMAPINFO bmi = {};
    bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bmi.bmiHeader.biWidth = width;
    bmi.bmiHeader.biHeight = -height; // top-down
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;
    void* bits = nullptr;
    HDC memDC = CreateCompatibleDC(hdc);
    HBITMAP dib = CreateDIBSection(hdc, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
    if (!memDC || !dib)
    {
        if (dib) DeleteObject(dib);
        if (memDC) DeleteDC(memDC);
        return;
    }
    HGDIOBJ oldBitmap = SelectObject(memDC, dib);

    {
        Gdiplus::Bitmap buffer(width, height, width * 4, PixelFormat32bppPARGB, static_cast<BYTE*>(bits));
        buffer.SetResolution(96.0f, 96.0f);
        Gdiplus::Graphics graphics(&buffer);
        graphics.SetPageUnit(Gdiplus::UnitPixel);
        // ClearType needs an opaque background; over acrylic use greyscale
        // antialiasing, which keeps correct alpha.
        graphics.SetTextRenderingHint(m_acrylic ? Gdiplus::TextRenderingHintAntiAliasGridFit
                                                : Gdiplus::TextRenderingHintClearTypeGridFit);
        graphics.SetSmoothingMode(Gdiplus::SmoothingModeHighQuality);

        const Gdiplus::Color background = m_acrylic ? Gdiplus::Color(0, 0, 0, 0)
            : (m_darkMode ? Gdiplus::Color(255, 32, 32, 32) : Gdiplus::Color(255, 243, 243, 243));
        const Gdiplus::Color text = m_darkMode ? Gdiplus::Color(255, 242, 242, 244)
                                               : Gdiplus::Color(255, 29, 29, 31);
        const Gdiplus::Color accent = m_darkMode ? Gdiplus::Color(255, 59, 142, 240)
                                                 : Gdiplus::Color(255, 10, 104, 216);
        graphics.Clear(background);

        Gdiplus::StringFormat format;
        format.SetLineAlignment(Gdiplus::StringAlignmentCenter);
        format.SetTrimming(Gdiplus::StringTrimmingEllipsisCharacter);
        format.SetFormatFlags(Gdiplus::StringFormatFlagsNoWrap);

        if (m_compact && m_mode == Mode::Notice)
        {
            // Just the icon, under the text cursor
            graphics.SetInterpolationMode(Gdiplus::InterpolationModeHighQualityBicubic);
            const float iconSide = BUBBLE_ICON * m_scale;
            Gdiplus::RectF iconRect((width - iconSide) / 2, (height - iconSide) / 2, iconSide, iconSide);
            if (auto icon = DecodeIcon(m_noticeIcon))
                graphics.DrawImage(icon.get(), iconRect);
            else
                DrawKeyboardGlyph(graphics, iconRect, text);
        }
        else if (m_compact)
        {
            // A row of icons with the highlighted keyboard's name below
            graphics.SetInterpolationMode(Gdiplus::InterpolationModeHighQualityBicubic);
            Gdiplus::SolidBrush accentBrush(accent);
            const float cell = STRIP_CELL * m_scale;
            const float iconSide = STRIP_ICON * m_scale;
            const float pad = STRIP_PAD * m_scale;
            const float startX = (width - m_names.size() * cell) / 2;
            for (int i = 0; i < static_cast<int>(m_names.size()); i++)
            {
                Gdiplus::RectF cellRect(startX + i * cell, pad, cell, cell);
                if (i == m_highlighted)
                {
                    Gdiplus::GraphicsPath path;
                    AddRoundRect(path, cellRect, 8.0f * m_scale);
                    graphics.FillPath(&accentBrush, &path);
                }
                Gdiplus::RectF iconRect(cellRect.X + (cell - iconSide) / 2, cellRect.Y + (cell - iconSide) / 2, iconSide, iconSide);
                auto icon = i < static_cast<int>(m_icons.size()) ? DecodeIcon(m_icons[i]) : nullptr;
                if (icon)
                    graphics.DrawImage(icon.get(), iconRect);
                else
                    DrawKeyboardGlyph(graphics, iconRect, i == m_highlighted ? Gdiplus::Color(255, 255, 255, 255) : text);
            }
            if (m_highlighted >= 0 && m_highlighted < static_cast<int>(m_names.size()))
            {
                Gdiplus::Font font(L"Segoe UI Semibold", STRIP_FONT_PX * m_scale, Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);
                Gdiplus::SolidBrush brush(text);
                format.SetAlignment(Gdiplus::StringAlignmentCenter);
                Gdiplus::RectF nameRect(8 * m_scale, pad + cell, width - 16 * m_scale, STRIP_NAME * m_scale);
                graphics.DrawString(m_names[m_highlighted].c_str(), -1, &font, nameRect, &format, &brush);
            }
        }
        else if (m_mode == Mode::Notice)
        {
            // Icon above the name, like the macOS HUD
            const float iconSide = NOTICE_ICON * m_scale;
            Gdiplus::RectF iconRect((width - iconSide) / 2, 34 * m_scale, iconSide, iconSide);
            if (auto icon = DecodeIcon(m_noticeIcon))
            {
                graphics.SetInterpolationMode(Gdiplus::InterpolationModeHighQualityBicubic);
                graphics.DrawImage(icon.get(), iconRect);
            }
            else
            {
                DrawKeyboardGlyph(graphics, iconRect, text);
            }

            Gdiplus::Font font(L"Segoe UI Semibold", NOTICE_FONT_PX * m_scale, Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);
            Gdiplus::SolidBrush brush(text);
            format.SetAlignment(Gdiplus::StringAlignmentCenter);
            Gdiplus::RectF nameRect(16 * m_scale, 142 * m_scale, width - 32 * m_scale, 32 * m_scale);
            graphics.DrawString(m_notice.c_str(), -1, &font, nameRect, &format, &brush);
        }
        else
        {
            Gdiplus::Font font(L"Segoe UI Semibold", LIST_FONT_PX * m_scale, Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);
            Gdiplus::SolidBrush textBrush(text);
            Gdiplus::SolidBrush selectedTextBrush(Gdiplus::Color(255, 255, 255, 255));
            Gdiplus::SolidBrush accentBrush(accent);
            format.SetAlignment(Gdiplus::StringAlignmentNear);
            graphics.SetInterpolationMode(Gdiplus::InterpolationModeHighQualityBicubic);
            const float pad = LIST_PADDING * m_scale;
            const float rowHeight = ROW_HEIGHT * m_scale;
            const float iconSide = ROW_ICON * m_scale;
            for (int i = 0; i < static_cast<int>(m_names.size()); i++)
            {
                Gdiplus::RectF row(pad, pad + i * rowHeight, width - pad * 2, rowHeight);
                bool selected = (i == m_highlighted);
                if (selected)
                {
                    Gdiplus::GraphicsPath path;
                    AddRoundRect(path, row, 9.0f * m_scale);
                    graphics.FillPath(&accentBrush, &path);
                }
                Gdiplus::RectF iconRect(row.X + ROW_INSET * m_scale, row.Y + (rowHeight - iconSide) / 2, iconSide, iconSide);
                auto icon = i < static_cast<int>(m_icons.size()) ? DecodeIcon(m_icons[i]) : nullptr;
                if (icon)
                    graphics.DrawImage(icon.get(), iconRect);
                else
                    DrawKeyboardGlyph(graphics, iconRect, selected ? Gdiplus::Color(255, 255, 255, 255) : text);

                const float textX = iconRect.X + iconSide + 12 * m_scale;
                Gdiplus::RectF textRect(textX, row.Y, row.X + row.Width - textX - 12 * m_scale, row.Height);
                graphics.DrawString(m_names[i].c_str(), -1, &font, textRect, &format,
                                    selected ? &selectedTextBrush : &textBrush);
            }
        }
    }

    BitBlt(hdc, 0, 0, width, height, memDC, 0, 0, SRCCOPY);
    SelectObject(memDC, oldBitmap);
    DeleteObject(dib);
    DeleteDC(memDC);
}
