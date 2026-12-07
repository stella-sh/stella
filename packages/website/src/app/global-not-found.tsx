import type { Metadata } from "next";
import "@/app/globals.css";

export const metadata: Metadata = {
  title: "404: This page could not be found.",
  robots: { index: false },
};

const box = {
  fontFamily: 'system-ui,"Segoe UI",Roboto,Helvetica,Arial,sans-serif,"Apple Color Emoji","Segoe UI Emoji"',
  height: "100vh",
  textAlign: "center",
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
} as const;

/**
 * The 404 for any unknown URL. The site has two root layouts (English and
 * /<locale>), so an unmatched path renders this document instead of either.
 */
export default function GlobalNotFound() {
  return (
    <html lang="en">
      <body>
        <div style={box}>
          <div>
            <h1
              className="next-error-h1"
              style={{ display: "inline-block", margin: "0 20px 0 0", padding: "0 23px 0 0", fontSize: 24, fontWeight: 500, verticalAlign: "top", lineHeight: "49px", borderRight: "1px solid rgba(0,0,0,.3)" }}
            >
              404
            </h1>
            <div style={{ display: "inline-block" }}>
              <h2 style={{ fontSize: 14, fontWeight: 400, lineHeight: "49px", margin: 0 }}>This page could not be found.</h2>
            </div>
          </div>
        </div>
      </body>
    </html>
  );
}
