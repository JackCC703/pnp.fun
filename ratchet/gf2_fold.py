"""A sufficient GF(2) equality test for a pair of tower-field fold outputs.

Only handles two successful 64-byte returns. The flag and all byte-zero
assumptions are proved by QF_BV. For the folded word, project individual
bits, admitting an integer product bit only if the upper bound on the
incoming carry is zero. Compare the resulting Boolean ring expressions.
Unsupported terms, inequality or budget exhaustion leave the normal
decision path in charge.
"""
from functools import reduce

import z3

from . import symbolic_evm as s

ZERO = frozenset()
ONE = frozenset({0})
MAX_ATOMS = 180000
MAX_ROWS = 4096
MAX_NODES = 900000
MAX_WEIGHT = 16000000
MAX_WORK = 64000000
MAX_CELLS = 2000000


class Unsupported(Exception):
    pass


def require(condition):
    if not condition:
        raise Unsupported


class Forms:
    """The atoms in a form are XORed, with atom 0 denoting Boolean true.

    Each new row is a fixed linear form of earlier atoms. Row-reduce the
    two operands before distributing AND, so an entire intermediate fold
    can be used as one factor without expanding its monomials. Each new
    product atom denotes the product of two fixed rows and no other term.
    No independence is assumed: equal sets suffice but are not necessary.
    """

    def __init__(self):
        self.atoms = {}
        self.rows = []
        self.pivots = {}
        self.factors = {}
        self.work = 0

    def charge(self, n):
        self.work += n
        require(self.work <= MAX_WORK)

    def atom(self, key):
        if key not in self.atoms:
            require(len(self.atoms) < MAX_ATOMS)
            self.atoms[key] = len(self.atoms) + 1
        return self.atoms[key]

    def coordinates(self, form):
        if form in self.factors:
            return self.factors[form]
        v = form
        indices = []
        while v:
            self.charge(len(v))
            pivot = max(v)
            if pivot not in self.pivots:
                require(len(self.rows) < MAX_ROWS)
                self.pivots[pivot] = len(self.rows)
                self.rows.append(v)
            i = self.pivots[pivot]
            indices.append(i)
            v = v ^ self.rows[i]  # highest atom strictly decreases
        self.factors[form] = tuple(indices)
        return self.factors[form]

    def mul(self, a, b):
        if not a or not b:
            return ZERO
        if a == b or b == ONE:
            return a
        if a == ONE:
            return b
        # (x+c)(y+d) = xy + cy + dx + cd, c,d constants in GF(2).
        c, d = 0 in a, 0 in b
        a, b = a - ONE, b - ONE
        result = set(ONE if c and d else ZERO)
        if c:
            result.update(b)
        if d:
            result.symmetric_difference_update(a)
        left, right = self.coordinates(a), self.coordinates(b)
        self.charge(len(left) * len(right))
        for i in left:
            for j in right:
                if i == j:  # every Boolean row satisfies r^2 = r
                    self.charge(len(self.rows[i]))
                    result.symmetric_difference_update(self.rows[i])
                else:
                    p = self.atom(('product', min(i, j), max(i, j)))
                    result.symmetric_difference_update((p,))
        return frozenset(result)

    def parity(self, values):
        result = set()
        for v in values:
            self.charge(1 + len(v))
            result.symmetric_difference_update(v)
        return frozenset(result)


class Bits:
    """Project Boolean forms from live roots in one Z3 context."""

    def __init__(self, zero_ids):
        self.zero_ids = zero_ids
        self.f = Forms()
        self.memo = {}
        self.packed = {}
        self.columns = {}
        self.weight = 0
        self.cells = 0

    def product(self, t, k):
        key = t.get_id()
        if key not in self.columns:
            def support(x):
                return [(j, v) for j in range(x.size()) if (v := self.bit(x, j))]

            a, b = map(support, t.children())
            self.cells += len(a) * len(b)
            require(self.cells <= MAX_CELLS)
            self.f.charge(len(a) * len(b))
            columns = [[] for _ in range(t.size())]
            for i, u in a:
                for j, v in b:
                    if i + j >= t.size():
                        break  # bit-vector multiplication truncates here
                    columns[i + j].append((u, v))
            # The maximum carry into j+1 is at most (bound_j + count_j)//2.
            # Ignoring correlations only increases the bound. Projecting
            # one column is valid with a zero *incoming* bound, regardless
            # of its outgoing carry. No assumption about a chosen radix.
            carry = 0
            safe = {}
            for j, ps in enumerate(columns):
                if carry == 0:
                    safe[j] = ps
                carry = (carry + len(ps)) // 2
            self.columns[key] = safe
        require(k in self.columns[key])
        return self.f.parity(self.f.mul(u, v) for u, v in self.columns[key][k])

    def bit(self, t, k):
        ident = t.get_id()
        key = ident, k
        if key in self.memo:
            return self.memo[key]
        require(len(self.memo) < MAX_NODES and z3.is_bv(t) and 0 <= k < t.size() <= 256)
        op = t.decl().kind()
        self.f.charge(1 + t.num_args())
        if op == z3.Z3_OP_BNUM:
            h = ONE if (t.as_long() >> k) & 1 else ZERO
        elif op == z3.Z3_OP_UNINTERPRETED and t.num_args() == 0:
            h = ZERO if ident in self.zero_ids else frozenset({self.f.atom(('input', ident, k))})
        elif op == z3.Z3_OP_EXTRACT:
            h = self.bit(t.arg(0), k + t.params()[1])
        elif op == z3.Z3_OP_CONCAT:
            if ident not in self.packed:
                self.cells += t.size()
                require(self.cells <= MAX_CELLS)
                self.packed[ident] = [(a, j) for a in reversed(t.children()) for j in range(a.size())]
            a, j = self.packed[ident][k]
            h = self.bit(a, j)
        elif op == z3.Z3_OP_BNOT:
            h = self.bit(t.arg(0), k) ^ ONE
        elif op == z3.Z3_OP_BXOR:
            h = self.f.parity(self.bit(a, k) for a in t.children())
        elif op in (z3.Z3_OP_BOR, z3.Z3_OP_BAND):
            neg = ONE if op == z3.Z3_OP_BOR else ZERO
            h = reduce(self.f.mul, (self.bit(a, k) ^ neg for a in t.children()), ONE) ^ neg
        elif op == z3.Z3_OP_BMUL and t.num_args() == 2:
            h = self.product(t, k)
        else:
            raise Unsupported
        self.weight += 1 + (0 if op in (z3.Z3_OP_EXTRACT, z3.Z3_OP_CONCAT) else len(h))
        require(self.weight <= MAX_WEIGHT)
        self.memo[key] = h
        return h


def prove_fold_outputs(ref, cand, calldata):
    """Prove success-buffer equality only. Other path pairs are checked as usual."""
    if not (ref.ok and cand.ok and len(ref.ret) == len(cand.ret) == 64):
        return False

    def words(ret):
        return [z3.BitVecVal(a, w) if isinstance(a, int) else a for w, a in s.chunk_terms(ret)]

    try:
        # Keep both roots (hence all memoized AST IDs) live during comparison.
        a, flag = words(ref.ret)
        b, other = words(cand.ret)
        require(a.ctx == b.ctx and a.size() == b.size() == 256)
        # These are merely proposed simplifications. Discharge them under
        # both path conditions, alongside equality of the entire second word.
        zeros = [calldata.var(4 + 32 * i + j) for i in range(12) for j in range(16)]
        require(all(v.ctx == a.ctx for v in zeros))
        solver = z3.SolverFor('QF_BV')
        solver.set(rlimit=8000000)
        solver.add(*ref.path, *cand.path, z3.Or([flag != other] + [v != 0 for v in zeros]))
        require(solver.check() == z3.unsat)
        bits = Bits({v.get_id() for v in zeros})
        return all(bits.bit(a, k) == bits.bit(b, k) for k in range(256))
    except (Unsupported, RecursionError, z3.Z3Exception):
        return False
