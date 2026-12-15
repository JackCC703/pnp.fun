"""Exact translation of quantifier-free bit-vector formulas into integer arithmetic.

Every rule is an identity on the unsigned value [[x]] in [0, 2^w) of a width-w
term, so the translated conjunction is equisatisfiable with the original. It
lets Z3's nonlinear integer engine prove modular-arithmetic identities
(re-associated MULMOD/ADDMOD chains, lazy reductions) that bit-blasting cannot.

Interval reasoning keeps the encoding small: a wrap `t mod 2^w` is emitted only
when the proven interval of t is not inside [0, 2^w). Intervals come from
variable widths, operator semantics and *top-level conjunct facts* of the form
`x < c`, `x <= c`, `x >= c`, `x > c`, `x == c` (bit-vector x, constant c). A fact
that is a conjunct holds in every model of the conjunction, so every
simplification it justifies preserves satisfiability exactly.

Packed lanes (solc's `shl`/`shr`/mask idioms): constant shifts are multiplication /
floor division by 2^c, a contiguous constant mask is `(x div 2^b) mod 2^n * 2^b`, and an
or / xor / add whose operands are bit-disjoint by known-bit analysis (bitcanon.KnownBits,
assignment-independent) is the plain integer sum, which then needs no wrap.

Terms without an exact arithmetic rule are kept as `BV2Int(term)` (exact by
definition), with each bit-vector variable linked to its integer twin.
"""
import math

import z3

from .bitcanon import KnownBits, disjoint
from .common import RatchetError


def _conjuncts(f, out):
    """Top-level conjuncts only: And, Not(Or), Not(Not). Never descends into Or/If."""
    stack = [f]
    while stack:
        cur = stack.pop()
        if z3.is_and(cur):
            stack.extend(reversed(cur.children()))
        elif z3.is_not(cur) and z3.is_or(cur.children()[0]):
            stack.extend(z3.Not(c) for c in reversed(cur.children()[0].children()))
        elif z3.is_not(cur) and z3.is_not(cur.children()[0]):
            stack.append(cur.children()[0].children()[0])
        else:
            out.append(cur)


class Lifter:
    def __init__(self):
        self.cache = {}
        self.raw = {}
        self.bounds = {}          # term id -> (lo, hi) of its integer value
        self.facts = {}           # bit-vector term id -> (lo, hi) from top-level conjuncts
        self.ints = {}            # bv var name -> (bv var, int var)
        self.fallback = set()
        self.definitions = []
        self.parts_memo = {}      # term id -> byte leaves (see byte_parts)
        self.words = {}           # byte-leaf key -> (int name, lo, hi)
        self.word_facts = {}      # byte-leaf key -> (lo, hi) from top-level conjunct facts
        self.kb = KnownBits()     # assignment-independent known-zero/one bits (packed lanes)
        self.keep_alive = []
        self.pending_word_facts = []
        self.name_bounds = {}     # concat! name id -> (lo, hi) of its definition

    # -- facts
    def add_facts(self, formula):
        items = []
        _conjuncts(formula, items)
        for f in items:
            neg = False
            g = f
            if z3.is_not(g):
                neg, g = True, g.children()[0]
            if not z3.is_app(g) or g.num_args() != 2 or not all(z3.is_bv(c) for c in g.children()):
                continue
            self._slot_fact(g, neg)
            k = g.decl().kind()
            a, b = g.children()
            # Normalise to (term, relation, constant) with relation in <, <=, >, >=, ==.
            if z3.is_bv_value(b) and not z3.is_bv_value(a):
                term, c, flip = a, b.as_long(), False
            elif z3.is_bv_value(a) and not z3.is_bv_value(b):
                term, c, flip = b, a.as_long(), True
            else:
                continue
            rel = {z3.Z3_OP_ULT: '<', z3.Z3_OP_ULEQ: '<=', z3.Z3_OP_UGT: '>', z3.Z3_OP_UGEQ: '>=', z3.Z3_OP_EQ: '=='}.get(k)
            if rel is None:
                continue
            if flip:
                rel = {'<': '>', '<=': '>=', '>': '<', '>=': '<=', '==': '=='}[rel]
            if neg:
                rel = {'<': '>=', '<=': '>', '>': '<=', '>=': '<', '==': None}[rel]
                if rel is None:
                    continue
            lo, hi = 0, (1 << term.size()) - 1
            if rel == '<':
                hi = c - 1
            elif rel == '<=':
                hi = c
            elif rel == '>':
                lo = c + 1
            elif rel == '>=':
                lo = c
            else:
                lo = hi = c
            old = self.facts.get(term.get_id(), (0, (1 << term.size()) - 1))
            self.facts[term.get_id()] = (max(old[0], lo), min(old[1], hi))
            self.keep_alive.append(term)
            inner = None
            if z3.is_app_of(term, z3.Z3_OP_ZERO_EXT):
                inner = term.arg(0)
            elif z3.is_app_of(term, z3.Z3_OP_CONCAT) and term.num_args() == 2 and z3.is_bv_value(term.arg(0)) \
                    and term.arg(0).as_long() == 0:
                inner = term.arg(1)
            if inner is not None and lo < (1 << inner.size()):
                # A zero-extension has the value of its operand: the fact bounds the operand too.
                old = self.facts.get(inner.get_id(), (0, (1 << inner.size()) - 1))
                self.facts[inner.get_id()] = (max(old[0], lo), min(old[1], hi, (1 << inner.size()) - 1))
                self.keep_alive.append(inner)
            if z3.is_app(term) and term.decl().kind() in (z3.Z3_OP_CONCAT, z3.Z3_OP_EXTRACT, z3.Z3_OP_ZERO_EXT):
                self.pending_word_facts.append((term, lo, hi))   # keyed once all facts are known

    def _slot_fact(self, g, neg):
        """Interval fact from a carry-isolated SWAR range test (one bit of `K + X`).

        Packed range checks test one bit per lane of `K + X` for a constant `K`:
        `falcon_checkCompactRange` adds `2^16 - q` to every 16-bit lane held in a 32-bit slot and
        requires bit 16 of each slot to stay clear. z3.simplify leaves the top-level conjunct
        `Not(Extract(i, i, K + X) == 1)`, which says nothing to the interval analysis although it
        bounds the lane exactly.

        Take a byte boundary `j < i` below which no carry can enter: `(K mod 2^j) + (X mod 2^j)
        < 2^j` for every value of X, checked on the possibly-one bits of X. With `Kw`, `Xw` the
        bits `[j, i)` of K and X, bit `i` of K clear and bit `i` of X known zero, bit `i` of the
        sum is the carry out of `Kw + Xw`: it is set iff `Xw >= 2^(i-j) - Kw`. The tested bit
        therefore bounds `Extract(i - 1, j, X)` exactly, for every such `j`; the fact is recorded
        for the `j` that spans the lane of X ending below bit `i` (and on its calldata word once
        all facts are known), like a top-level unsigned comparison with a constant.
        """
        if g.decl().kind() != z3.Z3_OP_EQ:
            return
        a, b = g.children()
        if z3.is_bv_value(a):
            a, b = b, a
        if not z3.is_bv_value(b) or a.size() != 1 or not z3.is_app_of(a, z3.Z3_OP_EXTRACT):
            return
        bit = b.as_long() ^ (1 if neg else 0)          # the value the conjunct gives the bit
        i = a.params()[0]
        t = a.arg(0)
        if not z3.is_app_of(t, z3.Z3_OP_BADD):
            return
        w = t.size()
        const, rest = 0, []
        for c in t.children():
            if z3.is_bv_value(c):
                const = (const + c.as_long()) % (1 << w)
            else:
                rest.append(c)
        if len(rest) != 1:
            return
        x = rest[0]
        maybe = ((1 << w) - 1) & ~self.kb(x)[0]         # bits of X that may be one
        if not i or (const >> i) & 1 or (maybe >> i) & 1:
            return

        def carry_free(j):                              # no carry can enter bit j of K + X
            low = (1 << j) - 1
            return (const & low) + (maybe & low) <= low

        j = 8 * ((i - 1) // 8)
        while not carry_free(j):                        # carry_free(0) holds
            j -= 8
        while j and (maybe >> (j - 8)) & 0xff and carry_free(j - 8):
            j -= 8                                      # the whole lane of X, not only its top bytes
        width = i - j
        kw = (const >> j) & ((1 << width) - 1)
        lo, hi = ((1 << width) - kw, (1 << width) - 1) if bit else (0, (1 << width) - 1 - kw)
        if lo > hi:                                     # bit set with a zero bias: no model, no fact
            return
        term = z3.Extract(i - 1, j, x)
        old = self.facts.get(term.get_id(), (0, (1 << width) - 1))
        self.facts[term.get_id()] = (max(old[0], lo), min(old[1], hi))
        self.keep_alive.append(term)
        self.pending_word_facts.append((term, lo, hi))

    def _finish_facts(self):
        """Word facts need byte_parts, which may consult facts (_decided): key them after all facts."""
        pending, self.pending_word_facts = self.pending_word_facts, []
        for term, lo, hi in pending:
            parts = self.byte_parts(term)
            if parts is not None and len(self._word_key(parts)[0]) > 1:
                wkey = self._word_key(parts)[1]
                old = self.word_facts.get(wkey, (0, (1 << term.size()) - 1))
                self.word_facts[wkey] = (max(old[0], lo), min(old[1], hi))

    def _decided(self, cond):
        """True / False if the top-level facts decide `cond` (an unsigned comparison of a term with a
        constant) in every model of the conjunction, else None."""
        if not z3.is_app(cond) or cond.num_args() != 2:
            return None
        k = cond.decl().kind()
        if k not in (z3.Z3_OP_ULEQ, z3.Z3_OP_ULT, z3.Z3_OP_UGEQ, z3.Z3_OP_UGT):
            return None
        a, b = cond.children()
        if z3.is_bv_value(b) and not z3.is_bv_value(a):
            term, c, swap = a, b.as_long(), False
        elif z3.is_bv_value(a) and not z3.is_bv_value(b):
            term, c, swap = b, a.as_long(), True
        else:
            return None
        lo, hi = self.facts.get(term.get_id(), (0, (1 << term.size()) - 1))
        if swap:                                   # c REL term  ->  term REL' c
            k = {z3.Z3_OP_ULEQ: z3.Z3_OP_UGEQ, z3.Z3_OP_ULT: z3.Z3_OP_UGT,
                 z3.Z3_OP_UGEQ: z3.Z3_OP_ULEQ, z3.Z3_OP_UGT: z3.Z3_OP_ULT}[k]
        if k == z3.Z3_OP_ULEQ:
            return True if hi <= c else False if lo > c else None
        if k == z3.Z3_OP_ULT:
            return True if hi < c else False if lo >= c else None
        if k == z3.Z3_OP_UGEQ:
            return True if lo >= c else False if hi < c else None
        return True if lo > c else False if hi <= c else None

    # -- helpers
    def var(self, e):
        name = e.decl().name()
        if name not in self.ints:
            self.ints[name] = (e, z3.Int(name + '!int', e.ctx))
        bv, iv = self.ints[name]
        if not bv.eq(e):
            raise RatchetError('Ambiguous bit-vector variable name in lifting: ' + name)
        return iv

    def side_conditions(self):
        out = list(self.definitions)
        for name, (bv, iv) in sorted(self.ints.items()):
            out.append(z3.And(iv >= 0, iv <= (1 << bv.size()) - 1))
            if name in self.fallback:
                out.append(iv == z3.BV2Int(bv))
        return out

    def B(self, e):
        self.T(e)
        return self.bounds[e.get_id()]

    @staticmethod
    def wrap(t, lo, hi, w):
        mod = 1 << w
        if 0 <= lo and hi < mod:
            return t, lo, hi
        return t % mod, 0, mod - 1

    def _one_bit_flags(self, ch):
        """(b, constant parts, Boolean bit-b values) if the operands vary in one common bit b, else None."""
        b, parts = None, []
        for c in ch:
            if z3.is_bv_value(c):
                parts.append((c.as_long(), None))
                continue
            if not z3.is_app_of(c, z3.Z3_OP_ITE):
                return None
            cond, x, y = c.children()
            if not (z3.is_bv_value(x) and z3.is_bv_value(y)):
                return None
            x, y = x.as_long(), y.as_long()
            d = x ^ y
            if d == 0:                                 # If(c, A, A) == A
                parts.append((x, None))
                continue
            if d & (d - 1) or (b is not None and d != 1 << b):
                return None
            b = d.bit_length() - 1
            parts.append((x & ~d, (cond, bool(x & d))))
        if b is None:
            return None
        rests, bits = [], []
        for v, flag in parts:
            if flag is None:
                rests.append(v & ~(1 << b))
                bits.append(z3.BoolVal(bool(v >> b & 1), ch[0].ctx))
            else:
                cond, one_when_true = flag
                rests.append(v)
                t = self.T(cond)
                bits.append(t if one_when_true else z3.Not(t))
        return b, rests, bits

    @staticmethod
    def _bit_is_one(d):
        """(x, b) if d is `Extract(b, b, x) == 1`, else None."""
        if not z3.is_eq(d):
            return None
        x, one = d.children()
        if z3.is_bv_value(x):
            x, one = one, x
        if not (z3.is_bv_value(one) and one.size() == 1 and one.as_long() == 1 and z3.is_app_of(x, z3.Z3_OP_EXTRACT)):
            return None
        high, low = x.params()
        return (x.arg(0), high) if high == low else None

    def _lane_range_tests(self, ds):
        """The disjuncts `ds` of one Or, translated, with each SWAR range test replaced by lane comparisons;
        None if there is none (the caller then translates as usual).

        A word-wide range test is `(w | (w + K)) & H != 0`, H the top bit of every L-bit lane. z3.simplify
        leaves it as bit tests: for lane j (bits [L*j, L*j + L) of w, value x_j, K's lane k_j)
            own_j: Extract(7, 7, top byte of lane j) == 1                    i.e. x_j >= 2^(L-1)
            sum_j: Extract(L*j + L - 1, L*j + L - 1, K' + w') == 1           (w', K': low bits of w and K)
        For lanes 0..n-1 of one word with every k_j <= 2^(L-1), and t_j = 2^(L-1) - k_j:
            Or_j (own_j or sum_j)  <=>  Or_j (x_j >= t_j).
        Proof. sum_j is bit L-1 of y_j mod 2^L, y_j = x_j + k_j + c_j, with the carries c_0 = 0 and
        c_(j+1) = [y_j >= 2^L]. While x_m < t_m for every m < j, y_m <= 2^(L-1) - 1 + c_m <= 2^(L-1) < 2^L,
        so c_j = 0 by induction. (<=) Take the lowest j with x_j >= t_j: c_j = 0. If x_j >= 2^(L-1), own_j
        holds; else y_j = x_j + k_j is in [2^(L-1), 2^(L-1) + k_j), inside [2^(L-1), 2^L), so sum_j holds.
        (=>) If every x_j < t_j (<= 2^(L-1)), no own_j holds, every carry is 0 and y_j < t_j + k_j =
        2^(L-1), so no sum_j holds. The equivalence is of the whole group, not lane by lane (a lane's sum
        bit can come from a carry), so a group is only rewritten when it is complete from lane 0 up: both
        tests of every lane present, the same bytes and the same K in every sum. Anything else (a missing
        own bit, k_j > 2^(L-1), lanes that do not start at bit 0, a third addend) is left as it is.
        """
        own, sums = {}, {}
        for i, d in enumerate(ds):
            hit = self._bit_is_one(d)
            if hit is None:
                continue
            x, b = hit
            if z3.is_app_of(x, z3.Z3_OP_BADD):
                if x.num_args() != 2 or (b + 1) % 8:
                    continue
                c, y = x.children()
                if z3.is_bv_value(y):
                    c, y = y, c
                parts = self.byte_parts(y) if z3.is_bv_value(c) and not z3.is_bv_value(y) else None
                if parts is not None and len(parts) * 8 == x.size() and not isinstance(parts[-1], int):
                    sums.setdefault(parts[-1].get_id(), {})[b] = (i, c.as_long(), parts)
            elif x.size() == 8 and b == 7:
                parts = self.byte_parts(x)
                if parts is not None and len(parts) == 1 and not isinstance(parts[0], int):
                    own[parts[0].get_id()] = i
        used, conds = set(), []
        for group in sums.values():
            width = min(group) + 1                     # lane width L, a multiple of 8
            nb, half = width // 8, 1 << (width - 1)
            lanes = []                                 # (byte key, k_j, bytes) of lanes 0.. so far
            for j in range(len(group)):
                hit = group.get(width * (j + 1) - 1)
                if hit is None:
                    break
                i, c, parts = hit
                n = len(parts)
                cur = []
                for m in range(j + 1):
                    lane = parts[n - (m + 1) * nb: n - m * nb]
                    key = tuple(('c', p) if isinstance(p, int) else ('s', p.get_id()) for p in lane)
                    cur.append((key, (c >> (width * m)) & (2 * half - 1), lane))
                top = cur[j][2][0]
                if (any(a[:2] != b[:2] for a, b in zip(cur, lanes)) or cur[j][1] > half
                        or isinstance(top, int) or top.get_id() not in own):
                    break
                lanes.append(cur[j])
                used.update((i, own[top.get_id()]))
            for _, kj, lane in lanes:
                value = self.bytes_value(list(lane), ds[0].ctx)[0]
                conds.append(value >= half - kj)
        if not conds:
            return None
        return [self.T(d) for i, d in enumerate(ds) if i not in used] + conds

    def _fallback(self, e):
        stack, seen = [e], set()
        while stack:
            x = stack.pop()
            if x.get_id() in seen:
                continue
            seen.add(x.get_id())
            if z3.is_const(x) and x.decl().kind() == z3.Z3_OP_UNINTERPRETED:
                self.var(x)
                self.fallback.add(x.decl().name())
            stack.extend(x.children())
        return z3.BV2Int(e), 0, (1 << e.size()) - 1

    # -- translation
    def R(self, e):
        """Congruent representative: (t, lo, hi) with t == [[e]] (mod 2^w) and lo <= t <= hi."""
        key = e.get_id()
        hit = self.raw.get(key)
        if hit is not None:
            return hit
        t, lo, hi = self._bv(e)
        mod = 1 << e.size()
        if 0 <= lo and hi < mod:          # t is the exact value: facts may tighten it
            flo, fhi = self.facts.get(key, (lo, hi))
            if max(lo, flo) <= min(hi, fhi):
                lo, hi = max(lo, flo), min(hi, fhi)
        self.raw[key] = (t, lo, hi)
        return t, lo, hi

    def T(self, e):
        """Exact integer value [[e]] of a bit-vector term, or the translated Boolean."""
        if self.pending_word_facts:
            self._finish_facts()
        key = e.get_id()
        hit = self.cache.get(key)
        if hit is not None:
            return hit
        if z3.is_bool(e):
            out = self._bool(e)
        else:
            t, lo, hi = self.R(e)
            mod = 1 << e.size()
            if 0 <= lo and hi < mod:
                out, blo, bhi = t, lo, hi
            else:
                out, blo, bhi = t % mod, 0, mod - 1
                flo, fhi = self.facts.get(key, (blo, bhi))
                if max(blo, flo) <= min(bhi, fhi):
                    blo, bhi = max(blo, flo), min(bhi, fhi)
            self.bounds[key] = (blo, bhi)
        self.cache[key] = out
        return out

    def _bool(self, e):
        k = e.decl().kind()
        ch = e.children()
        if k == z3.Z3_OP_TRUE:
            return z3.BoolVal(True, e.ctx)
        if k == z3.Z3_OP_FALSE:
            return z3.BoolVal(False, e.ctx)
        if k == z3.Z3_OP_AND:
            # And(.., Not(Or(d..)), Not(d), ..): z3.simplify leaves a masked word test `w & H == 0` as one
            # negated Or per bit of H, so the lanes of one SWAR range test are spread over the conjuncts.
            rest, ds = [], []
            for c in ch:
                if z3.is_not(c):
                    ds.extend(c.arg(0).children() if z3.is_or(c.arg(0)) else [c.arg(0)])
                else:
                    rest.append(c)
            lanes = self._lane_range_tests(ds)
            if lanes is not None:
                return z3.And([self.T(c) for c in rest] + [z3.Not(z3.Or(lanes))])
            return z3.And([self.T(c) for c in ch])
        if k == z3.Z3_OP_OR:
            lanes = self._lane_range_tests(ch)
            return z3.Or(lanes if lanes is not None else [self.T(c) for c in ch])
        if k == z3.Z3_OP_NOT:
            return z3.Not(self.T(ch[0]))
        if k == z3.Z3_OP_XOR:
            return z3.Xor(self.T(ch[0]), self.T(ch[1]))
        if k == z3.Z3_OP_IMPLIES:
            return z3.Implies(self.T(ch[0]), self.T(ch[1]))
        if k == z3.Z3_OP_ITE:
            return z3.If(self.T(ch[0]), self.T(ch[1]), self.T(ch[2]))
        if k == z3.Z3_OP_EQ:
            return self.T(ch[0]) == self.T(ch[1])
        if k == z3.Z3_OP_DISTINCT:
            return z3.Distinct([self.T(c) for c in ch])
        if k in (z3.Z3_OP_ULEQ, z3.Z3_OP_ULT, z3.Z3_OP_UGEQ, z3.Z3_OP_UGT):
            a, b = self.T(ch[0]), self.T(ch[1])
            return {z3.Z3_OP_ULEQ: a <= b, z3.Z3_OP_ULT: a < b, z3.Z3_OP_UGEQ: a >= b, z3.Z3_OP_UGT: a > b}[k]
        if k in (z3.Z3_OP_SLEQ, z3.Z3_OP_SLT, z3.Z3_OP_SGEQ, z3.Z3_OP_SGT):
            w = ch[0].size()
            a, b = self._signed(self.T(ch[0]), w), self._signed(self.T(ch[1]), w)
            return {z3.Z3_OP_SLEQ: a <= b, z3.Z3_OP_SLT: a < b, z3.Z3_OP_SGEQ: a >= b, z3.Z3_OP_SGT: a > b}[k]
        raise RatchetError('Unsupported Boolean operator in lifting: ' + e.decl().name())

    def _bv(self, e):
        """Return (int term, lo, hi) with lo <= [[e]] <= hi in every model satisfying the facts."""
        if not z3.is_bv(e):
            raise RatchetError('Unsupported sort in lifting: ' + str(e.sort()))
        k = e.decl().kind()
        ch = e.children()
        w = e.size()
        mod = 1 << w
        if z3.is_bv_value(e):
            v = e.as_long()
            return z3.IntVal(v, e.ctx), v, v
        if z3.is_const(e) and k == z3.Z3_OP_UNINTERPRETED:
            return self.var(e), 0, mod - 1
        # Ring operations mod 2^w consume and produce congruent representatives; the
        # wrap is applied once, by T(), only where an exact value is needed.
        if k == z3.Z3_OP_BADD and not disjoint([self.kb(c)[0] for c in ch], mod - 1):
            parts = [self.R(c) for c in ch]
            acc = parts[0][0] if len(parts) == 1 else z3.Sum([t for t, _, _ in parts])
            return acc, sum(p[1] for p in parts), sum(p[2] for p in parts)
        if k == z3.Z3_OP_BMUL:
            def factor(c):
                if z3.is_bv_value(c):
                    v = c.as_long()
                    v = v - mod if v >= mod // 2 else v      # signed representative, same residue
                    return z3.IntVal(v, e.ctx), v, v
                return self.R(c)
            acc, lo, hi = factor(ch[0])
            for c in ch[1:]:
                t, clo, chi = factor(c)
                acc = acc * t
                corners = [lo * clo, lo * chi, hi * clo, hi * chi]
                lo, hi = min(corners), max(corners)
            return acc, lo, hi
        if k == z3.Z3_OP_BSUB:
            (a, alo, ahi), (b, blo, bhi) = self.R(ch[0]), self.R(ch[1])
            return a - b, alo - bhi, ahi - blo
        if k == z3.Z3_OP_BNEG:
            t, lo, hi = self.R(ch[0])
            return -t, -hi, -lo
        if k == z3.Z3_OP_BNOT:
            t = self.T(ch[0])
            lo, hi = self.B(ch[0])
            return (mod - 1) - t, mod - 1 - hi, mod - 1 - lo
        if k == z3.Z3_OP_BUDIV:
            a, b = self.T(ch[0]), self.T(ch[1])
            return z3.If(b == 0, mod - 1, a / b), 0, mod - 1
        if k == z3.Z3_OP_BUREM:
            a, b = self.T(ch[0]), self.T(ch[1])
            alo, ahi = self.B(ch[0])
            blo, bhi = self.B(ch[1])
            if blo > 0:
                return a % b, 0, min(ahi, bhi - 1)
            return z3.If(b == 0, a, a % b), 0, ahi
        if k in (z3.Z3_OP_BUDIV_I, z3.Z3_OP_BUREM_I) and z3.is_bv_value(ch[1]) and ch[1].as_long() != 0:
            a, b = self.T(ch[0]), ch[1].as_long()
            alo, ahi = self.B(ch[0])
            if k == z3.Z3_OP_BUDIV_I:
                return a / b, alo // b, ahi // b
            return a % b, 0, min(ahi, b - 1)
        if k in (z3.Z3_OP_CONCAT, z3.Z3_OP_EXTRACT, z3.Z3_OP_ZERO_EXT):
            parts = self.byte_parts(e)
            if parts is not None:
                return self.bytes_value(parts, e.ctx)
        if k == z3.Z3_OP_CONCAT and z3.is_bv_value(ch[0]) and ch[0].as_long() == 0:
            # Concat(0, x) == ZeroExt(x) (z3.simplify's form of a zero-extension): the value of
            # x itself, so modular structure inside x stays visible to normalize_mod.
            rest = ch[1:]
            inner = rest[0] if len(rest) == 1 else z3.Concat(*rest)
            return (self.T(inner),) + self.B(inner)
        if k == z3.Z3_OP_CONCAT:
            # Name the word: V = sum(parts * 2^k) is a linear definition, so products of
            # words stay products of atoms instead of expanding into byte polynomials.
            acc = self.T(ch[0])
            lo, hi = self.B(ch[0])
            for c in ch[1:]:
                acc = acc * (1 << c.size()) + self.T(c)
                clo, chi = self.B(c)
                lo, hi = lo * (1 << c.size()) + clo, hi * (1 << c.size()) + chi
            name = z3.Int('concat!%d' % e.get_id(), e.ctx)
            self.definitions.append(name == acc)
            self.name_bounds[name.get_id()] = (lo, hi)
            return name, lo, hi
        if k == z3.Z3_OP_EXTRACT:
            high, low = e.params()
            if low == 0:                      # depends only on the operand mod 2^(high+1)
                t, lo, hi = self.R(ch[0])
                return self.wrap(t, lo, hi, high + 1)
            t = self.T(ch[0])
            lo, hi = self.B(ch[0])
            if low:
                t, lo, hi = t / (1 << low), lo // (1 << low), hi // (1 << low)
            return self.wrap(t, lo, hi, high - low + 1)
        if k == z3.Z3_OP_ZERO_EXT:
            t = self.T(ch[0])
            return (t,) + self.B(ch[0])
        if k == z3.Z3_OP_SIGN_EXT:
            inner = ch[0].size()
            x = self.T(ch[0])
            return z3.If(x >= (1 << (inner - 1)), x + (mod - (1 << inner)), x), 0, mod - 1
        if k == z3.Z3_OP_ITE:
            c, a, b = self.T(ch[0]), self.T(ch[1]), self.T(ch[2])
            (alo, ahi), (blo, bhi) = self.B(ch[1]), self.B(ch[2])
            return z3.If(c, a, b), min(alo, blo), max(ahi, bhi)
        if k == z3.Z3_OP_BSHL and z3.is_bv_value(ch[1]):
            s = ch[1].as_long()
            if s >= w:
                return z3.IntVal(0, e.ctx), 0, 0
            t = self.T(ch[0])
            lo, hi = self.B(ch[0])
            return self.wrap(t * (1 << s), lo << s, hi << s, w)
        if k == z3.Z3_OP_BLSHR and z3.is_bv_value(ch[1]):
            s = ch[1].as_long()
            if s >= w:
                return z3.IntVal(0, e.ctx), 0, 0
            t = self.T(ch[0])
            lo, hi = self.B(ch[0])
            return t / (1 << s), lo >> s, hi >> s
        if k == z3.Z3_OP_BAND and len(ch) == 2:
            for x, c in ((ch[0], ch[1]), (ch[1], ch[0])):
                if z3.is_bv_value(c):
                    m = c.as_long()
                    if m & (m + 1) == 0:                       # low mask 2^j - 1
                        t = self.T(x)
                        lo, hi = self.B(x)
                        if 0 <= lo and hi <= m:
                            return t, lo, hi
                        return t % (m + 1), 0, m
                    low = (mod - 1) ^ m
                    if low & (low + 1) == 0:                   # clears the low j bits
                        t = self.T(x)
                        return t - t % (low + 1), 0, self.B(x)[1]
                    if m:
                        b = (m & -m).bit_length() - 1          # lowest set bit
                        run = m >> b
                        if run & (run + 1) == 0:               # one contiguous run of ones, bits [b, b+n)
                            n = run.bit_length()
                            t = self.T(x)
                            return (t / (1 << b)) % (1 << n) * (1 << b), 0, m
        if k in (z3.Z3_OP_BAND, z3.Z3_OP_BOR, z3.Z3_OP_BXOR):
            flags = self._one_bit_flags(ch)
            if flags is not None:
                # Every operand is a constant or If(c, A, B) with constants A, B that differ in the
                # same single bit 2^b: the other bits are constants (combined bitwise), bit b is a
                # Boolean combination of the conditions. Covers 0/1 flags and NOT-flags
                # If(c, 2^w - 2, 2^w - 1) as left by z3.simplify for and(iszero(..), iszero(..)).
                b, rests, bits = flags
                rest = rests[0]
                for r in rests[1:]:
                    rest = rest & r if k == z3.Z3_OP_BAND else rest | r if k == z3.Z3_OP_BOR else rest ^ r
                combine = {z3.Z3_OP_BAND: z3.And, z3.Z3_OP_BOR: z3.Or}.get(k)
                if combine is not None:
                    cond = combine(bits)
                else:
                    cond = bits[0]
                    for f in bits[1:]:
                        cond = z3.Xor(cond, f)
                flag = z3.If(cond, z3.IntVal(1, e.ctx), z3.IntVal(0, e.ctx))
                if rest == 0 and b == 0:
                    return flag, 0, 1
                return z3.IntVal(rest, e.ctx) + flag * (1 << b), rest, rest + (1 << b)
        if k in (z3.Z3_OP_BOR, z3.Z3_OP_BXOR, z3.Z3_OP_BADD) and disjoint([self.kb(c)[0] for c in ch], mod - 1):
            # Packed lanes: no bit may be one in two operands, so or == xor == add, without carry
            # or wrap (the sum equals the bitwise or, which is below 2^w).
            ts, lo, hi = [], 0, 0
            for c in ch:
                ts.append(self.T(c))
                clo, chi = self.B(c)
                lo, hi = lo + clo, hi + chi
            return (ts[0] if len(ts) == 1 else z3.Sum(ts)), lo, min(hi, mod - 1)
        return self._fallback(e)

    def byte_parts(self, e):
        """The big-endian 8-bit leaves of a byte-aligned Concat/Extract/ZeroExt tree, or None.

        Different but equal shapes of one word (Concat(0, bytes) from a zero-extension,
        nested Concat, byte-aligned Extract of a Concat) flatten to the same leaf list, so
        each calldata word gets one integer name and keeps its interval facts.
        """
        key = e.get_id()
        if key in self.parts_memo:
            return self.parts_memo[key][1]
        out = None
        k = e.decl().kind() if z3.is_app(e) else None
        if z3.is_bv_value(e):
            if e.size() % 8 == 0:
                out = list(e.as_long().to_bytes(e.size() // 8, 'big'))
        elif k == z3.Z3_OP_CONCAT:
            out = []
            for c in e.children():
                sub = self.byte_parts(c)
                if sub is None:
                    out = None
                    break
                out += sub
        elif k == z3.Z3_OP_ZERO_EXT:
            sub = self.byte_parts(e.arg(0))
            if sub is not None and e.params()[0] % 8 == 0:
                out = [0] * (e.params()[0] // 8) + sub
        elif k == z3.Z3_OP_EXTRACT:
            high, low = e.params()
            sub = self.byte_parts(e.arg(0))
            if sub is not None and (high + 1) % 8 == 0 and low % 8 == 0:
                n = len(sub)
                out = sub[n - (high + 1) // 8: n - low // 8]
        elif z3.is_app_of(e, z3.Z3_OP_ITE) and e.size() % 8 == 0 and self._decided(e.arg(0)) is not None:
            # A byte guarded by a condition the top-level facts decide (calldata past a length the
            # path already bounds: If(ULE(cds, k), 0, cd_k) with cds > k) is the taken branch.
            out = self.byte_parts(e.arg(1) if self._decided(e.arg(0)) else e.arg(2))
        elif z3.is_bv(e) and e.size() == 8:
            out = [e]                                  # an opaque byte leaf (variable, If, ...)
        self.parts_memo[key] = (e, out)                # keep e alive so its id is not reused
        return out

    @staticmethod
    def _word_key(parts):
        while parts and isinstance(parts[0], int) and parts[0] == 0:
            parts = parts[1:]
        return parts, tuple(('c', p) if isinstance(p, int) else ('s', p.get_id()) for p in parts)

    def bytes_value(self, parts, ctx):
        """(int term, lo, hi) for the big-endian byte list `parts` (ints or 8-bit terms)."""
        parts, key = self._word_key(parts)
        if not parts:
            return z3.IntVal(0, ctx), 0, 0
        if len(parts) == 1:
            p = parts[0]
            if isinstance(p, int):
                return z3.IntVal(p, ctx), p, p
            return (self.T(p),) + self.B(p)
        hit = self.words.get(key)
        if hit is not None:
            return hit
        acc, lo, hi = z3.IntVal(0, ctx), 0, 0
        for p in parts:
            if isinstance(p, int):
                acc, lo, hi = acc * 256 + p, lo * 256 + p, hi * 256 + p
            else:
                plo, phi = self.B(p)
                acc, lo, hi = acc * 256 + self.T(p), lo * 256 + plo, hi * 256 + phi
        flo, fhi = self.word_facts.get(key, (lo, hi))      # facts stated on any shape of this word
        lo, hi = max(lo, flo), min(hi, fhi)
        name = z3.Int('word!%d' % len(self.words), ctx)
        self.definitions.append(name == acc)
        self.words[key] = (name, lo, hi)
        return name, lo, hi

    def expansions(self):
        """name id -> exact expansion of each named word, for ModNormalizer, plus chunk bounds.

        Two programs may load the same calldata bytes in different chunks (one 4-byte word
        versus two 2-byte words). Inside a residue, a named word may be replaced by anything
        equal to it, so every word is written over the coarsest byte runs ("chunks") that no
        word boundary splits: a chunk that is itself a word keeps that word's name; a new
        chunk gets a fresh name `chunk!k` and its exact definition `chunk!k == sum(byte*256^i)`
        is appended to `self.definitions` (a conservative extension: it only names a value).
        When both programs chunk alike, no word is expanded at all. `concat!` names expand to
        their own definitions. Returns (expansions, bounds of the new chunk names).
        """
        out, bounds = {}, {}
        pred, succ = {}, {}
        for key in self.words:
            for i, (kind, x) in enumerate(key):
                if kind != 's':
                    continue                           # a constant byte is a boundary
                before = key[i - 1][1] if i and key[i - 1][0] == 's' else None
                after = key[i + 1][1] if i + 1 < len(key) and key[i + 1][0] == 's' else None
                pred.setdefault(x, set()).add(before)
                succ.setdefault(x, set()).add(after)

        def joined(p, x):                              # x always directly follows p, p always precedes x
            return pred[x] == {p} and succ[p] == {x}
        names = {}
        for key, (name, _, _) in self.words.items():
            if all(kind == 's' for kind, _ in key):
                names[tuple(x for _, x in key)] = name
        byte_terms = {}
        for e, parts in self.parts_memo.values():
            for p in parts or ():
                if not isinstance(p, int):
                    byte_terms[p.get_id()] = p
        chunk_names = {}
        for key, (name, _, _) in self.words.items():
            pieces, cur = [], None                     # pieces: ('s', [leaf ids]) / ('c', byte)
            for kind, x in key:
                if kind == 's' and cur is not None and joined(cur[-1], x):
                    cur.append(x)
                    continue
                if kind == 's':
                    cur = [x]
                    pieces.append(('s', cur))
                else:
                    cur = None
                    pieces.append(('c', x))
            if len(pieces) == 1 and pieces[0][0] == 's':
                continue                               # the word is one chunk: keep its name
            ctx = name.ctx
            terms, shift, const = [], 0, 0
            for kind, piece in reversed(pieces):
                if kind == 'c':
                    const += piece << shift
                    shift += 8
                    continue
                t = tuple(piece)
                if t in names:
                    atom = names[t]
                elif len(t) == 1:
                    atom = self.T(byte_terms[t[0]])
                else:
                    atom = chunk_names.get(t)
                    if atom is None:
                        atom = z3.Int('chunk!%d' % len(chunk_names), ctx)
                        val = z3.IntVal(0, ctx)
                        for x in t:
                            val = val * 256 + self.T(byte_terms[x])
                        self.definitions.append(atom == val)
                        chunk_names[t] = atom
                        bounds[atom.get_id()] = (0, (1 << (8 * len(t))) - 1)
                terms.append(atom if shift == 0 else atom * (1 << shift))
                shift += 8 * len(t)
            if const:
                terms.append(z3.IntVal(const, ctx))
            out[name.get_id()] = terms[0] if len(terms) == 1 else z3.Sum(terms)
            self.keep_alive.append(out[name.get_id()])
        for d in self.definitions:
            n = d.arg(0)
            if n.decl().name().startswith('concat!'):
                out[n.get_id()] = d.arg(1)
        for name, lo, hi in self.words.values():
            bounds[name.get_id()] = (lo, hi)          # byte ranges and top-level facts: implied
        bounds.update(self.name_bounds)
        return out, bounds

    @staticmethod
    def _signed(x, w):
        return z3.If(x >= (1 << (w - 1)), x - (1 << w), x)


MAX_MONOMIALS = 65536
MAX_DEGREE = 64            # per monomial: squaring chains would otherwise double it each step
MAX_POLY_DEPTH = 128       # safe Python recursion bound inside polynomial expansion


class _TooBig(Exception):
    pass


class _TooDeep(_TooBig):
    """Nesting beyond MAX_POLY_DEPTH: a property of the call stack, never cached."""


class _OverBudget(Exception):
    """More than MAX_TOTAL_MONOMIALS stored: restart normalization with linear products."""


MAX_TOTAL_MONOMIALS = 4_000_000   # whole-formula expansion budget before the linear-products cut
LINEAR_EXPAND_LIMIT = 64          # in the cut, products expanding to at most this many monomials are distributed


class ModNormalizer:
    """Canonical forms for integer `X mod q` terms, q a positive integer constant.

    For integers and q > 0 (Z3's `mod` is Euclidean, so `Y mod q` is in [0, q)):
        (Y mod q) == Y (mod q), and +, -, * respect congruence mod q.
    Hence inside the ring expression X of an outer `X mod q`, every sub-term
    `Y mod q` (the same q) may be replaced by Y, and every integer coefficient
    may be reduced mod q, without changing the value of `X mod q` in ANY model.
    The rewritten conjunction is therefore equivalent (same models), not merely
    equisatisfiable. X is expanded into a polynomial over atoms with monomials
    ordered by atom id, so ring-equal residues get the identical (hash-consed)
    AST: re-associated, lazily reduced or re-ordered modular arithmetic then
    compares syntactically. Atoms are any other sub-terms (variables, div, other
    moduli, If, BV2Int), themselves normalized recursively. Expansion beyond
    MAX_MONOMIALS monomials, MAX_DEGREE factors per monomial, or MAX_POLY_DEPTH
    nesting leaves the term in its original form (still exact).
    """

    def __init__(self, linear=False, budget=None):
        self.memo = {}
        self.polys = {}
        self.keep = []
        self._poly_depth = 0
        self.linear = linear          # linear-products cut (see _poly)
        self.prod_res = {}            # product atom id -> its sorted factor residues
        self.budget = budget          # total stored monomials before _OverBudget (None: unlimited)
        self.spent = 0

    def norm(self, root):
        key = root.get_id()
        hit = self.memo.get(key)
        if hit is not None:
            return hit
        stack = [(root, False)]
        while stack:
            e, ready = stack.pop()
            ek = e.get_id()
            if ek in self.memo:
                continue
            if not z3.is_app(e) or e.num_args() == 0 or not (z3.is_int(e) or z3.is_bool(e)):
                self.memo[ek] = self.rep(e) if self.rhs and ek in self.rhs else e
                self.keep.append(e)
                continue
            k = e.decl().kind()
            if not ready and k == z3.Z3_OP_MOD and z3.is_int_value(e.arg(1)) and e.arg(1).as_long() > 0:
                q = e.arg(1).as_long()
                try:
                    poly = self.poly(e.arg(0), q)
                except _TooBig:
                    pass
                else:
                    self.memo[ek] = self.build(poly, q, e.ctx) % q
                    self.keep.append(e)
                    continue
            if (not ready and k == z3.Z3_OP_IDIV and self.defs is not None and z3.is_int_value(e.arg(1))
                    and e.arg(1).as_long() > 1):
                # `Y div c` anywhere (not only inside a residue): the exact quotient when the
                # remainder part of Y provably stays in one window (lane_split); e.g. the
                # zero high slices of a residue below 2^32 in a packed xor of lanes.
                split = self.lane_split(e.arg(0), e.arg(1).as_long())
                if split is not None:
                    self.memo[ek] = self.build(split[0], None, e.ctx)
                    self.keep.append(e)
                    continue
            ch = e.children()
            if not ready:
                todo = [c for c in ch if c.get_id() not in self.memo]
                if todo:
                    stack.append((e, True))
                    for c in reversed(todo):
                        stack.append((c, False))
                    continue
            kids = [self.memo[c.get_id()] for c in ch]
            if all(a.eq(b) for a, b in zip(kids, ch)) and k != z3.Z3_OP_MUL:
                out = e
            elif k == z3.Z3_OP_ADD:
                out = z3.Sum(kids)
            elif k == z3.Z3_OP_MUL:
                out = z3.Product(sorted(kids, key=lambda t: t.get_id()))   # commutative: one order
            elif k == z3.Z3_OP_AND:
                out = z3.And(kids)
            elif k == z3.Z3_OP_OR:
                out = z3.Or(kids)
            elif k == z3.Z3_OP_DISTINCT:
                out = z3.Distinct(kids)
            else:
                out = e.decl()(*kids)
            self.memo[ek] = out
            self.keep.append(e)
        return self.memo[key]

    def rep(self, name):
        """One representative per class of defined names with identical normalized definitions.

        `a == A` and `b == B` are conjuncts; if norm(A) and norm(B) are the same AST then
        a == b in every model, so b may be replaced by a everywhere (b's own definition then
        restates a's). Two programs that build the same packed word through different terms
        then share one name, and terms over it compare syntactically."""
        hit = self.reps.get(name.get_id())
        if hit is not None:
            return hit
        r = self.norm(self.rhs[name.get_id()])
        self.keep.append(r)
        out = self.byrhs.setdefault(r.get_id(), name)
        self.reps[name.get_id()] = out
        return out

    def atom(self, e):
        a = self.norm(e)
        self.keep.append(a)
        return {(a.get_id(),): 1}, a

    def poly(self, e, q):
        """Polynomial of e reduced mod q: {monomial (sorted atom ids): coefficient in [1, q)}.

        q None: the exact integer polynomial (coefficients in Z, nothing reduced).
        """
        key = (e.get_id(), q)
        hit = self.polys.get(key)
        if hit is not None:
            if hit[0] is None:
                raise _TooBig()                        # known too big: fail fast
            return hit[0]
        if self._poly_depth >= MAX_POLY_DEPTH:
            raise _TooDeep()
        self._poly_depth += 1
        try:
            out = self._poly(e, q)
        except _TooDeep:
            raise
        except _TooBig:
            self.polys[key] = (None, e)
            raise
        finally:
            self._poly_depth -= 1
        if len(out) > MAX_MONOMIALS:
            self.polys[key] = (None, e)
            raise _TooBig()
        self.polys[key] = (out, e)
        self.spent += len(out)
        if self.budget is not None and self.spent > self.budget:
            raise _OverBudget()
        return out

    @staticmethod
    def _red(v, q):
        return v if q is None else v % q

    def _poly(self, e, q):
        red = self._red
        if z3.is_int_value(e):
            v = red(e.as_long(), q)
            return {(): v} if v else {}
        k = e.decl().kind() if z3.is_app(e) else None
        if k == z3.Z3_OP_ADD:
            acc = {}
            for c in e.children():
                for m, v in self.poly(c, q).items():
                    acc[m] = red(acc.get(m, 0) + v, q)
            return {m: v for m, v in acc.items() if v}
        if k == z3.Z3_OP_SUB:
            acc = dict(self.poly(e.arg(0), q))
            for c in e.children()[1:]:
                for m, v in self.poly(c, q).items():
                    acc[m] = red(acc.get(m, 0) - v, q)
            return {m: v for m, v in acc.items() if v}
        if k == z3.Z3_OP_UMINUS:
            return {m: red(-v, q) for m, v in self.poly(e.arg(0), q).items()}
        if k == z3.Z3_OP_MUL and self.linear:
            # Linear-products cut: inside residue q a product only depends on its factors mod q,
            # so x*y == (x mod q)*(y mod q) (mod q). Non-constant factors are replaced by their
            # canonical residue terms and the product of those (sorted) is one exact atom; only
            # constant factors scale it. Exact contexts (q None) keep products unexpanded.
            if q is None:
                raise _TooBig()
            coef, factors = 1, []
            for c in e.children():
                f = self.poly(c, q)
                if not f:
                    return {}
                if list(f) == [()]:
                    coef = coef * f[()] % q
                else:
                    factors.append(f)
            if not factors:
                return {(): coef} if coef else {}
            if len(factors) == 1:
                return {m: v * coef % q for m, v in factors[0].items() if v * coef % q}
            size = 1
            for f in factors:
                size *= len(f)
            if size <= LINEAR_EXPAND_LIMIT:          # small products are still distributed
                acc = {(): coef}
                for f in factors:
                    nxt = {}
                    for m1, v1 in acc.items():
                        for m2, v2 in f.items():
                            if len(m1) + len(m2) > MAX_DEGREE:
                                raise _TooBig()
                            m = tuple(sorted(m1 + m2))
                            nxt[m] = (nxt.get(m, 0) + v1 * v2) % q
                    acc = {m: v for m, v in nxt.items() if v}
                return acc
            residues = []
            for f in factors:
                lead = f[min(f)]                       # monic factors: scalars move into coef
                if lead != 1 and math.gcd(lead, q) == 1:
                    inv = pow(lead, -1, q)
                    f = {m: v * inv % q for m, v in f.items()}
                    coef = coef * lead % q
                if len(f) == 1 and f.get(next(iter(f))) == 1 and len(next(iter(f))) == 1 \
                        and next(iter(f))[0] in self.prod_res:
                    residues.extend(self.prod_res[next(iter(f))[0]])     # flatten nested products
                else:
                    residues.append(self.build(f, q, e.ctx) % q)
            residues.sort(key=lambda t: t.get_id())
            prod = z3.Product(residues)
            self.keep.append(prod)
            self.atoms[prod.get_id()] = prod
            self.prod_res[prod.get_id()] = residues
            return {(prod.get_id(),): coef} if coef else {}
        if k == z3.Z3_OP_MUL:
            acc = {(): 1}
            for c in e.children():
                factor = self.poly(c, q)
                if len(acc) * len(factor) > MAX_MONOMIALS:
                    raise _TooBig()
                nxt = {}
                for m1, v1 in acc.items():
                    for m2, v2 in factor.items():
                        if len(m1) + len(m2) > MAX_DEGREE:
                            raise _TooBig()
                        m = tuple(sorted(m1 + m2))
                        nxt[m] = red(nxt.get(m, 0) + v1 * v2, q)
                acc = {m: v for m, v in nxt.items() if v}
            return acc
        if q is not None and k == z3.Z3_OP_MOD and z3.is_int_value(e.arg(1)) and e.arg(1).as_long() > 0 \
                and e.arg(1).as_long() % q == 0:
            # (Y mod c) == Y - c*floor(Y/c) == Y (mod q) whenever q divides c (c == q included):
            # e.g. a 2^256 wrap inside a 2^16 lane mask. If Y's expansion is too big, the residue
            # itself stays one (exact) atom, so the enclosing polynomial is still canonical.
            try:
                return self.poly(e.arg(0), q)
            except _TooDeep:
                raise
            except _TooBig:
                pass
            p, a = self.atom(e)
            self.atoms[a.get_id()] = a
            return p
        if self.defs is not None and z3.is_const(e) and e.get_id() in self.defs:
            # A named word (`word!k == sum(byte * 256^i)`, `concat!k == ...`) is equal to its
            # definition in every model of the conjunction (the definition is a conjunct), so
            # it may be expanded inside a polynomial: ring-equal residues computed from
            # differently chunked loads (2-byte vs 4-byte calldata words) then share atoms.
            return self.poly(self.defs[e.get_id()], q)
        if (q is not None and k == z3.Z3_OP_IDIV and self.defs is not None and z3.is_int_value(e.arg(1))
                and e.arg(1).as_long() > 1 and math.gcd(e.arg(1).as_long(), q) == 1):
            # Exact division (Montgomery REDC and friends): if A's polynomial mod R is zero, R divides
            # A for every integer assignment, so A div R == A / R and, R being invertible mod q,
            # A div R == A * R^-1 (mod q).
            r = e.arg(1).as_long()
            try:
                exact = not self.poly(e.arg(0), r)
            except _TooBig:
                exact = False
            if exact:
                inv = pow(r, -1, q)
                return {m: v * inv % q for m, v in self.poly(e.arg(0), q).items() if v * inv % q}
        if k in (z3.Z3_OP_IDIV, z3.Z3_OP_MOD) and self.defs is not None and z3.is_int_value(e.arg(1)):
            c = e.arg(1).as_long()
            if c > 1 and (k == z3.Z3_OP_IDIV or c & (c - 1) == 0):
                split = self.lane_split(e.arg(0), c)
                if split is not None:
                    part = split[0] if k == z3.Z3_OP_IDIV else split[1]
                    return self._reduce_exact(part, q)
        p, a = self.atom(e)
        self.atoms[a.get_id()] = a
        return p

    def _reduce_exact(self, part, q):
        """An exact polynomial read in the residue context q: coefficients reduced, and every atom
        `Y mod c` with q | c replaced by Y's residue polynomial (the same congruence as in _poly)."""
        if q is None:
            return dict(part)
        acc = {}
        for m, v in part.items():
            term = {(): v % q}
            for i in m:
                a = self.atoms[i]
                if (z3.is_app_of(a, z3.Z3_OP_MOD) and z3.is_int_value(a.arg(1)) and a.arg(1).as_long() > 0
                        and a.arg(1).as_long() % q == 0):
                    f = self.poly(a.arg(0), q)
                else:
                    f = {(i,): 1}
                if len(term) * len(f) > MAX_MONOMIALS:
                    raise _TooBig()
                nxt = {}
                for m1, v1 in term.items():
                    for m2, v2 in f.items():
                        if len(m1) + len(m2) > MAX_DEGREE:
                            raise _TooBig()
                        mm = tuple(sorted(m1 + m2))
                        nxt[mm] = (nxt.get(mm, 0) + v1 * v2) % q
                term = nxt
            for mm, vv in term.items():
                acc[mm] = (acc.get(mm, 0) + vv) % q
        return {m: v for m, v in acc.items() if v}

    # -- exact lane split (packed SWAR words)
    def lane_split(self, x, c):
        """(high, low) exact polynomials with x == c * high + low and 0 <= low < c in every model, or None.

        x's exact integer polynomial P = sum(v_m * m) is split coefficient-wise, v_m = c * h_m + l_m
        (l_m the floor or the signed residue of v_m mod c). If the interval of L = sum(l_m * m),
        computed from proven atom bounds, lies inside one window [j*c, (j+1)*c), then
        x == c * (H + j) + (L - j*c) with 0 <= L - j*c < c, hence (Euclidean div/mod, c > 0)
        x div c == H + j and x mod c == L - j*c. Pure integer identities: no assumption on
        the program, only on the atom ranges, which are side conditions of the conjunction.
        """
        key = (x.get_id(), c, 'split')
        if key in self.splits:
            return self.splits[key][0]
        out = None
        try:
            p = self.poly(x, None)
        except _TooBig:
            p = None
        if p is not None:
            for signed in (False, True):
                hi_p, lo_p = {}, {}
                for m, v in p.items():
                    l = v % c
                    if signed and l > c // 2:
                        l -= c
                    h = (v - l) // c
                    if h:
                        hi_p[m] = h
                    if l:
                        lo_p[m] = l
                iv = self.interval(lo_p)
                if iv is None:
                    break
                j = iv[0] // c
                if iv[1] // c == j:
                    if j:
                        hi_p[()] = hi_p.get((), 0) + j
                        lo_p[()] = lo_p.get((), 0) - j * c
                    out = ({m: v for m, v in hi_p.items() if v}, {m: v for m, v in lo_p.items() if v})
                    break
        self.splits[key] = (out, x)
        return out

    def interval(self, p):
        """Interval of an exact polynomial from atom bounds (None if some atom is unbounded)."""
        lo = hi = 0
        for m, v in p.items():
            mlo = mhi = 1
            for i in m:
                b = self.atom_bounds(i)
                if b is None:
                    return None
                corners = (mlo * b[0], mlo * b[1], mhi * b[0], mhi * b[1])
                mlo, mhi = min(corners), max(corners)
            if v >= 0:
                lo, hi = lo + v * mlo, hi + v * mhi
            else:
                lo, hi = lo + v * mhi, hi + v * mlo
        return lo, hi

    def atom_bounds(self, i):
        hit = self.abounds.get(i)
        if hit is not None or i in self.abounds:
            return hit
        a = self.atoms[i]
        out = None
        if z3.is_const(a) and a.get_id() in self.var_bounds:
            out = self.var_bounds[a.get_id()]
        elif z3.is_app(a):
            k = a.decl().kind()
            if k == z3.Z3_OP_MOD and z3.is_int_value(a.arg(1)) and a.arg(1).as_long() > 0:
                out = (0, a.arg(1).as_long() - 1)          # Euclidean mod, positive modulus
            elif k == z3.Z3_OP_BV2INT:
                out = (0, (1 << a.arg(0).size()) - 1)
            elif k == z3.Z3_OP_IDIV and z3.is_int_value(a.arg(1)) and a.arg(1).as_long() > 0:
                d = a.arg(1).as_long()
                try:
                    b = self.interval(self.poly(a.arg(0), None))
                except _TooBig:
                    b = None
                if b is not None:
                    out = (b[0] // d, b[1] // d)          # floor is monotone
        self.abounds[i] = out
        return out
    atoms = None
    defs = None
    rhs = None
    byrhs = None
    reps = None
    splits = None
    abounds = None
    var_bounds = None

    def build(self, poly, q, ctx):
        terms = []
        for m in sorted(poly):
            factors = [self.atoms[i] for i in m]
            v = z3.IntVal(poly[m], ctx)
            terms.append(v if not factors else (v * z3.Product(factors) if poly[m] != 1 else
                                                 (factors[0] if len(factors) == 1 else z3.Product(factors))))
        if not terms:
            return z3.IntVal(0, ctx)
        return terms[0] if len(terms) == 1 else z3.Sum(terms)


def normalize_mod(formulas, expansions=None, var_bounds=None, definitions=None):
    """Full expansion within MAX_TOTAL_MONOMIALS, else the linear-products cut (both exact)."""
    try:
        return _normalize_mod(formulas, expansions, var_bounds, definitions, False, MAX_TOTAL_MONOMIALS)
    except _OverBudget:
        return _normalize_mod(formulas, expansions, var_bounds, definitions, True, None)


def _normalize_mod(formulas, expansions, var_bounds, definitions, linear, budget):
    """Normalize every `X mod q`.

    With `expansions` (Int name id -> a term equal to that name in every model of the
    conjunction, e.g. by a definition conjunct) and `var_bounds` (Int variable id -> (lo, hi),
    implied by conjuncts), names are expanded inside residues and packed lanes are split
    exactly (ModNormalizer.lane_split). Without them the normal form is the plain one."""
    n = ModNormalizer(linear, budget)
    n.atoms = {}
    n.splits = {}
    n.abounds = {}
    n.var_bounds = dict(var_bounds or {})
    if expansions is not None:
        n.defs = dict(expansions)
    n.rhs, n.byrhs, n.reps = {}, {}, {}
    for d in definitions or ():
        n.rhs[d.arg(0).get_id()] = d.arg(1)
        n.keep.append(d)
    for d in definitions or ():                    # creation order: a name's parts come first, so
        n.rep(d.arg(0))                            # each rep() finds earlier names done (no recursion)
    return [n.norm(f) for f in formulas]


def _split_zero_byte_ors(formula):
    """Expose the individual zero bytes in a packed high-byte guard.

    A bitwise OR equals zero iff every operand equals zero. Rewrite the
    equality itself so add_facts sees the bounds and T need not translate
    the original OR through BV2Int. Only look for asserted conjuncts.
    """
    items = []
    _conjuncts(formula, items)
    replacements = {}
    for item in items:
        if not z3.is_eq(item):
            continue
        term, value = item.children()
        if z3.is_bv_value(term):
            term, value = value, term
        if not (z3.is_bv_value(value) and value.as_long() == 0 and
                z3.is_app_of(term, z3.Z3_OP_BOR) and term.size() == 8):
            continue
        operands = []
        stack = [term]
        seen = set()
        while stack:
            child = stack.pop()
            if child.get_id() in seen:
                continue
            seen.add(child.get_id())
            if z3.is_app_of(child, z3.Z3_OP_BOR):
                stack.extend(reversed(child.children()))
            else:
                operands.append(child == value)
        replacements[item.get_id()] = (item, z3.And(operands))
    return z3.substitute(formula, *replacements.values()) if replacements else formula


def lift(formulas):
    formulas = [_split_zero_byte_ors(f) for f in formulas]
    lifter = Lifter()
    for f in formulas:
        lifter.add_facts(f)
    translated = [lifter.T(f) for f in formulas]
    # Definitions are exact conjuncts too.  Normalize them in the same shared
    # pass so packed outputs expose ring-equal residues to the solver.
    expansions, bounds = lifter.expansions()
    bounds.update({iv.get_id(): (0, (1 << bv.size()) - 1) for bv, iv in lifter.ints.values()})
    return normalize_mod(translated + lifter.side_conditions(), expansions, bounds, lifter.definitions), lifter
