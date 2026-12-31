"""make thinking-block index unique (one row per round)

Revision ID: 20261228_thinking_blocks_unique
Revises: 20261228_thinking_blocks
Create Date: 2026-12-28

Phase 70.1, WR-07: the composite index on
``(interpretation_id, position)`` becomes unique so the database itself --
not only the store guard in ``save_thinking_blocks`` -- enforces one
thinking-block row per round. The earlier single-column index on
``interpretation_id`` is redundant (the composite index starts with the
same column) and is dropped.

``20261228_thinking_blocks`` may already have been applied and may contain
duplicate rows (regenerated first answers, parallel follow-ups with the
same position); therefore this is a follow-up revision that first removes
duplicates (keeping the lowest ``id`` per round) instead of editing the
applied revision. Apply only inside the API container
(``docker exec astronex-api alembic upgrade head``), never from a local
venv. On a fresh database the table and its unique index come from
``Base.metadata.create_all`` (see the ORM model) and this revision is
already stamped as applied.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy import inspect as sa_inspect


revision: str = '20261228_thinking_blocks_unique'
down_revision: Union[str, None] = '20261228_thinking_blocks'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_TABLE = 'user_interpretation_thinking_blocks'
_COMPOSITE = 'ix_utb_interpretation_position'
_SINGLE = 'ix_utb_interpretation_id'


def _index_names(inspector) -> set:
    return {idx['name'] for idx in inspector.get_indexes(_TABLE)}


def upgrade() -> None:
    conn = op.get_bind()
    inspector = sa_inspect(conn)
    if _TABLE not in inspector.get_table_names():
        return
    names = _index_names(inspector)
    # Duplikate zuerst entfernen, sonst scheitert der Unique-Index.
    op.execute(
        sa.text(
            f"DELETE FROM {_TABLE} WHERE id NOT IN "
            f"(SELECT MIN(id) FROM {_TABLE} GROUP BY interpretation_id, position)"
        )
    )
    if _COMPOSITE in names:
        op.drop_index(_COMPOSITE, table_name=_TABLE)
    if _SINGLE in names:
        op.drop_index(_SINGLE, table_name=_TABLE)
    op.create_index(_COMPOSITE, _TABLE, ['interpretation_id', 'position'], unique=True)


def downgrade() -> None:
    conn = op.get_bind()
    inspector = sa_inspect(conn)
    if _TABLE not in inspector.get_table_names():
        return
    names = _index_names(inspector)
    if _COMPOSITE in names:
        op.drop_index(_COMPOSITE, table_name=_TABLE)
    op.create_index(_COMPOSITE, _TABLE, ['interpretation_id', 'position'], unique=False)
    if _SINGLE not in names:
        op.create_index(_SINGLE, _TABLE, ['interpretation_id'], unique=False)
