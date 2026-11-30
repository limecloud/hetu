import CoreGraphics
import Foundation

// 与Orca的SessionLockProbe一致：锁屏与权限独立，不能缓存当前会话状态。
enum ComputerSession {
    static let lockedMessage = "Mac 已锁屏或休眠。请唤醒并解锁 Mac，再重新观察窗口。"

    static var isLocked: Bool {
        isLocked(session: CGSessionCopyCurrentDictionary() as? [String: Any])
    }

    static func isLocked(session: [String: Any]?) -> Bool {
        (session?["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue ?? false
    }
}
