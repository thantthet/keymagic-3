import AppKit

/// Starts the KeyMagic configurator in the background once a day so it can check for
/// updates. The configurator does the check itself and shows a window only when there
/// is a newer version; this only decides when to start it.
///
/// It reads `check_for_updates` and `last_update_check` (milliseconds since the Unix
/// epoch, as a string) from the shared config, which the configurator writes after
/// each successful check.
enum KMUpdateCheck {
    private static let configuratorBundleId = "net.keymagic.KeyMagic3"
    private static let checkFlag = "--check-for-updates"
    private static let checkInterval: TimeInterval = 24 * 60 * 60
    /// Don't look at the config more often than this, however often focus changes.
    private static let throttle: TimeInterval = 60 * 60

    private static var lastLook: Date?

    /// Called when the input method gains focus. Cheap when nothing is due.
    static func startIfDue() {
        let now = Date()
        if let lastLook = lastLook, now.timeIntervalSince(lastLook) < throttle {
            return
        }
        lastLook = now

        guard isDue(now: now) else { return }

        // An open configurator checks by itself every hour.
        if !NSRunningApplication.runningApplications(withBundleIdentifier: configuratorBundleId).isEmpty {
            return
        }
        guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: configuratorBundleId) else {
            NSLog("KeyMagic: Configurator not found; skipping the update check")
            return
        }

        let configuration = NSWorkspace.OpenConfiguration()
        configuration.arguments = [checkFlag]
        configuration.activates = false
        configuration.addsToRecentItems = false
        NSWorkspace.shared.openApplication(at: url, configuration: configuration) { _, error in
            if let error = error {
                NSLog("KeyMagic: Couldn't start the update check: \(error)")
            }
        }
    }

    private static func isDue(now: Date) -> Bool {
        let general = KMConfiguration.shared.readGeneralSettings()
        guard general.checkForUpdates else { return false }
        guard let value = general.lastUpdateCheck,
              let ms = Double(value.trimmingCharacters(in: .whitespaces)) else {
            return true
        }
        let lastCheck = Date(timeIntervalSince1970: ms / 1000)
        // A time in the future means the clock was set back; check rather than wait.
        return lastCheck > now || now.timeIntervalSince(lastCheck) >= checkInterval
    }
}
