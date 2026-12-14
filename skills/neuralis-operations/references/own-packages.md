# Your own native package

## Installing is a trust act

**A recorded package is a trust act, not a convenience.** A row of the runtime record
(`<NEURALIS_HOME>/app/config/packages.lock.json`) **is** the authorization boundary. A code
package — its manifest carries a `neuralis` block and it brings code that runs in the host's
process — is loaded **in-process, with host-assigned native trust**, the same trust the
platform's own packages hold. There is no sandbox on this path; that is what native means.
Vet a package here exactly as you would vet any dependency you are about to run unsandboxed.

A code package installed for a project, a user or an agent (`--scope project|user|agent`, Linux
hosts) is not in-process: it runs in that level's **package runner**, ONE confined Node process
(the sandbox helper; no IP socket of its own) the level's code packages share, started by its
first call and stopped after `packageRunnerIdleStopSeconds` (600) idle; at most `packageRunnerMax`
(40) live at once, and when every one is busy a call answers `runners_busy`. Its approval is the
level's right — a person's or an agent's; install scripts make it a person's — live without a
restart, and its settings are per level (`neuralis package config NAME [KEY [VALUE|none]] --scope …`).
Outbound it reaches any public address; an internal one only when `.env` lists its exact
`host:port` in `NEURALIS_PACKAGE_RUNNER_INTERNAL_HOSTS` (comma-separated) — loopback,
link-local / metadata and the host's own ports stay refused even listed. A host that is not
Linux refuses such an install (`--scope platform` still works); a Node.js the runner may not
read answers `runner_unsupported` — install Node.js under `/usr` or `/opt`. A runner is not an
execution plane: no shell reaches it.

Two other install classes exist and are *not* this: a project-dropped package and a source
package, markdown discovered in a synced source with no install step at all. A project or
source package contributes no tools, routes or lifecycle code — those need an installed
package. Two things it ships still execute: its skill scripts, in the agent's sandboxed shell
under the caller's own session, and its app, in the viewer's browser inside the sandboxed
frame. Reach for those first if the capability needs no code of its own. An installed package
is a managed copy in the host's store: the installer never writes into a source, so a plugin
you want to edit is cloned into a source instead.

## One command — `neuralis package`

On every kind of install — the desktop app, an image-only folder, an npm install folder and a
clone alike — a package is installed into the RUNNING host:

```bash
neuralis package list                       # every package: slot (core, operator, runtime), status, how it changes
neuralis package install SOURCE             # the host stages it and prints a summary
neuralis package approve REQUEST_ID         # or answer the prompt, or add --yes to install
neuralis package restart                    # a code package loads from the next start
neuralis package update NAME                # the recorded source again; `remove NAME` takes it out
neuralis package marketplace add OWNER/REPO # a plugin catalogue on the scope's list; then install PLUGIN@CATALOGUE
```

`SOURCE` is a registry name (`NAME[@VERSION]`, from the registry the "Package Registry"
setting names; a dist-tag is written `npm:NAME@TAG`), `PLUGIN@CATALOGUE` (an entry of a catalogue
on the scope's list — `package marketplace add|list|show|update|remove`, `--scope
project|user|platform`; it installs as a declarative package named by the entry, updates through
the catalogue, and stays when the catalogue is removed; its MCP servers are OFFERS an agent's owner
adopts — a command one runs only on that person's own paired device, never on the server, and one
that starts from the plugin's own files is not offered), a packed `./FILE.tgz` or a folder on the client's machine (`./DIR`, `/DIR`, `~/DIR`:
packed there with `npm pack --ignore-scripts`; both are uploaded in pieces and keep `--scope` and
`--for`), a folder of a synced source (`SOURCE://FOLDER`, read with the asker's own access),
`--on-server PATH` for a folder the SERVER reads (`platform.packages`; a plugin or skill folder needs no `package.json`, and its `.gitignore` still keeps files out; in Docker,
`neuralis mount add FOLDER` first), `github:OWNER/REPO[#REF]`, an https git address or a public
`.tgz`/`.zip` address. An upload is bounded by the "Package Upload Max (MB)", piece size, open
uploads and expiry settings, and an open upload counts toward the asker's pending ceiling. The kind comes from the package's content, never from a
flag: a code package with no `--scope` is platform-wide and loads at the next start, with
`--scope project|user|agent` it runs in that level's runner at once; a declarative one (a plugin,
a skill package, markdown) lives in the managed store without a restart, at
`--scope platform|project|user|agent` (default `project`).

The host stages the package without running any of its code and summarizes what it brings —
routes, tools, features and their default grants, config keys, credentials, and its build
source (an npm provenance attestation, or "no verified build source"). Asking needs
`platform.packages`; approving a platform code package, or a declarative one for every project, and the
restart need `platform.packages.approve`, which no shipped role grants — the owner holds every
feature, so the owner approves — and they are a person's decision: an agent's session is
refused (so is one for a scoped code package with install scripts). Such a request notifies the people who may approve it, in every project they belong to;
the notification opens Admin → Packages and clears once the request is approved, dismissed or
expires. A declarative package for one scope is that scope's right: `project.packages` in the
project, `user.packages` for a person's own scope and an agent they may use (a person or that
agent asks and approves; nobody installs into or approves for another user's scope — a scope decides who a package
reaches, it is not confinement: a `platform.packages` holder lists every row and may dismiss a waiting request). The record pins each row (commit, integrity, sha256 or version)
and its tree's content hash, and every start re-hashes the bytes under `<NEURALIS_HOME>/packages`
before it imports a package. The host runs the npm of its own Node with `--ignore-scripts`; it
refuses while the private-scope record names a scope (a registry package can then only be
approved for the next image build, below), and a name the image ships stays the image's.
**The operator's allow-list** narrows which code packages may be installed (it does not cover a plugin or skill package, which carries no code and loads untrusted):
`<NEURALIS_HOME>/app/config/package-allow-list.json`, a JSON list of scopes and exact names
(`["@acme", "left-pad"]`), written on the server by its operator — no setting or screen writes
it. Missing or empty, every name may be asked for; a name it leaves out is refused before any
network step.

A package you are DEVELOPING installs from its folder: the client packs it (no `prepack` runs —
build first; a symbolic link npm would follow is refused by name), the host installs the packed
contents (never a link into it), and after you edit and build it there,
`neuralis package update NAME` packs it anew on the same machine — elsewhere the update is
refused, naming the machine that packed it; every update approved and audited — then
`neuralis package restart`:

```bash
cd /home/me/work/my-package && npm run build
neuralis package install /home/me/work/my-package       # packed here and uploaded; --on-server PATH copies a server folder
neuralis package restart                                 # after the approval
# edit, build, then:
neuralis package update @acme/my-package && neuralis package restart
```

## Into the image — `neuralis rebuild` burns the pinned rows

A row with pinned bytes — a registry, tarball, git or archive source — is a stable copy, and
`neuralis rebuild` builds it INTO this install's image (an npm install folder or a clone; the
image-only folder and the desktop app run the release image unchanged). A server-folder or
source-address code row is a development copy and stays out; the rebuild names it. An uploaded
folder is a tarball row and burns like one. The rebuild prints the plan before
Docker runs (`burn :` and `stays out :` lines), and after the new container starts each burned
row's state is `image`. `package update` on an `image` row brings the new bytes at runtime
(`image-stale`), `package remove` marks it `image-removed`; both stay in `package list` by name,
and the next rebuild makes the image match.

**The container runs the image, never a bind of a package folder.** Builtin discovery reads
the IMAGE's `/neuralis/package.json`, so a burned package reaches it only through the build. The
burn is ONE layer, and only for what cannot run from its own store folder: an enterprise row
(a line the operator's `package.json` held) and a private-registry row as its pinned npm line,
and a package with an install script from its approved store folder under
`<NEURALIS_HOME>/packages/cache` (copied, its host peer links dropped, its hash checked, then
only `npm rebuild` in it, with the package's own `.npmrc` held aside — its dependencies are the
ones the approval installed, never installed again); every other code row runs from its store folder and is
counted, not burned. It goes into `/neuralis/_operator`, a root of its own — an `npm install` inside `/neuralis`, which has no
lockfile, would re-resolve the release image's whole tree. Each package is then linked at
`/neuralis/node_modules/<name>` and its line added to `/neuralis/package.json`; every
`@neuralis/*` manifest of the image stays byte-equal, peers are never installed, and a second
copy of an image `@neuralis/*` package is refused, so the image's one kernel serves it. Install
scripts run there (a native dependency builds in the image build, never at runtime; the compiler
toolchain is added whenever anything burns: a registry line's tree is unknown until npm resolves it), a package
whose installed integrity differs from its pin is refused, and a failure names the package and
leaves no half image. The build reads its inputs through read-only build mounts and deletes
npm's own locks after the install, so no image layer carries a lock, a store folder's original or the
private-scope record. A bind mount of a package folder never stands in for any of this:
discovery would not see it.

**From a private registry.** Put an `.npmrc` with your scope's lines only
(`@acme:registry=<url>` and its `_authToken` line — never a default `registry=`) somewhere
outside the repository and point `.env` `NEURALIS_BUILD_NPMRC` at it. While the private-scope
record names a scope, a host that can read it (a native or desktop host; a Docker container
does NOT see `<NEURALIS_HOME>/build` today — there, never ask a private scope's package by name
on the running host) downloads nothing: `neuralis package install @acme/x@1.2.3`
becomes a request without bytes, and a person's approval records it `image-pending` — nobody
has inspected its bytes; the next rebuild resolves it at that version through the `.npmrc`
secret, under the one-day release-age floor lifted for the privately routed scopes, runs its
install scripts there, and records it `image`. The build refuses while ANY scope in the
private-scope record has no route, since a registry package's own dependencies are unknown
before a registry is asked. The token never enters the image.

Once a scope is seen served privately — an `.npmrc` route, or a private host in a lock or a
manifest — it is recorded in `<NEURALIS_HOME>/app/config/private-scopes.json` (`neuralis setup` and
`rebuild` write it, and copy it into `build/` for the image build) and never forgotten by itself: from then on the image build refuses that
scope without an `.npmrc` route, so its names are never asked of the public registry. To forget
a scope that is public now, delete its entry from that file (a broken file fails closed). A
scope this machine never saw served privately is indistinguishable from a public one — its
first resolve depends on your `.npmrc`.

**A `file:`/`link:` line in the host manifest is no install path.** The image build refuses one
by name (delete the line, then `neuralis package install FOLDER` while the host runs), the drift
tests exclude it and `npm pack` refuses while one exists, so it is never committed. An install
folder of an older release that carried its own dependency lines has them taken over into the
record once, at the next `setup --compose-only` (which `rebuild` runs first): a registry line
becomes `image-pending`, a tarball `image-stale`, a folder line stays and names its install
command; the old manifest is kept as `package.json.pre-0.4.3`.

## When it fails

A package the start refuses is left out alone — the platform runs, and Admin health names it
(`builtin-packages`; a refused UI module under `ui-modules` and
in its widget's place). `neuralis rebuild` prints every package the image build refused and
every refused UI module; the running instance keeps its previous image when the build fails.
If the running host approves or removes a package while `rebuild` books the burned rows, the
record is left as the host wrote it, and `rebuild` exits non-zero with the new image up: run
`neuralis rebuild` again.

**A tool name is one key for the whole deployment, and adding a package can take one.**
There is no per-package prefix: if the package you install declares a tool name an
already-loaded package uses, one of them answers the bare name by default and the other
stays loaded — the native entry wins, and between two native entries the lexically smaller
package id does. Nothing is renamed and **nothing refuses to start** — a collision is a
diagnosable annoyance, never an outage. The boot log carries a `Namespace collisions detected`
line naming the owner and the shadowed ids, and the agent tool catalog lists the name under
`contestedTools`, where an agent's Tool Access can pick the other package. If calling a newly
installed package's tool answers from somewhere else, that is this: the name is contested, and
the durable fix is a rename in the package, not a reinstall.

## Declare `files`, and declare it correctly

Your manifest needs a `files` whitelist — packing would otherwise ship your whole working
directory, sources and tests included.

The trap worth knowing: **`files` must list first-level runtime directories.** A whitelist that
names only build output ships a package whose contributions are all missing, and nothing errors
— the package loads and simply contributes nothing. Start from `dist` and add every top-level
folder the package actually ships: `tools`, `skills`, `workflows`, `rules`, `instructions`,
`agents`, `docs`, `team`, `app`. A folder source is packed with the same whitelist, so a mistake
shows up in development rather than after publishing.

## A workspace UI module

A package with `direct` widgets or cards ships them as ONE prebuilt browser module: declare
`app.module` in the manifest and build `dist/app/` with `neuralis-build ui` (a `build:ui`
script) before you install or update it. Its owner **rebuilds it after every platform
upgrade**: the host refuses a module built for another host API version or React major —
including one built before the host recorded a React major — or whose entry exports no
`install<Name>HostComponents`, and its widgets show *"This widget cannot be rendered by this
host."* with the reason beside it. `neuralis rebuild` names every refused module.

## The standing rule

Before any judgement that matters — an acceptance test, a claim that something works, a
deployment decision — run `neuralis rebuild` and judge that: a synced container
(`rebuild-and-sync.md`) is a **development** container.
