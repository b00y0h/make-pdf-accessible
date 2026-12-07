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

0. **Bring text out of form XObjects** (`mpa_pipeline/xobjects.py`). Some writers, Chrome's
   print-to-PDF among them, draw a whole page inside one form XObject, and only marked
   content in the page's own stream can be tagged. Each form that shows text, however deeply
   nested, is replaced by its own operators under its matrix and clipped to its bounding box,
   so the page looks the same. Forms without text (logos, artwork) stay forms. The split step
   uses the same check, so these pages are not flagged as scans and sent to OCR.
1. **Read the content stream** (`content.py`, pikepdf). A small interpreter follows the
   graphics and text state (CTM, text matrix, fonts and widths, Type 3, rotation) and gives
   every text run, image, path and form XObject a box. Old tags are removed; optional
   content is kept. A `TJ` array with a gap wider than 1.5 em is split, so table cells set as
   one line can be tagged separately.
2. **Text** (`tagger.fill_text`, pypdfium2). pdfium's text extraction is the most reliable
   free way to turn glyphs into Unicode; each character goes to the run whose box holds it.
3. **Layout** (`layout.py`, `layout_docling.py` or `layout_hybrid.py`). The default is heuristic: lines and
   blocks from geometry, column gutters, recursive XY-cut for reading order (columns before
   rows), headings by size and weight with sentence-fragment filters, bullets to lists,
   captions, running heads and page numbers to artifacts, text-aligned tables with header
   rows, row headers and column spans. `MPA_INHOUSE_LAYOUT=docling` uses
   [Docling](https://github.com/docling-project/docling) (MIT, IBM Research) layout and table
   models instead; it needs the `layout` extra, torch and a model download from Hugging Face.
   `MPA_INHOUSE_LAYOUT=hybrid` runs both and keeps Docling's regions, taking from the
   heuristic the three things it did better in the first Docling run: a table whose cells
   hold more of the table's text (Docling lost every cell of the NICS table), reading order by
   XY cut (Docling misread two-column pages), and running heads and page numbers.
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
   MarkInfo, Lang, DisplayDocTitle and the PDF/UA identifier in XMP. Table grids are
   completed so every row spans the same columns (empty cells get an empty TD). Form fields
   without a `TU` get one from the label printed beside them (or a push button's caption,
   else the field name). At merge the document's `/AcroForm` is rebuilt so the form still
   works (split keeps it too), and font entries that fail PDF/UA but mean nothing are
   repaired (`fonts.py`: incomplete `CharSet`/`CIDSet` removed, the default `CIDToGIDMap
/Identity` written out). Missing fonts (PDF/UA-1 7.21.4.1) named Arial, Helvetica, Times,
   Times New Roman, Courier or Courier New, in any weight and slant, are replaced by an
   embedded subset of the Liberation font with the same glyph widths (bundled in
   `font_data/`, SIL OFL 1.1), so the page draws and flows as before; the widths and
   encoding are rewritten to match the embedded program. Any other missing text font
   (Tahoma, a display face, a font only the author had) gets a *width-fitted stand-in*:
   Liberation Sans, Serif or Mono, picked from the descriptor flags and the name, with each
   glyph squeezed or stretched to the width the PDF already gives its code. Lines and
   positions stay put and 7.21.5 holds; the letter shapes change, as they do when Acrobat
   draws a missing font with its multiple-master fonts. A fitted font is a modified version,
   so it is renamed `MPAFitted{Sans,Serif,Mono}` (the OFL reserves the names Liberation,
   Arimo, Tinos and Cousine) and keeps its copyright and licence records. These are listed apart
   (`X-Fonts-Fitted`) and shown in the job view for review. Symbol and dingbat fonts, CID
   fonts and fonts without `/Widths` are left as they were and listed
   (`X-Fonts-Unembedded`): a stand-in would change their meaning.

**pikepdf over Apache PDFBox.** Both can write a structure tree. pikepdf (MPL-2.0, on qpdf)
runs in the same Python process as the rest of the pipeline and the existing Container, with
no JVM to ship or start, and the fake engine already uses it. PDFBox would earn its place only
if we needed its font handling beyond what fontTools gives us (adding ToUnicode maps).

**Licences.** pikepdf MPL-2.0, pypdfium2 Apache-2.0/BSD, Docling MIT, Anthropic SDK MIT, fontTools MIT,
Liberation fonts SIL OFL 1.1 (embedded subsets are allowed in documents). No
PyMuPDF (AGPL) and no Ghostscript (AGPL) anywhere in the engine.

## How far it gets

From `services/pipeline/eval/results/latest.md` (31 real-world PDFs, veraPDF 1.30 PDF/UA-1,
figure alt text from the pipeline's stub describe step as in `make local`). Documents are in
three sets: **held out** (expectations written before any engine ran on them, and no results
looked at when the scored change was made: the row to trust), **seen** (expectations written
blind, but results looked at while designing the hybrid layout) and **tuned** (used while
writing the heuristics).

| Engine, layout            | Held out (5)    | Seen (15)     | Tuned (11)    | All (31)          |
| ------------------------- | --------------- | ------------- | ------------- | ----------------- |
| fake                      | 0 of 5, 12%     | 0 of 15, 4%   | 0 of 11, 10%  | 0 of 31, 7%       |
| inhouse 0.2, heuristic    | 4 of 5, 74%     | 13 of 15, 53% | 11 of 11, 86% | 28 of 31, 66%     |
| inhouse 0.2, docling (CI) | 3 of 5, **97%** | 13 of 15, 74% | 11 of 11, 63% | 27 of 31, 75%     |
| inhouse 0.2, hybrid (CI)  | 3 of 5, 94%     | 13 of 15, 72% | 11 of 11, 86% | 27 of 31, **80%** |

(veraPDF-compliant documents, then the share of structure checks met.)

What that means, honestly:

- **Hybrid is the best overall (80%), Docling alone the best on the five unseen documents
  (97% against hybrid's 94% and the heuristic's 74%).** Five documents is a small sample;
  the CI Docling run reproduced Bob's Mac run exactly on the other 26. One cause found on
  the way: Docling returns the NICS table as a single cell, so the hybrid keeps the
  heuristic's grid when Docling's table is not a grid or splits the text into fewer cells.
- **Docling finds more structure, the heuristic keeps it tidier.** On the seen set Docling met
  74% of checks against the heuristic's 53%: headings, lists, figures, tables without ruling
  lines, the slide bullets. On the tuned set it fell from 86% to 63%, mostly the NICS table
  (Docling's cell boxes caught none of the text), plus false tables in the Federal Register and
  reading order on two-column pages. The hybrid layout is built to keep both strengths.
- **veraPDF failures are now mostly the source file's.** Field descriptions (7.18.1), table
  column counts (7.2) and the repairable font entries (7.21.3.2, 7.21.4.2) are fixed in the
  engine, and the describe step writes figure alt text (7.3). Missing standard fonts are
  embedded (7.21.4.1), and other missing text fonts get width-fitted stand-ins. Left: missing
  symbol and CID fonts, fonts without a Unicode map (7.21.7), and maths (7.7).
- **Stub alt text is a placeholder.** A veraPDF pass on figures means alt text is present, not
  that it is good; real alt text needs `ALT_TEXT_MODE=bedrock` and review.
- **Scanned documents score almost nothing** in the eval because it runs the engine without
  the OCR step. In the pipeline the OCR step runs first.
- **veraPDF passes wrong structure.** A reading-order mistake or a missed table is invisible
  to it, which is why the eval has hand-written structure checks.
- **Not handled yet**: vector graphics as figures on the heuristic path, maths (no MathML),
  PDF/UA-2, missing symbol and CID fonts, Unicode maps,
  a radio group's own label (each group is named after its first button's label).
- **Speed**: about 20 to 200 ms a page on the heuristic path; Docling adds roughly 0.5 to 4
  seconds a page on a laptop CPU.

## Docling and hybrid runs

GitHub's runners can download Docling's models (the cloud sandbox cannot), so the
**Docling layout eval** workflow (`.github/workflows/docling-eval.yml`) runs the eval with
`MPA_INHOUSE_LAYOUT=docling` and `hybrid` on pull requests that touch the engine or the eval,
and on demand. It is not a required check (about 1 GB of downloads, cached, and several
minutes). Each layout is checked against its own baseline (`eval/results/baseline-docling.json`,
`baseline-hybrid.json`); the numbers are in the job summary and the check's annotations, and
the full results are uploaded as an artifact.

To run it on a Mac instead (nothing is billed):

```bash
cd services/pipeline
uv venv --python 3.12 .venv-docling && source .venv-docling/bin/activate
uv pip install -e ".[dev,layout]"
docker compose --profile pipeline up -d validator-verapdf   # from the repo root; port 8090
MPA_INHOUSE_LAYOUT=hybrid python eval/run_eval.py --engines inhouse \
    --validator-url http://127.0.0.1:8090 --out /tmp/eval-hybrid
```

## Memory and cost

`hybrid` is the default layout wherever Docling is installed (`MPA_INHOUSE_LAYOUT=auto`):
the pipeline image bakes Docling's models in and runs offline, and `make local` installs the
`layout` extra (about 1 GB of downloads on the first run). `MPA_INHOUSE_LAYOUT=heuristic`
turns it off.

The image is about 1.2 GB and the server peaks at about 1.2 GiB of memory, so the `pipeline`
Container is `standard-1` (1/2 vCPU, 4 GiB, 8 GB disk) in `infra/alchemy/src/config.ts` and
`workers/pipeline/wrangler.jsonc`; `basic` (1 GiB) is too small. The **Docling layout eval**
workflow's `pipeline-image` job builds the image, tags 21 pages in it under standard-1 limits
and reports these numbers in its annotations. Measured on 2026-12-07: first page 13.9 s
(loading the models), then a median of 7.9 s, mean 8.9 s and at most 14.7 s a page.

Docling's table model (TableFormer) is skipped on a page whose heuristic table has more than
600 cells (`DENSE_TABLE_CELLS`): on the 1,400-cell NICS page it ran 6.5 minutes at half a vCPU
and returned one cell, and the heuristic table won anyway. The eval scores did not change.

### What it costs to run

Cloudflare bills Containers by the 10 ms while they run
([pricing](https://developers.cloudflare.com/containers/pricing/)): $0.000020 per vCPU-second
used, $0.0000025 per GiB-second of memory and $0.00000007 per GB-second of disk provisioned.
A busy `standard-1` costs up to about $0.000021 a second, and an idle one that is still awake
about $0.0000106 a second. Estimates, before anything is deployed:

|                                                          | Heuristic on `lite` (before) | Hybrid on `standard-1` (now) |
| -------------------------------------------------------- | ---------------------------- | ---------------------------- |
| Time a page                                              | about 0.2 s                  | about 9 s                    |
| Container cost a page                                    | under $0.000001              | about $0.0002                |
| Each wake (5 minutes idle before sleeping, `sleepAfter`) | about $0.0002                | about $0.003                 |
| Model loading on a cold start                            | none                         | about 6 s, about $0.0001     |
| 100,000 pages a month                                    | under $0.10                  | about $18, plus wakes        |

So the Container goes from almost free to about $0.0002 a page: a few hundred times more, yet
well under 1% of the PRD's target of $0.055 a page for a whole job. The $5 Workers Paid plan
includes 25 GiB-hours of memory a month; at 4 GiB that covers about 6 hours of Container time,
about 2,500 pages, before the rates above apply. A busy queue keeps instances awake, so the
idle tail matters only for sparse traffic; a shorter `sleepAfter` cuts it at the price of more
cold starts. Pages also take longer: a 20-page document is about 3 minutes on one instance,
which `max_instances` (4 in `wrangler.jsonc`, `10 × scale` deployed) spreads out.

## Next steps

1. Grow the held-out set again before the next round of changes; move documents to `seen`
   once their results inform a change.
2. Run the eval with the OCR step for scans, and the Claude advisor on a dev machine.
3. Route by difficulty: our engine for pages it handles, PDFix (Spec 3) for what the checks
   flag, once PDFix is wired in.
