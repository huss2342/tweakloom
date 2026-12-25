# Stage Tweakloom and datapacks for hosting

GitHub Pages presents Tweakloom and points visitors to the Windows and Linux
downloads in GitHub Releases. Windows supports signed torrents and HTTPS feeds
such as Cloudflare R2. Players open a torrent or enter a URL in **View › Manage downloads**,
then choose games or individual trainers and maps. Nothing is selected by
default. **Installed Steam games** selects matches on that PC. **Review changes**
shows the download size, destination and free space needed for staging and
installation. The confirmation repeats the destination before any transfer.

## Share a signed torrent

Each eligible full owner sync writes `.workbench/datapack-publisher/local-feed/library.torrent`
with its own signed catalog. It lists titles, IDs and hashes. Keep it private until
you have permission to distribute every listed file. The seeder and metadata
publication are separate opt-ins. To verify existing ZIPs and rebuild just the
torrent, use **Rebuild torrent** in the owner scanner or run the first command.
The second prints the public fingerprint, package counts and torrent SHA-256.

```powershell
.\.venv\Scripts\python.exe apps/datapack-sync/local_feed.py --torrent-only
.\.venv\Scripts\python.exe apps/datapack-sync/seed_export.py
```

Share the fingerprint via an independent trusted channel. Recipients open the file
or paste a stable HTTPS link in **Manage downloads**. A local preview stays offline.
A link preview fetches metadata only. The first peer install requires a matching
fingerprint. Review the games, size and IP warning. A separate worker downloads
only selected ZIPs and can upload pieces during transfer. Cancel discards unfinished
downloads. The worker exits before installation. The companion checks each signed
SHA-256 and archive. Running a trainer still requires separate consent.

Changing the ZIPs creates a new swarm. To check for updates, open the latest
file or browse the saved HTTPS source again. Unchanged installed packs are skipped.
Old files and magnets cannot redirect to a newer swarm.

### Give people a choice about seeding

After staging an approved export, **Show share ZIP** in the owner scanner selects
`.workbench/datapack-share/Tweakloom-datapack.zip`. Each approved sync refreshes
this ZIP locally. It contains just `library.torrent`, `magnet.txt` and `README.txt`.
To recreate it from the current approved export without rescanning the library,
run `python apps/datapack-sync/seed_export.py --share-kit` in the owner environment.
Send the publisher fingerprint through a separate trusted channel.

For installation, extract the signed torrent and open it in Manage downloads.
Tweakloom can upload pieces during an approved download. It stops before
installation. There is no ongoing seeding requirement.

People who want to seed can use the torrent or magnet in a separate BitTorrent
client with DHT enabled. This can download another copy. Stop it in that client.
Peers see the address used by that client. The owner's VPN covers only the
isolated seeder. Never open the magnet on the owner PC outside the VPN.

The magnet includes just the info hash and a fixed display name.
[BEP 9](https://www.bittorrent.org/beps/bep_0009.html) metadata exchange
omits Tweakloom's signed catalog and signature. Keep the original signed
descriptor for installation and never substitute an unsigned magnet preview.

### Isolated owner seeder

The Docker Desktop Linux stack uses a separate Proton VPN OpenVPN connection
through Gluetun. The VPN account needs forwarded ports. Review
[Proton VPN setup](https://github.com/qdm12/gluetun-wiki/blob/main/setup/providers/protonvpn.md)
and [Gluetun port forwarding](https://github.com/qdm12/gluetun-wiki/blob/main/setup/advanced/vpn-port-forwarding.md).
Place the OpenVPN username and password in two owner-readable files at
`.workbench/seed-vpn/user` and `.workbench/seed-vpn/password`. Keep secrets out of Git
and command arguments. Replace all placeholders below before use.

For an existing Proton OpenVPN configuration, use the additional
`seeder/compose.proton.yaml` file with Docker Compose. This option reads
`PROTON_USER` and `PROTON_PASS` as [Compose secrets](https://docs.docker.com/compose/how-tos/use-secrets/).
Supply the existing environment file with `--env-file` and use both
`-f apps/datapack-sync/seeder/compose.yaml -f apps/datapack-sync/seeder/compose.proton.yaml`
on the Compose commands below. Only Gluetun receives the two secrets. The
seeder shares its network and has no access to the configuration file.
Keep the other stack's LAN exceptions, port mappings and volumes out of this stack.
If needed, set `TWEAKLOOM_VPN_COUNTRIES` to a country that passed an independent
discovery and transfer test. A web IP check alone cannot confirm that the forwarded
port is reachable.

1. Inspect the signed catalog and confirm redistribution rights, including personal trainers.
   Allow space for a separate ZIP copy. Only after review, authorize local staging.

   ```powershell
   .\.venv\Scripts\python.exe apps/datapack-sync/seed_export.py --approve <torrent-sha256>
   ```

   This also stages future updates to approved IDs. New IDs or changed personal
   trainer hashes require another approval. The prior generation stays active until
   promotion succeeds. Removed packs drop out of the next torrent. Previous ZIPs
   can still occupy disk space.

2. Set the public fingerprint and start the VPN. Test with fictional content and an
   independent peer first. Check the observed public IP, then drop the VPN and
   verify that transfers stop without a home IP fallback.

   ```powershell
   $env:PUBLISHER = '<64-character-publisher-fingerprint>'
   $compose = 'apps/datapack-sync/seeder/compose.yaml'
   docker compose -f $compose config --quiet
   docker compose -f $compose up -d vpn
   docker compose -f $compose ps
   ```

3. Starting the seeder makes the approved swarm public. It can restart with Docker.
   Staging checks every ZIP against its signed SHA-256. At startup and after a
   descriptor or port change, the seeder checks the signatures, paths, file types,
   sizes, VPN interface and forwarded port. [Libtorrent seed mode](https://www.libtorrent.org/reference-Core.html#torrent_flags_t)
   verifies each piece before its first upload in that session. A mismatch stops
   the session. No host port, router mapping, Web UI or Docker socket
   is needed. Only the isolated export and port status are mounted read-only in
   the unprivileged worker. Never mount the library, checkout, user profile or publisher folder.

   The seeder announces again once peer discovery connects. If a download stalls,
   the companion retries discovery after 45 seconds and then once a minute.
   Four minutes without progress stops the transfer. Review the connection and
   retry the selection if the seeder was offline.

   ```powershell
   docker compose -f $compose up -d --build
   docker compose -f $compose logs --tail 10 seed
   ```

4. Stop sharing and disable future staging with both commands below.

   ```powershell
   docker compose -f $compose down
   .\.venv\Scripts\python.exe apps/datapack-sync/seed_export.py --disable
   ```

No VPN guarantees anonymity. The desktop downloader runs outside the VPN container.
It refuses peer downloads in a checkout containing the publisher signing key.
To protect installed and portable copies on the same Windows account, create
an empty file named `%LOCALAPPDATA%\Tweakloom\.workbench\block-peer-downloads`
after installing Tweakloom. Repair preserves this file. Offline previews, HTTPS
downloads and the separate Docker seeder remain available.
Do not open the torrent in a host client on the seeding PC. You cannot recall copies
others already have.

### Optional stable link

Hand out just the approved torrent, or use the R2 Worker to serve `/library.torrent`.
After approving the Worker deployment, use `--approve-and-publish-metadata` instead
of `--approve` to publish the descriptor now and after future approved syncs.
This requires the R2 configuration below. Only the signed torrent is uploaded.
The legacy catalog stays untouched. R2 sees the publishing connection.
Disabling future exports leaves public objects in place.

### Build the Windows peer component

Run `.\.venv\Scripts\python.exe apps/datapack-sync/prepare_peer.py` once before
packaging. It checks the pinned embeddable CPython 3.13 distribution, libtorrent wheel
and license. Offline builds reuse the cache. Windows releases require all three files.

## Stage the GitHub Pages website

The [Pages workflow](../../.github/workflows/pages.yml) stages the three source
files from `site/` and the fictional screenshot in `docs/media/game-page.png`.
The [checks workflow](../../.github/workflows/platform.yml) calls it after a
successful push to `main`, including website-only updates. The website uses the
`Tweakloom-Setup-windows-x64.exe` (or `Tweakloom-windows-x64.zip`) and
`Tweakloom-linux-x64.tar.gz` assets on the latest stable GitHub Release. Keep those filenames consistent so both download links
follow the latest version without a new site deployment. [GitHub’s latest download links](https://docs.github.com/en/repositories/releasing-projects-on-github/linking-to-releases)

Set **Settings → Pages → Build and deployment → Source** to **GitHub Actions**.
To retry a website deployment independently, run **Deploy Tweakloom website**
from `main` in **Actions**. Check the deployment URL and both download links.
[GitHub Pages publishing settings](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)

## Make your own datapack link

The catalog is the HTTPS link players paste into **Manage downloads**. Each
catalog can serve one or more games. Tweakloom checks the catalog signature and
remembers the signing key after the first confirmed install. Players who want
to compare the signing key can use the optional publisher verification details.
Keep the same key for future updates. If you rotate it, publish the new key's
fingerprint through a trusted channel so returning players can verify the change.

### Build a fictional feed locally

Run from the checkout root in PowerShell with Python 3.11 or newer. The package
spec lists the exact files to include. These paths are relative to the spec.

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e .
$publisherStage = '.workbench/datapack-publisher-fixture'
New-Item -ItemType Directory -Force "$publisherStage/input" | Out-Null
'{"name":"Station map","slug":"station-map"}' |
    Set-Content -Encoding ascii "$publisherStage/input/station.json"
@'
{
  "schema": 1,
  "publisher": "Fictional Publisher",
  "revision": 1,
  "packages": [
    {
      "id": "station-map",
      "game_id": "fictional-station",
      "title": "Fictional Station",
      "steam_app_ids": ["987654"],
      "kind": "map",
      "version": 1,
      "files": {"map/metadata.json": "input/station.json"}
    }
  ]
}
'@ | Set-Content -Encoding ascii "$publisherStage/spec.json"
.\.venv\Scripts\python.exe apps/datapack-sync/publish.py keygen --output "$publisherStage/signing.key"
.\.venv\Scripts\python.exe apps/datapack-sync/publish.py build --spec "$publisherStage/spec.json" --key "$publisherStage/signing.key" --output "$publisherStage/feed-r1"
```

Key generation and each build use fresh output paths. Keep `signing.key` private
and back it up securely. The command prints the public fingerprint, package count,
and total archive bytes. Each archive contains a `pack.json` manifest with file
paths, lengths and SHA-256 digests. The signed catalog records each archive’s
download size, expanded size and digest.

Use `kind: "trainer"` and `"files": {"trainers/trainer.tweakloom-mod": "input/station.tweakloom-mod"}`
for a reviewed portable trainer export. Use a separate package ID and the same
`game_id` and `steam_app_ids` to offer a trainer and map for one game. Set `title`
to the game’s name and optionally set `name` to the specific trainer or map name.
A map needs
`map/metadata.json` with a display `name` and an optional `slug`, up to 64 KiB.
List other map JSON and raster files explicitly. Put raster assets in
`map/assets/` or `map/tiles/`. For raster PMTiles, use `map/tiles/map.pmtiles`
and set `mapData.metadata.tileSource.type` to `pmtiles` in `map/content.json`.
Use fictional fixtures for staging and content with redistribution permission
for any public feed.

The builder compresses JSON and trainer payloads and stores already encoded
map images and PMTiles without recompressing them. The catalog reports the
actual ZIP byte count so users can review their download size before installing.

### Host the catalog and archives

1. Upload the generated `packs/` objects first and then `catalog.json`. Keep
   their exact paths. The catalog and all archives must use the same HTTPS
   hostname. The host should return files directly with their original bytes.
   Give the catalog a revalidation policy and cache the immutable archive URLs.
2. To use Cloudflare, create a private R2 Standard bucket dedicated to the feed.
   In a Cloudflare Pages Direct Upload project, deploy
   [`r2-worker.mjs`](../../apps/datapack-sync/r2-worker.mjs) as `_worker.js`
   at the archive root with a minimal `index.html`. Bind the private R2 bucket to `PACKS` in the project's
   production settings and deploy again. The public link will have the form
   `https://your-project.pages.dev/catalog.json`.
   [Pages Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/)
   · [R2 bindings](https://developers.cloudflare.com/pages/functions/bindings/#r2-buckets)
3. Fetch the link in **Manage downloads**, review the contents for one game,
   and try installing it. For each update, increase the catalog revision and the versions of
   changed packages. Keep older archives available for catalogs that players
   already reviewed.

R2 Standard currently includes monthly allowances for storage and requests and
free internet egress. [Cloudflare R2 pricing](https://developers.cloudflare.com/r2/pricing/)

### Other hosting options

Any public HTTPS host that serves the signed catalog and archives directly can
serve a datapack. GitHub Releases is a candidate for a larger catalog and
documents up to 1,000 assets per release, each under 2 GiB. The in-app downloader
would need a GitHub-specific transport for the asset links. [GitHub release quotas](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases#storage-and-bandwidth-quotas)

Keep at least one complete seed available for torrent downloads. The signed
torrent uses [BEP 3](https://www.bittorrent.org/beps/bep_0003.html) and virtual
[padding files](https://www.bittorrent.org/beps/bep_0047.html) to isolate ZIPs at
piece boundaries. Padding occupies no space in the seed export.

### Compress the full local collection

The owner's separate `Sync Library.cmd` runs the local builder after a full
sync finishes its catalog audit and rebuild. If the run finished with missing
source files, the launcher packages eligible files and keeps exit code 2.
Failed, interrupted, limited, audit-only and artwork-only runs skip compression.
The launcher and its hook live in the owner's sibling `.sync` workspace.

To rebuild from the current snapshot with sharing disabled,
run this from the checkout root with the publisher settings and signing key
described below. Local compression requires no R2 credentials.

```powershell
.\.venv\Scripts\python.exe apps/datapack-sync/local_feed.py
```

The export includes compatible Steam-linked trainers and maps regardless of
the upload selection. It checks cached ZIP hashes, rebuilds missing or changed
packs, and checks each ZIP's byte count before replacing the signed catalog.
Optional linked previews are omitted. A linked WebP pin image must match
the exact filenames and file identity in the map and Sync artwork cache.
Any third link must be Sync's matching temporary name in that same folder.
Temporary files never enter the ZIP.
Required tile files must be ordinary single-link files. For maps exceeding
the file or byte limit, the builder keeps the image resolution the offline
viewer selects for each pin and checks the limits again.

The local feed has its own revision history. Do not copy it over an existing
published catalog. Use the owner publisher below for updates to an existing feed.

Under `.workbench/datapack-publisher/`, `compression.json` reports included and
skipped counts, source payload bytes, expanded bytes including the file
manifests, ZIP bytes by type, and the largest archive. Use `total_bytes` for
the current feed's hosting size. It includes the signed `local-feed/catalog.json`
and only the ZIPs listed there. Older versions stay on disk and count toward
storage only if retained on the host. The report's `catalog_sha256` identifies
the exact catalog measured. Keep the parent directory private.

### Publish after an owner sync

The owner publisher prepares compatible files from `data/library/` and
`Trainers/`. It keeps the current catalog online while uploading changed
archives and skips uploads when the inventory is unchanged. Player Sync still
checks for changes to the packs installed on the player’s PC.

The owner publisher runs from the source checkout with `boto3` installed in the
local Python environment. Its settings directory defaults to
`.workbench/datapack-publisher/`. Generate its `signing.key` with the `keygen`
command above and keep a secure backup. Put the publisher name, dedicated R2 bucket
name, and S3 endpoint in `publisher.json` under `publisher`, `bucket`, and
`endpoint`. Put the bucket-scoped Object Read & Write credential in the private
`r2-credentials.json` file under `access_key_id` and `secret_access_key`. Restrict
access to the settings directory to the account that runs Sync.
[R2 API credentials](https://developers.cloudflare.com/r2/api/tokens/)

Optionally set `max_storage_bytes` in `publisher.json` to a positive byte count as a
string. Omit this field to publish without a storage cap. A dry run reports projected
bucket storage including previous revisions. Omit `steam_app_ids` to include all
compatible games. Use one publisher per bucket.
Set `steam_app_ids` to a list of Steam App ID strings to publish selected games.
Keep earlier App IDs in the list when expanding a partially published feed.

```powershell
.\.venv\Scripts\python.exe apps/datapack-sync/publish_owner.py --inventory
.\.venv\Scripts\python.exe apps/datapack-sync/publish_owner.py --dry-run
.\.venv\Scripts\python.exe apps/datapack-sync/publish_owner.py
```

The first command reports the local inventory. The dry run compares it with the
existing signed catalog. A regular run publishes it. The `--sync` flag runs the
existing owner Sync Library launcher first and publishes only after it exits
successfully. An existing author sync process can call the regular publish
command after it releases its workflow lease. Publication takes the lease to
protect the library reads. A failed upload leaves the last published catalog
usable and can be retried on the next sync.

### Public downloads and private publisher settings

Anyone with a link to a released file can read that file. The Pages gateway
only serves catalog and archive paths. It uses an R2 binding to access the
private bucket. The publisher label is public. Keep raw game folders, personal settings, upload credentials, and
the private signing key local. Tweakloom currently expects a direct HTTPS link
that requires no account or password.

## Stage the Windows downloads

Prepare a fresh runtime using the Windows build instructions and verify it in a
relocated, clean fixture. [Desktop build guide](../../apps/workbench/README.md#build-and-portable-export)

Use a fresh staging folder for the ZIP and copy only these entries.

| Path | Included files |
| --- | --- |
| Root | `Tweakloom.exe`, `LICENSE` |
| `app/` | Prepared Electron, native helpers, maintenance runtime, and dependency notices |
| `src/trainerctl/` | Python source and packaged UI assets |
| `tools/` | `refresh_library.py`, `trainer_plan.py`, `trainer_target.py`, `import_trainer_runtime.py`, `own_target.py`, `mod_store.py`, `mod_overlaps.py`, `ce_target.py`, `launch_target.py`, `commands/Refresh Library.cmd` |
| `apps/datapack-sync/` | `main.py`, `format.py`, `planner.py`, `store.py`, `transport.py`, `torrent_feed.py`, `peer_runtime.py`, `peer_worker.py` |

Name the portable archive `Tweakloom-windows-x64.zip`. Check its inventory and
record its SHA-256. Keep personal data, local trainers, signing keys, fixtures,
caches, and build logs outside it. Wrap the verified archive in the setup EXE.

```powershell
$zip = '.workbench/release/Tweakloom-windows-x64.zip'
$setup = '.workbench/release/Tweakloom-Setup-windows-x64.exe'
$verifiedHash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash
python tools/setup_windows.py $zip $setup --sha256 $verifiedHash
```

Setup installs into a new folder or repairs a recognized installation in place.
Repair replaces packaged files and preserves local settings, trainers and downloads.
For the portable ZIP, users extract the whole archive and launch `Tweakloom.exe`.
Attach both Windows downloads and their checksums. Each asset must be under 2 GiB.
[GitHub release storage limits](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases#storage-and-bandwidth-quotas)

## Stage the Linux release archive

From `apps/workbench` on Linux x64, run `npm ci`, `npm run package:linux`, and
`xvfb-run -a npm run smoke:linux`. The release asset is
`.workbench/release/Tweakloom-linux-x64.tar.gz` at the repository root. A user
extracts the archive into a writable folder and runs `Tweakloom`. The app starts
with an empty workspace. Users add games and bring their own files. Native
Linux x64 tools need explicit run approval, and other imports are stored as files.

## Publish both GitHub release downloads

After all platform tests pass on a push to `main`, the [release workflow](../../.github/workflows/release.yml)
compares the checked commit to the latest stable release. Changes to the app,
library tools or build inputs advance the patch version. Changes only to the
website, documentation, tests or CI configuration keep the current release.
The version is applied when packaging both platforms. No version commit is needed.

Both builds and their smoke tests must pass. The workflow verifies the Windows
setup executable, Windows ZIP and Linux archive against their SHA-256 checksums
before publishing them with `SHA256SUMS.txt`. A superseded build skips publication.
A conflicting tag or a changed release baseline stops publication. Check the
current release and retry from the latest `main` run. To roll back a faulty
build, revert the change on `main` and let the next verified patch replace it.

For a manual version such as a minor or major update, run **Build and release
Tweakloom** from `main` with an unused version tag. A manual run produces review
artifacts. Enable **Create an unpublished GitHub Release** to stage a draft for
manual publication. [Managing GitHub releases](https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository)

## Fund hosting

Use GitHub Sponsors for optional support for hosting and maintenance. After
the sponsor profile is approved, add it to the repository’s `.github/FUNDING.yml`
to show the Sponsor button. [Sponsors enrollment](https://docs.github.com/en/sponsors/receiving-sponsorships-through-github-sponsors/setting-up-github-sponsors-for-your-personal-account) · [Repository sponsor button](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/displaying-a-sponsor-button-in-your-repository)
