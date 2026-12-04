import Foundation

/// KeyMagic configuration management for macOS IMK
/// Reads configuration from the same location as GUI: ~/Library/Preferences/net.keymagic/config.plist
public class KMConfiguration {
    // Pure Swift structs with Codable for automatic serialization
    private struct Config: Codable {
        var general: GeneralConfig
        var keyboards: KeyboardsConfig
        var compositionMode: CompositionModeConfig?
        var directMode: DirectModeConfig?
        
        private enum CodingKeys: String, CodingKey {
            case general
            case keyboards
            case compositionMode = "composition_mode"
            case directMode = "direct_mode"
        }
    }
    
    private struct GeneralConfig: Codable {
        var startWithSystem: Bool
        var checkForUpdates: Bool
        var lastUpdateCheck: String?
        var lastScannedVersion: String?
        var updateRemindAfter: String?
        // Hotkeys that switch to the next or previous keyboard; nil or "" is off.
        var nextKeyboardHotkey: String?
        var previousKeyboardHotkey: String?
        // Show which keyboard was switched to; nil means yes
        var showSwitchNotice: Bool?
        
        private enum CodingKeys: String, CodingKey {
            case startWithSystem = "start_with_system"
            case checkForUpdates = "check_for_updates"
            case lastUpdateCheck = "last_update_check"
            case lastScannedVersion = "last_scanned_version"
            case updateRemindAfter = "update_remind_after"
            case nextKeyboardHotkey = "next_keyboard_hotkey"
            case previousKeyboardHotkey = "previous_keyboard_hotkey"
            case showSwitchNotice = "show_switch_notice"
        }
    }
    
    private struct KeyboardsConfig: Codable {
        var active: String?
        var lastUsed: [String]
        var installed: [InstalledKeyboard]
        
        private enum CodingKeys: String, CodingKey {
            case active
            case lastUsed = "last_used"
            case installed
        }
    }
    
    private struct InstalledKeyboard: Codable {
        var id: String
        var name: String
        var filename: String
        var hotkey: String?
        var hash: String
        var enabled: Bool = true

        // Default `enabled` to true when the key is missing (backward-compat
        // with configs written before the GUI exposed the toggle).
        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            id = try container.decode(String.self, forKey: .id)
            name = try container.decode(String.self, forKey: .name)
            filename = try container.decode(String.self, forKey: .filename)
            hotkey = try container.decodeIfPresent(String.self, forKey: .hotkey)
            hash = try container.decode(String.self, forKey: .hash)
            enabled = try container.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
        }
    }
    
    private struct CompositionModeConfig: Codable {
        var enabledHosts: [String]
        
        private enum CodingKeys: String, CodingKey {
            case enabledHosts = "enabled_hosts"
        }
    }
    
    private struct DirectModeConfig: Codable {
        var enabledHosts: [String]
        
        private enum CodingKeys: String, CodingKey {
            case enabledHosts = "enabled_hosts"
        }
    }
    
    /// Apps that use composition mode by default. Terminals report a caret position but
    /// don't let an input method replace the text before it, so direct mode breaks there.
    static let defaultCompositionHosts = [
        "com.apple.Terminal",
        "com.googlecode.iterm2",
        "com.mitchellh.ghostty",
        "dev.warp.Warp-Stable",
        "net.kovidgoyal.kitty",
        "org.alacritty",
        "com.github.wez.wezterm",
        "co.zeit.hyper",
    ]
    
    // MARK: - Singleton
    public static let shared = KMConfiguration()
    
    // MARK: - Properties
    private let configDir: URL
    private let dataDir: URL
    private let keyboardsDir: URL
    private let configPath: URL
    private var config: Config?
    
    // MARK: - Public Properties
    public var activeKeyboardId: String? {
        return config?.keyboards.active
    }
    
    public var installedKeyboards: [[String: String]] {
        guard let keyboards = config?.keyboards.installed else { return [] }
        return keyboards.compactMap { keyboard in
            // Hide disabled keyboards from the IMK menu and hotkey registration
            guard keyboard.enabled else { return nil }
            var dict = [
                "id": keyboard.id,
                "name": keyboard.name,
                "filename": keyboard.filename,
                "hash": keyboard.hash
            ]
            if let hotkey = keyboard.hotkey {
                dict["hotkey"] = hotkey
            }
            return dict
        }
    }
    
    /// Whether to show which keyboard was switched to (on unless turned off).
    public var showSwitchNotice: Bool {
        return config?.general.showSwitchNotice ?? true
    }

    /// The next/previous keyboard hotkeys, or nil when they're off.
    public var nextKeyboardHotkey: String? {
        return config?.general.nextKeyboardHotkey.flatMap { $0.isEmpty ? nil : $0 }
    }

    public var previousKeyboardHotkey: String? {
        return config?.general.previousKeyboardHotkey.flatMap { $0.isEmpty ? nil : $0 }
    }

    /// A keyboard's display name from the config.
    public func keyboardName(for id: String) -> String? {
        return config?.keyboards.installed.first { $0.id == id }?.name
    }

    /// Enabled keyboard IDs in the order next/previous switching follows: by
    /// name, like the keyboard list in the KeyMagic app.
    public var switchingOrder: [String] {
        guard let keyboards = config?.keyboards.installed else { return [] }
        return keyboards
            .filter { $0.enabled }
            .sorted {
                let order = $0.name.localizedCaseInsensitiveCompare($1.name)
                return order == .orderedSame ? $0.id < $1.id : order == .orderedAscending
            }
            .map { $0.id }
    }

    // MARK: - Composition Mode Management
    /// Apps use direct mode unless their bundle ID is in the composition mode list
    /// (the same rule as on Windows). The old `direct_mode` list is no longer used.
    public func shouldUseCompositionMode(for bundleId: String) -> Bool {
        guard let compositionMode = config?.compositionMode else {
            return false
        }
        
        // Check if the bundle ID is in the enabled list (case-insensitive)
        let lowercaseBundleId = bundleId.lowercased()
        return compositionMode.enabledHosts.contains { enabledHost in
            enabledHost.lowercased() == lowercaseBundleId
        }
    }
    
    // MARK: - Initialization
    private init() {
        // Setup directories following GUI convention
        let libraryDir = FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask).first!
        
        // Config: ~/Library/Preferences/net.keymagic/
        self.configDir = libraryDir.appendingPathComponent("Preferences/net.keymagic")
        self.configPath = configDir.appendingPathComponent("config.plist")
        
        // Data: ~/Library/Application Support/KeyMagic/
        self.dataDir = libraryDir.appendingPathComponent("Application Support/KeyMagic")
        self.keyboardsDir = dataDir.appendingPathComponent("Keyboards")
        
        
        // Create directories if needed
        createDirectoriesIfNeeded()
        
        // Load initial config
        loadConfig()
        
        // Monitor config file changes
        startMonitoringConfigChanges()
    }
    
    // MARK: - Directory Management
    private func createDirectoriesIfNeeded() {
        do {
            try FileManager.default.createDirectory(at: configDir, withIntermediateDirectories: true)
            try FileManager.default.createDirectory(at: dataDir, withIntermediateDirectories: true)
            try FileManager.default.createDirectory(at: keyboardsDir, withIntermediateDirectories: true)
        } catch {
            NSLog("KeyMagic: Failed to create directories: \(error)")
        }
    }
    
    // MARK: - Configuration Loading
    public func loadConfig() {
        if FileManager.default.fileExists(atPath: configPath.path) {
            do {
                let data = try Data(contentsOf: configPath)
                let decoder = PropertyListDecoder()
                config = try decoder.decode(Config.self, from: data)
                migrateToDirectModeDefault()
                NSLog("KeyMagic: Loaded config with active keyboard: \(activeKeyboardId ?? "none")")
            } catch {
                NSLog("KeyMagic: Failed to load config: \(error)")
                createDefaultConfig()
            }
        } else {
            // Create default config if it doesn't exist
            createDefaultConfig()
        }
    }
    
    /// Configs from before direct mode became the default list the apps that used direct
    /// mode. Give them the default composition list and clear the old list, so this runs once
    /// and later edits to the composition list are kept.
    private func migrateToDirectModeDefault() {
        guard var current = config,
              let oldDirectHosts = current.directMode?.enabledHosts, !oldDirectHosts.isEmpty else {
            return
        }
        var hosts = current.compositionMode?.enabledHosts ?? []
        for host in KMConfiguration.defaultCompositionHosts
            where !hosts.contains(where: { $0.lowercased() == host.lowercased() }) {
            hosts.append(host)
        }
        current.compositionMode = CompositionModeConfig(enabledHosts: hosts)
        current.directMode = DirectModeConfig(enabledHosts: [])
        config = current
        NSLog("KeyMagic: Migrated config to direct mode by default")
        saveConfig()
    }
    
    private func saveConfig() {
        guard let config = config else { return }
        
        do {
            let encoder = PropertyListEncoder()
            encoder.outputFormat = .binary
            let data = try encoder.encode(config)
            try data.write(to: configPath)
        } catch {
            NSLog("KeyMagic: Failed to save config: \(error)")
        }
    }
    
    private func createDefaultConfig() {
        config = Config(
            general: GeneralConfig(
                startWithSystem: false,
                checkForUpdates: true,
                lastUpdateCheck: nil,
                lastScannedVersion: nil,
                updateRemindAfter: nil
            ),
            keyboards: KeyboardsConfig(
                active: nil,
                lastUsed: [],
                installed: []
            ),
            compositionMode: CompositionModeConfig(
                enabledHosts: KMConfiguration.defaultCompositionHosts
            ),
            directMode: DirectModeConfig(
                enabledHosts: []
            )
        )
        saveConfig()
    }
    
    // MARK: - Update Check

    private struct GeneralOnly: Decodable {
        var general: GeneralConfig
    }

    /// Whether automatic update checks are on and when the last one ran, read fresh from
    /// disk because the configurator writes them while this process keeps its own copy.
    public func readGeneralSettings() -> (checkForUpdates: Bool, lastUpdateCheck: String?) {
        guard let data = try? Data(contentsOf: configPath),
              let decoded = try? PropertyListDecoder().decode(GeneralOnly.self, from: data) else {
            return (true, nil)
        }
        return (decoded.general.checkForUpdates, decoded.general.lastUpdateCheck)
    }

    // MARK: - Keyboard File Management
    public func getKeyboardPath(for keyboardId: String) -> String? {
        // First check if there's a matching installed keyboard
        if let keyboard = config?.keyboards.installed.first(where: { $0.id == keyboardId }) {
            let path = keyboardsDir.appendingPathComponent(keyboard.filename).path
            if FileManager.default.fileExists(atPath: path) {
                return path
            }
        }
        
        // Try direct match: keyboardId.km2
        let directPath = keyboardsDir.appendingPathComponent("\(keyboardId).km2").path
        if FileManager.default.fileExists(atPath: directPath) {
            return directPath
        }
        
        // Search through all .km2 files
        do {
            let files = try FileManager.default.contentsOfDirectory(at: keyboardsDir, 
                                                                   includingPropertiesForKeys: nil)
            for file in files where file.pathExtension == "km2" {
                let basename = file.deletingPathExtension().lastPathComponent
                if basename == keyboardId {
                    return file.path
                }
            }
        } catch {
            NSLog("KeyMagic: Failed to search keyboards directory: \(error)")
        }
        
        return nil
    }
    
    public func getAllKeyboardFiles() -> [String] {
        do {
            let files = try FileManager.default.contentsOfDirectory(at: keyboardsDir,
                                                                   includingPropertiesForKeys: nil)
            return files
                .filter { $0.pathExtension == "km2" }
                .map { $0.path }
        } catch {
            NSLog("KeyMagic: Failed to list keyboard files: \(error)")
            return []
        }
    }
    
    // MARK: - Active Keyboard Management
    public func setActiveKeyboard(_ keyboardId: String) {
        guard var config = config else { return }
        
        // Update active keyboard
        config.keyboards.active = keyboardId
        
        // Update last used list
        if !config.keyboards.lastUsed.contains(keyboardId) {
            config.keyboards.lastUsed.insert(keyboardId, at: 0)
            // Keep only last 5 keyboards
            if config.keyboards.lastUsed.count > 5 {
                config.keyboards.lastUsed = Array(config.keyboards.lastUsed.prefix(5))
            }
        }
        
        // Save updated config
        self.config = config
        saveConfig()
        
        NSLog("KeyMagic: Set active keyboard to: \(keyboardId)")
    }
    
    // MARK: - Config File Monitoring
    private var configMonitor: DispatchSourceFileSystemObject?
    
    private func startMonitoringConfigChanges() {
        let fd = open(configPath.path, O_EVTONLY)
        guard fd >= 0 else { return }
        
        configMonitor = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: fd,
            eventMask: [.write, .rename],
            queue: .main
        )
        
        configMonitor?.setEventHandler { [weak self] in
            NSLog("KeyMagic: Config file changed, reloading...")
            self?.loadConfig()
            
            // Post notification for other components
            NotificationCenter.default.post(
                name: NSNotification.Name("KMConfigurationChanged"),
                object: nil
            )
        }
        
        configMonitor?.setCancelHandler {
            close(fd)
        }
        
        configMonitor?.resume()
    }
}