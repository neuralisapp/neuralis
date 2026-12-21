[![The Neuralis workspace: a person asks an agent to turn launch notes into a launch hub (click for the full video)](https://docs.neuralisapp.com/img/readme/neuralis-hero.gif)](https://neuralisapp.com/media/hero-desktop.mp4)

**Neuralis — the self-hosted AI operating system for your team and agents.**

Build a campaign dashboard with an agent, then use it together in a shared project. Neuralis is a self-hosted, multi-agent and multiplayer AI platform built around one package protocol: people and agents work in shared projects, on infrastructure you control.

[Website](https://neuralisapp.com) · [Documentation](https://docs.neuralisapp.com) · [Interactive demo](https://neuralisapp.com/demo?story=campaign-report) · [Watch the film](https://www.youtube.com/watch?v=yzsJvKtSxm4) · [Releases](https://github.com/neuralisapp/neuralis/releases) · [Docker Hub](https://hub.docker.com/r/neuralisapp/neuralis) · [npm](https://www.npmjs.com/package/neuralis)

Runs on Linux and Windows (WSL2) with Docker, from source on Linux and macOS, or as a desktop app on Windows, Linux and macOS (preview) · [Source-available under FSL-1.1-ALv2](https://docs.neuralisapp.com/enterprise/licensing) · Apache-2.0 package contract

Install on Linux or WSL2 with Docker (every other install and what it needs: [Requirements](#requirements)):

```bash
curl -fsSL https://neuralisapp.com/install.sh | sh
```

Then connect a model from the model picker's Connect button or in Admin → Credentials: your ChatGPT subscription (Connect with ChatGPT, for Codex models), a provider API key, or a local model server such as Ollama.

## What you get

- **People and agents in one project.** A project is shared by its people and its agents: members join with a role, and its agents, conversations, sources and packages belong to the project. ([Core concepts](https://docs.neuralisapp.com/getting-started/core-concepts#project))
- **An agent holds a seat.** It works under the same roles as the people: the grants that decide what a person sees also decide which tools, skills and files the agent's model is told about. ([Roles](https://docs.neuralisapp.com/enterprise/roles))
- **One workspace of apps.** Chat, Calendar, Terminal, Files, Admin and Machine. A package adds its own app through the same contract, as a widget, a dock entry or a chat card. ([Workspace](https://docs.neuralisapp.com/getting-started/workspace))
- **Scheduled work.** A workflow (beta) fires an agent's instruction on a timezone-aware schedule, from a webhook, from a channel message or on demand. ([Workflows](https://docs.neuralisapp.com/agent-core/workflows))
- **One filesystem over your sources.** Each project gets one URI-addressed filesystem over all its sources. Indexing and keyword search need no embedding model. ([Brain core](https://docs.neuralisapp.com/brain-core))
- **A virtual desktop.** Every user can have a persistent Linux desktop in its own container, streamed into the workspace; agents drive a real Chromium, the whole desktop and a shell in it. ([Machine core](https://docs.neuralisapp.com/machine-core))
- **The models you choose.** Anthropic, OpenAI, Google Gemini, xAI Grok, DeepSeek, Moonshot Kimi, Alibaba Qwen and MiniMax through one provider layer, and any Ollama-native or OpenAI-compatible server as a custom endpoint. ([Providers and models](https://docs.neuralisapp.com/agent-core/providers-and-models))
- **MCP in both directions.** The host is itself an MCP server for Claude Desktop, Cursor, VS Code, ChatGPT or any MCP client, and agents connect out to MCP servers set up for one agent, one member or a whole project, with the member's own account or, for an agent or a project, a shared one (a project-wide server or a shared account needs `mcp.manage`). ([MCP access](https://docs.neuralisapp.com/enterprise/mcp-access))
- **Your own computers.** A member's laptop, or the server itself, pairs with a host as a device and lends it folders as sources, a shell and terminals. ([Devices](https://docs.neuralisapp.com/getting-started/devices))
- **One package protocol.** Every capability is a package on one contract, and the built-in apps use the same contract an outside developer does. Skills in the agentskills.io `SKILL.md` layout load without edits. ([Package system](https://docs.neuralisapp.com/package-system))

## Requirements

**Recommended:** the Docker install, on Linux or Windows with WSL2.

| Install | Tested on | You need |
|---|---|---|
| Docker image | Linux, Windows with WSL2 | Docker Engine with Compose v2 ([install guide](https://docs.docker.com/engine/install/)): `docker compose version` answers and your user reaches the daemon without sudo (`docker info`). Nothing else — setup runs from the image. The installer also writes the `neuralis` command: `~/.local/bin/neuralis`, or `@neuralis/cli` through npm where Node.js 22.22 or newer can install it globally. |
| npm (`npm create neuralis`) | Linux, Windows with WSL2 | The same Docker, plus Node.js 26 or newer and, on Linux, python3, make and a C++ compiler for the terminal's native module (Debian/Ubuntu: `sudo apt install build-essential python3`). |
| Native, from a clone (no Docker) | Linux, macOS | git, Node.js 26 or newer and, on Linux, python3, make and a C++ compiler; on macOS the terminal's native module ships prebuilt. Vector store: setup downloads and starts Qdrant on Linux, connects to a Qdrant you run, or runs in-memory only. |
| Desktop app | Windows 11 x64, Linux x64 | Nothing else: the app carries Node.js, the host and its vector store ([desktop app](https://docs.neuralisapp.com/getting-started/desktop-app)). Installers for Windows 11 x64, Linux x64 and arm64 (AppImage, deb) and macOS (a preview, untested: an unsigned Intel build). The Windows installer is signed by Eszes LLC, and every program it installs is signed — Neuralis's own by Eszes LLC, the bundled Node.js and Microsoft components by their publishers. SmartScreen may still ask on the first downloads. Docker is optional: for the virtual desktop, or to keep the vectors in Docker. Neuralis' own skills run on Node; a bash-script skill (an imported agentskills.io bundle) still needs Git for Windows on a Windows device, and so does installing a package from a git address when the host itself runs on Windows (the install says so when it finds none). |

Ubuntu's own `nodejs` package is older than 26: install 26 from NodeSource or with `sudo snap install node --classic --channel=26`. Natively on Windows the desktop app runs; its shell sandbox is still pending verification there, so until it proves itself on a machine that computer runs only its owner's own commands, started without the sandbox on a pairing the owner approved there. The release checks of the published version pass on Linux (Docker and native) and, for the native host from a clone, on macOS (Apple silicon and Intel).

## Quick start

### Docker (recommended)

The one-line installer above checks Docker, creates `~/.neuralis` and `~/neuralis`, runs setup from the image in your terminal, offers to start Neuralis and installs the `neuralis` command for every later operator step. Node.js is not needed. To read the script first: `curl -fsSLO https://neuralisapp.com/install.sh && sh install.sh`. The manual form, which is what the installer runs:

```bash
NEURALIS_TAG=latest   # or a release tag: https://hub.docker.com/r/neuralisapp/neuralis/tags
mkdir -p ~/.neuralis ~/neuralis && cd ~/neuralis
docker run -it --rm --user "$(id -u):$(id -g)" \
  -v /var/run/docker.sock:/var/run/docker.sock --group-add "$(stat -c %g /var/run/docker.sock)" \
  -v "$HOME/.neuralis:/.neuralis" -e NEURALIS_HOST_HOME="$HOME/.neuralis" \
  -v "$PWD:$PWD" \
  neuralisapp/neuralis:"$NEURALIS_TAG" node bin/neuralis.mjs setup --output "$PWD"
docker compose up -d
```

Setup asks for the owner account (the password twice) and the address users reach Neuralis on. It writes the session secret, the data folders, the first owner account and a `docker-compose.yml` (with the app's seccomp profile, `seccomp-private-tmp.json`, beside it) into that folder, and records the exact release it ran from in `.env` (`NEURALIS_IMAGE_TAG`), so the stack never runs a moving tag. Neuralis then answers on http://localhost:3100 with Qdrant beside it; sign in with the owner account setup created. Provider keys, embedding and local model servers are added in the app afterwards; `setup --advanced` asks every question instead.

### npm project

The same install as an npm project pinned to one exact release, with every operator command as `npx neuralis <command>`:

```bash
npm create neuralis my-neuralis   # an install folder pinned to one exact release
cd my-neuralis
npx neuralis setup                # data folders, secret, first owner, docker-compose.yml
docker compose up -d
```

### Desktop app and native host

Without Docker, the same host runs on the machine itself, supervised by `neuralis up`. The [desktop app](https://docs.neuralisapp.com/getting-started/desktop-app) ships the host with Node.js and Qdrant and starts it that way, on the same data home as a Docker install (`~/.neuralis`), listening only on `127.0.0.1`. The Docker stack and the desktop host never run on one data home together: whichever starts second refuses and names the holder. [Platforms](https://docs.neuralisapp.com/getting-started/platforms) lists what differs per OS.

### Next steps

[First run](https://docs.neuralisapp.com/getting-started/first-run) covers the first steps in the workspace. The [installation guide](https://docs.neuralisapp.com/getting-started/installation) covers other topologies and [what to do if something fails](https://docs.neuralisapp.com/getting-started/installation#if-something-fails), and [updating](https://docs.neuralisapp.com/getting-started/updating) moves each kind of install to a new release.

![A configured Neuralis workspace with Calendar and Chat open](https://docs.neuralisapp.com/img/getting-started/workspace-1.webp)

*A configured installation with Calendar and Chat beside each other. The workspace, agent choices and installed packages reflect this installation.*

## How it fits together

The host supplies sign-in, project membership, roles, limits, the workspace shell and generic package routing. The product capabilities belong to packages:

- **[Agent core](https://docs.neuralisapp.com/agent-core)** runs agents across multiple model providers, with durable conversations, skills, delegation, approvals, workflows, scheduling, messaging channels and the terminal.
- **[Brain core](https://docs.neuralisapp.com/brain-core)** provides the shared URI-addressed filesystem, memory and search. Connectors bring sources into the filesystem, with scope and path policies governing what each caller can read or change.
- **[Admin](https://docs.neuralisapp.com/admin)** provides project and platform administration: members, roles, credentials, configuration, usage, audit and health.
- **[Machine core](https://docs.neuralisapp.com/machine-core)** provides a Linux virtual desktop that people can view and authorized agents can drive. Machines require a Docker engine.

A package declares what it contributes: skills, instructions, rules, agents, workflows, tools, routes, connectors and App surfaces. One installer, `neuralis package install`, takes a package from a registry, a folder, an archive, a git repository or a plugin catalogue, for the whole platform, one project, one member or one agent; a folder in a project's `_packages/` and markdown found in an attached host folder need no install at all. A package's trust comes from how it arrived, never from its own manifest: code built into the image or installed platform-wide runs in the host (an install only once approved and the host restarts), code installed for a project, a member or an agent runs in a confined runner (Linux hosts), and no other package runs code in the host process. What a team already wrote for another AI tool loads as it is: a repository's `.claude/`, `.cursor/` or `.github/` folder contributes its markdown, and the MCP servers it defines arrive as offers, off until adopted; imported hooks never run. The host is a package too, of markdown only: its operator skill, `neuralis-operations`, can be activated by anyone holding the `platform.config` feature and stays hidden from everyone else. ([Package system](https://docs.neuralisapp.com/package-system) · [Source packages](https://docs.neuralisapp.com/package-system/source-packages))

![The Files application with its source tree and Sources controls](https://docs.neuralisapp.com/img/packages/brain-core-files-1.webp)

*Files and Sources in a configured workspace. Source attachment and path policies determine which content a person or agent can reach.*

## Security and governance

- **Deny by default.** Every request, from a person, an agent, a skill script, a scheduled run or an MCP client, passes the same six deny-by-default layers. ([Security model](https://docs.neuralisapp.com/enterprise/security))
- **Four scopes.** Platform, project, user and agent run through the whole system. Credentials use all four and stay in the encrypted credential store, never in workspace files or agent instructions.
- **Per path.** Read, write and exec are decided per caller and per path, by the same evaluator at the route, the UI, the shell and the vector index. ([URI policies](https://docs.neuralisapp.com/package-system/uri-policies))
- **Spend limits.** USD caps are set per project, role, user and agent, on daily, weekly or monthly windows, and checked before every step of a turn. ([Limits](https://docs.neuralisapp.com/enterprise/multi-tenancy#per-project-limits))
- **Audit.** An append-only audit log records logins, credential use, rule edits and every shell command.
- **Sign-in.** Email and password; people join by a one-time invite link bound to their email and role. OIDC and SAML single sign-on are not available.
- **Confined shells.** Confined shells depend on a Linux kernel with Landlock support. A native host started from a clone uses the `nrs-sandboxer` helper `neuralis start` finds and proves (`NEURALIS_LANDLOCK_SANDBOXER`, else `/usr/local/bin` or `~/.local/bin`, where `neuralis device install` places it); without one, those shells stay refused. Each member's confined command gets its own temp folder per project as `$TMPDIR`; where the kernel allows a private mount namespace (the generated compose file names a seccomp profile — Docker's default plus three argument-filtered rules — beside it), that folder is the command's `/tmp`, otherwise `/tmp` stays shared. A paired device runs anyone else's commands only inside its operating system's sandbox, once that sandbox has proven itself on the machine. ([Devices](https://docs.neuralisapp.com/getting-started/devices))

Review the [security model](https://docs.neuralisapp.com/enterprise/security) and the [deployment guide](https://docs.neuralisapp.com/enterprise/deployment) before choosing a topology. To report a vulnerability, see the [security policy](https://github.com/neuralisapp/neuralis/blob/main/SECURITY.md).

## Documentation

| You want to… | Read |
|---|---|
| Take the first steps in a new workspace | [First run](https://docs.neuralisapp.com/getting-started/first-run) · [Workspace guide](https://docs.neuralisapp.com/getting-started/workspace) |
| Run Neuralis for a team | [Deployment](https://docs.neuralisapp.com/enterprise/deployment) · [Updating](https://docs.neuralisapp.com/getting-started/updating) |
| Work from your own machine, or start Claude Code or Codex with an agent's skills and tools | [`@neuralis/cli`](https://docs.neuralisapp.com/getting-started/cli) |
| Build a package | [Package authoring](https://docs.neuralisapp.com/package-system) |
| Read the host's code | [Workspace package bridge](https://github.com/neuralisapp/neuralis/tree/main/src/workspace/packages) · [Widget lifecycle](https://github.com/neuralisapp/neuralis/tree/main/src/workspace/widgets) · [Server package runtime](https://github.com/neuralisapp/neuralis/tree/main/src/server/packages) · [Package API](https://github.com/neuralisapp/neuralis/tree/main/src/app/api/packages) |
| Give the docs to an agent | [llms.txt](https://docs.neuralisapp.com/llms.txt) |

## Maturity

As of 2026-12-21. Scores measure development against documented promises and plans; labels also reflect recorded live use, CI and availability. See the [maturity method](https://docs.neuralisapp.com/getting-started/maturity).

| Subject | Level | Score | Main limitation |
|---|---|---|---|
| Package system | stable | 85 | A project or source package contributes no tools, routes or lifecycle code; those need an installed package. |
| Agent core | beta | 80 | Confined shells need a Linux host kernel with Landlock support; without it, lower-trust shells are refused rather than run unconfined. |
| Brain core | stable | 90 | Git remote operations use HTTPS only; SSH remotes are not supported. |
| Admin | stable | 85 | Admin adds no agent tools or slash commands; agents reach administration through its skills and the routes they wrap. |
| Machine core | stable | 90 | Machines need access to a Docker engine; without one the platform runs with no machines. |
| Host (neuralis) | stable | 90 | Sign-in is email and password; single sign-on (OIDC, SAML) is not available. |
| Install channels | beta | 70 | The beta is published; the Docker image channel's update (`neuralis update`) is live-verified, while npm and clone updates and all-channel non-localhost login remain unverified. Native ARM runtime acceptance is not recorded. |
| Desktop app | preview | 60 | The installers and the self-update have not been run from a published release on a clean machine yet. |
| Neuralis CLI | stable | 90 | On macOS the device service and the OS sandbox are built but not yet run on hardware; on Windows the sandbox is measured on one Windows 11 machine; until the sandbox proves itself on a machine, its device runs only its owner's own starts without the sandbox, on a pairing the owner approved there. |
| Devices | stable | 85 | Other members' commands run on a device only under its OS sandbox; that sandbox is proven on Linux and measured on one Windows 11 machine, while on macOS, or wherever it has not proved itself, a device runs only its owner's own starts without the sandbox, on a pairing the owner approved there. |
| Platform: Linux | experimental | 85 | No run on a standalone Linux host is recorded; the live-tested setup is Docker on WSL2. |
| Platform: Windows with WSL2 | stable | 90 | Use an in-distro Docker engine. |
| Platform: macOS | experimental | 50 | Neuralis has not been run on macOS so far. |
| Platform: Windows (native) | preview | 55 | The Windows shell sandbox is measured on one Windows 11 machine only, and skill scripts still need a bash, which does not run inside it yet. |
| Enterprise security and governance | stable | 90 | Give the host access plane only to a single trusted operator's machine. |
| Sign-in | stable | 85 | Single sign-on (OIDC, SAML) is not available; sign-in is email and password. |
| MCP | stable | 90 | Keep the MCP port private unless remote MCP clients are intended. |
| Workflows and scheduling | beta | 75 | Workflows run in a single process; a second replica would run every schedule twice. |
| Messaging channels | preview | 55 | Telegram and WhatsApp are the only messaging platforms. |
| Ecosystem import | stable | 85 | Imported content is markdown only: a foreign hook is counted but never runs, and a plugin's MCP servers arrive as offers, off until adopted, never started on their own. |
| Marketplace | preview | 65 | The marketplace is not publicly hosted; it runs as a local deployment only. |

## Community

[X](https://x.com/neuralis_app) · [Threads](https://www.threads.com/@neuralis_app) · [LinkedIn](https://www.linkedin.com/company/neuralis-app/) · [YouTube](https://www.youtube.com/@neuralis_app) · [GitHub Discussions](https://github.com/neuralisapp/neuralis/discussions)

## License

Neuralis uses FSL-1.1-ALv2, with each version converting to Apache-2.0 two years after it is first made available. The package-system contract layer is Apache-2.0. See [licensing](https://docs.neuralisapp.com/enterprise/licensing) for terms and the distinction between the platform and packages you build against its contract. Each image and the desktop app carry their third-party notices: `/usr/share/licenses/neuralis/`, `/neuralis/_runtime/` and `/usr/local/lib/neuralis-cli/` in this image, `/usr/share/doc/neuralis/` in the companion images, `resources/licenses/` in the desktop app, and `THIRD_PARTY_NOTICES.md` in the CLI's npm package. The source code of the components licensed under the GNU GPL or LGPL is available on request at team@neuralisapp.com for three years from the release date (the written offer in each notices file).
