"""Step entrypoints for the ``pipeline`` Container (Pipeline Spec 5).

Each step is pure: bytes and JSON in, bytes and JSON out. The ``remediate``
Workflow reads inputs from R2, calls a step over HTTP (``server``) and writes
the result back, so the Container holds no storage credentials.
"""
