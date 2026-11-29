"""Design fixtures; run unittest discover from the engineering directory."""
from pathlib import Path
import sys
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from reference_model import Envelope, ReservationBalance, allocate_bucket, refund_split


class BillingExamples(unittest.TestCase):
    def test_invoice_precision_and_ties(self):
        self.assertEqual(allocate_bucket(50, {'c': 1, 'a': 1, 'b': 1}), {'a':17,'b':17,'c':16})
        self.assertEqual(sum(allocate_bucket(3000000, {i: 1 for i in range(1000)}).values()), 3000000)
        with self.assertRaises(ValueError): allocate_bucket(50, {'a':0})

    def test_refund_order_and_exhaustion(self):
        self.assertEqual(refund_split(10, 100, 0), (-10, 0))
        self.assertEqual(refund_split(10, 70, 30), (0, -10))
        self.assertEqual(refund_split(40, 70, 30), (-10, -30))
        with self.assertRaises(ValueError): refund_split(41, 40, 0)

    def test_partial_charge_and_final_proof(self):
        line = Envelope(40, 0, held=40)
        line.settle(25, 40)
        reservation = ReservationBalance(15, 0)
        args = dict(reason='complete', evidence='invoice+scope', independently_verified=True, unresolved=False)
        with self.assertRaises(ValueError): reservation.finalize(line, **(args | {'unresolved':True}))
        result = reservation.finalize(line, **args)
        self.assertEqual(result, reservation.finalize(line, **args))
        self.assertEqual((line.free,line.held,line.actual,line.commitment()), (15,0,25,15))
        with self.assertRaises(ValueError): reservation.finalize(line, **(args | {'evidence':'other'}))

    def test_cancel_without_invoice(self):
        line = Envelope(12, 1, held=3, risk=8)
        reservation = ReservationBalance(2, 8)
        args = dict(reason='verified_no_charge', evidence='cancel+cutoff', unresolved=False)
        with self.assertRaises(ValueError): reservation.finalize(line, independently_verified=False, **args)
        reservation.finalize(line, independently_verified=True, **args)
        self.assertEqual((line.free,line.held,line.risk,line.actual), (11,1,0,0))
