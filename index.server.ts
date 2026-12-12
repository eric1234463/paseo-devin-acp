import { wrapLaunchWithAcpShim } from "./server/acp-shim";
import { createElicitationBridge } from "./server/elicitation";
import { subagentToolCalls } from "./server/subagents";
import { createUsageSource } from "./server/usage";

import type { PluginServerContext } from "@getpaseo/plugin/server";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";

const swe = "swe-2-1-medium";
const ultrafast = "swe-2-1-lightning";
const baseCommand = ["devin", "acp", "--model", ultrafast] as const;
const models = [
  { id: "fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium", label: "Fusion Opus + SWE-2.1" },
  { id: "fusion-gemini-4-neon-high-sidekick-swe-2-1-medium", label: "Fusion Neon + SWE-2.1" },
  { id: "fusion-gpt-6-3-astra-high-sidekick-swe-2-1-medium", label: "Fusion Astra 6.3 + SWE-2.1" },
  { id: swe, label: "SWE-2.1" },
  { id: ultrafast, label: "SWE-2.1 Ultrafast" },
];

export default function contribute(server: PluginServerContext) {
  const provider = runAcpProvider({
    id: "devin-ultrafast",
    label: "Devin CLI",
    command: baseCommand,
    acpOptions: { waitForInitialCommands: true },
    transformers: [subagentToolCalls, {
      async discover(catalog, context) {
        const thinkingOptions = catalog.thinkingOptions ?? [];
        const resolvedModels = [];
        for (const model of models) {
          if (model.id === ultrafast) {
            resolvedModels.push({
              ...model,
              thinkingOptions: [...thinkingOptions],
              ...(catalog.defaultThinkingOption
                ? { defaultThinkingOptionId: catalog.defaultThinkingOption }
                : {}),
            });
            continue;
          }
          await context.config.set("model", model.id);
          const { thought_level } = await context.config.read();
          const defaultThinking = typeof thought_level === "string" ? thought_level : undefined;
          resolvedModels.push({
            ...model,
            thinkingOptions: defaultThinking ? [...thinkingOptions] : [],
            ...(defaultThinking ? { defaultThinkingOptionId: defaultThinking } : {}),
          });
        }
        return { ...catalog, models: resolvedModels, defaultModel: ultrafast };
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
  });

  server.registerProvider({
    ...provider,
    async connect(request) {
      const target = request.launch ?? {
        command: baseCommand[0],
        args: baseCommand.slice(1),
        env: {},
      };
      const bridge = await createElicitationBridge({
        supportsSubsession: request.capabilities.includes("session.subsession"),
      });
      try {
        const connection = await provider.connect({
          ...request,
          launch: wrapLaunchWithAcpShim(target, bridge.socketPath),
        });
        return bridge.wrapConnection(connection);
      } catch (error) {
        await bridge.dispose();
        throw error;
      }
    },
  });
  server.registerUsageSource(createUsageSource());

  return () => {};
}
