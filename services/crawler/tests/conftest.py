import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

# The fixture site runs on 127.0.0.1, which the crawler refuses by default.
os.environ.setdefault("MPA_CRAWLER_ALLOW_PRIVATE", "1")
