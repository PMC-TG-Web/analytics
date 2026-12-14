import type { NextConfig } from "next";
import path from "path";
import { fileURLToPath } from "url";
import { generateAppPageInventory, watchAppPageInventory } from './scripts/lib/appPageInventory.mjs';
import { RETIRED_SCHEDULE_PATHS } from './src/lib/appPagePolicy.js';

const configDir = path.dirname(fileURLToPath(import.meta.url));
generateAppPageInventory(configDir);
if (process.env.NODE_ENV === 'development') {
  const registry = globalThis as typeof globalThis & { appPageInventoryWatcher?: ReturnType<typeof watchAppPageInventory> };
  registry.appPageInventoryWatcher ??= watchAppPageInventory(configDir);
}

const frameAncestors = [
  "'self'",
  "https://*.procore.com",
  "https://procore.com",
  ...(process.env.FRAME_ANCESTORS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
].join(" ");

const isProduction = process.env.NODE_ENV === "production";
const scriptSources = [
  "'self'",
  "'unsafe-inline'",
  ...(isProduction ? [] : ["'unsafe-eval'"]),
  "https://cdn.jsdelivr.net",
].join(" ");
const contentSecurityPolicy = (ancestors: string) =>
  `default-src 'self'; base-uri 'self'; object-src 'none'; script-src ${scriptSources}; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https:; connect-src 'self' https:; frame-ancestors ${ancestors};`;

const nextConfig: NextConfig = {
  reactCompiler: true,
  // The photo worker loads these static files directly from the site's public directory.
  outputFileTracingExcludes: {
    '/*': ['public/planner-vision/**/*'],
  },
  turbopack: {
    root: configDir,
  },
  images: {
    unoptimized: true,
  },
  async redirects() {
    // Retire the old scheduling surfaces; shared APIs and historical data remain
    // available to existing non-scheduling consumers until separately migrated.
    return RETIRED_SCHEDULE_PATHS.map(source => ({ source, destination: source.startsWith('/help/') ? '/help/wip' : '/wip', permanent: false }));
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          {
            key: "Strict-Transport-Security",
            value: "max-age=31536000; includeSubDomains; preload",
          },
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          {
            key: "X-XSS-Protection",
            value: "1; mode=block",
          },
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            key: "Content-Security-Policy",
            value: contentSecurityPolicy(frameAncestors),
          },
          {
            key: "Permissions-Policy",
            value: "geolocation=(), microphone=(), camera=()",
          },
        ],
      },
      ...["/accounting/pay-stubs", "/pay-stub-viewer/:path*"].map((source) => ({
        source,
        headers: [{ key: "Content-Security-Policy", value: contentSecurityPolicy("'self'") }],
      })),
      { source: "/planner-vision/worker-v1.mjs", headers: [
        { key: "Content-Security-Policy", value: "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; object-src 'none'" },
      ] },
    ];
  },
};

export default nextConfig;
