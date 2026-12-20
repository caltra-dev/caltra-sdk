import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { demoDevelopmentEnvironment } from "../../apps/test-app/server/development_env.ts";
import { DemoConfig } from "./config.ts";

/** Builds the workspace packages, then starts the Signal Room demo in either connection mode. */
class DemoCli {
  async run() {
    const config = new DemoConfig(process.argv.slice(2), demoDevelopmentEnvironment());
    const cwd = fileURLToPath(new URL("../../", import.meta.url));
    console.log(`Caltra demo: ${config.environment.CALTRA_DEMO_MODE === "stub" ? "local API stub" : "real API"}`);
    process.exitCode = await this.runChild(["run", "dev", "--workspace=@caltra/test-app", "--", "--open", "/"], cwd, config.environment);
  }
  private runChild(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<number> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.platform === "win32" ? "npm.cmd" : "npm", args, { cwd, env, stdio: "inherit" });
      const stop = () => child.kill("SIGTERM");
      process.once("SIGINT", stop); process.once("SIGTERM", stop);
      child.once("error", reject);
      child.once("exit", code => { process.off("SIGINT", stop); process.off("SIGTERM", stop); resolve(code ?? 0); });
    });
  }
}
void new DemoCli().run().catch(() => { console.error("Demo could not start. Check the selected options and connection configuration."); process.exitCode = 1; });
