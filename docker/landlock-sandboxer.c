// nrs-landlock-sandboxer — the OS-enforcement wrapper for the host/container
// execution planes.
//
// A tiny, dependency-free, musl-static helper that turns on a Landlock LSM
// filesystem sandbox (plus, optionally, a seccomp AF_UNIX denial and a mount
// mask) and then execve()s the real command inside it.
//
// WHO RUNS THROUGH IT. In the CONTAINER this is the wall builder for
// lower-trust agents; `server.unconfined` holders bypass it (bare spawn) —
// that bypass is deliberate and owner-decided. On the DEVICE PLANE there is NO
// bypass for anyone, owner included: every host exec and every host PTY is
// spawned through this helper, and if the helper is missing the broker answers
// 503 rather than spawning bare.
//
// WHAT LANDLOCK DOES *NOT* COVER — read this before trusting the sandbox.
// Landlock is a FILESYSTEM LSM. It governs open()/rename()/etc. It does NOT
// govern connect() on a pathname AF_UNIX socket. Measured on the shipped helper
// with /run granted NOWHERE and the path built from character codes:
//     open("/run/docker.sock")    -> DENIED (EACCES)
//     connect("/run/docker.sock") -> ALLOWED, HTTP/1.0 200 OK
//     read("/etc/shadow")         -> DENIED (control: the sandbox was live)
// Docker is the least important member of that class: the systemd USER BUS
// (/run/user/<uid>/bus) is reachable the same way, and a StartTransientUnit on
// it spawns an unconfined process as the operator on every Linux host.
//
// ABI matrix, so nobody re-derives it: ABI 4 = LANDLOCK_ACCESS_NET_* is TCP
// bind/connect ONLY; ABI 6 covers ABSTRACT sockets only; the pathname-unix
// right (LANDLOCK_ACCESS_FS_RESOLVE_UNIX, the unix_find hook) lands in ABI 9 /
// kernel ~7.1. At v7.0 security/landlock/fs.c has no unix hook at all, and no
// deployable LTS (6.8 / 6.12 / 6.18 = ABI 7) has it. The in-kernel fix exists
// and is unreachable, which is why --deny-unix-sockets (seccomp) exists below.
// When ABI 9 IS deployable this becomes a one-constant change: define
// LANDLOCK_ACCESS_FS_RESOLVE_UNIX and add it to the handled set + an add_path
// branch. Do NOT raise TARGET_ABI to 9 before then — it would exclude every
// current LTS and ship a plane nobody can run.
//
// Contract (argv):
//   sandboxer --selftest
//       Proves BOTH enforcement layers, each in the way it can actually be
//       proven: the seccomp filter is installed in a FORKED CHILD (a filter is
//       irreversible, so an in-process check would poison the rest of the run)
//       and asserted allow/deny row by row; the Landlock ruleset is then
//       applied here and proven deny-outside / allow-inside.
//       Exit 0 = Landlock usable at target ABI AND the seccomp filter enforces.
//   sandboxer [--ro PATH]... [--rw PATH]... [--ro-opt PATH]... [--rw-opt PATH]...
//             [--mask PATH]... [--deny-unix-sockets] [--deny-inet-sockets]
//             [--no-tmp-baseline] [--deny-foreign-signals]
//             [--private-tmp DIR] [--deny-namespaces] -- CMD [ARG...]
//       read+exec on each --ro PATH, read+write on each --rw PATH, PLUS the
//       fixed system baseline (below), then execve(CMD, ARG...).
//       --deny-inet-sockets, --no-tmp-baseline and --deny-foreign-signals are
//       the PACKAGE RUNNER's flags only (its caller is the runner supervisor):
//       the first turns the socket(2) arm into an allow-list (AF_NETLINK only —
//       no AF_INET/AF_INET6, no AF_UNIX; socketpair(2) stays unfiltered, so the
//       host channel still works), the second leaves /tmp out of the read
//       baseline, the third lets the confined process signal only ITSELF (see
//       apply_signal_seccomp). Without them the shell and terminal baseline is
//       byte-identical — do not make any of them a default. A missing
//       --ro/--rw PATH is fatal (EXIT_SETUP). The -opt forms are the
//       path-precise cover of a policy-mixed source: a missing entry is
//       skipped, and the final component is opened O_NOFOLLOW — a symlink entry
//       is skipped, never granted through (an O_PATH open FOLLOWS a link, and
//       the rule would land on its target). At most MAX_ROOTS_PER_CLASS
//       read-class and as many write-class roots.
//       --private-tmp DIR binds DIR (owned by the caller, mode 0700, not a
//       symlink, not also a --ro/--rw root) on /tmp inside a fresh user+mount
//       namespace, grants /tmp read+write and sets TMPDIR/TMP/TEMP=/tmp: the
//       command sees only its level's temp folder there. The caller passes it
//       ONLY after a boot `--probe-private-tmp` printed `on`; a failure here is
//       EXIT_SETUP, never a silent run on the shared /tmp. A cwd strictly below
//       /tmp is refused (EXIT_USAGE) — the bind would hide it. Exclusive with
//       --no-tmp-baseline.
//   --deny-namespaces (a flag of its own, with or without --private-tmp)
//       stacks a filter refusing unshare/setns/mount/umount2 with EPERM. Every
//       CONTAINER spawn passes it (shell, terminal, package runner), so no
//       command keeps the app profile's namespace reach and none can leave or
//       redo a bind; a native host and a device never pass it.
//   sandboxer --probe-private-tmp
//       Forks a child that enters the namespace and binds a fixture folder on
//       /tmp; prints ONE line — `on` (exit 0) or `off: <reason>` (exit 1), the
//       reason from a fixed list (unshare-refused, idmap-refused,
//       mount-refused, probe-failed), never errno text or a path.
//
// Exit codes (distinct, so the caller can tell WHY it failed):
//   EXIT_ABI_UNSUPPORTED (91) — Landlock absent or ABI < target (fail-closed).
//   EXIT_USAGE           (92) — bad argv.
//   EXIT_SETUP           (93) — a Landlock/seccomp syscall failed unexpectedly.
//   EXIT_EXEC            (94) — execve failed (command not found, etc).
//   EXIT_SECCOMP         (95) — --selftest only: the seccomp filter could not
//                               be installed, or it did not enforce (a denial
//                               row passed, or an allow row was refused). The
//                               image build FAILS on this; 91 stays tolerated.
//   (a successful run never returns — it becomes the command via execve.)
//
// The system baseline (C3 of the validated plan) is applied HERE, not by the
// caller: without a read+exec baseline the sandboxed bash cannot even read its
// own binary, the dynamic linker, coreutils, or /etc — the ruleset is
// deny-everything-not-listed.

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <sched.h>
#include <signal.h>
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

// The minimum Landlock ABI we require. ABI 3 (Linux 6.2+) gives us
// LANDLOCK_ACCESS_FS_TRUNCATE, which closes the `truncate()`/`O_TRUNC` write
// vector. Below this we fail closed for untrusted (the caller denies the shell).
#define TARGET_ABI 3

#define EXIT_ABI_UNSUPPORTED 91
#define EXIT_USAGE 92
#define EXIT_SETUP 93
#define EXIT_EXEC 94
#define EXIT_SECCOMP 95

// Defensive definitions so an older <linux/landlock.h> in the build image still
// compiles (the running kernel, not the header, governs availability).
#ifndef LANDLOCK_ACCESS_FS_REFER
#define LANDLOCK_ACCESS_FS_REFER (1ULL << 13)
#endif
#ifndef LANDLOCK_ACCESS_FS_TRUNCATE
#define LANDLOCK_ACCESS_FS_TRUNCATE (1ULL << 14)
#endif

// Read-ish (also grants directory listing + execute) — used for RO roots and
// the whole system baseline.
#define ACCESS_FS_READ                                                         \
  (LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE |                  \
   LANDLOCK_ACCESS_FS_READ_DIR)

// Write-ish — the full mutation set up to ABI 3 (REFER + TRUNCATE included).
#define ACCESS_FS_WRITE                                                        \
  (LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_REMOVE_DIR |             \
   LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_MAKE_CHAR |            \
   LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG |               \
   LANDLOCK_ACCESS_FS_MAKE_SOCK | LANDLOCK_ACCESS_FS_MAKE_FIFO |             \
   LANDLOCK_ACCESS_FS_MAKE_BLOCK | LANDLOCK_ACCESS_FS_MAKE_SYM |             \
   LANDLOCK_ACCESS_FS_REFER | LANDLOCK_ACCESS_FS_TRUNCATE)

// Directory-only bits. A regular file cannot be granted these (the kernel
// returns EINVAL), so we mask them off when a rule targets a non-directory.
#define ACCESS_FS_DIR_ONLY                                                     \
  (LANDLOCK_ACCESS_FS_READ_DIR | LANDLOCK_ACCESS_FS_REMOVE_DIR |              \
   LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_MAKE_CHAR |           \
   LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG |              \
   LANDLOCK_ACCESS_FS_MAKE_SOCK | LANDLOCK_ACCESS_FS_MAKE_FIFO |            \
   LANDLOCK_ACCESS_FS_MAKE_BLOCK | LANDLOCK_ACCESS_FS_MAKE_SYM |            \
   LANDLOCK_ACCESS_FS_REFER)

#define ACCESS_FS_ALL (ACCESS_FS_READ | ACCESS_FS_WRITE)

// Per-call root classes. BEST_EFFORT = the system baseline (a missing path is
// skipped); REQUIRED = --ro/--rw (a missing path is fatal); OPTIONAL =
// --ro-opt/--rw-opt (missing skipped, symlink never followed).
#define ROOT_BEST_EFFORT 0
#define ROOT_REQUIRED 1
#define ROOT_OPTIONAL 2

// Ceiling per class (read-class = --ro + --ro-opt, write-class = --rw +
// --rw-opt), on the heap. The caller's own ceiling on derived roots is 4096;
// the headroom covers the required roots and the read-only extras beside it.
#define MAX_ROOTS_PER_CLASS 8192

struct root_arg {
  const char *path;
  int mode;
};

static inline int ll_create_ruleset(const struct landlock_ruleset_attr *attr,
                                    size_t size, __u32 flags) {
  return (int)syscall(__NR_landlock_create_ruleset, attr, size, flags);
}
static inline int ll_add_rule(int ruleset_fd, enum landlock_rule_type type,
                              const void *attr, __u32 flags) {
  return (int)syscall(__NR_landlock_add_rule, ruleset_fd, type, attr, flags);
}
static inline int ll_restrict_self(int ruleset_fd, __u32 flags) {
  return (int)syscall(__NR_landlock_restrict_self, ruleset_fd, flags);
}

// The fixed system read+exec baseline (C3). Missing paths are skipped silently
// (not every image has every dir); a path that exists but fails to add is fatal.
static const char *const BASELINE_RO[] = {
    "/bin",      "/sbin",         "/usr",     "/lib",  "/lib64",
    "/usr/lib",  "/usr/local",    "/etc",     "/opt",  "/proc/self",
    "/sys/kernel/mm/transparent_hugepage", "/tmp",    NULL,
};

// Dev nodes agents legitimately read/write; kept in sync with DEV_ALLOWANCES
// in shellUriPolicyGate.ts. NOTE: /dev/stdin|stdout|stderr are deliberately
// ABSENT — they are /proc/self/fd/N symlinks (a pipe under Docker), so a
// Landlock path_beneath rule on them fails EBADFD. They need no rule anyway:
// the child inherits fds 0/1/2 already open, and Landlock gates open(), never
// writes to already-open descriptors.
static const char *const BASELINE_RW[] = {
    "/dev/null", "/dev/zero",    "/dev/full",   "/dev/random",
    "/dev/urandom", "/dev/tty",  NULL,
};

// Resolver configuration a confined process needs in order to have DNS AT ALL.
//
// `/etc` is already in the baseline, but Landlock evaluates the RESOLVED path,
// and on most modern systems `/etc/resolv.conf` is a symlink pointing OUT of
// `/etc`: systemd-resolved uses `/run/systemd/resolve/`, WSL2 uses
// `/mnt/wsl/`. So a confined shell reads `/etc/resolv.conf`, follows the link,
// and is denied — losing name resolution while raw sockets still work.
//
// The failure mode is what makes this worth a dedicated rule: nothing says
// "permission denied". `getaddrinfo` simply cannot find a nameserver, so tools
// report a network timeout. The live case was the `claude` CLI on WSL2
// answering "Failed to connect to api.anthropic.com: ETIMEOUT … Claude Code
// might not be available in your country" — a sandbox path denial wearing a
// geopolitics costume, on a host whose network was fine (a raw TCP connect to
// 1.1.1.1:443 succeeded from the same confined shell).
//
// These are read-only rules over resolver CONFIG FILES, not their parent
// directories. In particular, `/mnt/wsl` also contains Docker Desktop state;
// granting the directory just to reach `/mnt/wsl/resolv.conf` would be a broad
// and unrelated read grant. `add_path` skips a missing path silently, so
// listing the common target files is safe on every distro. The runtime
// `realpath` additionally covers a layout none of the literals anticipate.
static const char *const BASELINE_RESOLVER_RO[] = {
    "/run/systemd/resolve/resolv.conf",
    "/run/systemd/resolve/stub-resolv.conf",
    "/run/resolvconf/resolv.conf",
    "/run/NetworkManager/resolv.conf",
    "/mnt/wsl/resolv.conf",
    NULL,
};

// Add one path rule to the ruleset. `access` is masked to the ruleset's handled
// set and to file-vs-dir. A non-existent path is skipped (returns 0) unless
// `mode` is ROOT_REQUIRED; a ROOT_OPTIONAL symlink is skipped, never followed.
// Returns 0 on success/skip, -1 on a real failure.
static int add_path(int ruleset_fd, const char *path, uint64_t access,
                    uint64_t handled, int mode) {
  int fd = open(path, O_PATH | O_CLOEXEC | (mode == ROOT_OPTIONAL ? O_NOFOLLOW : 0));
  if (fd < 0) {
    if (mode != ROOT_REQUIRED &&
        (errno == ENOENT || errno == EACCES ||
         (mode == ROOT_OPTIONAL && errno == ENOTDIR)))
      return 0; // best-effort baseline entry / vanished optional root
    fprintf(stderr, "sandboxer: open(%s): %s\n", path, strerror(errno));
    return -1;
  }
  struct stat st;
  uint64_t allowed = access & handled;
  int have_stat = fstat(fd, &st) == 0;
  if (mode == ROOT_OPTIONAL && (!have_stat || S_ISLNK(st.st_mode))) {
    close(fd); // the link itself — granting it would mean nothing safe
    return 0;
  }
  if (have_stat && !S_ISDIR(st.st_mode))
    allowed &= ~ACCESS_FS_DIR_ONLY; // a file cannot carry dir-only rights
  struct landlock_path_beneath_attr pb = {
      .allowed_access = allowed,
      .parent_fd = fd,
  };
  int rc = ll_add_rule(ruleset_fd, LANDLOCK_RULE_PATH_BENEATH, &pb, 0);
  int saved = errno;
  close(fd);
  if (rc != 0) {
    fprintf(stderr, "sandboxer: add_rule(%s): %s\n", path, strerror(saved));
    return -1;
  }
  return 0;
}

// Probe the running kernel's Landlock ABI via the syscall (NOT securityfs — C6:
// on WSL2 securityfs was empty while the syscall returned 3). Returns the ABI
// integer, or -1 if Landlock is unavailable.
static int probe_abi(void) {
  int abi = ll_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
  return abi;
}

// ---------------------------------------------------------------------------
// Layer 3 — seccomp AF_UNIX denial.
//
// This is what actually closes the gap the file header describes. It works
// because socket(2)'s DOMAIN is a plain scalar in arg0: seccomp cannot
// dereference a pointer, so filtering connect(2) by socket PATH is impossible,
// but refusing to hand out an AF_UNIX socket at all is trivially expressible
// and closes ABSTRACT sockets in the same stroke (nothing else does).
//
// socketpair(2) is deliberately NOT filtered: it returns an already-connected
// pair that can never be pointed at somebody else's socket, and Node's
// child_process.fork() IPC needs it.
//
// io_uring is denied because it is a MEASURED bypass — its submission queue
// performs connect() without ever issuing the syscall the filter watches, so a
// socket-only filter reports green while staying wide open.
//
// THE ALTERNATE-ABI HOLE, and why the range check below is not optional.
// A cBPF filter sees `nr` as a plain integer, and on x86_64 the SAME kernel
// entry point accepts x32 syscall numbers — the ordinary number with bit 30
// set (`__X32_SYSCALL_BIT`, 0x40000000). Measured on the shipped helper before
// this guard: `socket(AF_UNIX)` -> EACCES, but `syscall(0x40000029, AF_UNIX,
// SOCK_STREAM, 0)` -> fd 3, connect("/var/run/docker.sock") -> CONNECTED; and
// `io_uring_setup(425)` -> EACCES while `syscall(0x400001a9, ...)` -> a working
// ring, which performs connect() without ever issuing a filtered syscall. Every
// per-syscall arm below was therefore reachable around. The guard is a RANGE
// rejection (`nr >= NRS_ALT_ABI_MIN`), not four x32 twins: twins would cost one
// more arm for every syscall ever added and would still leave RET_ALLOW
// reachable at any un-enumerated x32 number.
//
// It is placed IMMEDIATELY AFTER the `nr` load, which is the load-bearing
// detail: a cBPF jt/jf is an offset from the NEXT instruction, so inserting at
// index k shifts only jumps j with j < k <= target(j). Here k = 4, every jump
// below has j >= 4, and the one jump above it (instruction 1) targets index 3 —
// above the insertion. Every literal below stays byte-identical. "Helpfully"
// renumbering them is the silently-catastrophic error.
//
// The verdict is EACCES, not KILL_PROCESS (owner decision, 2026-08-18): the
// same filter now rides the LOCAL plane and an interactive terminal tab, and
// a silent SIGSYS kill of a member's tab is a capability degradation. Security
// value is identical — the syscall never reaches the kernel either way.
//
// KNOWN, ACCEPTED BREAKAGE (document it, do not "fix" it by relaxing): syslog
// (/dev/log), ssh-agent (SSH_AUTH_SOCK), X11 and D-Bus clients. DNS survives
// only while nsswitch resolves `hosts:` through files/dns — a `resolve` or
// `nscd` entry routes lookups over AF_UNIX and would break name resolution.
// ---------------------------------------------------------------------------

#if defined(__x86_64__)
#define NRS_AUDIT_ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define NRS_AUDIT_ARCH AUDIT_ARCH_AARCH64
#endif

#ifndef SECCOMP_RET_KILL_PROCESS
#define SECCOMP_RET_KILL_PROCESS 0x80000000U
#endif
#ifndef SECCOMP_RET_ERRNO
#define SECCOMP_RET_ERRNO 0x00050000U
#endif
#ifndef SECCOMP_RET_ALLOW
#define SECCOMP_RET_ALLOW 0x7fff0000U
#endif
#ifndef SECCOMP_RET_DATA
#define SECCOMP_RET_DATA 0x0000ffffU
#endif
#ifndef SECCOMP_SET_MODE_FILTER
#define SECCOMP_SET_MODE_FILTER 1
#endif
#ifndef __NR_io_uring_setup
#define __NR_io_uring_setup 425
#endif
#ifndef __NR_io_uring_enter
#define __NR_io_uring_enter 426
#endif
#ifndef __NR_io_uring_register
#define __NR_io_uring_register 427
#endif

// The lower bound of every ALTERNATE syscall numbering this filter refuses.
// x86_64: the x32 bit (__X32_SYSCALL_BIT). EVERY arch: a defensive upper bound
// on `nr` — no real syscall number comes close, so the arm is inert on arm64
// (one syscall table, all numbers < 600; its AArch32 compat tasks report a
// different arch token and are already killed at instruction 1). An inert guard
// that cannot misfire beats a conditional that can be forgotten, so it is
// UNCONDITIONAL — do not wrap it in an #ifdef.
#define NRS_ALT_ABI_MIN 0x40000000U

// Returns 0 on success, -1 on failure. FAILS CLOSED: an unknown architecture or
// a rejected filter is an error, never a silent pass-through — the caller turns
// that into EXIT_SETUP.
//
// `deny_inet` (--deny-inet-sockets): the SAME program with ONE instruction
// changed — arm 12 flips from "AF_UNIX => deny, else allow" to "AF_NETLINK =>
// allow, else deny". Every jump offset stays byte-identical (only jt/jf of
// arm 12 change, and both stay inside 13..14).
static int apply_seccomp(int deny_inet) {
#ifndef NRS_AUDIT_ARCH
  fprintf(stderr,
          "sandboxer: seccomp: unsupported architecture — refusing to run "
          "unfiltered\n");
  return -1;
#else
  struct sock_filter filter[] = {
      /*  0 */ BPF_STMT(BPF_LD | BPF_W | BPF_ABS,
                        offsetof(struct seccomp_data, arch)),
      /*  1 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, NRS_AUDIT_ARCH, 1, 0),
      /*  2 */ BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
      /*  3 */ BPF_STMT(BPF_LD | BPF_W | BPF_ABS,
                        offsetof(struct seccomp_data, nr)),
      // Alternate-ABI guard. JGE, not JSET: JSET tests bit 30 only, JGE tests
      // `nr >= 2^30`, catching a bit-31/negative `nr` at identical cost (cBPF
      // compares are unsigned). jt=0/jf=1 ⇒ fall through to the deny on a hit,
      // skip it otherwise. NOTHING below this line changes.
      /*  4 */ BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, NRS_ALT_ABI_MIN, 0, 1),
      /*  5 */ BPF_STMT(BPF_RET | BPF_K,
                        SECCOMP_RET_ERRNO | (EACCES & SECCOMP_RET_DATA)),
      /*  6 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_io_uring_setup, 7, 0),
      /*  7 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_io_uring_enter, 6, 0),
      /*  8 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_io_uring_register, 5, 0),
      /*  9 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socket, 1, 0),
      /* 10 */ BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
      /* 11 */ BPF_STMT(BPF_LD | BPF_W | BPF_ABS,
                        offsetof(struct seccomp_data, args[0])),
      /* 12 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_UNIX, 1, 0),
      /* 13 */ BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
      /* 14 */ BPF_STMT(BPF_RET | BPF_K,
                        SECCOMP_RET_ERRNO | (EACCES & SECCOMP_RET_DATA)),
  };
  if (deny_inet)
    filter[12] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K,
                                              AF_NETLINK, 0, 1);
  struct sock_fprog prog = {
      .len = (unsigned short)(sizeof(filter) / sizeof(filter[0])),
      .filter = filter,
  };
  // PR_SET_NO_NEW_PRIVS is already set by apply_sandbox() — seccomp's
  // precondition. Do not reorder those two.
  if (syscall(__NR_seccomp, SECCOMP_SET_MODE_FILTER, 0, &prog) == 0)
    return 0;
  if (errno == ENOSYS &&
      prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog, 0, 0) == 0)
    return 0;
  fprintf(stderr, "sandboxer: seccomp filter rejected: %s\n", strerror(errno));
  return -1;
#endif
}

// --deny-foreign-signals: a SECOND filter, stacked on apply_seccomp's (the
// kernel runs every installed filter and the strictest verdict wins), so the
// shell's program above stays byte-identical. The confined process shares the
// host's uid, and Landlock below ABI 6 does not scope signals: without this, a
// runner could kill(<host pid>), kill(0) or kill(-1) and take the host down.
//
// Every way to aim a signal at another process answers EPERM unless the target
// is `self` — this process's pid, fixed before exec (exec keeps the pid):
//   kill, tkill, tgkill, rt_sigqueueinfo, rt_tgsigqueueinfo, pidfd_open —
//     allowed only when arg0 (pid / tid / tgid) == self. tkill names a THREAD:
//     only the main thread (tid == pid) passes; musl's raise() and abort() run
//     on the thread that calls them, and a process-directed signal is handed to
//     the main thread first, so a healthy Node takes this arm only there.
//   pidfd_send_signal — always refused: the fd's target cannot be read here,
//     and pidfd_open of anything but self is refused above.
//   fcntl F_SETOWN — allowed for self or 0 (clear); F_SETOWN_EX and the
//     ioctls FIOSETOWN / SIOCSPGRP refused: an fd's owner receives SIGIO/SIGURG
//     from the kernel, the same reach as kill().
// A same-uid process can also be ended or starved WITHOUT a signal call — the
// kernel sends SIGXCPU/SIGKILL past a CPU limit someone else set — so the
// resource and scheduling writers answer EPERM unless they aim at self or 0
// (0 = the caller here, never a group):
//   prlimit64, sched_setaffinity, sched_setscheduler, sched_setparam,
//     sched_setattr — arg0 is the pid.
//   setpriority, ioprio_set — (which, who): only the PROCESS form, who ∈
//     {0, self}; a process group or a whole user is refused.
// Not listed, because the confinement already refuses them for a foreign
// process (measured): kcmp, move_pages, migrate_pages, process_vm_*,
// get_robust_list and ptrace (Landlock's ptrace scope), process_madvise,
// process_mrelease and pidfd_getfd (they need a pidfd, and pidfd_open of
// anything but self is refused above), setpgid (the kernel allows only self
// and its own children).
// The pid compare reads the LOW word of the argument: the kernel takes a pid as
// a C int, so that word alone names the target.
// What a confined process loses: signalling, re-limiting or re-scheduling any
// other process by pid, including children it spawned (their kill() is
// refused); its children inherit the filter and may signal only this process.
#if __BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__
#define NRS_ARG_LO(n) ((unsigned)offsetof(struct seccomp_data, args[n]))
#else
#define NRS_ARG_LO(n) ((unsigned)offsetof(struct seccomp_data, args[n]) + 4U)
#endif
#ifndef __NR_pidfd_send_signal
#define __NR_pidfd_send_signal 424
#endif
#ifndef __NR_pidfd_open
#define __NR_pidfd_open 434
#endif
#ifndef F_SETOWN_EX
#define F_SETOWN_EX 15
#endif
#ifndef FIOSETOWN
#define FIOSETOWN 0x8901
#endif
#ifndef SIOCSPGRP
#define SIOCSPGRP 0x8902
#endif
#define NRS_IOPRIO_WHO_PROCESS 1
static int apply_signal_seccomp(pid_t self) {
#ifndef NRS_AUDIT_ARCH
  (void)self;
  return -1;
#else
  const unsigned me = (unsigned)self;
  const unsigned eperm = SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA);
  struct sock_filter filter[] = {
      /*  0 */ BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
      /*  1 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, NRS_AUDIT_ARCH, 1, 0),
      /*  2 */ BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
      /*  3 */ BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
      /*  4 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_kill, 16, 0),
      /*  5 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_tkill, 15, 0),
      /*  6 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_tgkill, 14, 0),
      /*  7 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_rt_sigqueueinfo, 13, 0),
      /*  8 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_rt_tgsigqueueinfo, 12, 0),
      /*  9 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_pidfd_open, 11, 0),
      /* 10 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_pidfd_send_signal, 31, 0),
      /* 11 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_fcntl, 11, 0),
      /* 12 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_ioctl, 16, 0),
      /* 13 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_prlimit64, 24, 0),
      /* 14 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_sched_setaffinity, 23, 0),
      /* 15 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_sched_setscheduler, 22, 0),
      /* 16 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_sched_setparam, 21, 0),
      /* 17 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_sched_setattr, 20, 0),
      /* 18 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_setpriority, 13, 0),
      /* 19 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_ioprio_set, 14, 0),
      /* 20 */ BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
      // arg0 is the target pid / tid / tgid
      /* 21 */ BPF_STMT(BPF_LD | BPF_W | BPF_ABS, NRS_ARG_LO(0)),
      /* 22 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, me, 18, 19),
      // fcntl(fd, cmd, arg)
      /* 23 */ BPF_STMT(BPF_LD | BPF_W | BPF_ABS, NRS_ARG_LO(1)),
      /* 24 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, F_SETOWN_EX, 17, 0),
      /* 25 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, F_SETOWN, 0, 15),
      /* 26 */ BPF_STMT(BPF_LD | BPF_W | BPF_ABS, NRS_ARG_LO(2)),
      /* 27 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, me, 13, 0),
      /* 28 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 12, 13),
      // ioctl(fd, request, …)
      /* 29 */ BPF_STMT(BPF_LD | BPF_W | BPF_ABS, NRS_ARG_LO(1)),
      /* 30 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, FIOSETOWN, 11, 0),
      /* 31 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SIOCSPGRP, 10, 9),
      // setpriority(which, who, …) / ioprio_set(which, who, …): one process only
      /* 32 */ BPF_STMT(BPF_LD | BPF_W | BPF_ABS, NRS_ARG_LO(0)),
      /* 33 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, PRIO_PROCESS, 2, 8),
      /* 34 */ BPF_STMT(BPF_LD | BPF_W | BPF_ABS, NRS_ARG_LO(0)),
      /* 35 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, NRS_IOPRIO_WHO_PROCESS, 0, 6),
      /* 36 */ BPF_STMT(BPF_LD | BPF_W | BPF_ABS, NRS_ARG_LO(1)),
      /* 37 */ BPF_JUMP(BPF_JMP | BPF_JA, 1, 0, 0),
      // prlimit64 / sched_set*(pid, …): arg0 is the target, 0 = this process
      /* 38 */ BPF_STMT(BPF_LD | BPF_W | BPF_ABS, NRS_ARG_LO(0)),
      /* 39 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, me, 1, 0),
      /* 40 */ BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 0, 1),
      /* 41 */ BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
      /* 42 */ BPF_STMT(BPF_RET | BPF_K, eperm),
  };
  struct sock_fprog prog = {
      .len = (unsigned short)(sizeof(filter) / sizeof(filter[0])),
      .filter = filter,
  };
  if (syscall(__NR_seccomp, SECCOMP_SET_MODE_FILTER, 0, &prog) == 0)
    return 0;
  fprintf(stderr, "sandboxer: signal filter rejected: %s\n", strerror(errno));
  return -1;
#endif
}

// --deny-namespaces: a THIRD stacked filter, independent of --private-tmp.
// The app service runs under a seccomp profile that allows
// unshare(CLONE_NEWUSER|CLONE_NEWNS) and two mount flag words so THIS helper
// can bind the level's directory on /tmp; the confined command must not keep
// that reach, so after the helper's own calls unshare, setns, mount and
// umount2 answer EPERM — the surface the confined command had under Docker's
// default profile. Every container spawn passes it, bound or not; a native
// host and a device never do (nothing was widened there, and browsers and
// bubblewrap need user namespaces).
static int apply_namespace_seccomp(void) {
#ifndef NRS_AUDIT_ARCH
  return -1;
#else
  struct sock_filter filter[] = {
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, NRS_AUDIT_ARCH, 1, 0),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_unshare, 4, 0),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_setns, 3, 0),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_mount, 2, 0),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_umount2, 1, 0),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
  };
  struct sock_fprog prog = {
      .len = (unsigned short)(sizeof(filter) / sizeof(filter[0])),
      .filter = filter,
  };
  if (syscall(__NR_seccomp, SECCOMP_SET_MODE_FILTER, 0, &prog) == 0)
    return 0;
  fprintf(stderr, "sandboxer: namespace filter rejected: %s\n", strerror(errno));
  return -1;
#endif
}

// ---------------------------------------------------------------------------
// Layer 5 — per-spawn path masking. Ranked LAST and deliberately FAIL-SOFT.
//
// It is DEAD on stock Ubuntu 24.04+: the shipped unprivileged_userns AppArmor
// profile allows creating the namespace but then refuses the id maps, the
// mount and getattr on inherited descriptors — so the layer is probed in a
// throwaway child and never entered there. It is measured working on WSL2,
// which is exactly why it must not be the floor — a positive result there does
// not generalise. On a system unit the same effect is available natively via
// TemporaryFileSystem=/run + BindPaths=, which is where it belongs.
// ---------------------------------------------------------------------------
static int write_map(const char *path, const char *content) {
  int fd = open(path, O_WRONLY | O_CLOEXEC);
  if (fd < 0)
    return -1;
  ssize_t n = write(fd, content, strlen(content));
  close(fd);
  return n == (ssize_t)strlen(content) ? 0 : -1;
}

// Enter a user+mount namespace with the caller's own identity and private
// mounts. Returns 0, or -1 with a reason in `why` — and on -1 the caller is
// ALREADY inside a namespace it cannot leave.
static int enter_mask_namespace(uid_t uid, gid_t gid, const char **why) {
  if (unshare(CLONE_NEWUSER | CLONE_NEWNS) != 0) {
    *why = "unshare unavailable";
    return -1;
  }
  // IDENTITY map: the caller keeps its own uid/gid inside the namespace. The
  // capabilities unshare() granted are enough for the mounts below and are
  // dropped at the execve() of the command (a non-zero uid keeps none), so the
  // child runs as itself — never as namespace root, whose identity git and
  // every other "who am I" reader would report (a device commit authored
  // `root`). Never map the caller to 0 here.
  char buf[64];
  snprintf(buf, sizeof(buf), "%u %u 1", (unsigned)uid, (unsigned)uid);
  if (write_map("/proc/self/uid_map", buf) != 0) {
    *why = "uid map refused";
    return -1;
  }
  write_map("/proc/self/setgroups", "deny");
  snprintf(buf, sizeof(buf), "%u %u 1", (unsigned)gid, (unsigned)gid);
  if (write_map("/proc/self/gid_map", buf) != 0) {
    *why = "gid map refused";
    return -1;
  }
  if (mount(NULL, "/", NULL, MS_REC | MS_PRIVATE, NULL) != 0) {
    *why = "cannot privatise mounts";
    return -1;
  }
  return 0;
}

// A namespace that half-works is worse than none: Ubuntu 24.04+'s
// unprivileged_userns AppArmor profile lets unshare() succeed and then refuses
// the mounts, the id maps AND getattr on every inherited descriptor — the
// command runs as `nobody` and a Node child aborts at start on fstat(0) EACCES.
// So the namespace is tried in a throwaway child first; the real one is
// entered only when the child got all the way through.
static const char *const MASK_PROBE_WHY[] = {
    NULL, "unshare unavailable", "uid map refused", "gid map refused",
    "cannot privatise mounts", "inherited descriptors unreadable"};

// Returns NULL when the namespace works, else the reason it does not.
static const char *mask_namespace_refusal(uid_t uid, gid_t gid) {
  pid_t pid = fork();
  if (pid < 0)
    return "probe fork failed";
  if (pid == 0) {
    const char *why = NULL;
    if (enter_mask_namespace(uid, gid, &why) != 0) {
      for (int i = 1; i < 5; i++)
        if (strcmp(why, MASK_PROBE_WHY[i]) == 0)
          _exit(i);
      _exit(1);
    }
    struct stat st;
    // A CLOSED fd 0 is not the restriction (EBADF); an unreadable one is.
    _exit(fstat(STDIN_FILENO, &st) == 0 || errno == EBADF ? 0 : 5);
  }
  int status = 0;
  while (waitpid(pid, &status, 0) < 0)
    if (errno != EINTR)
      return "probe lost";
  if (!WIFEXITED(status))
    return "probe died";
  int code = WEXITSTATUS(status);
  if (code == 0)
    return NULL;
  return code < 6 ? MASK_PROBE_WHY[code] : "probe failed";
}

// --private-tmp: bind the level's directory on /tmp, so the confined command
// sees only its own temp files at the literal path. The directory was opened
// and checked BEFORE the namespace (`tmp_fd`); an fd of the OLD mount
// namespace cannot be a bind source (EINVAL), so the path is opened again here
// — O_NOFOLLOW — and must be the SAME inode, which closes a swap in between.
// Re-enters /tmp when the process started there: a cwd keeps the OLD inode,
// and `ls .` would answer Permission denied while `ls /tmp` works. Any failure
// is EXIT_SETUP — after a boot verdict of `on` the command never runs on the
// shared /tmp instead.
static int bind_dir_on_tmp(const char *dir, int tmp_fd) {
  struct stat before, now;
  int fd = open(dir, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (fd < 0 || fstat(tmp_fd, &before) != 0 || fstat(fd, &now) != 0 ||
      before.st_dev != now.st_dev || before.st_ino != now.st_ino) {
    if (fd >= 0)
      close(fd);
    errno = ESTALE;
    return -1;
  }
  char src[64];
  snprintf(src, sizeof(src), "/proc/self/fd/%d", fd);
  int rc = mount(src, "/tmp", NULL, MS_BIND, NULL);
  int saved = errno;
  close(fd);
  errno = saved;
  return rc;
}

static void bind_private_tmp(const char *dir, int tmp_fd, int cwd_at_tmp) {
  if (bind_dir_on_tmp(dir, tmp_fd) != 0) {
    fprintf(stderr, "sandboxer: private-tmp: bind refused (%s)\n", strerror(errno));
    _exit(EXIT_SETUP);
  }
  close(tmp_fd);
  if (cwd_at_tmp && chdir("/tmp") != 0) {
    fprintf(stderr, "sandboxer: private-tmp: cannot re-enter /tmp (%s)\n", strerror(errno));
    _exit(EXIT_SETUP);
  }
}

// Masking is best-effort by design; --private-tmp (`tmp_fd` >= 0) is not.
// Without masks (the container) the namespace is entered directly: the boot
// probe (--probe-private-tmp) is the throwaway child that proved it, and a
// refusal here exits EXIT_SETUP before the command runs.
static void apply_mounts(const char *const *masks, int mask_count, const char *tmp_dir, int tmp_fd,
                         int cwd_at_tmp) {
  if (mask_count <= 0 && tmp_fd < 0)
    return;
  uid_t uid = getuid();
  gid_t gid = getgid();
  if (mask_count > 0) {
    const char *refused = mask_namespace_refusal(uid, gid);
    if (refused && tmp_fd >= 0) {
      fprintf(stderr, "sandboxer: private-tmp: %s\n", refused);
      _exit(EXIT_SETUP);
    }
    if (refused) {
      fprintf(stderr, "sandboxer: mask: %s — skipping, relying on seccomp + the "
                      "service account\n", refused);
      return;
    }
  }
  const char *why = NULL;
  if (enter_mask_namespace(uid, gid, &why) != 0) {
    // With masks the probe passed, so this is a race and we are already inside
    // a namespace we cannot leave — running the command here is the stranded
    // state the probe exists to prevent. With --private-tmp alone the boot
    // verdict said `on`; the same exit.
    if (mask_count > 0)
      fprintf(stderr, "sandboxer: mask: %s after a passed probe (%s)\n", why, strerror(errno));
    else
      fprintf(stderr, "sandboxer: private-tmp: %s (%s)\n", why, strerror(errno));
    _exit(EXIT_SETUP);
  }
  if (tmp_fd >= 0)
    bind_private_tmp(tmp_dir, tmp_fd, cwd_at_tmp);
  for (int i = 0; i < mask_count; i++) {
    struct stat st;
    if (stat(masks[i], &st) != 0)
      continue; // nothing there to hide
    int rc;
    if (S_ISDIR(st.st_mode)) {
      rc = mount("tmpfs", masks[i], "tmpfs",
                 MS_RDONLY | MS_NOSUID | MS_NODEV | MS_NOEXEC, "size=0k");
    } else {
      // A socket or regular file cannot carry a tmpfs; shadow it with an inert
      // node so connect() fails ENOTSOCK instead of reaching the daemon.
      rc = mount("/dev/null", masks[i], NULL, MS_BIND, NULL);
    }
    if (rc != 0)
      fprintf(stderr, "sandboxer: mask(%s): %s\n", masks[i], strerror(errno));
  }
}

// Build the ruleset with the baseline + the given RO/RW roots, then
// landlock_restrict_self. Returns 0 on success, -1 on setup failure.
static int apply_sandbox(const struct root_arg *ro_roots, int ro_count,
                         const struct root_arg *rw_roots, int rw_count,
                         int no_tmp) {
  uint64_t handled = ACCESS_FS_ALL;
  struct landlock_ruleset_attr attr = {.handled_access_fs = handled};
  int ruleset_fd = ll_create_ruleset(&attr, sizeof(attr), 0);
  if (ruleset_fd < 0) {
    fprintf(stderr, "sandboxer: create_ruleset: %s\n", strerror(errno));
    return -1;
  }

  // System baseline first (C3).
  for (int i = 0; BASELINE_RO[i]; i++) {
    if (no_tmp && strcmp(BASELINE_RO[i], "/tmp") == 0)
      continue;
    if (add_path(ruleset_fd, BASELINE_RO[i], ACCESS_FS_READ, handled, ROOT_BEST_EFFORT) != 0)
      goto fail;
  }
  for (int i = 0; BASELINE_RW[i]; i++)
    if (add_path(ruleset_fd, BASELINE_RW[i], ACCESS_FS_ALL, handled, ROOT_BEST_EFFORT) != 0)
      goto fail;
  for (int i = 0; BASELINE_RESOLVER_RO[i]; i++)
    if (add_path(ruleset_fd, BASELINE_RESOLVER_RO[i], ACCESS_FS_READ, handled, ROOT_BEST_EFFORT) != 0)
      goto fail;
  // Follow the live link too, for a layout the literals above do not cover.
  // Grant ONLY the target file; its containing directory may hold unrelated
  // host state.
  {
    char resolved[PATH_MAX];
    if (realpath("/etc/resolv.conf", resolved) != NULL) {
      if (add_path(ruleset_fd, resolved, ACCESS_FS_READ, handled, ROOT_BEST_EFFORT) != 0)
        goto fail;
    }
  }

  // Per-call policy roots.
  for (int i = 0; i < ro_count; i++)
    if (add_path(ruleset_fd, ro_roots[i].path, ACCESS_FS_READ, handled,
                 ro_roots[i].mode) != 0)
      goto fail;
  for (int i = 0; i < rw_count; i++)
    if (add_path(ruleset_fd, rw_roots[i].path, ACCESS_FS_ALL, handled,
                 rw_roots[i].mode) != 0)
      goto fail;

  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) {
    fprintf(stderr, "sandboxer: no_new_privs: %s\n", strerror(errno));
    goto fail;
  }
  if (ll_restrict_self(ruleset_fd, 0) != 0) {
    fprintf(stderr, "sandboxer: restrict_self: %s\n", strerror(errno));
    goto fail;
  }
  close(ruleset_fd);
  return 0;

fail:
  close(ruleset_fd);
  return -1;
}

// ---------------------------------------------------------------------------
// --selftest, half 1 — the SECCOMP filter.
//
// Why this exists: `apply_seccomp` is reachable only from main() behind
// `--deny-unix-sockets`, so for its whole life the filter was proven by NOBODY.
// Three gates all passed with the x32 hole wide open — the Dockerfile build
// stage, `landlockProbe.ts` (container boot) and the broker's readiness probe
// (today the kernel's `paths/sandboxProbe.ts`) — because each only asked "does
// the helper exit 0?".
//
// A seccomp filter is IRREVERSIBLE for the installing thread, so the check runs
// in a FORKED CHILD: an in-process assert would confine the rest of --selftest
// (and, under a kill-verdict design, would be a guaranteed self-kill that fails
// 100 % of image builds). The parent only reads the child's exit status.
//
// The rows are matched: two denials AND three capability allows. An over-broad
// filter is the real boot-fatal risk here — it would deny every confined shell —
// and rows 3-5 are what catch it.
// ---------------------------------------------------------------------------
#define SELFTEST_CHILD_OK 0
#define SELFTEST_CHILD_INSTALL_FAILED 10
#define SELFTEST_CHILD_UNIX_ALLOWED 11
#define SELFTEST_CHILD_UNIX_WRONG_ERRNO 12
#define SELFTEST_CHILD_ALT_ABI_ALLOWED 13
#define SELFTEST_CHILD_ALT_ABI_WRONG_ERRNO 14
#define SELFTEST_CHILD_INET_DENIED 15
#define SELFTEST_CHILD_SOCKETPAIR_DENIED 16

// Runs INSIDE the forked child. Never returns.
static void seccomp_selftest_child(void) {
  // apply_seccomp's precondition. In the normal spawn path apply_sandbox() sets
  // it; here the seccomp half must stand on its own so a Landlock-less build
  // host still gates on a broken filter.
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0)
    _exit(SELFTEST_CHILD_INSTALL_FAILED);
  if (apply_seccomp(0) != 0)
    _exit(SELFTEST_CHILD_INSTALL_FAILED);

  // 1. Native AF_UNIX socket — must be refused by the filter.
  int fd = (int)syscall(__NR_socket, AF_UNIX, SOCK_STREAM, 0);
  if (fd >= 0)
    _exit(SELFTEST_CHILD_UNIX_ALLOWED);
  if (errno != EACCES)
    _exit(SELFTEST_CHILD_UNIX_WRONG_ERRNO);

  // 2. The SAME call at an alternate-ABI syscall number (x86_64: x32). The
  //    filter runs BEFORE kernel dispatch, so a kernel without x32 support
  //    cannot make this row vacuous: an un-guarded number would surface as
  //    ENOSYS, a guarded one as EACCES. We assert EACCES specifically.
  fd = (int)syscall((long)(NRS_ALT_ABI_MIN | (unsigned)__NR_socket), AF_INET,
                    SOCK_STREAM, 0);
  if (fd >= 0)
    _exit(SELFTEST_CHILD_ALT_ABI_ALLOWED);
  if (errno != EACCES)
    _exit(SELFTEST_CHILD_ALT_ABI_WRONG_ERRNO);

  // 3. AF_INET must still work — the filter is a UNIX-domain denial, not a
  //    network kill switch.
  fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0)
    _exit(SELFTEST_CHILD_INET_DENIED);
  close(fd);

  // 4. socketpair() must still work — Node's child_process.fork() IPC needs it,
  //    and it is deliberately unfiltered (an already-connected pair can never be
  //    pointed at somebody else's socket).
  int sv[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0)
    _exit(SELFTEST_CHILD_SOCKETPAIR_DENIED);
  close(sv[0]);
  close(sv[1]);

  _exit(SELFTEST_CHILD_OK);
}

// The --deny-inet-sockets program: AF_INET, AF_INET6, AF_UNIX and the x32
// twin refused with EACCES; AF_NETLINK and socketpair() still work (the runner's
// host channel, Node's fork IPC and a connected fd handed in over them).
static void seccomp_inet_selftest_child(void) {
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 || apply_seccomp(1) != 0)
    _exit(SELFTEST_CHILD_INSTALL_FAILED);
  int doms[] = {AF_INET, AF_INET6, AF_UNIX};
  for (int k = 0; k < 3; k++) {
    int fd = (int)syscall(__NR_socket, doms[k], SOCK_STREAM, 0);
    if (fd >= 0)
      _exit(SELFTEST_CHILD_UNIX_ALLOWED);
    if (errno != EACCES)
      _exit(SELFTEST_CHILD_UNIX_WRONG_ERRNO);
  }
  int fd = (int)syscall((long)(NRS_ALT_ABI_MIN | (unsigned)__NR_socket), AF_INET,
                        SOCK_STREAM, 0);
  if (fd >= 0)
    _exit(SELFTEST_CHILD_ALT_ABI_ALLOWED);
  fd = socket(AF_NETLINK, SOCK_RAW, 0);
  if (fd < 0)
    _exit(SELFTEST_CHILD_INET_DENIED);
  close(fd);
  int sv[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0)
    _exit(SELFTEST_CHILD_SOCKETPAIR_DENIED);
  close(sv[0]);
  close(sv[1]);
  _exit(SELFTEST_CHILD_OK);
}

// The --deny-foreign-signals program, in a forked child: this process signals
// itself; its parent (the helper's own selftest process), a live sibling, 0
// and -1 answer EPERM — and both live targets answered 0 BEFORE the filter, the
// paired control that the refusal is the filter's, not the kernel's.
#define SELFTEST_SIG_OK 0
#define SELFTEST_SIG_SETUP 30
#define SELFTEST_SIG_CONTROL 31
#define SELFTEST_SIG_SELF_DENIED 32
#define SELFTEST_SIG_FOREIGN_ALLOWED 33
#define SELFTEST_SIG_OWNER_ALLOWED 34
#define SELFTEST_SIG_SCHED_ALLOWED 35
static int refused(long rc) { return rc < 0 && errno == EPERM; }

// One aim's answer: 0, or minus its errno (read before the next call).
static long aim(long rc) { return rc < 0 ? -errno : 0; }

// The resource and scheduling aims at `t`, each a no-op on its target (a limit
// read; its own nice value, I/O priority, CPU mask, policy and attributes
// written back). Returns 1 when every aim answers as `refuse` asks: all 0, or
// all EPERM. The reads that feed the writes are not filtered. The sched_*param
// and sched_*scheduler calls are raw syscalls: musl's wrappers answer ENOSYS
// without entering the kernel.
struct nrs_sched_attr {
  uint32_t size, policy;
  uint64_t flags;
  int32_t nice;
  uint32_t priority;
  uint64_t runtime, deadline, period;
};
static int sched_aims(pid_t t, int refuse) {
  struct rlimit old;
  cpu_set_t mask;
  struct sched_param param;
  struct nrs_sched_attr attr;
  errno = 0;
  int nice = getpriority(PRIO_PROCESS, (id_t)t);
  long io = syscall(__NR_ioprio_get, 1, t);
  long policy = syscall(__NR_sched_getscheduler, t);
  if (errno != 0 || io < 0 || policy < 0 || sched_getaffinity(t, sizeof(mask), &mask) != 0 ||
      syscall(__NR_sched_getparam, t, &param) != 0 || syscall(__NR_sched_getattr, t, &attr, sizeof(attr), 0) != 0)
    return 0;
  attr.size = sizeof(attr);
  long rc[] = {
      aim(syscall(__NR_prlimit64, t, RLIMIT_CORE, NULL, &old)),
      aim(setpriority(PRIO_PROCESS, (id_t)t, nice)),
      aim(syscall(__NR_ioprio_set, 1, t, io)),
      aim(sched_setaffinity(t, sizeof(mask), &mask)),
      aim(syscall(__NR_sched_setscheduler, t, policy, &param)),
      aim(syscall(__NR_sched_setparam, t, &param)),
      aim(syscall(__NR_sched_setattr, t, &attr, 0)),
  };
  for (unsigned k = 0; k < sizeof(rc) / sizeof(rc[0]); k++)
    if (rc[k] != (refuse ? -EPERM : 0))
      return 0;
  return 1;
}

// setpriority and ioprio_set also aim at a process GROUP or a whole USER: a
// group and a user no process has answer ESRCH unfiltered, EPERM filtered. The
// group is named by this process's pid (it leads no group), so a filter that
// judged `who` alone would let it through.
#define NRS_NO_SUCH_ID 0x7ffffff0
static int group_aims(pid_t self, int refuse) {
  long rc[] = {
      aim(setpriority(PRIO_PGRP, (id_t)self, 19)),
      aim(setpriority(PRIO_USER, NRS_NO_SUCH_ID, 19)),
      aim(syscall(__NR_ioprio_set, 2, self, (2 << 13) | 4)),
      aim(syscall(__NR_ioprio_set, 3, NRS_NO_SUCH_ID, (2 << 13) | 4)),
  };
  for (unsigned k = 0; k < sizeof(rc) / sizeof(rc[0]); k++)
    if (rc[k] != (refuse ? -EPERM : -ESRCH))
      return 0;
  return 1;
}
static void signal_selftest_child(void) {
  int gate[2];
  if (pipe(gate) != 0)
    _exit(SELFTEST_SIG_SETUP);
  pid_t sib = fork();
  if (sib < 0)
    _exit(SELFTEST_SIG_SETUP);
  if (sib == 0) {
    char c;
    close(gate[1]);
    while (read(gate[0], &c, 1) < 0 && errno == EINTR) {
    }
    _exit(0);
  }
  close(gate[0]);
  pid_t self = getpid(), parent = getppid();
  if (kill(parent, 0) != 0 || kill(sib, 0) != 0 || !sched_aims(parent, 0) || !sched_aims(sib, 0) ||
      !group_aims(self, 0))
    _exit(SELFTEST_SIG_CONTROL);
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 || apply_signal_seccomp(self) != 0)
    _exit(SELFTEST_SIG_SETUP);
  siginfo_t info;
  memset(&info, 0, sizeof(info));
  info.si_code = SI_QUEUE;
  info.si_pid = self;
  info.si_uid = getuid();
  if (kill(self, 0) != 0 || syscall(__NR_tgkill, self, self, 0) != 0 ||
      syscall(__NR_tkill, self, 0) != 0 || syscall(__NR_rt_sigqueueinfo, self, 0, &info) != 0)
    _exit(SELFTEST_SIG_SELF_DENIED);
  long fd = syscall(__NR_pidfd_open, self, 0);
  if (fd < 0 && errno != ENOSYS)
    _exit(SELFTEST_SIG_SELF_DENIED);
  if (fd >= 0) {
    if (!refused(syscall(__NR_pidfd_send_signal, (int)fd, 0, NULL, 0)))
      _exit(SELFTEST_SIG_FOREIGN_ALLOWED);
    close((int)fd);
  }
  pid_t foreign[] = {parent, sib, 0, -1};
  for (int k = 0; k < 4; k++) {
    if (!refused(kill(foreign[k], 0)) || !refused(syscall(__NR_tkill, foreign[k], 0)) ||
        !refused(syscall(__NR_tgkill, foreign[k], foreign[k], 0)) ||
        !refused(syscall(__NR_rt_sigqueueinfo, foreign[k], 0, &info)) ||
        !refused(syscall(__NR_rt_tgsigqueueinfo, foreign[k], foreign[k], 0, &info)) ||
        !refused(syscall(__NR_pidfd_open, foreign[k], 0)))
      _exit(SELFTEST_SIG_FOREIGN_ALLOWED);
  }
  if (fcntl(gate[1], F_SETOWN, self) != 0 || fcntl(gate[1], F_SETOWN, 0) != 0)
    _exit(SELFTEST_SIG_SELF_DENIED);
  int owner = parent;
  if (!refused(fcntl(gate[1], F_SETOWN, parent)) || !refused(fcntl(gate[1], F_SETOWN, -parent)) ||
      !refused(ioctl(gate[1], FIOSETOWN, &owner)) || !refused(ioctl(gate[1], SIOCSPGRP, &owner)))
    _exit(SELFTEST_SIG_OWNER_ALLOWED);
  if (!sched_aims(self, 0) || !sched_aims(0, 0))
    _exit(SELFTEST_SIG_SELF_DENIED);
  if (!sched_aims(parent, 1) || !sched_aims(sib, 1) || !group_aims(self, 1))
    _exit(SELFTEST_SIG_SCHED_ALLOWED);
  _exit(SELFTEST_SIG_OK);
}

static const char *seccomp_child_reason(int code) {
  switch (code) {
  case SELFTEST_CHILD_INSTALL_FAILED:
    return "the filter could not be installed";
  case SELFTEST_CHILD_UNIX_ALLOWED:
    return "native socket(AF_UNIX) was ALLOWED";
  case SELFTEST_CHILD_UNIX_WRONG_ERRNO:
    return "native socket(AF_UNIX) failed with the wrong errno (want EACCES)";
  case SELFTEST_CHILD_ALT_ABI_ALLOWED:
    return "an alternate-ABI (x32) socket() was ALLOWED — the filter is bypassable";
  case SELFTEST_CHILD_ALT_ABI_WRONG_ERRNO:
    return "the alternate-ABI socket() failed with the wrong errno (want EACCES)";
  case SELFTEST_CHILD_INET_DENIED:
    return "socket(AF_INET) was DENIED — the filter is over-broad";
  case SELFTEST_CHILD_SOCKETPAIR_DENIED:
    return "socketpair() was DENIED — the filter is over-broad";
  default:
    return "unknown child verdict";
  }
}

// Forks `child` and returns its exit code, or -1 when it was killed or could
// not be forked or reaped.
static int forked_verdict(void (*child)(void)) {
  pid_t pid = fork();
  if (pid < 0)
    return -1;
  if (pid == 0)
    child();
  int status = 0;
  while (waitpid(pid, &status, 0) < 0)
    if (errno != EINTR)
      return -1;
  return WIFEXITED(status) ? WEXITSTATUS(status) : -1;
}

// The --no-tmp-baseline arm, in a forked child (Landlock is irreversible too):
// with the flag /tmp is denied and /usr still reads; without it /tmp reads —
// the paired control that the baseline is otherwise unchanged.
#define SELFTEST_TMP_OK 0
#define SELFTEST_TMP_SETUP 20
#define SELFTEST_TMP_READABLE 21
#define SELFTEST_TMP_WRONG_ERRNO 22
#define SELFTEST_TMP_BASELINE_LOST 23
#define SELFTEST_TMP_CONTROL_DENIED 24
static void tmp_selftest_child(int no_tmp) {
  if (apply_sandbox(NULL, 0, NULL, 0, no_tmp) != 0)
    _exit(SELFTEST_TMP_SETUP);
  int fd = open("/tmp", O_RDONLY | O_DIRECTORY);
  if (!no_tmp)
    _exit(fd >= 0 ? SELFTEST_TMP_OK : SELFTEST_TMP_CONTROL_DENIED);
  if (fd >= 0)
    _exit(SELFTEST_TMP_READABLE);
  if (errno != EACCES)
    _exit(SELFTEST_TMP_WRONG_ERRNO);
  if (open("/usr", O_RDONLY | O_DIRECTORY) < 0)
    _exit(SELFTEST_TMP_BASELINE_LOST);
  _exit(SELFTEST_TMP_OK);
}
static void tmp_selftest_flagged(void) { tmp_selftest_child(1); }
static void tmp_selftest_control(void) { tmp_selftest_child(0); }

// Returns 0 when the filter enforces exactly as designed, EXIT_SECCOMP otherwise.
static int run_seccomp_selftest(void) {
  pid_t pid = fork();
  if (pid < 0) {
    fprintf(stderr, "selftest: seccomp: fork: %s\n", strerror(errno));
    return EXIT_SECCOMP;
  }
  if (pid == 0)
    seccomp_selftest_child();

  int status = 0;
  while (waitpid(pid, &status, 0) < 0) {
    if (errno == EINTR)
      continue;
    fprintf(stderr, "selftest: seccomp: waitpid: %s\n", strerror(errno));
    return EXIT_SECCOMP;
  }
  if (WIFSIGNALED(status)) {
    // Under the EACCES verdict nothing in the child should ever be killed.
    fprintf(stderr, "selftest: FAIL seccomp probe killed by signal %d\n",
            WTERMSIG(status));
    return EXIT_SECCOMP;
  }
  if (!WIFEXITED(status)) {
    fprintf(stderr, "selftest: FAIL seccomp probe did not exit normally\n");
    return EXIT_SECCOMP;
  }
  int code = WEXITSTATUS(status);
  if (code != SELFTEST_CHILD_OK) {
    fprintf(stderr, "selftest: FAIL seccomp: %s (child exit %d)\n",
            seccomp_child_reason(code), code);
    return EXIT_SECCOMP;
  }
  fprintf(stderr, "selftest: PASS seccomp (AF_UNIX denied, alt-ABI denied, "
                  "AF_INET + socketpair allowed)\n");
  int inet = forked_verdict(seccomp_inet_selftest_child);
  if (inet != SELFTEST_CHILD_OK) {
    fprintf(stderr, "selftest: FAIL seccomp --deny-inet-sockets: %s (child exit %d)\n",
            inet < 0 ? "probe killed or not reaped" : seccomp_child_reason(inet), inet);
    return EXIT_SECCOMP;
  }
  fprintf(stderr, "selftest: PASS seccomp --deny-inet-sockets (AF_INET, AF_INET6, "
                  "AF_UNIX, alt-ABI denied; AF_NETLINK + socketpair allowed)\n");
  int sig = forked_verdict(signal_selftest_child);
  if (sig != SELFTEST_SIG_OK) {
    fprintf(stderr, "selftest: FAIL seccomp --deny-foreign-signals (child exit %d: 30 setup, "
                    "31 control, 32 self refused, 33 foreign allowed, 34 fd owner allowed, "
                    "35 resource or scheduling aim allowed)\n", sig);
    return EXIT_SECCOMP;
  }
  fprintf(stderr, "selftest: PASS seccomp --deny-foreign-signals (self allowed; parent, sibling, "
                  "0, -1, pidfd and fd-owner aims refused EPERM; both live before the filter; "
                  "limit, priority and scheduling aims allowed for self and 0, refused for "
                  "parent, sibling, a group and a user)\n");
  return 0;
}

// ---------------------------------------------------------------------------
// --probe-private-tmp — the boot verdict the caller reads ONCE (container:
// landlockProbe.ts; device: the broker readiness) before it ever passes
// --private-tmp. A throwaway child runs the real sequence — namespace, id maps,
// privatise, bind through an fd — and proves isolation: a file in the real
// /tmp is ENOENT, a file written to /tmp lands in the bound directory. Prints
// ONE line on stdout, `on` (exit 0) or `off: <reason>` (exit 1); the reason is
// a fixed word, never errno text or a path.
// ---------------------------------------------------------------------------
#define PT_CHILD_OK 0
#define PT_CHILD_UNSHARE 1
#define PT_CHILD_UID_MAP 2
#define PT_CHILD_GID_MAP 3
#define PT_CHILD_PRIVATISE 4
#define PT_CHILD_FD_UNREADABLE 5
#define PT_CHILD_BIND 6
#define PT_CHILD_NOT_ISOLATED 7
static const char *private_tmp_off_reason(int code) {
  switch (code) {
  case PT_CHILD_UNSHARE:
    return "unshare-refused";
  case PT_CHILD_UID_MAP:
  case PT_CHILD_GID_MAP:
  case PT_CHILD_FD_UNREADABLE:
    return "idmap-refused";
  case PT_CHILD_PRIVATISE:
  case PT_CHILD_BIND:
  case PT_CHILD_NOT_ISOLATED:
    return "mount-refused";
  default:
    return "probe-failed";
  }
}

// In a forked child: enter the namespace, bind `tmp_fd` on /tmp, prove the
// real /tmp entry `neighbour` is gone and a write to /tmp/`marker` succeeds.
static void private_tmp_child(const char *dir, int tmp_fd, const char *neighbour, const char *marker) {
  const char *why = NULL;
  if (enter_mask_namespace(getuid(), getgid(), &why) != 0) {
    for (int i = 1; i < 5; i++)
      if (strcmp(why, MASK_PROBE_WHY[i]) == 0)
        _exit(i);
    _exit(PT_CHILD_UNSHARE);
  }
  struct stat st;
  if (fstat(STDIN_FILENO, &st) != 0 && errno != EBADF)
    _exit(PT_CHILD_FD_UNREADABLE);
  if (bind_dir_on_tmp(dir, tmp_fd) != 0)
    _exit(PT_CHILD_BIND);
  char p[PATH_MAX];
  snprintf(p, sizeof(p), "/tmp/%s", neighbour);
  if (access(p, F_OK) == 0 || errno != ENOENT)
    _exit(PT_CHILD_NOT_ISOLATED);
  snprintf(p, sizeof(p), "/tmp/%s", marker);
  int m = open(p, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
  if (m < 0)
    _exit(PT_CHILD_NOT_ISOLATED);
  close(m);
  _exit(PT_CHILD_OK);
}

// A fresh directory under the real /tmp plus a neighbour file beside it.
// Returns 0 and fills `dir` (the directory) and `neighbour` (its basename + "-n").
static int private_tmp_fixture(char *dir, size_t dir_len, char *neighbour, size_t nb_len) {
  snprintf(dir, dir_len, "/tmp/nrs-ptprobe-XXXXXX");
  if (!mkdtemp(dir))
    return -1;
  snprintf(neighbour, nb_len, "%s-n", dir + strlen("/tmp/"));
  char p[PATH_MAX];
  snprintf(p, sizeof(p), "/tmp/%s", neighbour);
  int fd = open(p, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
  if (fd < 0) {
    rmdir(dir);
    return -1;
  }
  close(fd);
  return 0;
}

static void private_tmp_fixture_remove(const char *dir, const char *neighbour, const char *const *files) {
  char p[PATH_MAX];
  for (int i = 0; files[i]; i++) {
    snprintf(p, sizeof(p), "%s/%s", dir, files[i]);
    unlink(p);
  }
  rmdir(dir);
  snprintf(p, sizeof(p), "/tmp/%s", neighbour);
  unlink(p);
}

static int run_private_tmp_probe(void) {
  char dir[64], neighbour[64];
  const char *verdict = "probe-failed";
  if (private_tmp_fixture(dir, sizeof(dir), neighbour, sizeof(neighbour)) != 0) {
    printf("off: %s\n", verdict);
    return 1;
  }
  int fd = open(dir, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  int code = -1;
  if (fd >= 0) {
    pid_t pid = fork();
    if (pid == 0)
      private_tmp_child(dir, fd, neighbour, "m");
    int status = 0;
    if (pid > 0) {
      while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {
      }
      code = WIFEXITED(status) ? WEXITSTATUS(status) : -1;
    }
    close(fd);
  }
  char marker[PATH_MAX];
  snprintf(marker, sizeof(marker), "%s/m", dir);
  int landed = access(marker, F_OK) == 0;
  const char *const files[] = {"m", NULL};
  private_tmp_fixture_remove(dir, neighbour, files);
  if (code == PT_CHILD_OK && landed) {
    printf("on\n");
    return 0;
  }
  verdict = code == PT_CHILD_OK ? "mount-refused" : private_tmp_off_reason(code);
  printf("off: %s\n", verdict);
  return 1;
}

// --selftest, the --private-tmp half. SKIPS (never fails) where the namespace
// is refused: the image build runs under Docker's default profile and the
// ubuntu-24.04 CI under the AppArmor userns restriction. Where it runs, a
// forked child that started in /tmp proves the whole spawn sequence: the
// re-entered cwd is the bound directory, the real /tmp neighbour is ENOENT, a
// Landlock RW rule on the post-bind /tmp allows a write, and after the
// --deny-namespaces filter `umount2("/tmp")` and unshare() are refused EPERM.
#define SELFTEST_PT_CHDIR 40
#define SELFTEST_PT_CWD_NOT_BOUND 41
#define SELFTEST_PT_NEIGHBOUR_VISIBLE 42
#define SELFTEST_PT_SANDBOX 43
#define SELFTEST_PT_WRITE_DENIED 44
#define SELFTEST_PT_UMOUNT_ALLOWED 45
#define SELFTEST_PT_UNSHARE_ALLOWED 46
#define SELFTEST_PT_NAMESPACE 47
static int run_private_tmp_selftest(void) {
  const char *refused = mask_namespace_refusal(getuid(), getgid());
  if (refused) {
    fprintf(stderr, "selftest: SKIP --private-tmp (%s)\n", refused);
    return 0;
  }
  char dir[64], neighbour[64];
  if (private_tmp_fixture(dir, sizeof(dir), neighbour, sizeof(neighbour)) != 0) {
    fprintf(stderr, "selftest: --private-tmp fixture: %s\n", strerror(errno));
    return EXIT_SETUP;
  }
  int fd = open(dir, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  pid_t pid = fd >= 0 ? fork() : -1;
  if (pid == 0) {
    if (chdir("/tmp") != 0)
      _exit(SELFTEST_PT_CHDIR);
    const char *why = NULL;
    if (enter_mask_namespace(getuid(), getgid(), &why) != 0)
      _exit(SELFTEST_PT_NAMESPACE);
    if (bind_dir_on_tmp(dir, fd) != 0 || chdir("/tmp") != 0)
      _exit(SELFTEST_PT_NAMESPACE);
    int c = open("./c", O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (c < 0)
      _exit(SELFTEST_PT_CWD_NOT_BOUND);
    close(c);
    char p[PATH_MAX];
    snprintf(p, sizeof(p), "/tmp/%s", neighbour);
    if (access(p, F_OK) == 0 || errno != ENOENT)
      _exit(SELFTEST_PT_NEIGHBOUR_VISIBLE);
    const struct root_arg rw[] = {{"/tmp", ROOT_REQUIRED}};
    if (apply_sandbox(NULL, 0, rw, 1, 0) != 0 || apply_namespace_seccomp() != 0)
      _exit(SELFTEST_PT_SANDBOX);
    int w = open("/tmp/w", O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (w < 0)
      _exit(SELFTEST_PT_WRITE_DENIED);
    close(w);
    if (umount2("/tmp", 0) == 0 || errno != EPERM)
      _exit(SELFTEST_PT_UMOUNT_ALLOWED);
    if (unshare(CLONE_NEWUSER | CLONE_NEWNS) == 0 || errno != EPERM)
      _exit(SELFTEST_PT_UNSHARE_ALLOWED);
    _exit(0);
  }
  int status = 0, code = -1;
  if (pid > 0) {
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {
    }
    code = WIFEXITED(status) ? WEXITSTATUS(status) : -1;
  }
  if (fd >= 0)
    close(fd);
  char p[PATH_MAX];
  snprintf(p, sizeof(p), "%s/w", dir);
  int landed = access(p, F_OK) == 0;
  snprintf(p, sizeof(p), "%s/c", dir);
  landed = landed && access(p, F_OK) == 0;
  const char *const files[] = {"c", "w", NULL};
  private_tmp_fixture_remove(dir, neighbour, files);
  if (code != 0 || !landed) {
    fprintf(stderr, "selftest: FAIL --private-tmp (child exit %d: 40 chdir, 41 cwd not the bound "
                    "directory, 42 real /tmp visible, 43 sandbox, 44 write denied, 45 umount "
                    "allowed, 46 unshare allowed, 47 namespace; files landed %d)\n", code, landed);
    return EXIT_SETUP;
  }
  fprintf(stderr, "selftest: PASS --private-tmp (cwd re-entered on the bound directory, real /tmp "
                  "ENOENT, write allowed; umount and unshare refused EPERM after the filter)\n");
  return 0;
}

// --selftest: prove the seccomp filter enforces (forked child, above), then
// confine to a fresh writable temp subdir and prove a write outside it is
// denied (EACCES) and a write inside it is allowed.
static int run_selftest(void) {
  // Seccomp FIRST and unconditionally: it does not depend on Landlock, and a
  // build host without Landlock exits 91 below — which the Dockerfile tolerates
  // — so gating the filter behind that check would give the image build no
  // seccomp coverage at all.
  int seccomp_rc = run_seccomp_selftest();
  if (seccomp_rc != 0)
    return seccomp_rc;

  int abi = probe_abi();
  if (abi < 0) {
    fprintf(stderr, "selftest: Landlock unavailable: %s\n", strerror(errno));
    return EXIT_ABI_UNSUPPORTED;
  }
  if (abi < TARGET_ABI) {
    fprintf(stderr, "selftest: Landlock ABI %d < target %d\n", abi, TARGET_ABI);
    return EXIT_ABI_UNSUPPORTED;
  }
  fprintf(stderr, "selftest: Landlock ABI %d (>= %d) OK\n", abi, TARGET_ABI);

  int tmp_flagged = forked_verdict(tmp_selftest_flagged);
  int tmp_control = forked_verdict(tmp_selftest_control);
  if (tmp_flagged != SELFTEST_TMP_OK || tmp_control != SELFTEST_TMP_OK) {
    fprintf(stderr, "selftest: FAIL --no-tmp-baseline (flagged child %d, control child %d)\n",
            tmp_flagged, tmp_control);
    return EXIT_SETUP;
  }
  fprintf(stderr, "selftest: PASS --no-tmp-baseline (/tmp denied EACCES, /usr read; "
                  "without the flag /tmp reads)\n");
  int pt_rc = run_private_tmp_selftest();
  if (pt_rc != 0)
    return pt_rc;

  char tmpl[] = "/tmp/nrs-selftest-XXXXXX";
  char *dir = mkdtemp(tmpl);
  if (!dir) {
    fprintf(stderr, "selftest: mkdtemp: %s\n", strerror(errno));
    return EXIT_SETUP;
  }
  const struct root_arg rw[] = {{dir, ROOT_REQUIRED}};
  if (apply_sandbox(NULL, 0, rw, 1, 0) != 0)
    return EXIT_SETUP;

  // Inside the writable root → must succeed.
  char inside[256];
  snprintf(inside, sizeof(inside), "%s/ok", dir);
  int fi = open(inside, O_WRONLY | O_CREAT | O_TRUNC, 0600);
  if (fi < 0) {
    fprintf(stderr, "selftest: FAIL write inside sandbox denied: %s\n",
            strerror(errno));
    return EXIT_SETUP;
  }
  close(fi);

  // Outside (a system dir that is RO baseline) → must be denied.
  int fo = open("/etc/nrs-selftest-should-fail", O_WRONLY | O_CREAT, 0600);
  if (fo >= 0) {
    fprintf(stderr, "selftest: FAIL write outside sandbox was ALLOWED\n");
    close(fo);
    return EXIT_SETUP;
  }
  if (errno != EACCES) {
    fprintf(stderr, "selftest: FAIL outside write errno=%s (want EACCES)\n",
            strerror(errno));
    return EXIT_SETUP;
  }
  fprintf(stderr, "selftest: PASS (inside allowed, outside denied EACCES)\n");
  return 0;
}

int main(int argc, char **argv) {
  if (argc >= 2 && strcmp(argv[1], "--selftest") == 0)
    return run_selftest();
  if (argc >= 2 && strcmp(argv[1], "--probe-private-tmp") == 0)
    return run_private_tmp_probe();

  // Parse: [--ro P]... [--rw P]... [--ro-opt P]... [--rw-opt P]...
  //        [--mask P]... [--deny-unix-sockets] [--deny-inet-sockets]
  //        [--no-tmp-baseline] [--deny-foreign-signals] -- CMD [ARG...]
  struct root_arg *ro = calloc(MAX_ROOTS_PER_CLASS, sizeof(*ro));
  struct root_arg *rw = calloc(MAX_ROOTS_PER_CLASS, sizeof(*rw));
  if (!ro || !rw) {
    fprintf(stderr, "sandboxer: out of memory\n");
    return EXIT_SETUP;
  }
  const char *mask[64];
  int ro_count = 0, rw_count = 0, mask_count = 0;
  int deny_unix = 0, deny_inet = 0, no_tmp = 0, deny_signals = 0, deny_ns = 0;
  const char *private_tmp = NULL;
  int i = 1;
  for (; i < argc; i++) {
    if (strcmp(argv[i], "--") == 0) {
      i++;
      break;
    }
    int is_ro = strcmp(argv[i], "--ro") == 0;
    int is_ro_opt = strcmp(argv[i], "--ro-opt") == 0;
    int is_rw = strcmp(argv[i], "--rw") == 0;
    int is_rw_opt = strcmp(argv[i], "--rw-opt") == 0;
    if ((is_ro || is_ro_opt) && i + 1 < argc) {
      if (ro_count >= MAX_ROOTS_PER_CLASS) {
        fprintf(stderr, "sandboxer: too many read-only roots\n");
        return EXIT_USAGE;
      }
      ro[ro_count].path = argv[++i];
      ro[ro_count++].mode = is_ro_opt ? ROOT_OPTIONAL : ROOT_REQUIRED;
    } else if ((is_rw || is_rw_opt) && i + 1 < argc) {
      if (rw_count >= MAX_ROOTS_PER_CLASS) {
        fprintf(stderr, "sandboxer: too many writable roots\n");
        return EXIT_USAGE;
      }
      rw[rw_count].path = argv[++i];
      rw[rw_count++].mode = is_rw_opt ? ROOT_OPTIONAL : ROOT_REQUIRED;
    } else if (strcmp(argv[i], "--mask") == 0 && i + 1 < argc) {
      if (mask_count >= 64) {
        fprintf(stderr, "sandboxer: too many --mask paths\n");
        return EXIT_USAGE;
      }
      mask[mask_count++] = argv[++i];
    } else if (strcmp(argv[i], "--deny-unix-sockets") == 0) {
      deny_unix = 1;
    } else if (strcmp(argv[i], "--deny-inet-sockets") == 0) {
      deny_inet = 1;
    } else if (strcmp(argv[i], "--no-tmp-baseline") == 0) {
      no_tmp = 1;
    } else if (strcmp(argv[i], "--deny-foreign-signals") == 0) {
      deny_signals = 1;
    } else if (strcmp(argv[i], "--private-tmp") == 0 && i + 1 < argc && !private_tmp) {
      private_tmp = argv[++i];
    } else if (strcmp(argv[i], "--deny-namespaces") == 0) {
      deny_ns = 1;
    } else {
      fprintf(stderr, "sandboxer: unexpected arg: %s\n", argv[i]);
      return EXIT_USAGE;
    }
  }
  if (i >= argc) {
    fprintf(stderr, "sandboxer: no command after --\n");
    return EXIT_USAGE;
  }
  char **cmd = &argv[i];

  int abi = probe_abi();
  if (abi < 0 || abi < TARGET_ABI) {
    fprintf(stderr, "sandboxer: Landlock ABI %d < target %d — refusing\n", abi,
            TARGET_ABI);
    return EXIT_ABI_UNSUPPORTED;
  }

  // --private-tmp DIR: everything about DIR and the cwd is settled BEFORE the
  // namespace — the bind hides every path under the real /tmp, so DIR is held
  // as an fd (O_NOFOLLOW: a symlinked DIR is refused, never followed), and a
  // root or cwd below /tmp would vanish. The caller plans such a spawn without
  // the flag; reaching here with one is a caller bug, refused.
  int tmp_fd = -1, cwd_at_tmp = 0;
  if (private_tmp) {
    if (no_tmp) {
      fprintf(stderr, "sandboxer: --private-tmp and --no-tmp-baseline are exclusive\n");
      return EXIT_USAGE;
    }
    for (int r = 0; r < ro_count + rw_count; r++) {
      const char *root = r < ro_count ? ro[r].path : rw[r - ro_count].path;
      if (strcmp(root, private_tmp) == 0) {
        fprintf(stderr, "sandboxer: the --private-tmp directory is never also a root\n");
        return EXIT_USAGE;
      }
    }
    char cwd[PATH_MAX];
    if (getcwd(cwd, sizeof(cwd)) != NULL && strncmp(cwd, "/tmp/", 5) == 0) {
      fprintf(stderr, "sandboxer: --private-tmp with a working directory below /tmp\n");
      return EXIT_USAGE;
    }
    cwd_at_tmp = getcwd(cwd, sizeof(cwd)) != NULL && strcmp(cwd, "/tmp") == 0;
    tmp_fd = open(private_tmp, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    struct stat st;
    if (tmp_fd < 0 || fstat(tmp_fd, &st) != 0 || st.st_uid != getuid() || (st.st_mode & 077) != 0) {
      fprintf(stderr, "sandboxer: --private-tmp directory refused (missing, a link, "
                      "or not a 0700 directory of this account)\n");
      return EXIT_SETUP;
    }
    if (rw_count >= MAX_ROOTS_PER_CLASS) {
      fprintf(stderr, "sandboxer: too many writable roots\n");
      return EXIT_USAGE;
    }
    // The RW rule is opened by apply_sandbox AFTER the bind: it lands on the
    // bound directory, never on the shared /tmp.
    rw[rw_count].path = "/tmp";
    rw[rw_count++].mode = ROOT_REQUIRED;
  }

  // ORDER IS LOAD-BEARING, and each step constrains the next:
  //   1. apply_mounts   — the namespace, the --private-tmp bind and the masks;
  //                       must precede Landlock so the new namespace is the
  //                       one being confined.
  //   2. apply_sandbox  — Landlock, and it sets PR_SET_NO_NEW_PRIVS, which is
  //                       seccomp's precondition.
  //   3. apply_seccomp  — last, so it cannot refuse the setup's own syscalls;
  //                       --deny-namespaces stacks after it.
  apply_mounts(mask, mask_count, private_tmp, tmp_fd, cwd_at_tmp);
  if (apply_sandbox(ro, ro_count, rw, rw_count, no_tmp) != 0)
    return EXIT_SETUP;
  // --deny-inet-sockets is the stricter program (it refuses AF_UNIX too), so
  // it wins when both are given; the plain filter stays the shell's.
  if ((deny_unix || deny_inet) && apply_seccomp(deny_inet) != 0)
    return EXIT_SETUP;
  // getpid() here IS the command's pid: execvp below replaces this image in place.
  if (deny_signals && apply_signal_seccomp(getpid()) != 0)
    return EXIT_SETUP;
  if (deny_ns && apply_namespace_seccomp() != 0)
    return EXIT_SETUP;
  if (private_tmp && (setenv("TMPDIR", "/tmp", 1) != 0 || setenv("TMP", "/tmp", 1) != 0 ||
                      setenv("TEMP", "/tmp", 1) != 0))
    return EXIT_SETUP;

  execvp(cmd[0], cmd);
  fprintf(stderr, "sandboxer: execvp(%s): %s\n", cmd[0], strerror(errno));
  return EXIT_EXEC;
}
