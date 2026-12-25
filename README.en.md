[简体中文](./README.md) | English

# Antigravity 2.0 Chinese Patch (Windows)

[![Latest Release](https://img.shields.io/github/v/release/moprodna/antigravity-zh-patch?label=Release&color=blue)](https://github.com/moprodna/antigravity-zh-patch/releases/latest)
[![CI](https://github.com/moprodna/antigravity-zh-patch/actions/workflows/ci.yml/badge.svg)](https://github.com/moprodna/antigravity-zh-patch/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

> [!IMPORTANT]
> **Maintenance Discontinued (2026-12-25)**
>
> Google Antigravity 2.0 now officially supports Simplified Chinese natively in app settings, so this patch has fulfilled its purpose and is no longer actively updated.
>
> - **New users**: Use the official built-in Chinese language setting directly.
> - **Existing users**: Close all Antigravity windows (and right-click the system tray icon to quit if present), run `restore.bat` to losslessly restore the original `app.asar`, remove the patch desktop shortcut, and launch Antigravity from its official icon.
> - The repository and final release (`v1.1.4`) remain available for reference; scheduled dictionary syncs have been stopped.

A lightweight, zero-dependency Simplified Chinese localization patch for **Google Antigravity 2.0 on Windows** (tested on **2.43.0**).

[Download Windows ZIP](https://github.com/moprodna/antigravity-zh-patch/releases/latest/download/antigravity-zh-patch-win.zip) · [Releases](https://github.com/moprodna/antigravity-zh-patch/releases) · [Issues](https://github.com/moprodna/antigravity-zh-patch/issues)

## Highlights

- **Local official catalog reading**: On Antigravity `2.41.1+`, reads the built-in official Chinese strings directly from the user's own `language_server.exe` (~89% coverage on `2.43.0` checkable entries) into `%USERPROFILE%\.antigravity-zh\official\`. Does **not** modify `language_server.exe`, bypass any feature flag, or redistribute Google strings.
- **Minimal & local-only**: Pure local DOM + lightweight menu translation with zero npm dependencies, zero background daemon, and no Node.js installation required (falls back to Electron's built-in runtime).
- **Safety first**: Fail-closed Electron Fuse check (`EnableEmbeddedAsarIntegrityValidation`), atomic `manifest.json` writes, SHA-256 verified original `app.asar` backups, and lossless one-click restore.
- **Low maintenance**: Automatically detects client updates or outdated patches on launch via the desktop shortcut, supports instant `Ctrl+Alt+L` Chinese/English toggling, and syncs MIT community dictionary updates from GitHub Releases with SHA-256 verification.

## Quick Start

1. Extract `antigravity-zh-patch-win.zip` to a permanent folder.
2. Close all Antigravity windows (and right-click the system tray icon to quit if present), then run `create-shortcut.bat` to create the desktop shortcut.
3. Launch Antigravity using that desktop shortcut (or run `launch-zh.bat` directly). The first launch backs up the original `app.asar` and applies the patch.

## Key Scripts

| Script | Purpose |
| --- | --- |
| `create-shortcut.bat` | Create the desktop shortcut pointing to `launch-zh.bat` |
| `launch-zh.bat` | Auto-patch/upgrade if needed, trigger background Release dict sync, and launch Antigravity |
| `status.bat` | Inspect patch status, installed vs. folder version, official catalog state, and tool update hints |
| `report.bat` | Generate a local Markdown coverage report against the installed official English catalog |
| `restore.bat` | Losslessly restore the original backed-up `app.asar` |

Press `Ctrl+Alt+L` inside Antigravity to toggle between Chinese and original English on the fly.

## Tests & License

Run `npm test` (requires Node.js 18+) to execute the sandboxed verification suite covering ASAR round-trips, Fuse guards, backup/restore, Release dict verification, official catalog parsing, and coverage reporting.

Code and default distributed dictionaries are licensed under the [MIT License](./LICENSE). See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for upstream attributions.
