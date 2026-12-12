"""Rewrap cache envelopes and check whether an old KEK can be retired.

In the synthetic runtime config, keys.cache accepts {"active_version":"v2",
"versions":{"int3-v1":{"file":"cache.key"},"v2":{"file":"cache-v2.key"}}.
The legacy single file or environment reference still identifies int3-v1.
Set INT7B_KEK_OPERATOR_DSN to the separate synthetic login granted
classroom_web_cache_operator on the configured PostgreSQL deployment.

Distribute both KEKs, switch every writer to v2, then run rewrap. Keep
int3-v1 until check int3-v1 reports zero. Repeating rewrap after interruption
resumes from the envelopes still using another version.
"""
import argparse
import os
from pathlib import Path

import sqlalchemy as sa

from ..infrastructure.cache_key_crypto import CacheKeyCrypto
from ..test_support import synthetic_connect_args, validate_test_database_target
from .runtime_config import RuntimeConfig


def remaining(engine, version):
    with engine.connect() as connection:
        return connection.scalar(sa.text('SELECT public.classroom_web_cache_kek_remaining(:version)'),
                                 {'version': version})


def rewrap_batch(engine, crypto, batch_size):
    if not 1 <= batch_size <= 100:
        raise ValueError('batch size must be between 1 and 100')
    with engine.connect() as connection:
        rows = connection.execute(sa.text(
            'SELECT * FROM public.classroom_web_cache_rewrap_batch(:active, :size)'),
            {'active': crypto.active_version, 'size': batch_size}).mappings().all()
    updated = 0
    for row in rows:
        replacement = crypto.verified_rewrap(row)
        with engine.begin() as connection:
            changed = connection.scalar(sa.text("""
                SELECT public.classroom_web_cache_rewrap_cas(:id, :old_version, :old_envelope,
                                                             :new_version, :new_envelope)
            """), dict(id=row['id'], old_version=row['kek_version'], old_envelope=row['wrapped_dek'],
                       new_version=replacement['kek_version'], new_envelope=replacement['wrapped_dek']))
        updated += int(changed)
    return len(rows), updated


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', type=Path, required=True, help='Synthetic runtime configuration')
    actions = parser.add_subparsers(dest='action', required=True)
    check = actions.add_parser('check', help='Exit 1 while any live envelope uses this old KEK')
    check.add_argument('version')
    rewrap = actions.add_parser('rewrap')
    rewrap.add_argument('--batch-size', type=int, default=50)
    args = parser.parse_args()
    engine = None
    try:
        config = RuntimeConfig.load(args.config)
        operator = validate_test_database_target(os.environ.get('INT7B_KEK_OPERATOR_DSN'))
        runtime = sa.engine.make_url(config.database['runtime'])
        if (operator.host, operator.port, operator.database) != (runtime.host, runtime.port, runtime.database):
            parser.exit(2, 'Operator must target the configured synthetic database.\n')
        engine = sa.create_engine(operator, hide_parameters=True, connect_args=synthetic_connect_args())
        if args.action == 'check':
            if args.version == config.cache_active_kek:
                parser.exit(2, 'The active writer KEK cannot be retired.\n')
            count = remaining(engine, args.version)
            print(f'live_envelopes={count}')
            return int(count != 0)
        crypto = CacheKeyCrypto(config.cache_keks, active_version=config.cache_active_kek)
        while True:
            selected, updated = rewrap_batch(engine, crypto, args.batch_size)
            if not selected:
                return 0
            print(f'selected={selected} rewrapped={updated}', flush=True)
    except Exception as error:
        # Database and credential exceptions can include sensitive arguments.
        parser.exit(2, f'Cache KEK operation failed ({type(error).__name__}).\n')
    finally:
        if engine is not None:
            engine.dispose()


if __name__ == '__main__':
    raise SystemExit(main())
