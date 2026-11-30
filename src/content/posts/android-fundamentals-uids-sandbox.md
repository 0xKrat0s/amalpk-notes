---
author: Amal PK
pubDatetime: 2026-11-20T15:00:00.000Z
title: "Every App Is Its Own Linux User - Inside the Android Sandbox"
featured: false
draft: false
tags:
  - "android"
  - "android security"
  - "mobile security"
  - "android fundamentals"
  - "AOSP"
  - "MASTG"
description: "Every Android app runs as its own Linux user. How UIDs, file permissions, SELinux and scoped storage isolate apps, and what rooting actually changes."
collection: android/android-fundamentals
---

_Part 4 of the series **Android Fundamentals for Security Testers** ([Part 1](/posts/android-fundamentals-what-android-is/) · [Part 2](/posts/android-fundamentals-dex-art-execution/) · [Part 3](/posts/android-fundamentals-apk-signing/))._

Android's most important security decision predates everything else: the platform treats every installed app as a separate Linux user. Not a "user" in the Android Settings sense, but a kernel-level user ID, enforced by the same file permission machinery that has isolated Unix accounts since the 1970s. When you test an app and find you cannot read its private database from another app, you are not looking at an Android feature. You are looking at Linux saying no.

By the end of this post you should be able to find any app's UID from a shell, map the full UID landscape of a device (apps, system identities, isolated processes, secondary users), explain the enforcement stack layer by layer (file ownership, SELinux, mount namespaces, seccomp, storage scoping), read the app's private directory layout including the credential-encrypted vs device-encrypted split, and describe precisely what rooting adds to an attacker's toolkit, and where it stops.

## One UID per app, assigned at install

At install time, the package manager assigns the app a Linux user ID from a reserved range starting at 10000. The shell displays these as usernames like `u0_a251`; the number after `a` is 10000 plus the app's offset, so `u0_a251` means UID 10251. The UID is stable for as long as the app stays installed, and it survives reboots and updates. Uninstall and reinstall, and the app may come back with a different number, because the ID goes back into the pool.

Everything the app owns is owned by that UID:

- Its private data directory, `/data/data/<package>/` (a symlink view of `/data/user/0/<package>/`), created with mode `0700`, meaning readable, writable and executable by the owner alone.
- Its cache, code caches and shared preferences, all under the same tree.
- Its process: the app's process runs *as* that UID, so anything the process can do, the UID can do, and nothing more.

### The UID map of a device

That `10000+` range is only one band of a wider map, and a tester who can read it can classify any process at a glance:

| UID range | Shell name | Who lives there |
| --------- | ---------- | --------------- |
| `0` | `root` | The kernel-level superuser; the target of every rooting technique |
| `1000` | `system` | Core platform services, including `system_server` |
| `1001`, `1002`, … | `radio`, `bluetooth`, `nfc` | Fixed identities for radio and peripheral stacks; privileges come from the platform key they are signed with |
| `2000` | `shell` | The identity behind `adb shell`; more privileged than any app, still outside every app's files |
| `10000–19999` | `u0_a0`, `u0_a1`, … | Third-party apps installed for user 0 (the main user) |
| `99000–99999` | `u0_iXXX` | **Isolated processes**: apps that declare `android:isolatedProcess="true"` on a service get a throwaway UID with no permissions at all, which is how WebView rendering runs sandboxed |

Two further mechanics matter:

- **Secondary users and work profiles shift the whole band.** A UID is computed as `userId × 100000 + appOffset`, so the same app installed in a work profile (user 10) runs as `u10_a251` (UID 1010251) with a *different data directory* (`/data/user/10/<package>/`) and no shared state with the main-profile copy. Two installs, two sandboxes, one APK.
- **Permissions become supplementary groups.** Granting the `INTERNET` permission puts the app into the `inet` group (GID 3003) - that is literally how network socket creation gets allowed. Run `adb shell id` against an app process (or read the `groups=` column of `ps -A` output) and you are reading the app's effective capability set: `inet`, storage groups, and whatever else the platform granted. A permission an app did not request is a group it is not in.

### Multi-process apps, and processes that start without you

Two related clarifications, because both get tested wrong:

- **One app, several processes.** A manifest can pin components to extra processes with `android:process=":name"`. All of those processes still run under the *same UID* - process count does not multiply isolation boundaries. What it changes is memory footprint and crash domain, which is why apps with large or fragile components (media engines, crypto backends) split them out.
- **Processes start on demand.** After a reboot, no third-party app process exists until something starts it - a user tap, an alarm, a delivered broadcast, a sync job. Zygote does not fork app children for fun; every fork is a response to a `system_server` request. The exception is `android:persistent="true"`, and the flag is only honored for platform-installed apps - Phone, System UI and friends. Third-party `BOOT_COMPLETED` receivers do get code running at boot, but through the normal fork path: the process did not survive the reboot, it was freshly created for the broadcast.

Two apps with the same UID can share a process and a data directory, but that only happens deliberately: the legacy `android:sharedUserId` manifest mechanism (deprecated because it is a security hole with a long memory, since both apps must be co-signed and co-installed forever), or platform-level exemptions for apps signed with the vendor's key.

## The enforcement stack

The UID alone would be a decent sandbox, and on the earliest Android versions it was most of one. Modern Android stacks several enforcement layers on top of it.

**1. File permissions (DAC).** Every file the app creates is owned by its UID with `0700`-style modes. Another app's UID fails the basic Unix permission check before anything Android-specific even runs. This is why cross-app data theft through the filesystem is not a thing on unrooted devices.

**2. SELinux (MAC).** Every app process also gets an SELinux domain, typically `untrusted_app` (with variants keyed to the app's target SDK - `untrusted_app_27`, `untrusted_app_30`, and so on, so old apps cannot exploit newer policy gaps), and the policy is written with explicit `neverallow` rules: an app domain cannot read another app's data files, cannot inject into another app's process, and cannot touch most system resources. Unlike the Unix permissions, which the app's own UID technically owns, SELinux rules are written by the platform and cannot be changed at runtime on a production build. When SELinux denies something, the kernel logs an AVC line - `avc: denied { read } ... scontext=u:r:untrusted_app:s0 tcontext=... tclass=file` - and filtering `logcat`/`dmesg` for `avc` is one of the fastest ways to watch a sandbox boundary fire in real time. This is also the layer that catches attacks trying to abuse the parts of the system Unix permissions were never designed to describe, such as Binder IPC and kernel device nodes.

**3. Mount namespaces and seccomp.** Less visible, inherited straight from the Zygote specialization sequence: each app process gets its own mount namespace (which is what lets scoped storage show every app a private view of the same `/storage/emulated/0` path) and a `seccomp-bpf` syscall filter that blocks entire syscall classes regardless of UID. These two explain a family of "it should work but doesn't" moments during testing - a syscall that returns `EPERM` on Android but works fine on desktop Linux is usually seccomp, not a bug in your tooling.

**4. Scoped storage.** Shared external storage used to be the sandbox's back door: one world-readable directory where every app could read every other app's files. Since Android 10, that door is closed. Apps get their own scoped view of external storage, and reading the shared media collection requires either user-granted permission or a system picker. Old tooling that assumes world-readable storage on the SD card describes a device that no longer exists.

The practical summary for a test report: app-to-app isolation on a modern device is enforced by the kernel (UID and file modes), by SELinux policy, by the process-level walls inherited at fork (mount namespace, seccomp), and by storage scoping. A finding that claims cross-app data access must explain which of the four failed.

## Inside the private directory

The sandbox has a floor plan, and reading it is half of static triage. Under the private root:

| Path | Contents | Typical findings |
| ---- | -------- | ---------------- |
| `databases/` | SQLite databases | Plaintext tokens, session cookies, cached PII |
| `shared_prefs/` | XML preference files | API keys, feature flags, `password`-prefixed leftovers |
| `files/` | App-written files | Debug dumps that shipped to production |
| `cache/` and `code_cache/` | Evicted caches, JIT/optimization artifacts | Cached HTTP responses with auth headers |
| `no_backup/` | Files excluded from backup and transfer | Where careful apps put secrets; their absence elsewhere is the finding |

**The CE/DE split.** Since file-based encryption (mandatory on all devices launching with Android 10), that tree exists in two copies with different keys. `/data/user/0/<package>/` is **credential-encrypted (CE)** storage, and its key is derived from the user's lock-screen credential, so it only exists after first unlock. `/data/user_de/0/<package>/` is **device-encrypted (DE)** storage, and its key is available as soon as verified boot completes, before the user types anything. That split is what makes **Direct Boot** possible: after a reboot, before the first unlock, the system can run components that registered for it (alarm clocks, incoming-SMS handlers), but only against DE storage. It also answers the reboot question precisely: apps do not auto-start after reboot; the ones that run before unlock are the ones explicitly built for it, and everything they can touch in that state is DE-scoped. For a tester this is a checklist item in both directions: sensitive data sitting in DE storage is readable earlier than the developer assumed, and a Direct Boot component is attack surface that wakes up before the user has authenticated to anything.

**The shared half.** External storage under `/storage/emulated/0/Android/data/<package>/` holds the app's scoped external files - readable by the app, by the user over USB, and (with permission) by other apps. Anything an app "hides" there is not hidden; it is on shared storage with a naming convention.

## Seeing it on a device

You do not need root to watch the sandbox work. On a Pixel 9 Pro (Android 17, API level 37, SPL `2026-08-05`):

```bash
adb shell pm list packages -U | grep -i settings
adb shell ps -A | grep u0_a
adb shell dumpsys package com.android.settings | grep -E "userId|pkgFlags"
adb shell ls /data/data/com.android.settings
adb shell "dumpsys package owasp.sat.agoat | grep -i DEBUGGABLE"
adb shell run-as owasp.sat.agoat ls
adb shell run-as owasp.sat.agoat ls databases/
```

`pm list packages -U` pairs each package with its UID, and the range of answers is wider than "apps":

```powershell
┌──(analyst㉿lab)-[/tmp/and]
└─$ adb shell pm list packages -U | grep -i settings
package:com.google.android.settings.intelligence uid:10123
package:com.android.providers.settings.auto_generated_rro_product__ uid:10051
package:com.android.settings uid:1000
package:com.android.providers.settings.auto_generated_rro_vendor__ uid:10080
package:com.android.settings.auto_generated_rro_product__ uid:10070
package:com.android.providers.settings uid:1000
package:com.google.android.overlay.largescreensettingsprovider uid:10025
```

`com.android.settings` sits at the platform identity 1000, while everything Google ships around it, including the auto-generated overlay packages, gets its own UID in the 10000+ band. Even resource overlays are separate security identities.

`ps -A` shows the same numbers in the USER column for every running process. A few lines from the real output carry the two patterns worth learning:

```powershell
┌──(analyst㉿lab)-[/tmp/and]
└─$ adb shell ps -A | grep u0_a
u0_a163        886   380   13998988 152284 0                   0 S com.android.systemui
u0_a182        999   380   13676472  92456 0                   0 S com.google.android.permissioncontroller
u0_a130       1644   380   13771496  72120 0                   0 S com.google.android.apps.messaging
u0_a130       2547   380   14060124 178992 0                   0 S com.google.android.apps.messaging:rcs
u0_a197       4795   380   15092492 315964 0                   0 S com.instagram.android
u0_a197       5697   380   14812052 198712 0                   0 S com.instagram.android:fbns
u0_a195       1856   380   13856684  68884 0                   0 S com.veltrix.documents
```

Read the USER column first: platform UI like SystemUI and the permission controller live in the 10000+ band too, each with its own UID; their power comes from the platform key they are signed with, not from the number itself. Then read the repeats: `com.google.android.apps.messaging` and its `:rcs` sub-process share `u0_a130`, and Instagram's two processes share `u0_a197`. Multi-process apps are one security identity with several processes. Each distinct UID in this output is a separate security boundary. Two more one-liners extend the picture:

- The `groups=` column of `ps -A` output (or `adb shell id` run against a process) shows the supplementary group set: `inet` for network access, storage groups for scoped external access. It is the live list of what the platform actually granted.
- `dumpsys package <pkg>` under a work-profile install shows the second UID: the same package with different UIDs under user 0 and user 10 are different sandboxes, not copies.

```powershell
┌──(analyst㉿lab)-[/tmp/and]
└─$ adb shell dumpsys package com.android.settings | grep -E "userId|pkgFlags"
    pkgFlags=[ SYSTEM HAS_CODE ALLOW_CLEAR_USER_DATA ALLOW_BACKUP KILL_AFTER_RESTORE ]
```

The flags tell you what the package is: `SYSTEM` marks a platform component, and the absence of `DEBUGGABLE` here is the release-build state that the `run-as` check below relies on. The last command is the proof that the isolation is real even from `adb`:

```powershell
PS C:\> adb shell ls /data/data/com.android.settings
ls: /data/data/com.android.settings: Permission denied
```

A shell on a production device runs as the `shell` user (UID 2000), which is more privileged than any app but still outside the app's file ownership, and SELinux reinforces the denial. The only identity on the device that reads everything is `root`, which is the entire business model of rooting.

One more tool earns its place here: `run-as <package>`. On a **debuggable** build, `run-as` lets you execute a shell as the app's UID and read its private data directory directly. The OWASP test app AndroGoat reports exactly the flag that enables it, and what you find inside is the sandbox floor plan from the table above:

```powershell
┌──(analyst㉿lab)-[/tmp/and]
└─$ adb shell "dumpsys package owasp.sat.agoat | grep -i DEBUGGABLE"
    flags=[ DEBUGGABLE HAS_CODE ALLOW_CLEAR_USER_DATA ALLOW_BACKUP ]
    pkgFlags=[ DEBUGGABLE HAS_CODE ALLOW_CLEAR_USER_DATA ALLOW_BACKUP ]

┌──(analyst㉿lab)-[/tmp/and]
└─$ adb shell run-as owasp.sat.agoat ls
cache
code_cache
databases
files
shared_prefs
┌──(analyst㉿lab)-[/tmp/and]
└─$ adb shell run-as owasp.sat.agoat ls databases/
androgoat_userpins.db
androgoat_userpins.db-journal
```

`cache`, `code_cache`, `databases`, `files`, `shared_prefs`: the floor plan, readable because the build is debuggable. The SQLite file pulls out with the same trick:

```bash
adb shell run-as owasp.sat.agoat cat databases/androgoat_userpins.db > androgoat_userpins.db
```

This is the legitimate way to inspect your own app's private storage during development, and it fails on production builds by design. Compare the dumpsys output above: the production Settings package shows `SYSTEM` with no `DEBUGGABLE` entry, and without that flag `run-as` refuses. A release build shipping with `DEBUGGABLE` present is a one-line finding in most app reviews.

## What rooting actually changes

Rooting is the process of getting a process to run as UID 0 (`root`), which sits above every rule described so far. The modern route on Pixels and most devices is Magisk: patch the boot image so `init` starts a `su` daemon, and grant root per-app through its manager.

For an attacker or a tester, root removes the enforcement layers wholesale:

- File permissions stop mattering: root reads every app's `/data/data`, including databases, tokens and keystores that are only file-protected.
- SELinux stops mattering for the same reason, once the rooting solution handles policy (Magisk patches or loads permissive contexts where needed).
- Mount namespace and seccomp walls stop mattering for a root shell in the same way.
- Scoped storage stops mattering, because storage checks are just checks.

That is why dynamic instrumentation tooling wants root: Frida servers, memory inspection and Zygote-level hooking (code injected into Zygote lands inside every app it forks) all assume an identity above the sandbox. It is also why the defensive side responds in kind: SafetyNet and its successor Play Integrity API flag devices where the integrity of the boot chain or the presence of root cannot be ruled out, and apps that handle real secrets often refuse to run on them.

### Where root stops

Root is UID 0 in the *kernel's* user model. It is not god mode, and two ceilings matter in reports:

- **Hardware-backed keys do not live in the app's world.** Keys generated with hardware backing in the Android Keystore are held by the Keymaster/KeyMint trustlet running in the TEE or StrongBox - a separate processor with its own OS. Root reads the app's files, its memory, every partition; it still cannot dump a hardware-backed private key, because that key never exists on the Android side of the device. The app asks the secure world to perform an operation, and the key material never crosses. Encryption that relies on Keystore-backed keys survives a rooted device; encryption that merely stores a key in a plaintext database does not.
- **Remote attestation does not trust the device's self-report.** Play Integrity and hardware key attestation measure boot-chain state cryptographically rather than asking the device nicely. A rooted device can hide its root from the app's own checks (that is exactly what Zygisk modules do), but defeating a *server-side* attestation check means forging or proxying an attested statement, which is a different and much harder class of attack.

The tester's framing matters here: root does not create new vulnerabilities in an app. It changes who is allowed to *look*. A rooted device is the microscope; the bugs it finds, such as tokens in plaintext databases or keys in logs, exist on unrooted devices too, waiting for any other weakness that reaches the same files. The microscope has a limit, and the limit is the hardware.

## Common questions

### Does every Android app really run as a different Linux user?
Yes. Each installed app gets a UID in the 10000+ range at install time (shell names like `u0_a251`), and its process and all of its private files are owned by that UID. Core platform services run as fixed identities such as `system` (UID 1000), while many preinstalled Google apps get their own UID in the 10000+ band: their privileges come from the platform key they are signed with, not from the number.

### Can one app read another app's private data?
Not on an unrooted device. The app's data directory is owned by its UID with `0700` permissions, SELinux `neverallow` rules block app domains from each other's files, and scoped storage closed the old shared-storage shortcut. The sanctioned ways across are IPC the app explicitly exports, not filesystem access.

### Can an app run more than one process?
Yes - `android:process=":name"` on a component puts it in a second process. Both processes run under the same UID and the same sandbox, so a multi-process app is one security identity with several crash domains, not several identities.

### Why does an app run before I unlock my phone after a reboot?
Direct Boot. Device-encrypted (DE) storage is available as soon as verified boot completes, so apps that registered Direct Boot components (alarm clocks, incoming-SMS handlers) can run against DE storage before the credential is entered. Credential-encrypted storage - where the app's real data usually lives - stays locked until first unlock.

### How do I find the UID of an installed app?
From a shell: `adb shell pm list packages -U`, or `adb shell dumpsys package <package> | grep userId`. The `ps -A` output shows the UID as the USER column for every running app process.

### What exactly does rooting give an attacker?
A process running as UID 0, which is above the isolation layers: file ownership, SELinux policy, mount-namespace/seccomp walls and storage scoping. Root can read any app's private data and run instrumentation against any process. It does not create bugs by itself; it removes the walls that were hiding them, and it still cannot touch keys the hardware holds.

## Conclusion

1. **The sandbox is Linux, not a feature.** One UID per app, `0700` private directories, and kernel-enforced file permissions are the first isolation layer, and everything else is stacked on top of it.
2. **Four layers say no: file permissions, SELinux policy, fork-time walls (mount namespace + seccomp), and storage scoping.** A serious cross-app access finding has to name the layer it defeated. `run-as` on a debuggable build is the tester's legitimate window into private storage.
3. **The private directory has a floor plan.** `databases/`, `shared_prefs/`, `files/` and the CE/DE split tell you where data lives, when it is readable, and what a backup or extraction will find.
4. **Root removes the layers, not the bugs.** A rooted device is a microscope for finding what apps expose; the plaintext databases and stray keys it reveals were already there for any attacker who reached them another way.
5. **Root has a ceiling.** Hardware Keystore keys and server-side attestation stay out of reach of UID 0 - which is exactly why secure apps move secrets there.

---

_Scope note: isolation behaviour reflects AOSP as documented for current Android releases (SELinux `untrusted_app` domains, scoped storage since Android 10, FBE with Direct Boot since Android 7 and mandatory for devices launching with Android 10+). OEM builds can add their own system identities, but cannot weaken the UID and SELinux model._

_Sources: [Application sandbox (AOSP)](https://source.android.com/docs/security/app-sandbox) · [SELinux in Android (AOSP)](https://source.android.com/docs/security/features/selinux) · [File-based encryption (AOSP)](https://source.android.com/docs/security/features/encryption/file-based) · [Direct Boot (Android Developers)](https://developer.android.com/training/articles/direct-boot) · [Support multiple users (AOSP)](https://source.android.com/docs/devices/admin/multi-user) · [Storage options and scoped storage, Android Developers](https://developer.android.com/training/data-storage) · [About the Zygote processes (AOSP)](https://source.android.com/docs/core/runtime/zygote) · [MASTG 0x05a - Android Platform Overview](https://mas.owasp.org/MASTG/0x05a-Platform-Overview/) - verified 2026-11-30._

