import type { Metadata } from "next";
import { Noto_Sans_Myanmar } from "next/font/google";
import "./globals.css";

const myanmar = Noto_Sans_Myanmar({ subsets: ["myanmar"], weight: ["400", "600", "700"] });

export const metadata: Metadata = {
  title: "Myanmar Recap Studio",
  description: "Video link ထည့်ရုံနဲ့ မြန်မာ recap / ဘာသာပြန် video",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="my">
      <body className={myanmar.className}>{children}</body>
    </html>
  );
}
