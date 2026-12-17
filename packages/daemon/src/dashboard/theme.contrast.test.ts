/**
 * WCAG AA contrast of the dashboard's two themes, read from app.css itself so
 * a changed colour cannot slip below the bar. Text pairs need 4.5:1; the
 * focus ring and control border (non-text) need 3:1.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const css = await readFile(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "assets", "app.css"),
  "utf8",
);

function props(block: string): Record<string, string> {
  return Object.fromEntries(
    [...block.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6});/gi)].map((m) => [
      m[1] as string,
      m[2] as string,
    ]),
  );
}

const lightBlock = /^:root\s*\{([^}]*)\}/m.exec(css)?.[1] ?? "";
const darkBlock =
  /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([^}]*)\}/.exec(
    css,
  )?.[1] ?? "";
const THEMES: Record<string, Record<string, string>> = {
  light: props(lightBlock),
  dark: props(darkBlock),
};

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function ratio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [
    number,
    number,
  ];
  return (hi + 0.05) / (lo + 0.05);
}

// [foreground, background] pairs the stylesheet actually combines.
const TEXT_PAIRS: Array<[string, string]> = [
  ["text", "bg"],
  ["muted", "bg"],
  ["banner-text", "banner-bg"],
  ["btn-text", "btn-bg"],
  ["ok-text", "ok-bg"],
  ["busy-text", "busy-bg"],
  ["offline-text", "offline-bg"],
  ["bad-text", "bad-bg"],
  ["chip-text", "chip-bg"],
  // Text that really sits on these backgrounds.
  ["busy-text", "bg"],
  ["bad-text", "bg"],
  ["muted", "chip-bg"],
  ["muted", "offline-bg"],
  ["muted", "banner-bg"],
];

test("both theme blocks were found and are complete", () => {
  expect(Object.keys(THEMES.light as object).sort()).toEqual(
    Object.keys(THEMES.dark as object).sort(),
  );
  expect(Object.keys(THEMES.light as object).length).toBeGreaterThan(20);
});

describe.each(Object.keys(THEMES))("%s theme", (name) => {
  const theme = THEMES[name] as Record<string, string>;

  test("defines every colour the stylesheet pairs up", () => {
    for (const key of [...TEXT_PAIRS.flat(), "focus", "control-border"]) {
      expect({ name, key, value: theme[key] }).toEqual({
        name,
        key,
        value: expect.stringMatching(/^#[0-9a-f]{6}$/i),
      });
    }
  });

  test.each(TEXT_PAIRS)("%s on %s reaches 4.5:1", (fg, bg) => {
    expect(
      ratio(theme[fg] as string, theme[bg] as string),
    ).toBeGreaterThanOrEqual(4.5);
  });

  test("focus ring and control border reach 3:1 against the page", () => {
    for (const key of ["focus", "control-border"]) {
      expect(
        ratio(theme[key] as string, theme.bg as string),
      ).toBeGreaterThanOrEqual(3);
    }
  });
});
