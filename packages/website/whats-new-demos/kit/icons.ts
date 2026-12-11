// The app's own icons (packages/desktop-rune/ui/kit/icons/catalog.gen.ts). The demo build keeps only
// the entries named here, so a demo carries a handful of icons rather than the whole catalogue.
import * as cat from "../../../desktop-rune/ui/kit/icons/catalog.gen";

export const ICONS = {
  AppWindowMac: cat.stella.AppWindowMac,
  ArrowUp: cat.stella.ArrowUp,
  Bell: cat.stella.Bell,
  Box: cat.stella.Box,
  Check: cat.stella.Check,
  Code: cat.stella.Code,
  FileText: cat.stella.FileText,
  FolderOpen: cat.stella.FolderOpen,
  Palette: cat.stella.Palette,
  Sparkles: cat.stella.Sparkles,
  ChevronDown: cat.stella.ChevronDown,
  Clock: cat.stella.Clock,
  Download: cat.stella.Download,
  Share: cat.stella.Share,
  More: cat.stella.MoreHorizontal,
  Minus: cat.stella.Minus,
  Maximize: cat.stella.Maximize2,
  fileImage: cat.display.image,
  fileVideo: cat.display.video,
  fileDownload: cat.display.download,
  filePdf: cat.display.pdf,
  Cloud: cat.stella.CloudIcon,
  Folder: cat.stella.Folder,
  LoaderCircle: cat.stella.LoaderCircle,
  Mic: cat.stella.Mic,
  Monitor: cat.stella.Monitor,
  Plug: cat.stella.Plug,
  Plus: cat.stella.Plus,
  Refresh: cat.stella.RefreshCw,
  Search: cat.stella.Search,
  Settings: cat.stella.Settings,
  X: cat.stella.X,
  openai: cat.brand.openai,
  gemini: cat.brand["gemini-color"],
  claude: cat.mark.claude,
  stellaMark: cat.mark.stellaSmall,
} as const;

export type IconName = keyof typeof ICONS;

/** Brand glyph tints the app's BrandIcon applies. */
export const ICON_TINT: Partial<Record<IconName, string>> = { openai: "#10a37f" };
