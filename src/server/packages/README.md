# Server Package Runtime

This directory contains the server-side package runtime layer for the Neuralis host. It is responsible for discovering packages, loading project package state, building runtime snapshots, and providing generic host dispatch helpers.

## Responsibilities

- Maintain the package runtime manager used by the host.
- Scan authored and installed packages.
- Build SSR and HTTP package snapshots.
- Dispatch generic package query and command fallbacks.
- Attach source package configuration to brain-core.
- Support package install, publish, trust, reload, and rescan flows.

## Runtime package sources

A project loads runtime packages (any `runtime.type`) from TWO kinds of directory, all via the
SAME `ProjectPackageScanner` + `PackageRuntimeManager.syncProjectPackagesToRuntime`
path (so every package is forced `untrusted`, reserved-id-banned, and held to the
trust-escalation guard):

1. **Any package folder of a source** — `_packages/` included: it is the
   project's `packages` source with `packageFolders: [""]` stored (written for a
   new project from the brain-core declaration, for an existing one by the offline
   `source-zone-packages-v1` step), so it loads by the same rule as every other
   folder and follows that source's switch; the host has no rule, row or slug of
   its own for it, and with no `package-source-roots` service nothing loads. When
   the source enumeration FAILS, nothing new loads and the project stays
   unactivated — a switched-off source must not load because brain-core could not
   answer; the next activation attempt runs at the first entry-point call at least
   5 s after the failure, so an outage costs one listing per project per 5 s, not
   one per entry point. The activation list is keyed by the source slug and the
   index in its `packageFolders`, never by position. Every folder an **enabled** brain-core
   `host` source lists in `packageFolders` (relative to its root, `''` = the whole
   source) is scanned **in addition**, at ANY scope (project / user / agent), when
   brain-core hands it a root THIS process opens (`containerRoot`: a folder on this
   server, or a folder on the app's own loopback device that agent-core judged a
   directory inside the owner's ceiling) OR a `reader` factory (another
   device's folder, any device's from inside a container, one whose device is
   offline, or a connector source's detected root — the kernel
   `connectorPackageReader`): `selectFlaggedPackageRoots` re-checks each folder with the kernel's
   `isPackageFolderPath` and opens ONE `PackageReader` per folder, and that
   folder's scanner (keyed by the reader's identity — a device path is not this
   disk's path) reads and lists only through it, and follows the device link's
   reachability through the reader's `onAvailabilityChange`; nothing of it is
   written here. A detected root that holds a catalogue (`.claude-plugin/marketplace.json` and
   the kernel's other catalogue files) loads one package per entry INSIDE it in place of the
   folder — the id is the folder's with `&entry=<name>`, the entry draws its definition (a
   `skills` subset, its own folder), and a skill folder no entry names stays unloaded, counted in
   the scan's warning. Every device call needs the device plane on (`hostBrokerEnabled`).
   An unreachable non-local folder keeps the scanner's LAST records, flagged
   `unavailable: 'device-offline'` (a device) or `'source-offline'` (a connector
   source that cannot be read: a stopped runtime, a failed listing) — no deletion
   is confirmed from it — and the runtime manager loads each as a stub — name,
   version, access, its base-access gate, the "Not available" description — with
   no root and no read (`partial` / that reason); the link's return re-scans, and
   a connector source is re-read on the next roots signal (its start sends one)
   or, after a failure while it runs, on the next `ensureProjectPackagesLoaded`
   call at most once per enumeration-retry spacing (no timer). The same call
   re-reads a loaded connector root whose runtime has stopped, so a run that
   call loaded itself turns not available without waiting for a signal.
   Each scan opens with `reader.beginScan?.()`, and a scanner runs one scan at
   a time (a second waits), so one scan's start never clears another's failure. Every source
   with package folders that loads none is logged ONCE by brain-core at info,
   `package.folder.skipped {projectId, source, reason}` with a fixed code
   (`disabled`, `device_retired`, `device_unknown`, `devices_disabled`, …),
   never a path. `projectPackages.activateProject` enumerates
   candidates via brain-core `listPackageSourceRoots(projectId)` and selects them
   in `selectFlaggedPackageRoots` (exported, unit-tested), carrying each source's
   owning `SourceScope`. The list is not fixed at activation: brain-core notifies
   the host after every committed source-config write (the `package-source-roots`
   service's `subscribePackageSourceRoots`, armed at the first activation), and an
   activated or activating project re-derives its flagged roots and applies only
   the difference — a new root is scanned, a removed, unflagged or disabled one is
   dropped, an unchanged set costs one listing and no scan. Each signal names its
   source, and only that source's detected roots are re-read — never an installed
   root, which arrives on the installer path (`Package roots re-read {projectId,
   source, rescanned, roots_ms, rescan_ms, sync_ms}` at info). Rescan re-derives
   first, too, and hashes every installed tree again. The host opens NO watcher: a change inside a stored package folder
   reaches it from brain-core's sync watch of that source (the detector's folder
   signal, `subscribePackageSourceRoots`' `touched = { source, folder }`, one per
   folder per 500 ms burst, every folder on an overflow), and only that folder's
   scanners re-read before ONE sync (`Package folder re-read {projectId, source,
   rescan_ms, sync_ms}` at info). A directory several projects scan is re-read
   once per project's signal.
2. **Every detected package root of a source** — brain-core's detector hands each
   enabled `host` source's `on` roots over as `PackageSourceRoot.detected` (only
   roots under the source's markdown budget; a root past it is a `truncated` row and
   is not handed over). `selectFlaggedPackageRoots` selects them beside the stored
   folders; each gets a ROOT-ONLY scanner (`getScannerForDir(…, rootOnly)`): the
   folder itself is the one package, its children are never enumerated, its record
   carries `contributions: 'markdown-only'` to the loader (and is resolved in that
   mode) — a layout change inside it reaches the host as a
   source-roots notification, which re-scans every detected root of the project.
   Its bytes are read through the kernel `excludingPackageReader` over the source's
   own exclude set (`detected.excludeGlobs`, the defaults included — what the
   detector inventoried with): an excluded path is not package content, for the
   scanner and the loader alike (the record carries the reader; the scanner key
   carries its id, so an exclude change is a new scanner). This narrows what LOADS,
   never what a caller may read; a stored package folder loads every file. The same reader keeps a root to ITS OWN files: each
   detected root carries the roots found below it (`nested`) and its `marker`, and a path under a
   nested root — or, on a source-root package, outside its contribution folders — is not this
   package's content (the detector's nearest-root assignment, re-applied at load; the nested set
   is part of the reader id). A catalogue entry of the root reads the nested roots it owns — its
   folder and the component paths it lists (`catalogueEntryFolders`, the reader's `admitting`) —
   and such a nested root does not load a second time (`withoutCoveredDetectedRoots`); it is still
   listed by the source's roots listing, where detection names it. A detected root named by its own manifest like a package installed
   for everyone in the project is refused as its twin (`installedTwins`, `installedRoots.ts`: every
   live row behind the install reaches every session of the project — a user, agent or audienced
   install never suppresses), as a built-in's twin already was; both refusals are held per project,
   keyed `<source>\0<rootPath>`, and answered to the roots listing through the kernel port
   `HostPorts.packageRootTwins` — the listing shows the loader's own verdict. One package is loaded once (`withoutCoveredDetectedRoots`): a detected root that
   an `all` record already covers — the same instance id (a stored folder's marker
   child sits at the same path), or any folder inside it — is dropped and the
   `all` record stays; the legacy whole-source `''` folder keeps loading its marker
   children. A folder whose USABLE manifest names a builtin (a synced copy of a builtin's
   own tree) is not a package here: skipped without a warning, its reason on the
   refusal list; any other reserved id still fails the folder and is logged. Only a
   usable manifest names a package — a plain app `package.json` names nothing. A
   manifest-less package is named by the source that lists it (`listPackages(naming)`,
   per entry, since a folder is shared across sources): the source's own root after
   the source slug, any other after its folder, a reserved name `<folder>.<source>`.

**A switched-off source's package folders are LISTED, never loaded.** Every
package folder of a source with `enabled: false` on this disk (`_packages/` too,
while `packages` is off) is read for its manifests only — name and version through
the scanner's own folder test and manifest read (`readPackageFolderManifests`), no
discovery and no definition — and joins `listAllActivatedPackages` as
`{ sourceDisabled: true, sourceSlug }` under the instance id the folder loads as
when the source is on (`packageFolderInstance`, the ONE derivation `toResolvedRecord`
uses), so per-agent settings keep matching it. The rows are cached per project and
folder, keyed on the folder's mtime, and dropped on every source-config change; a
manifest edit that leaves the folder's mtime is picked up by the next source change
or clear-cache. A switched-off device folder has no reader and lists nothing. The
host decides no visibility for these rows: its own list (`listProjectPackageRows`)
shows one, as `status: 'source-disabled'` with its manifest name and version as one
line capped at 128 characters, only when brain-core admits it for the request's own
session (`loadVisibleDisabledPackageIds`): the `package-source-roots` service's
`listDisabledSourceSlugs` admits the source (source-level read, a path grant never
admits) AND `readablePackageUris` passes the folder's `package.json` — the verdict
the same folder is shown by when its source is on; a drop-zone row is exempt from
that path question, as a loaded drop is. No service or a throwing one admits none;
the row's scope is never the gate. brain-core hands no root for a switched-off
source whose root resolves into another project, so nothing is listed there.

These lanes are the ONLY way a source's packages reach the runtime: the vector
index plays no part in package discovery, and a source's other markdown stays
searchable files only. The same package found in two sources of one scope is
loaded from one of them — brain-core's detector switches every other copy off
(`other-source`), so the loader never sees it twice.

### Scope isolation (load globally, advertise per scope)

A user/agent-scoped source's packages **load** for the project but are
**advertised only to the matching caller** — three orthogonal axes govern package
consumption: **uri-policy** (which paths a package may touch) · **feature** (which
roles may use a capability) · **scope** (which user/agent a loaded package is
advertised to). The scope axis is carried, never re-derived:

`selectFlaggedPackageRoots` → `ResolvedPackageRecord.ownerScope` →
`PackageRuntimeManager` records it in a parallel `#packageOwnerScope` map
(`getPackageOwnerScope(projectId, packageId)`; a package with no recorded scope —
builtins, default `_packages/` — is treated as project-scope, never hidden). The
source's PLANE rides beside it — brain-core's `PackageSourceRoot.plane` →
`ResolvedPackageRecord.ownerOrigin` → `getPackageOwnerOrigin` — and every owner-scope
check goes through ONE call, `canReachPackageOwner` (`installedRoots.ts`: the 4th
`canAccessScope` argument; snapshot ladder, the stream's `resolveScopeHiddenIds`, the
package listing and its writes), so a member's user-scope DEVICE folder's packages
serve that member alone, and an INSTALLED package (`<name>@<origin>`) its record row's
exact user or agent — no `files.readOthers` or `'*'` grant reaches it; it is never re-derived
from the slug or from `device`/`containerRoot` (a loopback device folder opens in
process).

**The loader code slot is an exact installation identity, separate from advertise.**
`toResolvedRecord` validates the authored npm manifest before stamping a canonical
source URI with project and owning scope coordinates. `packages://folder?project=p&scope=project`
and `source://folder?project=p&scope=project` remain independent even when their
`manifestId` matches. Platform-installed packages retain their authored npm ids.
`manifestId` is display/validation metadata; mutable trust, access overrides and
applied-grant provenance belong to the exact runtime id. Both the stream and
client snapshot read that instance key, while manifest `requires.accessFeature`
remains an independent gate.

Every scanner retains its source URI root and scope. The project-scoped installed
provider and the exact-instance trust/reload resolver use those same records;
a request never supplies a physical path or chooses authority from URI query fields.
The resolver rejects foreign projects and management routes recheck source scope
against the real session. Source-root packages retain an empty relative path.

The identity change is never performed by the running host. The project record kind
`neuralis/project` took format 2 with it (later offline steps raise it further — `server/store/dataFormats.ts` lists the chain) and is declared `upgrade: { mode: 'offline' }`: a boot over
older data stops in the kernel ledger admission (`upgrade_required`, naming
`pnpm neuralis:upgrade`) before any read, and the operator runs the offline upgrade on the
stopped app. Its host module (`neuralis/scripts/upgrades/package-identity-v2.mts`) inventories
every project through the same scanners the activation path uses (metadata only, no load, no
watcher; a mounted source's container root translated through the compose override's mount pair
on the device plane), hands the inventory to agent-core's script algorithm, and the records are
rewritten raw and durably — the dry run lists every re-key, drop, merge and blocker with file and
field; the apply refuses while anything blocks, takes one checkpoint first, and clears the
ledger's `upgrading` mark last. Older binaries refuse the raised kind by name. The
`source-catalogue-entries-v1` step (`written-source-catalogue-entries-v1.mts`, format 9) copies
every stored setting of such a catalogue root's old folder id onto each of its entry ids
(agents, conversations, workflows). Its roots are every root, `on` or `off`, the host's own
detection derives from each source folder on this machine (brain-core `detectLocalSourcePackageRoots`
over the record `AppSourceConfigStore.listPackageSourceRoots` returns), plus every stored root
decision — and only the entries the host loads: a root inside a package folder (the `_packages`
drop zone) is that folder's one package (`withoutCoveredDetectedRoots`). A device folder, or a
connector root with a stored decision, is named for the operator, not read.

A successful source-root listing can prove a child deleted. Missing mounts, I/O
errors and present-invalid manifests cannot: unhealthy packages unload, but those
states preserve mutable overrides. The host never creates a missing package folder
(a project's `_packages/` is created with the project). Confirmed deletion clears only the exact
instance's trust/access/grant markers, even without a loaded definition; a re-add
starts untrusted. Grant provenance records package-origin claims across sibling
providers, excluding manual-preexisting grants; an explicit role-feature removal
clears the corresponding claim, so a later manual re-add survives uninstall.
Legacy grants without provenance remain conservatively preserved.

Two surfaces enforce it, both reusing the ONE `canAccessScope` predicate
(`@neuralis/package-system`) — out-of-scope packages are **hidden** (absent),
never rendered `[OFF]` (no existence inference):

- **`snapshot.ts` `buildScopedSnapshot`** (defense-in-depth): `SnapshotScope`
  carries `userId/agentId/role/grantedFeatures/packageAccessFeature`; step 2
  applies `canAccessScope` (scope axis) **and** a whole-package base-access
  **feature** gate (manifest `requires.accessFeature` ∪ the project
  `packageAccessFeature` override, via the shared `hasFeature`). The four live
  callers (runtime/widgets/dock/commands routes) thread the caller identity +
  `access.project.packageAccessFeature`.
- **The stream + MCP** (authoritative): agent-core can't import the host runtime
  manager, so `bootstrap.ts` implements a **`ScopeHiddenResolver`** port (mirrors
  `sessionResolver`/`selfScopeCredentialWriter`) returning the set of package ids hidden
  for a caller by install REACH (a code package whose record rows miss the caller —
  `codeReachOf` → `hidden`), SCOPE and/or base-access FEATURE. `StreamOrchestrator` unions it
  with the S3 set for the REMOVAL surfaces (injection catalog, skill accessor,
  tool catalog, dispatch) but passes it as a SEPARATE `hiddenPackageIds` to the
  `<packages>` overview, which **OMITS** those packages entirely (never `[OFF]` —
  `[OFF]` is reserved for the caller's own S3 toggle; unioning them into the
  overview's `offPackageIds` leaked `[OFF]`+content). Every overview call site
  takes the split — the stream main build, the delegate children (which receive the
  parent's view as `parentHidden`), the background run's scope, the agent-setup
  inspector and `prompt-polish.ts`. The MCP
  `PackageContributionHost` applies the same resolver to every advertise list.
- **The agent-core `packages/overview` route** (the 4th advertise surface, easy to
  miss): the chat-config `PackageSelector`, the Package Constellation empty-state,
  and the agent `PackagesEditor` ALL read this ONE route, which builds from the
  caller-blind `state.runtime.getSnapshot()`. It applies S2 (`meetsRequires`) + S3,
  and now also resolves `state.streamDeps.packageHiddenResolver` to OMIT scope/
  base-access/read-hidden ids from `packages[]` AND the
  `diagnostics` sub-route's entries + `summary.errors` (the "N failed to load"
  count is itself an existence-inference surface). Diagnostics validates no agent,
  so it passes `agentId: undefined` — a safe under-show on a `core.observe` panel.

**The read floor (the third question, after rights and scope).** A loaded SOURCE
package — one whose origin is a source folder, never a builtin and never the
`_packages/` drop zone — is shown only as far as its source lets the caller READ its
files: the `uri-policy` verdict its source applies to every other read.
`packageReadFloor.ts` plans the request's uris with the kernel `planReadFloor`
(`@neuralis/package-system/access`), asks brain-core ONCE per request through the
existing `'package-source-roots'` service (`readablePackageUris`, the caller's
`priority`/`rolePriorities` included) and derives a `ReadHidden` with
`deriveReadHidden`; an unavailable verdict hides every candidate (fail closed). It is a
REQUIRED field of `PackageVisibilityScope` (`readHidden`, no `undefined` arm): the four
snapshot routes, the asset/dock/app-scope gate (`resolveVisibleDefinition`), the
feature catalog, the project package list and the notification materializer
(`loadPackageReadVerdict` — an unjudged package keeps its entries) all pass it. An
unreadable file is ABSENT; an unreadable `package.json` takes the manifest
contributions (tools, surfaces, inline commands, name, description, version, icon, meta — the package lists
under its folder name) while a readable file keeps the package; nothing readable hides
it whole. A package with no file at all — a stopped or offline source's "Not available"
stub — follows its `package.json` verdict, so a reader of the root sees it. A project-less snapshot (first paint) carries no project-owned package at all
(only builtins and installs — no `_packages/` drop, no source package), and
no client file descriptor carries the machine path `osUri`. A project with no
candidate asks nothing. The two ladders (this one and agent-core's resolver) stay
separate; they share the kernel derivation, never a merged implementation.

The **base-access feature override** (`ProjectRecord.packageAccessFeature`,
sibling of `packageTrust`) is **restrict-only** — it can only attach a required
feature to an already-loaded package (incl. a native builtin, for isolation),
never grant access, so it never weakens a floor or creates a trust tier. Its
write (`setProjectPackageAccessFeature`, below) checks that the package EXISTS and
sits in the caller's write reach (a host package whose install rows reach the
caller — `hostPackageReaches` —, or a project package whose owning scope `canAccessScope(…, 'write')` admits — otherwise the same
404 as an unknown id), and **validates** the featureId against the project feature
catalog (`collectAllFeatures(registry) ∪ existing overrides`; unknown → 400,
clear/null always allowed), so an override can only attach a GRANTABLE feature.
A declared/overridden access feature is grantable in the admin Roles UI because
`collectAllFeatures` includes manifest `requires.accessFeature`, AND the
`/api/admin/feature-catalog` GET is **project-aware**: it reads the `X-Project-Id`
header → `requireAdmin(projectId)` → unions each `ProjectRecord.packageAccessFeature`
override into its declaring package's group. Without that union an override-ATTACHED
feature (one the manifest never declared — the common isolate-a-native-package
case) lives in no manifest, so it would be ungrantable and the package whose only
gate is the override would be dropped by the empty-group filter.

**Hot-reload.** The ONE watcher is brain-core's sync watch of the source (the
shared `FsWatchHub`, chokidar — **not** Node `fs.watch({recursive})`, whose
`recursive` option is unsupported on Linux): its folder signal re-reads the
touched folder's scanners and runs ONE combined `syncProjectPackagesToRuntime`
over EVERY scanner of the project. The sync watch skips what the source's own
exclude set skips — `dist/**` and `*.wasm` included on `packages` — so a package
folder under a sync exclude is re-read at the next rescan, not on edit. A scanner keeps one listener per project, keyed by project id (a
re-activation replaces its own, never adds a second); the last listener out
evicts the scanner.
**A sync reloads a package only when its INPUT changed** — the scanner record's
definition after trust overrides — or when it sits in `error`. The loader's stored
definition is never the comparison: the loader mutates its own copy, so comparing
against it reloaded every package on every sync. An unchanged rescan reloads
nothing. Syncs and the trust
route's `reloadProjectPackage` run ONE AT A TIME per project (a per-project promise
chain) — two interleaved ones refused a load as "already loaded". The record-less
`reloadPackage` (admin `package.reload`) drops the package's input key, so the next
sync reloads it once from disk.
`syncProjectPackagesToRuntime` returns a `PackageSyncResult` (`{ errors: [{ packageId,
error }] }`): a package whose load/reload throws (e.g. a discovery-time validation
failure) is reported by id+reason instead of vanishing
silently, and the `POST /api/packages/rescan` route forwards these as `packageErrors`
in its response (the loader also records `status:'error'` for the same id, so
`getStatus(packageId)` stays queryable). The scanner registry is keyed by the
**resolved package dir**
(`getScannerForDir`), so a project can hold multiple scanners (default + each
flagged source) without one overwriting another (`getProjectPackageScanner` is
the `<root>/_packages` shorthand).

## Project-package governance — two doors, ONE floor

`rescanProjectPackages.ts` is the **single source of truth** for project-package
governance — rescan, clear-cache, the package list, trust and the access
feature — so the deny-by-default floor is enforced IDENTICALLY no matter who calls:

- **`rescanProjectPackages(userId, projectId)`** — eager: activate the project,
  re-derive its flagged sources, re-scan EVERY scanner of the project (`_packages/` and each package
  folder) from disk and re-sync the combined result (`resyncProjectPackages` in
  `projectPackages.ts`, the watcher's own collector) — a rescan of one scanner
  alone would unload every package another scanner owns; returns `{ scanned,
  packageErrors? }`, `scanned` summed over all scanners (a bad `x-neuralis` is
  reported, never silently dropped).
- **`clearProjectPackageCaches(userId, projectId)`** — the lazy counterpart:
  drop the project activation flag + each scanner's record cache (next access
  re-reads disk) and invalidate the runtime snapshot (next read recomputes). No
  eager reload.
- **`listProjectPackageRows(userId, projectId)`** — every package the project
  runs that the caller's scope may READ (`_packages/`, each source package folder,
  the native packages), from what is loaded now (`listAllActivatedPackages` + the
  registry's host-stamped definitions + the loader's status; no disk read): trust
  from the runtime, never the manifest; another member's or agent's package is
  absent for a caller without `files.readOthers`; no host path.
- **`setProjectPackageTrust` / `approveProjectPackageCalls` /
  `setProjectPackageAccessFeature(userId, projectId, packageId, …, via)`** — resolve
  the package from the host-stamped records (`resolveProjectPackageInstance`, never a
  caller path) and refuse it like an absent one (`PackageOpRefusal` 404
  `package_not_found`) outside the caller's WRITE reach; a native package's trust never
  moves; the write lands in the platform zone (`ProjectRecord.packageTrust` /
  `packageCallApprovals` / `packageAccessFeature`), the audit row (`package.trust.change`
  / `package.calls.approve` / `package.access_feature.change`) carries `via` person · agent · cli, and a trust
  change reloads the package. Both app-call writes (`setProjectPackageTrustWithCalls`,
  `approveProjectPackageCalls`, in `packageCallApprovals.ts`) carry the `calls` the row
  showed and approve only when that is still the list (`sameAppCalls`) — else `409
  calls_changed` and nothing approved; a trust write still sets the trust. A runner
  row's approval is its LEVEL's, keyed by the row id (`hostedRowId`, the key of its
  config): its bare name names the project row, a user or agent row is named by its id
  and reached only by its owner (another member's row answers 404 like an absent one);
  `trust: null` withdraws that level's approval, `trusted` is refused
  `native_trust_locked`, and `dropPackageRow` removes the approval with the row. No route
  builds a package: a project package's tools, routes and lifecycle code are never run —
  those need an installed package.

All of them **re-derive `canManagePackages` FRESH from the project store on every call**
(`resolveProjectAccess` → `canManagePackages`, never a ticket's cached
`grantedFeatures`), and throw `PackageManageForbiddenError` (stable `.code`) on
denial. `projectId` resolution is each entrypoint's own concern. Two doors
reach these:

1. **The host Next routes** (cookie session): `POST /api/packages/rescan` resolves
   `projectId` (request body `|| listProjectsForUser()[0]`) then delegates; `GET
   /api/projects/:id/packages` and `/api/projects/:id/packages/:package/{trust,calls,access-feature}`
   (Admin → Packages, project scope) delegate with the path's project. A refusal maps
   through `packageOpResponse.ts` (403 floor, the refusal's own 400/404, a fixed 500).
2. **Admin's native maintenance port.** The scanner and runtime manager are host-owned;
   `bootstrap.ts` supplies `HostPorts.packageMaintenance` (`rescanProject`,
   `clearRuntimeCaches`, `listProjectPackages`, `setPackageTrust`, `approvePackageCalls`,
   `setPackageAccessFeature`). Admin's `rescan`, `cache/clear` and `project-packages/*`
   routes pass the verified session's user/project ids directly to those ports, require
   `project.packages` (stricter than the host floor), and audit `packages.rescan` /
   `packages.cache_clear` (the other writes are audited by the host body). The shared host operation rechecks current
   permission on every call; admin maps its structured forbidden code to403. A missing port
   answers503. Dashboard buttons, `manage-cache-and-rescan` and the `neuralis package
   project|trust|access` verbs reach these admin routes.

## Runtime package install (`install/`)

A native package can be installed, updated or removed while the host runs and is active
from its next start — the Admin Packages tab, the `neuralis package` verbs and an agent's own
calls all reach ONE transaction, the host port `hostPorts.platformPackages`
(`install/platformPackages.ts`), on the desktop app's native host and on a Docker host alike.
The record is `<appRoot>/config/packages.lock.json` (the kernel's install record: one row per
package — source, pin, `contentHash`, its store folder `dir`, state, who approved it); the
bytes of every installed package, code or declarative, are its OWN store folder
`<home>/packages/cache/<dir>` (`npm/@acme/x/1.2.0`, `local/@acme/y/0.1.0`; a code package's
dependencies nested in its own `node_modules`, npm's lock beside them). Both live in the data
folder and survive an image rebuild; discovery reads the `installed` and `linked` platform
code rows — any `for` audience; `codeReachOf` narrows one to its projects on every route,
hide-list, fan-out and event — and imports each from its folder (`host/builtinSlots.ts`). Every start links each folder's host
peers (`install/peerLinks.ts`), then re-hashes each loadable recorded package — `linked` as well
as `installed`, resolvable or not — before any is imported (`install/runtimeIntegrity.ts`, no
cache): a package whose files changed or are gone, or whose peer link could not be pointed at
the host's copy, is refused alone, and the list names it `refused` with that reason; the hash
leaves out only a peer link that resolves to the host's copy (name AND target, never the name
alone) and the folder it alone fills; the boot goes on without the refused ones.

- **Ask, then a person holding the approve feature approves.** `request` (open to anyone holding
  `platform.packages`) takes a source — a registry name, `github:owner/repo[#ref]`, an https git
  or archive address, an absolute folder the host reads (a platform-level ask on every lane: a
  folder on the server can hold any project's files), a source address (`<source>://<folder>`,
  read by the route's reader with the ASKING session — admin's `readPackageUri.ts` — and staged as
  a tree like an archive), an upload; the kernel's `parseInstallSource` reads the string form — and
  stages it through ONE fetcher (`install/fetchSource.ts`) WITHOUT
  running any of its code: `npm pack --ignore-scripts` for a registry name; git — the program looked up at each
  git fetch (Windows: Git for Windows' `cmd\git.exe` where `ProgramFiles` or `LOCALAPPDATA\Programs`
  names it, then the host's PATH; elsewhere the PATH), none found ⇒ `503 git_unavailable` — through the
  kernel's child environment (no inherited credential helper, no redirect, the resolved address
  pinned, a ref resolved to its commit, submodules skipped); an archive through the SSRF-safe
  fetch, its tar or zip (`install/zipReader.ts`) read in-process — inflated on zlib's thread pool, the
  event loop given a turn after every entry — with every entry refused that leaves the tree; a link (a tar, zip or git link, written as no link — git keeps `core.symlinks=false`) is resolved inside the staged tree, never on the host's filesystem (`install/stagedTree.ts`): one inside the tree is copied in as the file or folder it names, one leaving it, broken or in a loop is left out, and the request and the installed row name both lists (`links`); a folder copied by the kernel's pack rule — one with a `package.json` then packed by npm (its `files`, `.gitignore` and `.npmignore` apply), one without (a plugin or skill folder) copied under its own `.gitignore`/`.npmignore` files and staged as a tree like a git one (`install/linkedPackages.ts`). A git or
  archive tree is bounded by `packageFetchMaxMb` / `packageFetchMaxFiles` (a folder by the file
  count); a CODE tree is refused unbuilt (a `main` or `exports` target missing) and packed with `npm pack
  --ignore-scripts`. The tarball is judged (`install/judgePackage.ts`: the allow-list, the
  provenance read, no host name, no own copy of a shared peer, every needed peer present, no
  conflict with a loaded builtin, its dependencies resolved without installing). The summary:
  version, sha512, where it came from and what pins it (a commit, an archive's sha256), its build
  source (registry: one `npm view <name>@<version> dist --json` — `attested` or `none`, shown,
  never a refusal), routes, tools, features and their default role grants, config keys,
  credentials, peers, every package npm installs with it and the ones carrying an install script,
  and who asked (`via` person · agent · cli, the asking agent and its project). Pending requests
  are bounded and expire. **An upload** (`install/uploadStore.ts`) is chunked: `openUpload` after
  every ask-time check (the scope, its right, the pending ceiling, the scope's size ceiling) binds
  it to the user, project, agent and scope key; `putUploadChunk` takes the pieces in order into
  `<appRoot>/package-uploads/<id>/` (a gap, a repeat, a wrong size refused by name; another
  caller's or an expired id is unknown); the ask `{ upload: { id } }` re-runs every check and takes
  the assembled bytes into the same staging — a zip (by its magic) unpacked as an archive source's, else
  the tarball. Bounds: `packageUploadMaxMb`, `packageUploadChunkMb`,
  `packageUploadOpenMax` (per person), `packageUploadOpenHostMax`, `packageUploadExpiryMinutes`;
  an open upload for one's own or an agent's scope counts toward the pending ceiling. An upload
  packed on the asker's machine names `from` (its label, pairing and folder): display text the host
  validates and stamps with `requestedBy`, never opens; only the asker reads the folder back. Its
  `links` (npm packs no link) is the asker's account, checked by the kernel's one link rule and shown
  only where the bytes carry no link. A removal's summary names what it leaves in place (`stays`: the
  package's data folders by owner — `platform` and project ids —, its config keys, its credential
  ids; names only, never a value or a path; a declarative package leaves nothing); the removal
  deletes none of it. Only `approve` changes the record; for a platform code package it and `restart`
  (which stops the host through its drain so its supervisor — `neuralis up`, Docker's restart
  policy — starts it again) need `platform.packages.approve` as well, re-derived fresh. An
  agent's run (a stream's session ticket — the route reads the auth channel, never the session's
  agent id) asks and lists, but never approves a platform package or a code package with
  install scripts (`needsPerson`), and never restarts: `403 human_only`, whatever its role grants, at the route and in the host, AFTER its right; a
  person's own CLI login approves (`via: cli`), though its consent binds an agent. An approval
  resolves its request FIRST in the caller's view: an id outside it is a 404 to every caller.
  An ask's route answer names where a person approves it (`next`).
- **One state table.** Every `update` and `remove` follows the kernel's `INSTALL_STATE_TABLE`: an
  image row's update records `image-stale` and its removal `image-removed` (the image still
  brings it until `neuralis rebuild`), an `image-pending` row has no bytes to touch, and every
  other removal writes the record FIRST and then sweeps the row's store folder (one that will
  not go is a notice, never an error) — an `image-removed` row's folder too, since an image
  row's runtime bytes never load. A code package from a server folder or a source
  address is `linked` (`LINKED_SOURCE_KINDS`): a packed copy, never a symlink, and the boot never
  packs it — an edit reaches the host only through an approved `package update`; the list reads a
  server folder's `package.json` once per linked row and says when it differs. `neuralis rebuild`
  leaves a linked row out of the image and names it.
- **The operator's allow-list.** `<appRoot>/config/package-allow-list.json` — a JSON list of scopes
  (`@acme`) and exact names, written on the machine by its operator (no setting, route or screen
  writes it) — narrows what may be asked for at all: missing or empty admits every name, a name
  it leaves out is refused (`403 not_allowed`) before any network step, at the ask and again at
  the approval; a file that is no such list refuses every install (`allow_list_unreadable`).
- **The approved bytes, and nothing else.** The request's packed tarball is matched to the
  approved sha512 before anything is unpacked (`integrity_mismatch`, also when it holds another
  name or version); a registry request whose registry setting moved since the ask is refused
  `registry_changed` before npm runs. The tarball is unpacked into the request's own folder; npm
  NEVER runs inside it: its dependencies are resolved at the ask and installed at the approval in
  a folder the host writes (`dependencyManifestOf`: the package's `dependencies` and
  `optionalDependencies` minus the bundled ones — nothing else), so no file the package ships
  steers npm (its project `.npmrc`, whose `git=` would run a program `--ignore-scripts` does not
  cover, a shipped lock or shrinkwrap), the approver's list IS the installed set, and the result
  moves into the package's `node_modules`, npm's `.bin` links with it (`npm install --omit=dev --ignore-scripts`; skipped
  when it has none). A dependency spec naming a folder or a `git+file:` repository on this machine
  is refused at the ask (`local_dependency`), and so is a manifest the runtime's own manifest check would
  refuse (`refused_by_validator` — a credential with no id, a config key with no label); a shipped `node_modules` entry it does not bundle beside the same
  dependency at the approval (`dependency_clash`); a shared platform package copied into that
  lock (`brings_own_peer`) and the runtime's own admission check are refusals, and every refusal
  leaves the record and every installed folder as they were. The tree is hashed, placed as its
  store folder (a folder of the same name with other bytes gets a `+<hash8>` suffix, never an
  overwrite), and the record written; a record that cannot be written takes the placed folder
  back. The folder an update replaced is swept AFTER the record. No other row is re-hashed: no
  approval touches another package's folder.
- **A builtin, by slot.** At the next start discovery reads the record's rows beside the host's
  own (`host/builtinSlots.ts`), and `assignBuiltinProvenance` stamps every one of them
  `source.kind: 'neuralis'` + `native` — overwriting the manifest — which is the pair
  agent-core's loader requires before it imports a package's routes, tools and lifecycle
  (`isHostOwnedBuiltin`). An author declares neither. An update replaces the installed copy:
  the package being updated is never counted as its own shared peer.
- **The host's own package.** The host's `package.json` carries a `neuralis` block, so
  discovery adds its own root as a third arm under id `neuralis` (`HOST_PACKAGE_ID`, kept
  under a `NEURALIS_BUILTINS` override) and loads it `markdown-only`: its operator skill and
  nothing of `bin/`, `scripts/`, `public/` or the server is imported — after boot the host
  reads each such id's load mode back (`enforceBuiltinLoadModes`) and unloads one a provider
  loaded any other way, so a version skew fails closed. It lists as an image
  row (`origin: 'core'`), installing the name answers `409 shipped_with_host`, and the
  skill's `requiredFeatures: [platform.config]` hides it from everyone without that feature.
- **One module instance.** Peers (`@neuralis/*`, React) are never installed: `install/peerLinks.ts`
  links each to the host's own copy at every start, BEFORE the byte check — which then requires
  every peer link to resolve to that copy (a link re-pointed elsewhere refuses every runtime
  package, and so does a relink that fails).
- **npm** (`install/npm.ts`) is the one that ships with the running Node, run with an authored
  environment, a throwaway HOME/cache/config, `--install-strategy=nested` (each package's
  dependencies inside its own folder, so its `contentHash` covers them) and `--ignore-scripts` (a dependency that needs an
  install script does not build here — the approval screen names them, and the next image build
  runs them); a recorded private scope fetches nothing: a registry name becomes a byte-less ask
  that a person's approval records `image-pending` (the next `neuralis rebuild` installs it with
  the build's own credentials; the npm project never lists it), every other kind is refused. The
  running host never reads a build token or a machine `.npmrc`. A failed npm step answers a fixed
  `502 npm_failed` text; npm's own output (it names host paths) goes to the host log only.
- **One list.** `list` answers every package the host knows: its own installation's rows
  (`slot: 'image'`, read once from boot memory — `origin` `core` for a line the release pins,
  `operator` for one the operator added; `status` loaded, turned off or refused at this start;
  `optional` when the operator may turn it off) beside the record's (`slot: 'runtime'`, `loaded`
  or `restart`), each with its `source`, `pin` and a `notice` (an image row waiting for the
  rebuild, a folder that changed); a recorded row the image does not carry yet lists as
  `rebuild`. The host wiring (`hostPlatformPackages.ts`) takes this start's refusals and the
  runtime's loaded set from the boot.
- Every act is audited (`package.request`, `package.install` / `package.update` /
  `package.uninstall`, `package.rename` for an update that followed a catalogue rename,
  `package.request_dismissed`, `package.restart`), the same vocabulary the
  project `_packages/` lane writes; the request, the approval and the restart rows carry `via`
  (person · agent · cli) and, for an agent, its `agentId`; a request and an uninstall row name the
  package's `kind` (`code` · `declarative`).
- **Installed declarative packages** (`install/declarativePackages.ts`). The HOST decides the
  kind from the fetched tree, never the requester: `package.json#neuralis` with in-process code
  (an `app` declaration, routes, tool handlers, channels, events or lifecycle — the
  metadata-only resolver, nothing imported) is a code package: platform-wide with no scope (a
  restart loads it), or `project` / `user` / `agent` (Linux hosts; else `422 code_needs_platform`),
  where it is live at once in that level's package runner (agent-core `packages/runner/`) and its
  approval is the level's right below; its `--for` narrows it as a declarative row's does (a platform code package refuses one: `audience_declarative_only`). Everything else
  (a plugin, a skills folder, a code-free Neuralis package) is declarative and asks for a scope
  — `project` (default), `user`, `agent` or `platform` — whose ids come from the ASKING session
  (`422 scope_unbound` without one). The tree is read through the kernel's ONE plugin-manifest
  reader (`readForeignRoot`, every `plugin.json` / `.claude-plugin` / `.codex-plugin` /
  `.cursor-plugin` / `.antigravity-plugin` / `gemini-extension.json` form, `.mcp.json` too), so an
  MCP-only plugin is a package. The summary counts what loads and what is inert (code files, hook
  commands, `!` shell commands, and the parts no manifest key names — `bin/`, `workflows/`,
  `output-styles/`, `themes/`, `monitors/`, `.lsp.json`, an MCP bundle: kept, never run), names the
  component paths it refused (`refused`, `skills ../../x (outside the plugin)`) and its content hash,
  carries the reader's warnings in its `notes`, the MCP servers it offers (`offers` — off until
  an agent's owner adds one: a remote one by its url, a command one to run on that user's own
  device, shown with its command line), the servers it names that are not offered and why
  (`notOffered` — `plugin-files` for a program that starts from the plugin's own files; `text` only when
  the code alone does not say why), the values it asks for and what it uses that this host does not
  support. A pending code request names its surfaces (`surfaceNames`, `"<kind> <id>"`) from its own
  `package.tgz` when it is shown, read once per request and dropped with it; the stored request keeps
  only the count. The ONE rights
  function (`hostPlatformPackages.ts` `createInstallAuthorizer`, re-derived on every call)
  answers per scope: a user or agent scope needs `user.packages` and is the caller's own (an
  agent the caller's live session may use — nobody reaches another user's scope, `'*'`
  included), a project scope `project.packages` in that project, a platform scope
  `platform.packages` to ask and `platform.packages.approve` as well to approve. A person or an
  agent asks and approves in a project, user or agent scope alike; a platform scope, like a code
  package, is a person's approval (`human_only`). Each caller sees only the requests and rows of
  its view (`install/pendingScope.ts` — what it asked or may approve; an id outside it answers `404
  request_not_found`, and a list hashes only the stored trees of the rows it shows); a
  `platform.packages` holder is also told how many waiting requests sit outside its view
  (`hiddenRequests`, a count) and may dismiss any of them by id — never approve one. The scoped
  lane (`list(caller, 'own')`, admin `project-packages/installed`) lists only the caller's own
  reach — its own user and agent scopes' rows and the session project's — for every caller, a
  `'*'` owner included; the inventory is the platform lane's. Its requests stay the caller's
  visible set: a project admin sees the requests of every project where they hold
  `project.packages`, whatever the session's project, and an approval lands in the request's own
  scope; a person's asks for their own and their agents'
  scopes wait at most `packagePendingPerUserMax` together (every project counted, `429
  scope_pending_full`), a user's or an agent's scope holds at most `packageInstalledPerScopeMax`
  rows and `packageInstalledPerScopeMaxMb` (`409 scope_full`) inside the host's own bound on waiting asks
  (`packagePendingMax`, `429 too_many_requests`). The record row keeps how the approval arrived
  (`installedBy`: person · cli · agent and its id) and, when the ask named one, who inside the
  scope it is for (`for`: a platform row's projects, a project row's members and agents, a user
  row's agents — an agent row names nobody; members and agents are ONE list: a named person reaches
  it in their own session and through any agent, a named agent whoever runs it). The names are resolved at ask time against the
  asker's view (a project the host knows, an active member of the project by id or email, an agent
  the asker may use); one that resolves to nothing refuses the whole ask, `422 audience_unknown`,
  in the same words whether it is unknown or out of view. `for` only narrows: the platform list at
  root selection, the member and agent lists in `canReachPackageOwner` — the one visibility check
  (`installRowReaches`, the kernel's predicate) — and the shell read root; it limits who SEES the
  package, it is not a secrecy promise. An update without it keeps the row's list, `[]` clears it. The
  approval copies the staged tree to `<home>/packages/cache/<origin>/<name>/<version>`
  (the row's `dir`, `pluginCacheDir`, the kernel's one formula; `+<hash8>` only when that folder
  holds other bytes), writes a `kind: 'declarative'` row with its `origin`, `dir` and `contentHash`,
  collects a folder no row names, and reloads the installed roots of every activated or activating
  project the row before or after reaches (`installRowReaches`) — no restart (`activation: 'live'`): the roots diff (an added root scanned, a dropped one
  released; an update's tree is a new store folder) and one sync, never a re-read of the other roots
  (`Installed packages reloaded` logs `wait_ms`, `roots_ms` — split into `installed_ms` and
  `sources_ms` —, `rescan_ms`, `sync_ms`, `total_ms`). The approval (an install, an update, a removal)
  answers once every one of those projects has loaded it, all at once, so its offers are already
  listed; a project that failed is named in the answer's `notice` (Rescan or a restart loads it), and
  the stored approval stands. A tree's hash verdict is held per process once its bytes were hashed
  (the approval counts): a later derivation only checks the folder exists, so a hand edit of a stored
  tree shows at the next Rescan or start, whose fresh hash refuses it. The name is read from the tree (`installIdentity.ts`:
  the winning manifest of the kernel reader's table, then `package.json`, else a root `SKILL.md`'s `name`, the
  folder name the upload's open carries (a browser's picked folder), the source's last segment;
  none at all is refused with what to add),
  and one name lives once per scope level: another source for it is refused by name
  (`name_taken`, both origins named), and so is a platform/project pair that would load as one
  package in a project, or a data folder another row or no removal left (a removal writes
  `.neuralis-removed.json` into each data folder it keeps; a reinstall of the name takes that folder
  over and its summary names it). An installed root is named by its row, never by its version folder. `installedRoots.ts` turns the rows whose scope
  reaches a project into detected roots of the ONE scanner (`<name>@<origin>`,
  `markdown-only`, untrusted), each ONE package whatever catalogue file its tree holds (an entry
  row's boundary is its `marketplace.entry`); a tree whose bytes do not hash to the row is refused by name.
- **Plugin catalogues** (`install/marketplaces.ts`). A scope's list of `marketplace.json`
  catalogues — `<appRoot>/config/marketplaces.json` (rows: name, source, scope, pin, plugin
  counts), each catalogue file stored ONCE by its sha256 under `<home>/packages/marketplaces/`
  (dropped with its last row) — behind the lane routes `…/marketplaces[/<name>[/update]]` (admin
  `platform-packages` and `project-packages/installed`; GET list or show, POST add or update,
  DELETE remove). A scope's list follows the install rights (user `user.packages`, project
  `project.packages`, platform `platform.packages`; a catalogue from a server folder needs
  `platform.packages` at any scope, to add or update it; an agent has no list of its own; a list
  or show names who added a row only to that person, and a server folder's path only to a
  `platform.packages` holder), and a name is looked up
  narrowest first — the user's, the project's, the platform's. `<plugin>@<catalogue>`
  (`marketplaceRef` of the kernel's `parseInstallSource`) installs the entry's source as a
  declarative package whose origin is the catalogue's name (`marketplace` on the row) — a code
  entry is refused (`422 catalogue_code`), and an update asks through the catalogue again. A name the
  catalogue no longer lists follows its `renames` map: an installed row's update is staged from the entry the
  chain leads to, under its new name (`summary.renamed` and the approval's `renamed` carry the old and
  new name and the scope). The renamed entry may live in another folder of the same repository or
  catalogue — the notice names where it now is —; one that moved to another repository is
  `409 catalogue_moved` ("remove <old> and install <new>"), and an update that is no rename still may
  not change its source (`409 catalogue_moved`). A fresh install by the old
  name answers `404 renamed` with the new one, a name renamed to `null` `404 removed` (naming the remove command only when
  that name is installed at the asked level), a chain that
  cycles or ends at an unlisted name `409 renames_broken`.
  The approved update moves the row, after the approve right is settled: the records outside the
  host move first, through the caller's `rename` step over the exact per-project ids (`moves`; no
  step, or a step that missed a record, is `409 rename_incomplete` and nothing changes — the
  request waits), then the project settings keyed by its running id (trust, access feature,
  applied grants, config) are copied onto the new id before the record names it — a value the new
  id already holds is kept — and the old keys dropped after the reload (`renamePackageKeys`), the
  step's drop last (its misses named in the notice); its data folder in each project is renamed
  to the new instance's (a project whose new folder already exists keeps the old one, named in the
  answer's notice; one a kept folder would collide with is refused at intake, `409
  data_folder_taken`); the old row leaves the record and the update carries its audience over.
  Removing a catalogue removes its row only: the packages installed from it stay. Nothing is
  re-read by itself (`update` does it); the parsed files are held in a 16-entry LRU.

## Key Files

| File | Purpose |
|---|---|
| `PackageRuntimeManager.ts` | Owns package load/start/unload and project package activation; the per-project sync chain + input keys; applies a PROJECT-scope package's `defaultRoleGrants` once (a user/agent-scoped source's package grants nothing — it is advertised to its owner alone); a native or `platform.*` id in them is refused and audited `package.grant_refused`, the package still loads |
| `reconcileBuiltinGrantChanges.ts` | The grant usecase: the pure `applyGrantsPatch` (both floors chosen by the caller — role: `canReceivePackageGrant` for a project package, `canReceiveBuiltinGrant` for a builtin; id: `nonBuiltinGrantRefusal(getNativeFeatures())` for a project package, which may never grant a native or `platform.*` id, none for a builtin) / `revokeGrantsPatch`, and the boot step that reads the install transaction's record (`app/config/builtin-removals.json`): a removed builtin's grants revoked, an ADDED builtin's defaults applied to every existing project once (kept until a boot that carries the package) |
| `ProjectPackageScanner.ts` | Scans a package directory — the `_packages/` drop, a source's package folder, or a detected root (root-only, no watcher) |
| `runtime.ts` | Runtime accessors (current loader, snapshot triggers) |
| `projectPackages.ts` | Project-level package activation list |
| `rescanProjectPackages.ts` | Shared host-side project-package governance — rescan, clear-cache, the package list, trust, the access feature (FRESH `canManagePackages` floor); the Next routes and admin maintenance ports both delegate here. A loaded row carries `pendingCalls` — on a trusted row the declared entries no approval covers; below trusted the well-formed list the load stripped (the loader keeps it as `declaredAppCalls` on the package status), i.e. what trusting approves |
| `packageCallApprovals.ts` | The app-call approvals on the governance floor: `setProjectPackageTrustWithCalls` (trust PUT — setting `trusted` approves the `calls` the row showed into `ProjectRecord.packageCallApprovals` when they equal the reloaded list; `untrusted`/`default` keep the stored list, which grants nothing below trusted) and `approveProjectPackageCalls` (`PUT /api/projects/:id/packages/:package/calls` — the shown `calls` must equal the row's `pendingCalls`; refused `package_not_trusted` below trusted and `native_trust_locked` on a native package; a runner row approves its own level only, under its row id — `hostedApprovalKey`, which the frame bridge reads too — and the list carries one row per agent-approved level with that level's `pendingCalls`). A list that changed since it was shown answers `409 calls_changed` and approves nothing; audit `package.calls.approve` when non-empty |
| `usecases/packageAppCall.ts` | The ONE gate of a package calling another package's route — a `trusted` package's frame (`appCall.ts`) or a runner-hosted `confined` package (`HostPorts.packageAppCall`): method, caller class, a declared `app.calls[]` entry, the project's approval (frame only) |
| `usecases/packageConfig.ts` | A scoped package's config per level: a code package's declared `configSettings[]` keys, a plugin's non-secret asks (`rowAsks`), valued in the project record (`packages.<row id>.config`), never the package's data zone; a project row needs `canManagePackages`, a user or agent row is its owner's; a plugin's value passes the value floor, a plugin installed for every project answers `409 config_unavailable`; a code row's write restarts the level's runner, a plugin's answers that adopted servers keep their value (`notice`); `readPackageRowConfig` — the values, defaults and secret NAMES of the row reaching a caller, `null` for anyone else's (admin `project-packages/config`, `neuralis package config`, agent-core's `packageRowConfig` port). A plugin's removal drops its row's config |
| `appCall.ts` | The app-bridge usecase behind `POST /api/package-app/call {handle, rpc}`: the scope record (a `document` purpose), the cookie session's user = the record's, the agent still reachable, the full surface visibility + trust/fingerprint/generation compare (a mismatch revokes), the per-user-per-surface budget `packageAppCallsPerMin`, then ONE method, `neuralis/route` — a trusted calling package and an approved `app.calls[]` entry (`decideAppCall`) — dispatched through `routePackage` with the VIEWER's session, never `interactive`. Every refusal is a named JSON-RPC error with no feature id or path; each method step writes the audit `package.app_call` (package, surface, call, status — never the body or the handle); the reply is bounded by the tool-result `_meta` cap |
| `packageOpResponse.ts` | The cookie routes' answer for a refused or failed project-package operation |
| `snapshot.ts` | Builds host-filtered runtime snapshots (composes the shared visibility ladder) |
| `packageVisibility.ts` | The ONE shared package/surface visibility predicate — host/project/owner-scope/base-feature/surface-feature/trust ladder EXTRACTED from the snapshot; `resolveVisiblePackageSurface` runs the full ladder for one exact widget/card surface (asset mint/GET), `resolveVisiblePackageDockImage` the same ladder plus the ONE dock rule `isDockEntryGranted` (the entry's own features, then an `open-widget` target's — a target no visible package declares leaves the entry visible, exactly as the snapshot, which calls the same function) for one dock entry's declared picture; also computes the surface fingerprint + per-load package generation revoke signals. Its untrusted-absolute mirror calls the KERNEL `isAbsoluteAssetUrl`, the same predicate `snapshot.ts` and `validateContribution.ts` use — never a re-written regex, or the mint-side drop would drift away from the snapshot-side drop |
| `PackageAssetScopeAuthority.ts` | Bounded opaque asset-scope handles (192-bit, globalThis singleton): mint/heartbeat/own-close/revoke, 5-min idle expiry, per-user cap 128, periodic sweep, restart invalidation. Each record carries a `purpose` — `document` (a widget/card entry) or `icon` (a dock picture, `surfaceKind: 'dock'`); both share the one cap, but an icon mint may displace only an icon (a cap full of documents answers ONE typed `{ refused: 'icon_capacity' }`, revoking nothing) and a document mint displaces the user's least-recent icon before its least-recent document. Mint walks the whole live map once (O(total live scopes), the same walk as `sweep()`), then sorts at most that user's ≤128 records, only at the cap. The handle is NOT an authorizing capability — every GET re-runs the full visibility gate. **One record, two keys**: beside the handle index the record carries a second, independently drawn `pubToken` with its own index (`getByPubToken`), and EVERY removal path (lazy expiry on either lane, close, revoke, sweep, per-user-cap eviction) goes through the single private `#forget` so both keys drop together — a half-delete would be a PERMANENT one, since the sweep and the module interval iterate the handle map only |
| `packageAppAssetGet.ts` | The identity-free virtual asset GET handler (`/api/package-app/_scope/{handle}/{surface\|shared}/*`; for an `icon` scope only its one declared picture, byte-sniffed under the 256 KiB raster floor — §below; `resolveCurrentScopeDeclaration` is the ONE purpose branch the heartbeat shares) — fresh session + full visibility recheck + trust/generation/fingerprint compare, real-path root containment (a lexical prefix pre-filter, then root and request both resolved through symbolic links — a SYMBOLIC link under the surface root that points out of it answers 403, not bytes; a HARDLINK does not, and cannot be made to, because no path check can resolve one — see the accepted-residual list in the kernel primitive `@neuralis/package-system/paths` (`containment.ts`), including the `st_nlink`/same-device anti-fix), the `PACKAGE_APP_ASSET_MAX_BYTES` cap applied to the stat of the descriptor the read then uses, `private, no-store` + `no-referrer` + nosniff + the strict CSP floor (the CSP trust-INDEPENDENTLY, matching the next.config rule that reaches the wire), uniform non-leaking errors. It is also where a BUNDLE-mode entry gets its `<base>` injected — gated on the record's declared mode, the `surface` namespace and resolved-absolute-path equality with the entry, with `Content-Length` recomputed from the grown body (the stat size would truncate it) |
| `packageAppPubGet.ts` | The SESSION-FREE subresource GET handler (`/api/package-app/_pub/{pubToken}/{surface\|shared}/*`). An `icon`-purpose record is refused first, by purpose. A SEPARATE file because it is a separate security model: it reads no cookie, calls no session/agent/visibility resolver, and its entire error vocabulary is ONE uniform 404 (no 401/403/410 to add). It refuses HTML documents (`.html`/`.htm`), so it can never serve an alternative surface ENTRY that skips the entry lane's visibility gate; `.svg` — a document too, and a scriptable one — IS served, disarmed by the lane's `sandbox` CSP header rule rather than by the extension list, applies the same real-path root containment (lexical pre-filter, then root and request resolved through symlinks — this lane serves with no caller at all, so it is the one that must never follow a link out of the root), re-checks the package generation caller-free (registry identity stamp + fail-closed loader status) and enforces a per-scope distinct-path budget check-then-insert BEFORE the read — with the failed-read path REFUNDING exactly what that request charged (never an entry an earlier request paid for), because charging ahead of the read otherwise burns a slot and its bytes for the scope's whole life on a request that answered 404. It is reachable ONLY by a bundle-mode surface — the `pubToken` is handed out in exactly one place, the `<base href>` injected into that surface's entry — so a self-contained surface can never touch it. A served file refreshes the scope's idle window only within `PACKAGE_APP_PUB_TOUCH_MAX_AGE_MS` of creation, so a leaked token can ride a live scope but cannot keep one alive by itself — once the owning client stops heartbeating the scope dies within the idle TTL regardless of token traffic (a bound on how long a leak stays useful, NOT a claim that anything revokes in 60 s). The cap-stat and the read happen on ONE open descriptor, so the FINAL-component path race is closed rather than tolerated: a file deleted, replaced or symlinked-over after the check cannot change what is read, and the declared `Content-Length` (the stat size, parity with the entry lane) cannot disagree with the body. That is the final component only, and on POSIX only — the intermediate-directory TOCTOU and the Windows `O_NOFOLLOW` degradation stay ACCEPTED residuals, enumerated once in the kernel primitive `@neuralis/package-system/paths` (`containment.ts`) and never restated as closed. The read is still wrapped so an I/O failure answers the SAME 404 instead of escaping the vocabulary as a framework 500, and the descriptor is closed in a `finally` that also spans the budget refusal — an early return there would leak one fd per refused request on the one lane with no caller to rate-limit. Headers on a 200: `no-store` + `no-referrer` + nosniff + `ACAO: *` + `CORP: cross-origin`, and NEVER `Access-Control-Allow-Credentials`. The 404 carries `no-store` too — one `notFound()` helper for all nine refusal paths, because a refusal here can be TRANSIENT (a generation recheck during a package reload) and a cached transient 404 would pin a live widget's subresource dead — but it stays OPAQUE: no ACAO, no CORP |
| `packageAppBaseTag.ts` | The PURE (fs-free, Response-free, logger-free) `<base href>` builder + injector for a BUNDLE-mode entry document. Both halves are security, not formatting. `buildPackageAppBaseHref` percent-encodes every segment and returns `null` — meaning inject NOTHING — rather than emit an href still containing a quote, angle bracket or whitespace, because `entryRelPath` is PACKAGE DATA and the kernel's relative-url check permits those characters. `injectBaseTag` anchors at POSITION 0 — after a leading BOM only — except that a leading strict `<!doctype html>` (reachable past whitespace, complete comments and complete `<?…>` bogus-comment forms) keeps first position and the tag goes immediately after it. Position 0 is the security default; the doctype skip is purely cosmetic, since a tag inserted ahead of a doctype puts the document in quirks mode. **Never reintroduce a `<head>`/`<html>` anchor**: it is unsound BY SPEC, not merely hard to scan for — a `<base>` before `<html>`/`<head>` is hoisted into the IMPLICIT head and the package's later real `<head>` start tag is dropped, so a tag anchored after `<head` can never be first no matter how careful the scan. (It read as a scanner problem because its visible failures all were: `<head` matching `<header>`, a build banner mentioning `<head>`, a `<head>` inside a quoted attribute value.) **The scanner-shaped failure class is OPEN by construction, and the file says so** — it has bitten twice, first on that anchor and then on the COMMENT TERMINATOR SET (the tokenizer closes a comment on four constructions — `-->`, `--!>`, `<!-->`, `<!--->` — and the first version knew only `-->`, so a decoy comment walked the scan past the package's own `<base>`). Two guards therefore sit on top of the scan and neither is optional: an ANCHOR POST-CONDITION that collapses to position 0 whenever a `<base` appears anywhere in the skipped-over text, so precedence never depends on the scan being complete; and a UTF-16 BOM REFUSAL that injects NOTHING, because before the BOM breaks the encoding sniff and after the BOM loses precedence silently (the ASCII bytes decode as UTF-16 code units and never form an element). Cosmetic costs, all measured: the entry's own `<head>` attributes are lost, its own `<base>` is ignored including `target`, and a legacy/exotic doctype falls back to position 0 and therefore to quirks. There is deliberately no doctype-END finder — a `>` inside a quoted doctype identifier terminates the token, so an end-finder could splice the tag INSIDE the doctype where it is inert. Callers round-trip through `latin1` so a non-UTF-8 entry keeps its exact bytes — byte preservation, which is not the same as DECODING preservation, hence the UTF-16 refusal |
| `packageAppAssetFile.ts` | The Response-FREE primitives both lanes share: the MIME allowlist (plus the public lane's DERIVED subset — one table, never a second literal), `parseAssetRequest`, `resolveContainedAssetPath` (the cheap LEXICAL pre-filter, deliberately incomplete — a string computation cannot see a symlink) and `openContainedAssetFile`, the ONLY one of them that may be used to produce bytes. It is now a THIN LANE ADAPTER over the kernel's single containment primitive (`@neuralis/package-system/paths`, `containment.ts`): the primitive `realpath`s the request, decides containment through the kernel's one `isPathInside` predicate and hands back an already-OPEN descriptor whose stat carried the byte cap, so the check and the read are atomic. What this file still owns is the part the primitive deliberately cannot: it resolves the ROOT itself, because the shared denial enum cannot distinguish a declared-but-absent root (`no_root`) from an absent file (`missing`) and this lane must. The open flags — `O_NOFOLLOW` (a symlink raced into the final component is ELOOP) and `O_NONBLOCK`, a denial-of-service floor rather than a detail — live in the primitive, but their MEASURED justification stays in this file next to the lane it was measured on: `open()` on a FIFO blocks until a writer arrives, libuv's fs threadpool is PROCESS-WIDE with four threads by default, and the type gate runs AFTER the open, so without the flag four planted FIFOs stall every fs/dns/zlib/pbkdf2 operation in the host. CALLER CONTRACT: every non-ok return has closed what it opened; an `ok` result's descriptor is the caller's to close in a `finally` spanning every path to the response. They return discriminated RESULTS, never a `Response`, and keep `no_root` and `escape` DISTINCT — the entry lane answers 403 on an escape and the public lane 404, so a helper that returned a status would silently change the landed lane's wire behaviour |
| `packageUiModules.ts` | The native UI MODULE table behind `GET /api/package-ui/{hash}/{path…}` (`src/app/api/package-ui/`): for every host-assigned native builtin that declares `app.module` (`isNativeBuiltin`), the sha256 content hash of its `dist/app/` tree → that tree, plus the server-derived module URL, the fail-closed pins (shared-import record version = `UI_MODULE_HOST_API_VERSION`; the declared React range must admit the host major) and the lane's own 8 MiB per-file cap and `.js`/`.mjs`/`.css` MIME map; and the ONE union stylesheet (`workspace.css`), compiled by the kernel `compileUnionSheetOffThread` in one emitted JS worker that loads the host-resolved `tailwindcss` + `@tailwindcss/oxide` entries over explicit sources (`packageSheetSources`, the kernel client, `hostSheetSources` — `src/` in dev, the built `.next/static/chunks` when the server runs from `_runtime`). Built once per native definition set (globalThis-anchored, shared by both route graphs) with a non-blocking prewarm after core readiness and the canonical `ensureCommunityRuntime()` manager-readiness bridge; core readiness alone does not make the synchronous registry getters usable. The first runtime GET shares and awaits that same promise. Definition changes rebuild once, project revisions do not. Count/timing-only build logs carry module/engine/compile/scan/build phases, transfer bytes and the actual worker compile window; a named sheet failure keeps the modules. `viewUiAttachments` narrows the `ui` view to the packages the caller's snapshot shows; `moduleReachesAnyProject` answers the project-less asset GET — served only when one of the caller's projects is reached by the package's install rows (`codeReachOf`, never `hidden`). The lane reuses `packageAppAssetFile.ts`'s containment primitives |
| `packageAppAssetCsp.ts` | The six asset-serving FLOORS declared once: `buildPackageAppAssetCsp()` (the strict entry-lane policy, shared byte-for-byte with the next.config path-scoped header rule — it takes NO parameters, and when the deferred path-prefix tightening is picked up the absolute origin must NOT come from the request `Host` header, which is attacker-controlled: naming an attacker origin in `base-uri` is one directive away from naming it in `script-src`; `base-uri 'self'` is what permits the injected bundle-mode `<base>` that `'none'` would have made silently inert, and it also carries `sandbox allow-scripts allow-forms` — the ENTRY lane's own anti-navigation floor, added after a `_scope` document opened as a top-level navigation was measured running its inline script on the MAIN origin. The two flags mirror the product's iframe sandbox attribute exactly, so the in-frame effective set is unchanged, while a navigated or same-origin-embedded copy is forced opaque. **Never add `allow-same-origin`** — it is the plausible-looking edit that would hand every package UI the host origin; if the frame ever breaks, re-measure the flag set. Residual, precisely: the directive GRANTS `allow-scripts`, so a navigated document still RUNS and RENDERS on the host hostname — only the origin is taken away, so `document.cookie` throws and a credentialed `fetch` is unreadable. Never write "script-neutered"), `PACKAGE_APP_PUB_CSP` (`sandbox` — the session-free lane's anti-navigation floor, and the reason `.svg` is servable there; it is STRICTLY STRONGER than the entry lane's directive, which still permits script in its opaque origin, so it is never redundant), `PACKAGE_APP_ASSET_MAX_BYTES` (2 MiB per file), the session-free lane's per-scope budget `PACKAGE_APP_PUB_MAX_FILES` (64) + `PACKAGE_APP_PUB_MAX_TOTAL_BYTES` (8 MiB), and `PACKAGE_APP_PUB_TOUCH_MAX_AGE_MS` (60 s — the absolute ceiling on that lane's ability to EXTEND a scope's life, matched to the client heartbeat period and never to be set below it). All stay CODE constants — untrusted-input caps are the documented exception to package-declared platform config. Three of them have an unavoidable twin in the shipped authoring preflight (`brain-core/skills/create-package/scripts/check-package.mjs`, a standalone script that cannot import TypeScript): `ENTRY_MAX`, `PUB_MAX_FILES` and `PUB_MAX_TOTAL`. `__tests__/packageAppAssetCapDrift.test.ts` is the derive-and-verify guard — it greps each declaration back out of the script, asserts exactly one match (a RENAME must fail loud, not pass vacuously) and asserts equality with the host constant, so a one-sided edit fails loudly instead of letting an author ship a surface the lane will 404 |
| `snapshotForSSR.ts` | Snapshot helper for the workspace server component |
| `dispatch.ts` | Generic command/query fallback dispatch |
| `chat.ts` | Chat-card and tool-presentation helpers |
| `packageRecords.ts` | Persisted per-project package metadata |
| `installedRoots.ts` | The installed declarative packages as roots of the one engine: the pure scope selection (`selectInstalledRows`), the stored-tree hash verdict, the record cached until the installer writes it (`noteInstallRecordChanged`) |

## Internal asset descriptor vs navigable scoped URL

The snapshot's normalized widget/card URL (`/api/packages/{packageId}/app/…`)
is a HOST-INTERNAL **logical descriptor** — resolution/fingerprint data only.
Both surface kinds are normalized by the same rule in
`snapshot.ts` (`normalizeSurfaceAssetUrl`, over the kernel's ONE
`isAbsoluteAssetUrl` predicate): a relative url becomes the descriptor, and an
ABSOLUTE url from an `untrusted` package is DROPPED from the snapshot with a
warning (trusted/native absolutes pass through). The card branch runs the
SAME normalization as the widget branch, so an untrusted absolute card url never
reaches the client: the snapshot-side drop is defense-in-depth over the validator
and the client renderer, which reject such a url as well.
It must never reach a DOM attribute, `window.open`, an iframe `src` or a
package payload: the runtime package id can itself carry namespaced
project/user/agent identity. The only NAVIGABLE form is the identity-free
scoped URL (`/api/package-app/_scope/{handle}/surface/…`) minted through
`POST /api/packages/{id}/app-scope`. The mint resolves the entry path
server-side from the declared manifest url under the canonical
`app/surfaces/{kind}/{surfaceId}/` root (the kernel's `resolveSurfaceAssetEntry`
— ONE rule shared with the contribution validator); `shared/*` maps to the
package-public `app/shared/`. Both document and icon mints first resolve full
caller visibility, then use the exact resolved instance's loaded package root.
Builtin visibility is not project-only install membership; do not repeat a
project-only membership filter after that shared gate or borrow a sibling's root.
An absent loaded root still refuses the mint. Lifecycle is bounded end-to-end: client
refcount + 60 s heartbeat + last-release close on one side, 5-min idle
expiry + per-user cap + sweep + restart invalidation
(`PackageAssetScopeAuthority`) on the other; every GET/heartbeat re-runs the
FULL shared visibility predicate and 410s on any drift (package update ⇒ new
generation/fingerprint; agent deletion ⇒ verified-agent mismatch).

A dock entry's optional picture (`image`, a raster under `app/shared/`) rides
the SAME mint route and the SAME authenticated lane under an `icon` purpose:
`POST … { purpose: 'icon', surfaceKind: 'dock', surfaceId: <dock id> }` — the
caller names the dock, never a path; the server derives the one file from the
declaration through `resolveVisiblePackageDockImage` and answers
`/api/package-app/_scope/{handle}/shared/{picture}`. Its fingerprint covers the
declared path, the action target, the purpose and the trust, so a changed
declaration revokes old handles. Every GET serves ONLY that exact file, caps it
at the kernel's raster floor `APPEARANCE_IMAGE_MAX_BYTES` (256 KiB) on the
descriptor's stat before the read, and serves it only if the bytes sniff as
PNG/JPEG/WebP (kernel `sniffRasterImage`), under the SNIFFED type; no `<base>`,
no document, and the `_pub` lane refuses the record outright. Neither ceiling
is a platform tunable.

## Security Notes

Project package operations must derive project paths from verified project membership. Do not trust caller-provided project roots. Package install, rescan, and trust changes are privileged operations and should be gated by owner/admin roles or explicit package-management features.

### Two asset modes, and the default is the strict one

A package UI entry loads in an OPAQUE-origin sandbox, so its subresource
requests carry no session cookie. What follows from that depends on ONE declared
field, `component.assetMode` / `render.assetMode`:

- **`self-contained` — the default, and what an absent field means.** The
  platform serves the entry and nothing else. Its relative subresources are not
  "blocked"; there is simply no authenticated path for them. Such an entry must
  inline its CSS/JS and use `data:` URIs, which is an AUTHORING rule enforced by
  the shipped preflight, not a wire-level rejection. `app/shared/` is unreachable
  from one. This mode needs no declaration and works on every deployment, in
  every trust tier.
- **`bundle`.** The entry response gets a server-injected `<base href>` pointing
  at the session-free `_pub` lane, so its relative subresources — and
  `../shared/…`, with the `..` depth matching how deeply the entry sits in its
  surface root — resolve there. The declaration is honoured only after
  normalization (`normalizeSurfaceAssetMode`, `packageVisibility.ts`): exactly
  the string `bundle`, an `iframe` renderer, a RELATIVE url and an HTML entry.
  Anything else, an unknown value included, resolves to `self-contained`.

The runtime enforcement common to both is the `PACKAGE_APP_ASSET_MAX_BYTES`
memory bound — checked on the already-computed `stat` size BEFORE the read and
answered with the route's uniform 404 (never a 413) so the non-enumerating error
vocabulary holds.

**Never write "the platform serves sandbox subresources" unqualified.** It
serves the DECLARED-bundle ones. The unqualified claim advertises a capability
self-contained surfaces do not have, and an over-claim in security prose is a
defect in its own right — the mirror image of the under-claim this section
replaced.

Asset-scope specifics: the mint/GET routes answer every not-visible reason
with ONE uniform non-enumerating response (no existence-confirming 403), the
raw `x-agent-id` header is only consumed through `resolveVerifiedAgentScope`
(agent-core's deny-by-default policy), and no error text/`Location`/header
ever reflects the runtime package id or a resolved filesystem path.
