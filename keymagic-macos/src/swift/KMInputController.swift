//
//  KMInputController.swift
//  KeyMagic
//
//  Input controller for KeyMagic IMK implementation
//

import InputMethodKit
import Foundation
import Carbon.HIToolbox
import ApplicationServices

// MARK: - Logging Configuration

private let LOG_TAG = "KeyMagicEngine"

// Conditional logging for sensitive information
#if DEBUG
    // Debug build - show full information.
    // Unified logging redacts NSLog arguments as <private>, so debug builds also
    // append to ~/Library/Logs/KeyMagic3-debug.log where the values stay readable.
    private let debugLogHandle: FileHandle? = {
        let url = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Logs/KeyMagic3-debug.log")
        if !FileManager.default.fileExists(atPath: url.path) {
            FileManager.default.createFile(atPath: url.path, contents: nil)
        }
        let handle = try? FileHandle(forWritingTo: url)
        handle?.seekToEndOfFile()
        return handle
    }()

    private func debugLog(_ line: String) {
        NSLog("\(LOG_TAG): \(line)")
        let stamp = String(format: "%.3f", Date().timeIntervalSince1970)
        if let data = "\(stamp) \(line)\n".data(using: .utf8) {
            debugLogHandle?.write(data)
        }
    }

    private func LOG_KEY_EVENT(_ keycode: UInt16, _ chars: String, _ modifiers: UInt) {
        debugLog("Processing key event - keycode=\(keycode), chars='\(chars)', modifiers=0x\(String(format: "%08X", modifiers))")
    }

    private func LOG_TEXT(_ label: String, _ text: String) {
        debugLog("\(label): \(text)")
    }

    private func LOG_DEBUG(_ message: String) {
        debugLog(message)
    }
#else
    // Release build - redact sensitive key information
    private func LOG_KEY_EVENT(_ keycode: UInt16, _ chars: String, _ modifiers: UInt) {
        NSLog("\(LOG_TAG): Processing key event - [REDACTED]")
    }
    
    private func LOG_TEXT(_ label: String, _ text: String) {
        NSLog("\(LOG_TAG): \(label): [REDACTED]")
    }
    
    private func LOG_DEBUG(_ message: String) {
        NSLog("\(LOG_TAG): \(message)")
    }
#endif

class KMInputController: IMKInputController {
    private var engine: UnsafeMutablePointer<EngineHandle?>?
    private var currentKeyboardPath: String?
    private var currentKeyboardId: String?
    private var composingText: String = ""
    private var configObserver: NSObjectProtocol?
    private var currentBundleId: String = "unknown"
    private var useCompositionMode: Bool = false
    // True when this app is set to direct mode but uses composition because it
    // can't report the caret position. Re-checked at word boundaries.
    private var compositionIsFallback: Bool = false
    private var supportsTSMDocumentAccess: Bool = false
    private var deleteFailedLastTime: Bool = false
    private var metadataCache: [String: KeyboardMetadata] = [:]  // Cache keyboard metadata by ID
    
    // MARK: - Initialization
    
    override init!(server: IMKServer!, delegate: Any!, client inputClient: Any!) {
        super.init(server: server, delegate: delegate, client: inputClient)
        
        // Create engine instance
        engine = keymagic_engine_new()
        
        // Load configuration and active keyboard
        loadActiveKeyboard()
        
        // Monitor configuration changes
        setupConfigurationObserver()
    }
    
    deinit {
        if let configObserver = configObserver {
            NotificationCenter.default.removeObserver(configObserver)
        }
        
        if let engine = engine {
            keymagic_engine_free(engine)
        }
    }
    
    // MARK: - Key Event Handling
    
    /// The KeyMagic configurator. Its Try it field types through its own engine,
    /// so the input method leaves every key alone there.
    private static let configuratorBundleId = "net.keymagic.KeyMagic3"

    override func handle(_ event: NSEvent!, client sender: Any!) -> Bool {
        // A click may move the caret. Key-press mode doesn't read the app's text back, so
        // start the engine afresh.
        if event.type == .leftMouseDown {
            deletionCheck = nil  // the caret may move
            typingCheck = nil
            if appUsesKeyPresses, let engine = engine {
                keymagic_engine_reset(engine)
            }
            return false
        }

        // Key presses KeyMagic posted itself (key-press mode) go straight to the app. Their
        // event tag doesn't reach the input method, so they're recognised by what was posted.
        if let ownKey = ownKeyPress(event) {
            if let text = ownKey.text, let client = sender as? (IMKTextInput & NSObjectProtocol) {
                // The marker after KeyMagic's backspaces. Safari hands keys to a web page only
                // after the input method has seen them, so give the page a moment to apply the
                // backspaces before inserting the text.
                insertSoon(text, client: client)
                return true
            }
            return false
        }
        ownUnicodePresses.removeAll { Date().timeIntervalSince($0.at) > 0.5 }
        if event.type == .keyDown, let first = ownUnicodePresses.first, event.characters == first.text {
            ownUnicodePresses.removeFirst()
            LOG_DEBUG("Own Unicode key press - passing it to the app")
            return false
        }
        // Backstop: KeyMagic posts its Unicode key presses on keycode 0 (the A key). Typed keys
        // carry ASCII characters (KeyMagic's layout is US), so one with other characters is
        // ours: never run it through the engine as the A key.
        if event.type == .keyDown, event.keyCode == 0, let chars = event.characters, !chars.isEmpty,
           !chars.allSatisfy({ $0.isASCII }), !event.modifierFlags.contains(.option) {
            LOG_DEBUG("Unicode key press '\(chars)' not on the list - passing it to the app")
            return false
        }
        if event.type == .keyDown, let client = sender as? (IMKTextInput & NSObjectProtocol) {
            insertPendingText(client: client)  // before anything this key does
        }

        if currentBundleId == Self.configuratorBundleId {
            return false
        }

        if let handled = handleKeyboardSwitching(event, client: sender) {
            return handled
        }

        // Get keycode and modifiers
        let keycode = event.keyCode
        let modifiers = event.modifierFlags.rawValue
        
        // Clear delete failure flag on each key event
        deleteFailedLastTime = false

        guard event.type == .keyDown else {
            
            if keycode == kVK_Delete, !useCompositionMode, !appUsesKeyPresses {
                LOG_DEBUG("Backspace key up event - eating (direct mode)")
                // some app like safari will process backspace key up event, so we need to eat it
                return true
            }

            LOG_DEBUG("Ignoring key up event")

            return false
        }
        
        guard let client = sender as? (IMKTextInput & NSObjectProtocol) else {
            LOG_DEBUG("Invalid client type")
            return false
        }
        
        // Get character string
        let chars = event.characters ?? ""
        currentKeyChars = chars
        
        // Log key event details
        LOG_KEY_EVENT(keycode, chars, modifiers)
        
        // Skip processing for Command key combinations
        if (modifiers & NSEvent.ModifierFlags.command.rawValue) != 0 {
            LOG_DEBUG("Skipping Command key combination")

            // Commit and reset if in composition mode
            if useCompositionMode {
                commitAndReset(client: client)
            } else if let engine = engine {
                // Just reset engine if nothing to commit
                keymagic_engine_reset(engine)
            }
            
            return false
        }
        
        
        // Check if we have a valid engine
        guard let engine = engine else {
            // No engine - eat printable keys
            if !chars.isEmpty,
               let ch = chars.first,
               ch.isASCII && ch.asciiValue! >= 0x21 && ch.asciiValue! <= 0x7E {
                LOG_DEBUG("No engine - eating printable key: '\(ch)'")
                return true // Eat the key
            }
            LOG_DEBUG("No engine - passing through non-printable key")
            return false
        }
        
        // Convert macOS keycode to VirtualKey
        guard let virtualKey = keycode.toVirtualKey else {
            LOG_DEBUG("Unknown keycode \(keycode) - cannot convert to VirtualKey")

            // Commit and reset if in composition mode
            if useCompositionMode {
                commitAndReset(client: client)
            } else {
                // Just reset engine if nothing to commit
                keymagic_engine_reset(engine)
            }
            
            return false
        }
        
        #if DEBUG
        LOG_DEBUG("VirtualKey: \(virtualKey)")
        LOG_DEBUG("Modifiers - shift: \((modifiers & NSEvent.ModifierFlags.shift.rawValue) != 0), ctrl: \((modifiers & NSEvent.ModifierFlags.control.rawValue) != 0), alt: \((modifiers & NSEvent.ModifierFlags.option.rawValue) != 0), capsLock: \((modifiers & NSEvent.ModifierFlags.capsLock.rawValue) != 0)")
        #endif
        
        // Parse modifiers
        let shift = (modifiers & NSEvent.ModifierFlags.shift.rawValue) != 0 ? Int32(1) : Int32(0)
        let ctrl = (modifiers & NSEvent.ModifierFlags.control.rawValue) != 0 ? Int32(1) : Int32(0)
        let alt = (modifiers & NSEvent.ModifierFlags.option.rawValue) != 0 ? Int32(1) : Int32(0)
        let capsLock = (modifiers & NSEvent.ModifierFlags.capsLock.rawValue) != 0 ? Int32(1) : Int32(0)
        
        // Extract character
        let character: Int8 = {
            if ctrl == 0 && alt == 0 && !chars.isEmpty {
                let ch = chars.first!
                if ch.isASCII && ch.asciiValue! >= 0x20 && ch.asciiValue! <= 0x7E {
                    return Int8(ch.asciiValue!)
                }
            }
            return 0
        }()
        
        #if DEBUG
        LOG_DEBUG("Character: \(character) ('\(character > 0 ? String(UnicodeScalar(UInt8(character))) : "none")')")
        #endif
        
        // Direct mode edits text relative to the caret. If the app stops reporting
        // it, switch to composition (which works anywhere) until the next word.
        updateFallbackMode(client: client, engine: engine)
        
        var repaired = false
        // A field whose text can't be read can't be checked: some (PhotoCraft) type a key's own
        // letter even though KeyMagic consumed the key. Composition works anywhere.
        if appUsesKeyPresses && fieldReadable == nil {
            let caret = client.selectedRange()
            if caret.location != NSNotFound && caret.location > 0 {
                let length = min(8, caret.location)
                let readable = readText(client, NSRange(location: caret.location - length, length: length)) != nil
                fieldReadable = readable
                if !readable {
                    LOG_DEBUG("Can't read this field's text - using composition mode in it")
                    keymagic_engine_reset(engine)
                    composingText = ""
                    useCompositionMode = true
                    compositionIsFallback = false
                }
            }
        }
        // Did the app type the last key's own letter too? Then this field gets composition.
        if appUsesKeyPresses, checkTyping(client: client, engine: engine) {
            repaired = true
        }
        // Did the last backspaces delete only what they should? (Slate deletes a whole syllable.)
        if appUsesKeyPresses, checkDeletion(client: client, engine: engine) {
            // Repaired, and edits from now on. The app may not show the repair yet, so don't
            // sync the engine (set to the repaired text) to the app's text at this key.
            repaired = true
        }
        // The first key in a grid's cell editor: replay the key the editor opened with, together
        // with this one.
        if let until = checkWatchedKeyUntil {
            checkWatchedKeyUntil = nil
            if Date() < until && !useCompositionMode,
               let consumed = replayWatchedKey(client: client, engine: engine, virtualKey: virtualKey.rawValue,
                                               character: character, shift: shift, ctrl: ctrl, alt: alt,
                                               capsLock: capsLock) {
                return consumed
            }
        }
        dropStaleKeyPresses()

        // Synchronize engine state with client text before processing, in a field that gets
        // edits. Not in key-press mode: KeyMagic's own keys may still be on their way, and the
        // engine's text is what was typed; it's reset instead when the caret may have moved.
        if !useCompositionMode && !repaired && !appUsesKeyPresses && ownKeyPresses.isEmpty {
            synchronizeEngineWithClient(client: client)
        }
        
        // Prepare output structure
        var output = ProcessKeyOutput()
        
        // Process key
        LOG_DEBUG("Processing key with engine...")
        let result = keymagic_engine_process_key(
            engine,
            virtualKey.rawValue,
            character,
            shift,
            ctrl,
            alt,
            capsLock,
            &output
        )
        
        // Handle result
        if result == KeyMagicResult_Success {
            LOG_DEBUG("Engine process successful")
            LOG_DEBUG("Output - is_processed: \(output.is_processed)")
            LOG_TEXT("Output - composing_text", String(cString: output.composing_text!))
            
            // Log output details
            if let textPtr = output.text {
                let text = String(cString: textPtr)
                LOG_TEXT("Output text", text)
            }
            
            // Process output if the key was handled by the engine
            if output.is_processed != 0 {
                LOG_DEBUG("Engine processed the key - handling output")
                processOutput(&output, keycode: keycode, client: client)
            } else {
                // Engine didn't process the key - ensure clean state
                LOG_DEBUG("Engine did not process the key")
                
                // Clear any existing preedit in composition mode
                if useCompositionMode {
                    commitAndReset(client: client)
                }
                
                // Reset engine for special keys that weren't processed. In key-press mode,
                // for any key: the app's text isn't read back, and the key may move the caret.
                if appUsesKeyPresses {
                    keymagic_engine_reset(engine)
                }
                switch Int(keycode) {
                case kVK_Return,
                     kVK_Tab,
                     kVK_Escape:
                    LOG_DEBUG("Resetting engine for unprocessed special key")
                    keymagic_engine_reset(engine)
                default:
                    break
                }
            }
            
            // Free allocated strings
            if let text = output.text {
                keymagic_free_string(text)
            }
            if let composingText = output.composing_text {
                keymagic_free_string(composingText)
            }
            
            let processed = output.is_processed != 0
            
            // In direct mode we've already applied the backspace's effect, so consume the key.
            // (An earlier workaround inserted a ZWS and let the app's backspace delete it, but
            // WebKit deletes a ZWS together with the character before it, losing real text.)
            // If the deletion failed or was left to the app, let the backspace through instead.
            if keycode == kVK_Delete && deleteFailedLastTime {
                LOG_DEBUG("Last delete failed - letting backspace pass through without workaround")
                return false
            }
            
            LOG_DEBUG("Key processing complete - consumed=\(processed ? "TRUE" : "FALSE")")
            return processed
        }

        LOG_DEBUG("Engine process failed with result: \(result)")
        return false
    }
    
    // MARK: - Output Processing
    
    private func processOutput(_ output: inout ProcessKeyOutput, keycode: UInt16, client sender: (IMKTextInput & NSObjectProtocol)) {
        LOG_DEBUG("processOutput called")
        
        if useCompositionMode {
            processOutputCompositionMode(&output, keycode: keycode, client: sender)
        } else {
            processOutputDirectMode(&output, keycode: keycode, client: sender)
        }
    }
    
    private func processOutputDirectMode(_ output: inout ProcessKeyOutput, keycode: UInt16, client sender: (IMKTextInput & NSObjectProtocol)) {
        LOG_DEBUG("Direct mode - committing immediately (TSMDocumentAccess: \(supportsTSMDocumentAccess))")
        
        let client = sender

        if appUsesKeyPresses {
            let textToInsert = output.text != nil ? String(cString: output.text!) : ""
            let deleteCount = Int(output.delete_count)
            if keycode != kVK_Delete {
                expectTyping(deleteCount: deleteCount, text: textToInsert, client: client)
            }
            if keycode == kVK_Delete && deleteCount >= 1 {
                // The user's own backspace does one of the deletions: let it through. Consumed,
                // it would still reach a Chromium page as a keydown, which Google Docs acts on,
                // deleting one more than meant.
                deleteFailedLastTime = true
                if deleteCount > 1 || !textToInsert.isEmpty {
                    LOG_DEBUG("Key-press mode - the backspace itself, \(deleteCount - 1) more, then '\(textToInsert)'")
                    expectDeletion(deleteCount: deleteCount, text: textToInsert, output: output, client: client)
                    postKeyPresses(backspaces: deleteCount - 1, text: textToInsert)
                }
            } else if deleteCount == 0 && !textToInsert.isEmpty && keyPressesIdle
                        && !Self.usesUnicodeKeyPresses(currentBundleId) {
                // Nothing to delete and nothing of KeyMagic's on its way: these fields take plain
                // inserts, so skip the marker key and its wait, which make typing feel slow. (Not
                // in Chrome-based browsers: their Unicode key presses need no marker, and an
                // insert of one character there reaches Google Keep as the key's Latin letter.)
                LOG_TEXT("Key-press mode - inserting directly", textToInsert)
                client.insertText(textToInsert, replacementRange: NSRange(location: NSNotFound, length: 0))
            } else if deleteCount > 0 || !textToInsert.isEmpty {
                LOG_DEBUG("Key-press mode - \(deleteCount) backspaces, then '\(textToInsert)'")
                if deleteCount > 0 {
                    expectDeletion(deleteCount: deleteCount, text: textToInsert, output: output, client: client)
                }
                postKeyPresses(backspaces: deleteCount, text: textToInsert)
            }
            return
        }
        
        // Input-method edits: only in a field whose backspaces delete too much (fieldUsesEdits)
        if output.delete_count > 0 || output.text != nil {
            let textToInsert = output.text != nil ? String(cString: output.text!) : ""
            
            if output.delete_count > 0 {
                LOG_DEBUG("Direct mode - replacing \(output.delete_count) characters with '\(textToInsert)'")
                
                // Get current selection/cursor position
                let currentRange = client.selectedRange()
                LOG_DEBUG("Current range: location=\(currentRange.location), length=\(currentRange.length)")
                
                if currentRange.location != NSNotFound && currentRange.location >= output.delete_count {
                    // Calculate range to replace (delete characters before cursor)
                    let replacementRange = NSRange(
                        location: currentRange.location - Int(output.delete_count),
                        length: Int(output.delete_count)
                    )
                    LOG_DEBUG("Replacement range: location=\(replacementRange.location), length=\(replacementRange.length)")
                    
                    if textToInsert.isEmpty && output.delete_count == 1 && keycode == kVK_Delete {
                        // A backspace that deletes exactly one unit is what the app's own
                        // backspace does. Let it through instead of replacing text: some web
                        // editors (e.g. Notion) insert rather than replace for small ranges.
                        LOG_DEBUG("Single-unit backspace - letting the app handle it natively")
                        deleteFailedLastTime = true  // makes handle() pass the key through
                    } else {
                        switch replaceBeforeCaret(deleteUnits: Int(output.delete_count),
                                                  insert: textToInsert,
                                                  caret: currentRange.location,
                                                  appBackspaceFollows: keycode == kVK_Delete,
                                                  client: client) {
                        case .done:
                            break
                        case .appDeletesLastScalar:
                            deleteFailedLastTime = true  // pass the key so the app deletes the rest
                        case .notAttempted:
                            // Couldn't read or safely widen the text before the caret (e.g. some
                            // Safari fields): replace just the engine's range, as before.
                            LOG_DEBUG("Context replacement not possible - plain replacement")
                            if textToInsert.isEmpty {
                                deleteFailedLastTime = true  // let the app's backspace delete instead
                            } else {
                                client.insertText(textToInsert, replacementRange: replacementRange)
                            }
                        case .failed:
                            // The replacement was sent but the caret isn't where expected yet.
                            // Chromium applies replacements asynchronously, so this usually means
                            // "not applied yet", not "ignored". Don't also pass the backspace to
                            // the app, or it deletes one more character.
                            LOG_DEBUG("Replacement not confirmed yet - consuming the key")
                        }
                    }
                } else {
                    // Fallback: just insert text if we can't determine proper range
                    LOG_DEBUG("Cannot determine proper range, just inserting text")
                    if !textToInsert.isEmpty {
                        client.insertText(textToInsert, replacementRange: NSRange(location: NSNotFound, length: 0))
                    }
                    // Set flag since we couldn't perform the deletion properly
                    if output.delete_count > 0 && textToInsert.isEmpty {
                        deleteFailedLastTime = true
                    }
                }
            } else {
                // Just insert text without deletion
                LOG_TEXT("Direct mode - inserting text", textToInsert)
                client.insertText(textToInsert, replacementRange: NSRange(location: NSNotFound, length: 0))
            }
        }
    }
    
    // MARK: - Key-press mode (like SendInput on Windows)

    /// Tags key presses KeyMagic posts ('KMK3'), for anything watching events.
    private static let ownKeyEventMarker: Int64 = 0x4B4D_4B33
    /// Direct mode types with key presses (Accessibility access is required), except in a
    /// field whose backspaces delete too much (see checkDeletion).
    private var appUsesKeyPresses: Bool {
        !useCompositionMode && !fieldUsesEdits && KMConfiguration.shared.canUseKeyPresses
    }

    /// The field deletes more than one character per backspace (Slate, as in Discord): it gets
    /// input-method edits instead, which it applies as asked. Not composition mode: Slate drops
    /// focus when a composition's text changes before its end, as on Windows.
    private var fieldUsesEdits = false

    /// Text to insert shortly after a marker came back.
    private var pendingText: (text: String, client: IMKTextInput & NSObjectProtocol)?
    private var pendingTextWork: DispatchWorkItem?

    private func insertSoon(_ text: String, client: IMKTextInput & NSObjectProtocol) {
        insertPendingText(client: client)
        pendingText = (text, client)
        let work = DispatchWorkItem { [weak self] in
            guard let self = self, let pending = self.pendingText else { return }
            self.insertPendingText(client: pending.client)
        }
        pendingTextWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.03, execute: work)
    }

    /// Stops queued key presses and the backspace check, when focus leaves or the composition
    /// is cancelled.
    private func stopPendingWork() {
        ownKeyPresses.removeAll()
        ownUnicodePresses.removeAll()
        waitingSteps.removeAll()
        deletionCheck = nil
        typingCheck = nil
    }

    /// Puts typed text that isn't in yet (waiting behind key presses) into the client. Without
    /// a client, it's dropped.
    private func flushPendingText(client: (IMKTextInput & NSObjectProtocol)?) {
        if let client = client {
            insertPendingText(client: client)
        }
        pendingText = nil
        pendingTextWork?.cancel()
        pendingTextWork = nil
    }

    private func insertPendingText(client: IMKTextInput & NSObjectProtocol) {
        guard let pending = pendingText else { return }
        pendingText = nil
        pendingTextWork?.cancel()
        pendingTextWork = nil
        LOG_TEXT("Key-press mode - inserting after the backspaces", pending.text)
        pending.client.insertText(pending.text, replacementRange: NSRange(location: NSNotFound, length: 0))
        postNextStep()
    }

    /// Backspaces, and markers carrying the text to insert when they come back.
    private var ownKeyPresses: [(code: UInt16, text: String?)] = []
    private var currentKeyChars = ""
    /// A key nothing uses: posted after the backspaces, it comes back through the input method
    /// once they're done, and the text is inserted then.
    private static let markerKey = CGKeyCode(kVK_F20)
    private var lastKeyPost = Date.distantPast

    /// KeyMagic's posted key presses come back here in order. Returns the matching one
    /// (removing it and any before it, which didn't come back), or nil for the user's own key.
    /// A key of the user's doesn't mean KeyMagic's are all in: typed fast, it can already be
    /// queued before they were posted. They stay expected until they come back (or for 1 s),
    /// and meanwhile new text is posted behind them rather than inserted ahead of them.
    private func ownKeyPress(_ event: NSEvent) -> (code: UInt16, text: String?)? {
        dropStaleKeyPresses()
        guard event.type == .keyDown, !ownKeyPresses.isEmpty else { return nil }
        guard let index = ownKeyPresses.firstIndex(where: { $0.code == event.keyCode }) else { return nil }
        let own = ownKeyPresses[index]
        ownKeyPresses.removeFirst(index + 1)
        if own.text == nil {
            postNextStep()  // a step of backspaces alone ends with its last one
        }
        return own
    }

    /// Key presses that never came back (focus moved): stop waiting for them after a second.
    private func dropStaleKeyPresses() {
        if !ownKeyPresses.isEmpty, Date().timeIntervalSince(lastKeyPost) > 1 {
            ownKeyPresses.removeAll()
            postNextStep()
        }
    }

    // MARK: - First key of a grid's cell editor

    /// The last few keys pressed while nothing that takes text may have focus (watchKeys).
    /// A few, not one: the watcher also sees the next key, which comes to KeyMagic in the new field.
    private static var watchedKeys: [(keycode: UInt16, chars: String, modifiers: NSEvent.ModifierFlags, at: Date)] = []
    private static var keyWatcher: Any?
    private static var stopWatching: DispatchWorkItem?
    /// Set when a text field is focused while keys were being watched: the first key within
    /// this time checks for the watched key's letter (replayWatchedKey).
    private var checkWatchedKeyUntil: Date?

    /// Spreadsheet grids such as jspreadsheet open their cell editor on keydown. While a cell is
    /// only selected no text field has focus, and the browser doesn't pass keys to the input
    /// method: the page types the key into the new editor as a plain letter (awmf in ZawCode gave
    /// aတာ်). With Accessibility access (asked for by the key-presses setting), watch key presses
    /// while such a client has focus, only the last few kept, so it can be replayed in the field.
    /// Starts watching (fresh: only keys from now on) when a client with no caret gets focus,
    /// or keeps watching when focus leaves a text field in that app: after Return, jspreadsheet
    /// closes its editor and selects the next cell without the app showing KeyMagic anything.
    private func watchKeys(in bundle: String, fresh: Bool) {
        Self.stopWatching?.cancel()
        Self.stopWatching = nil
        if fresh || Self.watchedBundle != bundle {
            Self.watchedKeys = []
        }
        Self.watchedBundle = bundle
        guard Self.keyWatcher == nil else { return }
        // Without Accessibility access the watcher would get nothing
        guard AXIsProcessTrusted() else { return }
        Self.keyWatcher = NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { event in
            // Only in that app, and only while KeyMagic is the input source
            let front = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
            let ours = KMInputController.keyMagicIsInputSource()
            guard front == KMInputController.watchedBundle, ours else {
                LOG_DEBUG("Stopped watching keys (front app \(front ?? "none"), KeyMagic input: \(ours))")
                KMInputController.stopWatchingKeysNow()
                return
            }
            let shortcut = !event.modifierFlags.intersection([.command, .control, .option]).isEmpty
            if shortcut || (event.characters ?? "").isEmpty {
                KMInputController.watchedKeys = []
            } else {
                KMInputController.watchedKeys.append((event.keyCode, event.characters!, event.modifierFlags, Date()))
                KMInputController.watchedKeys = Array(KMInputController.watchedKeys.suffix(3))
                LOG_DEBUG("Watched a key: '\(event.characters!)' (keycode \(event.keyCode))")
            }
        }
        LOG_DEBUG("Watching keys in \(bundle) while nothing that takes text may have focus")
    }

    /// The app whose keys are watched.
    private static var watchedBundle: String?

    private static func keyMagicIsInputSource() -> Bool {
        guard let source = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
              let idPtr = TISGetInputSourceProperty(source, kTISPropertyInputSourceID) else { return false }
        let id = Unmanaged<CFString>.fromOpaque(idPtr).takeUnretainedValue() as String
        return id.lowercased().contains("keymagic")
    }

    private static func stopWatchingKeysNow() {
        stopWatching?.cancel()
        stopWatching = nil
        if let watcher = keyWatcher { NSEvent.removeMonitor(watcher) }
        keyWatcher = nil
        watchedKeys = []
        watchedBundle = nil
    }

    /// Stops watching after a moment: the key that opens a cell editor can be reported after
    /// the editor has focus.
    private static func stopWatchingKeysSoon() {
        guard keyWatcher != nil else { return }
        stopWatching?.cancel()
        let work = DispatchWorkItem { stopWatchingKeysNow() }
        stopWatching = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0, execute: work)
    }

    /// If a key watched while no text field had focus typed its letter just before the caret of
    /// this new field, replay it: run that key and then this one through the engine, and put the
    /// result in place of the letter in one edit. (Edits made one after the other would go
    /// wrong: Chromium doesn't show the first one yet when the second is made.) Returns nil if
    /// there's nothing to replay, else whether this key was consumed.
    private func replayWatchedKey(client: IMKTextInput & NSObjectProtocol,
                                  engine: UnsafeMutablePointer<EngineHandle?>,
                                  virtualKey current: Int32, character: Int8,
                                  shift: Int32, ctrl: Int32, alt: Int32, capsLock: Int32) -> Bool? {
        let recent = Self.watchedKeys.filter { Date().timeIntervalSince($0.at) < 1.5 }
        Self.watchedKeys = []
        guard !recent.isEmpty else { return nil }
        let selection = client.selectedRange()
        guard selection.location != NSNotFound, selection.location >= 1, selection.length == 0 else { return nil }
        var actual = NSRange()
        let letter = client.string(from: NSRange(location: selection.location - 1, length: 1), actualRange: &actual)
        LOG_DEBUG("Watched keys '\(recent.map { $0.chars }.joined())'; letter before the caret: '\(letter ?? "")'")
        // The newest watched key that typed this letter
        guard let letter = letter, let key = recent.last(where: { $0.chars == letter }),
              let ch = letter.first, let ascii = ch.asciiValue,
              ascii >= 0x20, ascii <= 0x7E, let virtualKey = key.keycode.toVirtualKey else { return nil }

        // The engine sees the text before that letter, as if the key had been typed here
        var context = ""
        let contextLength = min(40, selection.location - 1)
        if contextLength > 0,
           let text = client.string(from: NSRange(location: selection.location - 1 - contextLength, length: contextLength),
                                    actualRange: &actual) {
            context = text
        }
        if context.isEmpty {
            keymagic_engine_reset(engine)
        } else {
            context.withCString { _ = keymagic_engine_set_composition(engine, $0) }
        }

        func process(_ vk: Int32, _ char: Int8, _ shift: Int32, _ ctrl: Int32, _ alt: Int32,
                     _ caps: Int32) -> (processed: Bool, composing: String)? {
            var output = ProcessKeyOutput()
            let result = keymagic_engine_process_key(engine, vk, char, shift, ctrl, alt, caps, &output)
            defer {
                if let text = output.text { keymagic_free_string(text) }
                if let composing = output.composing_text { keymagic_free_string(composing) }
            }
            guard result == KeyMagicResult_Success else { return nil }
            return (output.is_processed != 0, output.composing_text.map { String(cString: $0) } ?? "")
        }

        guard let watched = process(virtualKey.rawValue, Int8(ascii), key.modifiers.contains(.shift) ? 1 : 0,
                                    0, 0, key.modifiers.contains(.capsLock) ? 1 : 0),
              watched.processed else {
            keymagic_engine_reset(engine)  // the keyboard leaves that key alone: keep the letter
            return nil
        }
        // This key, after it. If the keyboard doesn't use it, it goes to the app after the
        // replayed text.
        let now = process(current, character, shift, ctrl, alt, capsLock)
        let consumed = now?.processed ?? false
        let text = consumed ? now!.composing : watched.composing
        if !consumed {
            text.withCString { _ = keymagic_engine_set_composition(engine, $0) }
        }

        let replaced = NSRange(location: selection.location - 1 - context.utf16.count, length: context.utf16.count + 1)
        LOG_DEBUG("Replaying the watched key '\(letter)' with this one: \(replaced) -> '\(text)'")
        if appUsesKeyPresses {
            postKeyPresses(backspaces: replaced.length, text: text)
        } else {
            client.insertText(text, replacementRange: replaced)
        }
        return consumed
    }

    /// Posts backspaces like Windows' SendInput, then a marker key. The text is inserted when
    /// the marker comes back (see handle), not posted as Unicode key presses: those skip the
    /// input method, and Safari's web pages, which wait for the input method on each key,
    /// get them before the backspaces.
    ///
    /// One step at a time: a step's text goes in a moment after its marker comes back, and the
    /// next step's backspaces must not land before that, so steps asked for meanwhile (fast
    /// typing) wait in line.
    private func postKeyPresses(backspaces: Int, text: String) {
        waitingSteps.append((max(0, backspaces), text))
        postNextStep()
    }

    private var waitingSteps: [(backspaces: Int, text: String)] = []

    /// Nothing of KeyMagic's is on its way or waiting, so text can be inserted directly.
    private var keyPressesIdle: Bool {
        ownKeyPresses.isEmpty && pendingText == nil && waitingSteps.isEmpty
    }

    private func postNextStep() {
        guard ownKeyPresses.isEmpty, pendingText == nil, !waitingSteps.isEmpty else { return }
        let step = waitingSteps.removeFirst()
        guard let source = CGEventSource(stateID: .privateState) else { return }
        source.userData = Self.ownKeyEventMarker

        var events: [CGEvent] = []
        func add(_ key: CGKeyCode, text: String?) {
            ownKeyPresses.append((UInt16(key), text))
            for down in [true, false] {
                guard let event = CGEvent(keyboardEventSource: source, virtualKey: key, keyDown: down) else { continue }
                event.flags = []
                events.append(event)
            }
        }
        for _ in 0..<step.backspaces {
            add(CGKeyCode(kVK_Delete), text: nil)
        }
        if !step.text.isEmpty {
            if Self.usesUnicodeKeyPresses(currentBundleId) {
                // Like SendInput's Unicode keys on Windows: the keydown carries the character, so
                // a page that types keydowns' letters itself (Google Keep) types this one too.
                // They follow the backspaces in the same queue and don't come back here.
                for ch in step.text {
                    ownUnicodePresses.append((String(ch), Date()))
                    let units = Array(String(ch).utf16)
                    for down in [true, false] {
                        guard let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down) else { continue }
                        event.flags = []
                        event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
                        events.append(event)
                    }
                }
                LOG_TEXT("Key-press mode - posting Unicode key presses", step.text)
            } else {
                add(Self.markerKey, text: step.text)
            }
        }
        guard !events.isEmpty else {
            postNextStep()
            return
        }

        lastKeyPost = Date()
        for event in events {
            event.post(tap: .cghidEventTap)
        }
        if ownKeyPresses.isEmpty {
            postNextStep()  // text alone: nothing comes back to wait for
        }
    }

    // MARK: - Checking for the key's own letter (key-press mode)

    /// Whether this field's text can be read (nil: not tried yet; an empty field can't tell).
    private var fieldReadable: Bool?

    /// The text in a range, from string(from:) or, for apps that only give attributed text,
    /// attributedSubstring(from:); nil unless it's exactly the range's length.
    private func readText(_ client: IMKTextInput & NSObjectProtocol, _ range: NSRange) -> String? {
        if range.length == 0 {
            return ""
        }
        var actual = NSRange()
        if let text = client.string(from: range, actualRange: &actual), (text as NSString).length == range.length {
            return text
        }
        if let text = client.attributedSubstring(from: range)?.string, (text as NSString).length == range.length {
            return text
        }
        return nil
    }

    /// The last key's edit, with the text before the caret where the check starts (`start`, a
    /// document offset) and the key's own letter.
    private var typingCheck: (client: IMKTextInput & NSObjectProtocol, start: Int, before: String,
                              letter: String, deleted: Int, inserted: String, at: Date)?

    /// Records a check of the edit about to be posted for this key. Only when nothing of
    /// KeyMagic's is on its way, so the text read now is current.
    private func expectTyping(deleteCount: Int, text: String, client: IMKTextInput & NSObjectProtocol) {
        typingCheck = nil
        guard keyPressesIdle, Date().timeIntervalSince(lastKeyPost) > 0.03,
              currentKeyChars.count == 1, let letter = currentKeyChars.first,
              letter.isASCII, !letter.isWhitespace, !letter.isNewline else { return }
        let caret = client.selectedRange()
        guard caret.location != NSNotFound, caret.length == 0 else {
            LOG_DEBUG("Typing check: no caret (\(caret))")
            return
        }
        let length = min(32, caret.location)
        guard let before = readText(client, NSRange(location: caret.location - length, length: length)),
              length >= deleteCount else {
            LOG_DEBUG("Typing check: couldn't read the \(length) units before the caret at \(caret.location)")
            return
        }
        typingCheck = (client, caret.location - length, before, String(letter), deleteCount, text, Date())
    }

    /// At the next key, once KeyMagic's key presses are in: some apps (PhotoCraft) type a key's
    /// own letter even though KeyMagic consumed the key ("iင" for i). Composition mode works
    /// there, since its keys reach the app as an input method's. If the field shows the edit
    /// done after the key's letter, take the letter out with one edit and use composition mode
    /// in this field. Returns true if it did.
    private func checkTyping(client: IMKTextInput & NSObjectProtocol,
                             engine: UnsafeMutablePointer<EngineHandle?>) -> Bool {
        guard let check = typingCheck else { return false }
        if Date().timeIntervalSince(check.at) > 2 || check.client !== client {
            typingCheck = nil
            return false
        }
        // Not yet: KeyMagic's keys may still be on their way
        guard keyPressesIdle, Date().timeIntervalSince(lastKeyPost) > 0.03 else { return false }
        typingCheck = nil

        let before = check.before as NSString
        let asked = before.substring(to: before.length - check.deleted) + check.inserted
        let withLetter = (check.before + check.letter) as NSString
        let letterFirst = withLetter.substring(to: withLetter.length - check.deleted) + check.inserted
        guard asked != letterFirst else { return false }

        let caret = client.selectedRange()
        guard caret.location != NSNotFound, caret.length == 0, caret.location >= check.start else { return false }
        let text = readText(client, NSRange(location: check.start, length: caret.location - check.start)) ?? ""
        LOG_DEBUG("Typing check: '\(text)' - asked '\(asked)', with the key's letter '\(letterFirst)'")
        guard text == letterFirst else { return false }  // as asked, or something else: leave it

        // Replace what differs with what was asked
        let a = Array(asked.utf16), l = Array(letterFirst.utf16)
        var common = 0
        while common < min(a.count, l.count) && a[common] == l[common] {
            common += 1
        }
        let replacement = String(utf16CodeUnits: Array(a[common...]), count: a.count - common)
        LOG_DEBUG("The app typed the key's own letter too - taking it out, composition mode in this field")
        client.insertText(replacement,
                          replacementRange: NSRange(location: check.start + common, length: l.count - common))
        keymagic_engine_reset(engine)
        composingText = ""
        useCompositionMode = true
        compositionIsFallback = false
        return true
    }

    // MARK: - Checking backspaces (key-press mode)

    /// What the last step of backspaces should leave: the caret before it, the units it
    /// deletes, the text before the deletion that it keeps, and the text it types.
    private var deletionCheck: (client: IMKTextInput & NSObjectProtocol, caret: Int, deleted: Int,
                                kept: String, inserted: String, at: Date)?

    /// Records a check for the backspaces about to be posted. Only when nothing of KeyMagic's
    /// is on its way: otherwise the caret read now is behind, and fast typing would look like
    /// a wrong deletion.
    private func expectDeletion(deleteCount: Int, text: String, output: ProcessKeyOutput,
                                client: IMKTextInput & NSObjectProtocol) {
        deletionCheck = nil
        guard keyPressesIdle, Date().timeIntervalSince(lastKeyPost) > 0.03,
              let composingPtr = output.composing_text else { return }
        let composing = String(cString: composingPtr) as NSString
        let inserted = text as NSString
        let caret = client.selectedRange()
        guard caret.location != NSNotFound, caret.length == 0, caret.location >= deleteCount,
              composing.length >= inserted.length,
              composing.substring(from: composing.length - inserted.length) == text else { return }
        let kept = composing.substring(to: composing.length - inserted.length)
        deletionCheck = (client, caret.location, deleteCount, kept, text, Date())
    }

    /// At the next key, once KeyMagic's key presses are in: if the backspaces deleted more than
    /// they should (Slate, as in Discord, deletes a whole syllable with a ZWNJ), put the lost
    /// text back with one edit and use edits in this field. Returns true if it did.
    private func checkDeletion(client: IMKTextInput & NSObjectProtocol,
                               engine: UnsafeMutablePointer<EngineHandle?>) -> Bool {
        guard let check = deletionCheck else { return false }
        if Date().timeIntervalSince(check.at) > 2 || check.client !== client {
            deletionCheck = nil
            return false
        }
        // Not yet: KeyMagic's keys may still be on their way
        guard keyPressesIdle, Date().timeIntervalSince(lastKeyPost) > 0.03 else { return false }
        deletionCheck = nil

        let insertedLength = (check.inserted as NSString).length
        let expected = check.caret - check.deleted + insertedLength
        let caret = client.selectedRange()
        guard caret.location != NSNotFound, caret.length == 0 else { return false }
        let lost = expected - caret.location
        guard lost > 0 else { return false }  // as expected (or something else changed: leave it)

        // The text should end with what was typed, after the kept text missing its last units
        let kept = check.kept as NSString
        guard lost <= kept.length, caret.location >= insertedLength else { return false }
        var actual = NSRange()
        let readLength = min(caret.location, kept.length - lost + insertedLength)
        guard let before = client.string(from: NSRange(location: caret.location - readLength, length: readLength),
                                         actualRange: &actual) else { return false }
        let expectedTail = kept.substring(to: kept.length - lost) + check.inserted
        guard (expectedTail as NSString).length >= readLength,
              before == (expectedTail as NSString).substring(from: (expectedTail as NSString).length - readLength) else {
            LOG_DEBUG("Backspaces deleted \(lost) units too many, but the text isn't as expected - leaving it")
            return false
        }

        let missing = kept.substring(from: kept.length - lost)
        LOG_DEBUG("Backspaces deleted \(lost) units too many - putting '\(missing)' back, edits in this field")
        // Replace what was typed with the lost text and it, so the caret ends after both (an
        // insert in front leaves the caret between them)
        client.insertText(missing + check.inserted,
                          replacementRange: NSRange(location: caret.location - insertedLength, length: insertedLength))
        // The engine continues from the repaired text
        (check.kept + check.inserted).withCString { _ = keymagic_engine_set_composition(engine, $0) }
        fieldUsesEdits = true
        return true
    }

    /// Characters posted as Unicode key presses. They normally skip the input method; if one
    /// reaches it, it goes to the app as it is (its keycode isn't the user's key).
    private var ownUnicodePresses: [(text: String, at: Date)] = []

    /// Chrome-based browsers take Unicode key presses in order with the backspaces before them.
    /// Safari doesn't: its pages get keys after the input method has seen them, and Unicode
    /// key presses skip it, so their text can land before the backspaces. It keeps the marker.
    private static func usesUnicodeKeyPresses(_ bundleId: String) -> Bool {
        let safari = ["com.apple.Safari", "com.apple.SafariTechnologyPreview"]
        return !safari.contains(bundleId)
    }

    /// Debug helper: log the caret position and the few units before it.
    private func logClientState(_ label: String, client: IMKTextInput & NSObjectProtocol) {
        #if DEBUG
        let sel = client.selectedRange()
        guard sel.location != NSNotFound else { LOG_DEBUG("\(label): no selection"); return }
        let len = min(6, sel.location)
        var actual = NSRange()
        let before = client.string(from: NSRange(location: sel.location - len, length: len), actualRange: &actual) ?? "nil"
        let units = before.unicodeScalars.map { String(format: "%04X", $0.value) }.joined(separator: " ")
        LOG_DEBUG("\(label): caret=\(sel.location) before=[\(units)]")
        #endif
    }

    private func processOutputCompositionMode(_ output: inout ProcessKeyOutput, keycode: UInt16, client sender: (IMKTextInput & NSObjectProtocol)) {
        // Update composing text from engine
        if let composingTextPtr = output.composing_text {
            composingText = String(cString: composingTextPtr)
            LOG_TEXT("Updated composing text", composingText)
        }

        // Check if we should commit the composition
        let shouldCommitResult = shouldCommit(keycode: keycode, isProcessed: output.is_processed != 0, composingText: composingText)
        LOG_DEBUG("Should commit: \(shouldCommitResult)")
        
        if shouldCommitResult {
            if !composingText.isEmpty {
                LOG_DEBUG("Committing composition")
                
                // Commit and reset
                commitAndReset(client: sender)
            }
        } else {
            // Just update preedit display
            LOG_TEXT("Updating marked text with", composingText)
            updateMarkedText(composingText, client: sender)
        }
    }
    
    private enum ReplaceResult {
        case done
        /// Everything but the last scalar was deleted; the app's own backspace deletes that.
        case appDeletesLastScalar
        /// Nothing was changed: the text before the caret couldn't be read or safely widened.
        case notAttempted
        /// The replacement was sent but the caret didn't end where expected.
        case failed
    }

    /// Replace the `deleteUnits` UTF-16 units before the caret with `insert`.
    ///
    /// The replaced range is widened backwards to the start of a grapheme cluster, and the
    /// widened-in units are re-inserted unchanged. WebKit snaps a replacement range that starts
    /// inside a cluster (e.g. at the U+1031 of "တေ") to the caret, so the app would insert instead
    /// of replace. Never widens across a line break: block-based editors like Notion would move
    /// the text into another block. Returns true if the caret ended where expected.
    ///
    /// A pure deletion at the start of a line or document has no earlier cluster to re-insert,
    /// and apps ignore an empty replacement. If the key is a backspace the app will also handle
    /// (`appBackspaceFollows`), keep the last scalar instead and let the app's backspace delete it.
    private func replaceBeforeCaret(deleteUnits: Int, insert: String, caret: Int,
                                    appBackspaceFollows: Bool,
                                    client: IMKTextInput & NSObjectProtocol) -> ReplaceResult {
        let requestLength = min(caret, deleteUnits + 32)
        guard deleteUnits > 0, requestLength >= deleteUnits else { return .notAttempted }

        var actualRange = NSRange()
        guard let before = client.string(from: NSRange(location: caret - requestLength, length: requestLength),
                                         actualRange: &actualRange),
              actualRange.location != NSNotFound,
              actualRange.location + actualRange.length == caret else {
            LOG_DEBUG("Could not read text before caret")
            return .notAttempted
        }

        let utf16 = Array(before.utf16)
        let deleteStart = utf16.count - deleteUnits
        guard deleteStart >= 0 else { return .notAttempted }

        // UTF-16 offsets that start a character for both AppKit and ICU, plus the end. Apps
        // drop or mis-apply a replacement that starts mid-character, and engines cluster
        // Myanmar differently: WebKit (Safari, Notion) follows AppKit, which keeps "င်ပြေ" and
        // "တော်" together; Chromium (Chrome, Electron apps) follows ICU like Swift's Character,
        // which glues a ZWNJ and the following ေ onto the previous syllable ("င်‌ေ").
        let nsBefore = before as NSString
        var appKitStarts = Set<Int>()
        var offset = 0
        while offset < nsBefore.length {
            appKitStarts.insert(offset)
            let r = nsBefore.rangeOfComposedCharacterSequence(at: offset)
            offset = max(r.location + r.length, offset + 1)
        }
        var boundaries: [Int] = []
        offset = 0
        for ch in before {
            if appKitStarts.contains(offset) { boundaries.append(offset) }
            offset += ch.utf16.count
        }
        boundaries.append(nsBefore.length)

        // Start at the last cluster boundary at or before the deletion
        guard var contextStart = boundaries.last(where: { $0 <= deleteStart }) else { return .notAttempted }
        // For a backspace, end the replacement with a space and let the app's own backspace
        // delete it. Chromium editors (e.g. Notion in Brave) run their backspace even when we
        // consume the key, WebKit doesn't; this way both end with the same text. A space is
        // deleted on its own everywhere; a combining mark could merge with the inserted text
        // (Notion deleted "ေေ" as one).
        // insertText("") is ignored by some apps, so a pure deletion otherwise re-inserts the
        // previous cluster to keep the replacement non-empty.
        var keptForApp = ""
        if appBackspaceFollows {
            keptForApp = " "
        } else if insert.isEmpty && contextStart == deleteStart {
            if let previous = boundaries.last(where: { $0 < deleteStart }),
               !String(utf16CodeUnits: Array(utf16[previous..<deleteStart]), count: deleteStart - previous)
                   .contains(where: { $0.isNewline }) {
                contextStart = previous
            } else {
                return .notAttempted
            }
        }

        let context = String(utf16CodeUnits: Array(utf16[contextStart..<deleteStart]),
                             count: deleteStart - contextStart)
        if context.contains(where: { $0.isNewline }) {
            LOG_DEBUG("Replacement would cross a line break - not replacing")
            return .notAttempted
        }

        let newText = context + insert + keptForApp
        let range = NSRange(location: actualRange.location + contextStart, length: utf16.count - contextStart)
        LOG_DEBUG("Replacing range \(range) (context \(deleteStart - contextStart) units)")
        client.insertText(newText, replacementRange: range)
        logClientState("after replacement", client: client)

        let expected = range.location + newText.utf16.count
        let actual = client.selectedRange().location
        if actual != expected {
            LOG_DEBUG("Replacement verification failed - expected caret at \(expected), got \(actual)")
            // The app's backspace still has to delete the kept scalar, applied or not yet
            if keptForApp.isEmpty { return .failed }
        }
        return keptForApp.isEmpty ? .done : .appDeletesLastScalar
    }
    
    // MARK: - Engine State Synchronization
    
    private func synchronizeEngineWithClient(client: IMKTextInput & NSObjectProtocol) {
        guard let engine = engine else { return }
        
        // Get engine's current composing text
        let composingTextPtr = keymagic_engine_get_composition(engine)
        if composingTextPtr == nil {
            // Engine has no composing text, nothing to synchronize
            return
        }
        
        defer {
            keymagic_free_string(composingTextPtr)
        }
        
        let engineComposingText = String(cString: composingTextPtr!)
        if engineComposingText.isEmpty {
            return
        }
        
        LOG_DEBUG("Engine composing text: '\(engineComposingText)'")
        
        // Get text from client before cursor
        let selectedRange = client.selectedRange()
        if selectedRange.location == NSNotFound || selectedRange.location == 0 {
            // No valid cursor position or cursor at beginning
            LOG_DEBUG("No text before cursor to compare")
            keymagic_engine_reset(engine)
            return
        }
        
        // First, try to get text matching engine composing length
        let engineUtf16Length = engineComposingText.utf16.count
        
        // Request based on UTF-16 length (add some extra to ensure we get enough)
        let lengthToGet = min(engineUtf16Length + 10, Int(selectedRange.location))
        let rangeBeforeCursor = NSRange(location: selectedRange.location - lengthToGet, length: lengthToGet)
        
        // Get the text from client
        var actualRange = NSRange()
        if let textBeforeCursor = client.string(from: rangeBeforeCursor, actualRange: &actualRange) {
            LOG_DEBUG("Text before cursor: '\(textBeforeCursor)' (chars: \(textBeforeCursor.count), utf16: \(textBeforeCursor.utf16.count), actual range: \(actualRange))")
            
            // For comparison, we need to check if we got enough text
            let textUtf16Length = textBeforeCursor.utf16.count
            
            // Check if we got text that could match the engine text
            if textUtf16Length >= engineUtf16Length {
                // Extract the suffix that matches engine text UTF-16 length
                let suffixStartUtf16 = textBeforeCursor.utf16.index(textBeforeCursor.utf16.endIndex, offsetBy: -engineUtf16Length)
                let suffixText = String(textBeforeCursor.utf16[suffixStartUtf16...])!
                
                if suffixText == engineComposingText {
                    LOG_DEBUG("Engine state matches client text (suffix match)")
                    return  // No sync needed
                } else {
                    LOG_DEBUG("Engine state does not match (full UTF-16 comparison)")
                    // Will sync below
                }
            } else if textBeforeCursor == engineComposingText {
                // Got less text, but it exactly matches engine text
                LOG_DEBUG("Engine state matches client text (exact match)")
                return  // No sync needed
            } else if engineComposingText.hasSuffix(textBeforeCursor) {
                // Engine text has document text as suffix
                LOG_DEBUG("Engine state has document text as suffix - keeping engine state")
                return  // Keep current engine state
            } else {
                LOG_DEBUG("Engine state does not match (partial comparison)")
                // Will sync below
            }
            
            // If we reach here, texts don't match and we need to sync
            // Get up to 40 UTF-16 units before cursor for context (roughly 20 chars, but safe for emoji)
            let contextLength = min(40, Int(selectedRange.location))
            let contextRange = NSRange(location: selectedRange.location - contextLength, length: contextLength)
            
            var contextActualRange = NSRange()
            if let contextText = client.string(from: contextRange, actualRange: &contextActualRange) {
                LOG_DEBUG("Syncing engine with document context: '\(contextText)'")
                contextText.withCString { textPtr in
                    _ = keymagic_engine_set_composition(engine, textPtr)
                }
            } else {
                // If we can't get context, just reset
                LOG_DEBUG("Could not get document context - resetting engine")
                keymagic_engine_reset(engine)
            }
        } else if selectedRange.location > 0 {
            // Engine has composing text but we couldn't get text from document
            // Try to sync with whatever text is available
            let availableLength = min(40, Int(selectedRange.location))  // 40 UTF-16 units
            let availableRange = NSRange(location: selectedRange.location - availableLength, length: availableLength)
            
            var availableActualRange = NSRange()
            if let availableText = client.string(from: availableRange, actualRange: &availableActualRange) {
                LOG_DEBUG("Syncing engine with available document text: '\(availableText)'")
                availableText.withCString { textPtr in
                    _ = keymagic_engine_set_composition(engine, textPtr)
                }
            } else {
                LOG_DEBUG("No text available - resetting engine")
                keymagic_engine_reset(engine)
            }
        } else {
            // Cursor at beginning, reset engine
            LOG_DEBUG("Cursor at beginning - resetting engine")
            keymagic_engine_reset(engine)
        }
    }
    
    
    // MARK: - Composition Management
    
    private func commitAndReset(client sender: (IMKTextInput & NSObjectProtocol)) {
        LOG_DEBUG("Committing and resetting engine")

        // Commit the text
        commitText(composingText, client: sender)

        // Clear composing text
        composingText = ""
        
        // Reset engine
        if let engine = engine {
            keymagic_engine_reset(engine)
        }
    }
    
    private func shouldCommit(keycode: UInt16, isProcessed: Bool, composingText: String) -> Bool {
        // If engine didn't process the key, commit
        if !isProcessed {
            return true
        }
        
        // Check special keys that trigger commit
        switch Int(keycode) {
        case kVK_Space:
            // Commit if composing text ends with space
            if !composingText.isEmpty {
                return composingText.last == " "
            }
            return false
            
        case kVK_Return,
             kVK_Tab,
             kVK_Escape:
            // Always commit for these keys
            return true
            
        default:
            // Don't commit for other keys
            return false
        }
    }
    
    private func updateMarkedText(_ text: String, client sender: (IMKTextInput & NSObjectProtocol)) {
        let client = sender
        
        let attributes: [NSAttributedString.Key: Any] = [
            .underlineStyle: NSUnderlineStyle.single.rawValue,
            .underlineColor: NSColor.systemBlue
        ]
        
        let markedText = NSAttributedString(string: text, attributes: attributes)
        // Use UTF-16 count for NSRange
        let utf16Count = text.utf16.count
        let selectionRange = NSRange(location: utf16Count, length: 0)
        let replacementRange = NSRange(location: NSNotFound, length: 0)
        
        client.setMarkedText(markedText, selectionRange: selectionRange, replacementRange: replacementRange)
        
        LOG_TEXT("Updated marked text", text)
        LOG_DEBUG("Cursor at \(utf16Count)")
    }
    
    private func commitText(_ text: String, client sender: (IMKTextInput & NSObjectProtocol)) {
        let client = sender
        
        LOG_TEXT("Attempting to commit marked text", text)
        
        client.insertText(text, replacementRange: NSRange(location: NSNotFound, length: 0))
        clearMarkedText(client: sender)
        
        LOG_TEXT("Committed marked text", text)
    }
    
    private func clearMarkedText(client sender: (IMKTextInput & NSObjectProtocol)) {
        let client = sender
        
        if !composingText.isEmpty {
            LOG_DEBUG("Cleared marked text")
        }
        client.setMarkedText("", selectionRange: NSRange(location: 0, length: 0), replacementRange: NSRange(location: NSNotFound, length: 0))
        composingText = ""
    }
    
    // MARK: - Process Detection
    
    private func getClientBundleIdentifier(_ client: (IMKTextInput & NSObjectProtocol)) -> String {
        // Get bundle identifier directly from client
        if let bundleId = client.bundleIdentifier() {
            LOG_DEBUG("Got bundle identifier from client: \(bundleId)")
            return bundleId
        }
        
        // Fallback: Use the frontmost application
        if let bundleId = NSWorkspace.shared.frontmostApplication?.bundleIdentifier {
            LOG_DEBUG("Using frontmost app bundle ID: \(bundleId)")
            return bundleId
        }
        
        LOG_DEBUG("Could not determine client bundle identifier")
        return "unknown"
    }
    
    /// Direct mode needs the caret position to replace the text before it.
    private func clientReportsCaret(_ client: IMKTextInput & NSObjectProtocol) -> Bool {
        return client.selectedRange().location != NSNotFound
    }
    
    /// Switches between direct mode and the composition fallback for apps that are set to
    /// direct mode. Switching back only happens when nothing is being composed, so marked
    /// text is never left behind.
    private func updateFallbackMode(client: IMKTextInput & NSObjectProtocol,
                                    engine: UnsafeMutablePointer<EngineHandle?>) {
        // Accessibility access taken away while typing here: composition from now on, as for a
        // field that starts without it (never a bare edit)
        if !useCompositionMode && !fieldUsesEdits && !KMConfiguration.shared.canUseKeyPresses {
            LOG_DEBUG("No Accessibility access any more - using composition mode")
            keymagic_engine_reset(engine)
            useCompositionMode = true
            compositionIsFallback = false
            return
        }
        if !useCompositionMode {
            if !clientReportsCaret(client) {
                LOG_DEBUG("Caret position unavailable - falling back to composition mode")
                // Text already typed is in the app, not in a preedit; start fresh.
                keymagic_engine_reset(engine)
                useCompositionMode = true
                compositionIsFallback = true
            }
        } else if compositionIsFallback && composingText.isEmpty && clientReportsCaret(client) {
            LOG_DEBUG("Caret position available again - back to direct mode")
            keymagic_engine_reset(engine)
            useCompositionMode = false
            compositionIsFallback = false
        }
    }
    
    private func checkTSMDocumentAccess(_ client: (IMKTextInput & NSObjectProtocol)) -> Bool {
        // Check if the client supports TSMDocumentAccess using the proper API
        let supportsAccess = client.supportsProperty(TSMDocumentPropertyTag(kTSMDocumentSupportDocumentAccessPropertyTag))
        
        if supportsAccess {
            LOG_DEBUG("Client supports TSMDocumentAccess property")
        } else {
            LOG_DEBUG("Client does not support TSMDocumentAccess")
        }
        
        // Also check other useful properties for debugging
        let supportsTextService = client.supportsProperty(TSMDocumentPropertyTag(kTSMDocumentTextServicePropertyTag))
        let supportsUnicode = client.supportsProperty(TSMDocumentPropertyTag(kTSMDocumentUnicodePropertyTag))
        
        LOG_DEBUG("Client TSM properties - Access: \(supportsAccess), TextService: \(supportsTextService), Unicode: \(supportsUnicode)")
        
        return supportsAccess
    }
    
    // MARK: - State Management
    
    override func activateServer(_ sender: Any!) {
        super.activateServer(sender)
        
        LOG_DEBUG("Focus in")
        
        guard let client = sender as? (IMKTextInput & NSObjectProtocol) else {
            // Reset engine state even if no valid client
            if let engine = engine {
                keymagic_engine_reset(engine)
            }
            return
        }
        
        // Detect client bundle ID and set input mode
        currentBundleId = getClientBundleIdentifier(client)
        compositionIsFallback = false
        useCompositionMode = KMConfiguration.shared.shouldUseCompositionMode(for: currentBundleId)
        stopPendingWork()
        flushPendingText(client: nil)  // the last client's went in at deactivateServer
        fieldUsesEdits = false
        fieldReadable = nil
        if !useCompositionMode && !KMConfiguration.shared.canUseKeyPresses {
            LOG_DEBUG("No Accessibility access - using composition mode")
            useCompositionMode = true  // not compositionIsFallback: that returns to direct mode
        }
        if !useCompositionMode && !clientReportsCaret(client) {
            LOG_DEBUG("Client doesn't report the caret position - using composition mode")
            useCompositionMode = true
            compositionIsFallback = true
        }
        supportsTSMDocumentAccess = checkTSMDocumentAccess(client)

        // No caret: maybe a grid's selected cell, whose editor opens with a key we won't get.
        // A text field focused while watching may be that editor (replayWatchedKey).
        if compositionIsFallback {
            watchKeys(in: currentBundleId, fresh: true)
            checkWatchedKeyUntil = nil
        } else {
            checkWatchedKeyUntil = Self.keyWatcher != nil && !useCompositionMode ? Date().addingTimeInterval(1.0) : nil
            Self.stopWatchingKeysSoon()
        }

        LOG_DEBUG("Activated for bundle: \(currentBundleId), mode: \(useCompositionMode ? "Composition" : "Direct"), TSMDocumentAccess: \(supportsTSMDocumentAccess)")
        
        // Reset engine state
        if let engine = engine {
            keymagic_engine_reset(engine)
        }
        
        // Clear any existing composition
        clearMarkedText(client: client)

        KMUpdateCheck.startIfDue()
    }
    
    override func deactivateServer(_ sender: Any!) {
        keyboardSwitcher.close(pick: false)
        // Stop queued key presses before flushing: focus has left this client, so nothing
        // should post CGEvents into the newly focused app.
        stopPendingWork()
        flushPendingText(client: sender as? (IMKTextInput & NSObjectProtocol))
        // What gets focus next may not take text, like a grid's next cell after Return. Keys
        // seen while this text field had focus aren't kept (they were typed here); keys seen
        // while a client with no caret had focus are (one may have opened the next field).
        watchKeys(in: currentBundleId, fresh: !compositionIsFallback)
        LOG_DEBUG("Focus out")

        guard let client = sender as? (IMKTextInput & NSObjectProtocol) else {
            // Still reset engine even without valid client
            if let engine = engine {
                keymagic_engine_reset(engine)
            }
            super.deactivateServer(sender)
            return
        }
        
        // Commit and reset if in composition mode
        if useCompositionMode {
            commitAndReset(client: client)
        } else if let engine = engine {
            // Just reset engine if nothing to commit
            keymagic_engine_reset(engine)
        }
        
        super.deactivateServer(sender)
    }
    
    override func commitComposition(_ sender: Any!) {
        LOG_DEBUG("Reset")

        guard let client = sender as? (IMKTextInput & NSObjectProtocol) else {
            // Still reset engine even without valid client
            if let engine = engine {
                keymagic_engine_reset(engine)
            }
            return
        }
        
        // Commit and reset if in composition mode
        if useCompositionMode {
            commitAndReset(client: client)
        } else if let engine = engine {
            // Just reset engine if nothing to commit
            keymagic_engine_reset(engine)
        }
    }
    
    override func cancelComposition() {
        LOG_DEBUG("Cancel composition")
        stopPendingWork()
        // In direct mode, text still marked or waiting behind key presses is text the user has
        // already typed (and its backspaces may be in): put it in rather than lose it. Only a
        // real composition is discarded.
        let client = self.client() as (IMKTextInput & NSObjectProtocol)?
        flushPendingText(client: client)
        if useCompositionMode, let client = client {
            clearMarkedText(client: client)
        }
        
        if let engine = engine {
            keymagic_engine_reset(engine)
        }
    }
    
    // MARK: - Keyboard Management
    
    private func setupConfigurationObserver() {
        configObserver = NotificationCenter.default.addObserver(
            forName: NSNotification.Name("KMConfigurationChanged"),
            object: nil,
            queue: .main
        ) { [weak self] _ in
            LOG_DEBUG("Config file changed, reloading keyboard")
            self?.clearMetadataCache()  // Clear cache when config changes
            self?.loadActiveKeyboard()
        }
        LOG_DEBUG("Config file monitoring enabled")
    }
    
    private func loadActiveKeyboard() {
        let config = KMConfiguration.shared
        
        // Get active keyboard ID from config
        guard let keyboardId = config.activeKeyboardId else {
            LOG_DEBUG("No active keyboard configured")
            return
        }
        
        // Skip if already loaded
        if keyboardId == currentKeyboardId {
            return
        }
        
        // Get keyboard file path
        guard let keyboardPath = config.getKeyboardPath(for: keyboardId) else {
            LOG_DEBUG("Keyboard file not found for ID: \(keyboardId)")
            return
        }
        
        // Load the keyboard
        if loadKeyboard(id: keyboardId, path: keyboardPath) {
            LOG_DEBUG("Successfully loaded keyboard: \(keyboardId) (\(keyboardPath))")
        } else {
            LOG_DEBUG("Failed to load keyboard: \(keyboardId)")
        }
    }
    
    func loadKeyboard(id: String, path: String) -> Bool {
        guard let engine = engine else { return false }
        
        let result = path.withCString { pathPtr in
            keymagic_engine_load_keyboard(engine, pathPtr)
        }
        
        if result == KeyMagicResult_Success {
            currentKeyboardPath = path
            currentKeyboardId = id
            return true
        }
        
        return false
    }
    
    func unloadKeyboard() {
        if let engine = engine {
            keymagic_engine_reset(engine)
        }
        currentKeyboardPath = nil
        currentKeyboardId = nil
        LOG_DEBUG("Keyboard unloaded")
    }
    
    // MARK: - Menu Support
    
    /// Keyboard metadata from KM2 file
    private struct KeyboardMetadata {
        let name: String?
        let description: String?
        let hotkey: String?
        let icon: NSImage?
    }
    
    /// Get metadata from a KM2 file with caching
    private func getMetadataFromKM2(id: String, path: String) -> KeyboardMetadata? {
        // Check cache first
        if let cached = metadataCache[id] {
            return cached
        }
        
        // Load from file
        guard let km2Handle = path.withCString({ keymagic_km2_load($0) }) else {
            return nil
        }
        defer { keymagic_km2_free(km2Handle) }
        
        var name: String?
        var description: String?
        var hotkey: String?
        
        // Get name
        if let namePtr = keymagic_km2_get_name(km2Handle) {
            name = String(cString: namePtr)
            keymagic_free_string(namePtr)
        }
        
        // Get description
        if let descPtr = keymagic_km2_get_description(km2Handle) {
            description = String(cString: descPtr)
            keymagic_free_string(descPtr)
        }
        
        // Get hotkey
        if let hotkeyPtr = keymagic_km2_get_hotkey(km2Handle) {
            hotkey = String(cString: hotkeyPtr)
            keymagic_free_string(hotkeyPtr)
        }
        
        // Get icon (PNG, BMP, JPEG or ICO data)
        var icon: NSImage?
        let iconSize = keymagic_km2_get_icon_data(km2Handle, nil, 0)
        if iconSize > 0 {
            var bytes = [UInt8](repeating: 0, count: iconSize)
            if keymagic_km2_get_icon_data(km2Handle, &bytes, iconSize) == iconSize {
                icon = NSImage(data: Data(bytes))
            }
        }

        let metadata = KeyboardMetadata(name: name, description: description, hotkey: hotkey, icon: icon)
        
        // Cache the result
        metadataCache[id] = metadata
        
        return metadata
    }
    
    /// Clear metadata cache (e.g., when keyboards are installed/uninstalled)
    private func clearMetadataCache() {
        metadataCache.removeAll()
    }
    
    override func menu() -> NSMenu! {
        LOG_DEBUG("Creating menu")
        let menu = NSMenu(title: "KeyMagic")
        
        // Load available keyboards from config
        let config = KMConfiguration.shared
        let keyboards = config.installedKeyboards
        LOG_DEBUG("Found \(keyboards.count) keyboards")
        
        // Add keyboards directly to the main menu
        if keyboards.isEmpty {
            let noKeyboardsItem = NSMenuItem(title: "No Keyboards Installed", action: nil, keyEquivalent: "")
            noKeyboardsItem.isEnabled = false
            menu.addItem(noKeyboardsItem)
        } else {
            for (index, keyboard) in keyboards.enumerated() {
                guard let id = keyboard["id"] else { continue }
                
                var displayName = keyboard["name"] ?? id
                var hotkeyString = keyboard["hotkey"]
                var description: String?
                var hotkeyFromKM2 = false
                
                // Get metadata from KM2 file if available
                if let keyboardPath = KMConfiguration.shared.getKeyboardPath(for: id),
                   let metadata = getMetadataFromKM2(id: id, path: keyboardPath) {
                    // Use name from KM2 if not in config
                    if keyboard["name"] == nil, let km2Name = metadata.name {
                        displayName = km2Name
                    }
                    
                    // Consistent with IBus logic:
                    // - nil hotkey in config: try KM2
                    // - empty string in config: user disabled hotkey
                    // - non-empty string in config: use it
                    if hotkeyString == nil, let km2Hotkey = metadata.hotkey, !km2Hotkey.isEmpty {
                        // Hotkey not set in config - use KM2 if available
                        hotkeyString = km2Hotkey
                        hotkeyFromKM2 = true
                        LOG_DEBUG("Got hotkey from KM2 file for \(displayName): \(km2Hotkey)")
                    } else if let hotkey = hotkeyString, hotkey.isEmpty {
                        // Empty string means user explicitly disabled hotkey
                        LOG_DEBUG("Hotkey explicitly disabled for \(displayName)")
                        hotkeyString = nil  // Clear it to prevent registration
                    }
                    // else: non-empty hotkeyString from config is used as-is
                    
                    // Get description for tooltip
                    description = metadata.description
                }
                
                LOG_DEBUG("Adding keyboard menu item: \(displayName) (id: \(id))")
                
                let menuItem = NSMenuItem(title: displayName, action: #selector(selectionChanged(_:)), keyEquivalent: "")
                menuItem.target = self
                menuItem.representedObject = id
                menuItem.tag = index
                menuItem.isEnabled = true
                
                // Set hotkey if available (already filtered out empty strings above)
                if let hotkeyStr = hotkeyString,
                   let hotkey = MacHotkey.parse(hotkeyStr) {
                    LOG_DEBUG("Setting hotkey for \(displayName): \(hotkey.debugDescription)" + (hotkeyFromKM2 ? " [from KM2]" : ""))
                    hotkey.applyTo(menuItem)
                }
                
                // Set tooltip with description if available
                if let desc = description {
                    menuItem.toolTip = desc
                }
                
                // Check current keyboard
                if id == currentKeyboardId {
                    menuItem.state = .on
                }
                
                menu.addItem(menuItem)
            }
        }
        
        // Next/previous keyboard, with their hotkeys when set
        if keyboards.count > 1 {
            menu.addItem(NSMenuItem.separator())
            for (title, direction, hotkeyString) in [
                ("Next Keyboard", "next", config.nextKeyboardHotkey),
                ("Previous Keyboard", "previous", config.previousKeyboardHotkey),
            ] {
                // No key equivalent here: the input method watches these keys
                // itself, so holding the modifiers can show the keyboard list.
                let item = NSMenuItem(title: title, action: #selector(switchKeyboardInOrder(_:)), keyEquivalent: "")
                item.target = self
                item.representedObject = direction
                if let hotkeyString = hotkeyString, let hotkey = MacHotkey.parse(hotkeyString) {
                    item.toolTip = hotkey.debugDescription
                }
                menu.addItem(item)
            }
        }

        menu.addItem(NSMenuItem.separator())
        
        // Add preferences item
        let preferencesItem = NSMenuItem(title: "Open KeyMagic...", action: #selector(showKeyMagicPreferences), keyEquivalent: "")
        preferencesItem.target = self
        menu.addItem(preferencesItem)
        
        return menu
    }
    
    @objc private func selectionChanged(_ sender: Any) {
        LOG_DEBUG("selectionChanged called with sender: \(type(of: sender))")
        
        // IMK passes a dictionary with the menu item
        guard let dict = sender as? [String: Any],
              let menuItem = dict["IMKCommandMenuItem"] as? NSMenuItem else {
            LOG_DEBUG("Could not get menu item from sender")
            return
        }
        
        // Get the keyboard ID from representedObject
        guard let keyboardId = menuItem.representedObject as? String else {
            LOG_DEBUG("No keyboard ID in menu item")
            return
        }
        
        LOG_DEBUG("Selected keyboard ID: \(keyboardId)")
        selectKeyboardById(keyboardId)
    }
    
    // MARK: - Next/previous keyboard hotkeys and the keyboard list

    private let keyboardSwitcher = KMKeyboardSwitcher()
    /// The keyboard before the first press of a next/previous hotkey, for Esc.
    private var switchOrigin: String?
    private static let hotkeyModifiers: NSEvent.ModifierFlags = [.control, .option, .shift, .command]

    /// Modifier changes too, so releasing a hotkey's modifiers can pick from
    /// the keyboard list.
    override func recognizedEvents(_ sender: Any!) -> Int {
        let mask: NSEvent.EventTypeMask = [.keyDown, .keyUp, .flagsChanged, .leftMouseDown]
        return Int(mask.rawValue)
    }

    private func hotkeyMatches(_ hotkeyString: String?, _ event: NSEvent) -> Bool {
        guard let hotkeyString = hotkeyString, let hotkey = MacHotkey.parse(hotkeyString),
              let virtualKey = event.keyCode.toVirtualKey else { return false }
        return virtualKey.rawValue == hotkey.virtualKeyCode
            && event.modifierFlags.intersection(Self.hotkeyModifiers) == hotkey.modifierMask.intersection(Self.hotkeyModifiers)
    }

    /// Handle the next/previous keyboard hotkeys and the keyboard list.
    /// Returns nil when the event isn't for them.
    private func handleKeyboardSwitching(_ event: NSEvent, client sender: Any!) -> Bool? {
        if event.type == .flagsChanged {
            guard keyboardSwitcher.isOpen else { return nil }
            // Releasing any of the hotkey's modifiers picks the highlighted keyboard
            let held = event.modifierFlags.intersection(Self.hotkeyModifiers)
            let shown = keyboardSwitcher.isShown
            if !held.isSuperset(of: keyboardSwitcher.modifiers),
               let picked = keyboardSwitcher.close(pick: true), !shown {
                // Already switched on the key press. The list showed the
                // choice if it appeared; otherwise show the notice now.
                showKeyboardSwitchNotification(keyboardId: picked)
            }
            return false
        }
        guard event.type == .keyDown else { return nil }

        let config = KMConfiguration.shared
        let step: Int
        if hotkeyMatches(config.nextKeyboardHotkey, event) {
            step = 1
        } else if hotkeyMatches(config.previousKeyboardHotkey, event) {
            step = -1
        } else {
            if keyboardSwitcher.isOpen {
                if event.keyCode == UInt16(kVK_Escape) {
                    // Back to the keyboard from before the first press
                    keyboardSwitcher.close(pick: false)
                    if let origin = switchOrigin, origin != currentKeyboardId {
                        selectKeyboardById(origin, notify: false)
                    }
                    return true
                }
                // Any other key keeps the highlighted keyboard, then types
                let shown = keyboardSwitcher.isShown
                if let picked = keyboardSwitcher.close(pick: true), !shown {
                    showKeyboardSwitchNotification(keyboardId: picked)
                }
            }
            return nil
        }

        let modifiers = event.modifierFlags.intersection(Self.hotkeyModifiers)
        let order = config.switchingOrder
        if modifiers.isEmpty {
            // Nothing to hold (an F-key): switch straight away
            if let target = keyboardInOrder(order, step: step) {
                selectKeyboardById(target)
            }
            return true
        }

        // Commit typing before the list opens
        if !keyboardSwitcher.isOpen {
            switchOrigin = currentKeyboardId
            if useCompositionMode, let client = sender as? (IMKTextInput & NSObjectProtocol) {
                commitAndReset(client: client)
            } else if let engine = engine {
                keymagic_engine_reset(engine)
            }
        }
        keyboardSwitcher.step(step, items: {
            order.map { id in
                var icon: NSImage?
                if let path = config.getKeyboardPath(for: id) {
                    icon = getMetadataFromKM2(id: id, path: path)?.icon
                }
                return KMKeyboardSwitcher.Item(id: id, name: config.keyboardName(for: id) ?? id, icon: icon)
            }
        }, currentId: currentKeyboardId, modifiers: modifiers, caret: caretRect(sender))

        // Switch right away; the list (shown after a short delay while the
        // modifiers are held) only shows where you are.
        if let target = keyboardSwitcher.highlightedId, target != currentKeyboardId {
            selectKeyboardById(target, notify: false)
        }
        return true
    }

    private func keyboardInOrder(_ order: [String], step: Int) -> String? {
        guard !order.isEmpty else { return nil }
        if let current = currentKeyboardId, let index = order.firstIndex(of: current) {
            return order[((index + step) % order.count + order.count) % order.count]
        }
        return step > 0 ? order.first : order.last
    }

    /// The text cursor's rectangle on screen, if the app reports it.
    private func caretRect(_ sender: Any!) -> NSRect? {
        guard let client = sender as? (IMKTextInput & NSObjectProtocol) else { return nil }
        let selection = client.selectedRange()
        let index = selection.location == NSNotFound ? 0 : selection.location
        var rect = NSRect.zero
        _ = client.attributes(forCharacterIndex: index, lineHeightRectangle: &rect)
        return rect == .zero ? nil : rect
    }

    /// Switch to the next or previous enabled keyboard, by name order,
    /// wrapping around at either end.
    @objc private func switchKeyboardInOrder(_ sender: Any) {
        guard let dict = sender as? [String: Any],
              let menuItem = dict["IMKCommandMenuItem"] as? NSMenuItem,
              let direction = menuItem.representedObject as? String else {
            LOG_DEBUG("Could not get the direction from the menu item")
            return
        }
        let step = direction == "previous" ? -1 : 1
        if let target = keyboardInOrder(KMConfiguration.shared.switchingOrder, step: step) {
            LOG_DEBUG("Switching to the \(direction) keyboard: \(target)")
            selectKeyboardById(target)
        }
    }

    private func selectKeyboardById(_ keyboardId: String, notify: Bool = true) {
        // Commit any ongoing composition before switching keyboards
        if useCompositionMode, let currentClient = client() {
            LOG_DEBUG("Committing composition before keyboard switch")
            commitAndReset(client: currentClient)
        } else if let engine = engine {
            // Just reset engine if not in composition mode
            LOG_DEBUG("Resetting engine before keyboard switch (direct mode)")
            keymagic_engine_reset(engine)
        }
        
        // Update configuration
        let config = KMConfiguration.shared
        if let keyboardPath = config.getKeyboardPath(for: keyboardId) {
            if loadKeyboard(id: keyboardId, path: keyboardPath) {
                LOG_DEBUG("Switched to keyboard: \(keyboardId)")
                
                // Save the active keyboard to config
                config.setActiveKeyboard(keyboardId)
                
                // Show notification
                if notify {
                    showKeyboardSwitchNotification(keyboardId: keyboardId)
                }
            }
        }
    }
    
    
    private func showKeyboardSwitchNotification(keyboardId: String) {
        guard KMConfiguration.shared.showSwitchNotice else { return }
        // Get keyboard name for display
        var keyboardName = keyboardId
        
        // The name the KeyMagic app shows, else the KM2 file's
        var icon: NSImage?
        if let configName = KMConfiguration.shared.keyboardName(for: keyboardId) {
            keyboardName = configName
        }
        if let keyboardPath = KMConfiguration.shared.getKeyboardPath(for: keyboardId),
           let metadata = getMetadataFromKM2(id: keyboardId, path: keyboardPath) {
            if KMConfiguration.shared.keyboardName(for: keyboardId) == nil, let name = metadata.name {
                keyboardName = name
            }
            icon = metadata.icon
        }

        KMSwitchNotice.shared.show(keyboardName, icon: icon, caret: caretRect(client()))
    }
    
    @objc private func showKeyMagicPreferences() {
        // Launch the GUI application
        if #available(macOS 11.0, *) {
            if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "net.keymagic.KeyMagic3") {
                let config = NSWorkspace.OpenConfiguration()
                NSWorkspace.shared.openApplication(at: url, configuration: config) { _, _ in }
            }
        } else {
            // Fallback for older macOS versions
            NSWorkspace.shared.launchApplication(withBundleIdentifier: "net.keymagic.KeyMagic3", 
                                               options: .default, 
                                               additionalEventParamDescriptor: nil, 
                                               launchIdentifier: nil)
        }
    }
}