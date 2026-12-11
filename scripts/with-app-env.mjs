#!/usr/bin/env node
/**
 * Run a command with `.grok/app-env.json` merged into its environment.
 *
 * `dev`, `build` and `preview` all route through this wrapper, so the dev
 * server, the built bundle and the preview server can never disagree about
 * `VITE_AUTH_ENABLED` — a divergence that only shows up as a built-output
 * mismatch long after the fact. Anything that starts Vite directly bypasses it.
 *
 * Only `VITE_`-prefixed keys are honored: the file is a build flag carrier, not
 * a secret store, and only `VITE_` vars reach the browser anyway. A real
 * `process.env` entry always wins, so an explicit override still works.
 *
 * That precedence also means the file governs this workspace only. A deployed
 * build runs with the provider's project env, where the deployer sets
 * `VITE_AUTH_ENABLED` itself (today unconditionally `"true"`), so the deployed
 * flag is the platform's, not this file's.
 *
 * Vite picks the values up because `loadEnv` prefix-matches entries already in
 * `process.env`, which is why the merge has to happen before Vite starts.
 */
import { spawn } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const APP_ENV_REL_PATH = ".grok/app-env.json";

const VITE_PREFIX = "VITE_";

/**
 * Parse an app-env document, keeping only `VITE_`-prefixed string entries.
 * Anything unparseable is an empty environment — a workspace without the file
 * must behave exactly like today (auth on, no overrides).
 */
export function parseAppEnv(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const env = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!key.startsWith(VITE_PREFIX)) continue;
    if (typeof value !== "string") continue;
    env[key] = value;
  }
  return env;
}

/** The app env recorded under `root`, or `{}` when the file is absent. */
export function readAppEnv(root) {
  try {
    return parseAppEnv(readFileSync(join(root, APP_ENV_REL_PATH), "utf8"));
  } catch {
    return {};
  }
}

/** File values under the process environment: an explicit override wins. */
export function mergeAppEnv(appEnv, processEnv) {
  return { ...appEnv, ...processEnv };
}

/**
 * Translate a child's `exit` `(code, signal)` into this process's exit status.
 *
 * Do not re-raise the signal with `process.kill(process.pid, signal)`: under
 * qemu-user (amd64 image builds on an arm host) a self-directed signal is
 * routinely delivered as SIGSEGV to the wrong process, which takes down the
 * test worker and fails the image build. `128 + signo` is what a shell reports
 * for a signal-killed command, so a cancelled `vite build` is still a failure.
 */
export function exitStatusFromChild(code, signal) {
  if (signal) {
    const signo = osConstants.signals[signal];
    return 128 + (typeof signo === "number" ? signo : 1);
  }
  return code ?? 1;
}

/** The workspace root (this file lives in `<root>/scripts/`). */
export function projectRoot() {
  return dirname(dirname(fileURLToPath(import.meta.url)));
}

/**
 * Resolve a bare command name the way a shell would, so `vite` finds
 * `node_modules/.bin/vite` on POSIX and `vite.cmd` on Windows (where a
 * non-shell spawn would otherwise fail with ENOENT).
 *
 * Windows also gets batch files through `cmd.exe`: since Node 20.12 a `.cmd`
 * or `.bat` spawned without a shell raises EINVAL, so when resolution lands
 * on one the caller must go via `spawnViaCmd`.
 *
 * Returns `{ file, viaCmd }`; a command that is already a path, or one nothing
 * better than its bare name can be found for, comes back untouched — the
 * caller's spawn then reports the original error verbatim.
 */
export function resolveExecutable(command, env = process.env) {
  const isWindows = process.platform === "win32";
  const looksLikePath = /[\\/]/.test(command) || /\.[a-z]+$/i.test(command);
  if (!isWindows || looksLikePath || !command) {
    return { file: command, viaCmd: false };
  }

  // PATHEXT order decides which sibling of a name wins, exactly like cmd does;
  // the bare name itself is the last resort (e.g. POSIX-style shims).
  const path = env.PATH ?? env.Path ?? "";
  const exts = [
    ...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean),
    "",
  ];
  for (const dir of path.split(";")) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, command + ext.toLowerCase());
      try {
        // statSync (not accessSync): only real files count as executables,
        // and a directory named like the command must not shadow it.
        if (statSync(candidate).isFile()) {
          return { file: candidate, viaCmd: /\.(cmd|bat)$/i.test(candidate) };
        }
      } catch {
        // Not in this directory; keep looking.
      }
    }
  }
  return { file: command, viaCmd: false };
}

/** An argument as cmd.exe should see it: plain tokens bare, anything else double-quoted. */
function cmdArg(arg) {
  const text = String(arg);
  return /^[\w\-./:=@\\+,]+$/.test(text) ? text : `"${text.replace(/"/g, '""')}"`;
}

/**
 * The `/c` command line for a batch shim: the shim path is always quoted and the
 * whole line is wrapped once more, because `/s` strips exactly the first and
 * last quote. Without the outer pair a shim under `C:\Program Files\...` ran as
 * `C:\Program` ("'C:\Program' is not recognized").
 */
export function cmdLine(file, args) {
  return `"${[`"${file}"`, ...args.map(cmdArg)].join(" ")}"`;
}

/**
 * Spawn a resolved Windows batch shim through `cmd.exe` — Node >= 20.12
 * refuses direct `.cmd`/`.bat` spawns (EINVAL). `/d /s /c "<line>"` mirrors how
 * npm runs its own shims; the line is passed verbatim so Node adds no quoting.
 */
export function spawnViaCmd(file, args, options) {
  return spawn("cmd.exe", ["/d", "/s", "/c", cmdLine(file, args)], {
    ...options,
    windowsVerbatimArguments: true,
  });
}

/**
 * Whether `moduleUrl` is the script node was asked to run.
 *
 * Both sides are resolved through symlinks: node realpaths `import.meta.url`
 * but leaves `process.argv[1]` as typed, so comparing them raw makes a CLI
 * launched through a symlinked path (`/tmp` on macOS) a silent no-op.
 */
export function isMainModule(moduleUrl) {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === fileURLToPath(moduleUrl);
  } catch {
    return false;
  }
}

function main(argv) {
  const [command, ...args] = argv;
  if (!command) {
    console.error("usage: node scripts/with-app-env.mjs <command> [args…]");
    process.exit(2);
  }
  const env = mergeAppEnv(readAppEnv(projectRoot()), process.env);
  const { file, viaCmd } = resolveExecutable(command, env);
  const child = viaCmd
    ? spawnViaCmd(file, args, { stdio: "inherit", env })
    : spawn(file, args, { stdio: "inherit", env });
  // The dev server is long-running and is stopped by signalling this wrapper.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => child.kill(signal));
  }
  child.on("error", (err) => {
    console.error(`[with-app-env] failed to run ${command}:`, err?.message || err);
    process.exit(127);
  });
  child.on("exit", (code, signal) => {
    process.exit(exitStatusFromChild(code, signal));
  });
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2));
}
