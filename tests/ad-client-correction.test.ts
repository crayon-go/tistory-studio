import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AD_SLOT,
  SOURCE_AD_CLIENT,
  TARGET_AD_CLIENT,
  correctAdClient,
  extractPublishedBody,
  repairImageAltQuotes,
  repairRenderedAltQuotes,
  verifyAdClientCorrection,
} from "../src/lib/ad-client-correction";

const ad = (client = SOURCE_AD_CLIENT, slot = AD_SLOT) =>
  `<ins class="adsbygoogle" data-ad-client="${client}" data-ad-slot="${slot}"></ins>`;

describe("correctAdClient", () => {
  it("pins the authorized IDs and preserves every byte outside client value spans", () => {
    assert.equal(SOURCE_AD_CLIENT, "ca-pub-9527582522912841");
    assert.equal(TARGET_AD_CLIENT, "ca-pub-7394067648690237");
    assert.equal(AD_SLOT, "6259128452");
    const prefix = `\r\n<p title='${SOURCE_AD_CLIENT}'>${SOURCE_AD_CLIENT} &amp; 1 < 2</p>\n`;
    const tag = `<INS\n DATA-AD-SLOT = '${AD_SLOT}' class = 'wide\tadsbygoogle\ninline'\r\n data-ad-client = "${SOURCE_AD_CLIENT}" style='display:block' ></INS>`;
    const html = prefix + tag + "\n<!-- leave this -->";
    const result = correctAdClient(html);
    assert.deepEqual(result, {
      ok: true,
      html: prefix + tag.replace(SOURCE_AD_CLIENT, TARGET_AD_CLIENT) + "\n<!-- leave this -->",
      replacements: 1,
      alreadyCorrect: 0,
      error: null,
    });
    assert.ok(verifyAdClientCorrection(html, result.html));
  });

  it("supports both quote styles, attribute permutations, and HTML whitespace", () => {
    const attrs = [`class='adsbygoogle'`, `data-ad-slot="${AD_SLOT}"`, `data-ad-client='${SOURCE_AD_CLIENT}'`];
    for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
      for (const space of [" ", "\t", "\n", "\r\n", "\f"]) {
        const html = `<ins${space}${order.map((index) => attrs[index]).join(space)}></ins>`;
        assert.equal(correctAdClient(html).html, html.replace(SOURCE_AD_CLIENT, TARGET_AD_CLIENT));
      }
    }
    const unquoted = `<ins class=adsbygoogle data-ad-client=${SOURCE_AD_CLIENT} data-ad-slot=${AD_SLOT}></ins>`;
    assert.equal(correctAdClient(unquoted).replacements, 1);
  });

  it("ignores fake tags in raw text, comments, attribute values, and text examples", () => {
    const fake = ad();
    const untouched = [
      `<script>const fake = '${fake}';</script>`,
      `<SCRIPT type='text/plain'>${fake}</SCRIPT>`,
      `<style>/* ${fake} */</style>`,
      `<!-- ${fake} -->`,
      `<textarea>${fake}</textarea>`,
      `<xmp>${fake}</xmp>`,
      `<iframe>${fake}</iframe>`,
      `<noscript>${fake}</noscript>`,
      `<template><div>${fake}</div></template>`,
      `<pre>${fake}</pre>`,
      `<code>${fake}</code>`,
      `<svg><foreignObject>${fake}</foreignObject></svg>`,
      `<p title='${fake}'>example</p>`,
      fake.replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
    ].join("\n");
    const result = correctAdClient(untouched + fake);
    assert.equal(result.ok, true);
    assert.equal(result.replacements, 1);
    assert.equal(result.html, untouched + ad(TARGET_AD_CLIENT));
  });

  it("leaves platform inventory, foreign clients/slots, and nonmatching classes untouched", () => {
    const html = [
      ad("ca-pub-platform", AD_SLOT),
      ad(SOURCE_AD_CLIENT, "platform-slot"),
      ad(TARGET_AD_CLIENT, "foreign-slot"),
      ad().replace("<ins ", '<ins data-ad-host="ca-host-pub-platform" '),
      ad().replace("<ins ", '<ins data-ad-host-channel="platform" '),
      ad().replace("adsbygoogle", "not-adsbygoogle"),
      ad().replace("adsbygoogle", "ADSBYGOOGLE"),
      ad().replaceAll("ins", "div"),
      ad().replace(`data-ad-slot="${AD_SLOT}"`, ""),
    ].join("\n");
    assert.deepEqual(correctAdClient(html), { ok: true, html, replacements: 0, alreadyCorrect: 0, error: null });
  });

  it("counts multiple desired tags and already-correct tags and is idempotent", () => {
    const before = ad() + ad(TARGET_AD_CLIENT) + `<div>${ad()}</div>`;
    const first = correctAdClient(before);
    assert.equal(first.replacements, 2);
    assert.equal(first.alreadyCorrect, 1);
    const second = correctAdClient(first.html);
    assert.equal(second.html, first.html);
    assert.equal(second.replacements, 0);
    assert.equal(second.alreadyCorrect, 3);
    assert.ok(verifyAdClientCorrection(first.html, second.html));
  });

  it("fails atomically on duplicate attributes, including differently cased names", () => {
    for (const extra of [
      `data-ad-client='${SOURCE_AD_CLIENT}'`,
      `DATA-AD-CLIENT='${TARGET_AD_CLIENT}'`,
      `data-ad-slot='other'`,
      `CLASS='other'`,
      `class='adsbygoogle'`,
    ]) {
      const html = ad() + ad().replace("<ins ", `<ins ${extra} `);
      const result = correctAdClient(html);
      assert.equal(result.ok, false, extra);
      assert.equal(result.html, html);
      assert.equal(result.replacements, 0);
      assert.equal(result.alreadyCorrect, 0);
      assert.match(result.error!, /Duplicate attribute/);
    }
  });

  it("fails closed on malformed or parser-ambiguous HTML, even after a valid match", () => {
    for (const suffix of [
      '<ins class="adsbygoogle>', '<ins class="adsbygoogle"data-ad-slot="x"></ins>',
      '<ins data-ad-client=></ins>', '<ins / >', '<ins/>', '</ins>', '<div>',
      '<div><span></div></span>', '<script>unterminated', '<style>unterminated',
      '<!-- unterminated', '<!-- <!-- nested -->', '<!-- odd --!>',
      '<script><!-- <script></script>' + ad() + '</script>',
      '<?processing instruction?>', '<plaintext>rest', '<ins', '\0',
    ]) {
      const html = ad() + suffix;
      const result = correctAdClient(html);
      assert.equal(result.ok, false, suffix);
      assert.equal(result.html, html);
      assert.equal(result.replacements, 0);
      assert.ok(result.error);
      assert.equal(verifyAdClientCorrection(html, html), false);
    }
  });

  it("refuses whole documents rather than replacing platform inventory", () => {
    for (const html of [`<!doctype html>${ad()}`, `<html><body>${ad()}</body></html>`, `<body>${ad()}</body>`, `<head></head>${ad()}`]) {
      assert.equal(correctAdClient(html).ok, false);
      assert.equal(correctAdClient(html).html, html);
    }
  });

  it("verifies the exact authorized delta, not global ID or whitespace normalization", () => {
    const before = `<p>${SOURCE_AD_CLIENT}</p>` + ad() + ad(SOURCE_AD_CLIENT, "foreign");
    const after = correctAdClient(before).html;
    assert.ok(verifyAdClientCorrection(before, after));
    assert.equal(verifyAdClientCorrection(before, before), false);
    assert.equal(verifyAdClientCorrection(before, before.replaceAll(SOURCE_AD_CLIENT, TARGET_AD_CLIENT)), false);
    assert.equal(verifyAdClientCorrection(before, after + "\n"), false);
    assert.equal(verifyAdClientCorrection(before, after.replace("<ins ", "<ins  ")), false);
    assert.equal(verifyAdClientCorrection(before, after.replace(AD_SLOT, "other")), false);
    assert.ok(verifyAdClientCorrection("", ""));
  });
});

describe("extractPublishedBody", () => {
  it("extracts exact inner HTML with balanced nested divs, ignoring fake containers", () => {
    const body = `\r\n<div title='> </div>'><div>${ad()}</div><br><img src='x'></div>\n`;
    const fake = '<div class="contents_style">fake</div>';
    const document = `<!DOCTYPE html><html><head><title>${fake}</title><link rel='canonical' href='https://example.test/'><style>/* ${fake} */</style></head><body>`
      + `<script>const fake = '${fake}'; const end = '</div>';</script><!-- ${fake} -->`
      + `<template>${fake}</template><pre>${fake}</pre><svg><path d='x'/></svg>`
      + ad() + `<DIV id='article' CLASS='entry\tcontents_style other'>${body}</DIV>`
      + ad() + '</body></html>';
    assert.equal(extractPublishedBody(document), body);
    const corrected = correctAdClient(extractPublishedBody(document));
    assert.equal(corrected.replacements, 1);
    assert.equal(corrected.html, body.replace(SOURCE_AD_CLIENT, TARGET_AD_CLIENT));
  });

  it("does not truncate at closing div strings in comments, scripts, or styles", () => {
    const body = `<script>const close = '</div>';</script><!-- </div> --><style>/* </div> */</style><div>${ad()}</div>`;
    assert.equal(extractPublishedBody(`<div class='contents_style'>${body}</div>`), body);
    assert.equal(extractPublishedBody('<div class="contents_style"></div>'), "");
  });

  it("accepts the duplicate skin meta attribute from public /603 without relaxing body validation", () => {
    // Minimal public skin snippet, not a stored copy of the live article.
    const skin = '<meta content="https://fuerte.tistory.com/603" property="dg:plink" content="https://fuerte.tistory.com/603"/>\n'
      + '<meta name="plink"/>';
    const body = `<p>Article</p>\r\n${ad()}`;
    assert.equal(extractPublishedBody(`${skin}<div class="contents_style">${body}</div>`), body);
    assert.equal(correctAdClient(skin + body).ok, false);
    assert.throws(() => extractPublishedBody(`<div class="contents_style">${skin}${body}</div>`), /Duplicate attribute content/);
  });

  it("ignores omitted closing tags, mismatched skin wrappers, and nonclass duplicates outside the body", () => {
    const body = `<div>${ad()}</div>`;
    const before = '<html><head><meta name="x" CONTENT="first" content="second"><body>'
      + '<nav><ul><li>First<li>Second</ul></nav><p>Skin intro<section><span></section></aside>';
    const after = '<footer id="first" id="second"><p>Skin footer</footer></div></body>';
    assert.equal(extractPublishedBody(`${before}<div class="contents_style">${body}</div>${after}`), body);
    assert.equal(extractPublishedBody('<div class="contents_style"></div></div>'), "");
    assert.equal(correctAdClient('<p>First<p>Second' + ad()).ok, false);
  });

  it("still rejects malformed extracted bodies and duplicate ad attributes", () => {
    for (const body of [
      '<p>Unclosed', '<p>First<p>Second', '<span><b></span></b>',
      ad().replace('<ins ', '<ins DATA-AD-CLIENT="foreign" '),
      ad().replace('<ins ', '<ins DATA-AD-SLOT="foreign" '),
      '<meta content="one" content="two">',
    ]) {
      assert.throws(() => extractPublishedBody(`<div class="contents_style">${body}</div>`), SyntaxError, body);
      assert.equal(correctAdClient(body).ok, false, body);
    }
  });

  it("scans beyond the first container to reject a second amid malformed skin markup", () => {
    const first = `<div class="contents_style">${ad()}</div>`;
    const second = '<DIV CLASS="contents_style"><p>Other article</p></DIV>';
    const skin = '<meta content="one" content="two"><ul><li>First<li>Second</ul></aside>';
    assert.throws(() => extractPublishedBody(first + skin + second), /Multiple div.contents_style/);
    assert.throws(() => extractPublishedBody(skin + '<div class="other" CLASS="contents_style"></div>' + first), /Duplicate attribute class/);
    const fake = `<script>const fake = '${second}';</script><!-- ${second} --><style>/* ${second} */</style>`;
    assert.equal(extractPublishedBody(skin + fake + first + fake), ad());
  });

  it("rejects missing, multiple, nested matching, malformed, and ambiguous containers", () => {
    for (const document of [
      '', '<div class="not-contents_style"></div>', '<section class="contents_style"></section>',
      '<div class="CONTENTS_STYLE"></div>',
      '<div class="contents_style"></div><div class="contents_style"></div>',
      '<div class="contents_style"><div class="contents_style"></div></div>',
      '<div class="contents_style"><div></div>',
      '<div class="contents_style" CLASS="other"></div>',
      '<div class="contents_style"/><p>outside</p>',
      '<div class="contents_style"><!-- </div>',
      '<script>const fake = \'<div class="contents_style"></div>\';</script>',
    ]) assert.throws(() => extractPublishedBody(document), SyntaxError, document);
  });
});

describe("image alt quote repair", () => {
  const placeholder = (alt: string) =>
    `<p>[##_Image|kage@abc/img.jpg|CDM|1.3|{"originWidth":"1536","filename":"main.jpg","alt":${JSON.stringify(alt)}}_##]</p>`;
  const rendered = (alt: string) =>
    `<figure><span><img src="x.jpg" onerror="this.src='y.png';" alt="${alt}" loading="lazy" width="1536"/></span></figure>`;

  it("strips quotes from the placeholder alt and nothing else", () => {
    const source = `<p>intro</p>\n${placeholder('"port already in use" 뜰 때 대표 이미지')}\n${placeholder("정상 설명")}`;
    const result = repairImageAltQuotes(source);
    assert.equal(result.repaired, 1);
    assert.equal(result.html, `<p>intro</p>\n${placeholder("port already in use 뜰 때 대표 이미지")}\n${placeholder("정상 설명")}`);
    assert.deepEqual(repairImageAltQuotes(result.html), { html: result.html, repaired: 0 });
  });

  it("repairs the broken public render to what the repaired placeholder renders", () => {
    const broken = rendered('"port already in use" 뜰 때 대표 이미지');
    assert.equal(repairRenderedAltQuotes(broken), rendered("port already in use 뜰 때 대표 이미지"));
    assert.throws(() => extractPublishedBody(`<div class="contents_style">${broken}</div>`), SyntaxError);
    assert.doesNotThrow(() => extractPublishedBody(`<div class="contents_style">${repairRenderedAltQuotes(broken)}</div>`));
    const clean = rendered("정상  설명");
    assert.equal(repairRenderedAltQuotes(clean), clean);
  });
});
