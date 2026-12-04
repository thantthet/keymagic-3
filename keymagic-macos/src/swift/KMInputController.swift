//
//  KMInputController.swift
//  KeyMagic
//
//  Input controller for KeyMagic IMK implementation
//

import InputMethodKit
import Foundation
import Carbon.HIToolbox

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
            
            if keycode == kVK_Delete, !useCompositionMode {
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
        
        // Synchronize engine state with client text before processing in direct mode
        if !useCompositionMode {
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
                
                // Reset engine for special keys that weren't processed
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
        
        // Handle text replacement (delete + insert)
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
        if !useCompositionMode && !clientReportsCaret(client) {
            LOG_DEBUG("Client doesn't report the caret position - using composition mode")
            useCompositionMode = true
            compositionIsFallback = true
        }
        supportsTSMDocumentAccess = checkTSMDocumentAccess(client)
        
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
        if let client = client() {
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
        let mask: NSEvent.EventTypeMask = [.keyDown, .keyUp, .flagsChanged]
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