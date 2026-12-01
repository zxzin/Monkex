// Read Antigravity's public accessibility tree. Conversation links stay in the app;
// no browser launch, HTTP, private IPC, or transcript access is used here.
import AppKit
import ApplicationServices
import Foundation

struct BridgeError: Error {
    let code: String
    init(_ code: String) { self.code = code }
}

func axAttr(_ e: AXUIElement, _ name: String) -> CFTypeRef? {
    var result: CFTypeRef?
    guard AXUIElementCopyAttributeValue(e, name as CFString, &result) == .success else { return nil }
    return result
}
func axText(_ e: AXUIElement, _ name: String) -> String {
    axAttr(e, name) as? String ?? ""
}
func axRole(_ e: AXUIElement) -> String { axText(e, "AXRole") }
func axChildren(_ e: AXUIElement) -> [AXUIElement] { axAttr(e, "AXChildren") as? [AXUIElement] ?? [] }
func axElement(_ e: AXUIElement, _ name: String) -> AXUIElement? {
    guard let value = axAttr(e, name), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}
func appAX() throws -> (NSRunningApplication, AXUIElement) {
    let matches = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.antigravity")
        .filter { !$0.isTerminated }
    guard matches.count == 1, let running = matches.first else { throw BridgeError("app_unavailable") }
    // No permission prompt during automatic polling. The user controls System Settings.
    guard AXIsProcessTrusted() else { throw BridgeError("permission_required") }
    let application = AXUIElementCreateApplication(running.processIdentifier)
    AXUIElementSetMessagingTimeout(application, 0.4)
    // Electron's documented assistive-client handshake exposes semantic labels
    // in already-authorized applications. It never requests or changes macOS TCC.
    // https://www.electronjs.org/docs/latest/tutorial/accessibility/
    _ = AXUIElementSetAttributeValue(application, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    return (running, application)
}

private func publicURL(_ e: AXUIElement) -> URL? {
    if let url = axAttr(e, "AXURL") as? URL { return url }
    return URL(string: axText(e, "AXURL"))
}
private func onClientOrigin(_ url: URL, _ origin: URL? = nil) -> Bool {
    guard let host = url.host, ["127.0.0.1", "localhost", "::1", "[::1]"].contains(host.lowercased()),
          let scheme = url.scheme, ["http", "https"].contains(scheme),
          url.port != nil, url.user == nil, url.password == nil else { return false }
    guard let origin = origin else { return true }
    return host == origin.host && scheme == origin.scheme && url.port == origin.port
}
private func conversationID(_ url: URL) -> String? {
    let parts = url.path.split(separator: "/")
    guard parts.count == 2, parts[0] == "c", let uuid = UUID(uuidString: String(parts[1])),
          String(parts[1]).lowercased() == uuid.uuidString.lowercased() else { return nil }
    return uuid.uuidString.lowercased()
}
private struct Nav {
    let window: AXUIElement
    let origin: URL
    let links: [(String, String, AXUIElement)]
}

private func clientDocument(_ app: AXUIElement) throws -> (AXUIElement, AXUIElement, URL) {
    guard let window = axElement(app, "AXMainWindow") ?? axElement(app, "AXFocusedWindow") else {
        throw BridgeError("window_unavailable")
    }
    var queue = [(window, 0)], i = 0, candidates: [(AXUIElement, URL)] = []
    while i < queue.count && i < 100 {
        let (e, depth) = queue[i]; i += 1
        if axRole(e) == "AXWebArea" {
            if let url = publicURL(e), onClientOrigin(url),
               ["AXTitle", "AXDescription"].contains(where: {
                   let name = axText(e, $0)
                   return name == "Antigravity" || name.hasSuffix(" - Antigravity")
               }) {
                candidates.append((e, url))
            }
            continue // Embedded web content is never a source of conversations.
        }
        if depth < 8 { queue.append(contentsOf: axChildren(e).prefix(80).map { ($0, depth + 1) }) }
    }
    guard candidates.count == 1, let (web, origin) = candidates.first else { throw BridgeError("client_window_unavailable") }
    return (window, web, origin)
}

private func navigation(_ app: AXUIElement) throws -> Nav {
    let (window, web, origin) = try clientDocument(app)
    var queue = [(web, 0)], i = 0
    var sidebar: AXUIElement?
    while i < queue.count && i < 140 {
        let (e, depth) = queue[i]; i += 1
        if depth > 0 && axRole(e) == "AXWebArea" { continue }
        if ["Sidebar", "侧边栏", "側邊欄"].contains(axText(e, "AXDescription")) ||
           ["Sidebar", "侧边栏", "側邊欄"].contains(axText(e, "AXTitle")) { sidebar = e; break }
        if depth < 16 && ["AXWebArea", "AXGroup", "AXScrollArea", "AXSplitGroup", "AXList", "AXLandmarkNavigation"].contains(axRole(e)) {
            queue.append(contentsOf: axChildren(e).prefix(80).map { ($0, depth + 1) })
        }
    }
    guard let sidebar = sidebar else { throw BridgeError("sidebar_unavailable") }
    var links: [(String, String, AXUIElement)] = [], hasHome = false
    queue = [(sidebar, 0)]; i = 0
    while i < queue.count && i < 1500 {
        let (e, depth) = queue[i]; i += 1
        switch axRole(e) {
        case "AXLink":
            if let url = publicURL(e), onClientOrigin(url, origin) {
                if url.path == "/" && url.query == nil { hasHome = true }
                if let id = conversationID(url) {
                    let label = [axText(e, "AXDescription"), axText(e, "AXTitle")].first { !$0.isEmpty } ?? ""
                    links.append((id, String(label.prefix(190)), e))
                }
            }
        case "AXWebArea", "AXButton", "AXPopUpButton", "AXStaticText", "AXImage": break
        default:
            if depth < 22 { queue.append(contentsOf: axChildren(e).prefix(256).map { ($0, depth + 1) }) }
        }
    }
    guard hasHome else { throw BridgeError("sidebar_layout_changed") }
    return Nav(window: window, origin: origin, links: links)
}

private func run() throws -> [String: Any] {
    let args = Array(CommandLine.arguments.dropFirst())
    if args == ["quota"] { return try quotaSnapshot() }
    let target: UUID?
    if args == ["list"] {
        target = nil
    } else if args.count == 2, args[0] == "open", let uuid = UUID(uuidString: args[1]) {
        target = uuid
    } else {
        throw BridgeError("invalid_target")
    }
    let (running, app) = try appAX()
    let nav = try navigation(app)
    guard let target else {
        return ["ok": true, "rows": nav.links.map { ["id": $0.0, "title": $0.1, "selected": conversationID(nav.origin) == $0.0] as [String: Any] }]
    }
    let id = target.uuidString.lowercased()
    guard let match = nav.links.first(where: { $0.0 == id }),
          let liveURL = publicURL(match.2), onClientOrigin(liveURL, nav.origin),
          conversationID(liveURL) == id else { throw BridgeError("target_unavailable") }
    // Hold the original AX element for the exact press. A removed row fails rather
    // than navigating by title, coordinates, ordinal position, or a stored URI.
    guard running.activate(options: []) else { throw BridgeError("activate_failed") }
    _ = AXUIElementPerformAction(nav.window, kAXRaiseAction as CFString)
    guard AXUIElementPerformAction(match.2, kAXPressAction as CFString) == .success else {
        throw BridgeError("press_failed")
    }
    let end = Date().addingTimeInterval(2.0)
    repeat {
        // Reacquire the actual main document: navigating may replace the renderer's AX node.
        if running.isActive, let (window, _, url) = try? clientDocument(app), CFEqual(window, nav.window),
           onClientOrigin(url, nav.origin), conversationID(url) == id {
            return ["ok": true, "id": id, "verified": true]
        }
        RunLoop.current.run(until: Date().addingTimeInterval(0.08))
    } while Date() < end
    throw BridgeError("target_unconfirmed")
}

let output: [String: Any]
do { output = try run() }
catch let e as BridgeError { output = ["ok": false, "code": e.code] }
catch { output = ["ok": false, "code": "unavailable"] }
if let bytes = try? JSONSerialization.data(withJSONObject: output) { FileHandle.standardOutput.write(bytes) }
