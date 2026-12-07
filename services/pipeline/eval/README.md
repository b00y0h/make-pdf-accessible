# Tagging engine eval

A small set of real-world PDFs, hand-written expectations for each, and a script that tags
them with each engine and scores the result two ways:

- **Structure checks** (`corpus/corpus.json`, `expect`): the headings a reader should find,
  text that must not be a heading, reading order of a few anchor phrases, how many tables,
  figures, lists and links, header cells, captions, running heads left out of the reading
  order, and whether scanned text was recognised. `tagged_text.py` reads the tagged PDF back
  (structure tree, marked content and the text under it) to check them.
- **veraPDF** (PDF/UA-1): the rules a machine can check. It passes a document whose reading
  order is wrong or whose table is tagged as paragraphs, so a veraPDF pass alone means little.

```bash
pip install -e ".[dev]"
# with the validator service from docker compose --profile pipeline (port 8090):
python eval/run_eval.py --validator-url http://127.0.0.1:8090
# or with a local veraPDF install:
python eval/run_eval.py --verapdf-bin /path/to/verapdf
# one engine, some documents:
python eval/run_eval.py --engines inhouse --docs nics-background-checks-2015-11.pdf
```

Results go to `results/latest.md` and `results/latest.json`. The Docling and hybrid layouts
are scored by the `Docling layout eval` workflow against `results/baseline-docling.json` and
`results/baseline-hybrid.json` (see docs/INHOUSE-ENGINE.md). CI (`pipeline-containers` job)
runs the eval against the real veraPDF service with `--check results/baseline.json`, which
fails when any engine meets fewer structure checks on a document than the baseline, or stops
passing veraPDF. After an improvement, copy `latest.json` over `baseline.json`.

## Honest reading of the scores

- Every document is in one of three sets (`set` in `corpus.json`). **tuned**: used while the
  in-house engine's heuristics were written, so its scores are optimistic. **seen**: the
  expectations were written before any engine ran on it, but its results were looked at while
  designing a later change (the hybrid layout). **held out**: expectations written blind and
  no engine's results looked at when the change being scored was made; the row to trust.
  Add held-out documents before each round of changes and move them to `seen` once their
  results inform one.
- Figure alt text comes from the pipeline's stub describe step (`--alt stub`, the default),
  as in `make local`: a placeholder a reviewer must replace. A veraPDF pass on figures means
  the alt text is there, not that it is good. `--alt off` leaves figures without it.
- The scanned pages pass veraPDF only because the whole page becomes one Figure with
  placeholder alt text. Their text comes from the OCR step (`tasks/ocr.py`), which needs
  `tesseract` and is not part of the engine eval.
- Remaining veraPDF failures on the in-house engine are mostly the source file's own font
  problems (no ToUnicode map, CIDToGIDMap) and things other steps own (figure alt text comes
  from the describe step; form field descriptions are not built).

## Corpus and licences

Every file may be committed and redistributed under the licence given. `corpus.json` holds
each file's source URL, SHA-256 and licence.

| File                                     | Licence                                           | Source and attribution                                                                                                                                                     |
| ---------------------------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| federal-register-2020-17221.pdf          | Public domain (US Government work, 17 U.S.C. 105) | 85 FR 47698, Federal Register, 6 August 2020 (Government Publishing Office), via pdfplumber's test files                                                                   |
| nics-background-checks-2015-11.pdf       | Public domain (US Government work)                | FBI NICS Firearm Checks, November 2015, via pdfplumber's test files                                                                                                        |
| senate-expenditures.pdf                  | Public domain (US Government work)                | Report of the Secretary of the Senate, page B-1191, via pdfplumber's test files                                                                                            |
| multicolumn.pdf                          | CC BY-SA 4.0                                      | py-pdf/sample-files 026                                                                                                                                                    |
| google-doc-document.pdf                  | CC BY-SA 4.0                                      | py-pdf/sample-files 011                                                                                                                                                    |
| pdflatex-outline.pdf                     | CC BY-SA 4.0                                      | py-pdf/sample-files 006                                                                                                                                                    |
| libreoffice-link.pdf                     | CC BY-SA 4.0                                      | py-pdf/sample-files 016                                                                                                                                                    |
| libre-office-writer.pdf                  | CC BY-SA 4.0                                      | py-pdf/sample-files 002                                                                                                                                                    |
| habibi.pdf                               | CC BY-SA 4.0                                      | py-pdf/sample-files 015                                                                                                                                                    |
| geotopo-excerpt.pdf                      | CC BY-SA 4.0                                      | py-pdf/sample-files 009, "Geometrie und Topologie" lecture notes by Martin Thoma; **modified**: pages 9 to 14 of 117 extracted                                             |
| c03-29.pdf                               | Public domain                                     | Adventures of Huckleberry Finn, page 29 (Project Gutenberg scan), via OCRmyPDF's test resources                                                                            |
| multipage.pdf                            | Public domain                                     | Book scans from OCRmyPDF's test resources; **modified**: pages 1 to 3 of 6 kept                                                                                            |
| linn.pdf                                 | GFDL 1.2 or later, or CC BY-SA 3.0                | LinnSequencer brochure (Wikimedia Commons), via OCRmyPDF's test resources                                                                                                  |
| irs-notice-1036.pdf                      | Public domain (US Government work)                | IRS Notice 1036 (Rev. December 2010), via tabula-java's test resources (`us-007.pdf`)                                                                                      |
| census-statab-2012-table-324.pdf         | Public domain (US Government work)                | US Census Bureau, Statistical Abstract of the United States: 2012, page 206, via tabula-java's test resources (`12s0324.pdf`)                                              |
| epa-pesticides-sales.pdf                 | Public domain (US Government work)                | US EPA, Pesticides Industry Sales and Usage 1994/95, pages 16 and 17, via tabula-java's test resources (`us-024.pdf`)                                                      |
| bls-monthly-labor-review.pdf             | Public domain (US Government work)                | BLS Monthly Labor Review, January 2012, page 65, via tabula-java's test resources (`labor.pdf`)                                                                            |
| nces-pirls-2011-excerpt.pdf              | Public domain (US Government work)                | NCES, Highlights From PIRLS 2011, pages A-5 and A-6, via tabula-java's test resources (`us-020.pdf`); **modified**: 2 of 6 pages                                           |
| scotus-transcript-p1.pdf                 | Public domain (US Government work)                | Supreme Court of the United States, Knowles v. Mirzayance oral argument transcript, page 1, via pdfplumber's test files                                                    |
| tidyverse-data-import-cheatsheet.pdf     | CC BY-SA 4.0                                      | "Data import with the tidyverse" cheat sheet, Posit Software, PBC (rstudio/cheatsheets); **modified**: page 1 of 2 kept                                                    |
| pdflatex-forms.pdf                       | CC BY-SA 4.0                                      | py-pdf/sample-files 010                                                                                                                                                    |
| libreoffice-form.pdf                     | CC BY-SA 4.0                                      | py-pdf/sample-files 012                                                                                                                                                    |
| wikipedia-ocr-printout-scan.pdf          | CC BY-SA 3.0                                      | Scan of a printout of the English Wikipedia article "Optical character recognition" (Wikipedia contributors), via OCRmyPDF's test resources (`epson.pdf`)                  |
| wikipedia-de-linux-scan.pdf              | CC BY-SA 3.0                                      | Scan of a printout of the German Wikipedia article "Linux" (its contributors), via OCRmyPDF's test resources (`masks.pdf`)                                                 |
| ecdl-paris-2001-slides.pdf               | CC0 1.0                                           | Chris Rusbridge, "JISC Digital Library initiatives" (ECDL 1999), openpreserve/format-corpus; **modified**: converted from PowerPoint with LibreOffice, slides 1 to 4 of 16 |
| elib-oxford-1998-slides.pdf              | CC0 1.0                                           | Chris Rusbridge, "The DNER and eLib" (UNC seminar 1998), openpreserve/format-corpus; **modified**: converted from PowerPoint with LibreOffice, slides 1 to 3 of 38         |
| fully-featured-layout.pdf                | CC0 1.0                                           | openpreserve/format-corpus "fully featured" test document; **modified**: converted from DOCX with LibreOffice                                                              |
| usenet-news-slides.pdf                   | CC0 1.0                                           | Chris Rusbridge, "Introduction to NEWS", openpreserve/format-corpus; **modified**: converted from MS Word with LibreOffice, pages 1 to 4 of 17                             |
| wikipedia-vote-graph.pdf                 | GFDL 1.2 or later, or CC BY-SA 3.0                | Chart by SmokeyJoe (Wikimedia Commons, 2012), via OCRmyPDF's test resources (`graph.pdf`)                                                                                  |
| text-field-appearances.pdf               | CC BY-SA 4.0                                      | py-pdf/sample-files 035                                                                                                                                                    |
| dplyr-data-transformation-cheatsheet.pdf | CC BY-SA 4.0                                      | "Data transformation with dplyr" cheat sheet, Posit Software, PBC (rstudio/cheatsheets); **modified**: page 1 of 2 kept                                                    |

py-pdf/sample-files: <https://github.com/py-pdf/sample-files>. pdfplumber test files:
<https://github.com/jsvine/pdfplumber>. OCRmyPDF test resources:
<https://github.com/ocrmypdf/OCRmyPDF>. tabula-java test resources:
<https://github.com/tabulapdf/tabula-java>. rstudio/cheatsheets:
<https://github.com/rstudio/cheatsheets>. openpreserve/format-corpus:
<https://github.com/openpreserve/format-corpus>. CC BY-SA 4.0:
<https://creativecommons.org/licenses/by-sa/4.0/>; CC BY-SA 3.0:
<https://creativecommons.org/licenses/by-sa/3.0/>. The share-alike terms apply to those files
(and to the excerpts above) only, not to the code in this repository. The slide decks'
footer date is the day they were converted, not the talk's date.
