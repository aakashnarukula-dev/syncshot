# SyncShot

[Website](https://syncshot-app.web.app) · [Release readiness and verification](docs/RELEASE_READINESS.md)

SyncShot connects screenshot and clipboard workflows across macOS and Android using Google sign-in. Planned lifetime access is ₹999 in India or $9 internationally. Checkout is currently a Razorpay demo: no payment or paid license is created. If you’re still signed into an older account, connect Google in app settings before signing out to keep your library.

<img width="3600" height="2025" alt="stage-1768238789948" src="https://github.com/user-attachments/assets/3051266a-5179-440f-a747-7980abd7bac3" />

[![Discord](https://img.shields.io/badge/Discord-%235865F2.svg?style=for-the-badge&logo=discord&logoColor=white)](https://discord.gg/zThjstVs) 
[![X (Twitter)](https://img.shields.io/badge/X-%231DA1F2.svg?style=for-the-badge&logo=X&logoColor=white)](https://x.com/code_kartik)
[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-%23FFDD00.svg?style=for-the-badge&logo=buy-me-a-coffee&logoColor=black)](https://www.buymeacoffee.com/code_kartik)

> An open-source alternative to CleanShot X for macOS. Capture, edit, and enhance your screenshots with professional quality.

SyncShot is a fast, lightweight screenshot tool built with Tauri + React. It provides a powerful yet simple workflow for capturing screenshots, editing them with backgrounds/effects/annotations, and exporting quickly.

## Table of contents

- [SyncShot](#syncshot)
  - [Table of contents](#table-of-contents)
  - [Background](#background)
  - [Features](#features)
    - [Capture Modes](#capture-modes)
    - [Image Editing](#image-editing)
    - [Annotation Tools](#annotation-tools)
    - [OCR (Optical Character Recognition)](#ocr-optical-character-recognition)
    - [Workflow](#workflow)
  - [Install](#install)
    - [Download a release (recommended)](#download-a-release-recommended)
    - [Build from source](#build-from-source)
      - [Requirements](#requirements)
      - [Required permissions](#required-permissions)
  - [Usage](#usage)
    - [Quick Start](#quick-start)
    - [Auto-apply workflow](#auto-apply-workflow)
    - [Keyboard Shortcuts](#keyboard-shortcuts)
      - [Capture Shortcuts](#capture-shortcuts)
      - [Editor Shortcuts](#editor-shortcuts)
  - [Development](#development)
    - [Desktop app (Tauri)](#desktop-app-tauri)
    - [Landing site (Next.js)](#landing-site-nextjs)
  - [Contributing](#contributing)
  - [License](#license)
  - [Star history](#star-history)

## Background

Clean screenshot workflows usually need three things: capture fast, polish fast (background/shadow/roundness), and annotate fast (arrows, labels). SyncShot combines native Mac capture and editing with an account-based Firebase cloud library shared with Android. Captures and copied text can upload automatically; review sync preferences before handling sensitive content.

## Features

### Capture Modes

- **Region capture**: Select any area of your screen (`⌘⇧2`, enabled by default)
- **Fullscreen capture**: Capture your entire screen (`⌘⇧F`, enable in Preferences)
- **Window capture**: Capture a specific window (`⌘⇧D`, enable in Preferences)

### Image Editing

- **Background library**: Curated wallpapers, Mac assets, and mesh patterns
- **Custom backgrounds**: Solid colors and transparent checkerboard
- **Effects**: Blur + noise controls
- **Shadow + roundness**: Tune depth and corner radius
- **Export**: Save at high quality for docs, decks, and social

### Annotation Tools

- **Shapes**: Circle, rectangle, line, arrow
- **Text**: Add text with adjustable size
- **Numbered labels**: Auto-incrementing badges for step-by-step callouts
- **Editability**: Select, move, and delete annotations
- **Styling**: Colors, opacity, borders, alignment

### OCR (Optical Character Recognition)

- **Text extraction**: Extract text from screenshots using OCR
- **Full image processing**: Recognizes text from the entire edited image including annotations
- **Copy to clipboard**: Easily copy extracted text for use elsewhere
- **Automatic preprocessing**: Image enhancement (grayscale, contrast, brightness) for better accuracy
- **Auto-rotation**: Automatically detects and corrects rotated text
- **Offline support**: OCR works fully offline with bundled Tesseract.js and language data

### Workflow

- **Global shortcuts**: Capture from anywhere, even when hidden
- **Auto-apply**: Apply default background and save without opening the editor
- **Clipboard**: Copy to clipboard after capture/export
- **Preferences**: Save directory, defaults, and shortcut settings persist
- **Menu bar**: Accessible from the menu bar
- **Native performance**: Rust + Tauri

## Install

### Download a release (recommended)

1. Go to [SyncShot downloads](https://syncshot-app.web.app/#download)
2. Download `SyncShot-macOS-<version>-Apple-Silicon.zip` (M-series Macs; Intel builds are not published)
3. Unzip it and move SyncShot.app to Applications
4. First launch: right-click SyncShot.app → **Open**, or run:

```bash
xattr -d com.apple.quarantine /Applications/SyncShot.app
```

5. Grant Screen Recording permission when prompted

> Note: SyncShot is ad-hoc signed. macOS Gatekeeper may warn for apps that aren’t notarized. You can inspect the source and build it yourself.

### Android updates

For **fresh installs and updates from 2.0.30 or newer**, download [SyncShot for Android](https://syncshot-app.web.app/download/android-v3). This release uses the signing key introduced in 2.0.30. Users on older signing keys should protect any unsynced files before switching. Android cannot install this download over an earlier signing identity. Versions 2.0.23–2.0.29 use the [v2 download](https://syncshot-app.web.app/download/android-v2). Versions through 2.0.22 use the [legacy download](https://syncshot-app.web.app/download/android).

SyncShot checks at launch, while open, and periodically in the background. On 2.0.26 and later, a Firebase push also triggers a check when a release goes live on the current feed. Allow notifications to see update alerts while the app is closed. Tap **Install** in SyncShot to download and verify the update, then follow Android’s prompts. You can also check from **Profile**.

### Release from the MacBook Air

GitHub stores source and history only. No push, tag, pull request or GitHub release runs a build or publishes software. Start each release from a trusted checkout on the Apple Silicon MacBook Air. The one command runs every local check before any installer upload, then publishes only the selected app or apps directly to Firebase. No Mac mini, remote runner or background listener is required.

| Command | Result |
| --- | --- |
| `pnpm release check` | Build, test and verify both signed installers locally without publishing |
| `pnpm release mac` | Publish the Apple Silicon ZIP and verify the live download |
| `pnpm release android --notes "Release notes"` | Publish the APK, verify the live feed and installer, then notify Android |
| `pnpm release both --notes "Release notes"` | Publish both installers in one Hosting deployment |

For Mac releases increment the version in package.json, src-tauri/tauri.conf.json, Cargo.toml and Cargo.lock together. For Android increase versionCode and update versionName in android/app/build.gradle.kts. The download page derives its versions from the actual installer redirect and current update feed. Commit and push the source and the verified release metadata in syncshot-landing/firebase.json and syncshot-landing/public/android-update*.json. Never commit signing keys or binary artifacts.

Use native Node, pnpm, Rust, Apple's standalone Command Line Tools, the Android SDK and the Firebase CLI installed with npm. Sign in with `firebase login` using the account with Storage, Hosting and FCM access for syncshot-v2. The script uses the CLI's project login for all three services. Keep Android signing properties in the ignored android/keystore.properties file. Java defaults to Homebrew openjdk@17 for Gradle and openjdk@25 for the rules emulators. Set SYNCSHOT_ANDROID_JAVA_HOME and SYNCSHOT_RULES_JAVA_HOME to override them.

Each release checks the native desktop build and tests, inactive WebKit hover, notch position and reversible shelf animation, Android debug and signed release builds, unit tests, publisher safeguards, website export, Functions build, backend access tests and local Firestore and Storage rules on demo-syncshot. It verifies the Mac signature and architecture, Android package and certificate, compares live feeds to prevent rollback and checks SHA-256 after upload. Only hosting:landing is deployed. Changes to production Functions or security rules have separate deployment procedures.

If only the Android announcement fails, use `pnpm release --validate-announcement` to verify the live release without sending anything and `pnpm release --announce-android` to retry the announcement. The current channel supports fresh installs and updates from 2.0.30 onward. Use `--android-channel v2` or `--android-channel legacy` only with the corresponding older signing key. Each has a separate download, manifest, certificate and notification topic.

Permanent downloads are [Android](https://syncshot-app.web.app/download/android-v3) and [Mac](https://syncshot-app.web.app/download/mac).

### Build from source

```bash
git clone https://github.com/aakashnarukula-dev/syncshot.git
cd syncshot

pnpm install

pnpm tauri build
```

The installer will be located in `src-tauri/target/release/bundle/`

#### Requirements

- **Node.js**: 18+
- **pnpm**
- **Rust**: latest stable

#### Required permissions

On first launch, macOS will request **Screen Recording** permission:

1. Go to **System Settings → Privacy & Security → Screen Recording**
2. Enable **SyncShot**
3. Restart the application if needed

This permission is required for the app to capture screenshots of your screen.

## Usage

### Quick Start

Hover over the white SyncShot mark on the left side of the MacBook notch to open the top shelf. On displays without a notch, the mark sits in the center of the menu bar. When Nudge or Air Prompt is running, the mark sits in the left slot of a compact four-control strip. Each display has its own fixed mark. Hover over a mark to open the shared shelf on that display. The open shelf stays on its original display during a drag. Scroll sideways with a trackpad or use Shift + mouse wheel. Leaving after hover alone closes the shelf immediately. Scrolling in Screenshots or Text keeps the shelf open for at least two seconds after the last scroll. When that time is up, it stays open under the pointer until you leave. Copying an image or link keeps the shelf open until copying finishes. The result appears on the thumbnail. Two seconds later, the shelf closes if the pointer is outside. Other screenshot actions follow the same hover rule. After a drag, the shelf closes in two seconds if you stay away. Returning to the shelf resumes normal hover behavior. A new capture stays visible for two seconds unless you interact with it. Hover over a screenshot for pin, delete, copy, share and download actions. A shimmer fills each visible tile while its preview loads. While an original downloads, its thumbnail clears from the bottom up and the pointer shows that dragging is unavailable. Start a new drag once the picture is clear. First visits depend on network speed. To speed up return visits, SyncShot keeps up to 12 recently viewed originals (48 MiB total) in temporary files for up to two minutes after they leave the shelf. Signing out clears this cache. Switch to Text for clipboard history. Use the up arrow or press Escape to close. Opening and closing respect Reduce Motion.

1. Launch SyncShot from Applications (or use the menu bar icon)
2. Capture:
   - Default: `⌘⇧2` (region)
   - Optional (enable in Preferences): `⌘⇧F` (fullscreen), `⌘⇧D` (window)
3. Edit (background/effects/shadow/roundness)
4. Annotate (shapes, arrows, text, numbered labels)
5. Extract text: Use the "Extract Text" button to run OCR on your screenshot
6. Export: `⌘S` to save, `⇧⌘C` to copy to clipboard

### Preview navigation

Use the toolbar controls to zoom, fit the image to the window, or view it at actual size (1:1). Zoom-out stops at fitted size, and panning stays within image edges. Actual size is available when it is at least as large as the fitted image. Pinch or hold `⌘`/`Ctrl` while scrolling to zoom around the pointer. Scroll to pan; use the hand tool, hold `Space` and drag, or drag with the middle mouse button to move the image. View changes do not alter the saved image or annotation coordinates.

### Auto-apply workflow

For faster workflows, enable **Auto-apply background** on the main screen:

1. Toggle on "Auto-apply background" on the main page
2. Set your preferred default background in Preferences
3. Capture a screenshot - it will automatically apply the background and save instantly
4. No editor needed - perfect for quick captures with consistent styling

### Keyboard Shortcuts

Capture shortcuts are customizable in Preferences.

#### Capture Shortcuts

| Action | Default Shortcut |
| --- | --- |
| Capture Region | `⌘⇧2` |
| Capture Fullscreen | `⌘⇧F` (disabled by default) |
| Capture Window | `⌘⇧D` (disabled by default) |
| Cancel Selection | `Esc` |

#### Editor Shortcuts

| Action | Shortcut |
| --- | --- |
| Save Image | `⌘S` |
| Copy to Clipboard | `⇧⌘C` |
| Undo | `⌘Z` |
| Redo | `⇧⌘Z` |
| Delete Annotation | `Delete` or `Backspace` |
| Zoom In / Out | `⌘+` / `⌘−` |
| Fit Image to Window | `⌘0` |
| Actual Image Size | `⌘1` |
| Pan Image | Hold `Space` and drag |
| Close Editor | `Esc` |

## Development

This repo contains:

- The **desktop app** (Tauri + Vite) at the repo root
- The **landing site** (Next.js) in `syncshot-landing/`

### Desktop app (Tauri)

```bash
pnpm tauri dev
```

Other useful commands:

```bash
pnpm lint:ci
pnpm test:rust
pnpm tauri build
```

### Landing site (Next.js)

```bash
cd syncshot-landing
pnpm install
pnpm dev
```

## Contributing

Contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) before submitting a pull request.

## License

This project is licensed under the BSD 3-Clause License - see the [LICENSE](LICENSE) file for details.

## Star history

<a href="https://www.star-history.com/#aakashnarukula-dev/syncshot&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=aakashnarukula-dev/syncshot&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=aakashnarukula-dev/syncshot&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=aakashnarukula-dev/syncshot&type=date&legend=top-left" />
 </picture>
</a>
