import assert from "node:assert/strict";
import { browser, $ } from "@wdio/globals";
import { waitForAnimationsToSettle } from "./appearance.js";

/**
 * WebDriver pointer moves are synthetic and never set CSS :hover. Each hover
 * rule is mirrored onto an attribute in place, which keeps cascade order.
 */
async function setHover(selector, on) {
  return browser.execute(
    (target, enable) => {
      for (const { parent, rule } of window.__conv2HoverRules ?? []) {
        const index = [...parent.cssRules].indexOf(rule);
        if (index >= 0) parent.deleteRule(index);
      }
      window.__conv2HoverRules = [];
      for (const node of document.querySelectorAll("[data-e2e-hover]")) {
        node.removeAttribute("data-e2e-hover");
      }
      if (!enable) return 0;

      const element = document.querySelector(target);
      for (let node = element; node; node = node.parentElement) {
        node.setAttribute("data-e2e-hover", "");
      }
      let matched = 0;
      const mirror = (parent) => {
        for (let index = parent.cssRules.length - 1; index >= 0; index -= 1) {
          const rule = parent.cssRules[index];
          if (!rule.selectorText) {
            if (rule.cssRules) mirror(rule);
            continue;
          }
          if (!rule.selectorText.includes(":hover")) continue;
          const forced = rule.selectorText.replaceAll(
            ":hover",
            "[data-e2e-hover]",
          );
          try {
            parent.insertRule(`${forced} { ${rule.style.cssText} }`, index + 1);
          } catch {
            // A pseudo-element hover (scrollbar thumb) has no attribute form.
            continue;
          }
          const inserted = parent.cssRules[index + 1];
          window.__conv2HoverRules.push({ parent, rule: inserted });
          if (element.matches(inserted.selectorText)) matched += 1;
        }
      };
      for (const sheet of document.styleSheets) mirror(sheet);
      return matched;
    },
    selector,
    on,
  );
}

/** Contrast of the element's text and background, its opacity applied. */
const measure = (selector, backgroundVariable) =>
  browser.execute(
    (target, variable) => {
      const parse = (value) => {
        const srgb = /^color\(srgb ([^)]+)\)$/.exec(value);
        const parts = (srgb ? srgb[1] : value.replace(/^rgba?\(|\)$/g, ""))
          .split(/[\s,/]+/)
          .filter(Boolean)
          .map(Number);
        const scale = srgb ? 255 : 1;
        const [r, g, b, a = 1] = parts;
        if (![r, g, b, a].every(Number.isFinite)) {
          throw new Error(`unreadable color ${value}`);
        }
        return [r * scale, g * scale, b * scale, a];
      };
      const over = ([r, g, b, a], [br, bg, bb]) => [
        r * a + br * (1 - a),
        g * a + bg * (1 - a),
        b * a + bb * (1 - a),
      ];
      const resolve = (name) => {
        const probe = document.createElement("span");
        probe.style.color = `var(${name})`;
        document.body.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      };
      const composite = (start) => {
        const layers = [];
        for (let node = start; node; node = node.parentElement) {
          const color = parse(getComputedStyle(node).backgroundColor);
          if (color[3] > 0) layers.push(color);
          if (color[3] === 1) break;
        }
        return layers
          .reverse()
          .reduce(
            (under, layer) => over(layer, under),
            parse(resolve("--bg-primary")),
          );
      };
      const element = document.querySelector(target);
      let opacity = 1;
      for (let node = element; node; node = node.parentElement) {
        opacity *= Number(getComputedStyle(node).opacity);
      }
      const behind = composite(element.parentElement);
      const fade = ([r, g, b]) => over([r, g, b, opacity], behind);
      const surface = composite(element);
      const style = getComputedStyle(element);
      const background = fade(surface);
      const text = fade(over(parse(style.color), surface));
      const luminance = (rgb) =>
        rgb
          .slice(0, 3)
          .map((channel) => channel / 255)
          .map((channel) =>
            channel <= 0.04045
              ? channel / 12.92
              : ((channel + 0.055) / 1.055) ** 2.4,
          )
          .reduce(
            (sum, channel, index) =>
              sum + channel * [0.2126, 0.7152, 0.0722][index],
            0,
          );
      const [light, dark] = [luminance(text), luminance(background)].sort(
        (a, b) => b - a,
      );
      return {
        ratio: Math.round(((light + 0.05) / (dark + 0.05)) * 100) / 100,
        color: style.color,
        background: style.backgroundColor,
        backgroundImage: style.backgroundImage,
        expectedBackground: variable ? resolve(variable) : null,
        opacity,
      };
    },
    selector,
    backgroundVariable,
  );

/**
 * At least 4.5:1 at rest and hovered. `hoverVariable` is the background the
 * hover rule must produce, which proves the hovered state was measured.
 */
export async function assertReadableAtRestAndHover(
  selector,
  hoverVariable,
  label,
) {
  const states = {};
  try {
    for (const state of ["rest", "hover"]) {
      if (state === "hover") {
        const rules = await setHover(selector, true);
        assert.ok(rules > 0, `${label}: no :hover rule applies`);
      }
      await waitForAnimationsToSettle();
      let measured = null;
      await browser
        .waitUntil(
          async () => {
            measured = await measure(
              selector,
              state === "hover" ? hoverVariable : null,
            );
            return (
              state === "rest" ||
              measured.background === measured.expectedBackground
            );
          },
          { timeout: 3_000, interval: 100 },
        )
        .catch((error) => {
          // The checks below report the color that never arrived.
          if (!measured) throw error;
        });
      const detail = `${label} ${state}: ${JSON.stringify(measured)}`;
      assert.equal(measured.opacity, 1, `${detail} is not fully visible`);
      assert.equal(measured.backgroundImage, "none", `${detail} has an image`);
      if (state === "hover") {
        assert.equal(
          measured.background,
          measured.expectedBackground,
          `${detail} is not the hovered state`,
        );
      }
      assert.ok(measured.ratio >= 4.5, `${detail} is below 4.5:1`);
      states[state] = measured.ratio;
    }
  } finally {
    await setHover(selector, false);
  }
  return states;
}

/** At least 4.5:1 while disabled, on the disabled rather than accent surface. */
export async function assertReadableDisabled(selector, label) {
  await waitForAnimationsToSettle();
  const measured = await measure(selector, "--bg-tertiary");
  const detail = `${label} disabled: ${JSON.stringify(measured)}`;
  assert.equal(await $(selector).isEnabled(), false, `${detail} is enabled`);
  assert.equal(measured.backgroundImage, "none", `${detail} has an image`);
  assert.equal(
    measured.background,
    measured.expectedBackground,
    `${detail} is not the disabled background`,
  );
  assert.ok(measured.ratio >= 4.5, `${detail} is below 4.5:1`);
  return measured.ratio;
}
