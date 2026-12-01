import { createHash } from "node:crypto";

// Independently authored source for offline DOM fixtures only.
export const syntheticBillWidgetScript = [
  "(function (placeholder) {",
  "  // Fixture-only collapsed widget.",
  '  var sampleItems = placeholder.querySelectorAll(".yo-collapsible-actions__list > li");',
  '  var sampleToggle = placeholder.querySelector(".yo-collapsible-actions__toggle");',
  "  if (sampleToggle && sampleItems.length < 4) {",
  '    sampleToggle.parentElement.classList.add("yo-collapsible-actions--expanded");',
  '    sampleToggle.style.display = "none";',
  "  }",
  "  var sampleLink = placeholder.querySelector('.yo-collapsible-actions__expander a[data-action=\"a-expander-toggle\"]');",
  '  if (sampleLink) sampleLink.addEventListener("click", function () {',
  '    sampleToggle.parentElement.classList.toggle("yo-collapsible-actions--expanded");',
  "  });",
  "})(document.currentScript.parentElement);",
].join("\n");

const scriptBytes = Buffer.from(syntheticBillWidgetScript, "utf8");
export const syntheticBillWidgetFingerprint = Object.freeze({
  sha256: createHash("sha256").update(scriptBytes).digest("hex"),
  byteLength: scriptBytes.byteLength,
});
