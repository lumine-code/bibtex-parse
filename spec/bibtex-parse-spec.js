const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const fs = require("fs");
const path = require("path");
const { BibTeXParseError, decodeTeX, parse } = require("..");

const fixtureRoot = path.join(__dirname, "..", "test");

function diagnosticCodes(document) {
  return document.diagnostics.map((diagnostic) => diagnostic.code);
}

describe("public API", () => {
  it("exports the new reader API only", () => {
    const api = require("..");
    assert.deepEqual(Object.keys(api).sort(), ["BibTeXParseError", "decodeTeX", "parse"]);
    assert.equal(api.entries, undefined);
  });

  it("validates source and options", () => {
    assert.throws(
      () => parse(null),
      (error) => error instanceof TypeError && error.message === "BibTeX source must be a string",
    );
    assert.throws(
      () => parse("", []),
      (error) => error instanceof TypeError && error.message === "Parser options must be an object",
    );
    assert.throws(
      () => decodeTeX(null),
      (error) => error instanceof TypeError && error.message === "TeX source must be a string",
    );
  });

  it("returns an empty document for empty input", () => {
    assert.deepEqual(parse(""), {
      items: [],
      entries: [],
      strings: [],
      preambles: [],
      comments: [],
      diagnostics: [],
    });
  });
});

describe("document structure", () => {
  it("preserves source items, raw values, and exact locations", () => {
    const source =
      "\ufeff% heading\r\n" +
      "@string{journal = {Journal}}\r\n" +
      '@preamble{"Generated bibliography"}\r\n' +
      "@comment{private note}\r\n" +
      "@article{Key, TITLE = {The {NASA} mission}, year = 2026, journal=journal}";
    const document = parse(source, { sourceName: "library.bib" });
    const entry = document.entries[0];
    const title = entry.fields[0];

    assert.equal(document.items.map((item) => item.raw).join(""), source);
    assert.equal(document.strings[0].value, "Journal");
    assert.equal(document.preambles[0].value, "Generated bibliography");
    assert.equal(
      document.comments.some((comment) => comment.value === "private note"),
      true,
    );
    assert.equal(entry.key, "Key");
    assert.equal(entry.entryType, "article");
    assert.equal(entry.values.title, "The NASA mission");
    assert.equal(entry.values.year, "2026");
    assert.equal(title.name, "TITLE");
    assert.equal(title.normalizedName, "title");
    assert.equal(title.raw, "{The {NASA} mission}");
    assert.equal(title.source, "TITLE = {The {NASA} mission}");
    assert.equal(entry.location.sourceName, "library.bib");
    assert.deepEqual(entry.location.start, {
      offset: source.indexOf("@article"),
      line: 5,
      column: 1,
    });
    assert.equal(entry.location.end.offset, source.length);
    assert.equal(entry.location.end.column, entry.raw.length + 1);
  });

  it("parses entries enclosed by parentheses", () => {
    const entry = parse("@book(Key, title={Title},)").entries[0];
    assert.equal(entry.delimiter, "parentheses");
    assert.equal(entry.values.title, "Title");
  });

  it("treats unmatched quotes and percent signs in comment directives as text", () => {
    const document = parse('@comment{A "quoted % comment}\n@book{x,title={Title}}');
    assert.equal(document.comments[0].value, 'A "quoted % comment');
    assert.deepEqual(
      document.entries.map((entry) => entry.key),
      ["x"],
    );
    assert.deepEqual(document.diagnostics, []);
  });

  it("does not mistake a percent inside a completed directive for a line comment", () => {
    const source = '@comment{100%} @misc{a,title={20%}} @book{b,title="50%"} @misc{c,year=2020}';
    const document = parse(source);
    assert.deepEqual(
      document.entries.map((entry) => entry.key),
      ["a", "b", "c"],
    );
    assert.equal(document.items.map((item) => item.raw).join(""), source);
    assert.deepEqual(document.diagnostics, []);
  });

  it("skips directives in line comments and respects the parity of escaped backslashes", () => {
    for (const newline of ["\n", "\r", "\r\n"]) {
      const source = [
        "% @book{hidden,year=1900} @string{hidden = 42}",
        "\\% @misc{first,year=2024}",
        "\\\\% @article{hidden,year=1900}",
        "\\\\\\% @misc{second,year=2025} % @comment{hidden}",
        "@misc{last,year=2026}",
      ].join(newline);
      const document = parse(source);
      assert.deepEqual(
        document.entries.map((entry) => entry.key),
        ["first", "second", "last"],
      );
      assert.deepEqual(
        document.entries.map((entry) => entry.location.start.line),
        [2, 4, 5],
      );
      assert.equal(document.items.map((item) => item.raw).join(""), source);
      assert.deepEqual(document.diagnostics, []);
    }
  });

  it("preserves duplicate entries and fields while resolving the last field", () => {
    const document = parse("@article{x,title={First},TITLE={Second}}\n@book{x,title={Duplicate}}");
    assert.equal(document.entries.length, 2);
    assert.equal(document.entries[0].fields.length, 2);
    assert.equal(document.entries[0].values.title, "Second");
    assert.deepEqual(diagnosticCodes(document), ["duplicate-field", "duplicate-key"]);
  });

  it("keeps @ signs and percent characters inside field values", () => {
    const document = parse(
      "@misc{x,email={person@example.com},title={100% useful},note={A @book{ marker}}}",
    );
    assert.partialDeepStrictEqual(document.entries[0].values, {
      email: "person@example.com",
      title: "100% useful",
      note: "A @book marker",
    });
  });
});

describe("string expressions", () => {
  it("resolves case-insensitive forward references, concatenation, and built-in months", () => {
    const document = parse(`@article{x, journal=LATER # " Press", month=JAN}
@string{later = name}
@string{NAME = {Journal}}`);
    assert.equal(document.entries[0].values.journal, "Journal Press");
    assert.equal(document.entries[0].values.month, "January");
    assert.deepEqual(
      document.strings.map((definition) => definition.value),
      ["Journal", "Journal"],
    );
    assert.deepEqual(document.diagnostics, []);
  });

  it("preserves undefined identifiers instead of discarding them", () => {
    const document = parse("@article{x,journal=unknown}");
    assert.equal(document.entries[0].values.journal, "unknown");
    assert.deepEqual(diagnosticCodes(document), ["undefined-string"]);
  });

  it("reports cyclic and duplicate string definitions", () => {
    const document = parse(`@string{a=b}
@string{b=a}
@string{c={first}}
@string{C={replacement}}
@article{x,title=b}`);
    assert.equal(document.entries[0].values.title, "a");
    assert.ok(diagnosticCodes(document).includes("duplicate-string"));
    assert.ok(diagnosticCodes(document).includes("cyclic-string"));
  });
});

describe("TeX decoding", () => {
  it("decodes accents, ligatures, punctuation, wrappers, and repeated symbols", () => {
    const source = String.raw`M\"{u}ller, Garc\'{i}a, encyclop\ae dia, \textbf{bold}, \alpha/\alpha, 10\%, A~B, a--b, x---y`;
    assert.equal(
      decodeTeX(source),
      "Müller, García, encyclopædia, bold, α/α, 10%, A\u00a0B, a–b, x—y",
    );
  });

  it("supports the standard Latin accent commands", () => {
    const cases = [
      [String.raw`\'{e}`, "é"],
      ["\\`{a}", "à"],
      [String.raw`\^{o}`, "ô"],
      [String.raw`\"{u}`, "ü"],
      [String.raw`\~{n}`, "ñ"],
      [String.raw`\={a}`, "ā"],
      [String.raw`\.{z}`, "ż"],
      [String.raw`\u{g}`, "ğ"],
      [String.raw`\v{s}`, "š"],
      [String.raw`\H{o}`, "ő"],
      [String.raw`\c{c}`, "ç"],
      [String.raw`\k{a}`, "ą"],
      [String.raw`\r{a}`, "å"],
      [String.raw`\d{s}`, "ṣ"],
    ];
    for (const [source, expected] of cases) assert.equal(decodeTeX(source), expected);
  });

  it("converts every Greek command supported by the package", () => {
    assert.equal(
      decodeTeX(
        String.raw`\alpha\beta\gamma\delta\epsilon\varepsilon\zeta\eta\theta\vartheta\iota\kappa\lambda\mu\nu\xi\omicron\pi\rho\sigma\tau\upsilon\phi\varphi\chi\psi\omega`,
      ),
      "αβγδϵεζηθϑικλμνξοπρστυϕφχψω",
    );
  });

  it("decodes links and strips math delimiters without losing their content", () => {
    assert.equal(
      decodeTeX(String.raw`\href{https://example.com}{Example} and $\theta_2$`),
      "Example and θ_2",
    );
  });

  it("preserves unknown commands without treating valid TeX as a parsing issue", () => {
    const document = parse(String.raw`@article{x,title={A \custom{term}}}`);
    assert.equal(document.entries[0].values.title, String.raw`A \custom{term}`);
    assert.deepEqual(document.diagnostics, []);

    const unknown = [];
    assert.equal(
      decodeTeX(String.raw`A \custom{term}`, {
        onUnknown: (command) => unknown.push(command),
      }),
      String.raw`A \custom{term}`,
    );
    assert.deepEqual(unknown, ["custom"]);
  });

  it("keeps raw TeX beside the decoded value", () => {
    const document = parse(String.raw`@article{x,title={M\"{u}ller}}`);
    const field = document.entries[0].fields[0];
    assert.equal(field.raw, String.raw`{M\"{u}ller}`);
    assert.equal(field.value, "Müller");
  });
});

describe("data inheritance", () => {
  it("applies xdata left-to-right and keeps child values authoritative", () => {
    const document = parse(`@xdata{first,publisher={First},location={Warsaw}}
@xdata{second,publisher={Second},year={2020}}
@book{child,title={Child},publisher={Own},xdata={first,second}}`);
    assert.partialDeepStrictEqual(document.entries[2].values, {
      title: "Child",
      publisher: "Own",
      location: "Warsaw",
      year: "2020",
    });
  });

  it("supports cascading xdata entries", () => {
    const document = parse(`@xdata{name,publisher={Press}}
@xdata{place,location={London}}
@xdata{bundle,xdata={name,place}}
@book{child,xdata={bundle}}`);
    assert.partialDeepStrictEqual(document.entries[3].values, {
      publisher: "Press",
      location: "London",
    });
  });

  it("resolves crossrefs through BibLaTeX ids aliases", () => {
    const document = parse(`@mvbook{parent,ids={parent-alias},title={Collected Works}}
@book{child,crossref={parent-alias},title={Volume One}}`);

    assert.equal(document.entries[1].values.maintitle, "Collected Works");
    assert.deepEqual(document.diagnostics, []);
  });

  it("applies xdata before type-aware crossref mappings", () => {
    const document =
      parse(`@book{parent,title={Book},subtitle={Sub},author={Author},publisher={Parent}}
@xdata{data,publisher={XData},location={Warsaw}}
@incollection{child,title={Chapter},xdata={data},crossref={parent}}`);
    assert.partialDeepStrictEqual(document.entries[2].values, {
      title: "Chapter",
      booktitle: "Book",
      booksubtitle: "Sub",
      author: "Author",
      bookauthor: "Author",
      publisher: "XData",
      location: "Warsaw",
    });
  });

  it("maps multivolume and periodical parent titles", () => {
    const document = parse(`@mvbook{series,title={Collected Works}}
@book{volume,crossref={series},title={Volume One}}
@periodical{journal,title={Journal},subtitle={Research}}
@article{paper,crossref={journal},title={Paper}}`);
    assert.equal(document.entries[1].values.maintitle, "Collected Works");
    assert.equal(document.entries[3].values.journaltitle, "Journal");
    assert.equal(document.entries[3].values.journalsubtitle, "Research");
  });

  it("does not inherit through xref", () => {
    const document = parse("@book{parent,publisher={Press}}\n@inbook{child,xref={parent}}");
    assert.equal(document.entries[1].values.publisher, undefined);
  });

  it("reports missing and cyclic parents without dropping entries", () => {
    const document = parse(`@book{missing,xdata={nowhere}}
@book{a,crossref={b}}
@book{b,crossref={a}}`);
    assert.deepEqual(
      document.entries.map((entry) => entry.key),
      ["missing", "a", "b"],
    );
    assert.ok(diagnosticCodes(document).includes("missing-parent"));
    assert.ok(diagnosticCodes(document).includes("cyclic-inheritance"));
  });
});

describe("diagnostics and recovery", () => {
  it("recovers after a balanced malformed block", () => {
    const source = `@article{before,title={Before}}
@article{broken,title {Missing equals}}
@book{after,title={After}}`;
    const document = parse(source, { sourceName: "broken.bib" });
    assert.deepEqual(
      document.entries.map((entry) => entry.key),
      ["before", "after"],
    );
    assert.deepEqual(diagnosticCodes(document), ["syntax-error"]);
    assert.equal(document.diagnostics[0].location.sourceName, "broken.bib");
    assert.equal(document.diagnostics[0].location.start.line, 2);
    assert.equal(document.items.map((item) => item.raw).join(""), source);
  });

  it("recovers at the next directive after an unterminated block", () => {
    const source = `@article{before,title={Before}}
@article{broken,title={Missing close}
@book{after,title={After}}`;
    const document = parse(source);
    assert.deepEqual(
      document.entries.map((entry) => entry.key),
      ["before", "after"],
    );
    assert.deepEqual(diagnosticCodes(document), ["unterminated-block"]);
  });

  it("reports keyless entries and omits them from the entry view", () => {
    const document = parse("@article{title={No key}}\n@article{ok,title={Keyed}}");
    assert.deepEqual(
      document.entries.map((entry) => entry.key),
      ["ok"],
    );
    assert.equal(document.items.find((item) => item.entryType === "article").valid, false);
    assert.deepEqual(diagnosticCodes(document), ["missing-key"]);
  });

  it("throws the first error in strict mode with source coordinates", () => {
    let error;
    try {
      parse("% heading\n@article{title={No key}}", {
        sourceName: "strict.bib",
        strict: true,
      });
    } catch (caught) {
      error = caught;
    }
    assert.equal(error instanceof BibTeXParseError, true);
    assert.equal(error instanceof SyntaxError, true);
    assert.equal(error.code, "missing-key");
    assert.equal(error.location.start.line, 2);
    assert.ok(error.message.includes("strict.bib:2:1"));
  });

  it("does not throw warnings in strict mode", () => {
    assert.doesNotThrow(() => parse("@article{x,title=undefined}", { strict: true }));
  });
});

describe("upstream fixture corpus", () => {
  for (const filename of fs
    .readdirSync(path.join(fixtureRoot, "valid"))
    .filter((name) => name.endsWith(".bib"))) {
    it(`reads and preserves valid fixture ${filename}`, () => {
      const source = fs.readFileSync(path.join(fixtureRoot, "valid", filename), "utf8");
      const document = parse(source, { sourceName: filename });
      assert.equal(document.items.map((item) => item.raw).join(""), source);
      for (const diagnostic of document.diagnostics) {
        assert.equal(diagnostic.location.sourceName, filename);
        assert.ok(diagnostic.location.start.offset >= 0);
        assert.ok(diagnostic.location.end.offset <= source.length);
      }
    });
  }

  for (const filename of fs
    .readdirSync(path.join(fixtureRoot, "invalid"))
    .filter((name) => name.endsWith(".bib"))) {
    it(`diagnoses invalid fixture ${filename}`, () => {
      const source = fs.readFileSync(path.join(fixtureRoot, "invalid", filename), "utf8");
      const document = parse(source, { sourceName: filename });
      assert.equal(
        document.diagnostics.some((diagnostic) => diagnostic.severity === "error"),
        true,
      );
      assert.throws(() => parse(source, { sourceName: filename, strict: true }), BibTeXParseError);
    });
  }
});
