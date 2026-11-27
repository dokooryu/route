import type { Metadata } from "next";
import localFont from "next/font/local";
import "./globals.css";
const pretendard = localFont({ src: "./fonts/PretendardVariable.woff2", variable: "--font-pretendard", display: "swap", weight: "45 920" });
export const metadata: Metadata = {
  title: "ROUTE — 지원 캘린더",
  description: "채용 공고와 지원 마감 일정을 관리하는 캘린더",
};
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="ko" className={pretendard.variable}><body>{children}</body></html>;
}
