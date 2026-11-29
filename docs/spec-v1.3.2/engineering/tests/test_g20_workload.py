"""Reference examples: (accepted deliveries, total founder minutes) per complete week."""
import unittest
from fractions import Fraction

def verdict(before, after, floor, band, comparable=True, trace=True):
    if not comparable or floor<=0 or not 0<=band<1 or min(len(before),len(after))<2 or any(q<floor or m is None or m<0 for q,m in before+after): return 'insufficient'
    def avg(rows,i): return Fraction(sum(row[i] for row in rows),len(rows))
    if abs(avg(before,0)-avg(after,0))>band*avg(before,0): return 'insufficient'
    return 'pass' if trace and avg(after,1)<avg(before,1) else 'fail'

class WorkloadTests(unittest.TestCase):
    def test_cases(self):
        baseline=[(10,100)]*2
        for rows,expected in [([(2,60)]*2,'insufficient'), ([(8,60)]*2,'insufficient'), ([(9,80)]*2,'pass'), ([(10,100)]*2,'fail'), ([(10,None)]*2,'insufficient')]:
            with self.subTest(rows=rows): self.assertEqual(verdict(baseline,rows,8,Fraction(1,10)),expected)
        self.assertEqual(verdict(baseline,[(10,80)]*2,8,0,trace=False),'fail')
