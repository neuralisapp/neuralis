# The host-access plane — paired devices

Mounting a host folder makes it **visible** to the container. The device plane is a
separate, opt-in capability that lets a command actually **run on a machine** — the server
itself, or a person's own laptop — useful when an agent must drive tooling that only
exists there.

It is off until a person turns a machine into a **device**, and that cannot be done from
inside the application.

## Why the gate is not a setting

Every in-app control is reachable by some in-app role. The real gate has to be something
no role can produce, so it is **an act on the machine itself**: running the device client
there, pairing it with one sign-in, and naming in its ceiling the folders it may reach.
None of that can be created from within the platform, whatever permissions a caller holds.
The machine's broker dials OUT to the app (`/ws/device-link` on the MCP port); the app holds
only a hash of the device's secret — the secret itself lives on the device, never in the
container and never in platform config.

```bash
npm install -g @neuralis/cli    # on the machine, as the user whose files the app should reach (Node.js 22.22+)
neuralis device pair            # one sign-in in the browser; this machine becomes your device (--sandboxed|--unconfined: below)
neuralis device install         # the login service, the confinement helper, a ceiling with no folder
neuralis device grant DIR       # let the app read DIR (--write to change it; --device ID with several pairings)
neuralis device dismiss DIR     # drop a waiting request you will not grant (--write / --exec / --device ID as on grant)
neuralis device status          # pairing, ceiling, helper, link, readiness, pending requests
neuralis device dismiss --mcp ID  # drop a stopped MCP server's row; its approval stays
neuralis device clean [FOLDER]  # list the server folders Neuralis made in your home; delete one you name
neuralis device run             # the broker in the foreground, instead of the service
```

Every command runs in the sandbox; your own may start without it per pairing (below). A macOS or
Windows machine runs sandboxed once its OS sandbox prints all four probe rows (Seatbelt; on
Windows 11 ≥ 26100.9278 Microsoft Execution Containers — implemented, not yet proven on that
hardware); where it does not, `install` says `sandbox_unproven`. An image-only server needs the npm CLI too: the installer's script refuses `device`. **The server is a device too.** After the upgrade that brought devices,
`neuralis device install` on the server adopts the broker it already had — its secret, its
ceiling, its background runs — without pairing again (the offline upgrade registered it and
wrote `~/.neuralis/device/device.json`; `device install`, or `device run`, moves it into
`device/pairings/<deviceId>/` and writes the local socket's own secret `device/local-secret`).

The allowlist ships with **no folder**. That denies every host folder until the device's owner
names the paths it may reach: "not configured" never means "unlimited". Its `exec` list starts
with only the folders of the Node, its npm and the CLI `dist` the device runs (read and run,
printed by `install`; npm packs a package folder). Only then does an administrator's kill switch matter, and the roles that may use it.

**No grant reaches the device's own credentials** — the device folder (`~/.neuralis/device`:
every host's link secret, the local secret, the ceiling), the CLI sign-in folder (`cliHome()`,
`NEURALIS_CLI_HOME` / `XDG_CONFIG_HOME` included — `device install` writes either into the
service when set), and the helper and service file where this account can write them. A host's
file requests answer them like a path outside the ceiling, and a command or terminal run for
another member never reaches them, even under `grant ~ --others exec` (on Linux such a folder is
handed to that command split around them: `ls ~` itself is refused there, everything below
works). The owner's own sandboxed commands and terminal never reach the device folder either
(the same split on Linux); the sign-in folder and the service file stay reachable to them — except
the owner's own agent command whose paths the host judges in the sandbox (a Linux device without an
approved unsandboxed start, on a broker that names `exec.ownerSandboxed`): it runs with the owner's
folders, read and write as granted, never without the sandbox, and with EVERY protected path masked
as for another member. `neuralis package install ./FOLDER` run there names a folder outside them
with its grant line, `neuralis device grant <folder>`.
**Nor does a grant reach the host's own data** in the same home — `app/` (keys, users, sessions,
platform config, logs), `projects/` (every project's conversations and packages), `tmp/` (every
member's shell temp folder per project), `checkpoints/`,
`qdrant-backups/`, `build/` and `qdrant-version.json`: file requests answer all of them like a path
outside the ceiling, for every caller, and a command or terminal run for another member never
reaches them. The owner's own commands and terminal never reach `app/`, `packages/` and the backups either,
with two exceptions: `projects/` and `tmp/` stay theirs (a native host runs its owner's approved unsandboxed shell in
the project's own folder, as a container does), and an installed package's store folder
under `packages/cache` that the host names for the owner's command is read and run there,
never written. `device grant` refuses a folder inside any of them; `device-scratch/`,
`device-requests/`, `device-shells/` and `launch/` stay reachable. The admin pages, the app's own sources (`data://`, `packages://`, `app://`) and
`pnpm neuralis:*` still reach them. Each device protects its OWN resolved home (`NEURALIS_HOME` if
set for the device, else `~/.neuralis` / `%USERPROFILE%\.neuralis` / `$XDG_DATA_HOME/neuralis`) —
residual: a host home moved by an env the device does not share (a Docker host's
`NEURALIS_HOST_HOME`, an XDG split) is not covered. The
Node and the CLI `dist` the device runs, and the helper, are read-only to every sandboxed command
and every host file write, so `grant ~ --write` (or `C:\ --write`) cannot replace the CLI that
writes the ceiling (measured on Windows 11 too: under `C:\ --write` a write into the CLI is
refused, a sibling write works and the bundled Node runs). On Windows a whole-drive grant covers the
drive's existing entries and new top-level folders; an entry created directly under the drive root
after a command started is not covered (a new top-level file is refused by Windows itself). `device
status` and the local `/readyz` list all three sets; `ceiling_covers_protected_path` names a folder
opened to others that covers one. Residuals: a hardlink to one of those files already inside a
granted folder, a bind mount, a sign-in folder moved after `install`, the rest of the desktop
app's own folder (writable under a covering grant), and a start without the sandbox (the child can read the
secret and rewrite all of it).

Four independent things must all be true before a host command runs, and naming which
one is missing is the useful diagnosis:

1. the device is paired and its broker is running and linked (`device status`);
2. its ceiling covers the path being used;
3. the source names that device, and the caller may use it — its owner with `device.own`, or
   anyone else with the device-plane feature `device.others` (a shell and a terminal tab alike)
   and only while the device's live verdict is `sandboxed`;
4. the source's path rules allow the operation (read, write and exec are separate grants).
   `exec` decides where a command may START — the working directory, judged as a folder, so a
   rule on `X/**` covers `X` itself. It does not decide what runs: a command started in an
   allowed folder can still run a script from another folder it can read (`sh ../noexec/run.sh`).
   To seal a folder, deny `read` there too. The sandbox reproduces the read and write rules
   inside the folder, not just at its root.

The in-app kill switch (`hostBrokerEnabled`) is a fifth condition, but only a switch: turning
it on grants nothing the device has not already allowed.

## Confinement has no per-role bypass — it has one owner mode

On Linux, host commands are confined by the operating system sandbox (the filesystem) and
clamped to the device owner's ceiling, for every role. There is no privileged tier that
escapes it — unlike container-side execution, where a specific feature does bypass the static
path gate. The read list and the write list are enforced separately, and neither is the list
of paths the broker may *spawn* from; folding those together would publish the owner's
toolchain as readable data. A machine whose helper is missing or cannot prove itself stays
ready but `sandbox_unproven` (declared, never degraded): every sandboxed spawn is refused by that
name, and only the exception below runs.

The one exception is the owner's, per pairing, and it lives in the ceiling file, never in the
application: `neuralis device grant --unconfined --device ID` (or the desktop hub's switch, or the
pairing itself — `device pair` says yes for a loopback host, `--unconfined` for any other, `--sandboxed` never) writes
an `owner-unconfined` record into that pairing's entry, and `--revoke` takes it back. Then YOUR
OWN terminal from that host starts bare unless you pick Sandboxed, and your own foreground command when you ask for it, as this
account, with its login environment — the agent reaches whatever is installed there (Docker,
the node toolchain, `gh`, `claude`), exactly as a Claude Code session on the same machine
would. That is root-equivalent on the machine, as that user — meant for a machine one person owns,
never a shared deployment: an unconfined command can read the device secret and rewrite the
ceiling, so the request channel below is a courtesy for it, not a boundary. Another member's commands, background runs and MCP
servers never start bare, the result says `unconfined` so nobody mistakes it for an enforced
root list, and taking the approval back ends those sessions at the broker's next ceiling read.
The old whole-machine key `"confinement": "unconfined"` is never read: such a ceiling loads as
deny-all (`legacy_machine_wide_unconfined`) until `device install` (or `device run`) converts
it offline — every pairing then carries the approval, and `confinement` and
`trustedSingleOperator` leave the file. `--unconfined` on `install` no longer exists.

Linux ships the confinement helper inside the device client, checked against its manifest;
macOS uses the OS's own Seatbelt and Windows x64 the bundled Microsoft Execution Containers
binary — each proven per machine by the four-row probe, never inferred from the platform.

## Operating it

- **An image rebuild never reloads a device, and never refreshes its helper.** The broker
  runs on the machine, not in a container. A ceiling edit needs nothing — the broker re-reads
  the file on its next request; a new client release is `neuralis update --cli --apply`: the client moves itself, then
  runs `neuralis device install`, which refreshes the helper and the service and restarts it —
  only when a newer client was published; on a current client run `neuralis device install` itself. On
  the server, the end of `neuralis rebuild` prints whether the device's helper still matches
  the new image. A change to the helper itself (its source is `neuralis/docker/landlock-sandboxer.c`)
  reaches each device the same way — the image rebuild for the server's copy, the CLI release
  that ships the rebuilt helper, then `neuralis device install` on every device. Until then a
  device keeps the old one: a helper from before the identity map runs a sandboxed spawn as
  `root` inside its user namespace, so a commit made there is authored `root`; after it the
  author is the account's own git identity (the repository's `user.name`/`user.email`, else the
  account name — git refuses an account with an empty full name, as on this server).
- **Restarting it destroys every terminal tab and every background shell it owns.**
  `install` refuses to restart while a background run is still in flight.
- **Offline is a state, not an error.** When a device's link is down its sources show offline,
  their indexed text stays readable, and their settings can still be changed; the terminal and
  shell refuse by name until the device dials again.
- Revoking a device, or disabling its owner, closes its link; a reset of the owner's sessions
  makes it pair again.

`neuralis device status` answers all of the above on the machine itself, which is why it is
the first thing to run when a host command reports the device unreachable. A structured denial
names which requirement failed — read it rather than retrying, and never quietly fall back to
running the command in the container instead. The plane is the source's STORED transport — one
`host` kind, and a folder whose config names a `device` runs on that device, one without on the
app's own side (`sourcePlane`) — never the look of a path or a kind name: behind Docker
`/neuralis` exists on both sides and means different things; on the desktop app both sides are
one machine, and the plane is still picked by the source.

## Asking for more: the request channel

The ceiling is `effective = requested ∩ ceiling`, and the device's owner is the only writer
(the owner's own commands may also read the installed Neuralis packages on this computer, never
write them).
When a host command — or a host terminal tab — is refused because a path is outside the
ceiling (`ceiling_denied` — the working directory is probed against the ceiling before
anything spawns, so this is the answer a command gets, never a false "does not exist"), the
broker records the request — the paths, the working directory, which list would need
widening, and the `reason` the agent gave the command — in a file beside the device's
directory (outside anything the app can read). `status` lists the pending requests, each with the reason its last grant was refused, if one was; the owner
answers with `neuralis device grant <dir> [--write] [--device <id>]` (or `--exec` for a toolchain root), which adds to the named list
atomically, takes effect on the next request without a restart, and clears the requests it
satisfied. `--exec` is for toolchain roots (a host `node`, `pnpm`, `cargo`, a CLI's launcher —
`install` and `status` suggest the ones detected on the machine under `$suggestedExecRoots`,
which the broker never reads; the first ceiling already holds the folders of the CLI's own Node and
`dist`, so a skill script and `neuralis request` run without a grant), `read` (the default) and `--write` for the data the command
touches. An agent asks by running the command with a filled-in `reason` and telling the user
what was refused; it never edits the ceiling file.

## Stdio MCP servers on a device

A stdio MCP server an agent's owner activates onto a device runs there through the broker,
one command line (never a shell), under the same spawn plan as the owner's own shell on that
machine. Before its first start the device's owner approves that exact command ON THE DEVICE;
the device computes its identity (program, arguments, start folder, every non-secret env entry
with its value, the secret env NAMES) and any change asks again. One approval covers every
server id with the same command, arguments, folder and env, and another member's run of it too
(sandboxed, only in a folder opened to them with `--others exec`).

```bash
neuralis device status                          # "MCP commands waiting": each in full, its id, whose run, ×count
neuralis device grant --mcp ID [--device ID]    # approve that one waiting command, exactly as status showed it
neuralis device grant --mcp ID_OR_HASH --revoke # take an approval back; a running copy ends at once
neuralis device grant --mcp-standing [--device ID] [--revoke]  # start YOUR OWN runs from that pairing's host without asking
```

- `status` prints, under each waiting command, how it starts and what the yes allows on this
  machine: in the sandbox, the command may run that program and read that folder, plus the
  folders you allow this workspace (one allowed later joins at the server's next start); a row marked WITHOUT the sandbox (your own start from the
  browser, on a pairing you allowed with `--unconfined`) runs as you once approved — that approval
  also covers the sandboxed start, never the reverse, and the standing approval never starts one
  without the sandbox. Another member's run starts only sandboxed in a folder you opened to
  others. On Windows a launcher such as `npx.cmd` starts through PowerShell, and its folder
  (read and run, inside the sandbox) is named in the row; an argument holding a character
  `cmd.exe` re-reads (`% ! ^ & | < > "`, a line break) is refused — start the program directly.
  The approval binds the command line, not the files it runs, what `npx -y` downloads or which
  program `PATH` finds.
- Approval alone opens that program and start folder for that one command (no `exec` root,
  nothing for the shell or another command). A sandboxed command you approved and run yourself
  also reads, and runs programs from, the folders you allowed that pairing, attached as a source
  or not — never to write, never under the standing approval, never for another member's run. A
  running one stops within 30 s when you take such a folder back or remove its approval; taking
  only its START folder back does not stop it — remove its approval.
- A command that ended by itself or never connected is listed by `status` on its `stopped` lines ("N MCP server(s) stopped by
  themselves") with its last output (a secret value it printed as it is shows as `[secret:NAME]`); that row
  stays on the machine and the agent never gets the text. The row goes when the command starts
  again, and after 7 days.
- The standing approval is off by default, per pairing, and never covers another member's run or
  a command an agent activated: anything acting with your sign-in can otherwise bind any
  command here, and it starts again at every later conversation. Every start under it is a
  logged `auto` row with the full command.
- Waiting commands are rows of the same request log as folder asks, each kind with its own half
  of the 200-row cap; `grant --mcp` clears its row, and the host withdraws a row itself when the
  server that asked is removed.
- On a sandboxed WSL device a Windows `.exe` started from Linux does not start (the sandbox
  refuses the interop launcher); run such a server on the Windows side paired as its own
  device.

## Background host shells

`execute background:true` on a folder on a device starts a detached run on that device, bounded by
the ceiling's `maxDetachedLifetimeMs` (absent or 0 = denied, and the denial says so). The
platform polls it over the link, keeps the authoritative copy of its output, and reports back
when it ends — including after an image rebuild, because the device survives one and the
platform re-attaches at boot. A broker restart does end every detached run, which is why
`install` refuses to restart while one is running, and why a rebuild the agent starts from chat
must fit under the lifetime limit.

## For an agent

Treat this page as the explanation you give a person, not as a checklist to satisfy
yourself. Pairing and the ceiling are theirs, on their machine; the deployment is what you are
running inside.
