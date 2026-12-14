"""Extend the existing authorized PR-11a views, without writing a second ledger."""
from ..application.billing_browser import BillingAdmin, BillingBrowser
from ..infrastructure.auth_crypto import digest
from .alpha_cloud_store import cloud_call


def _add_quota(gateway, ctx, view, recipient=None):
    # Pin the exact base periods even if the two reads straddle Shanghai midnight.
    buckets = {b['kind']: b for b in view['buckets']}
    totals = cloud_call(gateway, 'quota', token_hash=digest('session', ctx.session), recipient=recipient,
                        month_start=buckets['asr_month_ms']['period_start'],
                        day_start=buckets['asr_day_ms']['period_start'])
    for phase, amounts in totals.items():
        for kind, quantity in amounts.items():
            bucket = buckets[kind]
            bucket[phase] += quantity
            bucket['remaining'] = max(0, bucket['remaining'] - quantity)


class CloudBillingBrowser(BillingBrowser):
    def __init__(self, auth, database, gateway):
        super().__init__(auth, database, None)
        self.gateway = gateway

    def quota(self, ctx):
        reply = super().quota(ctx)
        _add_quota(self.gateway, ctx, reply.body)
        return reply


class CloudBillingAdmin(BillingAdmin):
    def _quota(self, ctx, owner_id):
        # Both user details and the post-adjustment receipt use this method.
        view = super()._quota(ctx, owner_id)
        _add_quota(self.repository, ctx, view, str(owner_id))
        return view

    def read(self, ctx, kind, period_start=None):
        reply = super().read(ctx, kind, period_start)
        if kind == 'usage':
            usage = reply.body
            amounts = cloud_call(self.repository, 'usage', token_hash=digest('session', ctx.session),
                                 month_start=usage['period_start'])
            for phase, amount in amounts.items():
                field = phase + '_microyuan'
                usage[field] = str(int(usage[field]) + amount)
            if amounts:
                # Provider meters do not constitute a reconciled invoice.
                usage.update(price_version='multiple-or-unreconciled', ledger_reconciled_at=None)
        return reply
