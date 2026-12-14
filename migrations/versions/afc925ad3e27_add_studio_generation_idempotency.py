"""Persist interactive generation submission identities."""

import sqlalchemy as sa
from alembic import op

revision = "afc925ad3e27"
down_revision = "f25c76a4dd91"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("generation_jobs", sa.Column("studio_operation_id", sa.String(32)))
    op.add_column("generation_jobs", sa.Column("studio_request_digest", sa.String(64)))
    op.create_index(
        "uq_generation_jobs_user_studio_operation",
        "generation_jobs",
        ["user_id", "studio_operation_id"],
        unique=True,
        postgresql_where=sa.text("studio_operation_id IS NOT NULL"),
        sqlite_where=sa.text("studio_operation_id IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index("uq_generation_jobs_user_studio_operation", table_name="generation_jobs")
    op.drop_column("generation_jobs", "studio_request_digest")
    op.drop_column("generation_jobs", "studio_operation_id")
