#include "KeyMagicTextService.h"
#include "KeyMagicGuids.h"
#include "Globals.h"
#include "Debug.h"
#include "DirectEditSession.h"
#include "CompositionEditSession.h"
#include "Composition.h"
#include "ProcessDetector.h"
#include "KeyProcessingUtils.h"
#include "Registry.h"
#include "HUD.h"
#include "TrayClient.h"
#include "../../shared/include/RegistryUtils.h"
#include "../../shared/include/KeyboardInfo.h"
#include "../../shared/include/KeyMagicUtils.h"
#include <string>
#include <codecvt>
#include <locale>
#include <vector>
#include <algorithm>

// Preserved-key IDs for the next/previous keyboard hotkeys
#define NEXT_KEYBOARD_ID L"\x01next"
#define PREVIOUS_KEYBOARD_ID L"\x01previous"
#include <tlhelp32.h>
#include <functional>
#include <shlobj.h>
#include <VersionHelpers.h>

CKeyMagicTextService::CKeyMagicTextService()
{
    m_cRef = 1;
    m_pThreadMgr = nullptr;
    m_tfClientId = TF_CLIENTID_NULL;
    m_dwThreadMgrEventSinkCookie = TF_INVALID_COOKIE;
    m_dwTextEditSinkCookie = TF_INVALID_COOKIE;
    m_dwMouseSinkCookie = TF_INVALID_COOKIE;
    m_pDocMgrFocus = nullptr;
    m_pTextEditContext = nullptr;
    m_pCompositionMgr = nullptr;
    m_lastSendInputTime = 0;
    
    // Create engine
    m_pEngine = keymagic_engine_new();
    if (!m_pEngine)
    {
        DEBUG_LOG(L"Failed to create KeyMagic engine");
    }
    m_useCompositionEditSession = true;  // Default to using composition edit session
    
    // Create composition manager
    m_pCompositionMgr = new CCompositionManager(this);
    
    // Initialize display attributes
    m_ppDisplayAttributeInfo = nullptr;
    m_displayAttributeInfoCount = 0;
    m_inputDisplayAttributeAtom = TF_INVALID_GUIDATOM;
    
    m_isProcessingKey = false;
    m_forceSendInput = false;
    m_isConfiguratorProcess = false;
    m_tsfEditUnreliable = false;
    m_lastTerminationSpaceTime = 0;
    m_isWindows10 = IsWindows10();
    
    // Initialize event monitoring
    m_hRegistryUpdateEvent = nullptr;
    m_hEventThread = nullptr;
    m_bEventThreadRunning = false;
    m_bIsActiveInputProcessor = false;
    m_lastSendInputTime = 0;
    
    // Initialize preserved key support
    m_pKeystrokeMgr = nullptr;
    
    // Initialize HUD
    KeyMagicHUD::GetInstance().Initialize();
    
    // Initialize TrayClient
    InitializeTrayClient();
    
    InitializeCriticalSection(&m_cs);
    DllAddRef();
}

CKeyMagicTextService::~CKeyMagicTextService()
{
    
    if (m_pCompositionMgr)
    {
        m_pCompositionMgr->Release();
        m_pCompositionMgr = nullptr;
    }
    
    // Clean up display attributes
    if (m_ppDisplayAttributeInfo)
    {
        for (ULONG i = 0; i < m_displayAttributeInfoCount; i++)
        {
            if (m_ppDisplayAttributeInfo[i])
            {
                m_ppDisplayAttributeInfo[i]->Release();
            }
        }
        delete[] m_ppDisplayAttributeInfo;
        m_ppDisplayAttributeInfo = nullptr;
    }
    
    // Stop event monitoring
    StopEventMonitoring();
    
    // Notify tray manager we're stopping
    if (m_pTrayClient) {
        m_pTrayClient->NotifyTipStopped();
    }
    
    UninitializeEngine();
    DeleteCriticalSection(&m_cs);
    DllRelease();
}

// IUnknown
STDAPI CKeyMagicTextService::QueryInterface(REFIID riid, void **ppvObject)
{
    if (ppvObject == nullptr)
        return E_INVALIDARG;

    *ppvObject = nullptr;

    if (IsEqualIID(riid, IID_IUnknown) || IsEqualIID(riid, IID_ITfTextInputProcessor) || IsEqualIID(riid, IID_ITfTextInputProcessorEx))
    {
        *ppvObject = static_cast<ITfTextInputProcessorEx*>(this);
    }
    else if (IsEqualIID(riid, IID_ITfThreadMgrEventSink))
    {
        *ppvObject = static_cast<ITfThreadMgrEventSink*>(this);
    }
    else if (IsEqualIID(riid, IID_ITfKeyEventSink))
    {
        *ppvObject = static_cast<ITfKeyEventSink*>(this);
    }
    else if (IsEqualIID(riid, IID_ITfTextEditSink))
    {
        *ppvObject = static_cast<ITfTextEditSink*>(this);
    }
    else if (IsEqualIID(riid, IID_ITfMouseSink))
    {
        *ppvObject = static_cast<ITfMouseSink*>(this);
    }
    else if (IsEqualIID(riid, IID_ITfDisplayAttributeProvider))
    {
        *ppvObject = static_cast<ITfDisplayAttributeProvider*>(this);
    }

    if (*ppvObject)
    {
        AddRef();
        return S_OK;
    }

    return E_NOINTERFACE;
}

STDAPI_(ULONG) CKeyMagicTextService::AddRef()
{
    return InterlockedIncrement(&m_cRef);
}

STDAPI_(ULONG) CKeyMagicTextService::Release()
{
    LONG cRef = InterlockedDecrement(&m_cRef);
    if (cRef == 0)
    {
        delete this;
    }
    return cRef;
}

// ITfTextInputProcessorEx
STDAPI CKeyMagicTextService::Activate(ITfThreadMgr *ptim, TfClientId tid)
{
    // Call ActivateEx with default flags (0)
    return ActivateEx(ptim, tid, 0);
}

STDAPI CKeyMagicTextService::ActivateEx(ITfThreadMgr *ptim, TfClientId tid, DWORD dwFlags)
{
    DEBUG_LOG_FUNC();
    
    // Log the activation flags
    DEBUG_LOG(L"ActivateEx called with dwFlags: 0x" + std::to_wstring(dwFlags));
    
    EnterCriticalSection(&m_cs);
    
    // Log host process path when service is activated
    wchar_t processPath[MAX_PATH];
    if (GetModuleFileNameW(NULL, processPath, MAX_PATH) > 0)
    {
        DEBUG_LOG(L"Service activated in host process: " + std::wstring(processPath));
    }
    else
    {
        DEBUG_LOG(L"Service activated in host process: <unknown>");
    }
    
    // Log the effective process name (what will be used for composition mode decisions)
    std::wstring effectiveProcessName = ProcessDetector::GetEffectiveProcessName();
    DEBUG_LOG(L"Effective process name for composition mode: " + effectiveProcessName);
    
    m_pThreadMgr = ptim;
    m_pThreadMgr->AddRef();
    m_tfClientId = tid;

    // Register thread manager event sink
    ITfSource *pSource;
    if (SUCCEEDED(m_pThreadMgr->QueryInterface(IID_ITfSource, (void**)&pSource)))
    {
        pSource->AdviseSink(IID_ITfThreadMgrEventSink, static_cast<ITfThreadMgrEventSink*>(this), &m_dwThreadMgrEventSinkCookie);
        pSource->Release();
    }

    // Register key event sink and get keystroke manager interface
    if (SUCCEEDED(m_pThreadMgr->QueryInterface(IID_ITfKeystrokeMgr, (void**)&m_pKeystrokeMgr)))
    {
        m_pKeystrokeMgr->AdviseKeyEventSink(m_tfClientId, static_cast<ITfKeyEventSink*>(this), TRUE);
        // Keep the reference for preserved key registration
    }

    // Register display attribute GUID and create display attribute info
    RegisterDisplayAttributeGuid();
    CreateDisplayAttributeInfo();
    
    // Load initial keyboard and settings
    ReloadRegistrySettings();
    
    // Register preserved keys for keyboard switching
    RegisterPreservedKeys();
    
    LeaveCriticalSection(&m_cs);
    return S_OK;
}

STDAPI CKeyMagicTextService::Deactivate()
{
    EnterCriticalSection(&m_cs);

    SwitcherClose(false);
    
    // Unregister preserved keys
    UnregisterPreservedKeys();

    // Unregister key event sink
    if (m_pKeystrokeMgr)
    {
        m_pKeystrokeMgr->UnadviseKeyEventSink(m_tfClientId);
        m_pKeystrokeMgr->Release();
        m_pKeystrokeMgr = nullptr;
    }

    // Unregister thread manager event sink
    ITfSource *pSource;
    if (m_pThreadMgr && SUCCEEDED(m_pThreadMgr->QueryInterface(IID_ITfSource, (void**)&pSource)))
    {
        pSource->UnadviseSink(m_dwThreadMgrEventSinkCookie);
        pSource->Release();
    }

    // Clean up sinks
    UninitTextEditSink();
    UninitMouseSink();

    // Unregister display attribute provider

    // Release thread manager
    if (m_pThreadMgr)
    {
        m_pThreadMgr->Release();
        m_pThreadMgr = nullptr;
    }

    m_tfClientId = TF_CLIENTID_NULL;

    LeaveCriticalSection(&m_cs);
    return S_OK;
}

// ITfThreadMgrEventSink
STDAPI CKeyMagicTextService::OnInitDocumentMgr(ITfDocumentMgr *pdim)
{
    return S_OK;
}

STDAPI CKeyMagicTextService::OnUninitDocumentMgr(ITfDocumentMgr *pdim)
{
    return S_OK;
}

STDAPI CKeyMagicTextService::OnSetFocus(ITfDocumentMgr *pdimFocus, ITfDocumentMgr *pdimPrevFocus)
{
    DEBUG_LOG_FUNC();
    EnterCriticalSection(&m_cs);

    // Clean up previous sinks
    UninitTextEditSink();
    UninitMouseSink();

    // Release previous context
    if (m_pTextEditContext)
    {
        m_pTextEditContext->Release();
        m_pTextEditContext = nullptr;
    }

    // Update focus
    m_pDocMgrFocus = pdimFocus;

    // Get new context and set up sinks
    if (m_pDocMgrFocus)
    {
        DEBUG_LOG(L"Focus changed");
        // Notify tray manager that we have focus
        NotifyTrayManagerFocusChange(TRUE);

        ITfContext *pContext;
        if (SUCCEEDED(m_pDocMgrFocus->GetTop(&pContext)) && pContext)
        {
            m_pTextEditContext = pContext; // Takes ownership
            
            InitTextEditSink();
            InitMouseSink();
            
            // Some web editors (Quill, Draft.js) make Chromium switch TSF documents right after
            // our first SendInput in an empty field. The text we sent may not be in the document
            // yet, so a sync now would cut the engine's text short (u200c u1031 read back as just
            // u200c). Within the same window OnEndEdit ignores selection changes for, keep it.
            DWORD sinceSendInput = GetTickCount() - m_lastSendInputTime;
            if (m_pEngine && pContext && m_lastSendInputTime > 0 && sinceSendInput < 100)
            {
                DEBUG_LOG(L"Focus changed within " + std::to_wstring(sinceSendInput) +
                          L"ms of SendInput - keeping engine state");
            }
            // Sync engine with document content instead of resetting
            else if (m_pEngine && pContext)
            {
                DEBUG_LOG(L"Syncing engine with document on focus change");
                // Another field: what KeyMagic knew about the last one doesn't apply
                m_clusterBackspace = false;
                m_textBeforeCaretKnown = false;
                m_deletionCheck.active = false;
                
                // Create edit session to read document and sync engine
                if (m_useCompositionEditSession)
                {
                    CCompositionEditSession *pEditSession = new CCompositionEditSession(this, pContext,
                                                                                      m_pCompositionMgr,
                                                                                      CCompositionEditSession::EditAction::SyncEngine,
                                                                                      m_pEngine);
                    if (pEditSession)
                    {
                        HRESULT hr;
                        pContext->RequestEditSession(m_tfClientId, pEditSession, TF_ES_SYNC | TF_ES_READ, &hr);
                        pEditSession->Release();
                        
                        if (SUCCEEDED(hr))
                        {
                            DEBUG_LOG(L"Successfully synced engine with document");
                        }
                        else
                        {
                            DEBUG_LOG(L"Failed to sync engine with document, falling back to reset");
                            ResetEngine();
                        }
                    }
                    else
                    {
                        DEBUG_LOG(L"Failed to create edit session, falling back to reset");
                        ResetEngine();
                    }
                }
                else
                {
                    CDirectEditSession *pEditSession = new CDirectEditSession(this, pContext, 
                                                                              CDirectEditSession::EditAction::SyncEngine,
                                                                              m_pEngine);
                    if (pEditSession)
                    {
                        HRESULT hr;
                        pContext->RequestEditSession(m_tfClientId, pEditSession, TF_ES_SYNC | TF_ES_READ, &hr);
                        pEditSession->Release();
                        
                        if (SUCCEEDED(hr))
                        {
                            DEBUG_LOG(L"Successfully synced engine with document");
                        }
                        else
                        {
                            DEBUG_LOG(L"Failed to sync engine with document, falling back to reset");
                            ResetEngine();
                        }
                    }
                    else
                    {
                        DEBUG_LOG(L"Failed to create edit session, falling back to reset");
                        ResetEngine();
                    }
                }
            }
            else
            {
                // No context or engine, just reset
                ResetEngine();
            }
        }
        else
        {
            // No valid context, reset engine
            ResetEngine();
        }
        
        // Start event monitoring when gaining focus
        StartEventMonitoring();
        
        // Also reload registry settings immediately
        ReloadRegistrySettings();
    }
    else
    {
        DEBUG_LOG(L"Focus lost");
        
        // Keep engine state when losing focus - do not reset
        // This preserves the composing text and engine state when switching windows

        // Notify tray manager that we lost focus
        NotifyTrayManagerFocusChange(FALSE);
    }

    LeaveCriticalSection(&m_cs);
    return S_OK;
}

STDAPI CKeyMagicTextService::OnPushContext(ITfContext *pic)
{
    return S_OK;
}

STDAPI CKeyMagicTextService::OnPopContext(ITfContext *pic)
{
    return S_OK;
}

// ITfKeyEventSink
STDAPI CKeyMagicTextService::OnSetFocus(BOOL fForeground)
{
    DEBUG_LOG_FUNC();
    
    m_bIsActiveInputProcessor = fForeground ? true : false;

    if (!fForeground)
    {
        EnterCriticalSection(&m_cs);
        SwitcherClose(false);
        LeaveCriticalSection(&m_cs);
    }
    
    if (fForeground)
    {
        DEBUG_LOG(L"Text service became active input processor");
        // Notify tray manager that we gained focus
        NotifyTrayManagerFocusChange(TRUE);
    }
    else
    {
        DEBUG_LOG(L"Text service no longer active input processor");
        // We keep the monitoring thread running but it won't actively wait when document focus is lost
        // Notify tray manager that we lost focus
        NotifyTrayManagerFocusChange(FALSE);
    }
    
    return S_OK;
}

STDAPI CKeyMagicTextService::OnTestKeyDown(ITfContext *pic, WPARAM wParam, LPARAM lParam, BOOL *pfEaten)
{
    DEBUG_LOG_FUNC();

    if (pfEaten == nullptr)
        return E_INVALIDARG;

    *pfEaten = FALSE;

    // Skip if vk is VK_PACKET
    if (wParam == VK_PACKET)
    {
        DEBUG_LOG(L"VK_PACKET - skipping");
        return S_OK;
    }

    // Leave the configurator's own keys alone (see m_isConfiguratorProcess)
    if (m_isConfiguratorProcess)
    {
        return S_OK;
    }

    // While the keyboard list is open, Esc closes it and any other key picks
    // the highlighted keyboard before being typed.
    if (SwitcherOnKeyDown(wParam))
    {
        *pfEaten = TRUE;
        return S_OK;
    }

    char character = MapVirtualKeyToChar(wParam, lParam);
    DEBUG_LOG_KEY(L"OnTestKeyDown", wParam, lParam, character);

    // Check if this is our own SendInput by examining the extra info
    // Skip this check on Windows 10 due to unreliable GetMessageExtraInfo behavior
    if (wParam == VK_BACK && !m_isWindows10)
    {
        ULONG_PTR extraInfo = GetMessageExtraInfo();
        if (extraInfo == KEYMAGIC_EXTRAINFO_SIGNATURE)
        {
            DEBUG_LOG(L"Skipping VK_BACK event from our SendInput");
            return S_OK;
        }
    }
    else
    {
        DEBUG_LOG(L"Windows 10 detected - skipping signature check");
    }
    
    // Also check time-based filtering for VK_BACK as GetMessageExtraInfo is not reliable
    // Skip VK_BACK if we recently sent input (within 50ms)
    if (wParam == VK_BACK)
    {
        DWORD currentTime = GetTickCount();
        DWORD timeSinceLastInput = currentTime - m_lastSendInputTime;
        const DWORD IGNORE_KEY_TIMEOUT = 20; // milliseconds
        
        if (m_lastSendInputTime > 0 && timeSinceLastInput < IGNORE_KEY_TIMEOUT)
        {
            DEBUG_LOG(L"VK_BACK event within " + std::to_wstring(timeSinceLastInput) + L"ms of SendInput - ignoring");
            return S_OK;
        }
    }

    // Use engine test mode to determine if we should consume this key
    if (m_pEngine)
    {
        // Prepare key input using the utility
        KeyProcessingUtils::KeyInputData keyInput = KeyProcessingUtils::PrepareKeyInput(wParam, lParam);
        
        // Skip modifier and function keys
        if (keyInput.shouldSkip)
        {
            DEBUG_LOG(L"Modifier or function key - skipping");
            *pfEaten = FALSE;
            return S_OK;
        }
        
        // Test key processing without modifying engine state
        ProcessKeyOutput testOutput = {0};
        KeyMagicResult result = keymagic_engine_process_key_test_win(
            m_pEngine,
            static_cast<int>(wParam),
            keyInput.character,
            keyInput.shift,
            keyInput.ctrl,
            keyInput.alt,
            keyInput.capsLock,
            &testOutput
        );
        
        if (result == KeyMagicResult_Success)
        {
            // Use engine's decision on whether to consume the key
            *pfEaten = testOutput.is_processed ? TRUE : FALSE;

            // Direct mode: if a rule only inserts the key's own character (e.g. MyanSan's
            // <VK_SPACE> => " "), let the app receive the real key instead of a synthetic
            // one. Some apps (Subtitle Edit 5 / AvaloniaEdit) drop a synthetic space, and app
            // shortcuts on that key keep working. OnKeyDown isn't called for a key we don't
            // eat, so apply the key to the engine here.
            if (!m_useCompositionEditSession && testOutput.is_processed &&
                testOutput.action_type == 1 && testOutput.delete_count == 0 &&
                testOutput.text && keyInput.character != 0 &&
                testOutput.text[0] == keyInput.character && testOutput.text[1] == '\0')
            {
                DEBUG_LOG(L"Output equals the key's own character - passing the real key through");
                ProcessKeyOutput output = {0};
                if (keymagic_engine_process_key_win(m_pEngine, static_cast<int>(wParam),
                        keyInput.character, keyInput.shift, keyInput.ctrl, keyInput.alt,
                        keyInput.capsLock, &output) == KeyMagicResult_Success)
                {
                    if (output.text) keymagic_free_string(output.text);
                    if (output.composing_text) keymagic_free_string(output.composing_text);
                }
                if (wParam == VK_SPACE)
                {
                    keymagic_engine_reset(m_pEngine);  // same as a committed space in direct mode
                }
                *pfEaten = FALSE;
            }

            // Direct mode: a key the engine doesn't handle goes to the app and OnKeyDown is
            // never called, so the engine never sees it. For keys that end a word (Space,
            // Enter, Tab, Esc) or edit/move by shortcut (Ctrl+A, Ctrl+V...), the engine's text
            // no longer matches the document: reset it, or the next rule would act on stale
            // text (e.g. ZawCode's "ZWNJ ေ ZWNJ ေ => ဗ" deleting the typed space).
            else if (!m_useCompositionEditSession && !testOutput.is_processed &&
                     (wParam == VK_SPACE || wParam == VK_RETURN || wParam == VK_TAB ||
                      wParam == VK_ESCAPE || (keyInput.ctrl && !keyInput.alt)))
            {
                DEBUG_LOG(L"Unhandled word-ending or shortcut key in direct mode - resetting engine");
                keymagic_engine_reset(m_pEngine);
            }

            // Composition mode: a key the engine doesn't handle (Space, Enter, Tab...) must
            // still commit the open composition. OnKeyDown only runs for keys we claim here,
            // so claim it; the edit session commits and then lets the app have the key unless
            // it was a space already in the committed text.
            if (m_useCompositionEditSession && !*pfEaten && m_pCompositionMgr &&
                m_pCompositionMgr->IsComposing())
            {
                DEBUG_LOG(L"Unhandled key while composing - claiming it to commit the composition");
                *pfEaten = TRUE;
            }

            // Clean up
            if (testOutput.text) keymagic_free_string(testOutput.text);
            if (testOutput.composing_text) keymagic_free_string(testOutput.composing_text);
        }
        else
        {
            // Fallback: don't consume keys if engine test fails
            *pfEaten = FALSE;
        }
    }
    else
    {
        // No engine loaded - eat all printable characters
        char character = MapVirtualKeyToChar(wParam, lParam);
        *pfEaten = IsPrintableAscii(character) ? TRUE : FALSE;
        if (*pfEaten)
        {
            DEBUG_LOG(L"No keyboard loaded - eating printable character");
        }
    }

    DEBUG_LOG(L"OnTestKeyDown result: " + std::to_wstring(*pfEaten));

    return S_OK;
}

STDAPI CKeyMagicTextService::OnKeyDown(ITfContext *pic, WPARAM wParam, LPARAM lParam, BOOL *pfEaten)
{
    DEBUG_LOG_FUNC();
    
    if (pfEaten == nullptr)
        return E_INVALIDARG;

    *pfEaten = FALSE;

    // Some apps send keys here without OnTestKeyDown first, so the keyboard
    // list is handled in both. The Esc that closed it isn't typed.
    if (m_switcherAteEscape && wParam == VK_ESCAPE)
    {
        m_switcherAteEscape = false;
        *pfEaten = TRUE;
        return S_OK;
    }
    if (SwitcherOnKeyDown(wParam))
    {
        m_switcherAteEscape = false;
        *pfEaten = TRUE;
        return S_OK;
    }

    // Skip if vk is VK_PACKET
    if (wParam == VK_PACKET)
    {
        DEBUG_LOG(L"VK_PACKET - skipping");
        return S_OK;
    }

    // Leave the configurator's own keys alone (see m_isConfiguratorProcess)
    if (m_isConfiguratorProcess)
    {
        return S_OK;
    }
    
    // Mark that we're processing a key to help OnEndEdit
    m_isProcessingKey = true;

    // Check if this is our own SendInput by examining the extra info
    ULONG_PTR extraInfo = GetMessageExtraInfo();
    
    // Special handling for VK_SPACE sent for termination (used to terminate composition when disabling TSF)
    if (wParam == VK_SPACE && m_lastTerminationSpaceTime > 0)
    {
        DWORD currentTime = GetTickCount();
        DWORD timeSinceTerminationSpace = currentTime - m_lastTerminationSpaceTime;
        const DWORD TERMINATION_SPACE_TIMEOUT = 50; // milliseconds
        
        if (timeSinceTerminationSpace < TERMINATION_SPACE_TIMEOUT)
        {
            DEBUG_LOG(L"VK_SPACE within " + std::to_wstring(timeSinceTerminationSpace) + L"ms of termination space - terminating composition");
            
            // Clear the timestamp
            m_lastTerminationSpaceTime = 0;
            
            // Handle composition termination if using composition edit session
            if (m_useCompositionEditSession && m_pEngine)
            {
                // Create edit session to terminate composition
                CCompositionEditSession *pEditSession = new CCompositionEditSession(this, pic, 
                                                                                  m_pCompositionMgr,
                                                                                  CCompositionEditSession::EditAction::TerminateComposition,
                                                                                  m_pEngine);
                if (pEditSession)
                {
                    HRESULT hr;
                    pic->RequestEditSession(m_tfClientId, pEditSession, TF_ES_SYNC | TF_ES_READWRITE, &hr);
                    pEditSession->Release();
                }
            }
            else if (m_pEngine)
            {
                // If not using composition edit session, just reset engine
                keymagic_engine_reset(m_pEngine);
            }
            
            *pfEaten = TRUE;
            return S_OK;
        }
    }
    
    // Skip other keys with our signature
    // Skip this check on Windows 10 due to unreliable GetMessageExtraInfo behavior
    if (wParam == VK_BACK && !m_isWindows10)
    {
        if (extraInfo == KEYMAGIC_EXTRAINFO_SIGNATURE)
        {
            DEBUG_LOG(L"Skipping VK_BACK event from our SendInput");
            return S_OK;
        }
    }
    
    // Also check time-based filtering for VK_BACK as GetMessageExtraInfo is not reliable
    // Skip VK_BACK if we recently sent input (within 50ms)
    if (wParam == VK_BACK)
    {
        DWORD currentTime = GetTickCount();
        DWORD timeSinceLastInput = currentTime - m_lastSendInputTime;
        const DWORD IGNORE_KEY_TIMEOUT = 20; // milliseconds
        
        if (m_lastSendInputTime > 0 && timeSinceLastInput < IGNORE_KEY_TIMEOUT)
        {
            DEBUG_LOG(L"VK_BACK event within " + std::to_wstring(timeSinceLastInput) + L"ms of SendInput - ignoring");
            return S_OK;
        }
    }
    
    char character = MapVirtualKeyToChar(wParam, lParam);
    DEBUG_LOG_KEY(L"OnKeyDown", wParam, lParam, character);

    // Create edit session for key processing
    if (m_useCompositionEditSession)
    {
        // Use composition-based edit session
        CCompositionEditSession *pEditSession = new CCompositionEditSession(this, pic, 
                                                                          m_pCompositionMgr,
                                                                          CCompositionEditSession::EditAction::ProcessKey,
                                                                          m_pEngine);
        if (pEditSession)
        {
            pEditSession->SetKeyData(wParam, lParam, pfEaten);
            HRESULT hr;
            pic->RequestEditSession(m_tfClientId, pEditSession, TF_ES_SYNC | TF_ES_READWRITE, &hr);
            pEditSession->Release();
        }
    }
    else
    {
        // Use direct key event edit session
        CDirectEditSession *pEditSession = new CDirectEditSession(this, pic, 
                                                                  CDirectEditSession::EditAction::ProcessKey,
                                                                  m_pEngine);
        if (pEditSession)
        {
            pEditSession->SetKeyData(wParam, lParam, pfEaten);
            HRESULT hr = E_FAIL;
            HRESULT hrRequest = pic->RequestEditSession(m_tfClientId, pEditSession, TF_ES_SYNC | TF_ES_READWRITE, &hr);
            pEditSession->Release();

            // Refused (no editable field, e.g. a selected spreadsheet cell): the key goes to the
            // app as it is. Remember it, in case the app opens a text field and types it there.
            if ((FAILED(hrRequest) || FAILED(hr)) && !*pfEaten && m_pEngine)
            {
                KeyProcessingUtils::KeyInputData keyInput = KeyProcessingUtils::PrepareKeyInput(wParam, lParam);
                if (!keyInput.shouldSkip && !keyInput.ctrl && !keyInput.alt &&
                    KeyProcessingUtils::IsPrintableAscii(keyInput.character))
                {
                    m_pendingReplay.active = true;
                    m_pendingReplay.wParam = wParam;
                    m_pendingReplay.character = keyInput.character;
                    m_pendingReplay.shift = keyInput.shift;
                    m_pendingReplay.ctrl = keyInput.ctrl;
                    m_pendingReplay.alt = keyInput.alt;
                    m_pendingReplay.capsLock = keyInput.capsLock;
                    m_pendingReplay.time = GetTickCount();
                    DEBUG_LOG(L"No editable field (edit session refused) - key passed through, will replay it if a field shows it");
                }
            }
        }
    }

    // Clear the processing flag after key is processed
    m_isProcessingKey = false;

    return S_OK;
}

STDAPI CKeyMagicTextService::OnTestKeyUp(ITfContext *pic, WPARAM wParam, LPARAM lParam, BOOL *pfEaten)
{
    if (pfEaten == nullptr)
        return E_INVALIDARG;

    *pfEaten = FALSE;

    // Releasing the keyboard list's modifiers picks the highlighted keyboard.
    // Handled here, without eating the key, so the app still sees it go up.
    if (!m_switcherIds.empty())
    {
        EnterCriticalSection(&m_cs);
        SwitcherOnKeyUp(wParam);
        LeaveCriticalSection(&m_cs);
    }
    return S_OK;
}

STDAPI CKeyMagicTextService::OnKeyUp(ITfContext *pic, WPARAM wParam, LPARAM lParam, BOOL *pfEaten)
{
    if (pfEaten == nullptr)
        return E_INVALIDARG;

    *pfEaten = FALSE;

    // Some apps send key-ups here without OnTestKeyUp first
    if (!m_switcherIds.empty())
    {
        EnterCriticalSection(&m_cs);
        SwitcherOnKeyUp(wParam);
        LeaveCriticalSection(&m_cs);
    }
    return S_OK;
}

STDAPI CKeyMagicTextService::OnPreservedKey(ITfContext *pic, REFGUID rguid, BOOL *pfEaten)
{
    if (pfEaten == nullptr)
        return E_INVALIDARG;

    *pfEaten = FALSE;
    
    EnterCriticalSection(&m_cs);
    
    // Find which keyboard this preserved key maps to
    for (const auto& preservedKey : m_preservedKeys)
    {
        if (IsEqualGUID(rguid, preservedKey.guid))
        {
            // Where to show the notice or the keyboard list
            m_hasCaret = GetCaretRect(pic, &m_caretRect);

            // Next/previous keyboard hotkeys: with modifiers held they open
            // the keyboard list; otherwise they switch straight away.
            std::wstring keyboardId = preservedKey.keyboardId;
            if (keyboardId == NEXT_KEYBOARD_ID || keyboardId == PREVIOUS_KEYBOARD_ID)
            {
                int step = keyboardId == NEXT_KEYBOARD_ID ? 1 : -1;
                UINT modifiers = preservedKey.tfKey.uModifiers & (TF_MOD_ALT | TF_MOD_CONTROL | TF_MOD_SHIFT);
                if (modifiers != 0)
                {
                    SwitcherStep(step, modifiers);
                    *pfEaten = TRUE;
                    break;
                }
                keyboardId = KeyboardInOrder(step);
            }
            if (keyboardId.empty())
                break;

            DEBUG_LOG(L"Preserved key triggered for keyboard: " + keyboardId);
            SwitchToKeyboard(keyboardId);
            *pfEaten = TRUE;
            break;
        }
    }
    
    LeaveCriticalSection(&m_cs);
    return S_OK;
}

// ITfTextEditSink
STDAPI CKeyMagicTextService::OnEndEdit(ITfContext *pic, TfEditCookie ecReadOnly, ITfEditRecord *pEditRecord)
{
    // Check if selection changed (caret moved)
    BOOL fSelectionChanged;
    if (SUCCEEDED(pEditRecord->GetSelectionStatus(&fSelectionChanged)) && fSelectionChanged)
    {
        // Skip if we're actively processing a key
        if (m_isProcessingKey)
        {
            DEBUG_LOG(L"Selection changed during key processing - ignoring");
            return S_OK;
        }
        
        // Skip if we recently sent input (within 100ms)
        DWORD currentTime = GetTickCount();
        DWORD timeSinceLastInput = currentTime - m_lastSendInputTime;
        const DWORD IGNORE_SELECTION_TIMEOUT = 100; // milliseconds
        
        // Note: In practice, most OnEndEdit events from SendInput occur within 20ms,
        // but we use 100ms to provide a safety margin for slower systems or when
        // sending multiple characters that might take longer to process.
        if (m_lastSendInputTime > 0 && timeSinceLastInput < IGNORE_SELECTION_TIMEOUT)
        {
            DEBUG_LOG(L"Selection changed within " + std::to_wstring(timeSinceLastInput) + L"ms of SendInput - ignoring");
            return S_OK;
        }
        
        // If we get here, it's a genuine user-initiated selection change
        DEBUG_LOG(L"Selection changed by user - syncing engine with document");
        m_textBeforeCaretKnown = false;
        m_deletionCheck.active = false;
        
        // Sync engine with document at new cursor position
        if (pic && m_pEngine)
        {
            // Create edit session to sync engine
            // Note: We cannot use the existing edit cookie from OnEndEdit, we need a new session
            if (m_useCompositionEditSession)
            {
                CCompositionEditSession *pEditSession = new CCompositionEditSession(this, pic,
                                                                                  m_pCompositionMgr,
                                                                                  CCompositionEditSession::EditAction::SyncEngine,
                                                                                  m_pEngine);
                if (pEditSession)
                {
                    HRESULT hr;
                    pic->RequestEditSession(m_tfClientId, pEditSession, TF_ES_SYNC | TF_ES_READ, &hr);
                    pEditSession->Release();
                }
            }
            else
            {
                CDirectEditSession *pEditSession = new CDirectEditSession(this, pic, 
                                                                          CDirectEditSession::EditAction::SyncEngine,
                                                                          m_pEngine);
                if (pEditSession)
                {
                    HRESULT hr;
                    pic->RequestEditSession(m_tfClientId, pEditSession, TF_ES_SYNC | TF_ES_READ, &hr);
                    pEditSession->Release();
                }
            }
        }
        else
        {
            // No context available, fall back to reset
            ResetEngine();
        }
    }

    return S_OK;
}

// ITfMouseSink
STDAPI CKeyMagicTextService::OnMouseEvent(ULONG uEdge, ULONG uQuadrant, DWORD dwBtnStatus, BOOL *pfEaten)
{
    if (pfEaten == nullptr)
        return E_INVALIDARG;

    *pfEaten = FALSE;

    // Sync engine on mouse click instead of resetting
    if (dwBtnStatus & MK_LBUTTON)
    {
        DEBUG_LOG(L"Mouse click detected - syncing engine with document");
        m_pendingReplay.active = false;  // a click isn't the field opened by that key
        m_textBeforeCaretKnown = false;  // the caret may have moved
        m_deletionCheck.active = false;
        
        if (m_pTextEditContext && m_pEngine)
        {
            // Create edit session to sync engine
            if (m_useCompositionEditSession)
            {
                CCompositionEditSession *pEditSession = new CCompositionEditSession(this, m_pTextEditContext,
                                                                                  m_pCompositionMgr,
                                                                                  CCompositionEditSession::EditAction::SyncEngine,
                                                                                  m_pEngine);
                if (pEditSession)
                {
                    HRESULT hr;
                    m_pTextEditContext->RequestEditSession(m_tfClientId, pEditSession, TF_ES_SYNC | TF_ES_READ, &hr);
                    pEditSession->Release();
                    
                    if (FAILED(hr))
                    {
                        DEBUG_LOG(L"Failed to sync on mouse click, falling back to reset");
                        ResetEngine();
                    }
                }
                else
                {
                    ResetEngine();
                }
            }
            else
            {
                CDirectEditSession *pEditSession = new CDirectEditSession(this, m_pTextEditContext, 
                                                                          CDirectEditSession::EditAction::SyncEngine,
                                                                          m_pEngine);
                if (pEditSession)
                {
                    HRESULT hr;
                    m_pTextEditContext->RequestEditSession(m_tfClientId, pEditSession, TF_ES_SYNC | TF_ES_READ, &hr);
                    pEditSession->Release();
                    
                    if (FAILED(hr))
                    {
                        DEBUG_LOG(L"Failed to sync on mouse click, falling back to reset");
                        ResetEngine();
                    }
                }
                else
                {
                    ResetEngine();
                }
            }
        }
        else
        {
            ResetEngine();
        }
    }

    return S_OK;
}

// Preserved key methods
HRESULT CKeyMagicTextService::RegisterPreservedKeys()
{
    if (!m_pKeystrokeMgr)
        return E_FAIL;
        
    // Clear any existing preserved keys
    UnregisterPreservedKeys();
    
    // Get all installed keyboards using shared utility
    std::vector<KeyboardInfo> keyboards = RegistryUtils::GetInstalledKeyboards();
    
    if (keyboards.empty())
    {
        DEBUG_LOG(L"No keyboards configured");
        return S_OK; // Not an error if no keyboards configured
    }
    
    // Process each keyboard
    for (const auto& keyboard : keyboards)
    {
        // Skip disabled keyboards — they should not be activatable via hotkey
        if (!keyboard.enabled)
        {
            DEBUG_LOG(L"Skipping hotkey registration for disabled keyboard: " + keyboard.id);
            continue;
        }

        // Determine hotkey to use
        std::wstring hotkeyToUse;
        bool hotkeyFromKM2 = false;

        // A Hotkey value in the registry is the user's choice; empty means
        // they turned it off. No value means use the KM2 file's hotkey.
        if (keyboard.hasHotkey)
        {
            hotkeyToUse = keyboard.hotkey;
            DEBUG_LOG(L"Using hotkey from registry for keyboard " + keyboard.id + L": " + hotkeyToUse);
        }
        else if (!keyboard.path.empty())
        {
            // No hotkey in registry - try to get from KM2 file
            hotkeyToUse = KeyMagicUtils::LoadHotkeyFromKm2(keyboard.path);
            if (!hotkeyToUse.empty())
            {
                hotkeyFromKM2 = true;
                DEBUG_LOG(L"Got hotkey from KM2 file for keyboard " + keyboard.id + L": " + hotkeyToUse);
            }
        }
        
        // Register the preserved key if we have a valid hotkey
        if (!hotkeyToUse.empty())
        {
            TF_PRESERVEDKEY tfKey;
            if (SUCCEEDED(ParseHotkeyString(hotkeyToUse, tfKey)))
            {
                // Generate unique GUID for this keyboard
                GUID guid = GenerateGuidForKeyboard(keyboard.id);
                
                // Register the preserved key
                HRESULT hr = m_pKeystrokeMgr->PreserveKey(m_tfClientId, guid, &tfKey, nullptr, 0);
                if (SUCCEEDED(hr))
                {
                    // Store the mapping
                    PreservedKeyInfo info;
                    info.keyboardId = keyboard.id;
                    info.tfKey = tfKey;
                    info.guid = guid;
                    m_preservedKeys.push_back(info);
                    
                    DEBUG_LOG(L"Registered preserved key for keyboard: " + keyboard.id + 
                             L" with hotkey: " + hotkeyToUse + (hotkeyFromKM2 ? L" [from KM2]" : L""));
                }
                else
                {
                    DEBUG_LOG(L"Failed to register preserved key for keyboard: " + keyboard.id);
                }
            }
        }
        else
        {
            DEBUG_LOG(L"No hotkey registered for keyboard: " + keyboard.id + L" (disabled or not configured)");
        }
    }

    // Next/previous keyboard hotkeys, off unless set. A keyboard's own hotkey
    // wins if both use the same keys.
    const struct { const wchar_t* setting; const wchar_t* id; } cycleHotkeys[] = {
        { L"NextKeyboardHotkey", NEXT_KEYBOARD_ID },
        { L"PreviousKeyboardHotkey", PREVIOUS_KEYBOARD_ID },
    };
    for (const auto& cycle : cycleHotkeys)
    {
        std::wstring hotkey;
        if (!RegistryUtils::ReadKeyMagicSetting(cycle.setting, hotkey) || hotkey.empty())
            continue;

        TF_PRESERVEDKEY tfKey;
        if (FAILED(ParseHotkeyString(hotkey, tfKey)))
        {
            DEBUG_LOG(std::wstring(L"Couldn't parse ") + cycle.setting + L": " + hotkey);
            continue;
        }
        bool taken = std::any_of(m_preservedKeys.begin(), m_preservedKeys.end(),
            [&](const PreservedKeyInfo& existing) {
                return existing.tfKey.uVKey == tfKey.uVKey && existing.tfKey.uModifiers == tfKey.uModifiers;
            });
        if (taken)
            continue;

        GUID guid = GenerateGuidForKeyboard(cycle.id);
        if (SUCCEEDED(m_pKeystrokeMgr->PreserveKey(m_tfClientId, guid, &tfKey, nullptr, 0)))
        {
            PreservedKeyInfo info;
            info.keyboardId = cycle.id;
            info.tfKey = tfKey;
            info.guid = guid;
            m_preservedKeys.push_back(info);
            DEBUG_LOG(std::wstring(L"Registered ") + cycle.setting + L": " + hotkey);
        }
    }
    return S_OK;
}

// The enabled keyboard `step` places from the current one, in name order like
// the keyboard list in the KeyMagic app, wrapping around at either end.
namespace
{
    // Read-only edit session that asks the app for the screen rectangle of
    // the current selection (the text cursor).
    class CCaretEditSession : public ITfEditSession
    {
    public:
        CCaretEditSession(ITfContext* pContext) : m_cRef(1), m_pContext(pContext), m_found(false), m_rect{} {}
        STDMETHODIMP QueryInterface(REFIID riid, void** ppv)
        {
            if (riid == IID_IUnknown || riid == IID_ITfEditSession) { *ppv = this; AddRef(); return S_OK; }
            *ppv = nullptr;
            return E_NOINTERFACE;
        }
        STDMETHODIMP_(ULONG) AddRef() { return InterlockedIncrement(&m_cRef); }
        STDMETHODIMP_(ULONG) Release()
        {
            LONG c = InterlockedDecrement(&m_cRef);
            if (c == 0) delete this;
            return c;
        }
        STDMETHODIMP DoEditSession(TfEditCookie ec)
        {
            TF_SELECTION selection = {};
            ULONG fetched = 0;
            if (FAILED(m_pContext->GetSelection(ec, TF_DEFAULT_SELECTION, 1, &selection, &fetched)) || fetched == 0)
                return S_OK;
            ITfContextView* pView = nullptr;
            if (SUCCEEDED(m_pContext->GetActiveView(&pView)) && pView)
            {
                BOOL clipped = FALSE;
                if (SUCCEEDED(pView->GetTextExt(ec, selection.range, &m_rect, &clipped)))
                    m_found = true;
                pView->Release();
            }
            selection.range->Release();
            return S_OK;
        }
        bool m_found;
        RECT m_rect;
    private:
        LONG m_cRef;
        ITfContext* m_pContext;
    };

    // A cursor rectangle worth placing things by: some height, on a monitor,
    // and not the screen's top-left corner (what some apps report when they
    // don't know).
    bool UsableCaret(const RECT& rc)
    {
        if (rc.bottom - rc.top <= 0 || (rc.left == 0 && rc.top == 0))
            return false;
        return MonitorFromRect(&rc, MONITOR_DEFAULTTONULL) != nullptr;
    }
}

// The text cursor's screen rectangle: from TSF if the app supports it, else
// the classic caret of the focused window.
bool CKeyMagicTextService::GetCaretRect(ITfContext* pic, RECT* rect)
{
    if (pic)
    {
        CCaretEditSession* pSession = new CCaretEditSession(pic);
        HRESULT hrSession = E_FAIL;
        if (SUCCEEDED(pic->RequestEditSession(m_tfClientId, pSession, TF_ES_SYNC | TF_ES_READ, &hrSession)) &&
            SUCCEEDED(hrSession) && pSession->m_found && UsableCaret(pSession->m_rect))
        {
            *rect = pSession->m_rect;
            // Selection rectangles can be zero-width; give the caret a width
            if (rect->right <= rect->left) rect->right = rect->left + 1;
            pSession->Release();
            return true;
        }
        pSession->Release();
    }

    GUITHREADINFO info = {};
    info.cbSize = sizeof(info);
    if (GetGUIThreadInfo(0, &info) && info.hwndCaret)
    {
        RECT rc = info.rcCaret;
        MapWindowPoints(info.hwndCaret, nullptr, reinterpret_cast<POINT*>(&rc), 2);
        if (UsableCaret(rc))
        {
            *rect = rc;
            return true;
        }
    }
    return false;
}

// Load a keyboard, show its name, and tell the tray manager, which updates
// the registry (the text service may run in containerized hosts and doesn't
// write it).
// The "Show the keyboard when switching" setting (on unless turned off)
static bool SwitchNoticeEnabled()
{
    DWORD show = 1;
    RegistryUtils::ReadKeyMagicSetting(L"ShowSwitchNotice", show);
    return show != 0;
}

void CKeyMagicTextService::SwitchToKeyboard(const std::wstring& keyboardId)
{
    LoadKeyboardByID(keyboardId);
    if (!SwitchNoticeEnabled())
    {
        NotifyTrayManagerKeyboardChange();
        return;
    }

    std::wstring displayName = keyboardId;
    std::vector<BYTE> icon;
    KeyboardInfo kbInfo;
    if (RegistryUtils::GetKeyboardInfoById(keyboardId, kbInfo))
    {
        if (!kbInfo.name.empty())
            displayName = kbInfo.name;
        icon = KeyMagicUtils::LoadIconDataFromKm2(kbInfo.path);
    }
    KeyMagicHUD::GetInstance().ShowKeyboard(displayName, icon, m_hasCaret ? &m_caretRect : nullptr);

    NotifyTrayManagerKeyboardChange();
}

// Enabled keyboards in name order, like the keyboard list in the KeyMagic app.
std::vector<KeyboardInfo> CKeyMagicTextService::KeyboardsInOrder()
{
    std::vector<KeyboardInfo> keyboards = RegistryUtils::GetInstalledKeyboards();
    keyboards.erase(std::remove_if(keyboards.begin(), keyboards.end(),
        [](const KeyboardInfo& k) { return !k.enabled; }), keyboards.end());
    std::sort(keyboards.begin(), keyboards.end(), [](const KeyboardInfo& a, const KeyboardInfo& b) {
        const std::wstring& an = a.name.empty() ? a.id : a.name;
        const std::wstring& bn = b.name.empty() ? b.id : b.name;
        int order = CompareStringEx(LOCALE_NAME_USER_DEFAULT, LINGUISTIC_IGNORECASE,
            an.c_str(), -1, bn.c_str(), -1, nullptr, nullptr, 0);
        return order == CSTR_EQUAL ? a.id < b.id : order == CSTR_LESS_THAN;
    });
    return keyboards;
}

// Open the keyboard list (highlighting the next or previous keyboard), or move
// the highlight if it's open.
void CKeyMagicTextService::SwitcherStep(int step, UINT modifiers)
{
    if (m_switcherIds.empty())
    {
        std::vector<KeyboardInfo> keyboards = KeyboardsInOrder();
        if (keyboards.empty())
            return;
        m_switcherIndex = step > 0 ? -1 : static_cast<int>(keyboards.size());
        for (size_t i = 0; i < keyboards.size(); i++)
        {
            m_switcherIds.push_back(keyboards[i].id);
            m_switcherNames.push_back(keyboards[i].name.empty() ? keyboards[i].id : keyboards[i].name);
            m_switcherIcons.push_back(KeyMagicUtils::LoadIconDataFromKm2(keyboards[i].path));
            if (keyboards[i].id == m_currentKeyboardId)
                m_switcherIndex = static_cast<int>(i);
        }
        m_switcherModifiers = modifiers;
        m_switcherOrigin = m_currentKeyboardId;
    }
    int count = static_cast<int>(m_switcherIds.size());
    m_switcherIndex = ((m_switcherIndex + step) % count + count) % count;
    DEBUG_LOG(L"Keyboard list: highlight " + m_switcherIds[m_switcherIndex]);

    // Switch right away; the list (shown after a short delay while the
    // modifiers are held) only shows where you are.
    LoadKeyboardByID(m_switcherIds[m_switcherIndex]);
    NotifyTrayManagerKeyboardChange();
    KeyMagicHUD::GetInstance().ShowList(m_switcherNames, m_switcherIcons, m_switcherIndex,
                                        m_hasCaret ? &m_caretRect : nullptr);
}

// Close the keyboard list; with pick, switch to the highlighted keyboard.
void CKeyMagicTextService::SwitcherClose(bool pick, bool revert)
{
    if (m_switcherIds.empty())
        return;
    std::wstring target;
    if (pick && m_switcherIndex >= 0 && m_switcherIndex < static_cast<int>(m_switcherIds.size()))
        target = m_switcherIds[m_switcherIndex];
    m_switcherIds.clear();
    m_switcherNames.clear();
    m_switcherIcons.clear();
    // Only expect a notice after the list when notices are on, or the notice
    // window would skip the next unrelated one.
    KeyMagicHUD::GetInstance().HideList(!target.empty() && SwitchNoticeEnabled());
    if (!target.empty())
    {
        // Already switched on the key press; this shows the notice when the
        // list never appeared (the notice window skips it otherwise).
        SwitchToKeyboard(target);
    }
    else if (revert && !m_switcherOrigin.empty() && m_switcherOrigin != m_currentKeyboardId)
    {
        // Esc: back to the keyboard from before the first press
        LoadKeyboardByID(m_switcherOrigin);
        NotifyTrayManagerKeyboardChange();
    }
}

// Releasing any of the hotkey's modifiers picks the highlighted keyboard.
void CKeyMagicTextService::SwitcherOnKeyUp(WPARAM wParam)
{
    if (m_switcherIds.empty())
        return;
    UINT released = 0;
    switch (wParam)
    {
        case VK_CONTROL: case VK_LCONTROL: case VK_RCONTROL: released = TF_MOD_CONTROL; break;
        case VK_SHIFT: case VK_LSHIFT: case VK_RSHIFT: released = TF_MOD_SHIFT; break;
        case VK_MENU: case VK_LMENU: case VK_RMENU: released = TF_MOD_ALT; break;
        default: return;
    }
    UINT held = 0;
    if (GetKeyState(VK_CONTROL) < 0) held |= TF_MOD_CONTROL;
    if (GetKeyState(VK_SHIFT) < 0) held |= TF_MOD_SHIFT;
    if (GetKeyState(VK_MENU) < 0) held |= TF_MOD_ALT;
    held &= ~released;
    if ((held & m_switcherModifiers) != m_switcherModifiers)
    {
        DEBUG_LOG(L"Keyboard list: modifiers released");
        SwitcherClose(true);
    }
}

// The key of the next/previous keyboard hotkey. Some apps also send it to
// OnKeyDown after OnPreservedKey has moved the highlight, so it mustn't
// count as "any other key".
bool CKeyMagicTextService::IsSwitcherKey(WPARAM wParam)
{
    for (const auto& preservedKey : m_preservedKeys)
    {
        if ((preservedKey.keyboardId == NEXT_KEYBOARD_ID || preservedKey.keyboardId == PREVIOUS_KEYBOARD_ID) &&
            preservedKey.tfKey.uVKey == static_cast<UINT>(wParam))
            return true;
    }
    return false;
}

// A key going down while the keyboard list is open: Esc closes it (returns
// true, the key is eaten); any key other than a modifier picks the
// highlighted keyboard and is then typed as usual.
bool CKeyMagicTextService::SwitcherOnKeyDown(WPARAM wParam)
{
    if (m_switcherIds.empty())
        return false;
    bool eaten = false;
    EnterCriticalSection(&m_cs);
    if (wParam == VK_ESCAPE)
    {
        DEBUG_LOG(L"Keyboard list: closed with Esc");
        SwitcherClose(false, true);
        m_switcherAteEscape = true;
        eaten = true;
    }
    else if (wParam != VK_CONTROL && wParam != VK_SHIFT && wParam != VK_MENU &&
             wParam != VK_LCONTROL && wParam != VK_RCONTROL && wParam != VK_LSHIFT &&
             wParam != VK_RSHIFT && wParam != VK_LMENU && wParam != VK_RMENU &&
             !IsSwitcherKey(wParam))
    {
        SwitcherClose(true);
    }
    LeaveCriticalSection(&m_cs);
    return eaten;
}

std::wstring CKeyMagicTextService::KeyboardInOrder(int step)
{
    std::vector<KeyboardInfo> keyboards = KeyboardsInOrder();
    if (keyboards.empty())
        return L"";

    int count = static_cast<int>(keyboards.size());
    int index = -1;
    for (int i = 0; i < count; i++)
    {
        if (keyboards[i].id == m_currentKeyboardId)
        {
            index = i;
            break;
        }
    }
    int target = index < 0 ? (step > 0 ? 0 : count - 1) : ((index + step) % count + count) % count;
    return keyboards[target].id;
}

HRESULT CKeyMagicTextService::UnregisterPreservedKeys()
{
    if (!m_pKeystrokeMgr)
        return E_FAIL;
        
    for (const auto& preservedKey : m_preservedKeys)
    {
        m_pKeystrokeMgr->UnpreserveKey(preservedKey.guid, &preservedKey.tfKey);
    }
    
    m_preservedKeys.clear();
    return S_OK;
}

HRESULT CKeyMagicTextService::UpdatePreservedKeys()
{
    // Re-register all preserved keys (called when registry changes)
    return RegisterPreservedKeys();
}

HRESULT CKeyMagicTextService::ParseHotkeyString(const std::wstring& hotkeyStr, TF_PRESERVEDKEY& tfKey)
{
    // Convert wide string to narrow string for parsing
    std::string narrowStr;
    for (wchar_t wc : hotkeyStr)
    {
        narrowStr += static_cast<char>(wc);
    }
    
    // Use keymagic-core's hotkey parsing
    HotkeyInfo info;
    if (keymagic_parse_hotkey(narrowStr.c_str(), &info) != 1)
    {
        return E_FAIL;
    }
    
    // Convert VirtualKey enum to Windows VK code
    // The info.key_code is a VirtualKey enum value that needs to be converted
    // to the actual Windows Virtual Key code.
    // For now, we'll use a simple mapping for the most common keys
    UINT vkCode = 0;
    switch (info.key_code)
    {
        // Letter keys (VirtualKey enum values 26-51 map to VK codes 0x41-0x5A)
        case 26: vkCode = 0x41; break; // A
        case 27: vkCode = 0x42; break; // B
        case 28: vkCode = 0x43; break; // C
        case 29: vkCode = 0x44; break; // D
        case 30: vkCode = 0x45; break; // E
        case 31: vkCode = 0x46; break; // F
        case 32: vkCode = 0x47; break; // G
        case 33: vkCode = 0x48; break; // H
        case 34: vkCode = 0x49; break; // I
        case 35: vkCode = 0x4A; break; // J
        case 36: vkCode = 0x4B; break; // K
        case 37: vkCode = 0x4C; break; // L
        case 38: vkCode = 0x4D; break; // M
        case 39: vkCode = 0x4E; break; // N
        case 40: vkCode = 0x4F; break; // O
        case 41: vkCode = 0x50; break; // P
        case 42: vkCode = 0x51; break; // Q
        case 43: vkCode = 0x52; break; // R
        case 44: vkCode = 0x53; break; // S
        case 45: vkCode = 0x54; break; // T
        case 46: vkCode = 0x55; break; // U
        case 47: vkCode = 0x56; break; // V
        case 48: vkCode = 0x57; break; // W
        case 49: vkCode = 0x58; break; // X
        case 50: vkCode = 0x59; break; // Y
        case 51: vkCode = 0x5A; break; // Z
        
        // Number keys (VirtualKey enum values 52-61 map to VK codes 0x30-0x39)
        case 52: vkCode = 0x30; break; // 0
        case 53: vkCode = 0x31; break; // 1
        case 54: vkCode = 0x32; break; // 2
        case 55: vkCode = 0x33; break; // 3
        case 56: vkCode = 0x34; break; // 4
        case 57: vkCode = 0x35; break; // 5
        case 58: vkCode = 0x36; break; // 6
        case 59: vkCode = 0x37; break; // 7
        case 60: vkCode = 0x38; break; // 8
        case 61: vkCode = 0x39; break; // 9
        
        // Function keys
        case 71: vkCode = 0x70; break; // F1
        case 72: vkCode = 0x71; break; // F2
        case 73: vkCode = 0x72; break; // F3
        case 74: vkCode = 0x73; break; // F4
        case 75: vkCode = 0x74; break; // F5
        case 76: vkCode = 0x75; break; // F6
        case 77: vkCode = 0x76; break; // F7
        case 78: vkCode = 0x77; break; // F8
        case 79: vkCode = 0x78; break; // F9
        case 80: vkCode = 0x79; break; // F10
        case 81: vkCode = 0x7A; break; // F11
        case 82: vkCode = 0x7B; break; // F12
        
        // Special keys
        case 12: vkCode = 0x20; break; // Space
        case 9: vkCode = 0x09; break;  // Tab
        case 8: vkCode = 0x0D; break;  // Enter/Return
        
        default:
            DEBUG_LOG(L"Unknown virtual key code: " + std::to_wstring(info.key_code));
            return E_FAIL;
    }
    
    tfKey.uVKey = vkCode;
    
    // TSF preserved keys don't support Windows/Meta key
    if (info.meta)
    {
        DEBUG_LOG(L"Skipping hotkey with Windows/Meta key - not supported by TSF preserved keys");
        return E_FAIL;
    }
    
    tfKey.uModifiers = 0;
    if (info.ctrl)
        tfKey.uModifiers |= TF_MOD_CONTROL;
    if (info.alt)
        tfKey.uModifiers |= TF_MOD_ALT;
    if (info.shift)
        tfKey.uModifiers |= TF_MOD_SHIFT;
        
    return S_OK;
}

GUID CKeyMagicTextService::GenerateGuidForKeyboard(const std::wstring& keyboardId)
{
    // Create a deterministic GUID based on keyboard ID
    // This ensures the same keyboard always gets the same GUID
    GUID guid = GUID_KeyMagicPreservedKey; // Start with base GUID
    
    // Simple hash of keyboard ID to modify the GUID
    size_t hash = std::hash<std::wstring>{}(keyboardId);
    guid.Data1 = static_cast<unsigned long>(hash & 0xFFFFFFFF);
    guid.Data2 = static_cast<unsigned short>((hash >> 32) & 0xFFFF);
    guid.Data3 = static_cast<unsigned short>((hash >> 48) & 0xFFFF);
    
    return guid;
}

// Helper methods
// Always open the 64-bit view of the registry, regardless of host process
HKEY CKeyMagicTextService::OpenSettingsKey(REGSAM samDesired)
{
    HKEY hKey;
    const wchar_t* KEYMAGIC_REG_SETTINGS = L"Software\\KeyMagic\\Settings";
    if (RegOpenKeyExW(HKEY_CURRENT_USER, KEYMAGIC_REG_SETTINGS, 0, samDesired, &hKey) == ERROR_SUCCESS)
    {
        return hKey;
    }
    return nullptr;
}


void CKeyMagicTextService::UninitializeEngine()
{
    if (m_pEngine)
    {
        keymagic_engine_free(m_pEngine);
        m_pEngine = nullptr;
    }
}

BOOL CKeyMagicTextService::LoadKeyboard(const std::wstring& km2Path)
{
    if (!m_pEngine)
        return FALSE;

    std::string utf8Path = KeyMagicUtils::ConvertUtf16ToUtf8(km2Path);
    KeyMagicResult result = keymagic_engine_load_keyboard(m_pEngine, utf8Path.c_str());
    
    if (result == KeyMagicResult_Success)
    {
        m_currentKeyboardPath = km2Path;
        DEBUG_LOG(L"Keyboard loaded successfully: " + km2Path);
        return TRUE;
    }

    DEBUG_LOG(L"Failed to load keyboard: " + km2Path);
    return FALSE;
}

BOOL CKeyMagicTextService::LoadKeyboardByID(const std::wstring& keyboardId)
{
    if (keyboardId.empty())
        return FALSE;
    
    // Ensure engine exists (should have been created in constructor)
    if (!m_pEngine)
    {
        m_pEngine = keymagic_engine_new();
        if (!m_pEngine)
        {
            DEBUG_LOG(L"Failed to create KeyMagic engine");
            return FALSE;
        }
    }

    // Get keyboard info using shared utility
    KeyboardInfo kbInfo;
    if (!RegistryUtils::GetKeyboardInfoById(keyboardId, kbInfo))
    {
        DEBUG_LOG(L"Keyboard not found in registry: " + keyboardId);
        return FALSE;
    }
    
    // Check if keyboard has a valid path
    if (kbInfo.path.empty())
    {
        DEBUG_LOG(L"Keyboard has no path configured: " + keyboardId);
        return FALSE;
    }
    
    // Check if keyboard is enabled
    if (!kbInfo.enabled)
    {
        DEBUG_LOG(L"Keyboard is disabled: " + keyboardId);
        return FALSE;
    }
    
    // Load the keyboard
    BOOL result = LoadKeyboard(kbInfo.path.c_str());
    
    if (result)
    {
        // Store keyboard info
        m_currentKeyboardId = keyboardId;
        
        DEBUG_LOG(L"Loaded keyboard: " + kbInfo.name + L" (" + keyboardId + L")");
        
        // Notify tray manager of keyboard change
        NotifyTrayManagerKeyboardChange();
    }
    
    return result;
}

void CKeyMagicTextService::ResetEngine()
{
    DEBUG_LOG_FUNC();
    EnterCriticalSection(&m_cs);
    
    if (m_pEngine)
    {
        keymagic_engine_reset(m_pEngine);
        DEBUG_LOG(L"Engine reset completed");
    }
    
    LeaveCriticalSection(&m_cs);
}


char CKeyMagicTextService::MapVirtualKeyToChar(WPARAM wParam, LPARAM lParam)
{
    BYTE keyState[256];
    GetKeyboardState(keyState);
    
    WCHAR buffer[2] = {0};
    int result = ToUnicode(static_cast<UINT>(wParam), (lParam >> 16) & 0xFF, keyState, buffer, 2, 0);
    
    if (result == 1 && buffer[0] < 128)
    {
        return static_cast<char>(buffer[0]);
    }
    
    return '\0';
}

bool CKeyMagicTextService::IsPrintableAscii(char c)
{
    return c >= 0x20 && c <= 0x7E;
}

HRESULT CKeyMagicTextService::InitTextEditSink()
{
    if (!m_pTextEditContext || m_dwTextEditSinkCookie != TF_INVALID_COOKIE)
        return S_OK;

    ITfSource *pSource;
    if (SUCCEEDED(m_pTextEditContext->QueryInterface(IID_ITfSource, (void**)&pSource)))
    {
        pSource->AdviseSink(IID_ITfTextEditSink, static_cast<ITfTextEditSink*>(this), &m_dwTextEditSinkCookie);
        pSource->Release();
    }

    return S_OK;
}

HRESULT CKeyMagicTextService::UninitTextEditSink()
{
    if (m_pTextEditContext && m_dwTextEditSinkCookie != TF_INVALID_COOKIE)
    {
        ITfSource *pSource;
        if (SUCCEEDED(m_pTextEditContext->QueryInterface(IID_ITfSource, (void**)&pSource)))
        {
            pSource->UnadviseSink(m_dwTextEditSinkCookie);
            pSource->Release();
        }
        m_dwTextEditSinkCookie = TF_INVALID_COOKIE;
    }

    return S_OK;
}

HRESULT CKeyMagicTextService::InitMouseSink()
{
    // Mouse sink initialization is complex and not strictly necessary for basic functionality
    // Skip for now to simplify implementation
    return S_OK;
}

HRESULT CKeyMagicTextService::UninitMouseSink()
{
    if (m_pTextEditContext && m_dwMouseSinkCookie != TF_INVALID_COOKIE)
    {
        ITfMouseTracker *pMouseTracker;
        if (SUCCEEDED(m_pTextEditContext->QueryInterface(IID_ITfMouseTracker, (void**)&pMouseTracker)))
        {
            pMouseTracker->UnadviseMouseSink(m_dwMouseSinkCookie);
            pMouseTracker->Release();
        }
        m_dwMouseSinkCookie = TF_INVALID_COOKIE;
    }

    return S_OK;
}

// ITfDisplayAttributeProvider implementation
STDAPI CKeyMagicTextService::EnumDisplayAttributeInfo(IEnumTfDisplayAttributeInfo **ppEnum)
{
    DEBUG_LOG_FUNC();
    
    if (ppEnum == nullptr)
        return E_INVALIDARG;
        
    *ppEnum = nullptr;
    
    if (!m_ppDisplayAttributeInfo || m_displayAttributeInfoCount == 0)
    {
        DEBUG_LOG(L"No display attribute info available");
        return E_FAIL;
    }
    
    CEnumDisplayAttributeInfo *pEnum = new CEnumDisplayAttributeInfo();
    if (!pEnum)
        return E_OUTOFMEMORY;
        
    HRESULT hr = pEnum->Initialize(m_ppDisplayAttributeInfo, m_displayAttributeInfoCount);
    if (FAILED(hr))
    {
        pEnum->Release();
        return hr;
    }
    
    *ppEnum = pEnum;
    DEBUG_LOG(L"Enumerated " + std::to_wstring(m_displayAttributeInfoCount) + L" display attributes");
    return S_OK;
}

STDAPI CKeyMagicTextService::GetDisplayAttributeInfo(REFGUID guidInfo, ITfDisplayAttributeInfo **ppInfo)
{
    DEBUG_LOG_FUNC();
    
    if (ppInfo == nullptr)
        return E_INVALIDARG;
        
    *ppInfo = nullptr;
    
    // Search for the requested GUID
    for (ULONG i = 0; i < m_displayAttributeInfoCount; i++)
    {
        if (m_ppDisplayAttributeInfo[i])
        {
            GUID guid;
            if (SUCCEEDED(m_ppDisplayAttributeInfo[i]->GetGUID(&guid)) && 
                IsEqualGUID(guid, guidInfo))
            {
                *ppInfo = m_ppDisplayAttributeInfo[i];
                (*ppInfo)->AddRef();
                DEBUG_LOG(L"Found display attribute info for requested GUID");
                return S_OK;
            }
        }
    }
    
    DEBUG_LOG(L"Display attribute info not found for requested GUID");
    return E_INVALIDARG;
}

// Display attribute management
HRESULT CKeyMagicTextService::RegisterDisplayAttributeGuid()
{
    DEBUG_LOG_FUNC();
    
    ITfCategoryMgr *pCategoryMgr;
    HRESULT hr = CoCreateInstance(CLSID_TF_CategoryMgr, NULL, CLSCTX_INPROC_SERVER,
                                 IID_ITfCategoryMgr, (void**)&pCategoryMgr);
    if (FAILED(hr))
    {
        DEBUG_LOG(L"Failed to create category manager");
        return hr;
    }
    
    // Register our display attribute GUID and get atom
    hr = pCategoryMgr->RegisterGUID(GUID_KeyMagicDisplayAttributeInput, &m_inputDisplayAttributeAtom);
    if (SUCCEEDED(hr))
    {
        DEBUG_LOG(L"Registered input display attribute GUID, atom: " + std::to_wstring(m_inputDisplayAttributeAtom));
    }
    else
    {
        DEBUG_LOG(L"Failed to register input display attribute GUID");
    }
    
    pCategoryMgr->Release();
    return hr;
}


HRESULT CKeyMagicTextService::CreateDisplayAttributeInfo()
{
    DEBUG_LOG_FUNC();
    
    // Clean up any existing display attribute info
    if (m_ppDisplayAttributeInfo)
    {
        for (ULONG i = 0; i < m_displayAttributeInfoCount; i++)
        {
            if (m_ppDisplayAttributeInfo[i])
            {
                m_ppDisplayAttributeInfo[i]->Release();
            }
        }
        delete[] m_ppDisplayAttributeInfo;
    }
    
    // Create display attribute info objects
    m_displayAttributeInfoCount = 1;  // Only input composition attribute
    m_ppDisplayAttributeInfo = new ITfDisplayAttributeInfo*[m_displayAttributeInfoCount];
    if (!m_ppDisplayAttributeInfo)
    {
        m_displayAttributeInfoCount = 0;
        return E_OUTOFMEMORY;
    }
    
    // Create input display attribute
    TF_DISPLAYATTRIBUTE inputAttr = CreateInputDisplayAttribute();
    m_ppDisplayAttributeInfo[0] = new CKeyMagicDisplayAttributeInfo(
        GUID_KeyMagicDisplayAttributeInput,
        inputAttr,
        L"KeyMagic Composing Text",
        L"KeyMagic"
    );
    
    DEBUG_LOG(L"Created " + std::to_wstring(m_displayAttributeInfoCount) + L" display attribute info objects");
    return S_OK;
}


// Settings update method
void CKeyMagicTextService::UpdateSettings(const std::wstring& keyboardId)
{
    DEBUG_LOG(L"UpdateSettings: keyboard=" + keyboardId);
    
    EnterCriticalSection(&m_cs);
    
    // Update keyboard if changed
    if (!keyboardId.empty() && keyboardId != m_currentKeyboardId)
    {
        DEBUG_LOG(L"Default keyboard changed from \"" + m_currentKeyboardId + L"\" to \"" + keyboardId + L"\"");
        LoadKeyboardByID(keyboardId);
    }
    
    LeaveCriticalSection(&m_cs);
}

// Registry reload implementation
void CKeyMagicTextService::ReloadRegistrySettings()
{
    DEBUG_LOG(L"Reloading registry settings");
    
    // Read DefaultKeyboard using RegistryUtils
    std::wstring defaultKeyboard;
    if (RegistryUtils::ReadKeyMagicSetting(L"DefaultKeyboard", defaultKeyboard))
    {
        DEBUG_LOG(L"Read DefaultKeyboard: " + defaultKeyboard);
    }
    
    // Determine UseCompositionEditSession based on current process
    m_useCompositionEditSession = ShouldUseCompositionEditSession();
    m_forceSendInput = ShouldForceSendInput();
    m_isConfiguratorProcess = IsConfiguratorProcess();
    
    // Apply settings
    UpdateSettings(defaultKeyboard);
}

// The configurator ships as keymagic.exe (keymagic-gui.exe in development
// builds). Its WebView2 children resolve to it through GetEffectiveProcessName.
bool CKeyMagicTextService::IsConfiguratorProcess()
{
    std::wstring process = ProcessDetector::GetEffectiveProcessName();
    bool isConfigurator = process == L"keymagic.exe" || process == L"keymagic-gui.exe";
    if (isConfigurator)
    {
        DEBUG_LOG(L"Configurator process, passing keys through: " + process);
    }
    return isConfigurator;
}

// Composition edit session determination
bool CKeyMagicTextService::ShouldUseCompositionEditSession()
{
    // Get the effective process name (handles parent process detection for WebView2)
    std::wstring processToCheck = ProcessDetector::GetEffectiveProcessName();
    
    DEBUG_LOG(L"Checking composition mode for process: " + processToCheck);
    
    // Read the list of executables that should use composition mode from registry
    std::vector<std::wstring> compositionModeHosts;
    if (RegistryUtils::ReadKeyMagicSetting(L"CompositionModeHosts", compositionModeHosts))
    {
        // Check if current process is in the list
        for (const auto& processName : compositionModeHosts)
        {
            // Convert to lowercase for comparison
            std::wstring lowerProcessName = processName;
            std::transform(lowerProcessName.begin(), lowerProcessName.end(), lowerProcessName.begin(), ::towlower);
            
            if (processToCheck == lowerProcessName)
            {
                DEBUG_LOG(L"Process found in composition mode list: " + processToCheck);
                return true;
            }
        }
        
        DEBUG_LOG(L"Process not found in composition mode list: " + processToCheck);
        return false;  // Not in the list, use direct mode
    }
    else
    {
        DEBUG_LOG(L"CompositionModeHosts value not found, using default list");
        
        // Use default list of processes that should use composition mode
        std::vector<std::wstring> defaultProcesses = {
            L"excel.exe"
        };
        
        // Check if current process is in the default list
        for (const auto& process : defaultProcesses)
        {
            std::wstring lowerProcess = process;
            std::transform(lowerProcess.begin(), lowerProcess.end(), lowerProcess.begin(), ::towlower);
            
            if (processToCheck == lowerProcess)
            {
                DEBUG_LOG(L"Process found in default composition mode list: " + processToCheck);
                return true;
            }
        }
        
        DEBUG_LOG(L"Process not found in default composition mode list: " + processToCheck);
    }
    
    return false;  // Default to direct mode
}

// Apps that must get direct-mode edits as injected keys, even if they have a full TSF text store
bool CKeyMagicTextService::ShouldForceSendInput()
{
    std::vector<std::wstring> hosts;
    if (!RegistryUtils::ReadKeyMagicSetting(L"SendInputHosts", hosts))
        return false;

    std::wstring processToCheck = ProcessDetector::GetEffectiveProcessName();
    for (auto host : hosts)
    {
        std::transform(host.begin(), host.end(), host.begin(), ::towlower);
        if (processToCheck == host)
        {
            DEBUG_LOG(L"Process found in SendInput list: " + processToCheck);
            return true;
        }
    }
    return false;
}

// Event monitoring implementation
HRESULT CKeyMagicTextService::StartEventMonitoring()
{
    DEBUG_LOG(L"StartEventMonitoring called");
    
    // Don't start if already running
    if (m_bEventThreadRunning)
    {
        DEBUG_LOG(L"Event monitoring already running");
        return S_OK;
    }
    
    // Try to open the global event first
    m_hRegistryUpdateEvent = OpenEventW(
        SYNCHRONIZE | EVENT_MODIFY_STATE,
        FALSE,
        L"Global\\KeyMagicRegistryUpdate"
    );
    
    if (!m_hRegistryUpdateEvent)
    {
        DWORD dwError = GetLastError();
        DEBUG_LOG(L"Failed to open registry update event. Error: " + std::to_wstring(dwError));
        
        // If event doesn't exist (ERROR_FILE_NOT_FOUND), try to create it
        if (dwError == ERROR_FILE_NOT_FOUND)
        {
            DEBUG_LOG(L"Event doesn't exist, trying to create it");
            
            // Create security descriptor with NULL DACL for universal access
            SECURITY_DESCRIPTOR sd;
            InitializeSecurityDescriptor(&sd, SECURITY_DESCRIPTOR_REVISION);
            SetSecurityDescriptorDacl(&sd, TRUE, NULL, FALSE);
            
            SECURITY_ATTRIBUTES sa;
            sa.nLength = sizeof(SECURITY_ATTRIBUTES);
            sa.lpSecurityDescriptor = &sd;
            sa.bInheritHandle = FALSE;
            
            m_hRegistryUpdateEvent = CreateEventW(
                &sa,
                TRUE,  // Manual reset
                FALSE, // Initial state
                L"Global\\KeyMagicRegistryUpdate"
            );
            
            if (!m_hRegistryUpdateEvent)
            {
                dwError = GetLastError();
                DEBUG_LOG(L"Failed to create registry update event. Error: " + std::to_wstring(dwError));
                // Don't fail completely - TSF can still work without event monitoring
                return S_OK;
            }
            else
            {
                DEBUG_LOG(L"Successfully created registry update event");
            }
        }
        else
        {
            // Other error (e.g., access denied)
            // Don't fail completely - TSF can still work without event monitoring
            return S_OK;
        }
    }
    
    // Create monitoring thread
    m_bEventThreadRunning = true;
    m_hEventThread = CreateThread(
        nullptr,
        0,
        EventMonitorThreadProc,
        this,
        0,
        nullptr
    );
    
    if (!m_hEventThread)
    {
        DEBUG_LOG(L"Failed to create event monitor thread");
        m_bEventThreadRunning = false;
        CloseHandle(m_hRegistryUpdateEvent);
        m_hRegistryUpdateEvent = nullptr;
        return E_FAIL;
    }
    
    DEBUG_LOG(L"Event monitoring started successfully");
    return S_OK;
}

HRESULT CKeyMagicTextService::StopEventMonitoring()
{
    DEBUG_LOG(L"StopEventMonitoring called");
    
    // Signal thread to stop
    m_bEventThreadRunning = false;
    
    // Signal the event to wake up the thread if it's waiting
    if (m_hRegistryUpdateEvent)
    {
        SetEvent(m_hRegistryUpdateEvent);
    }
    
    // Wait for thread to finish
    if (m_hEventThread)
    {
        WaitForSingleObject(m_hEventThread, 1000);  // Wait max 1 second
        CloseHandle(m_hEventThread);
        m_hEventThread = nullptr;
    }
    
    // Close event handle
    if (m_hRegistryUpdateEvent)
    {
        CloseHandle(m_hRegistryUpdateEvent);
        m_hRegistryUpdateEvent = nullptr;
    }
    
    DEBUG_LOG(L"Event monitoring stopped");
    return S_OK;
}

DWORD WINAPI CKeyMagicTextService::EventMonitorThreadProc(LPVOID lpParam)
{
    CKeyMagicTextService* pThis = static_cast<CKeyMagicTextService*>(lpParam);
    
    DEBUG_LOG(L"Event monitor thread started");
    
    while (pThis->m_bEventThreadRunning)
    {
        // Only wait for events if we have document focus (window is foreground and has focus)
        if (pThis->m_pDocMgrFocus && pThis->m_hRegistryUpdateEvent)
        {
            DWORD dwResult = WaitForSingleObject(pThis->m_hRegistryUpdateEvent, 500);  // Check every 500ms
            
            if (dwResult == WAIT_OBJECT_0)
            {
                DEBUG_LOG(L"Registry update event signaled");
                
                // Reset the event (manual reset event)
                ResetEvent(pThis->m_hRegistryUpdateEvent);
                
                // Reload registry settings
                pThis->ReloadRegistrySettings();
                
                // Update preserved keys in case hotkeys changed
                pThis->UpdatePreservedKeys();
            }
        }
        else
        {
            // No document focus, just sleep
            Sleep(500);
        }
    }
    
    DEBUG_LOG(L"Event monitor thread exiting");
    return 0;
}

// TrayClient integration methods
void CKeyMagicTextService::InitializeTrayClient()
{
    m_pTrayClient = std::make_unique<TrayClient>();
    if (m_pTrayClient) {
        m_pTrayClient->Connect();
        // Notify tray manager that we've started
        m_pTrayClient->NotifyTipStarted();
    }
}

void CKeyMagicTextService::NotifyTrayManagerFocusChange(BOOL hasFocus)
{
    if (!m_pTrayClient) {
        return;
    }
    
    if (hasFocus) {
        m_pTrayClient->NotifyFocusGained(m_currentKeyboardId);
    } else {
        m_pTrayClient->NotifyFocusLost();
    }
}

void CKeyMagicTextService::NotifyTrayManagerKeyboardChange()
{
    if (!m_pTrayClient) {
        return;
    }
    
    m_pTrayClient->NotifyKeyboardChanged(m_currentKeyboardId);
}

bool CKeyMagicTextService::IsWindows10()
{
    // Get the actual Windows version using RtlGetVersion
    // We use RtlGetVersion because GetVersionEx and IsWindows10OrGreater
    // may not return accurate results without a proper manifest
    typedef LONG(WINAPI *RtlGetVersionPtr)(PRTL_OSVERSIONINFOW);
    
    HMODULE hNtdll = GetModuleHandleW(L"ntdll.dll");
    if (!hNtdll)
    {
        DEBUG_LOG(L"Failed to get ntdll.dll handle");
        return false;
    }
    
    RtlGetVersionPtr pRtlGetVersion = (RtlGetVersionPtr)GetProcAddress(hNtdll, "RtlGetVersion");
    if (!pRtlGetVersion)
    {
        DEBUG_LOG(L"Failed to get RtlGetVersion function");
        return false;
    }
    
    RTL_OSVERSIONINFOW osvi;
    ZeroMemory(&osvi, sizeof(RTL_OSVERSIONINFOW));
    osvi.dwOSVersionInfoSize = sizeof(RTL_OSVERSIONINFOW);
    
    if (pRtlGetVersion(&osvi) != 0)
    {
        DEBUG_LOG(L"RtlGetVersion failed");
        return false;
    }
    
    // Windows 10 has major version 10 and build number < 22000
    // Windows 11 has major version 10 and build number >= 22000
    bool isWin10 = (osvi.dwMajorVersion == 10 && osvi.dwMinorVersion == 0 && osvi.dwBuildNumber < 22000);
    
    DEBUG_LOG(L"Windows version: " + std::to_wstring(osvi.dwMajorVersion) + L"." + 
              std::to_wstring(osvi.dwMinorVersion) + L"." + 
              std::to_wstring(osvi.dwBuildNumber) + 
              (isWin10 ? L" (Windows 10)" : L" (Windows 11 or later)"));
    
    return isWin10;
}