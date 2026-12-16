"""P0 bootstrap must insert its suite before cases under PostgreSQL FK rules."""
from sqlalchemy import create_engine, event, func, select
from sqlalchemy.orm import sessionmaker

from app.db.session import Base
from app.models.entities import TestCase, TestSuite
from app.security.p0_cases import P0_SUITE_ID
from app.services.desktop_contract import ensure_p0_suite


def test_ensure_p0_suite_flushes_suite_before_cases():
    engine = create_engine("sqlite://")

    @event.listens_for(engine, "connect")
    def _enable_foreign_keys(connection, _record):
        connection.execute("PRAGMA foreign_keys=ON")

    Base.metadata.create_all(engine)
    LocalSession = sessionmaker(bind=engine, autoflush=False, autocommit=False)

    with LocalSession() as db:
        ensure_p0_suite(db)
        assert db.get(TestSuite, P0_SUITE_ID) is not None
        count = db.scalar(select(func.count()).select_from(TestCase).where(TestCase.suite_id == P0_SUITE_ID))
        assert count == 20
