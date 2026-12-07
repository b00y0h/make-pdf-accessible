"""The HTML-first export (ADR-0005): semantic HTML from a tagged PDF's structure."""

from __future__ import annotations

import io
import re
from html.parser import HTMLParser
from pathlib import Path

import pikepdf
import pytest

from mpa_pipeline.engines.fake import FakeEngine
from mpa_pipeline.engines.inhouse import InhouseEngine
from mpa_pipeline.engines.inhouse.advisor import NoAdvisor
from mpa_pipeline.engines.inhouse.layout import HeuristicLayout
from mpa_pipeline.exports.html import (
    HTML_BUILDER_VERSION,
    Element,
    export_html,
    render_body,
)
from mpa_pipeline.models import DocMeta, Profile, TagOptions
from mpa_pipeline.tasks.server import PipelineApp, RequestError
from mpa_pipeline.tasks.split import split_pdf

CORPUS = Path(__file__).resolve().parents[1] / "eval" / "corpus"

VOID = {"meta", "br", "img", "hr", "input", "link"}


class _Balance(HTMLParser):
    """Checks that every element is closed in order."""

    def __init__(self) -> None:
        super().__init__()
        self.stack: list[str] = []
        self.errors: list[str] = []

    def handle_starttag(self, tag: str, attrs: object) -> None:
        if tag not in VOID:
            self.stack.append(tag)

    def handle_endtag(self, tag: str) -> None:
        if not self.stack or self.stack[-1] != tag:
            self.errors.append(f"</{tag}> closes {self.stack[-1:]}")
        else:
            self.stack.pop()


def _balanced(page: str) -> bool:
    parser = _Balance()
    parser.feed(page)
    return not parser.errors and not parser.stack


def _tagged(name: str) -> bytes:
    engine = InhouseEngine(layout=HeuristicLayout(), advisor=NoAdvisor())
    pages = split_pdf((CORPUS / name).read_bytes()).pages
    tagged = [
        engine.tag_page(
            page, None, TagOptions(profile=Profile.PDF_UA1_STANDARD, page_number=n)
        )
        for n, page in enumerate(pages, start=1)
    ]
    return engine.merge(
        tagged,
        DocMeta(title="Corpus file", lang="en-GB", profile=Profile.PDF_UA1_STANDARD),
    )


def _e(type_: str, *kids: Element | str, **extra: object) -> Element:
    return Element(type=type_, kids=list(kids), **extra)  # type: ignore[arg-type]


def test_headings_start_at_h1_and_never_skip_a_level() -> None:
    body = render_body(
        [
            _e("H3", "Report"),
            _e("H5", "Background"),
            _e("H2", "Method"),
            _e("H6", "Detail"),
            _e("H", "Plain heading"),
        ]
    )
    levels = [int(n) for n in re.findall(r"<h(\d)>", body)]
    assert levels == [1, 2, 2, 3, 2]


def test_tables_keep_caption_headers_scope_and_spans() -> None:
    table = _e(
        "Table",
        _e("Caption", "Arrests by age"),
        _e(
            "THead",
            _e(
                "TR",
                _e("TH", "Offence"),
                _e("TH", "Count", attributes={"ColSpan": "2"}),
            ),
        ),
        _e(
            "TBody",
            _e("TR", _e("TH", "Theft", attributes={"Scope": "Row"}), _e("TD", "12")),
        ),
    )
    body = render_body([table])
    assert "<caption>Arrests by age</caption>" in body
    assert '<th scope="col" colspan="2">Count</th>' in body
    assert '<th scope="row">Theft</th><td>12</td>' in body
    assert body.index("<thead>") < body.index("<tbody>")
    assert _balanced(body)


def test_lists_drop_drawn_markers_and_number_ordered_lists() -> None:
    bullets = _e(
        "L",
        _e("LI", _e("Lbl", "•"), _e("LBody", "First")),
        _e("LI", _e("Lbl", "•"), _e("LBody", "Second", _e("L", _e("LI", "Sub")))),
    )
    numbered = _e(
        "L",
        _e("LI", _e("Lbl", "1."), _e("LBody", "One")),
        attributes={"ListNumbering": "Decimal"},
    )
    body = render_body([bullets, numbered])
    assert "<ul>\n<li>First\n</li>" in body
    assert "•" not in body
    assert "<ol>\n<li>One\n</li>\n</ol>" in body
    assert body.count("<ul>") == 2  # the nested list stays inside its item
    assert _balanced(body)


def test_figures_keep_alt_text_and_decorative_ones_are_left_out() -> None:
    body = render_body(
        [
            _e("Figure", _e("Caption", "Figure 1"), alt="A bar chart of sales"),
            _e("Figure"),
        ]
    )
    assert body.count("<figure>") == 1
    assert 'role="img" aria-label="A bar chart of sales"' in body
    assert "<figcaption>Figure 1</figcaption>" in body


def test_links_only_carry_web_and_mail_addresses() -> None:
    body = render_body(
        [
            _e("P", "See ", _e("Link", "our site", href="https://example.edu/a?b=1&c")),
            _e("P", _e("Link", "run me", href=None)),
        ]
    )
    assert '<a href="https://example.edu/a?b=1&amp;c">our site</a>' in body
    assert "<p>run me</p>" in body


def test_text_is_escaped_and_languages_are_kept() -> None:
    body = render_body([_e("P", "<script>x</script> & more", lang="fr")])
    assert body == '<p lang="fr">&lt;script&gt;x&lt;/script&gt; &amp; more</p>'


def test_a_tagged_document_becomes_one_valid_page() -> None:
    result = export_html(_tagged("fully-featured-layout.pdf"))
    page = result.html
    assert page.startswith("<!doctype html>")
    assert '<html lang="en-GB">' in page
    assert "<title>Corpus file</title>" in page
    assert result.builder_version == HTML_BUILDER_VERSION
    levels = [int(n) for n in re.findall(r"<h(\d)", page)]
    assert levels and levels[0] == 1
    assert all(b - a <= 1 for a, b in zip(levels, levels[1:], strict=False))
    assert "This is a sample document that contains some bits" in page
    assert _balanced(page)


def test_links_come_from_the_annotations() -> None:
    result = export_html(_tagged("libreoffice-link.pdf"))
    assert result.links == 1
    assert '<a href="https://martin-thoma.com/">' in result.html


def test_tables_come_through_from_a_real_file() -> None:
    result = export_html(_tagged("census-statab-2012-table-324.pdf"))
    assert result.tables >= 1
    assert '<th scope="row">' in result.html
    assert _balanced(result.html)


def test_an_untagged_file_gives_an_empty_page() -> None:
    out = io.BytesIO()
    with pikepdf.new() as pdf:
        pdf.add_blank_page()
        pdf.save(out)
    result = export_html(out.getvalue(), title="Untagged")
    assert "<main>\n\n</main>" in result.html
    assert '<html lang="en">' in result.html


def test_the_server_route_checks_its_input() -> None:
    app = PipelineApp(FakeEngine())
    with pytest.raises(RequestError):
        app.export_html(b"not a pdf", {})
    out = app.export_html(_tagged("libreoffice-link.pdf"), {"title": "Linked"})
    assert out["builder_version"] == HTML_BUILDER_VERSION
    assert "<title>Linked</title>" in out["html"]
    assert app.info()["html_builder_version"] == HTML_BUILDER_VERSION
