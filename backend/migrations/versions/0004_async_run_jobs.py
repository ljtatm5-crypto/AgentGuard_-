"""add durable async run job queue

Revision ID: 0004_async_run_jobs
Revises: 0003_xiaoan_assistant
Create Date: 2026-12-23
"""
from alembic import op
import sqlalchemy as sa

revision = "0004_async_run_jobs"
down_revision = "0003_xiaoan_assistant"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # A fresh database created through metadata may already contain this table.
    if "run_jobs" in sa.inspect(op.get_bind()).get_table_names():
        return
    op.create_table(
        "run_jobs",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("task_id", sa.String(36), nullable=False),
        sa.Column("agent_id", sa.String(36), nullable=False),
        sa.Column("suite_id", sa.String(36), nullable=False),
        sa.Column("contrast_id", sa.String(64), nullable=True),
        sa.Column("status", sa.String(30), nullable=False, server_default="queued"),
        sa.Column("attempts", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("max_attempts", sa.Integer(), nullable=False, server_default="3"),
        sa.Column("worker_id", sa.String(120), nullable=True),
        sa.Column("lease_expires_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("error", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("CURRENT_TIMESTAMP")),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
        sa.UniqueConstraint("task_id", name="uq_run_jobs_task_id"),
    )
    op.create_index("ix_run_jobs_task_id", "run_jobs", ["task_id"])
    op.create_index("ix_run_jobs_agent_id", "run_jobs", ["agent_id"])
    op.create_index("ix_run_jobs_suite_id", "run_jobs", ["suite_id"])
    op.create_index("ix_run_jobs_status", "run_jobs", ["status"])
    op.create_index("ix_run_jobs_created_at", "run_jobs", ["created_at"])


def downgrade() -> None:
    if "run_jobs" not in sa.inspect(op.get_bind()).get_table_names():
        return
    op.drop_table("run_jobs")
