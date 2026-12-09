import Foundation
#if os(Linux)
import FoundationNetworking
#endif

@main
@MainActor
private enum AccountPlatformTests {
    static func main() throws {
        ignoresOldAppleCallbacks()
        print("PASS obsolete Apple callbacks cannot publish alerts")
        try failedKeychainDeleteCannotRestore()
        print("PASS failed Keychain deletion cannot restore the signed-out session")
    }

    static func ignoresOldAppleCallbacks() {
        let keychain = KeychainSessionStore(service: "drome.tests.apple.\(UUID())")
        let model = AppModel(keychain: keychain)
        let original = model.accountSessionIdentity
        precondition(model.appleSignInRequestNonce(in: original) != nil)
        model.signOut()
        let current = model.accountSessionIdentity
        precondition(current != original)

        model.completeAppleSignIn(identityToken: "old-token", label: nil, in: original)
        precondition(model.accountAlert == nil, "an obsolete Apple success must not post a missing-nonce alert")

        precondition(model.appleSignInRequestNonce(in: current) != nil)
        model.appleSignInFailed("Late Apple failure", in: original)
        precondition(model.accountAlert == nil, "an obsolete Apple failure must not post an alert")
        model.appleSignInFailed("Current Apple failure", in: current)
        precondition(model.accountAlert?.message == "Current Apple failure", "the current callback still reports errors")
    }

    static func failedKeychainDeleteCannotRestore() throws {
        let service = "drome.tests.keychain.\(UUID())"
        let store = KeychainSessionStore(service: service)
        securityItem = Data(#"{"version":1,"accountId":42,"accessToken":"legacy","refreshToken":"old"}"#.utf8)
        let active = makeSession(store: store)
        active.restore()
        precondition(active.account?.id == 42 && active.account?.label == nil, "legacy items must still restore")

        deleteFails = true
        active.clear()
        precondition(active.account == nil, "local sign-out must clear memory even when the Keychain rejects deletion")
        let relaunched = makeSession(store: KeychainSessionStore(service: service))
        relaunched.restore()
        precondition(relaunched.account == nil, "a relaunch must not restore the signed-out account")

        deleteFails = false
        relaunched.restore()
        precondition(relaunched.account == nil && securityItem == nil, "restore must finish the pending deletion")

        let initial = SessionTokens(accountId: 42, accessToken: "a", refreshToken: "r", label: "Example")
        try relaunched.install(initial)
        deleteFails = true
        relaunched.clear()
        let newer = SessionTokens(accountId: 42, accessToken: "a2", refreshToken: "r2", label: "Example")
        try relaunched.install(newer)
        precondition(store.load() == newer, "a saved sign-in must replace the pending removal")
        deleteFails = false
        relaunched.clear()
    }

    private static func makeSession(store: KeychainSessionStore) -> AccountSession {
        AccountSession(store: store, refresh: { _ in fatalError("unexpected refresh") }, isUnauthorized: { _ in false })
    }
}

// Platform adapters for compiling the model without launching the app.
struct WidgetCenter {
    static let shared = Self()
    func reloadAllTimelines() {}
}

enum WidgetPaceCheck { static func clear() {} }
enum PhotoStore {
    static func deleteFile(forRef: String) {}
    static func deleteAllFiles() -> Bool { true }
}

enum AppleNonce {
    static func generate() -> (raw: String, hashedForApple: String) { ("nonce", "hashed-nonce") }
}

func exportErrorText(_ error: Error) -> String { String(describing: error) }

#if os(Linux)
func unexpectedNetworkRequest(for request: URLRequest) async throws -> (Data, URLResponse) {
    fatalError("unexpected network request in a platform regression test")
}
#endif

// In-memory Security shim. A rejected delete leaves the stored bytes intact.
typealias CFDictionary = [String: Any]
typealias CFTypeRef = Any
typealias OSStatus = Int32

let kSecClass = "class"
let kSecClassGenericPassword = "generic"
let kSecAttrService = "service"
let kSecAttrAccount = "account"
let kSecValueData = "data"
let kSecAttrAccessible = "accessible"
let kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly = "this-device"
let kSecReturnData = "return-data"
let kSecMatchLimit = "limit"
let kSecMatchLimitOne = "one"
let errSecSuccess: OSStatus = 0
let errSecItemNotFound: OSStatus = -25300
private var securityItem: Data?
private var deleteFails = false

func SecItemUpdate(_ query: CFDictionary, _ values: CFDictionary) -> OSStatus {
    guard securityItem != nil else { return errSecItemNotFound }
    securityItem = values[kSecValueData] as? Data
    return errSecSuccess
}

func SecItemAdd(_ values: CFDictionary, _ result: UnsafeMutablePointer<CFTypeRef?>?) -> OSStatus {
    securityItem = values[kSecValueData] as? Data
    return errSecSuccess
}

func SecItemCopyMatching(_ query: CFDictionary, _ result: UnsafeMutablePointer<CFTypeRef?>) -> OSStatus {
    guard let securityItem else { return errSecItemNotFound }
    result.pointee = securityItem
    return errSecSuccess
}

func SecItemDelete(_ query: CFDictionary) -> OSStatus {
    if deleteFails { return -25308 }
    securityItem = nil
    return errSecSuccess
}
