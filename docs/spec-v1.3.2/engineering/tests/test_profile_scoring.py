import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from reference_model import rank_profiles


def profile(name='x', cost=100, score=80, **extra):
    return dict(id=name, authorized=True, compatible=True, budget=True, deadline=True,
                quality=.99, scores=[score] * 4, cost=cost) | extra


class ScoringContract(unittest.TestCase):
    def test_validation_sample_floor_and_wilson_boundary(self):
        for n, floor, chosen in [(29, .5, None), (30, .5, 'x'), (72, .95, None), (73, .95, 'x')]:
            with self.subTest(n=n, floor=floor):
                self.assertEqual(rank_profiles([profile(trials=n, passes=n)], floor)[0], chosen)

    def test_evidence_cannot_be_invented(self):
        for counts in [dict(trials=5), dict(passes=3), dict(trials=30, passes=31)]:
            self.assertIsNone(rank_profiles([profile(**counts)], .5)[0])
        self.assertEqual(rank_profiles([profile(quality=None)], .95), (None, {'x': 'needs_validation'}))
        self.assertEqual(rank_profiles([profile(quality=None, authorized=False)], .95)[1]['x'], 'hard')

    def test_cost_band_and_hard_fit(self):
        profiles = [profile('a'), profile('b', 110, 90), profile('c', 111, 99), profile('d', 1, 69)]
        self.assertEqual(rank_profiles(profiles, .95), ('a', {'d': 'fit_below_min'}))
        self.assertEqual(rank_profiles(profiles, .95, cost_band_pct=10)[0], 'b')
        self.assertEqual(rank_profiles(profiles, .95, cost_band_pct=0)[0], 'a')

    def test_unusable_estimates_and_stable_tie(self):
        for change in [dict(cost=float('nan')), dict(quality=float('nan')), dict(scores=[90]), dict(scores=[101]*4)]:
            self.assertIsNone(rank_profiles([profile(**change)], .95)[0])
        self.assertEqual(rank_profiles([profile('b'), profile('a')], .95)[0], 'a')
