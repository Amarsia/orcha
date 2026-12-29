import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
// Internal modules are imported directly, without the Node runtime.
import "../dist/runtime/file-access-node.js";
import { OrchaError } from "../dist/errors.js";
import { normalizeInlineFile, normalizeLocalFile } from "../dist/file-content.js";
import {
  classifyLocalFile,
  cleanupSessionParsedFiles,
  inflateRawPureJs,
  inflateRawWithDecompressionStream,
  parseDocumentBytes,
  prepareLocalFileForProvider,
} from "../dist/file-parser.js";
import { MemorySessionDataStore } from "../dist/storage/session-data-store.js";
import { ReactNativeSessionDataStore } from "../dist/storage/react-native-jsonl.js";
import { NodeSqliteSessionDataStore } from "../dist/storage/node-sqlite-facade.js";

const sqliteAvailable = await import("better-sqlite3").then(
  () => true,
  () => false,
);

/** Build a valid ZIP archive in memory (stored + deflated entries) for OOXML tests. */
function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, content, deflate = true } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const rawBuf = Buffer.isBuffer(content)
      ? content
      : Buffer.from(content, "utf8");
    const dataBuf = deflate ? deflateRawSync(rawBuf) : rawBuf;
    const method = deflate ? 8 : 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

test("parses and caches DOCX but reports when the original file is removed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orcha-file-parser-docx-"));
  try {
    const docxZip = buildZip([
      {
        name: "word/header1.xml",
        content: `<w:hdr><w:p><w:r><w:t>Confidential Header</w:t></w:r></w:p></w:hdr>`,
      },
      {
        name: "word/document.xml",
        content: `<w:document><w:body>
          <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Quarterly Report</w:t></w:r></w:p>
          <w:p><w:r><w:t>Revenue grew by 25% &amp; exceeded target.</w:t></w:r></w:p>
          <w:tbl>
            <w:tr><w:tc><w:p><w:r><w:t>Metric</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Value</w:t></w:r></w:p></w:tc></w:tr>
            <w:tr><w:tc><w:p><w:r><w:t>ARR</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>$4.2M</w:t></w:r></w:p></w:tc></w:tr>
          </w:tbl>
        </w:body></w:document>`,
      },
      {
        name: "word/footnotes.xml",
        content: `<w:footnotes><w:footnote w:id="1"><w:p><w:r><w:t>Unaudited figures.</w:t></w:r></w:p></w:footnote></w:footnotes>`,
      },
    ]);
    const docxPath = join(dir, "report.docx");
    await writeFile(docxPath, docxZip);

    const normalized = normalizeLocalFile(docxPath);
    const storageContext = {
      sessionId: "test-docx",
      parsedDir: join(dir, ".parsed"),
    };
    const prepared = await prepareLocalFileForProvider(
      normalized,
      "anthropic",
      storageContext,
    );

    assert.equal(prepared.mode, "parsed_text");
    assert.equal(prepared.document.kind, "docx");
    assert.ok(prepared.document.text.includes("# Quarterly Report"));
    assert.ok(prepared.document.text.includes("Revenue grew by 25% & exceeded target."));
    assert.ok(prepared.document.text.includes("| Metric | Value |"));
    assert.ok(prepared.document.text.includes("| ARR | $4.2M |"));
    assert.ok(prepared.document.text.includes("Confidential Header"));
    assert.ok(prepared.document.text.includes("Unaudited figures."));
    assert.ok(existsSync(prepared.document.parsedFilePath));

    const cachedOnDisk = await readFile(prepared.document.parsedFilePath, "utf8");
    assert.ok(cachedOnDisk.includes("Quarterly Report"));

    await rm(docxPath);
    const replay = await prepareLocalFileForProvider(
      normalized,
      "anthropic",
      storageContext,
    );
    assert.equal(replay.mode, "missing");
    assert.match(replay.text, /report\.docx.*no longer available.*reattach/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects unsupported binary attachments before reading their bytes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orcha-unsupported-binary-"));
  try {
    const pdfPath = join(dir, "report.pdf");
    await mkdir(pdfPath); // The path exists, but reading it as a file would fail.
    const content = normalizeLocalFile(pdfPath);
    await assert.rejects(prepareLocalFileForProvider(content, "deepseek"), {
      code: "unsupported_content_type",
    });

    await rm(pdfPath, { recursive: true });
    const missing = await prepareLocalFileForProvider(content, "deepseek");
    assert.equal(missing.mode, "missing");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parses multi-tab XLSX workbooks with shared strings, inline strings, booleans, and sparse columns", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orcha-file-parser-xlsx-"));
  try {
    const xlsxZip = buildZip([
      {
        name: "xl/workbook.xml",
        content: `<workbook><sheets>
          <sheet name="Summary" sheetId="1" r:id="rId1"/>
          <sheet name="Q1 Financials" sheetId="2" r:id="rId2"/>
        </sheets></workbook>`,
      },
      {
        name: "xl/_rels/workbook.xml.rels",
        content: `<Relationships>
          <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
          <Relationship Id="rId2" Target="worksheets/sheet2.xml"/>
        </Relationships>`,
      },
      {
        name: "xl/sharedStrings.xml",
        content: `<sst>
          <si><t>Department</t></si>
          <si><t>Budget</t></si>
          <si><t>Engineering</t></si>
          <si><t>Approved</t></si>
        </sst>`,
      },
      {
        name: "xl/worksheets/sheet1.xml",
        content: `<worksheet><sheetData>
          <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>3</v></c></row>
          <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>500000</v></c><c r="C2" t="b"><v>1</v></c></row>
        </sheetData></worksheet>`,
      },
      {
        name: "xl/worksheets/sheet2.xml",
        content: `<worksheet><sheetData>
          <row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c><c r="C1" t="inlineStr"><is><t>Total</t></is></c></row>
          <row r="2"><c r="A2" t="inlineStr"><is><t>Cloud</t></is></c><c r="C2"><v>12000</v></c></row>
        </sheetData></worksheet>`,
      },
    ]);
    const xlsxPath = join(dir, "budget.xlsx");
    await writeFile(xlsxPath, xlsxZip);

    const normalized = normalizeLocalFile(xlsxPath);
    const prepared = await prepareLocalFileForProvider(normalized, "openai", {
      sessionId: "test-xlsx",
      parsedDir: join(dir, ".parsed"),
    });

    assert.equal(prepared.mode, "parsed_text");
    assert.equal(prepared.document.kind, "xlsx");
    assert.ok(prepared.document.text.includes("## Sheet: Summary"));
    assert.ok(prepared.document.text.includes("| Department | Budget | Approved |"));
    assert.ok(prepared.document.text.includes("| Engineering | 500000 | TRUE |"));
    assert.ok(prepared.document.text.includes("## Sheet: Q1 Financials"));
    assert.ok(prepared.document.text.includes("| Item |  | Total |"));
    assert.ok(prepared.document.text.includes("| Cloud |  | 12000 |"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parses multi-slide PPTX decks with speaker notes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orcha-file-parser-pptx-"));
  try {
    const pptxZip = buildZip([
      {
        name: "ppt/presentation.xml",
        content: `<p:presentation><p:sldIdLst>
          <p:sldId id="256" r:id="rId1"/>
          <p:sldId id="257" r:id="rId2"/>
        </p:sldIdLst></p:presentation>`,
      },
      {
        name: "ppt/_rels/presentation.xml.rels",
        content: `<Relationships>
          <Relationship Id="rId1" Target="slides/slide1.xml"/>
          <Relationship Id="rId2" Target="slides/slide2.xml"/>
        </Relationships>`,
      },
      {
        name: "ppt/slides/slide1.xml",
        content: `<p:sld><a:p><a:r><a:t>Product Launch</a:t></a:r></a:p></p:sld>`,
      },
      {
        name: "ppt/slides/_rels/slide1.xml.rels",
        content: `<Relationships><Relationship Id="rId9" Target="../notesSlides/notesSlide1.xml"/></Relationships>`,
      },
      {
        name: "ppt/notesSlides/notesSlide1.xml",
        content: `<p:notes><a:p><a:r><a:t>Remind audience about Q3 timeline.</a:t></a:r></a:p></p:notes>`,
      },
      {
        name: "ppt/slides/slide2.xml",
        content: `<p:sld><a:p><a:r><a:t>Pricing Tiers</a:t></a:r></a:p></p:sld>`,
      },
    ]);
    const pptxPath = join(dir, "deck.pptx");
    await writeFile(pptxPath, pptxZip);

    const normalized = normalizeLocalFile(pptxPath);
    const prepared = await prepareLocalFileForProvider(normalized, "deepseek", {
      sessionId: "test-pptx",
      parsedDir: join(dir, ".parsed"),
    });

    assert.equal(prepared.mode, "parsed_text");
    assert.equal(prepared.document.kind, "pptx");
    assert.ok(prepared.document.text.includes("## Slide 1"));
    assert.ok(prepared.document.text.includes("Product Launch"));
    assert.ok(prepared.document.text.includes("Remind audience about Q3 timeline."));
    assert.ok(prepared.document.text.includes("## Slide 2"));
    assert.ok(prepared.document.text.includes("Pricing Tiers"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("extracts and deduplicates embedded images from image-heavy PPTX decks and caches them on disk", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orcha-file-parser-pptx-img-"));
  try {
    // > 4 KB fake PNG payloads (distinct chart + repeated logo across both slides)
    const chartPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(5000, 0x11),
    ]);
    const logoPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(5000, 0x22),
    ]);

    const pptxZip = buildZip([
      {
        name: "ppt/presentation.xml",
        content: `<p:presentation><p:sldIdLst>
          <p:sldId id="256" r:id="rId1"/>
          <p:sldId id="257" r:id="rId2"/>
        </p:sldIdLst></p:presentation>`,
      },
      {
        name: "ppt/_rels/presentation.xml.rels",
        content: `<Relationships>
          <Relationship Id="rId1" Target="slides/slide1.xml"/>
          <Relationship Id="rId2" Target="slides/slide2.xml"/>
        </Relationships>`,
      },
      {
        name: "ppt/slides/slide1.xml",
        content: `<p:sld>
          <p:pic><p:nvPicPr><p:cNvPr id="1" name="Logo" descr="Company logo"/></p:nvPicPr><p:blipFill><a:blip r:embed="rImgLogo"/></p:blipFill></p:pic>
          <p:pic><p:nvPicPr><p:cNvPr id="2" name="Chart" descr="Q4 revenue growth chart"/></p:nvPicPr><p:blipFill><a:blip r:embed="rImgChart"/></p:blipFill></p:pic>
        </p:sld>`,
      },
      {
        name: "ppt/slides/_rels/slide1.xml.rels",
        content: `<Relationships>
          <Relationship Id="rImgLogo" Target="../media/logo.png"/>
          <Relationship Id="rImgChart" Target="../media/chart.png"/>
        </Relationships>`,
      },
      {
        name: "ppt/slides/slide2.xml",
        content: `<p:sld>
          <a:p><a:r><a:t>Summary</a:t></a:r></a:p>
          <p:pic><p:nvPicPr><p:cNvPr id="1" name="Logo" descr="Company logo"/></p:nvPicPr><p:blipFill><a:blip r:embed="rImgLogo"/></p:blipFill></p:pic>
        </p:sld>`,
      },
      {
        name: "ppt/slides/_rels/slide2.xml.rels",
        content: `<Relationships>
          <Relationship Id="rImgLogo" Target="../media/logo.png"/>
        </Relationships>`,
      },
      { name: "ppt/media/logo.png", content: logoPng, deflate: false },
      { name: "ppt/media/chart.png", content: chartPng, deflate: false },
    ]);

    const pptxPath = join(dir, "visual-deck.pptx");
    await writeFile(pptxPath, pptxZip);

    const normalized = normalizeLocalFile(pptxPath);
    const prepared = await prepareLocalFileForProvider(normalized, "anthropic", {
      sessionId: "test-visual-pptx",
      parsedDir: join(dir, ".parsed"),
    });

    assert.equal(prepared.mode, "parsed_text");
    assert.equal(prepared.document.images.length, 2); // Logo deduplicated across Slide 1 & Slide 2!
    assert.equal(prepared.document.images[0].mimeType, "image/png");
    assert.ok(prepared.document.images[1].label.includes("Q4 revenue growth chart"));
    assert.ok(existsSync(prepared.document.images[0].filePath));
    assert.ok(existsSync(prepared.document.images[1].filePath));
    assert.ok(prepared.document.text.includes("[Image 2: Slide 1 (chart.png): Q4 revenue growth chart]"));
    assert.ok(prepared.document.text.includes("[Repeated image: Company logo]"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects executables, archives, legacy binary Office, and unsupported binaries upfront", async () => {
  for (const [fileName, mime] of [
    ["installer.exe", "application/x-msdownload"],
    ["archive.zip", "application/zip"],
    ["legacy.doc", "application/msword"],
    ["legacy.xls", "application/vnd.ms-excel"],
    ["blob.bin", "application/octet-stream"],
  ]) {
    assert.throws(
      () => classifyLocalFile(`/tmp/${fileName}`, mime),
      (err) => err instanceof OrchaError && err.code === "unsupported_content_type",
      `Expected ${fileName} to be rejected upfront`,
    );
  }

  assert.throws(
    () => normalizeLocalFile("/tmp/malware.exe", "application/octet-stream"),
    (err) => err instanceof OrchaError && err.code === "unsupported_content_type",
  );
});

test("allows plain text on DeepSeek but rejects PDF/image on DeepSeek upfront", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orcha-file-parser-txt-"));
  try {
    const csvPath = join(dir, "data.csv");
    await writeFile(csvPath, "\uFEFFname,score\nAlice,98\n", "utf8");

    const csvFile = normalizeLocalFile(csvPath);
    const preparedCsv = await prepareLocalFileForProvider(csvFile, "deepseek", {
      sessionId: "test-csv",
      parsedDir: join(dir, ".parsed"),
    });
    assert.equal(preparedCsv.mode, "parsed_text");
    assert.equal(preparedCsv.document.text, "name,score\nAlice,98");

    const pdfPath = join(dir, "doc.pdf");
    await writeFile(pdfPath, "%PDF-1.4\n", "utf8");
    const pdfFile = normalizeLocalFile(pdfPath);
    await assert.rejects(
      () => prepareLocalFileForProvider(pdfFile, "deepseek"),
      (err) => err instanceof OrchaError && err.code === "unsupported_content_type",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parses documents client-side in memory via parseDocumentBytes with zero FS access", async () => {
  const docxZip = buildZip([
    {
      name: "word/document.xml",
      content: `<w:document><w:body>
        <w:p><w:r><w:t>Client-side parsed DOCX content.</w:t></w:r></w:p>
      </w:body></w:document>`,
    },
  ]);

  const parsed = await parseDocumentBytes(new Uint8Array(docxZip), {
    fileName: "client-report.docx",
  });
  assert.equal(parsed.kind, "docx");
  assert.equal(parsed.fileName, "client-report.docx");
  assert.ok(parsed.text.includes("Client-side parsed DOCX content."));
  assert.ok(parsed.parsedFilePath.startsWith("orcha-parsed://"));
});

test("stores inline client files in SessionDataStore (SQLite/IndexedDB/RN path) and cleans up with session", async () => {
  const dataStore = new MemorySessionDataStore();
  const sessionId = "ses_client_test_1";
  const docxZip = buildZip([
    {
      name: "word/document.xml",
      content: `<w:document><w:body>
        <w:p><w:r><w:t>Stored cleanly inside session data.</w:t></w:r></w:p>
      </w:body></w:document>`,
    },
  ]);

  const inlineRef = normalizeInlineFile(new Uint8Array(docxZip), "upload.docx");
  assert.ok(inlineRef.filePath.startsWith("orcha-blob://"));

  const prepared = await prepareLocalFileForProvider(inlineRef, "openai", {
    sessionId,
    dataStore,
  });
  assert.equal(prepared.mode, "parsed_text");
  assert.ok(prepared.document.text.includes("Stored cleanly inside session data."));
  assert.ok(prepared.document.parsedFilePath.startsWith(`session://${sessionId}/parsed_file:`));

  const entriesBefore = await dataStore.list(sessionId);
  assert.ok(entriesBefore.some((e) => e.key.startsWith("parsed_file:")));

  await cleanupSessionParsedFiles(sessionId, { dataStore });
  const entriesAfter = await dataStore.list(sessionId);
  assert.equal(entriesAfter.length, 0);
});

test("stores Node JSONL parsed files under .orcha/parsed/<sessionId>/ without polluting source folder and cleans up", async () => {
  const sourceDir = await mkdtemp(join(tmpdir(), "orcha-source-docs-"));
  const parsedDir = await mkdtemp(join(tmpdir(), "orcha-parsed-root-"));
  const sessionId = "ses_node_disk_1";
  try {
    const csvPath = join(sourceDir, "ledger.csv");
    await writeFile(csvPath, "account,amount\nCash,1000\n", "utf8");

    const normalized = normalizeLocalFile(csvPath);
    const prepared = await prepareLocalFileForProvider(normalized, "anthropic", {
      sessionId,
      parsedDir,
    });
    assert.equal(prepared.mode, "parsed_text");
    assert.ok(prepared.document.parsedFilePath.startsWith(join(parsedDir, sessionId)));
    assert.ok(existsSync(prepared.document.parsedFilePath));
    // Verify source folder was NOT polluted with .orcha-parsed
    assert.equal(existsSync(join(sourceDir, ".orcha-parsed")), false);

    await cleanupSessionParsedFiles(sessionId, { parsedDir });
    assert.equal(existsSync(join(parsedDir, sessionId)), false);
  } finally {
    await rm(sourceDir, { recursive: true, force: true });
    await rm(parsedDir, { recursive: true, force: true });
  }
});

test("DecompressionStream (browser) and pure-JS RFC 1951 inflate (React Native Hermes) match node:zlib and enforce ZIP bomb caps", async () => {
  // Large repetitive + varied XML payload that exercises dynamic Huffman blocks in deflate.
  const largeXml = `<w:document><w:body>${Array.from(
    { length: 200 },
    (_, i) =>
      `<w:p><w:r><w:t>Row ${i}: Revenue $${(i * 137.5).toFixed(2)} — Q${(i % 4) + 1} 2026 &amp; audit ok.</w:t></w:r></w:p>`,
  ).join("")}</w:body></w:document>`;
  const rawBytes = Buffer.from(largeXml, "utf8");
  const deflated = deflateRawSync(rawBytes);

  // 1. Web Standard DecompressionStream("deflate-raw") path (modern Browsers, Edge, Node 20+)
  let supportsDeflateRawStream = false;
  if (typeof DecompressionStream !== "undefined") {
    try {
      new DecompressionStream("deflate-raw");
      supportsDeflateRawStream = true;
    } catch {
      supportsDeflateRawStream = false;
    }
  }
  if (supportsDeflateRawStream) {
    const webDecoded = await inflateRawWithDecompressionStream(
      new Uint8Array(deflated),
      rawBytes.byteLength + 1024,
    );
    assert.deepEqual(Buffer.from(webDecoded), rawBytes);

    await assert.rejects(
      () => inflateRawWithDecompressionStream(new Uint8Array(deflated), 256),
      /maxOutputLength/,
    );
  }

  // 2. Pure-JS RFC 1951 inflate fallback (older React Native Hermes)
  const jsDecoded = inflateRawPureJs(
    new Uint8Array(deflated),
    rawBytes.byteLength + 1024,
  );
  assert.deepEqual(Buffer.from(jsDecoded), rawBytes);

  assert.throws(
    () => inflateRawPureJs(new Uint8Array(deflated), 256),
    /maxOutputLength/,
  );

  // Also test tiny payload (fixed Huffman block)
  const smallBytes = Buffer.from("Hello Orcha client parser!", "utf8");
  const smallDeflated = deflateRawSync(smallBytes);
  assert.deepEqual(
    Buffer.from(inflateRawPureJs(new Uint8Array(smallDeflated), 1024)),
    smallBytes,
  );
});

test("browser and react-native entry points export parseDocumentBytes and work with ReactNativeSessionDataStore", async () => {
  const browserEntry = await import("../dist/browser.js");
  const rnEntry = await import("../dist/react-native.js");
  assert.equal(typeof browserEntry.parseDocumentBytes, "function");
  assert.equal(typeof rnEntry.parseDocumentBytes, "function");

  const rnStore = new ReactNativeSessionDataStore("rnDocAgent");
  const sessionId = "ses_rn_parsed_1";
  const docxZip = buildZip([
    {
      name: "word/document.xml",
      content: `<w:document><w:body><w:p><w:r><w:t>React Native AsyncStorage test.</w:t></w:r></w:p></w:body></w:document>`,
    },
  ]);

  const inlineRef = normalizeInlineFile(new Uint8Array(docxZip), "mobile.docx");
  const prepared = await prepareLocalFileForProvider(inlineRef, "anthropic", {
    sessionId,
    dataStore: rnStore,
  });
  assert.equal(prepared.mode, "parsed_text");
  assert.ok(prepared.document.text.includes("React Native AsyncStorage test."));
  assert.ok(
    (await rnStore.list(sessionId)).some((e) => e.key.startsWith("parsed_file:")),
  );

  await cleanupSessionParsedFiles(sessionId, { dataStore: rnStore });
  assert.equal((await rnStore.list(sessionId)).length, 0);
});

test(
  "stores parsed files inside SQLite SessionDataStore without creating .orcha/parsed folder",
  { skip: sqliteAvailable ? false : "better-sqlite3 is not installed" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "orcha-sqlite-parsed-"));
    const sessionId = "ses_sqlite_parsed_1";
    try {
      const sqliteStore = new NodeSqliteSessionDataStore(
        ".orcha/sessions",
        root,
        "sqliteDocAgent",
      );
      const docxZip = buildZip([
        {
          name: "word/document.xml",
          content: `<w:document><w:body><w:p><w:r><w:t>SQLite single-DB parsed document.</w:t></w:r></w:p></w:body></w:document>`,
        },
      ]);
      const inlineRef = normalizeInlineFile(new Uint8Array(docxZip), "sqlite.docx");
      const prepared = await prepareLocalFileForProvider(inlineRef, "openai", {
        sessionId,
        dataStore: sqliteStore,
      });
      assert.equal(prepared.mode, "parsed_text");
      assert.ok(prepared.document.text.includes("SQLite single-DB parsed document."));
      assert.equal(existsSync(join(root, ".orcha", "parsed")), false);
      assert.ok(
        (await sqliteStore.list(sessionId)).some((e) =>
          e.key.startsWith("parsed_file:"),
        ),
      );

      await cleanupSessionParsedFiles(sessionId, { dataStore: sqliteStore });
      assert.equal((await sqliteStore.list(sessionId)).length, 0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("nodeRuntimePlatform.resolveParsedFilesDirectory never escapes .orcha into repo root", async () => {
  const { nodeRuntimePlatform } = await import("../dist/runtime/platform-node.js");
  const root = "/tmp/example-project";

  // Default (.orcha/sessions) -> .orcha/parsed
  assert.equal(
    nodeRuntimePlatform.resolveParsedFilesDirectory({
      configuration: { providers: {} },
      projectRoot: root,
    }),
    join(root, ".orcha", "parsed"),
  );

  // Explicit .orcha -> .orcha/parsed (NOT /tmp/example-project/parsed)
  assert.equal(
    nodeRuntimePlatform.resolveParsedFilesDirectory({
      configuration: { providers: {}, storage: { directory: ".orcha" } },
      projectRoot: root,
    }),
    join(root, ".orcha", "parsed"),
  );

  // Custom directory -> <dir>/parsed
  assert.equal(
    nodeRuntimePlatform.resolveParsedFilesDirectory({
      configuration: { providers: {}, storage: { directory: ".custom-store" } },
      projectRoot: root,
    }),
    join(root, ".custom-store", "parsed"),
  );

  // SQLite -> undefined (stored in SQLite DB)
  assert.equal(
    nodeRuntimePlatform.resolveParsedFilesDirectory({
      configuration: { providers: {}, storage: { strategy: "sqlite" } },
      projectRoot: root,
    }),
    undefined,
  );
});
