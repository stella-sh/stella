import path from "path";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "fs";

/**
 * Machine-wide lease for heavy builds started from task shells.
 *
 * Several tasks building at once (Rust, Xcode, TypeScript, CMake, package installs) saturate a laptop: on a
 * 10-core Mac six of them took the load to 25 and stalled Stella's own runtime for 34 s. Task shells get a
 * directory of small shims put first on PATH (after the login profile has run, see `buildShellCommand`). A
 * shim passes quick invocations (`cargo --version`, `tsc --watch`, `cmake -E`) straight through; a build
 * waits for one of a few slots shared by every task and every Stella on the computer, then runs at
 * background/utility priority (`taskpolicy -c utility` on macOS, `nice` + `ionice` on Linux).
 *
 * The lease is a kernel file lock held by a small runner (perl, present on macOS and Linux) for the life of
 * the build: a crashed or killed holder releases its slot by itself. Everything a leased build starts runs
 * with `STELLA_HEAVY_LEASE_HELD` set and passes straight through, so a build that runs another build can't
 * wait on itself, and a waiter that has waited `STELLA_HEAVY_MAX_WAIT` seconds runs anyway. Only shells
 * Stella starts for its agents get the shims; the person's own terminals don't.
 */

export const HEAVY_SHIM_DIR_NAME = "heavy";
export const HEAVY_RUNNER_NAME = "stella-heavy";
export const HEAVY_SHIM_COMMANDS = ["cargo", "xcodebuild", "tsc", "tsgo", "cmake", "ninja"] as const;
const HEAVY_SHIM_SIGNATURE = "STELLA_HEAVY_SHIM";

const PERL_CANDIDATES = ["/usr/bin/perl", "/bin/perl", "/usr/local/bin/perl", "/opt/homebrew/bin/perl"];

export const findLeasePerl = (): string | undefined =>
  PERL_CANDIDATES.find((candidate) => {
    try {
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  });

const shSingleQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/** Script names of `bun run` / `bun x` that build or check a whole project. */
export const HEAVY_BUN_SCRIPT_CASE = "build|build:*|*:build|typecheck|typecheck:*|*:typecheck|type-check|check-types|lint|tsc|tsgo|deps";

/** Lines for Stella's bun shim: run a heavy `bun` invocation through the lease. */
export const bunLeaseShLines = (perl: string | undefined, runner: string): string[] =>
  perl
    ? [
        "__stella_bun_exec() {",
        '  if [ -z "${STELLA_HEAVY_LEASE_HELD:-}" ] && [ "${STELLA_HEAVY_LEASE:-}" != 0 ]; then',
        "    __stella_bun_heavy=0",
        '    case "${__stella_bun_verb:-}" in',
        "      install|i|add|a|update|ci|remove|rm) __stella_bun_heavy=1 ;;",
        `      run|x) case "\${__stella_bun_arg2:-}" in ${HEAVY_BUN_SCRIPT_CASE}) __stella_bun_heavy=1 ;; esac ;;`,
        "    esac",
        '    if [ "$__stella_bun_heavy" = 1 ]; then',
        `      exec ${shSingleQuote(perl)} ${shSingleQuote(runner)} run --name "bun $__stella_bun_verb\${__stella_bun_arg2:+ $__stella_bun_arg2}" -- "$@"`,
        "    fi",
        "  fi",
        '  exec "$@"',
        "}",
        '__stella_bun_verb="${1:-}"',
        '__stella_bun_arg2="${2:-}"',
      ]
    : ['__stella_bun_exec() { exec "$@"; }'];

const heavyShimScript = (perl: string): string =>
  [
    "#!/bin/sh",
    `# ${HEAVY_SHIM_SIGNATURE}: Stella's heavy-build lease (stella-heavy status shows it).`,
    "set -f",
    "__n=${0##*/}",
    "__d=${0%/*}",
    "__real=",
    "__ifs=$IFS",
    "IFS=:",
    "for __p in $PATH; do",
    '  case "$__p" in ""|"$__d"|*/shell-shims|*/shell-shims/heavy) continue ;; esac',
    '  if [ -f "$__p/$__n" ] && [ -x "$__p/$__n" ]; then __real=$__p/$__n; break; fi',
    "done",
    "IFS=$__ifs",
    'if [ -z "$__real" ]; then echo "$__n: command not found" >&2; exit 127; fi',
    'if [ -n "${STELLA_HEAVY_LEASE_HELD:-}" ] || [ "${STELLA_HEAVY_LEASE:-}" = 0 ]; then exec "$__real" "$@"; fi',
    "__heavy=0",
    "__what=$__n",
    'case "$__n" in',
    "  cargo)",
    "    __skip=0",
    '    for __a in "$@"; do',
    '      if [ "$__skip" = 1 ]; then __skip=0; continue; fi',
    '      case "$__a" in',
    "        --manifest-path|--config|-Z|--color|-C|--target-dir|--lockfile-path|--explain) __skip=1 ;;",
    "        -*|+*) ;;",
    '        build|b|check|c|clippy|test|t|bench|doc|d|install|rustc|rustdoc|nextest|fix|llvm-cov|zigbuild|ndk|xwin) __heavy=1; __what="cargo $__a"; break ;;',
    "        *) break ;;",
    "      esac",
    "    done ;;",
    "  tsc|tsgo)",
    "    __heavy=1",
    '    for __a in "$@"; do case "$__a" in -w|--watch|-v|--version|-h|--help|--all|--init|--showConfig|--listFilesOnly) __heavy=0 ;; esac; done ;;',
    "  xcodebuild)",
    "    __heavy=1",
    '    for __a in "$@"; do case "$__a" in -version|-list|-showsdks|-showBuildSettings|-showdestinations|-showTestPlans|-showComponent|-help|-usage|-license|-checkFirstLaunchStatus|-runFirstLaunch|-find|-find-executable|-find-library|-downloadPlatform|-downloadAllPlatforms|-downloadComponent|-importPlatform|-importComponent) __heavy=0 ;; esac; done ;;',
    "  cmake)",
    '    case "${1:-}" in ""|-E|-P|-N|-h|--help|--help-*|--version|--system-information|--install|--find-package|--workflow) ;; --build) __heavy=1; __what="cmake --build" ;; *) __heavy=1 ;; esac ;;',
    "  ninja)",
    "    __heavy=1",
    '    for __a in "$@"; do case "$__a" in -t|-n|-h|--help|--version) __heavy=0 ;; esac; done ;;',
    "esac",
    `if [ "$__heavy" = 1 ]; then exec ${shSingleQuote(perl)} "$__d/${HEAVY_RUNNER_NAME}" run --name "$__what" -- "$__real" "$@"; fi`,
    'exec "$__real" "$@"',
    "",
  ].join("\n");

/**
 * The lease runner. `run --name WHAT -- PROGRAM ARGS…` waits for a slot, then runs PROGRAM at background
 * priority while holding it; `status` shows who holds the slots and who waits.
 */
const LEASE_RUNNER_SOURCE = String.raw`#!/usr/bin/perl
# Stella's machine-wide heavy-build lease. Usage: stella-heavy status | stella-heavy run [--name WHAT] -- PROGRAM ARGS...
use strict;
use warnings;
use Fcntl qw(:flock);
use POSIX ();
use Time::HiRes qw(time sleep);

my $uid = $<;
my $dir = $ENV{STELLA_HEAVY_LEASE_DIR} || "/tmp/stella-heavy-$uid";

sub ensure_dir {
  mkdir $dir, 0700 unless -d $dir;
  my @st = lstat $dir;
  return @st && -d _ && !-l _ && $st[4] == $uid;
}

sub cores {
  my $n = 0;
  if ($^O eq 'darwin') { $n = ` + "`/usr/sbin/sysctl -n hw.logicalcpu 2>/dev/null`" + String.raw`; }
  else { $n = ` + "`getconf _NPROCESSORS_ONLN 2>/dev/null`" + String.raw`; }
  $n = int($n || 0);
  return $n > 0 ? $n : 4;
}

sub slot_count {
  my $v = $ENV{STELLA_HEAVY_SLOTS};
  if (!defined $v || $v !~ /^\d+$/) {
    if (open(my $f, '<', "$dir/slots")) { $v = <$f>; close $f; chomp $v if defined $v; }
  }
  return int($v) if defined $v && $v =~ /^\d+$/ && $v > 0 && $v <= 64;
  my $by_cores = int(cores() / 6);
  return $by_cores > 2 ? $by_cores : 2;
}

sub clean { my $s = shift // ''; $s =~ s/[\t\r\n]+/ /g; return substr($s, 0, 300); }

sub write_info {
  my ($file, $what) = @_;
  my $tmp = "$file.$$";
  if (open(my $f, '>', $tmp)) {
    my $cwd = clean($ENV{PWD} || '');
    my $home = $ENV{HOME} || '';
    $cwd =~ s/^\Q$home\E(?=\/|$)/~/ if $home;
    print $f join("\t", $$, int(time), clean($what), $cwd, clean($ENV{STELLA_AGENT_ID} || '')), "\n";
    close $f;
    rename $tmp, $file or unlink $tmp;
  }
}

sub read_info {
  my $file = shift;
  open(my $f, '<', $file) or return;
  my $line = <$f>;
  close $f;
  return unless defined $line;
  chomp $line;
  my ($pid, $since, $what, $cwd, $task) = split /\t/, $line, -1;
  return unless defined $pid && $pid =~ /^\d+$/;
  return { pid => $pid, since => $since || 0, what => $what // '', cwd => $cwd // '', task => $task // '' };
}

sub alive { my $pid = shift; return kill(0, $pid) || $!{EPERM}; }

sub ago {
  my $s = int(time - (shift || time));
  $s = 0 if $s < 0;
  return $s < 60 ? $s . 's' : $s < 3600 ? sprintf('%dm', $s / 60) : sprintf('%dh %dm', $s / 3600, ($s % 3600) / 60);
}

sub holders {
  my @out;
  for my $i (0 .. slot_count() - 1) {
    my $info = read_info("$dir/slot-$i.info");
    push @out, $info if $info && alive($info->{pid});
  }
  return @out;
}

sub waiters {
  my @out;
  opendir(my $d, $dir) or return ();
  for my $name (readdir $d) {
    next unless $name =~ /^wait-(\d+)\.info$/;
    my $info = read_info("$dir/$name");
    if ($info && alive($info->{pid})) { push @out, $info } else { unlink "$dir/$name" }
  }
  closedir $d;
  return sort { $a->{since} <=> $b->{since} } @out;
}

sub describe {
  my $h = shift;
  return "$h->{what}" . ($h->{cwd} ? " in $h->{cwd}" : '') . ", " . ago($h->{since});
}

my $mode = shift @ARGV // '';

if ($mode eq 'status') {
  ensure_dir() or do { print "No heavy-build lease on this computer yet.\n"; exit 0 };
  my $slots = slot_count();
  my @h = holders();
  my @w = waiters();
  printf "Heavy builds on this computer: %d of %d slots in use%s.\n", scalar(@h), $slots, @w ? sprintf(', %d waiting', scalar @w) : '';
  printf "  running: %s (pid %d%s)\n", describe($_), $_->{pid}, $_->{task} ? ", task $_->{task}" : '' for @h;
  printf "  waiting: %s (pid %d%s)\n", describe($_), $_->{pid}, $_->{task} ? ", task $_->{task}" : '' for @w;
  exit 0;
}

if ($mode ne 'run') {
  print STDERR "usage: stella-heavy status | stella-heavy run [--name WHAT] -- PROGRAM ARGS...\n";
  exit 2;
}

my $what;
while (@ARGV) {
  my $a = shift @ARGV;
  if ($a eq '--name') { $what = shift @ARGV; next }
  last if $a eq '--';
  unshift @ARGV, $a;
  last;
}
my @cmd = @ARGV;
if (!@cmd) { print STDERR "stella-heavy: nothing to run\n"; exit 2 }
$what = (split m{/}, $cmd[0])[-1] unless defined $what && length $what;

sub run_command {
  my ($held) = @_;
  $ENV{STELLA_HEAVY_LEASE_HELD} = $held;
  my $pid = fork;
  if (!defined $pid) { exec { $cmd[0] } @cmd or exit 127 }
  if ($pid == 0) {
    no warnings 'exec';
    if ($^O eq 'darwin' && -x '/usr/sbin/taskpolicy') {
      exec '/usr/sbin/taskpolicy', '-c', 'utility', @cmd;
    } elsif ($^O eq 'linux') {
      POSIX::nice(10);
      for my $ionice ('/usr/bin/ionice', '/bin/ionice') {
        exec $ionice, '-c', '2', '-n', '7', @cmd if -x $ionice;
      }
    }
    exec { $cmd[0] } @cmd;
    print STDERR "stella-heavy: can't run $cmd[0]: $!\n";
    POSIX::_exit(127);
  }
  # The build gets the person's or Stella's signals from its process group; a signal sent to this runner
  # alone is passed on.
  local $SIG{INT} = sub { };
  local $SIG{TERM} = sub { kill 'TERM', $pid };
  local $SIG{HUP} = sub { kill 'HUP', $pid };
  local $SIG{QUIT} = sub { kill 'QUIT', $pid };
  my $r;
  do { $r = waitpid($pid, 0) } while ($r == -1 && $!{EINTR});
  return $?;
}

sub finish {
  my $status = shift;
  if ($status & 127) {
    my $sig = $status & 127;
    $SIG{$_} = 'DEFAULT' for qw(INT TERM HUP QUIT);
    kill $sig, $$;
    exit 128 + $sig;
  }
  exit($status >> 8);
}

if (!ensure_dir()) { finish(run_command('none')) }

my $slots = slot_count();
my @locks;
sub try_slots {
  for my $i (0 .. $slots - 1) {
    my $fh;
    open($fh, '>>', "$dir/slot-$i.lock") or next;
    if (flock($fh, LOCK_EX | LOCK_NB)) { return ($i, $fh) }
    close $fh;
  }
  return;
}

my $max_wait = ($ENV{STELLA_HEAVY_MAX_WAIT} // '') =~ /^\d+$/ ? $ENV{STELLA_HEAVY_MAX_WAIT} : 1800;
my $started = time;
my ($slot, $lock);
my $queue;
open($queue, '>>', "$dir/queue.lock");
my $in_queue = $queue && flock($queue, LOCK_EX | LOCK_NB);
($slot, $lock) = try_slots() if $in_queue || !$queue;

my $wait_file = "$dir/wait-$$.info";
if (!defined $slot) {
  my @h = holders();
  my @queued = waiters();
  my $ahead = @queued;
  print STDERR "Stella: waiting for a heavy-build slot for $what: " . scalar(@h) . " of $slots in use on this computer"
    . (@h ? " (" . join('; ', map { describe($_) } @h) . ")" : '')
    . ($ahead ? ", $ahead waiting before it" : '')
    . ". It starts by itself when one frees up; 'stella-heavy status' shows the queue.\n";
  write_info($wait_file, $what);
  local $SIG{INT} = sub { unlink $wait_file; exit 130 };
  local $SIG{TERM} = sub { unlink $wait_file; exit 143 };
  local $SIG{HUP} = sub { unlink $wait_file; exit 129 };
  my $told = time;
  while (1) {
    my $left = $started + $max_wait - time;
    last if $left <= 0;
    if (!$in_queue && $queue) {
      my $step = $left < 30 ? $left : 30;
      $in_queue = eval {
        local $SIG{ALRM} = sub { die "alarm\n" };
        alarm(int($step) + 1);
        my $ok = flock($queue, LOCK_EX);
        alarm 0;
        $ok;
      };
      alarm 0;
    }
    if ($in_queue || !$queue) {
      ($slot, $lock) = try_slots();
      last if defined $slot;
      sleep 0.5;
    }
    if (time - $told >= 120) {
      $told = time;
      print STDERR "Stella: $what still waiting for a heavy-build slot (" . ago($started) . ").\n";
    }
  }
  unlink $wait_file;
  if (defined $slot) {
    print STDERR "Stella: got a heavy-build slot after " . ago($started) . "; running $what at background priority.\n";
  } else {
    print STDERR "Stella: waited " . ago($started) . " for a heavy-build slot; running $what anyway.\n";
  }
}
close $queue if $queue;

if (!defined $slot) { finish(run_command('none')) }
my $info_file = "$dir/slot-$slot.info";
write_info($info_file, $what);
my $status = run_command(($slot + 1) . "/$slots");
my $mine = read_info($info_file);
unlink $info_file if $mine && $mine->{pid} == $$;
close $lock;
finish($status);
`;

const writeIfChanged = (file: string, source: string, mode: number): void => {
  let current: string | undefined;
  try {
    current = readFileSync(file, "utf-8");
  } catch {}
  if (current !== source) writeFileSync(file, source, "utf-8");
  chmodSync(file, mode);
};

/**
 * Writes the lease shims beside Stella's other shell shims and returns their directory, or undefined where
 * the lease can't run (Windows, no perl).
 */
export const ensureHeavyShims = (shimDir: string): { dir: string; perl: string; runner: string } | undefined => {
  if (process.platform === "win32") return undefined;
  const perl = findLeasePerl();
  if (!perl) return undefined;
  const dir = path.join(shimDir, HEAVY_SHIM_DIR_NAME);
  try {
    mkdirSync(dir, { recursive: true });
    const runner = path.join(dir, HEAVY_RUNNER_NAME);
    writeIfChanged(runner, LEASE_RUNNER_SOURCE.replace("#!/usr/bin/perl", `#!${perl}`), 0o755);
    const shim = heavyShimScript(perl);
    for (const command of HEAVY_SHIM_COMMANDS) writeIfChanged(path.join(dir, command), shim, 0o755);
    return existsSync(runner) ? { dir, perl, runner } : undefined;
  } catch {
    return undefined;
  }
};

/** Puts the lease shims first on PATH for one task-shell command, after the login profile has set PATH. */
export const withHeavyShimPath = (command: string, heavyDir: string | undefined, shell: string | undefined): string => {
  if (!heavyDir || process.platform === "win32") return command;
  const name = path.posix.basename((shell ?? "").trim()).toLowerCase();
  if (!["zsh", "bash", "sh", "dash", "ksh"].includes(name)) return command;
  return `PATH=${shSingleQuote(heavyDir)}:"$PATH"; export PATH; ${command}`;
};