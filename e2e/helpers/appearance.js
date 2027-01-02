import assert from "node:assert/strict";
import { browser, $ } from "@wdio/globals";
import { api } from "./app-bridge.js";

export const THEMES = ["dark", "light", "midnight-blue", "high-contrast-dark"];
const CUSTOM_THEMES = new Set(["midnight-blue", "high-contrast-dark"]);

/** Axe and screenshots must not sample a half-faded frame. */
export async function waitForAnimationsToSettle() {
  await browser.waitUntil(
    async () =>
      browser.execute(() => {
        // Apply pending styles first, or a new transition is missed here.
        void document.body.offsetHeight;
        // Ambient effects loop forever; only finite animations must finish.
        return (
          document.getAnimations().filter((animation) => {
            const timing = animation.effect?.getComputedTiming();
            if (!Number.isFinite(timing?.endTime)) return false;
            // WebKitGTK can leave a transition behind a modal pending forever.
            if (animation.pending && animation.playState === "running") {
              animation.finish();
            }
            return animation.playState === "running";
          }).length === 0
        );
      }),
    { timeout: 10_000, timeoutMsg: "CSS animations never settled" },
  );
}

export async function openSettings() {
  if (!(await $("#settingsModal").isDisplayed())) {
    await browser.execute(() => document.getElementById("settingsBtn").focus());
    await $("#settingsBtn").click();
    await $("#settingsModal").waitForDisplayed({ timeout: 5000 });
  }
  await $("#settingsGeneralTab").click();
}

export async function closeSettings() {
  if (await $("#settingsModal").isDisplayed()) {
    await browser.keys("Escape");
    await $("#settingsModal").waitForDisplayed({ reverse: true });
  }
}

/** Resolved text and color variables of the theme now applied. */
const readPalette = () =>
  browser.execute(() => {
    const TEXT = [
      "--text-primary",
      "--text-secondary",
      "--text-muted",
      "--accent",
      "--link",
      "--error",
      "--warning",
    ];
    const OTHER = [
      "--accent-hover",
      "--success",
      "--text-on-accent",
      "--text-on-error",
      "--tier-best",
      "--tier-quality",
      "--tier-balanced",
      "--tier-compression",
      "--tier-small",
      "--tier-fast",
      "--intent-quality",
      "--intent-speed",
      "--intent-size",
      "--intent-default",
    ];
    // WebKit on macOS 26 keeps the first color when one element is reused.
    const resolve = (name) => {
      const probe = document.createElement("span");
      probe.style.color = `var(${name})`;
      document.body.append(probe);
      const { color } = getComputedStyle(probe);
      probe.remove();
      return [name, color];
    };
    const palette = {
      text: Object.fromEntries(TEXT.map(resolve)),
      all: [...TEXT, ...OTHER].map((name) => resolve(name)[1]),
    };
    return palette;
  });

/** Fails when text still wears a color of `previous` that this theme lacks. */
async function assertThemeColors(theme, previous) {
  const current = await readPalette();
  const probes = [
    ["body", "--text-primary"],
    [".kbd-action", "--text-muted"],
  ];
  if (await $("#settingsModal").isDisplayed()) {
    probes.push(
      ["#settingsGeneralPanel .settings-label", "--text-primary"],
      ["#settingsGeneralPanel .settings-section-title", "--text-secondary"],
    );
  }
  const found = JSON.parse(
    await browser.execute(
      (selectors, oldColors, newColors) => {
        const stale = [];
        const gone = oldColors.filter((color) => !newColors.includes(color));
        for (const element of document.body.querySelectorAll("*")) {
          const hasText = [...element.childNodes].some(
            (node) => node.nodeType === 3 && node.textContent.trim() !== "",
          );
          if (!hasText || !element.getClientRects().length) continue;
          const style = getComputedStyle(element);
          if (style.visibility !== "visible") continue;
          if (gone.includes(style.color)) {
            stale.push({
              element: `${element.tagName.toLowerCase()}#${element.id}.${element.className}`,
              text: element.textContent.trim().slice(0, 40),
              color: style.color,
            });
          }
        }
        const probed = selectors.map((selector) => {
          const element = document.querySelector(selector);
          return element ? getComputedStyle(element).color : null;
        });
        return JSON.stringify({ probed, stale: stale.slice(0, 8) }).replace(
          /[\u0080-\uffff]/g,
          (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
        );
      },
      probes.map(([selector]) => selector),
      Object.values(previous.text),
      current.all,
    ),
  );
  assert.notEqual(
    current.text["--text-primary"],
    current.text["--text-muted"],
    `the ${theme} palette was not resolved: ${JSON.stringify(current.text)}`,
  );
  for (const [index, [selector, variable]] of probes.entries()) {
    assert.equal(
      found.probed[index],
      current.text[variable],
      `stale text color in ${theme}: ${selector} should use ${variable}`,
    );
  }
  assert.deepEqual(
    found.stale,
    [],
    `text kept a previous theme's color after switching to ${theme}`,
  );
}

const appliedAppearance = () =>
  browser.execute(() => ({
    theme: document.documentElement.getAttribute("data-theme"),
    style: document.documentElement.getAttribute("data-ui-style"),
    switching: document.documentElement.hasAttribute("data-theme-switching"),
  }));

/**
 * Switch theme and UI style with the settings controls, then check the text
 * colors. Settings is left open or closed as it was found.
 */
export async function selectAppearance({ theme, style }) {
  const wasOpen = await $("#settingsModal").isDisplayed();
  const before = await appliedAppearance();
  const previous = await readPalette();
  await openSettings();
  if (theme) {
    if (CUSTOM_THEMES.has(theme)) {
      await $('#themeSwitcher .theme-option[data-theme="custom"]').click();
      const swatch = $(
        `#customThemeGallery .theme-swatch[data-custom-theme="${theme}"]`,
      );
      await swatch.waitForDisplayed({ timeout: 5000 });
      await swatch.click();
    } else {
      await $(`#themeSwitcher .theme-option[data-theme="${theme}"]`).click();
    }
  }
  if (style) {
    await $(`#uiStyleSwitcher .theme-option[data-style="${style}"]`).click();
  }
  const wanted = {
    theme: theme ?? before.theme,
    style: style ?? before.style,
    switching: false,
  };
  let applied = null;
  await browser
    .waitUntil(
      async () => {
        applied = await appliedAppearance();
        const saved = await api("getSettings");
        const savedTheme =
          saved.theme === "custom" ? saved.customTheme : saved.theme;
        return (
          // The bridge reorders object keys, so compare field by field.
          Object.entries(wanted).every(
            ([key, value]) => applied[key] === value,
          ) &&
          (!theme || savedTheme === theme) &&
          (!style || saved.interfaceStyle === style)
        );
      },
      { timeout: 10_000 },
    )
    .catch(() =>
      assert.fail(
        `appearance never became ${JSON.stringify(wanted)}: ${JSON.stringify(applied)}`,
      ),
    );
  await waitForAnimationsToSettle();
  await assertThemeColors(wanted.theme, previous);
  if (!wasOpen) {
    await closeSettings();
    await waitForAnimationsToSettle();
  }
}
