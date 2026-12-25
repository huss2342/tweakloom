# Tweakloom project notes

## 2026-12-25 — Releases and website

- Published v0.2.0 from the verified build. Checked public asset digests, download redirects and deployed website files.
- Successful main pushes now compare app inputs with the latest release, publish a verified patch when needed, and deploy Pages. Website-only changes keep the current app version. Manual staging and website retries remain available.

## 2026-12-25 — Windows repair and VPN seeding

- Manage downloads starts with an empty selection. Expand a game to choose a single pack. Review and confirmation show the managed folder and space needed for download and staging. Steam matches and the full catalog remain available as shortcuts.
- Windows picker verification used the isolated VPN test copy. Two of 39 packs installed and indexed. Canceling a third transfer left both receipts unchanged. Reinstalling one map kept the other object, and offline removal cleared both entries.
- A cold VPN client timed out before its next lookup. Retrying discovery within the stall limit recovered both selected maps on a fresh start. The seeder checks requested pieces on first use after reconnecting. Damaged fixtures sent zero payload bytes on Windows and in Docker.
- Library refresh uses its own standard input. Inheriting the open peer cancellation pipe stalled Python startup on Windows. A separate VPN-only test copy completed a single-map install, reinstall and offline removal through the desktop download handler. The standard publisher guard stays in place.
- Rerunning Windows Setup on a recognized install replaces only packaged files. Failed swaps roll back. Manage downloads supports a separate single-pack reinstall preview, including damaged trainers. A moved setup opened Manage downloads, and a fixture repair preserved the other packs and the personal trainer.
- The isolated Gluetun stack reuses Proton credentials through Compose secrets. A second VPN peer discovered revision 2 through the public DHT and verified a 22,605-byte map against the signed catalog. Only the forwarded VPN endpoint sent payload. Tunnel loss stopped the fictional test seed. The Windows owner guard blocks desktop peer transfers across installed and portable copies. Unchanged exports keep the active swarm connected.
- Approved exports refresh a small share ZIP containing the original signed torrent, a trackerless magnet and instructions for optional seeding. A magnet-only peer verified the same map in 278 seconds. Two more endpoints completed handshakes, so a single-peer test assumption failed. Only the expected VPN endpoint supplied map data. Use the signed file for faster preview and installation.

## 2026-12-24 — Signed torrents and library scanner

- The separate Sync launcher builds a signed catalog and torrent after full traversal and rebuild. A completed run with source gaps keeps exit code 2. The owner scanner adds a window, bounded directory prefetch, pause, resume and stop. The original command-line options remain available.
- The verified revision 2 snapshot contains 4,205 ZIPs for 3,228 games. Its 990 maps and 3,215 trainers total 87,805,781,447 bytes. The signed torrent occupies 4,694,350 bytes. The separate HTTPS catalog adds 2,212,368 bytes.
- Windows Manage downloads previews a local torrent offline or fetches a signed descriptor over HTTPS. Peer transfers require consent and an independently verified key on first use. A fictional loopback transfer was tested. [VPN seeding and optional descriptor hosting](docs/project/DATAPACK_HOSTING.md#share-a-signed-torrent)

## 2026-12-23 — Optional setup and game selection

- Windows opens local setup after installation. **Start empty** opens My Games. **Add game** saves a title in the protected `Trainers/` folder so players can import their own trainers. **View › Manage downloads** opens datapacks any time.
- Downloads are selected by game. Trainer and map details show the contents and sizes. Signature and archive checks are automatic, first installs remember the signer for that URL, and manual key comparison is optional until a known source changes keys.
- The public Cloudflare catalog serves the two Phasmophobia trainers and 13 maps. The wider collection still needs a hosting destination. The source repo and app releases remain app-only. [Hosting guide](docs/project/DATAPACK_HOSTING.md)

## 2026-12-14 — Downloads and Linux

- The Linux x64 portable app starts without a library. Users add games and import their own files into `Trainers/`. Compatible Linux tools require confirmation before launch.
- GitHub Pages looks up both platform downloads on the latest stable GitHub Release and prefers the Windows setup executable.
- The staged Linux archive opened after a clean extraction on Linux x64 with Chromium sandboxing enabled. All five Linux store tests passed, including the owned executable fixture.

## 2026-12-13 — Optional datapacks

- Superseded by December 23 setup. At this point the Windows setup executable opened the downloads screen, and the picker offered game and individual pack selection.
- A separate HTTPS companion verifies signed catalogs and archives. The offline library reads managed content under `data/library/_datapacks/`. Sync previews installs, updates, reinstalls, and removals. Offline removal and refresh recovery use local receipts.
- The Windows ZIP and signed feed have separate staging procedures. Hosted deployment was pending at this point. [Hosting guide](docs/project/DATAPACK_HOSTING.md)

## 2026-12-13 — First setup and trainer start fixes

- First launch opens the local library folder on request, explains how to copy the library, and opens My Games after a successful build. An empty catalog still points to **View › Open library folder**.
- Both DLL start orders show the same warning. New trainers cannot take the library's runtime ID. Existing trainers with that folder name keep their file paths, controls, and settings.
- Run approvals live under `.workbench/mod-consents/` and bind the trainer folder and exact bytes. Copied trainers and embedded approvals require a fresh confirmation.
- Setup, native window and trainer controls passed 10 targeted Electron/browser fixtures. 83 Python setup, trainer store, offline, and maintenance checks passed. A library DLL and Cheat Engine table ran together in a simulated session; live Phasmophobia remains unverified.

## 2026-12-13 — Source distribution

- Tweakloom is a free, offline Windows app for trainers and maps. The source distribution consists of the app, its build tools and tests, documentation, and fictional examples.
- People obtain library content separately. Downloaded library material lives in `data/library/`. Real trainers, including any locally maintained Cheat Engine tables, and imported copies stay on the user's machine.
- **+ Add trainer** and **Open Trainers folder** append trainers to each game. `Trainers/<game>/<trainer>/` stays Git-ignored. Migration from `Mods/` leaves any existing destination and any conflicting source in place.
- `.workbench/` holds generated pages, build output, local settings, preferences, and logs. `app/` and `Tweakloom.exe` are generated by the build. Keep these local.
- `library-contract.json` describes the library paths a separate Sync tool may update and the user data it must preserve. Refresh reuses unchanged catalog units and map pages.

## Verification limits

Tests use fictional inputs. The December 9 trainer and map changes recorded 1,456 Python, 542 desktop, and 128 Electron UI passes, with 7, 4, and 6 skips respectively. Those runs did not start any real game or Cheat Engine. Check current CI for results on the latest revision.
