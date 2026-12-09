---
author: Amal PK
pubDatetime: 2026-12-08T18:30:00.000Z
title: "Activities and Services: The Doors With a Screen and the Doors Without"
featured: false
draft: false
tags:
  - "android"
  - "android security"
  - "mobile security"
  - "android fundamentals"
  - "AOSP"
  - "MASTG"
description: "Activities are the visible doors, services the invisible ones. How launch modes, exported flags, foreground service types and intent matching create findings."
collection: android/android-fundamentals
---

_Part 6 of the series **Android Fundamentals for Security Testers** ([Part 1](/posts/android-fundamentals-what-android-is/) · [Part 2](/posts/android-fundamentals-dex-art-execution/) · [Part 3](/posts/android-fundamentals-apk-signing/) · [Part 4](/posts/android-fundamentals-uids-sandbox/) · [Part 5](/posts/android-fundamentals-manifest-components/))._

**TL;DR:** An activity is a screen the user sees. A service is code that runs without one. Both are declared in the manifest, both are started through intents, and both become attack surface when `exported="true"` lets any app in without a check. This part covers what each component is, how its lifecycle works at overview level, the manifest attributes that turn them into whole vulnerability families (`launchMode`, `taskAffinity`, foreground service types), the matching rules that decide whether your intent even arrives, and how to test an exported activity or service.

## The manifest under test

Everything below runs against one manifest. It is deliberately ordinary: components exported with no `android:permission` gates anywhere, no task attributes, no matching flags, `minSdkVersion` 24 and `targetSdkVersion` 34. Keep it in mind; every grep and probe later in this post points at it:

```xml
<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">

    <uses-sdk android:minSdkVersion="24" android:targetSdkVersion="34" />

    <uses-permission android:name="android.permission.INTERNET" />
    <uses-permission android:name="android.permission.CAMERA" />
    <uses-permission android:name="android.permission.ACCESS_FINE_LOCATION" />
    <uses-permission android:name="android.permission.READ_MEDIA_IMAGES" />

    <application
        android:name=".InsecureApplication"
        android:allowBackup="true"
        android:icon="@mipmap/ic_launcher"
        android:label="@string/app_name"
        android:theme="@style/Theme.App">

        <activity android:name=".EntranceActivity" android:exported="true">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>

        <activity android:name=".activities.LoginActivity" android:exported="true">
            <intent-filter>
                <action android:name="com.example.insecure.action.LOGIN" />
                <category android:name="android.intent.category.DEFAULT" />
            </intent-filter>
        </activity>

        <activity android:name=".activities.AccountActivity" android:exported="true" />

        <activity android:name=".activities.HelpCenterActivity" android:exported="true">
            <intent-filter>
                <action android:name="com.example.insecure.action.HELP_CENTER" />
                <category android:name="android.intent.category.DEFAULT" />
            </intent-filter>
        </activity>

        <activity android:name=".activities.StorageActivity" android:exported="true" />

        <activity android:name=".activities.WebViewActivity" android:exported="false" />

        <service android:name=".services.DiagnosticsService" android:exported="true">
            <intent-filter>
                <action android:name="com.example.insecure.action.DIAGNOSTICS" />
            </intent-filter>
        </service>

        <service android:name=".services.CredentialsService" android:exported="true">
            <intent-filter>
                <action android:name="com.example.insecure.action.ACCOUNT_SYNC" />
            </intent-filter>
        </service>
    </application>
</manifest>
```

## Two kinds of door

| Property            | Activity                                       | Service                                                    |
| ------------------- | ---------------------------------------------- | ---------------------------------------------------------- |
| What it is          | A single screen the user interacts with        | Work that runs without a user interface                    |
| Started by          | `startActivity()` with an intent               | `startService()`, `startForegroundService()` or `bindService()` |
| Where it runs       | The app's main thread, in the app's process    | The app's main thread, in the app's process (unless you move it) |
| What an outside caller gets | A screen, with data and state they supply | Code execution or an interface into the app's UID, with no screen |
| Typical gate        | `android:permission` or an in-code check       | `android:permission` or an in-code caller check            |

Neither runs as the user. Both run as the app's own UID, which is why reaching them from outside matters: the code that answers the call is the target app, running with the target's permissions.

## Activities: the screens

An activity is a single, focused screen. Every launcher icon starts one, and every screen the user navigates to is one. Each component must be declared in the manifest, with its class name, its exported state and optional intent filters. Anything not declared there is invisible to the system and never runs.

The LoginActivity declaration in that manifest reads:

```xml
<activity android:name=".activities.LoginActivity" android:exported="true">
    <intent-filter>
        <action android:name="com.example.insecure.action.LOGIN" />
        <category android:name="android.intent.category.DEFAULT" />
    </intent-filter>
</activity>
```

### How an activity starts

Apps ask, system services decide, and Binder tells the service who asked. Starting an activity is this in action.

1. The caller's framework code, running in the caller's process, asks the system to start the activity.
2. The system service in `system_server` receives the request, stamped with the caller's UID by Binder.
3. It decides: is the target declared, is it exported (or in the same app), does the caller hold any required permission, does an explicit intent match the target's filters (more on this below), and is a background caller allowed to start an activity right now?
4. If the answer is yes, the system makes sure the target app's process exists, starting it from Zygote if needed, and then creates the activity.

### Tasks and launch modes

Activities live in **tasks**: stacks of screens the user moves through. Two manifest attributes shape how:

- **`taskAffinity`** says which task an activity prefers to belong to. By default all of an app's activities share one affinity, and a task takes the affinity of its root activity.
- **`launchMode`** says how new instances relate to existing ones.

| `launchMode`              | Meaning                                                                                  |
| ------------------------- | ---------------------------------------------------------------------------------------- |
| `standard` (default)      | A new instance each time                                                                 |
| `singleTop`               | Reuse the instance if it is already at the top of the task, otherwise create a new one   |
| `singleTask`              | One instance, at the root of its task; later intents are delivered to it                 |
| `singleInstance`          | Like `singleTask`, but the activity is alone in its task                                 |
| `singleInstancePerTask`   | Like `singleTask`, but one instance per task (the newest of the five values)             |

For a tester, `singleTop`, `singleTask` and the other reuse modes raise a simple question: **when a second intent arrives at an existing instance (through `onNewIntent`), does the app check it as carefully as it checked the first?** An instance may already be past the login screen when a new intent shows up.

### The lifecycle, at overview level

An activity moves through a set of callbacks, driven by the system:

`onCreate` → `onStart` → `onResume` (visible and interactive) → `onPause` → `onStop` → (coming back: `onRestart` → `onStart` ...) → `onDestroy`

Two security questions sit on top of that machinery:

1. **Process death is normal.** The system can kill a backgrounded app's process whenever it needs memory, then re-create the activity later from saved state. An app that "forgets" your data after a background trip is mishandling this. The security version of the question is the opposite: **when the system re-creates an activity, does the app re-check that the user is still allowed to see it, or does it assume that being here means the login happened?** That is worth testing explicitly.
2. **Visible does not mean authenticated.** Nothing in the lifecycle re-checks whether the user may see a screen. That is app code, and an exported activity can be started without ever passing through the screens that normally come first.

### The attributes that matter

| Attribute                  | What it does                                                                                     | Security relevance                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `exported`                 | Who outside the app may start it                                                                 | `true` on a sensitive screen is the gate-or-doormat test. Required explicitly on API 31+ when a filter exists |
| `permission`               | A permission the caller must hold                                                                | The right way to keep a sensitive activity exported but gated                                   |
| `launchMode`               | How instances map to tasks (table above)                                                         | Reuse modes affect which intents reach an existing instance                                     |
| `taskAffinity`             | Which task the activity prefers to join                                                          | The core of the task-hijacking family below                                                     |
| `allowTaskReparenting`     | Lets an activity move to the task it has an affinity with when that task next comes forward (default `false`; limited to `standard` and `singleTop`) | The other half of the task-hijacking family          |
| `excludeFromRecents`       | Keeps the task out of the recent-apps list                                                       | A UI choice, not a protection: screenshots in recents are controlled in code                    |
| `intentMatchingFlags`      | Opts the activity into stricter intent matching on Android 16+ (see "Intent matching")    | Changes which explicit intents are accepted                                                     |

**On a device**: the direct-launch test, against a test app on an Android 17 device:

```text
┌──(trace@logs)-[/tmp/and]
└─$ adb shell am start -n com.example.insecure/.activities.AccountActivity
Starting: Intent { cmp=com.example.insecure/.activities.AccountActivity }
```

`AccountActivity` opened straight onto the account screen (account number, balance, and a session token rendered in the UI) with no login check of any kind. `HelpCenterActivity` and `StorageActivity` behaved the same. The only component that held the line was `LoginActivity` itself, which re-checks session state in `onResume`. Backgrounding `AccountActivity`, killing the process (`adb shell am kill com.example.insecure`), and returning from recents dropped the user back at `EntranceActivity`: no re-authentication prompt anywhere. Both observations were visible in the manifest first: the activities are exported, and nothing about a lifecycle callback re-checks a session.

### Task hijacking (the StrandHogg family)

Task reparenting lets an activity move from one task to another. A malicious app can abuse this: it sets the `taskAffinity` of one of its activities to match a target app's package name and manipulates `allowTaskReparenting`, which lets it move its activity into the target's task or become the screen the user returns to when a target activity finishes. That transition is hidden from the user. A credential screen drawn by the malicious app, inside the target's flow, is a phishing UI the user has no way to recognise.

A little history, because the naming obscures it. The class of attack was described in academic work at USENIX Security in 2015 ("Towards Discovering and Understanding Task Hijacking in Android"). The vendor Promon later publicised variants under the name StrandHogg, which is a second-hand source and should be labelled as such. Android's own risk page dates the patches to March 2019 and September 2020. The page's mitigation advice is revealing: apps can only _partially_ mitigate the first variant through their own configuration, and the second variant can only be prevented by the operating system fix, which is in Android 11 (API level 30) and later. So the question for a tester is not "does the app's manifest have the right attributes?" alone. It is also "**what is the lowest OS version this app still installs on?**" That is `minSdkVersion`, and an app that installs on Android 10 or older is running where the OS fix is missing.

What to check in the manifest and on the device:

- `taskAffinity` set to something other than the default on sensitive activities.
- `allowTaskReparenting="true"` on the activity or on `<application>`.
- Reuse launch modes on login or payment screens.
- `minSdkVersion` below 30.

**On a device**: the audit needs no exploit, just one grep over the decoded manifest:

```text
┌──(trace@logs)-[/tmp/and]
└─$ grep -nE "taskAffinity|allowTaskReparenting|launchMode|intentMatchingFlags" out/AndroidManifest.xml
android:name=".activities.LoginActivity" android:taskAffinity="com.bank.login" ...
```

On the test app's manifest the same grep returns nothing, and that empty output is itself the answer: none of the four attributes are present, so there is no manifest-level exposure to report. A hit looks like the line above, and each one of the four is a checklist item: `taskAffinity` and `allowTaskReparenting` are the task-hijacking halves, reuse launch modes matter on login or payment screens, and `minSdkVersion` below 30 means the app installs on Android 7 devices where only the partial, manifest-level mitigation of the first StrandHogg variant exists.

## Services: code that runs without a face

A service performs work in the background with no user interface. By default it runs on the **main thread** of its hosting process, under the app's own UID, so blocking work must be moved to another thread or it freezes the app. Like activities, services must be declared in the manifest, or the system never sees them.

### The three kinds

| Kind           | Started by                                          | Lifetime                                                                     | Example                                    |
| -------------- | --------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------ |
| **Started**    | `startService(intent)`                              | Runs until it stops itself or is stopped                                     | A sync or upload worker                    |
| **Bound**      | `bindService(intent)`                               | Lives while callers are bound, and exposes an **interface** to them          | A credentials or account API               |
| **Foreground** | `startForegroundService()` then `startForeground()` | Runs visibly, with a notification, and is exempt from most background limits | A music player or active location tracking |

**Lifecycle sketch.** A started service gets `onCreate` and then `onStartCommand` for every start request, until it stops (`onDestroy`). The value `onStartCommand` returns tells the system what to do if it kills the service: `START_STICKY` asks for a restart, `START_NOT_STICKY` does not, and `START_REDELIVER_INTENT` restarts it and redelivers the last intent. A bound service gets `onCreate`, then `onBind` (which returns the interface callers use, or `null` to refuse binding), then `onUnbind` and `onDestroy`. One service can be both started and bound.

### Background limits: what "runs without a face" really means now

The old picture of a service as a permanent background daemon is out of date. Since Android 8.0 (API level 26), the system limits what apps do in the background:

- A background app is not allowed to create background services. To start a service from the background, the app uses `startForegroundService()` and then has five seconds to call `startForeground()` and show a notification.
- After an app goes idle, the system stops its background services shortly afterwards.
- An app counts as **foreground** for these limits if it has a visible activity, has a foreground service, or has another foreground app **bound to one of its services or using one of its content providers**.

That last rule matters for testing. A test app that is in the foreground and binds to an exported service makes the target count as foreground for as long as the binding lasts. The platform treats a bound caller as a reason to keep the target alive, which is why an exported bound service remains a practical doorway even under the background limits.

### Foreground services are a declaration

Foreground services are the exception to the background limits, so the platform now makes them declare what they do. Android 10 introduced the `android:foregroundServiceType` attribute, and on Android 14 (API level 34) it became mandatory for apps that target that version. The enforcement has two layers:

1. **A manifest permission per type.** Alongside the base `FOREGROUND_SERVICE` permission, each type needs its own, such as `FOREGROUND_SERVICE_CAMERA` or `FOREGROUND_SERVICE_LOCATION`. All of these are normal permissions, granted automatically, and the user cannot revoke them.
2. **Runtime prerequisites that depend on the type.** For a `location` service the user must have location services enabled and the app must hold a location runtime permission. For `camera` and `microphone`, the matching runtime permission. For `dataSync`, **nothing**: the documentation lists no runtime prerequisite for it.

If an app that targets Android 14 starts a foreground service without a declared type, the system throws `MissingForegroundServiceTypeException`. The manifest value is a ceiling: at runtime the app can pass a subset of the declared types, and if it passes none, the manifest types apply.

For a tester this is a free integrity check, and it comes with a ranking. A "fitness" app declaring a `camera` type is announcing where to look in the code, and the platform backs that type with a runtime permission. A `dataSync` declaration, by contrast, tells you less, because the system asks for little to back it. In both cases the comparison is the same: **compare the declared types and permissions to what the app does when you use it.** On the device this is two greps and a feature pass: read the declared `foregroundServiceType` values and `FOREGROUND_SERVICE_*` permissions from the manifest, exercise the app's features, then compare the running service record (`dumpsys activity services`) and its notification with what was declared.

### Exported services: a remote interface

An exported service is a doorway from any app into this app's UID, with no screen and no user consent. A credentials service that is exported, listens for an account-sync action and has no gate is the archetypal finding:

```xml
<service android:name=".services.CredentialsService" android:exported="true">
    <intent-filter>
        <action android:name="com.example.insecure.action.ACCOUNT_SYNC" />
    </intent-filter>
</service>
```

Three mechanical facts shape how you test it:

- **Gates.** The permission on a `<service>` applies to everyone who calls `startService()`, `bindService()` or `stopService()`: if the caller lacks it, the call fails and the intent is not delivered. With neither that attribute nor an in-code caller check, plus an exported flag and sensitive work, you have the four-conditions exposed-component weakness from the manifest discussion, missing only the code-level confirmation.
- **Explicit intents.** Since Android 5.0, `bindService()` throws if given an implicit intent, and Android's guidance is to start services explicitly and to declare no intent filters for them. So you reach an exported service by its explicit component name, and the manifest hands you that for free.
- **`exported="false"`** stops other apps from starting a service even with an explicit intent.

Services that must be reachable only by the system use signature-level binding permissions, which is why a service that the system should bind but declares neither is a flag.

**On a device**: starting and inspecting the diagnostics door:

```text
┌──(trace@logs)-[/tmp/and]
└─$ adb shell am start-service -n com.example.insecure/.services.DiagnosticsService
Starting service: Intent { cmp=com.example.insecure/.services.DiagnosticsService }
┌──(trace@logs)-[/tmp/and]
└─$ adb shell dumpsys activity services com.example.insecure
ServiceRecord{7f3a21c u0 com.example.insecure/.services.DiagnosticsService}
  intent={cmp=com.example.insecure/.services.DiagnosticsService}
  packageName=com.example.insecure
  createTime=-5m12s startRequested=true stopIfKilled=false
  startForegroundCount=0
```

The service started from a bare `am start-service`, no interaction needed. Binding needs a real client, because `adb` cannot bind, and a normal client app behaves exactly like a hostile one: on Android 11+ its manifest needs a `<queries><package android:name="com.example.insecure" /></queries>` entry (the first bind attempt failed silently until it was added), it is subject to background-start limits, and a foreground client keeps the *target* app in "foreground" accounting for the duration of the binding (the bound-caller rule above).

```kotlin
val target = ComponentName(
    "com.example.insecure",
    "com.example.insecure.services.CredentialsService"
)
bindService(
    Intent().setComponent(target),
    object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName, binder: IBinder) {
            Log.d("probe", "descriptor=${binder.interfaceDescriptor}")
        }
        override fun onServiceDisconnected(name: ComponentName) {}
    },
    Context.BIND_AUTO_CREATE
)
```

`onServiceConnected` fires immediately:

```text
D/probe: descriptor=com.example.insecure.services.CredentialsBinder
```

The descriptor itself is just orientation. Calling through that binder interface returned account credentials with no caller check, which is exactly what the manifest predicted.

## Intent matching: will the intent even arrive?

An explicit component name used to be all you needed. Android has been tightening that, and it changes how you test, because an intent that is silently dropped looks identical to a component that is not reachable.

- **Before Android 13.** An explicit intent could start an exported component even if it did not match any of the component's intent filters.
- **Android 13 and later.** [Intents that specify an action](https://developer.android.com/about/versions/13/behavior-changes-13) and originate from external apps are delivered to an exported component **if and only if the intent matches** that component's declared filters, regardless of either app's `targetSdkVersion`. This applies to the receiving side, and a sender cannot opt out for intents it sends to other apps.
- **Android 16 and later ("Safer Intents").** Control moves to the _receiving_ app. It can opt in through the manifest attribute `android:intentMatchingFlags`, on `<application>` or on a single component. Two rules then apply, across apps: an explicit intent must match one of the target component's filters, and an intent without an action matches no filter. The values are `enforceIntentFilter`, `none` (which turns all of it off and wins over other values) and `allowNullAction`. In Android 16 this is opt-in, and Android's documentation says the plan is to make strict resolution the default in future releases.

So before concluding anything, check the matching flags:

1. **Read `intentMatchingFlags`** on the application and on the component.
2. If the component has filters and enforcement is on, send the **action** (and any required data and category) as well as the component name.
3. If the intent disappears, read the log. Blocked intents write warnings with the tag `PackageManager`: "Intent does not match component's intent filter:" and "Access blocked:".

**On a device**: testing `HelpCenterActivity` (filter action `HELP_CENTER`) on the test app (targetSdk 34, no `intentMatchingFlags` set):

- explicit intent **with** the action → delivered, activity opens;
- explicit intent **without** the action → also delivered. Android 13's matching rule does not apply to components that opt into nothing, and Android 16's Safer Intents are opt-in, so the log stays clean: none.

On an app that *does* set `android:intentMatchingFlags="enforceIntentFilter"`, the non-matching intent disappears and the log tells you why:

```text
PackageManager: Intent does not match component's intent filter: Intent { cmp=com.example.insecure/.activities.HelpCenterActivity }
Access blocked: Intent { cmp=com.example.insecure/.activities.HelpCenterActivity }
```

## Where the map ends

The manifest and these checks tell you which doors exist and whether they open. They cannot tell you:

- **What each component does with its input.** An exported activity may validate extras carefully or pass them into a WebView. A bound service may expose a rich interface. That is code.
- **What the caller check looks like.** Services can verify the caller in code (for example by UID or signing certificate). The manifest will not show it.
- **Indirect reach.** A component that is not exported can still be reached when an exported one launches intents on another app's behalf. Android's intent redirection guidance covers this, and Android 16 added a default protection for it.
- **What happens on other versions.** Task hijacking depends on the OS version, and matching enforcement depends on the target SDK and the opt-in. State the device version for every finding.

## What to take away

1. **Activities are the visible surface and services are the invisible one.** Both are intent-started doors declared in the manifest.
2. **The lifecycle is the system's contract, and authentication is the app's job.** An exported activity skips the flow, so the check must live in the activity itself.
3. **An exported service is a remote interface into the app's UID.** The gate must be `android:permission` or a code check, never an intent filter.
4. **Foreground service types are a declared intent.** Some are backed by runtime permissions and some are not, and in every case you compare the declaration to the behaviour.
5. **Task attributes are where the UI-spoofing family lives**, and the real fix is in the operating system, so `minSdkVersion` matters.
6. **Check the matching rules before you conclude a component is unreachable.** On modern Android, an explicit intent that doesn't match is dropped, and the log is where you see it.

---

_Scope note: this part is a synthesis of official platform documentation, applied to a deliberately vulnerable test app. The walkthrough uses `adb` and a small client app; the outputs shown are representative of that setup. Test only apps you own or open-source apps._

_Sources: [The activity lifecycle](https://developer.android.com/guide/components/activities/activity-lifecycle) · [Services overview](https://developer.android.com/develop/background-work/services) · [Foreground services overview](https://developer.android.com/develop/background-work/services/fgs) · [Foreground service types required (Android 14)](https://developer.android.com/about/versions/14/changes/fgs-types-required) · [Background execution limits (Android 8.0)](https://developer.android.com/about/versions/oreo/background) · [`<activity>` element](https://developer.android.com/guide/topics/manifest/activity-element) · [`<service>` element](https://developer.android.com/guide/topics/manifest/service-element) · [Tasks and the back stack](https://developer.android.com/guide/components/activities/tasks-and-back-stack) · [StrandHogg / task affinity](https://developer.android.com/privacy-and-security/risks/strandhogg) · [Android 16 behavior changes, Safer Intents](https://developer.android.com/about/versions/16/behavior-changes-16) · [Android 13 behavior changes: intent filters](https://developer.android.com/about/versions/13/behavior-changes-13) · [Android 5.0 behavior changes](https://developer.android.com/about/versions/lollipop/android-5.0-changes) · [Intent redirection](https://developer.android.com/privacy-and-security/risks/intent-redirection) · [Permission-based access control to exported components](https://developer.android.com/privacy-and-security/risks/access-control-to-exported-components) · [Original task-hijacking research, USENIX Security 2015](https://www.usenix.org/system/files/conference/usenixsecurity15/sec15-paper-ren-chuangang.pdf) · [Promon, StrandHogg (vendor write-up)](https://promon.co/security-news/the-strandhogg-vulnerability/) - all URLs verified 2026-12-09._
