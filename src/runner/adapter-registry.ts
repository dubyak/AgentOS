import {
  isRemoteAgentAdapter,
  type AgentAdapter,
  type RemoteAgentAdapter,
} from "./adapter.js";
import { ClaudeAdapter } from "./claude-adapter.js";
import { CodexAdapter } from "./codex-adapter.js";
import { runtimePaths } from "../config.js";
import { CursorAdapter } from "./cursor-adapter.js";
import { isShippedCursorFixtureAdapter } from "./cursor-fixture-adapter.js";
import { AGENT_PROFILES, type AgentProfile } from "./profile.js";
import {
  profileAvailabilitySchema,
  type ProfileAvailability,
  type ProfileAvailabilitySnapshot,
} from "./profile-registry.js";

export class AdapterRegistry {
  private readonly adapters: ReadonlyMap<string, AgentAdapter>;

  constructor(adapters: readonly AgentAdapter[]) {
    const entries = adapters.map((adapter) => [adapter.id, adapter] as const);
    const ids = new Set(entries.map(([id]) => id));
    if (ids.size !== entries.length) {
      const duplicate = entries.find(([id], index) => entries.findIndex(([candidate]) => candidate === id) !== index)?.[0];
      throw new Error(`Duplicate adapter id ${duplicate}`);
    }
    this.adapters = new Map(entries);
  }

  resolve(profile: AgentProfile): AgentAdapter {
    const adapter = this.adapters.get(profile.adapter);
    if (!adapter) throw new Error(`Adapter ${profile.adapter} is not registered`);
    return adapter;
  }

  resolveRemote(profile: AgentProfile): RemoteAgentAdapter {
    if (profile.executionLocation !== "remote" || profile.id !== "cursor_cloud_fixture") {
      throw new Error(`Profile ${profile.id} is not an approved remote profile`);
    }
    const adapter = this.resolve(profile);
    if (!isShippedCursorFixtureAdapter(adapter) || !isRemoteAgentAdapter(adapter)) {
      throw new Error("Remote execution requires the shipped cursor fixture adapter");
    }
    return adapter;
  }

  async availabilitySnapshot(profiles: readonly AgentProfile[] = AGENT_PROFILES): Promise<ProfileAvailabilitySnapshot> {
    const entries = await Promise.all(profiles.map(async (profile) => {
      const adapter = this.adapters.get(profile.adapter);
      let availability: ProfileAvailability;
      if (!adapter) {
        availability = { status: "unavailable", reason: `Adapter ${profile.adapter} is not registered` };
      } else {
        try {
          availability = profileAvailabilitySchema.parse(await adapter.availability(profile)) as ProfileAvailability;
        } catch {
          availability = { status: "unavailable", reason: `Adapter ${profile.adapter} availability probe failed` };
        }
      }
      return [profile.id, Object.freeze({ ...availability })] as const;
    }));
    return Object.freeze(Object.fromEntries(entries)) as ProfileAvailabilitySnapshot;
  }
}

export const defaultAdapterRegistry = new AdapterRegistry([
  new CodexAdapter(),
  new ClaudeAdapter(),
  new CursorAdapter({
    configDirectory: runtimePaths().cursorConfigDirectory,
    dataDirectory: runtimePaths().cursorDataDirectory,
  }),
]);
