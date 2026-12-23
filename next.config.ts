import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  async rewrites() {
    if (process.env.PADDLE_REMOTE_ENABLED !== "true") return [];
    return {
      beforeFiles: [
        {
          source: "/",
          has: [
            {
              type: "query",
              key: "rest_route",
              value:
                "/paddle-remote/v1/(?<operation>health|order|webhook|connect)",
            },
          ],
          destination: "/wp-json/paddle-remote/v1/:operation",
        },
      ],
      afterFiles: [],
      fallback: [],
    };
  },
};

export default nextConfig;
