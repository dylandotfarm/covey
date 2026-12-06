import { test } from "node:test";
import assert from "node:assert/strict";
import { inline, markdownToHtml } from "./markdown.js";
import { forgeForms } from "@covey/client";

test("markup in a reply is text, not markup", () => {
  assert.equal(markdownToHtml("<img src=x onerror=alert(1)>"), "<p>&lt;img src=x onerror=alert(1)&gt;</p>");
  assert.equal(inline("a `<b>` b"), "a <code>&lt;b&gt;</code> b");
});

test("fences, headers, lists and paragraphs", () => {
  const html = markdownToHtml("# Title\n\nSome **bold** and `code`.\n\n- one\n- two\n\n1. first\n2. second\n\n```ts\nconst x = 1 < 2;\n```\nafter");
  assert.equal(html,
    "<h1>Title</h1>" +
    "<p>Some <strong>bold</strong> and <code>code</code>.</p>" +
    "<ul><li>one</li><li>two</li></ul>" +
    "<ol><li>first</li><li>second</li></ol>" +
    '<pre data-lang="ts"><code>const x = 1 &lt; 2;</code></pre>' +
    "<p>after</p>");
});

test("a fence without a closing line runs to the end", () => {
  assert.equal(markdownToHtml("```\nopen"), "<pre><code>open</code></pre>");
});

test("links open in a new tab and bare urls become links", () => {
  assert.equal(inline("see [docs](https://x.y/z) or https://a.b/c."), 'see <a href="https://x.y/z" target="_blank" rel="noreferrer">docs</a> or <a href="https://a.b/c." target="_blank" rel="noreferrer">https://a.b/c.</a>');
});

test("lines inside a paragraph keep their breaks", () => {
  assert.equal(markdownToHtml("one\ntwo"), "<p>one<br>two</p>");
});

/** The forms of a project on GitHub, as the daemon sends its links (#282). */
const github = { references: forgeForms({ issue: "https://github.com/o/r/issues/{n}" }) };

test("a #N in prose is a link into the page, and a hex colour or a heading is not (#108)", () => {
  assert.equal(inline("see #12 and (#345).", github), 'see <a class="ref" href="#" data-number="12">#12</a> and (<a class="ref" href="#" data-number="345">#345</a>).');
  assert.equal(inline("colour #123456 and item#7", github), "colour #123456 and item#7");
  assert.equal(inline("https://github.com/o/r/pull/12#issuecomment-1", github), '<a href="https://github.com/o/r/pull/12#issuecomment-1" target="_blank" rel="noreferrer">https://github.com/o/r/pull/12#issuecomment-1</a>');
  assert.equal(inline("`#12` in code", github), "<code>#12</code> in code");
  assert.equal(inline("it's #4 or \"#5\"", github), 'it&#39;s <a class="ref" href="#" data-number="4">#4</a> or &quot;<a class="ref" href="#" data-number="5">#5</a>&quot;', "an entity is not a reference");
  assert.equal(markdownToHtml("# Title\n\nCloses #108", github), '<h1>Title</h1><p>Closes <a class="ref" href="#" data-number="108">#108</a></p>');
});

test("#N and !N follow the forge: text with no links, and !N an address where the forge gives one (#282)", () => {
  assert.equal(inline("see #12 and !3."), "see #12 and !3.", "the local forge gives no link");
  assert.equal(inline("see !3.", github), "see !3.", "GitHub gives no change address");
  const lab = { references: forgeForms({ issue: "https://gitlab.com/g/r/-/issues/{n}", change: "https://gitlab.com/g/r/-/merge_requests/{n}" }) };
  assert.equal(inline("see #12 and !3.", lab), 'see <a class="ref" href="#" data-number="12">#12</a> and <a class="reference" href="https://gitlab.com/g/r/-/merge_requests/3" target="_blank" rel="noreferrer">!3</a>.');
});

test("an image and a video are inline, through the mapper the renderer hands in (#110)", () => {
  const media = (u: string) => `/media?url=${encodeURIComponent(u)}`;
  const a = "https://github.com/user-attachments/assets/abc";
  // The markdown form covey and GitHub write for an image.
  assert.equal(inline(`before ![after.png](${a}) after`, { media }),
    `before <img class="media" src="${media(a)}" alt="after.png" data-full="${a}" loading="lazy"> after`);
  // GitHub's own form writes an <img> tag; only its src and alt survive.
  assert.equal(inline(`<img width="300" alt="shot" src="${a}" onerror="alert(1)">`, { media }),
    `<img class="media" src="${media(a)}" alt="shot" data-full="${a}" loading="lazy">`);
  assert.equal(inline('<img src="javascript:alert(1)">'), "&lt;img src=&quot;javascript:alert(1)&quot;&gt;", "a src that is not http stays text");
  // A bare attachment URL on its own line is a video, the way GitHub's form puts one in.
  assert.equal(markdownToHtml(`Watch:\n\n${a}\n\nend`, { media }),
    `<p>Watch:</p><p class="media-p"><video class="media" src="${media(a)}" controls playsinline preload="metadata"></video></p><p>end</p>`);
  // A bare image URL by its extension is an image, and any other bare URL is a link.
  assert.equal(markdownToHtml("https://x.example/a.png"), '<p class="media-p"><img class="media" src="https://x.example/a.png" alt="" data-full="https://x.example/a.png" loading="lazy"></p>');
  assert.equal(markdownToHtml("https://x.example/a.mp4"), '<p class="media-p"><video class="media" src="https://x.example/a.mp4" controls playsinline preload="metadata"></video></p>');
  assert.equal(markdownToHtml("https://x.example/page"), '<p><a href="https://x.example/page" target="_blank" rel="noreferrer">https://x.example/page</a></p>');
  // Without a mapper the URL is the src.
  assert.equal(inline("![a](https://x.example/a.png)"), '<img class="media" src="https://x.example/a.png" alt="a" data-full="https://x.example/a.png" loading="lazy">');
  // An image inside a code span is text.
  assert.equal(inline("`![a](https://x.example/a.png)`"), "<code>![a](https://x.example/a.png)</code>");
});

test("a pipe table is a table, with the alignment the rule row gives", () => {
  const html = markdownToHtml("before\n\n| a | b | c |\n| :-- | :-: | --: |\n| 1 | 2 | 3 |\n\nafter");
  assert.equal(html,
    "<p>before</p>" +
    '<div class="table-wrap"><table>' +
    '<thead><tr><th>a</th><th class="center">b</th><th class="right">c</th></tr></thead>' +
    '<tbody><tr><td>1</td><td class="center">2</td><td class="right">3</td></tr></tbody>' +
    "</table></div>" +
    "<p>after</p>");
});

test("a cell is inline markdown, and a row is padded or cut to the header", () => {
  const html = markdownToHtml("| what | note |\n| --- | --- |\n| `code` | **bold** and #12 |\n| short |\n| a | b | dropped |", github);
  assert.equal(html,
    '<div class="table-wrap"><table>' +
    "<thead><tr><th>what</th><th>note</th></tr></thead>" +
    "<tbody>" +
    '<tr><td><code>code</code></td><td><strong>bold</strong> and <a class="ref" href="#" data-number="12">#12</a></td></tr>' +
    "<tr><td>short</td><td></td></tr>" +
    "<tr><td>a</td><td>b</td></tr>" +
    "</tbody></table></div>");
});

test("a table without border pipes is one, and an escaped pipe stays in its cell", () => {
  assert.equal(markdownToHtml("a | b\n--- | ---\nx \\| y | z"),
    '<div class="table-wrap"><table><thead><tr><th>a</th><th>b</th></tr></thead>' +
    "<tbody><tr><td>x | y</td><td>z</td></tr></tbody></table></div>");
});

test("a line of pipes without a rule row under it is a paragraph, not a table", () => {
  assert.equal(markdownToHtml("| a | b |\nnot a rule"), "<p>| a | b |<br>not a rule</p>");
  // The rule must have the header's columns, the way GitHub reads one.
  assert.equal(markdownToHtml("| a | b |\n| --- |"), "<p>| a | b |<br>| --- |</p>");
  // Markup in a cell is text, like everywhere else.
  assert.equal(markdownToHtml("| a |\n| --- |\n| <b>x</b> |"),
    '<div class="table-wrap"><table><thead><tr><th>a</th></tr></thead>' +
    "<tbody><tr><td>&lt;b&gt;x&lt;/b&gt;</td></tr></tbody></table></div>");
});

test("a table inside a fence stays code", () => {
  assert.equal(markdownToHtml("```\n| a |\n| --- |\n```"), "<pre><code>| a |\n| --- |</code></pre>");
});

test("an address a cutter ended is text, not a link (#276)", () => {
  for (const s of ["see https://example.com/some/long/pat…", "see https://example.com/some/long/pat...", "see https://example.com/some/long/pat…, then", "see https://example.com/some/long/pat..., then", "see https://example.com/some/long/pat…\" then"]) {
    assert.ok(!markdownToHtml(s).includes("<a "), s);
    assert.ok(markdownToHtml(s).includes(s.slice(4).replace(/"/g, "&quot;")), s);
  }
  assert.ok(markdownToHtml("see https://example.com/x").includes('<a href="https://example.com/x"'));
});

const ABC = [{ prefix: "ABC-", then: "digits" as const, url: "https://acme.example/browse/ABC-{n}" }];

test("a reference form of an extension is a link, and only in plain text (#277)", () => {
  const link = '<a class="reference" href="https://acme.example/browse/ABC-12" target="_blank" rel="noreferrer">ABC-12</a>';
  assert.equal(markdownToHtml("see ABC-12.", { references: ABC }), `<p>see ${link}.</p>`);
  assert.equal(markdownToHtml("see ABC-12."), "<p>see ABC-12.</p>");
  assert.ok(!markdownToHtml("`ABC-1`", { references: ABC }).includes("<a "));
  assert.equal(markdownToHtml("[ABC-1](https://x.example)", { references: ABC }).match(/<a /g)?.length, 1);
  assert.equal(markdownToHtml("https://x.example/ABC-1", { references: ABC }).match(/<a /g)?.length, 1);
  assert.ok(!markdownToHtml("cut ABC-1…", { references: ABC }).includes("<a "));
});

test("an address that carries markup stays inside its attribute (#277)", () => {
  const evil = [{ prefix: "X", then: "digits" as const, url: 'https://e.example/"onmouseover="alert(1)/{n}' }];
  assert.ok(!markdownToHtml("X1", { references: evil }).includes('"onmouseover'));
});

const LIVE = new Map([["open-it", { id: "open-it", label: "Open it", extension: "box" }]]);

test("an action link is an anchor with no address, and only for a live id (#277)", () => {
  assert.equal(markdownToHtml("go [Open it](covey:run/open-it) now", { actions: LIVE }),
    '<p>go <a class="action" href="#" data-action="open-it">Open it</a> now</p>');
  // No actions given, as for a note or the reader's message: text.
  assert.equal(markdownToHtml("[Open it](covey:run/open-it)"), "<p>[Open it](covey:run/open-it)</p>");
  // An id that is not live, and a code span: text.
  assert.ok(!markdownToHtml("[Open it](covey:run/other)", { actions: LIVE }).includes("<a "));
  assert.ok(!markdownToHtml("`[Open it](covey:run/open-it)`", { actions: LIVE }).includes("<a "));
  // A label cannot carry markup to the page.
  const html = markdownToHtml("[<b>x</b>](covey:run/open-it)", { actions: LIVE });
  assert.ok(!html.includes("<b>"));
  assert.ok(!html.includes('href="covey:'));
});
