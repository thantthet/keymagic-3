import Cocoa

// The keyboard list (shown while a next/previous keyboard hotkey's modifiers
// are held) and the switch notice. Each has two styles: compact, under the
// text cursor, like macOS's own input source indicator; or a HUD in the
// middle of the screen when the app doesn't say where its cursor is.

/// Shared drawing helpers.
enum KMHUD {
    /// A borderless, click-through panel with the dark HUD material.
    static func makePanel(size: NSSize, cornerRadius: CGFloat) -> (NSPanel, NSVisualEffectView) {
        let panel = NSPanel(contentRect: NSRect(origin: .zero, size: size),
                            styleMask: [.borderless, .nonactivatingPanel],
                            backing: .buffered, defer: true)
        panel.level = .popUpMenu
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.collectionBehavior = [.canJoinAllSpaces, .transient, .ignoresCycle]

        let background = NSVisualEffectView(frame: NSRect(origin: .zero, size: size))
        background.material = .hudWindow
        background.blendingMode = .behindWindow
        background.state = .active
        background.appearance = NSAppearance(named: .vibrantDark)
        background.wantsLayer = true
        background.layer?.cornerRadius = cornerRadius
        background.layer?.masksToBounds = true
        panel.contentView = background
        return (panel, background)
    }

    /// The keyboard's icon, or the system keyboard symbol.
    static func iconView(_ icon: NSImage?, frame: NSRect, symbolSize: CGFloat) -> NSImageView {
        let view = NSImageView(frame: frame)
        view.imageScaling = .scaleProportionallyUpOrDown
        if let icon = icon {
            view.image = icon
        } else if #available(macOS 11.0, *),
                  let symbol = NSImage(systemSymbolName: "keyboard", accessibilityDescription: nil) {
            view.image = symbol.withSymbolConfiguration(.init(pointSize: symbolSize, weight: .regular))
            view.contentTintColor = .white
        }
        return view
    }

    static func screen(containing point: NSPoint) -> NSScreen? {
        NSScreen.screens.first { NSMouseInRect(point, $0.frame, false) } ?? NSScreen.main
    }

    /// The text cursor's rectangle if it's usable: on a screen and not empty.
    /// Some apps report nothing, or the corner of the window.
    static func usableCaret(_ rect: NSRect?) -> NSRect? {
        guard let rect = rect, rect.height > 0, rect != .zero else { return nil }
        guard let screen = NSScreen.screens.first(where: { $0.frame.intersects(rect) }) else { return nil }
        // A rectangle at the very bottom-left of the screen means "unknown"
        if rect.origin.x <= screen.frame.minX + 1 && rect.origin.y <= screen.frame.minY + 1 { return nil }
        return rect
    }

    /// Just below the cursor, or above it when there's no room below.
    static func origin(for size: NSSize, below caret: NSRect) -> NSPoint {
        let visible = screen(containing: NSPoint(x: caret.midX, y: caret.midY))?.visibleFrame
            ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        var point = NSPoint(x: caret.minX - 8, y: caret.minY - size.height - 6)
        if point.y < visible.minY + 4 {
            point.y = caret.maxY + 6
        }
        point.x = min(max(point.x, visible.minX + 4), visible.maxX - size.width - 4)
        point.y = min(max(point.y, visible.minY + 4), visible.maxY - size.height - 4)
        return point
    }

    /// Centred on the screen with the mouse.
    static func centred(_ size: NSSize) -> NSPoint {
        let frame = screen(containing: NSEvent.mouseLocation)?.frame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        return NSPoint(x: frame.midX - size.width / 2, y: frame.midY - size.height / 2)
    }
}

/// The keyboard list shown while the modifiers of a next/previous keyboard
/// hotkey are held. Releasing the modifiers picks the highlighted keyboard.
final class KMKeyboardSwitcher {
    struct Item {
        let id: String
        let name: String
        var icon: NSImage? = nil
    }

    private(set) var items: [Item] = []
    private(set) var index = 0
    /// The hotkey's modifiers; releasing any of them picks the highlighted keyboard.
    private(set) var modifiers: NSEvent.ModifierFlags = []
    var isOpen: Bool { !items.isEmpty }
    /// The list is on screen (a quick press closes it before it appears).
    var isShown: Bool { panel != nil }
    /// The highlighted keyboard, while the list is open.
    var highlightedId: String? { isOpen && index >= 0 && index < items.count ? items[index].id : nil }

    private var panel: NSPanel?
    private var cells: [NSView] = []
    private var nameLabel: NSTextField?
    private var showWork: DispatchWorkItem?
    private var caret: NSRect?
    private var watchTimer: Timer?

    /// Open the list, or move the highlight if it's open. The list appears a
    /// moment later, so a quick press just switches.
    func step(_ step: Int, items newItems: () -> [Item], currentId: String?,
              modifiers: NSEvent.ModifierFlags, caret: NSRect?) {
        if !isOpen {
            items = newItems()
            guard !items.isEmpty else { return }
            self.modifiers = modifiers
            self.caret = KMHUD.usableCaret(caret)
            if let current = currentId, let i = items.firstIndex(where: { $0.id == current }) {
                index = i
            } else {
                index = step > 0 ? -1 : items.count
            }
            index = (index + step + items.count) % items.count
            let work = DispatchWorkItem { [weak self] in self?.show() }
            showWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.4, execute: work)
            return
        }
        index = ((index + step) % items.count + items.count) % items.count
        showWork?.cancel()
        showWork = nil
        show()
    }

    /// Close the list and return the highlighted keyboard ID if picking.
    @discardableResult
    func close(pick: Bool) -> String? {
        let picked = pick && isOpen && index >= 0 && index < items.count ? items[index].id : nil
        showWork?.cancel()
        showWork = nil
        watchTimer?.invalidate()
        watchTimer = nil
        panel?.orderOut(nil)
        panel = nil
        cells = []
        nameLabel = nil
        items = []
        return picked
    }

    // MARK: - Drawing

    private func show() {
        guard isOpen else { return }
        if panel == nil {
            if let caret = caret { buildStrip(below: caret) } else { buildList() }
        }
        for (i, cell) in cells.enumerated() {
            let selected = i == index
            cell.layer?.backgroundColor = selected ? NSColor.controlAccentColor.cgColor : NSColor.clear.cgColor
            for case let label as NSTextField in cell.subviews {
                label.textColor = selected ? .white : NSColor(white: 1, alpha: 0.85)
            }
        }
        nameLabel?.stringValue = items[index].name
        panel?.orderFrontRegardless()

        // If focus moves to another app while the hotkey is held, the input
        // method never sees the modifiers go up. The keyboard is already
        // switched, so just put the list away.
        if watchTimer == nil {
            watchTimer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
                guard let self = self else { return }
                if !NSEvent.modifierFlags.isSuperset(of: self.modifiers) {
                    self.close(pick: false)
                }
            }
        }
    }

    // Centred: one row per keyboard, icon and name.
    private static let rowHeight: CGFloat = 40
    private static let rowIcon: CGFloat = 26
    private static let padding: CGFloat = 8

    private func buildList() {
        let pad = Self.padding
        let font = NSFont.systemFont(ofSize: 15, weight: .medium)
        let textWidth = items
            .map { ($0.name as NSString).size(withAttributes: [.font: font]).width }
            .max() ?? 100
        let width = min(max(textWidth + Self.rowIcon + 52 + pad * 2, 240), 460)
        let height = CGFloat(items.count) * Self.rowHeight + pad * 2
        let (panel, background) = KMHUD.makePanel(size: NSSize(width: width, height: height), cornerRadius: 16)

        cells = items.enumerated().map { i, item in
            let y = height - pad - CGFloat(i + 1) * Self.rowHeight
            let row = NSView(frame: NSRect(x: pad, y: y, width: width - pad * 2, height: Self.rowHeight))
            row.wantsLayer = true
            row.layer?.cornerRadius = 9
            row.addSubview(KMHUD.iconView(item.icon,
                                          frame: NSRect(x: 10, y: (Self.rowHeight - Self.rowIcon) / 2,
                                                        width: Self.rowIcon, height: Self.rowIcon),
                                          symbolSize: 18))
            let label = NSTextField(labelWithString: item.name)
            label.font = font
            label.lineBreakMode = .byTruncatingTail
            let labelX = 10 + Self.rowIcon + 12
            label.frame = NSRect(x: labelX, y: (Self.rowHeight - 20) / 2,
                                 width: row.frame.width - labelX - 12, height: 20)
            row.addSubview(label)
            background.addSubview(row)
            return row
        }
        panel.setFrameOrigin(KMHUD.centred(panel.frame.size))
        self.panel = panel
    }

    // Under the cursor: a row of icons, with the highlighted keyboard's name below.
    private static let cell: CGFloat = 34
    private static let cellIcon: CGFloat = 22

    private func buildStrip(below caret: NSRect) {
        let pad: CGFloat = 5
        let nameHeight: CGFloat = 20
        let font = NSFont.systemFont(ofSize: 12, weight: .medium)
        let longestName = items
            .map { ($0.name as NSString).size(withAttributes: [.font: font]).width }
            .max() ?? 80
        let iconsWidth = CGFloat(items.count) * Self.cell + pad * 2
        let width = min(max(iconsWidth, longestName + 20), 520)
        let height = Self.cell + pad * 2 + nameHeight
        let (panel, background) = KMHUD.makePanel(size: NSSize(width: width, height: height), cornerRadius: 12)

        let startX = (width - CGFloat(items.count) * Self.cell) / 2
        cells = items.enumerated().map { i, item in
            let cell = NSView(frame: NSRect(x: startX + CGFloat(i) * Self.cell, y: nameHeight + pad,
                                            width: Self.cell, height: Self.cell))
            cell.wantsLayer = true
            cell.layer?.cornerRadius = 8
            cell.addSubview(KMHUD.iconView(item.icon,
                                           frame: NSRect(x: (Self.cell - Self.cellIcon) / 2, y: (Self.cell - Self.cellIcon) / 2,
                                                         width: Self.cellIcon, height: Self.cellIcon),
                                           symbolSize: 15))
            background.addSubview(cell)
            return cell
        }

        let label = NSTextField(labelWithString: "")
        label.font = font
        label.textColor = .white
        label.alignment = .center
        label.lineBreakMode = .byTruncatingTail
        label.frame = NSRect(x: 8, y: 4, width: width - 16, height: 16)
        background.addSubview(label)
        nameLabel = label

        panel.setFrameOrigin(KMHUD.origin(for: panel.frame.size, below: caret))
        self.panel = panel
    }
}

/// The keyboard just switched to: a small bubble with its icon under the text
/// cursor, or, when the cursor isn't known, a HUD in the middle of the screen
/// with the icon and name, like the system's volume and brightness HUDs.
/// (macOS no longer shows NSUserNotification banners for this reliably.)
final class KMSwitchNotice {
    static let shared = KMSwitchNotice()

    private var panel: NSPanel?
    private var hideWork: DispatchWorkItem?

    private static let side: CGFloat = 200
    private static let iconSide: CGFloat = 96

    func show(_ name: String, icon: NSImage?, caret: NSRect?) {
        hideWork?.cancel()
        panel?.orderOut(nil)

        let panel: NSPanel
        if let caret = KMHUD.usableCaret(caret) {
            panel = bubble(icon: icon, below: caret)
        } else {
            panel = hud(name: name, icon: icon)
        }

        panel.alphaValue = 0
        panel.orderFrontRegardless()
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.15
            panel.animator().alphaValue = 1
        }
        self.panel = panel

        let work = DispatchWorkItem { [weak self, weak panel] in
            guard let panel = panel else { return }
            NSAnimationContext.runAnimationGroup({ context in
                context.duration = 0.35
                panel.animator().alphaValue = 0
            }, completionHandler: {
                panel.orderOut(nil)
                if self?.panel === panel { self?.panel = nil }
            })
        }
        hideWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2, execute: work)
    }

    /// Just the icon, in a small rounded bubble under the cursor.
    private func bubble(icon: NSImage?, below caret: NSRect) -> NSPanel {
        let side: CGFloat = 36
        let (panel, background) = KMHUD.makePanel(size: NSSize(width: side, height: side), cornerRadius: 10)
        background.addSubview(KMHUD.iconView(icon, frame: NSRect(x: 7, y: 7, width: side - 14, height: side - 14),
                                             symbolSize: 15))
        panel.setFrameOrigin(KMHUD.origin(for: panel.frame.size, below: caret))
        return panel
    }

    /// Icon above the name, in a square in the middle of the screen.
    private func hud(name: String, icon: NSImage?) -> NSPanel {
        let font = NSFont.systemFont(ofSize: 16, weight: .medium)
        let textWidth = (name as NSString).size(withAttributes: [.font: font]).width
        let width = min(max(Self.side, textWidth + 40), 340)
        let (panel, background) = KMHUD.makePanel(size: NSSize(width: width, height: Self.side), cornerRadius: 18)

        background.addSubview(KMHUD.iconView(icon,
                                             frame: NSRect(x: (width - Self.iconSide) / 2, y: 70,
                                                           width: Self.iconSide, height: Self.iconSide),
                                             symbolSize: 64))
        let label = NSTextField(labelWithString: name)
        label.font = font
        label.textColor = .white
        label.alignment = .center
        label.lineBreakMode = .byTruncatingTail
        label.frame = NSRect(x: 16, y: 28, width: width - 32, height: 22)
        background.addSubview(label)

        panel.setFrameOrigin(KMHUD.centred(panel.frame.size))
        return panel
    }
}
