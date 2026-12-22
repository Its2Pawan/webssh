/**
 * WebSSH — Next.js 14.2 configuration.
 *
 * Security notes:
 * - ssh2 is a native-ish Node package (optional cpu-features binding), so it
 *   must stay external to the server bundle. In Next 14.2 that switch is
 *   `experimental.serverComponentsExternalPackages`; Next 15 renamed the same
 *   option to top-level `serverExternalPackages`. When this project moves to
 *   Next 15, replace the experimental block with:
 *     serverExternalPackages: ["ssh2"]
 * - The CSP below is deliberately honest about Next.js: without a nonce
 *   middleware, Next's inline bootstrap/RSC scripts and xterm.js inline
 *   styles require 'unsafe-inline' for script-src/style-src. Everything else
 *   is locked to same-origin, framing is denied, and there is no eval in
 *   production. If a nonce middleware is added later, drop 'unsafe-inline'
 *   from script-src first — that is the highest-value tightening available.
 * - connect-src stays 'self' on purpose: the browser never talks to the VPS
 *   directly. It only calls this app's own API routes over HTTPS, and the
 *   server opens the SSH connection from there.
 */

const isDev = process.env.NODE_ENV === "development";

const contentSecurityPolicy = [
  "default-src 'self'",
  // Next.js inline bootstrap scripts need 'unsafe-inline' without nonces.
  // 'unsafe-eval' is development-only (React Fast Refresh); never in prod.
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
  // xterm.js and Next.js inject inline styles at runtime.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  // Same-origin API routes only. No direct browser-to-VPS connections.
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "media-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  // Clickjacking: this console must never be framed by another site.
  "frame-ancestors 'none'",
  "frame-src 'none'",
  ...(isDev ? [] : ["upgrade-insecure-requests"]),
].join("; ");

const securityHeaders = [
  {
    key: "Content-Security-Policy",
    value: contentSecurityPolicy,
  },
  {
    key: "X-Frame-Options",
    value: "DENY",
  },
  {
    key: "X-Content-Type-Options",
    value: "nosniff",
  },
  {
    // Credentials travel in request bodies, never in URLs — and even the
    // page URL should not leak to third parties.
    key: "Referrer-Policy",
    value: "no-referrer",
  },
  {
    key: "Permissions-Policy",
    value:
      "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), display-capture=(), interest-cohort=()",
  },
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
  {
    key: "Cross-Origin-Opener-Policy",
    value: "same-origin",
  },
  {
    key: "Cross-Origin-Resource-Policy",
    value: "same-origin",
  },
  {
    key: "X-DNS-Prefetch-Control",
    value: "off",
  },
  {
    key: "X-Permitted-Cross-Domain-Policies",
    value: "none",
  },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  compress: true,

  experimental: {
    // Next 14.2 name for what Next 15 calls `serverExternalPackages`.
    // Keeps ssh2 (and its optional native helpers) out of the bundle so the
    // API routes load it straight from node_modules at runtime.
    serverComponentsExternalPackages: ["ssh2"],
  },

  async headers() {
    return [
      {
        // Every route, pages and API alike. The API returns command output
        // and handles credentials, so it gets the same lockdown as the UI.
        source: "/:path*",
        headers: securityHeaders,
      },
    ];
  },
};

export default nextConfig;
