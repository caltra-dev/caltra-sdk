import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

/** Read local demo settings in Node without passing dotenv values to the bundler. */
export function demoDevelopmentEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const settings: NodeJS.ProcessEnv = {};
  for (const file of [".env", ".env.local", ".env.development", ".env.development.local"]) {
    try {
      Object.assign(settings, parseEnv(readFileSync(new URL(`../${file}`, import.meta.url), "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return { ...settings, ...environment };
}
