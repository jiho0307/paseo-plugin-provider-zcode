import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createZCodeNativeProvider } from "./server/provider";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createZCodeNativeProvider());
  return () => {};
}
