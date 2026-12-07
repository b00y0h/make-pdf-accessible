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

From `services/pipeline/eval/results/latest.md` (26 real-world PDFs, veraPDF 1.30 PDF/UA-1).
**Held out** means the expectations were written before the engine ran on the document and
nothing was tuned on it; **tuned** documents were used while writing the heuristics.

| Engine                          | Set           | veraPDF compliant | Structure checks met |
| ------------------------------- | ------------- | ----------------- | -------------------- |
| fake                            | held out (15) | 0 of 15           | 4 of 96 (4%)         |
| fake                            | tuned (11)    | 0 of 11           | 5 of 49 (10%)        |
| inhouse (heuristic, no advisor) | held out (15) | 6 of 15           | 51 of 96 (53%)       |
| inhouse (heuristic, no advisor) | tuned (11)    | 8 of 11           | 42 of 49 (86%)       |

What that means, honestly:

- **The held-out score is the real one: about half the checks.** On the tuned documents it
  meets 86%, which flatters it. The held-out set covers tables, multi-column articles, forms,
  scans and slides exported to PDF.
- **Works on held-out documents**: form fields tagged as Form elements (both forms meet every
  check; they still fail veraPDF 7.18.1 for missing field descriptions), slide titles as
  headings with footers left out, a two-column report and a court transcript in reading
  order, the Census and NCES tables found with most of their header cells.
- **Misses on held-out documents**: tables without ruling lines (the IRS notice's two small
  tables tagged as paragraphs), a wide data table, figures that are vector drawings or small
  logos, slide bullets drawn with a symbol-font glyph (one list per deck instead of one per
  slide), reading order on a two-column magazine page with a drop cap and side notes and on
  a three-column cheat sheet, and a table title above its table not recognised as a heading.
- **Scanned documents score almost nothing** in the eval because it runs the engine without
  the OCR step; four held-out documents are scans. In the pipeline the OCR step runs first.
- **veraPDF passes wrong structure.** A reading-order mistake or a missed table is invisible
  to it, which is why the eval has hand-written structure checks.
- **Scanned pages** become one Figure with placeholder alt text unless the OCR step ran first;
  with OCR the engine tags the recognised text and marks the image as background.
- **Not handled yet**: form field descriptions (no TU, so forms fail 7.18.1), vector graphics
  as figures, text inside form XObjects (tagged as one block), maths (no MathML), PDF/UA-2,
  fixing the source's own font problems (missing ToUnicode, CIDToGIDMap: veraPDF 7.21).
- **Docling has not been run yet**: the cloud sandbox cannot reach Hugging Face for its
  models (checked again 2026-12-07). The mapping from a Docling document to our regions is
  unit-tested with docling-core. To score it on a Mac (about 1 GB of models download on the
  first run; nothing is billed):

  ```bash
  cd services/pipeline
  uv venv --python 3.12 .venv-docling && source .venv-docling/bin/activate
  uv pip install -e ".[dev,layout]"
  docker compose --profile pipeline up -d validator-verapdf   # from the repo root; port 8090
  MPA_INHOUSE_LAYOUT=docling python eval/run_eval.py --engines inhouse \
      --validator-url http://127.0.0.1:8090 --out /tmp/eval-docling
  ```

  Then compare `/tmp/eval-docling/latest.md` with `eval/results/latest.md`, held-out rows
  first. Leave `MPA_INHOUSE_ADVISOR` unset (off) unless you mean to pay for Claude calls.

- **Speed**: about 20 to 200 ms a page on the heuristic path.

## Next steps

1. Run Docling on the held-out set (steps above) to see whether it beats the heuristic on
   tables without rules and figures, before tuning the heuristics further. Once a held-out
   document is used to fix the engine, mark it tuned and add new held-out documents.
2. Run the Docling layout and the Claude advisor against the eval on a developer machine and
   compare them with the heuristic path page by page in the job view.
3. Route by difficulty: our engine for pages it handles, PDFix (Spec 3) for forms, complex
   tables and anything the checks flag, once PDFix is wired in.
