import { access, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { hashAccountKey, type UsageSourceRegistration, type UsageWindow } from "@getpaseo/plugin/server/usage";
import { z } from "zod";

const provider = "devin-ultrafast";
const origin = "https://server.codeium.com";
const quota = z.number().min(0).max(100).optional();
const reset = z.coerce.number().int().positive().max(253402300799).optional();
const planStatus = z.object({
  dailyQuotaRemainingPercent: quota,
  weeklyQuotaRemainingPercent: quota,
  dailyQuotaResetAtUnix: reset,
  weeklyQuotaResetAtUnix: reset,
});
const response = z.object({ userStatus: z.object({ planStatus: planStatus.optional() }) });
const input = z.object({ store: z.string() });

export function createUsageSource(): UsageSourceRegistration {
  const stores = new Map<string, string>();
  return {
    id: "devin-quota",
    label: "Devin",
    provider,
    input,
    async discover(scope) {
      if (!scope.launch || (scope.kind === "session" && scope.provider !== provider)) return [];
      const env = { ...scope.launch.env, ...(scope.kind === "session" ? scope.env : {}) };
      const data = env.XDG_DATA_HOME || (env.HOME && join(env.HOME, ".local/share"));
      if (!data || !isAbsolute(data)) return [];
      const path = join(data, "devin", "credentials.toml");
      try {
        await access(path);
      } catch {
        return [];
      }
      const key = hashAccountKey(path);
      stores.set(key, path);
      return [{ key, label: "Devin", harness: "Devin CLI", input: { store: key } }];
    },
    async fetch(raw) {
      const path = stores.get(input.parse(raw).store);
      if (!path) throw new Error("Devin login could not be located.");
      const credentials = await readFile(path, "utf8");
      const apiKey = /^windsurf_api_key\s*=\s*"([^"\r\n]+)"\s*$/m.exec(credentials)?.[1];
      const server = /^api_server_url\s*=\s*"([^"\r\n]+)"\s*$/m.exec(credentials)?.[1];
      if (!apiKey || server !== origin) throw new Error("Unsupported Devin CLI login or API server.");
      const result = await fetch(origin + "/exa.seat_management_pb.SeatManagementService/GetUserStatus", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
        headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1" },
        body: JSON.stringify({ metadata: {
          apiKey, ideName: "devin", extensionName: "devin", ideVersion: "3000.15.14",
          extensionVersion: "3000.15.14", locale: "en",
        } }),
      });
      if (result.status === 401 || result.status === 403) {
        return { status: "unavailable", problem: { kind: "rejected", status: result.status } };
      }
      if (!result.ok) throw new Error(`Devin usage request failed (HTTP ${result.status}).`);
      const { userStatus: { planStatus: plan } } = response.parse(await result.json());
      const windows: UsageWindow[] = [];
      for (const period of ["daily", "weekly"] as const) {
        const remainingPct = plan?.[`${period}QuotaRemainingPercent`];
        const resetAt = plan?.[`${period}QuotaResetAtUnix`];
        if (remainingPct !== undefined) windows.push({
          id: period, label: period === "daily" ? "Daily" : "Weekly",
          shortLabel: period === "daily" ? "day" : "wk", summary: true,
          remainingPct, usedPct: 100 - remainingPct,
          resetsAt: resetAt ? new Date(resetAt * 1000).toISOString() : null,
        });
      }
      return windows.length ? { status: "available", windows }
        : { status: "unavailable", problem: { kind: "no_quota", detail: "Devin did not report a daily or weekly quota." } };
    },
  };
}
