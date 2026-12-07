"""One lock for every pdfium call in the process.

pdfium is not thread-safe, and the pipeline server answers requests on threads: two pages
tagged at once (or a page tagged while another is described) crashed the process with a
segmentation fault inside libpdfium. Hold ``PDFIUM`` around any pypdfium2 call, from opening
a document to closing it, and keep slow work such as model calls outside it.
"""

from __future__ import annotations

import threading

PDFIUM = threading.RLock()
