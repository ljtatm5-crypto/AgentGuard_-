import os
import tempfile
from pathlib import Path


# Router-focused tests intentionally exercise local SQLite behavior without
# provisioning an operator token. Production defaults remain deny-by-default.
os.environ.setdefault("AGENTGUARD_ENVIRONMENT", "test")
os.environ.setdefault("AGENTGUARD_ALLOW_ANONYMOUS_WRITES", "true")
# Keep unit tests deterministic; developers can opt into a live model explicitly.
os.environ.setdefault("AGENTGUARD_XIAOAN_LLM_ENABLED", "false")
# Tests that boot the real app must never write into the demo database.
_TEST_DB = Path(tempfile.mkdtemp(prefix="agentguard-test-")) / "test.db"
os.environ["AGENTGUARD_DATABASE_URL"] = f"sqlite:///{_TEST_DB.as_posix()}"
# CI postgres job exports AGENTGUARD_DB_AUTO_CREATE=false for Alembic checks;
# tests using a fresh temporary SQLite file still need schema creation.
os.environ["AGENTGUARD_DB_AUTO_CREATE"] = "true"
