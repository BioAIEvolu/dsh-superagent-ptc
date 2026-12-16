/**
 * Plugin-record API compatibility for the two DSH lines this package supports.
 *
 * DSH 0.2.2-rc.5 exports appendPluginRecord / pluginRecordOf from @deepseek-ai/dsh-session.
 * DSH 0.3.0-rc.2 moved both to @deepseek-ai/dsh-session-store (same signatures, per its upgrade guide).
 * The session-store module wins whenever it resolves; the legacy module stays as the fallback so the
 * 0.2.2 world keeps working.
 */
import * as legacySession from "@deepseek-ai/dsh-session";

export interface PluginRecord {
  type: string;
  seq: number | string;
  time: unknown;
  data: unknown;
}

interface PluginRecordApi {
  appendPluginRecord: (session: unknown, type: string, data: unknown) => unknown;
  pluginRecordOf: (event: unknown) => PluginRecord | undefined;
}

async function resolveApi(): Promise<PluginRecordApi> {
  try {
    const specifier: string = "@deepseek-ai/dsh-session-store";
    const store: unknown = await import(specifier);
    const api = store as Partial<PluginRecordApi>;
    if (typeof api.appendPluginRecord === "function" && typeof api.pluginRecordOf === "function") {
      return api as PluginRecordApi;
    }
  } catch {
    /* 0.2.2-rc.5: the session-store package does not exist; fall through to the legacy export. */
  }
  return legacySession as unknown as PluginRecordApi;
}

const api = await resolveApi();

export const appendPluginRecord = api.appendPluginRecord;
export const pluginRecordOf = api.pluginRecordOf;
