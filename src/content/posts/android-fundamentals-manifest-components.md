---
author: Amal PK
pubDatetime: 2026-12-05T06:30:00.000Z
title: "The Manifest Is the Attacker's Map"
featured: true
draft: false
tags:
  - "android"
  - "android security"
  - "mobile security"
  - "android fundamentals"
  - "AOSP"
  - "MASTG"
description: "Read AndroidManifest.xml as an attack-surface map: identity, target-SDK gating, permissions, app flags, components, intent filters, and where the map ends."
collection: android/android-fundamentals
---

_Part 5 of the series **Android Fundamentals for Security Testers** ([Part 1](/posts/android-fundamentals-what-android-is/) · [Part 2](/posts/android-fundamentals-dex-art-execution/) · [Part 3](/posts/android-fundamentals-apk-signing/) · [Part 4](/posts/android-fundamentals-uids-sandbox/))._

Every Android assessment starts with the same file. Before you decompile anything, intercept anything or run a single tool against a device, you open `AndroidManifest.xml`, because it is where an app tells the operating system what it is, what it wants and who may talk to it.

**TL;DR:** the manifest is the app's declaration to the OS: every component it registers, every permission it asks for or defines, and every entry point it exposes to other apps. Most of an app's *declared* inter-app attack surface can be inventoried from it before you read a line of decompiled code, and knowing where that inventory ends matters as much as building it.

## What the system does with the manifest

When an app is installed, the package manager parses its manifest and records what the app is: its package name, the SDK versions it targets, the permissions it requests and defines, and its activities, services, receivers and providers. From then on, the system uses that record to route intents, decide who may start what, and enforce permissions.

Components exist, as far as the system is concerned, only if they are declared. Receivers are the exception: they can also be registered at runtime in code, which is a gap we return to at the end. Everything else in this post follows from one sentence: the manifest states who may reach what, and testing starts by counting the doors.

### Four views of the same manifest

There is not one manifest, there are four, and mixing them up is a classic mistake.

| View                | Where you see it                        | What it contains                                              | Trust it for                        |
| ------------------- | --------------------------------------- | ------------------------------------------------------------- | ----------------------------------- |
| **Source manifest** | Project repo (`src/main`)               | What the developer wrote; often no `package`, no `<uses-sdk>` | Reading intent, not the final truth |
| **Merged manifest** | Android Studio, *Merged Manifest* tab   | Source + every library's manifest + Gradle values             | What the build produced             |
| **APK manifest**    | `apktool d` or `aapt2` on the built APK | The merged result as shipped, binary XML until decoded        | **Your inventory**                  |
| **System record**   | `adb shell dumpsys package <package>`   | What the package manager parsed at install                    | Checking the installed state        |

Of the four, the built APK's manifest, merged and final, is the one to analyze. Always decode it from the APK; never trust the source repo's copy. The decode is one command each: `apktool d app.apk` for the full merged manifest, `aapt2 dump badging app.apk` for a thirty-second overview, `dumpsys package <package>` for what the system actually parsed, and, on Linux or WSL, drozer's `run app.package.attacksurface <package>` as a cross-check of your table.

## The element map

```text
<manifest>                      root: package identity (sharedUserId is deprecated)
├── <uses-sdk>                  minimum and target SDK (usually injected from Gradle)
├── <uses-permission>           permissions the app requests
├── <permission>                permissions the app defines for others
├── <uses-feature>              hardware and software features the app expects
├── <queries>                   other apps the app needs to see (Android 11+)
└── <application>               app-wide flags
    ├── <activity> / <activity-alias>
    ├── <service>
    ├── <receiver>
    ├── <provider>
    │   ├── <grant-uri-permission>
    │   └── <path-permission>
    ├── <meta-data>             free-form key-value data
    └── <uses-library>          shared libraries

Each component can contain <intent-filter> → <action>, <category>, <data>
```

## Identity and target SDK

**Identity.** The root element normally carries the package name; in modern projects it is missing because the namespace lives in Gradle and the build injects the package into the final manifest. Two names are worth separating:

- The **application ID** is the app's identity on the device and the store: what you pass to `adb`, what appears in `dumpsys`, what the UID assignment keys off.
- The **namespace** is what the code is organized under; relative names like `.activities.LoginActivity` resolve against it.

**Version and SDK targets.** `<uses-sdk>` is absent from the source file (`minSdkVersion` and `targetSdkVersion` come from the build), but their consequences are visible everywhere. `targetSdk` is the most security-loaded number in the app: it selects which behaviour model the developer opted into.

| Platform behaviour                                           | Gate   | Why it matters                                                                                                                       |
| ------------------------------------------------------------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| Runtime permissions                                          | API 23 | Older targets get dangerous permissions auto-granted at install: a 2015-era model still installable today                           |
| User-added CAs trusted by default                            | API 23 | Apps targeting API ≤ 23 also trust user-installed CAs, so your interception certificate "just works" without a network security config |
| Cleartext HTTP blocked by default                            | API 28 | Below it, plain HTTP is allowed unless explicitly disabled                                                                           |
| Scoped storage enforced                                      | API 30 | Below it, `requestLegacyExternalStorage` can restore the old shared-storage model                                                    |
| Explicit `android:exported` required for filtered components | API 31 | Below it, components silently inherit exported state from their filters                                                              |
| `adb backup` limited to debuggable apps                      | API 31 | Non-debuggable app data no longer leaves via `adb backup`                                                                            |
| Notification permission                                      | API 33 | `POST_NOTIFICATIONS` becomes a runtime permission                                                                                    |

An old `targetSdk` is itself a finding: it tells you which defaults the app is *not* getting. A banking app still targeting API 25 is an app that installs with dangerous permissions pre-granted, and that single line reshapes your whole test plan.

## Application flags

The attributes on `<application>` set app-wide behaviour. An element carrying the flags worth checking reads (shortened):

```xml
<application android:name=".ShopApplication"
             android:allowBackup="true"
             android:debuggable="true"
             android:usesCleartextTraffic="true" ... >
```

**`android:debuggable`**: whether a debugger may attach to the app.

- `true`: debuggers attach freely, `run-as` works, JDWP is open, and on Android 12+ `adb backup` works even for apps that would otherwise exclude it. Expected in development builds; a finding in any release build.
- `false`: the default, and what every production app should ship with. Nothing to report.

**`android:allowBackup`**: whether the app's private data participates in backup and restore.

- `true` (the default): `databases/`, `shared_prefs/` and `files/` from the app's private-directory floor plan can leave the device through the user's cloud backup or device-to-device migration, and with no backup rules the entire private directory rides along.
- `false`: cloud backup is off. Device-to-device migration is not always covered by this flag across manufacturers, so check `dataExtractionRules` too.

**`android:usesCleartextTraffic`**: whether plain HTTP is allowed.

- `true`: plain HTTP works app-wide. In a messenger or banking app, the question becomes what travels unencrypted.
- `false` (the default since API 28): cleartext blocked, unless a `networkSecurityConfig` overrides it, which takes precedence over this flag entirely.

**`android:networkSecurityConfig`**: points to an XML resource with per-domain cleartext and trust-anchor rules.

- Present: open the file it names. Pinning, debug overrides and user-CA trust live there.
- Absent: platform defaults apply, and the defaults depend on the target SDK (see the table above).

**`android:name`**: a custom `Application` subclass. Initialization code (SDK setup, keys, debug switches) lives in this class; read it early.

Related mechanics:

- **Backup mechanics changed.** `adb backup` normally excludes data for apps targeting Android 12+, but a *debuggable* app opts back in: with both flags set, backup is open on either path. Also, `allowBackup="false"` disables cloud backup, but device-to-device migration is not always covered by that flag across manufacturers.
- **Cleartext precedence.** The platform default blocks cleartext from API 28; a network security configuration, when present, takes over from the manifest flag. Standard HTTP stacks follow it; an app using a low-level API or a badly configured cross-platform framework may not.
- **What's absent teaches too.** No `networkSecurityConfig`, no `dataExtractionRules`/`fullBackupContent`, no `testOnly`: the defaults apply. Look up what those defaults are for the app's target SDK. That lookup *is* the finding for apps like a messenger with `allowBackup="true"` and no rules: chat databases leave the device through the user's own backup.

## Permissions

### Requested permissions

`<uses-permission>` lists the capabilities the app carries: read it as the set of powers that transfer to whoever can make the app act on their behalf.  Grouped by what the user must do to grant them:

| Grant type | Permissions |
| ---------- | ----------- |
| **Runtime** (user approves in a prompt) | `READ_EXTERNAL_STORAGE`, `WRITE_EXTERNAL_STORAGE`, `READ_MEDIA_IMAGES`, `SEND_SMS`, `CALL_PHONE`, `RECORD_AUDIO`, `CAMERA`, `ACCESS_FINE_LOCATION`, `BLUETOOTH_CONNECT`, `POST_NOTIFICATIONS` |
| **Special** (user toggles in system settings) | `WRITE_SETTINGS`, `REQUEST_INSTALL_PACKAGES` |
| **Install-time, normal** (granted automatically) | `INTERNET`, `BLUETOOTH`, `NFC`, `SET_WALLPAPER`, `KILL_BACKGROUND_PROCESSES` |

Reading rules, with the scenarios they produce:

- **Communications and sensors** (`SEND_SMS`, `CALL_PHONE`, `CAMERA`, `RECORD_AUDIO`, `ACCESS_FINE_LOCATION`) make an unprotected exported component high-value: whoever can trigger it acts with the app's grants. A shopping app requesting `SEND_SMS` is not just over-privileged; its SMS-adjacent code paths are now your priority targets, because premium SMS fraud is a real monetization path.
- **Storage, old and new together** (`READ_EXTERNAL_STORAGE` + `READ_MEDIA_IMAGES`) means the app spans the pre- and post-scoped-storage worlds. Its storage code likely has a legacy path; test it against both models.
- **Special access** (`REQUEST_INSTALL_PACKAGES`) is the capability an APK-dropper needs. The manifest alone does not make it a finding, but it tells you exactly which capability to hunt for in code: where does this app get its second APK from?
- **A request is not a grant, and a grant is not use.** The manifest gives the ceiling, not the behaviour. Deny the runtime prompt and watch what breaks: apps that crash or silently bypass on denial are their own finding.

### Defined permissions: gates the app mints

`<permission>` creates gates for *other* apps, each with a protection level:

| Level | Granted by | What it means |
| ----- | ---------- | ------------- |
| `normal` | Automatically at install | A gate with no gatekeeper; a malicious app simply requests it |
| `dangerous` | Runtime user prompt | The user approves the *requesting* app, with no idea what it unlocks in *yours* |
| `signature` | Same signing certificate only | The only level that truly binds callers to the developer, and the right default for anything sensitive |

Apps can also mint gates for other apps. Two defined permissions:

```xml
<permission android:name="com.example.shop.permission.NORMAL_ACCESS"
    android:protectionLevel="normal" />
<permission android:name="com.example.shop.permission.DANGEROUS_ACCESS"
    android:protectionLevel="dangerous" />
```

Neither is referenced anywhere else in the file: no component carries an `android:permission` attribute pointing at them. A gate that guards nothing is dead configuration that creates false confidence on a quick read. Worse, Android's own guidance on custom permissions documents how a malicious app can declare a permission with the *same name* and a weaker level, or exploit typos in permission strings. An orphaned gate is worse than no gate, because someone might believe in it.

### The misplaced attribute

Look closely at this receiver:

```xml
<receiver android:name=".receivers.PromoReceiver"
          android:exported="true"
          android:protectionLevel="dangerous">
```

`android:protectionLevel` belongs on `<permission>`. A receiver is gated with `android:permission`. As written, the attribute reads like protection but is not one, and the receiver is exported with no gate at all. **Search for `android:permission` to find real gates; never for protection levels.**

### Putting the two directions together

Android's guidance defines the exposed-component weakness with four conditions that must hold *at once*:

1. The component has no `android:permission`;
2. It performs a sensitive task that a permission the user already granted protects;
3. It is exported;
4. It does no manual permission check in code.

The manifest can prove three of the four here: no permission, exported, and a large set of granted permissions in the background (the grant-type table above). It cannot prove the fourth, which is what the component actually does. That is code, and it is why the inventory you build here is a list of *questions*, not a list of *conclusions*.

## Components: the doors

A typical app manifest declares somewhere between a dozen and two dozen components, and most of them are not exported. The interesting inventory is the exported minority. Here is a realistic set, the kind a shopping app ships, with the attributes that decide reachability:

**Activities (10)**

*Exported by design.* `SplashActivity` carries the `MAIN` / `LAUNCHER` filter; the launcher has to start it, so `exported="true"` is simply how the icon works.

*Deep links (2, exported).* `DeepLinkActivity` (`shop://deeplink`) and `ProductDetailsActivity` (`shop://product`), each with a `VIEW` + `BROWSABLE` filter and no path restriction.

*The interesting one.* `WebViewActivity` with `exported="true"` is one of the most common exposure findings in real APKs: any app can start it, and what it loads is decided by the intent it receives.

*Not exported (6).* `LoginActivity`, `SettingsActivity`, `ProfileActivity`, `OrderHistoryActivity`, `SupportChatActivity` and `AboutActivity` carry no filters and declare `exported="false"`, so only the app itself, same-UID apps and the system can start them. If one of these screens normally appears only after login, starting it directly is the classic first check on any build where it turns out to be exported.

**Receivers (3)**

- `SmsReceiver` and `BootCompletedReceiver` are not exported: they exist for system broadcasts (`SMS_RECEIVED`, `BOOT_COMPLETED`), which reach them regardless, because the system is exempt from the exported check.
- `PromoReceiver` is exported: a custom `PROMO_CODE` action plus a second filter for `Telephony.SECRET_CODE` with host `6822`. Typing `*#*#6822#*#*` in the dialer broadcasts straight to it, no intent object required. Diagnostics or promo panels behind dialer codes are a real pattern in production apps; enumerate them from every manifest and dial them.

**Services (3, one exported)**

`PushService` (the Firebase messaging callback) and `LocationTrackingService` are not exported. `SyncService` is exported with no gate, and its filters are decoration: since Android 5.0, `bindService()` rejects implicit intents, so it is reached by explicit component name, which the manifest provides. ([Android's guidance](https://developer.android.com/about/versions/lollipop/android-5.0-changes) is to declare no filters for services at all.) An exported sync service that carries credentials or tokens is where an assessment of this app starts.

**Providers (2)**

`ShopFileProvider` is the standard androidx `FileProvider`: `exported="false"` is required for it, but `grantUriPermissions="true"` means the app can hand out temporary read access to specific paths. `UserDataProvider` is exported with no `readPermission`: its `content://com.example.shop.userdata` authority is addressable by every app on the device. Providers are the only components with a built-in address: the authority string *is* the door, `readPermission`/`writePermission` are its locks, and `<path-permission>` rules belong in the inventory alongside them.

Counting up: 7 of the 18 components are exported, and none of the exported ones requires a permission to reach. The file contains no `android:permission` attribute anywhere, so for every exported component the four-condition check from the permissions section comes down to a single question: what does the code behind the door actually do with the intent it receives? Android's guidance on [permission-based access control to exported components](https://developer.android.com/privacy-and-security/risks/access-control-to-exported-components) is worth reading in full before you trust any gate you find.

Two habits cover the whole inventory. First, component names are hints, not facts: `UserDataProvider`, `OrderHistoryActivity` and `LocationTrackingService` say where to look first and prove nothing until the code is open. Second, exported is not the only path in: `<activity-alias>` can add a front door that looks like a component but isn't, bound services enforce permissions at *binding* time rather than by declaration, and `grantUriPermissions` can reach into components that `exported="false"` otherwise protects.

## Intent filters and deep links

Every `<intent-filter>` is a promise to handle something. Three parts:

- **`<action>`**: what is being asked, `VIEW` or a custom string.
- **`<category>`**: how it is being asked. Implicit resolution requires the `DEFAULT` category (present on nearly every activity above); `BROWSABLE` marks a filter triggerable from a browser or message.
- **`<data>`**: which URIs or MIME types match: scheme, host, path.

Three browsable deep links:

| Activity | Filter data | URI shape |
| -------- | ----------- | --------- |
| `DeepLinkActivity` | scheme `shop`, host `deeplink` | `shop://deeplink` |
| `ProductDetailsActivity` | scheme `shop`, host `product` | `shop://product` |

All three use custom schemes, none restricts a path, none uses `android:autoVerify`. Custom schemes have no owner: *any* app can register the same URI. For `https` links, App Links verification (`autoVerify` + a hosted assetlinks.json) is the mechanism that proves ownership.

Two questions decide whether a deep link is an asset or a liability:

1. **Verified `https` link, or custom scheme anyone can claim?** A malicious app registering the same custom scheme can intercept links meant for the target.
2. **What does the handler do with the data?** Android's deep-link guidance lists host validation bypass, cross-app scripting and even remote code execution in the app's permission context; it cites a real account-takeover that started with an intercepted link. Check every parameter against an allowlist and re-check authentication state before exposing anything sensitive.

One modern note: **Android 16 added default intent-redirection hardening**, so the system now detects the unparcel-nested-intent-and-launch pattern and raises a `StrictMode` violation. Version-pin that: on older targets the whole redirection class is wide open; on Android 16 it is partly closed by default. Intent redirection also has its own dedicated guidance page, and it is exactly why a deeplink redirect activity's name plus a grantable provider's authority is a combination worth chasing into the code.

## Where this shows up in real apps

Nothing above is specific to a training app. Walk through a few real-world shapes and the same manifest lines turn up with stakes attached.

Identity first. A banking app that exports its post-login activity invites the standard first test: launch the screen directly and see whether session state is enforced by the component or assumed by the flow. An enterprise app still targeting API 25 has a quieter version of the same problem: dangerous permissions arrive pre-granted at install, so the runtime-permission surface you would normally probe simply does not exist. Everything is already granted.

Data next. A messenger with `allowBackup="true"` and no backup rules ships its chat databases to the user's cloud backup and device-to-device migration; the manifest line told you before you read a single row of SQLite. A file manager that exports a file-browser activity next to a content provider hands you both ends of the classic path-traversal chain: the activity supplies the path, the provider serves it.

Then the doors most users never see. An IoT companion's `SECRET_CODE` receiver often opens a diagnostics panel that toggles device behaviour with no pairing check; dial the code and see what it toggles. An e-commerce app with a promo-code receiver and a deeplink redirect invites a flood of broadcast promo codes that bypasses the UI's rate limiting, plus an open redirection that can land a user on a phishing page *inside* the trusted app.

And one pattern that belongs to no app type at all: the merged manifest. Libraries contribute permissions and components nobody on the app team wrote, so the inventory always comes from the built APK, and "who asked for this?" is a real question with a real answer waiting in the merger markers.

## Everything else that can appear in a manifest

A single manifest never uses every element. Here is the rest of the vocabulary and why it matters:

| Element or attribute | What it does | Why it matters |
| -------------------- | ------------ | -------------- |
| `<uses-sdk>` | Minimum and target SDK | Low minimum keeps old defaults alive on old devices; low target skips protections |
| `<uses-feature>` | Expected hardware/software | Hints at capabilities such as NFC or camera |
| `<queries>` | Other apps/intents the app must see (Android 11+ package visibility) | Shows which other apps it talks to: chain potential |
| `<meta-data>` | Arbitrary key-value data on app or components | A common home for API keys and SDK configuration; read every entry |
| `<uses-library>` | Shared system libraries | Rarely critical; shows legacy dependencies |
| `<activity-alias>` | Alternate entry to an activity | Its own exported flag, filters, permission |
| `android:permission` on `<application>` | Default gate for the app's components | Check whether components override it |
| `android:permission`, `readPermission`, `writePermission` | The real gates on components and providers | Search for these, not protection levels |
| `<grant-uri-permission>`, `<path-permission>` | Narrow or widen what a provider shares | Defines grantable or separately gated paths |
| `android:process` | Runs a component in another process | Same UID, different crash domain |
| `android:isolatedProcess` | Service in an isolated, near-empty sandbox | How risky work gets caged (WebView's pattern) |
| `android:taskAffinity`, `launchMode` | Task/recent-screen behaviour | Task-hijacking family (StrandHogg) |
| `android:sharedUserId` | Shared UID between same-signed apps (deprecated) | Dissolves per-app isolation between those apps |
| `android:testOnly` | Marks a test build | Should not ship |
| `android:dataExtractionRules`, `fullBackupContent`, `backupAgent` | Backup scope and custom backup logic | What data leaves the device, and how |
| `android:networkSecurityConfig` | Points to the network security XML | Open the file and read it |
| `android:autoVerify` (in filters) | Triggers App Links domain verification | The ownership proof custom schemes never have |

## Where the map ends

The manifest is the best first file, but it is not the whole surface. Four things it cannot show:

- **Things registered at runtime.** Receivers registered in code have no manifest entry.
- **What the manifest points to.** The network security config, backup rules and FileProvider paths are separate resource files. A clean-looking manifest can point at a permissive config, and even a strict config governs only standard HTTP stacks.
- **What happens behind each door.** A deep-link handler may pass a URL straight into a WebView or a native bridge; the manifest shows that a provider grants URI permissions but not *how* or *to whom*. That is code.
- **Surfaces with no manifest entry.** Native code can open sockets and listen on local ports. And libraries can add components the app team never wrote, which is another reason to read the manifest from the built APK, never the source tree.

One more caution: **exposure is not a vulnerability.** An exported component with no permission is a precondition. A finding needs an effect: data read, action performed, boundary crossed. Android's definition of the exposed-component weakness requires a sensitive task and no permission check, not just the export.

## Five traps when reading a manifest

1. **Trusting the source manifest.** The APK's manifest is the inventory.
2. **Believing a protection level outside `<permission>`.** It does nothing on a receiver.
3. **Treating not-exported as safe.** URI grants, intent redirection and pending intents can still reach it.
4. **Treating exported as vulnerable.** It is a precondition, not an effect.
5. **Reading names as facts.** Component names are hints about where to read code.

When the map turns into recommendations, the fixes are mostly small and manifest-level: export only what must be reachable and declare `android:exported` explicitly on every component; gate sensitive components with a `signature` permission or enforce the check in code; ship with `debuggable="false"`; set backup rules deliberately; keep cleartext off; use verified `https` App Links instead of custom schemes; and validate every deep-link parameter. Each of the observations above maps to a page in Android's [security-risk guidance](https://developer.android.com/privacy-and-security/risks).

## What to take away

1. **Read the manifest in passes, not top to bottom.** Identity and target SDK, application flags, permissions in both directions, components, then intent filters.
2. **Triage by reachability and gate.** Exported, unguarded, with real input: that is where to start, and the four-conditions model tells you what completes a finding.
3. **Declarations are verifiable.** Every flag maps to a platform behaviour you can confirm with `adb` in seconds: faster than code reading, harder to argue with.
4. **Know the limits.** The manifest maps declared doors. Resources it points to, code behind the doors, runtime-registered surfaces and library contributions still need reading.
5. **Scenarios connect flags to impact.** `allowBackup` is trivia until you attach it to a messenger's chat database; `REQUEST_INSTALL_PACKAGES` is trivia until you hunt the dropper. The map is valuable because of the territory.

## Common questions

### Do I need to read the whole manifest of every app I test?
You need the component inventory, the permission list and the `<application>` flags, which is the whole file anyway, and the decode tools make it cheap. Skipping it means discovering entry points the hard way, during exploitation.

### The manifest shows a permission the source code never requested. Where did it come from?
The manifest merger: a library's manifest declared it. The Merged Manifest view in Android Studio (or the `tools:` markers in decoded output) shows which library contributed it.

### Is `exported="true"` always a vulnerability?
No. Launchers, deep links and share targets are exported by design. `exported="true"` is a door; the finding is what the component does for an untrusted caller. The manifest tells you where the doors are; the code tells you whether there is anything worth stealing behind them.

---

_Scope note: manifest behaviour reflects the documented platform model (AXML binary encoding, manifest merger, runtime permissions since API 23, cleartext default since API 28, scoped storage since API 30, exported enforcement and adb-backup limits since Android 12, notification permission since API 33, intent-redirection hardening in Android 16). The worked example is a deliberately vulnerable training app; every weakness in its manifest is intentional and published for training use. Test only apps you own, open-source apps, or training apps._
`
_Sources: [App manifest overview](https://developer.android.com/guide/topics/manifest/manifest-intro) · [`<application>` element](https://developer.android.com/guide/topics/manifest/application-element) · [`<permission>` element](https://developer.android.com/guide/topics/manifest/permission-element) · [Android 12 behaviour changes](https://developer.android.com/about/versions/12/behavior-changes-12) · [Android 5.0 behaviour changes](https://developer.android.com/about/versions/lollipop/android-5.0-changes) · [Network security configuration](https://developer.android.com/privacy-and-security/security-config) · [Intent filters](https://developer.android.com/guide/components/intents-filters) · [Mitigate security risks (hub)](https://developer.android.com/privacy-and-security/risks) · [Permission-based access control to exported components](https://developer.android.com/privacy-and-security/risks/access-control-to-exported-components) · [Custom permissions](https://developer.android.com/privacy-and-security/risks/custom-permissions) · [Unsafe use of deep links](https://developer.android.com/privacy-and-security/risks/unsafe-use-of-deeplinks) · [Intent redirection](https://developer.android.com/privacy-and-security/risks/intent-redirection) · [android:debuggable](https://developer.android.com/privacy-and-security/risks/android-debuggable) · [Security recommendations for backups](https://developer.android.com/privacy-and-security/risks/backup-best-practices) · [Cleartext communications](https://developer.android.com/privacy-and-security/risks/cleartext-communications) · [Verify App Links](https://developer.android.com/training/app-links/verify-android-applinks) · [Services overview](https://developer.android.com/guide/components/services) · [MASTG 0x05a - Android Platform Overview](https://mas.owasp.org/MASTG/0x05a-Platform-Overview/) · [MASTG 0x05g - Testing Network Communication](https://mas.owasp.org/MASTG/0x05g-Testing-Network-Communication/) - all URLs verified 2026-12-05._
