import { createUsageSource } from "./server/usage";

import type { PluginServerContext } from "@getpaseo/plugin/server";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";

const swe = "swe-2-1-medium";
const ultrafast = "swe-2-1-lightning";
const models = [
  { id: "fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium", label: "Fusion Opus + SWE-2.1" },
  { id: "fusion-gemini-4-neon-high-sidekick-swe-2-1-medium", label: "Fusion Neon + SWE-2.1" },
  { id: swe, label: "SWE-2.1" },
  { id: ultrafast, label: "SWE-2.1 Ultrafast" },
];

export default function contribute(server: PluginServerContext) {
  server.registerProvider(runAcpProvider({
    id: "devin-ultrafast",
    label: "Devin CLI",
    command: ["devin", "acp", "--model", ultrafast],
    transformers: [{
      discover(catalog) {
        return { models, defaultModel: ultrafast, modes: catalog.modes, defaultMode: catalog.defaultMode };
      },
      config(state) {
        const speed = state.settings?.find(setting => setting.id === "speed");
        return {
          ...state,
          models,
          model: state.model === swe && speed?.value === "ultrafast" ? ultrafast : state.model,
          settings: state.settings?.filter(setting => setting.id !== "speed"),
        };
      },
      async configure(change, context) {
        if (change.target !== "model") return "pass";
        if (!models.some(model => model.id === change.value)) {
          throw new Error(`Unsupported Devin model: ${change.value}`);
        }
        const nativeModel = change.value === ultrafast ? swe : change.value;
        if ((await context.config.read()).model !== nativeModel) {
          await context.config.set("model", nativeModel);
        }
        const speed = (await context.config.read()).speed;
        const wantedSpeed = change.value === ultrafast ? "ultrafast" : "standard";
        if (speed !== undefined && speed !== wantedSpeed) {
          await context.config.set("speed", wantedSpeed);
        }
        return "handled";
      },
    }],
  }));
  server.registerUsageSource(createUsageSource());

  return () => {};
}
