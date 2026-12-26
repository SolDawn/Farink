import type { ResolvedTheme } from "./settings.ts";

export const COLOR_SCHEMES = [
  { id: "farink", label: "Farink" },
  { id: "dracula", label: "Dracula" },
  { id: "one", label: "One Dark" },
  { id: "tokyo", label: "Tokyo Night" },
  { id: "nord", label: "Nord" },
] as const;

type Scheme = typeof COLOR_SCHEMES[number]["id"];
export type KeywordColor = { text: string; color: string };
export interface TerminalColors {
  enabled: boolean;
  mode: "focus" | "rich";
  scheme: Scheme;
  input: boolean;
  keywords: KeywordColor[];
}
export const MAX_KEYWORDS = 16;
export const KEYWORD_LENGTH = 48;

export function readColors(value?: Partial<TerminalColors> | null): TerminalColors {
  const keywords: KeywordColor[] = [];
  const seen = new Set<string>();
  if (Array.isArray(value?.keywords)) {
    for (const item of value.keywords.slice(0, MAX_KEYWORDS)) {
      if (typeof item?.text !== "string" || typeof item.color !== "string" ||
          !/^#[\da-f]{6}$/i.test(item.color) || /[\x00-\x1f\x7f]/.test(item.text)) continue;
      const text = item.text.trim();
      if (!text || text.length > KEYWORD_LENGTH || seen.has(text.toLowerCase())) continue;
      seen.add(text.toLowerCase());
      keywords.push({ text, color: item.color });
    }
  }
  return {
    enabled: value?.enabled !== false,
    mode: value?.mode === "focus" ? "focus" : "rich",
    scheme: COLOR_SCHEMES.find(({ id }) => id === value?.scheme)?.id ?? "farink",
    input: value?.input !== false,
    keywords,
  };
}

// Foregrounds only. Keep the terminal background, cursor and remote ANSI palette intact.
export function terminalPalette(scheme: Scheme, theme: ResolvedTheme) {
  const palettes = theme === "dark" ? {
    farink: ["#fb8088", "#fbbf24", "#4ade80", "#78b6ff", "#cf9dfc", "#47dac6", "#ffac76", "#9696a6"],
    dracula: ["#ff6868", "#f1fa8c", "#50fa7b", "#8be9fd", "#ff79c6", "#bd93f9", "#ffb86c", "#929ec6"],
    one: ["#e87985", "#e5c07b", "#98c379", "#61afef", "#c678dd", "#56b6c2", "#d19a66", "#9099aa"],
    tokyo: ["#f7768e", "#e0af68", "#9ece6a", "#7aa2f7", "#bb9af7", "#7dcfff", "#ff9e64", "#8b97c6"],
    nord: ["#d77c87", "#ebcb8b", "#a3be8c", "#81a1c1", "#b48ead", "#88c0d0", "#d08770", "#96a3b9"],
  } : {
    farink: ["#c52134", "#a14b04", "#10733d", "#195ec5", "#7734cf", "#08746a", "#ab4d10", "#646879"],
    dracula: ["#c32437", "#846100", "#097444", "#006d91", "#b51b78", "#7138be", "#a14a08", "#606d8a"],
    one: ["#c03443", "#896000", "#467325", "#1664af", "#963aac", "#08707e", "#974b10", "#626978"],
    tokyo: ["#ba2451", "#885600", "#506d14", "#315cc6", "#703bcc", "#076b99", "#a14411", "#626b92"],
    nord: ["#a23a4c", "#865c14", "#4a6c36", "#405f88", "#854879", "#256c7a", "#9e452d", "#606e82"],
  };
  const [error, warn, ok, command, option, path, number, time] = palettes[scheme];
  return { error, warn, ok, command, option, path, number, time };
}

// Use the same readable custom color in the sample and the terminal, even after a theme change.
export function keywordForeground(color: string, theme: ResolvedTheme) {
  const rgb = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
  const linear = (byte: number) => byte <= 10 ? byte / 3294.6 : ((byte / 255 + 0.055) / 1.055) ** 2.4;
  const target = theme === "dark" ? 255 : 0;
  for (let step = 0; step <= 20; step++) {
    const mixed = rgb.map((byte) => Math.round(byte + (target - byte) * step / 20));
    const [r, g, b] = mixed.map(linear);
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (theme === "dark" ? luminance >= 0.19 : luminance <= 0.183) {
      return "#" + mixed.map((byte) => byte.toString(16).padStart(2, "0")).join("");
    }
  }
  return color;
}
