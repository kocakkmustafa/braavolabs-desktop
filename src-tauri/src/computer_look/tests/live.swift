// A small window for `live.rs`, inside the test itself: a process may read and capture its own windows
// without a permission of macOS. Made-up content only.
import AppKit

final class Drawing: NSView {
    override func draw(_ r: NSRect) { NSColor.systemTeal.setFill(); bounds.fill() }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .unknown }
}
var window: NSWindow!, price: NSTextField!, word: NSTextField!, button: NSButton!
var drawing: NSView?, second: NSWindow?, line: NSView?

func add<V: NSView>(_ v: V, _ frame: NSRect) -> V {
    v.frame = frame
    window.contentView!.addSubview(v)
    return v
}

@_cdecl("look_open") public func open() {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    window = NSWindow(contentRect: NSRect(x: 60, y: 90, width: 380, height: 320), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    window.title = "Look test"
    window.isReleasedWhenClosed = false
    let field = add(NSTextField(), NSRect(x: 20, y: 270, width: 340, height: 26))
    field.stringValue = "typed text"
    let secret = add(NSSecureTextField(), NSRect(x: 20, y: 230, width: 340, height: 26))
    secret.stringValue = "made-up"
    _ = add(NSTextField(labelWithString: "card 4242 4242 4242 4242"), NSRect(x: 20, y: 200, width: 340, height: 20))
    price = add(NSTextField(labelWithString: "price 100"), NSRect(x: 20, y: 170, width: 340, height: 20))
    word = add(NSTextField(labelWithString: "send it to Anna"), NSRect(x: 20, y: 140, width: 340, height: 20))
    button = add(NSButton(title: "Pay", target: nil, action: nil), NSRect(x: 20, y: 90, width: 90, height: 30))
    window.orderFrontRegardless()
    app.finishLaunching()
}

/// Lets the app live for so many milliseconds. Main thread only.
@_cdecl("look_run") public func run(_ ms: Int32) {
    let end = Date().addingTimeInterval(Double(ms) / 1000)
    while Date() < end {
        if let e = NSApp.nextEvent(matching: .any, until: Date().addingTimeInterval(0.01), inMode: .default, dequeue: true) { NSApp.sendEvent(e) }
    }
}

@_cdecl("look_do") public func act(_ what: Int32) {
    switch what {
    case 1: price.stringValue = "price 900"
    case 2: price.stringValue = "price 100"
    case 3: word.stringValue = "send it to Anne"
    case 4: word.stringValue = "send it to Anna"
    case 5: button.setFrameOrigin(NSPoint(x: 22, y: 90))
    case 6: button.setFrameOrigin(NSPoint(x: 20, y: 90))
    case 7: // Another window of the same size, place and title, with something else in it.
        let w = NSWindow(contentRect: window.contentRect(forFrameRect: window.frame), styleMask: window.styleMask, backing: .buffered, defer: false)
        w.title = window.title
        w.isReleasedWhenClosed = false
        let b = NSButton(title: "Delete all", target: nil, action: nil)
        b.frame = NSRect(x: 20, y: 90, width: 120, height: 30)
        w.contentView!.addSubview(b)
        w.orderFrontRegardless()
        second = w
    case 8: second?.close(); second = nil
    case 9: drawing = add(Drawing(), NSRect(x: 200, y: 20, width: 160, height: 100))
    case 10: drawing?.removeFromSuperview(); drawing = nil
    // The caret of macOS blinks only in the active app, which this test does not become: a line at its place, on and off.
    case 11:
        guard line == nil else { return }
        let v = add(NSView(), NSRect(x: 95, y: 274, width: 2, height: 18))
        v.wantsLayer = true
        v.layer!.backgroundColor = NSColor.controlAccentColor.cgColor
        line = v
    case 12: line?.removeFromSuperview(); line = nil
    case 13: window.close()
    default: break
    }
}

@_cdecl("look_window") public func number() -> UInt32 { UInt32(window.windowNumber) }
