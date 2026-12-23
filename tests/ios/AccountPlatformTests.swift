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
        try refreshesDayBoardAndClearsItAfterReset()
        print("PASS populated day board refresh and empty reset")
        try refreshesDayBoardAfterClosing()
        print("PASS day board advances after closing the day")
        try clampsDayBoardDisplayIndexAfterFinishingChallenge()
        print("PASS day board clamps the display index after the final day")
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

    static func refreshesDayBoardAndClearsItAfterReset() throws {
        let core = MockDromeCore()
        let model = AppModel(core: core)
        let first = ContainerPreset(id: "glass", name: "Glass", ml: 125, sortOrder: 1)
        let second = ContainerPreset(id: "bottle", name: "Bottle", ml: 500, sortOrder: 2)
        try core.updatePresets([second, first])
        model.refresh()
        guard let challenge = model.challenge, let today = model.todayState,
              let yesterday = model.yesterdayState else {
            preconditionFailure("the demo fixture should populate the day board")
        }
        precondition(model.summary?.challengeId == challenge.id)
        precondition(model.summary?.todayDayIndex == today.dayIndex)
        precondition(today.dayIndex == 14 && yesterday.dayIndex == 13)
        precondition(yesterday.waterDone && !yesterday.readingDone)
        precondition(model.presets == [first, second])

        model.logWater(preset: first)
        precondition(model.waterState?.totalMl == 2_017 && model.waterState == model.todayState?.water)
        precondition(model.lastWaterEventUuid != nil)
        model.logExtraDone(id: "job_application", effectiveDate: yesterday.date)
        precondition(model.weekExtraRevocableDates == ["job_application": yesterday.date])

        model.logExtraDone(id: "unknown")
        let alert = model.lastErrorMessage
        model.refresh()
        precondition(alert != nil && model.lastErrorMessage == alert)

        try core.resetAllData()
        model.refresh()
        precondition(model.challenge == nil && model.todayState == nil && model.summary == nil)
        precondition(model.waterState == nil && model.yesterdayState == nil && model.presets.isEmpty)
        precondition(model.weekExtraRevocableDates.isEmpty && model.lastWaterEventUuid == nil)
        precondition(model.lastErrorMessage == nil)
    }

    static func refreshesDayBoardAfterClosing() throws {
        let core = MockDromeCore()
        let model = AppModel(core: core)
        model.refresh()
        guard let oldToday = model.todayState else {
            preconditionFailure("the demo fixture should populate the day board")
        }

        model.closeDay()
        let pour = try core.logWater(ml: 125)
        model.noteExternalLog(pour)
        precondition(model.todayState?.date == pour.dayState.date)
        precondition(model.waterState?.totalMl == 125 && model.waterState?.paceTargetMl == 0)
        precondition(model.summary?.todayRawDayIndex == oldToday.dayIndex + 1)
        precondition(model.yesterdayState?.date == oldToday.date && model.yesterdayState?.isClosed == true)

        let focusedToday = try core.today()
        let focusedWater = try core.waterState()
        let focusedSummary = try core.summary()
        precondition(focusedToday.date == model.todayState?.date, "History should anchor to the board's day")
        precondition(focusedWater == model.waterState, "Both reads should show the same water state")
        precondition(focusedSummary.todayRawDayIndex == model.summary?.todayRawDayIndex,
                     "Both reads should identify the same challenge day")
    }

    static func clampsDayBoardDisplayIndexAfterFinishingChallenge() throws {
        let core = MockDromeCore()
        let today = try core.today().date
        try core.resetAllData()
        try core.createChallenge(NewChallenge(startDate: today, lengthDays: 1))
        try core.closeDay(date: today)
        guard let board = try core.dayBoardSnapshot() else {
            preconditionFailure("the finished challenge should still have a day board")
        }
        precondition(board.today.day.outOfRange && board.today.day.dayIndex == 2)
        precondition(board.today.dayIndex == 1 && board.summary.todayDayIndex == 1,
                     "Display indices should stop at the final challenge day")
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
