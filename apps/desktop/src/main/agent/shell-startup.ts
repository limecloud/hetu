import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { bashStartup } from "./bash-shell-startup.ts";
import { fishStartup, powerShellStartup } from "./shell-startup-scripts.ts";

const zshStartup = `
if [[ -n \${HETU_SHELL_ZDOTDIR_SET-} ]]; then
  builtin export ZDOTDIR="$HETU_SHELL_ZDOTDIR"
else
  builtin unset ZDOTDIR
fi
builtin unset HETU_SHELL_ZDOTDIR_SET HETU_SHELL_ZDOTDIR

__hetu_report_cwd() {
  builtin emulate -L zsh
  builtin setopt no_multibyte
  if [[ $PWD != \${__hetu_reported_cwd-} ]]; then
    builtin typeset -g __hetu_reported_cwd=$PWD
    local encoded= byte index
    for (( index = 1; index <= $#PWD; index++ )); do
      byte=$PWD[index]
      case $byte in
        ([A-Za-z0-9/._~-]) encoded+=$byte ;;
        (*) builtin printf -v byte '%d' "'$byte"
           builtin printf -v byte '%%%02X' $(( byte & 255 ))
           encoded+=$byte ;;
      esac
    done
    builtin typeset -g __hetu_encoded_cwd=$encoded
  fi
  builtin printf '\\033]7;file://localhost%s\\007' "\${__hetu_encoded_cwd-}"
}

__hetu_command_prompt() {
  local exit_code=$?
  builtin emulate -L zsh
  if [[ -n \${__hetu_command_running-} ]]; then
    builtin printf '\\033]133;D;%s\\007' "$exit_code"
    builtin unset __hetu_command_running
  fi
  builtin printf '\\033]133;A\\007'
  __hetu_report_cwd
}

__hetu_command_start() {
  builtin printf '\\033]133;C\\007'
  builtin typeset -g __hetu_command_running=1
}

# Restore the normal startup path before the user's rc files and register standard zsh hooks.
if [[ -r "\${ZDOTDIR-$HOME}/.zshenv" ]]; then
  builtin source -- "\${ZDOTDIR-$HOME}/.zshenv"
fi
builtin typeset -ga precmd_functions preexec_functions
precmd_functions=(__hetu_command_prompt "\${precmd_functions[@]}")
preexec_functions=(__hetu_command_start "\${preexec_functions[@]}")
`;

const startupFiles = new Map<string, Promise<string>>();

async function writeStartupFile(profile: string, name: string, contents: string) {
  const directory = path.join(profile, "agent-sessions", "shell-integration");
  const file = path.join(directory, name);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (await readFile(file, "utf8").catch(() => undefined) === contents) return file;
  const temporary = path.join(directory, randomUUID());
  try {
    await writeFile(temporary, contents, { mode: 0o600, flag: "wx" });
    await rename(temporary, file);
  } finally { await unlink(temporary).catch(() => {}); }
  return file;
}

/** Preserve the selected login shell and the user's existing startup files. */
export async function prepareShellStartup(command: { binary: string; env: NodeJS.ProcessEnv }, profile: string) {
  const shell = path.basename(command.binary).toLowerCase();
  if (/^(?:pwsh|powershell)(?:\.exe)?$/.test(shell))
    return ["-NoLogo", "-NoExit", "-EncodedCommand", Buffer.from(powerShellStartup, "utf16le").toString("base64")];
  if (process.platform === "win32") return [];
  if (shell === "fish") return ["-i", "-C", fishStartup];
  if (shell !== "zsh" && shell !== "bash") return ["-i"];
  const name = shell === "zsh" ? ".zshenv" : "bash.rc";
  const key = path.join(profile, name);
  let startup = startupFiles.get(key);
  if (!startup) {
    startup = writeStartupFile(profile, name, shell === "zsh" ? zshStartup : bashStartup);
    startupFiles.set(key, startup);
  }
  const file = await startup.catch(() => undefined);
  if (!file) {
    if (startupFiles.get(key) === startup) startupFiles.delete(key);
    return ["-i"];
  }
  if (shell === "bash") return ["--rcfile", file, "-i"];
  if (command.env.ZDOTDIR !== undefined) {
    command.env.HETU_SHELL_ZDOTDIR_SET = "1";
    command.env.HETU_SHELL_ZDOTDIR = command.env.ZDOTDIR;
  }
  command.env.ZDOTDIR = path.dirname(file);
  return ["-i"];
}
