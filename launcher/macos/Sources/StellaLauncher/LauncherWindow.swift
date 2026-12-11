import AppKit
import CoreText
import LauncherUI

struct LauncherViewState {
    enum Phase: String {
        case idle, starting, running, stopping, failed, changed

        var lui: LuiPhase {
            switch self {
            case .idle: return LUI_IDLE
            case .starting: return LUI_STARTING
            case .running: return LUI_RUNNING
            case .stopping: return LUI_STOPPING
            case .failed: return LUI_FAILED
            case .changed: return LUI_CHANGED
            }
        }
    }

    var phase = Phase.idle
    var status = ""
    var progress = 0.0
    var progressTo = 0.0
    var title = ""
    var offerRecovery = true
    /// Repair is offered once per launcher run; after it, Undo is the button.
    var canRepair = false
    var reason = ""
    var output: [String] = []
    var hasKnownGood = false
    var version = ""
    var changes: [OutsideChanges.File] = []
    var changesRoot: URL?

    static let shownChanges = 200
}

enum LauncherCommand {
    case start
    case repair
    case returnToKnownGood
    case reinstall
    case acceptOutsideChanges
    case close
}

final class LauncherWindow: NSObject, NSWindowDelegate {
    enum Show {
        case keep
        case reveal
        case front
        case hide
    }

    var onCommand: ((LauncherCommand) -> Void)?
    var onShutdown: (() -> Void)?
    /// The window was closed while setup waits for the connection or a download (setupWait).
    var onStopWaiting: (() -> Void)?

    private static let size = NSSize(width: CGFloat(LUI_WIDTH), height: CGFloat(LUI_HEIGHT))
    private let logs: URL
    private let captureDir: URL?
    private var state = LauncherViewState()
    private var built = false
    private var window: NSWindow?
    private var view: LauncherView?
    private var wantsVisible = false
    private var capturedStarting = false
    /// What the window said before setup started waiting, back once it carries on.
    private var beforeWait: (status: String, progress: Double, progressTo: Double)?
    private let captures = DispatchGroup()

    init(logs: URL, captureDir: URL?) {
        self.logs = logs
        self.captureDir = captureDir
    }

    /// Opening Stella again while it runs: Stella comes to the front, not this window.
    func reopen(activateStella: @escaping () -> Bool) {
        DispatchQueue.main.async { [self] in
            if state.phase == .running, activateStella() { return }
            apply(.front)
        }
    }

    func update(show: Show = .keep, _ change: @escaping (inout LauncherViewState) -> Void) {
        DispatchQueue.main.async { [self] in
            change(&state)
            apply(show)
        }
    }

    /// Setup waits (text: "Waiting for your connection…" or "Retrying Stella’s download…") or
    /// carries on (nil). The bar stays where it is while nothing comes in; the window shows
    /// itself, since a wait is something to know about.
    func setupWait(_ text: String?) {
        DispatchQueue.main.async { [self] in
            if let text {
                if beforeWait == nil { beforeWait = (state.status, state.progress, state.progressTo) }
                guard state.phase == .starting else { return }
                state.status = text
                state.progressTo = state.progress
                apply(.reveal)
                if captureDir != nil { capture(text.hasPrefix("Waiting") ? "waiting-connection.png" : "retrying-download.png", after: 0.5) }
            } else if let before = beforeWait {
                beforeWait = nil
                guard state.phase == .starting else { return }
                state.status = before.status
                state.progress = before.progress
                state.progressTo = before.progressTo
                apply(.keep)
            }
        }
    }

    func perform(_ action: String, after delay: TimeInterval) {
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [self] in
            log("ui: self-test presses \(action)")
            handle(action)
        }
    }

    func capture(_ name: String, after delay: TimeInterval, then: (() -> Void)? = nil) {
        guard let captureDir else {
            if let then { DispatchQueue.main.async(execute: then) }
            return
        }
        captures.enter()
        DispatchQueue.main.async { [self] in
            if !built { build() }
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [self] in
                snapshot(to: captureDir.appendingPathComponent(name))
                captures.leave()
                then?()
            }
        }
    }

    func captureRunning() {
        captures.enter()
        update(show: .front) { _ in }
        capture("running.png", after: 1) { [self] in
            view?.showSettings(true)
            capture("settings.png", after: 0.5) { [self] in
                view?.showSettings(false)
                hideWindow()
                captures.leave()
            }
        }
    }

    func waitForCaptures() {
        _ = captures.wait(timeout: .now() + 15)
    }

    func installMenu() {
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Close Window", action: #selector(closeFromMenu(_:)), keyEquivalent: "w").target = self
        appMenu.addItem(withTitle: "Quit Stella", action: #selector(closeFromMenu(_:)), keyEquivalent: "q").target = self
        let editMenu = NSMenu(title: "Edit")
        // Sent to the first responder: the launcher view copies the last error.
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        let menu = NSMenu()
        for submenu in [appMenu, editMenu] {
            let item = NSMenuItem()
            item.submenu = submenu
            menu.addItem(item)
        }
        NSApp.mainMenu = menu
    }

    private func apply(_ show: Show) {
        if !built { build() }
        guard let window else { return }
        view?.render(state)
        switch show {
        case .keep: break
        case .reveal: if !wantsVisible || !window.isVisible { present() }
        case .front: present()
        case .hide: hideWindow()
        }
        if captureDir != nil, !capturedStarting, state.phase == .starting, wantsVisible {
            capturedStarting = true
            capture("starting.png", after: 0.5)
        }
    }

    private func build() {
        built = true
        let window = NSWindow(
            contentRect: NSRect(origin: .zero, size: Self.size),
            styleMask: [.titled, .closable, .miniaturizable, .fullSizeContentView],
            backing: .buffered, defer: false)
        window.title = "Stella"
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.backgroundColor = NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.aqua, .darkAqua]) == NSAppearance.Name.darkAqua
                ? NSColor(srgbRed: 0x0F / 255, green: 0x0F / 255, blue: 0x0D / 255, alpha: 1)
                : NSColor(srgbRed: 0xFD / 255, green: 0xFD / 255, blue: 0xFB / 255, alpha: 1)
        }
        let view = LauncherView(frame: NSRect(origin: .zero, size: Self.size))
        view.autoresizingMask = [.width, .height]
        view.onActions = { [weak self] event in self?.drainActions(event) }
        window.contentView = view
        window.initialFirstResponder = view
        window.center()
        self.window = window
        self.view = view
    }

    private func present() {
        guard let window else { return }
        wantsVisible = true
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(view)
    }

    private func hideWindow() {
        wantsVisible = false
        window?.orderOut(nil)
    }

    /// What the user asked for through the window, in order.
    private func drainActions(_ event: NSEvent?) {
        guard let view else { return }
        var action = LuiAction()
        while lui_next_action(view.lui, &action) != 0 {
            switch action.kind {
            case LUI_ACT_START: handle("start")
            case LUI_ACT_REPAIR: handle("repair")
            case LUI_ACT_RETURN: handle("return")
            case LUI_ACT_REINSTALL: handle("reinstall")
            case LUI_ACT_ACCEPT: handle("accept")
            case LUI_ACT_SHUTDOWN: handle("shutdown")
            case LUI_ACT_OPEN_LOGS: handle("openLogs")
            case LUI_ACT_CLOSE: handle("close")
            case LUI_ACT_REVEAL: handle("reveal", index: Int(action.index))
            case LUI_ACT_DRAG:
                if let event, event.type == .leftMouseDown { window?.performDrag(with: event) }
            case LUI_ACT_COPY:
                let text = String(cString: lui_log_text(view.lui))
                if !text.isEmpty {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(text, forType: .string)
                    log("ui: copied the last error")
                }
            default: break
            }
        }
    }

    private func handle(_ action: String, index: Int? = nil) {
        let waiting = state.phase == .idle || state.phase == .failed || state.phase == .changed
        switch action {
        case "accept" where state.phase == .changed:
            choose(.acceptOutsideChanges, "Starting Stella…", to: 0.05)
        case "reveal" where state.phase == .changed:
            reveal(index)
        case "start" where state.phase == .idle || state.phase == .failed:
            choose(.start, "Starting Stella…", to: 0.05)
        case "repair" where state.phase == .failed && state.canRepair:
            choose(.repair, "Repairing Stella…", to: 0.9)
        case "return" where waiting:
            choose(.returnToKnownGood, "Restoring the last working version…", to: 0.3)
        case "reinstall" where waiting:
            choose(.reinstall, "Reinstalling Stella…", to: 0.1)
        case "shutdown" where state.phase == .running:
            log("ui: shut down")
            state.phase = .stopping
            state.status = "Shutting down…"
            view?.render(state)
            onShutdown?()
        case "openLogs":
            NSWorkspace.shared.open(logs)
        case "close":
            close()
        default:
            log("ui: ignored \(action) while \(state.phase.rawValue)")
        }
    }

    private func reveal(_ index: Int?) {
        guard let index, state.changes.indices.contains(index), let root = state.changesRoot else { return }
        let file = state.changes[index]
        let url = root.appendingPathComponent(file.path).standardizedFileURL
        guard url.path.hasPrefix(root.standardizedFileURL.path + "/") else { return }
        if FileManager.default.fileExists(atPath: url.path) {
            log("ui: show \(file.path) in Finder")
            NSWorkspace.shared.activateFileViewerSelecting([url])
        } else {
            var folder = url.deletingLastPathComponent()
            while !FileManager.default.fileExists(atPath: folder.path), folder.path.count > root.path.count {
                folder = folder.deletingLastPathComponent()
            }
            log("ui: \(file.path) was removed; opening \(folder.path)")
            NSWorkspace.shared.open(folder)
        }
    }

    private func choose(_ command: LauncherCommand, _ status: String, to: Double) {
        log("ui: \(command)")
        state.phase = .starting
        state.status = status
        state.progress = 0
        state.progressTo = to
        apply(.keep)
        onCommand?(command)
    }

    private func close() {
        hideWindow()
        if state.phase == .starting && beforeWait != nil {
            onStopWaiting?()
        }
        if state.phase == .idle || state.phase == .failed || state.phase == .changed {
            log("ui: closed")
            onCommand?(.close)
        }
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        close()
        return false
    }

    @objc private func closeFromMenu(_ sender: Any?) {
        close()
    }

    /// The window as it is drawn now, at the display's scale, with the title
    /// bar's traffic lights drawn over it, whether or not it is on screen.
    private func snapshot(to url: URL) {
        guard let view else { return }
        let scale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2
        let size = view.bounds.size
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: Int(size.width * scale), pixelsHigh: Int(size.height * scale),
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
            let context = NSGraphicsContext(bitmapImageRep: rep)
        else {
            log("ui: capture \(url.lastPathComponent) failed: no bitmap")
            return
        }
        rep.size = size
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = context
        let cg = context.cgContext
        cg.saveGState()
        cg.scaleBy(x: scale, y: scale)
        cg.translateBy(x: 0, y: size.height)
        cg.scaleBy(x: 1, y: -1)
        view.paint(into: cg)
        cg.restoreGState()
        cg.saveGState()
        cg.scaleBy(x: scale, y: scale)
        for kind in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton] {
            guard let button = window?.standardWindowButton(kind),
                  let buttonRep = button.bitmapImageRepForCachingDisplay(in: button.bounds)
            else { continue }
            button.cacheDisplay(in: button.bounds, to: buttonRep)
            buttonRep.draw(in: button.convert(button.bounds, to: nil))
        }
        cg.restoreGState()
        NSGraphicsContext.restoreGraphicsState()
        guard let png = rep.representation(using: .png, properties: [:]) else { return }
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        do {
            try png.write(to: url)
            log("ui: captured \(url.path)")
        } catch {
            log("ui: capture \(url.lastPathComponent) failed: \(error)")
        }
    }
}

/// Draws the shared launcher screens (launcher/common/launcher_ui.c) with Core
/// Graphics and Core Text, and feeds them the mouse and keyboard.
final class LauncherView: NSView {
    let lui: OpaquePointer
    var onActions: ((NSEvent?) -> Void)?
    private var timer: Timer?
    private var tracking: NSTrackingArea?
    private let canvas = Canvas()

    override init(frame: NSRect) {
        lui = lui_new(LUI_MACOS)
        super.init(frame: frame)
        lui_set_dark(lui, isDark ? 1 : 0)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    deinit {
        timer?.invalidate()
        lui_free(lui)
    }

    override var isFlipped: Bool { true }
    override var isOpaque: Bool { true }
    override var acceptsFirstResponder: Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    private var isDark: Bool {
        effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
    }

    private static func now() -> Double { ProcessInfo.processInfo.systemUptime }

    func render(_ state: LauncherViewState) {
        let strings = CStrings()
        let shown = Array(state.changes.prefix(LauncherViewState.shownChanges))
        let output = state.output.map { Optional(strings.add($0)) }
        let changes = shown.map { LuiChange(path: strings.add($0.path), kind: strings.add($0.kind)) }
        output.withUnsafeBufferPointer { outputs in
            changes.withUnsafeBufferPointer { files in
                var st = LuiState()
                st.phase = state.phase.lui
                st.status = strings.add(state.status)
                st.reason = strings.add(state.reason)
                st.title = strings.add(state.title)
                st.version = strings.add(state.version)
                st.progress = state.phase == .starting ? state.progress : 0
                st.progress_to = state.phase == .starting ? state.progressTo : 0
                st.offer_recovery = state.offerRecovery ? 1 : 0
                st.can_repair = state.canRepair ? 1 : 0
                st.has_known_good = state.hasKnownGood ? 1 : 0
                st.output = outputs.baseAddress
                st.output_count = Int32(outputs.count)
                st.changes = files.baseAddress
                st.change_count = Int32(files.count)
                st.more_changes = Int32(max(0, state.changes.count - shown.count))
                lui_set_state(lui, &st, Self.now())
            }
        }
        needsDisplay = true
    }

    func showSettings(_ open: Bool) {
        lui_show_settings(lui, open ? 1 : 0, Self.now())
        needsDisplay = true
    }

    /// Draws a frame into a context in window points, y down. Returns true while it moves.
    @discardableResult
    func paint(into cg: CGContext) -> Bool {
        canvas.cg = cg
        defer { canvas.cg = nil }
        var painter = Canvas.painter
        painter.ctx = Unmanaged.passUnretained(canvas).toOpaque()
        return lui_paint(lui, &painter, Self.now()) != 0
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let cg = NSGraphicsContext.current?.cgContext else { return }
        let moving = paint(into: cg)
        if moving && window?.isVisible == true {
            if timer == nil {
                let timer = Timer(timeInterval: 1.0 / 60, repeats: true) { [weak self] _ in
                    self?.needsDisplay = true
                }
                RunLoop.main.add(timer, forMode: .common)
                self.timer = timer
            }
        } else {
            timer?.invalidate()
            timer = nil
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        lui_set_dark(lui, isDark ? 1 : 0)
        needsDisplay = true
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        needsDisplay = true
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(
            rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self, userInfo: nil)
        addTrackingArea(area)
        tracking = area
    }

    private func point(_ event: NSEvent) -> NSPoint { convert(event.locationInWindow, from: nil) }

    private func afterInput(_ event: NSEvent?) {
        onActions?(event)
        if lui_dirty(lui) != 0 { needsDisplay = true }
    }

    override func mouseMoved(with event: NSEvent) {
        let p = point(event)
        lui_pointer_move(lui, Float(p.x), Float(p.y), Self.now())
        afterInput(event)
    }

    override func mouseEntered(with event: NSEvent) { mouseMoved(with: event) }

    override func mouseExited(with event: NSEvent) {
        lui_pointer_leave(lui, Self.now())
        afterInput(event)
    }

    override func mouseDown(with event: NSEvent) {
        window?.makeFirstResponder(self)
        let p = point(event)
        lui_pointer_down(lui, Float(p.x), Float(p.y), Self.now())
        afterInput(event)
    }

    override func mouseDragged(with event: NSEvent) { mouseMoved(with: event) }

    override func mouseUp(with event: NSEvent) {
        let p = point(event)
        lui_pointer_up(lui, Float(p.x), Float(p.y), Self.now())
        afterInput(event)
    }

    override func scrollWheel(with event: NSEvent) {
        let p = point(event)
        let dy = event.hasPreciseScrollingDeltas ? event.scrollingDeltaY : event.scrollingDeltaY * 16
        lui_scroll(lui, Float(p.x), Float(p.y), Float(-dy), Self.now())
        afterInput(event)
    }

    override func keyDown(with event: NSEvent) {
        let shift = event.modifierFlags.contains(.shift) ? Int32(1) : 0
        let key: LuiKey
        switch event.keyCode {
        case 36, 76: key = LUI_KEY_ENTER
        case 49: key = LUI_KEY_SPACE
        case 53: key = LUI_KEY_ESCAPE
        case 48: key = LUI_KEY_TAB
        default:
            super.keyDown(with: event)
            return
        }
        lui_key(lui, key, shift, Self.now())
        afterInput(event)
    }

    @objc func copy(_ sender: Any?) {
        lui_key(lui, LUI_KEY_COPY, 0, Self.now())
        afterInput(nil)
    }
}

/// Copies of Swift strings that stay put while the core reads them.
private final class CStrings {
    private var pointers: [UnsafeMutablePointer<CChar>] = []

    func add(_ string: String) -> UnsafePointer<CChar> {
        let pointer = strdup(string)!
        pointers.append(pointer)
        return UnsafePointer(pointer)
    }

    deinit { pointers.forEach { free($0) } }
}

/// The painter the core draws through: a Core Graphics context, y down, in points.
private final class Canvas {
    var cg: CGContext?
    private var fonts: [FontKey: CTFont] = [:]
    private static let space = CGColorSpace(name: CGColorSpace.sRGB)!

    private struct FontKey: Hashable {
        let face: UInt32
        let size: Float
        let tabular: Bool
    }

    /// The faces in launcher/common/fonts, copied into the app's Resources.
    private static let faces: [CGFont?] = {
        let names = ["stella-display-600", "stella-text-400", "stella-text-500", "stella-text-600", "stella-text-650"]
        return names.map { name in
            guard let url = Bundle.main.url(forResource: name, withExtension: "ttf"),
                  let provider = CGDataProvider(url: url as CFURL),
                  let font = CGFont(provider)
            else {
                log("ui: \(name).ttf is missing from the app bundle; using the system font")
                return nil
            }
            return font
        }
    }()

    private static let fallbackWeights: [NSFont.Weight] = [.semibold, .regular, .medium, .semibold, .bold]

    func font(_ style: LuiTextStyle) -> CTFont {
        let key = FontKey(face: style.font.rawValue, size: style.size, tabular: style.tabular != 0)
        if let font = fonts[key] { return font }
        let size = CGFloat(style.size)
        let index = Int(style.font.rawValue)
        var attributes: [CFString: Any] = [:]
        if key.tabular {
            attributes[kCTFontFeatureSettingsAttribute] = [[
                kCTFontOpenTypeFeatureTag: "tnum",
                kCTFontOpenTypeFeatureValue: 1,
            ] as [CFString: Any]]
        }
        let descriptor = CTFontDescriptorCreateWithAttributes(attributes as CFDictionary)
        let font: CTFont
        if style.font == LUI_FONT_MONO {
            font = CTFontCreateCopyWithAttributes(
                NSFont.monospacedSystemFont(ofSize: size, weight: .regular) as CTFont, size, nil, descriptor)
        } else if index < Self.faces.count, let face = Self.faces[index] {
            font = CTFontCreateWithGraphicsFont(face, size, nil, descriptor)
        } else {
            let weight = index < Self.fallbackWeights.count ? Self.fallbackWeights[index] : .regular
            font = CTFontCreateCopyWithAttributes(NSFont.systemFont(ofSize: size, weight: weight) as CTFont, size, nil, descriptor)
        }
        fonts[key] = font
        return font
    }

    func line(_ style: LuiTextStyle, _ text: UnsafePointer<CChar>?, _ len: Int32, color: CGColor?) -> CTLine {
        let string: String
        if let text, len > 0 {
            string = text.withMemoryRebound(to: UInt8.self, capacity: Int(len)) {
                String(decoding: UnsafeBufferPointer(start: $0, count: Int(len)), as: UTF8.self)
            }
        } else {
            string = ""
        }
        var attributes: [NSAttributedString.Key: Any] = [
            NSAttributedString.Key(kCTFontAttributeName as String): font(style),
        ]
        if style.tracking != 0 { attributes[NSAttributedString.Key(kCTKernAttributeName as String)] = CGFloat(style.tracking) }
        if let color { attributes[NSAttributedString.Key(kCTForegroundColorAttributeName as String)] = color }
        return CTLineCreateWithAttributedString(NSAttributedString(string: string, attributes: attributes))
    }

    static func color(_ c: LuiColor) -> CGColor {
        CGColor(colorSpace: space, components: [CGFloat(c.r), CGFloat(c.g), CGFloat(c.b), CGFloat(c.a)])!
    }

    static func roundedRect(_ x: Float, _ y: Float, _ w: Float, _ h: Float, _ radius: Float) -> CGPath {
        let rect = CGRect(x: CGFloat(x), y: CGFloat(y), width: CGFloat(w), height: CGFloat(h))
        let r = CGFloat(min(radius, w / 2, h / 2))
        if r <= 0 { return CGPath(rect: rect, transform: nil) }
        return CGPath(roundedRect: rect, cornerWidth: r, cornerHeight: r, transform: nil)
    }

    static func path(_ ops: UnsafePointer<LuiPathOp>?, _ count: Int32) -> CGPath {
        let path = CGMutablePath()
        guard let ops else { return path }
        for op in UnsafeBufferPointer(start: ops, count: Int(count)) {
            switch op.verb {
            case LUI_PATH_MOVE: path.move(to: CGPoint(x: CGFloat(op.x), y: CGFloat(op.y)))
            case LUI_PATH_LINE: path.addLine(to: CGPoint(x: CGFloat(op.x), y: CGFloat(op.y)))
            case LUI_PATH_CUBIC:
                path.addCurve(
                    to: CGPoint(x: CGFloat(op.x), y: CGFloat(op.y)),
                    control1: CGPoint(x: CGFloat(op.x1), y: CGFloat(op.y1)),
                    control2: CGPoint(x: CGFloat(op.x2), y: CGFloat(op.y2)))
            case LUI_PATH_CLOSE: path.closeSubpath()
            default: break
            }
        }
        return path
    }

    static func from(_ ctx: UnsafeMutableRawPointer?) -> Canvas {
        Unmanaged<Canvas>.fromOpaque(ctx!).takeUnretainedValue()
    }

    static let painter = LuiPainter(
        ctx: nil,
        fill_rect: { ctx, x, y, w, h, radius, c in
            guard c.a > 0, w > 0, h > 0, let cg = Canvas.from(ctx).cg else { return }
            cg.addPath(Canvas.roundedRect(x, y, w, h, radius))
            cg.setFillColor(Canvas.color(c))
            cg.fillPath()
        },
        stroke_rect: { ctx, x, y, w, h, radius, width, c in
            guard c.a > 0, let cg = Canvas.from(ctx).cg else { return }
            cg.addPath(Canvas.roundedRect(x, y, w, h, radius))
            cg.setStrokeColor(Canvas.color(c))
            cg.setLineWidth(CGFloat(width))
            cg.strokePath()
        },
        fill_path: { ctx, ops, count, paint in
            guard let paint = paint?.pointee, let cg = Canvas.from(ctx).cg else { return }
            let path = Canvas.path(ops, count)
            if paint.kind == LUI_PAINT_SOLID {
                cg.addPath(path)
                cg.setFillColor(Canvas.color(paint.color))
                cg.fillPath()
                return
            }
            var colors: [CGColor] = []
            var locations: [CGFloat] = []
            if let stops = paint.stops {
                for stop in UnsafeBufferPointer(start: stops, count: Int(paint.stop_count)) {
                    colors.append(Canvas.color(stop.color))
                    locations.append(CGFloat(stop.offset))
                }
            }
            guard let gradient = CGGradient(colorsSpace: Canvas.space, colors: colors as CFArray, locations: locations)
            else { return }
            cg.saveGState()
            cg.addPath(path)
            cg.clip()
            let options: CGGradientDrawingOptions = [.drawsBeforeStartLocation, .drawsAfterEndLocation]
            if paint.kind == LUI_PAINT_LINEAR {
                cg.drawLinearGradient(
                    gradient, start: CGPoint(x: CGFloat(paint.x1), y: CGFloat(paint.y1)),
                    end: CGPoint(x: CGFloat(paint.x2), y: CGFloat(paint.y2)), options: options)
            } else {
                let centre = CGPoint(x: CGFloat(paint.x1), y: CGFloat(paint.y1))
                cg.drawRadialGradient(
                    gradient, startCenter: centre, startRadius: 0, endCenter: centre, endRadius: CGFloat(paint.r),
                    options: options)
            }
            cg.restoreGState()
        },
        stroke_path: { ctx, ops, count, width, c in
            guard c.a > 0, let cg = Canvas.from(ctx).cg else { return }
            cg.addPath(Canvas.path(ops, count))
            cg.setStrokeColor(Canvas.color(c))
            cg.setLineWidth(CGFloat(width))
            cg.setLineCap(.round)
            cg.setLineJoin(.round)
            cg.strokePath()
        },
        metrics: { ctx, style, ascent, descent in
            guard let style = style?.pointee else { return }
            let font = Canvas.from(ctx).font(style)
            ascent?.pointee = Float(CTFontGetAscent(font))
            descent?.pointee = Float(CTFontGetDescent(font))
        },
        measure: { ctx, style, text, len in
            guard let style = style?.pointee else { return 0 }
            let line = Canvas.from(ctx).line(style, text, len, color: nil)
            return Float(CTLineGetTypographicBounds(line, nil, nil, nil))
        },
        draw_text: { ctx, style, x, y, c, text, len in
            let canvas = Canvas.from(ctx)
            guard let style = style?.pointee, let cg = canvas.cg else { return }
            let line = canvas.line(style, text, len, color: Canvas.color(c))
            cg.saveGState()
            cg.textMatrix = CGAffineTransform(scaleX: 1, y: -1)
            cg.textPosition = CGPoint(x: CGFloat(x), y: CGFloat(y))
            CTLineDraw(line, cg)
            cg.restoreGState()
        },
        push_clip: { ctx, x, y, w, h in
            guard let cg = Canvas.from(ctx).cg else { return }
            cg.saveGState()
            cg.clip(to: CGRect(x: CGFloat(x), y: CGFloat(y), width: CGFloat(w), height: CGFloat(h)))
        },
        pop_clip: { ctx in
            Canvas.from(ctx).cg?.restoreGState()
        })
}
