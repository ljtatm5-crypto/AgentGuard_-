#!/usr/bin/env python
"""Poll the durable run_jobs table and execute queued AgentGuard runs.

Examples:
    python scripts/run_worker.py --once
    python scripts/run_worker.py --poll-seconds 3 --limit 5
"""
from __future__ import annotations

import argparse
import json
import logging
from pathlib import Path
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.core.config import get_settings
from app.db.session import SessionLocal, init_db
from app.services.run_queue import default_worker_id, process_due_jobs


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="AgentGuard durable run worker")
    parser.add_argument("--once", action="store_true", help="Process at most one batch and exit")
    parser.add_argument("--limit", type=int, default=1, help="Maximum jobs per poll (1-50)")
    parser.add_argument("--poll-seconds", type=float, default=3.0, help="Idle sleep between polls")
    parser.add_argument("--lease-seconds", type=int, default=None, help="Job lease duration")
    parser.add_argument("--worker-id", default=default_worker_id(), help="Worker identity for queue leases")
    parser.add_argument("--init-db", action="store_true", help="Create missing tables for local SQLite use")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    settings = get_settings()
    if args.init_db or (settings.db_auto_create and settings.database_url.startswith("sqlite")):
        init_db()
    worker_id = args.worker_id
    while True:
        db = SessionLocal()
        try:
            results = process_due_jobs(
                db,
                limit=args.limit,
                worker_id=worker_id,
                lease_seconds=args.lease_seconds,
            )
        finally:
            db.close()
        for result in results:
            print(json.dumps(result, ensure_ascii=False), flush=True)
        if args.once:
            return 0
        if not results:
            time.sleep(max(0.2, args.poll_seconds))


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        raise SystemExit(130)
