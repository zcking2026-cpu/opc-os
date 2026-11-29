"""Pure reference functions for contract examples. Not a production service."""
from dataclasses import dataclass, field

@dataclass(eq=False)
class Envelope:
    cap: int
    free: int
    delegated: int = 0
    held: int = 0
    risk: int = 0
    actual: int = 0
    overage: int = 0
    closed: bool = False
    frozen: bool = False
    parent: "Envelope | None" = field(default=None, repr=False)
    children: list["Envelope"] = field(default_factory=list)

    def check(self):
        assert self.cap == self.free + self.delegated + self.held + self.risk + self.actual - self.overage
        assert self.delegated == sum(child.cap for child in self.children)
        assert min(self.cap, self.free, self.delegated, self.held, self.risk, self.overage) >= 0
        assert self.actual >= self.overage
        assert not self.closed or self.free == self.held == self.risk == 0

    def root(self):
        node = self
        while node.parent is not None:
            node = node.parent
        return node

    def allocate(self, amount):
        if self.closed or self.root().frozen or not 0 <= amount <= self.free:
            raise ValueError('budget')
        child = Envelope(amount, amount, parent=self)
        self.free -= amount
        self.delegated += amount
        self.children.append(child)
        self.check()
        return child

    def reserve(self, amount):
        if self.closed or self.root().frozen or not 0 <= amount <= self.free:
            raise ValueError('budget')
        self.free -= amount
        self.held += amount
        self.check()

    def settle(self, charge, eligible_hold, *, eligible_risk=0, final=False):
        if charge < 0 or not 0 <= eligible_hold <= self.held or not 0 <= eligible_risk <= self.risk:
            raise ValueError('invalid settlement')
        held_used = min(charge, eligible_hold)
        risk_used = min(charge - held_used, eligible_risk)
        uncovered = charge - held_used - risk_used
        free_used = min(uncovered, self.free)
        excess = uncovered - free_used
        held_release = eligible_hold - held_used if final else 0
        risk_release = eligible_risk - risk_used if final else 0
        self.held -= held_used + held_release
        self.risk -= risk_used + risk_release
        self.free += held_release + risk_release - free_used
        self.actual += charge
        self.overage += excess
        if excess:
            self.root().frozen = True
        self.check()

    def subtree_actual(self):
        return self.actual + sum(child.subtree_actual() for child in self.children)

    def commitment(self):
        return self.free + self.held + self.risk + sum(child.commitment() for child in self.children)

    def close_child(self, child):
        if self.closed or child not in self.children or child.closed or child.held or child.risk:
            raise ValueError('unresolved')
        if any(not descendant.closed for descendant in child.children):
            raise ValueError('unresolved')
        unused = child.free
        child.cap -= unused
        child.free = 0
        child.closed = True
        self.delegated -= unused
        self.free += unused
        child.check()
        self.check()

def rank_profiles(profiles, quality_floor, fit_min=70, *, cost_band_pct=0, min_trials=30):
    from math import isfinite, sqrt

    def number(value):
        return type(value) in (int, float) and isfinite(value)

    if not (number(quality_floor) and 0 <= quality_floor <= 1
            and number(fit_min) and 0 <= fit_min <= 100
            and number(cost_band_pct) and 0 <= cost_band_pct <= 100
            and type(min_trials) is int and min_trials >= 1):
        raise ValueError('invalid scoring policy')

    eligible = []
    rejected = {}
    for profile in profiles:
        key = profile['id']
        if not all(profile[field] for field in ('authorized', 'compatible', 'budget', 'deadline')):
            rejected[key] = 'hard'
            continue
        quality = profile.get('quality')  # Prevalidated bound for an existing frozen profile.
        if 'trials' in profile or 'passes' in profile:
            n, k = profile.get('trials'), profile.get('passes')
            if type(n) is not int or type(k) is not int or not (n >= min_trials and 0 <= k <= n):
                rejected[key] = 'needs_validation'
                continue
            rate = k / n
            z = 1.96
            quality = ((rate + z*z/(2*n) - z*sqrt(rate*(1-rate)/n + z*z/(4*n*n)))
                       / (1 + z*z/n))
        if not number(quality) or not 0 <= quality <= 1:
            rejected[key] = 'needs_validation'
            continue
        if quality < quality_floor:
            rejected[key] = 'quality_below_floor'
            continue
        cost, scores = profile['cost'], profile['scores']
        if not number(cost) or cost < 0:
            rejected[key] = 'unknown_cost'
            continue
        if not isinstance(scores, (list, tuple)) or len(scores) != 4 or not all(
                number(score) and 0 <= score <= 100 for score in scores):
            rejected[key] = 'invalid_fit'
            continue
        fit = sum(score * weight for score, weight in zip(scores, (35, 25, 25, 15))) / 100
        if fit < fit_min:
            rejected[key] = 'fit_below_min'
            continue
        eligible.append((cost, fit, quality, key))
    if not eligible:
        return None, rejected
    cheapest = min(row[0] for row in eligible)
    comparable = (row for row in eligible if row[0] - cheapest <= cheapest * cost_band_pct / 100)
    selected = min(comparable, key=lambda row: (-row[1], row[0], -row[2], row[3]))
    return selected[3], rejected

def may_retry(*, current_authorization, no_effect, attempt_closed, same_key_guarantee, within_window, remaining_attempts):
    return bool(current_authorization and remaining_attempts>0 and ((no_effect and attempt_closed) or (same_key_guarantee and within_window)))

def may_record_fact(*, reconciler_scope, verified):return bool(reconciler_scope and verified)

def may_send(*, business_active, current_grant, stop_epoch_matches, lease_current, handoff_claimed_before):
    return all((business_active,current_grant,stop_epoch_matches,lease_current,not handoff_claimed_before))


def allocate_bucket(amount, weights):
    """Integer largest remainder; stable IDs break ties, not arrival order."""
    if amount < 0 or not weights or any(w < 0 for w in weights.values()) or not sum(weights.values()):
        raise ValueError('unverified distribution')
    total = sum(weights.values())
    parts = {k: divmod(amount*w, total) for k, w in weights.items()}
    winners = sorted(parts, key=lambda k: (-parts[k][1], k))[:amount-sum(v[0] for v in parts.values())]
    return {k: q+(k in winners) for k, (q, _) in parts.items()}


def refund_split(amount, remaining_funded, remaining_overage):
    if min(amount, remaining_funded, remaining_overage) < 0 or not 0 < amount <= remaining_funded+remaining_overage:
        raise ValueError('invalid refund')
    excess = min(amount, remaining_overage)
    return excess-amount, -excess


@dataclass
class ReservationBalance:
    held: int
    risk: int
    receipt: tuple | None = None

    def finalize(self, line, *, reason, evidence, independently_verified, unresolved):
        if not independently_verified or not evidence or reason not in ('complete', 'verified_no_charge'):
            raise ValueError('insufficient evidence')
        if self.receipt:
            if self.receipt[:2] != (reason, evidence):
                raise ValueError('conflicting finalization')
            return self.receipt
        if unresolved or not 0 <= self.held <= line.held or not 0 <= self.risk <= line.risk:
            raise ValueError('unresolved')
        self.receipt = reason, evidence, self.held, self.risk
        line.held -= self.held
        line.risk -= self.risk
        line.free += self.held + self.risk
        self.held = self.risk = 0
        line.check()
        return self.receipt
