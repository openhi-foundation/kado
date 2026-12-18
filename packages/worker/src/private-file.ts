import { spawnSync } from "node:child_process";
import type { SpawnSyncReturns } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

// Windows PowerShell ships with .NET Framework's ACL-aware FileStream.
// Create an owner-only file, verify its actual ACL, then copy raw stdin.
// No user-controlled path or secret is interpolated into the command.
const windowsAcl = `
$ErrorActionPreference = 'Stop'
trap { Write-Output $_.Exception.Message; exit 1 }
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$sid = [Security.Principal.SecurityIdentifier]
$path = $env:KADO_PRIVATE_PATH
function Assert-Private($acl) {
  $rules = $acl.GetAccessRules($true, $true, $sid)
  if (!$acl.AreAccessRulesProtected -or !$acl.GetOwner($sid).Equals($user) -or
      $rules.Count -ne 1 -or !$rules[0].IdentityReference.Equals($user) -or
      $rules[0].AccessControlType -ne 'Allow') {
    throw 'Expected only the current user to have access'
  }
}
if ($env:KADO_PRIVATE_ACTION -eq 'check') {
  Assert-Private ([IO.File]::GetAccessControl($path))
} else {
  $acl = [Security.AccessControl.FileSecurity]::new()
  $acl.SetOwner($user)
  $acl.SetAccessRuleProtection($true, $false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', 'Allow'))
  $file = [IO.FileStream]::new($path, 'CreateNew', 'FullControl', 'None', 4096, 'None', $acl)
  try {
    Assert-Private ($file.GetAccessControl())
    [Console]::OpenStandardInput().CopyTo($file)
  } finally {
    $file.Dispose()
  }
}
`;

// Why PowerShell did not start, else what the script's trap printed, else
// what PowerShell itself reported when the script never got to run.
const refusal = (ran: SpawnSyncReturns<string>) =>
  ran.error?.message ?? (ran.stdout.trim() || ran.stderr.trim());

const windowsPrivateFile = (path: string, contents?: string) => {
  const powershell = join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );

  const ran = spawnSync(
    powershell,
    ["-NoProfile", "-NonInteractive", "-Command", windowsAcl],
    {
      env: {
        ...process.env,
        KADO_PRIVATE_PATH: resolve(path),
        KADO_PRIVATE_ACTION: contents === undefined ? "check" : "create",
      },
      input: Buffer.from(contents ?? ""),
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000,
    },
  );

  if (ran.status !== 0) {
    throw new Error(
      `Cannot verify owner-only Windows permissions for ${path}: ${refusal(ran)}`,
      { cause: ran.error },
    );
  }
};

export const assertOwnerOnlyMode = async (path: string): Promise<void> => {
  if (process.platform === "win32") {
    return windowsPrivateFile(path);
  }

  const mode = (await stat(path)).mode % 0o1000;

  if (mode % 0o100 !== 0) {
    throw new Error(
      `${path} is readable by others (mode ${mode.toString(8)}); run chmod 600 on it`,
    );
  }
};

export const writePrivateFileSync = (
  path: string,
  contents: string,
  options: { readonly exclusive?: boolean } = {},
): void => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });

  if (process.platform !== "win32") {
    writeFileSync(path, contents, {
      flag: options.exclusive ? "wx" : "w",
      mode: 0o600,
    });
    chmodSync(path, 0o600);

    return;
  }

  // Publish only complete files, replacing any previous Windows ACL.
  const temp = `${path}.${randomUUID()}`;

  try {
    windowsPrivateFile(temp, contents);

    if (options.exclusive) {
      linkSync(temp, path);
    } else {
      renameSync(temp, path);
    }
  } finally {
    rmSync(temp, { force: true });
  }
};

export const writePrivateFile = async (
  path: string,
  contents: string,
): Promise<void> => {
  writePrivateFileSync(path, contents);
};
