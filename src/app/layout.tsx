import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "DYNAMIC ENGINE V3.2 — Price-Action-First Support & Resistance Intelligence",
  description:
    "Institutional-grade dynamic support and resistance intelligence for NSE/BSE indices and F&O underlyings, built on real Upstox price action, options OI, futures order flow and volume profile evidence.",
  applicationName: "DYNAMIC ENGINE",
  manifest: "/manifest.webmanifest",
  icons: { icon: [{ url: "/icon.svg", type: "image/svg+xml" }], apple: [{ url: "/icon.svg" }] },
  appleWebApp: { capable: true, title: "DYNAMIC ENGINE", statusBarStyle: "black-translucent" },
  formatDetection: { telephone: false },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 5,
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: dark)", color: "#05080b" },
    { media: "(prefers-color-scheme: light)", color: "#05080b" },
  ],
  colorScheme: "dark",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen overflow-x-hidden antialiased">{children}</body>
    </html>
  );
}
