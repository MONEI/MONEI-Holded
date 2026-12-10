import { execFileSync } from "node:child_process";
import { join } from "node:path";

export const generatedDirectory = new URL("../.generated/", import.meta.url);
export const generatedEnvFile = "e2e/.generated/app.env";

export function compose(
  args: string[],
  { capture = false, env = process.env }: { capture?: boolean; env?: NodeJS.ProcessEnv } = {},
): string {
  const project = process.env.E2E_PROJECT;
  if (!project) {
    throw new Error("E2E_PROJECT must name the Compose project");
  }

  try {
    return execFileSync("docker", ["compose", "-p", project, "--profile", "e2e", ...args], {
      cwd: join(import.meta.dirname, "../.."),
      encoding: "utf8",
      env,
      stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    }) ?? "";
  } catch {
    throw new Error(`Docker Compose failed while running ${args.join(" ")}`);
  }
}
