"""add must_change_password and password_changed_at to user_profiles if missing

Revision ID: 20261126_must_change_password
Revises: 20261101_cover_palette_v3
Create Date: 2026-11-26

Phase 54.2, D-10/PR-02: the bootstrap admin is marked with ``must_change_password``
until it changes the initial password. ``password_changed_at`` records when that
forced change happened; access tokens issued before it are rejected, so a session
that used the initial password loses its rights the moment the operator rotates it.

On a fresh database the columns come from ``Base.metadata.create_all`` (the init
script stamps the head afterwards, P-14); on an existing database this revision
brings them. Both paths therefore change together in the same commit.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy import inspect as sa_inspect


revision: str = '20261126_must_change_password'
down_revision: Union[str, None] = '20261101_cover_palette_v3'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    conn = op.get_bind()
    inspector = sa_inspect(conn)
    columns = [c['name'] for c in inspector.get_columns('user_profiles')]
    if 'must_change_password' not in columns:
        op.add_column(
            'user_profiles',
            sa.Column('must_change_password', sa.Boolean(), nullable=False, server_default=sa.text('false')),
        )
    if 'password_changed_at' not in columns:
        op.add_column(
            'user_profiles',
            sa.Column('password_changed_at', sa.DateTime(timezone=True), nullable=True),
        )


def downgrade() -> None:
    conn = op.get_bind()
    inspector = sa_inspect(conn)
    columns = [c['name'] for c in inspector.get_columns('user_profiles')]
    if 'password_changed_at' in columns:
        op.drop_column('user_profiles', 'password_changed_at')
    if 'must_change_password' in columns:
        op.drop_column('user_profiles', 'must_change_password')
