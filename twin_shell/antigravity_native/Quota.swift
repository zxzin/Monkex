import ApplicationServices
import Foundation

// Observe quota labels in the desktop application's already-open Settings > Models & Usage dialog.
private func quotaName(_ e: AXUIElement) -> String {
    for key in ["AXDescription", "AXTitle"] {
        let s = axText(e, key)
        if !s.isEmpty { return s }
    }
    return ""
}

private func quotaPanel(_ window: AXUIElement) -> AXUIElement? {
    var queue = [(window, 0)], index = 0, official: [AXUIElement] = []
    while index < queue.count && index < 110 {
        let (e, depth) = queue[index]; index += 1
        if axRole(e) == "AXWebArea" {
            guard let url = axAttr(e, "AXURL") as? URL,
                  let host = url.host, ["127.0.0.1", "localhost", "[::1]", "::1"].contains(host),
                  url.port != nil, ["http", "https"].contains(url.scheme ?? ""),
                  url.user == nil, url.password == nil,
                  ["AXTitle", "AXDescription"].contains(where: {
                      let name = axText(e, $0)
                      return name == "Antigravity" || name.hasSuffix(" - Antigravity")
                  }) else { continue }
            official.append(e)
        } else if depth < 9 {
            queue += axChildren(e).prefix(80).map { ($0, depth + 1) }
        }
    }
    guard official.count == 1, let web = official.first else { return nil }
    queue = [(web, 0)]; index = 0
    while index < queue.count && index < 140 {
        let (e, depth) = queue[index]; index += 1
        if depth > 0 && !["AXGroup", "AXDialog", "AXSheet", "AXScrollArea"].contains(axRole(e)) { continue }
        if ["Settings", "设置", "設定"].contains(quotaName(e)) { return e }
        if depth < 14 { queue += axChildren(e).prefix(32).map { ($0, depth + 1) } }
    }
    return nil
}

private func quotaHeading(_ e: AXUIElement) -> String {
    // Prefer the heading's own static text over its combined accessibility label.
    let texts = axChildren(e).filter { axRole($0) == "AXStaticText" }
        .map { axText($0, "AXValue") }.filter { !$0.isEmpty }
    return texts.first ?? quotaName(e)
}

private func quotaLines(_ panel: AXUIElement) -> [String] {
    let pattern = #"(?i)(?:Weekly Limit Remaining|(?:Five|5)[ -]Hour Limit Remaining|(?<![\d.])\d{1,3}(?:\.\d{1,2})?\s*%)"#
    guard let rx = try? NSRegularExpression(pattern: pattern) else { return [] }
    var work = [(panel, 0)], budget = 650
    var lines: [String] = [], inModelsPage = false, inGroup = false
    while let (e, depth) = work.popLast(), budget > 0 {
        budget -= 1
        switch axRole(e) {
        case "AXHeading":
            let s = quotaHeading(e)
            if ["Models & Usage", "模型与用量", "模型和用量"].contains(s) || s.hasPrefix("Models & Usage Refresh quota") {
                inModelsPage = true
            }
            if inModelsPage {
                inGroup = s.range(of: #"^(?:Gemini(?: [a-zA-Z0-9. -]{1,40})?|Claude (?:and|&) GPT models|Gemini 模型|Claude 和 GPT 模型)$"#, options: [.regularExpression, .caseInsensitive]) != nil
                lines.append(inGroup ? "group:" + s : "section:")
            }
        case "AXStaticText" where inModelsPage && inGroup:
            let ns = axText(e, "AXValue") as NSString
            for m in rx.matches(in: ns as String, range: NSRange(location: 0, length: ns.length)) {
                lines.append(ns.substring(with: m.range))
            }
        case "AXGroup", "AXScrollArea", "AXDialog", "AXSheet", "AXList":
            if depth < 24 { work += axChildren(e).prefix(96).reversed().map { ($0, depth + 1) } }
        default: break
        }
    }
    return budget > 0 ? lines : []
}

func quotaSnapshot() throws -> [String: Any] {
    let (_, app) = try appAX()
    let windows = axAttr(app, "AXWindows") as? [AXUIElement] ?? []
    var reading: [String]?
    for w in windows.prefix(8) where (axAttr(w, "AXMinimized") as? Bool) != true {
        if let panel = quotaPanel(w) {
            let sample = quotaLines(panel)
            guard sample.contains(where: { $0.hasSuffix("%") }) else { continue }
            guard reading == nil else { throw BridgeError("quota_panel_unavailable") }
            reading = sample
        }
    }
    guard let reading else { throw BridgeError("quota_panel_unavailable") }
    return ["ok": true, "lines": reading]
}
