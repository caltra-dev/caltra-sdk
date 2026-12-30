import { useState } from "react";
import { createCaltraTheme, type CaltraColorMode, type CaltraThemeName } from "@caltra/react/themes";

const brandTheme = createCaltraTheme({
  name: "brand", radius: "0.75rem",
  light: { background: "#fffaf5", muted: "#ffedd5", accent: "#9a3412", accentForeground: "#ffffff", border: "#fed7aa" },
  dark: { background: "#1c1410", muted: "#352319", accent: "#fdba74", accentForeground: "#431407", border: "#6b4530" },
});

/** The settings picker, chat and desktop all consume this same live selection. */
export function useAppearance() {
  const [theme, setTheme] = useState<CaltraThemeName | "brand">("assistant-ui");
  const [colorMode, setColorMode] = useState<CaltraColorMode>("system");
  return { theme, setTheme, colorMode, setColorMode, resolvedTheme: theme === "brand" ? brandTheme : theme };
}
