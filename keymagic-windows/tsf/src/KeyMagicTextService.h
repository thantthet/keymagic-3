#ifndef KEYMAGIC_TEXT_SERVICE_H
#define KEYMAGIC_TEXT_SERVICE_H

#include <windows.h>
#include <msctf.h>
#include <string>
#include <memory>
#include <vector>
#include "../../shared/include/keymagic_ffi.h"
#include "Composition.h"
#include "DisplayAttribute.h"
#include "../../shared/include/KeyboardInfo.h"

// Forward declaration
class CKeyMagicTextService;
class CCompositionManager;
class TrayClient;

class CKeyMagicTextService : public ITfTextInputProcessorEx,
                            public ITfThreadMgrEventSink,
                            public ITfKeyEventSink,
                            public ITfTextEditSink,
                            public ITfMouseSink,
                            public ITfDisplayAttributeProvider
{
public:
    CKeyMagicTextService();
    ~CKeyMagicTextService();

    // IUnknown
    STDMETHODIMP QueryInterface(REFIID riid, void **ppvObject);
    STDMETHODIMP_(ULONG) AddRef();
    STDMETHODIMP_(ULONG) Release();

    // ITfTextInputProcessorEx
    STDMETHODIMP Activate(ITfThreadMgr *ptim, TfClientId tid);
    STDMETHODIMP ActivateEx(ITfThreadMgr *ptim, TfClientId tid, DWORD dwFlags);
    STDMETHODIMP Deactivate();

    // ITfThreadMgrEventSink
    STDMETHODIMP OnInitDocumentMgr(ITfDocumentMgr *pdim);
    STDMETHODIMP OnUninitDocumentMgr(ITfDocumentMgr *pdim);
    STDMETHODIMP OnSetFocus(ITfDocumentMgr *pdimFocus, ITfDocumentMgr *pdimPrevFocus);
    STDMETHODIMP OnPushContext(ITfContext *pic);
    STDMETHODIMP OnPopContext(ITfContext *pic);

    // ITfKeyEventSink
    STDMETHODIMP OnSetFocus(BOOL fForeground);
    STDMETHODIMP OnTestKeyDown(ITfContext *pic, WPARAM wParam, LPARAM lParam, BOOL *pfEaten);
    STDMETHODIMP OnKeyDown(ITfContext *pic, WPARAM wParam, LPARAM lParam, BOOL *pfEaten);
    STDMETHODIMP OnTestKeyUp(ITfContext *pic, WPARAM wParam, LPARAM lParam, BOOL *pfEaten);
    STDMETHODIMP OnKeyUp(ITfContext *pic, WPARAM wParam, LPARAM lParam, BOOL *pfEaten);
    STDMETHODIMP OnPreservedKey(ITfContext *pic, REFGUID rguid, BOOL *pfEaten);
    
    // ITfTextEditSink
    STDMETHODIMP OnEndEdit(ITfContext *pic, TfEditCookie ecReadOnly, ITfEditRecord *pEditRecord);
    
    // ITfMouseSink
    STDMETHODIMP OnMouseEvent(ULONG uEdge, ULONG uQuadrant, DWORD dwBtnStatus, BOOL *pfEaten);

    // ITfDisplayAttributeProvider
    STDMETHODIMP EnumDisplayAttributeInfo(IEnumTfDisplayAttributeInfo **ppEnum);
    STDMETHODIMP GetDisplayAttributeInfo(REFGUID guidInfo, ITfDisplayAttributeInfo **ppInfo);

    // Public methods
    EngineHandle* GetEngineHandle() { return m_pEngine; }

private:
    // Helper methods
    void UninitializeEngine();
    HKEY OpenSettingsKey(REGSAM samDesired);
    BOOL LoadKeyboard(const std::wstring& km2Path);
    BOOL LoadKeyboardByID(const std::wstring& keyboardId);
    void ResetEngine();
    bool IsWindows10();
    
    
    // Key translation
    char MapVirtualKeyToChar(WPARAM wParam, LPARAM lParam);
    bool IsPrintableAscii(char c);
    
    // Sink management
    HRESULT InitTextEditSink();
    HRESULT UninitTextEditSink();
    HRESULT InitMouseSink(); 
    HRESULT UninitMouseSink();
    
    // Display attribute management
    HRESULT RegisterDisplayAttributeGuid();
    HRESULT CreateDisplayAttributeInfo();
    
    // Settings update notification
    void UpdateSettings(const std::wstring& keyboardId);
    
    // Composition edit session determination
    bool ShouldUseCompositionEditSession();
    bool IsConfiguratorProcess();
    
    // Member variables
    LONG m_cRef;
    ITfThreadMgr *m_pThreadMgr;
    TfClientId m_tfClientId;
    DWORD m_dwThreadMgrEventSinkCookie;
    DWORD m_dwTextEditSinkCookie;
    DWORD m_dwMouseSinkCookie;
    ITfDocumentMgr *m_pDocMgrFocus;
    ITfContext *m_pTextEditContext;
    
    // KeyMagic engine
    EngineHandle *m_pEngine;
    std::wstring m_currentKeyboardPath;
    std::wstring m_currentKeyboardId;
    
    // Critical section for thread safety
    CRITICAL_SECTION m_cs;
    
    // Registry settings
    void ReloadRegistrySettings();
    
    // Configuration methods
    void SetUseCompositionEditSession(bool useComposition) { m_useCompositionEditSession = useComposition; }
    bool GetUseCompositionEditSession() const { return m_useCompositionEditSession; }
    
    // Composition manager
    CCompositionManager *m_pCompositionMgr;
    
    
    // Edit session mode flag
    bool m_useCompositionEditSession;  // If true, use CCompositionEditSession; if false, use CDirectEditSession

    // Direct mode edits text through TSF in apps with a full TSF text store, and with injected
    // keys (SendInput) otherwise. m_forceSendInput comes from the SendInputHosts setting;
    // m_tsfEditUnreliable is set when a TSF edit didn't take effect in this process.
    // True in the KeyMagic configurator itself. Its Try it field types through
    // its own engine, so the text service leaves every key alone there.
    bool m_isConfiguratorProcess;

    bool m_forceSendInput;
    bool m_tsfEditUnreliable;
    bool ShouldForceSendInput();
    
    // Display attributes
    ITfDisplayAttributeInfo **m_ppDisplayAttributeInfo;
    ULONG m_displayAttributeInfoCount;
    TfGuidAtom m_inputDisplayAttributeAtom;
    
    // SendInput signatures
    static const ULONG_PTR KEYMAGIC_EXTRAINFO_SIGNATURE = 0x4B4D5453; // "KMTS" in hex
    
    // Processing state
    bool m_isProcessingKey;
    DWORD m_lastSendInputTime;
    DWORD m_lastTerminationSpaceTime;  // Timestamp when we send SPACE for composition termination
    bool m_isWindows10;  // Flag to detect Windows 10 for signature filtering workaround

    // A key that went through to the app because no text field had focus (the edit session was
    // refused), such as the key a spreadsheet grid opens its cell editor with. When the new field
    // shows that key's character just before the caret, the direct edit session replaces it with
    // what the keyboard makes of the key (see CDirectEditSession::ReplayPendingKey).
    struct PendingReplay
    {
        bool active = false;
        WPARAM wParam = 0;
        char character = 0;
        int shift = 0, ctrl = 0, alt = 0, capsLock = 0;
        DWORD time = 0;
    };
    PendingReplay m_pendingReplay;

    // Direct mode with SendInput: KeyMagic's copy of the text before the caret (reads lag
    // behind SendInput, so it's refreshed from the document only when nothing was sent lately),
    // whether this field deletes a whole character cluster per Backspace (Slate, as in Discord),
    // and the last edit with backspaces, checked at the next key (CDirectEditSession).
    std::wstring m_textBeforeCaret;
    bool m_textBeforeCaretKnown = false;
    bool m_clusterBackspace = false;
    struct DeletionCheck
    {
        bool active = false;
        std::wstring asked;       // the text before the caret if each Backspace deleted one unit
        std::wstring perCluster;  // ... if each deleted a whole character cluster
        DWORD time = 0;
    };
    DeletionCheck m_deletionCheck;

    // Event monitoring
    HANDLE m_hRegistryUpdateEvent;
    HANDLE m_hEventThread;
    bool m_bEventThreadRunning;
    bool m_bIsActiveInputProcessor;
    static DWORD WINAPI EventMonitorThreadProc(LPVOID lpParam);
    HRESULT StartEventMonitoring();
    HRESULT StopEventMonitoring();
    
    // Preserved key support
    struct PreservedKeyInfo {
        std::wstring keyboardId;
        TF_PRESERVEDKEY tfKey;
        GUID guid;
    };
    std::vector<PreservedKeyInfo> m_preservedKeys;

    // Keyboard list shown while a next/previous keyboard hotkey's modifiers
    // are held; releasing them picks the highlighted keyboard.
    std::vector<std::wstring> m_switcherIds;
    std::vector<std::wstring> m_switcherNames;
    std::vector<std::vector<BYTE>> m_switcherIcons;
    int m_switcherIndex = 0;
    UINT m_switcherModifiers = 0;
    std::wstring m_switcherOrigin;  // Keyboard before the first press, for Esc
    bool m_switcherAteEscape = false;
    void SwitcherStep(int step, UINT modifiers);
    // revert: go back to the keyboard from before the first press (Esc)
    void SwitcherClose(bool pick, bool revert = false);
    void SwitcherOnKeyUp(WPARAM wParam);
    bool SwitcherOnKeyDown(WPARAM wParam);
    bool IsSwitcherKey(WPARAM wParam);
    bool GetCaretRect(ITfContext* pic, RECT* rect);
    // The text cursor when the last hotkey was pressed, if the app said
    RECT m_caretRect = {};
    bool m_hasCaret = false;
    void SwitchToKeyboard(const std::wstring& keyboardId);
    std::vector<KeyboardInfo> KeyboardsInOrder();
    ITfKeystrokeMgr *m_pKeystrokeMgr;
    
    HRESULT RegisterPreservedKeys();
    HRESULT UnregisterPreservedKeys();
    HRESULT UpdatePreservedKeys();
    HRESULT ParseHotkeyString(const std::wstring& hotkeyStr, TF_PRESERVEDKEY& tfKey);
    GUID GenerateGuidForKeyboard(const std::wstring& keyboardId);
    std::wstring KeyboardInOrder(int step);
    
    // Tray client for communicating with tray manager
    std::unique_ptr<TrayClient> m_pTrayClient;
    void InitializeTrayClient();
    void NotifyTrayManagerFocusChange(BOOL hasFocus);
    void NotifyTrayManagerKeyboardChange();
    
    // Friend classes
    friend class CDirectEditSession;
    friend class CCompositionEditSession;
    friend class CCompositionManager;
};



#endif // KEYMAGIC_TEXT_SERVICE_H