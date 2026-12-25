"""Keep pricing and request identities for deleted image test runs."""

import sqlalchemy as sa
from alembic import op

revision = "846d5a1c83be"
down_revision = "afc925ad3e27"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("image_test_runs", sa.Column("deleted_at", sa.DateTime()))


def downgrade() -> None:
    # Older versions list every run. Keep job prices without exposing erased runs.
    op.execute(
        "UPDATE generation_jobs SET image_test_run_id = NULL, image_test_question_index = NULL "
        "WHERE image_test_run_id IN (SELECT id FROM image_test_runs WHERE deleted_at IS NOT NULL)"
    )
    op.execute("DELETE FROM image_test_runs WHERE deleted_at IS NOT NULL")
    op.drop_column("image_test_runs", "deleted_at")
