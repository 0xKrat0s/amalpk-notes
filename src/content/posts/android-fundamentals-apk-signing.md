---
author: Amal PK
pubDatetime: 2026-11-20T14:00:00.000Z
title: "Anatomy of an APK - What's Inside and Why Signing Matters"
featured: false
draft: false
tags:
  - "android"
  - "android security"
  - "mobile security"
  - "android fundamentals"
  - "AOSP"
  - "MASTG"
description: "What is inside an APK file, how signing schemes v1 to v4 verify apps, why repackaging means re-signing, and how split APKs and AABs change what you test."
collection: android/android-fundamentals
---

_Part 3 of the series **Android Fundamentals for Security Testers** ([Part 1](/posts/android-fundamentals-what-android-is/) · [Part 2](/posts/android-fundamentals-dex-art-execution/))._

An APK is a zip file with a fixed internal layout and a signature attached. That sounds boring, and it is exactly why the APK is the attacker's map: every string, permission, native library and certificate the app owns ships inside this one file, readable with the same tools you use for pentesting. This post opens the container file by file, then covers the other half of the deal: how signing schemes v1 through v4 decide what you can change and what the platform refuses.


## What is actually inside the container

Unzip an APK and you get this layout:

| Region | What it is | A tester's note |
| ------ | ---------- | --------------- |
| `AndroidManifest.xml` | Compiled binary XML: components, permissions, exported flags, `debuggable` and `allowBackup` flags | The map of the app's attack surface. It is not the text XML from the source repo; tools like `apktool` decode it for you |
| `classes.dex`, `classes2.dex`... | The app's code as DEX bytecode | Ground truth for `jadx` and `apktool`. Release builds were optimized by R8, so expect renamed classes |
| `res/` | Compiled resources: layouts, drawables, strings | Strings.xml frequently leaks API paths, feature flags and third-party keys |
| `resources.arsc` | The resource table linking IDs to values | Where localized strings actually live; some secrets hide in rarely-shipped locales |
| `assets/` | Raw files shipped as-is, read at runtime | Uncompiled and unoptimized. Databases, configs, certificates, ML models: always list this directory |
| `lib/<abi>/*.so` | Native libraries per ABI (`arm64-v8a`, `armeabi-v7a`, x86_64...) | Native code is the classic home of memory-corruption bugs. Also where anti-frida and anti-root native checks usually sit |
| `META-INF/` | v1 signature files (`MANIFEST.MF`, `*.SF`, `*.RSA`) when a v1 signature exists; modern apps also carry hundreds of library version markers here | Presence of `*.RSA` tells you the APK has a v1 signature even before you run a tool; their absence means verification relies on the newer schemes |
| `ROOT/` (rare) | Files destined for the device filesystem root of the APK | Mostly historical; some apps still stash data here |

`AndroidManifest.xml` inside the APK is binary-encoded (AXML), not the readable XML in the source project; every static-analysis tool starts by decoding it. Everything above ships uncompressed or deflated depending on the build, but the *set* of files is exactly the set the app brought with it. If a file matters to the app, it is either in this zip or downloaded at runtime. That is why an APK listing answers "what does this app have to work with?" faster than any runtime tracing.

## AABs and split APKs: the store APK is not your APK

Since August 2021, Google Play requires new apps to publish an **Android App Bundle (`.aab`)** instead of a single APK. A bundle is not installable; it is a publishing format. `bundletool` (or Play itself) generates **split APKs** from it for each device: a `base.apk` with the shared code, plus config splits per ABI, screen density and language, for example `split_config.arm64_v8a.apk` and `split_config.en.apk`. The device installs and runs the set as one app.

The tester's POV:

- An APK you pull off a device is the device's split set, not the developer's monolithic build. A `classes.dex` you find may differ from what a colleague testing on another ABI or language sees.
- When you patch and re-sign for dynamic testing, you must reinstall the *set* (`adb install-multiple base.apk split_config.arm64_v8a.apk ...`), not just the base, or the install fails.
- All splits of one app are signed with the same key, and the platform enforces that. A repackaged base with an original split is rejected.

"Which APK is the app?" now has a device-specific answer: record what the device actually ran, not what the store page shows.

## Signing: four schemes, one gate

Android has shipped four signing schemes, and each version of the platform verifies the newest one it understands. The scheme decides what tampering the platform can detect.

| Scheme | Since | What it covers | Why it matters to a tester |
| ------ | ----- | -------------- | -------------------------- |
| **v1 (JAR)** | Android 1.0 | Per-file digests in `META-INF/` (`MANIFEST.MF`, `*.SF`, `*.RSA`) | Doesn't cover the ZIP structure itself, so parts of the archive can be manipulated without breaking it. The **Janus** vulnerability (CVE-2017-13156) abused exactly this on Android 5.0 to 8.0: inject a DEX into a properly v1-signed APK |
| **v2** | Android 7.0 (API 24) | An **APK Signing Block** inserted into the ZIP, hashing the entire file in three passes | The whole archive is integrity-protected, not just file contents. Any byte changed anywhere breaks verification |
| **v3** | Android 9 (API 28) | v2 plus **proof-of-rotation** lineage records | Apps can rotate signing keys while staying updatable, and the platform can block rollback to an older, weaker signer. Downgrade attacks get harder |
| **v4** | Android 11 (API 30) | A separate `.idsig` file (Merkle tree of the APK) | Powers incremental installs for huge APKs. Lives beside the APK, not inside it; you will meet it when streaming installs through Play |

The platform's rule is simple: verify with the highest scheme present that the OS understands, and on modern targets require at least one whole-file scheme (v2 or newer). Three details follow from that rule and matter in reports:

- **Alignment is part of v2.** Uncompressed entries must be 4-byte aligned, so the pipeline is always `zipalign`, then `apksigner`. Signing before aligning silently strips v2 protection.
- **v1-only signatures are legacy input, not protection.** If `apksigner` reports v1 true but v2 false, the APK targets old devices, and on modern Android it either can't install (minSdk too high) or installs as a compatibility fallback with weaker guarantees.

`apksigner verify -v` prints exactly this matrix, which makes it the fastest sanity check on any APK you touch.

## Debug keys, release keys and Play App Signing

A signature is an identity, not just a seal, and three identities are in play:

1. **Debug builds** are auto-signed with a debug keystore shared by every developer machine. That is why sideloaded test builds from two different laptops verify identically, and why you should never trust "it's signed" as a provenance claim for a debug APK.
2. **Release builds** are signed with the developer's release key, held outside the build machine. An installed app can only be *updated* by an APK signed with the same key; otherwise `INSTALL_FAILED_UPDATE_INCOMPATIBLE`, which is the platform refusing a signature swap mid-flight.
3. **Play App Signing** (mandatory for new Play apps): the developer keeps an *upload key*, and Google holds the *app signing key* that re-signs every artifact before distribution. The certificate on a store-downloaded APK is Google-managed, and it stays stable across app updates even if the developer rotates their upload key.

Two security consequences anchor to this. First, **repackaging is always a re-signing**: you patch the DEX, rebuild, and sign with *your* key, which means the result is a different identity and cannot quietly replace the original on an up-to-date device. What you actually get in testing is a fresh install under your signature, and the app's own server-side or integrity checks are often the only thing left to notice. Second, **signature-level permissions bind identities**: custom permissions declared with the `signature` protection level, and shared-UID arrangements, only work between APKs signed with the same key, which is how a vendor's suite of apps trusts each other. Break or mimic that key assumption and the trust boundary moves with you.

Privileged apps are a direct consequence of this: `priv-app` entries get their `signature|privileged` permissions only because they are signed by the platform or vendor key baked into the partition they live on. A tester's effective privilege tier on Android is, to a large degree, a function of which key signed the APK.

The OWASP MASVS dedicates a control group to exactly this: **MASVS-SIGNING**. When a finding is about who signed what, that is the group your report anchors to.

## Inspecting an APK and its signature on a device

The commands below locate an installed app, pull its APK, and verify the signature matrix, on a **Pixel 9 Pro** (Android 17, API level 37, SPL `2026-08-05`):

```powershell
adb shell pm path com.android.settings
adb pull /system_ext/priv-app/SettingsGoogle/SettingsGoogle.apk
tar -tf SettingsGoogle.apk | Select-Object -First 8
tar -tf SettingsGoogle.apk | Select-String "AndroidManifest.xml|classes|resources.arsc|lib/arm64|META-INF/CERT"
apksigner verify --print-certs -v SettingsGoogle.apk
```

`pm path` prints the install location; for a preinstalled app it is a read-only priv-app path (here on `system_ext`), and the pull brings down the real container, SettingsGoogle.apk at about 94 MB:

```powershell
PS C:\Users\Strange\Documents\Android\tmp> adb shell pm path com.android.settings
package:/system_ext/priv-app/SettingsGoogle/SettingsGoogle.apk
PS C:\Users\Strange\Documents\Android\tmp> adb pull system_ext/priv-app/SettingsGoogle/SettingsGoogle.apk
system_ext/priv-app/SettingsGoogle/SettingsGoogle.apk: 1 file pulled, 0 skipped. 54.8 MB/s (98772234 bytes in 1.719s)
```

`tar -tf` is the fastest map of the container, and the first entries are already a lesson: they are not app code at all, but hundreds of androidx library version markers that modern builds store in `META-INF/`:

```powershell
PS C:\Users\Strange\Documents\Android\tmp> tar -tf SettingsGoogle.apk | Select-Object -First 8
META-INF/androidx.activity_activity-compose.version
META-INF/androidx.activity_activity-ktx.version
META-INF/androidx.activity_activity.version
META-INF/androidx.annotation_annotation-experimental.version
META-INF/androidx.annotation_annotation.version
META-INF/androidx.appcompat_appcompat-resources.version
META-INF/androidx.appcompat_appcompat.version
META-INF/androidx.appsearch_appsearch.version
```

Filter the listing and the regions from the table appear: the compiled manifest, the DEX bytecode, the resource table and any native libraries. One absence is the interesting one: there are no `META-INF/CERT.*` entries, because this APK has no v1 signature at all.

`apksigner verify --print-certs -v` prints the scheme matrix for the file, plus the signer certificate:

```powershell
┌──(trace㉿Z-INV-001-002)-[/tmp/and]
└─$ apksigner verify --print-certs -v SettingsGoogle.apk
Verifies
Verified using v1 scheme (JAR signing): false
Verified using v2 scheme (APK Signature Scheme v2): false
Verified using v3 scheme (APK Signature Scheme v3): true
Verified using v3.1 scheme (APK Signature Scheme v3.1): false
Verified using v4 scheme (APK Signature Scheme v4): false
Verified for SourceStamp: true
Number of signers: 1
Signer #1 certificate DN: CN=Android, OU=Android, O=Google Inc., L=Mountain View, ST=California, C=US
```

Read this matrix the way the verification rule says. v1 and v2 are absent, so verification runs through v3, which carries the same whole-file integrity guarantee as v2 plus the rotation lineage; a modern system app can be v3-only because everything that runs it supports v3 and its identity comes from the partition it lives on. `v4: false` is expected too: v4 signatures exist as separate `.idsig` files produced for incremental installs, not inside the APK you pulled. `Verified for SourceStamp: true` is a first-party extra: Google stamps the binary with its build provenance, giving the platform a second integrity signal tied to the official build. The certificate subject shows this app is signed by Google's Android platform key, which is what allows it to hold `signature|privileged` permissions in its `priv-app` location.

For a sideloaded app pulled from `/data/app/~~.../`, the same commands work unchanged; expect the DN to show the developer's certificate instead, and on a Play-installed app, the app signing key that Google holds. One caveat: `aapt2 dump badging` chokes on very large system apps like this 94 MB one; for those, `adb shell dumpsys package <package>` on-device gives you the same header information.

## Common questions

### What is inside an APK file?
A ZIP archive holding the compiled `AndroidManifest.xml`, the app's DEX bytecode (`classes.dex` plus multidex siblings), compiled resources (`res/` and `resources.arsc`), raw files in `assets/`, native libraries under `lib/<abi>/`, and v1 signature files in `META-INF/`. On modern Android, an APK Signing Block (v2 and above) is also embedded in the ZIP structure itself.

### How do I check what an APK is signed with?
Run `apksigner verify -v app.apk`. It prints a true/false line per scheme, v1 through v4, plus the signer certificates. On any modern Android, at least one whole-file scheme (v2 or newer) must verify before the APK installs.

### Why can't I install a modified APK over the original app?
Android requires an update to carry the same signing key as the installed app. A repackaged APK carries your key instead, so the system rejects it with `INSTALL_FAILED_UPDATE_INCOMPATIBLE`. Install it as a separate app, and expect its server-side integrity checks to notice.

### What is the difference between an APK and an AAB?
An APK is the installable file. An AAB (Android App Bundle) is a publishing format: Google Play uses it to generate the device-specific split APKs that actually install and run. A bundle never executes on a device by itself.

## Conclusion

1. **The APK is the complete map of what the app brought with it.** Manifest, DEX, resources, native libs, assets, and the v1 signature block: list the container before you run anything, and it tells you where the surface is.
2. **The store APK, the device APK and your repacked APK are three different files.** AABs and splits make the installed app device-specific, and pulls reflect that. Record which APK you actually tested.
3. **Signing is the gate and the identity.** v2 protects the whole file since Android 7.0, v3 adds rotation and anti-rollback, and repackaging always means re-signing, which means a new identity the platform and often the server can tell apart. Who signed an APK is as important as what is inside it.

---

_Sources: [Signing your app, Android Developers](https://developer.android.com/studio/publish/app-signing) · [APK signing schemes (AOSP)](https://source.android.com/docs/security/features/apksigning) · [v2 scheme](https://source.android.com/docs/security/features/apksigning/v2) · [v3 scheme](https://source.android.com/docs/security/features/apksigning/v3) · [v4 scheme](https://source.android.com/docs/security/features/apksigning/v4) · [Android App Bundles](https://developer.android.com/guide/app-bundle) · [apksigner](https://developer.android.com/studio/command-line/apksigner) · [MASTG 0x05a - Application Publishing](https://mas.owasp.org/MASTG/0x05a-Platform-Overview/)_
