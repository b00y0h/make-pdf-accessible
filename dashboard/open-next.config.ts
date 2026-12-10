import { defineCloudflareConfig } from '@opennextjs/cloudflare';

const config = defineCloudflareConfig({});

// OpenNext inlines the server manifests, which only works for webpack builds:
// a Turbopack build's manifests hold code and fail at runtime.
config.buildCommand = 'pnpm exec next build --webpack';

export default config;
