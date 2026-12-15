import AppKit
import CoreGraphics

// Read only window ownership and geometry. No titles, screenshots or activation.
let bundle = URL(fileURLWithPath: CommandLine.arguments[1]).resolvingSymlinksInPath()
let earliest = Double(CommandLine.arguments[2])!
let candidates = NSRunningApplication.runningApplications(withBundleIdentifier: "uk.cjam.t3bots")
    .filter { $0.bundleURL?.resolvingSymlinksInPath().path == bundle.path &&
        ($0.launchDate?.timeIntervalSince1970 ?? 0) >= earliest &&
        $0.isFinishedLaunching && !$0.isHidden && !$0.isTerminated }
guard candidates.count == 1, let app = candidates.first,
      let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
else { exit(1) }
for item in windows {
    guard item[kCGWindowOwnerPID as String] as? pid_t == app.processIdentifier,
          item[kCGWindowLayer as String] as? Int == 0,
          let alpha = item[kCGWindowAlpha as String] as? Double, alpha > 0,
          let bounds = item[kCGWindowBounds as String] as? [String: Double],
          (bounds["Width"] ?? 0) >= 320, (bounds["Height"] ?? 0) >= 240
    else { continue }
    print(app.processIdentifier)
    exit(0)
}
exit(1)
