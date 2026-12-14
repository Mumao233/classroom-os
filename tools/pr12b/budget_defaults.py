"""Check or regenerate the two standalone SQL defaults, without a DB connection."""
import argparse
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'web/backend'))
from classroom_web.domain.billing import ALPHA_MONTH_YUAN, DEVELOPMENT_YUAN, MICROYUAN, platform_limits


def amounts():
    month = platform_limits(10)
    if not all(type(x) is int and 0 < x <= 2**63 // MICROYUAN
               for x in (*ALPHA_MONTH_YUAN.values(), *DEVELOPMENT_YUAN.values())):
        raise ValueError('Use positive integer CNY amounts within the supported range')
    if month['fixed'] + month['safety'] + sum(month['pools'].values()) != month['total']:
        raise ValueError('Monthly allocations must sum to the total')
    if DEVELOPMENT_YUAN['pause'] >= DEVELOPMENT_YUAN['total']:
        raise ValueError('Development pause must be below the development total')
    monthly = [month[key] for key in ('total', 'safety', 'fixed')]
    monthly.extend(month['pools'][key] for key in ('asr', 'filetrans', 'ai'))
    return (
        ('billing_schema.sql', r'(IF p_stage=10 THEN amounts:=ARRAY\[)[0-9,]+(\];ELSE)',
         ','.join(str(x // MICROYUAN) for x in monthly)),
        ('development_budget.sql', r'(INSERT INTO billing_control\.development_budget '
         r'\(total_microyuan, pause_microyuan\)\s+VALUES \()[0-9]+, [0-9]+(\);)',
         ', '.join(str(DEVELOPMENT_YUAN[k] * MICROYUAN) for k in ('total', 'pause'))),
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--write', action='store_true', help='update only new-install defaults')
    args = parser.parse_args()
    changed = {}
    for name, pattern, value in amounts():
        path = ROOT / 'web/backend/classroom_web/infrastructure' / name
        original = path.read_bytes().decode('utf-8')
        updated, count = re.subn(pattern, lambda m: m[1] + value + m[2], original)
        if count != 1:
            raise ValueError(f'Expected exactly one budget declaration in {name}')
        if updated != original:
            changed[path] = updated
    for path, updated in changed.items():
        print(path.relative_to(ROOT))
        if args.write:
            path.write_bytes(updated.encode('utf-8'))
    return int(bool(changed) and not args.write)


if __name__ == '__main__':
    sys.exit(main())
