"""A sufficient reduction for guarded Falcon s2 squares before integer lifting.

Only the candidate return word can change. The original path conditions and
gas metric remain in force. At most three bounded bit-vector queries try to
justify the substitution. An inconclusive result skips the reduction.
"""

from collections import defaultdict

import z3 as z

from . import symbolic_evm as S

Q = 12289
HALF = Q // 2


def proved(prop, stats, tag):
    s = z.SolverFor('QF_BV')
    s.set(rlimit=5_000_000, timeout=30000)
    s.add(z.Not(prop))
    res = s.check()
    stats[tag] = str(res)
    return res == z.unsat


def _guarded_sum(v):
    """Recognize the complemented OR encoding of a guard and a norm bound."""
    if not (z.is_app_of(v, z.Z3_OP_BNOT) and z.is_app_of(v.arg(0), z.Z3_OP_BOR) and v.arg(0).num_args() == 2):
        return None
    flags = v.arg(0).children()
    if not all(z.is_app_of(f, z.Z3_OP_ITE) for f in flags):
        return None
    g, p = (f.arg(0) for f in flags)
    if z.is_and(p):
        g, p = p, g
    if not (z.is_and(g) and z.is_app_of(p, z.Z3_OP_ULEQ) and z.is_app_of(p.arg(0), z.Z3_OP_BADD)):
        return None
    # Ensure the whole return word is exactly the conjunction of the two
    # flags, and the guard is unchanged when transforming the sum.
    # For the complemented OR of these two ITEs the four constant
    # combinations must give exactly 1,0,0,0. No branch independence
    # assumption is needed.
    for i in (1, 2):
        for j in (1, 2):
            a, b = flags[0].arg(i), flags[1].arg(j)
            if not (
                z.is_bv_value(a) and z.is_bv_value(b) and z.is_true(z.simplify(~(a | b) == int(i == j == 1)))
            ):
                return None
    if not (p.arg(0).size() == 256 and 512 <= p.arg(0).num_args() <= 1024 and z.is_bv_value(p.arg(1))):
        return None
    return g, p


def _square_groups(total):
    """Group possible squares by their common packed source. This only suggests a matching."""
    groups = defaultdict(list)
    for t in total.children():
        if not (z.is_app_of(t, z.Z3_OP_BMUL) and t.num_args() == 2 and t.arg(0).eq(t.arg(1))):
            continue
        u = t.arg(0)
        if not (
            z.is_app_of(u, z.Z3_OP_CONCAT)
            and u.num_args() in (2, 3)
            and z.is_bv_value(u.arg(0))
            and u.arg(0).as_long() == 0
            and z.is_app_of(u.arg(1), z.Z3_OP_EXTRACT)
        ):
            continue
        hi, lo = u.arg(1).params()
        w = u.arg(1).arg(0)
        # A bytewise memory load can split the least significant lane
        # into an extracted upper byte and a separate low byte. The
        # following check only suggests a position. Prove both bytes below.
        if (hi, lo) == (15, 8) and u.num_args() == 3:
            lo = 0
        if hi == lo + 15 and lo % 16 == 0 and w.size() == 256:
            groups[w].append((lo // 16, u, t))
    return groups


def _lanes(bs):
    # The least significant 16 bits are the last two calldata bytes.
    return [z.Concat(bs[i], bs[i + 1]) for i in range(30, -1, -2)]


def normalize(v, cd):
    """Return a provably equal result word, or None to leave the miter unchanged.

    Discover square operands in the actual symbolic output. Group by packed
    operand and use calldata dependency sets only to propose a lane pairing.
    Every replacement needs a proof in this context. No bytecode hashes,
    execution offsets, gas values or prior submissions are trusted.
    """
    stats = {}
    if not z.is_bv(v) or v.size() != 256:
        return None, {'stop': 'width'}

    def reject(why):
        stats['stop'] = why
        return None, stats

    terms = _guarded_sum(v)
    if terms is None:
        return reject('guard')
    g, p = terms
    groups = _square_groups(p.arg(0))
    stats['groups'] = len(groups)
    if len(groups) != 32 or any(len(items) != 16 for items in groups.values()):
        return reject('group size')
    # Full scalar validity. Equivalence is proved for the actual guard, even
    # for malformed words. These are unconstrained calldata bytes.
    words = [[cd.var(4 + 32 * j + i) for i in range(32)] for j in range(32)]

    comparisons = [z.ULT(z.ZeroExt(240, x), Q) for bs in words for x in _lanes(bs)]
    valid = z.And(comparisons)
    if not proved(g == valid, stats, 'range'):
        return reject('range')
    # Universally quantify by checking the negation over fresh bytes.
    # Reuse a lemma only for identical ASTs after bijective renaming.
    fresh = [z.FreshConst(z.BitVecSort(8)) for i in range(32)]
    lookup = {frozenset(b.decl().name() for b in bs): bs for bs in words}
    template = None
    repl = []
    for w, items in groups.items():
        deps = S._vars(w)
        bs = lookup.pop(deps, None)
        if bs is None or sorted(i for i, _, _ in items) != list(range(16)):
            return reject('pairing')
        xs = _lanes(bs)
        pairs = list(zip(bs, fresh))
        ordered = sorted(items, key=lambda x: x[0])
        shape = [z.substitute(u, *pairs) for _, u, _ in ordered]
        back = list(zip(fresh, bs))
        if any(not z.substitute(a, *back).eq(u) for a, (_, u, _) in zip(shape, ordered, strict=True)):
            return reject('not a bijection')
        if template is not None and not all(a.eq(b) for a, b in zip(shape, template, strict=True)):
            return reject('nonuniform operands')
        if template is None:
            template = shape
            canonical = _lanes(fresh)
            correct = [
                shape[i] == z.ZeroExt(240, z.If(z.UGT(x, HALF), Q - x, x)) for i, x in enumerate(canonical)
            ]
            if not proved(
                z.Implies(z.And([z.ULT(x, Q) for x in canonical]), z.And(correct)), stats, 'magnitudes'
            ):
                return reject('lane identity')
            # Establish that the 256-bit scalar expression used below agrees
            # with the unsigned 16-bit magnitude on every canonical lane.
            x = canonical[0]
            if not proved(
                z.Implies(z.ULT(x, Q), scalar(x) == z.ZeroExt(240, z.If(z.UGT(x, HALF), Q - x, x))),
                stats,
                'scalar',
            ):
                return reject('scalar')
        for i, _, t in items:
            r = scalar(xs[i])
            repl.append((t, S.simp(r * r)))
    stats['squares'] = len(repl)
    # Keep the premise outside substitution. Re-encode the now proven
    # guard with 0/1 flags. Their bitwise AND is the conjunction.
    # The threshold and all unmatched summands stay in the original comparison.
    newp = z.substitute(p, *repl)
    f = S.ONE
    for c in comparisons:
        f = f & S.flag(c)
    return S.simp(f & S.flag(newp)), stats


def scalar(x):
    a = z.ZeroExt(240, x)
    return S.simp(a + z.If(z.UGT(a, HALF), S.ONE, S.ZERO) * (Q - 2 * a))


def reduce_candidate(outcomes, calldata):
    # Bound proof work to one nonconstant successful return. The selected
    # word is replaced only after proving equality for arbitrary inputs.
    eligible = []
    for o in outcomes:
        if o.ok and len(o.ret) == 32:
            ((_, v),) = S.chunk_terms(o.ret)
            if not isinstance(v, int):
                eligible.append((o, v))
    if len(eligible) != 1:
        return False
    o, v = eligible[0]
    new, _ = normalize(v, calldata)
    if new is None or isinstance(new, int):
        return False
    o.ret = [(new, i) for i in range(32)]
    return True
