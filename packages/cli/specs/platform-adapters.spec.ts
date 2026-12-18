import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseClaudeLogin, readClaudeLogin } from "../src/claude-login";
import { renderGuide } from "../src/guide";
import { serviceFile, WorkerService } from "../src/service";
import { gzipSync } from "node:zlib";
import { defaultAcceleratorLock, IMAGE_STATE_DIR } from "@kado/worker";
import { detectHostTarget, detectWslSystemd } from "../src/platform/detect";
import {
  getHostAdapter,
  legacyHost,
  releaseAdapter,
  resolveHostAdapter,
} from "../src/platform/registry";
import { HOST_TARGETS, RELEASE_TARGETS } from "../src/platform/types";
import { createCliUi } from "../src/ui";
import { update } from "../src/update";

const distro = { WSL_DISTRO_NAME: "Ubuntu" };
for (const [platform, env, target] of [
  ["win32", distro, "windows-powershell"],
  ["darwin", distro, "macos"],
  ["freebsd", distro, "unix"],
  ["linux", distro, "windows-wsl"],
  ["linux", { WSL_INTEROP: "/run/WSL/1_interop" }, "windows-wsl"],
] as const) {
  test(`${platform} with ${Object.keys(env).join()} resolves before kernel probing`, () => {
    let reads = 0;
    const readProcVersion = () => {
      reads++;
      return "Linux";
    };
    expect(detectHostTarget({ platform, env, readProcVersion })).toBe(target);
    expect(reads).toBe(0);
  });
}

for (const [version, target] of [
  ["Linux 4.4.0-Microsoft", "windows-wsl"],
  ["Linux 6.1-wSl2", "windows-wsl"],
  ["Linux 6.1-generic", "linux"],
  [undefined, "linux"],
] as const) {
  test(`Linux with /proc/version ${version} resolves to ${target}`, () => {
    const probe = {
      platform: "linux",
      env: { WSL_DISTRO_NAME: "", WSL_INTEROP: "" },
      readProcVersion: () => version,
      hasSystemd: () => false,
    } as const;
    expect(detectHostTarget(probe)).toBe(target);
    expect(resolveHostAdapter(probe).target).toBe(target);
  });
}

const denied = (): never => {
  throw new Error("permission denied");
};

test("unreadable probes imply neither WSL nor service support", () => {
  const probe = {
    platform: "linux",
    env: {},
    readProcVersion: denied,
    hasSystemd: denied,
  } as const;
  expect(detectHostTarget(probe)).toBe("linux");
  expect(detectWslSystemd(probe)).toBeFalse();
  expect(
    resolveHostAdapter({ ...probe, env: distro }).service.supported,
  ).toBeFalse();
});

test("registry prioritizes adapter, target, platform, then legacy OS", () => {
  const adapter = getHostAdapter("linux");
  const options = { os: "darwin", platform: "win32" } as const;
  expect(resolveHostAdapter(adapter)).toBe(adapter);
  expect(resolveHostAdapter({ adapter, target: "macos" })).toBe(adapter);
  expect(resolveHostAdapter({ ...options, target: "linux" }).target).toBe(
    "linux",
  );
  expect(resolveHostAdapter(options).target).toBe("windows-powershell");
  expect(resolveHostAdapter({ os: "darwin" }).target).toBe("macos");
  expect(resolveHostAdapter("win32").target).toBe(legacyHost(true).target);
  expect(resolveHostAdapter("linux").target).toBe(legacyHost(false).target);
});

const home = "/users/test";
test("WSL defers the user manager probe and shares its decision", () => {
  let probes = 0;
  const adapter = getHostAdapter("windows-wsl", {
    hasSystemd: () => {
      probes++;
      return false;
    },
  });
  expect(adapter.releasePlatform("x64")).toBe("linux-x64");
  expect(adapter.updater.binaryName).toBe("kado");
  expect(probes).toBe(0);
  expect(adapter.service.supported).toBeFalse();
  expect(adapter.updater.shouldRestartService).toBeFalse();
  expect(adapter.guide.quickstartWorkerNote).toContain("foreground");
  expect(probes).toBe(1);
  expect(detectWslSystemd({ hasSystemd: () => true })).toBeTrue();
});

test("legacy Claude OS strings cannot select inherited properties or the Keychain", async () => {
  for (const os of ["constructor", "__proto__", "toString", "macos"]) {
    expect(
      await readClaudeLogin({
        os,
        keychain: async () => '{"claudeAiOauth":{"accessToken":"keychain"}}',
        readText: async () => '{"claudeAiOauth":{"accessToken":"file"}}',
      }),
    ).toEqual({ accessToken: "file" });
  }
});

test("only the Linux platform probe detects WSL, not legacy selectors or explicit targets", () => {
  const previous = process.env;
  try {
    process.env = { ...previous, ...distro };
    const probe = { platform: "linux", hasSystemd: () => false } as const;
    expect(resolveHostAdapter("linux").target).toBe("linux");
    expect(resolveHostAdapter({ os: "linux" }).target).toBe("linux");
    expect(resolveHostAdapter({ ...probe, target: "linux" }).target).toBe(
      "linux",
    );
    expect(resolveHostAdapter({ ...probe, os: "linux" }).target).toBe(
      "windows-wsl",
    );
    expect(resolveHostAdapter(probe).target).toBe("windows-wsl");
  } finally {
    process.env = previous;
  }
});

test("Claude accepts extra fields and missing expiry but rejects overflowing expiry", () => {
  expect(
    parseClaudeLogin(
      '{"extra":true,"claudeAiOauth":{"accessToken":"test","refreshToken":"private"}}',
    ),
  ).toEqual({ accessToken: "test" });
  for (const expiry of ["-1e400", "1e400"]) {
    expect(
      parseClaudeLogin(
        `{"claudeAiOauth":{"accessToken":"test","expiresAt":${expiry}}}`,
      ),
    ).toBeUndefined();
  }
});

for (const os of ["win32", "freebsd"] as const) {
  test(`${os} preserves path lookup without permitting service changes`, () => {
    const worker = new WorkerService({ os, home, env: {} });
    expect(serviceFile(os, home, {})).toBe(
      join(home, ".config", "systemd", "user", "kado-worker.service"),
    );
    expect(worker.file).toBe(serviceFile(os, home, {}));
    expect(() => worker.start()).toThrow("kado worker start");
  });
}
test("unsupported Windows path queries use native separators", () => {
  const drive = "C:\\Users\\Pat";
  expect(serviceFile("win32", drive, {})).toBe(
    join(drive, ".config", "systemd", "user", "kado-worker.service"),
  );
});

for (const [os, restart] of [
  ["darwin", "kickstart"],
  ["linux", "restart"],
] as const) {
  test(`${os} skips restart when the worker is inactive`, () => {
    const worker = new WorkerService({
      os,
      run: (_, args) => {
        expect(args).not.toContain(restart);
        return { code: 1, output: "inactive" };
      },
    });
    expect(worker.restartIfRunning()).toBeFalse();
  });
  test(`${os} reports a successful restart`, () => {
    const worker = new WorkerService({
      os,
      run: () => ({ code: 0, output: "" }),
    });
    expect(worker.restartIfRunning()).toBeTrue();
  });
  test(`${os} surfaces a failed restart of an active worker`, () => {
    const worker = new WorkerService({
      os,
      run: (_, args) => ({
        code: args.includes(restart) ? 1 : 0,
        output: "restart denied",
      }),
    });
    expect(() => worker.restartIfRunning()).toThrow("restart denied");
  });
}

test.skipIf(process.platform === "win32")(
  "a restart failure warns without undoing the installed release",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "kado-restart-"));
    try {
      const dir = join(root, "kado", "releases", "1.1.0");
      const body = gzipSync("new binary");
      const sha = createHash("sha256").update(body).digest("hex");
      const file = "kado-1.1.0-linux-x64.gz";
      await mkdir(dir, { recursive: true });
      await symlink("1.0.0", join(root, "current"));
      await writeFile(join(dir, file), body);
      await writeFile(
        join(root, "kado", "install.sh"),
        `KADO_VERSION="1.1.0"\nKADO_LINUX_X64_FILE="${file}"\nKADO_LINUX_X64_SHA256="${sha}"\n`,
      );
      const messages: string[] = [];
      const outcome = await update({
        root,
        base: pathToFileURL(root).href,
        platform: "linux-x64",
        busy: () => Promise.resolve(false),
        versionOf: () => "1.1.0",
        restart: denied,
        log: (line) => messages.push(line),
      });
      expect(outcome).toEqual({
        kind: "updated",
        from: "1.0.0",
        to: "1.1.0",
        restarted: false,
      });
      expect(await readlink(join(root, "current"))).toBe("1.1.0");
      expect(await readFile(join(root, "current", "bin", "kado"), "utf8")).toBe(
        "new binary",
      );
      expect(messages.join("\n")).toMatch(
        /warning:.*restart.*permission denied/i,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
const socket = "/var/run/docker.sock";
const ui = createCliUi({ mode: "none", unicode: false, isTTY: false });
const matrix = [
  [
    "windows-powershell",
    "win32",
    "Windows PowerShell",
    "windows",
    false,
    "Docker Desktop",
  ],
  ["windows-wsl", "linux", "Windows (WSL2)", "linux", true, "WSL2 integration"],
  [
    "windows-wsl",
    "linux",
    "Windows (WSL2)",
    "linux",
    false,
    "WSL2 integration",
  ],
  ["macos", "darwin", "macOS", "darwin", true, "OrbStack"],
  ["linux", "linux", "Linux", "linux", true, "Docker Engine"],
  ["unix", "freebsd", "Unix", undefined, false, "Docker-compatible"],
] as const;

test("matrix covers every host target", () => {
  expect(new Set(matrix.map(([target]) => target))).toEqual(
    new Set(HOST_TARGETS),
  );
});

for (const [artifact, target] of RELEASE_TARGETS) {
  test(`${artifact} maps back to its native release adapter`, () => {
    const adapter = releaseAdapter(artifact);
    expect(adapter.target).toBe(target);
    expect(adapter.releasePlatform()).toBe(artifact);
    expect(
      releaseAdapter(artifact, { platform: adapter.os }).releasePlatform(),
    ).toBe(artifact);
    expect(() =>
      releaseAdapter(artifact, { target: "unix", platform: "freebsd" }),
    ).toThrow("incompatible");
  });
}

test("explicit release rejects every contradictory selector", () => {
  const adapter = getHostAdapter("linux");
  for (const options of [
    { os: "darwin" },
    { arch: "arm64" },
    { platform: "win32", adapter },
    { target: "macos", adapter },
    { os: "darwin", platform: "linux" },
  ] as const) {
    expect(() => releaseAdapter("linux-x64", options)).toThrow("incompatible");
  }
  expect(releaseAdapter("linux-x64", { os: "linux", arch: "x64" }).target).toBe(
    "linux",
  );
});

test("an injected adapter must match the artifact even with an explicit arch", () => {
  const adapter = getHostAdapter("linux", { arch: "arm64" });
  expect(() => releaseAdapter("linux-x64", { adapter })).toThrow(
    "incompatible",
  );
  expect(() => releaseAdapter("linux-x64", { adapter, arch: "x64" })).toThrow(
    "incompatible",
  );
  expect(releaseAdapter("linux-arm64", { adapter })).toBe(adapter);
  expect(() => releaseAdapter("linux-arm64", { adapter, arch: "x64" })).toThrow(
    "incompatible",
  );
});

test("an explicit WSL release retains the foreground service policy", () => {
  const adapter = getHostAdapter("windows-wsl", {
    arch: "x64",
    hasSystemd: () => false,
  });
  expect(releaseAdapter("linux-x64", { adapter })).toBe(adapter);
  expect(() => releaseAdapter("windows-x64", { adapter })).toThrow(
    "incompatible",
  );
});

const bytes = Buffer.from("release");
for (const [target, os, label, release, supported, hint] of matrix) {
  const windows = os === "win32";
  const mac = os === "darwin";
  const wsl = target === "windows-wsl";
  const env = { XDG_DATA_HOME: "/data", XDG_CONFIG_HOME: "/config" };
  const adapter = getHostAdapter(target, {
    platform: os,
    arch: "x64",
    env,
    home,
    hasSystemd: () => supported,
  });
  const { paths, containers, service, updater, runtime, guide } = adapter;
  const arm =
    release && release !== "windows"
      ? (`${release}-arm64` as const)
      : undefined;
  const expected = windows
    ? {
        delimiter: ";",
        executable: "docker.exe",
        entry: "bin dir",
        bin: "\\users\\test\\.local\\bin",
        lock: `${IMAGE_STATE_DIR}/accelerator.lock`,
        binary: "kado.exe",
        extension: "exe",
        installer: "install.ps1",
        body: bytes,
        signals: [],
        tokenPrefix: "$env:",
        noPull: "Linux container mode",
      }
    : {
        delimiter: ":",
        executable: "docker",
        entry: '"bin dir"',
        bin: "/users/test/.local/bin",
        lock: defaultAcceleratorLock(os, env),
        binary: "kado",
        extension: "gz",
        installer: "install.sh",
        body: gzipSync(bytes),
        signals: ["SIGINT" as const],
        tokenPrefix: "export ",
        noPull: "--no-pull",
      };
  const extra = mac ? ["/users/test/.orbstack/bin/docker"] : [];
  const missingCli = wsl ? "WSL2" : "docker";
  const start = target === "unix" ? "container runtime" : hint;
  const daemonHint =
    target === "linux" ? "start Docker Engine or Docker Desktop" : start;
  const message = wsl
    ? "systemd=true"
    : windows
      ? "foreground only"
      : "foreground";
  const source = mac ? "keychain" : "file";
  const help = supported ? "worker service" : "worker start";
  const wslMode = supported
    ? "systemd user login service"
    : "kado worker start in the foreground";

  describe(`${target} (${supported ? "service" : "foreground"})`, () => {
    test("identity and release architecture", () => {
      expect(adapter).toMatchObject({
        target,
        os,
        label,
        isWindows: windows,
        isPosix: !windows,
        isWsl: wsl,
      });
      expect(adapter.releasePlatform()).toBe(release && `${release}-x64`);
      expect(adapter.releasePlatform("arm64")).toBe(arm);
      expect(adapter.releasePlatform("ia32")).toBeUndefined();
    });

    test("launcher paths and lock namespace", () => {
      expect(paths.delimiter).toBe(expected.delimiter);
      expect(paths.executableName("docker")).toBe(expected.executable);
      expect(paths.executableName("docker.exe")).toBe("docker.exe");
      expect(paths.normalizePathEntry('"bin dir"')).toBe(expected.entry);
      expect(paths.servicePath(home).split(paths.delimiter)[0]).toBe(
        expected.bin,
      );
      expect(paths.workerLockPath(true)).toBe(expected.lock);
      expect(paths.workerLockPath("/locks/gpu")).toBe("/locks/gpu");
    });

    test("socket discovery and recovery instructions", () => {
      const sockets = {
        "windows-powershell": [],
        "windows-wsl": [socket],
        macos: [
          socket,
          "/users/test/.orbstack/run/docker.sock",
          "/users/test/.docker/run/docker.sock",
        ],
        linux: [socket, "/users/test/.docker/desktop/docker.sock"],
        unix: [socket],
      };
      expect(containers.sockets(home)).toEqual(sockets[target]);
      expect(containers.extraBinaries(home)).toEqual(extra);
      expect(containers.runtimeHint).toContain(hint);
      expect(containers.guideRuntimeSummary).toContain(hint);
      expect(containers.missingBinaryDetail).toContain(expected.executable);
      expect(containers.missingCliHint).toContain(missingCli);
      expect(containers.daemonStoppedHint("docker")).toContain(daemonHint);
      expect(containers.nextStepHint(true)).toContain(start);
      expect(containers.nextStepHint(false)).toContain(expected.noPull);
    });

    if (!supported) {
      test("foreground refusal", () => {
        expect(service.supported).toBeFalse();
        expect(() => service.serviceFile(home, env)).toThrow(
          "kado worker start",
        );
        expect(serviceFile(adapter, home, env)).toBe(
          join("/config", "systemd", "user", "kado-worker.service"),
        );
        expect(() => new WorkerService({ adapter }).start()).toThrow(
          "kado worker start",
        );
        expect(service.unsupportedMessage).toContain(message);
      });
    } else {
      const expectedFile = mac
        ? "/users/test/Library/LaunchAgents/org.openhi.kado.worker.plist"
        : "/config/systemd/user/kado-worker.service";
      const marker = mac
        ? "<key>RunAtLoad</key>"
        : "ExecStart=kado worker start";
      test("service registration", () => {
        expect(service.supported).toBeTrue();
        const file = service.serviceFile(home, env);
        expect(file).toBe(expectedFile);
        const definition = service.renderDefinition({
          home,
          program: ["kado", "worker", "start"],
          path: paths.servicePath(home),
          logDir: home,
        });
        expect(definition).toContain(marker);
        expect(definition).toContain("/users/test/worker.log");
      });
    }

    test("update packaging, management and restart policy", () => {
      expect(updater.binaryName).toBe(expected.binary);
      expect(updater.extension).toBe(expected.extension);
      expect(updater.allowExternalCheck).toBe(windows);
      expect(updater.shouldRestartService).toBe(supported);
      expect(
        updater.isManaged({ exe: "/bin/kado", executable: "/other/kado" }),
      ).toBe(!windows);
      expect(
        updater.unmanagedError(home, "https://example.org").message,
      ).toContain(expected.installer);
      expect(updater.extractBinary(expected.body)).toEqual(bytes);
    });

    test("signal forwarding, terminal overrides and credential source", async () => {
      const signals: (NodeJS.Signals | number | undefined)[] = [];
      runtime.forwardStopSignal(
        { kill: (signal) => signals.push(signal) > 0 },
        "SIGINT",
      );
      expect(signals).toEqual(expected.signals);
      expect(runtime.detectUnicodeSupport({})).toBe(mac);
      expect(runtime.detectUnicodeSupport({ LANG: "en_US.UTF-8" })).toBe(
        !windows,
      );
      expect(runtime.detectUnicodeSupport({ WT_SESSION: "id" })).toBeTrue();
      expect(
        runtime.detectUnicodeSupport({ TERM: "dumb", WT_SESSION: "id" }),
      ).toBeFalse();
      expect(
        runtime.detectUnicodeSupport({ KADO_ASCII: "1", WT_SESSION: "id" }),
      ).toBeFalse();
      const login = await runtime.readClaudeLogin({
        keychain: async () => '{"claudeAiOauth":{"accessToken":"keychain"}}',
        readText: async () => '{"claudeAiOauth":{"accessToken":"file"}}',
      });
      expect(login).toEqual({ accessToken: source });
    });

    if (wsl) {
      test("quickstart installs the Linux CLI and explains the WSL worker mode", () => {
        const note = renderGuide("quickstart", ui, adapter);
        expect(note).toContain("Install the Linux CLI inside WSL");
        expect(note.indexOf("install.sh")).toBeLessThan(
          note.indexOf("kado login"),
        );
        expect(note).toContain(
          "curl -fsSL https://dist.openhi.org/kado/install.sh | sh",
        );
        expect(note).toContain("Docker Desktop with WSL2 integration");
        expect(note).toContain(wslMode);
      });
    }

    test("guide matches host shell and available service commands", () => {
      const rows = new Set(
        guide.credentialStorageRows(ui).map((row) => row.label),
      );
      expect(rows.has("WSL")).toBe(wsl);
      expect(rows.has("Background service")).toBe(supported);
      expect(guide.quickstartWorkerNote).toContain(hint);
      expect(guide.quickstartExtraVerifyLines(ui)).toHaveLength(
        Number(!supported),
      );
      expect(guide.workerHelpServiceLine(ui)).toContain(help);
      expect(guide.claudeLoginScope.includes("service install")).toBe(
        supported,
      );
      expect(guide.claudeTokenHint).toBe(
        `${expected.tokenPrefix}CLAUDE_CODE_OAUTH_TOKEN`,
      );
    });
  });
}

test("PowerShell rejects host and relative accelerator locks", () => {
  const { paths } = getHostAdapter("windows-powershell");
  for (const lock of ["C:\\locks\\gpu", "locks/gpu", "/locks\\gpu"]) {
    expect(() => paths.workerLockPath(lock)).toThrow("absolute Linux path");
  }
});
