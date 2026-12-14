# Filesystem mounts

## The commands

```bash
neuralis mount add HOST_PATH [--slug NAME] [--project ID]   # a data source
neuralis mount add HOST_PATH --neuralis [--with-docker]         # the /neuralis overlay
neuralis mount list [--project ID]
neuralis mount remove SLUG [--project ID]
neuralis mount remove --neuralis
```

Without `--project`, `list` shows every project's attachments and `remove` checks every
project's source configs for references — a mount is instance-wide.

## Mounting is not attaching

`neuralis mount add` writes **infrastructure**: a bind mount plus the environment
pair that lets the runtime describe it. It does not create a source, and agents cannot
reach the folder yet. Three steps, in order:

1. `neuralis mount add <host-path> --slug <name>` — writes the bind and env pair.
2. Restart so compose applies it (`docker compose up -d`; `-V` is not needed unless the
   overlay itself was added or removed).
3. Attach it as a filesystem source from the Files UI, choosing its scope.

Skipping step 3 is the usual "I mounted it and nothing appeared". After step 2 the
folder is visible to the container and appears in the agent's runtime-stack block as a
host-path label — a hint that something is mountable, not a callable scope.

## Where it is written

Everything goes to `docker-compose.override.yml`, machine-local and never committed. It
adds, per mount, a bind and two environment variables: one giving the container path,
one recording the host path so the discovery UI can show where a mount came from.

The base compose file is **mount-immutable** — regenerate it as often as you like, the
override survives. That is the entire reason for the split.

## The `--neuralis` overlay

Binds the host's own Neuralis folder onto `/neuralis` inside the container. The
image-built runtime and the installed packages survive it — both sit behind anonymous
volumes precisely so a whole-folder overlay cannot shadow them — so what the overlay
actually replaces is the *source-shaped* part: `scripts/`, `skills/`, `src/`, config.

Two consequences worth stating:

- The `neuralis://` source shows the **live host folder** rather than what the image
  baked. Without the overlay that path still exists and still resolves, showing the
  baked copy — which is why a pulled image can read its own operator skills with no host
  folder at all. Only the Discover *suggestion* is overlay-gated; the content is there
  either way, and a hand-typed source reaches it.
- The overlay binds onto the container WORKDIR, so its root holds `.env`. What Discover offers over it,
  and why the narrow proposal is not just tidier: §A source over a folder of skills, below.
- Script edits under `scripts/` apply immediately, because they run through `tsx` at
  invocation. Host application code does **not** hot-reload; that still needs a rebuild.

`--with-docker` additionally binds the Docker socket. Treat that as a privileged host
capability: anything that can reach the socket can control the daemon.

## Package folders

A package folder is no mount kind and usually needs none: `neuralis package install FOLDER` packs
it on the client's machine and uploads the packed copy (`own-packages.md`). Only a folder the HOST
itself reads (`neuralis package install --on-server PATH`) needs one in Docker — a data mount first
(`mount add HOST_PATH --slug NAME`), then the install names `/mounts/NAME`. `--pkg` is gone and refuses by name. An override written by an older host may
still carry a `NEURALIS_PKG_LINKS` line, a `NODE_PATH` fallback, or a package bind onto
`/neuralis/node_modules/<name>` with its anonymous mask; nothing reads the first two, and the bind
shadows the image's copy of that package — `mount remove SLUG` drops only the `/mounts/SLUG` pair,
so delete those lines from `docker-compose.override.yml` and recreate (`docker compose up -d`).

**A data mount carries its `NEURALIS_MOUNT_<slug>` / `NEURALIS_MOUNT_HOST_<SLUG>` pair.** That
pair is not decoration: it is how a source rooted at the mount derives its host path. Without it
the operator has to type `hostRoot` into the source by hand, an explicit value wins over every
derivation, and a wrong one persists with nothing validating it. Both add forms refuse a container
path that already exists. **A mount slug may contain `-`, and the metadata names normalise it to
`_`** (`my-pkg` → `NEURALIS_MOUNT_HOST_MY_PKG`); the two sides agree, so do not "fix" one of them.

## Removing

Removing the last machine-local mount deletes the override file entirely (the tool
prints "no machine-local mounts remain") — the base compose file needs no override to
run, and an empty generated file would only invite hand-edits.

A removed mount leaves its attached source behind, now pointing at nothing. Detach it
from the Files UI too, or it reports as errored — per-source isolation means only that
one row breaks, not the whole drive.

## A source over a folder of skills

**A source over a folder of skills is a discovery mechanism, not just access.** A directory
containing a `SKILL.md` is treated as a package root, so attaching a read-only source over the
deployment's `skills/` folder makes each one a *discovered source package* that reaches an agent's
context by itself, instead of a file someone has to know to open. Root it at the skills folder and
**never at the deployment root** — that directory holds the `.env` carrying the session secret and
the vector-store key, and a source there would put both into agent reach and into the vector index.

Files → Discover offers this ready-made as ONE source:

- **Neuralis Tree** (`neuralis`) — rooted at `neuralis-tree:` (the tree on whichever plane opens
  it: the overlay here, the host's own folder on a native install), user-scoped, manual sync,
  read-only by default, and its index narrowed to `skills/**` so a "turned it on and left it"
  attach does not index the whole folder. Two things make this root dangerous and both are
  closed: every `.env*` (no read, no write — it carries the session secret and the vector-store
  key) is an immutable floor that follows the folder, so it holds on any source rooted in or over
  the tree; and `Dockerfile`, `docker/**` and every compose file the daemon would pick up are
  write-denied. That last set is wider than the file this repo ships: `neuralis:rebuild` runs
  `docker compose up` with no `-f`, so Compose's default discovery applies —
  `compose.override.yaml` and `docker-compose.override.yaml` beside the base are MERGED, and a
  bare `compose.yaml` REPLACES it — so all four spellings, `.yml` and `.yaml`, are denied. The
  write denies are ordinary editable rules; the `.env*` floor is not.

**Two traps, both of which look closed when they are not.** A sync `include` decides what gets
INDEXED, never what `fs_read` can reach — the source root and the path rules do that. And a
"read-only" attach cannot be expressed through the default access block: attaching at any scope
other than project rewrites `default` to all-false and grants the creator read+write+exec directly,
so read-only needs an explicit path row. Both proposals above are built that way.
