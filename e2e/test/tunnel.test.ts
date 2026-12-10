import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startTunnel } from "../scripts/tunnel.ts";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
vi.mock("node:fs/promises", () => ({ mkdir: vi.fn(), writeFile: vi.fn() }));
vi.mock("node:timers/promises", () => ({
  setTimeout: (delay: number) => new Promise((resolve) => setTimeout(resolve, delay)),
}));

const appUrl = "https://app-fixture.trycloudflare.com";
const registered = "Registered tunnel connection";

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("E2E_PROJECT", "tunnel-fixture");
  vi.mocked(execFileSync).mockReset();
  vi.mocked(writeFile).mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function mockDocker(reply: (args: string[]) => string) {
  vi.mocked(execFileSync).mockImplementation((file, args) => {
    expect(file).toBe("docker");
    expect(args?.slice(0, 5)).toEqual(["compose", "-p", "tunnel-fixture", "--profile", "e2e"]);
    return reply(args!.slice(5));
  });
}

function getRecreationCommands() {
  return vi.mocked(execFileSync).mock.calls
    .flatMap(([, args]) => args?.includes("--force-recreate") ? [args.slice(5)] : []);
}

it("recreates a rate-limited tunnel after 15 s and writes its URL as PUBLIC_BASE_URL", async () => {
  let recreated = false;
  mockDocker((args) => {
    if (args.includes("--force-recreate")) recreated = true;
    if (args[0] !== "logs") return "";
    return recreated ? `${appUrl}\n${registered}` : "Quick tunnel request returned HTTP 429";
  });

  const started = expect(startTunnel()).resolves.toBe(appUrl);
  await vi.advanceTimersByTimeAsync(14_999);
  expect(recreated).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await started;
  expect(getRecreationCommands()).toEqual([["up", "-d", "--no-deps", "--force-recreate", "cloudflared"]]);
  expect(writeFile).toHaveBeenCalledWith("e2e/.generated/app.env", `PUBLIC_BASE_URL=${appUrl}\n`, { mode: 0o600 });
});

it("fails after three recreations when the URL never registers and masks the host in the diagnostics", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  mockDocker((args) => {
    if (args[0] !== "logs") return "";
    return `${appUrl}\nUnable to reach the edge for APP-FIXTURE.trycloudflare.com`;
  });

  const rejected = expect(startTunnel()).rejects.toThrow("Timed out waiting for the Cloudflare quick tunnel");
  await vi.runAllTimersAsync();
  await rejected;
  expect(getRecreationCommands()).toHaveLength(3);
  expect(error).toHaveBeenCalledWith("[cloudflared] Last log lines:\nhttps://[masked]\nUnable to reach the edge for [masked]");
  expect(writeFile).not.toHaveBeenCalled();
});
