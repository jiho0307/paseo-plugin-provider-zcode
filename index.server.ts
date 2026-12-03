import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createZCodeNativeProvider } from "./server/provider";
import { zaiUsageSource } from "./server/usage";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createZCodeNativeProvider());
  server.registerUsageSource(zaiUsageSource);
  return () => {};
}
