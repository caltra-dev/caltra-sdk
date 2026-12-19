import { createRsbuild, type RsbuildDevServer, type ServerConfig } from "@rsbuild/core";

/** Exercise Rsbuild's middleware stack without compiling the browser bundle for every test. */
export async function createTestAppServer(config: ServerConfig): Promise<RsbuildDevServer> {
  const rsbuild = await createRsbuild({
    loadEnv: false,
    config: {
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0, printUrls: false, compress: false, ...config },
    },
  });
  const server = await rsbuild.createDevServer({ runCompile: false });
  await server.listen();
  return server;
}
