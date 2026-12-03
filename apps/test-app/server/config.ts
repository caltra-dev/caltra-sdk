import type { CaltraAgentCapability } from "@caltra/server";
import { z } from "zod";

const DemoCapabilitySchema = z.enum(["attachments", "web_search", "background_execution", "display_artifacts", "interactive_approval", "receive_external_events"]);

const ServerEnvironmentSchema = z.object({
  CALTRA_API_KEY: z.string().min(1),
  CALTRA_API_URL: z.url().default("https://api.caltra.dev"),
  CALTRA_BROWSER_API_URL: z.url().optional(),
  CALTRA_TENANT_USER_EXTERNAL_ID: z.string().min(1).default("sdk-test-user"),
  CALTRA_WORKSPACE_ID: z.string().uuid().optional(),
  /** Capabilities the demo keeps on its agent whenever the Browser tools switch re-syncs them. */
  CALTRA_DEMO_CAPABILITIES: z.string().default("web_search,attachments")
    .transform((value) => value.split(",").map((item) => item.trim()).filter(Boolean))
    .pipe(z.array(DemoCapabilitySchema)),
});

/** Resolves secrets at the Vite server boundary so browser modules cannot import them. */
export class TestAppServerConfig {
  readonly apiKey: string;
  readonly apiUrl: string;
  readonly browserApiUrl: string;
  readonly tenantUserExternalId: string;
  readonly workspaceId: string | undefined;
  readonly demoCapabilities: CaltraAgentCapability[];

  constructor(environment: Record<string, string | undefined>) {
    // npm exposes `npm run` options as npm_config_* values. Resolve those first so
    // command-line overrides remain optional and the .env configuration stays useful.
    const value = ServerEnvironmentSchema.parse({
      CALTRA_API_KEY: environment.npm_config_caltra_api_key ?? environment.npm_config_api_key ?? environment.CALTRA_API_KEY,
      CALTRA_API_URL: environment.npm_config_caltra_url ?? environment.CALTRA_API_URL,
      CALTRA_BROWSER_API_URL: environment.CALTRA_BROWSER_API_URL,
      CALTRA_TENANT_USER_EXTERNAL_ID:
        environment.npm_config_tenant_user_external_id
        ?? environment.CALTRA_TENANT_USER_EXTERNAL_ID,
      CALTRA_WORKSPACE_ID:
        environment.npm_config_workspace_id ?? environment.CALTRA_WORKSPACE_ID,
      CALTRA_DEMO_CAPABILITIES: environment.CALTRA_DEMO_CAPABILITIES,
    });
    this.apiKey = value.CALTRA_API_KEY;
    this.apiUrl = value.CALTRA_API_URL.replace(/\/+$/, "");
    this.browserApiUrl = value.CALTRA_BROWSER_API_URL ?? this.apiUrl;
    this.tenantUserExternalId = value.CALTRA_TENANT_USER_EXTERNAL_ID;
    this.workspaceId = value.CALTRA_WORKSPACE_ID;
    this.demoCapabilities = value.CALTRA_DEMO_CAPABILITIES;
  }
}
