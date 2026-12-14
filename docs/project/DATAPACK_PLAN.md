# Optional online datapacks

The Windows app includes an optional Sync companion for hosted content. No
source URL ships configured, and opening Tweakloom never starts a download.
See the [staging guide](DATAPACK_HOSTING.md) for both desktop downloads and the R2 feed.

## Hosting

| What | Where | Contents |
| --- | --- | --- |
| Project website | GitHub Pages | Product overview, fictional screenshot, setup guidance, and links to the latest Windows and Linux builds. |
| Tweakloom for Windows | [GitHub Releases](https://github.com/huss2342/tweakloom/releases) | An app-only portable archive named `Tweakloom-windows-x64.zip` attached to each stable release. Extract the full folder and open `Tweakloom.exe`. Include the runtime, tools, and dependency notices. The current prepared `app/` runtime measures about 532 MB before compression. Check the final ZIP against [GitHub's 2 GiB limit per asset](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases#storage-and-bandwidth-quotas). |
| Tweakloom for Linux | GitHub Releases | `Tweakloom-linux-x64.tar.gz` includes the portable Linux app. Players create game entries, import their own mods, and can start compatible Linux x64 tools. |
| Optional datapack | Dedicated Cloudflare R2 Standard bucket on a public HTTPS [custom domain](https://developers.cloudflare.com/r2/buckets/public-buckets/#custom-domains) | One signed catalog, one immutable archive per game and content type, and a separately published catalog URL and signing key fingerprint. [R2 pricing](https://developers.cloudflare.com/r2/pricing/) includes a 10 GB-month Standard storage allowance and free egress. |

Make the datapack from explicitly selected, reviewed content with permission to
redistribute it. Keep the owner's entire `data/library/`, `Trainers/`, local
settings, and harvest databases private. The Phasmophobia table stays private
pending publisher permission. The catalog can start with fictional fixtures,
then one small approved game. Accounts, subscriptions, and an always-on app
server are unnecessary for the first rollout. Donations remain optional.

Keep approved public feed objects in a dedicated bucket. Sharing a catalog URL
without listing it on the website still allows anyone with the URL to fetch it.
An invite-only feed can keep R2 private behind an authenticated gateway. It
requires sign-in support in the companion, which currently accepts direct
unauthenticated HTTPS requests. [Cloudflare R2 access and authorization](https://developers.cloudflare.com/r2/api/workers/workers-api-usage/#5-bucket-access-and-privacy)

The Linux download opens to an empty local workspace. The player adds their own
games and files. The rest of this plan describes the optional Windows datapack flow.

## Player flow

1. **Get trainers and maps** on first launch or **View › Manage downloads** opens
   the separate Sync companion. Existing **Open library folder** and **+ Add
   trainer** remain available for offline setup.
2. The player enters a **Datapack URL**, such as
   `https://packs.example.com/catalog.json`, then clicks **Fetch catalog**.
   A fetch reads catalog metadata only. It shows the publisher and verifies the
   source before a player can install from it.
3. **Games on this PC** is the default selection, matched by Steam App ID on the
   PC. Players can **Choose games** or select **All games in this datapack**.
   Trainers and maps have separate checkboxes so map downloads can be skipped.
   A player with no matches can still choose specific games.
4. Preview lists game, content type, version, download size, and disk space.
   Totals include only missing or changed selected packages. **Install all**
   requires confirmation of the total. **Install** fetches the selected files,
   verifies them, and refreshes the local library once. Players start trainers
   separately through the existing consent flow.
5. **Sync** rescans Steam and previews **Install**, **Update**, **Reinstall**,
   and **Remove**. Unchanged packages use zero download bytes. Newly installed
   games can be added. **Reinstall** restores a missing managed copy. If files
   differ from the receipt, it previews the change and preserves those bytes
   before publishing a clean replacement. Games no longer detected are removal suggestions.
   The player can keep content after uninstalling a game or confirm removal of
   specific managed packages. A failed or partial scan produces no removal
   suggestions. **Manage installed packs offline** lets players remove managed
   packs or retry an interrupted library refresh if the source is unavailable.

## Local interfaces and ownership

- **Catalog.** Versioned signed bytes list the publisher, game names and Steam
  App IDs, stable game and package IDs, content type, package version,
  compressed and expanded byte counts, SHA-256, and a relative download path.
  The same source and version may never change bytes. Use a separately
  authenticated key fingerprint for a new source and require explicit review
  of key changes.
- **Downloader.** Network code lives in the separate companion. Desktop only
  starts the known local executable on request. Allow public HTTPS, same-origin
  package paths, and no redirects in the first version. Reject credentials and
  private or loopback destinations, including after DNS resolution. Parse the
  response as catalog data, with size and time limits. Steam paths, account
  details, and the installed-game list stay on the PC. The host sees the normal
  requests for packages the user selects.
- **Installation.** Stage bounded archives under `data/library/_datapacks/`,
  with ownership by verified publisher and package ID.
  Validate paths, per-file inventory, total expanded size, and hashes before
  publishing. Archives contain approved content and metadata. The downloader
  does not accept setup commands, runtime replacements, generated HTML, or run
  approvals from a package.
- **Catalog integration.** Add an offline adapter that reads verified installed
  packages, provides enough title and store metadata for a fresh setup, and
  composes them with the existing library. Reuse stable identity mappings and
  require separate run approval for each managed trainer's exact bytes,
  including after an update changes those bytes. A new Sync contract must
  describe the managed store and writer. Reuse the refresh lease and journaled
  publication pattern so the old library stays usable during failed updates.
- **Removal.** Only manage files recorded in this source's receipt. Preserve
  personal trainers, existing library content, aliases, settings, and
  user-modified files. Delay changes for active trainer sessions. Review
  removals separately from installs and updates. Keep the last usable
  generation if the provider is unavailable or verification fails.

## Implementation and evidence

| Order | Deliverable | Acceptance check |
| --- | --- | --- |
| 1 | Catalog exporter and fictional packages | Output lists exactly the selected game archives and byte counts. A changed manifest or package fails verification. A new version keeps stable IDs. |
| 2 | URL and selection preview | First launch sends no request. Fetch reads only the catalog. In a two-game fixture with one installed game, the default offers just that game and reports the correct sizes. All and manual selections recalculate totals. |
| 3 | Install through the companion | Confirming the installed-game selection downloads exactly its selected packages. Cancel, insufficient space, bad signature, corrupt archive, or unsafe path leaves the existing library intact. First successful install opens the right game in My Games. |
| 4 | Sync, reinstall, and removal | A new Steam game shows as a proposed install. An unchanged sync fetches no packages. Repair and confirmed removal affect only receipt-owned files. Interrupted updates recover, and unavailable Steam or the host leaves prior content intact. |
| 5 | Stage the website, Windows release, and feed | Check the Pages download link against the latest stable release. A clean Windows fixture opens the extracted app alone, then uses a staged HTTPS datapack URL to install and remove one fictional game's content. Record exact artifact hashes and verify the app archive excludes local libraries and trainers before approving a public release. |

Use the existing [offline and fixture checks](../testing.md) plus companion
tests with fictional catalog records and archives. Validate the full Windows
flow from a clean copy. Production publication requires reviewed app bytes,
an approved content list, and an approved hosting destination.
