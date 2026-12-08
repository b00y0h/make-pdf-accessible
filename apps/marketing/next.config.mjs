/** @type {import('next').NextConfig} */
const nextConfig = {
  // Static export: a Cloudflare Worker serves the files as static assets, with no server runtime (ADR-0013).
  output: 'export',
  // Every route becomes <route>/index.html; the Worker redirects /route to /route/ and serves that file.
  trailingSlash: true,
  reactStrictMode: true,
  images: {
    unoptimized: true,
  },
  // Security headers: the `_headers` file infra/alchemy/src/platform/marketing.ts writes at deploy.
};

export default nextConfig;
