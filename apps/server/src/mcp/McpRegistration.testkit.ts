import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { toolRegistrationServices as catalog } from "../provider/toolRegistration.testkit.ts";
import { McpSessionRegistry } from "./McpSessionRegistry.ts";

// These come from each test's own profile, credentials and thread fixtures.
export const toolRegistrationServices = Layer.effectContext(
  Layer.build(catalog).pipe(
    Effect.map(
      Context.omit(ServerConfig, ServerEnvironment, ThreadManagementService, McpSessionRegistry),
    ),
  ),
);
