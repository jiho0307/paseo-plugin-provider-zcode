import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createZCodeProvider } from "./server/provider";
import { zaiUsageSource } from "./server/usage";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createZCodeProvider());
  server.registerUsageSource(zaiUsageSource);
  return () => {};
}
