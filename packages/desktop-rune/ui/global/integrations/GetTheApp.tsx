import { fixed, useTokens } from "../../theme";
import { focusRingFor } from "../../kit";
import { useGetTheApp } from "./GetTheApp.styles";
import { useMemo, useState } from "react";
import { qrSvgDataUrl } from "@stella/contracts/qr-code";
import { useT } from "@/shared/i18n";

const APP_STORE_URL =
  "https://apps.apple.com/us/app/stella-your-ai/id6761148311";
const PLAY_STORE_URL =
  "https://play.google.com/store/apps/details?id=com.fromyou.stella";

type StorePlatform = "ios" | "android";

const STORE_OPTIONS: ReadonlyArray<{
  platform: StorePlatform;
  label: string;
  url: string;
  altKey: string;
}> = [
  {
    platform: "ios",
    label: "iOS",
    url: APP_STORE_URL,
    altKey: "global.integrations.getApp.appStoreQrAlt",
  },
  {
    platform: "android",
    label: "Android",
    url: PLAY_STORE_URL,
    altKey: "global.integrations.getApp.playStoreQrAlt",
  },
];

const QR_SIZE = 152;

const AppleIcon = ({ size = 16, ink }: { size?: number; ink?: string }) => {
  return <icon svg={'<path fill="currentColor" d="M11.18.01c-1.03.07-2.26.73-2.96 1.56-.65.73-1.17 1.82-.96 2.87 1.13.04 2.3-.64 2.97-1.47.62-.75 1.1-1.8.95-2.96Zm3.08 8.77c-.03-2.73 2.22-4.05 2.32-4.12-1.27-1.85-3.24-2.1-3.95-2.13-1.68-.17-3.28.99-4.13.99-.85 0-2.17-.97-3.56-.94-1.84.03-3.52 1.07-4.47 2.71-1.9 3.3-.48 8.19 1.38 10.87.91 1.32 1.99 2.8 3.42 2.74 1.37-.05 1.89-.88 3.54-.88s2.12.88 3.57.85c1.47-.03 2.4-1.32 3.3-2.64 1.05-1.53 1.48-3.01 1.51-3.09-.03-.01-2.93-1.12-2.95-4.34Z"/>'} name="get-app/AppleIcon" view={24} size={size} color={ink} inert />;
};

const AndroidIcon = ({ size = 16, ink }: { size?: number; ink?: string }) => {
  return <icon svg={'<path fill="currentColor" d="M17.52 15.34a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm-11.04 0a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm11.4-6.02 2-3.46a.42.42 0 0 0-.72-.42l-2.02 3.51A12.35 12.35 0 0 0 12 7.85c-1.85 0-3.59.39-5.14 1.1L4.84 5.44a.42.42 0 0 0-.72.42l2 3.46A10.72 10.72 0 0 0 0 18.76h24a10.72 10.72 0 0 0-6.12-9.44Z"/>'} name="get-app/AndroidIcon" view={24} size={size} color={ink} inert />;
};

export function GetTheApp() {
  const s = useGetTheApp();
  const focusRing = focusRingFor(useTokens());
  const t = useT();
  const [platform, setPlatform] = useState<StorePlatform>("ios");
  const qr = useMemo(
    () =>
      Object.fromEntries(
        STORE_OPTIONS.map((option) => [
          option.platform,
          qrSvgDataUrl(option.url, {
            width: QR_SIZE * 2,
            margin: 1,
            dark: fixed.black,
            light: fixed.white,
          }),
        ]),
      ) as Record<StorePlatform, string>,
    [],
  );

  const active = STORE_OPTIONS.find((option) => option.platform === platform)!;

  return (
    <col {...s.getApp}>
      <row {...s.getAppPlatforms} role="radiogroup" label={t("global.integrations.getApp.platformLabel")}>
        {STORE_OPTIONS.map((option) => {
          const selected = option.platform === platform;
          const ink = selected ? s.getAppPlatformActive.color : s.getAppPlatform.color;
          return (
            <row {...s.getAppPlatform} key={option.platform} role="radio" focusable focusRing={focusRing} checked={selected} onPress={() => setPlatform(option.platform)} {...((selected || undefined) ? s.getAppPlatformActive : null)}>
              {option.platform === "ios" ? <AppleIcon size={14} ink={ink} /> : <AndroidIcon size={14} ink={ink} />}
              <text {...s.getAppPlatformText} color={ink}>{option.label}</text>
            </row>
          );
        })}
      </row>
      <col w="full" {...s.getAppQr}>
        <image {...s.getAppQr_img} src={qr[platform]} label={t(active.altKey)} />
      </col>
    </col>
  );
}
