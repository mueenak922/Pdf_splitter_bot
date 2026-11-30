/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: {
    serverComponentsExternalPackages: ["pdfjs-dist", "pdf-lib", "pdfkit", "jszip"],
  },
};

export default nextConfig;
