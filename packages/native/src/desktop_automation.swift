import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import CoreServices
import CryptoKit
import Darwin
import Foundation
import ImageIO
import OSAKit
import QuartzCore
import ScreenCaptureKit

struct Rect: Codable, Equatable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

struct Screenshot: Codable {
    let mimeType: String
    let data: String
    let path: String?
    let widthPx: Int?
    let heightPx: Int?
    let byteCount: Int
    let captureMethod: String?
    let exactWindowMatch: Bool?
    let occludedRectFallback: Bool?
    let treeRevision: UInt64?
    let reliableFinalFrame: Bool?
    var frame: Rect? = nil

    init(
        mimeType: String,
        data: String,
        path: String?,
        widthPx: Int?,
        heightPx: Int?,
        byteCount: Int,
        captureMethod: String? = nil,
        exactWindowMatch: Bool? = nil,
        occludedRectFallback: Bool? = nil,
        treeRevision: UInt64? = nil,
        reliableFinalFrame: Bool? = nil
    ) {
        self.mimeType = mimeType
        self.data = data
        self.path = path
        self.widthPx = widthPx
        self.heightPx = heightPx
        self.byteCount = byteCount
        self.captureMethod = captureMethod
        self.exactWindowMatch = exactWindowMatch
        self.occludedRectFallback = occludedRectFallback
        self.treeRevision = treeRevision
        self.reliableFinalFrame = reliableFinalFrame
    }
}

struct RefEntry: Codable {
    let ref: String
    let index: Int?
    let role: String
    let subrole: String?
    let primaryLabel: String?
    let title: String?
    let description: String?
    let value: String?
    let valueType: String?
    let settable: Bool?
    let details: String?
    let help: String?
    let identifier: String?
    let url: String?
    let windowTitle: String?
    let childPath: [Int]
    let ancestry: [String]
    let occurrence: Int
    let enabled: Bool?
    let focused: Bool?
    let selected: Bool?
    let frame: Rect?
    let actions: [String]
}

struct SnapshotNode: Codable {
    let index: Int?
    let ref: String?
    let role: String
    let subrole: String?
    let title: String?
    let description: String?
    let value: String?
    let valueType: String?
    let settable: Bool?
    let details: String?
    let help: String?
    let identifier: String?
    let url: String?
    let placeholder: String?
    let enabled: Bool?
    let focused: Bool?
    let selected: Bool?
    let expanded: Bool?
    let frame: Rect?
    let actions: [String]
    let children: [SnapshotNode]
    var valueDigest: String? = nil
}

struct SnapshotDocument: Codable {
    let ok: Bool
    let appName: String
    let bundleId: String?
    let pid: Int32
    let windowTitle: String?
    let windowFrame: Rect?
    let windowId: UInt32?
    let nodeCount: Int
    let refCount: Int
    let refs: [String: RefEntry]
    let indices: [String: RefEntry]?
    let nodes: [SnapshotNode]
    let warnings: [String]
    let screenshotPath: String?
    let screenshot: Screenshot?
    let appInstructions: String?
    let selectedText: String?
    let focusedSummary: String?
    let capturedAt: String?
    let maxDepth: Int?
    let maxNodes: Int?
    let allWindows: Bool?
    let revision: UInt64?
    let materializedRevision: UInt64?
    let cacheHit: Bool?
    let cacheKey: String?
    let pendingActionCount: Int?
    let screenshotPolicy: String?
    let settle: AutomationSettle?
    var surfaces: [WindowSurface]? = nil
    var requestedWindowId: CGWindowID? = nil
    var expandSurfaces: Bool? = nil
}

struct ActionReceipt: Codable {
    let id: String
    let action: String
    let dispatch: String
    let dispatchScope: String
    let targetPid: Int32
    let targetBundleId: String?
    let statePath: String
    let baselineRevision: UInt64
    let invalidatedRevision: UInt64
    let deferred: Bool
    let recordedAt: String
}

struct ActionPayload: Codable {
    let ok: Bool
    let action: String
    let ref: String?
    let message: String
    let matchedRef: String?
    let usedAction: String?
    let warnings: [String]
    let screenshotPath: String?
    let screenshot: Screenshot?
    let appInstructions: String?
    let snapshotText: String?
    let settle: AutomationSettle?
    let receipt: ActionReceipt?
    let revision: UInt64?
    let deferred: Bool?
    let stateUpdated: Bool?
}

struct AutomationSettle: Codable {
    let observed: Bool
    let quietMs: Int
    let waitedMs: Int
    let eventCount: Int
    let timedOut: Bool
    let reason: String?
    let lastEventAt: String?
    let baselineRevision: UInt64?
    let finalRevision: UInt64?
    let pendingActionCount: Int?
    let dirtyElementCount: Int?
    let dirtyScopes: [String]?
}

struct ListedAppPayload: Codable {
    let name: String
    let bundleId: String?
    let pid: Int32
    let activationPolicy: String
    let isRunning: Bool
    let isActive: Bool
    let lastUsedDate: String?
    let useCount: Int?
}

struct ListAppsPayload: Codable {
    let ok: Bool
    let apps: [ListedAppPayload]
    let warnings: [String]
}

struct ListedWindowPayload: Codable {
    let appName: String
    let bundleId: String?
    let pid: Int32
    let windowId: UInt32
    let title: String?
    let frame: Rect
    let isActive: Bool
}

struct ListWindowsPayload: Codable {
    let ok: Bool
    let windows: [ListedWindowPayload]
    let warnings: [String]
}

struct ErrorPayload: Codable {
    let ok: Bool
    let error: String
    let warnings: [String]
    let screenshot: Screenshot?
    let screenshotPath: String?
}

struct AccessibilityPermissionPayload: Codable {
    let ok: Bool
    let granted: Bool
    let message: String
    let warnings: [String]
}

struct NativeSelfTestPayload: Codable {
    let ok: Bool
    let tests: [String]
    let warnings: [String]
}

struct AutomationDaemonRequest: Codable {
    let seq: Int
    let argv: [String]
    let env: [String: String]?
}

struct AutomationDaemonResponse: Codable {
    let seq: Int
    let status: Int32
    let stdout: String
    let stderr: String
}

let typedDaemonSchemaVersion = 2
let typedDaemonProtocolVersion = 2

enum JSONValue: Codable, Equatable {
    case object([String: JSONValue])
    case array([JSONValue])
    case string(String)
    case integer(Int64)
    case number(Double)
    case bool(Bool)
    case null

    init(from decoder: Decoder) throws {
        if let container = try? decoder.container(keyedBy: DynamicCodingKey.self) {
            var result: [String: JSONValue] = [:]
            for key in container.allKeys {
                result[key.stringValue] = try container.decode(JSONValue.self, forKey: key)
            }
            self = .object(result)
            return
        }
        if var container = try? decoder.unkeyedContainer() {
            var result: [JSONValue] = []
            while !container.isAtEnd {
                result.append(try container.decode(JSONValue.self))
            }
            self = .array(result)
            return
        }
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Int64.self) {
            self = .integer(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else {
            self = .string(try container.decode(String.self))
        }
    }

    func encode(to encoder: Encoder) throws {
        switch self {
        case .object(let value):
            var container = encoder.container(keyedBy: DynamicCodingKey.self)
            for (key, child) in value {
                try container.encode(child, forKey: DynamicCodingKey(stringValue: key))
            }
        case .array(let value):
            var container = encoder.unkeyedContainer()
            for child in value {
                try container.encode(child)
            }
        case .string(let value):
            var container = encoder.singleValueContainer()
            try container.encode(value)
        case .integer(let value):
            var container = encoder.singleValueContainer()
            try container.encode(value)
        case .number(let value):
            var container = encoder.singleValueContainer()
            try container.encode(value)
        case .bool(let value):
            var container = encoder.singleValueContainer()
            try container.encode(value)
        case .null:
            var container = encoder.singleValueContainer()
            try container.encodeNil()
        }
    }
}

struct DynamicCodingKey: CodingKey {
    let stringValue: String
    let intValue: Int?

    init(stringValue: String) {
        self.stringValue = stringValue
        intValue = nil
    }

    init(intValue: Int) {
        stringValue = String(intValue)
        self.intValue = intValue
    }
}

struct TypedDaemonTarget: Codable, Equatable {
    let pid: Int32?
    let appName: String?
    let bundleId: String?
}

struct TypedDaemonState: Codable, Equatable {
    let path: String
    let sessionId: String?
    let maxDepth: Int?
    let maxNodes: Int?
    let screenshotPath: String?
    let screenshotPolicy: String?
    let inlineScreenshot: Bool?
    let allWindows: Bool?
    let vision: Bool?
    let raise: Bool?
    let expandSurfaces: Bool?
    let windowId: CGWindowID?
}

struct TypedDaemonActionOptions: Codable, Equatable {
    let allowHid: Bool?
    let coordinateFallback: Bool?
    let raise: Bool?
    let showOverlay: Bool?
    let deferObservation: Bool?
    let quickGlide: Bool?
}

struct TypedDaemonAction: Codable, Equatable {
    let kind: String
    let ref: String?
    let text: String?
    let name: String?
    let key: String?
    let direction: String?
    let selection: String?
    let prefix: String?
    let suffix: String?
    let mouseButton: String?
    let clickCount: Int?
    let pages: Int?
    let x: Double?
    let y: Double?
    let via: [[Double]]?
    let fromX: Double?
    let fromY: Double?
    let toX: Double?
    let toY: Double?
    let toRef: String?
    let dragType: String?
    let dragOperation: String?
    let options: TypedDaemonActionOptions?
}

struct TypedDaemonObservationPrecondition: Codable, Equatable {
    let observedStateId: String
    let observedVisualStateId: String?
    let targetPid: Int32
    let targetBundleId: String?
    let windowId: UInt32?
    let windowTitle: String?
    let windowFrame: Rect?
    let observerRevision: UInt64?
    let materializedRevision: UInt64?
    let visualTreeRevision: UInt64?
    let screenshotWidthPx: Int?
    let screenshotHeightPx: Int?
}

struct TypedDaemonOperation: Codable, Equatable {
    let type: String
    let target: TypedDaemonTarget?
    let state: TypedDaemonState?
    let action: TypedDaemonAction?
    let precondition: TypedDaemonObservationPrecondition?
    let operations: [TypedDaemonOperation]?
    let durationMs: Int64?
}

struct TypedAutomationDaemonRequest: Codable, Equatable {
    let schemaVersion: Int
    let protocolVersion: Int
    let seq: Int
    let operation: TypedDaemonOperation
}

struct TypedDaemonError: Codable, Equatable {
    let code: String
    let message: String
    let details: JSONValue?

    init(code: String, message: String, details: JSONValue? = nil) {
        self.code = code
        self.message = message
        self.details = details
    }
}

struct TypedAutomationDaemonResponse: Codable, Equatable {
    let schemaVersion: Int
    let protocolVersion: Int
    let seq: Int
    let ok: Bool
    let status: Int32
    let result: JSONValue?
    let error: TypedDaemonError?
}

struct TypedDaemonProtocolFailure: LocalizedError {
    let code: String
    let message: String
    let details: JSONValue?

    init(code: String, message: String, details: JSONValue? = nil) {
        self.code = code
        self.message = message
        self.details = details
    }

    var errorDescription: String? { message }
}

struct TypedDaemonInvocation: Equatable {
    let argv: [String]
    let env: [String: String]
    let target: TypedDaemonTarget?
    let statePath: String?
}

struct LockedUsePayload: Codable {
    let ok: Bool
    let enabled: Bool
    let installed: Bool?
    let active: Bool
    let locked: Bool
    let suppressedUntilManualUnlock: Bool
    let message: String
    let warnings: [String]
}

struct LockedUseLease: Codable {
    var enabled: Bool
    var leaseId: String
    var sessionId: String?
    var expiresAtUnixMs: Int64
    var consumedAtUnixMs: Int64?
    var suppressedUntilManualUnlock: Bool
    var lastPhysicalInputAtUnixMs: Int64?
    var updatedAtUnixMs: Int64
}

struct CommandExecutionResult {
    let status: Int32
    let stdout: String
    let stderr: String
}

struct SnapshotOptions {
    let pid: Int32?
    let appName: String?
    let bundleId: String?
    let maxDepth: Int
    let maxNodes: Int
    let statePath: String
    let screenshotPath: String?
    let inlineScreenshot: Bool
    let allWindows: Bool
    let raise: Bool
    let screenshotPolicy: ScreenshotPolicy
    let explicitVision: Bool
    var expandSurfaces: Bool = false
    var windowId: CGWindowID? = nil
}

enum ScreenshotPolicy: String {
    case auto
    case always
    case never
}

enum ActionDispatch: String, Codable {
    case accessibility
    case perPid = "per-pid"
    case systemEvents = "system-events"
    case globalHid = "global-hid"
    case appKit = "appkit"

    var scope: String {
        switch self {
        case .accessibility:
            return "targeted-ax"
        case .perPid:
            return "per-pid"
        case .systemEvents, .globalHid, .appKit:
            return "global"
        }
    }
}

struct InputDispatchResult {
    let usedAction: String
    let dispatch: ActionDispatch
}

struct ActionOptions {
    let statePath: String
    let coordinateFallback: Bool
    let allowHid: Bool
    let captureScreenshot: Bool
    let raise: Bool
    let inlineScreenshot: Bool
    let showOverlay: Bool
    let quickGlide: Bool
    let deferObservation: Bool
    let screenshotPolicy: ScreenshotPolicy
    let explicitVision: Bool
}

struct AppTarget {
    let app: RunningApp
    let axApp: AXUIElement
}

struct OverlayCursorState: Codable {
    let x: Double
    let y: Double
}

struct NodeDetails {
    let role: String
    let subrole: String?
    let title: String?
    let description: String?
    let value: String?
    var valueDigest: String? = nil
    let valueType: String?
    let settable: Bool?
    let details: String?
    let help: String?
    let identifier: String?
    let url: String?
    let placeholder: String?
    let enabled: Bool?
    let focused: Bool?
    let selected: Bool?
    let expanded: Bool?
    let frame: Rect?
    let actions: [String]
}

struct CandidateNode {
    let element: AXUIElement
    let role: String
    let subrole: String?
    let primaryLabel: String?
    let title: String?
    let description: String?
    let value: String?
    let identifier: String?
    let url: String?
    let windowTitle: String?
    let childPath: [Int]
    let ancestry: [String]
    let occurrence: Int
    let enabled: Bool?
    let focused: Bool?
    let selected: Bool?
    let frame: Rect?
    let actions: [String]
}

struct RankedCandidate {
    let candidate: CandidateNode
    let score: Int
}

struct ResolvedCandidate {
    let candidate: CandidateNode
    let score: Int
    let warnings: [String]
}

struct PreparedTextMatch {
    let normalized: String
    let tokens: Set<String>
}

struct PreparedRefEntry {
    let role: String
    let subrole: PreparedTextMatch
    let primaryLabel: PreparedTextMatch
    let title: PreparedTextMatch
    let description: PreparedTextMatch
    let value: PreparedTextMatch
    let identifier: PreparedTextMatch
    let url: PreparedTextMatch
    let windowTitle: PreparedTextMatch
    let childPath: [Int]
    let ancestry: [String]
    let occurrence: Int
    let enabled: Bool?
    let focused: Bool?
    let selected: Bool?
    let frame: Rect?
    let actionsSet: Set<String>
}

struct PreparedCandidateNode {
    let candidate: CandidateNode
    let subrole: PreparedTextMatch
    let primaryLabel: PreparedTextMatch
    let title: PreparedTextMatch
    let description: PreparedTextMatch
    let value: PreparedTextMatch
    let identifier: PreparedTextMatch
    let url: PreparedTextMatch
    let windowTitle: PreparedTextMatch
    let actionsSet: Set<String>
}

struct DesktopAutomationFailure: Error {
    let message: String
    let warnings: [String]
    let screenshotPath: String?
    let screenshot: Screenshot?
}

let interactiveRoles: Set<String> = [
    "AXBrowser",
    "AXCell",
    "AXButton",
    "AXCheckBox",
    "AXComboBox",
    "AXDisclosureTriangle",
    "AXIncrementor",
    "AXLink",
    "AXList",
    "AXMenuButton",
    "AXMenuBarItem",
    "AXMenuItem",
    "AXOutline",
    "AXPopUpButton",
    "AXRadioButton",
    "AXRow",
    "AXScrollArea",
    "AXSearchField",
    "AXSecureTextField",
    "AXSlider",
    "AXSplitter",
    "AXSwitch",
    "AXTable",
    "AXTabButton",
    "AXTextArea",
    "AXTextField",
    "AXWebArea",
]

let valueBearingRoles: Set<String> = [
    "AXCell",
    "AXCheckBox",
    "AXComboBox",
    "AXPopUpButton",
    "AXRadioButton",
    "AXSearchField",
    "AXSecureTextField",
    "AXSlider",
    "AXSplitter",
    "AXStaticText",
    "AXSwitch",
    "AXTextArea",
    "AXTextField",
]

// Inspect the advertised actions instead of assuming every custom view or
// image is clickable. WebKit can expose a canvas as an image or a group.
let customControlRoles: Set<String> = [
    "AXCanvas", "AXGenericElement", "AXGroup", "AXImage", "AXUnknown",
]

let preferredActionNames: [String] = [
    kAXPressAction as String,
    "AXConfirm",
    "AXPick",
    "AXOpen",
    "AXShowMenu",
    "AXRaise",
]

let visibleCollectionAttributes: [String: String] = [
    "AXBrowser": "AXVisibleColumns",
    "AXList": "AXVisibleRows",
    "AXOutline": "AXVisibleRows",
    "AXTable": "AXVisibleRows",
]

let roleSpecificChildAttributes: [String: [String]] = [
    "AXBrowser": ["AXColumns"],
    "AXList": ["AXRows", "AXSelectedRows"],
    "AXOutline": ["AXRows", "AXSelectedRows"],
    "AXTable": ["AXRows", "AXSelectedRows", "AXColumns"],
    "AXTabGroup": ["AXTabs", "AXSelectedChildren"],
    // A sheet or toolbar is not a substitute for the window's other controls.
    "AXWindow": ["AXSheets", "AXToolbar", "AXSheet", "AXChildren"],
]

// CEF, Electron and WebKit hosts expose their entire DOM under AXGroup,
// AXWebArea, AXScrollArea, AXSplitGroup and AXGenericElement below the app's
// window.
let safeFallbackChildRoles: Set<String> = [
    "AXApplication",
    "AXBrowser",
    "AXCanvas",
    // Mail/Finder/Notes table cells contain the actual content nodes
    // (AXUnknown view holders + AXText fields for sender/date/subject).
    "AXCell",
    "AXGenericElement",
    "AXGroup",
    "AXImage",
    "AXList",
    "AXMenu",
    "AXMenuBar",
    "AXMenuItem",
    "AXMenuButton",
    "AXOutline",
    "AXPopover",
    "AXPopUpButton",
    "AXRow",
    "AXScrollArea",
    "AXSheet",
    "AXSplitGroup",
    "AXTable",
    "AXTabGroup",
    "AXToolbar",
    // AppKit table cells often nest their content nodes under a custom
    // AXUnknown view holder (e.g. `Mail.messageList.cell.view`).
    "AXUnknown",
    "AXWebArea",
    "AXWindow",
]

let namedKeyCodes: [String: CGKeyCode] = [
    "return": 36,
    "enter": 36,
    "kp_enter": 76,
    "tab": 48,
    "space": 49,
    "escape": 53,
    "esc": 53,
    "delete": 51,
    "backspace": 51,
    "forwarddelete": 117,
    "kp_delete": 71,
    "up": 126,
    "down": 125,
    "left": 123,
    "right": 124,
    "arrowup": 126,
    "arrowdown": 125,
    "arrowleft": 123,
    "arrowright": 124,
    "grave": 50,
    "backtick": 50,
    "`": 50,
    "minus": 27,
    "-": 27,
    "equal": 24,
    "equals": 24,
    "=": 24,
    "leftbracket": 33,
    "[": 33,
    "rightbracket": 30,
    "]": 30,
    "semicolon": 41,
    ";": 41,
    "quote": 39,
    "'": 39,
    "comma": 43,
    ",": 43,
    "period": 47,
    ".": 47,
    "slash": 44,
    "/": 44,
    "backslash": 42,
    "\\": 42,
    "home": 115,
    "end": 119,
    "pageup": 116,
    "page_up": 116,
    "pagedown": 121,
    "page_down": 121,
    "f1": 122,
    "f2": 120,
    "f3": 99,
    "f4": 118,
    "f5": 96,
    "f6": 97,
    "f7": 98,
    "f8": 100,
    "f9": 101,
    "f10": 109,
    "f11": 103,
    "f12": 111,
    "f13": 105,
    "f14": 107,
    "f15": 113,
    "f16": 106,
    "f17": 64,
    "f18": 79,
    "f19": 80,
    "f20": 90,
    "kp_0": 82,
    "kp_1": 83,
    "kp_2": 84,
    "kp_3": 85,
    "kp_4": 86,
    "kp_5": 87,
    "kp_6": 88,
    "kp_7": 89,
    "kp_8": 91,
    "kp_9": 92,
    "kp_decimal": 65,
    "kp_separator": 65,
    "kp_multiply": 67,
    "kp_add": 69,
    "kp_subtract": 78,
    "kp_divide": 75,
    "kp_equal": 81,
    "kp_clear": 71,
    "capslock": 57,
    "caps_lock": 57,
    "help": 114,
    "volumeup": 72,
    "volumedown": 73,
    "mute": 74,
]

let letterKeyCodes: [String: CGKeyCode] = [
    "a": 0,
    "b": 11,
    "c": 8,
    "d": 2,
    "e": 14,
    "f": 3,
    "g": 5,
    "h": 4,
    "i": 34,
    "j": 38,
    "k": 40,
    "l": 37,
    "m": 46,
    "n": 45,
    "o": 31,
    "p": 35,
    "q": 12,
    "r": 15,
    "s": 1,
    "t": 17,
    "u": 32,
    "v": 9,
    "w": 13,
    "x": 7,
    "y": 16,
    "z": 6,
]

let digitKeyCodes: [String: CGKeyCode] = [
    "0": 29,
    "1": 18,
    "2": 19,
    "3": 20,
    "4": 21,
    "5": 23,
    "6": 22,
    "7": 26,
    "8": 28,
    "9": 25,
]

func traceEnabled() -> Bool {
    ProcessInfo.processInfo.environment["STELLA_COMPUTER_TRACE"] == "1"
}

func trace(_ message: @autoclosure () -> String) {
    guard traceEnabled() else { return }
    fputs("[trace] \(message())\n", stderr)
}

let daemonScopedEnvironmentKeys: [String] = [
    "STELLA_COMPUTER_ALLOW_HID",
    "STELLA_COMPUTER_ALWAYS_SIMULATE_CLICK",
    "STELLA_COMPUTER_ALWAYS_SIMULATE_INPUT",
    "STELLA_COMPUTER_APP_INSTRUCTIONS_DIR",
    "STELLA_COMPUTER_FORBIDDEN_BUNDLES",
    "STELLA_COMPUTER_FORBIDDEN_URL_SUBSTRINGS",
    "STELLA_COMPUTER_MIN_CONFIDENCE",
    "STELLA_COMPUTER_MIN_GAP",
    "STELLA_COMPUTER_NO_INLINE_SCREENSHOT",
    "STELLA_COMPUTER_NO_OVERLAY",
    "STELLA_COMPUTER_NO_RAISE",
    "STELLA_COMPUTER_RAISE",
    "STELLA_COMPUTER_SESSION",
    "STELLA_COMPUTER_STATE_DIR",
    "STELLA_COMPUTER_TRACE",
]

let baseForbiddenBundleIdentifiers: Set<String> = [
    "com.apple.systempreferences",
    "com.apple.SystemSettings",
    "com.apple.keychainaccess",
    "com.apple.security.Keychain-Access",
    "com.apple.SecurityAgent",
    "com.apple.LocalAuthentication.UIAgent",
    "com.1password.1password",
    "com.1password.1password7",
    "com.agilebits.onepassword7",
    "com.lastpass.lastpassmacdesktop",
    "com.bitwarden.desktop",
    "com.dashlane.dashlane",
]

func forbiddenBundleIdentifiers() -> Set<String> {
    var set = baseForbiddenBundleIdentifiers
    if let extra = ProcessInfo.processInfo.environment["STELLA_COMPUTER_FORBIDDEN_BUNDLES"] {
        for piece in extra.split(separator: ",") {
            let trimmed = piece.trimmingCharacters(in: .whitespaces)
            if !trimmed.isEmpty {
                set.insert(trimmed)
            }
        }
    }
    return set
}

let bundledAppInstructions: [String: String] = [
    "com.apple.iCal": """
        # Calendar Computer Use

        - Switch views via the toolbar segmented control (Day/Week/Month/Year).
        - Create events by double-clicking an empty time slot, then editing the inline popover.
          Use `set-value` on the title field; `press tab` to advance to the date/time fields.
        - Avoid relying on All-Day-toggle keyboard shortcuts; they are different per locale.
        - For recurring events open the inline popover, click "None" next to "repeat", and pick.
        """,
    "com.apple.MobileSMS": """
        # Messages Computer Use

        - Conversations live under the sidebar table; refs in that list are the threads.
        - To send a message, focus the message text area (it's an `AXTextArea`, settable string),
          then `press return`. Do NOT paste multi-line content as a single keystroke; type-text
          chunks at 200 chars and Messages may flatten the rest.
        - Attachments via `drag-element --type file` work for images/files in /tmp.
        - Never act on conversations whose name contains 2-factor codes, security alerts, or
          banking institutions; surface the request to the user instead.
        """,
    "com.apple.Notes": """
        # Notes Computer Use

        - The note body is an `AXTextArea` that supports rich text.
        - For headings: focus body, type text, then `press cmd+shift+t`. For bullets: `cmd+shift+7`.
          List indent: tab / shift+tab inside a list item.
        - Switching folders: click the folder ref in the sidebar; the body re-renders, so refs
          in the body change. Take a fresh snapshot after switching.
        """,
    "com.apple.finder": """
        # Finder Computer Use

        - Sidebar entries are `AXRow` rows under an `AXOutline`; click to navigate. List-view
          rows expose a settable `AXTextField` for filenames — DO NOT call `set-value` on it
          unless the user explicitly asked to rename a file.
        - Splitter: `set-value` works on the `AXSplitter` (numeric position).
        - Search: `press cmd+f` then `type` into the search field; Finder switches to a
          "Searching" window with refreshed refs.
        - Drag-to-move files: prefer `drag-element --type file` from a row ref to a destination
          folder ref. The raw `drag` command will not produce a real Finder file move.
        """,
    "com.spotify.client": """
        ## Spotify Computer Use

        Spotify is web-view-backed. The accessibility tree usually exposes the main content
        (search, playlists, `Play <name>` buttons, and song rows). Prefer semantic refs; when the
        tree is sparse, use one coordinate `sky.click({app, x, y})`. Avoid coordinate double-clicks
        on backgrounded song rows; click a labeled Play control or focus the row and press Return.
        Playback and search results update asynchronously, so call `sky.get_app_state({app})` before
        retrying or changing course. Focus the search field before pressing Return.
        """,
    "com.apple.MobileSafari": """
        # Safari Computer Use

        - Tab strip is the `AXTabGroup`; addressbar is an `AXTextField` with title "Address".
        - To navigate: click the address bar, `set-value` the URL, then `press return`.
        - Page content is OOP and may not surface in the AX tree; if you need DOM-level access,
          prefer stella-browser.
        """,
    "com.apple.Safari": """
        # Safari Computer Use

        - Tab strip is the `AXTabGroup`; addressbar is an `AXTextField` with title "Address".
        - To navigate: click the address bar, `set-value` the URL, then `press return`.
        - Page content is OOP and may not surface in the AX tree; if you need DOM-level access,
          prefer stella-browser.
        """,
]

func bundleAppInstructions(for bundleId: String?) -> String? {
    guard let bundleId, !bundleId.isEmpty else { return nil }
    if let exact = bundledAppInstructions[bundleId] {
        return exact
    }
    if let extraDir = ProcessInfo.processInfo.environment["STELLA_COMPUTER_APP_INSTRUCTIONS_DIR"] {
        let url = URL(fileURLWithPath: extraDir)
            .appendingPathComponent("\(bundleId).md")
        if let data = try? String(contentsOf: url, encoding: .utf8), !data.isEmpty {
            return data
        }
    }
    return nil
}

let baseForbiddenUrlSubstrings: [String] = [
    "accounts.google.com/signin",
    "appleid.apple.com",
    "login.microsoftonline.com",
    "secure.bankofamerica.com",
    "wellsfargo.com/online-banking",
    "chase.com/digital",
    "paypal.com/signin",
    "stripe.com/login",
    "github.com/login",
    "auth0.com/login",
    "okta.com/login",
]

func forbiddenUrlSubstrings() -> [String] {
    var list = baseForbiddenUrlSubstrings
    if let extra = ProcessInfo.processInfo.environment["STELLA_COMPUTER_FORBIDDEN_URL_SUBSTRINGS"] {
        for piece in extra.split(separator: ",") {
            let trimmed = piece.trimmingCharacters(in: .whitespaces)
            if !trimmed.isEmpty {
                list.append(trimmed)
            }
        }
    }
    return list
}

let axMessagingTimeoutSeconds: Float = 0.5
let axRetryAttempts = 2
let axRetrySleepUSec: useconds_t = 30_000

// These host UI in helper child processes via Chromium / WebKit frame trees,
// so AX queries against them can fail with `cannotComplete`.
let oopHostingBundleIdentifierPrefixes: [String] = [
    "com.google.Chrome",
    "com.brave.Browser",
    "company.thebrowser.Browser",
    "com.microsoft.edgemac",
    "com.apple.Safari",
    "com.operasoftware.Opera",
    "com.vivaldi.Vivaldi",
    "com.todesktop.",
    "com.electron",
    "com.github.Electron",
]

func encodedJson<T: Encodable>(_ payload: T) throws -> String {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    let data = try encoder.encode(payload)
    return String(data: data, encoding: .utf8) ?? "{\"ok\":false,\"error\":\"failed to encode response\"}"
}

func commandResult<T: Encodable>(
    _ payload: T,
    code: Int32 = 0,
    stderr: String = ""
) -> CommandExecutionResult {
    let stdout: String
    do {
        stdout = try encodedJson(payload)
    } catch {
        stdout = "{\"ok\":false,\"error\":\"failed to encode response\"}"
    }
    return CommandExecutionResult(status: code, stdout: stdout, stderr: stderr)
}

func emitCommandResult(_ result: CommandExecutionResult) -> Never {
    print(result.stdout)
    if !result.stderr.isEmpty {
        fputs("\(result.stderr)\n", stderr)
    }
    exit(result.status)
}

func isAccessibilityTrusted() -> Bool {
    return AXIsProcessTrusted()
}

func openAccessibilitySettings() {
    guard let url = URL(
        string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
    ) else {
        return
    }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    process.arguments = [url.absoluteString]
    try? process.run()
}

func waitForAccessibilityPermission(timeoutMs: Int) -> Bool {
    if isAccessibilityTrusted() {
        return true
    }

    let deadline = Date().addingTimeInterval(Double(max(timeoutMs, 0)) / 1000.0)
    while Date() < deadline {
        Thread.sleep(forTimeInterval: 0.5)
        if isAccessibilityTrusted() {
            return true
        }
    }
    return isAccessibilityTrusted()
}

func exitWithJson<T: Encodable>(_ payload: T, code: Int32 = 0) -> Never {
    emitCommandResult(commandResult(payload, code: code))
}

func normalized(_ value: String?) -> String {
    guard let value else { return "" }
    return value
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
}

func trimmed(_ value: String?) -> String? {
    guard let value else { return nil }
    let result = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return result.isEmpty ? nil : result
}

func truncatedValueDigest(_ value: String?, limit: Int = 160) -> String? {
    guard let value = trimmed(value), value.count > limit else { return nil }
    let digest = SHA256.hash(data: Data(value.utf8))
        .prefix(12)
        .map { String(format: "%02x", $0) }
        .joined()
    return "\(value.count):\(digest)"
}

func truncateValue(_ value: String?, limit: Int = 160) -> String? {
    guard let value = trimmed(value) else { return nil }
    if value.count <= limit {
        return value
    }
    let index = value.index(value.startIndex, offsetBy: limit)
    return String(value[..<index]) + "..."
}

func tokenSet(fromNormalized value: String) -> Set<String> {
    guard !value.isEmpty else { return [] }
    let separators = CharacterSet.alphanumerics.inverted
    let tokens = value
        .components(separatedBy: separators)
        .filter { !$0.isEmpty }
    return Set(tokens)
}

func normalizedTokens(_ value: String?) -> Set<String> {
    tokenSet(fromNormalized: normalized(value))
}

func preparedText(_ value: String?) -> PreparedTextMatch {
    let normalizedValue = normalized(value)
    return PreparedTextMatch(
        normalized: normalizedValue,
        tokens: tokenSet(fromNormalized: normalizedValue)
    )
}

func tokenSimilarityScore(_ lhs: PreparedTextMatch, _ rhs: PreparedTextMatch, maxScore: Int) -> Int {
    guard !lhs.tokens.isEmpty, !rhs.tokens.isEmpty else { return 0 }
    let overlap = lhs.tokens.intersection(rhs.tokens).count
    guard overlap > 0 else { return 0 }
    let union = lhs.tokens.union(rhs.tokens).count
    let similarity = Double(overlap) / Double(max(union, 1))
    return Int((Double(maxScore) * similarity).rounded())
}

func tokenSimilarityScore(_ lhs: String?, _ rhs: String?, maxScore: Int) -> Int {
    let lhsTokens = normalizedTokens(lhs)
    let rhsTokens = normalizedTokens(rhs)
    guard !lhsTokens.isEmpty, !rhsTokens.isEmpty else { return 0 }
    let overlap = lhsTokens.intersection(rhsTokens).count
    guard overlap > 0 else { return 0 }
    let union = lhsTokens.union(rhsTokens).count
    let similarity = Double(overlap) / Double(max(union, 1))
    return Int((Double(maxScore) * similarity).rounded())
}

func containsNormalizedString(_ lhs: PreparedTextMatch, _ rhs: PreparedTextMatch) -> Bool {
    guard !lhs.normalized.isEmpty, !rhs.normalized.isEmpty else { return false }
    return lhs.normalized.contains(rhs.normalized) || rhs.normalized.contains(lhs.normalized)
}

func containsNormalizedString(_ lhs: String?, _ rhs: String?) -> Bool {
    let left = normalized(lhs)
    let right = normalized(rhs)
    guard !left.isEmpty, !right.isEmpty else { return false }
    return left.contains(right) || right.contains(left)
}

func derivedScreenshotPath(for statePath: String) -> String {
    let url = URL(fileURLWithPath: statePath)
    let stem = url.deletingPathExtension().path
    return stem + ".png"
}

func derivedFailureScreenshotPath(for statePath: String) -> String {
    let url = URL(fileURLWithPath: statePath)
    let stem = url.deletingPathExtension().path
    return stem + "-failure.png"
}

func isoTimestamp(_ date: Date = Date()) -> String {
    ISO8601DateFormatter().string(from: date)
}

func rectFrom(position: CGPoint?, size: CGSize?) -> Rect? {
    guard let position, let size else { return nil }
    return Rect(
        x: Double(position.x),
        y: Double(position.y),
        width: Double(size.width),
        height: Double(size.height)
    )
}

func rectToCGRect(_ rect: Rect) -> CGRect {
    CGRect(x: rect.x, y: rect.y, width: rect.width, height: rect.height)
}

func frameCenter(_ rect: Rect) -> CGPoint {
    CGPoint(
        x: rect.x + (rect.width / 2.0),
        y: rect.y + (rect.height / 2.0)
    )
}

final class AxDiagnostics {
    static let shared = AxDiagnostics()
    private(set) var oopHits = 0
    private(set) var transientRetries = 0

    func recordOOP() { oopHits += 1 }
    func recordTransientRetry() { transientRetries += 1 }
    func reset() {
        oopHits = 0
        transientRetries = 0
    }

    func warnings() -> [String] {
        var out: [String] = []
        if oopHits > 0 {
            out.append("Some elements live in helper processes (OOP) and could not be inspected directly (\(oopHits) attribute reads).")
        }
        return out
    }
}

@discardableResult
func axAttributeValueRaw(
    _ element: AXUIElement,
    _ attribute: String
) -> (AnyObject?, AXError) {
    trace("attr:start id=\(elementHash(element)) name=\(attribute)")
    var value: AnyObject?
    var attempt = 0
    var lastResult: AXError = .success
    while attempt <= axRetryAttempts {
        let result = AXUIElementCopyAttributeValue(
            element,
            attribute as CFString,
            &value
        )
        lastResult = result
        if result == .success {
            trace("attr:end id=\(elementHash(element)) name=\(attribute) result=ok")
            return (value, .success)
        }
        // Only retry on transient cannotComplete; everything else is final
        // (e.g. attributeUnsupported, noValue, invalidUIElement).
        if result != .cannotComplete {
            trace("attr:end id=\(elementHash(element)) name=\(attribute) result=\(result.rawValue)")
            if result == .noValue {
                return (nil, .noValue)
            }
            if result == .cannotComplete {
                AxDiagnostics.shared.recordOOP()
            }
            return (nil, result)
        }
        attempt += 1
        if attempt > axRetryAttempts {
            break
        }
        AxDiagnostics.shared.recordTransientRetry()
        usleep(axRetrySleepUSec)
    }
    trace("attr:end id=\(elementHash(element)) name=\(attribute) result=cannotComplete after \(attempt) retries")
    AxDiagnostics.shared.recordOOP()
    return (nil, lastResult)
}

func axAttributeValue(_ element: AXUIElement, _ attribute: String) -> AnyObject? {
    let (value, _) = axAttributeValueRaw(element, attribute)
    return value
}

// Without `.stopOnError`, one bad attribute doesn't poison the rest of the
// read.
func axBatchedAttributes(
    _ element: AXUIElement,
    _ attributes: [String]
) -> [String: AnyObject] {
    guard !attributes.isEmpty else { return [:] }
    let attrArray = attributes as CFArray
    var values: CFArray?
    let result = AXUIElementCopyMultipleAttributeValues(
        element,
        attrArray,
        AXCopyMultipleAttributeOptions(rawValue: 0),
        &values
    )
    if result != .success {
        if result == .cannotComplete {
            AxDiagnostics.shared.recordOOP()
        }
        return [:]
    }
    guard let values, CFArrayGetCount(values) == attributes.count else {
        return [:]
    }
    var dict: [String: AnyObject] = [:]
    for index in 0..<CFArrayGetCount(values) {
        let raw = CFArrayGetValueAtIndex(values, index)
        guard let raw else { continue }
        let value = unsafeBitCast(raw, to: AnyObject.self)
        if CFGetTypeID(value) == CFNullGetTypeID() { continue }
        if CFGetTypeID(value) == AXValueGetTypeID(),
           AXValueGetType(value as! AXValue) == .axError {
            continue
        }
        dict[attributes[index]] = value
    }
    return dict
}

func axStringValue(_ element: AXUIElement, _ attribute: String) -> String? {
    guard let rawValue = axAttributeValue(element, attribute) else {
        return nil
    }
    if let stringValue = rawValue as? String {
        return trimmed(stringValue)
    }
    if let numberValue = rawValue as? NSNumber {
        return numberValue.stringValue
    }
    return nil
}

func axUntrimmedStringValue(_ element: AXUIElement, _ attribute: String) -> String? {
    guard let rawValue = axAttributeValue(element, attribute) else { return nil }
    if let stringValue = rawValue as? String { return stringValue }
    if let numberValue = rawValue as? NSNumber { return numberValue.stringValue }
    return nil
}

func axBoolValue(_ element: AXUIElement, _ attribute: String) -> Bool? {
    guard let rawValue = axAttributeValue(element, attribute) else {
        return nil
    }
    if let boolValue = rawValue as? Bool {
        return boolValue
    }
    if let numberValue = rawValue as? NSNumber {
        return numberValue.boolValue
    }
    return nil
}

func axAttributeSettable(_ element: AXUIElement, _ attribute: String) -> Bool? {
    var settable = DarwinBoolean(false)
    let result = AXUIElementIsAttributeSettable(
        element,
        attribute as CFString,
        &settable
    )
    guard result == .success else {
        if result == .cannotComplete {
            AxDiagnostics.shared.recordOOP()
        }
        return nil
    }
    return settable.boolValue
}

func numericValueTypeName(_ number: NSNumber) -> String {
    if CFGetTypeID(number) == CFBooleanGetTypeID() {
        return "boolean"
    }
    let cfType = CFNumberGetType(number)
    switch cfType {
    case .float32Type, .float64Type, .floatType, .doubleType, .cgFloatType:
        return "float"
    default:
        return "integer"
    }
}

func axPointValue(_ element: AXUIElement, _ attribute: String) -> CGPoint? {
    guard let rawValue = axAttributeValue(element, attribute) else { return nil }
    guard CFGetTypeID(rawValue) == AXValueGetTypeID() else { return nil }
    let axValue = rawValue as! AXValue
    guard AXValueGetType(axValue) == .cgPoint else { return nil }
    var point = CGPoint.zero
    return AXValueGetValue(axValue, .cgPoint, &point) ? point : nil
}

func axSizeValue(_ element: AXUIElement, _ attribute: String) -> CGSize? {
    guard let rawValue = axAttributeValue(element, attribute) else { return nil }
    guard CFGetTypeID(rawValue) == AXValueGetTypeID() else { return nil }
    let axValue = rawValue as! AXValue
    guard AXValueGetType(axValue) == .cgSize else { return nil }
    var size = CGSize.zero
    return AXValueGetValue(axValue, .cgSize, &size) ? size : nil
}

func axElementValue(_ element: AXUIElement, _ attribute: String) -> AXUIElement? {
    coerceElement(axAttributeValue(element, attribute))
}

func axElementArrayValue(_ element: AXUIElement, _ attribute: String) -> [AXUIElement] {
    let results = coerceElementArray(axAttributeValue(element, attribute))
    trace("attr:array id=\(elementHash(element)) name=\(attribute) count=\(results.count)")
    return results
}

func elementHash(_ element: AXUIElement) -> Int {
    Int(truncatingIfNeeded: CFHash(element))
}

func appendUniqueElement(
    _ candidate: AXUIElement?,
    into elements: inout [AXUIElement],
    excluding parent: AXUIElement? = nil
) {
    guard let candidate else { return }
    if let parent, CFEqual(candidate, parent) {
        return
    }
    if elements.contains(where: { CFEqual($0, candidate) }) {
        return
    }
    elements.append(candidate)
}

func appendUniqueElements(
    _ candidates: [AXUIElement],
    into elements: inout [AXUIElement],
    excluding parent: AXUIElement? = nil
) {
    for candidate in candidates {
        appendUniqueElement(candidate, into: &elements, excluding: parent)
    }
}

private let visibleChildAttributes = ["AXVisibleChildren", "AXContents", "AXVisibleRows", "AXVisibleColumns"]

func axChildren(
    _ element: AXUIElement,
    role: String? = nil,
    prefetched: [String: AnyObject]? = nil
) -> [AXUIElement] {
    let attributes = prefetched ?? axBatchedAttributes(element, ["AXRole"] + visibleChildAttributes)
    let role = role ?? coerceString(attributes["AXRole"]) ?? "AXUnknown"
    // AppKit exposes the entire unopened menu here. This also applies to
    // candidate re-resolution and the role-less descendant click walkers.
    guard role != "AXMenuBarItem" else { return [] }

    var results: [AXUIElement] = []
    var seen: Set<Int> = [elementHash(element)]
    func append(_ value: AnyObject?) {
        // AXContents in particular can be either a single object or an array.
        let children = coerceElement(value).map { [$0] } ?? coerceElementArray(value)
        for child in children where seen.insert(elementHash(child)).inserted {
            results.append(child)
        }
    }

    // Never request AXRows, AXColumns or AXChildren speculatively. Mail can
    // expose 5,032 rows through AXRows for just 30 visible messages.
    append(attributes["AXVisibleChildren"])
    if let visible = visibleCollectionAttributes[role] {
        append(attributes[visible])
        if !results.isEmpty { return results }
    }
    append(attributes["AXContents"])
    if let names = roleSpecificChildAttributes[role] {
        let extra = axBatchedAttributes(element, names)
        for name in names { append(extra[name]) }
        if extra["AXChildren"] != nil { return results }
    }
    // These can report only part of their contents as visible, including
    // when the menu of a pop-up button is already open.
    let partial = role == "AXSheet" || role == "AXPopover" || role == "AXPopUpButton"
    if (results.isEmpty || partial) && safeFallbackChildRoles.contains(role) {
        append(axAttributeValue(element, kAXChildrenAttribute as String))
    }
    return results
}

func axActions(_ element: AXUIElement) -> [String] {
    trace("actions:start id=\(elementHash(element))")
    var actionsRef: CFArray?
    let result = AXUIElementCopyActionNames(element, &actionsRef)
    if result == .cannotComplete {
        AxDiagnostics.shared.recordOOP()
    }
    guard result == .success, let actionsRef else {
        trace("actions:end id=\(elementHash(element)) result=\(result.rawValue) count=0")
        return []
    }
    let actions = (actionsRef as NSArray)
        .compactMap { $0 as? String }
        .map { normalizeAxActionName($0) }
    trace("actions:end id=\(elementHash(element)) result=\(result.rawValue) count=\(actions.count)")
    return actions
}

// macOS Mail (and a handful of other AppKit apps) surfaces NSAccessibilityCustomAction
// objects through `AXUIElementCopyActionNames` whose `description` is the multi-line
// `Name:X\nTarget:0x0\nSelector:(null)` block instead of the bare action label.
private func normalizeAxActionName(_ raw: String) -> String {
    guard raw.contains("Name:") else { return raw }
    if let nameRange = raw.range(of: "Name:") {
        let after = raw[nameRange.upperBound...]
        let endIndex = after.firstIndex(where: { $0 == "\n" }) ?? after.endIndex
        let extracted = after[..<endIndex].trimmingCharacters(in: .whitespaces)
        if !extracted.isEmpty {
            return extracted
        }
    }
    return raw
}

func coerceString(_ raw: AnyObject?) -> String? {
    guard let raw else { return nil }
    if let s = raw as? String { return trimmed(s) }
    if let n = raw as? NSNumber { return n.stringValue }
    return nil
}

func coerceBool(_ raw: AnyObject?) -> Bool? {
    guard let raw else { return nil }
    if let b = raw as? Bool { return b }
    if let n = raw as? NSNumber { return n.boolValue }
    return nil
}

func coerceElement(_ raw: AnyObject?) -> AXUIElement? {
    guard let raw else { return nil }
    guard CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
    return unsafeBitCast(raw, to: AXUIElement.self)
}

func coerceElementArray(_ raw: AnyObject?) -> [AXUIElement] {
    guard let raw else { return [] }
    guard CFGetTypeID(raw) == CFArrayGetTypeID() else { return [] }
    let arrayValue = unsafeBitCast(raw, to: CFArray.self)
    let count = CFArrayGetCount(arrayValue)
    var results: [AXUIElement] = []
    results.reserveCapacity(count)
    for index in 0..<count {
        guard let pointer = CFArrayGetValueAtIndex(arrayValue, index),
              let child = coerceElement(unsafeBitCast(pointer, to: AnyObject.self)) else { continue }
        results.append(child)
    }
    return results
}

func coercePoint(_ raw: AnyObject?) -> CGPoint? {
    guard let raw else { return nil }
    guard CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
    let axValue = raw as! AXValue
    guard AXValueGetType(axValue) == .cgPoint else { return nil }
    var point = CGPoint.zero
    return AXValueGetValue(axValue, .cgPoint, &point) ? point : nil
}

func coerceSize(_ raw: AnyObject?) -> CGSize? {
    guard let raw else { return nil }
    guard CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
    let axValue = raw as! AXValue
    guard AXValueGetType(axValue) == .cgSize else { return nil }
    var size = CGSize.zero
    return AXValueGetValue(axValue, .cgSize, &size) ? size : nil
}

func coerceURL(_ raw: AnyObject?) -> String? {
    guard let raw else { return nil }
    if let url = raw as? URL { return url.absoluteString }
    if let s = raw as? String { return trimmed(s) }
    return nil
}

func valueTypeName(_ raw: AnyObject?) -> String? {
    guard let raw else { return nil }
    if CFGetTypeID(raw) == CFBooleanGetTypeID() {
        return "boolean"
    }
    if let stringValue = raw as? String, !stringValue.isEmpty {
        return "string"
    }
    if let urlValue = raw as? URL, !urlValue.absoluteString.isEmpty {
        return "string"
    }
    if let numberValue = raw as? NSNumber {
        return numericValueTypeName(numberValue)
    }
    guard CFGetTypeID(raw) == AXValueGetTypeID() else {
        return nil
    }
    let axValue = raw as! AXValue
    switch AXValueGetType(axValue) {
    case .cgPoint: return "point"
    case .cgSize: return "size"
    case .cgRect: return "rect"
    case .cfRange: return "range"
    case .axError: return "error"
    case .illegal: return nil
    @unknown default: return nil
    }
}

func fallbackWindowElement(for app: AXUIElement) -> AXUIElement? {
    let windows = axElementArrayValue(app, kAXWindowsAttribute as String).filter(isUsableWindowElement)
    let preferredSubroles: Set<String> = ["AXStandardWindow", "AXDialog", "AXSystemDialog", "AXFloatingWindow"]
    return windows.first {
        preferredSubroles.contains(axStringValue($0, kAXSubroleAttribute as String) ?? "")
    } ?? windows.first
}

func modalWindowElements(for app: AXUIElement) -> [AXUIElement] {
    axElementArrayValue(app, kAXWindowsAttribute as String).filter {
        isUsableWindowElement($0) && axBoolValue($0, "AXModal") == true
    }
}

func modalDialogWarnings(for target: AppTarget) -> [String] {
    modalWindowElements(for: target.axApp).map { window in
        let texts = axElementArrayValue(window, kAXChildrenAttribute as String)
            .filter { axStringValue($0, kAXRoleAttribute as String) == kAXStaticTextRole as String }
            .compactMap { axStringValue($0, kAXValueAttribute as String) }
            .filter { !$0.isEmpty }
        let label = ([axStringValue(window, kAXTitleAttribute as String) ?? ""] + texts)
            .filter { !$0.isEmpty }
            .prefix(2)
            .joined(separator: " ")
        let described = label.isEmpty ? "" : " (\(truncateValue(label) ?? label))"
        return "A modal dialog\(described) is open and blocks input to the app's other windows. "
            + "It is listed first in this state: click one of its buttons or press Return/Escape with this state_id, then observe again."
    }
}

func snapshotRoots(for app: AXUIElement) -> [AXUIElement] {
    var roots: [AXUIElement] = []
    let rootBatch = axBatchedAttributes(
        app,
        [
            kAXFocusedWindowAttribute as String,
            kAXMainWindowAttribute as String,
            kAXFocusedUIElementAttribute as String,
        ]
    )

    appendUniqueElements(modalWindowElements(for: app), into: &roots, excluding: app)
    appendUniqueElement(
        usableWindowElement(coerceElement(rootBatch[kAXFocusedWindowAttribute as String])),
        into: &roots,
        excluding: app
    )
    appendUniqueElement(
        usableWindowElement(coerceElement(rootBatch[kAXMainWindowAttribute as String])),
        into: &roots,
        excluding: app
    )
    if !roots.contains(where: isUsableWindowElement) {
        appendUniqueElement(
            fallbackWindowElement(for: app),
            into: &roots,
            excluding: app
        )
    }
    appendUniqueElement(
        coerceElement(rootBatch[kAXFocusedUIElementAttribute as String]),
        into: &roots,
        excluding: app
    )
    if roots.isEmpty {
        roots.append(app)
    }

    return roots
}

func isUsableWindowElement(_ element: AXUIElement) -> Bool {
    axStringValue(element, kAXRoleAttribute as String) == kAXWindowRole as String &&
        axBoolValue(element, kAXMinimizedAttribute as String) != true
}

func usableWindowElement(_ element: AXUIElement?) -> AXUIElement? {
    guard let element, isUsableWindowElement(element) else {
        return nil
    }
    return element
}

func firstAnyWindow(for app: AXUIElement) -> AXUIElement? {
    axElementValue(app, kAXFocusedWindowAttribute as String) ??
        axElementValue(app, kAXMainWindowAttribute as String) ??
        axElementArrayValue(app, kAXWindowsAttribute as String).first {
            axStringValue($0, kAXRoleAttribute as String) == kAXWindowRole as String
        }
}

func setBoolAttribute(_ attribute: String, on element: AXUIElement, value: Bool) -> Bool {
    AXUIElementSetAttributeValue(
        element,
        attribute as CFString,
        value ? kCFBooleanTrue : kCFBooleanFalse
    ) == .success
}

func recoverHiddenTargetWindowIfNeeded(
    _ target: AppTarget,
    allowRaise: Bool
) throws -> [String] {
    let hasUsableWindow = snapshotRoots(for: target.axApp).contains(where: isUsableWindowElement)
    if !target.app.isHidden, hasUsableWindow {
        return []
    }

    let appName = target.app.localizedName ?? target.app.bundleIdentifier ?? "pid \(target.app.processIdentifier)"
    let windows = axElementArrayValue(target.axApp, kAXWindowsAttribute as String)
    if !target.app.isHidden, windows.isEmpty {
        return [
            "'\(appName)' has no open windows; showing its app-level elements (menu bar, Dock items, status items) instead."
        ]
    }
    let unavailableReason = target.app.isHidden
        ? "hidden"
        : "minimized or has no window on the current Space"
    guard allowRaise else {
        throw failure(
            "Target app '\(appName)' is \(unavailableReason), so its window cannot be observed in the background. "
            + "Call get_app_state again with raise: true to unhide or restore it (this brings the window on screen), "
            + "or ask the user to bring it back."
        )
    }

    var recovered = false
    if target.app.isHidden {
        recovered = target.app.unhide() || recovered
    }

    if let window = firstAnyWindow(for: target.axApp) {
        if axBoolValue(window, kAXMinimizedAttribute as String) == true {
            recovered = setBoolAttribute(kAXMinimizedAttribute as String, on: window, value: false) || recovered
        }
        if axActions(window).contains(where: { normalized($0) == normalized(kAXRaiseAction as String) }) {
            recovered = AXUIElementPerformAction(window, kAXRaiseAction as CFString) == .success || recovered
        }
        recovered = setBoolAttribute(kAXMainAttribute as String, on: window, value: true) || recovered
        recovered = setBoolAttribute(kAXFocusedAttribute as String, on: window, value: true) || recovered
    }

    // Opening an app macOS has lost track of starts it a second time.
    if target.app.isListed,
       !snapshotRoots(for: target.axApp).contains(where: isUsableWindowElement),
       let bundleURL = target.app.bundleURL {
        recovered = openApplication(at: bundleURL) || recovered
    }

    if recovered {
        let deadline = Date().addingTimeInterval(2.0)
        while Date() < deadline && (
            target.app.isHidden
                || !snapshotRoots(for: target.axApp).contains(where: isUsableWindowElement)
        ) {
            Thread.sleep(forTimeInterval: 0.015)
        }
    }

    guard !target.app.isHidden,
          snapshotRoots(for: target.axApp).contains(where: isUsableWindowElement) else {
        throw failure("Failed to restore a visible window for '\(appName)' even with raise: true. Ask the user to show the window, then observe again.")
    }
    return ["Recovered hidden/minimized target '\(appName)' because raise: true was requested."]
}

func primaryLabel(
    title: String?,
    description: String?,
    value: String?,
    identifier: String?
) -> String? {
    truncateValue(title) ??
        truncateValue(description) ??
        truncateValue(value) ??
        truncateValue(identifier)
}

func nodeSignature(
    role: String,
    title: String?,
    description: String?,
    identifier: String?
) -> String {
    let label = primaryLabel(
        title: title,
        description: description,
        value: nil,
        identifier: identifier
    )
    return label.map { "\(role):\(normalized($0))" } ?? role
}

private let nodeAttributes = [
    "AXRole", "AXSubrole", "AXTitle", "AXDescription", "AXLabel", "AXTitleUIElement",
    "AXIdentifier", "AXValue", "AXValueDescription", "AXHelp", "AXURL", "AXFocused",
    "AXEnabled", "AXSelected", "AXExpanded", "AXPlaceholderValue", "AXPlaceholder",
    "AXPosition", "AXSize",
]
private let traversalAttributes = nodeAttributes + visibleChildAttributes

func nodeDetails(for element: AXUIElement) -> NodeDetails {
    readAXNode(element, includeChildren: false).0
}

private func readAXNode(
    _ element: AXUIElement,
    includeChildren: Bool = true
) -> (NodeDetails, [String: AnyObject]) {
    let attributes = axBatchedAttributes(element, includeChildren ? traversalAttributes : nodeAttributes)
    let role = coerceString(attributes["AXRole"]) ?? "AXUnknown"
    let subrole = coerceString(attributes["AXSubrole"])
    let title = truncateValue(coerceString(attributes["AXTitle"]))
    let focused = coerceBool(attributes["AXFocused"])
    let custom = customControlRoles.contains(role)
    let inspectActions = interactiveRoles.contains(role) || custom || focused == true || role == "AXWindow"
    let actions = inspectActions ? axActions(element) : []
    let help = truncateValue(coerceString(attributes["AXHelp"]))
    var description = truncateValue(coerceString(attributes["AXDescription"]) ?? coerceString(attributes["AXLabel"]))
    if title == nil && description == nil && inspectActions {
        // AppKit sometimes stores the field's only label on a separate title
        // element. Never use another input's current contents as its name.
        if let label = coerceElement(attributes["AXTitleUIElement"]), !CFEqual(label, element) {
            let fields = axBatchedAttributes(label, ["AXRole", "AXSubrole", "AXTitle", "AXDescription", "AXValue"])
            description = truncateValue(coerceString(fields["AXTitle"]) ?? coerceString(fields["AXDescription"]))
            if description == nil, let text = coerceString(fields["AXValue"]) {
                // A label made with NSTextField.labelWithString can be AXStaticText
                // in the tree but an AXUnknown read-only view via AXTitleUIElement.
                let labelRole = coerceString(fields["AXRole"])
                if labelRole == "AXStaticText" || (labelRole == "AXUnknown" && fields["AXSubrole"] == nil &&
                    axAttributeSettable(label, kAXValueAttribute as String) == false) {
                    description = truncateValue(text)
                }
            }
        }
        description = description ?? help
    }

    var rawValue = attributes["AXValue"]
    let valueControl = valueBearingRoles.contains(role) && role != "AXStaticText"
    if rawValue == nil && valueControl {
        // A few controls publish their value lazily. Don't retry on every
        // push button or static leaf with no AXValue by design.
        rawValue = axAttributeValue(element, kAXValueAttribute as String)
    }
    let inspectSettable = valueControl || (rawValue != nil && role != "AXStaticText")
    let settable = inspectSettable ? axAttributeSettable(element, kAXValueAttribute as String) : nil
    let readValue = valueBearingRoles.contains(role) || inspectActions || settable == true
    let fullValue = readValue ? coerceString(rawValue) : nil
    // AXExpanded also reads false on unrelated roles like AXButton and AXWebArea.
    let disclosable = role == "AXDisclosureTriangle" || role == "AXOutline" || role == "AXRow" ||
        subrole == "AXOutlineRow" || subrole == "AXDisclosureTriangle"
    let details = NodeDetails(
        role: role,
        subrole: subrole,
        title: title,
        description: description,
        value: truncateValue(fullValue),
        valueDigest: truncatedValueDigest(fullValue),
        valueType: valueTypeName(rawValue),
        settable: settable,
        details: truncateValue(coerceString(attributes["AXValueDescription"])),
        help: help,
        identifier: truncateValue(coerceString(attributes["AXIdentifier"])),
        url: truncateValue(coerceURL(attributes["AXURL"])),
        placeholder: truncateValue(
            coerceString(attributes["AXPlaceholderValue"]) ?? coerceString(attributes["AXPlaceholder"])
        ),
        enabled: coerceBool(attributes["AXEnabled"]),
        focused: focused,
        selected: coerceBool(attributes["AXSelected"]),
        expanded: disclosable ? coerceBool(attributes["AXExpanded"]) : nil,
        frame: rectFrom(
            position: coercePoint(attributes["AXPosition"]),
            size: coerceSize(attributes["AXSize"])
        ),
        actions: actions
    )
    return (details, attributes)
}

func isActionableNode(_ details: NodeDetails) -> Bool {
    if details.role == "AXMenuBarItem" || details.role == "AXMenuBar" || details.role == "AXMenu" {
        return false
    }
    if details.actions.contains(where: { $0 != "AXScrollToVisible" }) || details.settable == true {
        return true
    }
    if interactiveRoles.contains(details.role) {
        return true
    }
    return details.focused == true
}

final class SnapshotBuilder {
    private let maxDepth: Int
    private let maxNodes: Int
    private(set) var warnings: [String] = []
    private(set) var refs: [String: RefEntry] = [:]
    private(set) var indices: [String: RefEntry] = [:]
    private(set) var liveElements: [String: AXUIElement] = [:]
    private var nextRef = 1
    private var nextIndex = 0
    private var nodeCount = 0
    private var warnedDepth = false
    private var warnedNodeLimit = false
    private var occurrenceCounts: [String: Int] = [:]
    private var visitedElements: Set<Int> = []

    init(maxDepth: Int, maxNodes: Int) {
        self.maxDepth = maxDepth
        self.maxNodes = maxNodes
    }

    func buildNode(
        element: AXUIElement,
        depth: Int,
        childPath: [Int],
        ancestry: [String],
        windowTitle: String?
    ) -> SnapshotNode? {
        if nodeCount >= maxNodes {
            if !warnedNodeLimit {
                warnings.append("Snapshot reached the node limit and was truncated.")
                warnedNodeLimit = true
            }
            return nil
        }

        let visitKey = elementHash(element)
        if visitedElements.contains(visitKey) {
            return nil
        }
        visitedElements.insert(visitKey)

        let (details, childAttributes) = readAXNode(element)
        let currentWindowTitle =
            details.role == kAXWindowRole as String
                ? details.title ?? windowTitle
                : windowTitle

        let index = nextIndex
        nextIndex += 1
        nodeCount += 1
        let signature = nodeSignature(
            role: details.role,
            title: details.title,
            description: details.description,
            identifier: details.identifier
        )
        let nextAncestry = Array((ancestry + [signature]).suffix(8))
        let primary = primaryLabel(
            title: details.title,
            description: details.description,
            value: details.value,
            identifier: details.identifier
        )
        let occurrenceKey = [
            details.role,
            normalized(primary),
            normalized(details.identifier),
            normalized(currentWindowTitle),
        ].joined(separator: "|")
        let occurrence = (occurrenceCounts[occurrenceKey] ?? 0) + 1
        occurrenceCounts[occurrenceKey] = occurrence

        var children: [SnapshotNode] = []
        let descendsIntoChildren =
            depth < maxDepth && details.role != "AXMenuBarItem"
        if descendsIntoChildren {
            let rawChildren = axChildren(element, role: details.role, prefetched: childAttributes)
            for (index, child) in rawChildren.enumerated() {
                if let node = buildNode(
                    element: child,
                    depth: depth + 1,
                    childPath: childPath + [index],
                    ancestry: nextAncestry,
                    windowTitle: currentWindowTitle
                ) {
                    children.append(node)
                }
            }
        } else if depth >= maxDepth && !warnedDepth {
            warnings.append("Snapshot reached the max depth and omitted deeper descendants.")
            warnedDepth = true
        }

        let indexToken = String(index)
        liveElements[indexToken] = element
        indices[indexToken] = RefEntry(
            ref: indexToken,
            index: index,
            role: details.role,
            subrole: details.subrole,
            primaryLabel: primary,
            title: details.title,
            description: details.description,
            value: details.value,
            valueType: details.valueType,
            settable: details.settable,
            details: details.details,
            help: details.help,
            identifier: details.identifier,
            url: details.url,
            windowTitle: currentWindowTitle,
            childPath: childPath,
            ancestry: nextAncestry,
            occurrence: occurrence,
            enabled: details.enabled,
            focused: details.focused,
            selected: details.selected,
            frame: details.frame,
            actions: details.actions
        )

        var ref: String?
        if isActionableNode(details) {
            ref = "@d\(nextRef)"
            nextRef += 1
            if let ref {
                liveElements[ref] = element
                refs[ref] = RefEntry(
                    ref: ref,
                    index: index,
                    role: details.role,
                    subrole: details.subrole,
                    primaryLabel: primary,
                    title: details.title,
                    description: details.description,
                    value: details.value,
                    valueType: details.valueType,
                    settable: details.settable,
                    details: details.details,
                    help: details.help,
                    identifier: details.identifier,
                    url: details.url,
                    windowTitle: currentWindowTitle,
                    childPath: childPath,
                    ancestry: nextAncestry,
                    occurrence: occurrence,
                    enabled: details.enabled,
                    focused: details.focused,
                    selected: details.selected,
                    frame: details.frame,
                    actions: details.actions
                )
            }
        }

        return SnapshotNode(
            index: index,
            ref: ref,
            role: details.role,
            subrole: details.subrole,
            title: details.title,
            description: details.description,
            value: details.value,
            valueType: details.valueType,
            settable: details.settable,
            details: details.details,
            help: details.help,
            identifier: details.identifier,
            url: details.url,
            placeholder: details.placeholder,
            enabled: details.enabled,
            focused: details.focused,
            selected: details.selected,
            expanded: details.expanded,
            frame: details.frame,
            actions: details.actions,
            children: children,
            valueDigest: details.valueDigest
        )
    }

    func currentNodeCount() -> Int {
        nodeCount
    }
}

/// A running app, as its process and windows show it. macOS can lose track of
/// apps that are still open (LaunchServices restarting forgets every app opened
/// before): they drop out of `runningApplications` and have no
/// NSRunningApplication, while their windows stay on screen and Accessibility
/// still works. Nothing here may take that list as the whole truth.
final class RunningApp {
    let processIdentifier: pid_t
    private let listed: NSRunningApplication?
    private let unlisted: (url: URL, identifier: String, name: String, policy: NSApplication.ActivationPolicy)?

    /// macOS still counts it among the running apps. One it doesn't can't be
    /// made active, isn't known to System Events, and opens a second time if
    /// asked to open.
    var isListed: Bool { listed != nil }
    var bundleURL: URL? { listed?.bundleURL ?? unlisted?.url }
    var bundleIdentifier: String? { listed?.bundleIdentifier ?? unlisted?.identifier }
    var localizedName: String? { listed?.localizedName ?? unlisted?.name }
    var activationPolicy: NSApplication.ActivationPolicy {
        listed?.activationPolicy ?? unlisted?.policy ?? .prohibited
    }
    var isTerminated: Bool { listed?.isTerminated ?? !processExists(processIdentifier) }
    var isHidden: Bool {
        listed?.isHidden
            ?? (axBoolValue(AXUIElementCreateApplication(processIdentifier), kAXHiddenAttribute as String) == true)
    }

    init(_ app: NSRunningApplication) {
        listed = app
        unlisted = nil
        processIdentifier = app.processIdentifier
    }

    /// Nil unless the process is an app someone can work with and says which.
    init?(processIdentifier pid: pid_t) {
        if let app = NSRunningApplication(processIdentifier: pid) {
            listed = app
            unlisted = nil
            processIdentifier = pid
            return
        }
        let launch = launchArguments(of: pid)
        // A browser run by a script owns windows too, never shown to anyone.
        guard let executable = launch.first,
              let contents = executable.range(of: ".app/Contents/MacOS/", options: .backwards),
              !launch.contains(where: { $0 == "--headless" || $0.hasPrefix("--headless=") }) else { return nil }
        let url = URL(fileURLWithPath: executable[..<contents.lowerBound] + ".app")
        // Without an identifier the list of forbidden apps can't be applied.
        guard let bundle = Bundle(url: url), let identifier = bundle.bundleIdentifier else { return nil }
        func flag(_ key: String) -> Bool {
            let value = bundle.object(forInfoDictionaryKey: key)
            return (value as? NSNumber)?.boolValue ?? (value as? NSString)?.boolValue ?? false
        }
        listed = nil
        processIdentifier = pid
        unlisted = (url, identifier, bundleDisplayName(bundle) ?? stripAppSuffix(url.lastPathComponent),
                    flag("LSBackgroundOnly") ? .prohibited : flag("LSUIElement") ? .accessory : .regular)
    }

    func unhide() -> Bool {
        listed?.unhide()
            ?? setBoolAttribute(kAXHiddenAttribute as String, on: AXUIElementCreateApplication(processIdentifier), value: false)
    }

    static func allListed() -> [RunningApp] {
        NSWorkspace.shared.runningApplications
            .filter { !$0.isTerminated && $0.processIdentifier > 0 }
            .map(RunningApp.init)
    }

    /// Every running app: those macOS lists, then any other that owns a window,
    /// frontmost first.
    static func all() -> [RunningApp] {
        var apps = allListed()
        var seen = Set(apps.map(\.processIdentifier))
        for options in [CGWindowListOption([.optionOnScreenOnly, .excludeDesktopElements]), .optionAll] {
            let windows = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []
            for case let owner as Int in windows.map({ $0[kCGWindowOwnerPID as String] }) {
                guard seen.insert(pid_t(owner)).inserted,
                      let app = RunningApp(processIdentifier: pid_t(owner)) else { continue }
                apps.append(app)
            }
        }
        return apps
    }
}

func processExists(_ pid: pid_t) -> Bool {
    pid > 0 && (kill(pid, 0) == 0 || errno == EPERM)
}

/// The program file a process was started from, then its arguments.
private func launchArguments(of pid: pid_t) -> [String] {
    var name: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
    var size = 0
    guard sysctl(&name, 3, nil, &size, nil, 0) == 0, size > 0 else { return [] }
    var bytes = [UInt8](repeating: 0, count: size)
    guard sysctl(&name, 3, &bytes, &size, nil, 0) == 0, size > 4 else { return [] }
    let count = Int(bytes.withUnsafeBytes { $0.loadUnaligned(as: Int32.self) })
    // The environment follows the arguments and is left out.
    return bytes[4..<size].split(separator: 0, maxSplits: count + 1).prefix(count + 1)
        .map { String(decoding: $0, as: UTF8.self) }
}

/// The app the keyboard belongs to, from the window server.
func activeAppPid() -> pid_t? {
    SkyLightEventPost.frontProcessPid() ?? NSWorkspace.shared.frontmostApplication?.processIdentifier
}

/// The app in front of the person. One macOS has lost track of never becomes
/// the active app, even while its window is on top and being used.
func frontmostAppPid() -> pid_t? {
    let active = activeAppPid()
    guard let top = enumerateOnScreenWindows().first(where: {
        $0.layer == 0 && $0.frame.width > 60 && $0.frame.height > 40
    }), top.pid != active,
          let app = RunningApp(processIdentifier: top.pid),
          !app.isListed, app.activationPolicy == .regular else { return active }
    return top.pid
}

/// Brings a window of an app macOS can't activate forward by itself.
func raiseUnlistedTarget(_ target: AppTarget, windowID: CGWindowID?) {
    let windows = axElementArrayValue(target.axApp, kAXWindowsAttribute as String)
    if let window = windows.first(where: { windowID != nil && axWindowNumber($0) == windowID })
        ?? firstAnyWindow(for: target.axApp) {
        _ = setBoolAttribute(kAXMainAttribute as String, on: window, value: true)
        _ = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
    }
    _ = setBoolAttribute(kAXFrontmostAttribute as String, on: target.axApp, value: true)
}
func ensureTargetAllowed(_ app: RunningApp) throws {
    let forbidden = forbiddenBundleIdentifiers()
    if let bundleId = app.bundleIdentifier, forbidden.contains(bundleId) {
        throw NSError(domain: "desktop_automation", code: 30, userInfo: [
            NSLocalizedDescriptionKey:
                "stella-computer is not allowed to control '\(bundleId)' for safety reasons. Set STELLA_COMPUTER_FORBIDDEN_BUNDLES to override (not recommended)."
        ])
    }
}

func resolveTarget(
    pid: Int32?,
    appName: String?,
    bundleId: String?
) throws -> AppTarget {
    func wrap(_ app: RunningApp) throws -> AppTarget {
        try ensureTargetAllowed(app)
        return AppTarget(app: app, axApp: AXUIElementCreateApplication(app.processIdentifier))
    }

    func runningApps() -> [RunningApp] {
        RunningApp.all().filter { $0.activationPolicy != .prohibited }
    }

    if let pid,
       let app = RunningApp(processIdentifier: pid) {
        return try wrap(app)
    }

    // One macOS lists under exactly that name needs no look at every window.
    if let app = RunningApp.allListed().first(where: { app in
        guard app.activationPolicy != .prohibited else { return false }
        if let bundleId = trimmed(bundleId) { return app.bundleIdentifier == bundleId }
        if let appName = trimmed(appName) { return normalized(app.localizedName) == normalized(appName) }
        return false
    }) {
        return try wrap(app)
    }

    if let bundleId = trimmed(bundleId),
       let app = runningApps().first(where: { $0.bundleIdentifier == bundleId }) {
        return try wrap(app)
    }

    if let appName = trimmed(appName) {
        let needle = normalized(appName)
        if let exact = runningApps().first(where: { normalized($0.localizedName) == needle }) {
            return try wrap(exact)
        }
        if let partial = runningApps().first(where: {
            normalized($0.localizedName).contains(needle) ||
                normalized($0.bundleIdentifier).contains(needle)
        }) {
            return try wrap(partial)
        }
    }

    launchTargetIfPossible(appName: appName, bundleId: bundleId)
    for _ in 0..<200 {
        if let bundleId = trimmed(bundleId),
           let app = runningApps().first(where: { $0.bundleIdentifier == bundleId }) {
            return try wrap(app)
        }
        if let appName = trimmed(appName) {
            let needle = normalized(appName)
            if let exact = runningApps().first(where: { normalized($0.localizedName) == needle }) {
                return try wrap(exact)
            }
            if let partial = runningApps().first(where: {
                normalized($0.localizedName).contains(needle) ||
                    normalized($0.bundleIdentifier).contains(needle)
            }) {
                return try wrap(partial)
            }
        }
        Thread.sleep(forTimeInterval: 0.025)
    }

    throw NSError(domain: "desktop_automation", code: 1, userInfo: [
        NSLocalizedDescriptionKey:
            "stella-computer requires a target app. Pass --app <name>, --bundle-id <id>, or --pid <pid>. "
            + "Use 'stella-computer list-apps' to discover the target. The frontmost-app fallback was removed "
            + "to keep stella-computer from interrupting the user's active window."
    ])
}

func revalidateTarget(_ snapshot: SnapshotDocument) -> AppTarget? {
    if let app = RunningApp(processIdentifier: snapshot.pid), !app.isTerminated {
        if let expectedBundle = snapshot.bundleId,
           app.bundleIdentifier != expectedBundle {
            forgetPreparedTarget(pid: snapshot.pid)
            return nil
        }
        return AppTarget(app: app, axApp: AXUIElementCreateApplication(app.processIdentifier))
    }
    forgetPreparedTarget(pid: snapshot.pid)
    return nil
}

func shouldEnableManualAccessibility(for app: RunningApp) -> Bool {
    guard let bundleURL = app.bundleURL else {
        return false
    }
    let frameworksURL = bundleURL.appendingPathComponent("Contents/Frameworks")
    let fileManager = FileManager.default
    let frameworkNames = [
        "Electron Framework.framework",
        "Chromium Embedded Framework.framework",
    ]
    return frameworkNames.contains { frameworkName in
        fileManager.fileExists(
            atPath: frameworksURL.appendingPathComponent(frameworkName).path
        )
    }
}

// Setting kAXEnhancedUserInterface can be visually disruptive in some apps.
var preparedTargetPids: Set<Int32> = []

let observedAutomationNotificationNames: [String] = [
    kAXValueChangedNotification as String,
    "AXSelectedTextChanged",
    "AXSelectedChildrenChanged",
    "AXSelectedRowsChanged",
    "AXSelectedColumnsChanged",
    "AXSelectedCellsChanged",
    "AXLayoutChanged",
    kAXTitleChangedNotification as String,
    "AXRowCountChanged",
    kAXMovedNotification as String,
    kAXResizedNotification as String,
    kAXFocusedUIElementChangedNotification as String,
    kAXFocusedWindowChangedNotification as String,
    kAXMainWindowChangedNotification as String,
    kAXWindowCreatedNotification as String,
    "AXMenuOpened", "AXMenuClosed", "AXSheetCreated", "AXDrawerCreated",
    kAXUIElementDestroyedNotification as String,
]

final class AutomationObserverContext {
    let pid: Int32

    init(pid: Int32) {
        self.pid = pid
    }
}

final class ObservedAutomationTarget {
    let pid: Int32
    let bundleId: String?
    let observer: AXObserver
    let appElement: AXUIElement
    let context: AutomationObserverContext
    var installedNotifications: [(AXUIElement, String)]
    var lastEventAt: Date?
    var eventCounts: [String: Int]
    var revision: UInt64
    var dirtyElements: Set<Int>
    var dirtyScopes: Set<String>
    var pendingActionCount: Int
    var lastActionBaselineEventCount: Int

    init(
        pid: Int32,
        bundleId: String?,
        observer: AXObserver,
        appElement: AXUIElement,
        context: AutomationObserverContext
    ) {
        self.pid = pid
        self.bundleId = bundleId
        self.observer = observer
        self.appElement = appElement
        self.context = context
        self.installedNotifications = []
        self.lastEventAt = nil
        self.eventCounts = [:]
        self.revision = 0
        self.dirtyElements = []
        self.dirtyScopes = []
        self.pendingActionCount = 0
        self.lastActionBaselineEventCount = 0
    }
}

final class AutomationObserverManager {
    static let shared = AutomationObserverManager()

    private var observedTargets: [Int32: ObservedAutomationTarget] = [:]

    func ensureObserved(_ target: AppTarget) {
        let pid = target.app.processIdentifier
        if let existing = observedTargets[pid] {
            if existing.bundleId == target.app.bundleIdentifier { return }
            forget(pid: pid)
        }

        var observerRef: AXObserver?
        let creation = AXObserverCreate(pid, { _, element, notification, refcon in
            guard let refcon else { return }
            let context = Unmanaged<AutomationObserverContext>
                .fromOpaque(refcon)
                .takeUnretainedValue()
            AutomationObserverManager.shared.recordEvent(
                pid: context.pid,
                element: element,
                notification: notification as String
            )
        }, &observerRef)
        guard creation == .success, let observerRef else {
            return
        }

        let context = AutomationObserverContext(pid: pid)
        let observed = ObservedAutomationTarget(
            pid: pid,
            bundleId: target.app.bundleIdentifier,
            observer: observerRef,
            appElement: target.axApp,
            context: context
        )

        CFRunLoopAddSource(
            CFRunLoopGetMain(),
            AXObserverGetRunLoopSource(observerRef),
            CFRunLoopMode.commonModes
        )

        let notificationRoots = [target.axApp] + allWindowRoots(for: target.axApp)
        for element in notificationRoots {
            for notificationName in observedAutomationNotificationNames {
                let result = AXObserverAddNotification(
                    observerRef,
                    element,
                    notificationName as CFString,
                    Unmanaged.passUnretained(context).toOpaque()
                )
                if result == .success || result == .notificationAlreadyRegistered {
                    observed.installedNotifications.append((element, notificationName))
                }
            }
        }

        observedTargets[pid] = observed
    }

    func forget(pid: Int32) {
        guard let observed = observedTargets.removeValue(forKey: pid) else {
            return
        }
        for (element, notificationName) in observed.installedNotifications {
            _ = AXObserverRemoveNotification(
                observed.observer,
                element,
                notificationName as CFString
            )
        }
        CFRunLoopRemoveSource(
            CFRunLoopGetMain(),
            AXObserverGetRunLoopSource(observed.observer),
            CFRunLoopMode.commonModes
        )
    }

    private func recordEvent(pid: Int32, element: AXUIElement, notification: String) {
        guard let observed = observedTargets[pid] else {
            return
        }
        observed.revision &+= 1
        observed.lastEventAt = Date()
        observed.eventCounts[notification, default: 0] += 1
        observed.dirtyElements.insert(elementHash(element))
        observed.dirtyScopes.insert(notification)
    }

    private func totalEventCount(_ observed: ObservedAutomationTarget) -> Int {
        observed.eventCounts.values.reduce(0, +)
    }

    func currentRevision(pid: Int32) -> UInt64 {
        observedTargets[pid]?.revision ?? 0
    }

    func markAction(pid: Int32, action: String) -> (UInt64, UInt64) {
        guard let observed = observedTargets[pid] else { return (0, 0) }
        let baseline = observed.revision
        observed.lastActionBaselineEventCount = totalEventCount(observed)
        observed.revision &+= 1
        observed.pendingActionCount += 1
        observed.dirtyScopes.insert("action:\(action)")
        observed.lastEventAt = Date()
        return (baseline, observed.revision)
    }

    func consumePendingActions(pid: Int32) {
        guard let observed = observedTargets[pid] else { return }
        observed.pendingActionCount = 0
        observed.dirtyElements.removeAll(keepingCapacity: true)
        observed.dirtyScopes.removeAll(keepingCapacity: true)
    }

    private func targetShowsLoading(_ observed: ObservedAutomationTarget) -> Bool {
        if axBoolValue(observed.appElement, "AXBusy") == true { return true }
        if let window = axElementValue(observed.appElement, kAXFocusedWindowAttribute as String),
           axBoolValue(window, "AXBusy") == true {
            return true
        }
        return false
    }

    func waitForQuiet(
        pid: Int32,
        baselineRevision: UInt64,
        quietMs: Int = 75,
        timeoutMs: Int = 5_000
    ) -> AutomationSettle {
        guard let observed = observedTargets[pid] else {
            return AutomationSettle(
                observed: false,
                quietMs: 0,
                waitedMs: 0,
                eventCount: 0,
                timedOut: false,
                reason: "not-observed",
                lastEventAt: nil,
                baselineRevision: baselineRevision,
                finalRevision: nil,
                pendingActionCount: nil,
                dirtyElementCount: nil,
                dirtyScopes: nil
            )
        }

        let start = Date()
        let deadline = start.addingTimeInterval(Double(timeoutMs) / 1000.0)
        // Some successful presses emit no AX notification (e.g. canvas tools).
        // Give those a short drawing grace, not a fixed 700 ms per action.
        let initialGraceSeconds = observed.pendingActionCount > 0 ? 0.14 : 0.01
        let initialPumpDeadline = start.addingTimeInterval(initialGraceSeconds)
        while Date() < initialPumpDeadline {
            if observed.pendingActionCount > 0,
               totalEventCount(observed) > observed.lastActionBaselineEventCount {
                break
            }
            _ = RunLoop.current.run(
                mode: .default,
                before: [initialPumpDeadline, Date(timeIntervalSinceNow: 0.005)].min() ?? initialPumpDeadline
            )
        }

        var timedOut = false
        while true {
            let now = Date()
            let loading = targetShowsLoading(observed)
            if let lastEventAt = observed.lastEventAt,
               observed.revision > baselineRevision {
                let quietForMs = now.timeIntervalSince(lastEventAt) * 1000.0
                if quietForMs >= Double(quietMs), !loading {
                    break
                }
                if now >= deadline {
                    timedOut = true
                    break
                }
                let nextPump = Date(timeIntervalSinceNow: 0.02)
                let quietDeadline = loading ? nextPump : lastEventAt.addingTimeInterval(Double(quietMs) / 1000.0)
                _ = RunLoop.current.run(
                    mode: .default,
                    before: [deadline, quietDeadline, nextPump].min() ?? deadline
                )
            } else {
                if !loading { break }
                if now >= deadline {
                    timedOut = true
                    break
                }
                _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.02))
            }
        }

        let waitedMs = Int(Date().timeIntervalSince(start) * 1000.0)
        return AutomationSettle(
            observed: true,
            quietMs: quietMs,
            waitedMs: waitedMs,
            eventCount: Int(observed.revision &- min(observed.revision, baselineRevision)),
            timedOut: timedOut,
            reason: timedOut ? "ax-observer-timeout" : "ax-observer-quiet",
            lastEventAt: observed.lastEventAt.map { isoTimestamp($0) },
            baselineRevision: baselineRevision,
            finalRevision: observed.revision,
            pendingActionCount: observed.pendingActionCount,
            dirtyElementCount: observed.dirtyElements.count,
            dirtyScopes: observed.dirtyScopes.sorted()
        )
    }
}

final class AutomationStateEntry {
    let key: String
    let canonicalStatePath: String
    let pid: Int32
    let bundleId: String?
    var document: SnapshotDocument
    var liveElements: [String: AXUIElement]
    var materializedRevision: UInt64
    var materializedAt: Date
    var pendingActionCount: Int
    var visualContextNeeded: Bool
    var windowChanged: Bool

    init(
        key: String,
        canonicalStatePath: String,
        document: SnapshotDocument,
        liveElements: [String: AXUIElement],
        materializedRevision: UInt64
    ) {
        self.key = key
        self.canonicalStatePath = canonicalStatePath
        self.pid = document.pid
        self.bundleId = document.bundleId
        self.document = document
        self.liveElements = liveElements
        self.materializedRevision = materializedRevision
        self.materializedAt = Date()
        self.pendingActionCount = 0
        self.visualContextNeeded = false
        self.windowChanged = false
    }
}

final class AutomationStateCache {
    static let shared = AutomationStateCache()
    private var entries: [String: AutomationStateEntry] = [:]

    // Waits and explicit window selectors use distinct state paths. Keep the
    // live AX references bounded; an evicted observation can be re-resolved.
    private func remember(_ entry: AutomationStateEntry) {
        if entries.count >= 24, let oldest = entries.min(by: { $0.value.materializedAt < $1.value.materializedAt }) {
            entries.removeValue(forKey: oldest.key)
        }
        entries[entry.key] = entry
    }

    func canonicalPath(_ path: String) -> String {
        URL(fileURLWithPath: path).standardizedFileURL.resolvingSymlinksInPath().path
    }

    func key(statePath: String, pid: Int32, bundleId: String?) -> String {
        "\(canonicalPath(statePath))|\(pid)|\(bundleId ?? "-")"
    }

    func entry(statePath: String, snapshot: SnapshotDocument) -> AutomationStateEntry? {
        entries[key(statePath: statePath, pid: snapshot.pid, bundleId: snapshot.bundleId)]
    }

    func entry(statePath: String, pid: Int32, bundleId: String?) -> AutomationStateEntry? {
        entries[key(statePath: statePath, pid: pid, bundleId: bundleId)]
    }

    func store(
        statePath: String,
        document: SnapshotDocument,
        liveElements: [String: AXUIElement],
        materializedRevision: UInt64
    ) -> AutomationStateEntry {
        let canonical = canonicalPath(statePath)
        let cacheKey = key(statePath: statePath, pid: document.pid, bundleId: document.bundleId)
        if let existing = entries[cacheKey] {
            existing.document = document
            existing.liveElements = liveElements
            existing.materializedRevision = materializedRevision
            existing.materializedAt = Date()
            existing.pendingActionCount = 0
            existing.visualContextNeeded = false
            existing.windowChanged = false
            return existing
        }
        let entry = AutomationStateEntry(
            key: cacheKey,
            canonicalStatePath: canonical,
            document: document,
            liveElements: liveElements,
            materializedRevision: materializedRevision
        )
        remember(entry)
        return entry
    }

    func recordAction(
        statePath: String,
        snapshot: SnapshotDocument,
        target: AppTarget,
        action: String,
        dispatch: ActionDispatch,
        deferred: Bool,
        visualContextNeeded: Bool
    ) -> ActionReceipt {
        AutomationObserverManager.shared.ensureObserved(target)
        let (baseline, invalidated) = AutomationObserverManager.shared.markAction(
            pid: target.app.processIdentifier,
            action: action
        )
        let stateEntry: AutomationStateEntry
        if let existing = entry(statePath: statePath, snapshot: snapshot) {
            stateEntry = existing
        } else {
            let canonical = canonicalPath(statePath)
            let cacheKey = key(statePath: statePath, pid: snapshot.pid, bundleId: snapshot.bundleId)
            stateEntry = AutomationStateEntry(
                key: cacheKey,
                canonicalStatePath: canonical,
                document: snapshot,
                liveElements: [:],
                materializedRevision: snapshot.materializedRevision ?? baseline
            )
            remember(stateEntry)
        }
        stateEntry.pendingActionCount += 1
        stateEntry.visualContextNeeded = stateEntry.visualContextNeeded || visualContextNeeded
        return ActionReceipt(
            id: UUID().uuidString.lowercased(),
            action: action,
            dispatch: dispatch.rawValue,
            dispatchScope: dispatch.scope,
            targetPid: target.app.processIdentifier,
            targetBundleId: target.app.bundleIdentifier,
            statePath: canonicalPath(statePath),
            baselineRevision: baseline,
            invalidatedRevision: invalidated,
            deferred: deferred,
            recordedAt: isoTimestamp()
        )
    }

    func forget(pid: Int32) {
        entries = entries.filter { $0.value.pid != pid }
    }
}

func prepareTargetForAutomation(_ target: AppTarget) {
    let pid = target.app.processIdentifier

    // The messaging timeout applies to all descendants of the app element.
    AXUIElementSetMessagingTimeout(target.axApp, axMessagingTimeoutSeconds)

    if preparedTargetPids.contains(pid) {
        AutomationObserverManager.shared.ensureObserved(target)
        return
    }
    preparedTargetPids.insert(pid)

    // Electron / Chromium AX trees are dormant by default.
    if shouldEnableManualAccessibility(for: target.app) {
        trace("target:manual-accessibility pid=\(pid)")
        _ = AXUIElementSetAttributeValue(
            target.axApp,
            "AXManualAccessibility" as CFString,
            kCFBooleanTrue
        )
    }

    // Apps backed by AppKit expose a richer attribute set when this is enabled;
    // assistive technologies set it when starting a session.
    _ = AXUIElementSetAttributeValue(
        target.axApp,
        "AXEnhancedUserInterface" as CFString,
        kCFBooleanTrue
    )
    AutomationObserverManager.shared.ensureObserved(target)
}

func configureMessagingTimeout(for target: AppTarget) {
    prepareTargetForAutomation(target)
}

func forgetPreparedTarget(pid: Int32) {
    preparedTargetPids.remove(pid)
    AutomationObserverManager.shared.forget(pid: pid)
    AutomationStateCache.shared.forget(pid: pid)
}

let overlayFadeInDuration: TimeInterval = 0.18
let legacyOverlayFadeOutDuration: TimeInterval = 0.22
let legacyOverlayCursorMoveDuration: TimeInterval = 0.85
let overlayCursorPreRotationDuration: TimeInterval = 0.55
let overlayCursorPreRotationLeadFraction: CGFloat = 0.55
let overlayCursorOvershoot: CGFloat = 0.18
let overlayCursorSettleDuration: TimeInterval = 0.32
let overlayCursorMinPathDistance: CGFloat = 6
let overlayCursorBaseRotation: CGFloat = 44 * .pi / 180
let overlayCursorTangentLagFraction: CGFloat = 0.45
let overlayFadeOutDuration: TimeInterval = 0.18
let overlayCursorMoveDuration: TimeInterval = 0.16
let overlayCursorQuickMoveDuration: TimeInterval = 0.065
let overlayCursorPathOutHandleFactor: CGFloat = 0.42
let overlayCursorPathInHandleFactor: CGFloat = 0.42
let overlayCursorTimingControl1: CGPoint = CGPoint(x: 0.42, y: 0.0)
let overlayCursorTimingControl2: CGPoint = CGPoint(x: 0.58, y: 1.0)
let overlayCursorMaxAngleRateRadPerSec: CGFloat = 9.5
let overlayCursorTangentCarryoverFraction: CGFloat = 1.0
let overlayCursorLoadingWiggleAmplitudeDegrees: CGFloat = 12.5
let overlayCursorLoadingWiggleFrequencyHz: CGFloat = 1.0 / 0.66
let overlayCursorLoadingWiggleDuration: TimeInterval = 1.41
let overlayIdleTimeout: TimeInterval = 20.0

final class ActionOverlayWindow: NSPanel {
    init(frame: CGRect) {
        super.init(
            contentRect: frame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        ignoresMouseEvents = true
        level = .normal
        collectionBehavior = [
            .ignoresCycle,
            .fullScreenAuxiliary,
        ]
        isMovableByWindowBackground = false
        isReleasedWhenClosed = false
        setFrame(frame, display: false)
    }

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

private var cachedSoftwareCursorImage: NSImage?

func softwareCursorImage() -> NSImage {
    if let cached = cachedSoftwareCursorImage { return cached }
    let encoded = "iVBORw0KGgoAAAANSUhEUgAAAC4AAAAwCAYAAABuZUjcAAAABmJLR0QA/wD/AP+gvaeTAAAEeklEQVRoge2YXWgcVRTHf2dndzOzm6+KiUUMhNooNG0qeQhNJaZpEiNFm6ItPhQSxYBiBeubCmJ9ENsH0QcRpakWLJogQdpSUCJpkgcJJimIGLGlsMU8pEpr0jQfm93k+DCTr5pkszuzTcH9wzCXYff+f+cy95xzBzLKKKN7UpLoB6pqAk3AY8AvwFciMpluMFdSVVNV+3S5/lTVZlX1bTTfqlLVl1VVY19e09HGAR07HtHYyMx8AIOqWrdRbIlWrRRg8tzfRKMGoxdvE2mJMHLqJrMTc+VAp6r2qmpN+lGXKxH4rwBU3M+0BohqgKkZP8Ptk/Q33SDSNk18SquALieA/XfrFVpzc6pqCPgjfj32UKQlwtSMn6gG7CCw75obZMuhICWNQiAEwGXgY+CMiIxvCLgD3wycHjl1k+H2yWXQ80FMi0EsF0r2QXkj5BcCMA60AydF5OeNAPcB/bMTc+X9TTeYuGX8B3rCDxMGTBowlQVbd8HuetheBmI7DAFtQJuIXLkr4A58HdAZaZvmt9bYqtB3jsMPwN5qqK2EosKF6S4B54ELwKCIzKUN3IHvjU9p1feHZ7g16k8IvXQcy4JHS6ChHBp2QFH+wrTXgR+AHqBHRK6mA7wG6Br6RulrlaSgY6Z9j5v2eMuDsHcr1BdDRQEEF/PQMNAHDDjXoIiMugJ34Htjk1R9cRj+iaYGHTMhnrU4DoagcjPUFED1fVAWhvBiILPAWeClOwNIFnw/cLbrJHSfcw8dzwKxwDKVkKVYlhK2lG05sDMMFaZQZxgIdIjIQTfgPuD30b945P1X7XznJbRlOeMlz44SYA/GHJArIhPzLElVOScDfJRfaKe8dEOvpVTK8xlgfHd9eqE3IbxCgGoMgO+WrnZK4CJyG2jbXmbnaa+hCy14AT+fkcVTGIi9OVu8WHGAVhG7uHgFHbaUZywfnxLkAH6yoAt4XEQOrJQSUwJ3eo+h2kpvoB8OwYdWgNcIkINcBupFpFZEflqNwU0L2lZUaFdEN9B12cInZoBSfFHgGFAmIj8mMncD/jXYZTwV6LCpHM01eDcYIBu5BuwRkfdEJLoe85TBnb7iUsOO5KFzTOVYnp/n/AbYm2+niPQl4+/2tHK+KN/uPZKBPpHnp8bwAZwGDorIWLLGbsEvgN0wrQc6ZCpv5xlU2NDHReRFEYmnYuwWfBAYqS9e30Z8Pdeg3jAAPheRt9wYuwJ3WoDOigK7y1sL+slsWfpOH3Hj6xrcUU/QB7s2rw5dHII3gn6Aq0CziMy6NfUCvBugtpBVK+Kbpp9sJAo8n8pGXEmuwZ20OPzEJlbsPZ62fJTaNh+IyKBrYkdefbzpKwtDeIWGqRk/wBXghEdegHfgA2EfbMtZ/p4/i0GOfVY5IiLTHnkB2MvhgQbAPm6N+Rb76X329F0i0umRz4K8WvFBIF5p+hZOLofs1hTgHY880iNV/XZOVbs1rt0a1zn7U3THRnMllKrmq2qHqsadq0NV8xP/8x6Rqlqqam00R0YZZZTR/0T/AonhuxCuMeKdAAAAAElFTkSuQmCC"
    guard let data = Data(base64Encoded: encoded),
          let image = NSImage(data: data) else {
        return NSImage(size: NSSize(width: 23, height: 24))
    }
    image.size = NSSize(width: 23, height: 24)
    cachedSoftwareCursorImage = image
    return image
}

func makeReferenceCursorLayer(position: CGPoint, contentsScale: CGFloat) -> CALayer {
    let image = softwareCursorImage()
    let container = CALayer()
    container.contentsScale = contentsScale
    container.bounds = CGRect(x: 0, y: 0, width: 24, height: 24)
    container.anchorPoint = CGPoint(x: 0.5, y: 0.5)
    container.position = position
    setCursorTransform(container, rotation: overlayCursorBaseRotation, scale: 1)
    container.shadowColor = NSColor(calibratedRed: 0.2, green: 0.61, blue: 1, alpha: 1).cgColor
    container.shadowOpacity = 0.48
    container.shadowRadius = 15
    container.shadowOffset = .zero

    let head = CALayer()
    head.contents = image
    head.contentsScale = contentsScale
    head.bounds = CGRect(origin: .zero, size: image.size)
    head.anchorPoint = CGPoint(x: 0, y: 1)
    head.position = CGPoint(x: 12, y: 26.5)
    head.transform = CATransform3DMakeRotation(-44 * .pi / 180, 0, 0, 1)
    head.shadowColor = NSColor(calibratedRed: 0.2, green: 0.61, blue: 1, alpha: 1).cgColor
    head.shadowOpacity = 0.9
    head.shadowRadius = 6
    head.shadowOffset = .zero
    container.addSublayer(head)

    let opacity = CABasicAnimation(keyPath: "opacity")
    opacity.fromValue = 0
    opacity.toValue = 1
    opacity.duration = 0.42
    opacity.timingFunction = CAMediaTimingFunction(controlPoints: 0.2, 0.8, 0.2, 1)
    let scale = CABasicAnimation(keyPath: "transform.scale")
    scale.fromValue = 0.4
    scale.toValue = 1
    scale.duration = 0.42
    scale.timingFunction = CAMediaTimingFunction(controlPoints: 0.2, 0.8, 0.2, 1)
    container.add(opacity, forKey: "cursorEntranceOpacity")
    container.add(scale, forKey: "cursorEntranceScale")
    return container
}

// A stdio process (activationPolicy == .prohibited) has no WindowServer
// connection, so its first AppKit / SkyLight call asserts with
// `CGS_REQUIRE_INIT`. `setActivationPolicy(.accessory)` is not enough:
// NSApplication's `finishLaunching` establishes the SkyLight connection.
private var appKitBootstrapped = false
private var appKitBootstrapFailed = false

func tryBootstrapAppKit() -> Bool {
    if appKitBootstrapped { return true }
    if appKitBootstrapFailed { return false }

    // Touching CGSessionCopyCurrentDictionary is a cheap way to probe whether
    // the process actually has a WindowServer session. Returns nil when run
    // outside a logged-in graphical context (ssh, launchd job without
    // user-graphical, etc.). In those cases we must NOT touch AppKit.
    guard let _ = CGSessionCopyCurrentDictionary() as Dictionary? else {
        trace("overlay:bootstrap-failed reason=no-window-server-session")
        appKitBootstrapFailed = true
        return false
    }

    let app = NSApplication.shared
    if app.activationPolicy() != .accessory {
        _ = app.setActivationPolicy(.accessory)
    }
    // finishLaunching primes the SkyLight connection. Without it, the very
    // first NSPanel/NSScreen.main call asserts in CGInitialization.
    app.finishLaunching()
    // One run-loop tick lets WindowServer finish the handshake.
    RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.02))

    appKitBootstrapped = true
    trace("overlay:bootstrap-ok")
    return true
}

final class ActionOverlayController {
    private var window: ActionOverlayWindow?
    private var cursorLayer: CALayer?

    func show(at _: CGRect, cursorAt cursorPoint: CGPoint, viewportFrame: CGRect) {
        guard tryBootstrapAppKit() else { return }
        let viewportCenter = CGPoint(x: viewportFrame.midX, y: viewportFrame.midY)
        guard let screen = screenContaining(point: viewportCenter) ?? screenContaining(point: cursorPoint) ?? NSScreen.main else {
            return
        }

        let winFrame = appKitFrame(fromAXRect: viewportFrame, screen: screen)
        let win = ActionOverlayWindow(frame: winFrame)
        let host = OverlayHostView(frame: NSRect(origin: .zero, size: winFrame.size))
        host.wantsLayer = true
        host.layer?.backgroundColor = .clear
        win.contentView = host

        let cursor = makeCursorLayer(at: cursorPoint, viewportFrame: viewportFrame, screen: screen)
        host.layer?.addSublayer(cursor)
        cursorLayer = cursor

        host.layer?.opacity = 0
        win.alphaValue = 1
        win.orderFrontRegardless()
        self.window = win

        let fadeIn = CABasicAnimation(keyPath: "opacity")
        fadeIn.fromValue = 0
        fadeIn.toValue = 1
        fadeIn.duration = overlayFadeInDuration
        fadeIn.timingFunction = CAMediaTimingFunction(controlPoints: 0.34, 1.56, 0.64, 1)
        fadeIn.fillMode = .forwards
        fadeIn.isRemovedOnCompletion = false
        host.layer?.add(fadeIn, forKey: "fadeIn")
        host.layer?.opacity = 1
        host.layer?.displayIfNeeded()
        win.displayIfNeeded()
        CATransaction.flush()
    }

    func moveCursor(to point: CGPoint, viewportFrame: CGRect) {
        guard let cursor = cursorLayer else { return }
        let dest = overlayLocalPoint(fromAXPoint: point, viewportFrame: viewportFrame)
        animateCursorAlongCurve(cursor, to: dest, bowSign: 1)
    }

    func hide() {
        guard let win = window, let host = win.contentView else { return }
        let fadeOut = CABasicAnimation(keyPath: "opacity")
        fadeOut.fromValue = 1
        fadeOut.toValue = 0
        fadeOut.duration = legacyOverlayFadeOutDuration
        fadeOut.timingFunction = CAMediaTimingFunction(name: .easeIn)
        fadeOut.fillMode = .forwards
        fadeOut.isRemovedOnCompletion = false
        host.layer?.add(fadeOut, forKey: "fadeOut")
        host.layer?.opacity = 0
        host.layer?.displayIfNeeded()
        win.displayIfNeeded()
        CATransaction.flush()
        runAnimationLoop(for: legacyOverlayFadeOutDuration + 0.03)
        win.orderOut(nil)
        window = nil
        cursorLayer = nil
    }

    private func makeCursorLayer(at point: CGPoint, viewportFrame: CGRect, screen: NSScreen) -> CALayer {
        makeReferenceCursorLayer(
            position: overlayLocalPoint(fromAXPoint: point, viewportFrame: viewportFrame),
            contentsScale: screen.backingScaleFactor
        )
    }

    private func screenContaining(point: CGPoint) -> NSScreen? {
        for screen in NSScreen.screens {
            if topLeftFrame(for: screen).contains(point) { return screen }
        }
        return nil
    }
}

final class OverlayHostView: NSView {
    override var isFlipped: Bool { false }
    override func mouseDown(with event: NSEvent) { }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { false }
}

func runAnimationLoop(for duration: TimeInterval) {
    guard duration > 0 else { return }
    let deadline = Date().addingTimeInterval(duration)
    while Date() < deadline {
        RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.016))
    }
}

func topLeftFrame(for screen: NSScreen) -> CGRect {
    let primaryMaxY = NSScreen.screens.first?.frame.maxY ?? 0
    return CGRect(
        x: screen.frame.origin.x,
        y: primaryMaxY - screen.frame.maxY,
        width: screen.frame.width,
        height: screen.frame.height
    )
}

func appKitFrame(fromAXRect rect: CGRect, screen: NSScreen) -> CGRect {
    let screenTopLeft = topLeftFrame(for: screen)
    let localX = rect.origin.x - screenTopLeft.origin.x
    let localYTop = rect.origin.y - screenTopLeft.origin.y
    let localYBottom = screen.frame.height - localYTop - rect.height
    return CGRect(
        x: screen.frame.origin.x + localX,
        y: screen.frame.origin.y + localYBottom,
        width: rect.width,
        height: rect.height
    )
}

func overlayLocalPoint(fromAXPoint point: CGPoint, viewportFrame: CGRect) -> CGPoint {
    CGPoint(
        x: point.x - viewportFrame.origin.x,
        y: viewportFrame.height - (point.y - viewportFrame.origin.y)
    )
}

func axPoint(fromOverlayLocalPoint point: CGPoint, viewportFrame: CGRect) -> CGPoint {
    CGPoint(
        x: viewportFrame.origin.x + point.x,
        y: viewportFrame.origin.y + viewportFrame.height - point.y
    )
}

func rectsApproximatelyEqual(_ lhs: CGRect?, _ rhs: CGRect, tolerance: CGFloat = 1) -> Bool {
    guard let lhs else { return false }
    return abs(lhs.origin.x - rhs.origin.x) <= tolerance
        && abs(lhs.origin.y - rhs.origin.y) <= tolerance
        && abs(lhs.width - rhs.width) <= tolerance
        && abs(lhs.height - rhs.height) <= tolerance
}

func rotationForHeading(dx: CGFloat, dy: CGFloat) -> CGFloat {
    let safeDx = (dx == 0 && dy == 0) ? 1 : dx
    return atan2(safeDx, dy)
}

func cursorRotation(from layer: CALayer?) -> CGFloat? {
    guard let layer else { return nil }
    return atan2(layer.transform.m12, layer.transform.m11)
}

func setCursorRotation(_ layer: CALayer, rotation: CGFloat) {
    layer.transform = CATransform3DMakeRotation(rotation, 0, 0, 1)
}

func setCursorTransform(_ layer: CALayer, rotation: CGFloat, scale: CGFloat) {
    var transform = CATransform3DIdentity
    transform = CATransform3DScale(transform, scale, scale, 1)
    transform = CATransform3DRotate(transform, rotation, 0, 0, 1)
    layer.transform = transform
}

func normalizeAngle(_ angle: CGFloat) -> CGFloat {
    var normalized = angle
    while normalized <= -.pi { normalized += 2 * .pi }
    while normalized > .pi { normalized -= 2 * .pi }
    return normalized
}

func shortestAngleDelta(from current: CGFloat, to target: CGFloat) -> CGFloat {
    normalizeAngle(target - current)
}

func addPoints(_ lhs: CGPoint, _ rhs: CGPoint) -> CGPoint {
    CGPoint(x: lhs.x + rhs.x, y: lhs.y + rhs.y)
}

func subtractPoints(_ lhs: CGPoint, _ rhs: CGPoint) -> CGPoint {
    CGPoint(x: lhs.x - rhs.x, y: lhs.y - rhs.y)
}

func scalePoint(_ point: CGPoint, by scalar: CGFloat) -> CGPoint {
    CGPoint(x: point.x * scalar, y: point.y * scalar)
}

func screenContaining(point: CGPoint) -> NSScreen? {
    for screen in NSScreen.screens {
        if topLeftFrame(for: screen).contains(point) { return screen }
    }
    return nil
}

func mouseLocationInAXCoordinates(screen _: NSScreen) -> CGPoint {
    if let event = CGEvent(source: nil) {
        return event.location
    }
    let appKit = NSEvent.mouseLocation
    let primaryHeight = NSScreen.screens.first?.frame.height ?? 0
    return CGPoint(x: appKit.x, y: primaryHeight - appKit.y)
}

func clampPoint(_ point: CGPoint, into rect: CGRect, inset: CGFloat = 6) -> CGPoint {
    let minX = rect.minX + inset
    let maxX = rect.maxX - inset
    let minY = rect.minY + inset
    let maxY = rect.maxY - inset
    return CGPoint(
        x: min(max(point.x, minX), maxX),
        y: min(max(point.y, minY), maxY)
    )
}

struct OverlayTargetIdentity: Equatable {
    let targetWindowID: CGWindowID?
    let pid: pid_t
    let bundleId: String?
    let windowTitle: String?
    let viewportFrame: CGRect
}

struct WindowEntry {
    let windowID: CGWindowID
    let pid: pid_t
    let frame: CGRect
    let title: String?
    let layer: Int
}

func enumerateOnScreenWindows(includeTransient: Bool = false) -> [WindowEntry] {
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let raw = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
        return []
    }
    return raw.compactMap { entry -> WindowEntry? in
        guard let windowID = entry[kCGWindowNumber as String] as? CGWindowID,
              let bounds = entry[kCGWindowBounds as String] as? [String: CGFloat],
              let pidNumber = entry[kCGWindowOwnerPID as String] as? Int else {
            return nil
        }
        let layer = entry[kCGWindowLayer as String] as? Int ?? 0
        if layer < 0 || (!includeTransient && layer > 3) { return nil }
        if (entry[kCGWindowAlpha as String] as? CGFloat) == 0 { return nil }
        let x = bounds["X"] ?? 0
        let y = bounds["Y"] ?? 0
        let w = bounds["Width"] ?? 0
        let h = bounds["Height"] ?? 0
        if w <= 0 || h <= 0 { return nil }
        return WindowEntry(
            windowID: windowID,
            pid: pid_t(pidNumber),
            frame: CGRect(x: x, y: y, width: w, height: h),
            title: entry[kCGWindowName as String] as? String,
            layer: layer
        )
    }
}

// WindowServer supplies ownership, stacking and bounds. Accessibility supplies
// controls. A popover need not be an AXWindow (or even be in AXWindows).
struct WindowSurface: Codable, Equatable {
    let windowId: CGWindowID
    let frame: Rect
    let layer: Int

    init(_ window: WindowEntry) {
        windowId = window.windowID
        frame = Rect(x: window.frame.minX, y: window.frame.minY,
                     width: window.frame.width, height: window.frame.height)
        layer = window.layer
    }
}

// Optional on purpose. With no AX ↔ Quartz bridge only an unambiguous
// geometry match is usable; equal titles, areas and PIDs are not identities.
private typealias AXWindowNumberFn = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
private let copyAXWindowNumber: AXWindowNumberFn? = {
    guard let address = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow") else { return nil }
    return unsafeBitCast(address, to: AXWindowNumberFn.self)
}()

func axWindowNumber(_ element: AXUIElement) -> CGWindowID? {
    var id: CGWindowID = 0
    guard copyAXWindowNumber?(element, &id) == .success, id != 0 else { return nil }
    return id
}

private func axFrame(_ element: AXUIElement) -> Rect? {
    let attrs = axBatchedAttributes(element, ["AXPosition", "AXSize"])
    return rectFrom(position: coercePoint(attrs["AXPosition"]), size: coerceSize(attrs["AXSize"]))
}

private func ownedElement(_ element: AXUIElement, pid: pid_t) -> Bool {
    var owner: pid_t = 0
    return AXUIElementGetPid(element, &owner) == .success && owner == pid
}

private let popupRoles: Set<String> = ["AXPopover", "AXMenu", "AXSheet", "AXDrawer"]

// Hit-test in the target application, not the system-wide frontmost app.
// A miss on a menu must never resolve to a button underneath it.
private func popupRoot(in window: WindowEntry, app: AXUIElement) -> AXUIElement? {
    let f = window.frame
    for point in [CGPoint(x: f.midX, y: f.midY), CGPoint(x: f.midX, y: f.minY + min(f.height / 3, 18))] {
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit) == .success else { continue }
        for _ in 0..<16 {
            guard let element = hit, ownedElement(element, pid: window.pid) else { break }
            let attrs = axBatchedAttributes(element, ["AXRole", "AXParent"])
            let role = coerceString(attrs["AXRole"]) ?? ""
            if popupRoles.contains(role) || role == "AXWindow" {
                if axWindowNumber(element) == window.windowID { return element }
                // Some menus and attached popovers report their parent's number.
                if popupRoles.contains(role), let rect = axFrame(element),
                   rectsApproximatelyEqual(rectToCGRect(rect), f, tolerance: 12) { return element }
                break
            }
            if role == "AXApplication" { break }
            hit = coerceElement(attrs["AXParent"])
        }
    }
    return nil
}

struct ObservedWindows {
    var roots: [AXUIElement]
    var surfaces: [WindowSurface]
    var title: String?
    var frame: Rect?
    var windowId: CGWindowID? { surfaces.last?.windowId }
    var active: Bool
}

func observedWindows(_ target: AppTarget, requested: CGWindowID? = nil, allWindows: Bool = false) throws -> ObservedWindows {
    let pid = target.app.processIdentifier
    let app = target.axApp
    let ordered = enumerateOnScreenWindows(includeTransient: true).filter { $0.pid == pid }
    let attrs = axBatchedAttributes(app, ["AXFocusedWindow", "AXMainWindow", "AXWindows"])
    let windows = coerceElementArray(attrs["AXWindows"])
    let focus = usableWindowElement(coerceElement(attrs["AXFocusedWindow"]))
        ?? usableWindowElement(coerceElement(attrs["AXMainWindow"])) ?? fallbackWindowElement(for: app)
    func idFor(_ window: AXUIElement) -> CGWindowID? {
        if let id = axWindowNumber(window) { return id }
        guard let frame = axFrame(window) else { return nil }
        let matches = ordered.filter { rectsApproximatelyEqual($0.frame, rectToCGRect(frame)) }
        return matches.count == 1 ? matches[0].windowID : nil
    }
    let activeID = focus.flatMap(idFor)
    let wanted = requested ?? activeID
    guard let index = ordered.firstIndex(where: { $0.windowID == wanted }) else {
        if requested != nil { throw failure("The requested window is no longer on screen. Observe again.") }
        return ObservedWindows(roots: allWindows ? allWindowRoots(for: app) : snapshotRoots(for: app),
                               surfaces: [], title: currentWindowTitle(for: target), frame: currentWindowFrame(for: target),
                               active: true)
    }
    let base = ordered[index]
    let active = activeID == base.windowID
    let root = active ? focus : windows.first { idFor($0) == base.windowID } ?? popupRoot(in: base, app: app)
    guard let root, ownedElement(root, pid: pid) else {
        throw failure("Could not match the requested window to an accessibility root. Observe again.")
    }
    var roots: [AXUIElement] = []
    var surfaces: [WindowSurface] = []
    // Only the active document owns the app's unparented transient surfaces.
    // Exclude normal sibling documents even if they are smaller and overlap.
    if active {
        let candidates = ordered[..<index].filter {
            $0.frame.width > 1 && $0.frame.height > 1 && $0.frame.intersects(base.frame)
        }
        let named = candidates.isEmpty ? [] : windows.map { (idFor($0), $0) }
        for window in candidates.prefix(12) {
            let ax = named.first { $0.0 == window.windowID }?.1
            if let ax, axStringValue(ax, "AXSubrole") == "AXStandardWindow", axBoolValue(ax, "AXModal") != true { continue }
            let popup = popupRoot(in: window, app: app) ?? ax
            // Allow painted app-owned menus/panels that have no AX root. A
            // same-level sibling needs a positive transient AX association.
            if let popup {
                let role = axStringValue(popup, "AXRole") ?? ""
                guard popupRoles.contains(role) || window.layer > base.layer || axBoolValue(popup, "AXModal") == true
                    || ["AXFloatingWindow", "AXSystemDialog", "AXDialog"].contains(axStringValue(popup, "AXSubrole") ?? "") else { continue }
                appendUniqueElement(popup, into: &roots, excluding: app)
            } else if window.layer <= base.layer { continue }
            surfaces.append(WindowSurface(window))
        }
    }
    surfaces.append(WindowSurface(base))
    if requested == nil {
        appendUniqueElements(allWindows ? allWindowRoots(for: app) : snapshotRoots(for: app), into: &roots, excluding: app)
    } else {
        appendUniqueElement(root, into: &roots, excluding: app)
    }
    return ObservedWindows(roots: roots, surfaces: surfaces,
                           title: axStringValue(root, "AXTitle") ?? base.title ?? target.app.localizedName,
                           frame: WindowSurface(base).frame, active: active)
}

func findTargetWindow(
    in entries: [WindowEntry],
    identity: OverlayTargetIdentity
) -> (entry: WindowEntry, indexFromFront: Int)? {
    var best: (entry: WindowEntry, indexFromFront: Int, score: CGFloat)?
    for (index, entry) in entries.enumerated() {
        if entry.pid != identity.pid { continue }
        let intersection = entry.frame.intersection(identity.viewportFrame)
        let overlapArea = intersection.isNull ? 0 : intersection.width * intersection.height
        if overlapArea <= 0 { continue }
        var score = overlapArea
        if let title = identity.windowTitle,
           let entryTitle = entry.title,
           !title.isEmpty,
           title == entryTitle {
            score *= 4
        }
        if best == nil || score > best!.score {
            best = (entry, index, score)
        }
    }
    guard let pick = best else { return nil }
    return (pick.entry, pick.indexFromFront)
}

func resolveTargetWindow(
    in entries: [WindowEntry],
    identity: OverlayTargetIdentity
) -> (entry: WindowEntry, indexFromFront: Int, resolvedBy: String)? {
    if let targetWindowID = identity.targetWindowID {
        guard let directIndex = entries.firstIndex(where: { $0.windowID == targetWindowID && $0.pid == identity.pid }) else { return nil }
        return (entries[directIndex], directIndex, "windowId")
    }
    if let fallback = findTargetWindow(in: entries, identity: identity) {
        return (fallback.entry, fallback.indexFromFront, "identity")
    }
    return nil
}

struct BezierFunction {
    let c1: CGPoint
    let c2: CGPoint

    static let easeInEaseOut = BezierFunction(
        c1: CGPoint(x: 0.42, y: 0.0),
        c2: CGPoint(x: 0.58, y: 1.0)
    )

    private static func cubic(_ a: CGFloat, _ b: CGFloat, _ t: CGFloat) -> CGFloat {
        let oneMinus = 1 - t
        return 3 * oneMinus * oneMinus * t * a
            + 3 * oneMinus * t * t * b
            + t * t * t
    }

    func value(at progress: CGFloat) -> CGFloat {
        let p = max(0, min(1, progress))
        if p <= 0 { return 0 }
        if p >= 1 { return 1 }
        var lo: CGFloat = 0
        var hi: CGFloat = 1
        var t: CGFloat = p
        for _ in 0..<24 {
            let x = BezierFunction.cubic(c1.x, c2.x, t)
            if abs(x - p) < 0.0005 { break }
            if x < p { lo = t } else { hi = t }
            t = (lo + hi) * 0.5
        }
        return BezierFunction.cubic(c1.y, c2.y, t)
    }
}

struct CursorMotionPath {
    let start: CGPoint
    let controlOut: CGPoint
    let controlIn: CGPoint
    let end: CGPoint

    static func make(
        start: CGPoint,
        end: CGPoint,
        launchTangent: CGPoint,
        arrivalTangent: CGPoint,
        outHandleFactor: CGFloat,
        inHandleFactor: CGFloat
    ) -> CursorMotionPath {
        let distance = hypot(end.x - start.x, end.y - start.y)
        let outLen = distance * outHandleFactor
        let inLen = distance * inHandleFactor
        let unitLaunch = normalized(launchTangent)
        let unitArrival = normalized(arrivalTangent)
        let controlOut = addPoints(start, scalePoint(unitLaunch, by: outLen))
        let controlIn = subtractPoints(end, scalePoint(unitArrival, by: inLen))
        return CursorMotionPath(start: start, controlOut: controlOut, controlIn: controlIn, end: end)
    }

    func position(at u: CGFloat) -> CGPoint {
        let t = max(0, min(1, u))
        let oneMinus = 1 - t
        let a = oneMinus * oneMinus * oneMinus
        let b = 3 * oneMinus * oneMinus * t
        let c = 3 * oneMinus * t * t
        let d = t * t * t
        return CGPoint(
            x: a * start.x + b * controlOut.x + c * controlIn.x + d * end.x,
            y: a * start.y + b * controlOut.y + c * controlIn.y + d * end.y
        )
    }

    func tangent(at u: CGFloat) -> CGPoint {
        let t = max(0, min(1, u))
        let oneMinus = 1 - t
        let a = 3 * oneMinus * oneMinus
        let b = 6 * oneMinus * t
        let c = 3 * t * t
        return CGPoint(
            x: a * (controlOut.x - start.x) + b * (controlIn.x - controlOut.x) + c * (end.x - controlIn.x),
            y: a * (controlOut.y - start.y) + b * (controlIn.y - controlOut.y) + c * (end.y - controlIn.y)
        )
    }
}

func normalized(_ v: CGPoint) -> CGPoint {
    let magnitude = hypot(v.x, v.y)
    if magnitude == 0 { return CGPoint(x: 0, y: 1) }
    return CGPoint(x: v.x / magnitude, y: v.y / magnitude)
}

func blendUnitVectors(_ a: CGPoint, _ b: CGPoint, weight: CGFloat) -> CGPoint {
    let w = max(0, min(1, weight))
    return normalized(
        CGPoint(
            x: a.x + (b.x - a.x) * w,
            y: a.y + (b.y - a.y) * w
        )
    )
}

func animateCursorAlongCurve(
    _ cursor: CALayer,
    to dest: CGPoint,
    bowSign _: CGFloat
) {
    let start = cursor.presentation()?.position ?? cursor.position
    let distance = hypot(dest.x - start.x, dest.y - start.y)

    let currentRotation = cursorRotation(from: cursor.presentation())
        ?? cursorRotation(from: cursor)
        ?? overlayCursorBaseRotation

    guard distance >= overlayCursorMinPathDistance else {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        cursor.position = dest
        setCursorRotation(cursor, rotation: overlayCursorBaseRotation)
        CATransaction.commit()
        let rest = CABasicAnimation(keyPath: "transform.rotation.z")
        rest.fromValue = currentRotation
        rest.toValue = overlayCursorBaseRotation
        rest.duration = overlayCursorSettleDuration
        cursor.add(rest, forKey: "cursorRotateRest")
        return
    }

    let dx = dest.x - start.x
    let dy = dest.y - start.y
    let destHeading = rotationForHeading(dx: dx, dy: dy)
    let overshootSign: CGFloat = destHeading >= currentRotation ? 1 : -1
    let overshootHeading = destHeading + overshootSign * overlayCursorOvershoot
    let launchHeading = currentRotation + (overshootHeading - currentRotation) * overlayCursorPreRotationLeadFraction

    let launchTangent = CGPoint(x: sin(launchHeading), y: cos(launchHeading))
    let arrivalTangent = CGPoint(x: sin(destHeading), y: cos(destHeading))
    let lag = overlayCursorTangentLagFraction
    let controlOut = CGPoint(
        x: start.x + launchTangent.x * distance * lag,
        y: start.y + launchTangent.y * distance * lag
    )
    let controlIn = CGPoint(
        x: dest.x - arrivalTangent.x * distance * lag,
        y: dest.y - arrivalTangent.y * distance * lag
    )
    let path = CGMutablePath()
    path.move(to: start)
    path.addCurve(to: dest, control1: controlOut, control2: controlIn)

    let now = CACurrentMediaTime()
    let preRotationLead = overlayCursorPreRotationDuration * Double(overlayCursorPreRotationLeadFraction)

    let preRotate = CABasicAnimation(keyPath: "transform.rotation.z")
    preRotate.fromValue = currentRotation
    preRotate.toValue = overshootHeading
    preRotate.duration = overlayCursorPreRotationDuration
    preRotate.timingFunction = CAMediaTimingFunction(controlPoints: 0.34, 0.95, 0.5, 1)
    preRotate.fillMode = .forwards
    preRotate.isRemovedOnCompletion = false
    cursor.add(preRotate, forKey: "cursorPreRotate")

    let move = CAKeyframeAnimation(keyPath: "position")
    move.path = path
    move.duration = legacyOverlayCursorMoveDuration
    move.calculationMode = .linear
    move.beginTime = now + preRotationLead
    move.timingFunction = CAMediaTimingFunction(controlPoints: 0.42, 0.0, 0.58, 1.0)
    move.fillMode = .both
    move.isRemovedOnCompletion = false
    cursor.add(move, forKey: "cursorMove")

    let settleStart = preRotationLead + legacyOverlayCursorMoveDuration
    let settle = CABasicAnimation(keyPath: "transform.rotation.z")
    settle.fromValue = overshootHeading
    settle.toValue = overlayCursorBaseRotation
    settle.duration = overlayCursorSettleDuration
    settle.beginTime = now + settleStart
    settle.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
    settle.fillMode = .forwards
    settle.isRemovedOnCompletion = false
    cursor.add(settle, forKey: "cursorSettle")

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    cursor.position = dest
    setCursorRotation(cursor, rotation: overlayCursorBaseRotation)
    CATransaction.commit()
}

func overlayCursorStatePath(for statePath: String) -> String {
    let url = URL(fileURLWithPath: statePath)
    let dir = url.deletingLastPathComponent()
    return dir.appendingPathComponent("last-overlay-cursor.json").path
}

func loadOverlayCursorState(statePath: String) -> CGPoint? {
    let cursorStatePath = overlayCursorStatePath(for: statePath)
    guard let data = try? Data(contentsOf: URL(fileURLWithPath: cursorStatePath)) else {
        return nil
    }
    guard let decoded = try? JSONDecoder().decode(OverlayCursorState.self, from: data) else {
        return nil
    }
    return CGPoint(x: decoded.x, y: decoded.y)
}

func saveOverlayCursorState(statePath: String, point: CGPoint) {
    let cursorStatePath = overlayCursorStatePath(for: statePath)
    let payload = OverlayCursorState(x: point.x, y: point.y)
    guard let data = try? JSONEncoder().encode(payload) else {
        return
    }
    try? data.write(to: URL(fileURLWithPath: cursorStatePath), options: [.atomic])
}

func overlayViewportFrame(statePath: String) -> Rect? {
    if let snapshot = try? loadSnapshotState(from: statePath),
       let windowFrame = snapshot.windowFrame,
       windowFrame.width > 0,
       windowFrame.height > 0 {
        return windowFrame
    }
    return nil
}

func withActionOverlay<T>(
    enabled: Bool,
    statePath: String,
    frame: Rect?,
    cursorPoint: CGPoint? = nil,
    body: () -> T
) -> T {
    guard enabled, let frame, frame.width > 0, frame.height > 0 else {
        return body()
    }
    guard let viewportFrame = overlayViewportFrame(statePath: statePath) else {
        return body()
    }
    let cgFrame = rectToCGRect(frame)
    let viewport = rectToCGRect(viewportFrame)
    let cursor = cursorPoint ?? frameCenter(frame)
    let previousCursor = loadOverlayCursorState(statePath: statePath)
    let overlay = ActionOverlayController()
    overlay.show(at: cgFrame, cursorAt: previousCursor ?? cursor, viewportFrame: viewport)

    // Let AppKit/CoreAnimation present the overlay window before we start any
    // movement or action body. Without a live run loop here the fade-in and
    // cursor layer can be committed too late to ever become visible.
    runAnimationLoop(for: 0.05)
    if let previousCursor,
       hypot(previousCursor.x - cursor.x, previousCursor.y - cursor.y) >= 2 {
        overlay.moveCursor(to: cursor, viewportFrame: viewport)
        let preLead = overlayCursorPreRotationDuration * Double(overlayCursorPreRotationLeadFraction)
        runAnimationLoop(for: preLead + legacyOverlayCursorMoveDuration + overlayCursorSettleDuration + 0.04)
    }

    let result = body()

    saveOverlayCursorState(statePath: statePath, point: cursor)
    overlay.hide()
    return result
}

func overlayEnabled(_ options: ActionOptions) -> Bool {
    if envBool("STELLA_COMPUTER_NO_OVERLAY") { return false }
    return options.showOverlay
}

struct UnifiedOverlayTarget {
    let frame: CGRect
    let viewportFrame: CGRect
    let cursorPoint: CGPoint
    let interactionKind: String?
    let targetIdentity: OverlayTargetIdentity?
}

func resolvedUnifiedOverlayTarget(
    snapshot: SnapshotDocument,
    target: AppTarget,
    frame: Rect?,
    cursorPoint: CGPoint? = nil,
    interactionKind: String?
) -> UnifiedOverlayTarget? {
    guard let windowFrame = snapshot.screenshot?.frame ?? snapshot.windowFrame else { return nil }
    let viewportFrame = rectToCGRect(windowFrame)
    guard viewportFrame.width > 0, viewportFrame.height > 0 else { return nil }

    let resolvedCursorPoint: CGPoint
    if let cursorPoint {
        resolvedCursorPoint = cursorPoint
    } else if let frame {
        resolvedCursorPoint = frameCenter(frame)
    } else {
        return nil
    }

    let overlayFrame = frame.map(rectToCGRect)
        ?? CGRect(x: resolvedCursorPoint.x - 24, y: resolvedCursorPoint.y - 24, width: 48, height: 48)
    let targetWindowID = snapshot.windowId
    let identity = OverlayTargetIdentity(
        targetWindowID: targetWindowID,
        pid: target.app.processIdentifier,
        bundleId: snapshot.bundleId ?? target.app.bundleIdentifier,
        windowTitle: snapshot.windowTitle,
        viewportFrame: viewportFrame
    )
    return UnifiedOverlayTarget(
        frame: overlayFrame,
        viewportFrame: viewportFrame,
        cursorPoint: resolvedCursorPoint,
        interactionKind: interactionKind,
        targetIdentity: identity
    )
}

struct OverlayBusyClockState {
    let busyUntilMs: Double
    let actionReadyAtMs: Double
}

func readOverlayBusyClockState(at path: String) -> OverlayBusyClockState {
    guard let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
          let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        return OverlayBusyClockState(busyUntilMs: 0, actionReadyAtMs: 0)
    }
    let busyUntilMs = (raw["busyUntilMs"] as? NSNumber)?.doubleValue ?? 0
    let actionReadyAtMs = (raw["actionReadyAtMs"] as? NSNumber)?.doubleValue ?? busyUntilMs
    return OverlayBusyClockState(
        busyUntilMs: busyUntilMs,
        actionReadyAtMs: actionReadyAtMs
    )
}

final class PersistentOverlayController {
    private let busyUntilPath: String
    private var window: ActionOverlayWindow?
    private var cursorLayer: CALayer?
    private var currentScreen: NSScreen?
    private var currentViewportFrame: CGRect?
    private var currentTargetIdentity: OverlayTargetIdentity?
    private var lastOrderedAboveWindowID: CGWindowID?
    private var lastTargetOnScreen: Bool?
    private var animationFinishesAt: CFTimeInterval = 0
    private var pendingShow: (viewportFrame: CGRect, cursorPoint: CGPoint)?
    private var currentPosition: CGPoint?
    private var lastKnownAXCursorPoint: CGPoint?
    private var activePath: CursorMotionPath?
    private var activeTiming: BezierFunction = .easeInEaseOut
    private var activeStartTime: CFTimeInterval = 0
    private var activeDuration: TimeInterval = overlayCursorMoveDuration
    var quickGlide = false
    private var lastArrivalTangent: CGPoint?
    private var renderedAngle: CGFloat = overlayCursorBaseRotation
    private var idleAnimationStartedAt: CFTimeInterval?
    private var lastTickAt: CFTimeInterval?

    init(busyUntilPath: String) {
        self.busyUntilPath = busyUntilPath
    }

    private func writeBusyUntil(remainingSeconds: TimeInterval, actionReadyInSeconds: TimeInterval? = nil) {
        let nowMs = Date().timeIntervalSince1970 * 1000
        let busyUntilMs = nowMs + max(0, remainingSeconds) * 1000
        let actionReadyAtMs = nowMs
            + max(0, min(remainingSeconds, actionReadyInSeconds ?? remainingSeconds)) * 1000
        let payload: [String: Any] = [
            "busyUntilMs": busyUntilMs,
            "actionReadyAtMs": actionReadyAtMs,
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return }
        let url = URL(fileURLWithPath: busyUntilPath)
        let tempURL = url.appendingPathExtension("tmp")
        try? data.write(to: tempURL, options: [.atomic])
        try? FileManager.default.removeItem(at: url)
        try? FileManager.default.moveItem(at: tempURL, to: url)
    }

    func showOrMove(
        frame _: CGRect,
        viewportFrame: CGRect,
        cursorAt cursorPoint: CGPoint,
        targetIdentity: OverlayTargetIdentity?,
        interactionKind _: String?
    ) {
        guard tryBootstrapAppKit() else { return }
        let now = CACurrentMediaTime()
        let viewportCenter = CGPoint(x: viewportFrame.midX, y: viewportFrame.midY)
        guard let targetScreen = screenContaining(point: viewportCenter)
            ?? screenContaining(point: cursorPoint)
            ?? NSScreen.main else {
            return
        }

        currentTargetIdentity = targetIdentity
        if window == nil || currentScreen !== targetScreen || !rectsApproximatelyEqual(currentViewportFrame, viewportFrame) {
            rebuildWindow(screen: targetScreen, viewportFrame: viewportFrame, cursorPoint: cursorPoint)
            refreshOverlayWindowOrdering()
        }

        if isBusy(at: now) {
            pendingShow = (viewportFrame, cursorPoint)
            return
        }

        setTarget(cursorPoint, viewportFrame: viewportFrame)
    }

    var needsTicks: Bool {
        window != nil || pendingShow != nil
    }

    func tickPendingShow() {
        guard let pending = pendingShow else { return }
        if isBusy(at: CACurrentMediaTime()) { return }
        pendingShow = nil
        setTarget(pending.cursorPoint, viewportFrame: pending.viewportFrame)
    }

    private func scheduleAnimationFinish() {
        let now = CACurrentMediaTime()
        animationFinishesAt = now + activeDuration
    }

    private func loadingAngleOffset(at now: CFTimeInterval) -> CGFloat {
        guard activePath == nil, window != nil else { return 0 }
        let start = idleAnimationStartedAt ?? now
        let elapsed = max(0, now - start)
        let progress = min(1, elapsed / overlayCursorLoadingWiggleDuration)
        if progress >= 1 {
            idleAnimationStartedAt = nil
            return 0
        }
        let envelope = sin(CGFloat(progress) * .pi)
        let amplitude = (overlayCursorLoadingWiggleAmplitudeDegrees * .pi / 180) * envelope
        let phase = CGFloat(elapsed) * overlayCursorLoadingWiggleFrequencyHz * 2 * .pi
        return sin(phase) * amplitude
    }

    func tick() {
        refreshOverlayWindowOrdering()

        guard let cursor = cursorLayer, let position = currentPosition else {
            lastTickAt = CACurrentMediaTime()
            return
        }
        let now = CACurrentMediaTime()
        let previousTick = lastTickAt ?? (now - (1.0 / 60.0))
        let dt = min(max(now - previousTick, 1.0 / 240.0), 1.0 / 24.0)
        lastTickAt = now

        let idleAngleOffset = loadingAngleOffset(at: now)

        guard let path = activePath else {
            rememberCurrentAXCursorPoint()
            applyCursorState(
                cursor,
                position: position,
                rotation: renderedAngle + idleAngleOffset
            )
            return
        }

        let rawProgress = CGFloat((now - activeStartTime) / activeDuration)
        let progress = max(0, min(1, rawProgress))
        let u = activeTiming.value(at: progress)
        let nextPosition = path.position(at: u)
        let tangent = path.tangent(at: u)
        let targetAngle = rotationForHeading(dx: tangent.x, dy: tangent.y)
        let angleDelta = shortestAngleDelta(from: renderedAngle, to: targetAngle)
        let maxStep = overlayCursorMaxAngleRateRadPerSec * CGFloat(dt)
        let limited = max(-maxStep, min(maxStep, angleDelta))
        let newAngle = normalizeAngle(renderedAngle + limited)

        currentPosition = nextPosition
        rememberCurrentAXCursorPoint()
        renderedAngle = newAngle
        applyCursorState(cursor, position: nextPosition, rotation: newAngle)

        if progress >= 1 {
            lastArrivalTangent = normalized(path.tangent(at: 1))
            activePath = nil
            idleAnimationStartedAt = now
        }
    }

    func hide() {
        guard let win = window, let host = win.contentView else { return }
        rememberCurrentAXCursorPoint()
        let fadeOut = CABasicAnimation(keyPath: "opacity")
        fadeOut.fromValue = 1
        fadeOut.toValue = 0
        fadeOut.duration = overlayFadeOutDuration
        fadeOut.timingFunction = CAMediaTimingFunction(name: .easeIn)
        fadeOut.fillMode = .forwards
        fadeOut.isRemovedOnCompletion = false
        host.layer?.add(fadeOut, forKey: "fadeOut")
        host.layer?.opacity = 0
        CATransaction.flush()
        RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: overlayFadeOutDuration + 0.03))
        hideImmediate()
    }

    private func rebuildWindow(screen: NSScreen, viewportFrame: CGRect, cursorPoint: CGPoint) {
        let preservedAX = currentAXCursorPoint() ?? lastKnownAXCursorPoint
        hideImmediate(preservingTargetIdentity: true)
        let winFrame = appKitFrame(fromAXRect: viewportFrame, screen: screen)
        let win = ActionOverlayWindow(frame: winFrame)
        let hostBounds = NSRect(origin: .zero, size: winFrame.size)
        let host = OverlayHostView(frame: hostBounds)
        host.wantsLayer = true
        host.layer?.backgroundColor = .clear
        host.layer?.opacity = 1
        host.layer?.masksToBounds = true
        win.contentView = host

        let mouseAX = mouseLocationInAXCoordinates(screen: screen)
        let spawnAX = clampPoint(preservedAX ?? mouseAX, into: viewportFrame)
        let cursor = makeCursorLayer(at: spawnAX, viewportFrame: viewportFrame, screen: screen)
        host.layer?.addSublayer(cursor)
        cursorLayer = cursor
        currentPosition = cursor.position
        lastKnownAXCursorPoint = spawnAX
        activePath = nil
        if preservedAX == nil {
            lastArrivalTangent = nil
        }
        renderedAngle = overlayCursorBaseRotation
        idleAnimationStartedAt = CACurrentMediaTime()
        lastTickAt = CACurrentMediaTime()

        window = win
        currentScreen = screen
        currentViewportFrame = viewportFrame
        refreshOverlayWindowOrdering()
        host.layer?.displayIfNeeded()
        win.displayIfNeeded()
        CATransaction.flush()
    }

    private func refreshOverlayWindowOrdering() {
        guard let win = window else { return }
        guard let identity = currentTargetIdentity else { return }
        let entries = enumerateOnScreenWindows().filter { $0.pid != getpid() }
        let match = resolveTargetWindow(in: entries, identity: identity)
        let isOnScreen = match != nil
        if isOnScreen != lastTargetOnScreen {
            lastTargetOnScreen = isOnScreen
            if !isOnScreen {
                win.orderOut(nil)
                lastOrderedAboveWindowID = nil
            }
        }
        guard let match = match else { return }
        let targetWindowID = match.entry.windowID
        if match.indexFromFront > 0 {
            let aboveWindowID = entries[match.indexFromFront - 1].windowID
            win.order(.below, relativeTo: Int(aboveWindowID))
            if aboveWindowID != lastOrderedAboveWindowID {
                lastOrderedAboveWindowID = aboveWindowID
            }
        } else {
            win.orderFrontRegardless()
            if targetWindowID != lastOrderedAboveWindowID {
                lastOrderedAboveWindowID = targetWindowID
            }
        }
    }

    private func setTarget(_ point: CGPoint, viewportFrame: CGRect) {
        guard cursorLayer != nil else { return }
        let dest = overlayLocalPoint(fromAXPoint: point, viewportFrame: viewportFrame)
        let start = currentPosition ?? dest
        let distance = hypot(dest.x - start.x, dest.y - start.y)

        let straightTangent = normalized(CGPoint(x: dest.x - start.x, y: dest.y - start.y))
        let launchTangent: CGPoint
        if let last = lastArrivalTangent, distance >= overlayCursorMinPathDistance {
            launchTangent = blendUnitVectors(
                last,
                straightTangent,
                weight: 1 - overlayCursorTangentCarryoverFraction
            )
        } else {
            launchTangent = straightTangent
        }
        let arrivalTangent = straightTangent

        let path = CursorMotionPath.make(
            start: start,
            end: dest,
            launchTangent: launchTangent,
            arrivalTangent: arrivalTangent,
            outHandleFactor: overlayCursorPathOutHandleFactor,
            inHandleFactor: overlayCursorPathInHandleFactor
        )

        activePath = path
        activeTiming = BezierFunction(
            c1: overlayCursorTimingControl1,
            c2: overlayCursorTimingControl2
        )
        idleAnimationStartedAt = nil
        activeStartTime = CACurrentMediaTime()
        let scaled = overlayCursorMoveDuration * Double(min(1.0, max(0.45, distance / 600.0)))
        activeDuration = quickGlide ? min(overlayCursorQuickMoveDuration, scaled) : scaled
        scheduleAnimationFinish()
        let totalRemaining = activeDuration + 0.016
        writeBusyUntil(remainingSeconds: totalRemaining, actionReadyInSeconds: totalRemaining)
    }

    private func makeCursorLayer(at point: CGPoint, viewportFrame: CGRect, screen: NSScreen) -> CALayer {
        makeReferenceCursorLayer(
            position: overlayLocalPoint(fromAXPoint: point, viewportFrame: viewportFrame),
            contentsScale: screen.backingScaleFactor
        )
    }

    private func applyCursorState(
        _ cursor: CALayer,
        position: CGPoint,
        rotation: CGFloat,
        scale: CGFloat = 1
    ) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        cursor.position = position
        setCursorTransform(cursor, rotation: rotation, scale: scale)
        CATransaction.commit()
    }

    private func isBusy(at now: CFTimeInterval) -> Bool {
        activePath != nil || now < animationFinishesAt
    }

    private func currentAXCursorPoint() -> CGPoint? {
        guard let position = currentPosition, let viewportFrame = currentViewportFrame else {
            return nil
        }
        return axPoint(fromOverlayLocalPoint: position, viewportFrame: viewportFrame)
    }

    private func rememberCurrentAXCursorPoint() {
        if let point = currentAXCursorPoint() {
            lastKnownAXCursorPoint = point
        }
    }

    private func hideImmediate(preservingTargetIdentity: Bool = false) {
        rememberCurrentAXCursorPoint()
        window?.orderOut(nil)
        window = nil
        cursorLayer = nil
        currentScreen = nil
        currentViewportFrame = nil
        if !preservingTargetIdentity {
            currentTargetIdentity = nil
        }
        lastOrderedAboveWindowID = nil
        lastTargetOnScreen = nil
        currentPosition = nil
        activePath = nil
        lastArrivalTangent = nil
        renderedAngle = overlayCursorBaseRotation
        idleAnimationStartedAt = nil
        lastTickAt = nil
    }
}

final class UnifiedAutomationOverlayService {
    private let busyUntilPath: String
    private let controller: PersistentOverlayController
    private var timer: Timer?
    private var lastActivity = Date()
    private var hasVisibleOverlay = false

    init(busyUntilPath: String) {
        self.busyUntilPath = busyUntilPath
        self.controller = PersistentOverlayController(busyUntilPath: busyUntilPath)
        try? FileManager.default.removeItem(atPath: busyUntilPath)
    }

    private func startTicking() {
        guard timer == nil else { return }
        let next = Timer(timeInterval: 1.0 / 60.0, repeats: true) { [weak self] _ in
            self?.tick()
        }
        RunLoop.main.add(next, forMode: .default)
        timer = next
    }

    private func stopTicking() {
        timer?.invalidate()
        timer = nil
    }

    func perform<T>(
        enabled: Bool,
        quickGlide: Bool = false,
        target: UnifiedOverlayTarget?,
        body: () -> T
    ) -> T {
        guard enabled, let target else {
            return body()
        }
        controller.quickGlide = quickGlide

        startTicking()
        let pointer = target.interactionKind == "click-point" || target.interactionKind == "drag"
        if pointer { waitUntilIdle() }
        lastActivity = Date()
        hasVisibleOverlay = true
        controller.showOrMove(
            frame: target.frame,
            viewportFrame: target.viewportFrame,
            cursorAt: target.cursorPoint,
            targetIdentity: target.targetIdentity,
            interactionKind: target.interactionKind
        )

        if pointer { waitUntilIdle() }
        return body()
    }

    func hide() {
        controller.hide()
        hasVisibleOverlay = false
        if !controller.needsTicks { stopTicking() }
    }

    private func tick() {
        controller.tick()
        controller.tickPendingShow()
        if hasVisibleOverlay, Date().timeIntervalSince(lastActivity) > overlayIdleTimeout {
            hide()
        } else if !hasVisibleOverlay, !controller.needsTicks {
            stopTicking()
        }
    }

    private func waitUntilActionReady() {
        waitUntil {
            readOverlayBusyClockState(at: busyUntilPath).actionReadyAtMs
        }
    }

    private func waitUntilIdle() {
        waitUntil {
            readOverlayBusyClockState(at: busyUntilPath).busyUntilMs
        }
    }

    private func waitUntil(deadline: () -> Double) {
        while deadline() > Date().timeIntervalSince1970 * 1000 {
            RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.016))
        }
    }
}

private var currentAutomationOverlayService: UnifiedAutomationOverlayService?

func withUnifiedActionOverlay<T>(
    enabled: Bool,
    quickGlide: Bool = false,
    statePath: String,
    snapshot: SnapshotDocument?,
    target: AppTarget,
    frame: Rect?,
    cursorPoint: CGPoint? = nil,
    interactionKind: String,
    body: () -> T
) -> T {
    if let service = currentAutomationOverlayService {
        let overlayTarget = snapshot.flatMap {
            resolvedUnifiedOverlayTarget(
                snapshot: $0,
                target: target,
                frame: frame,
                cursorPoint: cursorPoint,
                interactionKind: interactionKind
            )
        }
        return service.perform(enabled: enabled, quickGlide: quickGlide, target: overlayTarget, body: body)
    }
    return withActionOverlay(
        enabled: enabled,
        statePath: statePath,
        frame: frame,
        cursorPoint: cursorPoint,
        body: body
    )
}

func encodePNGViaImageIO(_ image: CGImage) -> Data? {
    let data = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(
        data as CFMutableData,
        "public.png" as CFString,
        1,
        nil
    ) else {
        return nil
    }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination) else {
        return nil
    }
    return data as Data
}

// Never /usr/sbin/screencapture: replayd reports each short-lived capture
// process to systemstatusd only after it has exited, and systemstatusd keeps
// re-resolving the dead PIDs until it pins 100% CPU.
func captureScreenshot(
    to outputPath: String,
    pid: Int32,
    surfaces: [WindowSurface],
    expand: Bool,
    includeBase64: Bool = true
) -> (Screenshot?, String?) {
    let url = URL(fileURLWithPath: outputPath)
    do {
        try FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
    } catch {
        return (nil, "Failed to write screenshot: \(error.localizedDescription)")
    }

    guard CGPreflightScreenCaptureAccess() else {
        return (
            nil,
            "Screen Recording permission is not granted to Stella, so no screenshot was taken. Allow Stella in System Settings > Privacy & Security > Screen & System Audio Recording."
        )
    }

    guard let base = surfaces.last else {
        return (nil, "No verified on-screen window to capture. Use accessibility controls or observe again.")
    }
    // Never substitute a display crop: it can expose an unrelated app and
    // turn a miss on a disappearing panel into a press on the document.
    var bounds = rectToCGRect(base.frame)
    if expand {
        for surface in surfaces { bounds = bounds.union(rectToCGRect(surface.frame)) }
    }
    guard bounds.width > 0, bounds.height > 0, bounds.width * bounds.height <= 64_000_000 else {
        return (nil, "Invalid window capture bounds.")
    }
    switch captureWindowImage(pid: pid, surfaces: surfaces, bounds: bounds) {
    case .image(let image):
        var result = finishScreenshot(image, outputPath: outputPath, includeBase64: includeBase64,
                                      captureMethod: surfaces.count > 1 ? "screen-capture-kit-windows" : "screen-capture-kit-window",
                                      exactWindowMatch: true, occludedRectFallback: false)
        result.0?.frame = Rect(x: bounds.minX, y: bounds.minY, width: bounds.width, height: bounds.height)
        return result
    case .failed(let reason), .unavailable(let reason):
        return (nil, "Screenshot failed: \(reason)")
    }
}

enum ScreenCaptureOutcome {
    case image(CGImage)
    case failed(String)
    case unavailable(String)
}

private struct ScreenCaptureFailure: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

private final class ScreenCaptureResultBox: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Result<CGImage, Error>?
    func set(_ result: Result<CGImage, Error>) {
        lock.lock(); defer { lock.unlock() }
        if value == nil { value = result }
    }
    func get() -> Result<CGImage, Error>? {
        lock.lock(); defer { lock.unlock() }
        return value
    }
}

// The first ScreenCaptureKit request in a helper may have to wait for replayd
// to launch; later ones normally finish in well under 150 ms.
private final class ScreenCaptureKitGate: @unchecked Sendable {
    static let shared = ScreenCaptureKitGate()

    private let lock = NSLock()
    private var hasAnswered = false
    private var consecutiveTimeouts = 0
    private var pausedUntil: Date?

    private let firstDeadline: TimeInterval = 4.0
    private let deadline: TimeInterval = 2.0
    private let pauseAfterTimeouts = 2
    private let pauseDuration: TimeInterval = 15.0

    func run(
        _ label: String,
        _ body: @escaping @Sendable () async throws -> CGImage
    ) -> ScreenCaptureOutcome {
        lock.lock()
        if let pausedUntil, pausedUntil > Date() {
            lock.unlock()
            return .unavailable("ScreenCaptureKit stopped responding; screenshots resume within \(Int(pauseDuration)) seconds")
        }
        let budget = hasAnswered ? deadline : firstDeadline
        lock.unlock()

        let box = ScreenCaptureResultBox()
        let semaphore = DispatchSemaphore(value: 0)
        let task = Task.detached {
            do {
                box.set(.success(try await body()))
            } catch {
                box.set(.failure(error))
            }
            semaphore.signal()
        }
        let started = Date()
        if semaphore.wait(timeout: .now() + budget) == .timedOut {
            task.cancel()
            lock.lock()
            consecutiveTimeouts += 1
            if consecutiveTimeouts >= pauseAfterTimeouts {
                pausedUntil = Date().addingTimeInterval(pauseDuration)
                consecutiveTimeouts = 0
            }
            lock.unlock()
            return .unavailable("ScreenCaptureKit did not answer \(label) within \(Int(budget * 1000)) ms")
        }
        lock.lock()
        hasAnswered = true
        consecutiveTimeouts = 0
        pausedUntil = nil
        lock.unlock()
        trace("screenshot:sck \(label) answered in \(Int(Date().timeIntervalSince(started) * 1000)) ms")

        switch box.get() {
        case .success(let image):
            return .image(image)
        case .failure(let error):
            return .failed("ScreenCaptureKit \(label) failed: \(error.localizedDescription)")
        case nil:
            return .failed("ScreenCaptureKit \(label) returned no image")
        }
    }
}

private final class ShareableContentCache: @unchecked Sendable {
    static let shared = ShareableContentCache()
    private let lock = NSLock()
    private let ttlNs: UInt64 = 15_000_000_000
    private var cached: SCShareableContent?
    private var cachedAtNs: UInt64 = 0

    func get() -> SCShareableContent? {
        lock.lock(); defer { lock.unlock() }
        guard let cached else { return nil }
        let now = DispatchTime.now().uptimeNanoseconds
        if now >= cachedAtNs, now - cachedAtNs < ttlNs {
            return cached
        }
        self.cached = nil
        return nil
    }

    func set(_ content: SCShareableContent) {
        lock.lock(); defer { lock.unlock() }
        cached = content
        cachedAtNs = DispatchTime.now().uptimeNanoseconds
    }

    func invalidate(_ expected: SCShareableContent? = nil) {
        lock.lock(); defer { lock.unlock() }
        if expected == nil || cached === expected {
            cached = nil
            cachedAtNs = 0
        }
    }
}

private func scaledScreenshotDimensions(_ size: CGSize, maxLongEdge: Int) -> (width: Int, height: Int) {
    let rawWidth = max(1, Int(size.width.rounded()))
    let rawHeight = max(1, Int(size.height.rounded()))
    let longEdge = max(rawWidth, rawHeight)
    if longEdge <= maxLongEdge {
        return (rawWidth, rawHeight)
    }
    let scale = CGFloat(maxLongEdge) / CGFloat(longEdge)
    return (
        max(1, Int((CGFloat(rawWidth) * scale).rounded())),
        max(1, Int((CGFloat(rawHeight) * scale).rounded()))
    )
}

private func captureWindowImage(pid: Int32, surfaces: [WindowSurface], bounds: CGRect) -> ScreenCaptureOutcome {
    return ScreenCaptureKitGate.shared.run("window capture") {
        func matches(in content: SCShareableContent) -> [SCWindow] {
            surfaces.compactMap { surface in
                content.windows.first {
                    $0.windowID == surface.windowId && $0.owningApplication?.processID == pid &&
                        $0.isOnScreen && rectsApproximatelyEqual($0.frame, rectToCGRect(surface.frame))
                }
            }
        }
        func resolveContent(allowCache: Bool) async throws -> (SCShareableContent, [SCWindow], Bool) {
            if allowCache, let cached = ShareableContentCache.shared.get() {
                let cachedWindows = matches(in: cached)
                if cachedWindows.count == surfaces.count {
                    return (cached, cachedWindows, true)
                }
            }
            let fresh = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            ShareableContentCache.shared.set(fresh)
            var windows = matches(in: fresh)
            if windows.count == surfaces.count {
                return (fresh, windows, false)
            }
            // Newly created panels can lag by one WindowServer update.
            let allContent = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
            windows = matches(in: allContent)
            if windows.count == surfaces.count {
                ShareableContentCache.shared.set(allContent)
            }
            return (allContent, windows, false)
        }
        func configuration(_ size: CGSize, gpuScale: Bool) -> SCStreamConfiguration {
            let cfg = SCStreamConfiguration()
            if gpuScale {
                let scaled = scaledScreenshotDimensions(size, maxLongEdge: SCREENSHOT_MAX_LONG_EDGE)
                cfg.width = scaled.width
                cfg.height = scaled.height
            } else {
                cfg.width = max(1, Int(size.width.rounded()))
                cfg.height = max(1, Int(size.height.rounded()))
            }
            cfg.showsCursor = false
            if #available(macOS 14.2, *) {
                cfg.includeChildWindows = false
                cfg.ignoreShadowsSingleWindow = true
                cfg.ignoreShadowsDisplay = true
            }
            return cfg
        }
        func capture(using content: SCShareableContent, windows: [SCWindow]) async throws -> CGImage {
            guard let base = windows.last, windows.count == surfaces.count else {
                throw ScreenCaptureFailure(message: "The observed windows changed or cannot be captured. Observe again.")
            }
            func still(_ window: SCWindow, gpuScale: Bool) async throws -> CGImage {
                try await SCScreenshotManager.captureImage(
                    contentFilter: SCContentFilter(desktopIndependentWindow: window),
                    configuration: configuration(window.frame.size, gpuScale: gpuScale)
                )
            }
            if windows.count == 1 { return try await still(base, gpuScale: true) }
            if let display = content.displays.first(where: { $0.frame.contains(bounds) }) {
                let cfg = configuration(bounds.size, gpuScale: true)
                cfg.sourceRect = bounds.offsetBy(dx: -display.frame.minX, dy: -display.frame.minY)
                return try await SCScreenshotManager.captureImage(
                    contentFilter: SCContentFilter(display: display, including: windows), configuration: cfg
                )
            }
            // Across displays a display filter clips to one monitor. Composite
            // window-only stills in global points instead (including negative origins).
            guard let context = CGContext(data: nil, width: Int(bounds.width), height: Int(bounds.height),
                                          bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
                throw ScreenCaptureFailure(message: "Unable to composite windows")
            }
            for window in windows.reversed() {
                let frame = window.frame
                context.draw(try await still(window, gpuScale: false), in: CGRect(x: frame.minX - bounds.minX, y: bounds.maxY - frame.maxY,
                                                                 width: frame.width, height: frame.height))
            }
            guard let image = context.makeImage() else { throw ScreenCaptureFailure(message: "Empty window image") }
            return image
        }

        let (content, windows, fromCache) = try await resolveContent(allowCache: true)
        do {
            return try await capture(using: content, windows: windows)
        } catch {
            guard fromCache else { throw error }
            ShareableContentCache.shared.invalidate(content)
            let (freshContent, freshWindows, _) = try await resolveContent(allowCache: false)
            return try await capture(using: freshContent, windows: freshWindows)
        }
    }
}
private func finishScreenshot(
    _ cgImage: CGImage,
    outputPath: String,
    includeBase64: Bool,
    captureMethod: String,
    exactWindowMatch: Bool,
    occludedRectFallback: Bool
) -> (Screenshot?, String?) {
    let resized = resizeCGImageIfLargerThan(cgImage, maxLongEdge: SCREENSHOT_MAX_LONG_EDGE)
    guard let png = encodePNGViaImageIO(resized) else {
        return (nil, "Screenshot failed: PNG encoding failed")
    }
    do {
        try png.write(to: URL(fileURLWithPath: outputPath), options: .atomic)
    } catch {
        return (nil, "Failed to write screenshot: \(error.localizedDescription)")
    }
    trace("screenshot:\(captureMethod) wrote \(png.count) bytes to \(outputPath) (\(resized.width)x\(resized.height))")
    return (
        Screenshot(
            mimeType: "image/png",
            data: includeBase64 ? png.base64EncodedString() : "",
            path: outputPath,
            widthPx: resized.width,
            heightPx: resized.height,
            byteCount: png.count,
            captureMethod: captureMethod,
            exactWindowMatch: exactWindowMatch,
            occludedRectFallback: occludedRectFallback
        ),
        nil
    )
}

private let SCREENSHOT_MAX_LONG_EDGE: Int = {
    if let raw = ProcessInfo.processInfo.environment["STELLA_COMPUTER_SCREENSHOT_MAX_LONG_EDGE"],
       let parsed = Int(raw),
       parsed > 0 {
        return parsed
    }
    return 1024
}()

private func resizeCGImageIfLargerThan(_ image: CGImage, maxLongEdge: Int) -> CGImage {
    let longEdge = max(image.width, image.height)
    if longEdge <= maxLongEdge {
        return image
    }
    let scale = CGFloat(maxLongEdge) / CGFloat(longEdge)
    let newWidth = max(1, Int((CGFloat(image.width) * scale).rounded()))
    let newHeight = max(1, Int((CGFloat(image.height) * scale).rounded()))
    let colorSpace = image.colorSpace ?? CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue
    guard let context = CGContext(
        data: nil,
        width: newWidth,
        height: newHeight,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: bitmapInfo
    ) else {
        return image
    }
    context.interpolationQuality = .high
    context.draw(image, in: CGRect(x: 0, y: 0, width: newWidth, height: newHeight))
    return context.makeImage() ?? image
}

func writeSnapshotState(_ document: SnapshotDocument, statePath: String) throws {
    let encoder = JSONEncoder()
    let data = try encoder.encode(document)
    let url = URL(fileURLWithPath: statePath)
    try FileManager.default.createDirectory(
        at: url.deletingLastPathComponent(),
        withIntermediateDirectories: true
    )
    try data.write(to: url, options: .atomic)
}

func loadSnapshotState(from statePath: String) throws -> SnapshotDocument {
    let data = try Data(contentsOf: URL(fileURLWithPath: statePath))
    return try JSONDecoder().decode(SnapshotDocument.self, from: data)
}

func tryLoadSnapshotState(from statePath: String) -> SnapshotDocument? {
    try? loadSnapshotState(from: statePath)
}

func currentWindowFrame(for target: AppTarget) -> Rect? {
    if let focusedWindow = axElementValue(target.axApp, kAXFocusedWindowAttribute as String) {
        let details = nodeDetails(for: focusedWindow)
        if let frame = details.frame {
            return frame
        }
    }

    if let mainWindow = axElementValue(target.axApp, kAXMainWindowAttribute as String) {
        let details = nodeDetails(for: mainWindow)
        if let frame = details.frame {
            return frame
        }
    }

    if let window = fallbackWindowElement(for: target.axApp),
       let frame = nodeDetails(for: window).frame {
        return frame
    }

    if let focused = axElementValue(target.axApp, kAXFocusedUIElementAttribute as String) {
        return nodeDetails(for: focused).frame
    }

    return nil
}

func currentWindowTitle(for target: AppTarget) -> String? {
    if let focusedWindow = axElementValue(target.axApp, kAXFocusedWindowAttribute as String) {
        let details = nodeDetails(for: focusedWindow)
        if let title = details.title, !title.isEmpty {
            return title
        }
    }

    if let mainWindow = axElementValue(target.axApp, kAXMainWindowAttribute as String) {
        let details = nodeDetails(for: mainWindow)
        if let title = details.title, !title.isEmpty {
            return title
        }
    }

    if let window = fallbackWindowElement(for: target.axApp),
       let title = nodeDetails(for: window).title, !title.isEmpty {
        return title
    }

    return target.app.localizedName
}

func selectedTextFromFocusedElement(for target: AppTarget) -> String? {
    let focusedElement =
        axElementValue(target.axApp, kAXFocusedUIElementAttribute as String)
        ?? {
            let systemWide = AXUIElementCreateSystemWide()
            guard let focusedApp = axElementValue(systemWide, kAXFocusedApplicationAttribute as String) else {
                return nil
            }
            var ownerPid: pid_t = 0
            if AXUIElementGetPid(focusedApp, &ownerPid) == .success,
               ownerPid == target.app.processIdentifier {
                return axElementValue(systemWide, kAXFocusedUIElementAttribute as String)
            }
            return nil
        }()

    guard let focusedElement,
          let selectedText = axStringValue(focusedElement, kAXSelectedTextAttribute as String)?
            .trimmingCharacters(in: .whitespacesAndNewlines),
          !selectedText.isEmpty else {
        return nil
    }
    return truncateValue(selectedText)
}

func focusedSummary(in nodes: [SnapshotNode]) -> String? {
    for node in nodes {
        if node.focused == true {
            if let index = node.index {
                return "\(index) \(node.role)"
            }
            return node.role
        }
        if let nested = focusedSummary(in: node.children) {
            return nested
        }
    }
    return nil
}

func failure(
    _ message: String,
    warnings: [String] = [],
    screenshotPath: String? = nil,
    screenshot: Screenshot? = nil
) -> DesktopAutomationFailure {
    DesktopAutomationFailure(
        message: message,
        warnings: warnings,
        screenshotPath: screenshotPath,
        screenshot: screenshot
    )
}

func failureWithScreenshot(
    _ message: String,
    statePath: String,
    target: AppTarget?,
    candidate: CandidateNode? = nil,
    warnings: [String] = [],
    captureDiagnosticScreenshot: Bool = true,
    inlineScreenshot: Bool = true
) -> DesktopAutomationFailure {
    guard captureDiagnosticScreenshot else {
        return failure(message, warnings: warnings)
    }

    let outputPath = derivedFailureScreenshotPath(for: statePath)
    guard let target, let state = tryLoadSnapshotState(from: statePath), state.pid == target.app.processIdentifier,
          let surfaces = state.surfaces else { return failure(message, warnings: warnings) }
    let (screenshot, screenshotWarning) = captureScreenshot(
        to: outputPath,
        pid: state.pid,
        surfaces: surfaces,
        expand: state.expandSurfaces == true,
        includeBase64: inlineScreenshot
    )
    if let screenshotWarning {
        return failure(message, warnings: warnings + [screenshotWarning])
    }
    return failure(
        message,
        warnings: warnings,
        screenshotPath: outputPath,
        screenshot: screenshot
    )
}

func commonPrefixLength<T: Equatable>(_ lhs: [T], _ rhs: [T]) -> Int {
    let upperBound = min(lhs.count, rhs.count)
    var count = 0
    while count < upperBound && lhs[count] == rhs[count] {
        count += 1
    }
    return count
}

func frameScore(expected: Rect?, actual: Rect?) -> Int {
    guard let expected, let actual else { return 0 }
    let centerDistance = hypot(
        (expected.x + (expected.width / 2.0)) - (actual.x + (actual.width / 2.0)),
        (expected.y + (expected.height / 2.0)) - (actual.y + (actual.height / 2.0))
    )
    let sizeDistance = abs(expected.width - actual.width) + abs(expected.height - actual.height)
    let score = 30 - Int((centerDistance / 20.0) + (sizeDistance / 10.0))
    return max(0, score)
}

func exactStringScore(_ lhs: PreparedTextMatch, _ rhs: PreparedTextMatch, exactWeight: Int, containsWeight: Int) -> Int {
    guard !lhs.normalized.isEmpty, !rhs.normalized.isEmpty else { return 0 }
    if lhs.normalized == rhs.normalized {
        return exactWeight
    }
    if lhs.normalized.contains(rhs.normalized) || rhs.normalized.contains(lhs.normalized) {
        return containsWeight
    }
    return 0
}

func prepareRefEntry(_ entry: RefEntry) -> PreparedRefEntry {
    PreparedRefEntry(
        role: entry.role,
        subrole: preparedText(entry.subrole),
        primaryLabel: preparedText(entry.primaryLabel),
        title: preparedText(entry.title),
        description: preparedText(entry.description),
        value: preparedText(entry.value),
        identifier: preparedText(entry.identifier),
        url: preparedText(entry.url),
        windowTitle: preparedText(entry.windowTitle),
        childPath: entry.childPath,
        ancestry: entry.ancestry,
        occurrence: entry.occurrence,
        enabled: entry.enabled,
        focused: entry.focused,
        selected: entry.selected,
        frame: entry.frame,
        actionsSet: Set(entry.actions)
    )
}

func prepareCandidateNode(_ candidate: CandidateNode) -> PreparedCandidateNode {
    PreparedCandidateNode(
        candidate: candidate,
        subrole: preparedText(candidate.subrole),
        primaryLabel: preparedText(candidate.primaryLabel),
        title: preparedText(candidate.title),
        description: preparedText(candidate.description),
        value: preparedText(candidate.value),
        identifier: preparedText(candidate.identifier),
        url: preparedText(candidate.url),
        windowTitle: preparedText(candidate.windowTitle),
        actionsSet: Set(candidate.actions)
    )
}

func scoreCandidate(entry: PreparedRefEntry, candidate: PreparedCandidateNode) -> Int {
    var score = 0

    if entry.role == candidate.candidate.role {
        score += 50
    } else {
        return Int.min
    }

    score += exactStringScore(entry.identifier, candidate.identifier, exactWeight: 150, containsWeight: 70)
    score += tokenSimilarityScore(entry.identifier, candidate.identifier, maxScore: 24)

    score += exactStringScore(entry.primaryLabel, candidate.primaryLabel, exactWeight: 95, containsWeight: 40)
    score += tokenSimilarityScore(entry.primaryLabel, candidate.primaryLabel, maxScore: 34)

    score += exactStringScore(entry.title, candidate.title, exactWeight: 42, containsWeight: 16)
    score += tokenSimilarityScore(entry.title, candidate.title, maxScore: 16)

    score += exactStringScore(entry.description, candidate.description, exactWeight: 26, containsWeight: 10)
    score += tokenSimilarityScore(entry.description, candidate.description, maxScore: 10)

    score += exactStringScore(entry.value, candidate.value, exactWeight: 18, containsWeight: 8)
    score += tokenSimilarityScore(entry.value, candidate.value, maxScore: 8)

    if !entry.subrole.normalized.isEmpty,
       entry.subrole.normalized == candidate.subrole.normalized {
        score += 18
    }

    score += exactStringScore(entry.windowTitle, candidate.windowTitle, exactWeight: 24, containsWeight: 10)
    score += tokenSimilarityScore(entry.windowTitle, candidate.windowTitle, maxScore: 8)

    let prefix = commonPrefixLength(entry.childPath, candidate.candidate.childPath)
    score += prefix * 14
    if entry.childPath == candidate.candidate.childPath {
        score += 72
    } else {
        score -= abs(entry.childPath.count - candidate.candidate.childPath.count) * 4
    }

    if entry.occurrence == candidate.candidate.occurrence {
        score += 12
    }

    let ancestryPrefix = commonPrefixLength(entry.ancestry, candidate.candidate.ancestry)
    score += ancestryPrefix * 4
    score += frameScore(expected: entry.frame, actual: candidate.candidate.frame)

    if !entry.actionsSet.isEmpty,
       !candidate.actionsSet.isEmpty,
       !entry.actionsSet.isDisjoint(with: candidate.actionsSet) {
        score += 10
    }

    if entry.enabled == candidate.candidate.enabled, entry.enabled != nil {
        score += 6
    }
    if entry.focused == candidate.candidate.focused, entry.focused != nil {
        score += 6
    }
    if entry.selected == candidate.candidate.selected, entry.selected != nil {
        score += 6
    }

    if containsNormalizedString(entry.primaryLabel, candidate.primaryLabel) {
        score += 10
    }

    if !entry.identifier.normalized.isEmpty,
       entry.identifier.normalized == candidate.identifier.normalized,
       !entry.primaryLabel.normalized.isEmpty,
       entry.primaryLabel.normalized == candidate.primaryLabel.normalized {
        score += 60
    }

    return score
}

func collectCandidates(
    target: AppTarget,
    maxDepth: Int,
    maxNodes: Int,
    allWindows: Bool = false,
    requestedWindowId: CGWindowID? = nil
) -> [CandidateNode] {
    var results: [CandidateNode] = []
    var nodeCount = 0
    var occurrenceCounts: [String: Int] = [:]
    var visitedElements: Set<Int> = []

    func walk(
        element: AXUIElement,
        depth: Int,
        childPath: [Int],
        ancestry: [String],
        windowTitle: String?
    ) {
        if nodeCount >= maxNodes {
            return
        }

        let visitKey = elementHash(element)
        if visitedElements.contains(visitKey) {
            return
        }
        visitedElements.insert(visitKey)

        let (details, childAttributes) = readAXNode(element)
        let currentWindowTitle =
            details.role == kAXWindowRole as String
                ? details.title ?? windowTitle
                : windowTitle
        nodeCount += 1

        let signature = nodeSignature(
            role: details.role,
            title: details.title,
            description: details.description,
            identifier: details.identifier
        )
        let nextAncestry = Array((ancestry + [signature]).suffix(8))
        let primary = primaryLabel(
            title: details.title,
            description: details.description,
            value: details.value,
            identifier: details.identifier
        )
        let occurrenceKey = [
            details.role,
            normalized(primary),
            normalized(details.identifier),
            normalized(currentWindowTitle),
        ].joined(separator: "|")
        let occurrence = (occurrenceCounts[occurrenceKey] ?? 0) + 1
        occurrenceCounts[occurrenceKey] = occurrence

        results.append(
            CandidateNode(
                element: element,
                role: details.role,
                subrole: details.subrole,
                primaryLabel: primary,
                title: details.title,
                description: details.description,
                value: details.value,
                identifier: details.identifier,
                url: details.url,
                windowTitle: currentWindowTitle,
                childPath: childPath,
                ancestry: nextAncestry,
                occurrence: occurrence,
                enabled: details.enabled,
                focused: details.focused,
                selected: details.selected,
                frame: details.frame,
                actions: details.actions
            )
        )

        if depth >= maxDepth {
            return
        }

        for (index, child) in axChildren(element, role: details.role, prefetched: childAttributes).enumerated() {
            walk(
                element: child,
                depth: depth + 1,
                childPath: childPath + [index],
                ancestry: nextAncestry,
                windowTitle: currentWindowTitle
            )
        }
    }

    guard let roots = try? observedWindows(target, requested: requestedWindowId, allWindows: allWindows).roots else { return [] }
    for (index, root) in roots.enumerated() {
        walk(element: root, depth: 0, childPath: [index], ancestry: [], windowTitle: nil)
    }

    return results
}

func maxPossibleScore(for entry: PreparedRefEntry) -> Int {
    var max = 50

    if !entry.identifier.normalized.isEmpty {
        max += 150 + 24
    }
    if !entry.primaryLabel.normalized.isEmpty {
        max += 95 + 34 + 10
    }
    if !entry.title.normalized.isEmpty {
        max += 42 + 16
    }
    if !entry.description.normalized.isEmpty {
        max += 26 + 10
    }
    if !entry.value.normalized.isEmpty {
        max += 18 + 8
    }
    if !entry.subrole.normalized.isEmpty {
        max += 18
    }
    if !entry.windowTitle.normalized.isEmpty {
        max += 24 + 8
    }
    if !entry.identifier.normalized.isEmpty && !entry.primaryLabel.normalized.isEmpty {
        max += 60
    }
    max += 72 + 14 * Swift.max(entry.childPath.count, 1)
    max += 4 * Swift.max(entry.ancestry.count, 1)
    max += 12
    if entry.frame != nil { max += 30 }
    if !entry.actionsSet.isEmpty { max += 10 }
    if entry.enabled != nil { max += 6 }
    if entry.focused != nil { max += 6 }
    if entry.selected != nil { max += 6 }
    return max
}

func maxPossibleScore(for entry: RefEntry) -> Int {
    maxPossibleScore(for: prepareRefEntry(entry))
}

func rankedCandidatePrecedes(_ lhs: RankedCandidate, _ rhs: RankedCandidate) -> Bool {
    if lhs.score == rhs.score {
        return lhs.candidate.childPath.count < rhs.candidate.childPath.count
    }
    return lhs.score > rhs.score
}

func insertRankedCandidate(_ ranked: RankedCandidate, into top: inout [RankedCandidate], limit: Int) {
    guard limit > 0 else { return }
    for (index, existing) in top.enumerated() {
        if rankedCandidatePrecedes(ranked, existing) {
            top.insert(ranked, at: index)
            if top.count > limit {
                top.removeLast()
            }
            return
        }
    }
    if top.count < limit {
        top.append(ranked)
    }
}

func rankedCandidates(
    for entry: RefEntry,
    in candidates: [CandidateNode],
    limit: Int = 2
) -> [RankedCandidate] {
    let preparedEntry = prepareRefEntry(entry)
    let cap = maxPossibleScore(for: preparedEntry)
    let absoluteFloor = Swift.max(50, cap / 8)
    var top: [RankedCandidate] = []
    top.reserveCapacity(Swift.max(limit, 0))
    for candidate in candidates {
        let preparedCandidate = prepareCandidateNode(candidate)
        let score = scoreCandidate(entry: preparedEntry, candidate: preparedCandidate)
        if score < absoluteFloor {
            continue
        }
        insertRankedCandidate(
            RankedCandidate(candidate: candidate, score: score),
            into: &top,
            limit: limit
        )
    }
    return top
}

let stellaMinConfidenceRatio: Double = {
    if let raw = ProcessInfo.processInfo.environment["STELLA_COMPUTER_MIN_CONFIDENCE"],
       let v = Double(raw), v > 0, v <= 1 {
        return v
    }
    return 0.30
}()

let stellaMinGapRatio: Double = {
    if let raw = ProcessInfo.processInfo.environment["STELLA_COMPUTER_MIN_GAP"],
       let v = Double(raw), v >= 0, v <= 1 {
        return v
    }
    return 0.07
}()

func bestCandidate(
    for entry: RefEntry,
    ranked: [RankedCandidate]
) -> ResolvedCandidate? {
    guard let best = ranked.first else {
        return nil
    }

    let preparedEntry = prepareRefEntry(entry)
    let preparedBest = prepareCandidateNode(best.candidate)

    let exactIdentifier = !preparedEntry.identifier.normalized.isEmpty &&
        preparedEntry.identifier.normalized == preparedBest.identifier.normalized
    let exactPrimaryLabel = !preparedEntry.primaryLabel.normalized.isEmpty &&
        preparedEntry.primaryLabel.normalized == preparedBest.primaryLabel.normalized
    let exactPath = preparedEntry.childPath == best.candidate.childPath
    let frameAligned = frameScore(expected: preparedEntry.frame, actual: best.candidate.frame) >= 20
    let exactURL = !preparedEntry.url.normalized.isEmpty &&
        preparedEntry.url.normalized == preparedBest.url.normalized
    let stableExactMatch = exactIdentifier
        || exactURL
        || (exactPrimaryLabel && exactPath)
        || (exactPrimaryLabel && frameAligned)

    let cap = Swift.max(maxPossibleScore(for: preparedEntry), 1)
    let confidence = Double(best.score) / Double(cap)

    if let second = ranked.dropFirst().first {
        let gapRatio = Double(best.score - second.score) / Double(cap)
        if !stableExactMatch && gapRatio < stellaMinGapRatio {
            return nil
        }
    }

    if !stableExactMatch && confidence < stellaMinConfidenceRatio {
        return nil
    }

    var warnings: [String] = []
    if !stableExactMatch {
        let pct = Int((confidence * 100).rounded())
        warnings.append("Ref resolved heuristically against the current accessibility tree (confidence \(pct)%).")
    }

    return ResolvedCandidate(
        candidate: best.candidate,
        score: best.score,
        warnings: warnings
    )
}

func preferredAction(for candidate: CandidateNode) -> String? {
    for actionName in preferredActionNames where candidate.actions.contains(actionName) {
        return actionName
    }
    return candidate.actions.first
}

func normalizedActionAlias(_ actionName: String) -> String {
    let trimmed = actionName.hasPrefix("AX") ? String(actionName.dropFirst(2)) : actionName
    return trimmed
        .replacingOccurrences(of: "([a-z])([A-Z])", with: "$1 $2", options: .regularExpression)
        .replacingOccurrences(of: "[^A-Za-z0-9]+", with: " ", options: .regularExpression)
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
}

func resolveActionName(_ requested: String, from available: [String]) -> String? {
    if available.contains(requested) {
        return requested
    }
    let needle = normalizedActionAlias(requested)
    return available.first { normalizedActionAlias($0) == needle }
}

func activationPolicyName(_ policy: NSApplication.ActivationPolicy) -> String {
    switch policy {
    case .regular:
        return "regular"
    case .accessory:
        return "accessory"
    case .prohibited:
        return "prohibited"
    @unknown default:
        return "unknown"
    }
}

func activationPolicyRank(_ policy: NSApplication.ActivationPolicy) -> Int {
    switch policy {
    case .regular:
        return 0
    case .accessory:
        return 1
    case .prohibited:
        return 2
    @unknown default:
        return 3
    }
}

private let spotlightDateFormatter: DateFormatter = {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = TimeZone.current
    formatter.dateFormat = "yyyy-MM-dd"
    return formatter
}()

private func appUsageMetadata(
    bundleURL: URL?
) -> (lastUsedDate: String?, useCount: Int?) {
    guard let bundleURL else { return (nil, nil) }
    guard let mdItem = MDItemCreateWithURL(kCFAllocatorDefault, bundleURL as CFURL) else {
        return (nil, nil)
    }
    // `kMDItemUseCount` is documented but not exposed as a Swift constant in the
    // macOS SDK headers.
    let lastUsedRaw = MDItemCopyAttribute(mdItem, kMDItemLastUsedDate)
    let useCountRaw = MDItemCopyAttribute(mdItem, "kMDItemUseCount" as CFString)
    let lastUsed = (lastUsedRaw as? Date).map { spotlightDateFormatter.string(from: $0) }
    let useCount = (useCountRaw as? NSNumber)?.intValue
    return (lastUsed, useCount)
}

private struct RecentApplicationRecord {
    let name: String
    let bundleId: String
    let lastUsedDate: String?
    let useCount: Int?
}

private let recentApplicationSearchRoots: [String] = {
    var roots = [
        "/Applications",
        "/System/Applications",
        "/System/Library/CoreServices",
    ]
    let homeApplications = NSString(string: "~/Applications").expandingTildeInPath
    if FileManager.default.fileExists(atPath: homeApplications) {
        roots.append(homeApplications)
    }
    return roots
}()

private func stripAppSuffix(_ value: String) -> String {
    value.hasSuffix(".app") ? String(value.dropLast(4)) : value
}

private func bundleDisplayName(_ bundle: Bundle?) -> String? {
    guard let bundle else {
        return nil
    }
    return (bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String)
        ?? (bundle.object(forInfoDictionaryKey: kCFBundleNameKey as String) as? String)
}

private func recentUsageCutoff(referenceDate: Date = Date()) -> Date {
    let calendar = Calendar(identifier: .gregorian)
    let startOfToday = calendar.startOfDay(for: referenceDate)
    return calendar.date(byAdding: .day, value: -13, to: startOfToday) ?? startOfToday
}

private func recentApplicationRecords(limit: Int = 10) -> [RecentApplicationRecord] {
    let sortingAttributes = [
        "kMDItemLastUsedDate_Ranking" as CFString,
        "kMDItemUseCount" as CFString,
    ] as CFArray

    guard let query = MDQueryCreate(
        kCFAllocatorDefault,
        #"kMDItemContentType == "com.apple.application-bundle" && kMDItemFSName == "*.app""# as CFString,
        nil,
        sortingAttributes
    ) else {
        return []
    }

    MDQuerySetSearchScope(query, recentApplicationSearchRoots as CFArray, 0)
    MDQuerySetSortOptionFlagsForAttribute(query, "kMDItemLastUsedDate_Ranking" as CFString, kMDQueryReverseSortOrderFlag.rawValue)
    MDQuerySetSortOptionFlagsForAttribute(query, "kMDItemUseCount" as CFString, kMDQueryReverseSortOrderFlag.rawValue)
    guard MDQueryExecute(query, CFOptionFlags(kMDQuerySynchronous.rawValue)) else {
        return []
    }

    let cutoff = recentUsageCutoff()
    var seen: Set<String> = []
    var records: [RecentApplicationRecord] = []

    for index in 0..<MDQueryGetResultCount(query) {
        guard let rawResult = MDQueryGetResultAtIndex(query, index) else {
            continue
        }
        let item = unsafeBitCast(rawResult, to: MDItem.self)
        guard let bundleId = MDItemCopyAttribute(item, kMDItemCFBundleIdentifier) as? String,
              !bundleId.isEmpty else {
            continue
        }
        let key = bundleId.lowercased()
        guard seen.insert(key).inserted else {
            continue
        }
        guard let path = MDItemCopyAttribute(item, kMDItemPath) as? String else {
            continue
        }

        let appURL = URL(fileURLWithPath: path)
        let bundle = Bundle(url: appURL)
        if bundle?.object(forInfoDictionaryKey: "LSBackgroundOnly") as? Bool == true {
            continue
        }
        if bundle?.object(forInfoDictionaryKey: "LSUIElement") as? Bool == true {
            continue
        }

        let lastUsedDate =
            (MDItemCopyAttribute(item, "kMDItemLastUsedDate_Ranking" as CFString) as? Date)
            ?? (MDItemCopyAttribute(item, kMDItemLastUsedDate) as? Date)
        guard let lastUsedDate, lastUsedDate >= cutoff else {
            continue
        }

        let useCount = (MDItemCopyAttribute(item, "kMDItemUseCount" as CFString) as? NSNumber)?.intValue
        let displayName =
            bundleDisplayName(bundle)
            ?? ((MDItemCopyAttribute(item, kMDItemDisplayName) as? String).map(stripAppSuffix))
            ?? stripAppSuffix(appURL.lastPathComponent)
        records.append(
            RecentApplicationRecord(
                name: displayName,
                bundleId: bundleId,
                lastUsedDate: spotlightDateFormatter.string(from: lastUsedDate),
                useCount: useCount
            )
        )
        if records.count >= limit {
            break
        }
    }

    return records
}

private func applicationURL(named query: String) -> URL? {
    let targetName = stripAppSuffix(query).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !targetName.isEmpty else {
        return nil
    }

    let fileManager = FileManager.default
    var visitedPaths: Set<String> = []
    for root in recentApplicationSearchRoots where fileManager.fileExists(atPath: root) {
        guard let enumerator = fileManager.enumerator(
            at: URL(fileURLWithPath: root, isDirectory: true),
            includingPropertiesForKeys: [.isApplicationKey, .isDirectoryKey, .nameKey],
            options: [.skipsHiddenFiles, .skipsPackageDescendants]
        ) else {
            continue
        }
        for case let candidateURL as URL in enumerator {
            guard candidateURL.pathExtension.caseInsensitiveCompare("app") == .orderedSame else {
                continue
            }
            let normalizedPath = candidateURL.standardizedFileURL.path.lowercased()
            guard visitedPaths.insert(normalizedPath).inserted else {
                continue
            }
            if stripAppSuffix(candidateURL.lastPathComponent).caseInsensitiveCompare(targetName) == .orderedSame {
                return candidateURL
            }
        }
    }
    return nil
}

@discardableResult
private func openApplication(at appURL: URL) -> Bool {
    let configuration = NSWorkspace.OpenConfiguration()
    let semaphore = DispatchSemaphore(value: 0)
    var success = false
    NSWorkspace.shared.openApplication(at: appURL, configuration: configuration) { _, error in
        success = error == nil
        semaphore.signal()
    }
    if Thread.isMainThread {
        while semaphore.wait(timeout: .now()) == .timedOut {
            RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.01))
        }
    } else {
        semaphore.wait()
    }
    return success
}

private func launchTargetIfPossible(appName: String?, bundleId: String?) {
    if let bundleId = trimmed(bundleId) {
        if forbiddenBundleIdentifiers().contains(bundleId) {
            return
        }
        if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) {
            _ = openApplication(at: url)
        }
        return
    }
    if let appName = trimmed(appName),
       let appURL = applicationURL(named: appName) {
        if let bundleId = Bundle(url: appURL)?.bundleIdentifier,
           forbiddenBundleIdentifiers().contains(bundleId) {
            return
        }
        _ = openApplication(at: appURL)
    }
}

func runningAppsCommand() -> ListAppsPayload {
    let frontmostPid = frontmostAppPid()
    let apps = RunningApp.all()
        .filter { $0.activationPolicy != .prohibited }
        .map { app in
            ListedAppPayload(
                name: app.localizedName ?? app.bundleIdentifier ?? "pid \(app.processIdentifier)",
                bundleId: app.bundleIdentifier,
                pid: app.processIdentifier,
                activationPolicy: activationPolicyName(app.activationPolicy),
                isRunning: true,
                isActive: app.processIdentifier == frontmostPid,
                lastUsedDate: nil,
                useCount: nil
            )
        }
    return ListAppsPayload(ok: true, apps: apps, warnings: [])
}

func listAppsCommand() -> ListAppsPayload {
    let frontmostPid = frontmostAppPid()
    let runningApps = RunningApp.all()
        .filter { $0.activationPolicy != .prohibited }

    var entriesByBundle: [String: ListedAppPayload] = [:]

    for record in recentApplicationRecords() {
        entriesByBundle[record.bundleId.lowercased()] = ListedAppPayload(
            name: record.name,
            bundleId: record.bundleId,
            pid: 0,
            activationPolicy: "regular",
            isRunning: false,
            isActive: false,
            lastUsedDate: record.lastUsedDate,
            useCount: record.useCount
        )
    }

    for app in runningApps {
        let usage = appUsageMetadata(bundleURL: app.bundleURL)
        let bundleId = app.bundleIdentifier
        let key = normalized(bundleId)
        let existing = key.isEmpty ? nil : entriesByBundle[key]
        // Of several copies, the one a name resolves to.
        if existing?.isRunning == true { continue }
        let payload = ListedAppPayload(
            name: app.localizedName ?? bundleId ?? "pid \(app.processIdentifier)",
            bundleId: bundleId,
            pid: app.processIdentifier,
            activationPolicy: activationPolicyName(app.activationPolicy),
            isRunning: true,
            isActive: app.processIdentifier == frontmostPid,
            lastUsedDate: existing?.lastUsedDate ?? usage.lastUsedDate,
            useCount: existing?.useCount ?? usage.useCount
        )
        if key.isEmpty {
            entriesByBundle["pid-\(app.processIdentifier)"] = payload
        } else {
            entriesByBundle[key] = payload
        }
    }

    let apps = entriesByBundle.values.sorted { lhs, rhs in
        if lhs.isRunning != rhs.isRunning {
            return lhs.isRunning && !rhs.isRunning
        }
        let lhsLastUsed = lhs.lastUsedDate ?? ""
        let rhsLastUsed = rhs.lastUsedDate ?? ""
        if lhsLastUsed != rhsLastUsed {
            return lhsLastUsed > rhsLastUsed
        }
        let lhsUses = lhs.useCount ?? -1
        let rhsUses = rhs.useCount ?? -1
        if lhsUses != rhsUses {
            return lhsUses > rhsUses
        }
        return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
    }

    return ListAppsPayload(ok: true, apps: apps, warnings: [])
}

func listWindowsCommand() -> ListWindowsPayload {
    var runningApps = Dictionary(
        RunningApp.allListed().map { ($0.processIdentifier, $0) }, uniquingKeysWith: { first, _ in first }
    )
    let frontmostPid = frontmostAppPid()
    let entries = enumerateOnScreenWindows()
    for pid in Set(entries.filter { $0.layer == 0 }.map(\.pid)) where runningApps[pid] == nil {
        runningApps[pid] = RunningApp(processIdentifier: pid)
    }
    let windows = entries.compactMap { entry -> ListedWindowPayload? in
        guard entry.layer == 0,
              let app = runningApps[entry.pid],
              app.activationPolicy != .prohibited else {
            return nil
        }
        return ListedWindowPayload(
            appName: app.localizedName ?? app.bundleIdentifier ?? "pid \(entry.pid)",
            bundleId: app.bundleIdentifier,
            pid: entry.pid,
            windowId: entry.windowID,
            title: entry.title,
            frame: Rect(
                x: Double(entry.frame.origin.x),
                y: Double(entry.frame.origin.y),
                width: Double(entry.frame.width),
                height: Double(entry.frame.height)
            ),
            isActive: entry.pid == frontmostPid
        )
    }
    return ListWindowsPayload(ok: true, windows: windows, warnings: [])
}

func setFocused(_ element: AXUIElement) -> Bool {
    let result = AXUIElementSetAttributeValue(
        element,
        kAXFocusedAttribute as CFString,
        kCFBooleanTrue
    ) == .success
    guard result else {
        return false
    }
    return axBoolValue(element, kAXFocusedAttribute as String) != false
}

func setBoolAttribute(_ element: AXUIElement, _ attribute: String) -> Bool {
    AXUIElementSetAttributeValue(
        element,
        attribute as CFString,
        kCFBooleanTrue
    ) == .success
}

func candidateNodeForElement(
    _ element: AXUIElement,
    windowTitle: String? = nil,
    childPath: [Int] = [],
    ancestry: [String] = [],
    occurrence: Int = 1
) -> CandidateNode {
    let details = nodeDetails(for: element)
    let currentWindowTitle =
        details.role == kAXWindowRole as String
            ? details.title ?? windowTitle
            : windowTitle
    return CandidateNode(
        element: element,
        role: details.role,
        subrole: details.subrole,
        primaryLabel: primaryLabel(
            title: details.title,
            description: details.description,
            value: details.value,
            identifier: details.identifier
        ),
        title: details.title,
        description: details.description,
        value: details.value,
        identifier: details.identifier,
        url: details.url,
        windowTitle: currentWindowTitle,
        childPath: childPath,
        ancestry: ancestry,
        occurrence: occurrence,
        enabled: details.enabled,
        focused: details.focused,
        selected: details.selected,
        frame: details.frame,
        actions: details.actions
    )
}

private typealias ClickOutcome = (Bool, String?, ActionDispatch?)

// nil means no AX action was available. A timed-out press can still have
// taken effect (e.g. a control running a menu loop): never issue a second
// press through the pointer or a different AX selector in that case.
private func performPreferredClick(on candidate: CandidateNode, button: CGMouseButton, clickCount: Int) -> ClickOutcome? {
    let names: [String]
    switch button {
    case .right: names = ["AXShowMenu"]
    case .left: names = ["AXPress", "AXConfirm", "AXOpen"]
    default: return nil
    }
    for name in names where candidate.actions.contains(name) {
        for index in 0..<max(1, clickCount) {
            let result = AXUIElementPerformAction(candidate.element, name as CFString)
            if result == .actionUnsupported && index == 0 { break }
            guard result == .success else { return (false, "unconfirmed", nil) }
            if index + 1 == max(1, clickCount) { return (true, name, .accessibility) }
            Thread.sleep(forTimeInterval: 0.05)
        }
    }
    return nil
}

func hitTestCandidate(
    at point: CGPoint,
    target: AppTarget,
    windowTitle: String?
) -> CandidateNode? {
    var hit: AXUIElement?
    let result = AXUIElementCopyElementAtPosition(
        target.axApp,
        Float(point.x),
        Float(point.y),
        &hit
    )
    guard result == .success, let hit else {
        trace("input:hit-test miss point=(\(point.x), \(point.y)) result=\(result.rawValue)")
        return nil
    }
    var ownerPid: pid_t = 0
    if AXUIElementGetPid(hit, &ownerPid) == .success,
       ownerPid != target.app.processIdentifier {
        trace("input:hit-test pid-mismatch point=(\(point.x), \(point.y)) expected=\(target.app.processIdentifier) got=\(ownerPid)")
        return nil
    }
    let candidate = candidateNodeForElement(hit, windowTitle: windowTitle)
    trace(
        "input:hit-test hit point=(\(point.x), \(point.y)) role=\(candidate.role) label=\(candidate.primaryLabel ?? "-") actions=\(candidate.actions.joined(separator: ","))"
    )
    return candidate
}

// AXPress is the first choice for a named control. Do not walk to the
// "best" descendant of a container: it can be unrelated to the chosen point.
private func clickMatchesSurface(_ element: AXUIElement, window: WindowEntry, snapshot: SnapshotDocument) -> Bool {
    if axWindowNumber(element) == window.windowID { return true }
    // NSMenu items can belong to the document in AX but have their own
    // WindowServer surface. Only accept the enclosing menu at those bounds.
    if window.windowID != snapshot.windowId {
        var parent: AXUIElement? = element
        for _ in 0..<12 {
            guard let e = parent, ownedElement(e, pid: window.pid) else { break }
            let attrs = axBatchedAttributes(e, ["AXRole", "AXParent"])
            let role = coerceString(attrs["AXRole"]) ?? ""
            if popupRoles.contains(role), let frame = axFrame(e),
               rectsApproximatelyEqual(rectToCGRect(frame), window.frame, tolerance: 12) { return true }
            if role == "AXWindow" || role == "AXApplication" { break }
            parent = coerceElement(attrs["AXParent"])
        }
    }
    return false
}

func performClick(
    candidate: CandidateNode,
    snapshot: SnapshotDocument,
    target: AppTarget,
    coordinateFallback: Bool,
    raise: Bool,
    clickCount: Int = 1,
    button: CGMouseButton = .left
) -> (Bool, String?, ActionDispatch?) {
    guard candidate.enabled != false, ownedElement(candidate.element, pid: snapshot.pid) else { return (false, nil, nil) }
    let point = candidate.frame.map(frameCenter)
    if let point, let window = windowForInput(snapshot, at: point),
       window.windowID != snapshot.windowId,
       !clickMatchesSurface(candidate.element, window: window, snapshot: snapshot) { return (false, nil, nil) }
    if !alwaysSimulateInput(), let action = performPreferredClick(on: candidate, button: button, clickCount: clickCount) {
        return action
    }
    guard let point, let window = windowForInput(snapshot, at: point),
          clickMatchesSurface(candidate.element, window: window, snapshot: snapshot) else { return (false, nil, nil) }
    return performPointClick(at: point, snapshot: snapshot, target: target, clickCount: clickCount,
                             button: button, raise: raise, allowGlobalFallback: coordinateFallback)
}

func performPointClick(
    at point: CGPoint,
    snapshot: SnapshotDocument,
    target: AppTarget,
    clickCount: Int,
    button: CGMouseButton,
    raise: Bool,
    allowGlobalFallback: Bool
) -> (Bool, String?, ActionDispatch?) {
    guard let window = windowForInput(snapshot, at: point) else { return (false, nil, nil) }
    if !alwaysSimulateInput(), let hit = hitTestCandidate(at: point, target: target, windowTitle: snapshot.windowTitle),
       clickMatchesSurface(hit.element, window: window, snapshot: snapshot) {
        if hit.enabled == false { return (false, nil, nil) }
        if let action = performPreferredClick(on: hit, button: button, clickCount: clickCount) {
            return action
        }
    }
    guard windowForInput(snapshot, at: point)?.windowID == window.windowID else { return (false, nil, nil) }
    if simulateClickToWindow(at: point, window: window, clickCount: clickCount, button: button) {
        return (true, "targeted-coordinate-fallback", .perPid)
    }
    // The agent's background path never opts into a global fallback.
    if raise, allowGlobalFallback,
       NSWindow.windowNumber(at: cocoaLocation(fromScreenPoint: point), belowWindowWithWindowNumber: 0) == Int(window.windowID),
       simulateLeftClick(at: point, clickCount: clickCount, button: button) {
        return (true, "global-coordinate-fallback", .globalHid)
    }
    return (false, nil, nil)
}
func performSemanticAction(
    candidate: CandidateNode,
    actionName: String
) -> Bool {
    guard candidate.actions.contains(actionName) else {
        return false
    }
    return AXUIElementPerformAction(candidate.element, actionName as CFString) == .success
}

func scrollActionName(for direction: String) -> String? {
    switch normalized(direction) {
    case "up":
        return "AXScrollUpByPage"
    case "down":
        return "AXScrollDownByPage"
    case "left":
        return "AXScrollLeftByPage"
    case "right":
        return "AXScrollRightByPage"
    default:
        return nil
    }
}

func performScroll(
    candidate: CandidateNode,
    direction: String,
    pages: Int,
    snapshot: SnapshotDocument
) -> (String, [String], ActionDispatch)? {
    guard let actionName = scrollActionName(for: direction) else {
        return nil
    }
    var warnings: [String] = []
    let advertised = candidate.actions.contains(actionName)
    if advertised {
        _ = setFocused(candidate.element)
        var allOk = true
        for _ in 0..<pages {
            if AXUIElementPerformAction(candidate.element, actionName as CFString) != .success {
                allOk = false
                break
            }
        }
        if allOk {
            return (actionName, warnings, .accessibility)
        }
        warnings.append("AX action \(actionName) failed mid-sequence; fell back to scroll-wheel CGEvent.")
    } else {
        warnings.append("Element did not advertise \(actionName); falling back to scroll-wheel CGEvent.")
    }

    guard let frame = candidate.frame else { return nil }
    let point = frameCenter(frame)
    guard let window = windowForInput(snapshot, at: point),
          clickMatchesSurface(candidate.element, window: window, snapshot: snapshot),
          simulateScrollToWindow(at: point, direction: direction, pages: Double(pages), window: window) else { return nil }
    return ("scroll-wheel-postToPid", warnings, .perPid)
}

func setValue(
    candidate: CandidateNode,
    text: String,
    target: AppTarget? = nil,
    raise: Bool = true
) -> (Bool, String?, ActionDispatch?) {
    _ = setFocused(candidate.element)

    // Some elements (Slider, ProgressIndicator) want a CFNumber, not a string.
    let setStringResult = AXUIElementSetAttributeValue(
        candidate.element,
        kAXValueAttribute as CFString,
        text as CFString
    )

    if setStringResult == .success {
        let observed = normalized(axStringValue(candidate.element, kAXValueAttribute as String))
        if observed == normalized(text) {
            return (true, "AXValue", .accessibility)
        }
        return (true, "AXValue(transformed)", .accessibility)
    }

    if let asDouble = Double(text) {
        let number = NSNumber(value: asDouble)
        let setNumericResult = AXUIElementSetAttributeValue(
            candidate.element,
            kAXValueAttribute as CFString,
            number
        )
        if setNumericResult == .success {
            return (true, "AXValue(numeric)", .accessibility)
        }
    }

    if let target {
        // A rejected AXValue is not evidence that this control got focus.
        // Never select/delete text in whichever field happens to be active.
        func hasTargetFocus() -> Bool {
            guard let focused = axElementValue(target.axApp, "AXFocusedUIElement") else { return false }
            return CFEqual(focused, candidate.element)
        }
        guard ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"].contains(candidate.role),
              hasTargetFocus(), postKeyChord("cmd+a", target: target, raise: raise) != nil,
              hasTargetFocus(), postKeyChord("delete", target: target, raise: raise) != nil,
              hasTargetFocus() else { return (false, nil, nil) }
        if let typing = postUnicodeText(text, target: target, raise: raise) {
            return (true, "keystroke:\(typing.usedAction)", typing.dispatch)
        }
    }

    return (false, nil, nil)
}

enum TextSelectionMode: String {
    case text
    case cursorBefore = "cursor-before"
    case cursorAfter = "cursor-after"
}

func resolveTextSelectionRange(
    fullText: String,
    text: String,
    prefix: String?,
    suffix: String?,
    mode: TextSelectionMode
) throws -> CFRange {
    guard !text.isEmpty else {
        throw failure("select-text requires non-empty text.")
    }
    let haystack = fullText as NSString
    let needle = text as NSString
    let prefixLength = (prefix as NSString?)?.length ?? 0
    let suffixLength = (suffix as NSString?)?.length ?? 0
    var search = NSRange(location: 0, length: haystack.length)
    var matches: [NSRange] = []
    while search.length >= needle.length {
        let found = haystack.range(of: text, options: [], range: search)
        if found.location == NSNotFound { break }
        var contextMatches = true
        if let prefix {
            contextMatches = found.location >= prefixLength &&
                haystack.substring(with: NSRange(
                    location: found.location - prefixLength,
                    length: prefixLength
                )) == prefix
        }
        if contextMatches, let suffix {
            let suffixStart = NSMaxRange(found)
            contextMatches = suffixStart + suffixLength <= haystack.length &&
                haystack.substring(with: NSRange(location: suffixStart, length: suffixLength)) == suffix
        }
        if contextMatches { matches.append(found) }
        let next = found.location + 1
        if next > haystack.length { break }
        search = NSRange(location: next, length: haystack.length - next)
    }

    guard !matches.isEmpty else {
        let context = [
            prefix.map { "prefix '\($0)'" },
            suffix.map { "suffix '\($0)'" },
        ].compactMap { $0 }.joined(separator: " and ")
        throw failure(
            context.isEmpty
                ? "No exact UTF-16 match for '\(text)' in the target element."
                : "No exact UTF-16 match for '\(text)' with \(context) in the target element."
        )
    }
    guard matches.count == 1, let match = matches.first else {
        throw failure(
            "Ambiguous text selection: '\(text)' matched \(matches.count) UTF-16 ranges. Add --prefix and/or --suffix."
        )
    }

    var selectedRange: CFRange
    switch mode {
    case .text:
        selectedRange = CFRange(location: match.location, length: match.length)
    case .cursorBefore:
        selectedRange = CFRange(location: match.location, length: 0)
    case .cursorAfter:
        selectedRange = CFRange(location: NSMaxRange(match), length: 0)
    }
    return selectedRange
}

func selectTextRange(
    element: AXUIElement,
    text: String,
    prefix: String?,
    suffix: String?,
    mode: TextSelectionMode
) throws -> CFRange {
    guard let fullText = axUntrimmedStringValue(element, kAXValueAttribute as String) else {
        throw failure("The target element does not expose a full AXValue string for semantic text selection.")
    }
    var selectedRange = try resolveTextSelectionRange(
        fullText: fullText,
        text: text,
        prefix: prefix,
        suffix: suffix,
        mode: mode
    )
    guard let rangeValue = AXValueCreate(.cfRange, &selectedRange) else {
        throw failure("Failed to encode the UTF-16 selection range.")
    }
    let result = AXUIElementSetAttributeValue(
        element,
        kAXSelectedTextRangeAttribute as CFString,
        rangeValue
    )
    guard result == .success else {
        throw failure("Failed to set AXSelectedTextRange (AX error \(result.rawValue)).")
    }

    if let raw = axAttributeValue(element, kAXSelectedTextRangeAttribute as String),
       CFGetTypeID(raw) == AXValueGetTypeID() {
        let axValue = raw as! AXValue
        var observed = CFRange()
        if AXValueGetType(axValue) == .cfRange,
           AXValueGetValue(axValue, .cfRange, &observed),
           observed.location != selectedRange.location || observed.length != selectedRange.length {
            throw failure(
                "AXSelectedTextRange verification failed: requested \(selectedRange.location):\(selectedRange.length), observed \(observed.location):\(observed.length)."
            )
        }
    }
    if mode == .text,
       let observedText = axUntrimmedStringValue(element, kAXSelectedTextAttribute as String),
       observedText != text {
        throw failure("AX selected-text verification failed after setting the exact UTF-16 range.")
    }
    return selectedRange
}

func envBool(_ key: String) -> Bool {
    guard let raw = ProcessInfo.processInfo.environment[key]?
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased() else {
        return false
    }
    return raw == "1" || raw == "true" || raw == "yes"
}

func alwaysSimulateInput() -> Bool {
    envBool("STELLA_COMPUTER_ALWAYS_SIMULATE_INPUT") ||
        envBool("STELLA_COMPUTER_ALWAYS_SIMULATE_CLICK")
}

func shouldRaiseTarget(_ argOverride: Bool? = nil) -> Bool {
    if let argOverride { return argOverride }
    if envBool("STELLA_COMPUTER_RAISE") {
        return true
    }
    return false
}

var compiledScriptCache: [String: NSAppleScript] = [:]

func compiledScript(for source: String) -> NSAppleScript? {
    if let cached = compiledScriptCache[source] {
        return cached
    }
    guard let script = NSAppleScript(source: source) else { return nil }
    var error: NSDictionary?
    script.compileAndReturnError(&error)
    if let error {
        trace("script:compile-error \(error)")
        return nil
    }
    compiledScriptCache[source] = script
    return script
}

func runAppleScriptSource(_ source: String) -> (Bool, String?) {
    guard let script = compiledScript(for: source) else {
        return (false, "script compilation failed")
    }
    var error: NSDictionary?
    let _ = script.executeAndReturnError(&error)
    if let error {
        let message = (error[NSAppleScript.errorMessage] as? String) ?? "unknown AppleScript error"
        let number = (error[NSAppleScript.errorNumber] as? NSNumber)?.intValue
        let combined = number.map { "\(message) (errno \($0))" } ?? message
        trace("script:run-error \(combined)")
        return (false, combined)
    }
    return (true, nil)
}

func runAppleScriptWithArgs(source: String, arguments: [String]) -> (Bool, String?) {
    guard let script = NSAppleScript(source: source) else {
        return (false, "script compilation failed")
    }
    var compileError: NSDictionary?
    script.compileAndReturnError(&compileError)
    if let compileError {
        let message = (compileError[NSAppleScript.errorMessage] as? String) ?? "compile error"
        return (false, message)
    }

    let argList = NSAppleEventDescriptor.list()
    for (index, arg) in arguments.enumerated() {
        argList.insert(NSAppleEventDescriptor(string: arg), at: index + 1)
    }

    let event = NSAppleEventDescriptor(
        eventClass: AEEventClass(kASAppleScriptSuite),
        eventID: AEEventID(kASSubroutineEvent),
        targetDescriptor: nil,
        returnID: AEReturnID(kAutoGenerateReturnID),
        transactionID: AETransactionID(kAnyTransactionID)
    )
    event.setDescriptor(NSAppleEventDescriptor(string: "run"), forKeyword: AEKeyword(keyASSubroutineName))
    event.setDescriptor(argList, forKeyword: AEKeyword(keyDirectObject))

    var runError: NSDictionary?
    let _ = script.executeAppleEvent(event, error: &runError)
    if let runError {
        let message = (runError[NSAppleScript.errorMessage] as? String) ?? "run error"
        let number = (runError[NSAppleScript.errorNumber] as? NSNumber)?.intValue
        let combined = number.map { "\(message) (errno \($0))" } ?? message
        return (false, combined)
    }
    return (true, nil)
}

func systemEventsModifierNames(for tokens: [String]) -> [String] {
    var modifiers: [String] = []
    for token in tokens.map(normalized) {
        switch token {
        case "cmd", "command", "meta", "super":
            modifiers.append("command down")
        case "ctrl", "control":
            modifiers.append("control down")
        case "alt", "option":
            modifiers.append("option down")
        case "shift":
            modifiers.append("shift down")
        default:
            continue
        }
    }
    return modifiers
}

func systemEventsModifierList(_ tokens: [String]) -> String? {
    let modifiers = systemEventsModifierNames(for: tokens)
    guard !modifiers.isEmpty else {
        return nil
    }
    return "{\(modifiers.joined(separator: ", "))}"
}

func systemEventsPreamble(for target: AppTarget, raise: Bool) -> [String] {
    var lines = [
        "tell application \"System Events\"",
        "set targetProcess to first process whose unix id is \(target.app.processIdentifier)",
        "tell targetProcess",
    ]
    if raise {
        lines.append("set frontmost to true")
    }
    return lines
}

func runSystemEventsOnTarget(
    _ target: AppTarget,
    bodyLines: [String],
    arguments: [String] = [],
    raise: Bool = true
) -> Bool {
    var sourceLines: [String] = []
    let wantsArgs = !arguments.isEmpty
    if wantsArgs {
        sourceLines.append("on run argv")
    }
    sourceLines.append(contentsOf: systemEventsPreamble(for: target, raise: raise))
    sourceLines.append(contentsOf: bodyLines)
    sourceLines.append(contentsOf: ["end tell", "end tell"])
    if wantsArgs {
        sourceLines.append("end run")
    }
    let source = sourceLines.joined(separator: "\n")
    if wantsArgs {
        let (ok, _) = runAppleScriptWithArgs(source: source, arguments: arguments)
        return ok
    }
    let (ok, _) = runAppleScriptSource(source)
    return ok
}

// Each event carries `mouseEventClickState` so the receiver's click-state
// machine sees a coherent sequence, 30 ms apart so its run loop dispatches
// each one.
func simulateLeftClick(at point: CGPoint, clickCount: Int = 1, button: CGMouseButton = .left) -> Bool {
    guard let source = CGEventSource(stateID: .hidSystemState) else {
        return false
    }
    let count = max(1, clickCount)
    let downType: CGEventType
    let upType: CGEventType
    switch button {
    case .right:
        downType = .rightMouseDown
        upType = .rightMouseUp
    case .left:
        downType = .leftMouseDown
        upType = .leftMouseUp
    default:
        downType = .otherMouseDown
        upType = .otherMouseUp
    }
    func post(_ type: CGEventType, clickState: Int, sleepAfter: TimeInterval) -> Bool {
        guard let event = CGEvent(
            mouseEventSource: source,
            mouseType: type,
            mouseCursorPosition: point,
            mouseButton: button
        ) else {
            return false
        }
        event.setIntegerValueField(.mouseEventClickState, value: Int64(clickState))
        event.post(tap: .cghidEventTap)
        if sleepAfter > 0 {
            Thread.sleep(forTimeInterval: sleepAfter)
        }
        return true
    }
    for index in 1...count {
        let afterUp: TimeInterval = index < count ? 0.05 : 0
        guard post(.mouseMoved, clickState: index, sleepAfter: 0.006),
              post(downType, clickState: index, sleepAfter: 0.012),
              post(upType, clickState: index, sleepAfter: afterUp) else {
            return false
        }
    }
    return true
}

enum SkyLightEventPost {
    private typealias PostToPidFn = @convention(c) (pid_t, CGEvent) -> Void
    private typealias SetAuthMessageFn = @convention(c) (CGEvent, AnyObject) -> Void
    private typealias FactoryMsgSendFn = @convention(c) (
        AnyObject,
        Selector,
        UnsafeMutableRawPointer,
        Int32,
        UInt32
    ) -> AnyObject?

    private struct Resolved {
        let postToPid: PostToPidFn
        let setAuthMessage: SetAuthMessageFn
        let msgSendFactory: FactoryMsgSendFn
        let messageClass: AnyClass
        let factorySelector: Selector
    }

    private static let resolved: Resolved? = {
        _ = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)

        func fn<T>(_ name: String, as _: T.Type) -> T? {
            guard let pointer = dlsym(UnsafeMutableRawPointer(bitPattern: -2), name) else {
                return nil
            }
            return unsafeBitCast(pointer, to: T.self)
        }

        guard let postToPid = fn("SLEventPostToPid", as: PostToPidFn.self),
              let setAuthMessage = fn("SLEventSetAuthenticationMessage", as: SetAuthMessageFn.self),
              let msgSendFactory = fn("objc_msgSend", as: FactoryMsgSendFn.self),
              let messageClass = NSClassFromString("SLSEventAuthenticationMessage") else {
            return nil
        }

        return Resolved(
            postToPid: postToPid,
            setAuthMessage: setAuthMessage,
            msgSendFactory: msgSendFactory,
            messageClass: messageClass,
            factorySelector: NSSelectorFromString("messageWithEventRecord:pid:version:")
        )
    }()

    private typealias SetWindowLocationFn = @convention(c) (CGEvent, CGPoint) -> Void
    private typealias SetIntegerValueFieldFn = @convention(c) (CGEvent, UInt32, Int64) -> Void
    private typealias PostEventRecordToFn = @convention(c) (
        UnsafeRawPointer,
        UnsafePointer<UInt8>
    ) -> Int32
    private typealias GetFrontProcessFn = @convention(c) (UnsafeMutableRawPointer) -> Int32
    private typealias GetProcessForPIDFn = @convention(c) (pid_t, UnsafeMutableRawPointer) -> Int32

    private static let setWindowLocationFn: SetWindowLocationFn? = {
        _ = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)
        guard let pointer = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGEventSetWindowLocation") else {
            return nil
        }
        return unsafeBitCast(pointer, to: SetWindowLocationFn.self)
    }()

    private static let setIntegerValueFieldFn: SetIntegerValueFieldFn? = {
        _ = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)
        guard let pointer = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "SLEventSetIntegerValueField") else {
            return nil
        }
        return unsafeBitCast(pointer, to: SetIntegerValueFieldFn.self)
    }()

    private static let postEventRecordToFn: PostEventRecordToFn? = {
        _ = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)
        guard let pointer = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "SLPSPostEventRecordTo") else {
            return nil
        }
        return unsafeBitCast(pointer, to: PostEventRecordToFn.self)
    }()

    private static let getFrontProcessFn: GetFrontProcessFn? = {
        _ = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)
        guard let pointer = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_SLPSGetFrontProcess") else {
            return nil
        }
        return unsafeBitCast(pointer, to: GetFrontProcessFn.self)
    }()

    private static let getProcessForPIDFn: GetProcessForPIDFn? = {
        _ = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)
        guard let pointer = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "GetProcessForPID") else {
            return nil
        }
        return unsafeBitCast(pointer, to: GetProcessForPIDFn.self)
    }()

    @discardableResult
    static func postToPid(_ pid: pid_t, event: CGEvent, attachAuthMessage: Bool = true) -> Bool {
        guard let resolved else { return false }
        if attachAuthMessage,
           let record = extractEventRecord(from: event),
           let message = resolved.msgSendFactory(
            resolved.messageClass as AnyObject,
            resolved.factorySelector,
            record,
            pid,
            0
           ) {
            resolved.setAuthMessage(event, message)
        }
        resolved.postToPid(pid, event)
        return true
    }

    @discardableResult
    static func setWindowLocation(_ event: CGEvent, _ point: CGPoint) -> Bool {
        guard let setWindowLocationFn else { return false }
        setWindowLocationFn(event, point)
        return true
    }

    @discardableResult
    static func setIntegerField(_ event: CGEvent, field: UInt32, value: Int64) -> Bool {
        guard let setIntegerValueFieldFn else { return false }
        setIntegerValueFieldFn(event, field, value)
        return true
    }

    static func getFrontProcess(_ psnBuffer: UnsafeMutableRawPointer) -> Bool {
        guard let getFrontProcessFn else { return false }
        return getFrontProcessFn(psnBuffer) == 0
    }

    private typealias ConnectionForPSNFn = @convention(c) (Int32, UnsafeRawPointer, UnsafeMutablePointer<Int32>) -> Int32
    private typealias ConnectionPidFn = @convention(c) (Int32, UnsafeMutablePointer<pid_t>) -> Int32
    private typealias MainConnectionFn = @convention(c) () -> Int32
    private static let connections: (main: MainConnectionFn, forPSN: ConnectionForPSNFn, pid: ConnectionPidFn)? = {
        _ = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)
        let all = UnsafeMutableRawPointer(bitPattern: -2)
        guard let main = dlsym(all, "SLSMainConnectionID"),
              let forPSN = dlsym(all, "SLSGetConnectionIDForPSN"),
              let pid = dlsym(all, "SLSConnectionGetPID") else { return nil }
        return (unsafeBitCast(main, to: MainConnectionFn.self),
                unsafeBitCast(forPSN, to: ConnectionForPSNFn.self),
                unsafeBitCast(pid, to: ConnectionPidFn.self))
    }()

    static func frontProcessPid() -> pid_t? {
        guard let connections else { return nil }
        var psn: UInt64 = 0
        var connection: Int32 = 0
        var pid: pid_t = 0
        guard getFrontProcess(&psn),
              connections.forPSN(connections.main(), &psn, &connection) == 0,
              connections.pid(connection, &pid) == 0, pid > 0 else { return nil }
        return pid
    }

    static func getProcessPSN(forPid pid: pid_t, into psnBuffer: UnsafeMutableRawPointer) -> Bool {
        guard let getProcessForPIDFn else { return false }
        return getProcessForPIDFn(pid, psnBuffer) == 0
    }

    @discardableResult
    static func postEventRecordTo(psn: UnsafeRawPointer, bytes: UnsafePointer<UInt8>) -> Bool {
        guard let postEventRecordToFn else { return false }
        return postEventRecordToFn(psn, bytes) == 0
    }

    private static func extractEventRecord(from event: CGEvent) -> UnsafeMutableRawPointer? {
        let base = Unmanaged.passUnretained(event).toOpaque()
        for offset in [24, 32, 16] {
            let slot = base.advanced(by: offset).assumingMemoryBound(to: UnsafeMutableRawPointer?.self)
            if let pointer = slot.pointee {
                return pointer
            }
        }
        return nil
    }
}

struct SyntheticAppFocusState: Equatable {
    var applicationBelievesItIsActive = false
    var applicationBelievesItHasFocus = false
    var applicationIsActive = false

    mutating func observedApplicationIsActive(_ active: Bool) {
        applicationIsActive = active
        if active {
            applicationBelievesItIsActive = true
            applicationBelievesItHasFocus = true
        }
    }

    mutating func synthesizedFocus() {
        applicationBelievesItIsActive = true
        applicationBelievesItHasFocus = true
    }

    mutating func synthesizedDeactivation() {
        applicationBelievesItIsActive = false
        applicationBelievesItHasFocus = false
    }
}

final class SyntheticAppFocusEnforcer {
    static let shared = SyntheticAppFocusEnforcer()

    private struct Target: Equatable {
        let pid: pid_t
        var windowID: CGWindowID?
        let sessionID: String
    }

    private var target: Target?
    private(set) var state = SyntheticAppFocusState()
    private var synthesizedActionDepth = 0
    private var frontmostApplicationObserver: NSObjectProtocol?
    private var applicationTerminationObserver: NSObjectProtocol?

    var isMenuDismissalSuppressionEnabled: Bool {
        synthesizedActionDepth > 0
    }

    private init() {
        syntheticFocusEnforcerWasUsed = true
        let center = NSWorkspace.shared.notificationCenter
        frontmostApplicationObserver = center.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.frontmostApplicationChanged()
        }
        applicationTerminationObserver = center.addObserver(
            forName: NSWorkspace.didTerminateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            guard let self,
                  let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey]
                    as? NSRunningApplication,
                  app.processIdentifier == self.target?.pid else {
                return
            }
            self.deactivate()
        }
    }

    deinit {
        let center = NSWorkspace.shared.notificationCenter
        if let frontmostApplicationObserver {
            center.removeObserver(frontmostApplicationObserver)
        }
        if let applicationTerminationObserver {
            center.removeObserver(applicationTerminationObserver)
        }
    }

    func beginSynthesizedAction() {
        synthesizedActionDepth += 1
    }

    func endSynthesizedAction() {
        synthesizedActionDepth = max(0, synthesizedActionDepth - 1)
    }

    func enforce(targetPid: pid_t, targetWindowID: CGWindowID?, sessionID: String) -> Bool {
        let next = Target(pid: targetPid, windowID: targetWindowID, sessionID: sessionID)
        if let current = target,
           current.pid != next.pid || current.sessionID != next.sessionID {
            deactivate()
        }
        let unchanged = target == next
        target = next
        if unchanged && state.applicationBelievesItHasFocus && !state.applicationIsActive { return true }
        return enforceCurrentTarget()
    }

    func deactivate() {
        guard let target else {
            state = SyntheticAppFocusState()
            return
        }
        let actualFrontmostPid = activeAppPid()
        state.observedApplicationIsActive(actualFrontmostPid == target.pid)
        if !state.applicationIsActive,
           state.applicationBelievesItHasFocus {
            _ = postFocusEvent(to: target.pid, focused: false, windowID: nil)
        }
        state.synthesizedDeactivation()
        self.target = nil
        trace("focus-enforcer:deactivated pid=\(target.pid) session=\(target.sessionID)")
    }

    private func frontmostApplicationChanged() {
        guard let target else { return }
        // Don't fight an application switch. Reassert only when a later
        // dispatch has revalidated its target, never from the notification.
        state.synthesizedDeactivation()
        state.observedApplicationIsActive(activeAppPid() == target.pid)
    }

    private func enforceCurrentTarget() -> Bool {
        guard let target,
              processExists(target.pid) else {
            deactivate()
            return false
        }

        let actualFrontmostPid = activeAppPid()
        state.observedApplicationIsActive(actualFrontmostPid == target.pid)
        if state.applicationIsActive {
            trace("focus-enforcer:target-is-frontmost pid=\(target.pid)")
            return true
        }

        // Address just the target. Sending a synthetic blur/restore to the
        // user's foreground app can dismiss an unrelated menu.
        let targetFocused = postFocusEvent(
            to: target.pid,
            focused: true,
            windowID: target.windowID
        )
        guard targetFocused,
              activeAppPid() == actualFrontmostPid else {
            if targetFocused {
                _ = postFocusEvent(to: target.pid, focused: false, windowID: nil)
            }
            state.synthesizedDeactivation()
            trace(
                "focus-enforcer:failed pid=\(target.pid) "
                + "targetFocused=\(targetFocused)"
            )
            return false
        }

        state.synthesizedFocus()
        trace(
            "focus-enforcer:enforced pid=\(target.pid) session=\(target.sessionID) "
            + "frontmostPid=\(actualFrontmostPid ?? 0)"
        )
        return true
    }

    static func focusEventRecord(focused: Bool, windowID: CGWindowID?) -> [UInt8] {
        var bytes = [UInt8](repeating: 0, count: 248)
        bytes[0x04] = 0xf8
        bytes[0x08] = 0x0d
        bytes[0x8a] = focused ? 0x01 : 0x02
        if let windowID {
            let raw = UInt32(windowID)
            bytes[0x3c] = UInt8(raw & 0xff)
            bytes[0x3d] = UInt8((raw >> 8) & 0xff)
            bytes[0x3e] = UInt8((raw >> 16) & 0xff)
            bytes[0x3f] = UInt8((raw >> 24) & 0xff)
        }
        return bytes
    }

    private func postFocusEvent(
        to pid: pid_t,
        focused: Bool,
        windowID: CGWindowID?
    ) -> Bool {
        // A generic activation restores AppKit's previous key window (which
        // can be a popover). Naming a window here can consume the first down
        // solely to make it key. Only the actual input carries a window ID.
        if let event = NSEvent.otherEvent(
            with: .appKitDefined, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: 0, context: nil, subtype: focused ? 1 : 2, data1: 0, data2: 0
        )?.cgEvent {
            event.postToPid(pid)
            return true
        }
        var psn = [UInt8](repeating: 0, count: 8)
        guard psn.withUnsafeMutableBytes({
            SkyLightEventPost.getProcessPSN(forPid: pid, into: $0.baseAddress!)
        }) else {
            return false
        }
        let record = Self.focusEventRecord(focused: focused, windowID: windowID)
        return psn.withUnsafeBytes { psnBytes in
            record.withUnsafeBufferPointer { recordBytes in
                SkyLightEventPost.postEventRecordTo(
                    psn: psnBytes.baseAddress!,
                    bytes: recordBytes.baseAddress!
                )
            }
        }
    }
}

private var syntheticFocusEnforcerWasUsed = false
private let installSyntheticFocusExitHandler: Void = {
    atexit {
        if syntheticFocusEnforcerWasUsed {
            SyntheticAppFocusEnforcer.shared.deactivate()
        }
    }
}()

func cocoaLocation(fromScreenPoint point: CGPoint) -> CGPoint {
    let screenHeight = NSScreen.screens.first?.frame.height ?? 0
    guard screenHeight > 0 else { return point }
    return CGPoint(x: point.x, y: screenHeight - point.y)
}

// A point is actionable only if a surface from the *same observation* still
// owns it. Preserve the WindowServer order; levels and area aren't z-order.
func windowForInput(_ snapshot: SnapshotDocument, at point: CGPoint) -> WindowEntry? {
    guard let expected = snapshot.surfaces?.first(where: { rectToCGRect($0.frame).contains(point) }),
          let current = enumerateOnScreenWindows(includeTransient: true).first(where: {
              $0.pid == snapshot.pid && $0.frame.contains(point)
          }), WindowSurface(current) == expected else { return nil }
    return current
}
func windowLocalPoint(_ point: CGPoint, in window: WindowEntry?) -> CGPoint? {
    guard let window else { return nil }
    return CGPoint(
        x: point.x - window.frame.minX,
        y: point.y - window.frame.minY
    )
}

func buildMouseCGEvent(
    type: NSEvent.EventType,
    point: CGPoint,
    clickCount: Int,
    button: CGMouseButton,
    windowID: CGWindowID?,
    eventNumber: Int = 0
) -> CGEvent? {
    let eventButton: Int
    switch button {
    case .right:
        eventButton = 1
    case .center:
        eventButton = 2
    default:
        eventButton = 0
    }
    guard let event = NSEvent.mouseEvent(
        with: type,
        location: cocoaLocation(fromScreenPoint: point),
        modifierFlags: [],
        timestamp: ProcessInfo.processInfo.systemUptime,
        windowNumber: Int(windowID ?? 0),
        context: nil,
        eventNumber: eventNumber,
        clickCount: clickCount,
        pressure: 1.0
    )?.cgEvent else {
        return nil
    }
    event.location = point
    event.setIntegerValueField(.mouseEventButtonNumber, value: Int64(eventButton))
    event.setIntegerValueField(.mouseEventClickState, value: Int64(clickCount))
    event.setIntegerValueField(.mouseEventSubtype, value: 3)
    if let windowID {
        event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(windowID))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(windowID))
    }
    return event
}

@discardableResult
func postPidMouseEvent(_ event: CGEvent, pid: pid_t, windowLocalPoint: CGPoint?) -> Bool {
    guard processExists(pid) else {
        return false
    }
    if let windowLocalPoint {
        _ = SkyLightEventPost.setWindowLocation(event, windowLocalPoint)
    }
    _ = SkyLightEventPost.setIntegerField(event, field: 40, value: Int64(pid))
    event.timestamp = CGEventTimestamp(clock_gettime_nsec_np(CLOCK_UPTIME_RAW))
    event.postToPid(pid)
    return true
}

// Keep a down/up pair on the same event number and route. A second post
// through another transport is a second physical action in some apps.
private var nextMouseNumber = 0
private func simulateClickToWindow(at point: CGPoint, window: WindowEntry, clickCount: Int, button: CGMouseButton) -> Bool {
    let down: NSEvent.EventType = button == .right ? .rightMouseDown : button == .left ? .leftMouseDown : .otherMouseDown
    let up: NSEvent.EventType = button == .right ? .rightMouseUp : button == .left ? .leftMouseUp : .otherMouseUp
    let local = windowLocalPoint(point, in: window)
    guard let move = buildMouseCGEvent(type: .mouseMoved, point: point, clickCount: 0, button: button, windowID: window.windowID),
          postPidMouseEvent(move, pid: window.pid, windowLocalPoint: local) else { return false }
    for index in 1...max(1, clickCount) {
        nextMouseNumber = nextMouseNumber % Int(Int16.max) + 1
        guard let press = buildMouseCGEvent(type: down, point: point, clickCount: index, button: button,
                                            windowID: window.windowID, eventNumber: nextMouseNumber),
              let release = buildMouseCGEvent(type: up, point: point, clickCount: index, button: button,
                                              windowID: window.windowID, eventNumber: nextMouseNumber),
              postPidMouseEvent(press, pid: window.pid, windowLocalPoint: local) else { return false }
        Thread.sleep(forTimeInterval: 0.001)
        guard postPidMouseEvent(release, pid: window.pid, windowLocalPoint: local) else { return false }
        if index < clickCount { Thread.sleep(forTimeInterval: 0.05) }
    }
    return true
}
// Background apps (web views, non-frontmost apps) drop bulk keystroke events
// but receive one keyboardSetUnicodeString event per character.
func simulateUnicodeTextToPid(_ text: String, pid: pid_t) -> Bool {
    for character in text.utf16 {
        var mutableCharacter = character
        guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) else {
            return false
        }
        down.keyboardSetUnicodeString(stringLength: 1, unicodeString: &mutableCharacter)
        up.keyboardSetUnicodeString(stringLength: 1, unicodeString: &mutableCharacter)
        if !SkyLightEventPost.postToPid(pid, event: down) {
            down.postToPid(pid)
        }
        if !SkyLightEventPost.postToPid(pid, event: up) {
            up.postToPid(pid)
        }
        Thread.sleep(forTimeInterval: 0.005)
    }
    return true
}

func simulateKeyChordToPid(_ keySpec: String, pid: pid_t) -> Bool {
    let parts = keySpec.split(separator: "+").map(String.init)
    guard let keyToken = parts.last else {
        return false
    }
    let modifiers = Array(parts.dropLast())

    struct Modifier {
        let code: CGKeyCode
        let flag: CGEventFlags
    }
    let modifierTable: [String: Modifier] = [
        "cmd": Modifier(code: 0x37, flag: .maskCommand),
        "command": Modifier(code: 0x37, flag: .maskCommand),
        "meta": Modifier(code: 0x37, flag: .maskCommand),
        "ctrl": Modifier(code: 0x3B, flag: .maskControl),
        "control": Modifier(code: 0x3B, flag: .maskControl),
        "alt": Modifier(code: 0x3A, flag: .maskAlternate),
        "option": Modifier(code: 0x3A, flag: .maskAlternate),
        "shift": Modifier(code: 0x38, flag: .maskShift),
    ]

    let parsedModifiers: [Modifier] = modifiers.compactMap { modifierTable[normalized($0)] }
    guard parsedModifiers.count == modifiers.count else {
        return false
    }

    guard let mainKeyCode = keyCode(for: keyToken) else {
        if parts.count == 1 {
            return simulateUnicodeTextToPid(keySpec, pid: pid)
        }
        return false
    }

    var activeFlags: CGEventFlags = []
    for modifier in parsedModifiers {
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: modifier.code, keyDown: true) else {
            return false
        }
        activeFlags.insert(modifier.flag)
        event.flags = activeFlags
        if !SkyLightEventPost.postToPid(pid, event: event) {
            event.postToPid(pid)
        }
    }

    guard let keyDown = CGEvent(keyboardEventSource: nil, virtualKey: mainKeyCode, keyDown: true),
          let keyUp = CGEvent(keyboardEventSource: nil, virtualKey: mainKeyCode, keyDown: false) else {
        return false
    }
    keyDown.flags = activeFlags
    keyUp.flags = activeFlags
    if !SkyLightEventPost.postToPid(pid, event: keyDown) {
        keyDown.postToPid(pid)
    }
    if !SkyLightEventPost.postToPid(pid, event: keyUp) {
        keyUp.postToPid(pid)
    }

    for modifier in parsedModifiers.reversed() {
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: modifier.code, keyDown: false) else {
            return false
        }
        event.flags = activeFlags
        if !SkyLightEventPost.postToPid(pid, event: event) {
            event.postToPid(pid)
        }
        activeFlags.remove(modifier.flag)
    }

    Thread.sleep(forTimeInterval: 0.015)
    return true
}

// Keep AppKit's ten steps for a straight drag. Dense paths already supply
// movement samples; only subdivide longer segments, always landing on corners.
func dragSamples(_ points: [CGPoint]) -> [CGPoint] {
    // Bound total movement sleeps even for 400 widely separated points.
    let segmentLimit = min(10, 800 / (points.count - 1))
    var samples = [points[0]]
    for (from, to) in zip(points, points.dropFirst()) {
        let dx = to.x - from.x, dy = to.y - from.y
        let steps = points.count == 2 ? 10 : Int(min(CGFloat(segmentLimit), max(1, ceil(hypot(dx, dy) / 24))))
        for step in 1..<steps {
            let t = CGFloat(step) / CGFloat(steps)
            samples.append(CGPoint(x: from.x + dx * t, y: from.y + dy * t))
        }
        samples.append(to)
    }
    return samples
}

func simulateDrag(_ samples: [CGPoint], window: WindowEntry?, pid: pid_t) -> Bool {
    guard let source = CGEventSource(stateID: window == nil ? .hidSystemState : .combinedSessionState) else {
        return false
    }
    func post(_ type: CGEventType, at point: CGPoint) -> Bool {
        guard let event = CGEvent(mouseEventSource: source, mouseType: type,
                                  mouseCursorPosition: point, mouseButton: .left) else { return false }
        event.setIntegerValueField(.mouseEventClickState, value: 1)
        if let window {
            event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(window.windowID))
            event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(window.windowID))
            guard postPidMouseEvent(event, pid: pid, windowLocalPoint: windowLocalPoint(point, in: window)) else { return false }
        } else {
            if type != .leftMouseUp && activeAppPid() != pid { return false }
            event.post(tap: .cghidEventTap)
        }
        if type != .leftMouseUp { Thread.sleep(forTimeInterval: 0.012) }
        return true
    }
    var last = samples[0]
    guard post(.mouseMoved, at: last), post(.leftMouseDown, at: last) else { return false }
    for point in samples.dropFirst() {
        guard post(.leftMouseDragged, at: point) else {
            _ = post(.leftMouseUp, at: last)
            return false
        }
        last = point
    }
    return post(.leftMouseUp, at: last)
}

func simulateScrollToWindow(at point: CGPoint, direction: String, pages: Double, window: WindowEntry) -> Bool {
    let raw = max(1.0, (12.0 * pages).rounded(.toNearestOrAwayFromZero))
    let delta = Int32(min(Double(Int32.max), raw))
    let wheel1: Int32
    let wheel2: Int32
    switch normalized(direction) {
    case "up":
        wheel1 = delta
        wheel2 = 0
    case "down":
        wheel1 = -delta
        wheel2 = 0
    case "left":
        wheel1 = 0
        wheel2 = delta
    case "right":
        wheel1 = 0
        wheel2 = -delta
    default:
        return false
    }
    guard let event = CGEvent(
        scrollWheelEvent2Source: nil,
        units: .line,
        wheelCount: 2,
        wheel1: wheel1,
        wheel2: wheel2,
        wheel3: 0
    ) else {
        return false
    }
    event.location = point
    event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(window.windowID))
    event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(window.windowID))
    SkyLightEventPost.setIntegerField(event, field: 51, value: Int64(window.windowID))
    return postPidMouseEvent(event, pid: window.pid, windowLocalPoint: windowLocalPoint(point, in: window))
}

func postDrag(
    points: [CGPoint],
    target: AppTarget,
    snapshot: SnapshotDocument,
    raise: Bool = false
) -> InputDispatchResult? {
    let foreground = raise && target.app.isListed
    let windows = enumerateOnScreenWindows(includeTransient: true).filter { foreground || $0.pid == snapshot.pid }
    let samples = dragSamples(points)
    // Validate the entire stroke against one current window stack before mouse-down.
    guard let start = windows.first(where: { $0.frame.contains(points[0]) }),
          samples.allSatisfy({ point in
              guard let expected = snapshot.surfaces?.first(where: { rectToCGRect($0.frame).contains(point) }),
                    let current = windows.first(where: { $0.frame.contains(point) }) else { return false }
              return current.pid == snapshot.pid && WindowSurface(current) == expected
          }), simulateDrag(samples, window: foreground ? nil : start, pid: snapshot.pid) else { return nil }
    if !foreground {
        trace("input:drag path=cgevent-postToPid pid=\(snapshot.pid)")
        return InputDispatchResult(usedAction: "cgevent-postToPid", dispatch: .perPid)
    }
    trace("input:drag path=cgevent")
    return InputDispatchResult(usedAction: "global-drag", dispatch: .globalHid)
}

// The host of an NSDraggingSession must be an NSView in this process.

final class DragSourceView: NSView, NSDraggingSource {
    var operationMask: NSDragOperation = .every
    var endResult: NSDragOperation = []
    var didEndCallback: (() -> Void)?

    func draggingSession(
        _ session: NSDraggingSession,
        sourceOperationMaskFor context: NSDraggingContext
    ) -> NSDragOperation {
        return operationMask
    }

    func draggingSession(
        _ session: NSDraggingSession,
        endedAt screenPoint: NSPoint,
        operation: NSDragOperation
    ) {
        endResult = operation
        didEndCallback?()
    }
}

func parseDragOperation(_ token: String?) -> NSDragOperation {
    switch normalized(token) {
    case "copy": return .copy
    case "link": return .link
    case "move": return .move
    case "every", "any", "": return .every
    default: return .every
    }
}

// macOS screens use a bottom-left origin in `NSScreen.frame`, but
// CoreGraphics / AX coordinates are top-left.
func axPointToAppKitPoint(_ point: CGPoint) -> NSPoint {
    let mainHeight = NSScreen.screens.first?.frame.height ?? 1080
    return NSPoint(x: point.x, y: mainHeight - point.y)
}

func performNSDragSession(
    items: [NSDraggingItem],
    fromScreen: CGPoint,
    toScreen: CGPoint,
    operation: NSDragOperation
) -> (Bool, String?) {
    guard tryBootstrapAppKit() else {
        return (false, "drag-element requires a graphical (window-server) session")
    }

    let appKitFrom = axPointToAppKitPoint(fromScreen)
    let windowSize: CGFloat = 32
    let windowRect = NSRect(
        x: appKitFrom.x - windowSize / 2,
        y: appKitFrom.y - windowSize / 2,
        width: windowSize,
        height: windowSize
    )

    let overlay = NSPanel(
        contentRect: windowRect,
        styleMask: [.borderless, .nonactivatingPanel],
        backing: .buffered,
        defer: false
    )
    overlay.isOpaque = false
    overlay.backgroundColor = .clear
    overlay.hasShadow = false
    overlay.level = .popUpMenu
    overlay.ignoresMouseEvents = false
    overlay.alphaValue = 0.01 // visible to event system, invisible to user

    let dragView = DragSourceView(frame: NSRect(x: 0, y: 0, width: windowSize, height: windowSize))
    dragView.operationMask = operation
    overlay.contentView = dragView
    overlay.orderFrontRegardless()

    guard let downEvent = NSEvent.mouseEvent(
        with: .leftMouseDown,
        location: NSPoint(x: windowSize / 2, y: windowSize / 2),
        modifierFlags: [],
        timestamp: ProcessInfo.processInfo.systemUptime,
        windowNumber: overlay.windowNumber,
        context: nil,
        eventNumber: 0,
        clickCount: 1,
        pressure: 1.0
    ) else {
        overlay.orderOut(nil)
        return (false, "failed to synthesize mouseDown for drag session")
    }

    let endSemaphore = DispatchSemaphore(value: 0)
    dragView.didEndCallback = { endSemaphore.signal() }

    _ = dragView.beginDraggingSession(
        with: items,
        event: downEvent,
        source: dragView
    )

    // Drive the cursor from source to destination on a background queue so
    // our run loop (below) is free to deliver dragging-session callbacks.
    let cursorWorker = DispatchQueue.global(qos: .userInitiated)
    cursorWorker.async {
        guard let cgSource = CGEventSource(stateID: .hidSystemState) else { return }
        let totalDistance = hypot(toScreen.x - fromScreen.x, toScreen.y - fromScreen.y)
        let stepCount = max(8, Int(totalDistance / 18.0))
        usleep(40_000)
        for step in 1...stepCount {
            let progress = CGFloat(step) / CGFloat(stepCount)
            let pt = CGPoint(
                x: fromScreen.x + (toScreen.x - fromScreen.x) * progress,
                y: fromScreen.y + (toScreen.y - fromScreen.y) * progress
            )
            if let evt = CGEvent(
                mouseEventSource: cgSource,
                mouseType: .leftMouseDragged,
                mouseCursorPosition: pt,
                mouseButton: .left
            ) {
                evt.post(tap: .cghidEventTap)
            }
            usleep(7_000)
        }
        usleep(40_000)
        if let upEvt = CGEvent(
            mouseEventSource: cgSource,
            mouseType: .leftMouseUp,
            mouseCursorPosition: toScreen,
            mouseButton: .left
        ) {
            upEvt.post(tap: .cghidEventTap)
        }
    }

    let deadline = Date().addingTimeInterval(8)
    var done = false
    while !done && Date() < deadline {
        if endSemaphore.wait(timeout: .now() + .milliseconds(40)) == .success {
            done = true
            break
        }
        RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.04))
    }

    overlay.orderOut(nil)
    if !done {
        return (false, "drag session did not complete within timeout")
    }
    if dragView.endResult == [] {
        return (false, "drop was rejected by destination")
    }
    return (true, nil)
}

func pasteboardItemsForCandidate(
    _ candidate: CandidateNode,
    explicitType: String?
) -> ([NSDraggingItem], String)? {
    let kind = normalized(explicitType)

    if kind == "url" || kind == "file" || kind == "" {
        if let urlString = candidate.url, let url = URL(string: urlString) {
            let item = NSDraggingItem(pasteboardWriter: url as NSURL)
            if let frame = candidate.frame {
                item.draggingFrame = NSRect(
                    x: 0,
                    y: 0,
                    width: max(8, frame.width),
                    height: max(8, frame.height)
                )
            }
            let chosen = url.isFileURL ? "file-url" : "url"
            return ([item], chosen)
        }
        // Some Finder items expose path via title/value rather than AXURL.
        if (kind == "file" || kind == ""),
           let value = candidate.value ?? candidate.title,
           value.hasPrefix("/") || value.hasPrefix("file://") {
            let url = value.hasPrefix("file://")
                ? URL(string: value)
                : URL(fileURLWithPath: value)
            if let url {
                let item = NSDraggingItem(pasteboardWriter: url as NSURL)
                return ([item], "file-url")
            }
        }
    }

    if kind == "text" || kind == "" {
        if let value = candidate.value, !value.isEmpty {
            let item = NSDraggingItem(pasteboardWriter: value as NSString)
            return ([item], "text")
        }
        if kind == "text", let title = candidate.title, !title.isEmpty {
            let item = NSDraggingItem(pasteboardWriter: title as NSString)
            return ([item], "text")
        }
    }

    return nil
}

func simulateUnicodeText(_ text: String) -> Bool {
    guard let source = CGEventSource(stateID: .hidSystemState) else {
        return false
    }
    let characters = Array(text.utf16)
    guard let keyDown = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
          let keyUp = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) else {
        return false
    }
    keyDown.keyboardSetUnicodeString(stringLength: characters.count, unicodeString: characters)
    keyUp.keyboardSetUnicodeString(stringLength: characters.count, unicodeString: characters)
    keyDown.post(tap: .cghidEventTap)
    keyUp.post(tap: .cghidEventTap)
    return true
}

func pressModalDialogButton(for keySpec: String, target: AppTarget, snapshot: SnapshotDocument) -> InputDispatchResult? {
    let attribute: String
    switch normalized(keySpec) {
    case "return", "enter", "kp_enter":
        attribute = "AXDefaultButton"
    case "escape", "esc":
        attribute = "AXCancelButton"
    default:
        return nil
    }
    for window in modalWindowElements(for: target.axApp) {
        guard let id = axWindowNumber(window), snapshot.surfaces?.first?.windowId == id,
              let button = axElementValue(window, attribute) else { continue }
        if AXUIElementPerformAction(button, kAXPressAction as CFString) == .success {
            trace("input:key path=modal-\(attribute) key=\(keySpec)")
            return InputDispatchResult(usedAction: "AXPress:\(attribute)", dispatch: .accessibility)
        }
    }
    return nil
}

func keyChordProblem(_ keySpec: String) -> String? {
    let parts = keySpec.split(separator: "+", omittingEmptySubsequences: false).map(String.init)
    let modifierNames: Set<String> = ["cmd", "command", "meta", "ctrl", "control", "alt", "option", "shift"]
    let usage = "Write keys as Return, Escape, Tab, Space, Delete, Up/Down/Left/Right, Home, End, PageUp, PageDown, F1-F20, "
        + "a letter, digit or punctuation character, with modifiers cmd, ctrl, alt or shift joined by '+' (for example cmd+shift+t)."
    guard let keyToken = parts.last, !keyToken.isEmpty else {
        return "Key '\(keySpec)' is empty or malformed. \(usage)"
    }
    if let unknown = parts.dropLast().first(where: { !modifierNames.contains(normalized($0)) }) {
        return "Unknown modifier '\(unknown)' in '\(keySpec)'. \(usage)"
    }
    if keyCode(for: keyToken) == nil && !(parts.count == 1 && keyToken.count == 1) {
        return "Unknown key '\(keyToken)' in '\(keySpec)'. \(usage)"
    }
    return nil
}

func keyCode(for token: String) -> CGKeyCode? {
    let key = normalized(token)
    return namedKeyCodes[key] ?? letterKeyCodes[key] ?? digitKeyCodes[key]
}

// Some apps (Notes, Mail) drop characters when fed >256 chars in one
// System Events `keystroke` call.
let unicodeChunkSize = 200

func chunkText(_ text: String, size: Int) -> [String] {
    var chunks: [String] = []
    var index = text.startIndex
    while index < text.endIndex {
        let end = text.index(index, offsetBy: size, limitedBy: text.endIndex) ?? text.endIndex
        chunks.append(String(text[index..<end]))
        index = end
    }
    return chunks
}

func postUnicodeText(
    _ text: String,
    target: AppTarget,
    raise: Bool = true
) -> InputDispatchResult? {
    // System Events `keystroke` only delivers reliably when the target process
    // is frontmost, and an app macOS has lost track of never is.
    func sendToTarget() -> InputDispatchResult? {
        if simulateUnicodeTextToPid(text, pid: target.app.processIdentifier) {
            trace("input:type path=cgevent-postToPid pid=\(target.app.processIdentifier) length=\(text.count)")
            return InputDispatchResult(usedAction: "unicode-postToPid", dispatch: .perPid)
        }
        trace("input:type path=postToPid-failed length=\(text.count)")
        return nil
    }
    // Global input lands in whichever app has the keyboard.
    func sendGlobally() -> InputDispatchResult? {
        guard activeAppPid() == target.app.processIdentifier else { return sendToTarget() }
        guard simulateUnicodeText(text) else { return nil }
        return InputDispatchResult(usedAction: "unicode-global", dispatch: .globalHid)
    }
    if !raise || !target.app.isListed { return sendToTarget() }

    if !alwaysSimulateInput() {
        let chunks = chunkText(text, size: unicodeChunkSize)
        for chunk in chunks {
            let ok = runSystemEventsOnTarget(
                target,
                bodyLines: ["keystroke (item 1 of argv)"],
                arguments: [chunk],
                raise: raise
            )
            if !ok {
                trace("input:type path=cgevent (sysevents-failed) length=\(text.count)")
                return sendGlobally()
            }
        }
        trace("input:type path=system-events length=\(text.count) chunks=\(chunks.count)")
        return InputDispatchResult(usedAction: "system-events-keystroke", dispatch: .systemEvents)
    }
    trace("input:type path=cgevent length=\(text.count)")
    return sendGlobally()
}

func modifierFlags(for tokens: [String]) -> CGEventFlags {
    var flags: CGEventFlags = []
    for token in tokens.map(normalized) {
        switch token {
        case "cmd", "command", "meta":
            flags.insert(.maskCommand)
        case "ctrl", "control":
            flags.insert(.maskControl)
        case "alt", "option":
            flags.insert(.maskAlternate)
        case "shift":
            flags.insert(.maskShift)
        default:
            continue
        }
    }
    return flags
}

func simulateKeyChord(_ keySpec: String) -> Bool {
    let rawParts = keySpec.split(separator: "+").map(String.init)
    guard let keyToken = rawParts.last,
          let keyCode = keyCode(for: keyToken),
          let source = CGEventSource(stateID: .hidSystemState),
          let keyDown = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true),
          let keyUp = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false) else {
        if rawParts.count == 1 {
            return simulateUnicodeText(keySpec)
        }
        return false
    }

    let flags = modifierFlags(for: Array(rawParts.dropLast()))
    keyDown.flags = flags
    keyUp.flags = flags
    keyDown.post(tap: .cghidEventTap)
    keyUp.post(tap: .cghidEventTap)
    return true
}

func postKeyChord(
    _ keySpec: String,
    target: AppTarget,
    raise: Bool = true
) -> InputDispatchResult? {
    let rawParts = keySpec.split(separator: "+").map(String.init)
    guard let keyToken = rawParts.last else {
        return nil
    }

    func sendToTarget() -> InputDispatchResult? {
        if simulateKeyChordToPid(keySpec, pid: target.app.processIdentifier) {
            trace("input:key path=cgevent-postToPid pid=\(target.app.processIdentifier) key=\(keySpec)")
            return InputDispatchResult(usedAction: "key-postToPid:\(keySpec)", dispatch: .perPid)
        }
        trace("input:key path=postToPid-failed key=\(keySpec)")
        return nil
    }
    if !raise || !target.app.isListed { return sendToTarget() }

    let modifiers = Array(rawParts.dropLast())
    // System Events `key code` only fires reliably when the process is frontmost.
    if !alwaysSimulateInput(), let keyCode = keyCode(for: keyToken) {
        var command = "key code \(keyCode)"
        if let modifierList = systemEventsModifierList(modifiers) {
            command += " using \(modifierList)"
        }
        if runSystemEventsOnTarget(target, bodyLines: [command], raise: raise) {
            trace("input:key path=system-events key=\(keySpec)")
            return InputDispatchResult(usedAction: "system-events-key:\(keySpec)", dispatch: .systemEvents)
        }
    } else if !alwaysSimulateInput(), rawParts.count == 1 {
        if let result = postUnicodeText(keySpec, target: target, raise: raise) {
            return result
        }
    }

    guard activeAppPid() == target.app.processIdentifier else { return sendToTarget() }
    trace("input:key path=cgevent key=\(keySpec)")
    guard simulateKeyChord(keySpec) else { return nil }
    return InputDispatchResult(usedAction: "global-key:\(keySpec)", dispatch: .globalHid)
}

func snapshotWithMetadata(
    _ source: SnapshotDocument,
    warnings: [String],
    screenshotPath: String?,
    screenshot: Screenshot?,
    revision: UInt64,
    materializedRevision: UInt64,
    cacheHit: Bool,
    cacheKey: String,
    pendingActionCount: Int,
    screenshotPolicy: ScreenshotPolicy,
    settle: AutomationSettle?
) -> SnapshotDocument {
    SnapshotDocument(
        ok: source.ok,
        appName: source.appName,
        bundleId: source.bundleId,
        pid: source.pid,
        windowTitle: source.windowTitle,
        windowFrame: source.windowFrame,
        windowId: source.windowId,
        nodeCount: source.nodeCount,
        refCount: source.refCount,
        refs: source.refs,
        indices: source.indices,
        nodes: source.nodes,
        warnings: warnings,
        screenshotPath: screenshotPath,
        screenshot: screenshot,
        appInstructions: source.appInstructions,
        selectedText: source.selectedText,
        focusedSummary: source.focusedSummary,
        capturedAt: isoTimestamp(),
        maxDepth: source.maxDepth,
        maxNodes: source.maxNodes,
        allWindows: source.allWindows,
        revision: revision,
        materializedRevision: materializedRevision,
        cacheHit: cacheHit,
        cacheKey: cacheKey,
        pendingActionCount: pendingActionCount,
        screenshotPolicy: screenshotPolicy.rawValue,
        settle: settle,
        surfaces: source.surfaces,
        requestedWindowId: source.requestedWindowId,
        expandSurfaces: source.expandSurfaces
    )
}

func screenshotWithReliability(
    _ source: Screenshot,
    revision: UInt64,
    reliable: Bool
) -> Screenshot {
    var result = Screenshot(
        mimeType: source.mimeType,
        data: source.data,
        path: source.path,
        widthPx: source.widthPx,
        heightPx: source.heightPx,
        byteCount: source.byteCount,
        captureMethod: source.captureMethod,
        exactWindowMatch: source.exactWindowMatch,
        occludedRectFallback: source.occludedRectFallback,
        treeRevision: revision,
        reliableFinalFrame: reliable
    )
    result.frame = source.frame
    return result
}

func shouldCaptureAutoScreenshot(
    initial: Bool,
    nodeCount: Int,
    refCount: Int,
    warnings: [String],
    entry: AutomationStateEntry?,
    settle: AutomationSettle?,
    explicitVision: Bool
) -> Bool {
    if initial || explicitVision || entry?.visualContextNeeded == true || entry?.windowChanged == true {
        return true
    }
    if nodeCount < 25 || refCount == 0 || settle?.timedOut == true { return true }
    let warningText = warnings.joined(separator: " ").lowercased()
    if warningText.contains("no accessible label") || warningText.contains("truncated") || warningText.contains("oop") ||
        warningText.contains("helper process") || warningText.contains("uncertain") ||
        warningText.contains("heuristic") {
        return true
    }
    let scopes = settle?.dirtyScopes ?? []
    return scopes.contains { scope in
        scope.contains("Window") || scope.contains("Title") || scope.contains("Moved") || scope.contains("Resized")
    }
}

func captureReliableSnapshot(
    path: String,
    target: AppTarget,
    surfaces: [WindowSurface],
    expand: Bool,
    inline: Bool,
    treeRevision: UInt64
) -> (Screenshot?, String?) {
    let observer = AutomationObserverManager.shared
    let before = observer.currentRevision(pid: target.app.processIdentifier)
    var (captured, warning) = captureScreenshot(
        to: path,
        pid: target.app.processIdentifier,
        surfaces: surfaces,
        expand: expand,
        includeBase64: inline
    )
    var after = observer.currentRevision(pid: target.app.processIdentifier)
    if captured != nil, after != before {
        _ = observer.waitForQuiet(
            pid: target.app.processIdentifier,
            baselineRevision: before
        )
        (captured, warning) = captureScreenshot(
            to: path,
            pid: target.app.processIdentifier,
            surfaces: surfaces,
            expand: expand,
            includeBase64: inline
        )
        after = observer.currentRevision(pid: target.app.processIdentifier)
    }
    if let captured {
        return (screenshotWithReliability(captured, revision: treeRevision, reliable: after == treeRevision), warning)
    }
    return (nil, warning)
}

func snapshotCommand(_ options: SnapshotOptions) throws -> SnapshotDocument {
    let target = try resolveTarget(
        pid: options.pid,
        appName: options.appName,
        bundleId: options.bundleId
    )
    configureMessagingTimeout(for: target)
    let recoveryWarnings = try recoverHiddenTargetWindowIfNeeded(
        target,
        allowRaise: options.raise
    )
    let observer = AutomationObserverManager.shared
    let cache = AutomationStateCache.shared
    let existing = cache.entry(
        statePath: options.statePath,
        pid: target.app.processIdentifier,
        bundleId: target.app.bundleIdentifier
    )
    let pendingActionCount = existing?.pendingActionCount ?? 0
    var settle: AutomationSettle? = nil
    var currentRevision = observer.currentRevision(pid: target.app.processIdentifier)
    if let existing, currentRevision != existing.materializedRevision || pendingActionCount > 0 {
        settle = observer.waitForQuiet(
            pid: target.app.processIdentifier,
            baselineRevision: existing.materializedRevision
        )
        currentRevision = observer.currentRevision(pid: target.app.processIdentifier)
    }

    func readWindows() throws -> ObservedWindows {
        try observedWindows(target, requested: options.windowId, allWindows: options.allWindows)
    }
    var observed = try readWindows()
    if pendingActionCount > 0, let previous = existing?.document.surfaces,
       observed.surfaces.count > 1 || previous.count > 1 {
        // AppKit's popover spring overshoots, then pauses a pixel or two
        // short of the final size after its last AX notification. Two equal
        // presentation frames alone can still describe a moving window.
        func isSettled(_ windows: ObservedWindows) -> Bool {
            for root in windows.roots where axStringValue(root, "AXRole") == "AXPopover" {
                guard let id = axWindowNumber(root), let bounds = axFrame(root),
                      let surface = windows.surfaces.first(where: { $0.windowId == id }) else { continue }
                if !rectsApproximatelyEqual(rectToCGRect(bounds), rectToCGRect(surface.frame), tolerance: 0.5) {
                    return false
                }
            }
            return true
        }
        let deadline = Date(timeIntervalSinceNow: 0.55)
        while Date() < deadline {
            let before = observed.surfaces
            runAnimationLoop(for: 0.045)
            observed = try readWindows()
            if observed.surfaces == before && isSettled(observed) { break }
        }
        currentRevision = observer.currentRevision(pid: target.app.processIdentifier)
    }
    let compatibleCache = existing.flatMap { entry -> AutomationStateEntry? in
        guard entry.materializedRevision == currentRevision,
              entry.document.surfaces == observed.surfaces,
              entry.document.requestedWindowId == options.windowId,
              entry.document.expandSurfaces == options.expandSurfaces,
              entry.document.windowTitle == observed.title,
              Date().timeIntervalSince(entry.materializedAt) <= 2.0,
              entry.document.maxDepth == options.maxDepth,
              entry.document.maxNodes == options.maxNodes,
              (entry.document.allWindows ?? false) == options.allWindows else { return nil }
        return entry
    }
    if let compatibleCache {
        let capture = options.screenshotPolicy == .always ||
            (options.screenshotPolicy == .auto && shouldCaptureAutoScreenshot(
                initial: false,
                nodeCount: compatibleCache.document.nodeCount,
                refCount: compatibleCache.document.refCount,
                warnings: compatibleCache.document.warnings,
                entry: compatibleCache,
                settle: settle,
                explicitVision: options.explicitVision
            ))
        var warnings = recoveryWarnings + compatibleCache.document.warnings
        var screenshot: Screenshot? = nil
        let screenshotPath = capture ? options.screenshotPath : nil
        if capture, let screenshotPath {
            let result = captureReliableSnapshot(
                path: screenshotPath,
                target: target,
                surfaces: observed.surfaces,
                expand: options.expandSurfaces,
                inline: options.inlineScreenshot,
                treeRevision: currentRevision
            )
            screenshot = result.0
            if let warning = result.1 { warnings.append(warning) }
        }
        let document = snapshotWithMetadata(
            compatibleCache.document,
            warnings: warnings,
            screenshotPath: screenshot?.path,
            screenshot: screenshot,
            revision: currentRevision,
            materializedRevision: compatibleCache.materializedRevision,
            cacheHit: true,
            cacheKey: compatibleCache.key,
            pendingActionCount: pendingActionCount,
            screenshotPolicy: options.screenshotPolicy,
            settle: settle
        )
        compatibleCache.document = document
        try writeSnapshotState(document, statePath: options.statePath)
        return document
    }

    // CEF/Electron apps publish their renderer's AX subtree lazily: the first
    // snapshot after launch (or after the AX broker has been quiescent) returns
    // only the native shell. Setting AXManualAccessibility a second time after a
    // brief delay wakes the broker.
    let isWebViewBacked = shouldEnableManualAccessibility(for: target.app)
    let webViewSparseThreshold = 50
    let maxRetries = isWebViewBacked ? 2 : 0
    let retryDelay: TimeInterval = 0.30

    func walk() -> (SnapshotBuilder, [SnapshotNode]) {
        let builder = SnapshotBuilder(
            maxDepth: options.maxDepth,
            maxNodes: options.maxNodes
        )
        let roots = observed.roots
        let walked = roots.enumerated().compactMap { index, root in
            builder.buildNode(
                element: root,
                depth: 0,
                childPath: [index],
                ancestry: [],
                windowTitle: nil
            )
        }
        return (builder, walked)
    }

    var walkBaseline = observer.currentRevision(pid: target.app.processIdentifier)
    var (builder, nodes) = walk()
    if isWebViewBacked, builder.currentNodeCount() < webViewSparseThreshold {
        for attempt in 1...maxRetries {
            trace(
                "snapshot:webview-sparse pid=\(target.app.processIdentifier) "
                + "nodes=\(builder.currentNodeCount()) attempt=\(attempt) "
                + "wakingBroker=AXManualAccessibility"
            )
            _ = AXUIElementSetAttributeValue(
                target.axApp,
                "AXManualAccessibility" as CFString,
                kCFBooleanTrue
            )
            Thread.sleep(forTimeInterval: retryDelay)
            observed = try readWindows()
            (builder, nodes) = walk()
            if builder.currentNodeCount() >= webViewSparseThreshold {
                trace(
                    "snapshot:webview-recovered pid=\(target.app.processIdentifier) "
                    + "nodes=\(builder.currentNodeCount()) attempt=\(attempt)"
                )
                break
            }
        }
    }
    var materializedRevision = observer.currentRevision(pid: target.app.processIdentifier)
    if materializedRevision != walkBaseline {
        settle = observer.waitForQuiet(
            pid: target.app.processIdentifier,
            baselineRevision: walkBaseline
        )
        walkBaseline = observer.currentRevision(pid: target.app.processIdentifier)
        observed = try readWindows()
        (builder, nodes) = walk()
        materializedRevision = observer.currentRevision(pid: target.app.processIdentifier)
    }

    let windowTitle = observed.title ?? nodes.first?.title
    let windowFrame = observed.frame ?? nodes.first?.frame
    let selectedText = observed.active ? selectedTextFromFocusedElement(for: target) : nil
    let focusedElementSummary = focusedSummary(in: nodes)
    var warnings = recoveryWarnings + builder.warnings + (observed.active ? modalDialogWarnings(for: target) : [])
    if observed.surfaces.count > 1 {
        warnings.append("A menu, sheet or floating panel is over this window. Its accessible controls are listed first; use the screenshot for painted controls.")
    }
    if !observed.active {
        warnings.append("This is not the app’s active window. Use its named controls rather than keyboard input.")
    }
    if builder.refs.values.contains(where: { entry in
        entry.role == "AXCanvas" || (entry.actions.contains("AXPress") && entry.title == nil &&
            entry.description == nil && entry.help == nil && entry.value == nil && entry.subrole == nil)
    }) {
        warnings.append("Some controls have no accessible label. Use the screenshot if the target is missing.")
    }

    let capture = options.screenshotPolicy == .always ||
        (options.screenshotPolicy == .auto && shouldCaptureAutoScreenshot(
            initial: existing == nil || observed.surfaces.count > 1 || existing?.document.surfaces != observed.surfaces,
            nodeCount: builder.currentNodeCount(),
            refCount: builder.refs.count,
            warnings: warnings,
            entry: existing,
            settle: settle,
            explicitVision: options.explicitVision
        ))
    let effectiveScreenshotPath = capture ? options.screenshotPath : nil
    var screenshot: Screenshot? = nil
    if let screenshotPath = effectiveScreenshotPath {
        let (captured, screenshotWarning) = captureReliableSnapshot(
            path: screenshotPath,
            target: target,
            surfaces: observed.surfaces,
            expand: options.expandSurfaces,
            inline: options.inlineScreenshot,
            treeRevision: materializedRevision
        )
        if let screenshotWarning {
            warnings.append(screenshotWarning)
        }
        screenshot = captured
    }

    let appInstructions = bundleAppInstructions(for: target.app.bundleIdentifier)
    let windowId = observed.windowId
    let document = SnapshotDocument(
        ok: true,
        appName: target.app.localizedName ?? "Unknown",
        bundleId: target.app.bundleIdentifier,
        pid: target.app.processIdentifier,
        windowTitle: windowTitle,
        windowFrame: windowFrame,
        windowId: windowId,
        nodeCount: builder.currentNodeCount(),
        refCount: builder.refs.count,
        refs: builder.refs,
        indices: builder.indices,
        nodes: nodes,
        warnings: warnings,
        screenshotPath: screenshot?.path,
        screenshot: screenshot,
        appInstructions: appInstructions,
        selectedText: selectedText,
        focusedSummary: selectedText == nil ? focusedElementSummary : nil,
        capturedAt: isoTimestamp(),
        maxDepth: options.maxDepth,
        maxNodes: options.maxNodes,
        allWindows: options.allWindows,
        revision: observer.currentRevision(pid: target.app.processIdentifier),
        materializedRevision: materializedRevision,
        cacheHit: false,
        cacheKey: cache.key(
            statePath: options.statePath,
            pid: target.app.processIdentifier,
            bundleId: target.app.bundleIdentifier
        ),
        pendingActionCount: pendingActionCount,
        screenshotPolicy: options.screenshotPolicy.rawValue,
        settle: settle,
        surfaces: observed.surfaces,
        requestedWindowId: options.windowId,
        expandSurfaces: options.expandSurfaces
    )

    try writeSnapshotState(document, statePath: options.statePath)
    _ = cache.store(
        statePath: options.statePath,
        document: document,
        liveElements: builder.liveElements,
        materializedRevision: materializedRevision
    )
    observer.consumePendingActions(pid: target.app.processIdentifier)
    return document
}

func refreshSnapshotAfterAction(
    options: ActionOptions,
    snapshot: SnapshotDocument,
    target: AppTarget,
    action: String,
    dispatch: ActionDispatch,
    visualContextNeeded: Bool = false
) throws -> (SnapshotDocument?, [String], AutomationSettle?, ActionReceipt) {
    let receipt = AutomationStateCache.shared.recordAction(
        statePath: options.statePath,
        snapshot: snapshot,
        target: target,
        action: action,
        dispatch: dispatch,
        deferred: options.deferObservation,
        visualContextNeeded: visualContextNeeded || options.explicitVision
    )
    try ensureSafeActionContext(snapshot: snapshot, target: target)
    if options.deferObservation {
        return (nil, [], nil, receipt)
    }
    let options = SnapshotOptions(
        pid: snapshot.pid,
        appName: snapshot.appName,
        bundleId: snapshot.bundleId,
        maxDepth: max(1, snapshot.maxDepth ?? 4),
        maxNodes: max(25, snapshot.maxNodes ?? 320),
        statePath: options.statePath,
        screenshotPath: options.captureScreenshot
            ? (snapshot.screenshotPath ?? derivedScreenshotPath(for: options.statePath))
            : nil,
        inlineScreenshot: options.inlineScreenshot,
        allWindows: snapshot.allWindows ?? false,
        raise: options.raise,
        screenshotPolicy: options.screenshotPolicy,
        explicitVision: visualContextNeeded || options.explicitVision,
        expandSurfaces: snapshot.expandSurfaces == true,
        windowId: snapshot.requestedWindowId
    )

    do {
        let refreshed = try snapshotCommand(options)
        try ensureSafeActionContext(snapshot: snapshot, target: target)
        let extraWarnings: [String] = []
        if let urlNode = focusedUrlNode(in: refreshed.nodes) {
            let lower = urlNode.lowercased()
            for needle in forbiddenUrlSubstrings() {
                if lower.contains(needle.lowercased()) {
                    throw failure(
                        "Post-action navigation reached a forbidden URL ('\(needle)' matched). "
                        + "Further automation on this surface is blocked."
                    )
                }
            }
        }
        return (refreshed, extraWarnings, refreshed.settle, receipt)
    } catch let safetyFailure as DesktopAutomationFailure {
        throw safetyFailure
    } catch {
        return (
            nil,
            ["Failed to refresh the desktop snapshot after the action: \(error.localizedDescription)"],
            nil,
            receipt
        )
    }
}

func focusedUrlNode(in nodes: [SnapshotNode]) -> String? {
    for node in nodes {
        if let url = node.url, !url.isEmpty, (node.focused == true || node.role == kAXWindowRole as String) {
            return url
        }
        if let nested = focusedUrlNode(in: node.children) {
            return nested
        }
    }
    return nil
}

func allWindowRoots(for app: AXUIElement) -> [AXUIElement] {
    var roots: [AXUIElement] = []
    let rootBatch = axBatchedAttributes(
        app,
        [
            kAXFocusedWindowAttribute as String,
            kAXWindowsAttribute as String,
        ]
    )
    appendUniqueElement(
        usableWindowElement(coerceElement(rootBatch[kAXFocusedWindowAttribute as String])),
        into: &roots,
        excluding: app
    )
    appendUniqueElements(
        coerceElementArray(rootBatch[kAXWindowsAttribute as String]).filter(isUsableWindowElement),
        into: &roots,
        excluding: app
    )
    if roots.isEmpty {
        return snapshotRoots(for: app)
    }
    return roots
}

func fullUrlContexts(target: AppTarget, candidate: AXUIElement? = nil, roots: [AXUIElement] = []) -> [String] {
    var elements: [AXUIElement] = [target.axApp] + roots
    let appAttributes = [
        kAXFocusedWindowAttribute as String,
        kAXMainWindowAttribute as String,
        kAXFocusedUIElementAttribute as String,
    ]
    for attribute in appAttributes {
        if let element = axElementValue(target.axApp, attribute) {
            appendUniqueElement(element, into: &elements)
        }
    }
    if let candidate {
        appendUniqueElement(candidate, into: &elements)
        var ancestor: AXUIElement? = candidate
        for _ in 0..<16 {
            guard let current = ancestor,
                  let parent = axElementValue(current, kAXParentAttribute as String) else { break }
            appendUniqueElement(parent, into: &elements)
            ancestor = parent
        }
    }

    var urls: [String] = []
    for element in elements {
        for attribute in [kAXURLAttribute as String, "AXDocument"] {
            guard let raw = axAttributeValue(element, attribute) else { continue }
            if let url = coerceURL(raw) ?? coerceString(raw), !url.isEmpty, !urls.contains(url) {
                urls.append(url)
            }
        }
    }
    return urls
}

func ensureSafeActionContext(
    snapshot: SnapshotDocument,
    target: AppTarget,
    candidate: AXUIElement? = nil
) throws {
    guard !target.app.isTerminated,
          target.app.processIdentifier == snapshot.pid else {
        throw failure("Saved target pid \(snapshot.pid) is no longer the active target. Take a fresh snapshot before acting.")
    }
    if let expectedBundle = snapshot.bundleId,
       target.app.bundleIdentifier != expectedBundle {
        throw failure(
            "Saved target pid \(snapshot.pid) no longer belongs to expected bundle '\(expectedBundle)'. Take a fresh snapshot."
        )
    }
    try ensureTargetAllowed(target.app)
    let roots = try snapshot.requestedWindowId.map { try observedWindows(target, requested: $0).roots } ?? []
    for url in fullUrlContexts(target: target, candidate: candidate, roots: roots) {
        let lower = url.lowercased()
        if let needle = forbiddenUrlSubstrings().first(where: { lower.contains($0.lowercased()) }) {
            throw failure(
                "stella-computer is not allowed to operate on '\(needle)'. Current URL context: \(url)"
            )
        }
    }
}

func validatedCachedCandidate(
    statePath: String,
    snapshot: SnapshotDocument,
    entry: RefEntry,
    targetId: String,
    target: AppTarget
) -> ResolvedCandidate? {
    // wait_for_change commits a temporary observation to this path. An
    // older cache entry can still have the same numbered ref at another root.
    guard let cache = AutomationStateCache.shared.entry(statePath: statePath, snapshot: snapshot),
          cache.document.surfaces == snapshot.surfaces,
          cache.document.materializedRevision == snapshot.materializedRevision,
          cache.document.capturedAt == snapshot.capturedAt,
          let element = cache.liveElements[targetId] else {
        return nil
    }
    var ownerPid: pid_t = 0
    guard AXUIElementGetPid(element, &ownerPid) == .success,
          ownerPid == target.app.processIdentifier else {
        cache.liveElements.removeValue(forKey: targetId)
        return nil
    }
    let details = nodeDetails(for: element)
    guard details.role == entry.role else {
        cache.liveElements.removeValue(forKey: targetId)
        return nil
    }
    let candidate = CandidateNode(
        element: element,
        role: details.role,
        subrole: details.subrole,
        primaryLabel: primaryLabel(
            title: details.title,
            description: details.description,
            value: details.value,
            identifier: details.identifier
        ),
        title: details.title,
        description: details.description,
        value: details.value,
        identifier: details.identifier,
        url: details.url,
        windowTitle: entry.windowTitle,
        childPath: entry.childPath,
        ancestry: entry.ancestry,
        occurrence: entry.occurrence,
        enabled: details.enabled,
        focused: details.focused,
        selected: details.selected,
        frame: details.frame,
        actions: details.actions
    )
    return ResolvedCandidate(candidate: candidate, score: Int.max, warnings: [])
}

private func validateCandidateIdentity(_ candidate: CandidateNode, entry: RefEntry, state: SnapshotDocument) throws {
    guard ownedElement(candidate.element, pid: state.pid), candidate.role == entry.role,
          candidate.subrole == entry.subrole, candidate.identifier == entry.identifier,
          candidate.title == entry.title, candidate.description == entry.description,
          candidate.url == entry.url, candidate.enabled == entry.enabled,
          rectMatches(candidate.frame, entry.frame) else {
        throw failure("The observed control changed. Observe again before acting.")
    }
    if state.allWindows != true, let surfaces = state.surfaces, !surfaces.isEmpty,
       let id = axWindowNumber(candidate.element), !surfaces.contains(where: { $0.windowId == id }) {
        throw failure("The control belongs to a different window. Observe again.")
    }
}

func actionCandidate(
    statePath: String,
    targetId: String,
    raise: Bool
) throws -> (SnapshotDocument, AppTarget, RefEntry, ResolvedCandidate) {
    let snapshot = try loadSnapshotState(from: statePath)
    guard let entry = snapshot.refs[targetId] ?? snapshot.indices?[targetId] else {
        throw failure("Unknown element: \(targetId)")
    }

    var target: AppTarget
    if let revalidated = revalidateTarget(snapshot) {
        target = revalidated
        try ensureTargetAllowed(revalidated.app)
        if revalidated.app.processIdentifier != snapshot.pid {
        }
    } else {
        throw failure(
            "Target app '\(snapshot.appName)' (pid \(snapshot.pid)) is no longer running. Take a fresh snapshot to continue."
        )
    }
    configureMessagingTimeout(for: target)
    try prepareTargetForAction(target, statePath: statePath, raise: raise)
    try ensureSafeActionContext(snapshot: snapshot, target: target)

    if let cached = validatedCachedCandidate(
        statePath: statePath,
        snapshot: snapshot,
        entry: entry,
        targetId: targetId,
        target: target
    ) {
        try validateCandidateIdentity(cached.candidate, entry: entry, state: snapshot)
        try ensureSafeActionContext(snapshot: snapshot, target: target, candidate: cached.candidate.element)
        return (snapshot, target, entry, cached)
    }

    if let entryUrl = entry.url, !entryUrl.isEmpty {
        let lower = entryUrl.lowercased()
        for needle in forbiddenUrlSubstrings() {
            if lower.contains(needle.lowercased()) {
                throw failure(
                    "stella-computer is not allowed to operate on '\(needle)'. Set STELLA_COMPUTER_FORBIDDEN_URL_SUBSTRINGS to override (not recommended)."
                )
            }
        }
    }

    AxDiagnostics.shared.reset()
    // CEF/Electron wrappers nest ~30 levels deep before anything actionable.
    let lookupDepth = max(snapshot.maxDepth ?? 32, 32)
    let lookupNodes = max((snapshot.maxNodes ?? 1500) * 2, 3000)
    let candidates = collectCandidates(
        target: target,
        maxDepth: lookupDepth,
        maxNodes: lookupNodes,
        allWindows: snapshot.allWindows ?? false,
        requestedWindowId: snapshot.requestedWindowId
    )
    let ranked = rankedCandidates(for: entry, in: candidates)
    guard var candidate = bestCandidate(for: entry, ranked: ranked) else {
        if ranked.count > 1 {
            let best = ranked[0]
            let second = ranked[1]
            throw failureWithScreenshot(
                "Ambiguous match for \(targetId) in the current accessibility tree.",
                statePath: statePath,
                target: target,
                warnings: [
                    "Best score: \(best.score); second score: \(second.score).",
                    "Take a fresh snapshot or narrow the target UI before retrying.",
                ] + AxDiagnostics.shared.warnings()
            )
        }
        let oopBundles = oopHostingBundleIdentifierPrefixes
        let bundleId = snapshot.bundleId ?? ""
        let suggestsOOP = oopBundles.contains(where: { bundleId.hasPrefix($0) }) ||
            AxDiagnostics.shared.oopHits > 0
        let extra = suggestsOOP
            ? ["Target hosts UI in helper processes; some elements may be invisible to AX. Consider stella-browser for web content."]
            : []
        throw failureWithScreenshot(
            "Failed to resolve \(targetId) in the current accessibility tree.",
            statePath: statePath,
            target: target,
            warnings: extra + AxDiagnostics.shared.warnings()
        )
    }
    let oopWarnings = AxDiagnostics.shared.warnings()
    if !oopWarnings.isEmpty {
        candidate = ResolvedCandidate(
            candidate: candidate.candidate,
            score: candidate.score,
            warnings: candidate.warnings + oopWarnings
        )
    }
    try validateCandidateIdentity(candidate.candidate, entry: entry, state: snapshot)
    try ensureSafeActionContext(snapshot: snapshot, target: target, candidate: candidate.candidate.element)
    return (snapshot, target, entry, candidate)
}

func parseNamedOption(_ args: [String], key: String) -> String? {
    if let index = args.firstIndex(of: key), index + 1 < args.count {
        return args[index + 1]
    }
    if let inline = args.first(where: { $0.hasPrefix("\(key)=") }) {
        return String(inline.dropFirst(key.count + 1))
    }
    return nil
}

func hasFlag(_ args: [String], key: String) -> Bool {
    args.contains(key)
}

func isHidAllowed(_ args: [String]) -> Bool {
    if hasFlag(args, key: "--allow-hid") {
        return true
    }
    guard let rawValue = ProcessInfo.processInfo.environment["STELLA_COMPUTER_ALLOW_HID"]?
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased() else {
        return false
    }
    return rawValue == "1" || rawValue == "true" || rawValue == "yes"
}

func screenshotPolicy(from args: [String]) throws -> ScreenshotPolicy {
    if hasFlag(args, key: "--no-screenshot") { return .never }
    if let raw = parseNamedOption(args, key: "--screenshot-policy")?.lowercased() {
        guard let policy = ScreenshotPolicy(rawValue: raw) else {
            throw NSError(domain: "desktop_automation", code: 52, userInfo: [
                NSLocalizedDescriptionKey: "--screenshot-policy must be auto, always, or never."
            ])
        }
        return policy
    }
    if parseNamedOption(args, key: "--screenshot") != nil { return .always }
    return .always
}

func snapshotOptions(from args: [String]) throws -> SnapshotOptions {
    guard let statePath = parseNamedOption(args, key: "--state") else {
        throw NSError(domain: "desktop_automation", code: 4, userInfo: [
            NSLocalizedDescriptionKey: "--state is required for snapshot."
        ])
    }
    let pidValue = parseNamedOption(args, key: "--pid").flatMap(Int32.init)
    let appName = parseNamedOption(args, key: "--app")
    let bundleId = parseNamedOption(args, key: "--bundle-id")
    // Spotify wraps its content in 9-12 nested empty `AXGroup` containers before
    // the search field or track row, then 6-10 more levels inside the row;
    // other Electron apps are similar.
    let maxDepth = parseNamedOption(args, key: "--max-depth").flatMap(Int.init) ?? 32
    let maxNodes = parseNamedOption(args, key: "--max-nodes").flatMap(Int.init) ?? 1500
    let policy = try screenshotPolicy(from: args)
    let screenshotPath = policy == .never
        ? nil
        : parseNamedOption(args, key: "--screenshot") ?? derivedScreenshotPath(for: statePath)
    let inlineScreenshot = !hasFlag(args, key: "--no-inline-screenshot")
        && !envBool("STELLA_COMPUTER_NO_INLINE_SCREENSHOT")
    let allWindows = hasFlag(args, key: "--all-windows")
    return SnapshotOptions(
        pid: pidValue,
        appName: appName,
        bundleId: bundleId,
        maxDepth: max(1, maxDepth),
        maxNodes: max(25, maxNodes),
        statePath: statePath,
        screenshotPath: screenshotPath,
        inlineScreenshot: inlineScreenshot,
        allWindows: allWindows,
        raise: hasFlag(args, key: "--raise") || envBool("STELLA_COMPUTER_RAISE"),
        screenshotPolicy: policy,
        explicitVision: hasFlag(args, key: "--vision"),
        expandSurfaces: hasFlag(args, key: "--expand-surfaces"),
        windowId: parseNamedOption(args, key: "--window-id").flatMap(CGWindowID.init)
    )
}

func actionOptions(from args: [String]) throws -> ActionOptions {
    guard let statePath = parseNamedOption(args, key: "--state") else {
        throw NSError(domain: "desktop_automation", code: 5, userInfo: [
            NSLocalizedDescriptionKey: "--state is required."
        ])
    }
    let inlineScreenshot = !hasFlag(args, key: "--no-inline-screenshot")
        && !envBool("STELLA_COMPUTER_NO_INLINE_SCREENSHOT")
    let showOverlay = !hasFlag(args, key: "--no-overlay")
        && !envBool("STELLA_COMPUTER_NO_OVERLAY")
    let raise = hasFlag(args, key: "--raise") || envBool("STELLA_COMPUTER_RAISE")
    let policy = try screenshotPolicy(from: args)
    return ActionOptions(
        statePath: statePath,
        coordinateFallback: hasFlag(args, key: "--coordinate-fallback"),
        allowHid: isHidAllowed(args),
        captureScreenshot: policy != .never,
        raise: raise,
        inlineScreenshot: inlineScreenshot,
        showOverlay: showOverlay,
        quickGlide: hasFlag(args, key: "--quick-glide"),
        deferObservation: hasFlag(args, key: "--defer-observation"),
        screenshotPolicy: policy,
        explicitVision: hasFlag(args, key: "--vision")
    )
}

func positionalArguments(_ args: [String]) -> [String] {
    let valuelessFlags: Set<String> = [
        "--allow-hid", "--coordinate-fallback", "--defer-observation",
        "--no-inline-screenshot", "--no-overlay", "--no-raise",
        "--no-screenshot", "--raise", "--vision", "--all-windows", "--quick-glide", "--expand-surfaces",
    ]
    var results: [String] = []
    var index = 0
    while index < args.count {
        let current = args[index]
        if current.hasPrefix("--") {
            if current.contains("=") {
                index += 1
                continue
            }
            if valuelessFlags.contains(current) {
                index += 1
            } else if index + 1 < args.count, !args[index + 1].hasPrefix("--") {
                index += 2
            } else {
                index += 1
            }
            continue
        }
        results.append(current)
        index += 1
    }
    return results
}

func stateContext(for statePath: String) -> (SnapshotDocument?, AppTarget?) {
    let snapshot = tryLoadSnapshotState(from: statePath)
    let target = snapshot.flatMap(revalidateTarget)
    if let target {
        configureMessagingTimeout(for: target)
    }
    return (snapshot, target)
}

func prepareTargetForAction(
    _ target: AppTarget,
    statePath: String,
    raise: Bool,
    requiresActiveWindow: Bool = false
) throws {
    _ = installSyntheticFocusExitHandler
    _ = try recoverHiddenTargetWindowIfNeeded(target, allowRaise: raise)
    if raise, target.app.isListed {
        SyntheticAppFocusEnforcer.shared.deactivate()
        return
    }

    let sessionID = ProcessInfo.processInfo.environment["STELLA_COMPUTER_SESSION"]
        ?? URL(fileURLWithPath: statePath).standardizedFileURL.path
    let state = try loadSnapshotState(from: statePath)
    if raise { raiseUnlistedTarget(target, windowID: state.windowId) }
    if let surfaces = state.surfaces {
        let current = try observedWindows(target, requested: state.requestedWindowId)
        guard current.surfaces == surfaces else { throw failure("Window stack changed. Observe again.") }
        if !current.active {
            if requiresActiveWindow { throw failure("The requested window is no longer active. Observe again.") }
            return
        }
    }
    let windowID = state.surfaces?.first?.windowId ?? state.windowId
    guard SyntheticAppFocusEnforcer.shared.enforce(
        targetPid: target.app.processIdentifier,
        targetWindowID: windowID,
        sessionID: sessionID
    ) else {
        throw failure(
            "Failed to establish targeted background focus for pid \(target.app.processIdentifier). "
            + "No global input was sent; retry with explicit --raise only if foreground dispatch is acceptable."
        )
    }
}

func actionSuccessPayload(
    action: String,
    ref: String?,
    message: String,
    matchedRef: String?,
    usedAction: String?,
    warnings: [String],
    refreshedSnapshot: SnapshotDocument?,
    settle: AutomationSettle? = nil,
    receipt: ActionReceipt
) -> ActionPayload {
    ActionPayload(
        ok: true,
        action: action,
        ref: ref,
        message: message,
        matchedRef: matchedRef,
        usedAction: usedAction,
        warnings: warnings,
        screenshotPath: refreshedSnapshot?.screenshotPath,
        screenshot: refreshedSnapshot?.screenshot,
        appInstructions: refreshedSnapshot?.appInstructions,
        snapshotText: nil,
        settle: settle,
        receipt: receipt,
        revision: refreshedSnapshot?.revision ?? receipt.invalidatedRevision,
        deferred: receipt.deferred,
        stateUpdated: refreshedSnapshot != nil
    )
}

func nativeSelfTestCommand() -> NativeSelfTestPayload {
    var passed: [String] = []
    var warnings: [String] = []
    func check(_ name: String, _ condition: @autoclosure () -> Bool) {
        if condition() { passed.append(name) } else { warnings.append("failed: \(name)") }
    }

    do {
        let first = try resolveTextSelectionRange(
            fullText: "A😀 beta 😀 beta",
            text: "😀",
            prefix: "A",
            suffix: " beta",
            mode: .text
        )
        check("utf16-text-range", first.location == 1 && first.length == 2)
        let secondCursor = try resolveTextSelectionRange(
            fullText: "A😀 beta 😀 beta",
            text: "😀",
            prefix: " beta ",
            suffix: " beta",
            mode: .cursorAfter
        )
        check("prefix-suffix-disambiguation", secondCursor.location == 11 && secondCursor.length == 0)
    } catch {
        warnings.append("selection resolver threw: \(error.localizedDescription)")
    }
    do {
        _ = try resolveTextSelectionRange(
            fullText: "same same",
            text: "same",
            prefix: nil,
            suffix: nil,
            mode: .text
        )
        warnings.append("failed: ambiguous-match-rejected")
    } catch {
        passed.append("ambiguous-match-rejected")
    }
    do {
        let autoPolicy = try screenshotPolicy(from: ["--screenshot-policy", "auto"])
        let autoWithDestination = try screenshotPolicy(from: [
            "--screenshot", "/tmp/stella-self-test.png",
            "--screenshot-policy", "auto",
        ])
        let neverPolicy = try screenshotPolicy(from: ["--no-screenshot"])
        check("screenshot-policy-auto", autoPolicy == .auto)
        check("screenshot-policy-auto-with-destination", autoWithDestination == .auto)
        check("explicit-no-screenshot", neverPolicy == .never)
        let deferred = try actionOptions(from: [
            "--state", "/tmp/stella-self-test.json",
            "--defer-observation",
            "--screenshot-policy", "auto",
        ])
        check("deferred-action-options", deferred.deferObservation && deferred.screenshotPolicy == .auto)
        check("actions-default-to-no-raise", !deferred.raise)
        let raisedSnapshot = try snapshotOptions(from: [
            "--state", "/tmp/stella-self-test.json",
            "--no-screenshot",
            "--raise",
        ])
        check("snapshot-recovery-requires-explicit-raise", raisedSnapshot.raise)
        check(
            "valueless-flag-positionals",
            positionalArguments(["@d1", "--defer-observation"]) == ["@d1"]
        )
    } catch {
        warnings.append("option parser threw: \(error.localizedDescription)")
    }

    var focusState = SyntheticAppFocusState()
    check("focus-state-initially-inactive", focusState == SyntheticAppFocusState())
    focusState.synthesizedFocus()
    check(
        "focus-state-tracks-synthetic-beliefs",
        !focusState.applicationIsActive
            && focusState.applicationBelievesItIsActive
            && focusState.applicationBelievesItHasFocus
    )
    focusState.observedApplicationIsActive(true)
    check("focus-state-tracks-actual-active", focusState.applicationIsActive)
    focusState.synthesizedDeactivation()
    check(
        "focus-state-deactivates-cleanly",
        !focusState.applicationBelievesItIsActive && !focusState.applicationBelievesItHasFocus
    )

    let focusRecord = SyntheticAppFocusEnforcer.focusEventRecord(
        focused: true,
        windowID: 0x12345678
    )
    let blurRecord = SyntheticAppFocusEnforcer.focusEventRecord(focused: false, windowID: nil)
    check(
        "focus-record-encodes-window-little-endian",
        focusRecord.count == 248
            && focusRecord[0x8a] == 0x01
            && Array(focusRecord[0x3c...0x3f]) == [0x78, 0x56, 0x34, 0x12]
    )
    check("focus-record-encodes-deactivation", blurRecord[0x8a] == 0x02)
    check(
        "dispatch-routes-are-distinct",
        ActionDispatch.perPid.rawValue == "per-pid"
            && ActionDispatch.globalHid.rawValue == "global-hid"
            && ActionDispatch.perPid.scope == "per-pid"
            && ActionDispatch.globalHid.scope == "global"
    )

    let focusEnforcer = SyntheticAppFocusEnforcer.shared
    check("menu-dismissal-suppression-initially-off", !focusEnforcer.isMenuDismissalSuppressionEnabled)
    focusEnforcer.beginSynthesizedAction()
    check("menu-dismissal-suppression-action-scoped", focusEnforcer.isMenuDismissalSuppressionEnabled)
    focusEnforcer.endSynthesizedAction()
    check("menu-dismissal-suppression-restored", !focusEnforcer.isMenuDismissalSuppressionEnabled)

    let typedActionJson = """
    {
      "schemaVersion": 2,
      "protocolVersion": 2,
      "seq": 42,
      "operation": {
        "type": "action",
        "target": { "bundleId": "com.example.Target" },
        "state": {
          "path": "/tmp/stella-typed-self-test.json",
          "sessionId": "typed-self-test"
        },
        "precondition": {
          "observedStateId": "state_observed",
          "targetPid": 123,
          "targetBundleId": "com.example.Target",
          "observerRevision": 7,
          "materializedRevision": 7
        },
        "action": {
          "kind": "click",
          "ref": "@b1",
          "clickCount": 2,
          "mouseButton": "right",
          "options": { "allowHid": true, "coordinateFallback": true }
        }
      }
    }
    """
    do {
        let request = try decodeTypedDaemonRequest(Data(typedActionJson.utf8))
        check(
            "typed-daemon-request-decodes",
            request.seq == 42
                && request.operation.type == "action"
                && request.operation.action?.ref == "@b1"
                && request.operation.precondition?.observerRevision == 7
        )
        let invocation = try typedDaemonInvocation(for: request.operation)
        check(
            "typed-action-maps-to-internal-command",
            invocation.argv == [
                "click", "@b1",
                "--click-count", "2",
                "--mouse-button", "right",
                "--allow-hid", "--coordinate-fallback",
                "--state", "/tmp/stella-typed-self-test.json",
            ]
                && invocation.env == ["STELLA_COMPUTER_SESSION": "typed-self-test"]
        )

        let twoActionBatch = TypedDaemonOperation(
            type: "batch",
            target: nil,
            state: nil,
            action: nil,
            precondition: nil,
            operations: [request.operation, request.operation],
            durationMs: nil
        )
        try validateTypedDaemonOperation(twoActionBatch, insideBatch: false)
        check(
            "typed-daemon-two-action-batch-validates",
            twoActionBatch.operations?.count == 2
        )

        let missingPrecondition = TypedDaemonOperation(
            type: request.operation.type,
            target: request.operation.target,
            state: request.operation.state,
            action: request.operation.action,
            precondition: nil,
            operations: nil,
            durationMs: nil
        )
        do {
            try validateTypedDaemonOperation(missingPrecondition, insideBatch: false)
            warnings.append("failed: typed-daemon-action-requires-precondition")
        } catch let failure as TypedDaemonProtocolFailure {
            check(
                "typed-daemon-action-requires-precondition",
                failure.code == "invalid_precondition"
            )
        }

        var orderedPhases: [String] = []
        let phaseOutputs = executeAtomicBatchPhases(
            [1, 2],
            validate: { orderedPhases.append("validate-\($0)") },
            execute: { item in
                orderedPhases.append("execute-\(item)")
                return AtomicBatchStepResult(output: item, shouldContinue: true)
            }
        )
        check(
            "typed-daemon-batch-preflights-before-dispatch",
            phaseOutputs == [1, 2]
                && orderedPhases == ["validate-1", "validate-2", "execute-1", "execute-2"]
        )

        var rejectedBatchMutationCount = 0
        do {
            _ = try executeAtomicBatchPhases(
                [1, 2],
                validate: { item in
                    if item == 2 {
                        throw typedProtocolFailure(
                            "stale_observation",
                            "Synthetic stale second action."
                        )
                    }
                },
                execute: { item in
                    rejectedBatchMutationCount += 1
                    return AtomicBatchStepResult(output: item, shouldContinue: true)
                }
            )
            warnings.append("failed: typed-daemon-rejected-batch-does-not-dispatch")
        } catch let failure as TypedDaemonProtocolFailure {
            check(
                "typed-daemon-rejected-batch-does-not-dispatch",
                failure.code == "stale_observation" && rejectedBatchMutationCount == 0
            )
        }
    } catch {
        warnings.append("typed request mapping threw: \(error.localizedDescription)")
    }

    let unsupportedVersionJson = typedActionJson.replacingOccurrences(
        of: "\"protocolVersion\": 2",
        with: "\"protocolVersion\": 99"
    )
    do {
        _ = try decodeTypedDaemonRequest(Data(unsupportedVersionJson.utf8))
        warnings.append("failed: typed-daemon-version-rejected")
    } catch let failure as TypedDaemonProtocolFailure {
        check("typed-daemon-version-rejected", failure.code == "unsupported_protocol_version")
    } catch {
        warnings.append("typed version rejection returned unexpected error: \(error.localizedDescription)")
    }

    let cliShapedTypedJson = typedActionJson.replacingOccurrences(
        of: "\"seq\": 42,",
        with: "\"seq\": 42, \"argv\": [\"click\"],"
    )
    do {
        _ = try decodeTypedDaemonRequest(Data(cliShapedTypedJson.utf8))
        warnings.append("failed: typed-daemon-rejects-argv")
    } catch let failure as TypedDaemonProtocolFailure {
        check("typed-daemon-rejects-argv", failure.code == "cli_shape_forbidden")
    } catch {
        warnings.append("typed argv rejection returned unexpected error: \(error.localizedDescription)")
    }

    let typedResponse = TypedAutomationDaemonResponse(
        schemaVersion: typedDaemonSchemaVersion,
        protocolVersion: typedDaemonProtocolVersion,
        seq: 42,
        ok: true,
        status: 0,
        result: .object(["dispatch": .string("per-pid")]),
        error: nil
    )
    if let encoded = try? encodedJson(typedResponse),
       let object = jsonObject(from: Data(encoded.utf8)) {
        check(
            "typed-daemon-response-is-structured",
            object["result"] is [String: Any] && object["stdout"] == nil
        )
    } else {
        warnings.append("failed: typed-daemon-response-is-structured")
    }

    let staleResponse = typedFailureResponse(
        seq: 42,
        failure: typedProtocolFailure(
            "stale_observation",
            "Observation changed.",
            details: .object([
                "reason": .string("observer_revision_changed"),
                "observed": .object(["observer_revision": .integer(7)]),
                "current": .object(["observer_revision": .integer(8)]),
            ])
        )
    )
    check(
        "typed-daemon-stale-provenance-is-structured",
        staleResponse.error?.code == "stale_observation"
            && staleResponse.error?.details != nil
    )

    let typedListAppsJson = """
    {
      "schemaVersion": 2,
      "protocolVersion": 2,
      "seq": 43,
      "operation": { "type": "list_apps" }
    }
    """
    do {
        let request = try decodeTypedDaemonRequest(Data(typedListAppsJson.utf8))
        let execution = try executeTypedDaemonOperation(request.operation)
        if case .object(let result) = execution.result {
            check(
                "typed-daemon-executes-structured-result",
                execution.status == 0 && result["apps"] != nil && result["ok"] == .bool(true)
            )
        } else {
            warnings.append("failed: typed-daemon-executes-structured-result")
        }
    } catch {
        warnings.append("typed list_apps execution threw: \(error.localizedDescription)")
    }
    return NativeSelfTestPayload(ok: warnings.isEmpty, tests: passed, warnings: warnings)
}

func executeCommandInternal(args: [String]) throws -> CommandExecutionResult {
    guard let command = args.first else {
        throw NSError(domain: "desktop_automation", code: 6, userInfo: [
            NSLocalizedDescriptionKey: "Missing command."
        ])
    }
    let commandArgs = Array(args.dropFirst())

    if command == "list-apps" {
        return commandResult(listAppsCommand())
    }
    if command == "running-apps" {
        return commandResult(runningAppsCommand())
    }
    if command == "list-windows" {
        return commandResult(listWindowsCommand())
    }

    if command == "accessibility-permission" {
        let shouldOpenSettings = hasFlag(commandArgs, key: "--open-settings")
        let waitMs = parseNamedOption(commandArgs, key: "--wait-ms").flatMap(Int.init) ?? 0
        if shouldOpenSettings && !isAccessibilityTrusted() {
            openAccessibilitySettings()
        }
        let granted = waitForAccessibilityPermission(timeoutMs: waitMs)
        let message = granted
            ? "Accessibility permission is granted for desktop automation."
            : "Accessibility permission is required for desktop automation. Enable Accessibility for Stella, then try again."
        return commandResult(
            AccessibilityPermissionPayload(
                ok: granted,
                granted: granted,
                message: message,
                warnings: []
            ),
            code: granted ? 0 : 1
        )
    }

    if command == "self-test" {
        let payload = nativeSelfTestCommand()
        return commandResult(payload, code: payload.ok ? 0 : 1)
    }

    if command == "locked-use-begin" ||
        command == "locked-use-end" ||
        command == "locked-use-status" {
        guard let lockedUse = currentLockedUseCoordinator else {
            return commandResult(
                ErrorPayload(
                    ok: false,
                    error: "Locked computer use is only available through the desktop_automation daemon.",
                    warnings: [],
                    screenshot: nil,
                    screenshotPath: nil
                ),
                code: 1
            )
        }
        switch command {
        case "locked-use-begin":
            let durationMs = parseNamedOption(commandArgs, key: "--duration-ms")
                .flatMap(Int64.init) ?? lockedUseDefaultLeaseDurationMs
            return commandResult(lockedUse.begin(durationMs: durationMs))
        case "locked-use-end":
            return commandResult(lockedUse.end())
        default:
            return commandResult(lockedUse.status())
        }
    }

    guard tryBootstrapAppKit() else {
        return commandResult(
            ErrorPayload(
                ok: false,
                error:
                    "stella-computer requires a graphical (WindowServer) session. "
                    + "Run from a logged-in macOS user context that has Accessibility "
                    + "and Screen Recording permission for this binary.",
                warnings: [],
                screenshot: nil,
                screenshotPath: nil
            ),
            code: 1
        )
    }

    guard AXIsProcessTrusted() else {
        return commandResult(
            ErrorPayload(
                ok: false,
                error: "Accessibility permission is required for desktop automation.",
                warnings: [],
                screenshot: nil,
                screenshotPath: nil
            ),
            code: 1
        )
    }

    switch command {
    case "snapshot":
        let options = try snapshotOptions(from: commandArgs)
        return commandResult(try snapshotCommand(options))
    case "click":
        let options = try actionOptions(from: commandArgs)
        let positional = positionalArguments(commandArgs)
        guard let ref = positional.first else {
            throw NSError(domain: "desktop_automation", code: 7, userInfo: [
                NSLocalizedDescriptionKey: "click requires a ref."
            ])
        }
        if options.coordinateFallback && !options.allowHid {
            throw NSError(domain: "desktop_automation", code: 8, userInfo: [
                NSLocalizedDescriptionKey:
                    "click --coordinate-fallback requires --allow-hid or STELLA_COMPUTER_ALLOW_HID=1."
            ])
        }
        let clickCount = max(
            1,
            parseNamedOption(commandArgs, key: "--click-count").flatMap(Int.init) ?? 1
        )
        let buttonToken = parseNamedOption(commandArgs, key: "--mouse-button")?.lowercased() ?? "left"
        let mouseButton: CGMouseButton
        switch buttonToken {
        case "right": mouseButton = .right
        case "middle": mouseButton = .center
        case "left", "": mouseButton = .left
        default:
            throw NSError(domain: "desktop_automation", code: 26, userInfo: [
                NSLocalizedDescriptionKey:
                    "click --mouse-button must be left, right, or middle (got \(buttonToken))."
            ])
        }
        let (snapshot, target, _, resolved) = try actionCandidate(
            statePath: options.statePath,
            targetId: ref,
            raise: options.raise
        )
        let (clicked, usedAction, dispatch) = withUnifiedActionOverlay(
            enabled: overlayEnabled(options),
            quickGlide: options.quickGlide,
            statePath: options.statePath,
            snapshot: snapshot,
            target: target,
            frame: resolved.candidate.frame,
            interactionKind: "click"
        ) {
            performClick(
                candidate: resolved.candidate,
                snapshot: snapshot,
                target: target,
                coordinateFallback: options.coordinateFallback && options.allowHid,
                raise: options.raise,
                clickCount: clickCount,
                button: mouseButton
            )
        }
        guard clicked else {
            throw failureWithScreenshot(
                usedAction == "unconfirmed" ? "The app did not confirm the press. Check its state before retrying." : "Failed to click \(ref).",
                statePath: options.statePath,
                target: target,
                candidate: resolved.candidate,
                warnings: resolved.warnings,
                captureDiagnosticScreenshot: options.captureScreenshot
            )
        }
        guard let dispatch else {
            throw failure("Click succeeded without a dispatch route.")
        }
        var warnings = resolved.warnings
        if dispatch == .globalHid || dispatch == .systemEvents {
            warnings.append("Explicit foreground click dispatch can interfere with active user input.")
        }
        let (refreshedSnapshot, refreshWarnings, settle, receipt) = try refreshSnapshotAfterAction(
            options: options,
            snapshot: snapshot,
            target: target,
            action: "click",
            dispatch: dispatch,
            visualContextNeeded: dispatch == .globalHid || !resolved.warnings.isEmpty
        )
        warnings.append(contentsOf: refreshWarnings)
        return commandResult(
            actionSuccessPayload(
                action: "click",
                ref: ref,
                message: "Clicked \(ref).",
                matchedRef: ref,
                usedAction: usedAction,
                warnings: warnings,
                refreshedSnapshot: refreshedSnapshot,
                settle: settle,
                receipt: receipt
            )
        )
    case "fill":
        let options = try actionOptions(from: commandArgs)
        let positional = positionalArguments(commandArgs)
        guard positional.count >= 2 else {
            throw NSError(domain: "desktop_automation", code: 9, userInfo: [
                NSLocalizedDescriptionKey: "fill requires a ref and text."
            ])
        }
        let ref = positional[0]
        let text = positional[1]
        let (snapshot, target, _, resolved) = try actionCandidate(
            statePath: options.statePath,
            targetId: ref,
            raise: options.raise
        )
        let (filled, fillUsedAction, fillDispatch) = withUnifiedActionOverlay(
            enabled: overlayEnabled(options),
            quickGlide: options.quickGlide,
            statePath: options.statePath,
            snapshot: snapshot,
            target: target,
            frame: resolved.candidate.frame,
            interactionKind: "fill"
        ) {
            setValue(
                candidate: resolved.candidate,
                text: text,
                target: target,
                raise: options.raise
            )
        }
        guard filled else {
            throw failureWithScreenshot(
                "Failed to set value for \(ref).",
                statePath: options.statePath,
                target: target,
                candidate: resolved.candidate,
                warnings: resolved.warnings,
                captureDiagnosticScreenshot: options.captureScreenshot
            )
        }
        guard let fillDispatch else {
            throw failure("Fill succeeded without a dispatch route.")
        }
        var warnings = resolved.warnings
        if fillUsedAction?.hasPrefix("keystroke:") == true {
            warnings.append("AXValue rejected by element; fell back to keystroke fill.")
        }
        let (refreshedSnapshot, refreshWarnings, settle, receipt) = try refreshSnapshotAfterAction(
            options: options,
            snapshot: snapshot,
            target: target,
            action: "fill",
            dispatch: fillDispatch,
            visualContextNeeded: !resolved.warnings.isEmpty
        )
        warnings.append(contentsOf: refreshWarnings)
        return commandResult(
            actionSuccessPayload(
                action: "fill",
                ref: ref,
                message: "Updated \(ref).",
                matchedRef: ref,
                usedAction: fillUsedAction ?? "AXValue",
                warnings: warnings,
                refreshedSnapshot: refreshedSnapshot,
                settle: settle,
                receipt: receipt
            )
        )
    case "select-text":
        let options = try actionOptions(from: commandArgs)
        let positional = positionalArguments(commandArgs)
        guard positional.count >= 2 else {
            throw failure("select-text requires a ref and exact text.")
        }
        let ref = positional[0]
        let text = positional[1]
        let modeRaw = parseNamedOption(commandArgs, key: "--selection") ?? "text"
        guard let mode = TextSelectionMode(rawValue: modeRaw) else {
            throw failure("--selection must be text, cursor-before, or cursor-after.")
        }
        let (snapshot, target, _, resolved) = try actionCandidate(
            statePath: options.statePath,
            targetId: ref,
            raise: options.raise
        )
        let selectedRange = try selectTextRange(
            element: resolved.candidate.element,
            text: text,
            prefix: parseNamedOption(commandArgs, key: "--prefix"),
            suffix: parseNamedOption(commandArgs, key: "--suffix"),
            mode: mode
        )
        var warnings = resolved.warnings
        let (refreshedSnapshot, refreshWarnings, settle, receipt) = try refreshSnapshotAfterAction(
            options: options,
            snapshot: snapshot,
            target: target,
            action: "select-text",
            dispatch: .accessibility,
            visualContextNeeded: !resolved.warnings.isEmpty
        )
        warnings.append(contentsOf: refreshWarnings)
        return commandResult(
            actionSuccessPayload(
                action: "select-text",
                ref: ref,
                message: "Set \(mode.rawValue) at UTF-16 range \(selectedRange.location):\(selectedRange.length) in \(ref).",
                matchedRef: ref,
                usedAction: "AXSelectedTextRange",
                warnings: warnings,
                refreshedSnapshot: refreshedSnapshot,
                settle: settle,
                receipt: receipt
            )
        )
    case "focus":
        let options = try actionOptions(from: commandArgs)
        let positional = positionalArguments(commandArgs)
        guard let ref = positional.first else {
            throw NSError(domain: "desktop_automation", code: 11, userInfo: [
                NSLocalizedDescriptionKey: "focus requires a ref."
            ])
        }
        let (snapshot, target, _, resolved) = try actionCandidate(
            statePath: options.statePath,
            targetId: ref,
            raise: options.raise
        )
        let focusOk = withUnifiedActionOverlay(
            enabled: overlayEnabled(options),
            quickGlide: options.quickGlide,
            statePath: options.statePath,
            snapshot: snapshot,
            target: target,
            frame: resolved.candidate.frame,
            interactionKind: "focus"
        ) {
            setFocused(resolved.candidate.element)
        }
        guard focusOk else {
            throw failureWithScreenshot(
                "Failed to focus \(ref).",
                statePath: options.statePath,
                target: target,
                candidate: resolved.candidate,
                warnings: resolved.warnings,
                captureDiagnosticScreenshot: options.captureScreenshot
            )
        }
        var warnings = resolved.warnings
        let (refreshedSnapshot, refreshWarnings, settle, receipt) = try refreshSnapshotAfterAction(
            options: options,
            snapshot: snapshot,
            target: target,
            action: "focus",
            dispatch: .accessibility,
            visualContextNeeded: !resolved.warnings.isEmpty
        )
        warnings.append(contentsOf: refreshWarnings)
        return commandResult(
            actionSuccessPayload(
                action: "focus",
                ref: ref,
                message: "Focused \(ref).",
                matchedRef: ref,
                usedAction: "AXFocused",
                warnings: warnings,
                refreshedSnapshot: refreshedSnapshot,
                settle: settle,
                receipt: receipt
            )
        )
    case "secondary-action", "perform-secondary-action":
        let options = try actionOptions(from: commandArgs)
        let positional = positionalArguments(commandArgs)
        guard positional.count >= 2 else {
            throw NSError(domain: "desktop_automation", code: 20, userInfo: [
                NSLocalizedDescriptionKey: "secondary-action requires a ref and action name."
            ])
        }
        let ref = positional[0]
        let actionName = positional[1]
        let (snapshot, target, _, resolved) = try actionCandidate(
            statePath: options.statePath,
            targetId: ref,
            raise: options.raise
        )
        guard let resolvedActionName = resolveActionName(actionName, from: resolved.candidate.actions) else {
            var warnings = resolved.warnings
            if !resolved.candidate.actions.isEmpty {
                warnings.append("Available actions: \(resolved.candidate.actions.joined(separator: ", "))")
            }
            throw failureWithScreenshot(
                "Action \(actionName) is not available for \(ref).",
                statePath: options.statePath,
                target: target,
                candidate: resolved.candidate,
                warnings: warnings,
                captureDiagnosticScreenshot: options.captureScreenshot
            )
        }
        let secondaryOk = withUnifiedActionOverlay(
            enabled: overlayEnabled(options),
            quickGlide: options.quickGlide,
            statePath: options.statePath,
            snapshot: snapshot,
            target: target,
            frame: resolved.candidate.frame,
            interactionKind: command
        ) {
            performSemanticAction(candidate: resolved.candidate, actionName: resolvedActionName)
        }
        guard secondaryOk else {
            throw failureWithScreenshot(
                "Failed to perform \(resolvedActionName) on \(ref).",
                statePath: options.statePath,
                target: target,
                candidate: resolved.candidate,
                warnings: resolved.warnings,
                captureDiagnosticScreenshot: options.captureScreenshot
            )
        }
        var warnings = resolved.warnings
        let (refreshedSnapshot, refreshWarnings, settle, receipt) = try refreshSnapshotAfterAction(
            options: options,
            snapshot: snapshot,
            target: target,
            action: "secondary-action",
            dispatch: .accessibility,
            visualContextNeeded: !resolved.warnings.isEmpty
        )
        warnings.append(contentsOf: refreshWarnings)
        return commandResult(
            actionSuccessPayload(
                action: "secondary-action",
                ref: ref,
                message: "Performed \(resolvedActionName) on \(ref).",
                matchedRef: ref,
                usedAction: resolvedActionName,
                warnings: warnings,
                refreshedSnapshot: refreshedSnapshot,
                settle: settle,
                receipt: receipt
            )
        )
    case "scroll":
        let options = try actionOptions(from: commandArgs)
        let positional = positionalArguments(commandArgs)
        guard positional.count >= 2 else {
            throw NSError(domain: "desktop_automation", code: 21, userInfo: [
                NSLocalizedDescriptionKey: "scroll requires a ref and direction."
            ])
        }
        let ref = positional[0]
        let direction = positional[1]
        let pages = max(1, parseNamedOption(commandArgs, key: "--pages").flatMap(Int.init) ?? 1)
        guard scrollActionName(for: direction) != nil else {
            throw NSError(domain: "desktop_automation", code: 22, userInfo: [
                NSLocalizedDescriptionKey: "scroll direction must be up, down, left, or right."
            ])
        }
        let (snapshot, target, _, resolved) = try actionCandidate(
            statePath: options.statePath,
            targetId: ref,
            raise: options.raise
        )
        let scrollResult = withUnifiedActionOverlay(
            enabled: overlayEnabled(options),
            quickGlide: options.quickGlide,
            statePath: options.statePath,
            snapshot: snapshot,
            target: target,
            frame: resolved.candidate.frame,
            interactionKind: "scroll"
        ) {
            performScroll(
                candidate: resolved.candidate,
                direction: direction,
                pages: pages,
                snapshot: snapshot
            )
        }
        guard let (usedAction, scrollWarnings, scrollDispatch) = scrollResult else {
            var warnings = resolved.warnings
            if !resolved.candidate.actions.isEmpty {
                warnings.append("Available actions: \(resolved.candidate.actions.joined(separator: ", "))")
            }
            throw failureWithScreenshot(
                "Failed to scroll \(ref) \(direction).",
                statePath: options.statePath,
                target: target,
                candidate: resolved.candidate,
                warnings: warnings,
                captureDiagnosticScreenshot: options.captureScreenshot
            )
        }
        var warnings = resolved.warnings
        warnings.append(contentsOf: scrollWarnings)
        let (refreshedSnapshot, refreshWarnings, settle, receipt) = try refreshSnapshotAfterAction(
            options: options,
            snapshot: snapshot,
            target: target,
            action: "scroll",
            dispatch: scrollDispatch,
            visualContextNeeded: scrollDispatch == .perPid || !resolved.warnings.isEmpty
        )
        warnings.append(contentsOf: refreshWarnings)
        let pageSummary = pages == 1 ? "1 page" : "\(pages) pages"
        return commandResult(
            actionSuccessPayload(
                action: "scroll",
                ref: ref,
                message: "Scrolled \(ref) \(normalized(direction)) by \(pageSummary).",
                matchedRef: ref,
                usedAction: usedAction,
                warnings: warnings,
                refreshedSnapshot: refreshedSnapshot,
                settle: settle,
                receipt: receipt
            )
        )
    case "click-point":
        let options = try actionOptions(from: commandArgs)
        let positional = positionalArguments(commandArgs)
        guard positional.count >= 2,
              let x = Double(positional[0]),
              let y = Double(positional[1]) else {
            throw NSError(domain: "desktop_automation", code: 13, userInfo: [
                NSLocalizedDescriptionKey: "click-point requires x and y."
            ])
        }
        let clickCount = max(
            1,
            parseNamedOption(commandArgs, key: "--click-count").flatMap(Int.init) ?? 1
        )
        let buttonToken = parseNamedOption(commandArgs, key: "--mouse-button")?.lowercased() ?? "left"
        let mouseButton: CGMouseButton
        switch buttonToken {
        case "right": mouseButton = .right
        case "middle": mouseButton = .center
        case "left", "": mouseButton = .left
        default:
            throw NSError(domain: "desktop_automation", code: 25, userInfo: [
                NSLocalizedDescriptionKey:
                    "click-point --mouse-button must be left, right, or middle (got \(buttonToken))."
            ])
        }
        let (snapshot, target) = stateContext(for: options.statePath)
        guard let snapshot, let target else {
            throw failure("click-point requires a valid target app context.")
        }
        try prepareTargetForAction(target, statePath: options.statePath, raise: options.raise)
        try ensureSafeActionContext(snapshot: snapshot, target: target)
        let point = CGPoint(x: x, y: y)
        if snapshot.requestedWindowId != nil {
            guard let window = windowForInput(snapshot, at: point),
                  let hit = hitTestCandidate(at: point, target: target, windowTitle: snapshot.windowTitle),
                  clickMatchesSurface(hit.element, window: window, snapshot: snapshot) else {
                throw failure("Cannot verify the requested window at this point. Use a named control or observe again.")
            }
            try ensureSafeActionContext(snapshot: snapshot, target: target, candidate: hit.element)
        }
        let (clicked, usedAction, dispatch) = withUnifiedActionOverlay(
            enabled: overlayEnabled(options),
            quickGlide: options.quickGlide,
            statePath: options.statePath,
            snapshot: snapshot,
            target: target,
            frame: nil,
            cursorPoint: point,
            interactionKind: "click-point"
        ) {
            performPointClick(
                at: point,
                snapshot: snapshot,
                target: target,
                clickCount: clickCount,
                button: mouseButton,
                raise: options.raise,
                allowGlobalFallback: options.allowHid
            )
        }
        guard clicked else {
            throw failureWithScreenshot(
                usedAction == "unconfirmed" ? "The app did not confirm the press. Check its state before retrying." : "Failed to send pointer click.",
                statePath: options.statePath,
                target: target,
                warnings: options.raise && options.allowHid
                    ? ["Explicit foreground click dispatch failed."]
                    : ["Targeted AX/per-pid click failed; global HID fallback was not attempted."],
                captureDiagnosticScreenshot: options.captureScreenshot
            )
        }
        guard let dispatch else {
            throw failure("Pointer click succeeded without a dispatch route.")
        }
        var warnings: [String] = []
        if usedAction == "global-coordinate-fallback" || usedAction == "system-events" {
            warnings.append("Global click injection can interfere with active user input.")
        }
        let (refreshedSnapshot, refreshWarnings, settle, receipt) = try refreshSnapshotAfterAction(
            options: options,
            snapshot: snapshot,
            target: target,
            action: "click-point",
            dispatch: dispatch,
            visualContextNeeded: true
        )
        warnings.append(contentsOf: refreshWarnings)
        return commandResult(
            actionSuccessPayload(
                action: "click-point",
                ref: nil,
                message: "Clicked point (\(x), \(y)).",
                matchedRef: nil,
                usedAction: usedAction ?? "coordinate",
                warnings: warnings,
                refreshedSnapshot: refreshedSnapshot,
                settle: settle,
                receipt: receipt
            )
        )
    case "drag":
        let options = try actionOptions(from: commandArgs)
        guard options.allowHid else {
            throw NSError(domain: "desktop_automation", code: 23, userInfo: [
                NSLocalizedDescriptionKey:
                    "drag requires --allow-hid or STELLA_COMPUTER_ALLOW_HID=1."
            ])
        }
        let positional = positionalArguments(commandArgs)
        guard (4...800).contains(positional.count), positional.count.isMultiple(of: 2) else {
            throw failure("drag requires 2–400 x y pairs.")
        }
        let points = try stride(from: 0, to: positional.count, by: 2).map { index -> CGPoint in
            guard let x = Double(positional[index]), let y = Double(positional[index + 1]),
                  x.isFinite, y.isFinite else { throw failure("drag coordinates must be finite.") }
            return CGPoint(x: x, y: y)
        }
        let (snapshot, target) = stateContext(for: options.statePath)
        guard let snapshot, let target else {
            throw failure("drag requires a valid target app context.")
        }
        try prepareTargetForAction(target, statePath: options.statePath, raise: options.raise, requiresActiveWindow: true)
        try ensureSafeActionContext(snapshot: snapshot, target: target)
        let dragStart = points[0], dragEnd = points[points.count - 1]
        let dragDispatch = withUnifiedActionOverlay(
            enabled: overlayEnabled(options),
            quickGlide: options.quickGlide,
            statePath: options.statePath,
            snapshot: snapshot,
            target: target,
            frame: nil,
            cursorPoint: dragStart,
            interactionKind: "drag"
        ) {
            postDrag(
                points: points,
                target: target,
                snapshot: snapshot,
                raise: options.raise
            )
        }
        guard let dragDispatch else {
            throw failureWithScreenshot(
                "Failed to send pointer drag.",
                statePath: options.statePath,
                target: target,
                warnings: options.raise
                    ? ["Explicit foreground drag dispatch failed."]
                    : ["Targeted per-pid drag failed; global HID fallback was not attempted."],
                captureDiagnosticScreenshot: options.captureScreenshot
            )
        }
        var warnings: [String] = []
        if dragDispatch.dispatch == .globalHid {
            warnings.append("Global drag injection can interfere with active user input.")
        }
        let (refreshedSnapshot, refreshWarnings, settle, receipt) = try refreshSnapshotAfterAction(
            options: options,
            snapshot: snapshot,
            target: target,
            action: "drag",
            dispatch: dragDispatch.dispatch,
            visualContextNeeded: true
        )
        warnings.append(contentsOf: refreshWarnings)
        return commandResult(
            actionSuccessPayload(
                action: "drag",
                ref: nil,
                message: "Dragged pointer from \(dragStart) to \(dragEnd).",
                matchedRef: nil,
                usedAction: dragDispatch.usedAction,
                warnings: warnings,
                refreshedSnapshot: refreshedSnapshot,
                settle: settle,
                receipt: receipt
            )
        )
    case "drag-element":
        let options = try actionOptions(from: commandArgs)
        guard options.raise else {
            throw failure(
                "drag-element uses a global NSDraggingSession and requires explicit --raise. "
                + "No-raise drag is restricted to targeted per-pid delivery."
            )
        }
        guard options.allowHid else {
            throw NSError(domain: "desktop_automation", code: 41, userInfo: [
                NSLocalizedDescriptionKey:
                    "drag-element requires --allow-hid or STELLA_COMPUTER_ALLOW_HID=1 because it moves the user's cursor."
            ])
        }
        let positional = positionalArguments(commandArgs)
        guard let sourceRef = positional.first else {
            throw NSError(domain: "desktop_automation", code: 42, userInfo: [
                NSLocalizedDescriptionKey: "drag-element requires a source ref."
            ])
        }
        let dragType = parseNamedOption(commandArgs, key: "--type")
        let opMask = parseDragOperation(parseNamedOption(commandArgs, key: "--operation"))

        let (snapshot, target, _, sourceResolved) = try actionCandidate(
            statePath: options.statePath,
            targetId: sourceRef,
            raise: options.raise
        )
        guard let sourceFrame = sourceResolved.candidate.frame else {
            throw failureWithScreenshot(
                "Source ref \(sourceRef) has no frame; cannot drag from it.",
                statePath: options.statePath,
                target: target,
                candidate: sourceResolved.candidate,
                warnings: sourceResolved.warnings,
                captureDiagnosticScreenshot: options.captureScreenshot
            )
        }
        let fromPoint = frameCenter(sourceFrame)

        var toPoint: CGPoint? = nil
        var destDescription = ""
        if positional.count >= 3,
           let toX = Double(positional[1]),
           let toY = Double(positional[2]) {
            toPoint = CGPoint(x: toX, y: toY)
            destDescription = "(\(toX), \(toY))"
        } else if positional.count >= 2 {
            let destRef = positional[1]
            let (_, _, _, destResolved) = try actionCandidate(
                statePath: options.statePath,
                targetId: destRef,
                raise: options.raise
            )
            guard let destFrame = destResolved.candidate.frame else {
                throw failureWithScreenshot(
                    "Destination ref \(destRef) has no frame; cannot drag to it.",
                    statePath: options.statePath,
                    target: target,
                    candidate: destResolved.candidate,
                    warnings: destResolved.warnings,
                    captureDiagnosticScreenshot: options.captureScreenshot
                )
            }
            toPoint = frameCenter(destFrame)
            destDescription = destRef
        } else if let toRef = parseNamedOption(commandArgs, key: "--to-ref") {
            let (_, _, _, destResolved) = try actionCandidate(
                statePath: options.statePath,
                targetId: toRef,
                raise: options.raise
            )
            guard let destFrame = destResolved.candidate.frame else {
                throw failureWithScreenshot(
                    "Destination ref \(toRef) has no frame; cannot drag to it.",
                    statePath: options.statePath,
                    target: target,
                    candidate: destResolved.candidate,
                    warnings: destResolved.warnings,
                    captureDiagnosticScreenshot: options.captureScreenshot
                )
            }
            toPoint = frameCenter(destFrame)
            destDescription = toRef
        } else if let toX = parseNamedOption(commandArgs, key: "--to-x").flatMap(Double.init),
                  let toY = parseNamedOption(commandArgs, key: "--to-y").flatMap(Double.init) {
            toPoint = CGPoint(x: toX, y: toY)
            destDescription = "(\(toX), \(toY))"
        }

        guard let toPoint else {
            throw NSError(domain: "desktop_automation", code: 43, userInfo: [
                NSLocalizedDescriptionKey:
                    "drag-element requires a destination: pass another ref, two coords (x y), or --to-ref / --to-x --to-y."
            ])
        }

        guard let (items, usedKind) = pasteboardItemsForCandidate(
            sourceResolved.candidate,
            explicitType: dragType
        ) else {
            throw failureWithScreenshot(
                "drag-element could not extract a pasteboard payload from \(sourceRef). The element exposes no AXURL or text value to drag. Use the raw `drag` command for coordinate-only drags.",
                statePath: options.statePath,
                target: target,
                candidate: sourceResolved.candidate,
                warnings: sourceResolved.warnings,
                captureDiagnosticScreenshot: options.captureScreenshot
            )
        }

        let (ok, dragErr) = performNSDragSession(
            items: items,
            fromScreen: fromPoint,
            toScreen: toPoint,
            operation: opMask
        )
        if !ok {
            throw failureWithScreenshot(
                "NSDraggingSession from \(sourceRef) to \(destDescription) failed: \(dragErr ?? "unknown error").",
                statePath: options.statePath,
                target: target,
                candidate: sourceResolved.candidate,
                warnings: sourceResolved.warnings,
                captureDiagnosticScreenshot: options.captureScreenshot
            )
        }
        var warnings = sourceResolved.warnings
        warnings.append("Content drag uses real NSDraggingSession: the destination app sees a typed drop, but the user's cursor does move during the drag.")
        let (refreshedSnapshot, refreshWarnings, settle, receipt) = try refreshSnapshotAfterAction(
            options: options,
            snapshot: snapshot,
            target: target,
            action: "drag-element",
            dispatch: .appKit,
            visualContextNeeded: true
        )
        warnings.append(contentsOf: refreshWarnings)
        return commandResult(
            actionSuccessPayload(
                action: "drag-element",
                ref: sourceRef,
                message: "Dragged \(sourceRef) (\(usedKind)) to \(destDescription).",
                matchedRef: sourceRef,
                usedAction: "NSDraggingSession:\(usedKind)",
                warnings: warnings,
                refreshedSnapshot: refreshedSnapshot,
                settle: settle,
                receipt: receipt
            )
        )
    case "type":
        let options = try actionOptions(from: commandArgs)
        guard options.allowHid else {
            throw NSError(domain: "desktop_automation", code: 14, userInfo: [
                NSLocalizedDescriptionKey:
                    "type requires --allow-hid or STELLA_COMPUTER_ALLOW_HID=1."
            ])
        }
        let positional = positionalArguments(commandArgs)
        guard let text = positional.first else {
            throw NSError(domain: "desktop_automation", code: 15, userInfo: [
                NSLocalizedDescriptionKey: "type requires text."
            ])
        }
        let (snapshot, target) = stateContext(for: options.statePath)
        guard let snapshot, let target else {
            throw failure("type requires a valid target app context.")
        }
        try prepareTargetForAction(target, statePath: options.statePath, raise: options.raise, requiresActiveWindow: true)
        try ensureSafeActionContext(snapshot: snapshot, target: target)
        guard let typeDispatch = postUnicodeText(text, target: target, raise: options.raise) else {
            throw failureWithScreenshot(
                "Failed to type text.",
                statePath: options.statePath,
                target: target,
                warnings: options.raise
                    ? ["Explicit foreground typing dispatch failed."]
                    : ["Targeted per-pid typing failed; global HID fallback was not attempted."],
                captureDiagnosticScreenshot: options.captureScreenshot
            )
        }
        var warnings = [
            typeDispatch.dispatch != .perPid
                ? "Typed input used explicit foreground dispatch."
                : "Typed input was dispatched directly to the target pid."
        ]
        let (refreshedSnapshot, refreshWarnings, settle, receipt) = try refreshSnapshotAfterAction(
            options: options,
            snapshot: snapshot,
            target: target,
            action: "type",
            dispatch: typeDispatch.dispatch,
            visualContextNeeded: true
        )
        warnings.append(contentsOf: refreshWarnings)
        return commandResult(
            actionSuccessPayload(
                action: "type",
                ref: nil,
                message: "Typed text.",
                matchedRef: nil,
                usedAction: typeDispatch.usedAction,
                warnings: warnings,
                refreshedSnapshot: refreshedSnapshot,
                settle: settle,
                receipt: receipt
            )
        )
    case "press":
        let options = try actionOptions(from: commandArgs)
        guard options.allowHid else {
            throw NSError(domain: "desktop_automation", code: 16, userInfo: [
                NSLocalizedDescriptionKey:
                    "press requires --allow-hid or STELLA_COMPUTER_ALLOW_HID=1."
            ])
        }
        let positional = positionalArguments(commandArgs)
        guard let keySpec = positional.first else {
            throw NSError(domain: "desktop_automation", code: 17, userInfo: [
                NSLocalizedDescriptionKey: "press requires a key."
            ])
        }
        let (snapshot, target) = stateContext(for: options.statePath)
        guard let snapshot, let target else {
            throw failure("press requires a valid target app context.")
        }
        try prepareTargetForAction(target, statePath: options.statePath, raise: options.raise, requiresActiveWindow: true)
        try ensureSafeActionContext(snapshot: snapshot, target: target)
        guard let keyDispatch = pressModalDialogButton(for: keySpec, target: target, snapshot: snapshot)
            ?? postKeyChord(keySpec, target: target, raise: options.raise) else {
            throw failureWithScreenshot(
                keyChordProblem(keySpec) ?? "Failed to send key press '\(keySpec)'.",
                statePath: options.statePath,
                target: target,
                warnings: options.raise
                    ? ["Explicit foreground key dispatch failed."]
                    : ["Targeted per-pid key dispatch failed; global HID fallback was not attempted."],
                captureDiagnosticScreenshot: options.captureScreenshot
            )
        }
        var warnings = [
            keyDispatch.dispatch != .perPid
                ? "Key press used explicit foreground dispatch."
                : "Key press was dispatched directly to the target pid."
        ]
        let (refreshedSnapshot, refreshWarnings, settle, receipt) = try refreshSnapshotAfterAction(
            options: options,
            snapshot: snapshot,
            target: target,
            action: "press",
            dispatch: keyDispatch.dispatch,
            visualContextNeeded: true
        )
        warnings.append(contentsOf: refreshWarnings)
        return commandResult(
            actionSuccessPayload(
                action: "press",
                ref: nil,
                message: "Sent key press \(keySpec).",
                matchedRef: nil,
                usedAction: keyDispatch.usedAction,
                warnings: warnings,
                refreshedSnapshot: refreshedSnapshot,
                settle: settle,
                receipt: receipt
            )
        )
    default:
        throw NSError(domain: "desktop_automation", code: 19, userInfo: [
            NSLocalizedDescriptionKey: "Unknown command: \(command)"
        ])
    }
}

func executeCommand(args: [String]) -> CommandExecutionResult {
    let actionCommands: Set<String> = [
        "click", "fill", "select-text", "focus", "secondary-action",
        "perform-secondary-action", "scroll", "click-point", "drag",
        "drag-element", "type", "press",
    ]
    let isSynthesizedAction = args.first.map(actionCommands.contains) == true
    if isSynthesizedAction {
        SyntheticAppFocusEnforcer.shared.beginSynthesizedAction()
    }
    defer {
        if isSynthesizedAction {
            SyntheticAppFocusEnforcer.shared.endSynthesizedAction()
        }
    }
    do {
        return try executeCommandInternal(args: args)
    } catch let failure as DesktopAutomationFailure {
        return commandResult(
            ErrorPayload(
                ok: false,
                error: failure.message,
                warnings: failure.warnings,
                screenshot: failure.screenshot,
                screenshotPath: failure.screenshotPath
            ),
            code: 1
        )
    } catch {
        return commandResult(
            ErrorPayload(
                ok: false,
                error: error.localizedDescription,
                warnings: [],
                screenshot: nil,
                screenshotPath: nil
            ),
            code: 1
        )
    }
}

let lockedUseSocketPath = "/tmp/com.stella.app.LockedComputerUse/Authorization.sock"
let lockedUseDefaultLeaseDurationMs: Int64 = 30_000
let lockedUseUnlockTriggerKeyCode: CGKeyCode = 36

func nowUnixMs() -> Int64 {
    Int64(Date().timeIntervalSince1970 * 1000)
}

func screenIsLocked() -> Bool {
    guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else {
        return false
    }
    if let locked = session["CGSSessionScreenIsLocked"] as? Bool {
        return locked
    }
    if let locked = session["CGSSessionScreenIsLocked"] as? Int {
        return locked != 0
    }
    return false
}

func postUnlockTriggerKey() {
    guard let source = CGEventSource(stateID: .hidSystemState) else { return }
    source.setLocalEventsFilterDuringSuppressionState(
        [.permitLocalMouseEvents, .permitSystemDefinedEvents, .permitLocalKeyboardEvents],
        state: .eventSuppressionStateSuppressionInterval
    )
    let down = CGEvent(keyboardEventSource: source, virtualKey: lockedUseUnlockTriggerKeyCode, keyDown: true)
    let up = CGEvent(keyboardEventSource: source, virtualKey: lockedUseUnlockTriggerKeyCode, keyDown: false)
    down?.post(tap: .cghidEventTap)
    up?.post(tap: .cghidEventTap)
}

func relockMac() {
    let process = Process()
    process.executableURL = URL(
        fileURLWithPath:
            "/System/Library/CoreServices/Menu Extras/User.menu/Contents/Resources/CGSession"
    )
    process.arguments = ["-suspend"]
    try? process.run()
}

final class LockedUseCoverWindow: NSPanel {
    init(screen: NSScreen) {
        super.init(
            contentRect: screen.frame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        isOpaque = true
        backgroundColor = .black
        hasShadow = false
        ignoresMouseEvents = false
        level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.screenSaverWindow)) + 1)
        collectionBehavior = [
            .canJoinAllSpaces,
            .fullScreenAuxiliary,
            .ignoresCycle,
            .stationary,
        ]
        isMovableByWindowBackground = false
        isReleasedWhenClosed = false
        setFrame(screen.frame, display: false)
    }

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

final class LockedUseGuardianOverlay {
    private var windows: [LockedUseCoverWindow] = []

    func show() {
        guard tryBootstrapAppKit() else { return }
        if !windows.isEmpty {
            return
        }
        windows = NSScreen.screens.map { screen in
            let window = LockedUseCoverWindow(screen: screen)
            window.orderFrontRegardless()
            return window
        }
    }

    func hide() {
        for window in windows {
            window.orderOut(nil)
        }
        windows = []
    }
}

final class LockedUsePhysicalInputMonitor {
    private var eventTap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?
    private let onPhysicalInput: (CGEventType, Int64) -> Void

    init(onPhysicalInput: @escaping (CGEventType, Int64) -> Void) {
        self.onPhysicalInput = onPhysicalInput
    }

    func start() -> Bool {
        if eventTap != nil {
            return true
        }
        let monitoredEventTypes: [CGEventType] = [
            .keyDown,
            .flagsChanged,
            .leftMouseDown,
            .rightMouseDown,
            .otherMouseDown,
            .mouseMoved,
            .leftMouseDragged,
            .rightMouseDragged,
            .otherMouseDragged,
            .scrollWheel,
        ]
        let mask = monitoredEventTypes.reduce(CGEventMask(0)) { result, eventType in
            result | (CGEventMask(1) << CGEventMask(eventType.rawValue))
        }

        let refcon = Unmanaged.passUnretained(self).toOpaque()
        guard let tap = CGEvent.tapCreate(
            tap: .cghidEventTap,
            place: .headInsertEventTap,
            options: .listenOnly,
            eventsOfInterest: mask,
            callback: { _, type, event, refcon in
                guard let refcon else {
                    return Unmanaged.passUnretained(event)
                }
                let monitor = Unmanaged<LockedUsePhysicalInputMonitor>
                    .fromOpaque(refcon)
                    .takeUnretainedValue()
                let sourcePid = event.getIntegerValueField(.eventSourceUnixProcessID)
                if sourcePid != Int64(getpid()) {
                    monitor.onPhysicalInput(type, sourcePid)
                }
                return Unmanaged.passUnretained(event)
            },
            userInfo: refcon
        ) else {
            trace("locked-use:physical-input-monitor-unavailable")
            return false
        }

        eventTap = tap
        runLoopSource = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        if let runLoopSource {
            CFRunLoopAddSource(CFRunLoopGetMain(), runLoopSource, .commonModes)
        }
        CGEvent.tapEnable(tap: tap, enable: true)
        trace("locked-use:physical-input-monitor-started")
        return true
    }

    func stop() {
        if let eventTap {
            CGEvent.tapEnable(tap: eventTap, enable: false)
        }
        if let runLoopSource {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), runLoopSource, .commonModes)
        }
        eventTap = nil
        runLoopSource = nil
    }
}

final class LockedUseAuthorizationServer {
    private let stateDir: String
    private let socketPath: String
    private let serverQueue = DispatchQueue(label: "stella.locked-use.authorization-server")
    private var listeningFD: Int32 = -1

    init(stateDir: String, socketPath: String = lockedUseSocketPath) {
        self.stateDir = stateDir
        self.socketPath = socketPath
    }

    func start() {
        if listeningFD >= 0 {
            return
        }
        do {
            try FileManager.default.createDirectory(
                at: URL(fileURLWithPath: socketPath).deletingLastPathComponent(),
                withIntermediateDirectories: true,
                attributes: nil
            )
            if FileManager.default.fileExists(atPath: socketPath) {
                if Self.socketAcceptsConnection(socketPath) {
                    trace("locked-use:authorization-server-already-running path=\(socketPath)")
                    return
                }
                try? FileManager.default.removeItem(atPath: socketPath)
            }
            listeningFD = try makeListeningSocket(at: socketPath)
            serverQueue.async { [weak self] in
                self?.acceptLoop()
            }
            trace("locked-use:authorization-server-started path=\(socketPath)")
        } catch {
            listeningFD = -1
            trace("locked-use:authorization-server-unavailable error=\(error.localizedDescription)")
        }
    }

    private static func socketAcceptsConnection(_ path: String) -> Bool {
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { close(fd) }

        var address = sockaddr_un()
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        address.sun_family = sa_family_t(AF_UNIX)
        let maxPathLength = MemoryLayout.size(ofValue: address.sun_path)
        let utf8Path = path.utf8CString
        guard utf8Path.count <= maxPathLength else {
            return false
        }
        withUnsafeMutablePointer(to: &address.sun_path) { pointer in
            let buffer = UnsafeMutableRawPointer(pointer).assumingMemoryBound(to: CChar.self)
            buffer.initialize(repeating: 0, count: maxPathLength)
            _ = utf8Path.withUnsafeBufferPointer { chars in
                strncpy(buffer, chars.baseAddress, maxPathLength - 1)
            }
        }
        let addressLength = socklen_t(address.sun_len)
        let result = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(fd, $0, addressLength)
            }
        }
        return result == 0
    }

    private func acceptLoop() {
        while true {
            let clientFD = accept(listeningFD, nil, nil)
            if clientFD < 0 {
                if errno == EINTR {
                    continue
                }
                return
            }
            handleClient(clientFD)
        }
    }

    private func handleClient(_ clientFD: Int32) {
        defer {
            close(clientFD)
        }
        _ = readSocketData(from: clientFD)
        let allowed = consumeAuthorizationAttempt()
        let response = allowed ? "allow\n" : "deny\n"
        _ = response.withCString { pointer in
            write(clientFD, pointer, strlen(pointer))
        }
    }

    private func consumeAuthorizationAttempt() -> Bool {
        let leasePath = LockedUseCoordinator.leasePath(in: stateDir)
        guard var lease = LockedUseCoordinator.readLease(at: leasePath) else {
            return false
        }
        let now = nowUnixMs()
        guard lease.enabled,
              !lease.suppressedUntilManualUnlock,
              lease.expiresAtUnixMs >= now,
              lease.consumedAtUnixMs == nil else {
            return false
        }
        lease.consumedAtUnixMs = now
        lease.updatedAtUnixMs = now
        LockedUseCoordinator.writeLease(lease, to: leasePath)
        trace("locked-use:authorization-consumed lease=\(lease.leaseId)")
        return true
    }
}

final class LockedUseCoordinator {
    private let stateDir: String
    private let sessionId: String
    private let authorizationServer: LockedUseAuthorizationServer
    private let guardian = LockedUseGuardianOverlay()
    private lazy var physicalInputMonitor = LockedUsePhysicalInputMonitor { [weak self] type, sourcePid in
        self?.handlePhysicalInput(type: type, sourcePid: sourcePid)
    }

    init(stateDir: String, sessionId: String) {
        self.stateDir = stateDir
        self.sessionId = sessionId
        authorizationServer = LockedUseAuthorizationServer(stateDir: stateDir)
    }

    static func lockedUseDir(in stateDir: String) -> String {
        URL(fileURLWithPath: stateDir).appendingPathComponent("locked-use").path
    }

    static func leasePath(in stateDir: String) -> String {
        URL(fileURLWithPath: lockedUseDir(in: stateDir)).appendingPathComponent("lease.json").path
    }

    static func readLease(at path: String) -> LockedUseLease? {
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: path)) else {
            return nil
        }
        return try? JSONDecoder().decode(LockedUseLease.self, from: data)
    }

    static func writeLease(_ lease: LockedUseLease, to path: String) {
        do {
            let url = URL(fileURLWithPath: path)
            try FileManager.default.createDirectory(
                at: url.deletingLastPathComponent(),
                withIntermediateDirectories: true,
                attributes: nil
            )
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
            try encoder.encode(lease).write(to: url, options: .atomic)
        } catch {
            trace("locked-use:write-lease-failed error=\(error.localizedDescription)")
        }
    }

    func start() {
        authorizationServer.start()
    }

    func begin(durationMs: Int64) -> LockedUsePayload {
        let locked = screenIsLocked()
        let leasePath = Self.leasePath(in: stateDir)
        var existing = Self.readLease(at: leasePath)
        if existing?.suppressedUntilManualUnlock == true && !locked {
            existing?.suppressedUntilManualUnlock = false
            existing?.updatedAtUnixMs = nowUnixMs()
            if let existing {
                Self.writeLease(existing, to: leasePath)
            }
        }

        if existing?.suppressedUntilManualUnlock == true && locked {
            return LockedUsePayload(
                ok: false,
                enabled: true,
                installed: nil,
                active: false,
                locked: locked,
                suppressedUntilManualUnlock: true,
                message: "Locked computer use is paused because local physical input was detected. Unlock the Mac manually before Stella tries again.",
                warnings: []
            )
        }

        let now = nowUnixMs()
        let lease = LockedUseLease(
            enabled: true,
            leaseId: UUID().uuidString,
            sessionId: sessionId,
            expiresAtUnixMs: now + max(1_000, durationMs),
            consumedAtUnixMs: nil,
            suppressedUntilManualUnlock: false,
            lastPhysicalInputAtUnixMs: existing?.lastPhysicalInputAtUnixMs,
            updatedAtUnixMs: now
        )
        Self.writeLease(lease, to: leasePath)

        if locked {
            guardian.show()
            guard physicalInputMonitor.start() else {
                var deniedLease = lease
                deniedLease.expiresAtUnixMs = nowUnixMs()
                deniedLease.updatedAtUnixMs = nowUnixMs()
                Self.writeLease(deniedLease, to: leasePath)
                guardian.hide()
                return LockedUsePayload(
                    ok: false,
                    enabled: true,
                    installed: nil,
                    active: false,
                    locked: locked,
                    suppressedUntilManualUnlock: false,
                    message: "Locked computer use needs local input monitoring before Stella can unlock safely.",
                    warnings: []
                )
            }
            postUnlockTriggerKey()
        }

        return LockedUsePayload(
            ok: true,
            enabled: true,
            installed: nil,
            active: true,
            locked: locked,
            suppressedUntilManualUnlock: false,
            message: locked
                ? "Locked computer use authorization lease opened."
                : "Locked computer use lease prepared; Mac is currently unlocked.",
            warnings: []
        )
    }

    func end() -> LockedUsePayload {
        let leasePath = Self.leasePath(in: stateDir)
        if var lease = Self.readLease(at: leasePath) {
            lease.expiresAtUnixMs = min(lease.expiresAtUnixMs, nowUnixMs())
            lease.updatedAtUnixMs = nowUnixMs()
            Self.writeLease(lease, to: leasePath)
        }
        guardian.hide()
        physicalInputMonitor.stop()
        return status(message: "Locked computer use lease closed.")
    }

    var holdsActiveLease: Bool {
        guard let lease = Self.readLease(at: Self.leasePath(in: stateDir)) else { return false }
        return lease.expiresAtUnixMs >= nowUnixMs() && lease.consumedAtUnixMs == nil
    }

    func status(message: String = "Locked computer use daemon status.") -> LockedUsePayload {
        let lease = Self.readLease(at: Self.leasePath(in: stateDir))
        let now = nowUnixMs()
        return LockedUsePayload(
            ok: true,
            enabled: lease?.enabled == true,
            installed: nil,
            active: (lease?.expiresAtUnixMs ?? 0) >= now && lease?.consumedAtUnixMs == nil,
            locked: screenIsLocked(),
            suppressedUntilManualUnlock: lease?.suppressedUntilManualUnlock == true,
            message: message,
            warnings: []
        )
    }

    private func handlePhysicalInput(type: CGEventType, sourcePid: Int64) {
        trace("locked-use:physical-input type=\(type.rawValue) sourcePid=\(sourcePid)")
        let leasePath = Self.leasePath(in: stateDir)
        var lease = Self.readLease(at: leasePath) ?? LockedUseLease(
            enabled: true,
            leaseId: UUID().uuidString,
            sessionId: sessionId,
            expiresAtUnixMs: nowUnixMs(),
            consumedAtUnixMs: nil,
            suppressedUntilManualUnlock: false,
            lastPhysicalInputAtUnixMs: nil,
            updatedAtUnixMs: nowUnixMs()
        )
        lease.expiresAtUnixMs = nowUnixMs()
        lease.suppressedUntilManualUnlock = true
        lease.lastPhysicalInputAtUnixMs = nowUnixMs()
        lease.updatedAtUnixMs = nowUnixMs()
        Self.writeLease(lease, to: leasePath)
        relockMac()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { [weak self] in
            self?.guardian.hide()
            self?.physicalInputMonitor.stop()
        }
    }
}

var currentLockedUseCoordinator: LockedUseCoordinator?

struct AutomationDaemonOptions {
    let socketPath: String
    let pidFile: String
}

func automationDaemonOptions(from args: [String]) throws -> AutomationDaemonOptions {
    guard let socketPath = parseNamedOption(args, key: "--socket-path"),
          let pidFile = parseNamedOption(args, key: "--pid-file") else {
        throw NSError(domain: "desktop_automation_daemon", code: 1, userInfo: [
            NSLocalizedDescriptionKey:
                "desktop_automation daemon requires --socket-path and --pid-file."
        ])
    }
    return AutomationDaemonOptions(
        socketPath: socketPath,
        pidFile: pidFile
    )
}

func writeTextAtomic(_ text: String, to path: String) throws {
    let url = URL(fileURLWithPath: path)
    try FileManager.default.createDirectory(
        at: url.deletingLastPathComponent(),
        withIntermediateDirectories: true,
        attributes: nil
    )
    guard let data = text.data(using: .utf8) else {
        throw NSError(domain: "desktop_automation_daemon", code: 4, userInfo: [
            NSLocalizedDescriptionKey: "Failed to encode daemon file contents."
        ])
    }
    try data.write(to: url, options: .atomic)
}

func typedProtocolFailure(
    _ code: String,
    _ message: String,
    details: JSONValue? = nil
) -> TypedDaemonProtocolFailure {
    TypedDaemonProtocolFailure(code: code, message: message, details: details)
}

func jsonObject(from data: Data) -> [String: Any]? {
    (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
}

func containsArgvField(_ value: Any) -> Bool {
    if let object = value as? [String: Any] {
        if object.keys.contains("argv") { return true }
        return object.values.contains(where: containsArgvField)
    }
    if let array = value as? [Any] {
        return array.contains(where: containsArgvField)
    }
    return false
}

func validateTypedObjectKeys(
    _ object: [String: Any],
    allowed: Set<String>,
    path: String
) throws {
    let unexpected = Set(object.keys).subtracting(allowed).sorted()
    guard unexpected.isEmpty else {
        throw typedProtocolFailure(
            "unknown_field",
            "Unknown field(s) at \(path): \(unexpected.joined(separator: ", "))."
        )
    }
}

func validateTypedWireShape(_ object: [String: Any]) throws {
    try validateTypedObjectKeys(
        object,
        allowed: ["schemaVersion", "protocolVersion", "seq", "operation"],
        path: "request"
    )
    guard let operation = object["operation"] as? [String: Any] else {
        throw typedProtocolFailure("invalid_request", "request.operation must be an object.")
    }
    try validateTypedOperationWireShape(operation, path: "operation")
}

func validateTypedOperationWireShape(
    _ operation: [String: Any],
    path: String
) throws {
    try validateTypedObjectKeys(
        operation,
        allowed: ["type", "target", "state", "action", "precondition", "operations", "durationMs"],
        path: path
    )
    if let target = operation["target"] as? [String: Any] {
        try validateTypedObjectKeys(
            target,
            allowed: ["pid", "appName", "bundleId"],
            path: "\(path).target"
        )
    }
    if let state = operation["state"] as? [String: Any] {
        try validateTypedObjectKeys(
            state,
            allowed: [
                "path", "sessionId", "maxDepth", "maxNodes", "screenshotPath",
                "screenshotPolicy", "inlineScreenshot", "allWindows", "vision", "raise", "expandSurfaces", "windowId",
            ],
            path: "\(path).state"
        )
    }
    if let action = operation["action"] as? [String: Any] {
        try validateTypedObjectKeys(
            action,
            allowed: [
                "kind", "ref", "text", "name", "key", "direction", "selection",
                "prefix", "suffix", "mouseButton", "clickCount", "pages", "x", "y",
                "fromX", "fromY", "via", "toX", "toY", "toRef", "dragType",
                "dragOperation", "options",
            ],
            path: "\(path).action"
        )
        if let options = action["options"] as? [String: Any] {
            try validateTypedObjectKeys(
                options,
                allowed: [
                    "allowHid", "coordinateFallback", "raise", "showOverlay",
                    "deferObservation", "quickGlide",
                ],
                path: "\(path).action.options"
            )
        }
    }
    if let precondition = operation["precondition"] as? [String: Any] {
        try validateTypedObjectKeys(
            precondition,
            allowed: [
                "observedStateId", "observedVisualStateId", "targetPid",
                "targetBundleId", "windowId", "windowTitle", "windowFrame",
                "observerRevision", "materializedRevision", "visualTreeRevision",
                "screenshotWidthPx", "screenshotHeightPx",
            ],
            path: "\(path).precondition"
        )
        if let frame = precondition["windowFrame"] as? [String: Any] {
            try validateTypedObjectKeys(
                frame,
                allowed: ["x", "y", "width", "height"],
                path: "\(path).precondition.windowFrame"
            )
        }
    }
    if let operations = operation["operations"] as? [Any] {
        for (index, child) in operations.enumerated() {
            guard let child = child as? [String: Any] else {
                throw typedProtocolFailure(
                    "invalid_batch",
                    "\(path).operations[\(index)] must be an object."
                )
            }
            try validateTypedOperationWireShape(
                child,
                path: "\(path).operations[\(index)]"
            )
        }
    }
}

func isTypedDaemonRequest(_ data: Data) -> Bool {
    guard let object = jsonObject(from: data) else { return false }
    return object["operation"] != nil
        || object["schemaVersion"] != nil
        || object["protocolVersion"] != nil
}

func typedDaemonSequence(from data: Data) -> Int {
    guard let raw = jsonObject(from: data)?["seq"] as? NSNumber else { return 0 }
    return raw.intValue
}

func decodeTypedDaemonRequest(_ data: Data) throws -> TypedAutomationDaemonRequest {
    guard let raw = try? JSONSerialization.jsonObject(with: data),
          let object = raw as? [String: Any] else {
        throw typedProtocolFailure("invalid_request", "Typed daemon request must be a JSON object.")
    }
    if containsArgvField(raw) {
        throw typedProtocolFailure(
            "cli_shape_forbidden",
            "Typed daemon requests must use structured operations and cannot contain an argv field."
        )
    }
    try validateTypedWireShape(object)

    let request: TypedAutomationDaemonRequest
    do {
        request = try JSONDecoder().decode(TypedAutomationDaemonRequest.self, from: data)
    } catch {
        throw typedProtocolFailure("invalid_request", "Failed to decode typed daemon request: \(error.localizedDescription)")
    }
    try validateTypedDaemonRequest(request)
    return request
}

func validateTypedDaemonRequest(_ request: TypedAutomationDaemonRequest) throws {
    guard request.schemaVersion == typedDaemonSchemaVersion else {
        throw typedProtocolFailure(
            "unsupported_schema_version",
            "Unsupported schemaVersion \(request.schemaVersion); expected \(typedDaemonSchemaVersion)."
        )
    }
    guard request.protocolVersion == typedDaemonProtocolVersion else {
        throw typedProtocolFailure(
            "unsupported_protocol_version",
            "Unsupported protocolVersion \(request.protocolVersion); expected \(typedDaemonProtocolVersion)."
        )
    }
    guard request.seq >= 0 else {
        throw typedProtocolFailure("invalid_seq", "seq must be non-negative.")
    }
    try validateTypedDaemonOperation(request.operation, insideBatch: false)
}

func validateTypedTarget(_ target: TypedDaemonTarget) throws {
    let hasPid = target.pid.map { $0 > 0 } == true
    let hasName = trimmed(target.appName) != nil
    let hasBundle = trimmed(target.bundleId) != nil
    guard hasPid || hasName || hasBundle else {
        throw typedProtocolFailure(
            "invalid_target",
            "target must include a positive pid, non-empty appName, or non-empty bundleId."
        )
    }
    if let pid = target.pid, pid <= 0 {
        throw typedProtocolFailure("invalid_target", "target.pid must be positive.")
    }
}

func validateTypedState(_ state: TypedDaemonState) throws {
    guard trimmed(state.path) != nil else {
        throw typedProtocolFailure("invalid_state", "state.path is required.")
    }
    if let maxDepth = state.maxDepth, maxDepth < 1 {
        throw typedProtocolFailure("invalid_state", "state.maxDepth must be at least 1.")
    }
    if let maxNodes = state.maxNodes, maxNodes < 25 {
        throw typedProtocolFailure("invalid_state", "state.maxNodes must be at least 25.")
    }
    if let policy = state.screenshotPolicy,
       ScreenshotPolicy(rawValue: policy.lowercased()) == nil {
        throw typedProtocolFailure(
            "invalid_state",
            "state.screenshotPolicy must be auto, always, or never."
        )
    }
    if let sessionId = state.sessionId, trimmed(sessionId) == nil {
        throw typedProtocolFailure("invalid_state", "state.sessionId cannot be empty.")
    }
}

func validateTypedAction(_ action: TypedDaemonAction) throws {
    let kind = normalized(action.kind).replacingOccurrences(of: "-", with: "_")
    let options = action.options
    if options?.coordinateFallback == true, options?.allowHid != true {
        throw typedProtocolFailure(
            "invalid_action",
            "action.options.coordinateFallback requires action.options.allowHid=true."
        )
    }
    if let clickCount = action.clickCount, clickCount < 1 {
        throw typedProtocolFailure("invalid_action", "action.clickCount must be at least 1.")
    }
    if let pages = action.pages, pages < 1 {
        throw typedProtocolFailure("invalid_action", "action.pages must be at least 1.")
    }
    if let button = action.mouseButton,
       !["left", "right", "middle"].contains(normalized(button)) {
        throw typedProtocolFailure("invalid_action", "action.mouseButton must be left, right, or middle.")
    }

    func requireRef() throws {
        guard trimmed(action.ref) != nil else {
            throw typedProtocolFailure("invalid_action", "action.ref is required for \(kind).")
        }
    }
    func requireFinite(_ fields: [(String, Double?)]) throws {
        for (name, value) in fields {
            guard let value, value.isFinite else {
                throw typedProtocolFailure("invalid_action", "action.\(name) must be a finite number for \(kind).")
            }
        }
    }

    switch kind {
    case "click", "focus":
        try requireRef()
    case "fill":
        try requireRef()
        guard action.text != nil else {
            throw typedProtocolFailure("invalid_action", "action.text is required for fill.")
        }
    case "select_text":
        try requireRef()
        guard trimmed(action.text) != nil else {
            throw typedProtocolFailure("invalid_action", "action.text is required for select_text.")
        }
        if let selection = action.selection,
           !["text", "cursor-before", "cursor-after"].contains(normalized(selection)) {
            throw typedProtocolFailure("invalid_action", "action.selection is invalid.")
        }
    case "secondary_action":
        try requireRef()
        guard trimmed(action.name) != nil else {
            throw typedProtocolFailure("invalid_action", "action.name is required for secondary_action.")
        }
    case "scroll":
        try requireRef()
        guard let direction = action.direction,
              ["up", "down", "left", "right"].contains(normalized(direction)) else {
            throw typedProtocolFailure("invalid_action", "action.direction is invalid for scroll.")
        }
    case "click_point":
        try requireFinite([("x", action.x), ("y", action.y)])
    case "drag":
        try requireFinite([
            ("fromX", action.fromX), ("fromY", action.fromY),
            ("toX", action.toX), ("toY", action.toY),
        ])
        if let via = action.via {
            guard via.count <= 398, via.allSatisfy({ $0.count == 2 && $0.allSatisfy(\.isFinite) }) else {
                throw typedProtocolFailure("invalid_action", "drag accepts at most 398 finite intermediate pairs.")
            }
        }
        guard options?.allowHid == true else {
            throw typedProtocolFailure("invalid_action", "drag requires action.options.allowHid=true.")
        }
    case "drag_element":
        try requireRef()
        let hasDestinationRef = trimmed(action.toRef) != nil
        let hasDestinationPoint = action.toX?.isFinite == true && action.toY?.isFinite == true
        guard hasDestinationRef || hasDestinationPoint else {
            throw typedProtocolFailure("invalid_action", "drag_element requires action.toRef or finite toX/toY.")
        }
        guard options?.allowHid == true, options?.raise == true else {
            throw typedProtocolFailure(
                "invalid_action",
                "drag_element requires action.options.allowHid=true and raise=true."
            )
        }
    case "type":
        guard action.text != nil else {
            throw typedProtocolFailure("invalid_action", "action.text is required for type.")
        }
        guard options?.allowHid == true else {
            throw typedProtocolFailure("invalid_action", "type requires action.options.allowHid=true.")
        }
    case "press":
        guard trimmed(action.key) != nil else {
            throw typedProtocolFailure("invalid_action", "action.key is required for press.")
        }
        guard options?.allowHid == true else {
            throw typedProtocolFailure("invalid_action", "press requires action.options.allowHid=true.")
        }
    default:
        throw typedProtocolFailure("unsupported_operation", "Unsupported action kind '\(action.kind)'.")
    }
}

func validateTypedObservationPrecondition(
    _ precondition: TypedDaemonObservationPrecondition,
    action: TypedDaemonAction
) throws {
    guard trimmed(precondition.observedStateId) != nil else {
        throw typedProtocolFailure(
            "invalid_precondition",
            "precondition.observedStateId is required."
        )
    }
    guard precondition.targetPid > 0 else {
        throw typedProtocolFailure(
            "invalid_precondition",
            "precondition.targetPid must be positive."
        )
    }
    if let width = precondition.screenshotWidthPx, width < 1 {
        throw typedProtocolFailure(
            "invalid_precondition",
            "precondition.screenshotWidthPx must be positive."
        )
    }
    if let height = precondition.screenshotHeightPx, height < 1 {
        throw typedProtocolFailure(
            "invalid_precondition",
            "precondition.screenshotHeightPx must be positive."
        )
    }
    let actionKind = normalized(action.kind).replacingOccurrences(of: "-", with: "_")
    if ["click_point", "drag"].contains(actionKind) {
        guard trimmed(precondition.observedVisualStateId) != nil,
              precondition.visualTreeRevision != nil,
              precondition.screenshotWidthPx != nil,
              precondition.screenshotHeightPx != nil else {
            throw typedProtocolFailure(
                "invalid_precondition",
                "Coordinate actions require visual identity, visual revision, and screenshot dimensions."
            )
        }
    }
}

func validateTypedDaemonOperation(
    _ operation: TypedDaemonOperation,
    insideBatch: Bool
) throws {
    let type = normalized(operation.type).replacingOccurrences(of: "-", with: "_")
    switch type {
    case "list_apps", "running_apps", "list_windows":
        guard operation.target == nil,
              operation.state == nil,
              operation.action == nil,
              operation.precondition == nil,
              operation.operations == nil,
              operation.durationMs == nil else {
            throw typedProtocolFailure("invalid_operation", "\(type) does not accept additional fields.")
        }
    case "get_app_state", "snapshot":
        guard let target = operation.target, let state = operation.state else {
            throw typedProtocolFailure("invalid_operation", "\(type) requires target and state fields.")
        }
        guard operation.action == nil,
              operation.precondition == nil,
              operation.operations == nil,
              operation.durationMs == nil else {
            throw typedProtocolFailure("invalid_operation", "\(type) contains fields that do not apply.")
        }
        try validateTypedTarget(target)
        try validateTypedState(state)
    case "action":
        guard let target = operation.target,
              let state = operation.state,
              let action = operation.action,
              let precondition = operation.precondition else {
            throw typedProtocolFailure(
                "invalid_precondition",
                "action requires target, state, action, and precondition fields."
            )
        }
        guard operation.operations == nil, operation.durationMs == nil else {
            throw typedProtocolFailure("invalid_operation", "action contains fields that do not apply.")
        }
        try validateTypedTarget(target)
        try validateTypedState(state)
        if state.raise != nil {
            throw typedProtocolFailure(
                "invalid_operation",
                "action.state.raise is not allowed; use action.options.raise."
            )
        }
        try validateTypedAction(action)
        try validateTypedObservationPrecondition(precondition, action: action)
    case "batch":
        guard !insideBatch else {
            throw typedProtocolFailure("invalid_batch", "Nested batch operations are not supported.")
        }
        guard let operations = operation.operations,
              !operations.isEmpty,
              operations.count <= 64 else {
            throw typedProtocolFailure("invalid_batch", "batch.operations must contain 1 through 64 operations.")
        }
        guard operation.target == nil,
              operation.state == nil,
              operation.action == nil,
              operation.precondition == nil,
              operation.durationMs == nil else {
            throw typedProtocolFailure("invalid_batch", "batch accepts only its operations field.")
        }
        for child in operations {
            guard normalized(child.type).replacingOccurrences(of: "-", with: "_") == "action" else {
                throw typedProtocolFailure(
                    "invalid_batch",
                    "batch.operations may contain only action operations."
                )
            }
            try validateTypedDaemonOperation(child, insideBatch: true)
        }
    case "locked_use_begin":
        guard operation.target == nil,
              operation.state == nil,
              operation.action == nil,
              operation.precondition == nil,
              operation.operations == nil else {
            throw typedProtocolFailure("invalid_operation", "locked_use_begin accepts only durationMs.")
        }
        if let durationMs = operation.durationMs,
           durationMs < 1_000 || durationMs > 86_400_000 {
            throw typedProtocolFailure(
                "invalid_operation",
                "locked_use_begin.durationMs must be between 1000 and 86400000."
            )
        }
    case "locked_use_end":
        guard operation.target == nil,
              operation.state == nil,
              operation.action == nil,
              operation.precondition == nil,
              operation.operations == nil,
              operation.durationMs == nil else {
            throw typedProtocolFailure("invalid_operation", "locked_use_end does not accept additional fields.")
        }
    default:
        throw typedProtocolFailure("unsupported_operation", "Unsupported operation type '\(operation.type)'.")
    }
}

func typedStateArguments(_ state: TypedDaemonState) -> ([String], [String: String]) {
    var args = ["--state", state.path]
    var env: [String: String] = [:]
    if let sessionId = state.sessionId { env["STELLA_COMPUTER_SESSION"] = sessionId }
    if let maxDepth = state.maxDepth { args += ["--max-depth", String(maxDepth)] }
    if let maxNodes = state.maxNodes { args += ["--max-nodes", String(maxNodes)] }
    if let screenshotPath = state.screenshotPath {
        args += ["--screenshot", screenshotPath]
    } else if let policy = state.screenshotPolicy {
        if normalized(policy) == ScreenshotPolicy.never.rawValue {
            args.append("--no-screenshot")
        } else {
            args += ["--screenshot-policy", normalized(policy)]
        }
    }
    if state.inlineScreenshot == false { args.append("--no-inline-screenshot") }
    if state.allWindows == true { args.append("--all-windows") }
    if state.expandSurfaces == true { args.append("--expand-surfaces") }
    if let windowId = state.windowId { args += ["--window-id", String(windowId)] }
    if state.vision == true { args.append("--vision") }
    if state.raise == true { args.append("--raise") }
    return (args, env)
}

func typedTargetArguments(_ target: TypedDaemonTarget) -> [String] {
    var args: [String] = []
    if let pid = target.pid { args += ["--pid", String(pid)] }
    if let appName = target.appName { args += ["--app", appName] }
    if let bundleId = target.bundleId { args += ["--bundle-id", bundleId] }
    return args
}

func typedActionArguments(_ action: TypedDaemonAction) throws -> [String] {
    try validateTypedAction(action)
    let kind = normalized(action.kind).replacingOccurrences(of: "-", with: "_")
    var args: [String]
    switch kind {
    case "click":
        args = ["click", action.ref!]
    case "fill":
        args = ["fill", action.ref!, action.text!]
    case "select_text":
        args = ["select-text", action.ref!, action.text!]
        if let selection = action.selection { args += ["--selection", selection] }
        if let prefix = action.prefix { args += ["--prefix", prefix] }
        if let suffix = action.suffix { args += ["--suffix", suffix] }
    case "focus":
        args = ["focus", action.ref!]
    case "secondary_action":
        args = ["secondary-action", action.ref!, action.name!]
    case "scroll":
        args = ["scroll", action.ref!, action.direction!]
        if let pages = action.pages { args += ["--pages", String(pages)] }
    case "click_point":
        args = ["click-point", String(action.x!), String(action.y!)]
    case "drag":
        args = ["drag", String(action.fromX!), String(action.fromY!)]
        for point in action.via ?? [] { args += [String(point[0]), String(point[1])] }
        args += [String(action.toX!), String(action.toY!)]
    case "drag_element":
        args = ["drag-element", action.ref!]
        if let toRef = action.toRef {
            args += ["--to-ref", toRef]
        } else {
            args += ["--to-x", String(action.toX!), "--to-y", String(action.toY!)]
        }
        if let dragType = action.dragType { args += ["--type", dragType] }
        if let operation = action.dragOperation { args += ["--operation", operation] }
    case "type":
        args = ["type", action.text!]
    case "press":
        args = ["press", action.key!]
    default:
        throw typedProtocolFailure("unsupported_operation", "Unsupported action kind '\(action.kind)'.")
    }

    if let clickCount = action.clickCount { args += ["--click-count", String(clickCount)] }
    if let mouseButton = action.mouseButton { args += ["--mouse-button", mouseButton] }
    if action.options?.allowHid == true { args.append("--allow-hid") }
    if action.options?.coordinateFallback == true { args.append("--coordinate-fallback") }
    if action.options?.raise == true { args.append("--raise") }
    if action.options?.showOverlay == false { args.append("--no-overlay") }
    if action.options?.deferObservation == true { args.append("--defer-observation") }
    if action.options?.quickGlide == true { args.append("--quick-glide") }
    return args
}

func typedDaemonInvocation(for operation: TypedDaemonOperation) throws -> TypedDaemonInvocation {
    try validateTypedDaemonOperation(operation, insideBatch: false)
    let type = normalized(operation.type).replacingOccurrences(of: "-", with: "_")
    switch type {
    case "list_apps":
        return TypedDaemonInvocation(argv: ["list-apps"], env: [:], target: nil, statePath: nil)
    case "running_apps":
        return TypedDaemonInvocation(argv: ["running-apps"], env: [:], target: nil, statePath: nil)
    case "list_windows":
        return TypedDaemonInvocation(argv: ["list-windows"], env: [:], target: nil, statePath: nil)
    case "get_app_state", "snapshot":
        let (stateArgs, env) = typedStateArguments(operation.state!)
        return TypedDaemonInvocation(
            argv: ["snapshot"] + typedTargetArguments(operation.target!) + stateArgs,
            env: env,
            target: operation.target,
            statePath: operation.state?.path
        )
    case "action":
        let (stateArgs, env) = typedStateArguments(operation.state!)
        return TypedDaemonInvocation(
            argv: try typedActionArguments(operation.action!) + stateArgs,
            env: env,
            target: operation.target,
            statePath: operation.state?.path
        )
    case "locked_use_begin":
        var argv = ["locked-use-begin"]
        if let durationMs = operation.durationMs {
            argv += ["--duration-ms", String(durationMs)]
        }
        return TypedDaemonInvocation(argv: argv, env: [:], target: nil, statePath: nil)
    case "locked_use_end":
        return TypedDaemonInvocation(argv: ["locked-use-end"], env: [:], target: nil, statePath: nil)
    default:
        throw typedProtocolFailure("invalid_batch", "batch is executed as a sequence, not a single invocation.")
    }
}

func validateTypedActionTarget(_ target: TypedDaemonTarget, statePath: String) throws {
    let snapshot: SnapshotDocument
    do {
        snapshot = try loadSnapshotState(from: statePath)
    } catch {
        throw typedProtocolFailure("invalid_state", "Failed to load action state at '\(statePath)'.")
    }
    if let pid = target.pid, pid != snapshot.pid {
        throw typedProtocolFailure(
            "target_state_mismatch",
            "target.pid \(pid) does not match state pid \(snapshot.pid)."
        )
    }
    if let bundleId = target.bundleId,
       normalized(bundleId) != normalized(snapshot.bundleId) {
        throw typedProtocolFailure(
            "target_state_mismatch",
            "target.bundleId does not match the state bundleId."
        )
    }
    if let appName = target.appName,
       normalized(appName) != normalized(snapshot.appName) {
        throw typedProtocolFailure(
            "target_state_mismatch",
            "target.appName does not match the state appName."
        )
    }
}

func visualStateId(for screenshot: Screenshot?) -> String? {
    guard let encoded = screenshot?.data,
          !encoded.isEmpty,
          let data = Data(base64Encoded: encoded) else {
        return nil
    }
    let digest = SHA256.hash(data: data)
    let prefix = digest.prefix(10).map { String(format: "%02x", $0) }.joined()
    return "visual_\(prefix)"
}

func rectMatches(_ observed: Rect?, _ current: Rect?, tolerance: Double = 0.5) -> Bool {
    switch (observed, current) {
    case (nil, nil):
        return true
    case let (lhs?, rhs?):
        return abs(lhs.x - rhs.x) <= tolerance
            && abs(lhs.y - rhs.y) <= tolerance
            && abs(lhs.width - rhs.width) <= tolerance
            && abs(lhs.height - rhs.height) <= tolerance
    default:
        return false
    }
}

func preconditionRectValue(_ rect: Rect?) -> JSONValue {
    guard let rect else { return .null }
    return .object([
        "x": .number(rect.x),
        "y": .number(rect.y),
        "width": .number(rect.width),
        "height": .number(rect.height),
    ])
}

func validateTypedActionPrecondition(
    _ precondition: TypedDaemonObservationPrecondition,
    target selector: TypedDaemonTarget,
    statePath: String,
    action: String
) throws {
    let target = try resolveTarget(
        pid: selector.pid,
        appName: selector.appName,
        bundleId: selector.bundleId
    )
    configureMessagingTimeout(for: target)
    AutomationObserverManager.shared.ensureObserved(target)

    let currentPid = target.app.processIdentifier
    let currentBundleId = target.app.bundleIdentifier
    let state = try loadSnapshotState(from: statePath)
    let windows = try observedWindows(target, requested: state.requestedWindowId)
    let currentWindowTitle = windows.title
    let currentWindowFrame = windows.frame
    let currentWindowId = windows.windowId
    let observer = AutomationObserverManager.shared
    let revisionBeforeCapture = observer.currentRevision(pid: currentPid)

    func provenance(
        revision: UInt64,
        visualStateId: String? = nil,
        screenshot: Screenshot? = nil
    ) -> JSONValue {
        .object([
            "state_id": .string("native_revision_\(revision)"),
            "visual_state_id": visualStateId.map(JSONValue.string) ?? .null,
            "target_pid": .integer(Int64(currentPid)),
            "target_bundle_id": currentBundleId.map(JSONValue.string) ?? .null,
            "window_id": currentWindowId.map { .integer(Int64($0)) } ?? .null,
            "window_title": currentWindowTitle.map(JSONValue.string) ?? .null,
            "window_frame": preconditionRectValue(currentWindowFrame),
            "observer_revision": .integer(Int64(revision)),
            "screenshot_width_px": screenshot?.widthPx.map { .integer(Int64($0)) } ?? .null,
            "screenshot_height_px": screenshot?.heightPx.map { .integer(Int64($0)) } ?? .null,
        ])
    }

    func stale(_ reason: String, current: JSONValue? = nil) throws -> Never {
        let observed = JSONValue.object([
            "state_id": .string(precondition.observedStateId),
            "visual_state_id": precondition.observedVisualStateId.map(JSONValue.string) ?? .null,
            "target_pid": .integer(Int64(precondition.targetPid)),
            "target_bundle_id": precondition.targetBundleId.map(JSONValue.string) ?? .null,
            "window_id": precondition.windowId.map { .integer(Int64($0)) } ?? .null,
            "window_title": precondition.windowTitle.map(JSONValue.string) ?? .null,
            "window_frame": preconditionRectValue(precondition.windowFrame),
            "observer_revision": precondition.observerRevision.map { .integer(Int64($0)) } ?? .null,
            "materialized_revision": precondition.materializedRevision.map { .integer(Int64($0)) } ?? .null,
            "visual_tree_revision": precondition.visualTreeRevision.map { .integer(Int64($0)) } ?? .null,
            "screenshot_width_px": precondition.screenshotWidthPx.map { .integer(Int64($0)) } ?? .null,
            "screenshot_height_px": precondition.screenshotHeightPx.map { .integer(Int64($0)) } ?? .null,
        ])
        throw typedProtocolFailure(
            "stale_observation",
            "Native action precondition failed (\(reason)); refresh app state and retry.",
            details: .object([
                "reason": .string(reason),
                "observed": observed,
                "current": current ?? provenance(revision: revisionBeforeCapture),
            ])
        )
    }

    guard currentPid == precondition.targetPid else {
        try stale("target_pid_changed")
    }
    if normalized(currentBundleId) != normalized(precondition.targetBundleId) {
        try stale("target_bundle_changed")
    }
    if state.surfaces != windows.surfaces { try stale("window_stack_changed") }
    if !windows.active, !["click", "click-point", "secondary-action"].contains(action) {
        try stale("requested_window_is_not_active")
    }
    if currentWindowId != precondition.windowId {
        try stale("window_id_changed")
    }
    if normalized(currentWindowTitle) != normalized(precondition.windowTitle) {
        try stale("window_title_changed")
    }
    if !rectMatches(precondition.windowFrame, currentWindowFrame) {
        try stale("window_geometry_changed")
    }
    if let expectedRevision = precondition.observerRevision,
       revisionBeforeCapture != expectedRevision {
        try stale("observer_revision_changed")
    }
    if let expectedMaterializedRevision = precondition.materializedRevision,
       revisionBeforeCapture != expectedMaterializedRevision {
        try stale("materialized_revision_changed")
    }

    if let expectedVisualStateId = precondition.observedVisualStateId {
        let temporaryPath = URL(fileURLWithPath: statePath)
            .deletingPathExtension()
            .appendingPathExtension("precondition-\(UUID().uuidString.lowercased()).png")
            .path
        defer { try? FileManager.default.removeItem(atPath: temporaryPath) }
        let (screenshot, warning) = captureScreenshot(
            to: temporaryPath,
            pid: currentPid,
            surfaces: windows.surfaces,
            expand: state.expandSurfaces == true,
            includeBase64: true
        )
        guard let screenshot, warning == nil,
              let currentVisualStateId = visualStateId(for: screenshot) else {
            try stale("visual_capture_failed")
        }
        let revisionAfterCapture = observer.currentRevision(pid: currentPid)
        let current = provenance(
            revision: revisionAfterCapture,
            visualStateId: currentVisualStateId,
            screenshot: screenshot
        )
        if revisionAfterCapture != revisionBeforeCapture {
            try stale("observer_revision_changed_during_visual_validation", current: current)
        }
        if let expectedTreeRevision = precondition.visualTreeRevision,
           revisionAfterCapture != expectedTreeRevision {
            try stale("visual_tree_revision_changed", current: current)
        }
        if screenshot.frame != state.screenshot?.frame || screenshot.widthPx != precondition.screenshotWidthPx
            || screenshot.heightPx != precondition.screenshotHeightPx {
            try stale("screenshot_geometry_changed", current: current)
        }
        if currentVisualStateId != expectedVisualStateId {
            try stale("visual_hash_changed", current: current)
        }
    }
}

func jsonValue(from result: CommandExecutionResult) throws -> JSONValue {
    guard let data = result.stdout.data(using: .utf8) else {
        throw typedProtocolFailure("invalid_result", "Internal command returned non-UTF-8 output.")
    }
    do {
        return try JSONDecoder().decode(JSONValue.self, from: data)
    } catch {
        throw typedProtocolFailure("invalid_result", "Internal command returned invalid JSON.")
    }
}

func withDaemonRequestEnvironment(
    _ env: [String: String],
    body: () -> CommandExecutionResult
) -> CommandExecutionResult {
    let scopedKeys = Array(Set(daemonScopedEnvironmentKeys).union(env.keys))
    var previousValues: [String: String?] = [:]
    for key in scopedKeys {
        previousValues[key] = ProcessInfo.processInfo.environment[key]
        unsetenv(key)
    }
    for (key, value) in env {
        setenv(key, value, 1)
    }
    let result = body()
    for key in scopedKeys {
        if let previous = previousValues[key] {
            if let previous {
                setenv(key, previous, 1)
            } else {
                unsetenv(key)
            }
        } else {
            unsetenv(key)
        }
    }
    return result
}

struct TypedOperationExecution {
    let status: Int32
    let result: JSONValue
}

struct AtomicBatchStepResult<Output> {
    let output: Output
    let shouldContinue: Bool
}

func executeAtomicBatchPhases<Item, Output>(
    _ items: [Item],
    validate: (Item) throws -> Void,
    execute: (Item) throws -> AtomicBatchStepResult<Output>
) rethrows -> [Output] {
    for item in items {
        try validate(item)
    }
    var outputs: [Output] = []
    for item in items {
        let step = try execute(item)
        outputs.append(step.output)
        if !step.shouldContinue { break }
    }
    return outputs
}

func validateTypedActionForDispatch(_ operation: TypedDaemonOperation) throws {
    let invocation = try typedDaemonInvocation(for: operation)
    guard let target = invocation.target,
          let statePath = invocation.statePath,
          let precondition = operation.precondition else {
        throw typedProtocolFailure(
            "invalid_precondition",
            "Native action dispatch requires an observation precondition."
        )
    }
    try validateTypedActionTarget(target, statePath: statePath)
    try validateTypedActionPrecondition(
        precondition,
        target: target,
        statePath: statePath,
        action: invocation.argv.first ?? ""
    )
}

private func executeTypedDaemonOperation(
    _ operation: TypedDaemonOperation,
    actionPreconditionAlreadyValidated: Bool
) throws -> TypedOperationExecution {
    let type = normalized(operation.type).replacingOccurrences(of: "-", with: "_")
    if type == "batch" {
        try validateTypedDaemonOperation(operation, insideBatch: false)
        let operations = operation.operations!
        guard !operations.dropFirst().contains(where: { $0.precondition?.observedVisualStateId != nil }) else {
            throw typedProtocolFailure("invalid_batch", "A screenshot action must come first. Observe again after the preceding action.")
        }
        var finalStatus: Int32 = 0
        var index = 0
        let results = try executeAtomicBatchPhases(
            operations,
            validate: { child in
                try validateTypedActionForDispatch(child)
            },
            execute: { child in
                let currentIndex = index
                index += 1
                let execution = try executeTypedDaemonOperation(
                    child,
                    actionPreconditionAlreadyValidated: child.precondition?.observedVisualStateId == nil
                )
                if execution.status != 0 { finalStatus = execution.status }
                return AtomicBatchStepResult(
                    output: JSONValue.object([
                        "index": .integer(Int64(currentIndex)),
                        "ok": .bool(execution.status == 0),
                        "status": .integer(Int64(execution.status)),
                        "result": execution.result,
                    ]),
                    shouldContinue: execution.status == 0
                )
            }
        )
        return TypedOperationExecution(
            status: finalStatus,
            result: .object([
                "completed": .integer(Int64(results.count)),
                "results": .array(results),
            ])
        )
    }

    let invocation = try typedDaemonInvocation(for: operation)
    var args = invocation.argv
    if type == "action", !actionPreconditionAlreadyValidated {
        // Aim first. The image, window stack and observer revision must be
        // checked after the cursor animation, not hundreds of ms before it.
        if let action = operation.action, let kind = args.first, kind == "click-point" || kind == "drag",
           let x = action.x ?? action.fromX, let y = action.y ?? action.fromY,
           let path = invocation.statePath, let selector = invocation.target,
           let document = tryLoadSnapshotState(from: path), let app = revalidateTarget(document) {
            try validateTypedActionTarget(selector, statePath: path)
            try ensureTargetAllowed(app.app)
            let options = try actionOptions(from: args)
            withUnifiedActionOverlay(enabled: overlayEnabled(options), quickGlide: options.quickGlide,
                                     statePath: path, snapshot: document, target: app, frame: nil,
                                     cursorPoint: CGPoint(x: x, y: y), interactionKind: kind) {}
            args.append("--no-overlay")
        }
        try validateTypedActionForDispatch(operation)
    }
    let command = withDaemonRequestEnvironment(invocation.env) {
        executeCommand(args: args)
    }
    return TypedOperationExecution(
        status: command.status,
        result: try jsonValue(from: command)
    )
}

func executeTypedDaemonOperation(_ operation: TypedDaemonOperation) throws -> TypedOperationExecution {
    try executeTypedDaemonOperation(
        operation,
        actionPreconditionAlreadyValidated: false
    )
}

func typedOperationError(for execution: TypedOperationExecution) -> TypedDaemonError? {
    guard execution.status != 0 else { return nil }
    if case .object(let payload) = execution.result,
       case .string(let message)? = payload["error"] {
        return TypedDaemonError(code: "operation_failed", message: message)
    }
    return TypedDaemonError(
        code: "operation_failed",
        message: "Operation returned status \(execution.status)."
    )
}

func typedFailureResponse(
    seq: Int,
    failure: TypedDaemonProtocolFailure
) -> TypedAutomationDaemonResponse {
    TypedAutomationDaemonResponse(
        schemaVersion: typedDaemonSchemaVersion,
        protocolVersion: typedDaemonProtocolVersion,
        seq: seq,
        ok: false,
        status: 1,
        result: nil,
        error: TypedDaemonError(
            code: failure.code,
            message: failure.message,
            details: failure.details
        )
    )
}

final class AutomationDaemon {
    private let options: AutomationDaemonOptions
    private let serverQueue = DispatchQueue(label: "desktop_automation.daemon.server")
    private var listeningFD: Int32 = -1
    private var terminationSignalSources: [DispatchSourceSignal] = []
    private let activityLock = NSLock()
    private var requestsInFlight = 0
    private var lastRequestAt = Date()
    private var idleExitTimer: DispatchSourceTimer?

    init(options: AutomationDaemonOptions) {
        self.options = options
    }

    func start() throws -> Never {
        guard tryBootstrapAppKit() else {
            throw NSError(domain: "desktop_automation_daemon", code: 2, userInfo: [
                NSLocalizedDescriptionKey:
                    "desktop_automation daemon requires a graphical (WindowServer) session."
            ])
        }
        guard AXIsProcessTrusted() else {
            throw NSError(domain: "desktop_automation_daemon", code: 3, userInfo: [
                NSLocalizedDescriptionKey:
                    "Accessibility permission is required for the desktop_automation daemon."
            ])
        }

        signal(SIGPIPE, SIG_IGN)
        installTerminationSignalHandlers()
        try FileManager.default.createDirectory(
            at: URL(fileURLWithPath: options.socketPath).deletingLastPathComponent(),
            withIntermediateDirectories: true,
            attributes: nil
        )
        try? FileManager.default.removeItem(atPath: options.socketPath)
        try writeTextAtomic(String(ProcessInfo.processInfo.processIdentifier), to: options.pidFile)
        let overlayBusyUntilPath = URL(fileURLWithPath: options.pidFile)
            .deletingLastPathComponent()
            .appendingPathComponent("overlay-busy-until.json")
            .path
        let overlayService = UnifiedAutomationOverlayService(busyUntilPath: overlayBusyUntilPath)
        currentAutomationOverlayService = overlayService
        let lockedUseStateDir = ProcessInfo.processInfo.environment["STELLA_COMPUTER_STATE_DIR"]
            ?? URL(fileURLWithPath: options.pidFile)
                .deletingLastPathComponent()
                .deletingLastPathComponent()
                .deletingLastPathComponent()
                .path
        let lockedUseSessionId = ProcessInfo.processInfo.environment["STELLA_COMPUTER_SESSION"] ?? "manual"
        let lockedUseCoordinator = LockedUseCoordinator(
            stateDir: lockedUseStateDir,
            sessionId: lockedUseSessionId
        )
        lockedUseCoordinator.start()
        currentLockedUseCoordinator = lockedUseCoordinator
        listeningFD = try makeListeningSocket(at: options.socketPath)
        serverQueue.async { [weak self] in
            self?.acceptLoop()
        }
        installIdleExit()
        // Keeps the main run loop blocking when no overlay timer is
        // scheduled; a run loop with no sources returns at once and spins.
        RunLoop.current.add(Port(), forMode: .default)
        while true {
            RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.25))
        }
    }

    private var parentExitSource: DispatchSourceProcess?

    private func installTerminationSignalHandlers() {
        parentExitSource = watchParentExit(queue: .main) {
            SyntheticAppFocusEnforcer.shared.deactivate()
            exit(0)
        }
        for signalNumber in [SIGTERM, SIGINT] {
            signal(signalNumber, SIG_IGN)
            let source = DispatchSource.makeSignalSource(
                signal: signalNumber,
                queue: .main
            )
            source.setEventHandler {
                SyntheticAppFocusEnforcer.shared.deactivate()
                exit(0)
            }
            source.resume()
            terminationSignalSources.append(source)
        }
    }

    private static let idleExitSeconds: TimeInterval = {
        let raw = ProcessInfo.processInfo.environment["STELLA_COMPUTER_DAEMON_IDLE_EXIT_SECONDS"]
        if let raw, let parsed = TimeInterval(raw), parsed > 0 { return parsed }
        return 15 * 60
    }()

    private func installIdleExit() {
        let interval = min(60, max(1, Self.idleExitSeconds / 4))
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + interval, repeating: interval, leeway: .seconds(5))
        timer.setEventHandler { [weak self] in
            self?.exitIfIdle()
        }
        timer.resume()
        idleExitTimer = timer
    }

    private func exitIfIdle() {
        activityLock.lock()
        let idle = requestsInFlight == 0
            && Date().timeIntervalSince(lastRequestAt) >= Self.idleExitSeconds
        activityLock.unlock()
        guard idle else { return }
        if currentLockedUseCoordinator?.holdsActiveLease == true { return }
        trace("daemon:idle-exit after \(Int(Self.idleExitSeconds))s without requests")
        SyntheticAppFocusEnforcer.shared.deactivate()
        let pid = String(ProcessInfo.processInfo.processIdentifier)
        if let recorded = try? String(contentsOfFile: options.pidFile, encoding: .utf8),
           recorded.trimmingCharacters(in: .whitespacesAndNewlines) == pid {
            try? FileManager.default.removeItem(atPath: options.socketPath)
            try? FileManager.default.removeItem(atPath: options.pidFile)
        }
        exit(0)
    }

    private func acceptLoop() {
        while true {
            let clientFD = accept(listeningFD, nil, nil)
            if clientFD < 0 {
                if errno == EINTR {
                    continue
                }
                fputs("desktop_automation daemon accept failed: \(String(cString: strerror(errno)))\n", stderr)
                continue
            }
            activityLock.lock()
            requestsInFlight += 1
            lastRequestAt = Date()
            activityLock.unlock()
            handleClient(clientFD)
            activityLock.lock()
            requestsInFlight -= 1
            lastRequestAt = Date()
            activityLock.unlock()
        }
    }

    private func handleClient(_ clientFD: Int32) {
        defer {
            close(clientFD)
        }

        guard let requestData = readSocketData(from: clientFD) else {
            return
        }

        if isTypedDaemonRequest(requestData) {
            let seq = typedDaemonSequence(from: requestData)
            do {
                let request = try decodeTypedDaemonRequest(requestData)
                let response = executeTypedDaemonRequest(request)
                _ = writeSocketData(encodedTypedResponseData(for: response), to: clientFD)
            } catch let failure as TypedDaemonProtocolFailure {
                _ = writeSocketData(
                    encodedTypedResponseData(for: typedFailureResponse(seq: seq, failure: failure)),
                    to: clientFD
                )
            } catch {
                let failure = typedProtocolFailure(
                    "invalid_request",
                    "Typed daemon request failed: \(error.localizedDescription)"
                )
                _ = writeSocketData(
                    encodedTypedResponseData(for: typedFailureResponse(seq: seq, failure: failure)),
                    to: clientFD
                )
            }
            return
        }

        let decoder = JSONDecoder()
        guard let request = try? decoder.decode(AutomationDaemonRequest.self, from: requestData) else {
            let response = AutomationDaemonResponse(
                seq: 0,
                status: 1,
                stdout: "{\"ok\":false,\"error\":\"invalid daemon request\"}",
                stderr: ""
            )
            _ = writeSocketData(encodedResponseData(for: response), to: clientFD)
            return
        }

        let result = executeDaemonRequest(request)
        let response = AutomationDaemonResponse(
            seq: request.seq,
            status: result.status,
            stdout: result.stdout,
            stderr: result.stderr
        )
        _ = writeSocketData(encodedResponseData(for: response), to: clientFD)
    }

    private func executeTypedDaemonRequest(
        _ request: TypedAutomationDaemonRequest
    ) -> TypedAutomationDaemonResponse {
        let semaphore = DispatchSemaphore(value: 0)
        var response = typedFailureResponse(
            seq: request.seq,
            failure: typedProtocolFailure("execution_failed", "Typed daemon operation did not execute.")
        )

        DispatchQueue.main.async {
            do {
                let execution = try executeTypedDaemonOperation(request.operation)
                response = TypedAutomationDaemonResponse(
                    schemaVersion: typedDaemonSchemaVersion,
                    protocolVersion: typedDaemonProtocolVersion,
                    seq: request.seq,
                    ok: execution.status == 0,
                    status: execution.status,
                    result: execution.result,
                    error: typedOperationError(for: execution)
                )
            } catch let failure as TypedDaemonProtocolFailure {
                response = typedFailureResponse(seq: request.seq, failure: failure)
            } catch {
                response = typedFailureResponse(
                    seq: request.seq,
                    failure: typedProtocolFailure("execution_failed", error.localizedDescription)
                )
            }
            semaphore.signal()
        }

        semaphore.wait()
        return response
    }

    private func executeDaemonRequest(_ request: AutomationDaemonRequest) -> CommandExecutionResult {
        if request.argv.first == "daemon" {
            return commandResult(
                ErrorPayload(
                    ok: false,
                    error: "desktop_automation daemon cannot execute nested daemon commands.",
                    warnings: [],
                    screenshot: nil,
                    screenshotPath: nil
                ),
                code: 1
            )
        }

        let semaphore = DispatchSemaphore(value: 0)
        var result = commandResult(
            ErrorPayload(
                ok: false,
                error: "desktop_automation daemon failed to execute request.",
                warnings: [],
                screenshot: nil,
                screenshotPath: nil
            ),
            code: 1
        )

        DispatchQueue.main.async {
            result = withDaemonRequestEnvironment(request.env ?? [:]) {
                executeCommand(args: request.argv)
            }
            semaphore.signal()
        }

        semaphore.wait()
        return result
    }
}

func encodedResponseData(for response: AutomationDaemonResponse) -> Data {
    if let text = try? encodedJson(response) {
        return Data(text.utf8)
    }
    return Data("{\"seq\":0,\"status\":1,\"stdout\":\"\",\"stderr\":\"failed to encode daemon response\"}".utf8)
}

func encodedTypedResponseData(for response: TypedAutomationDaemonResponse) -> Data {
    if let text = try? encodedJson(response) {
        return Data(text.utf8)
    }
    return Data(
        "{\"schemaVersion\":1,\"protocolVersion\":1,\"seq\":0,\"ok\":false,\"status\":1,\"error\":{\"code\":\"encoding_failed\",\"message\":\"failed to encode typed daemon response\"}}".utf8
    )
}

func readSocketData(from fd: Int32) -> Data? {
    let maximumFrameBytes = 8 * 1024 * 1024
    let chunkSize = 64 * 1024
    var data = Data()
    data.reserveCapacity(min(chunkSize, maximumFrameBytes))
    var buffer = [UInt8](repeating: 0, count: chunkSize)
    while true {
        let count = buffer.withUnsafeMutableBytes { rawBuffer in
            read(fd, rawBuffer.baseAddress, rawBuffer.count)
        }
        if count > 0 {
            let bytesRead = Int(count)
            if let newline = buffer[..<bytesRead].firstIndex(of: 0x0A) {
                let frameCount = newline
                guard data.count + frameCount <= maximumFrameBytes else { return nil }
                data.append(contentsOf: buffer[..<frameCount])
                return data
            }
            guard data.count + bytesRead <= maximumFrameBytes else { return nil }
            data.append(contentsOf: buffer[..<bytesRead])
            continue
        }
        if count == 0 {
            return data.isEmpty ? nil : data
        }
        if errno == EINTR {
            continue
        }
        return nil
    }
}

func writeSocketData(_ data: Data, to fd: Int32) -> Bool {
    let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: false)
    do {
        try handle.write(contentsOf: data)
        return true
    } catch {
        return false
    }
}

func makeListeningSocket(at path: String) throws -> Int32 {
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else {
        throw NSError(domain: "desktop_automation_daemon", code: 5, userInfo: [
            NSLocalizedDescriptionKey: "Failed to create daemon socket."
        ])
    }

    var address = sockaddr_un()
    address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    address.sun_family = sa_family_t(AF_UNIX)
    let maxPathLength = MemoryLayout.size(ofValue: address.sun_path)
    let utf8Path = path.utf8CString
    guard utf8Path.count <= maxPathLength else {
        close(fd)
        throw NSError(domain: "desktop_automation_daemon", code: 6, userInfo: [
            NSLocalizedDescriptionKey: "Daemon socket path is too long."
        ])
    }

    withUnsafeMutablePointer(to: &address.sun_path) { pointer in
        let buffer = UnsafeMutableRawPointer(pointer).assumingMemoryBound(to: CChar.self)
        buffer.initialize(repeating: 0, count: maxPathLength)
        _ = utf8Path.withUnsafeBufferPointer { chars in
            strncpy(buffer, chars.baseAddress, maxPathLength - 1)
        }
    }

    let addressLength = socklen_t(address.sun_len)
    let bindResult = withUnsafePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            bind(fd, $0, addressLength)
        }
    }
    guard bindResult == 0 else {
        let message = String(cString: strerror(errno))
        close(fd)
        throw NSError(domain: "desktop_automation_daemon", code: 7, userInfo: [
            NSLocalizedDescriptionKey: "Failed to bind daemon socket: \(message)"
        ])
    }

    guard listen(fd, SOMAXCONN) == 0 else {
        let message = String(cString: strerror(errno))
        close(fd)
        throw NSError(domain: "desktop_automation_daemon", code: 8, userInfo: [
            NSLocalizedDescriptionKey: "Failed to listen on daemon socket: \(message)"
        ])
    }

    return fd
}

let cliArgs = Array(CommandLine.arguments.dropFirst())
func watchParentExit(queue: DispatchQueue, _ onExit: @escaping () -> Void) -> DispatchSourceProcess? {
    guard let raw = ProcessInfo.processInfo.environment["STELLA_PARENT_PID"],
          let parent = pid_t(raw.trimmingCharacters(in: .whitespaces)),
          parent > 1,
          getppid() == parent
    else { return nil }
    let source = DispatchSource.makeProcessSource(identifier: parent, eventMask: .exit, queue: queue)
    source.setEventHandler(handler: onExit)
    source.resume()
    // The parent may have exited before the watch was registered.
    if getppid() != parent {
        queue.async(execute: onExit)
    }
    return source
}

if cliArgs.first == "daemon" {
    do {
        let daemon = AutomationDaemon(options: try automationDaemonOptions(from: Array(cliArgs.dropFirst())))
        try daemon.start()
    } catch {
        fputs("desktop_automation daemon failed to start: \(error.localizedDescription)\n", stderr)
        exit(1)
    }
}

emitCommandResult(executeCommand(args: cliArgs))
