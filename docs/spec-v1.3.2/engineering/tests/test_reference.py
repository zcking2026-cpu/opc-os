import sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from reference_model import Envelope,rank_profiles,may_retry,may_record_fact,may_send
class ReferenceTests(unittest.TestCase):
    def test_risk_covers_verified_charge(self):
        line = Envelope(10, 0, risk=10)
        line.settle(10, 0, eligible_risk=10)
        self.assertEqual((line.risk, line.actual, line.overage, line.frozen), (0, 10, 0, False))

    def test_partial_then_final_releases_only_eligible_balances(self):
        line = Envelope(30, 3, held=12, risk=15)
        line.settle(8, 5, eligible_risk=6)
        self.assertEqual((line.held, line.risk, line.free), (7, 12, 3))
        line.settle(1, 0, eligible_risk=3, final=True)
        self.assertEqual((line.held, line.risk, line.free, line.actual), (7, 9, 5, 9))

    def test_other_reservations_do_not_cover_overage(self):
        line = Envelope(25, 2, held=10, risk=13)
        line.settle(12, 3, eligible_risk=4, final=True)
        self.assertEqual((line.held, line.risk, line.free, line.overage), (7, 9, 0, 3))
        self.assertTrue(line.frozen)

    def test_invalid_risk_claim_leaves_balance_unchanged(self):
        for invalid in (-1, 11):
            with self.subTest(invalid=invalid):
                line = Envelope(10, 0, risk=10)
                with self.assertRaises(ValueError):
                    line.settle(5, 0, eligible_risk=invalid)
                self.assertEqual((line.risk, line.actual, line.overage), (10, 0, 0))

    def test_nested_budget(self):
        root=Envelope(80,80);child=root.allocate(40);child.reserve(20);child.settle(12,20,final=True)
        self.assertEqual(root.subtree_actual(),12);self.assertEqual(root.commitment(),68)
        root.close_child(child);self.assertEqual((root.free,root.delegated),(68,12))
    def test_no_over_allocation(self):
        root=Envelope(100,100);root.allocate(80)
        with self.assertRaises(ValueError):root.allocate(21)
    def test_excess_actual_preserves_sibling_commitment(self):
        root = Envelope(100, 100)
        left = root.allocate(50)
        right = root.allocate(50)
        left.reserve(50)
        right.reserve(50)
        left.settle(70, 50)
        self.assertEqual((left.actual, left.overage, right.held), (70, 20, 50))
        self.assertEqual(root.commitment(), 50)
        self.assertEqual(100 - root.subtree_actual() - root.commitment(), -20)
        self.assertTrue(root.frozen)

    def test_excess_does_not_consume_another_hold(self):
        line = Envelope(100, 100)
        line.reserve(20)
        line.reserve(70)
        line.settle(40, 20)
        self.assertEqual((line.free, line.held, line.actual, line.overage), (0, 70, 40, 10))

    def test_late_charge_on_closed_child(self):
        root = Envelope(80, 80)
        child = root.allocate(40)
        child.reserve(20)
        child.settle(12, 20, final=True)
        root.close_child(child)
        child.settle(9, 0)
        self.assertEqual((child.cap, child.actual, child.overage), (12, 21, 9))
        self.assertTrue(child.closed)
        self.assertEqual(root.commitment(), 68)
        with self.assertRaises(ValueError):
            root.reserve(1)

    def test_partial_invoice_retains_unused_hold(self):
        line = Envelope(40, 40)
        line.reserve(40)
        line.settle(25, 40)
        self.assertEqual(line.held, 15)
        line.settle(5, 15, final=True)
        self.assertEqual((line.held, line.free, line.actual), (0, 10, 30))
    def test_unresolved_hold(self):
        e=Envelope(10,10);c=e.allocate(5);c.reserve(1)
        with self.assertRaises(ValueError):e.close_child(c)
    def test_retry_unknown(self):
        self.assertFalse(may_retry(current_authorization=True,no_effect=False,attempt_closed=False,same_key_guarantee=False,within_window=True,remaining_attempts=1))
    def test_retry_no_effect(self):
        self.assertTrue(may_retry(current_authorization=True,no_effect=True,attempt_closed=True,same_key_guarantee=False,within_window=False,remaining_attempts=1))
    def test_expired_idempotency(self):
        self.assertFalse(may_retry(current_authorization=True,no_effect=False,attempt_closed=False,same_key_guarantee=True,within_window=False,remaining_attempts=1))
    def test_stop_no_send(self):
        self.assertFalse(may_send(business_active=True,current_grant=True,stop_epoch_matches=False,lease_current=True,handoff_claimed_before=False))
    def test_fact_after_stop(self):self.assertTrue(may_record_fact(reconciler_scope=True,verified=True))
    def test_handoff_no_repeat(self):
        self.assertFalse(may_send(business_active=True,current_grant=True,stop_epoch_matches=True,lease_current=True,handoff_claimed_before=True))
    def profile(self,id,quality,cost,**kw):return dict(id=id,quality=quality,cost=cost,authorized=True,compatible=True,budget=True,deadline=True,scores=[90,90,90,90])|kw
    def test_cheapest_qualified(self):
        p=[self.profile('high',.99,140),self.profile('light',.97,15),self.profile('cheap',.78,2)]
        self.assertEqual(rank_profiles(p,.95)[0],'light')
    def test_weight_cannot_authorize(self):self.assertIsNone(rank_profiles([self.profile('high',.99,1,authorized=False,scores=[100]*4)],.9)[0])
    def test_t0_candidate(self):self.assertEqual(rank_profiles([self.profile('model',.99,15),self.profile('T0',.99,0)],.95)[0],'T0')
    def test_unknown_quality(self):self.assertIsNone(rank_profiles([self.profile('x',None,0)],.95)[0])
    def test_fit_tie_break(self):self.assertEqual(rank_profiles([self.profile('a',.98,5,scores=[80]*4),self.profile('b',.98,5,scores=[90]*4)],.95)[0],'b')
