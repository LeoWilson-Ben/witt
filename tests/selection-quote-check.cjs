"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");

// 1. Verify markup exists in both web/index.html and web-app/index.html
for (const rel of ["web/index.html", "web-app/index.html"]) {
  const html = fs.readFileSync(path.join(root, rel), "utf8");
  assert.ok(html.includes('id="selectionQuoteBar"'), `${rel} must contain #selectionQuoteBar`);
  assert.ok(html.includes('id="selectionQuoteButton"'), `${rel} must contain #selectionQuoteButton`);
  assert.ok(html.includes('id="selectionQuoteSnippet"'), `${rel} must contain #selectionQuoteSnippet`);
  assert.ok(html.includes('id="composerQuoteStrip"'), `${rel} must contain #composerQuoteStrip`);
  assert.ok(html.includes('id="composerQuoteClear"'), `${rel} must contain #composerQuoteClear`);
}

// 2. Verify CSS rules in web/witt-features.css (light + dark themes)
const css = fs.readFileSync(path.join(root, "web/witt-features.css"), "utf8");
assert.ok(css.includes(".selection-quote-bar"), "CSS must style .selection-quote-bar");
assert.ok(css.includes(".composer-quote-strip"), "CSS must style .composer-quote-strip");
assert.ok(css.includes(".message.user .user-message-rich .md-quote"), "CSS must style user bubble .md-quote");
assert.ok(css.includes(':root[data-theme="dark"] .selection-quote-action'), "CSS must style dark mode selection bar");
assert.ok(css.includes(':root[data-theme="dark"] .composer-quote-card'), "CSS must style dark mode composer quote card");
assert.ok(css.includes(':root[data-theme="dark"] .message.user .user-message-rich .md-quote'), "CSS must style dark mode user bubble quote");

// 3. Extract and exercise quote helpers from web/app-workspace-20260916-r3.js
const appJs = fs.readFileSync(path.join(root, "web/app-workspace-20260916-r3.js"), "utf8");
const extractFn = (name) => {
  const match = appJs.match(new RegExp(`function ${name}\\([^]*?\\n  \\}`));
  assert.ok(match, `${name} must exist in app-workspace-20260916-r3.js`);
  return match[0];
};

const helpersCode = [
  "const MAX_QUOTE_CHARS = 1600;",
  extractFn("normalizeQuoteText"),
  extractFn("composeQuotedMessageText"),
  extractFn("extractLeadingQuote"),
  extractFn("formatSelectionSnippet"),
  "return { normalizeQuoteText, composeQuotedMessageText, extractLeadingQuote, formatSelectionSnippet };",
].join("\n");

const {
  normalizeQuoteText,
  composeQuotedMessageText,
  extractLeadingQuote,
  formatSelectionSnippet,
} = new Function(helpersCode)();

// Single-line quote + reply
const composedSingle = composeQuotedMessageText("这里建议把端口改成 8080", "不对，我用的是 443 端口");
assert.equal(composedSingle, "> 这里建议把端口改成 8080\n\n不对，我用的是 443 端口");

// Multi-paragraph quote keeps contiguous blockquote lines
const composedMulti = composeQuotedMessageText("第一段\n\n\n第二段", "这里有矛盾");
assert.equal(composedMulti, "> 第一段\n>\n> 第二段\n\n这里有矛盾");

// Triple backticks inside quoted text are neutralized so markdown fences don't break blockquote
const normalizedFence = normalizeQuoteText("示例：\n```js\nconsole.log(1)\n```");
assert.ok(!normalizedFence.includes("```"), "normalizeQuoteText must neutralize triple backticks");

// Long quote truncation
const overlong = "测试".repeat(1000);
const truncated = normalizeQuoteText(overlong);
assert.ok(truncated.length <= 1600, "normalizeQuoteText must cap length at 1600");
assert.ok(truncated.endsWith("…"), "truncated quote must end with ellipsis");

// Round-trip parsing for edit-resend
assert.deepEqual(extractLeadingQuote(composedSingle), {
  quoteText: "这里建议把端口改成 8080",
  bodyText: "不对，我用的是 443 端口",
});
assert.deepEqual(extractLeadingQuote(composedMulti), {
  quoteText: "第一段\n\n第二段",
  bodyText: "这里有矛盾",
});
assert.equal(extractLeadingQuote("普通消息没有引用"), null);
assert.equal(extractLeadingQuote("> 只有引用没有正文"), null);

// Selection snippet preview formatting
assert.equal(formatSelectionSnippet("  第一行\n  第二行  "), "“第一行 第二行”");
const longSnippet = formatSelectionSnippet("a".repeat(120));
assert.ok(longSnippet.startsWith("“") && longSnippet.endsWith("…”"), "long snippet must be quoted and ellipsized");

console.log("PASS selection quote check: markup, CSS, formatting, and round-trip parsing verified");
