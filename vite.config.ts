import adapter from "@sveltejs/adapter-node";
import { sveltekit } from "@sveltejs/kit/vite";
import { defineConfig } from "vite";

export default defineConfig({
  // Deploy the same tested server artifact without relying on the host's framework version.
  ssr: { noExternal: true },
  plugins: [
    sveltekit({
      adapter: adapter(),
      // Runtime host validation lives in hooks.server.ts so one build can safely serve LAN,
      // forwarded-IP, and reverse-proxy hostnames without a static origin allowlist.
      csrf: { trustedOrigins: ["*"] },
    }),
  ],
});
