# In-house tagging engine (prototype)

`mpa_pipeline.engines.inhouse` is a tagging engine we own, behind the same `EngineAdapter`
contract as the fake engine and the planned PDFix engine (Pipeline Spec 3). It is a prototype
to learn how far an in-house engine gets, not a replacement for PDFix yet. The plan stays
hybrid: our engine where it does well, PDFix as the fallback for what it cannot handle.

Run it locally with `make local` (it tags every page beside the fake engine and the job view
shows both) or `make local ENGINE=inhouse COMPARE=` to make it the job's engine. Score it with
`services/pipeline/eval/run_eval.py` ([eval/README.md](../services/pipeline/eval/README.md)).

## How it works, and why each part uses what it uses

One page at a time (the pipeline splits documents and tags pages in parallel):

1. **Read the content stream** (`content.py`, pikepdf). A small interpreter follows the
   graphics and text state (CTM, text matrix, fonts and widths, Type 3, rotation) and gives
   every text run, image, path and form XObject a box. Old tags are removed; optional
   content is kept. A `TJ` array with a gap wider than 1.5 em is split, so table cells set as
   one line can be tagged separately.
2. **Text** (`tagger.fill_text`, pypdfium2). pdfium's text extraction is the most reliable
   free way to turn glyphs into Unicode; each character goes to the run whose box holds it.
3. **Layout** (`layout.py`, or `layout_docling.py`). The default is heuristic: lines and
   blocks from geometry, column gutters, recursive XY-cut for reading order (columns before
   rows), headings by size and weight with sentence-fragment filters, bullets to lists,
   captions, running heads and page numbers to artifacts, text-aligned tables with header
   rows, row headers and column spans. `MPA_INHOUSE_LAYOUT=docling` uses
   [Docling](https://github.com/docling-project/docling) (MIT, IBM Research) layout and table
   models instead; it needs the `layout` extra, torch and a model download from Hugging Face.
4. **Advisor** (`advisor.py`, optional). `MPA_INHOUSE_ADVISOR` = `off` (default), `canned`
   (answers from files, for tests), `anthropic` or `bedrock`: Claude gets the page image and
   the regions and returns a reading order and role fixes as structured JSON. A failed call
   keeps the layout as found. It is the one place the engine uses the network, so it is off
   unless asked for, and it costs money per page.
5. **Write the tags** (`tagger.build`, `structure.py`, pikepdf). Every piece of content is
   wrapped in marked content (an MCID for real content, `/Artifact` for the rest), and a
   PDF/UA structure tree is written: Document, H1 to H6 (levels re-ranked across the whole
   document at merge so none are skipped), P, L/LI/LBody, Table/TR/TH/TD with Scope, RowSpan
   and ColSpan, Figure, Caption, Link with OBJR and `/Contents`, Form, ParentTree, `/Tabs /S`,
   MarkInfo, Lang, DisplayDocTitle and the PDF/UA identifier in XMP.

**pikepdf over Apache PDFBox.** Both can write a structure tree. pikepdf (MPL-2.0, on qpdf)
runs in the same Python process as the rest of the pipeline and the existing Container, with
no JVM to ship or start, and the fake engine already uses it. PDFBox would earn its place only
if we needed its font handling (adding ToUnicode maps, embedding fonts), which the engine does
not do yet.

**Licences.** pikepdf MPL-2.0, pypdfium2 Apache-2.0/BSD, Docling MIT, Anthropic SDK MIT. No
PyMuPDF (AGPL) and no Ghostscript (AGPL) anywhere in the engine.

## How far it gets

From `services/pipeline/eval/results/latest.md` (13 real-world PDFs, veraPDF 1.30 PDF/UA-1):

| Engine                          | veraPDF compliant | Structure checks met |
| ------------------------------- | ----------------- | -------------------- |
| fake                            | 0 of 13           | 5 of 62              |
| inhouse (heuristic, no advisor) | 9 of 13           | 46 of 62             |

What that means, honestly:

- **Simple born-digital documents work**: letters, reports, two- and three-column articles,
  a large data table with grouped headers, links and tables of contents. The Federal Register
  sample (15 pages, three columns, footnotes) meets all 10 of its checks.
- **The scores are optimistic.** Eleven of the 13 documents were used while writing the
  heuristics. On the two held-out documents it met 4 of 13 checks: it missed a wide data
  table entirely (tagged as paragraphs, yet veraPDF passed it) and did not recognise vector
  drawings as figures.
- **veraPDF passes wrong structure.** A reading-order mistake or a missed table is invisible
  to it, which is why the eval has hand-written structure checks.
- **Scanned pages** become one Figure with placeholder alt text unless the OCR step ran first;
  with OCR the engine tags the recognised text and marks the image as background.
- **Not handled yet**: form fields (no TU descriptions, so forms fail 7.18), vector graphics
  as figures, text inside form XObjects (tagged as one block), maths (no MathML), PDF/UA-2,
  fixing the source's own font problems (missing ToUnicode, CIDToGIDMap: veraPDF 7.21).
- **Docling has not been run here**: the cloud sandbox cannot reach Hugging Face for its
  models. The mapping from a Docling document to our regions is unit-tested with docling-core;
  the first real Docling run should happen on a developer machine and be scored with the eval.
- **Speed**: about 20 to 200 ms a page on the heuristic path.

## Next steps

1. Grow the held-out set (forms, slides, scientific papers, government reports, tables
   without rules) before tuning further; the held-out score is the one to trust.
2. Run the Docling layout and the Claude advisor against the eval on a developer machine and
   compare them with the heuristic path page by page in the job view.
3. Route by difficulty: our engine for pages it handles, PDFix (Spec 3) for forms, complex
   tables and anything the checks flag, once PDFix is wired in.
