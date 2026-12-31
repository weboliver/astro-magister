"""add user_interpretation_thinking_blocks (persisted Mistral think chunks)

Revision ID: 20261228_thinking_blocks
Revises: 20261126_must_change_password
Create Date: 2026-12-28

Phase 70.1, D-11/D-12/D-15: serialized ThinkChunks of an assistant answer are
stored in their own table so they can be replayed with follow-up questions of
the same model and reasoning effort. They never reach the API (``MessageOut``
is a closed field list over ``user_interpretation_messages`` only) and are
deleted exclusively by the FK cascade together with the interpretation —
no own retention period, no cleanup job.

On a fresh database the table comes from ``Base.metadata.create_all`` (the
init script stamps the head afterwards, P-14); on an existing database this
revision brings it. Both paths therefore change together in the same commit.
The inspector guard mirrors ``20261126_must_change_password`` so re-runs and
mixed states stay harmless. Apply only inside the API container
(``docker exec astronex-api alembic upgrade head``), never from a local venv.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy import inspect as sa_inspect


revision: str = '20261228_thinking_blocks'
down_revision: Union[str, None] = '20261126_must_change_password'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    conn = op.get_bind()
    inspector = sa_inspect(conn)
    if 'user_interpretation_thinking_blocks' not in inspector.get_table_names():
        op.create_table(
            'user_interpretation_thinking_blocks',
            sa.Column('id', sa.Integer(), autoincrement=True, nullable=False),
            sa.Column('interpretation_id', sa.Integer(), nullable=False),
            sa.Column('position', sa.Integer(), nullable=False),
            sa.Column('model', sa.String(length=64), nullable=False),
            sa.Column('reasoning_effort', sa.String(length=16), nullable=True),
            sa.Column('blocks', sa.Text(), nullable=False),
            sa.Column('created', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
            sa.ForeignKeyConstraint(['interpretation_id'], ['user_interpretations.id'], ondelete='CASCADE'),
            sa.PrimaryKeyConstraint('id'),
        )
        op.create_index('ix_utb_interpretation_id', 'user_interpretation_thinking_blocks', ['interpretation_id'], unique=False)
        op.create_index('ix_utb_interpretation_position', 'user_interpretation_thinking_blocks', ['interpretation_id', 'position'], unique=False)


def downgrade() -> None:
    conn = op.get_bind()
    inspector = sa_inspect(conn)
    if 'user_interpretation_thinking_blocks' in inspector.get_table_names():
        op.drop_index('ix_utb_interpretation_position', table_name='user_interpretation_thinking_blocks')
        op.drop_index('ix_utb_interpretation_id', table_name='user_interpretation_thinking_blocks')
        op.drop_table('user_interpretation_thinking_blocks')
