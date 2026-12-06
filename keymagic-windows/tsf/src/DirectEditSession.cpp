#include "DirectEditSession.h"
#include <algorithm>
#include "KeyMagicTextService.h"
#include "Debug.h"
#include "Globals.h"
#include "KeyProcessingUtils.h"
#include "../../shared/include/keymagic_ffi.h"
#include "../../shared/include/KeyMagicUtils.h"

// CDirectEditSession implementation
CDirectEditSession::CDirectEditSession(CKeyMagicTextService *pTextService, ITfContext *pContext, 
                                       EditAction action, EngineHandle *pEngine)
{
    m_cRef = 1;
    m_pTextService = pTextService;
    m_pTextService->AddRef();
    m_pContext = pContext;
    m_pContext->AddRef();
    m_action = action;
    m_pEngine = pEngine;
    m_wParam = 0;
    m_lParam = 0;
    m_pfEaten = nullptr;
}

CDirectEditSession::~CDirectEditSession()
{
    m_pContext->Release();
    m_pTextService->Release();
}

// IUnknown
STDAPI CDirectEditSession::QueryInterface(REFIID riid, void **ppvObject)
{
    if (ppvObject == nullptr)
        return E_INVALIDARG;

    *ppvObject = nullptr;

    if (IsEqualIID(riid, IID_IUnknown) || IsEqualIID(riid, IID_ITfEditSession))
    {
        *ppvObject = (ITfEditSession*)this;
    }

    if (*ppvObject)
    {
        AddRef();
        return S_OK;
    }

    return E_NOINTERFACE;
}

STDAPI_(ULONG) CDirectEditSession::AddRef()
{
    return InterlockedIncrement(&m_cRef);
}

STDAPI_(ULONG) CDirectEditSession::Release()
{
    LONG cr = InterlockedDecrement(&m_cRef);

    if (cr == 0)
    {
        delete this;
    }

    return cr;
}

// ITfEditSession
STDAPI CDirectEditSession::DoEditSession(TfEditCookie ec)
{
    switch (m_action)
    {
        case EditAction::ProcessKey:
            return ProcessKey(ec);
            
        case EditAction::SyncEngine:
            return SyncEngineWithDocument(ec);
    }
    
    return S_OK;
}

void CDirectEditSession::SetKeyData(WPARAM wParam, LPARAM lParam, BOOL *pfEaten)
{
    m_wParam = wParam;
    m_lParam = lParam;
    m_pfEaten = pfEaten;
}


// ---------------------------------------------------------------------------------------------
// Character clusters, from Windows' ICU (icu.dll, Windows 10 1903 and later; icuuc.dll before).
// Loaded at run time: without it, the cluster handling below is skipped.
namespace
{
    typedef void *(__cdecl *UbrkOpenFn)(int type, const char *locale, const wchar_t *text, int32_t length, int *status);
    typedef int32_t(__cdecl *UbrkPosFn)(void *iterator);
    typedef void(__cdecl *UbrkCloseFn)(void *iterator);

    struct IcuBreaks
    {
        UbrkOpenFn open = nullptr;
        UbrkPosFn first = nullptr;
        UbrkPosFn next = nullptr;
        UbrkCloseFn close = nullptr;
    };

    const IcuBreaks &Icu()
    {
        static IcuBreaks icu = []
        {
            IcuBreaks loaded;
            HMODULE module = LoadLibraryW(L"icu.dll");
            if (!module)
                module = LoadLibraryW(L"icuuc.dll");
            if (module)
            {
                loaded.open = reinterpret_cast<UbrkOpenFn>(GetProcAddress(module, "ubrk_open"));
                loaded.first = reinterpret_cast<UbrkPosFn>(GetProcAddress(module, "ubrk_first"));
                loaded.next = reinterpret_cast<UbrkPosFn>(GetProcAddress(module, "ubrk_next"));
                loaded.close = reinterpret_cast<UbrkCloseFn>(GetProcAddress(module, "ubrk_close"));
            }
            if (!loaded.open || !loaded.first || !loaded.next || !loaded.close)
                loaded = IcuBreaks();
            return loaded;
        }();
        return icu;
    }

    // Where the text's character clusters start, plus its end (UTF-16 offsets); empty without ICU
    std::vector<size_t> ClusterBoundaries(const std::wstring &text)
    {
        std::vector<size_t> boundaries;
        const IcuBreaks &icu = Icu();
        if (!icu.open)
            return boundaries;
        int status = 0;
        const int UBRK_CHARACTER = 0, UBRK_DONE = -1;
        void *iterator = icu.open(UBRK_CHARACTER, "", text.c_str(), static_cast<int32_t>(text.size()), &status);
        if (!iterator || status > 0)
        {
            if (iterator)
                icu.close(iterator);
            return boundaries;
        }
        for (int32_t position = icu.first(iterator); position != UBRK_DONE; position = icu.next(iterator))
            boundaries.push_back(static_cast<size_t>(position));
        icu.close(iterator);
        return boundaries;
    }

    // How to turn `from` (the text before the caret) into `to` in a field whose Backspace deletes
    // a whole cluster: backspaces over the clusters that change, then type the rest of `to`.
    // For "...ာ်‌ေ" (ာ်‌ေ is one cluster) to "...ာ်တေ": one backspace, then "ာ်တေ".
    bool ClusterSteps(const std::wstring &from, const std::wstring &to, int &backspaces, std::wstring &type)
    {
        std::vector<size_t> boundaries = ClusterBoundaries(from);
        if (boundaries.empty())
            return false;
        size_t common = 0;
        while (common < from.size() && common < to.size() && from[common] == to[common])
            common++;
        size_t start = 0;
        for (size_t boundary : boundaries)
            if (boundary <= common)
                start = boundary;
        backspaces = 0;
        for (size_t boundary : boundaries)
            if (boundary > start)
                backspaces++;
        type = to.substr(start);
        return true;
    }

    // `text` with its last `count` clusters removed, as `count` cluster backspaces leave it
    std::wstring WithoutLastClusters(const std::wstring &text, int count)
    {
        std::vector<size_t> boundaries = ClusterBoundaries(text);
        if (boundaries.empty())
            return text;
        int index = static_cast<int>(boundaries.size()) - 1 - count;
        return text.substr(0, index > 0 ? boundaries[index] : 0);
    }

    const int TEXT_WINDOW = 64;  // units of text before the caret that KeyMagic reads and keeps

    // Whether the text before the caret (`actual`, read) is `expected`. Both are windows of at
    // most TEXT_WINDOW units; one shorter than that is the whole text before the caret.
    bool SameTextBeforeCaret(const std::wstring &actual, const std::wstring &expected)
    {
        if (actual.size() < TEXT_WINDOW && expected.size() < TEXT_WINDOW)
            return actual == expected;
        size_t length = (std::min)(actual.size(), expected.size());
        return length >= 16 && actual.compare(actual.size() - length, length, expected, expected.size() - length, length) == 0;
    }

    std::wstring LastUnits(const std::wstring &text)
    {
        return text.size() > TEXT_WINDOW ? text.substr(text.size() - TEXT_WINDOW) : text;
    }
}

// The last edit with backspaces, checked once KeyMagic's keys are in: did each Backspace delete
// one unit, as asked, or a whole character cluster? Slate (Discord's message box) deletes a
// cluster, and Chromium puts a ZWNJ in the cluster before it, so deleting ZWNJ+ေ after တော်
// takes တော် too. Then put back what was lost and use cluster backspaces in this field. If a
// field marked so deletes as asked after all, stop. Returns true if it repaired.
bool CDirectEditSession::CheckDeletion(const std::wstring &textBeforeCaret)
{
    auto &service = *m_pTextService;
    auto check = service.m_deletionCheck;
    service.m_deletionCheck.active = false;
    if (!check.active || GetTickCount() - check.time > 3000)
        return false;

    const std::wstring &asked = check.asked;
    if (SameTextBeforeCaret(textBeforeCaret, asked))
        return false;
    if (service.m_clusterBackspace)
    {
        DEBUG_LOG(L"Cluster backspaces didn't give the expected text - deleting as asked again in this field");
        service.m_clusterBackspace = false;
        return false;
    }

    const std::wstring &perCluster = check.perCluster;
    int backspaces = 0;
    std::wstring type;
    if (perCluster == asked || !SameTextBeforeCaret(textBeforeCaret, perCluster) ||
        !ClusterSteps(perCluster, asked, backspaces, type))
        return false;

    DEBUG_LOG_TEXT(L"Backspaces deleted whole clusters - repairing, cluster backspaces in this field from now on; typing", type);
    service.m_clusterBackspace = true;
    SendBackspaces(backspaces, KEYMAGIC_EXTRAINFO_SIGNATURE, nullptr);
    SendUnicodeText(type, KEYMAGIC_EXTRAINFO_SIGNATURE, nullptr);
    service.m_textBeforeCaret = LastUnits(asked);
    service.m_textBeforeCaretKnown = true;
    return true;
}

// Process key implementation
HRESULT CDirectEditSession::ProcessKey(TfEditCookie ec)
{
    DEBUG_LOG_FUNC();
    
    if (!m_pEngine)
    {
        DEBUG_LOG(L"No engine available");
        // Eat all printable characters when no keyboard is loaded
        char character = KeyProcessingUtils::MapVirtualKeyToChar(m_wParam, m_lParam);
        *m_pfEaten = KeyProcessingUtils::IsPrintableAscii(character) ? TRUE : FALSE;
        if (*m_pfEaten)
        {
            DEBUG_LOG(L"Eating printable character with no keyboard loaded");
        }
        return S_OK;
    }

    // Use consolidated key processing utility
    KeyProcessingUtils::KeyInputData keyInput = KeyProcessingUtils::PrepareKeyInput(m_wParam, m_lParam);
    
    // Log the key event using secure debug macro
    DEBUG_LOG_KEY(L"ProcessKey Input", m_wParam, m_lParam, keyInput.character);
    
    // Skip if needed (modifier/function keys)
    if (keyInput.shouldSkip)
    {
        *m_pfEaten = FALSE;
        return S_OK;
    }
    
    // A key that went to the app just before, typed into this field (see ReplayPendingKey):
    // replace it first, so this key sees the right text
    bool replayed = false;
    if (m_pTextService->m_pendingReplay.active)
    {
        std::wstring before;
        if (SUCCEEDED(ReadDocumentSuffix(ec, 50, before)))
            replayed = ReplayPendingKey(before);
    }

    // KeyMagic's keys are in when nothing was sent lately: then the document's text is current.
    // Check the last edit with backspaces, and refresh KeyMagic's copy of the text.
    auto &service = *m_pTextService;
    bool idle = service.m_lastSendInputTime == 0 || GetTickCount() - service.m_lastSendInputTime > 100;
    if (!replayed && idle)
    {
        std::wstring before;
        if (SUCCEEDED(ReadDocumentSuffix(ec, TEXT_WINDOW, before)))
        {
            if (CheckDeletion(before))
            {
                // Repaired: the engine continues from the repaired text, not the document's yet
                keymagic_engine_set_composition(m_pEngine,
                    KeyMagicUtils::ConvertUtf16ToUtf8(service.m_textBeforeCaret).c_str());
            }
            else
            {
                service.m_textBeforeCaret = before;
                service.m_textBeforeCaretKnown = true;
            }
        }
    }

    // Process with engine
    ProcessKeyOutput output = {0};
    
    KeyMagicResult result = keymagic_engine_process_key_win(
        m_pEngine, 
        static_cast<int>(m_wParam), 
        keyInput.character, 
        keyInput.shift, keyInput.ctrl, keyInput.alt, keyInput.capsLock, 
        &output
    );
    
    if (result != KeyMagicResult_Success)
    {
        DEBUG_LOG(L"Engine process key failed");
        *m_pfEaten = FALSE;
        return S_OK;
    }
    
    // Process the output using secure debug macro
    DEBUG_LOG_ENGINE(output);
    
    std::wstring outputText = (output.text && strlen(output.text) > 0)
        ? KeyMagicUtils::ConvertUtf8ToUtf16(output.text) : std::wstring();

    // After a replay its keys are still queued, so this edit has to queue behind them
    if (!replayed && output.action_type != 0 && TryTsfEdit(ec, output.delete_count, outputText))
    {
        // Applied through TSF, nothing to inject
        service.m_textBeforeCaretKnown = false;
    }
    else if (output.action_type != 0) // Not None
    {
        int deleteCount = output.delete_count;
        bool known = service.m_textBeforeCaretKnown &&
                     deleteCount <= static_cast<int>(service.m_textBeforeCaret.size());
        std::wstring before = known ? service.m_textBeforeCaret : std::wstring();
        std::wstring after = known ? before.substr(0, before.size() - deleteCount) + outputText : std::wstring();
        // The user's own Backspace deleting: the field deletes as it does for any Backspace
        bool userDeletes = m_wParam == VK_BACK && outputText.empty();
        int backspaces = 0;
        std::wstring type;

        if (deleteCount > 0 && !userDeletes && known && service.m_clusterBackspace &&
            ClusterSteps(before, after, backspaces, type))
        {
            // This field deletes whole clusters: delete the clusters that change, retype the rest
            DEBUG_LOG(L"Cluster backspaces: " + std::to_wstring(backspaces));
            DEBUG_LOG_TEXT(L"Then typing", type);
            SendBackspaces(backspaces, KEYMAGIC_EXTRAINFO_SIGNATURE, nullptr);
            SendUnicodeText(type, KEYMAGIC_EXTRAINFO_SIGNATURE, nullptr);
        }
        else
        {
            if (deleteCount > 0)
            {
                DEBUG_LOG(L"Sending " + std::to_wstring(deleteCount) + L" backspaces");
                SendBackspaces(deleteCount, KEYMAGIC_EXTRAINFO_SIGNATURE, nullptr);
            }
            if (!outputText.empty())
            {
                DEBUG_LOG_TEXT(L"Sending text", outputText);
                SendUnicodeText(outputText, KEYMAGIC_EXTRAINFO_SIGNATURE, nullptr);
            }
        }

        // Check edits with backspaces once KeyMagic's keys are in (a later key with nothing sent
        // lately), for both ways a field may delete. Later edits apply to both, so typing fast
        // only delays the check.
        auto &check = service.m_deletionCheck;
        if (!known || userDeletes)
        {
            check.active = false;
        }
        else if (check.active)
        {
            check.asked = LastUnits(check.asked.substr(0, check.asked.size() - (std::min)(static_cast<size_t>(deleteCount), check.asked.size())) + outputText);
            check.perCluster = LastUnits(WithoutLastClusters(check.perCluster, deleteCount) + outputText);
        }
        else if (deleteCount > 0)
        {
            check.active = true;
            check.asked = LastUnits(after);
            check.perCluster = LastUnits(WithoutLastClusters(before, deleteCount) + outputText);
            check.time = GetTickCount();
        }
        // KeyMagic's copy follows its edits (a user's Backspace may delete a whole cluster)
        service.m_textBeforeCaretKnown = known && !userDeletes;
        if (service.m_textBeforeCaretKnown)
            service.m_textBeforeCaret = LastUnits(after);
    }
    else
    {
        // The key goes to the app (or nothing changes): the text before the caret may change
        service.m_textBeforeCaretKnown = false;
        service.m_deletionCheck.active = false;
    }
    
    // Handle special keys that might trigger commit
    if (output.composing_text)
    {
        std::string composingUtf8(output.composing_text);
        std::wstring composingText = KeyMagicUtils::ConvertUtf8ToUtf16(composingUtf8);
        
        switch (m_wParam)
        {
            case VK_SPACE:
                if (output.is_processed)
                {
                    // Engine processed space - check if composing ends with space
                    if (!composingText.empty() && composingText.back() == L' ')
                    {
                        // Reset engine after space commit
                        keymagic_engine_reset(m_pEngine);
                    }
                }
                else
                {
                    // Engine passed the space through - the app receives the real key and
                    // inserts the space itself (also keeps Space shortcuts working)
                    keymagic_engine_reset(m_pEngine);
                }
                break;
                
            case VK_RETURN:
            case VK_TAB:
                // Reset engine after these keys
                keymagic_engine_reset(m_pEngine);
                break;
                
            case VK_ESCAPE:
                // Cancel composition
                keymagic_engine_reset(m_pEngine);
                break;
        }
    }
    
    *m_pfEaten = output.is_processed ? TRUE : FALSE;
    
    // Cleanup
    if (output.text) keymagic_free_string(output.text);
    if (output.composing_text) keymagic_free_string(output.composing_text);
    
    return S_OK;
}

// Sync engine with document implementation
HRESULT CDirectEditSession::SyncEngineWithDocument(TfEditCookie ec)
{
    if (!m_pEngine)
        return S_OK;

    // Try to read text from document to sync with engine
    std::wstring documentText;
    const int MAX_COMPOSE_LENGTH = 50; // Maximum reasonable compose length

    if (SUCCEEDED(ReadDocumentSuffix(ec, MAX_COMPOSE_LENGTH, documentText)))
    {
        if (ReplayPendingKey(documentText))
            return S_OK;
        SetEngineFromDocument(documentText);
    }
    else
    {
        DEBUG_LOG(L"Failed to read document text for sync, resetting engine");
        keymagic_engine_reset(m_pEngine);
    }

    return S_OK;
}

// Sets the engine's text from the text before the caret, back to the last word boundary
void CDirectEditSession::SetEngineFromDocument(const std::wstring &documentText)
{
    if (documentText.empty())
    {
        DEBUG_LOG(L"Document is empty, resetting engine");
        keymagic_engine_reset(m_pEngine);
        return;
    }

    // Check if text ends with a space - if so, just reset engine
    if (documentText.back() == L' ')
    {
        DEBUG_LOG(L"Text before cursor ends with space, resetting engine instead of syncing");
        keymagic_engine_reset(m_pEngine);
        return;
    }

    // Look for a reasonable break point (space, punctuation, etc.)
    size_t composeStart = documentText.length();

    // Find the last space or punctuation mark
    for (size_t i = documentText.length(); i > 0; --i)
    {
        wchar_t ch = documentText[i - 1];
        // Check for word boundaries
        if (ch == L' ' || ch == L'\t' || ch == L'\n' || ch == L'\r' ||
            ch == L'.' || ch == L',' || ch == L'!' || ch == L'?' ||
            ch == L';' || ch == L':' || ch == L'"' || ch == L'\'' ||
            ch == L'(' || ch == L')' || ch == L'[' || ch == L']' ||
            ch == L'{' || ch == L'}' || ch == L'<' || ch == L'>')
        {
            composeStart = i;
            break;
        }
    }

    // Extract potential compose text
    std::wstring composeText;
    if (composeStart < documentText.length())
    {
        composeText = documentText.substr(composeStart);
    }
    else
    {
        // No break found, take the last few characters
        const size_t REASONABLE_COMPOSE_LENGTH = 10;
        if (documentText.length() > REASONABLE_COMPOSE_LENGTH)
        {
            composeText = documentText.substr(documentText.length() - REASONABLE_COMPOSE_LENGTH);
        }
        else
        {
            composeText = documentText;
        }
    }

    // Convert to UTF-8 and set as engine composition
    std::string utf8Text = KeyMagicUtils::ConvertUtf16ToUtf8(composeText);
    DEBUG_LOG_TEXT(L"Syncing engine with document text", composeText);

    KeyMagicResult result = keymagic_engine_set_composition(m_pEngine, utf8Text.c_str());
    if (result == KeyMagicResult_Success)
    {
        DEBUG_LOG(L"Successfully set engine composition");
    }
    else
    {
        DEBUG_LOG(L"Failed to set engine composition, error: " + std::to_wstring(result));
        keymagic_engine_reset(m_pEngine);
    }
}

// A key that went to the app while no text field had focus (see PendingReplay): grids such as
// jspreadsheet open a cell editor on that keydown and the browser types the plain key there.
// Once the key's character is the last thing before the caret, delete it and send what the
// keyboard makes of the key instead. Returns true if it replayed the key.
bool CDirectEditSession::ReplayPendingKey(const std::wstring &textBeforeCaret)
{
    auto &pending = m_pTextService->m_pendingReplay;
    if (!pending.active || !m_pEngine)
        return false;

    const DWORD REPLAY_TIMEOUT = 1000; // milliseconds
    DWORD age = GetTickCount() - pending.time;
    if (age > REPLAY_TIMEOUT)
    {
        DEBUG_LOG(L"Pending key expired after " + std::to_wstring(age) + L"ms");
        pending.active = false;
        return false;
    }
    if (textBeforeCaret.empty() || textBeforeCaret.back() != static_cast<wchar_t>(pending.character))
        return false; // not typed into this field (yet)

    pending.active = false;
    DEBUG_LOG(L"Replaying the key the app typed " + std::to_wstring(age) + L"ms ago");

    // The engine sees the text before that character, as if it had been typed here
    SetEngineFromDocument(textBeforeCaret.substr(0, textBeforeCaret.length() - 1));

    ProcessKeyOutput output = {0};
    KeyMagicResult result = keymagic_engine_process_key_win(
        m_pEngine, static_cast<int>(pending.wParam), pending.character,
        pending.shift, pending.ctrl, pending.alt, pending.capsLock, &output);
    if (result != KeyMagicResult_Success)
    {
        DEBUG_LOG(L"Engine process key failed - leaving the typed character");
        SetEngineFromDocument(textBeforeCaret);
        return true;
    }
    DEBUG_LOG_ENGINE(output);

    if (output.is_processed)
    {
        std::wstring text = (output.text && strlen(output.text) > 0)
            ? KeyMagicUtils::ConvertUtf8ToUtf16(output.text) : std::wstring();
        int deleteCount = 1 + (output.action_type != 0 ? output.delete_count : 0);
        SendBackspaces(deleteCount, KEYMAGIC_EXTRAINFO_SIGNATURE, nullptr);
        SendUnicodeText(text, KEYMAGIC_EXTRAINFO_SIGNATURE, nullptr);
    }
    else
    {
        // The keyboard leaves this key as it is: keep the character the app typed
        SetEngineFromDocument(textBeforeCaret);
    }

    if (output.text) keymagic_free_string(output.text);
    if (output.composing_text) keymagic_free_string(output.composing_text);
    return true;
}

// Text manipulation methods
void CDirectEditSession::SendBackspaces(int count, ULONG_PTR dwExtraInfo, DWORD* pLastSendTime)
{
    if (count <= 0)
        return;
        
    for (int i = 0; i < count; i++) {
        INPUT input = {0};
        
        // Key down
        input.type = INPUT_KEYBOARD;
        input.ki.wScan = 255;
        input.ki.wVk = VK_BACK;
        input.ki.dwExtraInfo = dwExtraInfo;
        SendInput(1, &input, sizeof(INPUT));
        
        // Key up
        input.ki.wScan = 0;
        input.ki.dwFlags = KEYEVENTF_KEYUP;
        SendInput(1, &input, sizeof(INPUT));
    
        // Update timing after all backspaces are sent
        DWORD currentTime = GetTickCount();
        if (pLastSendTime) {
            *pLastSendTime = currentTime;
        }
        // Update the text service's last send time
        m_pTextService->m_lastSendInputTime = currentTime;
    }
}

void CDirectEditSession::SendUnicodeText(const std::wstring& text, ULONG_PTR dwExtraInfo, DWORD* pLastSendTime)
{
    if (text.empty())
        return;
        
    std::vector<INPUT> inputs;
    inputs.reserve(text.length() * 2); // Each char needs keydown + keyup
    
    for (wchar_t ch : text) {
        INPUT input = {0};
        input.type = INPUT_KEYBOARD;
        input.ki.wScan = ch;
        input.ki.dwFlags = KEYEVENTF_UNICODE;
        input.ki.dwExtraInfo = dwExtraInfo;
        inputs.push_back(input);
        
        // Key up
        input.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
        inputs.push_back(input);
    }
    
    if (!inputs.empty()) {
        SendInput(static_cast<UINT>(inputs.size()), inputs.data(), sizeof(INPUT));
        DWORD currentTime = GetTickCount();
        if (pLastSendTime) {
            *pLastSendTime = currentTime;
        }
        // Update the text service's last send time
        m_pTextService->m_lastSendInputTime = currentTime;
    }
}

// Document reading method
HRESULT CDirectEditSession::ReadDocumentSuffix(TfEditCookie ec, int maxChars, std::wstring &text)
{
    text.clear();
    
    // Get current selection
    TF_SELECTION tfSelection;
    ULONG fetched;
    if (FAILED(m_pContext->GetSelection(ec, TF_DEFAULT_SELECTION, 1, &tfSelection, &fetched)) || fetched == 0)
        return E_FAIL;

    ITfRange *pRange = tfSelection.range;
    
    // Clone range for manipulation
    ITfRange *pRangeStart;
    if (FAILED(pRange->Clone(&pRangeStart)))
    {
        pRange->Release();
        return E_FAIL;
    }

    // Collapse to the start of selection to read text before selection start
    pRangeStart->Collapse(ec, TF_ANCHOR_START);

    // Move start back by maxChars
    LONG shifted;
    pRangeStart->ShiftStart(ec, -maxChars, &shifted, nullptr);

    // Read text
    WCHAR buffer[256];
    ULONG cch;
    HRESULT hr = pRangeStart->GetText(ec, 0, buffer, ARRAYSIZE(buffer) - 1, &cch);
    if (SUCCEEDED(hr))
    {
        buffer[cch] = L'\0';
        text = buffer;
    }

    pRangeStart->Release();
    pRange->Release();
    
    return hr;
}


// Apply an engine edit (delete `deleteCount` units before the caret, then insert `text`)
// directly in the app's TSF text store. Returns false, having changed nothing, when the app
// should get injected keys instead: a transitory context (an IMM32 app behind the CUAS
// compatibility layer, whose store is only a temporary buffer), a read-only or unexpected
// selection, the SendInputHosts setting, or an earlier TSF edit that didn't take effect.
// Some apps (Windows 11 Notepad) stall injected input until the next keystroke.
bool CDirectEditSession::TryTsfEdit(TfEditCookie ec, int deleteCount, const std::wstring& text)
{
    if (m_pTextService->m_forceSendInput || m_pTextService->m_tsfEditUnreliable)
        return false;

    TF_STATUS status;
    if (FAILED(m_pContext->GetStatus(&status)) ||
        (status.dwStaticFlags & TS_SS_TRANSITORY) ||
        (status.dwDynamicFlags & TF_SD_READONLY))
    {
        return false;
    }

    TF_SELECTION selection;
    ULONG fetched = 0;
    if (FAILED(m_pContext->GetSelection(ec, TF_DEFAULT_SELECTION, 1, &selection, &fetched)) || fetched == 0)
        return false;

    ITfRange *pRange = nullptr;
    BOOL isEmpty = FALSE;
    bool ok = SUCCEEDED(selection.range->IsEmpty(ec, &isEmpty)) && isEmpty &&
              SUCCEEDED(selection.range->Clone(&pRange));
    selection.range->Release();
    if (!ok)
    {
        if (pRange) pRange->Release();
        return false;  // a selection would be replaced by the app's own typing; leave it to SendInput
    }

    // Read the text before the caret: it must hold the units we delete
    std::wstring before;
    ReadDocumentSuffix(ec, deleteCount + 32, before);
    if (static_cast<int>(before.size()) < deleteCount)
    {
        pRange->Release();
        return false;
    }
    std::wstring expected = before.substr(0, before.size() - deleteCount) + text;

    if (deleteCount > 0)
    {
        LONG shifted = 0;
        if (FAILED(pRange->ShiftStart(ec, -deleteCount, &shifted, nullptr)) || shifted != -deleteCount)
        {
            pRange->Release();
            return false;
        }
    }

    HRESULT hr = pRange->SetText(ec, 0, text.c_str(), static_cast<LONG>(text.size()));
    if (FAILED(hr))
    {
        pRange->Release();
        DEBUG_LOG_HR(L"TSF edit failed, using SendInput", hr);
        return false;
    }

    // Put the caret after the inserted text
    pRange->Collapse(ec, TF_ANCHOR_END);
    TF_SELECTION newSelection;
    newSelection.range = pRange;
    newSelection.style.ase = TF_AE_NONE;
    newSelection.style.fInterimChar = FALSE;
    m_pContext->SetSelection(ec, 1, &newSelection);
    pRange->Release();

    // Verify. The edit is done either way, so don't also inject keys for this one, but use
    // SendInput from now on if the app didn't apply it.
    std::wstring after;
    ReadDocumentSuffix(ec, static_cast<int>(expected.size()), after);
    if (after != expected)
    {
        DEBUG_LOG(L"TSF edit didn't take effect - using SendInput in this app from now on");
        m_pTextService->m_tsfEditUnreliable = true;
    }
    else
    {
        DEBUG_LOG(L"Applied edit through TSF (deleted " + std::to_wstring(deleteCount) +
                  L", inserted " + std::to_wstring(text.size()) + L")");
    }
    return true;
}
